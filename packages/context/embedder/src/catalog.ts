/**
 * Shipped embedding-model catalog. Every value is data: deployments override
 * entries through `context.embeddings.models` / `context.embeddings.catalog`
 * and nothing in the runtime hard-codes a model id.
 *
 * Hashes were computed from the pinned files in the T4 bench cache; the
 * revision is the Hugging Face commit the bench downloaded.
 *
 * @module @deepseek-ai/dsh-embedder/catalog
 */

/** Tokenizer-side artifact shared by every architecture. */
export interface ModelFile {
  /** Path inside the model directory (same path as the HF repo). */
  path: string
  /** Lower-case hex SHA-256 of the complete file. */
  sha256: string
  /** Exact byte length. */
  bytes: number
}

/** One ONNX artifact and the CPU contract it requires. */
export interface ArtifactVariant {
  /** `x64-avx2` needs AVX2+FMA; `x64` is the safe x64 fallback; `arm64` is Apple/ARM; `any` runs everywhere ONNX Runtime ships. */
  arch: 'x64-avx2' | 'x64' | 'arm64' | 'any'
  /** Quantization label recorded in the index manifest. */
  quant: string
  /** Quantized graph plus any external-data file. */
  files: ModelFile[]
  /** Human-readable note shown by diagnostics. */
  note?: string
}

/** Pooling rule read from the model's sentence-transformers config. */
export type Pooling = 'cls' | 'mean'

/** One embedding model the runtime can download and run. */
export interface ModelManifest {
  /** Stable catalog id; settings pin this value. */
  id: string
  /** Display label. */
  label: string
  /** Hugging Face repository id. */
  repo: string
  /** Pinned HF commit revision. */
  revision: string
  /** Config and tokenizer files; paths are relative to the model directory. */
  tokenizer: ModelFile[]
  /** Architecture-specific ONNX artifacts. */
  artifacts: ArtifactVariant[]
  /** Pooling rule. */
  pooling: Pooling
  /** L2-normalize pooled vectors. */
  normalize: boolean
  /** Native output dimensions. */
  dims: number
  /** Matryoshka dims that can be truncated + renormalized. */
  mrl: number[]
  /** Query/document prompt prefixes. */
  prompts: {
    /** Prefix prepended to query-side text. */
    query: string
    /** Prefix prepended to document-side text. */
    doc: string
  }
  /** Maximum tokenizer length. */
  maxTokens: number
  /** Measured peak RSS in MB on the reference server (T4 bench). */
  expectedRssMB: number
  /** License label for diagnostics. */
  license?: string
}

const GRANITE_TOKENIZER: ModelFile[] = [
  { path: 'config.json', sha256: 'de948b0bdc6f356afad7a84b276d8dd7e7fe10fb9add1bb5e610621c28e41ebc', bytes: 1216 },
  { path: 'tokenizer.json', sha256: '4f2842d568e2724370aec203652a42ac783c7937f8347a1a2cc7506d71f1582f', bytes: 25301672 },
  { path: 'tokenizer_config.json', sha256: '6ed69389e30a8ecabfce2f9ebcdf0c908b34056f24d994340f2f216521c057d5', bytes: 12860 },
  { path: 'special_tokens_map.json', sha256: '013787ee251ff611722479197c00853b62113ad303cb0a36524231783c676c69', bytes: 871 },
]

const GRANITE_INT8: ModelFile = {
  path: 'onnx/model_quint8_avx2.onnx',
  sha256: 'a6022dd8220ea6f6595562a1328ee216f4a94faa55362f2f4747c80f1e78772e',
  bytes: 98247878,
}

const GRANITE_FP32: ModelFile = {
  path: 'onnx/model.onnx',
  sha256: '68e592b160673d30250824c1116bc6ab33f70efb22b97c9e1d7ce1e69c1c9d70',
  bytes: 390004608,
}

