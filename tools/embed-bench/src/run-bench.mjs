// Orchestrate the embedding bench. Runs every model artifact in its own child process,
// then scores FTS-only, vector-only and hybrid (RRF k=60) retrieval on the labelled set.
// Usage: node src/run-bench.mjs [--profile server|mac] [--corpus DIR] [--out PREFIX]
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readFileSync as rf } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir, cpus, totalmem, arch } from 'node:os';
import { buildFts, evaluate, hybridRanking } from './engine/quality.mjs';

const here = dirname(new URL(import.meta.url).pathname);
const registry = JSON.parse(readFileSync(join(here, '..', 'models.json'), 'utf8'));
const cacheRoot = process.env.ENPOI_EMBED_BENCH_CACHE || join(homedir(), '.cache', registry.cacheDir);

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}
const profile = arg('profile', 'server');
const stableCorpus = join(homedir(), '.cache', 'enpoi-embed-bench', 'corpus');
const corpusDir = arg('corpus', existsSync(join(stableCorpus, 'embed-docs.json')) ? stableCorpus : join(homedir(), 'context-bench-corpus'));
const outPrefix = arg('out', join(here, '..', 'embed-bench-server'));
const threadsList = (arg('threads', '1,2,4')).split(',').map(Number);
const only = arg('only', '');
const perfBulk = arg('perf-bulk', '192');

const docs = JSON.parse(readFileSync(join(corpusDir, 'embed-docs.json'), 'utf8'));
const qfile = JSON.parse(readFileSync(join(corpusDir, 'embed-queries.json'), 'utf8'));
const queries = qfile.queries;

function rssMB() {
  try {
    const s = rf('/proc/self/status', 'utf8');
    const m = s.match(/^VmRSS:\s+(\d+) kB/m);
    return m ? +(Number(m[1]) / 1024).toFixed(1) : null;
  } catch { return null; }
}

let models = only ? registry.models.filter((m) => only.split(',').includes(m.slug)) : registry.models;
if (profile === 'mac' || arch === 'arm64') {
  // The Granite quint8 artifact is AVX2-specialised and must not be used on arm64.
  models = models.filter((m) => m.arm64Safe !== false);
}

const fts = buildFts(docs);
const ftsRanks = queries.map((q) => fts.rank(q.query));
const ftsQuality = evaluate(ftsRanks, queries);

function runChild(m, threads) {
  return new Promise((resolve, reject) => {
    const args = [join(here, 'bench-child.mjs'), '--slug', m.slug, '--threads', String(threads), '--corpus', corpusDir];
    if (m.variant) args.push('--variant', m.variant);
    // Quality needs all 600 docs + queries; do it only at threads=2. Other thread
    // configs measure performance on a 192-doc sample to stay within budget.
    if (threads !== 2) args.push('--bulk-limit', perfBulk, '--no-quality');
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`child ${m.slug}/${m.variant || 'default'} t=${threads} exit ${code}: ${err.slice(-800)}`));
      try { resolve(JSON.parse(out)); } catch (e) { reject(new Error(`bad child JSON: ${e.message}\n${err.slice(-500)}`)); }
    });
  });
}

const results = [];
for (const m of models) {
  for (const threads of threadsList) {
    const parentBefore = rssMB();
    process.stderr.write(`\n[bench] ${m.slug}/${m.variant || 'default'} threads=${threads}\n`);
    const r = await runChild(m, threads);
    const parentAfter = rssMB();
    r.rss.parentBeforeExitMB = parentBefore;
    r.rss.parentAfterExitMB = parentAfter;
    r.rss.modelProcessAfterExitMB = 0; // embedder runs in its own process and is gone
    // Quality: vector per dim + hybrid with FTS.
    r.quality = {};
    for (const dim of r.dims) {
      if (!r.rankings || !r.rankings[dim]) continue;
      const vecRanks = r.rankings[dim];
      const hybridRanks = vecRanks.map((vr, i) => hybridRanking(ftsRanks[i], vr));
      r.quality[dim] = {
        vector: evaluate(vecRanks, queries),
        hybrid: evaluate(hybridRanks, queries),
      };
    }
    delete r.rankings; // keep output small; embeddings are not persisted
    results.push(r);
    writeFileSync(`${outPrefix}.partial.json`, JSON.stringify({ results }, null, 2));
    process.stderr.write(`[bench]   cold=${r.coldLoadMs}ms p50=${r.latencyMs.p50} p95=${r.latencyMs.p95} docs/s=${r.bulk.docsPerSec} peak=${r.rss.peakMB}MB\n`);
  }
}

