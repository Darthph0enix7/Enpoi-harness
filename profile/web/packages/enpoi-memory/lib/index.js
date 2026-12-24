// src/index.ts
import Schema from "@deepseek-ai/schemastery";

// src/config.ts
var MEMORY_CONFIG_DEFAULTS = {
  compactionFacts: true,
  compactionFactsIncludeChildSessions: false,
  compactionFactsMax: 12,
  compactionFactsNearDuplicate: 0.8,
  scopeCompactionFactsToWorkspace: true,
  factMaxChars: 8e3
};
function clamp(value, fallback, min, max) {
  return typeof value === "number" && !Number.isNaN(value) ? Math.min(max, Math.max(min, value)) : fallback;
}
function resolveMemoryConfig(config) {
  const d = MEMORY_CONFIG_DEFAULTS;
  return {
    compactionFacts: typeof config?.compactionFacts === "boolean" ? config.compactionFacts : d.compactionFacts,
    compactionFactsIncludeChildSessions: typeof config?.compactionFactsIncludeChildSessions === "boolean" ? config.compactionFactsIncludeChildSessions : d.compactionFactsIncludeChildSessions,
    compactionFactsMax: Math.trunc(clamp(config?.compactionFactsMax, d.compactionFactsMax, 1, 40)),
    compactionFactsNearDuplicate: clamp(config?.compactionFactsNearDuplicate, d.compactionFactsNearDuplicate, 0.5, 1),
    scopeCompactionFactsToWorkspace: typeof config?.scopeCompactionFactsToWorkspace === "boolean" ? config.scopeCompactionFactsToWorkspace : d.scopeCompactionFactsToWorkspace,
    factMaxChars: Math.trunc(clamp(config?.factMaxChars, d.factMaxChars, 100, 5e4))
  };
}

// src/compaction-facts.ts
import {
  parseDurableFacts
} from "@deepseek-ai/dsh-compaction-basic/durable-facts";

// src/retriever.ts
import { readOrchestrationDocument } from "dsh-enpoi-contracts";
var MEMORY_PARAM_DEFAULTS = {
  retrieverTopK: 20,
  retrieverCharBudget: 2e4,
  retrieverItemChars: 4e3,
  getMaxIds: 100
};
function getMemoryParams(ctx) {
  const d = MEMORY_PARAM_DEFAULTS;
  try {
    const settings = ctx?.get?.("settings");
    const doc = readOrchestrationDocument(settings);
    const p = doc?.parameters?.memory;
    if (p === void 0 || typeof p !== "object") return d;
    const clamp2 = (v, fallback, min, max) => typeof v === "number" && !Number.isNaN(v) ? Math.min(max, Math.max(min, v)) : fallback;
    return {
      retrieverTopK: clamp2(p.retrieverTopK, d.retrieverTopK, 1, 50),
      retrieverCharBudget: clamp2(p.retrieverCharBudget, d.retrieverCharBudget, 200, 2e5),
      retrieverItemChars: clamp2(p.retrieverItemChars, d.retrieverItemChars, 200, 5e4),
      getMaxIds: clamp2(p.getMaxIds, d.getMaxIds, 1, 500)
    };
  } catch {
    return d;
  }
}
function getOriginWeight(origin, trust) {
  if (trust === "operator" || origin === "orchestrator") return 1.5;
  if (origin.startsWith("worker")) return 1.2;
  if (origin === "keeper") return 1;
  if (origin === "legacy") return 1;
  return 1;
}
var CATEGORY_BOOST = {
  RULES: 1.4,
  CONSTRAINTS: 1.3,
  ARCHITECTURE: 1.2,
  NAMING: 1.1,
  CONFIG_VALUES: 1,
  PROJECT: 0.9
};
function compactionScopeClause(scope) {
  if (scope === void 0 || !scope.scopeCompaction) return { sql: "", params: [] };
  return {
    sql: `(c.origin != 'compaction' OR (json_valid(c.provenance) AND json_extract(c.provenance, '$.cwd') = ?))`,
    params: [scope.cwd ?? ""]
  };
}
function sanitizeFtsQuery(query) {
  const terms = queryTerms(query);
  if (terms.length === 0) return "";
  return terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" AND ");
}
function rawTokens(text) {
  return text.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).map((t) => t.trim()).filter((t) => t.length >= 2);
}
var QUERY_STOPWORDS = /* @__PURE__ */ new Set([
  "a",
  "about",
  "after",
  "again",
  "all",
  "also",
  "an",
  "and",
  "any",
  "are",
  "as",
  "at",
  "be",
  "been",
  "being",
  "both",
  "but",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "each",
  "few",
  "for",
  "from",
  "further",
  "had",
  "has",
  "have",
  "having",
  "he",
  "her",
  "here",
  "hers",
  "him",
  "his",
  "how",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "just",
  "may",
  "me",
  "might",
  "more",
  "most",
  "must",
  "my",
  "no",
  "not",
  "now",
  "of",
  "off",
  "on",
  "once",
  "only",
  "or",
  "other",
  "our",
  "out",
  "over",
  "own",
  "same",
  "she",
  "should",
  "so",
  "some",
  "such",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "to",
  "too",
  "under",
  "up",
  "us",
  "very",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your"
]);
function scoringTokens(text) {
  return text.toLowerCase().normalize("NFD").replace(new RegExp("\\p{M}+", "gu"), "").split(/[^\p{L}\p{N}]+/u).filter((token) => token.length > 0);
}
function queryRankTokens(query) {
  return scoringTokens(query).filter((token) => !QUERY_STOPWORDS.has(token));
}
function dedupeTerms(terms) {
  const seen = /* @__PURE__ */ new Set();
  const unique = [];
  for (const term of terms) {
    if (seen.has(term)) continue;
    seen.add(term);
    unique.push(term);
  }
  return unique;
}
var MAX_COVERAGE_FALLBACK_TERMS = 12;
function quotedTerm(term) {
  return `"${term.replace(/"/g, "")}"`;
}
function coverageFallbackMatch(terms) {
  const quoted = terms.map(quotedTerm);
  const pairs = [];
  for (let left = 0; left < quoted.length; left += 1) {
    for (let right = left + 1; right < quoted.length; right += 1) {
      pairs.push(`(${quoted[left]} AND ${quoted[right]})`);
    }
  }
  return pairs.join(" OR ");
}
function queryTerms(query) {
  const seen = /* @__PURE__ */ new Set();
  const terms = [];
  for (const token of rawTokens(query)) {
    if (QUERY_STOPWORDS.has(token) || seen.has(token)) continue;
    seen.add(token);
    terms.push(token);
  }
  return terms;
}
function tokenSet(text) {
  return new Set(rawTokens(text));
}
function jaccard(left, right) {
  const a = tokenSet(left);
  const b = tokenSet(right);
  if (a.size === 0 && b.size === 0) return 1;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}
