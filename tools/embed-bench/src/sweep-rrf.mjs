// RRF default sweep for the shipped recall settings: ftsTopN × vectorWeight.
// Runs the quality corpus through ONE model (Granite int8 by default) and scores
// weighted RRF (k=60) for every grid cell. Dev-only; not a product dependency.
//
// Usage: node src/sweep-rrf.mjs [--slug granite-97m-r2] [--threads 2]
//        [--out /path/rrf-sweep] [--corpus DIR]
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { buildFts, evaluate, RRF_K } from './engine/quality.mjs';

const here = dirname(new URL(import.meta.url).pathname);
const registry = JSON.parse(readFileSync(join(here, '..', 'models.json'), 'utf8'));

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}
const slug = arg('slug', 'granite-97m-r2');
const threads = Number(arg('threads', 2));
const stableCorpus = join(homedir(), '.cache', 'enpoi-embed-bench', 'corpus');
const corpusDir = arg('corpus', existsSync(join(stableCorpus, 'embed-queries.json')) ? stableCorpus : join(homedir(), 'context-bench-corpus'));
const outPrefix = arg('out', join(here, '..', 'rrf-sweep'));

const docs = JSON.parse(readFileSync(join(corpusDir, 'embed-docs.json'), 'utf8'));
const queries = JSON.parse(readFileSync(join(corpusDir, 'embed-queries.json'), 'utf8')).queries;
const model = registry.models.find((m) => m.slug === slug && (m.variant || 'default') === 'default');
if (!model) throw new Error(`unknown model ${slug}`);

function runChild() {
  return new Promise((resolve, reject) => {
    const args = [join(here, 'bench-child.mjs'), '--slug', slug, '--threads', String(threads), '--corpus', corpusDir];
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`child exit ${code}: ${err.slice(-800)}`));
      try { resolve(JSON.parse(out)); } catch (e) { reject(new Error(`bad child JSON: ${e.message}`)); }
    });
  });
}

/** Weighted RRF: FTS truncated to topN, vector list weighted by vectorWeight. */
function weightedRanking(ftsRanked, vectorRanked, ftsTopN, vectorWeight) {
  const score = new Map();
  ftsRanked.slice(0, ftsTopN).forEach((id, i) => score.set(id, (score.get(id) || 0) + 1 / (RRF_K + i + 1)));
  vectorRanked.forEach((id, i) => score.set(id, (score.get(id) || 0) + vectorWeight / (RRF_K + i + 1)));
  return [...score.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0]);
}

const fts = buildFts(docs);
const ftsRanks = queries.map((q) => fts.rank(q.query));
process.stderr.write(`[sweep] ${slug} threads=${threads} docs=${docs.length} queries=${queries.length}\n`);
const child = await runChild();
const dims = Object.keys(child.rankings || {});
if (dims.length === 0) throw new Error('child returned no rankings');

const ftsTopNs = [10, 20, 50];
const vectorWeights = [1, 1.5, 2];
const rows = [];
for (const dim of dims) {
  const vecRanks = child.rankings[dim];
  for (const ftsTopN of ftsTopNs) {
    for (const vectorWeight of vectorWeights) {
      const ranks = vecRanks.map((vr, i) => weightedRanking(ftsRanks[i], vr, ftsTopN, vectorWeight));
      const quality = evaluate(ranks, queries);
      rows.push({ dim: Number(dim), ftsTopN, vectorWeight, overall: quality.overall, byType: quality.byType });
    }
  }
}

// Rank by recall@5, then MRR@10, then recall@1.
rows.sort((a, b) => (b.overall.recall5 - a.overall.recall5) || (b.overall.mrr10 - a.overall.mrr10) || (b.overall.recall1 - a.overall.recall1));
const best = rows[0];

const report = {
  meta: {
    generatedAt: new Date().toISOString(),
    model: { slug, variant: model.variant || 'default', quant: model.quant, dims: dims.map(Number) },
    threads,
    corpus: { docs: docs.length, queries: queries.length },
    rrfK: RRF_K,
    grid: { ftsTopN: ftsTopNs, vectorWeight: vectorWeights },
    ftsBaseline: evaluate(ftsRanks, queries).overall,
  },
  best,
  rows,
};
mkdirSync(dirname(outPrefix), { recursive: true });
writeFileSync(`${outPrefix}.json`, JSON.stringify(report, null, 2));

const pct = (x) => `${(x * 100).toFixed(1)}%`;
const lines = [];
lines.push(`# Recall RRF default sweep — ${model.quant} (${slug})`, '');
lines.push(`Generated ${report.meta.generatedAt} · threads ${threads} · ${docs.length} docs / ${queries.length} queries · RRF k=${RRF_K}`, '');
lines.push('Weighted hybrid = FTS list truncated to `ftsTopN`, vector list weighted `vectorWeight`.', '');
lines.push('| ftsTopN | vectorWeight | R@1 | R@5 | MRR@10 |');
lines.push('|---:|---:|---:|---:|---:|');
for (const row of rows) {
  lines.push(`| ${row.ftsTopN} | ${row.vectorWeight} | ${pct(row.overall.recall1)} | ${pct(row.overall.recall5)} | ${row.overall.mrr10.toFixed(3)} |`);
}
lines.push('', `FTS-only baseline: R@5 ${pct(report.meta.ftsBaseline.recall5)} · MRR ${report.meta.ftsBaseline.mrr10.toFixed(3)}.`, '');
lines.push(`**Best: ftsTopN=${best.ftsTopN}, vectorWeight=${best.vectorWeight}** — R@5 ${pct(best.overall.recall5)}, MRR ${best.overall.mrr10.toFixed(3)}.`, '');
writeFileSync(`${outPrefix}.md`, lines.join('\n'));
process.stderr.write(lines.slice(4, 16).join('\n') + '\n');
process.stderr.write(`[sweep] wrote ${outPrefix}.json and .md\n`);
