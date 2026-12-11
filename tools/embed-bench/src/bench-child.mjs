// Benchmark one model artifact in its own process. Emits a single JSON object on stdout.
// Usage: node src/bench-child.mjs --slug <slug> [--variant fp32] --threads N
//        [--corpus /home/adam/context-bench-corpus] [--latency-n 64] [--batch 8]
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
const slug = arg('slug');
const variant = arg('variant', 'default');
const threads = Number(arg('threads', 2));
const stableCorpus = join(homedir(), '.cache', 'enpoi-embed-bench', 'corpus');
const corpusDir = arg('corpus', existsSync(join(stableCorpus, 'embed-docs.json')) ? stableCorpus : join(homedir(), 'context-bench-corpus'));
const latencyN = Number(arg('latency-n', 64));
const batch = Number(arg('batch', 16));
const bulkLimit = Number(arg('bulk-limit', 0));
const noQuality = process.argv.includes('--no-quality');

const model = registry.models.find((m) => m.slug === slug && (m.variant || 'default') === variant);
if (!model) { console.error(`unknown model ${slug}/${variant}`); process.exit(2); }

const docs = JSON.parse(readFileSync(join(corpusDir, 'embed-docs.json'), 'utf8'));
const queries = JSON.parse(readFileSync(join(corpusDir, 'embed-queries.json'), 'utf8')).queries;

function statusMem() {
  const s = readFileSync('/proc/self/status', 'utf8');
  const grab = (k) => { const m = s.match(new RegExp(`^${k}:\\s+(\\d+) kB`, 'm')); return m ? Number(m[1]) / 1024 : null; };
  return { rssMB: grab('VmRSS'), peakMB: grab('VmHWM') };
}
const round = (n, p = 2) => Number(n.toFixed(p));

const baseMem = statusMem();
const { tokenizer, session, coldLoadMs } = await loadModel(model, { cacheRoot, threads });
const loadedMem = statusMem();
const maxTokens = Math.min(model.maxTokens || 512, 512);
const nativeDim = model.dimsNative;
const dims = [nativeDim, ...(model.mrl || [])].filter((d, i, a) => a.indexOf(d) === i);

const embedOpts = (type, extra = {}) => ({
  nativeDim,
  maxLength: extra.maxLength ?? maxTokens,
  padding: extra.padding ?? true,
  dim: extra.dim ?? nativeDim,
  batch: extra.batch ?? batch,
  prefix: model.prompts?.[type] ?? '',
  pooling: model.pooling || 'mean',
});

// Warmup
await embed({ tokenizer, session }, docs.slice(0, Math.min(8, docs.length)).map((d) => d.text), embedOpts('document'));

// Warm per-chunk latency: batch 1, exactly 256 tokens (padded/truncated).
const lat = [];
for (let i = 0; i < Math.min(latencyN, docs.length); i++) {
  const t0 = performance.now();
  await embed({ tokenizer, session }, [docs[i].text], embedOpts('document', { padding: 'max_length', maxLength: 256, batch: 1 }));
  lat.push(performance.now() - t0);
}
lat.sort((a, b) => a - b);
const pct = (p) => lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))];

const cpu0 = process.cpuUsage();
const wall0 = performance.now();
// Bulk indexing throughput + vectors for quality (document side).
const bulkDocs = bulkLimit > 0 ? docs.slice(0, bulkLimit) : docs;
const docVecs = await embed({ tokenizer, session }, bulkDocs.map((d) => d.text), embedOpts('document', { dim: nativeDim }));
const bulkMs = performance.now() - wall0;
const bulkCpu = process.cpuUsage(cpu0);

let queryVecs = [];
let qCpu = { user: 0, system: 0 };
if (!noQuality) {
  const qCpu0 = process.cpuUsage();
  queryVecs = await embed({ tokenizer, session }, queries.map((q) => q.query), embedOpts('query', { dim: nativeDim }));
  qCpu = process.cpuUsage(qCpu0);
}

const totalCpuUs = (bulkCpu.user + bulkCpu.system + qCpu.user + qCpu.system);
const totalWallMs = performance.now() - wall0;
const cpuPct = totalCpuUs / 1000 / totalWallMs * 100;

function rankAll(dim) {
  // Vectors are L2-normalized; dot product = cosine. Return top-100 doc ids per query.
  const out = [];
  const d = Math.min(dim, nativeDim);
  for (let qi = 0; qi < queryVecs.length; qi++) {
    const q = queryVecs[qi];
    const scores = new Array(docVecs.length);
    for (let di = 0; di < docVecs.length; di++) {
      const v = docVecs[di];
      let s = 0;
      for (let k = 0; k < d; k++) s += q[k] * v[k];
      scores[di] = s;
    }
    const order = scores.map((s, i) => [s, i]).sort((a, b) => b[0] - a[0]).slice(0, 100).map((x) => docs[x[1]].id);
    out.push(order);
  }
  return out;
}
const rankings = {};
if (!noQuality) for (const dim of dims) rankings[dim] = rankAll(dim);

// Show in-process release behaviour (the real unload boundary is process exit).
let afterReleaseMB = null;
try {
  await session.release();
  if (global.gc) global.gc();
  await new Promise((r) => setTimeout(r, 250));
  afterReleaseMB = statusMem().rssMB;
} catch { /* ignore */ }

const finalMem = statusMem();
const result = {
  slug,
  variant,
  label: model.label,
  quant: model.quant,
  artifact: model.artifact,
  revision: model.revision,
  threads,
  nativeDim,
  dims,
  maxTokens,
  prompts: model.prompts,
  arm64Safe: model.arm64Safe,
  coldLoadMs: round(coldLoadMs, 1),
  latencyMs: { n: lat.length, p50: round(pct(50), 2), p95: round(pct(95), 2), mean: round(lat.reduce((a, b) => a + b, 0) / lat.length, 2) },
  bulk: { docs: bulkDocs.length, ms: round(bulkMs, 1), docsPerSec: round(bulkDocs.length / (bulkMs / 1000), 2), batch },
  cpuPct: round(cpuPct, 1),
  rss: {
    baselineMB: round(baseMem.rssMB, 1),
    afterLoadMB: round(loadedMem.rssMB, 1),
    peakMB: round(finalMem.peakMB, 1),
    afterSessionReleaseMB: afterReleaseMB == null ? null : round(afterReleaseMB, 1),
  },
  corpus: { docs: docs.length, queries: queries.length, bulkMeasured: bulkDocs.length },
  rankings,
};
process.stdout.write(JSON.stringify(result));