function ftsRows(db, match, scope, candidateLimit) {
  const filter = compactionScopeClause(scope);
  return db.prepare(`
    SELECT c.*, bm25(claims_fts) AS rank
    FROM claims_fts JOIN claims c ON c.rowid = claims_fts.rowid
    WHERE claims_fts MATCH ? AND c.state IN ('committed','tentative')${filter.sql === "" ? "" : ` AND ${filter.sql}`}
    ORDER BY rank LIMIT ?
  `).all(match, ...filter.params, candidateLimit);
}
var PROJECT_MATCH_BOOST = 1.1;
var PROJECT_MISMATCH_FACTOR = 0.95;
var RECENCY_TIE_BOOST = 0.05;
var PHRASE_SCORE_BOOST = 1.5;
var COVERAGE_SCORE_WEIGHT = 2;
function provenanceCwd(provenance) {
  if (provenance === "") return void 0;
  try {
    const parsed = JSON.parse(provenance);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return void 0;
    const cwd = parsed.cwd;
    return typeof cwd === "string" && cwd.trim() !== "" ? cwd : void 0;
  } catch {
    return void 0;
  }
}
function projectFactor(provenance, scopeCwd) {
  if (scopeCwd === void 0 || scopeCwd === "") return 1;
  const cwd = provenanceCwd(provenance);
  if (cwd === void 0) return 1;
  return cwd === scopeCwd ? PROJECT_MATCH_BOOST : PROJECT_MISMATCH_FACTOR;
}
function recencyFactor(stamp, oldest, newest) {
  if (newest <= oldest) return 1;
  return 1 + RECENCY_TIE_BOOST * ((stamp - oldest) / (newest - oldest));
}
function searchMemory(db, query, limit = 20, scope) {
  const rankTerms = queryRankTokens(query);
  const terms = dedupeTerms(rankTerms);
  const match = sanitizeFtsQuery(query);
  if (match === "" || terms.length === 0) return [];
  if (!Number.isFinite(limit) || limit < 1) return [];
  const take = Math.floor(limit);
  const candidateLimit = Math.max(200, take * 5);
  let rows = ftsRows(db, match, scope, candidateLimit);
  if (rows.length === 0 && terms.length > 1) {
    const fallbackTerms = terms.slice(0, MAX_COVERAGE_FALLBACK_TERMS);
    const orMatch = terms.length === 2 ? fallbackTerms.map(quotedTerm).join(" OR ") : coverageFallbackMatch(fallbackTerms);
    rows = ftsRows(db, orMatch, scope, candidateLimit);
    if (rows.length === 0 && terms.length > 2) {
      rows = ftsRows(db, fallbackTerms.map(quotedTerm).join(" OR "), scope, candidateLimit);
    }
  }
  if (rows.length === 0) return [];
  const phrase = rankTerms.join(" ");
  const stamps = rows.map((row) => row.committed_at ?? row.created_at);
  const oldest = Math.min(...stamps);
  const newest = Math.max(...stamps);
  return rows.map((row) => {
    const factTokens = scoringTokens(row.fact);
    const factTermSet = new Set(factTokens);
    const matched = terms.reduce((count, term) => count + (factTermSet.has(term) ? 1 : 0), 0);
    const coverage = matched / terms.length;
    const exactPhrase = ` ${factTokens.join(" ")} `.includes(` ${phrase} `);
    const stamp = row.committed_at ?? row.created_at;
    const relevance = -row.rank * getOriginWeight(row.origin, row.source_trust) * (CATEGORY_BOOST[row.category] ?? 1);
    return {
      ...row,
      matched,
      exactPhrase,
      stamp,
      score: relevance * (1 + COVERAGE_SCORE_WEIGHT * coverage) * (exactPhrase ? PHRASE_SCORE_BOOST : 1) * projectFactor(row.provenance, scope?.cwd) * recencyFactor(stamp, oldest, newest)
    };
  }).sort((a, b) => b.matched - a.matched || Number(b.exactPhrase) - Number(a.exactPhrase) || b.score - a.score || b.stamp - a.stamp).slice(0, take);
}
function nearDuplicateRows(db, fact, scope) {
  const terms = [...tokenSet(fact)];
  if (terms.length === 0) return [];
  const match = terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
  const filter = compactionScopeClause(scope);
  try {
    return db.prepare(`
      SELECT c.id, c.fact FROM claims_fts JOIN claims c ON c.rowid = claims_fts.rowid
      WHERE claims_fts MATCH ? AND c.state IN ('committed','tentative')${filter.sql === "" ? "" : ` AND ${filter.sql}`}
      ORDER BY c.created_at DESC LIMIT 50
    `).all(match, ...filter.params);
  } catch {
    return [];
  }
}
function nearDuplicateCandidates(db, fact, scope) {
  return nearDuplicateRows(db, fact, scope).map((row) => row.fact);
}
function closestNearDuplicate(db, fact, scope, threshold, excludeId) {
  let best;
  for (const row of nearDuplicateRows(db, fact, scope)) {
    if (row.id === excludeId) continue;
    const similarity = jaccard(row.fact, fact);
    if (similarity < threshold) continue;
    if (best === void 0 || similarity > best.similarity) best = { id: row.id, fact: row.fact, similarity };
  }
  return best;
}
function memoryTruncationMarker(id) {
  return `
[truncated, expand with memory_get id=${id}]`;
}
function truncateMemoryExcerpt(fact, id, maxChars) {
  if (!Number.isFinite(maxChars) || fact.length <= maxChars) return fact;
  const marker = memoryTruncationMarker(id);
  const limit = Math.floor(maxChars);
  if (limit <= marker.length) return marker.trimStart();
  return `${fact.slice(0, limit - marker.length).trimEnd()}${marker}`;
}
function fitHitsToExcerptBudget(hits, budget, itemChars) {
  if (hits.length === 0) return { hits: [], omitted: 0 };
  const limit = Number.isFinite(budget) && budget > 0 ? Math.floor(budget) : 0;
  const itemLimit = Number.isFinite(itemChars) && itemChars > 0 ? Math.floor(itemChars) : Number.POSITIVE_INFINITY;
  const kept = [];
  let used = 0;
  for (const hit of hits) {
    const cap = kept.length === 0 && limit > 0 ? Math.min(itemLimit, limit) : itemLimit;
    const fact = truncateMemoryExcerpt(hit.fact, hit.id, cap);
    const cost = fact.length;
    if (kept.length > 0 && used + cost > limit) break;
    kept.push({ ...hit, fact });
    used += cost;
  }
  return { hits: kept, omitted: hits.length - kept.length };
}

