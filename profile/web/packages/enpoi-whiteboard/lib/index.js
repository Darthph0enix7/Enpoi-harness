var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __knownSymbol = (name2, symbol) => (symbol = Symbol[name2]) ? symbol : Symbol.for("Symbol." + name2);
var __typeError = (msg) => {
  throw TypeError(msg);
};
var __defNormalProp = (obj, key, value2) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value: value2 }) : obj[key] = value2;
var __name = (target, value2) => __defProp(target, "name", { value: value2, configurable: true });
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name2 in all)
    __defProp(target, name2, { get: all[name2], enumerable: true });
};
var __decoratorStart = (base) => [, , , __create(base?.[__knownSymbol("metadata")] ?? null)];
var __decoratorStrings = ["class", "method", "getter", "setter", "accessor", "field", "value", "get", "set"];
var __expectFn = (fn) => fn !== void 0 && typeof fn !== "function" ? __typeError("Function expected") : fn;
var __decoratorContext = (kind, name2, done, metadata, fns) => ({ kind: __decoratorStrings[kind], name: name2, metadata, addInitializer: (fn) => done._ ? __typeError("Already initialized") : fns.push(__expectFn(fn || null)) });
var __decoratorMetadata = (array, target) => __defNormalProp(target, __knownSymbol("metadata"), array[3]);
var __runInitializers = (array, flags, self, value2) => {
  for (var i = 0, fns = array[flags >> 1], n = fns && fns.length; i < n; i++) flags & 1 ? fns[i].call(self) : value2 = fns[i].call(self, value2);
  return value2;
};
var __decorateElement = (array, flags, name2, decorators, target, extra) => {
  var fn, it, done, ctx, access, k = flags & 7, s = !!(flags & 8), p = !!(flags & 16);
  var j = k > 3 ? array.length + 1 : k ? s ? 1 : 2 : 0, key = __decoratorStrings[k + 5];
  var initializers = k > 3 && (array[j - 1] = []), extraInitializers = array[j] || (array[j] = []);
  var desc = k && (!p && !s && (target = target.prototype), k < 5 && (k > 3 || !p) && __getOwnPropDesc(k < 4 ? target : { get [name2]() {
    return __privateGet(this, extra);
  }, set [name2](x) {
    return __privateSet(this, extra, x);
  } }, name2));
  k ? p && k < 4 && __name(extra, (k > 2 ? "set " : k > 1 ? "get " : "") + name2) : __name(target, name2);
  for (var i = decorators.length - 1; i >= 0; i--) {
    ctx = __decoratorContext(k, name2, done = {}, array[3], extraInitializers);
    if (k) {
      ctx.static = s, ctx.private = p, access = ctx.access = { has: p ? (x) => __privateIn(target, x) : (x) => name2 in x };
      if (k ^ 3) access.get = p ? (x) => (k ^ 1 ? __privateGet : __privateMethod)(x, target, k ^ 4 ? extra : desc.get) : (x) => x[name2];
      if (k > 2) access.set = p ? (x, y) => __privateSet(x, target, y, k ^ 4 ? extra : desc.set) : (x, y) => x[name2] = y;
    }
    it = (0, decorators[i])(k ? k < 4 ? p ? extra : desc[key] : k > 4 ? void 0 : { get: desc.get, set: desc.set } : target, ctx), done._ = 1;
    if (k ^ 4 || it === void 0) __expectFn(it) && (k > 4 ? initializers.unshift(it) : k ? p ? extra = it : desc[key] = it : target = it);
    else if (typeof it !== "object" || it === null) __typeError("Object expected");
    else __expectFn(fn = it.get) && (desc.get = fn), __expectFn(fn = it.set) && (desc.set = fn), __expectFn(fn = it.init) && initializers.unshift(fn);
  }
  return k || __decoratorMetadata(array, target), desc && __defProp(target, name2, desc), p ? k ^ 4 ? extra : desc : target;
};
var __publicField = (obj, key, value2) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value2);
var __accessCheck = (obj, member, msg) => member.has(obj) || __typeError("Cannot " + msg);
var __privateIn = (member, obj) => Object(obj) !== obj ? __typeError('Cannot use the "in" operator on this value') : member.has(obj);
var __privateGet = (obj, member, getter) => (__accessCheck(obj, member, "read from private field"), getter ? getter.call(obj) : member.get(obj));
var __privateSet = (obj, member, value2, setter) => (__accessCheck(obj, member, "write to private field"), setter ? setter.call(obj, value2) : member.set(obj, value2), value2);
var __privateMethod = (obj, member, method) => (__accessCheck(obj, member, "access private method"), method);