const EG300_TOKENIZER: ModelFile[] = [
  { path: 'config.json', sha256: '6e1f06404b7163e0325ed2ea3e6781cde50f4a50b31780a95ad0d30e8404d77b', bytes: 1765 },
  { path: 'tokenizer.json', sha256: '4dda02faaf32bc91031dc8c88457ac272b00c1016cc679757d1c441b248b9c47', bytes: 20323312 },
  { path: 'tokenizer_config.json', sha256: '3ca953eea6c3c9fcda9cf3df22949ff18b216f7c74bd6459230f3f1013953f3a', bytes: 1156830 },
  { path: 'tokenizer.model', sha256: '1299c11d7cf632ef3b4e11937501358ada021bbdf7c47638d13c0ee982f2e79c', bytes: 4689074 },
  { path: 'special_tokens_map.json', sha256: '2f7b0adf4fb469770bb1490e3e35df87b1dc578246c5e7e6fc76ecf33213a397', bytes: 662 },
  { path: 'added_tokens.json', sha256: '50b2f405ba56a26d4913fd772089992252d7f942123cc0a034d96424221ba946', bytes: 35 },
]

const EG300_Q4: ModelFile[] = [
  { path: 'onnx/model_q4.onnx', sha256: 'ad1dfee81a70f7944b9b9d1cc6e48075b832881cf33fab2f2b248be78f3f0043', bytes: 519322 },
  { path: 'onnx/model_q4.onnx_data', sha256: '599962c3143b040de2dd05e5975be3e9091dd067cacc6a8f7186e3203bab9e02', bytes: 196725760 },
]

const MINILM_TOKENIZER: ModelFile[] = [
  { path: 'config.json', sha256: '7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7', bytes: 650 },
  { path: 'tokenizer.json', sha256: 'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0', bytes: 711661 },
  { path: 'tokenizer_config.json', sha256: '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3', bytes: 366 },
  { path: 'vocab.txt', sha256: '07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3', bytes: 231508 },
  { path: 'special_tokens_map.json', sha256: 'b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3', bytes: 125 },
]

const MINILM_INT8: ModelFile = {
  path: 'onnx/model_quantized.onnx',
  sha256: 'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1',
  bytes: 22972370,
}

/**
 * Models shipped by default. `embeddinggemma-2` is deliberately absent: its q4
 * graph peaks at 2.59 GB and is opt-in only after a lighter export exists.
 */
export const SHIPPED_MODELS: readonly ModelManifest[] = [
  {
    id: 'granite-97m-r2',
    label: 'Granite Embedding 97M Multilingual R2',
    repo: 'ibm-granite/granite-embedding-97m-multilingual-r2',
    revision: 'd0638e6c9b1f30388df3fd3187951b547c422883',
    tokenizer: GRANITE_TOKENIZER,
    artifacts: [
      {
        arch: 'x64-avx2',
        quant: 'quint8-avx2',
        files: [GRANITE_INT8],
        note: 'AVX2-only int8 graph; the measured server default (140 ms p50 @ 2 threads, ~820 MB peak RSS).',
      },
      {
        arch: 'x64',
        quant: 'fp32',
        files: [GRANITE_FP32],
        note: 'Safe x64 fallback without AVX2 (measured ~130 ms p50 @ 2 threads, ~1.09 GB peak RSS).',
      },
      {
        arch: 'arm64',
        quant: 'fp32',
        files: [GRANITE_FP32],
        note: 'arm64-safe fp32 graph; never use the AVX2 artifact on Apple Silicon.',
      },
    ],
    pooling: 'cls',
    normalize: true,
    dims: 384,
    mrl: [],
    prompts: { query: '', doc: '' },
    maxTokens: 512,
    expectedRssMB: 820,
    license: 'Apache-2.0',
  },
  {
    id: 'embeddinggemma-300m',
    label: 'EmbeddingGemma-300m (q4, MRL 256)',
    repo: 'onnx-community/embeddinggemma-300m-ONNX',
    revision: '5090578d9565bb06545b4552f76e6bc2c93e4a66',
    tokenizer: EG300_TOKENIZER,
    artifacts: [
      {
        arch: 'any',
        quant: 'q4',
        files: EG300_Q4,
        note: 'Opt-in quality model: 655 ms p50 @ 2 threads, ~884 MB peak RSS, best hybrid recall (91% R@5 @ 256d).',
      },
    ],
    pooling: 'mean',
    normalize: true,
    dims: 768,
    mrl: [256],
    prompts: { query: 'task: search result | query: ', doc: 'title: none | text: ' },
    maxTokens: 512,
    expectedRssMB: 900,
    license: 'Gemma',
  },
  {
    id: 'minilm-l6-v2',
    label: 'all-MiniLM-L6-v2 (int8 reference)',
    repo: 'Xenova/all-MiniLM-L6-v2',
    revision: '751bff37182d3f1213fa05d7196b954e230abad9',
    tokenizer: MINILM_TOKENIZER,
    artifacts: [
      { arch: 'any', quant: 'int8', files: [MINILM_INT8], note: 'Fast English-only reference (48 ms p50 @ 2 threads, ~416 MB).' },
    ],
    pooling: 'mean',
    normalize: true,
    dims: 384,
    mrl: [],
    prompts: { query: '', doc: '' },
    maxTokens: 256,
    expectedRssMB: 416,
    license: 'Apache-2.0',
  },
]