// src/secret-guard.ts
var SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{12,}/u,
  /\bghp_[A-Za-z0-9]{16,}/u,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/u,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/u,
  /\bBearer\s+\S{12,}/iu,
  /(?<=(?:api(?:_|-)?key|token|secret|password|passwd|authorization)"?\s*[=:]\s*"?)[^\s,;'"]{6,}/iu
];
function containsSecret(text) {
  if (typeof text !== "string" || text.length === 0) return false;
  try {
    return SECRET_PATTERNS.some((pattern) => pattern.test(text));
  } catch {
    return false;
  }
}

// src/session-authority.ts
function classifySessionAuthority(header) {
  if (header === void 0 || header === null || typeof header !== "object" || Array.isArray(header)) {
    return { kind: "missing" };
  }
  const rawParent = header.parentSession;
  const hasParentField = rawParent !== void 0;
  const usableParent = typeof rawParent === "string" && rawParent.trim() !== "" ? rawParent : void 0;
  const rawOrigin = header.origin;
  const isSubagentOrigin = rawOrigin === "subagent";
  const hasUnexpectedOrigin = rawOrigin !== void 0 && !isSubagentOrigin;
  const rawDepth = header.delegationDepth;
  const isValidDepth = typeof rawDepth === "number" && Number.isSafeInteger(rawDepth) && rawDepth >= 0;
  const hasInvalidDepth = rawDepth !== void 0 && !isValidDepth;
  const hasPositiveDepth = isValidDepth && rawDepth > 0;
  const rawSeeded = header.isSeeded;
  const hasInvalidSeeded = rawSeeded !== void 0 && typeof rawSeeded !== "boolean";
  const depth = hasPositiveDepth ? rawDepth : 1;
  if (hasUnexpectedOrigin || hasInvalidDepth || hasInvalidSeeded) {
    return {
      kind: "delegated",
      ...usableParent !== void 0 ? { parentSessionId: usableParent } : {},
      depth,
      reason: "ambiguous session lineage"
    };
  }
  if (hasParentField && usableParent === void 0) {
    return {
      kind: "delegated",
      depth,
      reason: "unusable parentSession"
    };
  }
  if (isSubagentOrigin || hasPositiveDepth) {
    return {
      kind: "delegated",
      ...usableParent !== void 0 ? { parentSessionId: usableParent } : {},
      depth,
      reason: usableParent === void 0 ? isSubagentOrigin ? "subagent origin without usable parentSession" : "positive delegationDepth without usable parentSession" : isSubagentOrigin ? "subagent origin" : "positive delegationDepth"
    };
  }
  if (usableParent !== void 0) {
    if (rawSeeded === true) return { kind: "root" };
    return {
      kind: "delegated",
      parentSessionId: usableParent,
      depth,
      reason: "parentSession without seed lineage"
    };
  }
  return { kind: "root" };
}
function isDelegatedSession(header) {
  return classifySessionAuthority(header).kind !== "root";
}

