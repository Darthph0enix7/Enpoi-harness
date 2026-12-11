// Bulk-throughput measurement for the ONNX CPU memory arena (W47 lane m).
// 500 docs, batch 16, intra-op threads 2 — the exact matrix item 7 asks for.
// Usage: node src/arena-throughput.mjs --slug granite-97m-r2 --arena on|off [--docs 500] [--batch 16] [--threads 2]
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { loadModel, embed } from './engine/model.mjs';

const here = dirname(new URL(import.meta.url).pathname);
const registry = JSON.parse(readFileSync(join(here, '..', 'models.json'), 'utf8'));
const cacheRoot = process.env.ENPOI_EMBED_BENCH_CACHE || join(homedir(), '.cache', registry.cacheDir);

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}
const slug = arg('slug', 'granite-97m-r2');
const arena = arg('arena', 'on') !== 'off';
const docsN = Number(arg('docs', 500));
const batch = Number(arg('batch', 16));
const threads = Number(arg('threads', 2));
const stableCorpus = join(homedir(), '.cache', 'enpoi-embed-bench', 'corpus');
const corpusDir = arg('corpus', existsSync(join(stableCorpus, 'embed-docs.json')) ? stableCorpus : join(homedir(), 'context-bench-corpus'));

const model = registry.models.find((m) => m.slug === slug && (m.variant || 'default') === 'default');
if (!model) throw new Error(`unknown model ${slug}`);
const docs = JSON.parse(readFileSync(join(corpusDir, 'embed-docs.json'), 'utf8')).slice(0, docsN);

const peak = () => {
  try {
    const s = readFileSync('/proc/self/status', 'utf8');
    const m = s.match(/^VmHWM:\s+(\d+) kB/m);
    return m ? +(Number(m[1]) / 1024).toFixed(1) : null;
  } catch { return null; }
};

const { tokenizer, session, coldLoadMs } = await loadModel(model, { cacheRoot, threads, arena });
const opts = {
  nativeDim: model.dimsNative,
  maxLength: Math.min(model.maxTokens || 512, 512),
  padding: true,
  dim: model.dimsNative,
  batch,
  prefix: model.prompts?.document ?? '',
  pooling: model.pooling || 'mean',
};
// Warm the allocator/graphs on a small slice, then measure the full batch pass.
await embed({ tokenizer, session }, docs.slice(0, 8).map((d) => d.text), opts);
const start = performance.now();
await embed({ tokenizer, session }, docs.map((d) => d.text), opts);
const ms = performance.now() - start;
process.stdout.write(JSON.stringify({
  slug, arena, threads, batch, docs: docs.length, coldLoadMs: +coldLoadMs.toFixed(1),
  embedMs: +ms.toFixed(1), docsPerSec: +(docs.length / (ms / 1000)).toFixed(2), peakRssMB: peak(),
}, null, 2) + '\n');
await session.release();
