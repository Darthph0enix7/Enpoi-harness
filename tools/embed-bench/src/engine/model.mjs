// Model loading + embedding for one ONNX artifact. Uses onnxruntime-node directly
// for inference and @huggingface/transformers only for tokenization.
import * as ort from 'onnxruntime-node';
import { AutoTokenizer, env } from '@huggingface/transformers';
import { join } from 'node:path';
import { existsSync } from 'node:fs';

export function resolveArtifact(model, cacheRoot) {
  const dir = join(cacheRoot, model.slug);
  const artifact = join(dir, model.artifact);
  if (!existsSync(artifact)) throw new Error(`artifact not found: ${artifact} (run src/download-models.mjs)`);
  return { dir, artifact };
}

export async function loadModel(model, { cacheRoot, threads, arena = true }) {
  const { dir, artifact } = resolveArtifact(model, cacheRoot);
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  const t0 = performance.now();
  const tokenizer = await AutoTokenizer.from_pretrained(dir, { local_files_only: true });
  const session = await ort.InferenceSession.create(artifact, {
    executionProviders: ['cpu'],
    intraOpNumThreads: threads,
    interOpNumThreads: 1,
    graphOptimizationLevel: 'all',
    logSeverityLevel: 3,
    enableCpuMemArena: arena,
    enableMemPattern: arena,
  });
  const coldLoadMs = performance.now() - t0;
  return { tokenizer, session, coldLoadMs, dir, artifact };
}

function pickOutput(session, outputs) {
  // Prefer a pooled sentence embedding if the export provides one.
  for (const name of session.outputNames) {
    const v = outputs[name];
    if (!v) continue;
    if (/sentence_embedding|embeddings|pooler/i.test(name) && v.dims.length === 2) return { name, tensor: v };
  }
  for (const name of session.outputNames) {
    const v = outputs[name];
    if (v && v.dims.length === 2) return { name, tensor: v };
  }
  for (const name of session.outputNames) {
    const v = outputs[name];
    if (v && v.dims.length === 3) return { name, tensor: v };
  }
  const name = session.outputNames[0];
  return { name, tensor: outputs[name] };
}

function meanPool(hidden, dims, mask) {
  // hidden: [batch, seq, dim]; mask: [batch, seq]
  const [b, t, d] = dims;
  const out = new Float32Array(b * d);
  for (let i = 0; i < b; i++) {
    let count = 0;
    for (let j = 0; j < t; j++) {
      const m = mask ? mask[i * t + j] : 1;
      if (!m) continue;
      count += m;
      const base = (i * t + j) * d;
      for (let k = 0; k < d; k++) out[i * d + k] += hidden[base + k] * m;
    }
    if (count > 0) for (let k = 0; k < d; k++) out[i * d + k] /= count;
  }
  return out;
}

function l2norm(vec, dim) {
  let n = 0;
  for (let k = 0; k < dim; k++) n += vec[k] * vec[k];
  n = Math.sqrt(n) || 1;
  for (let k = 0; k < dim; k++) vec[k] /= n;
  return vec;
}

/**
 * Embed a batch of texts. dim = output dim (MRL truncation applied when < native).
 * Returns array of Float32Array (copies, normalized).
 */
export async function embed({ tokenizer, session }, texts, opts) {
  const { prefix = '', maxLength = 512, padding = true, dim, batch = 8, pooling = 'mean' } = opts;
  const native = opts.nativeDim;
  const outDim = dim || native;
  const vectors = [];
  for (let start = 0; start < texts.length; start += batch) {
    const slice = texts.slice(start, start + batch).map((t) => prefix + t);
    const enc = await tokenizer(slice, {
      padding: padding === true ? true : padding,
      truncation: true,
      max_length: maxLength,
      return_tensor: true,
    });
    const inputIds = enc.input_ids;
    const attention = enc.attention_mask;
    const feeds = {};
    const idsData = inputIds.data;
    const idsDims = inputIds.dims;
    const maskData = attention ? attention.data : null;
    for (const name of session.inputNames) {
      if (name === 'input_ids') feeds[name] = new ort.Tensor('int64', idsData, idsDims);
      else if (name === 'attention_mask') {
        feeds[name] = new ort.Tensor('int64', maskData || idsData.map(() => 1n), idsDims);
      } else if (name === 'token_type_ids') {
        const zeros = new BigInt64Array(idsData.length);
        feeds[name] = new ort.Tensor('int64', zeros, idsDims);
      } else if (/_features$/.test(name)) {
        // EmbeddingGemma 2's fused text graph still declares image/video/audio inputs.
        // For text-only use, feed zero features (no media attached).
        const b = idsDims[0];
        feeds[name] = new ort.Tensor('float32', new Float32Array(b * 512), [b, 512]);
      }
    }
    const outputs = await session.run(feeds);
    const { tensor } = pickOutput(session, outputs);
    let pooled;
    if (tensor.dims.length === 2) {
      pooled = Float32Array.from(tensor.data);
    } else if (pooling === 'cls') {
      // CLS pooling: first token of each sequence (Granite R2 sentence-transformers config).
      const [, t, d] = tensor.dims;
      pooled = new Float32Array(tensor.dims[0] * d);
      for (let i = 0; i < tensor.dims[0]; i++) {
        for (let k = 0; k < d; k++) pooled[i * d + k] = tensor.data[i * t * d + k];
      }
    } else {
      const mask = maskData ? Array.from(maskData, (v) => Number(v)) : null;
      pooled = meanPool(tensor.data, tensor.dims, mask);
    }
    const nativeDim = tensor.dims[tensor.dims.length - 1];
    for (let i = 0; i < slice.length; i++) {
      let vec = pooled.subarray(i * nativeDim, (i + 1) * nativeDim);
      if (outDim < nativeDim) vec = vec.subarray(0, outDim);
      vec = l2norm(Float32Array.from(vec), outDim);
      vectors.push(vec);
    }
  }
  return vectors;
}