// src/compaction-facts.ts
var CATEGORY_BY_KIND = {
  decision: "ARCHITECTURE",
  constraint: "PROJECT",
  requirement: "PROJECT",
  fact: "PROJECT"
};
function summaryText(summary) {
  if (!Array.isArray(summary)) return "";
  let text = "";
  for (const block of summary) {
    if (block !== null && typeof block === "object" && block.type === "text") {
      const value = block.text;
      if (typeof value === "string") text += value;
    }
  }
  return text;
}
function keyOf(sessionId, compactionId) {
  return `${sessionId}\0${compactionId}`;
}
function registerCompactionFacts(ctx, db, pipeline, config) {
  const held = /* @__PURE__ */ new Map();
  const warned = /* @__PURE__ */ new Set();
  let disposed = false;
  const warnOnce = (key, detail) => {
    if (warned.has(key)) return;
    warned.add(key);
    try {
      const message = detail instanceof Error ? detail.message : String(detail);
      ctx.logger?.warn(`enpoi-memory: compaction facts for ${key.replace("\0", "/")} skipped: ${message}`);
    } catch {
    }
  };
  const write = async (record) => {
    const key = keyOf(record.sessionId, record.compactionId);
    try {
      if (disposed) return;
      const scope = { cwd: record.cwd, scopeCompaction: config.scopeCompactionFactsToWorkspace };
      const threshold = config.compactionFactsNearDuplicate;
      const accepted = [];
      for (const fact of record.facts) {
        if (containsSecret(fact.text)) continue;
        if (accepted.some((claim) => jaccard(claim.fact, fact.text) >= threshold)) continue;
        const existing = nearDuplicateCandidates(db, fact.text, scope);
        if (existing.some((text) => jaccard(text, fact.text) >= threshold)) continue;
        accepted.push({ fact: fact.text, category: CATEGORY_BY_KIND[fact.kind], tags: `compaction ${fact.kind}` });
      }
      if (accepted.length === 0) return;
      const provenance = JSON.stringify({
        source: "compaction",
        sessionId: record.sessionId,
        compactionId: record.compactionId,
        cwd: record.cwd,
        shadowedRange: { start: record.shadowedRange.start, end: record.shadowedRange.end },
        summaryRoute: `${record.provider}/${record.model}`
      });
      const options = { origin: "compaction", trust: "untrusted_external", provenance };
      await pipeline.intake(accepted, options);
    } catch (error) {
      warnOnce(key, error);
    }
  };
  const onSummary = (session, event) => {
    if (!config.compactionFacts) return;
    const data = event.data;
    if (data.summarizationFailure !== void 0 && data.provider === "" && data.model === "") return;
    if (isDelegatedSession(session.header) && !config.compactionFactsIncludeChildSessions) return;
    const facts = parseDurableFacts(summaryText(data.summary)).slice(0, config.compactionFactsMax);
    if (facts.length === 0) return;
    held.set(keyOf(session.id, data.compactionId), {
      sessionId: session.id,
      compactionId: data.compactionId,
      cwd: session.header.cwd ?? "",
      shadowedRange: { start: data.shadowedRange.start, end: data.shadowedRange.end },
      provider: data.provider,
      model: data.model,
      facts
    });
  };
  const onEnd = (session, event) => {
    const key = keyOf(session.id, event.data.compactionId);
    const record = held.get(key);
    if (record === void 0) return;
    held.delete(key);
    if (event.data.error !== void 0) return;
    setImmediate(() => {
      void write(record);
    });
  };
  ctx.on("session/event", (session, event) => {
    try {
      if (event.type === "compaction/summary") onSummary(session, event);
      else if (event.type === "compaction/end") onEnd(session, event);
    } catch (error) {
      let key = "unknown";
      try {
        const compactionId = event.data?.compactionId;
        key = keyOf(session.id, String(compactionId ?? "unknown"));
      } catch {
      }
      warnOnce(key, error);
    }
  });
  ctx.on("session/disposed", (session) => {
    const prefix = `${session.id}\0`;
    for (const key of held.keys()) if (key.startsWith(prefix)) held.delete(key);
  });
  return () => {
    disposed = true;
    held.clear();
  };
}

// src/db.ts
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
var CATEGORIES = ["RULES", "ARCHITECTURE", "CONSTRAINTS", "CONFIG_VALUES", "NAMING", "PROJECT"];
var KEEPER_ALLOWED = /* @__PURE__ */ new Set(["ARCHITECTURE", "CONFIG_VALUES", "PROJECT"]);
var AUTOMATED_ORIGINS = /* @__PURE__ */ new Set(["keeper", "compaction"]);
function memoryDbPath() {
  return process.env.DSH_MEMORY_DB ?? path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), "memory.db");
}
var SCHEMA = `
CREATE TABLE IF NOT EXISTS claims (
  id TEXT PRIMARY KEY,
  fact TEXT NOT NULL,
  category TEXT NOT NULL,
  tags TEXT DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('tentative','committed','orphaned_cancelled','rescinded')),
  source_trust TEXT NOT NULL CHECK (source_trust IN ('operator','verified_execution','untrusted_external')),
  origin TEXT NOT NULL,
  provenance TEXT DEFAULT '',
  created_at INTEGER NOT NULL,
  committed_at INTEGER,
  supersedes TEXT,
  tombstone_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_claims_state ON claims(state);
CREATE INDEX IF NOT EXISTS idx_claims_category ON claims(category);

CREATE VIRTUAL TABLE IF NOT EXISTS claims_fts USING fts5(
  fact, content='claims', content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS claims_ai AFTER INSERT ON claims BEGIN
  INSERT INTO claims_fts(rowid, fact) VALUES (new.rowid, new.fact);
END;
CREATE TRIGGER IF NOT EXISTS claims_ad AFTER DELETE ON claims BEGIN
  INSERT INTO claims_fts(claims_fts, rowid, fact) VALUES ('delete', old.rowid, old.fact);
END;
CREATE TRIGGER IF NOT EXISTS claims_au AFTER UPDATE ON claims BEGIN
  INSERT INTO claims_fts(claims_fts, rowid, fact) VALUES ('delete', old.rowid, old.fact);
  INSERT INTO claims_fts(rowid, fact) VALUES (new.rowid, new.fact);
END;
`;
function isWalFallbackError(error) {
  const record = error;
  const text = [record?.errstr, record?.message].filter((value) => typeof value === "string").join(" ").toLowerCase();
  if (/sqlite_ioerr|sqlite_protocol|disk i\/o error|locking protocol|unable to open database file/u.test(text)) return true;
  if (typeof record?.code === "string" && /sqlite_(?:ioerr|protocol)/iu.test(record.code)) return true;
  if (typeof record?.errcode === "number") {
    const primary = record.errcode & 255;
    if (primary === 10 || primary === 15) return true;
  }
  return false;
}
function configureJournalMode(db, preferred = "WAL") {
  try {
    db.exec(`PRAGMA journal_mode=${preferred};`);
    return preferred;
  } catch (error) {
    if (!isWalFallbackError(error)) throw error;
    try {
      db.exec("PRAGMA journal_mode=DELETE;");
    } catch {
    }
    return "DELETE";
  }
}
function openMemoryDb() {
  const file = memoryDbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  configureJournalMode(db);
  db.exec("PRAGMA busy_timeout=5000;");
  db.exec(SCHEMA);
  return db;
}

