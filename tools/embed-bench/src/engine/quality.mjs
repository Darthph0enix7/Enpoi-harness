// Retrieval quality: FTS5 (unicode61 remove_diacritics 2 + trigram), dense vectors,
// and hybrid Reciprocal Rank Fusion (k=60). Pure Node, uses the built-in node:sqlite.
import { DatabaseSync } from 'node:sqlite';

const RRF_K = 60;

function tokens(str) {
  return (str.toLowerCase().match(/[a-z0-9_]+/g) || []);
}

function ftsMatchString(str, minLen) {
  const seen = new Set();
  const parts = [];
  for (const t of tokens(str)) {
    if (t.length < minLen || seen.has(t)) continue;
    seen.add(t);
    parts.push(`"${t}"`);
    if (parts.length >= 24) break;
  }
  return parts.join(' OR ');
}

export function buildFts(docs) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA journal_mode = OFF');
  db.exec('CREATE TABLE docs (id TEXT PRIMARY KEY, text TEXT)');
  db.exec(`CREATE VIRTUAL TABLE fts_uni USING fts5(id UNINDEXED, text, tokenize="unicode61 remove_diacritics 2")`);
  db.exec(`CREATE VIRTUAL TABLE fts_tri USING fts5(id UNINDEXED, text, tokenize=trigram)`);
  const insDoc = db.prepare('INSERT INTO docs(id, text) VALUES (?, ?)');
  const insUni = db.prepare('INSERT INTO fts_uni(id, text) VALUES (?, ?)');
  const insTri = db.prepare('INSERT INTO fts_tri(id, text) VALUES (?, ?)');
  db.exec('BEGIN');
  for (const d of docs) {
    insDoc.run(d.id, d.text);
    insUni.run(d.id, d.text);
    insTri.run(d.id, d.text);
  }
  db.exec('COMMIT');
  const qUni = db.prepare('SELECT id FROM fts_uni WHERE fts_uni MATCH ? ORDER BY bm25(fts_uni) LIMIT 100');
  const qTri = db.prepare('SELECT id FROM fts_tri WHERE fts_tri MATCH ? ORDER BY bm25(fts_tri) LIMIT 100');
  function rank(query) {
    const uniStr = ftsMatchString(query, 2);
    const triStr = ftsMatchString(query, 3);
    let uni = [];
    let tri = [];
    try { if (uniStr) uni = qUni.all(uniStr).map((r) => r.id); } catch { /* malformed MATCH */ }
    try { if (triStr) tri = qTri.all(triStr).map((r) => r.id); } catch { /* malformed MATCH */ }
    // Fuse the lexical views so exact identifiers (trigram) and stemmed words (unicode61) both count.
    return rrf([uni, tri]);
  }
  return { rank, db };
}

export function rrf(lists, k = RRF_K) {
  const score = new Map();
  for (const list of lists) {
    for (let i = 0; i < list.length; i++) {
      const id = list[i];
      score.set(id, (score.get(id) || 0) + 1 / (k + i + 1));
    }
  }
  return [...score.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0]);
}

function scoreOne(ranked, relevant) {
  const rel = new Set(relevant);
  const top1 = ranked[0];
  const top5 = ranked.slice(0, 5);
  let rr = 0;
  for (let i = 0; i < Math.min(10, ranked.length); i++) {
    if (rel.has(ranked[i])) { rr = 1 / (i + 1); break; }
  }
  return {
    recall1: top1 && rel.has(top1) ? 1 : 0,
    recall5: top5.some((id) => rel.has(id)) ? 1 : 0,
    mrr10: rr,
  };
}

export function evaluate(rankings, queries) {
  // rankings: array (aligned with queries) of ranked id arrays.
  const byType = new Map();
  let n = 0;
  const agg = () => ({ n: 0, recall1: 0, recall5: 0, mrr10: 0 });
  const total = agg();
  for (let i = 0; i < queries.length; i++) {
    const s = scoreOne(rankings[i] || [], queries[i].relevant);
    const t = queries[i].type;
    if (!byType.has(t)) byType.set(t, agg());
    const a = byType.get(t);
    for (const k of ['recall1', 'recall5', 'mrr10']) { a[k] += s[k]; total[k] += s[k]; }
    a.n++; total.n++; n++;
  }
  const norm = (a) => ({
    n: a.n,
    recall1: a.n ? +(a.recall1 / a.n).toFixed(4) : 0,
    recall5: a.n ? +(a.recall5 / a.n).toFixed(4) : 0,
    mrr10: a.n ? +(a.mrr10 / a.n).toFixed(4) : 0,
  });
  return { overall: norm(total), byType: Object.fromEntries([...byType.entries()].map(([k, v]) => [k, norm(v)])) };
}

export function hybridRanking(ftsRanked, vectorRanked) {
  return rrf([ftsRanked, vectorRanked]);
}

export { RRF_K };