// src/remote.ts
var remote_exports = {};
__export(remote_exports, {
  WhiteboardRemoteService: () => WhiteboardRemoteService,
  mountWhiteboardRemote: () => mountWhiteboardRemote
});
import { brandString } from "@deepseek-ai/dsh-brand";
import { Remote, RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
function mountWhiteboardRemote(ctx, read, write) {
  if (ctx.get("typert") === void 0) return;
  ctx.plugin(WhiteboardRemoteService, { read, write });
}
var _write_dec, _read_dec, _a, _init, WhiteboardRemoteService;
var init_remote = __esm({
  "src/remote.ts"() {
    "use strict";
    WhiteboardRemoteService = class extends (_a = TypertRemoteService, _read_dec = [Remote("read")], _write_dec = [Remote("write")], _a) {
      constructor(ctx, options) {
        super(ctx, "whiteboardRemote", { namespace: "enpoiWhiteboard" });
        __runInitializers(_init, 5, this);
        /**
         * @param ctx - owning Host Context.
         * @param options - the same reader/writer the board tools use.
         */
        __publicField(this, "reader");
        __publicField(this, "writer");
        this.reader = options.read;
        this.writer = options.write;
      }
      async read(request) {
        await this.assertSession(request.sessionId);
        return this.reader(request.sessionId);
      }
      async write(request) {
        await this.assertSession(request.sessionId);
        return this.writer(request);
      }
      async assertSession(sessionId) {
        const live2 = this.ctx.get("sessions")?.get(brandString(sessionId));
        if (live2 !== void 0) return;
        const persistence = this.ctx.get("sessionPersistence");
        const stored = await persistence?.stat?.(sessionId);
        if (stored === void 0) {
          throw new RemoteError("gateway/bad-request", `session "${sessionId}" is not available`, {});
        }
      }
    };
    _init = __decoratorStart(_a);
    __decorateElement(_init, 1, "read", _read_dec, WhiteboardRemoteService);
    __decorateElement(_init, 1, "write", _write_dec, WhiteboardRemoteService);
    __decoratorMetadata(_init, WhiteboardRemoteService);
  }
});

// src/index.ts
import { copyFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import Schema from "@deepseek-ai/schemastery";
import { readOrchestrationDocument } from "dsh-enpoi-contracts";
import { resolveBudget, resolveContextSettings } from "@deepseek-ai/dsh-context-engine";

// src/board.ts
var EMPTY_WHITEBOARD = Object.freeze({
  version: 0,
  scope: "global",
  entries: [],
  updatedAt: 0
});
var EMPTY_BOARD = Object.freeze({
  version: 0,
  entries: [],
  updatedAt: 0
});
var KINDS = ["path", "rule", "fact", "task"];
var SCOPES = ["session", "project", "global"];
function isWhiteboardScope(value2) {
  return typeof value2 === "string" && SCOPES.includes(value2);
}
function isWhiteboardEntryKind(value2) {
  return typeof value2 === "string" && KINDS.includes(value2);
}
function isRecord(value2) {
  return typeof value2 === "object" && value2 !== null && !Array.isArray(value2);
}
function hostPathSyntax() {
  return process.platform === "win32" ? "windows" : "posix";
}
var WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/][^\\/\s]+)/;
var POSIX_ABSOLUTE = /^\//;
var HOME_RELATIVE = /^~($|[\\/])/;
var URL_TEXT = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
var GLOB_TEXT = /[*?[\]{}]/;
function hasPathSignal(value2) {
  if (value2.includes("/") || value2.includes("\\")) return true;
  const base = value2.split(/[\\/]/).pop() ?? value2;
  const dot = base.lastIndexOf(".");
  return dot >= 0 && dot < base.length - 1;
}
function unquotePath(text) {
  const first = text[0];
  const last = text[text.length - 1];
  if (text.length >= 2 && first === last && (first === '"' || first === "'" || first === "`")) {
    const inner = text.slice(1, -1);
    if (!inner.includes(first)) return { value: inner.trim(), quoted: true };
  }
  return { value: text, quoted: false };
}
function classifyPathText(text) {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { kind: "unknown", reason: "empty" };
  if (/[\r\n]/.test(trimmed)) return { kind: "unknown", reason: "multiline" };
  if (/\0|[\u0000-\u001f\u007f]/.test(trimmed)) return { kind: "unknown", reason: "prose" };
  const unquoted = unquotePath(trimmed);
  const value2 = unquoted.value;
  if (value2.length === 0) return { kind: "unknown", reason: "empty" };
  if (URL_TEXT.test(value2)) return { kind: "unknown", reason: "url" };
  if (!unquoted.quoted && GLOB_TEXT.test(value2)) return { kind: "unknown", reason: "glob" };
  if (!unquoted.quoted && /\s/.test(value2)) return { kind: "unknown", reason: "multiple" };
  const windows = WINDOWS_ABSOLUTE.test(value2);
  const posix = POSIX_ABSOLUTE.test(value2);
  const home = HOME_RELATIVE.test(value2);
  if (!windows && !posix && !home && !hasPathSignal(value2)) {
    return { kind: "unknown", reason: "prose" };
  }
  if (windows) return { kind: "path", path: value2, absolute: "windows" };
  if (posix) return { kind: "path", path: value2, absolute: "posix" };
  return { kind: "path", path: value2 };
}
function checkableOnHost(check, syntax) {
  return check.absolute === void 0 || check.absolute === syntax;
}
function keepsStaleFlag(entry, syntax) {
  if (entry.kind !== "path") return false;
  const check = classifyPathText(entry.text);
  return check.kind === "path" && checkableOnHost(check, syntax);
}
function finiteVersion(value2) {
  return typeof value2 === "number" && Number.isFinite(value2) && value2 >= 0 ? Math.floor(value2) : 0;
}
function normalizeEntry(raw) {
  if (!isRecord(raw)) return void 0;
  const text = typeof raw.text === "string" ? raw.text.trim() : "";
  const kind = isWhiteboardEntryKind(raw.kind) ? raw.kind : void 0;
  if (text.length === 0 || kind === void 0) return void 0;
  const id = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : `wb-${Math.random().toString(36).slice(2, 10)}`;
  const version = typeof raw.version === "number" && Number.isFinite(raw.version) && raw.version >= 1 ? Math.floor(raw.version) : 1;
  const entry = {
    id,
    kind,
    text,
    pinned: raw.pinned === true,
    pinnedAt: typeof raw.pinnedAt === "number" && Number.isFinite(raw.pinnedAt) ? raw.pinnedAt : 0,
    version
  };
  if (typeof raw.lastValidatedAt === "number" && Number.isFinite(raw.lastValidatedAt)) entry.lastValidatedAt = raw.lastValidatedAt;
  const keeps = keepsStaleFlag(entry, hostPathSyntax());
  if (!keeps) delete entry.lastValidatedAt;
  if (raw.stale === true && keeps) entry.stale = true;
  return entry;
}
function normalizeBoard(raw) {
  if (!isRecord(raw)) return { ...EMPTY_BOARD, entries: [] };
  const entries = Array.isArray(raw.entries) ? raw.entries.map(normalizeEntry).filter((entry) => entry !== void 0) : [];
  return {
    version: finiteVersion(raw.version),
    entries,
    updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  };
}
function normalizeDoc(raw) {
  if (!isRecord(raw)) return { ...EMPTY_WHITEBOARD, entries: [] };
  const board = normalizeBoard(raw);
  const doc = {
    version: board.version,
    scope: isWhiteboardScope(raw.scope) ? raw.scope : "global",
    entries: board.entries,
    updatedAt: board.updatedAt
  };
  if (typeof raw.sessionId === "string" && raw.sessionId.length > 0) doc.sessionId = raw.sessionId;
  if (typeof raw.projectId === "string" && raw.projectId.length > 0) doc.projectId = raw.projectId;
  const writtenBySessionId = isRecord(raw.meta) && typeof raw.meta.writtenBySessionId === "string" ? raw.meta.writtenBySessionId.trim() : "";
  if (writtenBySessionId.length > 0) doc.meta = { writtenBySessionId };
  return doc;
}
function emptyBucket() {
  return /* @__PURE__ */ Object.create(null);
}
function ownBoard(bucket, id) {
  return Object.hasOwn(bucket, id) ? bucket[id] : void 0;
}
function emptyStore() {
  return { version: 0, docs: { projects: emptyBucket(), sessions: emptyBucket() } };
}
function legacyStore(legacy) {
  const store = emptyStore();
  store.version = legacy.version;
  const board = { version: legacy.version, entries: legacy.entries, updatedAt: legacy.updatedAt };
  if (legacy.scope === "project" && legacy.projectId !== void 0) store.docs.projects[legacy.projectId] = board;
  else if (legacy.scope === "session" && legacy.sessionId !== void 0) store.docs.sessions[legacy.sessionId] = board;
  else if (legacy.meta?.writtenBySessionId !== void 0) store.docs.sessions[legacy.meta.writtenBySessionId] = board;
  else store.docs.global = board;
  return store;
}
function normalizeStore(raw) {
  if (!isRecord(raw)) return emptyStore();
  if (isRecord(raw.docs)) {
    const store = emptyStore();
    store.version = finiteVersion(raw.version);
    const docs = raw.docs;
    if (Object.hasOwn(docs, "global") && isRecord(docs.global)) store.docs.global = normalizeBoard(docs.global);
    for (const bucket of ["projects", "sessions"]) {
      if (!Object.hasOwn(docs, bucket)) continue;
      const value2 = docs[bucket];
      if (!isRecord(value2)) continue;
      const target = store.docs[bucket];
      for (const key of Object.keys(value2)) {
        const board = value2[key];
        if (key.length === 0 || !isRecord(board)) continue;
        target[key] = normalizeBoard(board);
      }
    }
    return store;
  }
  return legacyStore(normalizeDoc(raw));
}
function resolveBoard(store, facts) {
  const layers = [
    { scope: "global", board: store.docs.global }
  ];
  const projectKey = facts.projectPath ?? facts.projectId;
  if (projectKey !== void 0) layers.push({ scope: "project", board: ownBoard(store.docs.projects, projectKey) });
  if (facts.parentSessionId !== void 0 && facts.parentSessionId !== facts.sessionId) {
    layers.push({ scope: "session", board: ownBoard(store.docs.sessions, facts.parentSessionId) });
  }
  if (facts.sessionId !== void 0) layers.push({ scope: "session", board: ownBoard(store.docs.sessions, facts.sessionId) });
  const merged = /* @__PURE__ */ new Map();
  let scope = "global";
  let updatedAt = 0;
  for (const layer of layers) {
    const board = layer.board;
    if (board === void 0 || board.entries.length === 0) continue;
    scope = layer.scope;
    if (board.updatedAt > updatedAt) updatedAt = board.updatedAt;
    for (const entry of board.entries) merged.set(entry.id, { ...entry, scope: layer.scope });
  }
  return { version: store.version, scope, entries: [...merged.values()], updatedAt };
}