// src/pipeline.ts
import { createHash } from "node:crypto";
function claimHash(fact, category) {
  return createHash("sha256").update(`${fact}::${category}`).digest("hex").slice(0, 12);
}
var Mutex = class {
  chain = Promise.resolve();
  run(fn) {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(() => void 0, () => void 0);
    return run;
  }
};
function makePipeline(db, options = {}) {
  const mutex = new Mutex();
  const requestedCap = options.factMaxChars;
  const factCap = typeof requestedCap === "number" && Number.isFinite(requestedCap) && requestedCap >= 100 ? Math.floor(requestedCap) : MEMORY_CONFIG_DEFAULTS.factMaxChars;
  function txn(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
      }
      throw err;
    }
  }
  function get(id) {
    return db.prepare("SELECT * FROM claims WHERE id = ?").get(id);
  }
  function stateOf(id) {
    return get(id)?.state;
  }
  async function intake(claims, opts) {
    return mutex.run(() => {
      const inserted = [];
      txn(() => {
        for (const c of claims) {
          const fact = String(c.fact ?? "").trim();
          if (fact.length === 0 || fact.length > factCap) continue;
          if (containsSecret(fact)) continue;
          let category = String(c.category ?? "PROJECT").toUpperCase();
          if (!CATEGORIES.includes(category)) category = "PROJECT";
          if (AUTOMATED_ORIGINS.has(opts.origin) && !KEEPER_ALLOWED.has(category)) category = "PROJECT";
          const hash = claimHash(fact, category);
          const existing = db.prepare("SELECT * FROM claims WHERE id = ?").get(`claim-${hash}`);
          if (existing !== void 0) {
            if (existing.state === "rescinded") {
              continue;
            }
            if (opts.trust === "operator" && existing.state !== "committed") {
              db.prepare(`UPDATE claims SET state = 'committed', source_trust = 'operator', origin = ?, committed_at = ? WHERE id = ?`).run(opts.origin, Date.now(), existing.id);
              inserted.push(get(existing.id));
              continue;
            }
            if (existing.state === "orphaned_cancelled" && opts.trust === "verified_execution" && opts.parentAborted !== true) {
              db.prepare(`UPDATE claims SET state = 'committed', source_trust = ?, origin = ?, committed_at = ? WHERE id = ?`).run(opts.trust, opts.origin, Date.now(), existing.id);
              inserted.push(get(existing.id));
              continue;
            }
            continue;
          }
          const owner = db.prepare(
            `SELECT id FROM claims WHERE fact = ? AND state = 'committed' AND source_trust = 'operator' LIMIT 1`
          ).get(fact);
          if (owner !== void 0 && opts.trust !== "operator") {
            continue;
          }
          const state = opts.parentAborted ? "orphaned_cancelled" : opts.trust === "untrusted_external" ? "tentative" : "committed";
          const now = Date.now();
          db.prepare(
            `INSERT INTO claims (id, fact, category, tags, state, source_trust, origin, provenance, created_at, committed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            `claim-${hash}`,
            fact,
            category,
            c.tags ?? "",
            state,
            opts.trust === "verified_execution" || opts.trust === "operator" ? opts.trust : "untrusted_external",
            opts.origin,
            opts.provenance ?? "",
            now,
            state === "committed" ? now : null
          );
          inserted.push(get(`claim-${hash}`));
        }
      });
      return inserted;
    });
  }
  async function graduate(id) {
    return mutex.run(() => {
      let out = null;
      txn(() => {
        const row = get(id);
        if (row === void 0 || row.state !== "tentative") return;
        db.prepare(`UPDATE claims SET state = 'committed', committed_at = ? WHERE id = ?`).run(Date.now(), id);
        out = get(id) ?? null;
      });
      return out;
    });
  }
  async function confirm(id) {
    return mutex.run(() => {
      let out = null;
      txn(() => {
        const row = get(id);
        if (row === void 0 || row.state !== "tentative") return;
        db.prepare(`UPDATE claims SET state = 'committed', source_trust = 'operator', committed_at = ? WHERE id = ?`).run(Date.now(), id);
        out = get(id) ?? null;
      });
      return out;
    });
  }
  async function rescind(id, reason) {
    return mutex.run(() => {
      let changed = false;
      txn(() => {
        const row = get(id);
        if (row === void 0) return;
        db.prepare(`UPDATE claims SET state = 'rescinded', tombstone_reason = ? WHERE id = ?`).run(reason ?? "", id);
        changed = true;
      });
      return changed;
    });
  }
  async function reconcileBoot() {
    return mutex.run(() => {
      let n = 0;
      txn(() => {
        const res = db.prepare(`
          UPDATE claims SET state = 'orphaned_cancelled'
          WHERE state = 'tentative'
            AND CASE
              WHEN json_valid(provenance) THEN
                COALESCE(
                  json_type(provenance) = 'object'
                  AND (
                    (
                      origin = 'compaction'
                      AND json_type(provenance, '$.source') = 'text'
                      AND json_extract(provenance, '$.source') = 'compaction'
                      AND json_type(provenance, '$.compactionId') = 'text'
                      AND length(trim(
                        json_extract(provenance, '$.compactionId'),
                        char(9) || char(10) || char(11) || char(12) || char(13) || ' '
                      )) > 0
                    )
                    OR
                    (
                      origin = 'keeper'
                      AND json_type(provenance, '$.source') = 'text'
                      AND json_extract(provenance, '$.source') = 'keeper'
                      AND json_type(provenance, '$.sessionId') = 'text'
                      AND length(trim(
                        json_extract(provenance, '$.sessionId'),
                        char(9) || char(10) || char(11) || char(12) || char(13) || ' '
                      )) > 0
                      AND json_type(provenance, '$.batchBasedOnSeq') = 'integer'
                      AND json_extract(provenance, '$.batchBasedOnSeq') >= 0
                      AND json_type(provenance, '$.settled') = 'true'
                    )
                    OR
                    (
                      (origin = 'worker' OR substr(origin, 1, 7) = 'worker:')
                      AND json_type(provenance, '$.source') = 'text'
                      AND json_extract(provenance, '$.source') = 'memory_save'
                      AND json_type(provenance, '$.sessionId') = 'text'
                      AND length(trim(
                        json_extract(provenance, '$.sessionId'),
                        char(9) || char(10) || char(11) || char(12) || char(13) || ' '
                      )) > 0
                      AND json_type(provenance, '$.settled') = 'true'
                    )
                  ),
                  0
                )
              ELSE 0
            END = 0
        `).run();
        n = Number(res?.changes ?? 0);
      });
      return n;
    });
  }
  function list(filter) {
    if (filter?.category !== void 0 && filter?.state !== void 0) {
      return db.prepare(`SELECT * FROM claims WHERE category = ? AND state = ? ORDER BY created_at DESC, rowid DESC`).all(filter.category, filter.state);
    }
    if (filter?.category !== void 0) {
      return db.prepare(`SELECT * FROM claims WHERE category = ? ORDER BY created_at DESC, rowid DESC`).all(filter.category);
    }
    if (filter?.state !== void 0) {
      return db.prepare(`SELECT * FROM claims WHERE state = ? ORDER BY created_at DESC, rowid DESC`).all(filter.state);
    }
    return db.prepare(`SELECT * FROM claims ORDER BY created_at DESC, rowid DESC LIMIT 200`).all();
  }
  return { intake, graduate, confirm, rescind, reconcileBoot, list, get, stateOf };
}

// src/tools.ts
function savedAt(claim) {
  const stamp = claim.committed_at ?? claim.created_at;
  const date = new Date(stamp);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10);
}
function renderFact(fact) {
  return /[\r\n]/.test(fact) ? JSON.stringify(fact) : fact;
}
var DELEGATED_SESSION_DENIED = "delegated_session_denied";
var ROOT_SESSION_REQUIRED = "root_session_required";
function rootOnlyDenial(exec, action) {
  const authority = classifySessionAuthority(exec?.agent?.session?.header);
  if (authority.kind === "missing") {
    return {
      code: ROOT_SESSION_REQUIRED,
      note: `Memory ${action} requires a trusted root session context; no database write was made.`
    };
  }
  if (authority.kind === "root") return void 0;
  return {
    code: DELEGATED_SESSION_DENIED,
    note: action === "confirmation" ? "Delegated sessions cannot confirm memory facts; the root session must accept the fact before it gains operator trust." : "Delegated sessions cannot rescind memory facts; the root session must decide whether to tombstone the fact."
  };
}
function memorySearchLimit(value, max) {
  if (value === void 0) return max;
  const requested = Number(value);
  if (!Number.isFinite(requested) || requested < 1) return max;
  return Math.min(max, Math.floor(requested));
}
function memorySaveAuthority(exec, authority) {
  const session = exec?.agent?.session;
  const header = session?.header;
  const role = header?.agentPreset?.trim();
  const provenance = {
    source: "memory_save",
    sessionId: session?.id ?? "",
    cwd: header?.cwd ?? ""
  };
  if (authority.kind === "root") {
    return { origin: "orchestrator", trust: "operator", provenance: JSON.stringify(provenance) };
  }
  provenance.parentSessionId = authority.parentSessionId ?? "";
  const agentRole = role !== void 0 && role !== "" ? role : "worker";
  provenance.agentRole = agentRole;
  provenance.settled = true;
  const callId = exec?.callId;
  if (typeof callId === "string" && callId !== "") provenance.callId = callId;
  return {
    origin: agentRole === "worker" ? "worker" : `worker:${agentRole}`,
    trust: "untrusted_external",
    provenance: JSON.stringify(provenance)
  };
}
function recallOf(ctx) {
  const get = ctx.get;
  if (typeof get !== "function") return void 0;
  const service = get.call(ctx, "contextRecall");
  return service !== void 0 && typeof service.search === "function" ? service : void 0;
}
function delegatedFacts(hits, limit) {
  return hits.slice(0, limit).map((hit) => ({
    id: hit.sourceId,
    category: "memory",
    origin: hit.actor ?? "recall",
    savedAt: typeof hit.createdAt === "string" ? hit.createdAt.slice(0, 10) : "",
    state: hit.status,
    trust: hit.status === "active" ? "operator" : "tentative",
    fact: hit.text
  }));
}
var FACT_ROW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "string" },
    category: { type: "string" },
    origin: { type: "string" },
    savedAt: { type: "string" },
    state: { type: "string" },
    trust: { type: "string" },
    fact: { type: "string" }
  },
  required: ["id", "fact"]
};
function registerMemoryTools(ctx, db, pipeline, config = resolveMemoryConfig(void 0)) {
  ctx.tools.register({
    name: "memory_save",
    description: [
      "Save one durable project fact to cross-session memory. A root session saves with operator trust (authoritative);",
      "a subagent child saves as tentative worker:<role> until a root session confirms it.",
      "Call it when the session settles something a FUTURE session must know and would otherwise re-derive:",
      "a project rule, an architecture decision with its rationale, a constraint, a config value, a naming convention,",
      "or a verified path/command/identifier. Write rich, self-contained entries: the decision or fact, why it was",
      "chosen, the context that shaped it, and the concrete evidence (paths, commands, commits, ids) a future session",
      "needs to act on it \u2014 a few sentences to several paragraphs are welcome. Compaction already saves the checkpoint's",
      "durable facts automatically; save what it cannot see \u2014 a decision you just made, a correction from the operator,",
      "a verified command, an investigation result.",
      `Up to ${config.factMaxChars} characters, multi-paragraph Markdown allowed; no secrets or personal data.`,
      "A fact that looks like a credential or secret is rejected and never stored; the same fact text and category are stored once.",
      "A saved fact whose tokens closely match an existing active fact is still saved, and the result names the closest existing id."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        fact: { type: "string", description: `The durable fact (up to ${config.factMaxChars} chars; self-contained; multi-paragraph Markdown encouraged)` },
        category: { type: "string", enum: [...CATEGORIES], description: "RULES | ARCHITECTURE | CONSTRAINTS | CONFIG_VALUES | NAMING | PROJECT" },
        tags: { type: "string", description: "Optional space-separated keywords" }
      },
      required: ["fact", "category"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { saved: { type: "boolean" }, id: { type: "string" }, state: { type: "string" }, note: { type: "string" } },
        required: ["saved"]
      },
      render: (_a, raw) => {
        const v = raw;
        return [{ type: "text", text: v.saved ? `Memory saved: ${String(v.id)} (${String(v.state)})` : `Memory NOT saved \u2014 ${String(v.note ?? "")}` }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const sessionAuthority = classifySessionAuthority(exec?.agent?.session?.header);
      if (sessionAuthority.kind === "missing") {
        return { saved: false, note: "Memory save requires a trusted session context; no database write was made." };
      }
      const authority = memorySaveAuthority(exec, sessionAuthority);
      const fact = String(args.fact ?? "").trim();
      if (containsSecret(fact)) return { saved: false, note: "rejected: looks like a credential or secret" };
      const inserted = await pipeline.intake(
        [{ fact, category: String(args.category ?? "PROJECT"), tags: String(args.tags ?? "") }],
        { origin: authority.origin, trust: authority.trust, provenance: authority.provenance }
      );
      if (inserted.length === 0) return { saved: false, note: `Duplicate or invalid fact (already known / empty / >${config.factMaxChars} chars / rejected)` };
      const c = inserted[0];
      const scope = { cwd: exec?.agent?.session?.header?.cwd, scopeCompaction: config.scopeCompactionFactsToWorkspace };
      const near = closestNearDuplicate(db, fact, scope, config.compactionFactsNearDuplicate, c.id);
      const note = near === void 0 ? `Saved as ${c.id} (${c.category})` : `Saved as ${c.id} (${c.category}); closest existing fact ${near.id} is a near-match (Jaccard ${near.similarity.toFixed(2)}) \u2014 confirm both should stay`;
      const recall = recallOf(ctx);
      if (recall?.recordMemoryFact !== void 0) {
        void recall.recordMemoryFact({ id: c.id, text: fact, createdAt: new Date(c.created_at).toISOString() }, exec?.agent?.session?.id).catch(() => {
        });
      }
      return { saved: true, id: c.id, state: c.state, note };
    }
  });
  ctx.tools.register({
    name: "memory_search",
    description: [
      "Search cross-session memory. Call it when starting a task, returning to a subsystem,",
      "or before re-deriving a decision: it returns a large ranked batch of saved facts plus the durable facts each",
      "compaction extracted, each with id, category, origin (memory_save | compaction | keeper | worker:<role>),",
      "save date, state, and trust so you can weigh them.",
      "Hits are coverage-ranked: facts matching more query terms come first, exact phrases break ties, and the caller's",
      "project cwd plus recency provide bounded tie-breaks. Results return up to the configured top-K (default 20)",
      "as full or long excerpts within a total character budget (default 20 000 chars, configurable under",
      "parameters.memory); an excerpt beyond the per-item cap is truncated with an explicit",
      '"[truncated, expand with memory_get id=\u2026]" marker, and truncated entries plus budget-omitted matches can be',
      "expanded or fetched in one batch with memory_get(ids[]). The render names how many matches the budget left out,",
      "so refine the query or raise limit instead of assuming the omitted facts do not exist. Tentative claims are",
      "unconfirmed; verify before relying on them. Nothing is injected \u2014 this is the only way memory reaches you.",
      "Compaction facts are scoped to the caller's workspace."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "What you are looking for \u2014 natural language or keywords" },
        limit: { type: "integer", description: "Max results (clamped to the configured top-K, default 20)" }
      },
      required: ["query"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          facts: { type: "array", items: { ...FACT_ROW_SCHEMA } },
          omitted: { type: "integer" },
          note: { type: "string" }
        },
        required: ["facts"]
      },
      // C4: `• <id> <category> [<origin> <savedAt>] state=<state> trust=<trust> — <fact>`.
      render: (_a, raw) => {
        const v = raw;
        const lines = Array.isArray(v.facts) ? v.facts.map((f) => `\u2022 ${f.id} ${f.category} [${f.origin} ${f.savedAt}] state=${f.state} trust=${f.trust} \u2014 ${renderFact(f.fact)}`) : [];
        const text = lines.join("\n") || "No matching memory.";
        const omitted = typeof v.omitted === "number" ? v.omitted : 0;
        return [{ type: "text", text: omitted > 0 ? `${text}
\u2026 ${omitted} more matches omitted by the character budget; refine the query or call memory_get with an id to expand` : text }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const params = getMemoryParams(ctx);
      const limit = memorySearchLimit(args.limit, params.retrieverTopK);
      const recall = recallOf(ctx);
      if (recall?.search !== void 0) {
        try {
          const delegated = await recall.search(String(args.query ?? ""), exec?.agent?.session?.id, "memory", { limit });
          if ((delegated.hits?.length ?? 0) > 0) {
            const rows2 = delegatedFacts(delegated.hits ?? [], limit);
            const fit2 = fitHitsToExcerptBudget(rows2, params.retrieverCharBudget, params.retrieverItemChars);
            return {
              facts: fit2.hits,
              ...fit2.omitted > 0 ? { omitted: fit2.omitted } : {},
              note: fit2.omitted > 0 ? `${fit2.hits.length} fact(s) (recall index); ${fit2.omitted} omitted by the character budget` : `${fit2.hits.length} fact(s) (recall index)`
            };
          }
        } catch {
        }
      }
      const scope = { cwd: exec?.agent?.session.header.cwd, scopeCompaction: config.scopeCompactionFactsToWorkspace };
      const hits = searchMemory(db, String(args.query ?? ""), limit, scope);
      if (hits.length === 0) return { facts: [], note: "No matching memory." };
      const rows = hits.map((h) => ({
        id: h.id,
        category: h.category,
        origin: h.origin,
        savedAt: savedAt(h),
        state: h.state,
        trust: h.source_trust,
        fact: h.fact
      }));
      const fit = fitHitsToExcerptBudget(rows, params.retrieverCharBudget, params.retrieverItemChars);
      return {
        facts: fit.hits,
        ...fit.omitted > 0 ? { omitted: fit.omitted } : {},
        note: fit.omitted > 0 ? `${fit.hits.length} fact(s); ${fit.omitted} omitted by the character budget` : `${fit.hits.length} fact(s)`
      };
    }
  });
  ctx.tools.register({
    name: "memory_get",
    description: [
      "Expand one or more memory facts by id in a single call. Pass the ids returned by memory_search or memory_save",
      '(including ids named in a "[truncated, expand with memory_get id=\u2026]" marker) to read their full text with',
      "category, origin, saved date, state and trust. Ids are returned in the order given; ids with no stored fact are",
      "listed in missing. Use it to expand truncated excerpts or to pull a whole batch of known facts at once."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "Fact ids from memory_search or memory_save (batch many ids per call)"
        }
      },
      required: ["ids"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          facts: { type: "array", items: { ...FACT_ROW_SCHEMA } },
          missing: { type: "array", items: { type: "string" } },
          omitted: { type: "integer" },
          note: { type: "string" }
        },
        required: ["facts"]
      },
      render: (_a, raw) => {
        const v = raw;
        const facts = Array.isArray(v.facts) ? v.facts : [];
        const lines = facts.map((f) => `\u2022 ${f.id} ${f.category} [${f.origin} ${f.savedAt}] state=${f.state} trust=${f.trust} \u2014 ${renderFact(f.fact)}`);
        let text = lines.join("\n") || "No matching memory.";
        if (facts.length > 0 && v.note !== void 0) text = `${text}
${v.note}`;
        if (Array.isArray(v.missing) && v.missing.length > 0) text = `${text}
Missing: ${v.missing.join(", ")}`;
        return [{ type: "text", text }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const rawIds = Array.isArray(args.ids) ? args.ids : typeof args.ids === "string" ? [args.ids] : [];
      const ids = [];
      const seen = /* @__PURE__ */ new Set();
      for (const raw of rawIds) {
        if (typeof raw !== "string") continue;
        const id = raw.trim();
        if (id === "" || seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
      }
      if (ids.length === 0) return { facts: [], note: "Pass one or more fact ids in ids[]." };
      const params = getMemoryParams(ctx);
      const omitted = Math.max(0, ids.length - params.getMaxIds);
      let facts = [];
      const missing = [];
      for (const id of ids.slice(0, params.getMaxIds)) {
        const row = db.prepare("SELECT * FROM claims WHERE id = ?").get(id);
        if (row === void 0) {
          missing.push(id);
          continue;
        }
        facts.push({
          id: row.id,
          category: row.category,
          origin: row.origin,
          savedAt: savedAt(row),
          state: row.state,
          trust: row.source_trust,
          fact: row.fact
        });
      }
      const note = omitted > 0 ? `${facts.length} fact(s); ${omitted} id(s) omitted by getMaxIds (${params.getMaxIds})` : `${facts.length} fact(s)`;
      return {
        facts,
        ...missing.length > 0 ? { missing } : {},
        ...omitted > 0 ? { omitted } : {},
        note
      };
    }
  });
  ctx.tools.register({
    name: "memory_rescind",
    description: "Retract a saved memory fact (tombstone \u2014 it will never be injected into future turns). Root sessions only; a delegated subagent must report the fact to its parent instead.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The fact id (e.g. claim-a1b2...) from memory_search or memory_save" },
        reason: { type: "string", description: "Optional reason for the record" }
      },
      required: ["id"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { rescinded: { type: "boolean" }, code: { type: "string" }, note: { type: "string" } },
        required: ["rescinded"]
      },
      render: (_a, raw) => {
        const v = raw;
        return [{ type: "text", text: v.rescinded ? "Memory fact rescinded (tombstoned)." : String(v.note ?? "Not rescinded.") }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const denial = rootOnlyDenial(exec, "rescission");
      if (denial !== void 0) return { rescinded: false, ...denial };
      const ok = await pipeline.rescind(String(args.id ?? ""), String(args.reason ?? ""));
      return ok ? { rescinded: true } : { rescinded: false, note: `No active fact with id ${String(args.id)}` };
    }
  });
  ctx.tools.register({
    name: "memory_confirm",
    description: "Explicitly confirm a tentative (untrusted) memory fact. Commits it with the operator trust label and a fresh commit time; use only after verifying the fact. Root sessions only: a delegated subagent must report the fact to its parent, which decides whether to confirm. Facts saved with memory_save in a root session are already committed; confirmation applies to tentative claims.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The tentative fact id" }
      },
      required: ["id"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { confirmed: { type: "boolean" }, id: { type: "string" }, state: { type: "string" }, code: { type: "string" }, note: { type: "string" } },
        required: ["confirmed"]
      },
      render: (_a, raw) => {
        const v = raw;
        return [{ type: "text", text: v.confirmed ? `Memory confirmed: ${String(v.id)} \u2192 ${String(v.state)}` : String(v.note ?? "Not confirmed.") }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const denial = rootOnlyDenial(exec, "confirmation");
      if (denial !== void 0) return { confirmed: false, ...denial };
      const id = String(args.id ?? "");
      const row = await pipeline.confirm(id);
      if (row !== null) return { confirmed: true, id: row.id, state: row.state };
      const existing = pipeline.get(id);
      if (existing !== void 0) {
        return {
          confirmed: false,
          id: existing.id,
          state: existing.state,
          note: `Already ${existing.state}; confirmation applies only to tentative facts.`
        };
      }
      return { confirmed: false, note: `Unknown fact id "${id}".` };
    }
  });
}

// src/index.ts
var name = "enpoi-memory";
var inject = ["tools"];
var Config = Schema.object({
  compactionFacts: Schema.boolean().default(true),
  compactionFactsIncludeChildSessions: Schema.boolean().default(false),
  compactionFactsMax: Schema.natural().min(1).max(40).default(12),
  compactionFactsNearDuplicate: Schema.number().step(0.01).min(0.5).max(1).default(0.8),
  scopeCompactionFactsToWorkspace: Schema.boolean().default(true),
  factMaxChars: Schema.natural().min(100).max(5e4).default(8e3)
});
function apply(ctx, config = {}) {
  const cfg = resolveMemoryConfig(config);
  const db = openMemoryDb();
  const pipeline = makePipeline(db, { factMaxChars: cfg.factMaxChars });
  void pipeline.reconcileBoot().then((n) => {
    if (n > 0) ctx.logger?.warn(`enpoi-memory: boot reconciled ${n} tentative claim(s) \u2192 orphaned_cancelled`);
  }).catch((error) => {
    ctx.logger?.warn(`enpoi-memory: boot reconciliation failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  registerMemoryTools(ctx, db, pipeline, cfg);
  if (cfg.compactionFacts) ctx.effect(() => registerCompactionFacts(ctx, db, pipeline, cfg));
}
export {
  Config,
  MEMORY_CONFIG_DEFAULTS,
  apply,
  inject,
  makePipeline,
  name,
  openMemoryDb,
  resolveMemoryConfig
};
