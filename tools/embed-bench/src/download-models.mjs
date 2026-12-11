// Download the pinned ONNX artifacts + tokenizer assets for the embedding bench.
// Dev-only tool. Files land under $ENPOI_EMBED_BENCH_CACHE (default ~/.cache/enpoi-embed-bench).
import { createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { readFileSync } from 'node:fs';

const here = dirname(new URL(import.meta.url).pathname);
const registry = JSON.parse(readFileSync(join(here, '..', 'models.json'), 'utf8'));
const cacheRoot = process.env.ENPOI_EMBED_BENCH_CACHE
  ? process.env.ENPOI_EMBED_BENCH_CACHE
  : join(homedir(), '.cache', registry.cacheDir);
const token = process.env.HF_TOKEN || process.env.HUGGING_FACE_HUB_TOKEN || '';

// De-duplicate (repo, revision, path) across variants.
const jobs = new Map();
for (const m of registry.models) {
  const dir = join(cacheRoot, m.slug);
  for (const path of m.files) {
    const key = `${m.modelId}@${m.revision}/${path}`;
    if (!jobs.has(key)) jobs.set(key, { repo: m.modelId, revision: m.revision, path, dir, key });
  }
}

async function headSize(url) {
  const res = await fetch(url, { method: 'HEAD', redirect: 'follow', headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) return null;
  const n = Number(res.headers.get('content-length') || 0);
  return n > 0 ? n : null;
}

async function download(job) {
  const dest = join(job.dir, job.path);
  const url = `https://huggingface.co/${job.repo}/resolve/${job.revision}/${job.path}`;
  mkdirSync(dirname(dest), { recursive: true });
  const expected = await headSize(url);
  if (existsSync(dest) && expected && statSync(dest).size === expected) {
    console.log(`skip   ${job.path} (${expected} bytes)`);
    return { ...job, bytes: expected, skipped: true };
  }
  const tmp = `${dest}.part`;
  console.log(`fetch  ${job.key}`);
  const res = await fetch(url, { redirect: 'follow', headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
  const got = statSync(tmp).size;
  if (expected && got !== expected) {
    unlinkSync(tmp);
    throw new Error(`size mismatch ${job.path}: expected ${expected} got ${got}`);
  }
  renameSync(tmp, dest);
  console.log(`ok     ${job.path} (${got} bytes)`);
  return { ...job, bytes: got };
}

const concurrency = Number(process.env.DL_CONCURRENCY || 4);
const queue = [...jobs.values()];
const results = [];
async function worker() {
  while (queue.length) {
    const job = queue.shift();
    try { results.push(await download(job)); }
    catch (e) { console.error(`FAIL   ${job.key}: ${e.message}`); process.exitCode = 1; }
  }
}
await Promise.all(Array.from({ length: concurrency }, worker));

// Verify declared artifact sizes.
let bad = 0;
for (const m of registry.models) {
  if (!m.artifactBytes) continue;
  const f = join(cacheRoot, m.slug, m.artifact);
  if (!existsSync(f)) { console.error(`MISSING artifact ${m.slug}/${m.artifact}`); bad++; continue; }
  const sz = statSync(f).size;
  if (m.artifactBytes && sz !== m.artifactBytes) { console.error(`SIZE MISMATCH ${m.slug}/${m.artifact}: ${sz} != ${m.artifactBytes}`); bad++; }
  if (m.dataBytes) {
    const df = join(cacheRoot, m.slug, `${m.artifact}_data`);
    if (!existsSync(df)) { console.error(`MISSING external data ${m.slug}/${m.artifact}_data`); bad++; }
    else { const ds = statSync(df).size; if (ds !== m.dataBytes) { console.error(`SIZE MISMATCH ${m.slug}/${m.artifact}_data: ${ds} != ${m.dataBytes}`); bad++; } }
  }
}
console.log(`\n${results.length} files, cache=${cacheRoot}`);
if (bad) { console.error(`${bad} artifact verification failure(s)`); process.exit(1); }
console.log('all declared artifact sizes verified');