const report = {
  meta: {
    generatedAt: new Date().toISOString(),
    profile,
    node: process.version,
    arch: arch(),
    cpu: cpus()[0]?.model,
    cores: cpus().length,
    totalMemMB: Math.round(totalmem() / 1024 / 1024),
    threads: threadsList,
    corpus: { docs: docs.length, queries: queries.length, byType: qfile.meta?.types, byLang: qfile.meta?.langs },
    rrfK: 60,
    models: models.map((m) => ({ slug: m.slug, variant: m.variant || 'default', label: m.label, quant: m.quant, artifact: m.artifact, revision: m.revision, arm64Safe: m.arm64Safe })),
  },
  fts: { overall: ftsQuality.overall, byType: ftsQuality.byType },
  results,
};
mkdirSync(dirname(outPrefix), { recursive: true });
writeFileSync(`${outPrefix}.json`, JSON.stringify(report, null, 2));
writeFileSync(`${outPrefix}.md`, renderMarkdown(report));
process.stderr.write(`\n[bench] wrote ${outPrefix}.json and ${outPrefix}.md\n`);

function pct(x) { return `${(x * 100).toFixed(0)}%`; }

function renderMarkdown(rep) {
  const L = [];
  L.push(`# Embedding bench — ${rep.meta.profile} profile`, '');
  L.push(`Generated ${rep.meta.generatedAt} · Node ${rep.meta.node} · ${rep.meta.arch} · ${rep.meta.cpu} (${rep.meta.cores} cores, ${rep.meta.totalMemMB} MB RAM)`);
  L.push(`Corpus: ${rep.meta.corpus.docs} docs / ${rep.meta.corpus.queries} queries · hybrid RRF k=${rep.meta.rrfK}`, '');
  L.push('## Performance (model × threads)', '');
  L.push('| model | artifact | threads | cold load ms | p50 ms | p95 ms | bulk docs/s | peak RSS MB | RSS after unload | CPU % |');
  L.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const r of rep.results) {
    L.push(`| ${r.label} | ${r.quant} | ${r.threads} | ${r.coldLoadMs} | ${r.latencyMs.p50} | ${r.latencyMs.p95} | ${r.bulk.docsPerSec} | ${r.rss.peakMB} | 0 (process exit; parent ${r.rss.parentAfterExitMB} MB) | ${r.cpuPct} |`);
  }
  L.push('', '## Retrieval quality', '');
  L.push('### FTS5 baseline (unicode61 remove_diacritics 2 + trigram)', '');
  L.push(`Overall: recall@1 ${pct(rep.fts.overall.recall1)} · recall@5 ${pct(rep.fts.overall.recall5)} · MRR@10 ${rep.fts.overall.mrr10.toFixed(3)}`, '');
  L.push('| query type | n | R@1 | R@5 | MRR@10 |', '|---|---:|---:|---:|---:|');
  for (const [t, v] of Object.entries(rep.fts.byType)) L.push(`| ${t} | ${v.n} | ${pct(v.recall1)} | ${pct(v.recall5)} | ${v.mrr10.toFixed(3)} |`);
  L.push('', '### Vector-only and hybrid (per model × dim)', '');
  L.push('| model | dim | vec R@1 | vec R@5 | vec MRR | hyb R@1 | hyb R@5 | hyb MRR |');
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const r of rep.results) {
    for (const dim of Object.keys(r.quality)) {
      const q = r.quality[dim];
      L.push(`| ${r.label} (t=${r.threads}) | ${dim} | ${pct(q.vector.overall.recall1)} | ${pct(q.vector.overall.recall5)} | ${q.vector.overall.mrr10.toFixed(3)} | ${pct(q.hybrid.overall.recall1)} | ${pct(q.hybrid.overall.recall5)} | ${q.hybrid.overall.mrr10.toFixed(3)} |`);
    }
  }
  L.push('', '> Recommendation is authored in the lane report after reviewing these numbers.', '');
  return L.join('\n');
}