/** Build an id → manifest index from any catalog list. */
export function catalogIndex(models: readonly ModelManifest[]): Map<string, ModelManifest> {
  return new Map(models.map(model => [model.id, model]))
}

/**
 * Merge user overrides over shipped entries. A `null` entry removes a shipped
 * model (so a deployment can forbid one without editing the package); a new id
 * appends an entry. Arrays inside an override replace the shipped array.
 */
export function mergeCatalog(
  shipped: readonly ModelManifest[],
  overrides: Readonly<Record<string, Partial<ModelManifest> | null>> | undefined,
): ModelManifest[] {
  const merged = new Map(shipped.map(model => [model.id, model]))
  for (const [id, override] of Object.entries(overrides ?? {})) {
    if (override === null) {
      merged.delete(id)
      continue
    }
    const base = merged.get(id)
    merged.set(id, {
      ...(base ?? ({} as ModelManifest)),
      ...override,
      id,
      artifacts: override.artifacts ?? base?.artifacts ?? [],
      tokenizer: override.tokenizer ?? base?.tokenizer ?? [],
    })
  }
  return [...merged.values()]
}

/** Choose the artifact variant for one CPU. */
export function selectArtifact(manifest: ModelManifest, hardware: { arch: string; simd: readonly string[] }): ArtifactVariant {
  const arm = hardware.arch === 'arm64' || hardware.arch === 'aarch64'
  if (arm) {
    const armVariant = manifest.artifacts.find(variant => variant.arch === 'arm64')
    if (armVariant !== undefined) return armVariant
  }
  if (hardware.arch === 'x64') {
    const hasAvx2 = hardware.simd.includes('avx2') && hardware.simd.includes('fma')
    if (hasAvx2) {
      const avx = manifest.artifacts.find(variant => variant.arch === 'x64-avx2')
      if (avx !== undefined) return avx
    }
    const x64 = manifest.artifacts.find(variant => variant.arch === 'x64')
    if (x64 !== undefined) return x64
  }
  const any = manifest.artifacts.find(variant => variant.arch === 'any')
  if (any !== undefined) return any
  const first = manifest.artifacts[0]
  if (first === undefined) throw new Error(`model ${manifest.id} declares no artifact`)
  return first
}

/** Every file the model needs: tokenizer files plus the selected artifact. */
export function modelFiles(manifest: ModelManifest, variant: ArtifactVariant): ModelFile[] {
  return [...manifest.tokenizer, ...variant.files]
}

/** Safe on-disk directory name `<id>@<rev>-<quant>`; repo-style ids flatten to `__`. */
export function modelDirectoryName(manifest: Pick<ModelManifest, 'id' | 'revision'>, variant: Pick<ArtifactVariant, 'quant'>): string {
  return `${manifest.id.replaceAll('/', '__')}@${manifest.revision}-${variant.quant}`
}