// src/board-text.ts
var BOARD_CONTEXT_ORDER = 140;
var BOARD_CONTEXT_NAME = "board";
var BOARD_HEADER = "### Project briefing board";
var DEFAULT_BOARD_RATIO = 0.01;
var DEFAULT_BOARD_MIN_TOKENS = 2e3;
var DEFAULT_BOARD_MAX_TOKENS = 3e3;
var DEFAULT_SOFT_RATIO = 0.6;
var FALLBACK_SOFT_LIMIT = 1e5;
var CHARS_PER_TOKEN = 4;
function emptyBoardStore() {
  return { version: 0, boards: /* @__PURE__ */ Object.create(null) };
}
function isRecord2(value2) {
  return typeof value2 === "object" && value2 !== null && !Array.isArray(value2);
}
function finiteVersion2(value2) {
  return typeof value2 === "number" && Number.isFinite(value2) && value2 >= 0 ? Math.floor(value2) : 0;
}
function normalizeBoardRecord(raw) {
  if (!isRecord2(raw)) return void 0;
  if (typeof raw.text !== "string") return void 0;
  const record = {
    version: finiteVersion2(raw.version),
    text: raw.text,
    updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  };
  if (typeof raw.author === "string" && raw.author.length > 0) record.author = raw.author;
  return record;
}
function normalizeBoardStore(raw) {
  const store = emptyBoardStore();
  if (!isRecord2(raw)) return store;
  store.version = finiteVersion2(raw.version);
  if (!isRecord2(raw.boards)) return store;
  for (const key of Object.keys(raw.boards)) {
    if (key.length === 0) continue;
    const record = normalizeBoardRecord(raw.boards[key]);
    if (record !== void 0) store.boards[key] = record;
  }
  return store;
}
function readBoardRecord(store, rootSessionId) {
  return Object.hasOwn(store.boards, rootSessionId) ? store.boards[rootSessionId] : void 0;
}
function writeBoardRecord(store, rootSessionId, text, author, now, baseVersion) {
  const current = readBoardRecord(store, rootSessionId);
  const record = {
    // `baseVersion` carries a migrated pre-project root board's version, so a
    // read-then-write across the migration neither resets nor skips a version.
    version: (baseVersion ?? current?.version ?? 0) + 1,
    text,
    updatedAt: now,
    ...author === void 0 ? {} : { author }
  };
  return {
    version: store.version + 1,
    boards: { ...store.boards, [rootSessionId]: record }
  };
}
function boardChars(text) {
  return Array.from(text).length;
}
function estimateTokens(text) {
  return Math.ceil(boardChars(text) / CHARS_PER_TOKEN);
}
function boardBudgetSettings(document) {
  const context = isRecord2(document?.context) ? document.context : void 0;
  const board = isRecord2(context?.board) ? context.board : void 0;
  const budget = isRecord2(context?.budget) ? context.budget : void 0;
  const number = (value2, fallback, floor) => typeof value2 === "number" && Number.isFinite(value2) && value2 >= floor ? value2 : fallback;
  const softTokens = number(board?.softTokens, Number.NaN, 1);
  return {
    ratio: number(board?.ratio, DEFAULT_BOARD_RATIO, 0),
    min: number(board?.min, DEFAULT_BOARD_MIN_TOKENS, 0),
    max: number(board?.max, DEFAULT_BOARD_MAX_TOKENS, 0),
    softRatio: number(budget?.softRatio, DEFAULT_SOFT_RATIO, 0),
    ...Number.isFinite(softTokens) ? { softTokens } : {},
    subagentsWrite: board?.subagentsWrite === true
  };
}
function resolveBoardBudgetTokens(softLimit, settings) {
  const soft = typeof softLimit === "number" && Number.isFinite(softLimit) && softLimit > 0 ? softLimit : FALLBACK_SOFT_LIMIT * settings.softRatio;
  const scaled = Math.floor(soft * settings.ratio);
  const floor = Math.max(0, Math.floor(Math.min(settings.min, settings.max)));
  const ceiling = Math.max(floor, Math.floor(Math.max(settings.min, settings.max)));
  return Math.min(ceiling, Math.max(floor, scaled));
}
function renderBoardInjection(text, version) {
  if (text.trim().length === 0) return "";
  return `${BOARD_HEADER} (v${version})
${text}`;
}
function applyBoardEdit(text, oldText, newText) {
  if (oldText.length === 0) return { ok: false, reason: "empty-old", message: "old must be a non-empty string" };
  const matches = text.split(oldText).length - 1;
  if (matches === 0) return { ok: false, reason: "not-found", message: "old text was not found in the board" };
  if (matches > 1) return { ok: false, reason: "not-unique", message: `old text matches ${matches} times; make it unique` };
  const at = text.indexOf(oldText);
  return { ok: true, text: `${text.slice(0, at)}${newText}${text.slice(at + oldText.length)}` };
}
function legacyLayers(store, facts) {
  const layers = [{ scope: "global", entries: store.docs.global?.entries ?? [] }];
  const projectKeys = [facts.projectId, facts.projectPath].filter((key) => typeof key === "string" && key.length > 0);
  const seenProject = /* @__PURE__ */ new Set();
  for (const key of projectKeys) {
    if (seenProject.has(key)) continue;
    seenProject.add(key);
    layers.push({ scope: "project", entries: store.docs.projects[key]?.entries ?? [] });
  }
  if (facts.parentSessionId !== void 0 && facts.parentSessionId !== facts.sessionId) {
    layers.push({ scope: "session", entries: store.docs.sessions[facts.parentSessionId]?.entries ?? [] });
  }
  if (facts.sessionId !== void 0) {
    layers.push({ scope: "session", entries: store.docs.sessions[facts.sessionId]?.entries ?? [] });
  }
  return layers.filter((layer) => layer.entries.length > 0);
}
function legacyLine(scope, entry) {
  const pin = entry.pinned ? "\u{1F4CC} " : "";
  return `- ${pin}[${scope}:${entry.kind}] ${entry.text}`;
}
function migrateLegacyWhiteboard(store, facts) {
  const layers = legacyLayers(store, facts);
  const projectEntries = [];
  const sessionEntries = [];
  for (const layer of layers) {
    const target = layer.scope === "session" ? sessionEntries : projectEntries;
    for (const entry of layer.entries) target.push({ scope: layer.scope, entry });
  }
  projectEntries.sort((a, b) => Number(b.entry.pinned) - Number(a.entry.pinned));
  sessionEntries.sort((a, b) => Number(b.entry.pinned) - Number(a.entry.pinned));
  const parts = ["# Board"];
  if (projectEntries.length > 0) {
    parts.push("<!-- migration: project/global entries below are flagged for later ledger import -->");
    parts.push("## Project notes");
    parts.push("");
    parts.push(...projectEntries.map(({ scope, entry }) => legacyLine(scope, entry)));
  }
  if (sessionEntries.length > 0) {
    if (projectEntries.length > 0) parts.push("");
    parts.push("## Session notes");
    parts.push("");
    parts.push(...sessionEntries.map(({ scope, entry }) => legacyLine(scope, entry)));
  }
  const text = parts.length === 1 ? "" : `${parts.join("\n")}
`;
  const all = [...projectEntries, ...sessionEntries];
  let losses = 0;
  for (const { entry } of all) {
    if (!text.includes(entry.text)) losses += 1;
  }
  return {
    text,
    chars: boardChars(text),
    tokens: estimateTokens(text),
    counts: {
      entries: all.length,
      rendered: all.length - losses,
      losses,
      projectNotes: projectEntries.length,
      sessionNotes: sessionEntries.length
    }
  };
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

// src/briefing.ts
var BRIEFING_HEADER = "## Project briefing";
var DEFAULT_BRIEFING_MAX_TOKENS = 6e3;
var DEFAULT_BRIEFING_WINDOW_RATIO = 0.05;
var DEFAULT_BRIEFING_MIN_TOKENS = 600;
var CHARS_PER_TOKEN2 = 4;
function estimateBriefingTokens(text) {
  return text.length === 0 ? 0 : Math.ceil(text.length / CHARS_PER_TOKEN2);
}
function resolveBriefingTokens(window, override) {
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  if (typeof window === "number" && Number.isFinite(window) && window > 0) {
    return Math.max(DEFAULT_BRIEFING_MIN_TOKENS, Math.min(DEFAULT_BRIEFING_MAX_TOKENS, Math.floor(window * DEFAULT_BRIEFING_WINDOW_RATIO)));
  }
  return DEFAULT_BRIEFING_MAX_TOKENS;
}
function briefingRoleEnabled(settings, role) {
  if (!settings.enabled) return false;
  if (settings.roles === void 0) return true;
  if (role === void 0) return settings.defaultForRoles;
  return settings.roles.includes(role);
}
function truncateBriefing(text, maxTokens) {
  if (estimateBriefingTokens(text) <= maxTokens) return { text, truncated: false };
  const lines = text.split("\n");
  const isHeading = (line) => /^#{1,6}\s/.test(line);
  const kept = [];
  let used = 0;
  const reserve = estimateBriefingTokens("\n_(briefing truncated \u2014 full board: board_read, more history: ctx_search)_");
  for (const line of lines) {
    const cost = estimateBriefingTokens(line) + 1;
    if (isHeading(line) || used + cost + reserve <= maxTokens) {
      kept.push(line);
      used += cost;
    }
  }
  for (const heading of lines.filter(isHeading)) {
    if (!kept.includes(heading)) {
      kept.push(heading);
      used += estimateBriefingTokens(heading) + 1;
    }
  }
  const marker = "\n_(briefing truncated \u2014 full board: board_read, more history: ctx_search)_";
  const out = `${kept.join("\n").trimEnd()}${marker}`;
  return { text: out, truncated: true };
}
function assembleProjectBriefing(parts, maxTokens) {
  const board = parts.board?.trim() ?? "";
  const keeper = parts.keeper?.trim() ?? "";
  if (board.length === 0 && keeper.length === 0) return "";
  const sections = [BRIEFING_HEADER];
  if (board.length > 0) {
    sections.push("", board);
  }
  if (keeper.length > 0) {
    sections.push("", "## Current state", "", keeper);
  }
  sections.push("", "Search more with ctx_search; read the full board with board_read.");
  const assembled = sections.join("\n");
  return truncateBriefing(assembled, maxTokens).text;
}

// src/index.ts
var name = "enpoi-whiteboard";
var inject = ["tools"];
function live(schema) {
  return schema.volatile?.() ?? schema;
}
function value(field) {
  if (field === void 0) return void 0;
  if (typeof field === "number") return field;
  return field.get();
}
var Config = Schema.object({
  budgetTokens: live(Schema.number())
});
var ORCH_NS = "enpoi-orchestration";
var BOARD_KEY = "board";
var LEGACY_KEY = "whiteboard";
function settingsOf(ctx) {
  try {
    return ctx.get("settings");
  } catch {
    return void 0;
  }
}
function isObjectRecord(value2) {
  return typeof value2 === "object" && value2 !== null && !Array.isArray(value2);
}
function errorText(error) {
  try {
    return String(error);
  } catch {
    return "unknown error";
  }
}
function boundText(text, max) {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}\u2026`;
}
function escapeControls(text) {
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, (char) => {
    if (char === "\n") return "\\n";
    if (char === "\r") return "\\r";
    if (char === "	") return "\\t";
    const code = char.codePointAt(0) ?? 0;
    return `\\u${code.toString(16).padStart(4, "0")}`;
  });
}
function safeMessage(message) {
  return boundText(escapeControls(String(message)), 600);
}
function rootFacts(identity) {
  return {
    sessionId: identity.rootId,
    projectId: identity.projectId,
    ...identity.projectPath === void 0 ? {} : { projectPath: identity.projectPath }
  };
}
function projectIdentityFor(registry, cwd, fallbackSessionId) {
  const path = typeof cwd === "string" && cwd.length > 0 ? cwd : void 0;
  if (path !== void 0) {
    let canonical;
    try {
      canonical = realpathSync(path);
    } catch {
      canonical = void 0;
    }
    for (const workspace of registry?.list?.() ?? []) {
      if (typeof workspace.id !== "string" || typeof workspace.path !== "string") continue;
      if (workspace.path === path || workspace.path === canonical) {
        return { projectId: workspace.id, projectPath: workspace.path };
      }
    }
  }
  return { projectId: `session-${fallbackSessionId}`, projectPath: path };
}
function projectIdentity(ctx, cwd, fallbackSessionId) {
  return projectIdentityFor(ctx.get("workspaceRegistry"), cwd, fallbackSessionId);
}
async function headerOf(ctx, id) {
  const sessions = ctx.get("sessions");
  const live2 = sessions?.get?.(id);
  if (live2?.header !== void 0) return live2.header;
  const persistence = ctx.get("sessionPersistence");
  try {
    return (await persistence?.stat?.(id))?.header;
  } catch {
    return void 0;
  }
}
async function rootIdentity(ctx, exec) {
  const current = exec?.agent?.session;
  const header = current?.header;
  const currentId = typeof current?.id === "string" ? current.id : typeof header?.id === "string" ? header.id : "";
  if (currentId.length === 0 || header === void 0) {
    return { error: "board authoring requires a trusted session header" };
  }
  let rootId = currentId;
  let rootHeader = header;
  let parent = typeof header.parentSession === "string" && header.parentSession.length > 0 ? header.parentSession : void 0;
  const seen = /* @__PURE__ */ new Set([currentId]);
  for (let depth = 0; depth < 32 && parent !== void 0 && !seen.has(parent); depth += 1) {
    seen.add(parent);
    const next = await headerOf(ctx, parent);
    if (next === void 0) {
      rootId = parent;
      rootHeader = void 0;
      break;
    }
    rootId = typeof next.id === "string" && next.id.length > 0 ? next.id : parent;
    rootHeader = next;
    parent = typeof next.parentSession === "string" && next.parentSession.length > 0 ? next.parentSession : void 0;
    if (parent === void 0) break;
  }
  const authority = classifySessionAuthority(header);
  const isChild = authority.kind !== "root";
  const rootCwd = rootHeader?.cwd ?? header.cwd ?? "";
  const project = projectIdentity(ctx, rootCwd, rootId);
  return {
    rootId,
    rootCwd,
    projectId: project.projectId,
    projectPath: project.projectPath,
    currentId,
    currentHeader: header,
    isChild,
    author: isChild ? `subagent:${currentId}` : `root:${currentId}`
  };
}
function rootIdentitySync(ctx, session) {
  const current = session;
  const header = current?.header;
  const currentId = typeof current?.id === "string" ? current.id : typeof header?.id === "string" ? header.id : "";
  if (currentId.length === 0 || header === void 0) return void 0;
  const sessions = ctx.get("sessions");
  let rootId = currentId;
  let rootHeader = header;
  let parent = typeof header.parentSession === "string" && header.parentSession.length > 0 ? header.parentSession : void 0;
  const seen = /* @__PURE__ */ new Set([currentId]);
  for (let depth = 0; depth < 32 && parent !== void 0 && !seen.has(parent); depth += 1) {
    seen.add(parent);
    const next = sessions?.get?.(parent)?.header;
    if (next === void 0) {
      rootId = parent;
      rootHeader = void 0;
      break;
    }
    rootId = typeof next.id === "string" && next.id.length > 0 ? next.id : parent;
    rootHeader = next;
    parent = typeof next.parentSession === "string" && next.parentSession.length > 0 ? next.parentSession : void 0;
  }
  const isChild = classifySessionAuthority(header).kind !== "root";
  const rootCwd = rootHeader?.cwd ?? header.cwd ?? "";
  const project = projectIdentity(ctx, rootCwd, rootId);
  return {
    rootId,
    rootCwd,
    projectId: project.projectId,
    projectPath: project.projectPath,
    currentId,
    currentHeader: header,
    isChild,
    author: isChild ? `subagent:${currentId}` : `root:${currentId}`
  };
}
function strictDocument(settings) {
  if (settings === void 0) return { ok: false, message: "settings service unavailable \u2014 board not written" };
  let sawSurface = false;
  let revision;
  let document;
  let descriptor;
  if (typeof settings.describe === "function") {
    sawSurface = true;
    try {
      const entries = settings.describe();
      descriptor = entries.find((entry) => entry.ns === ORCH_NS);
      if (descriptor !== void 0) revision = descriptor.revision;
    } catch (error) {
      return { ok: false, message: `board read failed \u2014 board not written (${errorText(error)})` };
    }
  }
  if (descriptor?.value !== void 0) {
    if (!isObjectRecord(descriptor.value)) return { ok: false, message: "orchestration document is malformed \u2014 board not written" };
    document = descriptor.value;
  } else {
    if (typeof settings.get === "function") {
      sawSurface = true;
      try {
        const value2 = settings.get(ORCH_NS);
        if (value2 !== void 0) {
          if (!isObjectRecord(value2)) return { ok: false, message: "orchestration document is malformed \u2014 board not written" };
          document = value2;
        }
      } catch (error) {
        return { ok: false, message: `board read failed \u2014 board not written (${errorText(error)})` };
      }
    }
    if (document === void 0 && typeof settings.describeNamespace === "function") {
      sawSurface = true;
      try {
        const narrow = settings.describeNamespace(ORCH_NS);
        if (narrow?.value !== void 0) {
          if (!isObjectRecord(narrow.value)) return { ok: false, message: "orchestration document is malformed \u2014 board not written" };
          document = narrow.value;
        }
      } catch (error) {
        return { ok: false, message: `board read failed \u2014 board not written (${errorText(error)})` };
      }
    }
  }
  if (!sawSurface) return { ok: false, message: "settings service unavailable \u2014 board not written" };
  return { ok: true, document, revision };
}
function documentOf(ctx) {
  try {
    return readOrchestrationDocument(settingsOf(ctx));
  } catch {
    return void 0;
  }
}
function currentBoard(document, identity) {
  const settings = boardBudgetSettings(document);
  const store = normalizeBoardStore(document?.[BOARD_KEY]);
  const record = readBoardRecord(store, identity.projectId);
  if (record !== void 0) {
    return {
      store,
      text: record.text,
      version: record.version,
      migrated: false,
      updatedAt: record.updatedAt,
      ...record.author === void 0 ? {} : { author: record.author },
      settings
    };
  }
  const rootRecord = identity.rootId === identity.projectId ? void 0 : readBoardRecord(store, identity.rootId);
  if (rootRecord !== void 0) {
    return {
      store,
      text: rootRecord.text,
      version: rootRecord.version,
      migrated: true,
      updatedAt: rootRecord.updatedAt,
      ...rootRecord.author === void 0 ? {} : { author: rootRecord.author },
      settings
    };
  }
  const legacy = normalizeStore(document?.[LEGACY_KEY]);
  const migration = migrateLegacyWhiteboard(legacy, rootFacts(identity));
  return { store, text: migration.text, version: 0, migrated: migration.text.length > 0, updatedAt: 0, settings };
}
function contextWindowForSession(ctx, session) {
  const meter = ctx.get("tokenMeter");
  try {
    const pressure = meter?.contextPressure?.(session);
    if (typeof pressure?.contextWindow === "number" && pressure.contextWindow > 0) return pressure.contextWindow;
  } catch {
  }
  return void 0;
}
function contextWindowFor(ctx, exec) {
  return contextWindowForSession(ctx, exec?.agent?.session);
}
function budgetFor(ctx, exec, identity, config, document, settings) {
  void identity;
  if (config.budgetTokens !== void 0) return config.budgetTokens;
  if (settings.softTokens !== void 0) return resolveBoardBudgetTokens(settings.softTokens, settings);
  const window = contextWindowFor(ctx, exec);
  if (window !== void 0) {
    const contextSettings = resolveContextSettings(document?.context);
    return resolveBudget({ window, settings: contextSettings }).board;
  }
  return resolveBoardBudgetTokens(void 0, settings);
}
function boardReadValue(ctx, identity, config = {}) {
  const document = documentOf(ctx);
  const current = currentBoard(document, identity);
  const budget = budgetFor(ctx, void 0, identity, config, document, current.settings);
  const tokens = estimateTokens(current.text);
  return {
    ok: true,
    text: current.text,
    version: current.version,
    tokens,
    budget,
    overBudget: tokens > budget,
    migrated: current.migrated,
    updatedAt: current.updatedAt,
    ...current.author === void 0 ? {} : { author: current.author }
  };
}
async function persistMigratedBoard(ctx, identity, value2) {
  if (!value2.migrated || value2.text.trim().length === 0) return value2;
  const settings = settingsOf(ctx);
  if (settings?.mutate === void 0) return value2;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const strict = strictDocument(settings);
    if (!strict.ok) return value2;
    const store = normalizeBoardStore(strict.document?.[BOARD_KEY]);
    if (readBoardRecord(store, identity.projectId) !== void 0) return value2;
    const now = Date.now();
    const nextStore = writeBoardRecord(
      store,
      identity.projectId,
      value2.text,
      "migration",
      now,
      Math.max(0, value2.version - 1)
    );
    if (identity.rootId !== identity.projectId) delete nextStore.boards[identity.rootId];
    try {
      await settings.mutate(ORCH_NS, [{ op: "set", path: [BOARD_KEY], value: nextStore }], strict.revision);
    } catch (error) {
      if (error?.code === "SETTINGS_CONFLICT" && attempt < 2) continue;
      return value2;
    }
    const record = readBoardRecord(nextStore, identity.projectId);
    return {
      ...value2,
      version: record?.version ?? value2.version + 1,
      updatedAt: now,
      author: "migration"
    };
  }
  return value2;
}
async function readBoardPersisting(ctx, identity, config = {}) {
  return persistMigratedBoard(ctx, identity, boardReadValue(ctx, identity, config));
}
function eventSession(ctx, exec, rootId) {
  const current = exec?.agent?.session;
  if (typeof current?.id === "string" && current.id === rootId) return current;
  const sessions = ctx.get("sessions");
  return sessions?.get?.(rootId) ?? current;
}
function appendBoardVersion(ctx, exec, rootId, event) {
  const session = eventSession(ctx, exec, rootId);
  if (session?.append === void 0) {
    process.stderr.write("[enpoi-whiteboard] no live session for board history event\n");
    return;
  }
  try {
    session.append("context/board", { version: event }, { ignorable: true });
  } catch (error) {
    process.stderr.write(`[enpoi-whiteboard] board history append failed: ${errorText(error)}
`);
  }
}
async function commitBoard(ctx, config, identity, exec, args) {
  const requested = typeof args.baseVersion === "number" && Number.isFinite(args.baseVersion) ? Math.floor(args.baseVersion) : void 0;
  if (requested === void 0 || requested < 0) {
    return { ok: false, value: { ok: false, reason: "refused", message: "baseVersion is required (use board_read first)" } };
  }
  const settings = settingsOf(ctx);
  if (settings?.mutate === void 0) {
    return { ok: false, value: { ok: false, reason: "refused", message: "settings service unavailable \u2014 board not written" } };
  }
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const strict = strictDocument(settings);
    if (!strict.ok) return { ok: false, value: { ok: false, reason: "refused", message: strict.message } };
    const document = strict.document;
    const current = currentBoard(document, identity);
    const budget = budgetFor(ctx, exec, identity, config, document, current.settings);
    const currentTokens = estimateTokens(current.text);
    if (requested !== current.version) {
      return {
        ok: false,
        value: {
          ok: false,
          reason: "conflict",
          message: `version conflict: baseVersion ${requested} but the board is at version ${current.version}; board_read and retry`,
          version: current.version,
          tokens: currentTokens,
          budget
        }
      };
    }
    const applied = applyWriteArgs(args, current.text);
    if (!applied.ok) return { ok: false, value: { ok: false, reason: "refused", message: applied.message } };
    if (applied.text === current.text) {
      return {
        ok: true,
        value: { ok: true, op: "unchanged", version: current.version, tokens: currentTokens, budget, changed: false }
      };
    }
    const tokens = estimateTokens(applied.text);
    if (tokens > budget) {
      return {
        ok: false,
        value: {
          ok: false,
          reason: "refused",
          message: `over budget: the write is ${tokens} tokens (budget ${budget}); current board is ${currentTokens} tokens at version ${current.version}. Shorten the text and retry.`,
          version: current.version,
          tokens,
          budget
        }
      };
    }
    const now = Date.now();
    const nextStore = writeBoardRecord(current.store, identity.projectId, applied.text, identity.author, now, current.version);
    if (identity.rootId !== identity.projectId) delete nextStore.boards[identity.rootId];
    try {
      await settings.mutate(ORCH_NS, [{ op: "set", path: [BOARD_KEY], value: nextStore }], strict.revision);
    } catch (error) {
      lastError = error;
      if (error?.code === "SETTINGS_CONFLICT" && attempt < 2) continue;
      return { ok: false, value: { ok: false, reason: "refused", message: `board write failed: ${errorText(error)}` } };
    }
    const record = readBoardRecord(nextStore, identity.projectId);
    if (record !== void 0) {
      appendBoardVersion(ctx, exec, identity.rootId, {
        id: `${identity.projectId}:${record.version}`,
        projectId: identity.projectId,
        sessionId: identity.rootId,
        version: record.version,
        text: record.text,
        author: identity.author,
        createdAt: new Date(now).toISOString()
      });
    }
    return {
      ok: true,
      value: { ok: true, op: applied.op, version: record?.version ?? current.version + 1, tokens, budget, changed: true }
    };
  }
  return {
    ok: false,
    value: { ok: false, reason: "refused", message: `board write failed after retries: ${errorText(lastError)}` }
  };
}
function applyWriteArgs(args, currentText) {
  const hasText = Object.hasOwn(args, "text");
  const hasEdit = Object.hasOwn(args, "old") || Object.hasOwn(args, "new");
  if (hasText && hasEdit) return { ok: false, message: "pass either text (full replace) or old/new (literal edit), not both" };
  if (hasText) {
    if (typeof args.text !== "string") return { ok: false, message: "text must be a string" };
    return { ok: true, text: args.text, op: "replace" };
  }
  if (typeof args.old !== "string" || typeof args.new !== "string") {
    return { ok: false, message: "a literal edit requires string old and new; a full replace requires text" };
  }
  const edited = applyBoardEdit(currentText, args.old, args.new);
  if (!edited.ok) return { ok: false, message: edited.message };
  return { ok: true, text: edited.text, op: "edit" };
}
function renderRead(value2) {
  const footer = `\u2014 board v${value2.version} \xB7 ${value2.tokens}/${value2.budget} tokens${value2.overBudget ? " \xB7 OVER BUDGET" : ""}${value2.migrated ? " \xB7 migrated from legacy entries" : ""}`;
  if (value2.text.trim().length === 0) return `Board is empty (v${value2.version}, 0/${value2.budget} tokens). Use board_write to start it.`;
  return `${value2.text}${value2.text.endsWith("\n") ? "" : "\n"}
${footer}`;
}
function renderWrite(value2) {
  if (value2.ok === false) {
    const current = typeof value2.version === "number" ? ` current v${value2.version}` : "";
    return `${value2.reason === "conflict" ? "Board conflict" : "Board write refused"}: ${safeMessage(value2.message)}${current}`;
  }
  if (!value2.changed) return `Board unchanged (v${value2.version} \xB7 ${value2.tokens}/${value2.budget} tokens).`;
  return `Board ${value2.op === "edit" ? "edited" : "written"} (v${value2.version} \xB7 ${value2.tokens}/${value2.budget} tokens).`;
}
var BOARD_RESULT_PROPERTIES = {
  ok: { type: "boolean" },
  reason: { type: "string" },
  message: { type: "string" },
  text: { type: "string" },
  op: { type: "string" },
  version: { type: "number" },
  tokens: { type: "number" },
  budget: { type: "number" },
  overBudget: { type: "boolean" },
  migrated: { type: "boolean" },
  changed: { type: "boolean" }
};
function isObject(value2) {
  return typeof value2 === "object" && value2 !== null && !Array.isArray(value2);
}
function readRenderValue(value2) {
  if (isObject(value2) && value2.ok === true && typeof value2.text === "string" && typeof value2.version === "number") {
    return value2;
  }
  throw new Error("board_read rendered a value outside its output schema");
}
function writeRenderValue(value2) {
  if (isObject(value2) && typeof value2.ok === "boolean") return value2;
  throw new Error("board_write rendered a value outside its output schema");
}
function registerTools(ctx, config) {
  const tools = ctx.tools;
  if (tools === void 0) {
    process.stderr.write("[enpoi-whiteboard] no tools service \u2014 board tools not mounted\n");
    return;
  }
  tools.register({
    name: "board_read",
    description: [
      "Read the project briefing board for this session tree: one free-form Markdown text shared by the root session and its subagents, plus its current version.",
      "It is the durable project briefing \u2014 what the project is, its vision, where the code and docs live, conventions, and the current focus \u2014 kept short. Every write must carry the version returned here as baseVersion. Children read the root's board; use ctx_search for history, not the board."
    ].join(" "),
    parameters: { type: "object", properties: {}, required: [] },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { ...BOARD_RESULT_PROPERTIES },
        required: ["ok", "text", "version", "tokens", "budget", "overBudget", "migrated"]
      },
      render: (_args, value2) => [{ type: "text", text: renderRead(readRenderValue(value2)) }]
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const identity = await rootIdentity(ctx, exec);
      if ("error" in identity) {
        return { ok: true, text: "", version: 0, tokens: 0, budget: 0, overBudget: false, migrated: false, message: identity.error };
      }
      return readBoardPersisting(ctx, identity, config);
    }
  });
  tools.register({
    name: "board_write",
    description: [
      "Write the project briefing board for this session tree. Full replace: pass { text, baseVersion }. Literal edit: pass { old, new, baseVersion }; old must occur exactly once (same semantics as the file edit tool).",
      "Keep it durable and short \u2014 what the fleet must not have to repeat, not a transcript; update it when the project changes, not every turn. A stale baseVersion returns a conflict with the current version \u2014 re-read and retry. A write over the board budget is refused with the current size, so shorten the text. Identical content is a no-op."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "Full replacement text" },
        old: { type: "string", description: "Literal text to replace (unique match required)" },
        new: { type: "string", description: "Replacement for old (may be empty to delete)" },
        baseVersion: { type: "number", description: "Version returned by board_read; required for every write" }
      },
      required: ["baseVersion"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { ...BOARD_RESULT_PROPERTIES },
        required: ["ok"]
      },
      render: (_args, value2) => [{ type: "text", text: renderWrite(writeRenderValue(value2)) }]
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const identity = await rootIdentity(ctx, exec);
      if ("error" in identity) return { ok: false, reason: "refused", message: identity.error };
      const document = documentOf(ctx);
      const settings = boardBudgetSettings(document);
      if (identity.isChild && !settings.subagentsWrite) {
        return {
          ok: false,
          reason: "refused",
          message: "subagents read the board by default; the root session writes it (enable context.board.subagentsWrite to allow attributed child writes)"
        };
      }
      const committed = await commitBoard(ctx, config, identity, exec, args);
      return committed.value;
    }
  });
  tools.register({
    name: "whiteboard_read",
    description: "Deprecated alias for board_read (reads the project briefing text).",
    parameters: { type: "object", properties: {}, required: [] },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { ...BOARD_RESULT_PROPERTIES },
        required: ["ok", "text", "version", "tokens", "budget", "overBudget", "migrated"]
      },
      render: (_args, value2) => [{ type: "text", text: renderRead(readRenderValue(value2)) }]
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const identity = await rootIdentity(ctx, exec);
      if ("error" in identity) {
        return { ok: true, text: "", version: 0, tokens: 0, budget: 0, overBudget: false, migrated: false, message: identity.error };
      }
      return readBoardPersisting(ctx, identity, config);
    }
  });
  tools.register({
    name: "whiteboard_write",
    description: "Deprecated alias for board_write: writes the project briefing text. Pass { text, baseVersion } or { old, new, baseVersion }; legacy { entries } append as Markdown bullets.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string" },
        old: { type: "string" },
        new: { type: "string" },
        baseVersion: { type: "number" },
        entries: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              id: { type: "string" },
              kind: { type: "string" },
              text: { type: "string" },
              pinned: { type: "boolean" }
            },
            required: ["text"]
          }
        },
        mode: { type: "string" },
        scope: { type: "string" },
        sessionId: { type: "string" },
        projectId: { type: "string" }
      },
      required: []
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { ...BOARD_RESULT_PROPERTIES },
        required: ["ok"]
      },
      render: (_args, value2) => [{ type: "text", text: renderWrite(writeRenderValue(value2)) }]
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const identity = await rootIdentity(ctx, exec);
      if ("error" in identity) return { ok: false, reason: "refused", message: identity.error };
      const document = documentOf(ctx);
      const settings = boardBudgetSettings(document);
      if (identity.isChild && !settings.subagentsWrite) {
        return { ok: false, reason: "refused", message: "subagents read the board by default (context.board.subagentsWrite)" };
      }
      const current = currentBoard(document, identity);
      const legacyArgs = Array.isArray(args.entries) ? legacyEntriesToWrite(args.entries, current.text) : void 0;
      const baseVersion = typeof args.baseVersion === "number" ? args.baseVersion : current.version;
      const committed = await commitBoard(ctx, config, identity, exec, legacyArgs === void 0 ? { ...args, baseVersion } : { ...legacyArgs, baseVersion });
      return committed.value;
    }
  });
  for (const name2 of ["whiteboard_pin", "whiteboard_unpin", "whiteboard_forget"]) {
    tools.register({
      name: name2,
      description: `${name2} is deprecated: the board is one Markdown text; edit it with board_write({ old, new, baseVersion }).`,
      parameters: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"]
      },
      output: {
        schema: { type: "object", additionalProperties: false, properties: { ...BOARD_RESULT_PROPERTIES }, required: ["ok"] },
        render: (_args, value2) => [{ type: "text", text: renderWrite(writeRenderValue(value2)) }]
      },
      isConcurrencySafe: () => false,
      async execute() {
        return {
          ok: false,
          reason: "refused",
          message: "deprecated tool: the board is one free-form Markdown text \u2014 use board_read and board_write({ old, new, baseVersion })"
        };
      }
    });
  }
}
function legacyEntriesToWrite(entries, currentText) {
  const lines = [];
  for (const raw of entries) {
    if (!isObject(raw)) continue;
    const text = typeof raw.text === "string" ? raw.text.trim() : "";
    if (text.length === 0) continue;
    const kind = typeof raw.kind === "string" && raw.kind.length > 0 ? raw.kind : "note";
    const pin = raw.pinned === true ? "\u{1F4CC} " : "";
    lines.push(`- ${pin}[${kind}] ${text}`);
  }
  if (lines.length === 0) return void 0;
  const separator = currentText.length === 0 || currentText.endsWith("\n") ? "" : "\n";
  return { text: `${currentText}${separator}${lines.join("\n")}
` };
}
function latestKeeperText(session) {
  if (session?.eventAt === void 0 || typeof session.seq !== "number") return void 0;
  let keeperBlock;
  let checkpoint;
  try {
    for (let seq = 0; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq);
      if (event === void 0) continue;
      const data = event.data;
      if (event.type === "context/keeper-block") {
        if (typeof data?.version?.body === "string" && data.version.body.trim().length > 0) keeperBlock = data.version.body;
      } else if (event.type === "state/checkpoint") {
        if (typeof data?.text === "string" && data.text.trim().length > 0) checkpoint = data.text;
      }
    }
  } catch {
    return void 0;
  }
  return keeperBlock ?? checkpoint;
}
function briefingSettings(document) {
  const context = isObjectRecord(document?.context) ? document.context : void 0;
  const subagents = isObjectRecord(context?.subagents) ? context.subagents : {};
  const tokens = subagents.briefingTokens;
  const roles = Array.isArray(subagents.briefingRoles) ? subagents.briefingRoles.filter((role) => typeof role === "string" && role.length > 0) : void 0;
  return {
    enabled: subagents.briefing !== false,
    ...typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0 ? { tokens: Math.floor(tokens) } : {},
    ...roles === void 0 ? {} : { roles },
    defaultForRoles: subagents.briefingDefaultForRoles !== false
  };
}
function renderProjectBriefing(ctx, request) {
  try {
    const session = request.session;
    const identity = rootIdentitySync(ctx, session);
    if (session === void 0 || identity === void 0) return "";
    const document = documentOf(ctx);
    const settings = briefingSettings(document);
    if (!briefingRoleEnabled(settings, request.role)) return "";
    const current = currentBoard(document, identity);
    const rootSession = ctx.get("sessions")?.get?.(identity.rootId);
    const keeper = latestKeeperText(rootSession);
    const window = contextWindowForSession(ctx, session);
    return assembleProjectBriefing(
      { board: current.text, keeper },
      resolveBriefingTokens(window, settings.tokens)
    );
  } catch {
    return "";
  }
}
function installBriefing(ctx) {
  const host = ctx.get("subagents");
  if (host?.setBriefingProvider === void 0) return;
  const dispose = host.setBriefingProvider((request) => renderProjectBriefing(ctx, request));
  ctx.effect(() => dispose, "enpoi-whiteboard: project briefing provider");
}
function installInjection(ctx) {
  const systemPrompt = ctx.get("systemPrompt");
  if (systemPrompt?.context === void 0) {
    process.stderr.write("[enpoi-whiteboard] no systemPrompt service \u2014 runtime-context injection skipped\n");
    return;
  }
  const dispose = systemPrompt.context({
    name: BOARD_CONTEXT_NAME,
    order: BOARD_CONTEXT_ORDER,
    text: (assembly) => {
      try {
        const identity = rootIdentitySync(ctx, assembly?.session);
        if (identity === void 0 || identity.isChild) return "";
        const document = documentOf(ctx);
        const current = currentBoard(document, identity);
        return renderBoardInjection(current.text, current.version);
      } catch {
        return "";
      }
    }
  });
  ctx.effect(() => dispose, "enpoi-whiteboard: runtime-context injection");
}
async function boardReadForSession(ctx, sessionId) {
  const header = await headerOf(ctx, sessionId);
  if (header === void 0) {
    return { ok: true, text: "", version: 0, tokens: 0, budget: 0, overBudget: false, migrated: false };
  }
  const identity = await rootIdentity(ctx, { agent: { session: { id: sessionId, header } } });
  if ("error" in identity) {
    return { ok: true, text: "", version: 0, tokens: 0, budget: 0, overBudget: false, migrated: false };
  }
  return readBoardPersisting(ctx, identity);
}
function resolvedTextBoard(settings, facts = {}) {
  try {
    const store = normalizeBoardStore(readOrchestrationDocument(settings)?.[BOARD_KEY]);
    const candidates = [
      facts.projectId,
      facts.sessionId === void 0 ? void 0 : `session-${facts.sessionId}`,
      facts.parentSessionId === void 0 ? void 0 : `session-${facts.parentSessionId}`,
      facts.sessionId,
      facts.parentSessionId,
      facts.projectPath
    ];
    const seen = /* @__PURE__ */ new Set();
    for (const id of candidates) {
      if (id === void 0 || id.length === 0 || seen.has(id)) continue;
      seen.add(id);
      const record = readBoardRecord(store, id);
      if (record !== void 0 && record.text.trim().length > 0) return { text: record.text, version: record.version };
    }
    return void 0;
  } catch {
    return void 0;
  }
}
function resolvedBoard(settings, facts = {}) {
  try {
    return resolveBoard(normalizeStore(readOrchestrationDocument(settings)?.[LEGACY_KEY]), facts);
  } catch {
    return resolveBoard(normalizeStore(void 0), facts);
  }
}
async function boardWriteForSession(ctx, config, request) {
  const header = await headerOf(ctx, request.sessionId);
  if (header === void 0) {
    return { ok: false, reason: "refused", message: "session unavailable \u2014 board not written" };
  }
  const identity = await rootIdentity(ctx, { agent: { session: { id: request.sessionId, header } } });
  if ("error" in identity) return { ok: false, reason: "refused", message: identity.error };
  const document = documentOf(ctx);
  const settings = boardBudgetSettings(document);
  if (identity.isChild && !settings.subagentsWrite) {
    return {
      ok: false,
      reason: "refused",
      message: "subagents read the board by default; the root session writes it (enable context.board.subagentsWrite to allow attributed child writes)"
    };
  }
  const committed = await commitBoard(ctx, config, identity, void 0, {
    text: request.text,
    baseVersion: request.baseVersion
  });
  return committed.value;
}
function settingsFilePath() {
  const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
  return join(home, "profiles", "web", "cordis.patch.yml");
}
function backupSettingsFile() {
  const file = settingsFilePath();
  if (!existsSync(file)) return;
  const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
  const stamp = (/* @__PURE__ */ new Date()).toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const dir = join(home, "backups", "upgrade-migrations", stamp);
  mkdirSync(dir, { recursive: true, mode: 448 });
  const target = join(dir, "cordis.patch.yml");
  if (!existsSync(target)) copyFileSync(file, target);
}
async function migrateBoardsOnBoot(ctx) {
  const persistence = ctx.get("sessionPersistence");
  if (persistence?.list === void 0 || ctx.get("settings") === void 0) return;
  let snapshots;
  try {
    snapshots = await persistence.list();
  } catch (error) {
    ctx.logger?.warn?.(`enpoi-whiteboard: boot board migration could not list sessions: ${String(error)}`);
    return;
  }
  let backedUp = false;
  let migrated = 0;
  for (const snapshot of snapshots) {
    const header = snapshot.header;
    const id = typeof header?.id === "string" ? header.id : "";
    if (id === "" || typeof header?.parentSession === "string" && header.parentSession.length > 0) continue;
    const cwd = typeof header?.cwd === "string" ? header.cwd : "";
    const project = projectIdentity(ctx, cwd, id);
    const identity = {
      rootId: id,
      rootCwd: cwd,
      projectId: project.projectId,
      projectPath: project.projectPath,
      currentId: id,
      currentHeader: header,
      isChild: false,
      author: `root:${id}`
    };
    try {
      const value2 = boardReadValue(ctx, identity);
      if (!value2.migrated || value2.text.trim().length === 0) continue;
      if (!backedUp) {
        backupSettingsFile();
        backedUp = true;
      }
      const persisted = await persistMigratedBoard(ctx, identity, value2);
      if (persisted.version > value2.version) migrated += 1;
    } catch (error) {
      ctx.logger?.warn?.(`enpoi-whiteboard: boot board migration failed for ${id}: ${String(error)}`);
    }
  }
  if (migrated > 0) ctx.logger?.info?.(`enpoi-whiteboard: migrated ${String(migrated)} legacy board(s) on boot`);
}
function apply(ctx, config = {}) {
  const override = value(config.budgetTokens);
  const resolved = {
    ...typeof override === "number" && Number.isFinite(override) && override > 0 ? { budgetTokens: Math.floor(override) } : {}
  };
  registerTools(ctx, resolved);
  installInjection(ctx);
  installBriefing(ctx);
  if (typeof ctx.inject === "function") {
    ctx.inject(["settings", "sessionPersistence"], (scope) => {
      const timer = setTimeout(() => {
        void migrateBoardsOnBoot(scope);
      }, 1e4);
      timer.unref?.();
      scope.effect(() => () => {
        clearTimeout(timer);
      }, "enpoi-whiteboard: boot board migration");
    });
  }
  if (ctx.get("typert") !== void 0) {
    void Promise.resolve().then(() => (init_remote(), remote_exports)).then((remote) => {
      try {
        remote.mountWhiteboardRemote(
          ctx,
          (sessionId) => boardReadForSession(ctx, sessionId),
          (request) => boardWriteForSession(ctx, resolved, request)
        );
      } catch (error) {
        ctx.logger?.warn?.(`enpoi-whiteboard: remote mount failed: ${String(error)}`);
      }
    }).catch((error) => {
      ctx.logger?.warn?.(`enpoi-whiteboard: remote module failed to load: ${String(error)}`);
    });
  }
  process.stderr.write("[enpoi-whiteboard] mounted (project briefing board + spawn briefing for local children)\n");
}
export {
  Config,
  apply,
  boardReadForSession,
  boardReadValue,
  inject,
  name,
  projectIdentityFor,
  resolvedBoard,
  resolvedTextBoard
};
