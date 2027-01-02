// src/index.ts
import Schema from "@deepseek-ai/schemastery";
import { createHash as createHash3, randomUUID as randomUUID2 } from "node:crypto";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { existsSync as existsSync2, mkdirSync as mkdirSync4, readFileSync as readFileSync4, writeFileSync as writeFileSync2 } from "node:fs";
import { dirname as dirname6, join as join5 } from "node:path";

// src/asks.ts
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { redactApprovalText } from "@deepseek-ai/dsh-api-peer";
function askLabel(alias, sessionId, ask, fingerprint) {
  const what = ask.kind === "approval" ? `approval for tool "${ask.toolName ?? "unknown"}"` : `a user question${ask.questions?.[0] === void 0 ? "" : ` ("${ask.questions[0].question}")`}`;
  const why = ask.reason === void 0 || ask.reason === "" ? "" : ` \u2014 ${redactApprovalText(ask.reason)}`;
  const fp = fingerprint === void 0 || fingerprint === "" ? "" : ` [fp ${fingerprint}]`;
  const needs = ask.needsUser === true ? ` [needs user${ask.needsUserReason === void 0 || ask.needsUserReason === "" ? "" : `: ${ask.needsUserReason}`}]` : "";
  return `remote ask on ${alias}${fp} (${sessionId}): ${what}${why}${needs}`;
}
function pairFingerprint(pairing) {
  return createHash("sha256").update(pairing.pairId ?? pairing.peer).digest("hex").slice(0, 12);
}
function localDecisionToPeerAnswer(decision) {
  switch (decision) {
    case "allowed-once":
      return { outcome: "allowed-once", note: "local operator approved once \u2192 relayed as allowed-once" };
    case "rejected":
      return { outcome: "rejected", note: "local operator rejected \u2192 relayed as rejected" };
    case "cancelled":
      return { note: "local approval was withdrawn/cancelled \u2014 remote ask left unanswered" };
    case "unavailable":
      return { note: "local approval channel unavailable (no answerer/timeout) \u2014 remote ask left unanswered" };
    case "unsurfaced":
      return { note: "local approval service unavailable \u2014 ask recorded as a durable notice and left answerable via peer_answer" };
  }
}
function askSummary(ask) {
  const needs = ask.needsUser === true ? ` needsUser${ask.needsUserReason === void 0 || ask.needsUserReason === "" ? "" : `=${ask.needsUserReason}`}` : "";
  if (ask.kind === "approval") {
    const reason = ask.reason === void 0 || ask.reason === "" ? "" : ` (${redactApprovalText(ask.reason)})`;
    return `approval ${ask.askId} tool=${ask.toolName ?? "unknown"}${reason}${needs}`;
  }
  const questions = ask.questions ?? [];
  const rendered = questions.map(renderQuestion).join("; ");
  return `question ${ask.askId} (${String(questions.length)} item${questions.length === 1 ? "" : "s"})${rendered === "" ? "" : `: ${rendered}`}${needs}`;
}
function userConfirmedOf(request) {
  return typeof request === "object" && request !== null && request.userConfirmed === true;
}
function relayAnswerExtras(ask) {
  return ask.needsUser === true ? { userConfirmed: true } : {};
}
function askPendingNoticeText(alias, ask) {
  const needs = ask.needsUser === true ? ` \u2014 this request needs the user${ask.needsUserReason === void 0 || ask.needsUserReason === "" ? "" : ` (${ask.needsUserReason})`}; ask your user and pass userConfirmed: true` : "";
  return `remote ask ${ask.askId} is pending \u2014 answer with peer_answer (alias ${JSON.stringify(alias)}, askId ${JSON.stringify(ask.askId)}) or on the target device${needs}`;
}
function renderQuestion(question) {
  const options = (question.options ?? []).map((option) => option.label).join(", ");
  const multi = question.multiSelect === true ? " multi" : "";
  return `"${question.question}" (id=${question.id}${multi}${options === "" ? "" : `; options: ${options}`})`;
}
function normalizeQuestionSelections(questions, selections) {
  if (questions.length === 0) return { ok: false, message: "the question ask carries no questions" };
  if (selections.length === 0) return { ok: false, message: "no selected labels were provided (use --select <label> or an answers[] entry)" };
  const byId = new Map(questions.map((question) => [question.id, question]));
  const answers = [];
  for (const selection of selections) {
    const question = byId.get(selection.id);
    if (question === void 0) {
      return { ok: false, message: `unknown question id ${JSON.stringify(selection.id)}; the ask has ${questions.map((item) => item.id).join(", ")}` };
    }
    if (answers.some((answer) => answer.id === selection.id)) {
      return { ok: false, message: `question ${JSON.stringify(selection.id)} was selected twice` };
    }
    if (selection.selected.length === 0) {
      return { ok: false, message: `question ${JSON.stringify(selection.id)} has no selected label` };
    }
    if (question.multiSelect !== true && selection.selected.length > 1) {
      return { ok: false, message: `question ${JSON.stringify(selection.id)} is single-select but got ${String(selection.selected.length)} labels` };
    }
    const labels = (question.options ?? []).map((option) => option.label);
    for (const label of selection.selected) {
      if (labels.length > 0 && !labels.includes(label)) {
        return { ok: false, message: `${JSON.stringify(label)} is not an option of question ${JSON.stringify(selection.id)} (options: ${labels.join(", ")})` };
      }
      if (selection.selected.filter((candidate) => candidate === label).length > 1) {
        return { ok: false, message: `${JSON.stringify(label)} was selected twice for question ${JSON.stringify(selection.id)}` };
      }
    }
    answers.push({
      id: selection.id,
      selected: [...selection.selected],
      ...selection.custom === void 0 || selection.custom === "" ? {} : { custom: selection.custom }
    });
  }
  const unanswered = questions.filter((question) => !answers.some((answer) => answer.id === question.id));
  if (unanswered.length > 0) {
    return { ok: false, message: `question${unanswered.length === 1 ? "" : "s"} ${unanswered.map((question) => JSON.stringify(question.id)).join(", ")} not answered` };
  }
  return { ok: true, answer: { answers } };
}
function appendAskNotice(path, notice) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(notice)}
`, { mode: 384 });
  } catch {
  }
}
function defaultNoticesPath(dshHome) {
  return `${dshHome.replace(/\/+$/u, "")}/peer-bridge/asks.jsonl`;
}

// src/peer-client.ts
import { MIN_WIRE_PROTOCOL_VERSION, PEER_METHODS_DIGEST, PEER_SCHEMA_DIGEST, WIRE_PROTOCOL_VERSION, endpointKindOf, isLoopbackHostname, isTailnetHostname, rankConnectionEndpoints, transportFailureNeverSent } from "@deepseek-ai/dsh-api-peer";
import { buildSealedRequest, isSealedFollowFrame, openFollowFrame, openSealedResponse, requestAad, seal as sealEnvelope } from "@deepseek-ai/dsh-api-peer";

// src/caller-version.ts
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname as dirname2, join } from "node:path";
import { fileURLToPath } from "node:url";
var CALLER_HARNESS_VERSION_ENV = "DSH_PEER_HARNESS_VERSION";
var ADJACENT_WALK_DEPTH = 6;
var CallerVersionError = class extends Error {
  /** Peer error code the tool layer reports for this failure. */
  code = "gateway/internal";
  /**
   * @param message - the failure, naming every source and the env override.
   */
  constructor(message) {
    super(message);
    this.name = "CallerVersionError";
  }
};
function manifestStringAt(path, key = "version") {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return void 0;
    const value = parsed[key];
    return typeof value === "string" && value.trim() !== "" ? value.trim() : void 0;
  } catch {
    return void 0;
  }
}
function adjacentPeerManifest(moduleUrl) {
  let dir = dirname2(fileURLToPath(moduleUrl));
  for (let depth = 0; depth < ADJACENT_WALK_DEPTH; depth += 1) {
    const candidate = join(dir, "node_modules", "@deepseek-ai", "dsh-api-peer", "package.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname2(dir);
    if (parent === dir) return void 0;
    dir = parent;
  }
  return void 0;
}
function runningInstallVersion(entryPath) {
  if (entryPath === void 0 || entryPath === "") return void 0;
  let entry = entryPath;
  try {
    entry = realpathSync(entryPath);
  } catch {
  }
  let dir = dirname2(entry);
  for (; ; ) {
    if (basename(dir) === "harness") {
      const version = manifestStringAt(join(dir, "install-state.json"));
      if (version !== void 0) return version;
    }
    const parent = dirname2(dir);
    if (parent === dir) return void 0;
    dir = parent;
  }
}
function resolveCallerHarnessVersion(sources = {}) {
  const env = sources.env ?? process.env;
  const explicit = sources.harnessVersion ?? env[CALLER_HARNESS_VERSION_ENV];
  if (typeof explicit === "string" && explicit.trim() !== "") return explicit.trim();
  const manifest = sources.peerManifestPath ?? adjacentPeerManifest(import.meta.url);
  const adjacent = manifest === void 0 ? void 0 : manifestStringAt(manifest);
  if (adjacent !== void 0) return adjacent;
  const running = runningInstallVersion(sources.entryPath ?? process.argv[1]);
  if (running !== void 0) return running;
  const home = sources.dshHome ?? (env.DSH_HOME !== void 0 && env.DSH_HOME !== "" ? env.DSH_HOME : join(homedir(), ".dsh"));
  const installed = manifestStringAt(join(home, "harness", "install-state.json"));
  if (installed !== void 0) return installed;
  throw new CallerVersionError(
    `cannot determine the caller harness version (no ${CALLER_HARNESS_VERSION_ENV}, no @deepseek-ai/dsh-api-peer manifest beside this plugin, and no harness/install-state.json beside the running harness or under ${home}) \u2014 set ${CALLER_HARNESS_VERSION_ENV} to this build's version`
  );
}

// src/peer-client.ts
var PeerBridgeError = class extends Error {
  /** Stable peer error code (`peer/*`, `gateway/*`). */
  code;
  /** Structured details from the host envelope. */
  details;
  /** Endpoint the failing call targeted. */
  endpoint;
  /**
   * @param code - stable error code.
   * @param message - human-readable failure.
   * @param endpoint - target base URL.
   * @param details - structured details.
   */
  constructor(code, message, endpoint, details = {}) {
    super(message);
    this.name = "PeerBridgeError";
    this.code = code;
    this.details = details;
    this.endpoint = endpoint;
  }
};
var SCHEMA_DIGEST = PEER_SCHEMA_DIGEST;
var METHODS_DIGEST = PEER_METHODS_DIGEST;
var PROTOCOL_VERSION = WIRE_PROTOCOL_VERSION;
var DEFAULT_BACKOFF = { initialMs: 250, maxMs: 4e3, factor: 2 };
var WAIT_QUIESCENT_MAX_MS = 1e4;
var REPAIR_PAGE_LIMIT = 20;
var GAP_RECONNECT_LIMIT = 3;
var READ_ONLY_METHODS = /* @__PURE__ */ new Set([
  "handshake",
  "state",
  "list",
  "sessions",
  "models",
  "receipt",
  "ready",
  "exportList",
  "exportFetch",
  "asks",
  "waitQuiescent",
  "page",
  "transcript",
  "debugDigest",
  "debugSnapshot",
  "debugDiagnostics",
  "settingsGet",
  "syncManifest",
  "syncPull",
  "health",
  "result",
  "resultFetch",
  "progress",
  "echo",
  "searchSessions"
]);
var HANDSHAKE_TIMEOUT_MS = 1e4;
var READ_ONLY_TIMEOUT_MS = 6e4;
function callTimeoutMs(namespace, method) {
  if (method === "handshake") return HANDSHAKE_TIMEOUT_MS;
  if (method === "waitQuiescent" || isEffectfulCall(namespace, method)) return void 0;
  return READ_ONLY_TIMEOUT_MS;
}
var READ_ONLY_BY_NAMESPACE = {
  peer: READ_ONLY_METHODS,
  "peer.admin": /* @__PURE__ */ new Set(["info"]),
  "peer.exec": /* @__PURE__ */ new Set(["handshake", "pending", "result", "fsRead", "fsList", "fsStat", "fsGlob", "fsGrep", "sysinfo"])
};
function isEffectfulCall(namespace, method) {
  const readOnly = READ_ONLY_BY_NAMESPACE[namespace];
  if (readOnly === void 0) return true;
  return !readOnly.has(method);
}
var CALLER_TERMINAL_CODES = /* @__PURE__ */ new Set([
  "gateway/bad-request",
  "peer/version-skew",
  "peer/not-paired",
  "peer/not-found",
  "peer/forbidden",
  "peer/follow-needs-update",
  "peer/follow-integrity",
  "peer/follow-unsealed-lan",
  "peer/remote-off"
]);
var PeerClient = class {
  /**
   * @param options - target endpoint, identity, and carrier replacements.
   */
  constructor(options) {
    this.options = options;
    this.endpoint = options.endpoint.replace(/\/+$/u, "");
    const advertised = options.endpoints ?? [];
    const ranked = [this.endpoint, ...advertised.map((value) => value.replace(/\/+$/u, ""))];
    const seen = /* @__PURE__ */ new Set();
    const unique = ranked.filter((endpoint) => {
      if (endpoint === "" || seen.has(endpoint)) return false;
      seen.add(endpoint);
      return true;
    });
    this.endpoints = orderEndpoints(this.endpoint, unique);
    this.endpoint = this.endpoints[0] ?? this.endpoint;
    this.headers = options.headers ?? {};
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.webSocketFactory = options.webSocket ?? defaultWebSocket;
    this.backoff = options.backoff ?? DEFAULT_BACKOFF;
    this.maxReconnects = options.maxReconnects;
    this.pageSize = options.pageSize ?? 50;
  }
  endpoint;
  endpoints;
  headers;
  fetchImpl;
  webSocketFactory;
  backoff;
  maxReconnects;
  pageSize;
  boundedFollow;
  /** Whether the negotiated host advertised sealed follow (undefined = not asked). */
  sealedFollow;
  /** Whether the negotiated host advertised the sealed WebSocket proof (undefined = not asked). */
  wsProofSupported;
  /** Negotiate against the target; a protocol mismatch surfaces `peer/version-skew`. */
  async handshake(signal) {
    const schemaDigest = this.options.schemaDigest ?? SCHEMA_DIGEST;
    const value = await this.rpc("handshake", {
      protocolVersion: PROTOCOL_VERSION,
      minProtocolVersion: MIN_WIRE_PROTOCOL_VERSION,
      maxProtocolVersion: PROTOCOL_VERSION,
      harnessVersion: this.options.harnessVersion ?? resolveCallerHarnessVersion(),
      schemaDigest,
      device: this.options.device
    }, signal);
    const handshakeRecord = value;
    const peerMin = typeof handshakeRecord.minProtocolVersion === "number" ? handshakeRecord.minProtocolVersion : value.protocolVersion;
    const peerMax = typeof handshakeRecord.maxProtocolVersion === "number" ? handshakeRecord.maxProtocolVersion : value.protocolVersion;
    if (peerMax < MIN_WIRE_PROTOCOL_VERSION || peerMin > PROTOCOL_VERSION) {
      const updateDevice = peerMax < MIN_WIRE_PROTOCOL_VERSION ? this.deviceLabel(this.endpoint) : this.options.device;
      throw new PeerBridgeError("peer/version-skew", `Update ${updateDevice}`, this.endpoint, {
        expected: PROTOCOL_VERSION,
        received: value.protocolVersion,
        min: MIN_WIRE_PROTOCOL_VERSION,
        max: PROTOCOL_VERSION,
        peerMin,
        peerMax,
        device: updateDevice
      });
    }
    this.boundedFollow = value.capabilities.includes("bounded-follow");
    if (value.capabilities.includes("shape-digest") && value.schemaDigest !== schemaDigest) {
      this.options.onCompatibilityWarning?.("peer handshake schemaDigest differs from this caller");
    }
    const methodsDigest = value.methodsDigest ?? (value.capabilities.includes("shape-digest") ? void 0 : value.schemaDigest);
    if (methodsDigest && methodsDigest !== METHODS_DIGEST) {
      this.options.onCompatibilityWarning?.("peer handshake methodsDigest differs from this caller");
    }
    return value;
  }
  /** Read the latch for one target. */
  state(target, signal) {
    return this.rpc("state", { target }, signal);
  }
  /** List the pairings the host exposes, optionally narrowed to one resolved target. */
  list(request = {}, signal) {
    return this.rpc("list", request, signal);
  }
  /** List the host's Sessions this pairing may discover, newest first. */
  sessions(request, signal) {
    return this.rpc("sessions", request, signal);
  }
  /** Bind an existing Session to the pairing so later calls resolve to it. */
  attach(request) {
    return this.rpc("attach", request);
  }
  /** Mark or unmark one of the host's Sessions as shared. */
  share(request) {
    return this.rpc("share", request);
  }
  /**
   * Read the policy-filtered chains and models one alias may select.
   * @param request - alias, participant, optional filter, cursor, and page limit.
   * @returns selectable chains/models with the policy echoed for the controller.
   */
  models(request) {
    return this.rpc("models", request);
  }
  /** Create or adopt a Session under a pairing alias. */
  create(request) {
    return this.rpc("create", request);
  }
  /** Admit a queued peer turn. */
  prompt(request) {
    return this.rpc("prompt", request);
  }
  /** Read one input receipt; a missing entry does not prove non-admission. */
  receipt(request, signal) {
    return this.rpc("receipt", request, signal);
  }
  /** Rotate a fence, extend the expiry, or revoke a bound job. */
  jobUpdate(request) {
    return this.rpc("jobUpdate", request);
  }
  /** Read authenticated readiness for one alias. */
  ready(request) {
    return this.rpc("ready", request);
  }
  /** List metadata for a worker's export files. */
  exportList(request) {
    return this.rpc("exportList", request);
  }
  /** Fetch one bounded export; the caller verifies the returned digest and size. */
  exportFetch(request) {
    return this.rpc("exportFetch", request);
  }
  /** Cancel the target's active turn. */
  cancel(request) {
    return this.rpc("cancel", request);
  }
  /** Read retained asks for the selected alias binding. */
  asks(request) {
    return this.rpc("asks", request);
  }
  /** Wait for an observation, not proof of quiescence. */
  waitQuiescent(request) {
    const timeoutMs = Number.isSafeInteger(request.timeoutMs) ? Math.max(1, Math.min(request.timeoutMs, WAIT_QUIESCENT_MAX_MS)) : WAIT_QUIESCENT_MAX_MS;
    return this.rpc("waitQuiescent", { alias: request.alias, timeoutMs });
  }
  /** Settle a pending ask. */
  answer(request) {
    return this.rpc("answer", request);
  }
  /**
   * Switch one idle Session's routing for its next turn.
   * @param request - target, participant, request id, requested route or chain, and optional effort.
   * @returns the applied selection, the previous one when known, and replay status.
   */
  selectModel(request) {
    return this.rpc("selectModel", request);
  }
  /** Read the deployment settings this pair may control. */
  settingsGet(request) {
    return this.rpc("settingsGet", request);
  }
  /** Apply closed-set settings changes through the ordinary settings seam. */
  settingsSet(request) {
    return this.rpc("settingsSet", request);
  }
  /** Read one backwards history window for repair. */
  page(request, signal) {
    return this.rpc("page", request, signal);
  }
  /** Read a bounded transcript tail plus normalized status (capability `transcript-tail`). */
  transcript(request) {
    return this.rpc("transcript", request);
  }
  /** Archive one resolved Session in the target's Workspace registry (capability `session-archive`). */
  archive(request) {
    return this.rpc("archive", request);
  }
  /** Read the one-call Session digest (debug exposure only). */
  debugDigest(request, signal) {
    return this.rpc("debugDigest", request, signal);
  }
  /** Read what the model was last sent; bodies only on a user-owned debug pair. */
  debugSnapshot(request, signal) {
    return this.rpc("debugSnapshot", request, signal);
  }
  /** Read the target's incident store (list + patterns; debug exposure only). */
  debugDiagnostics(request) {
    return this.rpc("debugDiagnostics", request);
  }
  /**
   * Open one descendant child's own stream (debug exposure only). Shares the
   * `peer.follow` frame contract; the caller normally reads a bounded prefix.
   * @param request - parent target, child id, and opening window.
   * @param signal - caller cancellation closing the socket.
   * @returns frames exactly as the host sends them.
   */
  async *followDebugChild(request, signal) {
    yield* this.followOnce(request, signal, "peer/debugFollowChild");
  }
  /**
   * Cheap reachability probe: one bounded `peer.state` read.
   *
   * A sleep, a cut link, or a dead host leaves a follow socket open and silent,
   * so the follow loop cannot tell "the host is gone" from "the model is
   * thinking" without an independent call. This answers only reachability:
   * any response — including a structured error — means reachable; only a
   * transport failure or the deadline means the host did not answer.
   * @param target - resolved peer target.
   * @param options - deadline and caller cancellation.
   * @returns true when the host answered within the deadline; false when it did not.
   */
  async probe(target, options) {
    const signals = [AbortSignal.timeout(options.timeoutMs)];
    if (options.signal !== void 0) signals.push(options.signal);
    try {
      await this.rpc("state", { target }, AbortSignal.any(signals));
      return true;
    } catch (error) {
      return !(error instanceof PeerBridgeError && error.code === "peer/target-unreachable");
    }
  }
  /**
   * Open one follow generation without reconnect handling.
   * @param request - target and window options.
   * @param signal - caller cancellation closing the socket.
   * @returns frames exactly as the host sends them.
   */
  async *followOnce(request, signal, endpoint = "peer/follow") {
    if (signal.aborted) return;
    const seal = this.options.seal;
    const plain = this.endpoint.startsWith("http:");
    const trustedPlain = isTrustedPlainEndpoint(this.endpoint);
    let sealing = false;
    let wsHeaders = this.headers;
    if (plain) {
      if (seal !== void 0) {
        if (this.sealedFollow === void 0 || this.wsProofSupported === void 0) {
          const negotiated = await this.handshake();
          this.sealedFollow = negotiated.capabilities.includes("sealed-follow");
          this.wsProofSupported = negotiated.capabilities.includes("ws-proof");
        }
        if (this.wsProofSupported === true) {
          if (this.sealedFollow !== true) {
            throw new PeerBridgeError("peer/follow-needs-update", `Update ${this.deviceLabel(this.endpoint)}`, this.endpoint);
          }
          const proof = await this.wsProof("/api/remote.mux", signal);
          wsHeaders = { "x-enpoi-pair-id": seal.pairId, "x-enpoi-pair-proof": proof };
          sealing = true;
        } else if (trustedPlain) {
          if (this.options.requireSealedFollow === true && this.sealedFollow !== true) {
            throw new PeerBridgeError("peer/follow-needs-update", `Update ${this.deviceLabel(this.endpoint)}`, this.endpoint);
          }
          wsHeaders = this.headers;
          sealing = this.sealedFollow === true;
        } else {
          throw new PeerBridgeError("peer/follow-needs-update", `Update ${this.deviceLabel(this.endpoint)}`, this.endpoint);
        }
      } else if (this.headers.authorization !== void 0 || this.headers.Authorization !== void 0) {
        if (!trustedPlain) {
          throw new PeerBridgeError("peer/follow-needs-update", `Update ${this.deviceLabel(this.endpoint)}`, this.endpoint);
        }
        wsHeaders = this.headers;
        sealing = false;
      } else {
        wsHeaders = {};
        sealing = false;
      }
    } else {
      sealing = seal !== void 0 && this.options.requireSealedFollow === true;
      if (sealing) {
        if (this.sealedFollow === void 0) {
          const negotiated = await this.handshake();
          this.sealedFollow = negotiated.capabilities.includes("sealed-follow");
        }
        if (this.sealedFollow !== true) {
          throw new PeerBridgeError("peer/follow-needs-update", `Update ${this.deviceLabel(this.endpoint)}`, this.endpoint);
        }
      }
    }
    let sealedSeq = 0;
    const socket = this.webSocketFactory(this.muxUrl(), wsHeaders);
    const streamId = `peer-${randomToken()}`;
    const queue = [];
    let wake;
    let closed = false;
    let opened = false;
    const openedSocket = () => opened;
    let frameNumber = 0;
    let cursor;
    let integrity;
    const notify = () => {
      wake?.();
      wake = void 0;
    };
    const onMessage = (event) => {
      const text2 = messageText(event);
      if (text2 === void 0) return;
      let parsed;
      try {
        parsed = JSON.parse(text2);
      } catch {
        return;
      }
      if (typeof parsed !== "object" || parsed === null) return;
      const frame = parsed;
      if (frame.streamId !== streamId || frame.type !== "item" && frame.type !== "error" && frame.type !== "end") return;
      let value = frame.type === "error" ? frame.error ?? frame.value : frame.value;
      if (sealing && frame.type === "item") {
        if (!isSealedFollowFrame(value)) {
          integrity = new PeerBridgeError("peer/follow-integrity", "sealed follow frame expected", this.endpoint, { reason: "missing-seal" });
          queue.length = 0;
          closed = true;
          notify();
          socket.close();
          return;
        }
        if (value.seq !== sealedSeq + 1) {
          integrity = new PeerBridgeError("peer/follow-integrity", "sealed follow frame is out of order or replayed", this.endpoint, { reason: "sequence" });
          queue.length = 0;
          closed = true;
          notify();
          socket.close();
          return;
        }
        try {
          value = openFollowFrame(seal.pairId, seal.sealKey, streamId, value);
          sealedSeq = frame.value.seq;
        } catch {
          integrity = new PeerBridgeError("peer/follow-integrity", "sealed follow frame failed authentication", this.endpoint, { reason: "tag" });
          queue.length = 0;
          closed = true;
          notify();
          socket.close();
          return;
        }
      }
      queue.push({ streamId, type: frame.type, value });
      notify();
    };
    const onClose = () => {
      closed = true;
      notify();
    };
    const isClosed = () => closed;
    const onAbort = () => {
      closed = true;
      notify();
      socket.close();
    };
    const openTimer = setTimeout(onAbort, 1e4).unref();
    const onOpen = () => {
      clearTimeout(openTimer);
      if (isClosed()) return;
      try {
        socket.send(JSON.stringify({ type: "open", streamId, endpoint, payload: { args: { request: sealing ? { ...request, sealed: true, sealStreamId: streamId } : request } } }));
        opened = true;
      } catch {
        onAbort();
      }
    };
    socket.addEventListener("message", onMessage);
    socket.addEventListener("close", onClose);
    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      while (!signal.aborted) {
        if (integrity !== void 0) throw integrity;
        const frame = queue.shift();
        if (frame === void 0) {
          if (isClosed()) {
            if (this.boundedFollow === true && openedSocket()) yield gapAfter(cursor, "upstream-closed");
            if (!openedSocket()) throw this.unreachable(this.endpoint);
            return;
          }
          await new Promise((resolve) => {
            wake = resolve;
          });
          continue;
        }
        if (frame.type === "item") {
          if (typeof frame.value !== "object" || frame.value === null || !("type" in frame.value)) throw this.unreachable(this.endpoint);
          const value = frame.value;
          if (value.type === "gap" || value.type === "end") {
            yield value;
            return;
          }
          if ("cursor" in value) cursor = value.cursor;
          try {
            yield value;
          } finally {
            if (this.boundedFollow !== false && !isClosed() && !signal.aborted) {
              try {
                socket.send(JSON.stringify({ type: "item", streamId, value: { type: "ack", frame: ++frameNumber } }));
              } catch {
                onAbort();
              }
            }
          }
          continue;
        }
        if (frame.type === "error") {
          throw decodeFailure(frame.value, this.endpoint, this.deviceLabel(this.endpoint));
        }
        if (this.boundedFollow === true) yield gapAfter(cursor, "upstream-closed");
        return;
      }
    } finally {
      clearTimeout(openTimer);
      signal.removeEventListener("abort", onAbort);
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("close", onClose);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onAbort);
      socket.close();
      if (queue.length > 0) queue.length = 0;
    }
  }
  /**
   * Stream frames with automatic reconnect and durable-hole repair.
   * @param request - target and window options.
   * @param signal - caller cancellation; the only way to stop a healthy stream.
   * @returns follow frames across reconnects; repair records precede the new snapshot.
   */
  async *follow(request, signal) {
    let lastCursor;
    let settled = false;
    let boundSession;
    let attempt = 0;
    let gapAttempts = 0;
    let recovering = false;
    let recoveryThrough = -1;
    while (!signal.aborted) {
      let progressed = false;
      let lost;
      let transportFailure = false;
      let atCapacity;
      try {
        for await (const frame of this.followOnce(request, signal)) {
          if (frame.type === "gap") {
            lost = frame;
            break;
          }
          progressed = true;
          if (frame.type === "snapshot") {
            if (boundSession !== void 0 && frame.target.sessionId !== boundSession) {
              yield { type: "end", reason: "target-detached" };
              return;
            }
            boundSession = frame.target.sessionId;
            settled = isSettledSnapshot(frame);
            if (recovering && frame.cursor < recoveryThrough) {
              throw new PeerBridgeError("peer/gap", "The follow snapshot is older than the required repair cut.", this.endpoint);
            }
            if (lastCursor !== void 0) {
              const oldest = frame.records[0]?.seq ?? frame.cursor + 1;
              if (oldest > lastCursor + 1) {
                const target = { kind: "session", sessionId: frame.target.sessionId };
                yield* this.repairForward(target, lastCursor, oldest, signal, recovering);
              }
            }
            lastCursor = Math.max(lastCursor ?? -1, frame.cursor);
            recovering = false;
            recoveryThrough = -1;
          } else if (frame.type === "event") {
            if (frame.cursor > (lastCursor ?? -1)) gapAttempts = 0;
            lastCursor = Math.max(lastCursor ?? -1, frame.cursor);
            settled = false;
          } else if (frame.type === "state") {
            lastCursor = Math.max(lastCursor ?? -1, frame.cursor);
            settled = frame.state.pendingAsks.length === 0 && frame.state.activeDescendants === 0 && frame.state.descendantsExact !== false && frame.state.latch === "idle";
          }
          yield frame;
          if (frame.type === "end") return;
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof PeerBridgeError) {
          if (CALLER_TERMINAL_CODES.has(error.code)) throw error;
          if (error.code === "peer/unavailable" && error.details.reason === "follow-capacity") {
            atCapacity = new PeerBridgeError(error.code, "Peer follow is at capacity; back off before reopening.", this.endpoint, { reason: "follow-capacity" });
          }
          if (error.code === "peer/gap") lost = gapFromError(error.details.gap, lastCursor);
          if (error.code === "peer/target-unreachable" || error.code === "peer/target-error") transportFailure = true;
        }
      }
      if (signal.aborted) return;
      const transportGap = lost !== void 0 && (lost.reason === "upstream-closed" || lost.reason === "idle-timeout" || lost.reason === "open-timeout");
      if ((transportFailure || transportGap) && this.endpoints.length > 1) {
        const index = Math.max(0, this.endpoints.indexOf(this.endpoint));
        const next = this.endpoints[(index + 1) % this.endpoints.length];
        if (next !== void 0) this.endpoint = next;
      }
      if (settled && lost !== void 0 && SETTLED_GAP_REASONS.has(lost.reason)) {
        yield { type: "end", reason: "closed" };
        return;
      }
      if (lost !== void 0 || recovering) {
        recovering = true;
        gapAttempts += 1;
        if (lost !== void 0) {
          recoveryThrough = Math.max(recoveryThrough, lost.toSeq ?? -1, lastCursor ?? -1);
          yield lost;
        }
        if (gapAttempts > Math.min(this.maxReconnects ?? GAP_RECONNECT_LIMIT, GAP_RECONNECT_LIMIT)) {
          throw new PeerBridgeError("peer/gap", "Peer follow could not repair history within the retry limit; retry following the same request.", this.endpoint);
        }
      }
      attempt = recovering ? gapAttempts : progressed ? 1 : attempt + 1;
      if (this.maxReconnects !== void 0 && attempt > this.maxReconnects) {
        throw atCapacity ?? this.unreachable(this.endpoint);
      }
      await delay(backoffDelay(this.backoff, attempt), signal);
    }
  }
  /**
   * Fill a durable hole between two cursors by paging backwards from the newer cut.
   * A hole the pages cannot prove contiguous emits `onWarning` with the missing range.
   * @param target - resolved peer target.
   * @param fromExclusive - last durable seq the caller already folded.
   * @param toExclusive - first durable seq the caller is about to receive.
   * @param signal - caller cancellation.
   * @param strict - refuse incomplete repair after an explicit gap.
   * @returns the missing records in ascending seq order.
   */
  async *repairForward(target, fromExclusive, toExclusive, signal, strict = false) {
    const collected = [];
    let throughSeq = toExclusive - 1;
    let hole;
    let pages = 0;
    let complete = throughSeq <= fromExclusive;
    while (pages < REPAIR_PAGE_LIMIT) {
      if (signal.aborted || throughSeq <= fromExclusive) break;
      const value = await this.page({ target, throughSeq, maxMessages: this.pageSize }, signal);
      pages += 1;
      if (value.records.length === 0) {
        complete = !value.hasMore;
        hole = { from: fromExclusive + 1, to: throughSeq + 1 };
        break;
      }
      for (const record2 of value.records) {
        if (record2.seq > fromExclusive && record2.seq < toExclusive) collected.push(record2);
      }
      const oldest = value.records[0]?.seq;
      if (oldest === void 0 || oldest <= fromExclusive + 1 || !value.hasMore) {
        complete = true;
        if (oldest !== void 0 && oldest > fromExclusive + 1) hole = { from: fromExclusive + 1, to: oldest };
        break;
      }
      throughSeq = oldest - 1;
    }
    if (strict && !complete && !signal.aborted) throw new PeerBridgeError("peer/gap", "Peer history repair exceeded its page limit.", this.endpoint);
    if (strict) hole = void 0;
    if (!strict && hole === void 0 && !signal.aborted && throughSeq > fromExclusive) {
      hole = { from: fromExclusive + 1, to: throughSeq + 1 };
    }
    if (hole !== void 0) this.options.onWarning?.(hole);
    collected.sort((left, right) => left.seq - right.seq);
    for (const record2 of collected) yield { type: "event", record: record2, cursor: record2.seq };
  }
  async rpc(method, args, signal, namespace = "peer") {
    let last;
    const timeoutMs = callTimeoutMs(namespace, method);
    for (const candidate of this.endpoints) {
      const limit = timeoutMs === void 0 ? void 0 : AbortSignal.timeout(timeoutMs);
      const attempt = limit === void 0 ? signal : signal === void 0 ? limit : AbortSignal.any([signal, limit]);
      try {
        const value = await this.rpcAt(candidate, method, args, attempt, namespace);
        this.endpoint = candidate;
        noteEndpointHealth(candidate, true);
        try {
          this.options.onContact?.();
        } catch {
        }
        return value;
      } catch (error) {
        if (limit?.aborted === true && signal?.aborted !== true && method !== "handshake") {
          throw new PeerBridgeError(
            "peer/timeout",
            `${this.deviceLabel(candidate)} did not answer ${method} within ${String((timeoutMs ?? 0) / 1e3)} seconds; it may be busy or frozen`,
            candidate,
            { endpoint: candidate, device: this.deviceLabel(candidate), method }
          );
        }
        if (!isTransportFailure(error)) throw error;
        last = error;
        noteEndpointHealth(candidate, false);
        if (signal?.aborted === true) throw error;
        if (isEffectfulCall(namespace, method) && !transportFailureNeverSent(error)) {
          throw new PeerBridgeError(
            "peer/result-unknown",
            `${this.deviceLabel(candidate)} may have received ${method}; the result is unknown and the call was not retried`,
            candidate,
            { endpoint: candidate, device: this.deviceLabel(candidate), method }
          );
        }
      }
    }
    throw last instanceof Error ? last : this.unreachable(this.endpoint);
  }
  /**
   * Call one method on a different Typert namespace over the same carrier.
   * Used by the native remote-execution tools (`peer.exec.*`), which ride the
   * same pairing credential, seal, and endpoint failover as `peer.*`.
   * @param namespace - wire namespace, e.g. `peer.exec`.
   * @param method - method export name.
   * @param request - the method's business request.
   * @param signal - caller cancellation.
   * @returns the decoded value.
   */
  callNamespace(namespace, method, request, signal) {
    return this.rpc(method, request, signal, namespace);
  }
  async rpcAt(target, method, args, signal, namespace = "peer") {
    const endpoint = `${target}/api/${namespace}/${method}`;
    const envelope = {
      type: "client-request",
      rpcId: `peer-${randomToken()}`,
      method: `${namespace}/${method}`,
      // SRC-derived host descriptors name the business parameter `request`;
      // a method with no parameters takes an empty args object instead.
      payload: { args: args === void 0 ? {} : { request: args } }
    };
    const seal = this.options.seal;
    const path = new URL(endpoint).pathname;
    if (seal === void 0) {
      const authorization = this.headers.authorization ?? this.headers.Authorization;
      if (authorization !== void 0 && target.startsWith("http:") && !isTrustedPlainEndpoint(target)) {
        const device = this.deviceLabel(target);
        throw new PeerBridgeError(
          "peer/unsealed-lan",
          `${device} needs the pair seal for plain-HTTP calls; update the peer or use HTTPS`,
          target,
          { endpoint: target, device }
        );
      }
    }
    let response;
    try {
      if (seal !== void 0) {
        const authorization = this.headers.authorization ?? this.headers.Authorization;
        const localEndpoints = this.options.localEndpoints === void 0 ? void 0 : await this.options.localEndpoints();
        const localPort = await this.resolveLocalPort();
        const sealed = buildSealedRequest({
          pairId: seal.pairId,
          sealKey: seal.sealKey,
          ...authorization === void 0 ? {} : { authorization },
          envelope,
          method: "POST",
          path,
          ...localEndpoints === void 0 ? {} : { endpoints: localEndpoints },
          ...localPort === void 0 ? {} : { port: localPort }
        });
        const headers = { ...this.headers };
        delete headers.authorization;
        delete headers.Authorization;
        response = await this.fetchImpl(endpoint, {
          method: "POST",
          headers: { ...headers, ...sealed.headers },
          body: sealed.body,
          ...signal === void 0 ? {} : { signal }
        });
      } else {
        response = await this.fetchImpl(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", ...this.headers },
          body: JSON.stringify(envelope),
          ...signal === void 0 ? {} : { signal }
        });
      }
    } catch (error) {
      throw this.unreachable(target, error);
    }
    if (!response.ok) {
      let refusal;
      try {
        const parsed = await response.json();
        refusal = typeof parsed === "object" && parsed !== null ? parsed : void 0;
      } catch {
        refusal = void 0;
      }
      const device = typeof refusal?.device === "string" ? refusal.device : this.deviceLabel(target);
      if (refusal?.code === "peer/remote-off") {
        throw new PeerBridgeError("peer/remote-off", `Remote connection is off on ${device}`, target, { device });
      }
      if (response.status >= 500) {
        throw new PeerBridgeError("peer/target-error", `${device} answered with an error`, target, {
          endpoint: target,
          device,
          status: response.status
        });
      }
      if (response.status === 401 || refusal?.code === "peer/wrong-key") {
        throw new PeerBridgeError("peer/wrong-key", `${device} does not accept this device's key. Pair again.`, target, {
          endpoint: target,
          device
        });
      }
      if (response.status >= 400 && response.status < 500) {
        const code = typeof refusal?.code === "string" ? refusal.code : "gateway/bad-request";
        const message = typeof refusal?.error === "string" ? refusal.error : `peer ${method} failed over HTTP ${String(response.status)}`;
        throw new PeerBridgeError(code, message, target, { status: response.status, endpoint: target });
      }
      throw new PeerBridgeError("peer/target-unreachable", `${device} is offline or not reachable`, target, { endpoint: target, device });
    }
    let body;
    try {
      const raw = await response.json();
      body = seal === void 0 ? raw : openSealedResponse(seal.pairId, seal.sealKey, "POST", path, raw);
    } catch (error) {
      throw this.unreachable(target, error);
    }
    if (Array.isArray(body?.endpoints)) {
      const learned = body.endpoints.filter((entry) => entry !== null && typeof entry === "object" && typeof entry.url === "string").map((entry) => ({ url: entry.url, kind: endpointKindOf(entry.url) }));
      if (learned.length > 0) {
        const urls = learned.map((entry) => entry.url);
        const merged = [...urls, ...this.endpoints.filter((url) => !urls.includes(url))];
        noteEndpointHealth(target, true);
        this.endpoints = orderEndpoints(target, merged);
        try {
          await this.options.onPeerEndpoints?.(learned);
        } catch {
        }
      }
    }
    const result = body?.result;
    if (result?.ok !== true && result?.ok !== false) {
      throw new PeerBridgeError("gateway/internal", `peer ${method} returned no result envelope`, target, { reason: "missing-result-envelope" });
    }
    if (result.ok) return result.value;
    throw decodeFailure(result.error, target, this.deviceLabel(target));
  }
  /** Human label for the peer used in rule 7 messages. */
  deviceLabel(target) {
    return this.options.peerName ?? target;
  }
  /** Raise the caller-side unreachable failure with its transport cause. */
  unreachable(target, cause) {
    const device = this.deviceLabel(target);
    const error = new PeerBridgeError("peer/target-unreachable", `${device} is offline or not reachable`, target, { endpoint: target, device });
    if (cause !== void 0) error.cause = cause;
    return error;
  }
  /** Resolve the plain listener port, whether given as a number or a provider. */
  async resolveLocalPort() {
    const port = this.options.localPort;
    if (typeof port === "function") return await port();
    return port;
  }
  /** Obtain one sealed, single-use, time-limited WebSocket upgrade proof. */
  async wsProof(path, signal) {
    const seal = this.options.seal;
    if (seal === void 0) {
      throw new PeerBridgeError("peer/follow-unsealed-lan", "plain-HTTP follow needs the pair seal; update the peer or use HTTPS", this.endpoint);
    }
    const device = this.deviceLabel(this.endpoint);
    const localEndpoints = this.options.localEndpoints === void 0 ? void 0 : await this.options.localEndpoints();
    const localPort = await this.resolveLocalPort();
    const payload = {
      path,
      ...localEndpoints === void 0 ? {} : { endpoints: localEndpoints },
      ...localPort === void 0 ? {} : { port: localPort }
    };
    const envelope = sealEnvelope(
      seal.sealKey,
      JSON.stringify(payload),
      requestAad("POST", "/api/connections/pair/ws-proof", seal.pairId)
    );
    let response;
    try {
      response = await this.fetchImpl(`${this.endpoint.replace(/\/+$/u, "")}/api/connections/pair/ws-proof`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-enpoi-pair-id": seal.pairId,
          "x-enpoi-pair-sealed": "1"
        },
        body: JSON.stringify(envelope),
        signal: AbortSignal.any([signal, AbortSignal.timeout(4e3)])
      });
    } catch (error) {
      throw this.unreachable(this.endpoint, error);
    }
    if (!response.ok) {
      const refusal = await response.json().catch(() => void 0);
      if (response.status === 401) {
        throw new PeerBridgeError("peer/wrong-key", `${device} does not accept this device's key. Pair again.`, this.endpoint, {
          endpoint: this.endpoint,
          device
        });
      }
      if (response.status === 403) {
        if (refusal?.code === "peer/remote-off") {
          const named = typeof refusal.device === "string" ? refusal.device : device;
          throw new PeerBridgeError("peer/remote-off", `Remote connection is off on ${named}`, this.endpoint, { device: named });
        }
        throw new PeerBridgeError("peer/forbidden", `Action not permitted: ${path}`, this.endpoint, { endpoint: this.endpoint, denied: path });
      }
      if (response.status === 404) {
        throw new PeerBridgeError("peer/follow-needs-update", `Update ${device}`, this.endpoint, { endpoint: this.endpoint, device });
      }
      if (response.status >= 500) {
        throw new PeerBridgeError("peer/target-error", `${device} answered with an error`, this.endpoint, {
          endpoint: this.endpoint,
          device,
          status: response.status
        });
      }
      throw new PeerBridgeError("gateway/bad-request", `peer ws-proof failed over HTTP ${String(response.status)}`, this.endpoint, {
        status: response.status,
        endpoint: this.endpoint
      });
    }
    const parsed = await response.json().catch(() => void 0);
    if (parsed?.ok !== true || typeof parsed.proof !== "string") {
      throw new PeerBridgeError("peer/follow-needs-update", `Update ${device}`, this.endpoint, { endpoint: this.endpoint, device });
    }
    return parsed.proof;
  }
  muxUrl() {
    const url = new URL(this.endpoint);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = "/api/remote.mux";
    url.search = "";
    return url.toString();
  }
};
function gapAfter(cursor, reason = "sequence-discontinuity") {
  return { type: "gap", fromSeq: cursor === void 0 ? null : cursor + 1, toSeq: null, reason, resync: "refollow-and-page" };
}
function gapFromError(wire, cursor) {
  const gap = gapAfter(cursor);
  if (typeof wire !== "object" || wire === null || !("type" in wire) || wire.type !== "gap") return gap;
  const fromSeq = "fromSeq" in wire && typeof wire.fromSeq === "number" && Number.isSafeInteger(wire.fromSeq) ? wire.fromSeq : gap.fromSeq;
  const toSeq = "toSeq" in wire && typeof wire.toSeq === "number" && Number.isSafeInteger(wire.toSeq) ? wire.toSeq : null;
  return { ...gap, fromSeq, toSeq };
}
function isSettledSnapshot(frame) {
  const state = frame.state;
  return frame.hasMore === false && state.pendingAsks.length === 0 && state.activeDescendants === 0 && state.descendantsExact !== false && state.latch === "idle";
}
var SETTLED_GAP_REASONS = /* @__PURE__ */ new Set([
  "upstream-closed",
  "idle-timeout",
  "lifetime-limit"
]);
var ENDPOINT_HEALTH = /* @__PURE__ */ new Map();
function endpointHealth(endpoint) {
  return ENDPOINT_HEALTH.get(endpoint) ?? 0;
}
function noteEndpointHealth(endpoint, ok) {
  const next = ok ? 0 : Math.min(endpointHealth(endpoint) + 1, 8);
  if (next === 0) ENDPOINT_HEALTH.delete(endpoint);
  else ENDPOINT_HEALTH.set(endpoint, next);
}
function orderEndpoints(preferred, endpoints) {
  const ranked = rankConnectionEndpoints(endpoints.map((url) => ({ url, kind: endpointKindOf(url) }))).map((entry) => entry.url);
  const ordered = ranked.includes(preferred) ? [preferred, ...ranked.filter((url) => url !== preferred)] : ranked;
  return ordered.sort((left, right) => endpointHealth(left) - endpointHealth(right));
}
function isTransportFailure(error) {
  if (!(error instanceof PeerBridgeError)) return true;
  return error.code === "peer/target-unreachable" || error.code === "gateway/internal";
}
function isTrustedPlainEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "http:") return false;
    const host = url.hostname.toLowerCase();
    return isLoopbackHostname(host) || isTailnetHostname(host);
  } catch {
    return false;
  }
}
function decodeFailure(value, endpoint, device) {
  if (typeof value !== "object" || value === null) {
    return new PeerBridgeError("peer/target-unreachable", `${device} is offline or not reachable`, endpoint, { endpoint, device });
  }
  const record2 = value;
  const rawCode = typeof record2.code === "string" ? record2.code : "gateway/internal";
  const raw = typeof record2.message === "string" ? record2.message : "peer call failed";
  const details = typeof record2.details === "object" && record2.details !== null ? record2.details : {};
  const code = rawCode === "remote-access/denied" ? "peer/forbidden" : rawCode;
  return new PeerBridgeError(code, rule7Message(code, raw, details, device), endpoint, details);
}
function rule7Message(code, raw, details, device) {
  switch (code) {
    case "peer/target-unreachable":
      return `${device} is offline or not reachable`;
    case "peer/target-error":
      return `${device} answered with an error`;
    case "peer/wrong-key":
      return `${device} does not accept this device's key. Pair again.`;
    case "peer/not-paired":
      return `${device} no longer has this pairing`;
    case "peer/version-skew":
      return raw.startsWith("Update ") ? raw : `Update ${device}`;
    case "peer/remote-off":
      return `Remote connection is off on ${device}`;
    case "peer/forbidden": {
      const permission = typeof details.denied === "string" ? details.denied : typeof details.action === "string" ? details.action : typeof details.reason === "string" ? details.reason : void 0;
      if (raw !== "" && raw !== "peer call failed" && raw !== "forbidden" && !raw.startsWith("remote access:")) return raw;
      return permission === void 0 ? "Action not permitted" : `Action not permitted: ${permission}`;
    }
    default:
      return raw;
  }
}
function defaultWebSocket(url, headers) {
  const ctor = Reflect.get(globalThis, "WebSocket");
  if (ctor === void 0) throw new Error("peer client: no global WebSocket; inject one through PeerClientOptions.webSocket");
  return headers === void 0 || Object.keys(headers).length === 0 ? new ctor(url) : new ctor(url, { headers });
}
function messageText(event) {
  if (typeof event === "string") return event;
  if (typeof event !== "object" || event === null) return void 0;
  const data = Reflect.get(event, "data");
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) return new TextDecoder().decode(data);
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  return void 0;
}
function randomToken() {
  return globalThis.crypto.randomUUID();
}
function backoffDelay(backoff, attempt) {
  const scaled = backoff.initialMs * backoff.factor ** Math.max(0, attempt - 1);
  return Math.min(backoff.maxMs, Math.round(scaled));
}
function delay(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// src/pairings.ts
import { readFileSync as readFileSync2, readdirSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { dirname as dirname3, join as join2 } from "node:path";
function defaultPairingsPath(env = process.env) {
  const home = env.DSH_HOME !== void 0 && env.DSH_HOME !== "" ? env.DSH_HOME : join2(homedir2(), ".dsh");
  return join2(home, "pairings.yaml");
}
var PairingDocumentError = class extends Error {
  /** Line number (1-based) the failure points at; 0 when the document is empty. */
  line;
  /**
   * @param message - human-readable failure.
   * @param line - source line, 1-based.
   */
  constructor(message, line) {
    super(line > 0 ? `${message} (line ${String(line)})` : message);
    this.name = "PairingDocumentError";
    this.line = line;
  }
};
function parsePairingDocument(raw, path) {
  const lines = significantLines(raw);
  if (lines.length === 0) throw new PairingDocumentError(`peer pairings ${path} is empty`, 0);
  const [document, next] = parseBlock(lines, 0, lines[0].indent);
  if (next !== lines.length) {
    throw new PairingDocumentError(`peer pairings ${path} has trailing content`, lines[next].line);
  }
  if (!isRecord(document)) throw new PairingDocumentError(`peer pairings ${path} must be a mapping`, 1);
  if (document.version !== 1) throw new PairingDocumentError(`peer pairings ${path} must declare version: 1`, 1);
  const device = requireNonEmptyString(document.device, `${path}: device`);
  const rawList = document.pairings;
  if (!Array.isArray(rawList)) throw new PairingDocumentError(`peer pairings ${path} must declare a pairings list`, 1);
  const pairings = [];
  for (const [index, entry] of rawList.entries()) {
    if (!isRecord(entry)) throw new PairingDocumentError(`${path}: pairings[${index}] must be a mapping`, 1);
    pairings.push(parseEntry(entry, `${path}#pairings[${index}]`));
  }
  return { version: 1, device, pairings };
}
function readPairingDocument(path) {
  let raw;
  try {
    raw = readFileSync2(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      const merged = mergePairDirectory({ version: 1, device: "", pairings: [] }, dirname3(path));
      const device = merged.pairings.find((entry) => entry.localDevice !== void 0)?.localDevice;
      return { ...merged, device: device ?? "" };
    }
    throw new PairingDocumentError(
      `peer pairings ${path} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      0
    );
  }
  const stripped = raw.charCodeAt(0) === 65279 ? raw.slice(1) : raw;
  return mergePairDirectory(parsePairingDocument(stripped, path), dirname3(path));
}
function mergePairDirectory(document, baseDir) {
  const dir = process.env.DSH_CONNECTIONS_PAIRS_DIR ?? join2(baseDir, "connections", "pairs");
  let files = [];
  try {
    files = readdirSync(dir).filter((name2) => name2.endsWith(".yaml") && !name2.startsWith(".")).sort();
  } catch {
    return document;
  }
  const stateEndpoints = readStateEndpoints(join2(dirname3(dir), "invites.json"));
  const entries = [];
  for (const file of files) {
    try {
      const raw = readFileSync2(join2(dir, file), "utf8");
      const parsed = parsePairingDocument(raw, join2(dir, file));
      entries.push(...parsed.pairings.map((entry) => {
        const deviceId = entry.pairId ?? entry.peer;
        const endpoints = stateEndpoints.get(deviceId) ?? entry.endpoints;
        const endpoint = endpoints?.[0] ?? entry.endpoint;
        return {
          ...entry,
          localDevice: parsed.device,
          ...endpoints === void 0 ? {} : { endpoints },
          ...endpoint === void 0 ? {} : { endpoint }
        };
      }));
    } catch (error) {
      warnSkippedPair(join2(dir, file), error);
    }
  }
  if (entries.length === 0) return document;
  const pairAliases = new Set(entries.map((entry) => entry.alias));
  const pairPeers = new Set(entries.map((entry) => entry.peer));
  const fleet = [];
  const otherNames = /* @__PURE__ */ new Map();
  for (const entry of document.pairings) {
    if (pairAliases.has(entry.alias) || pairPeers.has(entry.peer)) continue;
    const owner = credentialedPairOf(entry, entries);
    if (owner === void 0) fleet.push(entry);
    else otherNames.set(owner, [...otherNames.get(owner) ?? [], entry.alias]);
  }
  const pairs = entries.map((entry) => {
    const names = otherNames.get(entry);
    return names === void 0 ? entry : { ...entry, otherNames: names };
  });
  return { ...document, pairings: [...fleet, ...pairs] };
}
function readStateEndpoints(path) {
  const out = /* @__PURE__ */ new Map();
  try {
    const parsed = JSON.parse(readFileSync2(path, "utf8"));
    for (const [deviceId, meta] of Object.entries(parsed.meta ?? {})) {
      if (!Array.isArray(meta.endpoints)) continue;
      const urls = meta.endpoints.map((endpoint) => endpoint?.url).filter((url) => typeof url === "string" && /^https?:\/\//u.test(url));
      const confirmed = urls.find((url) => url === meta.activeTransport?.url);
      if (urls.length > 0) out.set(deviceId, confirmed === void 0 ? urls : [confirmed, ...urls.filter((url) => url !== confirmed)]);
    }
  } catch {
  }
  return out;
}
var warnedPairs = /* @__PURE__ */ new Set();
function warnSkippedPair(path, error) {
  const reason = error instanceof PairingDocumentError ? `line ${String(error.line)}` : "unreadable";
  const key = `${path}:${reason}`;
  if (warnedPairs.has(key)) return;
  warnedPairs.add(key);
  console.warn(`[enpoi-peer-bridge] skipped pair file ${path} (${reason}); its device cannot be called`);
}
function credentialedPairOf(fleet, pairs) {
  if (fleet.outboundToken !== void 0 || fleet.remoteSessionId !== void 0) return void 0;
  const hosts = remoteHostsOf(fleet);
  const matches = pairs.filter((pair) => pair.outboundToken !== void 0 && [...remoteHostsOf(pair)].some((host) => hosts.has(host)));
  return matches.length === 1 ? matches[0] : void 0;
}
function remoteHostsOf(entry) {
  const hosts = /* @__PURE__ */ new Set();
  for (const url of [...entry.endpoints ?? [], ...entry.endpoint === void 0 ? [] : [entry.endpoint]]) {
    if (URL.canParse(url) && !isLoopbackUrl(url)) hosts.add(new URL(url).hostname);
  }
  return hosts;
}
function callerPairings(document) {
  const out = [];
  for (const pairing of document.pairings) {
    const endpoints = withoutLoopbackFallback(pairing.endpoints);
    const endpoint = endpoints?.[0] ?? pairing.endpoint;
    if (endpoint === void 0) continue;
    out.push({ ...pairing, ...endpoints === void 0 ? {} : { endpoints }, endpoint });
  }
  return out;
}
function withoutLoopbackFallback(endpoints) {
  if (endpoints === void 0) return void 0;
  const remote = endpoints.filter((url) => !isLoopbackUrl(url));
  return remote.length === 0 ? endpoints : remote;
}
function isLoopbackUrl(url) {
  if (!URL.canParse(url)) return false;
  const host = new URL(url).hostname;
  return host === "localhost" || host === "[::1]" || host.startsWith("127.");
}
function describeCallerPairings(callers) {
  return callers.length === 0 ? "no caller-role entries (an entry needs `endpoint` and `peer`)" : `available: ${callers.map((pairing) => `${pairing.alias} \u2192 ${pairing.peer}`).join(", ")}`;
}
function resolveCallerPairing(document, alias) {
  const callers = callerPairings(document);
  const exact = callers.find((pairing) => pairing.alias === alias);
  if (exact !== void 0) return exact;
  const renamed = callers.find((pairing) => pairing.otherNames?.includes(alias) === true);
  if (renamed !== void 0) return renamed;
  const needle = alias.toLowerCase();
  const byDevice = callers.filter((pairing) => pairing.peer.toLowerCase() === needle);
  if (byDevice.length === 1) return byDevice[0];
  if (byDevice.length > 1) {
    throw new PairingDocumentError(
      `device ${JSON.stringify(alias)} is paired through ${String(byDevice.length)} aliases (${byDevice.map((pairing) => pairing.alias).join(", ")}); name the alias`,
      0
    );
  }
  throw new PairingDocumentError(
    `no caller-role pairing with alias or device ${JSON.stringify(alias)}; ${describeCallerPairings(callers)}`,
    0
  );
}
function loadCallerPairing(path, alias) {
  const document = readPairingDocument(path);
  return { document, pairing: resolveCallerPairing(document, alias) };
}
function dialAlias(pairing) {
  if (pairing.remoteAlias !== void 0 && pairing.remoteAlias !== "") return pairing.remoteAlias;
  const local = pairing.localDevice;
  if (local !== void 0 && ALIAS_PATTERN.test(local)) return local;
  return pairing.alias;
}
var ALIAS_PATTERN = /^[A-Za-z0-9._-]+$/;
function parseEntry(entry, subject) {
  if (Object.hasOwn(entry, "token")) {
    throw new PairingDocumentError(
      `${subject}: ambiguous key "token" is not allowed; use "tokenHash" or "inboundToken" for inbound auth, or "outboundToken" for outbound calls`,
      1
    );
  }
  const alias = requireNonEmptyString(entry.alias, `${subject}: alias`);
  if (!ALIAS_PATTERN.test(alias)) {
    throw new PairingDocumentError(`${subject}: alias must match [A-Za-z0-9._-]+ (received ${JSON.stringify(alias)})`, 1);
  }
  const peer = requireNonEmptyString(entry.peer, `${subject}: peer`);
  const endpoint = typeof entry.endpoint === "string" && entry.endpoint !== "" ? entry.endpoint : void 0;
  if (endpoint !== void 0 && !/^https?:\/\//u.test(endpoint)) {
    throw new PairingDocumentError(`${subject}: endpoint must be an http(s) URL (received ${JSON.stringify(endpoint)})`, 1);
  }
  const endpoints = Array.isArray(entry.endpoints) ? entry.endpoints.map((value, index) => {
    if (typeof value !== "string" || !/^https?:\/\//u.test(value)) {
      throw new PairingDocumentError(`${subject}: endpoints[${String(index)}] must be an http(s) URL`, 1);
    }
    return value;
  }) : void 0;
  const pairId = typeof entry.pairId === "string" && entry.pairId !== "" ? entry.pairId : void 0;
  const localPairId = typeof entry.localPairId === "string" && entry.localPairId !== "" ? entry.localPairId : void 0;
  const sealKey = typeof entry.sealKey === "string" && entry.sealKey !== "" ? entry.sealKey : void 0;
  const optionalString = (key) => {
    const value = entry[key];
    if (value === void 0 || value === null) return void 0;
    if (typeof value !== "string" || value === "") {
      throw new PairingDocumentError(`${subject}: ${key} must be a non-empty string when present`, 1);
    }
    return value;
  };
  const create = entry.create === void 0 || entry.create === null ? void 0 : isRecord(entry.create) ? entry.create : (() => {
    throw new PairingDocumentError(`${subject}: create must be a mapping`, 1);
  })();
  const createRouting = parseCreateRouting(create, subject);
  const runawayCeiling = entry.runawayCeiling === void 0 || entry.runawayCeiling === null ? void 0 : typeof entry.runawayCeiling === "number" && Number.isFinite(entry.runawayCeiling) && entry.runawayCeiling > 0 ? entry.runawayCeiling : (() => {
    throw new PairingDocumentError(`${subject}: runawayCeiling must be a positive number`, 1);
  })();
  const exposure = optionalString("exposure");
  if (exposure !== void 0 && exposure !== "answer-only" && exposure !== "debug" && exposure !== "full") {
    throw new PairingDocumentError(`${subject}: exposure must be answer-only, debug, or full (received ${JSON.stringify(exposure)})`, 1);
  }
  const debug = entry.debug === void 0 || entry.debug === null ? void 0 : typeof entry.debug === "boolean" ? entry.debug : (() => {
    throw new PairingDocumentError(`${subject}: debug must be a boolean when present`, 1);
  })();
  const outboundToken = optionalString("outboundToken");
  const remoteSessionId = optionalString("remoteSessionId");
  const remoteAlias = optionalString("remoteAlias");
  if (remoteAlias !== void 0 && !ALIAS_PATTERN.test(remoteAlias)) {
    throw new PairingDocumentError(`${subject}: remoteAlias must match [A-Za-z0-9._-]+ (received ${JSON.stringify(remoteAlias)})`, 1);
  }
  const sessionId = optionalString("sessionId");
  return {
    alias,
    peer,
    ...endpoint === void 0 ? {} : { endpoint },
    ...endpoints === void 0 ? {} : { endpoints },
    ...pairId === void 0 ? {} : { pairId },
    ...localPairId === void 0 ? {} : { localPairId },
    ...remoteAlias === void 0 ? {} : { remoteAlias },
    ...sealKey === void 0 ? {} : { sealKey },
    ...exposure === void 0 ? {} : { exposure },
    ...debug === void 0 ? {} : { debug },
    ...outboundToken === void 0 ? {} : { outboundToken },
    ...remoteSessionId === void 0 ? {} : { remoteSessionId },
    ...sessionId === void 0 ? {} : { sessionId },
    ...create === void 0 ? {} : { create },
    ...createRouting === void 0 ? {} : { createRouting },
    ...runawayCeiling === void 0 ? {} : { runawayCeiling }
  };
}
function parseCreateRouting(create, subject) {
  if (create === void 0) return void 0;
  const provider = createField(create, "provider", subject);
  const model = createField(create, "model", subject);
  if (provider === void 0 && model === void 0) return void 0;
  if (provider === void 0 || model === void 0) {
    throw new PairingDocumentError(`${subject}: create.provider and create.model must be provided together`, 1);
  }
  const chain = createField(create, "chain", subject);
  const reasoningEffort = createField(create, "reasoningEffort", subject);
  return {
    provider,
    model,
    ...chain === void 0 ? {} : { chain },
    ...reasoningEffort === void 0 ? {} : { reasoningEffort }
  };
}
function createField(create, key, subject) {
  const value = create[key];
  if (value === void 0 || value === null) return void 0;
  if (typeof value !== "string" || value === "") {
    throw new PairingDocumentError(`${subject}: create.${key} must be a non-empty string when present`, 1);
  }
  return value;
}
function requireNonEmptyString(value, subject) {
  if (typeof value !== "string" || value === "") {
    throw new PairingDocumentError(`${subject} must be a non-empty string`, 1);
  }
  return value;
}
function significantLines(raw) {
  const out = [];
  const rows = raw.split(/\r?\n/u);
  for (const [index, row] of rows.entries()) {
    const text2 = stripComment(row);
    if (text2.trim() === "") continue;
    out.push({
      indent: text2.length - text2.trimStart().length,
      text: text2.trim(),
      line: index + 1
    });
  }
  return out;
}
function stripComment(raw) {
  let quote;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (quote !== void 0) {
      if (char === quote) quote = void 0;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "#" && (index === 0 || /\s/u.test(raw[index - 1]))) return raw.slice(0, index);
  }
  return raw;
}
function parseBlock(lines, start, indent) {
  const first = lines[start];
  if (first === void 0) return [null, start];
  if (first.indent < indent) return [null, start];
  if (isSequenceLine(first.text)) return parseSequence(lines, start, first.indent);
  return parseMapping(lines, start, first.indent);
}
function isSequenceLine(text2) {
  return text2 === "-" || text2.startsWith("- ");
}
function parseMapping(lines, start, indent, firstPair) {
  const out = {};
  let index = start;
  let pending = firstPair;
  while (true) {
    let text2;
    let line;
    if (pending !== void 0) {
      text2 = pending.text;
      line = pending.line;
      pending = void 0;
    } else {
      const current = lines[index];
      if (current === void 0 || current.indent !== indent || isSequenceLine(current.text)) break;
      text2 = current.text;
      line = current.line;
      index += 1;
    }
    const colon = findColon(text2);
    if (colon < 0) throw new PairingDocumentError(`expected "key: value"`, line);
    const key = unquote(text2.slice(0, colon).trim());
    const rest = text2.slice(colon + 1).trim();
    if (rest === "" || rest === "|" || rest === ">") {
      const next = lines[index];
      if (next !== void 0 && next.indent > indent) {
        const [value, consumed] = parseBlock(lines, index, next.indent);
        out[key] = value;
        index = consumed;
      } else {
        out[key] = null;
      }
    } else {
      out[key] = parseScalar(rest, line);
    }
  }
  return [out, index];
}
function parseSequence(lines, start, indent) {
  const out = [];
  let index = start;
  while (index < lines.length) {
    const current = lines[index];
    if (current.indent !== indent || !isSequenceLine(current.text)) break;
    const rest = current.text.slice(1).trim();
    index += 1;
    if (rest === "") {
      const next2 = lines[index];
      if (next2 !== void 0 && next2.indent > indent) {
        const [value2, consumed2] = parseBlock(lines, index, next2.indent);
        out.push(value2);
        index = consumed2;
      } else {
        out.push(null);
      }
      continue;
    }
    const colon = findColon(rest);
    if (colon < 0) {
      out.push(parseScalar(rest, current.line));
      continue;
    }
    const next = lines[index];
    const childIndent = next !== void 0 && next.indent > indent ? next.indent : indent + 2;
    const [value, consumed] = parseMapping(lines, index, childIndent, { text: rest, line: current.line });
    out.push(value);
    index = consumed;
  }
  return [out, index];
}
function findColon(text2) {
  let quote;
  for (let index = 0; index < text2.length; index += 1) {
    const char = text2[index];
    if (quote !== void 0) {
      if (char === quote) quote = void 0;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ":" && (index + 1 === text2.length || /\s/u.test(text2[index + 1]))) return index;
  }
  return -1;
}
function parseScalar(text2, line) {
  if (text2 === "null" || text2 === "~") return null;
  if (text2 === "true") return true;
  if (text2 === "false") return false;
  if (text2 === "[]") return [];
  if (text2 === "{}") return {};
  if (/^-?\d+$/u.test(text2)) return Number.parseInt(text2, 10);
  if (/^-?\d+\.\d+$/u.test(text2)) return Number.parseFloat(text2);
  if (text2.startsWith('"') && text2.endsWith('"') || text2.startsWith("'") && text2.endsWith("'")) {
    return unquote(text2);
  }
  if (text2.startsWith('"') || text2.startsWith("'")) {
    throw new PairingDocumentError("unterminated quoted scalar", line);
  }
  return text2;
}
function unquote(text2) {
  if (text2.length >= 2 && text2.startsWith('"') && text2.endsWith('"')) {
    const inner = text2.slice(1, -1);
    if (/^(?:[A-Za-z]:[\\/]|\\)/u.test(inner)) {
      return inner.replace(/\\\\/gu, "\\").replace(/\\"/gu, '"');
    }
    return inner.replace(/\\(["\\ntr])/gu, (_match, escape) => {
      if (escape === "n") return "\n";
      if (escape === "t") return "	";
      if (escape === "r") return "\r";
      return escape;
    });
  }
  if (text2.length >= 2 && text2.startsWith("'") && text2.endsWith("'")) {
    return text2.slice(1, -1).replace(/''/gu, "'");
  }
  return text2;
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// src/call-target.ts
import { endpointKindOf as endpointKindOf2, isLoopbackUrl as isLoopbackUrl2 } from "@deepseek-ai/dsh-api-peer";
var STICK_CARRIER = Symbol("dsh.enpoi.peerBridge.stickCarrier");
var STICK_INFO = Symbol("dsh.enpoi.peerBridge.stickInfo");
function stickInfoOf(pairing) {
  return pairing[STICK_INFO];
}
function targetNameOf(pairing) {
  return stickInfoOf(pairing)?.stickName ?? pairing.peer;
}
function endpointDescriptionOf(pairing) {
  if (stickInfoOf(pairing) !== void 0) return "usb-stick relay";
  return pairing.endpoint;
}
function isLocalPairing(pairing) {
  return pairing.endpoint === "local://self";
}
var resolvers = /* @__PURE__ */ new Map();
var storeResolvers = /* @__PURE__ */ new Map();
function registerConnectionsStoreResolver(pairingsPath, ctx) {
  storeResolvers.set(pairingsPath, () => {
    try {
      const service = ctx.get?.("connectionsService");
      return service?.store;
    } catch {
      return void 0;
    }
  });
}
function storeFor(pairingsPath) {
  if (pairingsPath === void 0) return void 0;
  try {
    return storeResolvers.get(pairingsPath)?.();
  } catch {
    return void 0;
  }
}
function registerStickTargetResolver(pairingsPath, ctx) {
  resolvers.set(pairingsPath, () => stickTargetService(ctx));
}
function stickTargetService(ctx) {
  const get = ctx.get;
  if (typeof get !== "function") return void 0;
  const value = get.call(ctx, "stickAccess");
  if (value === void 0 || typeof value !== "object") return void 0;
  if (typeof value.resolveCallTarget !== "function" && typeof value.listCallTargets !== "function") return void 0;
  return value;
}
function resolverFor(pairingsPath) {
  try {
    return resolvers.get(pairingsPath)?.();
  } catch {
    return void 0;
  }
}
function listStickTargets(pairingsPath) {
  try {
    return resolverFor(pairingsPath)?.listCallTargets?.() ?? [];
  } catch {
    return [];
  }
}
function resolveStickTarget(pairingsPath, name2) {
  try {
    return resolverFor(pairingsPath)?.resolveCallTarget?.(name2);
  } catch {
    return void 0;
  }
}
function stickTargetLink(pairingsPath, stickId) {
  if (resolverFor(pairingsPath) === void 0) return { state: "offline" };
  const target = resolveStickTarget(pairingsPath, stickId);
  if (target === void 0) return { state: "gone" };
  return target.online && target.credential !== void 0 ? { state: "online", credential: target.credential } : { state: "offline" };
}
function isStickPairing(pairing) {
  return pairing[STICK_CARRIER] !== void 0;
}
function pcNotConnectedError(endpoint = "https://relay.invalid") {
  return new PeerBridgeError("peer/target-unreachable", "PC not connected", endpoint, { reason: "pc-not-connected" });
}
function resultUnknownError(endpoint = "https://relay.invalid") {
  return new PeerBridgeError(
    "peer/result-unknown",
    "The PC connection was lost; the command result is unknown and was not retried.",
    endpoint,
    { reason: "result-unknown" }
  );
}
function isTransportFailure2(error) {
  return error instanceof PeerBridgeError && (error.code === "peer/target-unreachable" || error.code === "peer/result-unknown");
}
function stickPairingOf(target) {
  if (!target.online || target.endpoint === void 0 || target.credential === void 0 || target.fetch === void 0 || target.webSocket === void 0) {
    throw pcNotConnectedError(target.endpoint);
  }
  const pairing = {
    alias: target.name,
    peer: target.deviceId,
    endpoint: target.endpoint,
    outboundToken: target.credential,
    remoteAlias: target.alias,
    exposure: "debug",
    pairId: target.deviceId,
    create: {}
  };
  pairing[STICK_CARRIER] = {
    fetch: target.fetch,
    webSocket: target.webSocket
  };
  pairing[STICK_INFO] = {
    name: target.name,
    stickName: target.stickName,
    deviceId: target.deviceId,
    ownerName: target.ownerName
  };
  return pairing;
}
function resolveCallerTarget(pairingsPath, alias) {
  let fileError;
  try {
    return loadCallerPairing(pairingsPath, alias);
  } catch (error) {
    fileError = error;
  }
  const target = resolveStickTarget(pairingsPath, alias);
  if (target !== void 0) {
    if (!target.online) throw pcNotConnectedError(target.endpoint);
    const pairing = stickPairingOf(target);
    return {
      pairing,
      document: { version: 1, device: target.ownerName, pairings: [pairing] }
    };
  }
  throw fileError;
}
function callerDevice(pairing, fallback) {
  if (pairing.localPairId !== void 0 && pairing.localPairId !== "") return pairing.localPairId;
  if (fallback !== void 0 && fallback !== "") return fallback;
  return pairing.peer;
}
function buildPeerClient(pairing, options = {}) {
  const carrier = pairing[STICK_CARRIER];
  if (carrier !== void 0) {
    const headers2 = pairing.outboundToken === void 0 ? {} : { authorization: `Bearer ${pairing.outboundToken}` };
    return new PeerClient({
      endpoint: pairing.endpoint,
      device: callerDevice(pairing, options.device),
      peerName: pairing.alias,
      headers: headers2,
      fetch: carrier.fetch,
      webSocket: carrier.webSocket,
      ...options.maxReconnects === void 0 ? {} : { maxReconnects: options.maxReconnects },
      ...options.onWarning === void 0 ? {} : { onWarning: options.onWarning },
      ...options.onCompatibilityWarning === void 0 ? {} : { onCompatibilityWarning: options.onCompatibilityWarning },
      ...options.onContact === void 0 ? {} : { onContact: options.onContact }
    });
  }
  const headers = pairing.outboundToken === void 0 ? {} : { authorization: `Bearer ${pairing.outboundToken}` };
  const store = storeFor(options.pairingsPath);
  const stored = store?.listPairs().find((pair) => pair.deviceId === pairing.peer);
  const confirmed = stored?.activeTransport?.url;
  const storedUrls = stored?.endpoints?.map((entry) => entry.url);
  const storedEndpoints = storedUrls !== void 0 && confirmed !== void 0 && storedUrls.includes(confirmed) ? [confirmed, ...storedUrls.filter((url) => url !== confirmed)] : storedUrls;
  const endpoints = storedEndpoints !== void 0 && storedEndpoints.length > 0 ? storedEndpoints : pairing.endpoints;
  const endpoint = endpoints?.[0] ?? pairing.endpoint;
  const plain = [endpoint, ...endpoints ?? []].some((url) => /^http:/u.test(url));
  const seal = plain && pairing.localPairId !== void 0 && pairing.sealKey !== void 0 ? { pairId: pairing.localPairId, sealKey: pairing.sealKey } : void 0;
  const localEndpoints = store === void 0 ? void 0 : async () => await store.currentEndpoints();
  const localPort = store === void 0 ? void 0 : () => store.localPort();
  const onPeerEndpoints = store === void 0 ? void 0 : async (learned) => {
    await store.updateEndpoints(
      pairing.peer,
      learned.map((entry) => ({ url: entry.url, kind: endpointKindOf2(entry.url) })),
      void 0,
      { allowLoopback: isLoopbackUrl2(pairing.endpoint) }
    );
  };
  return new PeerClient({
    endpoint,
    ...endpoints === void 0 ? {} : { endpoints },
    device: callerDevice(pairing, options.device),
    peerName: pairing.alias,
    headers,
    ...localEndpoints === void 0 ? {} : { localEndpoints },
    ...localPort === void 0 ? {} : { localPort },
    ...onPeerEndpoints === void 0 ? {} : { onPeerEndpoints },
    ...seal === void 0 ? {} : { seal },
    ...options.maxReconnects === void 0 ? {} : { maxReconnects: options.maxReconnects },
    ...options.fetch === void 0 ? {} : { fetch: options.fetch },
    ...options.webSocket === void 0 ? {} : { webSocket: options.webSocket },
    ...options.onWarning === void 0 ? {} : { onWarning: options.onWarning },
    ...options.onCompatibilityWarning === void 0 ? {} : { onCompatibilityWarning: options.onCompatibilityWarning },
    ...options.onContact === void 0 ? {} : { onContact: options.onContact }
  });
}

// src/debug-tools.ts
var WHAT = ["digest", "snapshot", "diagnostics", "child"];
var CHILD_EVENT_LIMIT = 40;
var CHILD_DEADLINE_MS = 8e3;
var PREVIEW_CHARS = 300;
var DESCRIPTION = [
  "Debug a paired device's session (doc 69 \xA79.1; requires Debug access on that device). `what`:",
  "'digest' returns the execution latch, model/chain, recent tool calls (with sizes), injection index,",
  "subagent tree, failures, usage, and compaction; 'snapshot' returns what the model was last sent",
  "(bodies only when includeBodies AND the pair is user-owned, redacted always); 'diagnostics' returns the",
  "target incident store (list + patterns); 'child' follows a descendant subagent's own stream and returns",
  "a bounded prefix. A pair without debug access is refused with a structured peer/forbidden reason, naming the switch. Read-only."
].join(" ");
function registerPeerDebugTool(ctx, config, deps = {}) {
  const pairingsPath = config.pairingsPath ?? defaultPairingsPath();
  registerStickTargetResolver(pairingsPath, ctx);
  ctx.tools.register({
    name: "peer_debug",
    description: DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Pairing alias from the caller-role entries in the pairings document." },
        what: { type: "string", enum: [...WHAT], description: "Which debug read to perform (default digest)." },
        sessionId: { type: "string", description: "Session to inspect; defaults to the alias binding / pinned remoteSessionId." },
        childId: { type: "string", description: "Required with what='child': the descendant subagent Session id to follow." },
        recentTools: { type: "number", description: "Digest recent tool calls (0..50, default 10)." },
        includeBodies: { type: "boolean", description: "HEAVY + SECRET-BEARING: request the captured system prompt/tool schemas/message bodies. Only honored on a user-owned debug pair; redacted always." },
        since: { type: "number", description: "Diagnostics: only incidents at or after this epoch-ms." },
        limit: { type: "number", description: "Diagnostics: max rows (1..500, default 50)." },
        maxMessages: { type: "number", description: "Child stream: opening message window." }
      },
      required: ["alias"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          alias: { type: "string" },
          device: { type: "string" },
          what: { type: "string" },
          note: { type: "string" },
          error: {
            type: "object",
            additionalProperties: false,
            properties: {
              code: { type: "string" },
              message: { type: "string" },
              endpoint: { type: "string" },
              hint: { type: "string" }
            },
            required: ["code", "message"]
          },
          digest: { type: "object", additionalProperties: true },
          snapshot: { type: "object", additionalProperties: true },
          diagnostics: { type: "object", additionalProperties: true },
          child: { type: "object", additionalProperties: true }
        },
        required: ["ok"]
      },
      render: (_args, value) => [{ type: "text", text: renderPeerDebug(value) }]
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args);
      const alias = typeof request.alias === "string" && request.alias !== "" ? request.alias : void 0;
      if (alias === void 0) return badRequest("alias must be a non-empty string");
      const what = WHAT.includes(String(request.what)) ? request.what : "digest";
      let entry;
      try {
        entry = resolveCallerTarget(pairingsPath, alias);
      } catch (error) {
        return failureFrom(error, "");
      }
      const { pairing } = entry;
      const client = makeClient(pairing, config, deps);
      const sessionId = typeof request.sessionId === "string" && request.sessionId !== "" ? request.sessionId : void 0;
      const target = sessionId !== void 0 ? { kind: "session", sessionId } : pairing.remoteSessionId !== void 0 ? { kind: "session", sessionId: pairing.remoteSessionId } : { kind: "alias", alias: dialAlias(pairing) };
      try {
        if (what === "digest") {
          const value = await client.debugDigest({
            target,
            ...typeof request.recentTools === "number" ? { recentTools: request.recentTools } : {}
          });
          return { ok: true, alias, device: pairing.peer, what, note: "", digest: compactDigest(value.digest) };
        }
        if (what === "snapshot") {
          const value = await client.debugSnapshot({ target, includeBodies: request.includeBodies === true });
          return {
            ok: true,
            alias,
            device: pairing.peer,
            what,
            note: value.bodiesPolicy === "included" ? "bodies included: secret-bearing; do not echo credentials" : value.bodiesPolicy === "forbidden" ? "bodies refused: includeBodies only applies to a user-owned debug pair" : "snapshot bodies excluded",
            snapshot: value.snapshot
          };
        }
        if (what === "diagnostics") {
          const value = await client.debugDiagnostics({
            alias: dialAlias(pairing),
            ...typeof request.since === "number" ? { since: request.since } : {},
            ...typeof request.limit === "number" ? { limit: request.limit } : {}
          });
          return {
            ok: true,
            alias,
            device: pairing.peer,
            what,
            note: "",
            diagnostics: { generatedAt: value.generatedAt, incidents: value.incidents, patterns: value.patterns }
          };
        }
        const childId = typeof request.childId === "string" && request.childId !== "" ? request.childId : void 0;
        if (childId === void 0) return badRequest("what=child requires childId");
        const child = await readChildPrefix(client, {
          target,
          childId,
          ...typeof request.maxMessages === "number" ? { maxMessages: request.maxMessages } : {}
        });
        return { ok: true, alias, device: pairing.peer, what, note: "", child };
      } catch (error) {
        return failureFrom(error, pairing.endpoint);
      }
    }
  });
}
async function readChildPrefix(client, request) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHILD_DEADLINE_MS);
  const events = [];
  let cursor = 0;
  let terminal = "prefix-limit";
  let targetSessionId = request.childId;
  try {
    for await (const frame of client.followDebugChild(request, controller.signal)) {
      if (frame.type === "snapshot") {
        targetSessionId = frame.target.sessionId;
        cursor = frame.cursor;
        for (const record2 of frame.records) events.push(compactEvent(record2));
      } else if (frame.type === "event") {
        cursor = frame.cursor;
        events.push(compactEvent(frame.record));
      } else if (frame.type === "end") {
        terminal = `end:${frame.reason}`;
        break;
      } else if (frame.type === "gap") {
        terminal = `gap:${frame.reason}`;
        break;
      } else if (frame.type === "assistant-stream") {
        continue;
      }
      if (events.length >= CHILD_EVENT_LIMIT) break;
    }
  } catch (error) {
    if (controller.signal.aborted) terminal = "deadline";
    else throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return {
    childId: request.childId,
    sessionId: targetSessionId,
    cursor,
    terminal,
    events: events.slice(0, CHILD_EVENT_LIMIT),
    eventCount: events.length,
    truncated: events.length >= CHILD_EVENT_LIMIT
  };
}
function compactEvent(record2) {
  return {
    seq: record2.seq,
    time: record2.time,
    type: record2.type,
    dataPreview: preview(typeof record2.data === "string" ? record2.data : JSON.stringify(record2.data))
  };
}
function compactDigest(digest) {
  const state = digest["state"];
  const model = digest["model"];
  const toolCalls = Array.isArray(digest["recentToolCalls"]) ? digest["recentToolCalls"] : [];
  const subagents = Array.isArray(digest["subagentTree"]) ? digest["subagentTree"] : [];
  const injections = Array.isArray(digest["injectionIndex"]) ? digest["injectionIndex"] : [];
  const failures = Array.isArray(digest["recentFailures"]) ? digest["recentFailures"] : [];
  return {
    latch: state?.["latch"] ?? digest["latch"] ?? "unknown",
    since: state?.["since"],
    activeDescendants: state?.["activeDescendants"],
    descendantsExact: state?.["descendantsExact"],
    model: model === void 0 ? void 0 : `${model.provider ?? "?"}/${model.model ?? "?"}${model.chain === void 0 ? "" : ` (${model.chain})`}`,
    lastTurnEnd: state?.["lastTurnEnd"] ?? void 0,
    lastParticipantAction: digest["lastParticipantAction"] ?? void 0,
    pendingInteractions: digest["pendingInteractions"] ?? [],
    recentFailures: failures.slice(0, 5).map((row) => ({
      provider: row["provider"],
      model: row["model"],
      code: row["code"],
      message: preview(row["message"])
    })),
    recentToolCalls: toolCalls.slice(0, 10).map((row) => ({
      tool: row["tool"],
      status: row["status"],
      argumentChars: row["argumentChars"],
      resultChars: row["resultChars"],
      argumentPreview: preview(row["argumentPreview"]),
      resultPreview: preview(row["resultPreview"])
    })),
    injectionIndex: injections.slice(0, 15).map((row) => ({ kind: row["kind"], label: row["label"], chars: row["chars"], seq: row["seq"] })),
    subagentTree: subagents.slice(0, 20).map((row) => ({
      childSessionId: row["childSessionId"],
      mode: row["mode"],
      quiet: row["quiet"],
      status: row["status"],
      preset: row["preset"],
      queryPreview: preview(row["queryPreview"])
    })),
    usage: digest["usage"],
    compaction: digest["compaction"]
  };
}
function renderPeerDebug(value) {
  const result = value;
  if (result.ok !== true) {
    return `peer_debug FAILED ${result.error?.code ?? "unknown"}: ${result.error?.message ?? "no detail"}`;
  }
  const lines = [`peer_debug ${String(result.alias)} (${String(result.what)}) \u2192 ${String(result.device ?? "")}`];
  if (result.note !== void 0 && result.note !== "") lines.push(`  ${result.note}`);
  if (result.digest !== void 0 && result.digest !== null) {
    const d = result.digest;
    lines.push(`  latch=${String(d.latch)} descendants=${String(d.activeDescendants)}${d.descendantsExact === false ? " (inexact)" : ""} model=${String(d.model ?? "?")}`);
    const tools = d.recentToolCalls ?? [];
    lines.push(`  recent tools (${String(tools.length)})`);
    for (const tool of tools) {
      lines.push(`    \xB7 ${String(tool.tool)} ${String(tool.status)} args=${String(tool.argumentChars ?? "?")} result=${String(tool.resultChars ?? "?")}`);
    }
    const subs = d.subagentTree ?? [];
    lines.push(`  subagents (${String(subs.length)})`);
    for (const sub of subs) {
      lines.push(`    \xB7 ${String(sub.childSessionId)} ${String(sub.mode)} ${String(sub.status)}${sub.preset === void 0 ? "" : ` preset=${String(sub.preset)}`}`);
    }
    const failures = d.recentFailures ?? [];
    if (failures.length > 0) {
      lines.push(`  recent failures (${String(failures.length)})`);
      for (const failure2 of failures) lines.push(`    \xB7 ${String(failure2.provider)}/${String(failure2.model)} ${String(failure2.code)}: ${String(failure2.message)}`);
    }
    if (d.usage !== void 0) lines.push(`  usage=${JSON.stringify(d.usage)}`);
    if (d.compaction !== void 0) lines.push(`  compaction=${JSON.stringify(d.compaction)}`);
  }
  if (result.snapshot !== void 0 && result.snapshot !== null) {
    const s = result.snapshot;
    lines.push(`  snapshot ${String(s.provider ?? "?")}/${String(s.model ?? "?")} bodies=${String(s.bodiesIncluded ?? false)} tools=${Array.isArray(s.tools) ? String(s.tools.length) : "?"} messages=${Array.isArray(s.messages) ? String(s.messages.length) : "?"}`);
  }
  if (result.diagnostics !== void 0 && result.diagnostics !== null) {
    const incidents = result.diagnostics.incidents;
    const patterns = result.diagnostics.patterns;
    lines.push(`  diagnostics incidents=${String(incidents?.items?.length ?? 0)} patterns=${String(patterns?.items?.length ?? 0)}`);
  }
  if (result.child !== void 0 && result.child !== null) {
    const c = result.child;
    lines.push(`  child ${String(c.childId)} cursor=${String(c.cursor)} events=${String(c.eventCount)} terminal=${String(c.terminal)}`);
    for (const event of c.events ?? []) {
      lines.push(`    \xB7 #${String(event.seq)} ${String(event.type)} ${String(event.dataPreview ?? "")}`);
    }
  }
  return lines.join("\n");
}
function narrow(args) {
  return typeof args === "object" && args !== null ? args : {};
}
function preview(value) {
  if (typeof value !== "string" || value === "") return void 0;
  const text2 = value.replaceAll(/\s+/gu, " ").trim();
  if (text2 === "") return void 0;
  return text2.length <= PREVIEW_CHARS ? text2 : `${text2.slice(0, PREVIEW_CHARS - 1)}\u2026`;
}
function badRequest(message) {
  return { ok: false, error: { code: "gateway/bad-request", message } };
}
function failureFrom(error, endpoint) {
  if (error instanceof PeerBridgeError) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.code === "peer/target-unreachable" ? `REMOTE TARGET UNREACHABLE: ${error.endpoint}` : error.message,
        endpoint: error.endpoint,
        ...error.code === "peer/forbidden" && error.details.reason === "exposure" ? { hint: "the pairing control scope is answer-only; ask the owner to set agent access to full" } : error.code === "peer/forbidden" && error.details.reason === "debug-disabled" ? { hint: "ask the owner to enable Debug access for this device under Connections \u2192 device \u2192 Advanced" } : {}
      }
    };
  }
  const code = error?.code;
  return {
    ok: false,
    error: { code: typeof code === "string" ? code : "gateway/internal", message: error instanceof Error ? error.message : String(error), endpoint }
  };
}
function makeClient(pairing, config, deps) {
  return buildPeerClient(pairing, {
    pairingsPath: config.pairingsPath,
    device: config.device ?? pairing.peer,
    ...config.maxReconnects === void 0 ? {} : { maxReconnects: config.maxReconnects },
    ...deps.fetch === void 0 ? {} : { fetch: deps.fetch },
    ...deps.webSocket === void 0 ? {} : { webSocket: deps.webSocket }
  });
}

// src/follow.ts
var DEFAULT_SETTLE_QUIET_MS = 2e3;
function isPeerSessionSettled(state) {
  if (state === void 0 || state.terminal === void 0) return false;
  if ((state.pendingAskCount ?? 0) > 0) return false;
  if ((state.activeDescendants ?? 0) > 0) return false;
  if (state.descendantsExact === false) return false;
  return state.latch === void 0 || state.latch === "unknown" || state.latch === "idle";
}
function recordRpcId(record2) {
  if (record2.type !== "user/message") return void 0;
  const source = field(record2.data, "source");
  const rpcId = field(source, "rpcId");
  return typeof rpcId === "string" ? rpcId : void 0;
}
var PEER_PROMPT_RPC_PREFIX = "peer.prompt:";
function recordPromptRequestId(record2) {
  const raw = recordRpcId(record2);
  if (raw === void 0) return void 0;
  if (!raw.startsWith(PEER_PROMPT_RPC_PREFIX)) return raw;
  const rest = raw.slice(PEER_PROMPT_RPC_PREFIX.length);
  if (!rest.startsWith('"')) return raw;
  const separator = rest.indexOf('":');
  if (separator < 0) return raw;
  const requestId = rest.slice(separator + 2);
  return requestId === "" ? void 0 : requestId;
}
function recordParticipant(record2) {
  if (record2.type !== "user/message") return void 0;
  const participant = field(field(record2.data, "source"), "participant");
  if (participant === void 0) return void 0;
  return {
    ...typeof field(participant, "kind") === "string" ? { kind: field(participant, "kind") } : {},
    ...typeof field(participant, "name") === "string" ? { name: field(participant, "name") } : {}
  };
}
function recordTurn(record2) {
  const turn = field(record2.data, "turn");
  return typeof turn === "number" && Number.isFinite(turn) ? turn : void 0;
}
function recordTerminal(record2) {
  if (record2.type !== "turn/end") return void 0;
  const turn = recordTurn(record2);
  if (turn === void 0) return void 0;
  const reason = field(record2.data, "reason");
  const kind = field(reason, "kind");
  const error = field(reason, "error");
  const cancel = field(reason, "reason");
  const budget = kind === "aborted" && field(cancel, "kind") === "hook" && field(cancel, "reason") === "peer/budget";
  return {
    turn,
    reason: budget ? "budget" : typeof kind === "string" ? kind : "unknown",
    ...error === void 0 ? {} : { error },
    ...budget ? { stop: "budget" } : {}
  };
}
function recordAssistantText(record2) {
  if (record2.type !== "assistant/message") return "";
  const message = field(record2.data, "message");
  return contentText(field(message, "content"));
}
function contentText(content) {
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    const text2 = field(block, "text");
    if (field(block, "type") === "text" && typeof text2 === "string") parts.push(text2);
  }
  return parts.join("\n");
}
function recordSourceKind(record2) {
  if (record2.type !== "user/message") return void 0;
  const kind = field(field(record2.data, "source"), "kind");
  return typeof kind === "string" ? kind : void 0;
}
function field(value, key) {
  if (typeof value !== "object" || value === null) return void 0;
  return value[key];
}

// src/engagement.ts
import { mkdirSync as mkdirSync2, readFileSync as readFileSync3, writeFileSync } from "node:fs";
import { dirname as dirname4 } from "node:path";
function record(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
function text(value) {
  return typeof value === "string" && value !== "" ? value : void 0;
}
function number(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
function engagementKey(identity) {
  return [identity.callerSessionId ?? "-", identity.alias, identity.sessionId ?? "-"].join("|");
}
function classifyPeerSettlement(result) {
  const row = record(result) ?? {};
  const error = record(row.error);
  const code = text(error?.code);
  const message = text(error?.message);
  const status = text(row.status);
  const terminal = text(row.terminal);
  const turn = number(row.turn);
  const pending = row.pending === true;
  const settled = row.settled === true;
  const detail = (kind, summary, extra) => ({
    kind,
    summary,
    ...extra?.turn === void 0 && turn === void 0 ? {} : { turn: extra?.turn ?? turn },
    ...extra?.code === void 0 && code === void 0 ? {} : { code: extra?.code ?? code },
    ...extra?.message === void 0 && message === void 0 ? {} : { message: extra?.message ?? message }
  });
  if (status === "waiting_approval") {
    return detail("waiting-approval", "the remote turn is waiting for an approval or question answer");
  }
  if (status === "host_unreachable" || code === "peer/target-unreachable") {
    return detail("target-unreachable", "the remote target became unreachable; its turn was not cancelled");
  }
  if (code === "peer/remote-off") {
    return detail("remote-off", "remote connection is off on the target");
  }
  if (terminal === "completed") return detail("completed", "the remote turn completed");
  if (terminal === "interrupted") return detail("interrupted", "the remote turn was interrupted (target restart or operator)");
  if (terminal === "aborted") return detail("cancelled", "the remote turn was cancelled");
  if (terminal === "budget") return detail("budget", "the remote turn stopped at its token ceiling");
  if (terminal === "max-tokens") return detail("max-tokens", "the remote turn stopped at the model output limit");
  if (terminal === "blocked") return detail("blocked", "the remote turn was blocked");
  if (terminal === "error") return detail("failed", message ?? "the remote turn failed");
  if (record(row.remoteError) !== void 0 || code !== void 0) {
    return detail("failed", message ?? "the remote call failed");
  }
  if (pending && terminal === void 0) {
    return detail(status === "waiting_approval" ? "ask-timeout" : "timeout", "no settlement arrived before the deadline");
  }
  if (settled) return detail("completed", "the remote turn settled");
  return detail("indeterminate", "the remote call returned no provable settlement");
}
function openEngagement(records, identity, kind, now = Date.now()) {
  const key = engagementKey(identity);
  const previous = records.get(key);
  if (previous !== void 0 && previous.status === "open") {
    previous.status = "settled";
    previous.closedAt = now;
    previous.settlement = { kind: "cancelled", summary: "superseded by a newer engagement" };
  }
  const entry = {
    ...identity,
    kind,
    openedAt: now,
    status: "open"
  };
  records.set(key, entry);
  return entry;
}
function engagementOpen(entry) {
  return entry !== void 0 && entry.status === "open" && entry.closedAt === void 0;
}
function appendEngagementNotice(entry, notice) {
  if (!engagementOpen(entry)) return false;
  entry.notices = [...entry.notices ?? [], notice];
  return true;
}
function closeEngagement(entry, settlement, now = Date.now()) {
  if (!engagementOpen(entry)) return false;
  entry.status = "settled";
  entry.closedAt = now;
  entry.settlement = settlement;
  return true;
}
function interimNoticeText(alias, sessionId, notice) {
  const where = sessionId === void 0 ? alias : `${alias} session ${sessionId}`;
  const turn = notice.turn === void 0 ? "" : ` on turn ${String(notice.turn)}`;
  return `[peer engagement] ${where}${turn}: ${notice.detail ?? `the target operator ${notice.kind} the turn`}`;
}
function loadEngagements(path) {
  const out = /* @__PURE__ */ new Map();
  try {
    const raw = JSON.parse(readFileSync3(path, "utf8"));
    if (raw.version !== 1 || !Array.isArray(raw.records)) return out;
    for (const value of raw.records) {
      const row = record(value);
      if (row === void 0) continue;
      if (typeof row.key !== "string" || typeof row.alias !== "string" || typeof row.requestId !== "string") continue;
      if (typeof row.openedAt !== "number" || typeof row.kind !== "string") continue;
      const status = row.status === "settled" ? "settled" : "open";
      out.set(row.key, {
        ...typeof row.callerSessionId === "string" ? { callerSessionId: row.callerSessionId } : {},
        alias: row.alias,
        ...typeof row.sessionId === "string" ? { sessionId: row.sessionId } : {},
        requestId: row.requestId,
        ...typeof row.handle === "string" ? { handle: row.handle } : {},
        kind: row.kind === "dispatch" ? "dispatch" : "ask",
        openedAt: row.openedAt,
        ...typeof row.closedAt === "number" ? { closedAt: row.closedAt } : {},
        status,
        ...record(row.settlement) === void 0 ? {} : { settlement: row.settlement },
        notices: Array.isArray(row.notices) ? row.notices : void 0
      });
    }
  } catch {
  }
  return out;
}
function saveEngagements(path, records) {
  try {
    mkdirSync2(dirname4(path), { recursive: true, mode: 448 });
    const rows = [];
    for (const [key, entry] of records) rows.push({ key, ...entry });
    let body = JSON.stringify({ version: 1, records: rows });
    if (body.length > 5e5) {
      const recent = rows.filter((row) => row.status === "open").concat(rows.filter((row) => row.status !== "open").slice(-20));
      body = JSON.stringify({ version: 1, records: recent });
    }
    writeFileSync(path, body, { mode: 384 });
  } catch {
  }
}

// src/remote-exec-tools.ts
import { createHash as createHash2, randomUUID } from "node:crypto";
import { MAX_APPROVAL_TEXT_CHARS, sanitizeApprovalText } from "@deepseek-ai/dsh-api-peer";

// src/ask-cards.ts
var LocalAskCards = class {
  cards = /* @__PURE__ */ new Map();
  /**
   * Whether a card is already open for this ask.
   * @param askId - remote ask id.
   * @returns true when a card is registered.
   */
  has(askId) {
    return this.cards.has(askId);
  }
  /**
   * Register a card controller. A duplicate registration is refused so a
   * resumed follow never stacks a second card for the same ask.
   * @param askId - remote ask id.
   * @param controller - controller whose abort withdraws the card.
   * @returns true when registered.
   */
  register(askId, controller) {
    if (this.cards.has(askId)) return false;
    this.cards.set(askId, controller);
    return true;
  }
  /**
   * Withdraw the card for one ask, if any.
   * @param askId - remote ask id.
   * @param reason - abort reason.
   */
  abort(askId, reason) {
    const controller = this.cards.get(askId);
    if (controller === void 0) return;
    this.cards.delete(askId);
    controller.abort(reason);
  }
  /**
   * Forget a card that settled on its own.
   * @param askId - remote ask id.
   */
  release(askId) {
    this.cards.delete(askId);
  }
};

// src/remote-exec-tools.ts
var ERROR_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    code: { type: "string" },
    message: { type: "string" },
    endpoint: { type: "string" }
  },
  required: ["code", "message"]
};
function matchesSchema(schema, value) {
  if (typeof schema !== "object" || schema === null) return true;
  const node = schema;
  if (Array.isArray(node.oneOf)) return node.oneOf.some((branch) => matchesSchema(branch, value));
  if (node.const !== void 0 && value !== node.const) return false;
  if (Array.isArray(node.enum) && !node.enum.includes(value)) return false;
  if (node.type !== void 0) {
    if (node.type === "null") {
      if (value !== null) return false;
    } else if (node.type === "string") {
      if (typeof value !== "string") return false;
    } else if (node.type === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) return false;
    } else if (node.type === "integer") {
      if (typeof value !== "number" || !Number.isInteger(value)) return false;
    } else if (node.type === "boolean") {
      if (typeof value !== "boolean") return false;
    } else if (node.type === "array") {
      if (!Array.isArray(value)) return false;
    } else if (node.type === "object") {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    }
  }
  if (node.type === "object" && typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record2 = value;
    for (const key of node.required ?? []) {
      if (!Object.hasOwn(record2, key)) return false;
    }
    for (const [key, propSchema] of Object.entries(node.properties ?? {})) {
      if (Object.hasOwn(record2, key) && !matchesSchema(propSchema, record2[key])) return false;
    }
  }
  if (node.type === "array" && Array.isArray(value) && node.items !== void 0) {
    if (!value.every((item) => matchesSchema(node.items, item))) return false;
  }
  return true;
}
function conformToSchema(schema, value) {
  if (value === null || value === void 0) return value;
  if (typeof schema !== "object" || schema === null) return value;
  const node = schema;
  if (Array.isArray(node.oneOf)) {
    const branch = node.oneOf.find((candidate) => matchesSchema(candidate, value));
    return branch === void 0 ? value : conformToSchema(branch, value);
  }
  if (node.type === "object" && typeof value === "object" && !Array.isArray(value)) {
    const record2 = value;
    const out = {};
    const props = node.properties ?? {};
    for (const [key, propSchema] of Object.entries(props)) {
      if (Object.hasOwn(record2, key) && record2[key] !== void 0) {
        out[key] = conformToSchema(propSchema, record2[key]);
      }
    }
    if (node.additionalProperties === false) {
    } else if (typeof node.additionalProperties === "object" && node.additionalProperties !== null) {
      for (const [key, val] of Object.entries(record2)) {
        if (!Object.hasOwn(props, key) && val !== void 0) out[key] = conformToSchema(node.additionalProperties, val);
      }
    } else {
      for (const [key, val] of Object.entries(record2)) {
        if (!Object.hasOwn(props, key) && val !== void 0) out[key] = val;
      }
    }
    return out;
  }
  if (node.type === "array" && Array.isArray(value) && node.items !== void 0) {
    return value.map((item) => conformToSchema(node.items, item));
  }
  return value;
}
function registerTool(ctx, definition) {
  const schema = definition.output.schema;
  const execute = definition.execute;
  ctx.tools.register({
    ...definition,
    async execute(args, exec) {
      return conformToSchema(schema, await execute(args, exec));
    }
  });
}
function makeClient2(config, alias, deps) {
  const { pairing } = resolveCallerTarget(config.pairingsPath, alias);
  const client = buildPeerClient(pairing, {
    pairingsPath: config.pairingsPath,
    device: config.device ?? pairing.peer,
    ...config.maxReconnects === void 0 ? {} : { maxReconnects: config.maxReconnects },
    ...deps.fetch === void 0 ? {} : { fetch: deps.fetch },
    ...deps.webSocket === void 0 ? {} : { webSocket: deps.webSocket }
  });
  return { client, pairing };
}
function narrow2(args) {
  return typeof args === "object" && args !== null && !Array.isArray(args) ? args : {};
}
function requireAlias(value) {
  if (typeof value !== "string" || value.length === 0) throw new Error("device must be a non-empty pairing alias");
  return value;
}
function badRequest2(message) {
  return { ok: false, error: { code: "gateway/bad-request", message } };
}
function failureFrom2(error, endpoint) {
  if (error instanceof PeerBridgeError) {
    return { ok: false, error: { code: error.code, message: error.message, endpoint: error.endpoint } };
  }
  return { ok: false, error: { code: "peer/target-unreachable", message: error instanceof Error ? error.message : String(error), endpoint } };
}
function textField(value) {
  return typeof value === "string" && value !== "" ? value : void 0;
}
function numberField(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
function boolField(value) {
  return typeof value === "boolean" ? value : void 0;
}
var EXEC_POLL_START_MS = 250;
var EXEC_POLL_MAX_MS = 5e3;
var EXEC_CARD_POLL_START_MS = 500;
var EXEC_CARD_POLL_MAX_MS = 5e3;
var EXEC_CARD_TTL_MS = 10 * 60 * 1e3;
async function listPendingExec(client) {
  try {
    const value = await client.callNamespace("peer.exec", "pending", {});
    return { status: "ok", asks: Array.isArray(value.asks) ? value.asks : [] };
  } catch (error) {
    if (error instanceof PeerBridgeError && (error.code === "gateway/lookup-not-found" || error.code === "gateway/not-found" || error.code === "gateway/bad-request" || error.code === "peer/unsupported")) return { status: "unsupported" };
    return { status: "error", error };
  }
}
function sleepUnref(ms, ...signals) {
  return new Promise((resolve) => {
    if (signals.some((signal) => signal?.aborted === true)) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      resolve();
    };
    const cleanup = () => {
      for (const signal of signals) signal?.removeEventListener("abort", onAbort);
    };
    for (const signal of signals) signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function signalAborted(signal) {
  return signal?.aborted === true;
}
async function waitForCallOrAsk(client, call, matches, signal, plan) {
  let settled = false;
  const outcome = call.then(
    (value) => ({ kind: "result", value }),
    (error) => ({ kind: "error", error })
  ).finally(() => {
    settled = true;
  });
  let onAbort;
  const aborted = new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve({ kind: "aborted" });
      return;
    }
    onAbort = () => {
      resolve({ kind: "aborted" });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    if (plan === "allow") {
      const lateDelays = [1e3, 4e3, 15e3, 4e4, 12e4, 12e4];
      for (const delay3 of lateDelays) {
        const tick = sleepUnref(delay3, signal).then(() => "tick");
        const raced = await Promise.race([outcome, aborted, tick]);
        if (raced !== "tick") return raced;
        if (settled) return await outcome;
        if (signalAborted(signal)) return { kind: "aborted" };
        const pending = await listPendingExec(client);
        if (pending.status === "unsupported") return await Promise.race([outcome, aborted]);
        if (pending.status === "ok") {
          const match = pending.asks.find(matches);
          if (match !== void 0) return { kind: "ask", ask: match };
        }
      }
      return await Promise.race([outcome, aborted]);
    }
    let interval = EXEC_POLL_START_MS;
    for (; ; ) {
      if (settled) return await outcome;
      if (signal?.aborted === true) return { kind: "aborted" };
      const wait = new Promise((resolve) => {
        const timer = setTimeout(() => {
          resolve("poll");
        }, interval);
        timer.unref?.();
      });
      const raced = await Promise.race([outcome, aborted, wait]);
      if (raced !== "poll") return raced;
      if (settled) return await outcome;
      if (signalAborted(signal)) return { kind: "aborted" };
      const pending = await listPendingExec(client);
      if (pending.status === "unsupported") {
        const final = await Promise.race([outcome, aborted]);
        return final;
      }
      if (pending.status === "ok") {
        const match = pending.asks.find(matches);
        if (match !== void 0) return { kind: "ask", ask: match };
      }
      interval = Math.min(interval * 2, EXEC_POLL_MAX_MS);
    }
  } finally {
    if (onAbort !== void 0) signal?.removeEventListener("abort", onAbort);
  }
}
function displayField(value) {
  if (value === void 0) return void 0;
  if (value.length > MAX_APPROVAL_TEXT_CHARS) return void 0;
  return sanitizeApprovalText(value);
}
function raiseExecCard(ctx, client, ask, alias, agent, askCards, bridgeSignal) {
  const controller = new AbortController();
  if (!askCards.register(ask.askId, controller)) return;
  let removeBridgeListener;
  const cleanup = () => {
    removeBridgeListener?.();
    removeBridgeListener = void 0;
    controller.abort();
    askCards.release(ask.askId);
  };
  if (bridgeSignal !== void 0) {
    if (bridgeSignal.aborted) {
      cleanup();
      return;
    }
    const onBridgeAbort = () => {
      controller.abort(new Error("bridge unloaded"));
    };
    bridgeSignal.addEventListener("abort", onBridgeAbort, { once: true });
    removeBridgeListener = () => {
      bridgeSignal.removeEventListener("abort", onBridgeAbort);
    };
  }
  const cardSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(EXEC_CARD_TTL_MS)]);
  const rawReason = ask.kind === "write" ? `Remote device ${alias} wants to write ${ask.path ?? "a file"}` : `Remote device ${alias} wants to run: ${ask.command ?? ""}`;
  const reason = sanitizeApprovalText(rawReason);
  if (reason.length > MAX_APPROVAL_TEXT_CHARS) {
    cleanup();
    return;
  }
  const approvals = ctx.get?.("peerApprovalsService");
  const relay = async (outcome) => {
    if (controller.signal.aborted) return;
    const mapped = outcome === "allowed-once" || outcome === "allowed-always" || outcome === "allowed-always-broad" ? "allowed-once" : outcome === "rejected" ? "rejected" : void 0;
    if (mapped === void 0) return;
    try {
      await client.callNamespace("peer.exec", "answer", { askId: ask.askId, outcome: mapped });
    } catch {
    }
  };
  if (approvals?.registerLocalAsk !== void 0) {
    void approvals.registerLocalAsk({
      kind: ask.kind,
      caller: { alias, device: alias, name: alias },
      ...ask.command === void 0 ? {} : { command: ask.command },
      ...ask.path === void 0 ? {} : { path: ask.path },
      ...ask.cwd === void 0 ? {} : { cwd: ask.cwd },
      reason,
      askId: ask.askId,
      createdAt: ask.createdAt
    }, cardSignal).then(relay).catch(() => {
    }).finally(cleanup);
  } else {
    const approval = ctx.get?.("approval");
    if (approval?.request === void 0 || agent === void 0) {
      cleanup();
      return;
    }
    void approval.request({
      agent,
      toolName: ask.kind === "write" ? "peer.exec.fsWrite" : "peer.exec",
      reason,
      signal: cardSignal
    }).then(relay).catch(() => {
    }).finally(cleanup);
  }
  void watchExecAskSettled(client, ask.askId, controller, bridgeSignal);
}
async function watchExecAskSettled(client, askId, controller, bridgeSignal) {
  const deadline = Date.now() + EXEC_CARD_TTL_MS;
  let interval = EXEC_CARD_POLL_START_MS;
  while (!controller.signal.aborted && bridgeSignal?.aborted !== true && Date.now() < deadline) {
    await sleepUnref(interval, controller.signal, bridgeSignal);
    if (controller.signal.aborted || signalAborted(bridgeSignal)) return;
    const pending = await listPendingExec(client);
    if (pending.status === "unsupported") return;
    if (pending.status === "ok" && !pending.asks.some((ask) => ask.askId === askId)) {
      controller.abort(new Error("exec ask settled elsewhere"));
      return;
    }
    interval = Math.min(interval * 2, EXEC_CARD_POLL_MAX_MS);
  }
  if (!controller.signal.aborted) controller.abort(new Error("exec ask watch expired"));
}
function waitingApprovalResult(alias, kind, detail, toolName) {
  const tool = toolName ?? (kind === "write" ? "peer_fs_write" : "peer_exec");
  const resumeId = detail.askId ?? detail.requestId;
  const command = displayField(detail.command);
  const path = displayField(detail.path);
  return {
    ok: true,
    status: "waiting_approval",
    device: alias,
    ...detail.askId === void 0 ? {} : { askId: detail.askId },
    ...detail.requestId === void 0 ? {} : { requestId: detail.requestId },
    kind,
    ...command === void 0 ? {} : { command },
    ...path === void 0 ? {} : { path },
    nextSteps: [
      "the user decides: on the target device, in Web/TUI here, or by telling you; the first answer wins",
      `only after your user said yes, call peer_answer with alias ${JSON.stringify(alias)}, askId ${JSON.stringify(detail.askId ?? resumeId ?? "")}, outcome allowed-once and userConfirmed: true (rejected needs no confirmation)`,
      `call ${tool} with device ${JSON.stringify(alias)} and resume: ${JSON.stringify(resumeId ?? "")} to fetch the final result once answered`
    ],
    note: "the remote operation is still pending; the local approval card stays answerable"
  };
}
function oldHostApprovalFailure(error) {
  if (!(error instanceof PeerBridgeError)) return void 0;
  const reason = typeof error.details.reason === "string" ? error.details.reason : void 0;
  if (error.code === "peer/forbidden" && (reason === "approval-required" || reason === "approval-unavailable" || reason === "ask-forward-disabled")) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: `${error.message} \u2014 this host does not support remote approval polling; answer on the target device or update the host`,
        endpoint: error.endpoint
      }
    };
  }
  return void 0;
}
function failureFromResult(error, endpoint) {
  return { ok: false, error: { code: error.code, message: error.message, endpoint } };
}
async function lookupExecResult(client, resume) {
  try {
    return { result: await client.callNamespace("peer.exec", "result", { askId: resume }), by: "askId" };
  } catch (error) {
    if (!(error instanceof PeerBridgeError) || error.code !== "peer/not-found" && error.code !== "gateway/lookup-not-found") {
      return { error };
    }
  }
  try {
    return { result: await client.callNamespace("peer.exec", "result", { requestId: resume }), by: "requestId" };
  } catch (error) {
    return { error };
  }
}
function mapDoneResult(alias, kind, idFields, value) {
  if (kind === "exec") {
    return {
      ok: true,
      device: alias,
      ...idFields,
      exitCode: value.code,
      stdout: value.stdout,
      stderr: value.stderr,
      truncated: value.truncated,
      durationMs: value.durationMs,
      timedOut: value.timedOut,
      cancelled: value.cancelled
    };
  }
  return {
    ok: true,
    device: alias,
    ...idFields,
    path: value.path,
    bytesWritten: value.bytesWritten,
    mode: value.mode,
    created: value.created
  };
}
function mapExecResult(alias, kind, idFields, result, detail, toolName) {
  if (result.status === "pending") return waitingApprovalResult(alias, kind, { ...idFields, ...detail }, toolName);
  if (result.status === "running") {
    return {
      ok: true,
      status: "running",
      device: alias,
      ...idFields,
      note: "approved, still running; call resume again to fetch the final result"
    };
  }
  if (result.status === "failed") return failureFromResult(result.error, alias);
  if (result.kind !== kind) {
    return {
      ok: false,
      error: {
        code: "gateway/bad-request",
        message: `ask ${idFields.askId ?? idFields.requestId ?? ""} is a ${result.kind} ask, not a ${kind} ask`
      }
    };
  }
  return mapDoneResult(alias, kind, idFields, result.value);
}
async function resumeExecResult(client, alias, resume, kind, detail, toolName) {
  const found = await lookupExecResult(client, resume);
  if ("error" in found) {
    const error = found.error;
    if (error instanceof PeerBridgeError && (error.code === "peer/not-found" || error.code === "gateway/lookup-not-found")) {
      const reason = typeof error.details.reason === "string" ? error.details.reason : void 0;
      return {
        ok: false,
        error: {
          code: "peer/not-found",
          message: reason === "result-expired" ? `the result for ${resume} expired or is unknown; the operation may have finished \u2014 check the target or re-run with a new requestId` : `no retained result for ${resume} \u2014 it may have expired or never existed`,
          endpoint: error.endpoint
        }
      };
    }
    if (error instanceof PeerBridgeError && (error.code === "gateway/not-found" || error.code === "gateway/bad-request")) {
      return { ok: false, error: { code: "peer/unsupported", message: "this host does not support resuming exec asks; answer on the target device or update the host", endpoint: error.endpoint } };
    }
    return failureFrom2(error, alias);
  }
  const idFields = found.by === "askId" ? { askId: resume } : { requestId: resume };
  return mapExecResult(alias, kind, idFields, found.result, detail, toolName);
}
async function recoverExecByRequestId(client, alias, requestId, kind, detail, toolName) {
  const delays = [100, 300, 700];
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    const found = await lookupExecResult(client, requestId);
    if (!("error" in found)) {
      const idFields = found.by === "askId" ? { askId: requestId } : { requestId };
      return { kind: "result", value: mapExecResult(alias, kind, idFields, found.result, detail, toolName) };
    }
    const error = found.error;
    if (error instanceof PeerBridgeError) {
      if (error.code === "gateway/lookup-not-found" || error.code === "gateway/not-found" || error.code === "gateway/bad-request" || error.code === "peer/unsupported") {
        return { kind: "unsupported" };
      }
      if (error.code === "peer/not-found") {
        const reason = typeof error.details.reason === "string" ? error.details.reason : void 0;
        return { kind: "unknown", reason: reason === "result-expired" ? "expired" : "not-found" };
      }
    }
    if (attempt < delays.length) await sleepUnref(delays[attempt]);
  }
  return { kind: "unknown", reason: "unreachable" };
}
function recoveryFailure(alias, kind, requestId, outcome, error, endpoint, stick, toolName) {
  const tool = toolName ?? (kind === "write" ? "peer_fs_write" : "peer_exec");
  const what = kind === "write" ? "write" : "command";
  if (outcome.kind === "unsupported") {
    const message2 = `this host does not support result-by-requestId; the ${what} may still be running \u2014 check the target or update the host`;
    return { ok: false, status: "unknown", device: alias, requestId, note: message2, error: { code: "peer/unsupported", message: message2, endpoint } };
  }
  if (outcome.kind === "unknown" && outcome.reason === "expired") {
    const message2 = `the result for ${requestId} expired or is unknown; the ${what} may have finished \u2014 check the target or re-run with a new requestId`;
    return { ok: false, status: "unknown", device: alias, requestId, note: message2, error: { code: "peer/not-found", message: message2, endpoint } };
  }
  if (outcome.kind === "unknown" && outcome.reason === "not-found") {
    const message2 = `the result for ${requestId} is unknown (not found on the target); the ${what} may still be running \u2014 call ${tool} with resume: ${requestId} to check again`;
    return { ok: false, status: "unknown", device: alias, requestId, note: message2, error: { code: "peer/result-unknown", message: message2, endpoint } };
  }
  const original = error instanceof PeerBridgeError ? error : void 0;
  const code = stick || original?.code === "peer/result-unknown" ? "peer/result-unknown" : original?.code ?? "peer/result-unknown";
  const message = code === "peer/result-unknown" ? `The connection was lost; the ${what} result is unknown and was not retried. Call ${tool} with resume: ${requestId} to check.` : `${original?.message ?? (error instanceof Error ? error.message : String(error))} \u2014 the ${what} may still be running; call ${tool} with resume: ${requestId} to check.`;
  return { ok: false, status: "unknown", device: alias, requestId, note: message, error: { code, message, endpoint } };
}
async function readExecHandshake(client) {
  try {
    const handshake = await client.callNamespace("peer.exec", "handshake", {});
    return {
      ...handshake.mode === void 0 ? {} : { mode: handshake.mode },
      ...handshake.forwardAsk === void 0 ? {} : { forwardAsk: handshake.forwardAsk },
      capabilities: Array.isArray(handshake.capabilities) ? handshake.capabilities.filter((capability) => typeof capability === "string") : []
    };
  } catch {
    return void 0;
  }
}
async function shouldPollForAsk(client) {
  const handshake = await readExecHandshake(client);
  if (handshake?.mode === void 0) return "unknown";
  return handshake.mode === "ask" && handshake.forwardAsk === true ? "ask" : "allow";
}
var editRequestFingerprints = /* @__PURE__ */ new Map();
function rememberEditRequest(requestId, fingerprint) {
  editRequestFingerprints.set(requestId, fingerprint);
  if (editRequestFingerprints.size > 200) {
    const oldest = editRequestFingerprints.keys().next().value;
    if (oldest !== void 0) editRequestFingerprints.delete(oldest);
  }
}
function editFingerprintOf(path, oldString, newString, replaceAll) {
  return createHash2("sha256").update(JSON.stringify({ path, oldString, newString, replaceAll })).digest("hex");
}
function stoppedResult(alias, kind, requestId, toolName) {
  const what = kind === "write" ? "write" : "command";
  const tool = toolName ?? (kind === "write" ? "peer_fs_write" : "peer_exec");
  const message = `the local wait was stopped; the remote ${what} may still be running \u2014 call ${tool} with resume: ${requestId} to fetch the result`;
  return {
    ok: false,
    status: "cancelled",
    device: alias,
    requestId,
    note: message,
    error: { code: "peer/cancelled", message }
  };
}
async function recoverOrFail(client, alias, requestId, kind, detail, error, pairing, toolName) {
  if (client === void 0 || requestId === void 0 || !isTransportFailure2(error)) return void 0;
  const recovered = await recoverExecByRequestId(client, alias, requestId, kind, detail, toolName);
  if (recovered.kind === "result") return recovered.value;
  return recoveryFailure(
    alias,
    kind,
    requestId,
    recovered,
    error,
    pairing?.endpoint ?? alias,
    pairing !== void 0 && isStickPairing(pairing),
    toolName
  );
}
function registerRemoteExecTools(ctx, config, deps = {}) {
  registerStickTargetResolver(config.pairingsPath, ctx);
  const askCards = deps.askCards ?? new LocalAskCards();
  registerTool(ctx, {
    name: "peer_exec",
    description: [
      "Run a shell command on a paired device and return its exit code, stdout, and stderr.",
      "Native execution (Mode A): the command runs in the peer's own shell and filesystem,",
      "subject to that pair's policy (off / ask / allow), workspace roots, deny list, and audit log.",
      "Use it to build, test, inspect, or diagnose on another machine. The device argument is the",
      "pairing alias (the same string on both devices), NOT the host name. Large output is truncated",
      "with a marker; set timeoutMs for long builds. Under ask mode the call returns early with",
      'status "waiting_approval" and an askId while the remote operation stays pending: the user',
      "decides (peer_answer needs their yes), or call peer_exec again with resume: askId (or requestId) to fetch the final",
      "result. A long call can be resumed by requestId even after the local wait stops. Requires",
      "the host to expose `peer.exec`."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", description: "Pairing alias of the target device." },
        command: { type: "string", description: "Shell command to run (omit when resuming by askId)." },
        cwd: { type: "string", description: "Working directory inside a workspace root; defaults to the first root." },
        timeoutMs: { type: "number", description: "Wall-clock timeout in milliseconds (host clamps)." },
        stdin: { type: "string", description: "Optional text written to the command stdin." },
        requestId: { type: "string", description: "Optional caller-generated idempotency key; echoed in pending/result and used to resume." },
        resume: { type: "string", description: "askId or requestId from a waiting_approval/running result; fetches the final result without running the command again." },
        userConfirmed: { type: "boolean", description: "Set only after the owner explicitly said yes to this exact action. Recorded in the audit entry; not sent to older hosts." }
      },
      required: ["device"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          device: { type: "string" },
          requestId: { type: "string" },
          exitCode: { oneOf: [{ type: "number" }, { type: "null" }] },
          stdout: { type: "string" },
          stderr: { type: "string" },
          truncated: { type: "boolean" },
          durationMs: { type: "number" },
          timedOut: { type: "boolean" },
          cancelled: { type: "boolean" },
          status: { type: "string" },
          askId: { type: "string" },
          kind: { type: "string" },
          command: { type: "string" },
          nextSteps: { type: "array", items: { type: "string" } },
          note: { type: "string" },
          error: ERROR_SCHEMA
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (!result.ok) return [{ type: "text", text: renderFailure(result.error) }];
        if (result.status === "waiting_approval") {
          return [{ type: "text", text: `waiting_approval askId=${result.askId ?? ""} requestId=${result.requestId ?? ""} \u2014 ${(result.nextSteps ?? []).join("; ")}` }];
        }
        if (result.status === "running") {
          return [{ type: "text", text: `running requestId=${result.requestId ?? ""} \u2014 ${result.note ?? "approved, still running"}` }];
        }
        const parts = [`exit ${result.exitCode === null ? "signal" : String(result.exitCode)} in ${String(result.durationMs ?? 0)}ms${result.truncated === true ? " (truncated)" : ""}`];
        if (result.stdout !== void 0 && result.stdout !== "") parts.push(`--- stdout ---
${result.stdout}`);
        if (result.stderr !== void 0 && result.stderr !== "") parts.push(`--- stderr ---
${result.stderr}`);
        return [{ type: "text", text: parts.join("\n") }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const request = narrow2(args);
      const resume = textField(request.resume);
      let alias = "";
      let pairing;
      let client;
      let requestId;
      let command = "";
      try {
        alias = requireAlias(request.device);
        const built = makeClient2(config, alias, deps);
        pairing = built.pairing;
        client = built.client;
        if (resume !== void 0) {
          const resumeCommand = textField(request.command);
          return await resumeExecResult(client, alias, resume, "exec", resumeCommand === void 0 ? {} : { command: resumeCommand });
        }
        command = typeof request.command === "string" ? request.command : "";
        if (command.trim() === "") return badRequest2("peer_exec needs a non-empty command (or resume: askId)");
        requestId = textField(request.requestId) ?? `peer-exec-${randomUUID()}`;
        const handshake = await readExecHandshake(client);
        const plan = handshake?.mode === void 0 ? "unknown" : handshake.mode === "ask" && handshake.forwardAsk === true ? "ask" : "allow";
        const userConfirmed = request.userConfirmed === true;
        const sendUserConfirmed = userConfirmed && handshake?.capabilities.includes("exec.user-confirmed") === true;
        const call = client.callNamespace("peer.exec", "exec", {
          command,
          requestId,
          ...textField(request.cwd) === void 0 ? {} : { cwd: textField(request.cwd) },
          ...numberField(request.timeoutMs) === void 0 ? {} : { timeoutMs: numberField(request.timeoutMs) },
          ...textField(request.stdin) === void 0 ? {} : { stdin: textField(request.stdin) },
          ...sendUserConfirmed ? { userConfirmed: true } : {}
        });
        const outcome = await waitForCallOrAsk(
          client,
          call,
          (ask) => ask.requestId === requestId || ask.requestId === void 0 && ask.kind === "exec" && (ask.command === void 0 || ask.command === command),
          exec?.signal,
          plan
        );
        if (outcome.kind === "aborted") return stoppedResult(alias, "exec", requestId);
        if (outcome.kind === "ask") {
          raiseExecCard(ctx, client, outcome.ask, alias, exec?.agent, askCards, deps.bridgeSignal);
          return waitingApprovalResult(alias, "exec", { askId: outcome.ask.askId, requestId, command });
        }
        if (outcome.kind === "error") {
          const old = oldHostApprovalFailure(outcome.error);
          if (old !== void 0) return old;
          const recovered = await recoverOrFail(client, alias, requestId, "exec", { command }, outcome.error, pairing);
          if (recovered !== void 0) return recovered;
          if (pairing !== void 0 && isStickPairing(pairing) && isTransportFailure2(outcome.error)) {
            const unknown = resultUnknownError(pairing.endpoint);
            return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } };
          }
          return failureFrom2(outcome.error, aliasSafe(request.device));
        }
        const value = outcome.value;
        return {
          ok: true,
          device: alias,
          requestId,
          exitCode: value.code,
          stdout: value.stdout,
          stderr: value.stderr,
          truncated: value.truncated,
          durationMs: value.durationMs,
          timedOut: value.timedOut,
          cancelled: value.cancelled
        };
      } catch (error) {
        const old = oldHostApprovalFailure(error);
        if (old !== void 0) return old;
        const recovered = await recoverOrFail(client, alias, requestId, "exec", { command }, error, pairing);
        if (recovered !== void 0) return recovered;
        if (pairing !== void 0 && isStickPairing(pairing) && isTransportFailure2(error)) {
          const unknown = resultUnknownError(pairing.endpoint);
          return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } };
        }
        return failureFrom2(error, aliasSafe(request.device));
      }
    }
  });
  registerTool(ctx, {
    name: "peer_fs_read",
    description: [
      'Read a byte range from a file on a paired device. Binary-safe with encoding:"base64";',
      "UTF-8 by default. Use offset/limit to page large files; the result reports size and truncation.",
      "The path must resolve inside one of the pair's workspace roots."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", description: "Pairing alias of the target device." },
        path: { type: "string", description: "Absolute path inside a workspace root." },
        offset: { type: "number", description: "Byte offset; defaults to 0." },
        limit: { type: "number", description: "Maximum bytes to read." },
        encoding: { type: "string", enum: ["utf8", "base64"], description: "Text (default) or base64 bytes." }
      },
      required: ["device", "path"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          device: { type: "string" },
          path: { type: "string" },
          size: { type: "number" },
          offset: { type: "number" },
          bytesRead: { type: "number" },
          truncated: { type: "boolean" },
          encoding: { type: "string" },
          content: { type: "string" },
          error: ERROR_SCHEMA
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (!result.ok) return [{ type: "text", text: renderFailure(result.error) }];
        return [{ type: "text", text: `${result.path ?? ""} (${String(result.bytesRead ?? 0)}/${String(result.size ?? 0)} bytes${result.truncated === true ? ", truncated" : ""})
${result.content ?? ""}` }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow2(args);
      try {
        const alias = requireAlias(request.device);
        const { client } = makeClient2(config, alias, deps);
        const value = await client.callNamespace("peer.exec", "fsRead", {
          path: typeof request.path === "string" ? request.path : "",
          ...numberField(request.offset) === void 0 ? {} : { offset: numberField(request.offset) },
          ...numberField(request.limit) === void 0 ? {} : { limit: numberField(request.limit) },
          ...request.encoding === "base64" ? { encoding: "base64" } : {}
        });
        return { ok: true, device: alias, path: request.path, ...value };
      } catch (error) {
        return failureFrom2(error, aliasSafe(request.device));
      }
    }
  });
  registerTool(ctx, {
    name: "peer_fs_write",
    description: [
      "Write text (content) or base64 bytes (base64) to a file on a paired device. Exactly one of",
      "content/base64 is required. Defaults to mode 0644; set createParents to create missing",
      "directories. Under the pair's ask policy a human on the target confirms before the write;",
      'the call returns early with status "waiting_approval" and an askId while the write stays',
      "pending. The user decides (peer_answer needs their yes), or call peer_fs_write again with resume: askId (or",
      "requestId) to fetch the final result. The write is atomic (temp file + rename) when the file",
      "has one link and the same owner/group; otherwise it falls back to an in-place write and reports",
      "atomic: false. Read-only files are refused."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", description: "Pairing alias of the target device." },
        path: { type: "string", description: "Absolute path inside a workspace root (omit when resuming by askId)." },
        content: { type: "string", description: "UTF-8 text content." },
        base64: { type: "string", description: "Base64-encoded bytes." },
        mode: { type: "number", description: "File mode for created files (default 420 / 0644)." },
        createParents: { type: "boolean", description: "Create missing parent directories." },
        requestId: { type: "string", description: "Optional caller-generated idempotency key; echoed in pending/result and used to resume." },
        resume: { type: "string", description: "askId or requestId from a waiting_approval/running result; fetches the final result without writing again." }
      },
      required: ["device"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          device: { type: "string" },
          path: { type: "string" },
          requestId: { type: "string" },
          bytesWritten: { type: "number" },
          mode: { type: "number" },
          created: { type: "boolean" },
          atomic: { type: "boolean" },
          status: { type: "string" },
          askId: { type: "string" },
          kind: { type: "string" },
          nextSteps: { type: "array", items: { type: "string" } },
          note: { type: "string" },
          error: ERROR_SCHEMA
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (!result.ok) return [{ type: "text", text: renderFailure(result.error) }];
        if (result.status === "waiting_approval") {
          return [{ type: "text", text: `waiting_approval askId=${result.askId ?? ""} requestId=${result.requestId ?? ""} \u2014 ${(result.nextSteps ?? []).join("; ")}` }];
        }
        if (result.status === "running") {
          return [{ type: "text", text: `running requestId=${result.requestId ?? ""} \u2014 ${result.note ?? "approved, still running"}` }];
        }
        return [{ type: "text", text: `${result.created === true ? "created" : "overwrote"} ${result.path ?? ""} (${String(result.bytesWritten ?? 0)} bytes, ${result.atomic === true ? "atomic" : "in-place"})` }];
      }
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const request = narrow2(args);
      const resume = textField(request.resume);
      let alias = "";
      let pairing;
      let client;
      let requestId;
      let path = "";
      try {
        alias = requireAlias(request.device);
        const built = makeClient2(config, alias, deps);
        pairing = built.pairing;
        client = built.client;
        if (resume !== void 0) {
          const resumePath = textField(request.path);
          return await resumeExecResult(client, alias, resume, "write", resumePath === void 0 ? {} : { path: resumePath });
        }
        const base64 = textField(request.base64);
        const content = typeof request.content === "string" && (request.content !== "" || base64 === void 0) ? request.content : void 0;
        if (content === void 0 === (base64 === void 0)) return badRequest2("exactly one of content or base64 is required");
        path = typeof request.path === "string" ? request.path : "";
        if (path === "") return badRequest2("peer_fs_write needs a non-empty path (or resume: askId)");
        requestId = textField(request.requestId) ?? `peer-fs-write-${randomUUID()}`;
        const plan = await shouldPollForAsk(client);
        const call = client.callNamespace("peer.exec", "fsWrite", {
          path,
          requestId,
          ...content === void 0 ? {} : { content },
          ...base64 === void 0 ? {} : { base64 },
          ...numberField(request.mode) === void 0 ? {} : { mode: numberField(request.mode) },
          ...boolField(request.createParents) === void 0 ? {} : { createParents: boolField(request.createParents) }
        });
        const outcome = await waitForCallOrAsk(
          client,
          call,
          (ask) => ask.requestId === requestId || ask.requestId === void 0 && ask.kind === "write" && (ask.path === void 0 || ask.path === path),
          exec?.signal,
          plan
        );
        if (outcome.kind === "aborted") return stoppedResult(alias, "write", requestId);
        if (outcome.kind === "ask") {
          raiseExecCard(ctx, client, outcome.ask, alias, exec?.agent, askCards, deps.bridgeSignal);
          return waitingApprovalResult(alias, "write", { askId: outcome.ask.askId, requestId, path });
        }
        if (outcome.kind === "error") {
          const old = oldHostApprovalFailure(outcome.error);
          if (old !== void 0) return old;
          const recovered = await recoverOrFail(client, alias, requestId, "write", { path }, outcome.error, pairing);
          if (recovered !== void 0) return recovered;
          if (pairing !== void 0 && isStickPairing(pairing) && isTransportFailure2(outcome.error)) {
            const unknown = resultUnknownError(pairing.endpoint);
            return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } };
          }
          return failureFrom2(outcome.error, aliasSafe(request.device));
        }
        const value = outcome.value;
        return { ok: true, device: alias, path, requestId, ...value };
      } catch (error) {
        const old = oldHostApprovalFailure(error);
        if (old !== void 0) return old;
        const recovered = await recoverOrFail(client, alias, requestId, "write", { path }, error, pairing);
        if (recovered !== void 0) return recovered;
        if (pairing !== void 0 && isStickPairing(pairing) && isTransportFailure2(error)) {
          const unknown = resultUnknownError(pairing.endpoint);
          return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } };
        }
        return failureFrom2(error, aliasSafe(request.device));
      }
    }
  });
  registerTool(ctx, {
    name: "peer_fs_edit",
    description: [
      "Edit an existing UTF-8 text file on a paired device by replacing literal text, with the same",
      "semantics as the local edit tool: oldString must be non-empty and differ from newString; when",
      "replaceAll is false oldString must occur exactly once, otherwise the call fails with a clear",
      "error. The file is read, compared and written back with the same Allow/Ask/Off policy, path",
      "protection and requestId idempotency as peer_fs_write; under ask mode the call returns early",
      'with status "waiting_approval" and an askId. The file mode, line endings and UTF-8 encoding',
      "(including a BOM) are preserved. On hosts that advertise fs.write.precondition the host checks",
      "the expected SHA-256 after approval and immediately before an atomic temp-file rename; on older",
      "hosts the tool checks stat before and after the read and again before the write, and refuses Ask",
      "mode with an update message because the check cannot be made after approval. The result reports",
      "atomic: false when the host fell back to an in-place write (hard links, different owner/group, or",
      "no temp file allowed)."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", description: "Pairing alias of the target device." },
        path: { type: "string", description: "Absolute path inside a workspace root (omit when resuming by askId)." },
        oldString: { type: "string", description: "Literal text to replace; must occur exactly once unless replaceAll is true." },
        newString: { type: "string", description: "Literal replacement text; use an empty string to delete the match." },
        replaceAll: { type: "boolean", description: "Replace every occurrence; defaults to false." },
        requestId: { type: "string", description: "Optional caller-generated idempotency key; echoed in pending/result and used to resume." },
        resume: { type: "string", description: "askId or requestId from a waiting_approval/running result; fetches the final result without editing again." }
      },
      required: ["device"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          device: { type: "string" },
          path: { type: "string" },
          requestId: { type: "string" },
          bytesWritten: { type: "number" },
          mode: { type: "number" },
          created: { type: "boolean" },
          atomic: { type: "boolean" },
          replaced: { type: "number" },
          replaceAll: { type: "boolean" },
          replayed: { type: "boolean" },
          status: { type: "string" },
          askId: { type: "string" },
          kind: { type: "string" },
          nextSteps: { type: "array", items: { type: "string" } },
          note: { type: "string" },
          error: ERROR_SCHEMA
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (!result.ok) return [{ type: "text", text: renderFailure(result.error) }];
        if (result.status === "waiting_approval") {
          return [{ type: "text", text: `waiting_approval askId=${result.askId ?? ""} requestId=${result.requestId ?? ""} \u2014 ${(result.nextSteps ?? []).join("; ")}` }];
        }
        if (result.status === "running") {
          return [{ type: "text", text: `running requestId=${result.requestId ?? ""} \u2014 ${result.note ?? "approved, still running"}` }];
        }
        return [{ type: "text", text: `updated ${result.path ?? ""} (${String(result.replaced ?? 0)} replacement${result.replaced === 1 ? "" : "s"}, ${String(result.bytesWritten ?? 0)} bytes)` }];
      }
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const request = narrow2(args);
      const resume = textField(request.resume);
      let alias = "";
      let pairing;
      let client;
      let requestId;
      let path = "";
      try {
        alias = requireAlias(request.device);
        const built = makeClient2(config, alias, deps);
        pairing = built.pairing;
        client = built.client;
        if (resume !== void 0) {
          const resumePath = textField(request.path);
          return await resumeExecResult(client, alias, resume, "write", resumePath === void 0 ? {} : { path: resumePath }, "peer_fs_edit");
        }
        path = typeof request.path === "string" ? request.path : "";
        if (path === "") return badRequest2("peer_fs_edit needs a non-empty path (or resume: askId)");
        const oldString = typeof request.oldString === "string" ? request.oldString : "";
        const newString = typeof request.newString === "string" ? request.newString : void 0;
        if (oldString === "") return badRequest2("oldString must be a non-empty string");
        if (newString === void 0) return badRequest2("newString must be a string (use an empty string to delete the match)");
        if (oldString === newString) return badRequest2("oldString and newString must differ");
        const replaceAll = request.replaceAll === true;
        const callerRequestId = textField(request.requestId);
        requestId = callerRequestId ?? `peer-fs-edit-${randomUUID()}`;
        const editFingerprint = editFingerprintOf(path, oldString, newString, replaceAll);
        if (callerRequestId !== void 0) {
          const remembered = editRequestFingerprints.get(requestId);
          if (remembered !== void 0 && remembered !== editFingerprint) {
            return { ok: false, error: { code: "peer/forbidden", message: "requestId was already used with different edit arguments; use a new requestId" } };
          }
          const found = await lookupExecResult(client, requestId);
          if (!("error" in found)) {
            if (remembered === void 0) {
              return { ok: false, error: { code: "peer/forbidden", message: "requestId was already used; cannot verify the edit arguments after a restart; use a new requestId" } };
            }
            const idFields = found.by === "askId" ? { askId: requestId } : { requestId };
            const mapped = mapExecResult(alias, "write", idFields, found.result, { path }, "peer_fs_edit");
            return mapped.ok === true ? { ...mapped, replayed: true } : mapped;
          }
        }
        const handshake = await readExecHandshake(client);
        const hasPrecondition = handshake?.capabilities.includes("fs.write.precondition") === true;
        if (!hasPrecondition && handshake?.mode === "ask") {
          return {
            ok: false,
            error: {
              code: "peer/device-too-old",
              message: "Update this device to edit files in Ask mode: it cannot check the file after approval",
              endpoint: pairing?.endpoint ?? alias
            }
          };
        }
        const plan = handshake?.mode === void 0 ? "unknown" : handshake.mode === "ask" && handshake.forwardAsk === true ? "ask" : "allow";
        const beforeStat = await client.callNamespace("peer.exec", "fsStat", { path });
        if (beforeStat.exists !== true || beforeStat.type !== "file") {
          return { ok: false, error: { code: "gateway/bad-request", message: `${path} is not an existing regular file` } };
        }
        const read = await client.callNamespace("peer.exec", "fsRead", { path, encoding: "base64", limit: EDIT_MAX_BYTES });
        if (read.truncated === true) {
          return { ok: false, error: { code: "gateway/bad-request", message: `file is larger than the host read limit; peer_fs_edit cannot edit ${path} in one piece` } };
        }
        const readBytes = Buffer.from(read.content, "base64");
        const readSha256 = createHash2("sha256").update(readBytes).digest("hex");
        const text2 = decodeUtf8Strict(read.content);
        if (text2 === void 0) {
          return { ok: false, error: { code: "gateway/bad-request", message: "file is not valid UTF-8 text; peer_fs_edit only edits UTF-8 text files" } };
        }
        if (text2.includes("\0")) {
          return { ok: false, error: { code: "gateway/bad-request", message: "file looks binary (contains NUL bytes); peer_fs_edit only edits UTF-8 text files" } };
        }
        if (!hasPrecondition) {
          const afterReadStat = await client.callNamespace("peer.exec", "fsStat", { path });
          if (afterReadStat.exists !== true || afterReadStat.mtimeMs !== beforeStat.mtimeMs || afterReadStat.size !== beforeStat.size || afterReadStat.mode !== beforeStat.mode) {
            return { ok: false, error: { code: "peer/conflict", message: `${path} changed while it was being read; re-read the file and retry` } };
          }
        }
        const occurrences = countOccurrences(text2, oldString);
        if (occurrences === 0) {
          return { ok: false, error: { code: "gateway/bad-request", message: `oldString was not found in ${path}` } };
        }
        if (!replaceAll && occurrences > 1) {
          return { ok: false, error: { code: "gateway/bad-request", message: `oldString occurs ${String(occurrences)} times in ${path}; provide more context or set replaceAll: true` } };
        }
        const nextText = replaceAll ? text2.split(oldString).join(newString) : replaceFirst(text2, oldString, newString);
        const nextBytes = Buffer.from(nextText, "utf8");
        if (!hasPrecondition) {
          const preWriteStat = await client.callNamespace("peer.exec", "fsStat", { path });
          if (preWriteStat.exists !== true || preWriteStat.mtimeMs !== beforeStat.mtimeMs || preWriteStat.size !== beforeStat.size || preWriteStat.mode !== beforeStat.mode) {
            return { ok: false, error: { code: "peer/conflict", message: `${path} changed while it was being edited; re-read the file and retry` } };
          }
        }
        if (callerRequestId !== void 0) rememberEditRequest(requestId, editFingerprint);
        const call = client.callNamespace("peer.exec", "fsWrite", {
          path,
          requestId,
          base64: nextBytes.toString("base64"),
          mode: beforeStat.mode & 4095,
          ...hasPrecondition ? { expectedSha256: readSha256 } : {}
        });
        const outcome = await waitForCallOrAsk(
          client,
          call,
          (ask) => ask.requestId === requestId || ask.requestId === void 0 && ask.kind === "write" && (ask.path === void 0 || ask.path === path),
          exec?.signal,
          plan
        );
        if (outcome.kind === "aborted") return stoppedResult(alias, "write", requestId, "peer_fs_edit");
        if (outcome.kind === "ask") {
          raiseExecCard(ctx, client, outcome.ask, alias, exec?.agent, askCards, deps.bridgeSignal);
          return waitingApprovalResult(alias, "write", { askId: outcome.ask.askId, requestId, path }, "peer_fs_edit");
        }
        if (outcome.kind === "error") {
          const old = oldHostApprovalFailure(outcome.error);
          if (old !== void 0) return old;
          const recovered = await recoverOrFail(client, alias, requestId, "write", { path }, outcome.error, pairing, "peer_fs_edit");
          if (recovered !== void 0) return recovered;
          if (pairing !== void 0 && isStickPairing(pairing) && isTransportFailure2(outcome.error)) {
            const unknown = resultUnknownError(pairing.endpoint);
            return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } };
          }
          return failureFrom2(outcome.error, aliasSafe(request.device));
        }
        const value = outcome.value;
        return {
          ok: true,
          device: alias,
          path,
          requestId,
          bytesWritten: value.bytesWritten,
          mode: value.mode,
          created: value.created,
          atomic: value.atomic,
          replaced: occurrences,
          replaceAll
        };
      } catch (error) {
        const old = oldHostApprovalFailure(error);
        if (old !== void 0) return old;
        const recovered = await recoverOrFail(client, alias, requestId, "write", { path }, error, pairing, "peer_fs_edit");
        if (recovered !== void 0) return recovered;
        if (pairing !== void 0 && isStickPairing(pairing) && isTransportFailure2(error)) {
          const unknown = resultUnknownError(pairing.endpoint);
          return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } };
        }
        return failureFrom2(error, aliasSafe(request.device));
      }
    }
  });
  registerTool(ctx, {
    name: "peer_fs_list",
    description: [
      "List a directory on a paired device. Returns name, path, type, size, and mtime per entry,",
      "bounded by limit. The path must resolve inside a workspace root."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", description: "Pairing alias of the target device." },
        path: { type: "string", description: "Absolute directory path inside a workspace root." },
        limit: { type: "number", description: "Maximum entries (host clamps)." },
        includeHidden: { type: "boolean", description: "Include dotfiles; defaults to true." }
      },
      required: ["device", "path"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          device: { type: "string" },
          path: { type: "string" },
          truncated: { type: "boolean" },
          entries: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                name: { type: "string" },
                path: { type: "string" },
                type: { type: "string" },
                size: { type: "number" },
                mtimeMs: { type: "number" }
              },
              required: ["name", "path", "type"]
            }
          },
          error: ERROR_SCHEMA
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (!result.ok) return [{ type: "text", text: renderFailure(result.error) }];
        const lines = (result.entries ?? []).map((entry) => `${entry.type === "dir" ? "d" : entry.type === "symlink" ? "l" : "-"} ${entry.name}${entry.size === void 0 ? "" : ` (${String(entry.size)}b)`}`);
        if (result.truncated === true) lines.push("\u2026 (truncated)");
        return [{ type: "text", text: lines.join("\n") }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow2(args);
      try {
        const alias = requireAlias(request.device);
        const { client } = makeClient2(config, alias, deps);
        const value = await client.callNamespace("peer.exec", "fsList", {
          path: typeof request.path === "string" ? request.path : "",
          ...numberField(request.limit) === void 0 ? {} : { limit: numberField(request.limit) },
          ...boolField(request.includeHidden) === void 0 ? {} : { includeHidden: boolField(request.includeHidden) }
        });
        return { ok: true, device: alias, path: request.path, ...value };
      } catch (error) {
        return failureFrom2(error, aliasSafe(request.device));
      }
    }
  });
  registerTool(ctx, {
    name: "peer_fs_stat",
    description: "Stat a path on a paired device (existence, type, size, mode, times) without following symlinks.",
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", description: "Pairing alias of the target device." },
        path: { type: "string", description: "Absolute path inside a workspace root." }
      },
      required: ["device", "path"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          device: { type: "string" },
          path: { type: "string" },
          exists: { type: "boolean" },
          type: { type: "string" },
          size: { type: "number" },
          mode: { type: "number" },
          mtimeMs: { type: "number" },
          isSymlink: { type: "boolean" },
          error: ERROR_SCHEMA
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (!result.ok) return [{ type: "text", text: renderFailure(result.error) }];
        return [{ type: "text", text: `${result.path ?? ""}: ${result.exists === true ? `${result.type ?? "?"} ${String(result.size ?? 0)}b` : "missing"}` }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow2(args);
      try {
        const alias = requireAlias(request.device);
        const { client } = makeClient2(config, alias, deps);
        const value = await client.callNamespace("peer.exec", "fsStat", {
          path: typeof request.path === "string" ? request.path : ""
        });
        return { ok: true, device: alias, ...value };
      } catch (error) {
        return failureFrom2(error, aliasSafe(request.device));
      }
    }
  });
  registerTool(ctx, {
    name: "peer_fs_grep",
    description: [
      "Search files on a paired device (ripgrep when installed on the peer, otherwise a JS scan).",
      "Returns path, line, column, and text for each matching line, bounded by limit. Optional glob",
      "filters filenames. The base directory must resolve inside a workspace root."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", description: "Pairing alias of the target device." },
        pattern: { type: "string", description: "Regular expression, or a literal when fixed is true." },
        cwd: { type: "string", description: "Directory searched; defaults to the first workspace root." },
        glob: { type: "string", description: "Filename glob filter, e.g. *.ts." },
        ignoreCase: { type: "boolean", description: "Case-insensitive match." },
        fixed: { type: "boolean", description: "Treat pattern as a literal string." },
        limit: { type: "number", description: "Maximum matching lines." }
      },
      required: ["device", "pattern"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          device: { type: "string" },
          engine: { type: "string" },
          truncated: { type: "boolean" },
          matches: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: { path: { type: "string" }, line: { type: "number" }, column: { type: "number" }, text: { type: "string" } },
              required: ["path", "line", "text"]
            }
          },
          error: ERROR_SCHEMA
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (!result.ok) return [{ type: "text", text: renderFailure(result.error) }];
        const lines = (result.matches ?? []).map((match) => `${match.path}:${String(match.line)}: ${match.text}`);
        if (lines.length === 0) lines.push("(no matches)");
        if (result.truncated === true) lines.push("\u2026 (truncated)");
        return [{ type: "text", text: `[${result.engine ?? "js"}]
${lines.join("\n")}` }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow2(args);
      try {
        const alias = requireAlias(request.device);
        const { client } = makeClient2(config, alias, deps);
        const value = await client.callNamespace("peer.exec", "fsGrep", {
          pattern: typeof request.pattern === "string" ? request.pattern : "",
          ...textField(request.cwd) === void 0 ? {} : { cwd: textField(request.cwd) },
          ...textField(request.glob) === void 0 ? {} : { glob: textField(request.glob) },
          ...boolField(request.ignoreCase) === void 0 ? {} : { ignoreCase: boolField(request.ignoreCase) },
          ...boolField(request.fixed) === void 0 ? {} : { fixed: boolField(request.fixed) },
          ...numberField(request.limit) === void 0 ? {} : { limit: numberField(request.limit) }
        });
        return { ok: true, device: alias, ...value };
      } catch (error) {
        return failureFrom2(error, aliasSafe(request.device));
      }
    }
  });
  registerTool(ctx, {
    name: "peer_sysinfo",
    description: [
      "Read a paired device's OS, architecture, shell, PATH, which common tools/package managers are",
      "installed, harness version, CPU/memory facts, and home/user. Use it to plan commands before",
      "peer_exec (e.g. choose pnpm vs npm, or confirm git is present). Availability follows the pair's",
      "exec policy; the call itself never runs a command."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", description: "Pairing alias of the target device." }
      },
      required: ["device"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          device: { type: "string" },
          os: { type: "string" },
          platform: { type: "string" },
          release: { type: "string" },
          arch: { type: "string" },
          hostname: { type: "string" },
          shell: { type: "string" },
          path: { type: "string" },
          harnessVersion: { type: "string" },
          nodeVersion: { type: "string" },
          home: { type: "string" },
          user: { type: "string" },
          cpus: { type: "number" },
          memoryBytes: { type: "number" },
          uptimeSeconds: { type: "number" },
          pathTools: { type: "object", additionalProperties: true },
          packageManagers: { type: "object", additionalProperties: true },
          error: ERROR_SCHEMA
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (!result.ok) return [{ type: "text", text: renderFailure(result.error) }];
        const tools = Object.entries(result.pathTools ?? {}).filter(([, v]) => v !== false).map(([k]) => k);
        const pms = Object.entries(result.packageManagers ?? {}).filter(([, v]) => v !== false).map(([k]) => k);
        return [{ type: "text", text: [
          `${result.os ?? ""} ${result.arch ?? ""} \xB7 ${result.hostname ?? ""} \xB7 ${result.shell ?? ""}`,
          `harness ${result.harnessVersion ?? ""}`,
          `tools: ${tools.join(", ") || "(none found)"}`,
          `package managers: ${pms.join(", ") || "(none found)"}`
        ].join("\n") }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow2(args);
      try {
        const alias = requireAlias(request.device);
        const { client } = makeClient2(config, alias, deps);
        const value = await client.callNamespace("peer.exec", "sysinfo", void 0);
        return { ok: true, device: alias, ...value };
      } catch (error) {
        return failureFrom2(error, aliasSafe(request.device));
      }
    }
  });
}
var EDIT_MAX_BYTES = 8 * 1048576;
function decodeUtf8Strict(base64) {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(base64, "base64"));
  } catch {
    return void 0;
  }
}
function countOccurrences(text2, needle) {
  let count = 0;
  let index = 0;
  for (; ; ) {
    const found = text2.indexOf(needle, index);
    if (found < 0) return count;
    count += 1;
    index = found + needle.length;
  }
}
function replaceFirst(text2, needle, replacement) {
  const index = text2.indexOf(needle);
  if (index < 0) return text2;
  return text2.slice(0, index) + replacement + text2.slice(index + needle.length);
}
function aliasSafe(value) {
  return typeof value === "string" ? value : "";
}
function renderFailure(error) {
  if (error === void 0) return "peer.exec call failed";
  return `${error.code}: ${error.message}${error.endpoint === void 0 ? "" : ` (${error.endpoint})`}`;
}

// src/local-client.ts
import { PEER_SCHEMA_DIGEST as PEER_SCHEMA_DIGEST2, WIRE_PROTOCOL_VERSION as WIRE_PROTOCOL_VERSION2, withLocalPeer } from "@deepseek-ai/dsh-api-peer";
function serviceOf(target) {
  const service = target.service();
  if (service === void 0) {
    throw new PeerBridgeError("peer/unavailable", "this host mounts no local peer service", target.endpoint, { reason: "local-unavailable" });
  }
  return service;
}
function localError(error, endpoint) {
  if (error instanceof PeerBridgeError) return error;
  const record2 = typeof error === "object" && error !== null ? error : {};
  const code = typeof record2.code === "string" ? record2.code : "gateway/internal";
  const message = typeof record2.message === "string" ? record2.message : String(error);
  const rawDetails = record2.details;
  const details = typeof rawDetails === "object" && rawDetails !== null ? rawDetails : {};
  return new PeerBridgeError(code, message, endpoint, details);
}
var LocalPeerClient = class {
  /**
   * @param target - lazy accessor for the mounted peer service.
   * @param device - caller device identity sent on the handshake.
   */
  constructor(target, device) {
    this.target = target;
    this.device = device;
    this.endpoint = target.endpoint;
  }
  /** Endpoint identity shown in structured failures. */
  endpoint;
  async invoke(method, args, signal) {
    if (args.length === 1) args = [args[0], signal ?? new AbortController().signal];
    const service = serviceOf(this.target);
    const fn = service[method];
    if (typeof fn !== "function") {
      throw new PeerBridgeError("peer/unavailable", `local peer service has no ${method}`, this.endpoint, { reason: "local-unsupported" });
    }
    try {
      return await withLocalPeer(() => Promise.resolve(fn.apply(service, [...args])));
    } catch (error) {
      throw localError(error, this.endpoint);
    }
  }
  /** Negotiate against the local host through the same handshake handler. */
  handshake() {
    return this.invoke("handshake", [{
      protocolVersion: WIRE_PROTOCOL_VERSION2,
      harnessVersion: "local",
      schemaDigest: PEER_SCHEMA_DIGEST2,
      device: this.device
    }]);
  }
  state(target) {
    return this.invoke("state", [{ target }]);
  }
  list(request = {}, signal) {
    return this.invoke("list", [request], signal);
  }
  sessions(request, signal) {
    return this.invoke("sessions", [request], signal);
  }
  attach(request) {
    return this.invoke("attach", [request]);
  }
  share(request) {
    return this.invoke("share", [request]);
  }
  models(request) {
    return this.invoke("models", [request]);
  }
  create(request) {
    return this.invoke("create", [request]);
  }
  prompt(request, signal) {
    return this.invoke("prompt", [request], signal);
  }
  receipt(request, signal) {
    return this.invoke("receipt", [request], signal);
  }
  cancel(request, signal) {
    return this.invoke("cancel", [request], signal);
  }
  asks(request, signal) {
    return this.invoke("asks", [request], signal);
  }
  waitQuiescent(request, signal) {
    return this.invoke("waitQuiescent", [request], signal);
  }
  answer(request, signal) {
    return this.invoke("answer", [request], signal);
  }
  selectModel(request) {
    return this.invoke("selectModel", [request]);
  }
  settingsGet(request) {
    return this.invoke("settingsGet", [request]);
  }
  settingsSet(request) {
    return this.invoke("settingsSet", [request]);
  }
  page(request, signal) {
    return this.invoke("page", [request], signal);
  }
  transcript(request, signal) {
    return this.invoke("transcript", [request], signal);
  }
  archive(request, signal) {
    return this.invoke("archive", [request], signal);
  }
  /**
   * Call one method on another Host Remote namespace in-process (for example
   * `sideChat.ask`). A namespace the host does not mount fails with
   * `peer/unavailable` reason `namespace-unavailable`, which callers treat as
   * "not offered here".
   */
  async callNamespace(namespace, method, request) {
    const target = this.target.namespace?.(namespace);
    const fn = target?.[method];
    if (typeof fn !== "function") {
      throw new PeerBridgeError("peer/unavailable", `local host has no ${namespace}.${method}`, this.endpoint, { reason: "namespace-unavailable" });
    }
    try {
      return await withLocalPeer(() => Promise.resolve(fn.apply(target, [request])));
    } catch (error) {
      throw localError(error, this.endpoint);
    }
  }
  /**
   * Cheap reachability probe: the local host always answers unless it lacks
   * the peer service; mirror the remote probe's boolean contract.
   */
  async probe(target, options) {
    void options;
    try {
      await this.state(target);
      return true;
    } catch (error) {
      return !(error instanceof PeerBridgeError && error.code === "peer/target-unreachable");
    }
  }
  /**
   * Follow one target through the local host's own follow handler.
   * @param request - target and window options.
   * @param signal - caller cancellation.
   * @returns frames exactly as the host handler produces them.
   */
  async *follow(request, signal) {
    const service = serviceOf(this.target);
    const fn = service.follow;
    if (typeof fn !== "function") {
      throw new PeerBridgeError("peer/unavailable", "local peer service has no follow", this.endpoint, { reason: "local-unsupported" });
    }
    let iterator;
    try {
      const stream = withLocalPeer(() => fn.call(service, request, signal));
      iterator = stream[Symbol.asyncIterator]();
    } catch (error) {
      throw localError(error, this.endpoint);
    }
    try {
      for (; ; ) {
        const next = await withLocalPeer(() => iterator.next());
        if (next.done === true) return;
        yield next.value;
      }
    } catch (error) {
      if (signal.aborted) return;
      throw localError(error, this.endpoint);
    }
  }
};

// src/device-tools.ts
import { appendFileSync as appendFileSync2, mkdirSync as mkdirSync3, renameSync, statSync } from "node:fs";
import { dirname as dirname5, join as join3 } from "node:path";
var ERROR_SCHEMA2 = {
  type: "object",
  additionalProperties: false,
  properties: {
    code: { type: "string" },
    message: { type: "string" },
    endpoint: { type: "string" },
    hint: { type: "string" }
  },
  required: ["code", "message"]
};
var MODEL_REF_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: { provider: { type: "string" }, model: { type: "string" } },
  required: ["provider", "model"]
};
var SHARING_SELECTOR_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    kind: { type: "string" },
    family: { type: "string" },
    provider: { type: "string" },
    model: { type: "string" }
  },
  required: ["kind"]
};
var LOCKED_STICKS_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    additionalProperties: false,
    properties: { stickId: { type: "string" }, tries: { type: "number" }, locked: { type: "boolean" } },
    required: ["stickId", "tries", "locked"]
  }
};
var LEASES_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    additionalProperties: false,
    properties: {
      leaseId: { type: "string" },
      stickId: { type: "string" },
      machineId: { oneOf: [{ type: "string" }, { type: "null" }] },
      grantId: { type: "string" },
      runId: { type: "string" },
      models: { type: "array", items: { type: "string" } },
      taskRunning: { type: "boolean" },
      linkLost: { type: "boolean" }
    },
    required: ["leaseId", "stickId", "grantId", "runId", "models", "taskRunning", "linkLost"]
  }
};
var SHARED_MODEL_INFO_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    contextWindow: { type: "number" },
    maxOutputTokens: { type: "number" },
    reasoning: { type: "boolean" },
    images: { type: "boolean" },
    tools: { type: "boolean" },
    reasoningEfforts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: { id: { type: "string" }, name: { type: "string" } },
        required: ["id", "name"]
      }
    },
    defaultReasoningEffort: { type: "string" }
  },
  required: ["id", "name"]
};
var PROVIDER_SHARING_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    providers: { type: "string" },
    providerKeys: { type: "boolean" },
    grants: { type: "boolean" },
    effectiveProviders: { type: "string" },
    effectiveProviderKeys: { type: "string" }
  },
  required: ["providers", "providerKeys", "grants"]
};
var SHARING_STATUS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    passwordSet: { type: "boolean" },
    passwordDamaged: { type: "boolean" },
    configDamaged: { type: "boolean" },
    defaultSelector: SHARING_SELECTOR_SCHEMA,
    sharedModels: { type: "array", items: MODEL_REF_SCHEMA },
    resolvedModels: { type: "array", items: SHARED_MODEL_INFO_SCHEMA },
    lockedSticks: LOCKED_STICKS_SCHEMA,
    leases: LEASES_SCHEMA
  },
  required: ["passwordSet", "defaultSelector", "sharedModels", "resolvedModels", "lockedSticks", "leases"]
};
var PERMISSION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "string" },
    grantId: { type: "string" },
    stickId: { type: "string" },
    stickName: { type: "string" },
    pcName: { type: "string" },
    provider: { type: "string" },
    model: { type: "string" },
    dailyTokenLimit: { oneOf: [{ type: "number" }, { type: "null" }] },
    createdAt: { type: "number" }
  },
  required: ["id", "grantId", "stickId", "provider", "model", "createdAt"]
};
var OFFERABLE_MODEL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    provider: { type: "string" },
    model: { type: "string" },
    name: { type: "string" },
    contextWindow: { type: "number" },
    maxOutputTokens: { type: "number" },
    reasoning: { type: "boolean" },
    images: { type: "boolean" },
    tools: { type: "boolean" },
    reasoningEfforts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: { id: { type: "string" }, name: { type: "string" } },
        required: ["id", "name"]
      }
    },
    defaultReasoningEffort: { type: "string" }
  },
  required: ["provider", "model", "name"]
};
var GRANT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    grantId: { type: "string" },
    stickId: { type: "string" },
    stickName: { type: "string" },
    pcName: { type: "string" },
    system: { type: "string" },
    user: { type: "string" },
    machineId: { oneOf: [{ type: "string" }, { type: "null" }] },
    online: { type: "boolean" },
    targetName: { type: "string" },
    expiresAt: { oneOf: [{ type: "number" }, { type: "null" }] },
    models: { type: "array", items: { type: "string" } },
    devices: { type: "array", items: { type: "string" } },
    sharedModels: { type: "array", items: MODEL_REF_SCHEMA }
  },
  required: ["grantId", "stickId", "stickName", "online", "targetName", "models", "devices"]
};
var PAIR_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    deviceId: { type: "string" },
    name: { type: "string" },
    alias: { type: "string" },
    online: { type: "boolean" },
    version: { type: "string" },
    exposure: { type: "string" },
    execMode: { type: "string" },
    compat: { type: "string" },
    lastSeen: { type: "number" },
    lastError: { type: "string" },
    remoteOff: { type: "boolean" },
    stick: { type: "boolean" },
    execModeDirection: { type: "string" },
    providerSharing: PROVIDER_SHARING_SCHEMA
  },
  required: ["deviceId", "name", "alias", "online"]
};
var DISCOVERED_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    name: { type: "string" },
    hostName: { type: "string" },
    dnsName: { type: "string" },
    address: { type: "string" },
    port: { type: "number" },
    endpoint: { type: "string" },
    deviceId: { type: "string" },
    fingerprint: { type: "string" }
  },
  required: ["name", "address", "port", "endpoint"]
};
var STICK_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    deviceId: { type: "string" },
    name: { type: "string" },
    fingerprint: { type: "string" },
    addedAt: { type: "number" },
    online: { type: "boolean" },
    targetName: { type: "string" },
    mode: { type: "string" },
    modeDirection: { type: "string" },
    sharedModels: { type: "array", items: MODEL_REF_SCHEMA },
    grants: { type: "array", items: GRANT_SCHEMA }
  },
  required: ["deviceId", "name", "fingerprint", "addedAt", "online", "sharedModels", "grants"]
};
var PENDING_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    kind: { type: "string" },
    stickId: { type: "string" },
    stickName: { type: "string" },
    pcName: { type: "string" },
    system: { type: "string" },
    user: { type: "string" },
    machineId: { oneOf: [{ type: "string" }, { type: "null" }] },
    machineIdError: { type: "string" },
    softwareVersion: { type: "string" },
    code: { type: "string" },
    linkId: { type: "string" },
    requestedAt: { type: "number" },
    requestId: { type: "string" },
    deviceId: { type: "string" },
    deviceName: { type: "string" },
    fingerprint: { type: "string" },
    remoteAlias: { type: "string" },
    createdAt: { type: "number" },
    expiresAt: { type: "number" },
    summary: { type: "string" }
  },
  required: ["kind", "summary"]
};
function narrow3(args) {
  return typeof args === "object" && args !== null && !Array.isArray(args) ? args : {};
}
function textField2(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : void 0;
}
function numberField2(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
function serviceOf2(ctx, key) {
  try {
    return ctx.get?.(key);
  } catch {
    return void 0;
  }
}
function failure(code, message, hint) {
  return { ok: false, error: { code, message, ...hint === void 0 ? {} : { hint } } };
}
function badRequest3(message) {
  return failure("gateway/bad-request", message);
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
function errorCode(error) {
  const code = error?.code;
  return typeof code === "string" && code !== "" ? code : "device/failed";
}
function failureFromError(error) {
  return failure(errorCode(error), errorMessage(error));
}
function warningOf(label, error) {
  return `${label}: ${errorMessage(error)}`;
}
var DISCOVER_TIMEOUT_MS = 3e3;
function callerOf(exec) {
  const agent = exec?.agent;
  const id = agent?.session?.id;
  return typeof id === "string" && id !== "" ? id : "agent";
}
var AUDIT_MAX_BYTES = 2 * 1048576;
function auditPathOf(config, deps) {
  return deps.auditPath ?? join3(dirname5(config.pairingsPath), "connections", "exec-audit.jsonl");
}
function appendAudit(config, deps, entry) {
  const line = `${JSON.stringify({
    at: (deps.now ?? Date.now)(),
    kind: "admin",
    caller: entry.caller,
    alias: entry.alias,
    action: entry.action,
    outcome: entry.outcome,
    ...entry.reason === void 0 ? {} : { reason: entry.reason },
    ...entry.userConfirmed === void 0 ? {} : { userConfirmed: entry.userConfirmed }
  })}
`;
  try {
    const path = auditPathOf(config, deps);
    mkdirSync3(dirname5(path), { recursive: true, mode: 448 });
    try {
      const size = statSync(path).size;
      if (size > 0 && size + Buffer.byteLength(line, "utf8") > AUDIT_MAX_BYTES) renameSync(path, `${path}.1`);
    } catch {
    }
    appendFileSync2(path, line, { encoding: "utf8", mode: 384 });
  } catch {
  }
}
function confirmationRequired(tool, summary, detail) {
  return {
    ok: false,
    status: "confirmation_required",
    confirmationRequired: true,
    summary,
    nextSteps: [
      `Ask your user to confirm: ${summary}`,
      `Then call ${tool} again with userConfirmed: true.`
    ],
    error: {
      code: "device/confirmation-required",
      message: `This action needs the user's explicit yes. ${summary}`
    },
    ...detail
  };
}
function projectSharedModelInfo(model) {
  return {
    id: model.id,
    name: model.name,
    ...model.contextWindow === void 0 ? {} : { contextWindow: model.contextWindow },
    ...model.maxOutputTokens === void 0 ? {} : { maxOutputTokens: model.maxOutputTokens },
    ...model.reasoning === void 0 ? {} : { reasoning: model.reasoning },
    ...model.images === void 0 ? {} : { images: model.images },
    ...model.tools === void 0 ? {} : { tools: model.tools },
    ...model.reasoningEfforts === void 0 ? {} : {
      reasoningEfforts: model.reasoningEfforts.map((effort) => ({ id: effort.id, name: effort.name }))
    },
    ...model.defaultReasoningEffort === void 0 ? {} : { defaultReasoningEffort: model.defaultReasoningEffort }
  };
}
function projectPair(pair, providerSharing) {
  return {
    deviceId: pair.deviceId,
    name: pair.name,
    alias: pair.alias,
    online: pair.online === true,
    ...pair.peerRelease === void 0 ? {} : { version: pair.peerRelease },
    ...pair.exposure === void 0 ? {} : { exposure: pair.exposure },
    ...pair.execMode === void 0 ? {} : { execMode: pair.execMode },
    ...pair.compat === void 0 ? {} : { compat: pair.compat },
    ...pair.lastSeen === void 0 ? {} : { lastSeen: pair.lastSeen },
    ...pair.lastError === void 0 ? {} : { lastError: pair.lastError },
    ...pair.remoteOff === true ? { remoteOff: true } : {},
    ...pair.stick === true ? { stick: true } : {},
    execModeDirection: "inbound",
    ...providerSharing === void 0 ? {} : { providerSharing }
  };
}
function projectProviderSharing(sync) {
  return {
    providers: sync?.modes.providers ?? "off",
    providerKeys: sync?.withKeys === true,
    grants: sync?.withGrants === true,
    ...sync?.effective.providers === void 0 ? {} : { effectiveProviders: sync.effective.providers },
    ...sync?.effective["provider-keys"] === void 0 ? {} : { effectiveProviderKeys: sync.effective["provider-keys"] }
  };
}
function projectSharing(status) {
  return {
    passwordSet: status.passwordSet,
    passwordDamaged: status.passwordDamaged,
    configDamaged: status.configDamaged,
    defaultSelector: status.defaultSelector,
    sharedModels: status.sharedModels.map((model) => ({ provider: model.provider, model: model.model })),
    resolvedModels: status.resolvedModels.map(projectSharedModelInfo),
    lockedSticks: status.lockedSticks.map((stick) => ({ stickId: stick.stickId, tries: stick.tries, locked: stick.locked })),
    leases: status.leases.map((lease) => ({
      leaseId: lease.leaseId,
      stickId: lease.stickId,
      machineId: lease.machineId,
      grantId: lease.grantId,
      runId: lease.runId,
      models: [...lease.models],
      taskRunning: lease.taskRunning,
      linkLost: lease.linkLost
    }))
  };
}
function projectGrant(grant, stickName, pc, target) {
  return {
    grantId: grant.grantId,
    stickId: grant.stickId,
    stickName,
    ...pc?.pcName === void 0 ? {} : { pcName: pc.pcName },
    ...pc?.system === void 0 ? {} : { system: pc.system },
    ...pc?.user === void 0 ? {} : { user: pc.user },
    machineId: grant.machineId,
    online: target?.online === true,
    targetName: target?.name ?? stickName,
    expiresAt: grant.expiresAt,
    models: [...grant.models],
    devices: [...grant.devices]
  };
}
function projectPermission(permission, grant, pc, stickName) {
  return {
    id: permission.id,
    grantId: permission.grantId,
    stickId: permission.stickId,
    ...stickName === void 0 ? {} : { stickName },
    ...pc?.pcName === void 0 ? {} : { pcName: pc.pcName },
    provider: permission.provider,
    model: permission.model,
    ...permission.dailyTokenLimit === void 0 ? {} : { dailyTokenLimit: permission.dailyTokenLimit },
    createdAt: permission.createdAt
  };
}
function dedupeModels(models) {
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const model of models) {
    const key = `${model.provider}\0${model.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ provider: model.provider, model: model.model });
  }
  return out;
}
function sameSelector(a, b) {
  if (a.kind !== b.kind) return false;
  if (a.kind === "none") return true;
  if (a.kind === "family" && b.kind === "family") return a.family === b.family;
  if (a.kind === "model" && b.kind === "model") return a.provider === b.provider && a.model === b.model;
  return false;
}
function describeSelector(selector) {
  if (selector.kind === "none") return "none";
  if (selector.kind === "family") return `family ${selector.family}`;
  return `${selector.provider}/${selector.model}`;
}
function parseSelector(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
  const record2 = value;
  if (record2.kind === "none") return { kind: "none" };
  if (record2.kind === "family") {
    const family = textField2(record2.family);
    return family === void 0 ? void 0 : { kind: "family", family };
  }
  if (record2.kind === "model") {
    const provider = textField2(record2.provider);
    const model = textField2(record2.model);
    return provider === void 0 || model === void 0 ? void 0 : { kind: "model", provider, model };
  }
  return void 0;
}
function parseModelRefs(value) {
  if (!Array.isArray(value)) return void 0;
  const out = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return void 0;
    const record2 = entry;
    const provider = textField2(record2.provider);
    const model = textField2(record2.model);
    if (provider === void 0 || model === void 0) return void 0;
    out.push({ provider, model });
  }
  return out;
}
var MODE_RANK = { off: 0, ask: 1, allow: 2 };
function isMode(value) {
  return value === "allow" || value === "ask" || value === "off";
}
async function withTimeout(promise, ms) {
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timed out after ${String(ms)}ms`));
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}
async function stickModeOf(config, deps, target) {
  if (!target.online) return void 0;
  try {
    const pairing = stickPairingOf(target);
    const client = buildPeerClient(pairing, {
      pairingsPath: config.pairingsPath,
      device: config.device ?? pairing.peer,
      ...config.maxReconnects === void 0 ? {} : { maxReconnects: config.maxReconnects },
      ...deps.fetch === void 0 ? {} : { fetch: deps.fetch },
      ...deps.webSocket === void 0 ? {} : { webSocket: deps.webSocket }
    });
    const handshake = await withTimeout(client.callNamespace("peer.exec", "handshake", {}), 1500);
    return isMode(handshake.mode) ? handshake.mode : void 0;
  } catch {
    return void 0;
  }
}
function registerTool2(ctx, definition) {
  const schema = definition.output.schema;
  const execute = definition.execute;
  ctx.tools.register({
    ...definition,
    async execute(args, exec) {
      return conformToSchema(schema, await execute(args, exec));
    }
  });
}
function registerDeviceTools(ctx, config, deps = {}) {
  const connections = () => serviceOf2(ctx, "connectionsService");
  const connectionsSync = () => serviceOf2(ctx, "connections");
  const stickOwner = () => serviceOf2(ctx, "stickAccess")?.owner;
  const llmShared = () => serviceOf2(ctx, "llmShared");
  registerTool2(ctx, {
    name: "device_list",
    description: [
      "List every device this host knows: paired devices (online state, version, exposure, the inbound",
      "Allow/Ask/Off exec mode that device may use on THIS host, and provider sharing via connections sync),",
      "own devices discovered on the tailnet, USB sticks (online state, target name, the outbound mode this",
      "host may use on the stick, shared models), and approved computers (grant, PC name, online state,",
      "shared models). Also returns the sharing summary (whether a sharing password is set, the default",
      "selector, shared models, locked sticks and active leases) and warnings for any service that could",
      "not be read. Read-only; never returns a password, key or signature."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        includeStickMode: { type: "boolean", description: "Read each online stick's own exec mode through its handshake (default true)." }
      }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          paired: { type: "array", items: PAIR_SCHEMA },
          discovered: { type: "array", items: DISCOVERED_SCHEMA },
          discoveredAvailable: { type: "boolean" },
          sticks: { type: "array", items: STICK_SCHEMA },
          approvedComputers: { type: "array", items: GRANT_SCHEMA },
          sharing: SHARING_STATUS_SCHEMA,
          warnings: { type: "array", items: { type: "string" } },
          error: ERROR_SCHEMA2
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (!result.ok) return [{ type: "text", text: `${result.error?.code ?? "error"}: ${result.error?.message ?? ""}` }];
        const lines = [];
        for (const pair of result.paired ?? []) {
          const sharing = pair.providerSharing;
          lines.push(`paired ${String(pair.name)} (${String(pair.deviceId)}) ${pair.online === true ? "online" : "offline"}${pair.version === void 0 ? "" : ` v${String(pair.version)}`}${pair.execMode === void 0 ? "" : ` inbound mode=${String(pair.execMode)} (what ${String(pair.name)} may do here)`}${pair.exposure === void 0 ? "" : ` exposure=${String(pair.exposure)}`}${sharing === void 0 ? "" : ` providers=${String(sharing.providers)} keys=${sharing.providerKeys === true ? "on" : "off"}`}`);
        }
        for (const device of result.discovered ?? []) {
          lines.push(`discovered ${String(device.name)} at ${String(device.endpoint)}${device.fingerprint === void 0 ? "" : ` fingerprint=${String(device.fingerprint)}`}`);
        }
        for (const stick of result.sticks ?? []) {
          lines.push(`stick ${String(stick.name)} (${String(stick.deviceId)}) ${stick.online === true ? "online" : "offline"}${stick.mode === void 0 ? "" : ` outbound mode=${String(stick.mode)} (what this host may do there)`}${Array.isArray(stick.sharedModels) && stick.sharedModels.length > 0 ? ` shared=${stick.sharedModels.map((model) => `${String(model.provider)}/${String(model.model)}`).join(",")}` : ""}`);
        }
        for (const grant of result.approvedComputers ?? []) {
          lines.push(`approved ${String(grant.pcName ?? grant.grantId)} on ${String(grant.stickName)} ${grant.online === true ? "online" : "offline"} target=${String(grant.targetName)}`);
        }
        if (result.sharing !== void 0) {
          lines.push(`sharing password=${result.sharing.passwordSet === true ? "set" : "not set"} default=${describeSelector(result.sharing.defaultSelector)} models=${Array.isArray(result.sharing.sharedModels) ? result.sharing.sharedModels.length : 0}`);
        }
        for (const warning of result.warnings ?? []) lines.push(`warning: ${warning}`);
        return [{ type: "text", text: lines.length === 0 ? "no devices" : lines.join("\n") }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow3(args);
      const includeStickMode = request.includeStickMode !== false;
      const conn = connections();
      const sync = connectionsSync();
      const owner = stickOwner();
      const shared = llmShared();
      const warnings = [];
      let permissions = [];
      if (shared !== void 0) {
        try {
          permissions = shared.listPermissions();
        } catch (error) {
          warnings.push(warningOf("shared model permissions", error));
        }
      }
      let sharing;
      if (shared !== void 0) {
        try {
          sharing = await shared.sharingStatus();
        } catch (error) {
          warnings.push(warningOf("sharing status", error));
        }
      }
      let syncStatus;
      if (sync !== void 0) {
        try {
          syncStatus = sync.syncStatus();
        } catch (error) {
          warnings.push(warningOf("connections sync", error));
        }
      }
      let grants = [];
      if (owner !== void 0) {
        try {
          grants = owner.listGrants();
        } catch (error) {
          warnings.push(warningOf("stick grants", error));
        }
      }
      let targets = [];
      if (owner !== void 0) {
        try {
          targets = owner.listCallTargets();
        } catch (error) {
          warnings.push(warningOf("stick targets", error));
        }
      }
      let sticksList = [];
      if (owner !== void 0) {
        try {
          sticksList = owner.listSticks();
        } catch (error) {
          warnings.push(warningOf("sticks", error));
        }
      }
      const targetByStick = new Map(targets.map((target) => [target.deviceId, target]));
      const sharedByGrant = /* @__PURE__ */ new Map();
      for (const permission of permissions) {
        const list = sharedByGrant.get(permission.grantId) ?? [];
        list.push({ provider: permission.provider, model: permission.model });
        sharedByGrant.set(permission.grantId, list);
      }
      let pairs = [];
      if (conn !== void 0) {
        try {
          pairs = conn.list().pairs;
        } catch (error) {
          warnings.push(warningOf("paired devices", error));
        }
      }
      const syncByDevice = new Map((syncStatus?.pairs ?? []).map((pair) => [pair.deviceId, pair]));
      const paired = pairs.map((pair) => projectPair(
        pair,
        syncStatus === void 0 ? void 0 : projectProviderSharing(syncByDevice.get(pair.deviceId))
      ));
      let discovered;
      if (conn !== void 0) {
        try {
          discovered = await withTimeout(conn.discover(), deps.discoverTimeoutMs ?? DISCOVER_TIMEOUT_MS);
        } catch (error) {
          warnings.push(warningOf("tailnet discovery", error));
        }
      }
      const sticks = await Promise.all(sticksList.map(async (stick) => {
        const target = targetByStick.get(stick.deviceId);
        const stickGrants = grants.filter((grant) => grant.stickId === stick.deviceId);
        const sharedModels = dedupeModels(stickGrants.flatMap((grant) => sharedByGrant.get(grant.grantId) ?? []));
        const mode = includeStickMode && target !== void 0 ? await stickModeOf(config, deps, target) : void 0;
        return {
          deviceId: stick.deviceId,
          name: stick.name,
          fingerprint: stick.fingerprint,
          addedAt: stick.addedAt,
          online: target?.online === true,
          ...target === void 0 ? {} : { targetName: target.name },
          ...mode === void 0 ? {} : { mode, modeDirection: "outbound" },
          sharedModels,
          grants: stickGrants.map((grant) => projectGrant(grant, stick.name, owner?.grantPc(grant.grantId), target))
        };
      }));
      const approvedComputers = grants.map((grant) => {
        const stick = sticksList.find((entry) => entry.deviceId === grant.stickId);
        const target = targetByStick.get(grant.stickId);
        return {
          ...projectGrant(grant, stick?.name ?? grant.stickId, owner?.grantPc(grant.grantId), target),
          sharedModels: dedupeModels(sharedByGrant.get(grant.grantId) ?? [])
        };
      });
      return {
        ok: true,
        paired,
        discovered: discovered?.devices ?? [],
        discoveredAvailable: discovered?.available === true,
        sticks,
        approvedComputers,
        ...sharing === void 0 ? {} : { sharing: projectSharing(sharing) },
        warnings
      };
    }
  });
  registerTool2(ctx, {
    name: "device_pending",
    description: [
      "List every approval waiting for the user: USB stick access requests (stick name, computer name,",
      "system, user, and the short code to compare) and device pairing requests (device name and",
      "fingerprint). Read-only. Use device_approve or device_refuse with the returned ids. A service",
      "that could not be read is named in warnings instead of looking like an empty list."
    ].join(" "),
    parameters: { type: "object", properties: {} },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          pending: { type: "array", items: PENDING_SCHEMA },
          warnings: { type: "array", items: { type: "string" } },
          error: ERROR_SCHEMA2
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (!result.ok) return [{ type: "text", text: `${result.error?.code ?? "error"}: ${result.error?.message ?? ""}` }];
        const pending = result.pending ?? [];
        const lines = pending.length === 0 ? ["no pending approvals"] : pending.map((entry) => `\u2022 ${String(entry.summary)}`);
        for (const warning of result.warnings ?? []) lines.push(`warning: ${warning}`);
        return [{ type: "text", text: lines.join("\n") }];
      }
    },
    isConcurrencySafe: () => true,
    async execute() {
      const owner = stickOwner();
      const conn = connections();
      const warnings = [];
      let stickPendingList = [];
      if (owner !== void 0) {
        try {
          stickPendingList = owner.listPending();
        } catch (error) {
          warnings.push(warningOf("stick pending requests", error));
        }
      }
      let pairPendingList = [];
      if (conn !== void 0) {
        try {
          pairPendingList = conn.pending();
        } catch (error) {
          warnings.push(warningOf("pairing requests", error));
        }
      }
      const stickPending = stickPendingList.map((entry) => ({
        kind: "stick",
        stickId: entry.stickId,
        stickName: entry.stickName,
        pcName: entry.pcName,
        system: entry.system,
        user: entry.user,
        machineId: entry.machineId,
        ...entry.machineIdError === void 0 ? {} : { machineIdError: entry.machineIdError },
        softwareVersion: entry.softwareVersion,
        code: entry.code,
        linkId: entry.linkId,
        requestedAt: entry.requestedAt,
        summary: `USB stick ${entry.stickName} asks to approve computer ${entry.pcName} (${entry.system}, user ${entry.user}); compare code ${entry.code}`
      }));
      const pairPending = pairPendingList.map((entry) => ({
        kind: "pair",
        requestId: entry.requestId,
        deviceId: entry.deviceId,
        deviceName: entry.deviceName,
        fingerprint: entry.fingerprint,
        ...entry.remoteAlias === void 0 ? {} : { remoteAlias: entry.remoteAlias },
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
        summary: `Device ${entry.deviceName} asks to pair; compare fingerprint ${entry.fingerprint}`
      }));
      return { ok: true, pending: [...stickPending, ...pairPending], warnings };
    }
  });
  registerTool2(ctx, {
    name: "device_approve",
    description: [
      "Approve one pending request: a USB stick access request (stickId + linkId, showing the short code",
      "to compare), a device pairing request (requestId, showing the fingerprint), or a discovered own",
      "device on the tailnet (endpoint, showing the discovered name and fingerprint). Requires",
      "userConfirmed: true; without it the call changes nothing and returns what would happen plus the",
      "code/fingerprint to compare, so the agent must ask its user first. For a tailnet device pass the",
      "fingerprint from the confirmation; approval is refused if discovery now reports a different one.",
      "This is an instruction-level safeguard, not proof that the user answered. Audited."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["stick", "pair", "tailnet"], description: "Request kind; inferred from the ids when omitted." },
        stickId: { type: "string", description: "Stick device id from device_pending." },
        linkId: { type: "string", description: "Pending link id from device_pending." },
        expiresAt: { type: "number", description: "Optional grant expiry (epoch ms)." },
        requestId: { type: "string", description: "Pending pairing request id from device_pending." },
        endpoint: { type: "string", description: "Discovered device endpoint from device_list." },
        name: { type: "string", description: "Optional name for a discovered device." },
        fingerprint: { type: "string", description: "For a tailnet device: the fingerprint shown in the confirmation." },
        userConfirmed: { type: "boolean", description: "Must be true after the user explicitly said yes." }
      }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          status: { type: "string" },
          confirmationRequired: { type: "boolean" },
          approved: { type: "boolean" },
          kind: { type: "string" },
          device: { type: "string" },
          code: { type: "string" },
          fingerprint: { type: "string" },
          stickId: { type: "string" },
          linkId: { type: "string" },
          pcName: { type: "string" },
          stickName: { type: "string" },
          requestId: { type: "string" },
          endpoint: { type: "string" },
          summary: { type: "string" },
          note: { type: "string" },
          nextSteps: { type: "array", items: { type: "string" } },
          grant: GRANT_SCHEMA,
          pair: PAIR_SCHEMA,
          error: ERROR_SCHEMA2
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (result.ok !== true) {
          const error = result.error;
          const steps = Array.isArray(result.nextSteps) ? result.nextSteps : [];
          return [{ type: "text", text: `${error?.code ?? "error"}: ${error?.message ?? ""}${steps.length === 0 ? "" : `
${steps.join("\n")}`}` }];
        }
        return [{ type: "text", text: `approved ${String(result.kind ?? "")} ${String(result.device ?? "")}${result.note === void 0 ? "" : ` \u2014 ${String(result.note)}`}` }];
      }
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const request = narrow3(args);
      const confirmed = request.userConfirmed === true;
      const caller = callerOf(exec);
      const owner = stickOwner();
      const conn = connections();
      const kind = textField2(request.kind) ?? (textField2(request.requestId) !== void 0 ? "pair" : textField2(request.endpoint) !== void 0 ? "tailnet" : "stick");
      if (kind === "stick") {
        const stickId = textField2(request.stickId);
        const linkId = textField2(request.linkId);
        if (stickId === void 0 || linkId === void 0) return badRequest3("device_approve for a stick needs stickId and linkId");
        if (owner === void 0) return failure("device/unavailable", "the stick access service is not mounted");
        let pending;
        try {
          pending = owner.listPending().find((entry) => entry.stickId === stickId && entry.linkId === linkId);
        } catch (error) {
          return failureFromError(error);
        }
        if (pending === void 0) return failure("device/not-found", `no pending stick request ${stickId}/${linkId}`);
        const summary = `Approve USB stick ${pending.stickName} for computer ${pending.pcName} (${pending.system}, user ${pending.user}); compare code ${pending.code}`;
        if (!confirmed) {
          return confirmationRequired("device_approve", summary, {
            kind: "stick",
            stickId,
            linkId,
            code: pending.code,
            pcName: pending.pcName,
            stickName: pending.stickName
          });
        }
        const expiresAt = numberField2(request.expiresAt);
        try {
          const grant = await owner.approve(stickId, { linkId, ...expiresAt === void 0 ? {} : { expiresAt } });
          appendAudit(config, deps, { caller, alias: pending.stickName, action: "device-approve:stick", outcome: "ok", reason: summary, userConfirmed: true });
          const target = owner.listCallTargets().find((entry) => entry.deviceId === stickId);
          return {
            ok: true,
            approved: true,
            kind: "stick",
            device: pending.stickName,
            code: pending.code,
            stickId,
            linkId,
            pcName: pending.pcName,
            stickName: pending.stickName,
            summary,
            grant: projectGrant(grant, pending.stickName, owner.grantPc(grant.grantId), target)
          };
        } catch (error) {
          appendAudit(config, deps, { caller, alias: pending.stickName, action: "device-approve:stick", outcome: "failed", reason: errorMessage(error), userConfirmed: true });
          return failureFromError(error);
        }
      }
      if (kind === "pair") {
        const requestId = textField2(request.requestId);
        if (requestId === void 0) return badRequest3("device_approve for a pair needs requestId");
        if (conn === void 0) return failure("device/unavailable", "the connections service is not mounted");
        let pending;
        try {
          pending = conn.pending().find((entry) => entry.requestId === requestId);
        } catch (error) {
          return failureFromError(error);
        }
        if (pending === void 0) return failure("device/not-found", `no pending pairing request ${requestId}`);
        const summary = `Approve pairing with ${pending.deviceName} (fingerprint ${pending.fingerprint})`;
        if (!confirmed) {
          return confirmationRequired("device_approve", summary, {
            kind: "pair",
            requestId,
            device: pending.deviceName,
            fingerprint: pending.fingerprint
          });
        }
        try {
          const result = await conn.accept({ requestId });
          appendAudit(config, deps, { caller, alias: pending.deviceName, action: "device-approve:pair", outcome: "ok", reason: summary, userConfirmed: true });
          return {
            ok: true,
            approved: true,
            kind: "pair",
            device: pending.deviceName,
            fingerprint: pending.fingerprint,
            requestId,
            summary,
            ...result.pair === void 0 ? {} : { pair: projectPair(result.pair) }
          };
        } catch (error) {
          appendAudit(config, deps, { caller, alias: pending.deviceName, action: "device-approve:pair", outcome: "failed", reason: errorMessage(error), userConfirmed: true });
          return failureFromError(error);
        }
      }
      if (kind === "tailnet") {
        const endpoint = textField2(request.endpoint);
        if (endpoint === void 0) return badRequest3("device_approve for a tailnet device needs endpoint");
        if (conn === void 0) return failure("device/unavailable", "the connections service is not mounted");
        let discovered;
        try {
          const discovery = await withTimeout(conn.discover(), deps.discoverTimeoutMs ?? DISCOVER_TIMEOUT_MS);
          discovered = discovery.devices.find((device) => device.endpoint === endpoint);
        } catch (error) {
          return failureFromError(error);
        }
        if (discovered === void 0) return failure("device/not-found", `no discovered tailnet device at ${endpoint}; run device_list again`);
        const shownName = discovered.name;
        const shownFingerprint = discovered.fingerprint;
        const summary = `Approve discovered device ${shownName} at ${endpoint}${shownFingerprint === void 0 ? "" : ` (fingerprint ${shownFingerprint})`} on your tailnet`;
        if (!confirmed) {
          return confirmationRequired("device_approve", summary, {
            kind: "tailnet",
            endpoint,
            device: shownName,
            ...shownFingerprint === void 0 ? {} : { fingerprint: shownFingerprint }
          });
        }
        const expectedFingerprint = textField2(request.fingerprint);
        if (expectedFingerprint === void 0) {
          return badRequest3("tailnet approval needs the fingerprint from the confirmation so the user can compare it");
        }
        if (shownFingerprint === void 0 || expectedFingerprint !== shownFingerprint) {
          return failure("peer/conflict", "the discovered device fingerprint changed since it was shown; run device_list and confirm again");
        }
        const requestedName = textField2(request.name);
        if (requestedName !== void 0 && requestedName !== shownName) {
          return failure("peer/conflict", "the discovered device name changed since it was shown; run device_list and confirm again");
        }
        try {
          const result = await conn.approveTailnet({ endpoint, name: shownName });
          appendAudit(config, deps, { caller, alias: result.hostName ?? shownName, action: "device-approve:tailnet", outcome: result.status, reason: summary, userConfirmed: true });
          return {
            ok: true,
            approved: result.status === "accepted",
            status: result.status,
            kind: "tailnet",
            device: result.hostName ?? shownName,
            endpoint,
            summary,
            fingerprint: result.fingerprint ?? shownFingerprint,
            ...result.pair === void 0 ? {} : { pair: projectPair(result.pair) },
            ...result.status === "pending" ? { note: "the other device must also approve this pairing request" } : {}
          };
        } catch (error) {
          appendAudit(config, deps, { caller, alias: shownName, action: "device-approve:tailnet", outcome: "failed", reason: errorMessage(error), userConfirmed: true });
          return failureFromError(error);
        }
      }
      return badRequest3("device_approve kind must be stick, pair, or tailnet");
    }
  });
  registerTool2(ctx, {
    name: "device_refuse",
    description: [
      "Refuse one pending request: a USB stick access request (stickId + linkId) or a device pairing",
      "request (requestId). Refusing grants nothing, so it does not need userConfirmed. Audited."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["stick", "pair"], description: "Request kind; inferred from the ids when omitted." },
        stickId: { type: "string", description: "Stick device id from device_pending." },
        linkId: { type: "string", description: "Pending link id from device_pending." },
        requestId: { type: "string", description: "Pending pairing request id from device_pending." }
      }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          refused: { type: "boolean" },
          kind: { type: "string" },
          device: { type: "string" },
          stickId: { type: "string" },
          linkId: { type: "string" },
          requestId: { type: "string" },
          summary: { type: "string" },
          error: ERROR_SCHEMA2
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (result.ok !== true) {
          const error = result.error;
          return [{ type: "text", text: `${error?.code ?? "error"}: ${error?.message ?? ""}` }];
        }
        return [{ type: "text", text: `refused ${String(result.kind ?? "")} ${String(result.device ?? "")}` }];
      }
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const request = narrow3(args);
      const caller = callerOf(exec);
      const owner = stickOwner();
      const conn = connections();
      const kind = textField2(request.kind) ?? (textField2(request.requestId) !== void 0 ? "pair" : "stick");
      if (kind === "stick") {
        const stickId = textField2(request.stickId);
        const linkId = textField2(request.linkId);
        if (stickId === void 0 || linkId === void 0) return badRequest3("device_refuse for a stick needs stickId and linkId");
        if (owner === void 0) return failure("device/unavailable", "the stick access service is not mounted");
        let pending;
        try {
          pending = owner.listPending().find((entry) => entry.stickId === stickId && entry.linkId === linkId);
        } catch (error) {
          return failureFromError(error);
        }
        if (pending === void 0) return failure("device/not-found", `no pending stick request ${stickId}/${linkId}`);
        const summary = `Refused USB stick ${pending.stickName} request from computer ${pending.pcName}`;
        try {
          await owner.refuse(stickId, { linkId });
          appendAudit(config, deps, { caller, alias: pending.stickName, action: "device-refuse:stick", outcome: "ok", reason: summary });
          return { ok: true, refused: true, kind: "stick", device: pending.stickName, stickId, linkId, summary };
        } catch (error) {
          appendAudit(config, deps, { caller, alias: pending.stickName, action: "device-refuse:stick", outcome: "failed", reason: errorMessage(error) });
          return failureFromError(error);
        }
      }
      if (kind === "pair") {
        const requestId = textField2(request.requestId);
        if (requestId === void 0) return badRequest3("device_refuse for a pair needs requestId");
        if (conn === void 0) return failure("device/unavailable", "the connections service is not mounted");
        let pending;
        try {
          pending = conn.pending().find((entry) => entry.requestId === requestId);
        } catch (error) {
          return failureFromError(error);
        }
        if (pending === void 0) return failure("device/not-found", `no pending pairing request ${requestId}`);
        const summary = `Refused pairing request from ${pending.deviceName}`;
        try {
          await conn.deny({ requestId });
          appendAudit(config, deps, { caller, alias: pending.deviceName, action: "device-refuse:pair", outcome: "ok", reason: summary });
          return { ok: true, refused: true, kind: "pair", device: pending.deviceName, requestId, summary };
        } catch (error) {
          appendAudit(config, deps, { caller, alias: pending.deviceName, action: "device-refuse:pair", outcome: "failed", reason: errorMessage(error) });
          return failureFromError(error);
        }
      }
      return badRequest3("device_refuse kind must be stick or pair");
    }
  });
  registerTool2(ctx, {
    name: "device_revoke",
    description: [
      "Revoke access: remove one approved computer from a stick (grantId), remove one paired device",
      "(deviceId), or block a USB stick and remove it from the relay (stickId). Requires userConfirmed:",
      "true; without it the call changes nothing and returns what would happen so the agent must ask its",
      "user first. This is an instruction-level safeguard, not proof that the user answered. Audited."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        grantId: { type: "string", description: "Approved computer grant id from device_list." },
        deviceId: { type: "string", description: "Paired device id from device_list." },
        stickId: { type: "string", description: "Stick device id to block." },
        userConfirmed: { type: "boolean", description: "Must be true after the user explicitly said yes." }
      }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          status: { type: "string" },
          confirmationRequired: { type: "boolean" },
          revoked: { type: "boolean" },
          kind: { type: "string" },
          device: { type: "string" },
          grantId: { type: "string" },
          deviceId: { type: "string" },
          stickId: { type: "string" },
          summary: { type: "string" },
          nextSteps: { type: "array", items: { type: "string" } },
          error: ERROR_SCHEMA2
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (result.ok !== true) {
          const error = result.error;
          const steps = Array.isArray(result.nextSteps) ? result.nextSteps : [];
          return [{ type: "text", text: `${error?.code ?? "error"}: ${error?.message ?? ""}${steps.length === 0 ? "" : `
${steps.join("\n")}`}` }];
        }
        return [{ type: "text", text: `revoked ${String(result.kind ?? "")} ${String(result.device ?? "")}` }];
      }
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const request = narrow3(args);
      const confirmed = request.userConfirmed === true;
      const caller = callerOf(exec);
      const owner = stickOwner();
      const conn = connections();
      const grantId = textField2(request.grantId);
      const deviceId = textField2(request.deviceId);
      const stickId = textField2(request.stickId);
      if (grantId !== void 0) {
        if (owner === void 0) return failure("device/unavailable", "the stick access service is not mounted");
        let grant;
        let stick;
        try {
          const found = owner.listGrants().find((entry) => entry.grantId === grantId);
          grant = found;
          if (found !== void 0) stick = owner.listSticks().find((entry) => entry.deviceId === found.stickId);
        } catch (error) {
          return failureFromError(error);
        }
        if (grant === void 0) return failure("device/not-found", `no approved computer grant ${grantId}`);
        const resolvedGrant = grant;
        const pc = owner.grantPc(grantId);
        const summary = `Revoke approved computer ${pc?.pcName ?? grantId} on stick ${stick?.name ?? resolvedGrant.stickId}`;
        if (!confirmed) return confirmationRequired("device_revoke", summary, { kind: "grant", grantId, device: stick?.name ?? grant.stickId });
        try {
          const revoked = await owner.revoke(grantId);
          appendAudit(config, deps, { caller, alias: stick?.name ?? grant.stickId, action: "device-revoke:grant", outcome: revoked ? "ok" : "not-found", reason: summary, userConfirmed: true });
          return { ok: true, revoked, kind: "grant", device: stick?.name ?? grant.stickId, grantId, summary };
        } catch (error) {
          appendAudit(config, deps, { caller, alias: stick?.name ?? grant.stickId, action: "device-revoke:grant", outcome: "failed", reason: errorMessage(error), userConfirmed: true });
          return failureFromError(error);
        }
      }
      if (deviceId !== void 0) {
        if (conn === void 0) return failure("device/unavailable", "the connections service is not mounted");
        let pair;
        try {
          pair = conn.list().pairs.find((entry) => entry.deviceId === deviceId);
        } catch (error) {
          return failureFromError(error);
        }
        if (pair === void 0) return failure("device/not-found", `no paired device ${deviceId}`);
        const summary = `Remove paired device ${pair.name} (${pair.deviceId})`;
        if (!confirmed) return confirmationRequired("device_revoke", summary, { kind: "pair", deviceId, device: pair.name });
        try {
          const result = await conn.remove({ deviceId });
          appendAudit(config, deps, { caller, alias: pair.name, action: "device-revoke:pair", outcome: result.removed ? "ok" : "not-found", reason: summary, userConfirmed: true });
          return { ok: true, revoked: result.removed, kind: "pair", device: pair.name, deviceId, summary };
        } catch (error) {
          appendAudit(config, deps, { caller, alias: pair.name, action: "device-revoke:pair", outcome: "failed", reason: errorMessage(error), userConfirmed: true });
          return failureFromError(error);
        }
      }
      if (stickId !== void 0) {
        if (owner === void 0) return failure("device/unavailable", "the stick access service is not mounted");
        let stick;
        try {
          stick = owner.listSticks().find((entry) => entry.deviceId === stickId);
        } catch (error) {
          return failureFromError(error);
        }
        if (stick === void 0) return failure("device/not-found", `no stick ${stickId}`);
        const summary = `Block USB stick ${stick.name} and remove it from the relay`;
        if (!confirmed) return confirmationRequired("device_revoke", summary, { kind: "stick", stickId, device: stick.name });
        try {
          await owner.blockStick(stickId);
          appendAudit(config, deps, { caller, alias: stick.name, action: "device-revoke:stick", outcome: "ok", reason: summary, userConfirmed: true });
          return { ok: true, revoked: true, kind: "stick", device: stick.name, stickId, summary };
        } catch (error) {
          appendAudit(config, deps, { caller, alias: stick.name, action: "device-revoke:stick", outcome: "failed", reason: errorMessage(error), userConfirmed: true });
          return failureFromError(error);
        }
      }
      return badRequest3("device_revoke needs grantId, deviceId, or stickId");
    }
  });
  registerTool2(ctx, {
    name: "device_sharing_get",
    description: [
      "Read model sharing: whether a sharing password is set (never the password), the default shared",
      "model selector, the shared model list, resolved models, locked sticks, active leases, and every",
      "per-grant model permission with the stick and computer it belongs to. Optionally list the models",
      "this host can offer. Read-only."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        grantId: { type: "string", description: "Only permissions for this approved computer grant." },
        stickId: { type: "string", description: "Only permissions for this stick." },
        includeOfferable: { type: "boolean", description: "Also list models this host can share." }
      }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          passwordSet: { type: "boolean" },
          passwordDamaged: { type: "boolean" },
          configDamaged: { type: "boolean" },
          defaultSelector: SHARING_SELECTOR_SCHEMA,
          sharedModels: { type: "array", items: MODEL_REF_SCHEMA },
          resolvedModels: { type: "array", items: SHARED_MODEL_INFO_SCHEMA },
          lockedSticks: LOCKED_STICKS_SCHEMA,
          leases: LEASES_SCHEMA,
          permissions: { type: "array", items: PERMISSION_SCHEMA },
          pairedDevices: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                deviceId: { type: "string" },
                name: { type: "string" },
                providerSharing: PROVIDER_SHARING_SCHEMA
              },
              required: ["deviceId", "name", "providerSharing"]
            }
          },
          offerableModels: { type: "array", items: OFFERABLE_MODEL_SCHEMA },
          error: ERROR_SCHEMA2
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (result.ok !== true) {
          const error = result.error;
          return [{ type: "text", text: `${error?.code ?? "error"}: ${error?.message ?? ""}` }];
        }
        const permissions = Array.isArray(result.permissions) ? result.permissions : [];
        const lines = [
          `sharing password: ${result.passwordSet === true ? "set" : "not set"}`,
          `default: ${describeSelector(result.defaultSelector)}`,
          `shared models: ${Array.isArray(result.sharedModels) && result.sharedModels.length > 0 ? result.sharedModels.map((model) => `${String(model.provider)}/${String(model.model)}`).join(", ") : "(none)"}`,
          ...permissions.map((permission) => `permission ${String(permission.provider)}/${String(permission.model)} \u2192 ${String(permission.pcName ?? permission.grantId)} on ${String(permission.stickName ?? permission.stickId)}`)
        ];
        return [{ type: "text", text: lines.join("\n") }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow3(args);
      const shared = llmShared();
      if (shared === void 0) return failure("device/unavailable", "the shared model service is not mounted");
      const owner = stickOwner();
      const conn = connections();
      const sync = connectionsSync();
      let status;
      let allPermissions;
      try {
        status = await shared.sharingStatus();
        allPermissions = shared.listPermissions();
      } catch (error) {
        return failureFromError(error);
      }
      let grants = [];
      let sticks = [];
      if (owner !== void 0) {
        try {
          grants = owner.listGrants();
          sticks = owner.listSticks();
        } catch (error) {
          return failureFromError(error);
        }
      }
      const grantById = new Map(grants.map((grant) => [grant.grantId, grant]));
      const stickName = (stickId) => sticks.find((stick) => stick.deviceId === stickId)?.name;
      const grantIdFilter = textField2(request.grantId);
      const stickIdFilter = textField2(request.stickId);
      const permissions = allPermissions.filter((permission) => grantIdFilter === void 0 || permission.grantId === grantIdFilter).filter((permission) => stickIdFilter === void 0 || permission.stickId === stickIdFilter).map((permission) => projectPermission(
        permission,
        grantById.get(permission.grantId),
        owner?.grantPc(permission.grantId),
        stickName(permission.stickId)
      ));
      let pairedDevices = [];
      if (conn !== void 0) {
        try {
          const pairs = conn.list().pairs;
          const syncStatus = sync === void 0 ? void 0 : sync.syncStatus();
          const syncByDevice = new Map((syncStatus?.pairs ?? []).map((pair) => [pair.deviceId, pair]));
          pairedDevices = pairs.map((pair) => ({
            deviceId: pair.deviceId,
            name: pair.name,
            providerSharing: projectProviderSharing(syncByDevice.get(pair.deviceId))
          }));
        } catch (error) {
          return failureFromError(error);
        }
      }
      let offerable;
      if (request.includeOfferable === true) {
        try {
          offerable = await shared.listOfferableModels();
        } catch (error) {
          return failureFromError(error);
        }
      }
      return {
        ok: true,
        ...projectSharing(status),
        permissions,
        pairedDevices,
        ...offerable === void 0 ? {} : { offerableModels: offerable }
      };
    }
  });
  registerTool2(ctx, {
    name: "device_sharing_set",
    description: [
      "Change sharing. For USB sticks and approved computers: set-permission (grantId, provider, model,",
      "optional dailyTokenLimit), remove-permission (permissionId), remove-grant-sharing (grantId),",
      "set-models (explicit shared models; an empty list still falls back to the default selector, so it",
      "needs confirmation when that selector is not none), set-default (selector none|family|model),",
      "unlock (stickId after wrong password tries), or clear-sharing (removes every per-computer",
      "permission, clears shared models and the default selector, and ends running leases). For paired",
      "devices: set-paired-providers (deviceId, mode off|send|receive|both, optional withKeys/withGrants)",
      "uses connections sync for provider configuration and keys; no key is ever returned. Widening",
      "sharing (adding a permission or model, changing the default away from none, unlocking, enabling",
      "provider sync or keys) requires userConfirmed: true; without it the call changes nothing and",
      "returns what would happen so the agent must ask its user first. This is an instruction-level",
      "safeguard, not proof that the user answered. The sharing password can never be read, set or",
      "received here. Audited."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["set-permission", "remove-permission", "remove-grant-sharing", "set-models", "set-default", "unlock", "clear-sharing", "set-paired-providers"]
        },
        grantId: { type: "string", description: "Approved computer grant id." },
        permissionId: { type: "string", description: "Permission id from device_sharing_get." },
        provider: { type: "string", description: "Provider id for set-permission." },
        model: { type: "string", description: "Model id for set-permission." },
        dailyTokenLimit: { type: "number", description: "Optional daily token limit for set-permission." },
        models: {
          type: "array",
          description: "Shared model list for set-models.",
          items: { type: "object", additionalProperties: false, properties: { provider: { type: "string" }, model: { type: "string" } }, required: ["provider", "model"] }
        },
        selector: {
          type: "object",
          description: "Default selector for set-default.",
          additionalProperties: false,
          properties: { kind: { type: "string", enum: ["none", "family", "model"] }, family: { type: "string" }, provider: { type: "string" }, model: { type: "string" } },
          required: ["kind"]
        },
        stickId: { type: "string", description: "Stick device id for unlock." },
        deviceId: { type: "string", description: "Paired device id for set-paired-providers." },
        mode: { type: "string", enum: ["off", "send", "receive", "both"], description: "Provider sync direction for set-paired-providers." },
        withKeys: { type: "boolean", description: "Provider-key transfer toggle for set-paired-providers." },
        withGrants: { type: "boolean", description: "Standing-grant transfer toggle for set-paired-providers." },
        userConfirmed: { type: "boolean", description: "Must be true after the user explicitly said yes for widening actions." }
      },
      required: ["action"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          status: { type: "string" },
          confirmationRequired: { type: "boolean" },
          action: { type: "string" },
          applied: { type: "boolean" },
          appliedSteps: { type: "array", items: { type: "string" } },
          removed: { type: "number" },
          summary: { type: "string" },
          nextSteps: { type: "array", items: { type: "string" } },
          grantId: { type: "string" },
          permissionId: { type: "string" },
          provider: { type: "string" },
          model: { type: "string" },
          dailyTokenLimit: { type: "number" },
          models: { type: "array", items: MODEL_REF_SCHEMA },
          selector: SHARING_SELECTOR_SCHEMA,
          stickId: { type: "string" },
          deviceId: { type: "string" },
          mode: { type: "string" },
          withKeys: { type: "boolean" },
          withGrants: { type: "boolean" },
          permission: PERMISSION_SCHEMA,
          sharing: SHARING_STATUS_SCHEMA,
          providerSharing: PROVIDER_SHARING_SCHEMA,
          error: ERROR_SCHEMA2
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (result.ok !== true) {
          const error = result.error;
          const steps = Array.isArray(result.nextSteps) ? result.nextSteps : [];
          return [{ type: "text", text: `${error?.code ?? "error"}: ${error?.message ?? ""}${steps.length === 0 ? "" : `
${steps.join("\n")}`}` }];
        }
        return [{ type: "text", text: `${String(result.action ?? "")}: ${result.applied === true ? "applied" : "not applied"}${result.summary === void 0 ? "" : ` \u2014 ${String(result.summary)}`}` }];
      }
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const request = narrow3(args);
      const action = textField2(request.action);
      const confirmed = request.userConfirmed === true;
      const caller = callerOf(exec);
      const shared = llmShared();
      const owner = stickOwner();
      const conn = connections();
      const sync = connectionsSync();
      if (action === "set-paired-providers") {
        const deviceId = textField2(request.deviceId);
        const mode = textField2(request.mode);
        if (deviceId === void 0) return badRequest3("set-paired-providers needs deviceId");
        if (mode !== "off" && mode !== "send" && mode !== "receive" && mode !== "both") {
          return badRequest3("set-paired-providers mode must be off, send, receive, or both");
        }
        if (conn === void 0 || sync === void 0) return failure("device/unavailable", "the connections sync service is not mounted");
        let pair;
        let current;
        try {
          pair = conn.list().pairs.find((entry) => entry.deviceId === deviceId);
          current = sync.syncStatus().pairs.find((entry) => entry.deviceId === deviceId);
        } catch (error) {
          return failureFromError(error);
        }
        if (pair === void 0) return failure("device/not-found", `no paired device ${deviceId}`);
        const currentMode = current?.modes.providers ?? "off";
        const currentKeys = current?.withKeys === true;
        const currentGrants = current?.withGrants === true;
        const withKeys = typeof request.withKeys === "boolean" ? request.withKeys : void 0;
        const withGrants = typeof request.withGrants === "boolean" ? request.withGrants : void 0;
        const widening = mode !== "off" && mode !== currentMode || withKeys === true && !currentKeys || withGrants === true && !currentGrants;
        const keysNote = withKeys === true ? "; withKeys copies real provider keys to that device" : "";
        const summary = `Set provider sharing for ${pair.name}: providers ${currentMode} -> ${mode}${withKeys === void 0 ? "" : `, keys ${currentKeys ? "on" : "off"} -> ${withKeys ? "on" : "off"}`}${withGrants === void 0 ? "" : `, grants ${currentGrants ? "on" : "off"} -> ${withGrants ? "on" : "off"}`}${keysNote}`;
        if (widening && !confirmed) {
          return confirmationRequired("device_sharing_set", summary, {
            action,
            deviceId,
            mode,
            ...withKeys === void 0 ? {} : { withKeys },
            ...withGrants === void 0 ? {} : { withGrants }
          });
        }
        const appliedSteps = [];
        let status;
        const step = async (name2, run) => {
          status = await run();
          appliedSteps.push(name2);
        };
        try {
          if (withKeys === false) await step("keys:off", () => sync.syncSetKeys({ deviceId, enabled: false }));
          if (withGrants === false) await step("grants:off", () => sync.syncSetGrants({ deviceId, enabled: false }));
          await step(`providers:${mode}`, () => sync.syncSetMode({ deviceId, category: "providers", mode }));
          if (withKeys === true) await step("keys:on", () => sync.syncSetKeys({ deviceId, enabled: true }));
          if (withGrants === true) await step("grants:on", () => sync.syncSetGrants({ deviceId, enabled: true }));
          const updated = status?.pairs.find((entry) => entry.deviceId === deviceId);
          appendAudit(config, deps, { caller, alias: pair.name, action: "device-sharing:set-paired-providers", outcome: "ok", reason: summary, ...widening ? { userConfirmed: true } : {} });
          return {
            ok: true,
            action,
            applied: true,
            appliedSteps,
            summary,
            deviceId,
            mode,
            ...withKeys === void 0 ? {} : { withKeys },
            ...withGrants === void 0 ? {} : { withGrants },
            providerSharing: projectProviderSharing(updated)
          };
        } catch (error) {
          const currentAfter = status?.pairs.find((entry) => entry.deviceId === deviceId) ?? current;
          appendAudit(config, deps, { caller, alias: pair.name, action: "device-sharing:set-paired-providers", outcome: "failed", reason: errorMessage(error), ...widening ? { userConfirmed: true } : {} });
          return {
            ...failureFromError(error),
            appliedSteps,
            providerSharing: projectProviderSharing(currentAfter)
          };
        }
      }
      if (shared === void 0) return failure("device/unavailable", "the shared model service is not mounted");
      if (action === "set-permission") {
        const grantId = textField2(request.grantId);
        const provider = textField2(request.provider);
        const model = textField2(request.model);
        if (grantId === void 0 || provider === void 0 || model === void 0) {
          return badRequest3("set-permission needs grantId, provider, and model");
        }
        let grant;
        let stick;
        try {
          const found = owner?.listGrants().find((entry) => entry.grantId === grantId);
          grant = found;
          if (found !== void 0) stick = owner?.listSticks().find((entry) => entry.deviceId === found.stickId);
        } catch (error) {
          return failureFromError(error);
        }
        if (grant === void 0) return failure("device/not-found", `no approved computer grant ${grantId}`);
        const resolvedGrant = grant;
        const pc = owner?.grantPc(grantId);
        const summary = `Share model ${provider}/${model} with ${pc?.pcName ?? grantId} on stick ${stick?.name ?? resolvedGrant.stickId}`;
        if (!confirmed) return confirmationRequired("device_sharing_set", summary, { action, grantId, provider, model });
        const dailyTokenLimit = numberField2(request.dailyTokenLimit);
        try {
          const permission = await shared.setPermission({
            grantId,
            stickId: resolvedGrant.stickId,
            machineId: resolvedGrant.machineId,
            provider,
            model,
            ...dailyTokenLimit === void 0 ? {} : { dailyTokenLimit }
          });
          appendAudit(config, deps, { caller, alias: stick?.name ?? grant.stickId, action: "device-sharing:set-permission", outcome: "ok", reason: summary, userConfirmed: true });
          return {
            ok: true,
            action,
            applied: true,
            summary,
            permission: projectPermission(permission, resolvedGrant, pc, stick?.name)
          };
        } catch (error) {
          appendAudit(config, deps, { caller, alias: stick?.name ?? grant.stickId, action: "device-sharing:set-permission", outcome: "failed", reason: errorMessage(error), userConfirmed: true });
          return failureFromError(error);
        }
      }
      if (action === "remove-permission") {
        const permissionId = textField2(request.permissionId);
        if (permissionId === void 0) return badRequest3("remove-permission needs permissionId");
        const summary = `Remove model permission ${permissionId}`;
        try {
          const removed = await shared.removePermission(permissionId);
          appendAudit(config, deps, { caller, alias: permissionId, action: "device-sharing:remove-permission", outcome: removed ? "ok" : "not-found", reason: summary });
          return { ok: true, action, applied: removed, removed: removed ? 1 : 0, summary };
        } catch (error) {
          appendAudit(config, deps, { caller, alias: permissionId, action: "device-sharing:remove-permission", outcome: "failed", reason: errorMessage(error) });
          return failureFromError(error);
        }
      }
      if (action === "remove-grant-sharing") {
        const grantId = textField2(request.grantId);
        if (grantId === void 0) return badRequest3("remove-grant-sharing needs grantId");
        try {
          const ids = shared.listPermissions().filter((permission) => permission.grantId === grantId).map((permission) => permission.id);
          let removed = 0;
          for (const id of ids) {
            if (await shared.removePermission(id)) removed += 1;
          }
          const summary = `Remove ${String(removed)} shared model permission(s) for grant ${grantId}`;
          appendAudit(config, deps, { caller, alias: grantId, action: "device-sharing:remove-grant-sharing", outcome: "ok", reason: summary });
          return { ok: true, action, applied: removed > 0, removed, summary };
        } catch (error) {
          appendAudit(config, deps, { caller, alias: grantId, action: "device-sharing:remove-grant-sharing", outcome: "failed", reason: errorMessage(error) });
          return failureFromError(error);
        }
      }
      if (action === "set-models") {
        const models = parseModelRefs(request.models);
        if (models === void 0) return badRequest3("set-models needs a models array of {provider, model}");
        let status;
        try {
          status = await shared.sharingStatus();
        } catch (error) {
          return failureFromError(error);
        }
        const current = status.sharedModels;
        const defaultSelector = status.defaultSelector;
        const widening = models.some((model) => !current.some((entry) => entry.provider === model.provider && entry.model === model.model)) || models.length === 0 && defaultSelector.kind !== "none";
        const summary = `Set explicit shared models to ${models.length === 0 ? "(none)" : models.map((model) => `${model.provider}/${model.model}`).join(", ")}; default selector remains ${describeSelector(defaultSelector)}`;
        if (widening && !confirmed) return confirmationRequired("device_sharing_set", summary, { action, models, selector: defaultSelector });
        try {
          const next = await shared.setSharedModels(models);
          appendAudit(config, deps, { caller, alias: "sharing", action: "device-sharing:set-models", outcome: "ok", reason: summary, ...widening ? { userConfirmed: true } : {} });
          return { ok: true, action, applied: true, summary, sharing: projectSharing(next) };
        } catch (error) {
          appendAudit(config, deps, { caller, alias: "sharing", action: "device-sharing:set-models", outcome: "failed", reason: errorMessage(error), ...widening ? { userConfirmed: true } : {} });
          return failureFromError(error);
        }
      }
      if (action === "set-default") {
        const selector = parseSelector(request.selector);
        if (selector === void 0) return badRequest3("set-default needs a selector of kind none, family, or model");
        let current;
        try {
          current = (await shared.sharingStatus()).defaultSelector;
        } catch (error) {
          return failureFromError(error);
        }
        const widening = selector.kind !== "none" && !sameSelector(selector, current);
        const summary = `Set default shared model selector to ${describeSelector(selector)}`;
        if (widening && !confirmed) return confirmationRequired("device_sharing_set", summary, { action, selector });
        try {
          const status = await shared.setSharingDefault(selector);
          appendAudit(config, deps, { caller, alias: "sharing", action: "device-sharing:set-default", outcome: "ok", reason: summary, ...widening ? { userConfirmed: true } : {} });
          return { ok: true, action, applied: true, summary, sharing: projectSharing(status) };
        } catch (error) {
          appendAudit(config, deps, { caller, alias: "sharing", action: "device-sharing:set-default", outcome: "failed", reason: errorMessage(error), ...widening ? { userConfirmed: true } : {} });
          return failureFromError(error);
        }
      }
      if (action === "unlock") {
        const stickId = textField2(request.stickId);
        if (stickId === void 0) return badRequest3("unlock needs stickId");
        let stick;
        try {
          stick = owner?.listSticks().find((entry) => entry.deviceId === stickId);
        } catch (error) {
          return failureFromError(error);
        }
        const summary = `Unlock sharing for stick ${stick?.name ?? stickId} after wrong password tries`;
        if (!confirmed) return confirmationRequired("device_sharing_set", summary, { action, stickId });
        try {
          const status = await shared.unlockStickSharing(stickId);
          appendAudit(config, deps, { caller, alias: stick?.name ?? stickId, action: "device-sharing:unlock", outcome: "ok", reason: summary, userConfirmed: true });
          return { ok: true, action, applied: true, summary, sharing: projectSharing(status) };
        } catch (error) {
          appendAudit(config, deps, { caller, alias: stick?.name ?? stickId, action: "device-sharing:unlock", outcome: "failed", reason: errorMessage(error), userConfirmed: true });
          return failureFromError(error);
        }
      }
      if (action === "clear-sharing") {
        try {
          const permissions = shared.listPermissions();
          let removed = 0;
          for (const permission of permissions) {
            if (await shared.removePermission(permission.id)) removed += 1;
          }
          await shared.setSharedModels([]);
          const status = await shared.setSharingDefault({ kind: "none" });
          const summary = `Removed ${String(removed)} per-computer permission(s), cleared shared models and the default selector, and ended running leases`;
          appendAudit(config, deps, { caller, alias: "sharing", action: "device-sharing:clear-sharing", outcome: "ok", reason: summary });
          return { ok: true, action, applied: true, removed, summary, sharing: projectSharing(status) };
        } catch (error) {
          appendAudit(config, deps, { caller, alias: "sharing", action: "device-sharing:clear-sharing", outcome: "failed", reason: errorMessage(error) });
          return failureFromError(error);
        }
      }
      return badRequest3("device_sharing_set action must be set-permission, remove-permission, remove-grant-sharing, set-models, set-default, unlock, clear-sharing, or set-paired-providers");
    }
  });
  registerTool2(ctx, {
    name: "device_mode_set",
    description: [
      "Change what one paired device may do on THIS host (Allow/Ask/Off). This is the inbound policy for",
      "that device; it is not what this host may do on that device. Widening access (for example",
      "ask -> allow or off -> ask) requires userConfirmed: true; without it the call changes nothing and",
      "returns what would happen so the agent must ask its user first. When the current mode is unknown,",
      "anything except off needs confirmation. This is an instruction-level safeguard, not proof that the",
      "user answered. A USB stick's mode is the outbound policy for this host on the stick and belongs to",
      "the stick itself; it cannot be changed from here. Audited."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", description: "Paired device id, name, or alias from device_list." },
        mode: { type: "string", enum: ["allow", "ask", "off"], description: "New inbound native-execution mode for that device on this host." },
        userConfirmed: { type: "boolean", description: "Must be true after the user explicitly said yes when widening access." }
      },
      required: ["device", "mode"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          status: { type: "string" },
          confirmationRequired: { type: "boolean" },
          device: { type: "string" },
          name: { type: "string" },
          mode: { type: "string" },
          previousMode: { type: "string" },
          changed: { type: "boolean" },
          summary: { type: "string" },
          nextSteps: { type: "array", items: { type: "string" } },
          error: ERROR_SCHEMA2
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (result.ok !== true) {
          const error = result.error;
          const steps = Array.isArray(result.nextSteps) ? result.nextSteps : [];
          return [{ type: "text", text: `${error?.code ?? "error"}: ${error?.message ?? ""}${steps.length === 0 ? "" : `
${steps.join("\n")}`}` }];
        }
        return [{ type: "text", text: `${String(result.name ?? result.device ?? "")}: inbound mode ${String(result.previousMode ?? "unknown")} \u2192 ${String(result.mode ?? "")} (what that device may do here)` }];
      }
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const request = narrow3(args);
      const device = textField2(request.device);
      const mode = request.mode;
      if (device === void 0) return badRequest3("device_mode_set needs a device");
      if (!isMode(mode)) return badRequest3("mode must be allow, ask, or off");
      const confirmed = request.userConfirmed === true;
      const caller = callerOf(exec);
      const conn = connections();
      const owner = stickOwner();
      let pair;
      if (conn !== void 0) {
        try {
          pair = conn.list().pairs.find((entry) => entry.deviceId === device || entry.name === device || entry.alias === device);
        } catch (error) {
          return failureFromError(error);
        }
      }
      if (pair !== void 0) {
        const previous = pair.execMode;
        const widening = previous === void 0 ? mode !== "off" : MODE_RANK[mode] > MODE_RANK[previous];
        const summary = `Change what ${pair.name} may do on this host from ${previous ?? "unknown"} to ${mode}`;
        if (widening && !confirmed) {
          return confirmationRequired("device_mode_set", summary, { device: pair.deviceId, name: pair.name, mode, ...previous === void 0 ? {} : { previousMode: previous } });
        }
        const store = conn?.store;
        if (store === void 0) return failure("device/unavailable", "the connections pair store is not available");
        try {
          await store.setPairExecMode(pair.deviceId, mode);
          try {
            ctx.emit?.("connections/pair-exec-mode", { deviceId: pair.deviceId, mode });
          } catch {
          }
          appendAudit(config, deps, { caller, alias: pair.name, action: "device-mode:set", outcome: "ok", reason: summary, ...widening ? { userConfirmed: true } : {} });
          return {
            ok: true,
            device: pair.deviceId,
            name: pair.name,
            mode,
            ...previous === void 0 ? {} : { previousMode: previous },
            changed: previous !== mode,
            summary
          };
        } catch (error) {
          appendAudit(config, deps, { caller, alias: pair.name, action: "device-mode:set", outcome: "failed", reason: errorMessage(error), ...widening ? { userConfirmed: true } : {} });
          return failureFromError(error);
        }
      }
      let stick;
      let target;
      try {
        stick = owner?.listSticks().find((entry) => entry.deviceId === device || entry.name === device);
        target = owner?.listCallTargets().find((entry) => entry.name === device || entry.deviceId === device || entry.stickName === device);
      } catch (error) {
        return failureFromError(error);
      }
      if (stick !== void 0 || target !== void 0) {
        return failure(
          "peer/unsupported",
          "a USB stick's Allow/Ask/Off mode is the outbound policy for this host on the stick and belongs to the stick itself; it cannot be changed from the server. Ask the user to change it on the stick (or on the stick's page)",
          "Change the mode on the stick itself."
        );
      }
      return failure("device/not-found", `no paired device or stick named ${device}`);
    }
  });
}

// src/admin-tools.ts
import { homedir as homedir3 } from "node:os";
import { join as join4 } from "node:path";
import {
  PeerService,
  describePeerAdminError,
  hintFor,
  localSleepMode,
  localUpdateService,
  readLocalDeviceInfo,
  writeRestartMarker
} from "@deepseek-ai/dsh-api-peer";
var ACTIONS = ["check", "prepare", "apply"];
var SELF_NAMES = /* @__PURE__ */ new Set(["self", "local", "this-device", "this_device"]);
var DEFAULT_APPLY_WAIT_SEC = 180;
var DEFAULT_POLL_INTERVAL_MS = 2e3;
var PROBE_TIMEOUT_MS = 5e3;
var ERROR_SCHEMA3 = {
  type: "object",
  additionalProperties: false,
  properties: {
    code: { type: "string" },
    message: { type: "string" },
    endpoint: { type: "string" },
    hint: { type: "string" }
  },
  required: ["code", "message"]
};
function narrow4(args) {
  return typeof args === "object" && args !== null && !Array.isArray(args) ? args : {};
}
function registerTool3(ctx, definition) {
  const schema = definition.output.schema;
  const execute = definition.execute;
  ctx.tools.register({
    ...definition,
    async execute(args, exec) {
      return conformToSchema(schema, await execute(args, exec));
    }
  });
}
function textField3(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : void 0;
}
function numberField3(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : void 0;
}
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
function deviceIdentitySchema() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      role: { type: "string" },
      workerHost: { type: "string" },
      targetAlias: { type: "string" },
      targetDevice: { type: "string" },
      targetIsSelf: { type: "boolean" },
      source: { type: "string" },
      hubOwner: { type: "string" },
      operatorOwner: { type: "string" }
    },
    required: ["role", "workerHost", "targetAlias", "targetDevice", "targetIsSelf", "source", "hubOwner", "operatorOwner"]
  };
}
function deviceSnapshotSchema() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      identity: deviceIdentitySchema(),
      stable: {
        type: "object",
        additionalProperties: false,
        properties: {
          os: { type: "string" },
          platform: { type: "string" },
          arch: { type: "string" },
          release: { type: "string" },
          cpuModel: { type: "string" },
          cpuCount: { type: "number" },
          memoryBytes: { type: "number" },
          gpu: {
            type: "object",
            additionalProperties: false,
            properties: {
              availability: { type: "string" },
              name: { type: "string" },
              vramBytes: { type: "number" },
              driver: { type: "string" },
              source: { type: "string" }
            },
            required: ["availability", "source"]
          },
          storage: {
            type: "object",
            additionalProperties: false,
            properties: {
              path: { type: "string" },
              totalBytes: { type: "number" },
              freeBytes: { type: "number" },
              source: { type: "string" }
            },
            required: ["source"]
          },
          runtimes: { type: "array", items: { type: "string" } },
          harnessVersion: { type: "string" },
          harnessChannel: { type: "string" },
          harnessCommit: { type: "string" },
          capabilities: { type: "array", items: { type: "string" } },
          workspaces: { type: "array", items: { type: "string" } }
        }
      },
      dynamic: {
        type: "object",
        additionalProperties: false,
        properties: {
          online: { type: "boolean" },
          observedAt: { type: "string" },
          uptimeSec: { type: "number" },
          loadAverage: { type: "array", items: { type: "number" } },
          freeMemoryBytes: { type: "number" },
          freeVramBytes: { type: "number" },
          storagePressure: { type: "string" },
          power: {
            type: "object",
            additionalProperties: false,
            properties: {
              state: { type: "string" },
              batteryPercent: { type: "number" },
              charging: { type: "boolean" }
            },
            required: ["state"]
          },
          activeSessions: { type: "number" },
          sessionLatch: { type: "string" },
          sleepMode: { type: "string" }
        },
        required: ["online", "observedAt"]
      },
      freshness: {
        type: "object",
        additionalProperties: false,
        properties: {
          observedAt: { type: "string" },
          ageMs: { type: "number" },
          source: { type: "array", items: { type: "string" } },
          stale: { type: "boolean" },
          unknown: { type: "array", items: { type: "string" } }
        },
        required: ["observedAt", "ageMs", "source", "stale", "unknown"]
      },
      redaction: {
        type: "object",
        additionalProperties: false,
        properties: {
          homeAlias: { type: "string" },
          secretsIncluded: { type: "boolean" },
          envIncluded: { type: "boolean" }
        },
        required: ["homeAlias", "secretsIncluded", "envIncluded"]
      }
    },
    required: ["identity", "stable", "dynamic", "freshness", "redaction"]
  };
}
function countActiveSessions(ctx) {
  try {
    const host = ctx;
    const sessions = host.sessions ?? host.get?.("sessions");
    if (typeof sessions?.list === "function") {
      const list = sessions.list();
      if (Array.isArray(list)) return list.length;
    }
    const agents = host.agents ?? host.get?.("agents");
    if (typeof agents?.list === "function") {
      const list = agents.list();
      if (Array.isArray(list)) return list.length;
    }
  } catch {
  }
  return void 0;
}
function localDeviceName(ctx, configuredDevice, fallback) {
  if (configuredDevice !== void 0 && configuredDevice !== "") return configuredDevice;
  try {
    const host = ctx;
    const service = host.get?.("peerService");
    const named = service?.pairings?.device?.();
    if (typeof named === "string" && named !== "") return named;
  } catch {
  }
  return fallback !== void 0 && fallback !== "" ? fallback : "self";
}
function localDeviceIdentity(workerHost, targetAlias = "self") {
  return {
    role: "worker",
    workerHost,
    targetAlias,
    targetDevice: workerHost,
    targetIsSelf: true,
    source: "local",
    hubOwner: "hub",
    operatorOwner: "hub"
  };
}
function remoteDeviceIdentity(input) {
  return {
    role: "worker",
    workerHost: input.workerHost,
    targetAlias: input.targetAlias,
    targetDevice: input.targetDevice,
    // A remote alias is a paired target, never inferred to be this host;
    // `self`/`local` always take the local-target path instead.
    targetIsSelf: false,
    source: input.source,
    hubOwner: "hub",
    operatorOwner: "hub"
  };
}
function localPeerDeviceSnapshot(ctx, deps, identity, options = {}) {
  return PeerService.deviceSnapshot({
    identity,
    ...deps.home === void 0 ? {} : { home: deps.home },
    ...deps.now === void 0 ? {} : { now: deps.now, observedAt: deps.now() },
    ...options.capabilities === void 0 ? {} : { capabilities: options.capabilities },
    ...options.sessionLatch === void 0 ? {} : { sessionLatch: options.sessionLatch },
    ...options.harnessVersion === void 0 ? {} : { harnessVersion: options.harnessVersion },
    ...options.harnessChannel === void 0 ? {} : { harnessChannel: options.harnessChannel },
    ...options.harnessCommit === void 0 ? {} : { harnessCommit: options.harnessCommit },
    workspaces: ["~"],
    ...(() => {
      const active = countActiveSessions(ctx);
      return active === void 0 ? {} : { activeSessions: active };
    })()
  });
}
function safeToolMap(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
  const out = {};
  for (const [name2, present] of Object.entries(value)) {
    if (out[name2] !== void 0) continue;
    out[name2] = present === false ? false : typeof present === "string" ? present : String(present);
  }
  return out;
}
function normalizeRemoteSysinfo(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return void 0;
  const record2 = raw;
  if (Object.keys(record2).length === 0) return void 0;
  const text2 = (key) => typeof record2[key] === "string" && record2[key] !== "" ? record2[key] : void 0;
  const num = (key) => typeof record2[key] === "number" && Number.isFinite(record2[key]) ? record2[key] : void 0;
  const pathTools = safeToolMap(record2.pathTools);
  const packageManagers = safeToolMap(record2.packageManagers);
  const os = text2("os");
  const platform = text2("platform");
  const release = text2("release");
  const arch = text2("arch");
  const cpus = num("cpus");
  const memoryBytes = num("memoryBytes");
  const harnessVersion = text2("harnessVersion");
  const nodeVersion = text2("nodeVersion");
  const home = text2("home");
  return {
    ...os === void 0 ? {} : { os },
    ...platform === void 0 ? {} : { platform },
    ...release === void 0 ? {} : { release },
    ...arch === void 0 ? {} : { arch },
    ...cpus === void 0 ? {} : { cpus },
    ...memoryBytes === void 0 ? {} : { memoryBytes },
    ...harnessVersion === void 0 ? {} : { harnessVersion },
    ...nodeVersion === void 0 ? {} : { nodeVersion },
    ...pathTools === void 0 ? {} : { pathTools },
    ...packageManagers === void 0 ? {} : { packageManagers },
    ...home === void 0 ? {} : { home }
  };
}
function remotePeerDeviceSnapshot(input) {
  const sysinfo = normalizeRemoteSysinfo(input.sysinfoRaw);
  const sysinfoHome = sysinfo?.home;
  const sysinfoSafe = sysinfo === void 0 ? void 0 : {
    ...sysinfo.os === void 0 ? {} : { os: sysinfo.os },
    ...sysinfo.platform === void 0 ? {} : { platform: sysinfo.platform },
    ...sysinfo.release === void 0 ? {} : { release: sysinfo.release },
    ...sysinfo.arch === void 0 ? {} : { arch: sysinfo.arch },
    ...sysinfo.cpus === void 0 ? {} : { cpus: sysinfo.cpus },
    ...sysinfo.memoryBytes === void 0 ? {} : { memoryBytes: sysinfo.memoryBytes },
    ...sysinfo.harnessVersion === void 0 ? {} : { harnessVersion: sysinfo.harnessVersion },
    ...sysinfo.nodeVersion === void 0 ? {} : { nodeVersion: sysinfo.nodeVersion },
    ...sysinfo.pathTools === void 0 ? {} : { pathTools: sysinfo.pathTools },
    ...sysinfo.packageManagers === void 0 ? {} : { packageManagers: sysinfo.packageManagers }
  };
  const safeWorkspaces = input.workspaces?.map((root) => root);
  return PeerService.remoteDeviceSnapshot({
    identity: input.identity,
    online: input.online,
    ...input.observedAt === void 0 ? {} : { observedAt: input.observedAt },
    ...input.admin === void 0 ? {} : { admin: input.admin },
    ...sysinfoSafe === void 0 ? {} : { sysinfo: sysinfoSafe },
    ...input.sysinfoUnavailable === void 0 ? {} : { sysinfoUnavailable: input.sysinfoUnavailable },
    ...input.capabilities === void 0 ? {} : { capabilities: input.capabilities },
    ...safeWorkspaces === void 0 ? {} : { workspaces: safeWorkspaces },
    ...input.sessionLatch === void 0 ? {} : { sessionLatch: input.sessionLatch },
    ...input.activeSessions === void 0 ? {} : { activeSessions: input.activeSessions },
    ...sysinfoHome === void 0 ? {} : { userHome: sysinfoHome }
  });
}
function isSelfDevice(device) {
  return device === void 0 || device === "" || SELF_NAMES.has(device.toLowerCase());
}
function failureOf(error, endpoint) {
  if (error instanceof PeerBridgeError) {
    const reason = typeof error.details.reason === "string" ? error.details.reason : void 0;
    const hint = hintFor(error.code, reason, error.details).hint;
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...error.endpoint === "" ? {} : { endpoint: error.endpoint },
        ...hint === void 0 ? {} : { hint }
      }
    };
  }
  const described = describePeerAdminError(error);
  return {
    ok: false,
    error: {
      code: described.code,
      message: described.message,
      ...endpoint === void 0 ? {} : { endpoint },
      ...described.hint === void 0 ? {} : { hint: described.hint }
    }
  };
}
function tooOldError(endpoint, capability) {
  return new PeerBridgeError(
    "peer/device-too-old",
    `device too old for remote device management \u2014 update it once locally (missing ${capability} capability)`,
    endpoint,
    { reason: "admin-unsupported", capability }
  );
}
function makeClient3(config, pairing, deps) {
  return buildPeerClient(pairing, {
    pairingsPath: config.pairingsPath,
    device: config.device ?? pairing.peer,
    ...config.maxReconnects === void 0 ? {} : { maxReconnects: config.maxReconnects },
    ...deps.fetch === void 0 ? {} : { fetch: deps.fetch },
    ...deps.webSocket === void 0 ? {} : { webSocket: deps.webSocket }
  });
}
async function requireAdmin(client, endpoint) {
  const handshake = await client.handshake();
  if (!handshake.capabilities.includes("device-admin")) throw tooOldError(endpoint, "device-admin");
  return handshake;
}
async function callAdmin(client, endpoint, method, request) {
  try {
    return await client.callNamespace("peer.admin", method, request);
  } catch (error) {
    if (error instanceof PeerBridgeError) {
      const code = error.code;
      if (code === "peer/device-too-old") throw error;
      if (code === "gateway/not-found" || code === "gateway/unknown-method" || code === "gateway/bad-request") {
        const lower = error.message.toLowerCase();
        if (lower.includes("not found") || lower.includes("unknown") || lower.includes("http 404")) {
          throw tooOldError(endpoint, "peer.admin");
        }
      }
    }
    throw error;
  }
}
function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitForReconnect(client, endpoint, before, waitMs, deps = {}) {
  const pollMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const sleep = deps.sleep ?? defaultSleep;
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(0, waitMs);
  let lastInstance;
  let reachable = false;
  let version;
  while (true) {
    try {
      const handshake = await withTimeout2(client.handshake(), PROBE_TIMEOUT_MS);
      reachable = true;
      lastInstance = handshake.instanceId;
      version = handshake.harnessVersion;
      if (before.instanceId === void 0 || handshake.instanceId !== before.instanceId) {
        return { reconnected: true, ...version === void 0 ? {} : { version }, ...handshake.instanceId === void 0 ? {} : { instanceId: handshake.instanceId }, waitedMs: Date.now() - startedAt };
      }
    } catch {
      reachable = false;
    }
    if (Date.now() >= deadline) {
      return {
        reconnected: false,
        ...version === void 0 ? {} : { version },
        ...lastInstance === void 0 ? {} : { instanceId: lastInstance },
        waitedMs: Date.now() - startedAt
      };
    }
    await sleep(pollMs);
    if (Date.now() >= deadline && !reachable) break;
  }
  return { reconnected: false, waitedMs: Date.now() - startedAt };
}
function withTimeout2(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`probe timed out after ${String(ms)}ms`));
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}
function renderInfo(value) {
  const lines = [
    `${value.device}${value.self ? " (this device)" : ""} \u2014 harness ${value.version} (${value.channel}${value.commit === "" ? "" : ` @ ${value.commit.slice(0, 7)}`})`,
    `OS ${value.os ?? ""} ${value.arch ?? ""} \xB7 uptime ${String(Math.floor(value.uptimeSec / 60))}m \xB7 sleep ${value.sleepMode}`,
    `update: ${value.updateState}${value.latestVersion === void 0 ? "" : ` \u2192 ${value.latestVersion}`}${value.prepared ? ` (prepared ${value.preparedVersion ?? ""})` : ""}${value.runPhase === void 0 ? "" : ` \xB7 run ${value.runPhase}`}`
  ];
  if (value.identity !== void 0) {
    const identity = narrow4(value.identity);
    lines.push(`worker=${String(identity.workerHost ?? "")} \u2192 target=${String(identity.targetAlias ?? "")} (${String(identity.targetDevice ?? "")})${identity.targetIsSelf === true ? " [this worker host]" : ""}`);
  }
  if (value.snapshot !== void 0) {
    const snapshot = narrow4(value.snapshot);
    const stable = narrow4(snapshot.stable);
    const dynamic = narrow4(snapshot.dynamic);
    const gpu = narrow4(stable.gpu);
    const freshness = narrow4(snapshot.freshness);
    const unknown = Array.isArray(freshness.unknown) ? freshness.unknown : [];
    const os = [stable.os, stable.arch].filter((part) => typeof part === "string" && part !== "").join("/") || "unknown";
    const gpuLabel = gpu.availability === "present" ? `present${typeof gpu.name === "string" ? ` (${gpu.name})` : ""}` : String(gpu.availability ?? "unknown");
    lines.push(`snapshot ${os} cpu=${String(stable.cpuCount ?? "unknown")} mem=${String(stable.memoryBytes ?? "unknown")} gpu=${gpuLabel} online=${String(dynamic.online === true)}${unknown.length === 0 ? "" : ` unknown=${unknown.join(",")}`}`);
  }
  return lines.join("\n");
}
function renderFailure2(error) {
  if (error === void 0) return "peer admin call failed";
  const head = `${error.code}: ${error.message}`;
  return error.hint === void 0 ? head : `${head}
Hint: ${error.hint}`;
}
function flattenInfo(device, self, alias, info) {
  return {
    ok: true,
    device,
    self,
    ...alias === void 0 ? {} : { alias },
    version: info.version,
    channel: info.channel,
    commit: info.commit,
    os: info.os.platform,
    arch: info.os.arch,
    uptimeSec: info.uptimeSec,
    lastRestartAt: info.lastRestartAt,
    sleepMode: info.sleepMode,
    updateState: info.update.state,
    ...info.update.latestVersion === void 0 ? {} : { latestVersion: info.update.latestVersion },
    prepared: info.update.prepared,
    ...info.update.preparedVersion === void 0 ? {} : { preparedVersion: info.update.preparedVersion },
    ...info.update.phase === void 0 ? {} : { runPhase: info.update.phase },
    ...info.update.currentVersion === "" ? {} : { updateCurrent: info.update.currentVersion }
  };
}
function localInfo(ctx, deps) {
  const update = deps.update !== void 0 ? deps.update() : localUpdateService(ctx);
  const sleepMode = deps.sleepMode !== void 0 ? deps.sleepMode() : localSleepMode(ctx);
  const facts = readLocalDeviceInfo({
    ...deps.home === void 0 ? {} : { home: deps.home },
    ...update === void 0 ? {} : { update },
    sleepMode,
    ...deps.now === void 0 ? {} : { now: deps.now }
  });
  return {
    version: facts.version,
    channel: facts.channel,
    commit: facts.commit,
    os: facts.os.platform,
    arch: facts.os.arch,
    uptimeSec: facts.uptimeSec,
    lastRestartAt: facts.lastRestartAt,
    sleepMode: facts.sleepMode,
    update: facts.update
  };
}
function registerPeerAdminTools(ctx, config, deps = {}) {
  registerStickTargetResolver(config.pairingsPath, ctx);
  registerTool3(ctx, {
    name: "peer_device_info",
    description: [
      "Read a paired device's build and update state: harness version, channel, commit, OS, uptime,",
      "last restart, light-sleep mode, and whether an update is available or prepared. `device` is a",
      'pairing alias (or a paired device name); omit it or pass "self" to read THIS device. Requires',
      "full-control (debug) exposure on the target; the target audits the read. A device too old to",
      "expose device administration fails with peer/device-too-old (update it once locally)."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", description: 'Pairing alias/device name, or "self" (default) for this device.' }
      }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          device: { type: "string" },
          self: { type: "boolean" },
          alias: { type: "string" },
          version: { type: "string" },
          channel: { type: "string" },
          commit: { type: "string" },
          os: { type: "string" },
          arch: { type: "string" },
          uptimeSec: { type: "number" },
          lastRestartAt: { type: "number" },
          sleepMode: { type: "string" },
          updateState: { type: "string" },
          latestVersion: { type: "string" },
          prepared: { type: "boolean" },
          preparedVersion: { type: "string" },
          runPhase: { type: "string" },
          updateCurrent: { type: "string" },
          identity: deviceIdentitySchema(),
          snapshot: deviceSnapshotSchema(),
          error: ERROR_SCHEMA3
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (!result.ok) return [{ type: "text", text: renderFailure2(result.error) }];
        return [{ type: "text", text: renderInfo(result) }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow4(args);
      const device = textField3(request.device);
      if (isSelfDevice(device)) {
        const local = localInfo(ctx, deps);
        let fallbackDevice = config.device;
        if (fallbackDevice === void 0) {
          try {
            fallbackDevice = readPairingDocument(config.pairingsPath).device;
          } catch {
            fallbackDevice = void 0;
          }
        }
        const workerHost = localDeviceName(ctx, fallbackDevice);
        const identity = localDeviceIdentity(workerHost);
        const snapshot = localPeerDeviceSnapshot(ctx, deps, identity, {
          harnessVersion: local.version,
          harnessChannel: local.channel,
          harnessCommit: local.commit
        });
        return {
          ...flattenInfo("self", true, void 0, {
            ok: true,
            device: "self",
            alias: "self",
            version: local.version,
            channel: local.channel,
            commit: local.commit,
            os: { platform: local.os, type: "", release: "", version: "", arch: local.arch, hostname: "" },
            uptimeSec: local.uptimeSec,
            lastRestartAt: local.lastRestartAt,
            sleepMode: local.sleepMode,
            update: local.update
          }),
          identity,
          snapshot
        };
      }
      let endpoint = "";
      let stick = false;
      try {
        const { pairing, document } = resolveCallerTarget(config.pairingsPath, device);
        endpoint = pairing.endpoint;
        stick = isStickPairing(pairing);
        const client = makeClient3(config, pairing, deps);
        const handshake = await requireAdmin(client, endpoint);
        const info = await callAdmin(client, endpoint, "info", { alias: dialAlias(pairing) });
        let sysinfoRaw;
        let sysinfoUnavailable;
        try {
          sysinfoRaw = await client.callNamespace("peer.exec", "sysinfo", void 0);
        } catch (error) {
          sysinfoUnavailable = error instanceof PeerBridgeError && error.code === "peer/forbidden" ? "denied" : "unsupported";
        }
        let workspaceRoots;
        try {
          const execHandshake = narrow4(await client.callNamespace("peer.exec", "handshake", {}));
          if (Array.isArray(execHandshake.workspaceRoots)) {
            workspaceRoots = execHandshake.workspaceRoots.filter((root) => typeof root === "string");
          }
        } catch {
        }
        const identity = remoteDeviceIdentity({
          workerHost: localDeviceName(ctx, config.device, document.device),
          targetAlias: pairing.alias,
          targetDevice: handshake.hostDevice ?? pairing.peer,
          source: "peer.admin"
        });
        const snapshot = remotePeerDeviceSnapshot({
          identity,
          online: true,
          admin: {
            version: info.version,
            channel: info.channel,
            commit: info.commit,
            os: info.os,
            uptimeSec: info.uptimeSec,
            sleepMode: info.sleepMode
          },
          ...sysinfoRaw === void 0 ? {} : { sysinfoRaw },
          ...sysinfoUnavailable === void 0 ? {} : { sysinfoUnavailable },
          capabilities: handshake.capabilities,
          ...workspaceRoots === void 0 || workspaceRoots.length === 0 ? {} : { workspaces: workspaceRoots }
        });
        return {
          ...flattenInfo(pairing.alias, false, dialAlias(pairing), info),
          identity,
          snapshot
        };
      } catch (error) {
        if (stick && error instanceof PeerBridgeError) {
          if (error.code === "peer/target-unreachable") {
            return {
              ok: false,
              error: {
                code: "peer/target-unreachable",
                message: "the USB stick is offline or not reachable; start it and try again",
                endpoint,
                hint: "Start the stick, then retry."
              }
            };
          }
          if (error.code === "peer/forbidden" || error.code === "peer/device-too-old") {
            return {
              ok: false,
              error: {
                code: "peer/device-too-old",
                message: "this USB stick needs an update to support device info over the relay (update the stick)",
                endpoint,
                hint: "Update the stick from the server, then start it again."
              }
            };
          }
        }
        return failureOf(error, endpoint);
      }
    }
  });
  registerTool3(ctx, {
    name: "peer_update",
    description: [
      `Run the target device's own two-phase updater remotely. action: "check" refreshes the release`,
      'catalog; "prepare" downloads and stages the update (version stays unchanged); "apply" switches,',
      "restarts, self-checks, and rolls back automatically on failure. `device` is a pairing alias or",
      '"self" (this device uses its local updater). Requires full-control (debug) exposure; audited on',
      "the target. Apply returns as soon as the run is scheduled, then waits (waitSec, default 180 for",
      "apply, 0 for other actions; 0 disables) for the new instance to reconnect and reports its version.",
      "A device too old to expose remote update fails with peer/device-too-old \u2014 update it once locally."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", description: 'Pairing alias/device name, or "self" (default) for this device.' },
        action: { type: "string", enum: [...ACTIONS], description: "check | prepare | apply (default check)." },
        waitSec: { type: "number", description: "Seconds to wait for reconnect after apply (default 180; 0 disables)." },
        userConfirmed: { type: "boolean", description: "Set only after the owner explicitly said yes to this exact action. Recorded in the audit entry; not sent to older hosts." }
      }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          device: { type: "string" },
          self: { type: "boolean" },
          action: { type: "string" },
          accepted: { type: "boolean" },
          note: { type: "string" },
          updateState: { type: "string" },
          latestVersion: { type: "string" },
          prepared: { type: "boolean" },
          preparedVersion: { type: "string" },
          runPhase: { type: "string" },
          runId: { type: "string" },
          runTarget: { type: "string" },
          runResult: { type: "string" },
          reconnected: { type: "boolean" },
          version: { type: "string" },
          waitedMs: { type: "number" },
          error: ERROR_SCHEMA3
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (!result.ok) return [{ type: "text", text: renderFailure2(result.error) }];
        const parts = [`${result.device ?? ""}: update ${result.action ?? ""} ${result.accepted === true ? "accepted" : "not scheduled"}`];
        const state = result.updateState === void 0 ? "" : `state=${result.updateState}${result.latestVersion === void 0 ? "" : ` latest=${result.latestVersion}`}${result.prepared === true ? " prepared" : ""}`;
        if (state !== "") parts.push(state);
        if (result.runPhase !== void 0) parts.push(`run ${result.runPhase}`);
        if (result.note !== void 0) parts.push(result.note);
        if (result.reconnected === true) parts.push(`reconnected (version ${result.version ?? "unknown"})`);
        else if (result.reconnected === false) parts.push("device did not reconnect before the wait expired");
        return [{ type: "text", text: parts.join("\n") }];
      }
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const request = narrow4(args);
      const device = textField3(request.device);
      const action = ACTIONS.includes(String(request.action)) ? request.action : "check";
      const waitSecRaw = numberField3(request.waitSec);
      const waitSec = waitSecRaw ?? (action === "apply" ? DEFAULT_APPLY_WAIT_SEC : 0);
      const waitMs = Math.min(waitSec, 3600) * 1e3;
      const userConfirmed = request.userConfirmed === true;
      if (isSelfDevice(device)) return await selfUpdate(ctx, deps, action, waitMs);
      let endpoint = "";
      try {
        const { pairing } = resolveCallerTarget(config.pairingsPath, device);
        endpoint = pairing.endpoint;
        if (isStickPairing(pairing)) {
          return {
            ok: false,
            error: {
              code: "peer/unsupported",
              message: "updating a USB stick while it runs is not supported: the stick program lives on the stick itself and replacing its files while it runs can corrupt it. Finish the stick (or close its window), update the stick files from the server, then start the stick again.",
              endpoint,
              hint: "Finish the stick, update the stick folder from the server, then start it again."
            }
          };
        }
        const client = makeClient3(config, pairing, deps);
        const before = await requireAdmin(client, endpoint);
        const sendUserConfirmed = userConfirmed && before.capabilities.includes("user-confirmed");
        const value = await callAdmin(client, endpoint, "update", {
          alias: dialAlias(pairing),
          action,
          ...sendUserConfirmed ? { userConfirmed: true } : {}
        });
        const base = {
          ok: true,
          device: pairing.alias,
          self: false,
          action,
          accepted: value.accepted,
          ...value.note === void 0 ? {} : { note: value.note },
          updateState: value.state.state,
          ...value.state.latestVersion === void 0 ? {} : { latestVersion: value.state.latestVersion },
          prepared: value.state.prepared,
          ...value.state.preparedVersion === void 0 ? {} : { preparedVersion: value.state.preparedVersion },
          ...value.run === void 0 ? {} : {
            runPhase: value.run.phase,
            runId: value.run.runId,
            runTarget: value.run.target,
            ...value.run.result === null || value.run.result === void 0 ? {} : { runResult: value.run.result }
          }
        };
        if (action !== "apply" || waitMs <= 0 || !value.accepted) return base;
        const waited = await waitForReconnect(client, endpoint, { ...before.instanceId === void 0 ? {} : { instanceId: before.instanceId }, version: before.harnessVersion }, waitMs, deps);
        return { ...base, reconnected: waited.reconnected, ...waited.version === void 0 ? {} : { version: waited.version }, waitedMs: waited.waitedMs };
      } catch (error) {
        return failureOf(error, endpoint);
      }
    }
  });
  registerTool3(ctx, {
    name: "peer_restart",
    description: [
      "Gracefully restart a paired device's harness through its existing after-turn drain path:",
      "live turns finish first (up to maxWaitSec), then the service restarts and reconnects. `device` is a",
      'pairing alias or "self" (this device uses its local restart marker). Requires full-control (debug)',
      "exposure; audited on the target. This is not a hard power cycle and never kills a running turn.",
      "A device too old to expose remote administration fails with peer/device-too-old."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", description: 'Pairing alias/device name, or "self" (default) for this device.' },
        maxWaitSec: { type: "number", description: "Bound on the whole-service idle drain (default 600)." },
        reason: { type: "string", description: "Short operator reason recorded in the target restart marker." },
        waitSec: { type: "number", description: "Seconds to wait for the device to come back (default 0 = do not wait)." },
        userConfirmed: { type: "boolean", description: "Set only after the owner explicitly said yes to this exact action. Recorded in the audit entry; not sent to older hosts." }
      }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          device: { type: "string" },
          self: { type: "boolean" },
          scheduled: { type: "boolean" },
          mode: { type: "string" },
          note: { type: "string" },
          deadlineAt: { type: "number" },
          reconnected: { type: "boolean" },
          version: { type: "string" },
          waitedMs: { type: "number" },
          error: ERROR_SCHEMA3
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const result = value;
        if (!result.ok) return [{ type: "text", text: renderFailure2(result.error) }];
        const parts = [`${result.device ?? ""}: restart ${result.scheduled === true ? "scheduled" : "not scheduled"}`];
        if (result.note !== void 0) parts.push(result.note);
        if (result.reconnected === true) parts.push(`back online (version ${result.version ?? "unknown"})`);
        else if (result.reconnected === false) parts.push("device did not reconnect before the wait expired");
        return [{ type: "text", text: parts.join("\n") }];
      }
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const request = narrow4(args);
      const device = textField3(request.device);
      const maxWaitSec = numberField3(request.maxWaitSec);
      const reason = textField3(request.reason);
      const waitMs = Math.min(numberField3(request.waitSec) ?? 0, 3600) * 1e3;
      const userConfirmed = request.userConfirmed === true;
      if (isSelfDevice(device)) {
        try {
          const outcome = scheduleLocalRestart(deps, { ...maxWaitSec === void 0 ? {} : { maxWaitSec }, ...reason === void 0 ? {} : { reason }, caller: "peer_restart (self)" });
          return { ok: true, device: "self", self: true, scheduled: true, mode: "after-turn", note: "restart scheduled; live turns drain first", deadlineAt: outcome.deadlineAt };
        } catch (error) {
          return failureOf(error);
        }
      }
      let endpoint = "";
      try {
        const { pairing } = resolveCallerTarget(config.pairingsPath, device);
        endpoint = pairing.endpoint;
        if (isStickPairing(pairing)) {
          return {
            ok: false,
            error: {
              code: "peer/unsupported",
              message: "restarting a USB stick harness remotely is not supported: the stick program does not watch the restart marker. Finish the stick and start it again (or close and reopen the stick program).",
              endpoint,
              hint: "Finish the stick and start it again."
            }
          };
        }
        const client = makeClient3(config, pairing, deps);
        const before = await requireAdmin(client, endpoint);
        const sendUserConfirmed = userConfirmed && before.capabilities.includes("user-confirmed");
        const value = await callAdmin(client, endpoint, "restart", {
          alias: dialAlias(pairing),
          ...maxWaitSec === void 0 ? {} : { maxWaitSec },
          ...reason === void 0 ? {} : { reason },
          ...sendUserConfirmed ? { userConfirmed: true } : {}
        });
        const base = {
          ok: true,
          device: pairing.alias,
          self: false,
          scheduled: value.scheduled,
          mode: value.mode,
          note: value.note,
          ...value.deadlineAt === void 0 ? {} : { deadlineAt: value.deadlineAt }
        };
        if (waitMs <= 0 || !value.scheduled) return base;
        const waited = await waitForReconnect(client, endpoint, { ...before.instanceId === void 0 ? {} : { instanceId: before.instanceId }, version: before.harnessVersion }, waitMs, deps);
        return { ...base, reconnected: waited.reconnected, ...waited.version === void 0 ? {} : { version: waited.version }, waitedMs: waited.waitedMs };
      } catch (error) {
        return failureOf(error, endpoint);
      }
    }
  });
}
function scheduleLocalRestart(deps, options) {
  const home = deps.home ?? defaultHome();
  return writeRestartMarker(home, { maxWaitSec: options.maxWaitSec ?? 600, ...options.reason === void 0 ? {} : { reason: options.reason }, caller: options.caller }, deps.now ?? Date.now);
}
function defaultHome() {
  const env = process.env;
  if (env.DSH_HOME !== void 0 && env.DSH_HOME !== "") return env.DSH_HOME;
  return join4(homedir3(), ".dsh");
}
async function selfUpdate(ctx, deps, action, waitMs) {
  const service = deps.update !== void 0 ? deps.update() : localUpdateService(ctx);
  if (service === void 0) {
    const failure2 = failureOf(new PeerBridgeError("peer/unavailable", "this device has no update service mounted (headless host); run `dsh update` in a terminal", "", { reason: "update-service-unavailable" }));
    return failure2;
  }
  try {
    let runRaw;
    if (action === "check") {
      await service.checkNow();
      runRaw = service.run();
    } else if (action === "prepare") {
      runRaw = await service.start();
    } else {
      runRaw = service.apply();
    }
    const run = typeof runRaw === "object" && runRaw !== null ? runRaw : void 0;
    const facts = readLocalDeviceInfo({
      ...deps.home === void 0 ? {} : { home: deps.home },
      update: service,
      sleepMode: deps.sleepMode !== void 0 ? deps.sleepMode() : localSleepMode(ctx),
      ...deps.now === void 0 ? {} : { now: deps.now }
    });
    const base = {
      ok: true,
      device: "self",
      self: true,
      action,
      accepted: action === "check" ? true : run !== void 0,
      ...action === "check" ? { note: "update check completed on this device" } : action === "prepare" ? { note: "update prepare scheduled on this device; poll peer_device_info for the downloaded version" } : { note: "update apply scheduled on this device; the service will restart" },
      updateState: facts.update.state,
      ...facts.update.latestVersion === void 0 ? {} : { latestVersion: facts.update.latestVersion },
      prepared: facts.update.prepared,
      ...facts.update.preparedVersion === void 0 ? {} : { preparedVersion: facts.update.preparedVersion },
      ...(typeof run?.phase === "string" ? run.phase : facts.update.phase) === void 0 ? {} : { runPhase: typeof run?.phase === "string" ? run.phase : facts.update.phase },
      ...typeof run?.runId === "string" ? { runId: run.runId } : {},
      ...typeof run?.target === "string" ? { runTarget: run.target } : {},
      ...typeof run?.result === "string" ? { runResult: run.result } : {}
    };
    void waitMs;
    return base;
  } catch (error) {
    const code = typeof error?.reason === "string" ? "gateway/bad-request" : "gateway/internal";
    const failure2 = failureOf(new PeerBridgeError(code, errorText(error), ""));
    return failure2;
  }
}

// src/index.ts
import { hintFor as hintFor2 } from "@deepseek-ai/dsh-api-peer";
var name = "enpoi-peer-bridge";
var inject = ["tools"];
function live(schema) {
  return schema.volatile?.() ?? schema;
}
function plainConfig(config) {
  const out = {};
  for (const [key, field2] of Object.entries(config)) {
    out[key] = typeof field2?.get === "function" ? field2.get() : field2;
  }
  return out;
}
var Config = Schema.object({
  pairingsPath: live(Schema.string()),
  noticesPath: live(Schema.string()),
  dispatchPath: live(Schema.string()),
  engagementsPath: live(Schema.string()),
  device: live(Schema.string()),
  participantName: live(Schema.string()),
  waitMs: live(Schema.number()),
  settleMs: live(Schema.number()),
  maxReconnects: live(Schema.number()),
  probeIntervalMs: live(Schema.number()),
  statusProbeTimeoutMs: live(Schema.number()),
  statusOfflineCacheMs: live(Schema.number()),
  remoteApprovals: live(Schema.boolean())
});
var DEFAULT_WAIT_MS = 3e5;
var DEFAULT_PROBE_INTERVAL_MS = 3e4;
var HOST_PROBE_TIMEOUT_MS = 4e3;
var STICK_POLL_MS = 1e3;
var MAX_STICK_RETRY_MS = 3e4;
var RESULT_REFRESH_MS = 2e3;
var REPLACE_IDLE_TIMEOUT_MS = 3e4;
var REPLACE_IDLE_POLL_MS = 100;
var FIND_PAGE_SIZE = 100;
var FIND_MAX_PAGES = 20;
var SETTLED_KINDS = /* @__PURE__ */ new Set(["completed", "cancelled", "interrupted", "budget", "max-tokens", "blocked", "failed"]);
var DEFAULT_STATUS_PROBE_TIMEOUT_MS = 3e3;
var DEVICE_WORK_TIMEOUT_MS = 3e4;
var DEFAULT_STATUS_OFFLINE_CACHE_MS = 3e4;
var MAX_MESSAGE_CHARS = 1e5;
var MAX_SURFACE_TASKS = 4;
var PAUSED_ASK_WATCH_MS = 10 * 60 * 1e3;
var LOCAL_ENDPOINT = "local://self";
var LOCAL_PAIRING = Symbol("dsh.enpoi.peerBridge.localTarget");
var localTargets = /* @__PURE__ */ new Map();
var lastSeenByEndpoint = /* @__PURE__ */ new Map();
function isLocalAlias(alias) {
  const lowered = alias.toLowerCase();
  return lowered === "self" || lowered === "local";
}
function noteContact(endpoint) {
  lastSeenByEndpoint.set(endpoint, (/* @__PURE__ */ new Date()).toISOString());
}
function sessionChangedStatus(kind) {
  if (kind === "completed") return "completed";
  if (kind === "waiting-approval") return "waiting_for_user";
  if (kind === "cancelled") return "cancelled";
  if (kind === "interrupted") return "interrupted";
  if (kind === "failed") return "failed";
  return kind;
}
function apply(ctx, config = {}) {
  const resolved = plainConfig(config);
  try {
    registerTools(ctx, resolved);
  } catch (error) {
    ctx.logger?.error(`enpoi-peer-bridge: tools not registered: ${errorText2(error)}`);
  }
}
function registerTools(ctx, config, deps = {}) {
  const pairingsPath = config.pairingsPath ?? defaultPairingsPath();
  registerStickTargetResolver(pairingsPath, ctx);
  registerConnectionsStoreResolver(pairingsPath, ctx);
  const localTarget = {
    endpoint: LOCAL_ENDPOINT,
    service: () => {
      try {
        return ctx.get?.("peerService");
      } catch {
        return void 0;
      }
    },
    device: () => {
      const named = localTarget.service()?.pairings?.device?.();
      if (config.device !== void 0 && config.device !== "") return config.device;
      return typeof named === "string" && named !== "" ? named : "local";
    },
    namespace: (namespace) => {
      try {
        const get = ctx.get;
        if (typeof get !== "function") return void 0;
        if (namespace === "sideChat") {
          const direct = get.call(ctx, "sideChat") ?? get.call(ctx, "sideChatService");
          if (direct !== null && typeof direct === "object") return direct;
        }
        const remote = get.call(ctx, "remote");
        const value = remote?.[namespace];
        return value !== null && typeof value === "object" ? value : void 0;
      } catch {
        return void 0;
      }
    }
  };
  localTargets.set(pairingsPath, localTarget);
  const emitSessionChanged = (change) => {
    try {
      ctx.emit?.("peer/session-changed", change);
    } catch {
    }
  };
  const noticesPath = config.noticesPath ?? defaultNoticesPath(dirname6(pairingsPath));
  const waitMs = config.waitMs ?? DEFAULT_WAIT_MS;
  const settleMs = config.settleMs ?? DEFAULT_SETTLE_QUIET_MS;
  const probeIntervalMs = config.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
  const statusProbeTimeoutMs = config.statusProbeTimeoutMs ?? DEFAULT_STATUS_PROBE_TIMEOUT_MS;
  const statusOfflineCacheMs = config.statusOfflineCacheMs ?? DEFAULT_STATUS_OFFLINE_CACHE_MS;
  const statusOfflineCache = /* @__PURE__ */ new Map();
  const deviceProbeOptions = {
    probeTimeoutMs: statusProbeTimeoutMs,
    offlineCacheMs: statusOfflineCacheMs,
    offlineCache: statusOfflineCache
  };
  const remoteApprovals = config.remoteApprovals ?? true;
  const dispatchPath = config.dispatchPath ?? defaultDispatchPath(dirname6(pairingsPath));
  const dispatches = loadDispatches(dispatchPath);
  const persistDispatches = () => {
    saveDispatches(dispatchPath, dispatches);
  };
  const engagementsPath = config.engagementsPath ?? join5(dirname6(dispatchPath), "engagements.json");
  const engagements = loadEngagements(engagementsPath);
  const persistEngagements = () => {
    saveEngagements(engagementsPath, engagements);
  };
  const dispatchEngagement = (record2, agent) => (event) => {
    const key = engagementKey({
      ...record2.callerSessionId === void 0 ? {} : { callerSessionId: record2.callerSessionId },
      alias: record2.alias,
      ...record2.sessionId === void 0 ? {} : { sessionId: record2.sessionId },
      requestId: record2.requestId ?? record2.handle
    });
    let entry = engagements.get(key);
    if (event.type === "open") {
      if (entry !== void 0 && engagementOpen(entry) && entry.sessionId === event.sessionId) return;
      entry = openEngagement(engagements, {
        ...record2.callerSessionId === void 0 ? {} : { callerSessionId: record2.callerSessionId },
        alias: record2.alias,
        sessionId: event.sessionId,
        requestId: record2.requestId ?? record2.handle,
        handle: record2.handle
      }, "dispatch");
      persistEngagements();
      return;
    }
    if (event.type === "notice") {
      if (entry !== void 0 && appendEngagementNotice(entry, event.notice)) {
        deliver(agent, interimNoticeText(record2.alias, record2.sessionId, event.notice));
        persistEngagements();
      }
      return;
    }
    if (entry !== void 0 && closeEngagement(entry, event.settlement)) {
      record2.settlement = event.settlement.kind;
      persistEngagements();
    }
  };
  const deliver = (agent, text2) => {
    if (agent === void 0) return false;
    if (effectiveDeps.deliverNotice !== void 0) return effectiveDeps.deliverNotice(agent, text2);
    try {
      placePeerNotice(agent, text2);
      return true;
    } catch {
      return false;
    }
  };
  const rememberDispatch = (record2) => {
    dispatches.set(record2.handle, record2);
    if (dispatches.size > 50) {
      for (const [handle, candidate] of dispatches) {
        if (candidate.status === "running") continue;
        dispatches.delete(handle);
        if (dispatches.size <= 50) break;
      }
    }
    persistDispatches();
  };
  const effectiveDeps = {
    ...deps,
    onWarning: deps.onWarning ?? ((hole) => {
      ctx.logger?.warn?.(`enpoi-peer-bridge: peer follow history hole [${String(hole.from)}, ${String(hole.to)}) \u2014 records in that range are missing locally`);
    }),
    onCompatibilityWarning: deps.onCompatibilityWarning ?? ((message) => {
      ctx.logger?.warn?.(`enpoi-peer-bridge: ${message}`);
    })
  };
  const closed = new AbortController();
  if (deps.bridgeSignal !== void 0) {
    if (deps.bridgeSignal.aborted) closed.abort();
    else deps.bridgeSignal.addEventListener("abort", () => {
      closed.abort();
    }, { once: true });
  }
  const askCards = new LocalAskCards();
  ctx.effect?.(() => () => {
    closed.abort();
  }, "enpoi-peer-bridge: dispatch watchers");
  const waitForStick = async (stickId, deadline) => {
    while (!closed.signal.aborted && Date.now() < deadline) {
      const { state } = stickTargetLink(pairingsPath, stickId);
      if (state === "online") return true;
      if (state === "gone") return false;
      await delay2(STICK_POLL_MS, closed.signal);
    }
    return false;
  };
  const watchDispatch = async (record2, windowMs, first) => {
    if (record2.requestId === void 0) return;
    const { stickId } = record2;
    const deadline = Date.now() + windowMs;
    const onEngagement = dispatchEngagement(record2, record2.caller);
    const base = {
      pairingsPath,
      noticesPath,
      waitMs: windowMs,
      settleMs,
      probeIntervalMs,
      remoteApprovals,
      config,
      signal: closed.signal,
      askCards,
      ...record2.caller === void 0 ? {} : { agent: record2.caller },
      alias: stickId ?? record2.alias,
      message: "",
      ...record2.sessionId === void 0 ? {} : { sessionId: record2.sessionId },
      createRouting: {},
      allowCreate: false,
      requestId: record2.requestId,
      onEngagement,
      onSessionChanged: (change) => {
        emitSessionChanged({ ...change, alias: record2.alias });
      },
      deps: effectiveDeps
    };
    const resume = { ...base, resume: record2.requestId };
    let options = first === void 0 ? resume : { ...base, ...first };
    let retryMs = 500;
    const finish = (status, settlement, outcome) => {
      record2.status = status;
      record2.settlement = settlement;
      record2.settledAt = Date.now();
      record2.result = outcome.result;
      record2.error = outcome.error;
      record2.caller ??= liveCaller(record2);
      persistDispatches();
      deliverDispatchNotice(record2, persistDispatches);
    };
    for (; ; ) {
      if (stickId !== void 0 && !await waitForStick(stickId, deadline)) {
        if (closed.signal.aborted) return;
        const message = "The connection to the PC was lost and the outcome is unknown. The task may still have finished there. If the PC connects again, peer_result can fetch the outcome.";
        const settlement2 = { kind: "target-unreachable", summary: message };
        onEngagement({ type: "settle", settlement: settlement2 });
        const error = { code: "peer/result-unknown", message };
        emitSessionChanged({
          alias: record2.alias,
          ...record2.sessionId === void 0 ? {} : { sessionId: record2.sessionId },
          requestId: record2.requestId,
          status: sessionChangedStatus(settlement2.kind),
          settlement: settlement2.kind,
          error,
          at: (/* @__PURE__ */ new Date()).toISOString()
        });
        finish("unknown", settlement2.kind, { error });
        return;
      }
      const credential = stickId === void 0 ? void 0 : stickTargetLink(pairingsPath, stickId).credential;
      let interim = false;
      const isInterim = (result) => {
        interim = closed.signal.aborted || stickId !== void 0 && isLinkLoss(
          result,
          deadline,
          stickTargetLink(pairingsPath, stickId).credential !== credential
        );
        return interim;
      };
      let current;
      let thrown;
      try {
        current = await runAsk(ctx, {
          ...options,
          isInterim,
          ...stickId === void 0 ? {} : { waitMs: Math.max(1, deadline - Date.now()) }
        });
      } catch (error) {
        thrown = failureFrom3(error, record2.alias).error;
        isInterim({ error: thrown });
      }
      if (closed.signal.aborted) return;
      const shaped = narrow5(current);
      if (interim) {
        if (shaped.admitted === true) options = resume;
        await delay2(retryMs, closed.signal);
        retryMs = Math.min(retryMs * 2, MAX_STICK_RETRY_MS);
        continue;
      }
      if (thrown !== void 0) {
        finish("failed", classifyPeerSettlement({ error: thrown }).kind, { error: thrown });
        return;
      }
      const settlement = classifyPeerSettlement(current);
      if (settlement.kind === "waiting-approval") {
        if (Date.now() < deadline) {
          options = resume;
          await delay2(1e3, closed.signal);
          continue;
        }
        const timedOut = { kind: "ask-timeout", summary: "the remote ask did not settle before the dispatch deadline" };
        onEngagement({ type: "settle", settlement: timedOut });
        finish("failed", timedOut.kind, { result: current });
        return;
      }
      finish(SETTLED_KINDS.has(settlement.kind) ? "settled" : "failed", settlement.kind, { result: current });
      return;
    }
  };
  const liveCaller = (record2) => {
    if (record2.callerSessionId === void 0) return void 0;
    const agents = ctx.get?.("agents");
    return agents?.get?.(record2.callerSessionId);
  };
  registerPeerDebugTool(ctx, config, deps);
  registerRemoteExecTools(ctx, {
    pairingsPath,
    ...config.device === void 0 ? {} : { device: config.device },
    ...config.maxReconnects === void 0 ? {} : { maxReconnects: config.maxReconnects }
  }, { ...effectiveDeps, askCards, bridgeSignal: deps.bridgeSignal ?? closed.signal });
  registerPeerAdminTools(ctx, {
    pairingsPath,
    ...config.device === void 0 ? {} : { device: config.device },
    ...config.maxReconnects === void 0 ? {} : { maxReconnects: config.maxReconnects }
  }, effectiveDeps);
  registerDeviceTools(ctx, {
    pairingsPath,
    ...config.device === void 0 ? {} : { device: config.device },
    ...config.maxReconnects === void 0 ? {} : { maxReconnects: config.maxReconnects }
  }, effectiveDeps);
  ctx.tools.register({
    name: "peer_status",
    annotations: { readOnlyHint: true },
    description: [
      "Handshake with a paired peer device and read its session latch: host identity, capabilities,",
      "exposure, target session id, execution state (latch, active descendants, pending remote asks),",
      "normalized status (idle/running/waiting_for_user/failed), last assistant text, pending question,",
      "and current model. Use it before peer_ask to confirm the peer and the session are reachable.",
      "The alias names the pairing (the member device in the fleet convention) and is the same string",
      'on both devices \u2014 it is NOT the target host name. Use alias "self" (or "local") for THIS host.',
      "With no alias or device it lists the known devices (id, name, online, workspaces, lastSeen)."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        alias: { type: "string", description: 'Pairing alias from the caller-role entries, or "self"/"local" for this host. Omit with device for the device list.' },
        device: { type: "string", description: "Alias OR device name form of `alias` (same semantics; compatibility)." }
      },
      required: []
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          alias: { type: "string" },
          peer: { type: "string" },
          endpoint: { type: "string" },
          device: { type: "string" },
          host: {
            type: "object",
            additionalProperties: false,
            properties: {
              device: { type: "string" },
              harnessVersion: { type: "string" },
              protocolVersion: { type: "number" },
              instanceId: { type: "string" },
              schemaDigest: { type: "string" },
              methodsDigest: { type: "string" },
              capabilities: { type: "array", items: { type: "string" } }
            },
            required: ["device", "harnessVersion", "protocolVersion", "capabilities"]
          },
          exposure: { type: "string" },
          sessionId: { type: "string" },
          bound: { type: "boolean" },
          latch: { type: "string" },
          latchSource: { type: "string" },
          status: { type: "string" },
          lastAssistantText: { type: "string" },
          pendingQuestion: questionSchema(),
          activeDescendants: { type: "number" },
          descendantsExact: { type: "boolean" },
          stopIntent: stopIntentSchema(),
          model: { type: "string" },
          lastTurnEnd: { type: "string" },
          pendingAsks: { type: "array", items: { type: "string" } },
          devices: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                id: { type: "string" },
                name: { type: "string" },
                alias: { type: "string" },
                online: { type: "boolean" },
                local: { type: "boolean" },
                workspaces: { type: "array", items: { type: "string" } },
                lastSeen: { type: "string" },
                error: failureSchema()
              },
              required: ["id", "name", "online"]
            }
          },
          note: { type: "string" },
          identity: deviceIdentitySchema(),
          snapshot: deviceSnapshotSchema(),
          error: failureSchema()
        },
        required: ["ok"]
      },
      render: (_args, value) => [{ type: "text", text: renderStatus(value) }]
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow5(args);
      const targetRaw = typeof request.alias === "string" && request.alias !== "" ? request.alias : typeof request.device === "string" && request.device !== "" ? request.device : void 0;
      if (targetRaw === void 0) {
        return await listDevicesStatus(pairingsPath, config, effectiveDeps, deviceProbeOptions);
      }
      const alias = requireAlias2(targetRaw);
      const { pairing, document } = resolveEntry(pairingsPath, alias);
      const client = makeClient4(pairing, config, document.device, effectiveDeps);
      const selfTarget = isLocalAlias(alias);
      const workerHost = config.device ?? (document.device !== "" ? document.device : localDeviceNameOf(pairingsPath, config, document));
      try {
        const handshake = await client.handshake();
        warnAskCapabilities(handshake, effectiveDeps, ["stop-intent"]);
        let bound = pairing.remoteSessionId !== void 0;
        let stateValue;
        try {
          stateValue = await client.state(targetOf(pairing));
          bound = true;
        } catch (error) {
          if (!(error instanceof PeerBridgeError) || error.code !== "peer/not-paired" && error.code !== "peer/not-found") throw error;
          bound = false;
        }
        const state = stateValue?.state;
        const pendingAsks = state?.pendingAsks ?? [];
        let transcriptStatus;
        let lastAssistantText;
        let pendingQuestion;
        if (handshake.capabilities.includes("transcript-tail") && bound) {
          try {
            const transcript = narrow5(await client.transcript({ target: targetOf(pairing) }));
            if (typeof transcript.status === "string") transcriptStatus = transcript.status;
            if (typeof transcript.lastAssistantText === "string") lastAssistantText = transcript.lastAssistantText;
            if (transcript.pendingQuestion !== void 0) pendingQuestion = narrow5(transcript.pendingQuestion);
          } catch {
          }
        }
        const status = transcriptStatus ?? statusFromLatch(state?.latch ?? "idle", pendingAsks, state?.lastTurnEnd?.reason);
        if (pendingQuestion === void 0) pendingQuestion = pendingQuestionOf(pendingAsks);
        const identity = selfTarget ? localDeviceIdentity(workerHost, alias) : remoteDeviceIdentity({
          workerHost,
          targetAlias: alias,
          targetDevice: handshake.hostDevice ?? pairing.peer,
          source: "peer.handshake"
        });
        const snapshot = selfTarget ? localPeerDeviceSnapshot(ctx, effectiveDeps, identity, {
          capabilities: handshake.capabilities,
          harnessVersion: handshake.harnessVersion,
          ...state?.latch === void 0 ? {} : { sessionLatch: state.latch }
        }) : remotePeerDeviceSnapshot({
          identity,
          online: true,
          capabilities: handshake.capabilities,
          ...state?.latch === void 0 ? {} : { sessionLatch: state.latch }
        });
        return {
          ok: true,
          alias,
          peer: targetNameOf(pairing),
          endpoint: endpointDescriptionOf(pairing),
          identity,
          snapshot,
          host: {
            device: handshake.hostDevice,
            harnessVersion: handshake.harnessVersion,
            protocolVersion: handshake.protocolVersion,
            instanceId: handshake.instanceId,
            schemaDigest: handshake.schemaDigest,
            ...handshake.methodsDigest === void 0 ? {} : { methodsDigest: handshake.methodsDigest },
            capabilities: [...handshake.capabilities]
          },
          exposure: stateValue?.target.exposure ?? pairing.exposure ?? "unknown",
          sessionId: stateValue?.target.sessionId ?? pairing.remoteSessionId ?? "",
          bound,
          latch: state?.latch ?? "unknown",
          latchSource: state?.source ?? "unknown",
          status,
          ...lastAssistantText === void 0 ? {} : { lastAssistantText },
          ...pendingQuestion === void 0 ? {} : { pendingQuestion },
          activeDescendants: state?.activeDescendants ?? 0,
          descendantsExact: state?.descendantsExact ?? false,
          ...state?.stopIntent === void 0 ? {} : { stopIntent: state.stopIntent },
          model: state?.model === void 0 ? "" : modelLabel(state.model),
          lastTurnEnd: state?.lastTurnEnd === void 0 ? "" : `turn ${String(state.lastTurnEnd.turn)} ${state.lastTurnEnd.reason}`,
          pendingAsks: pendingAsks.map(askSummary),
          note: bound ? "" : "alias is not bound to a session and the pairing pins no remoteSessionId \u2014 peer_ask creates one when the host pairing has a create block"
        };
      } catch (error) {
        const identity = selfTarget ? localDeviceIdentity(workerHost, alias) : remoteDeviceIdentity({
          workerHost,
          targetAlias: alias,
          targetDevice: pairing.peer,
          source: "peer.handshake"
        });
        return {
          ...failureFrom3(error, pairing.endpoint),
          alias,
          identity,
          snapshot: remotePeerDeviceSnapshot({ identity, online: false })
        };
      }
    }
  });
  ctx.tools.register({
    name: "peer_sessions",
    annotations: { readOnlyHint: true },
    description: [
      "List remote sessions on paired devices. Target any paired device by its alias OR its device name",
      '(e.g. "my-desktop"); with no target it walks every caller-role pairing (N devices). On hosts that',
      "advertise session-discovery this returns the host's own sessions the pairing is allowed to see \u2014",
      "human UI sessions included, with title, agent preset, model, cwd/workspace, running state, last",
      "activity, and observed participants \u2014 filtered by `query` and paginated with `cursor`/`limit`.",
      "Call peer_ask with sessionId to attach and prompt one of these. On older hosts it falls back to the",
      "bound-session listing (alias plus pinned/remoteSessionId). Read-only; an unreachable host is that",
      "device's row error."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", description: "Pairing alias OR device name to list. Omit to list every paired device." },
        alias: { type: "string", description: "Alias form of `device` (kept for compatibility)." },
        query: { type: "string", description: "Case-insensitive filter over title, cwd, workspace, preset, and session id." },
        archived: { type: "boolean", description: "When true, include archived chats (left out by default)." },
        includeArchived: { type: "boolean", description: "Alias of `archived`." },
        cursor: { type: "string", description: "Continuation cursor from a prior page (single-device listing)." },
        limit: { type: "number", description: "Rows for this page (default host page size)." }
      },
      required: []
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          device: { type: "string" },
          access: { type: "string" },
          nextCursor: { type: "string" },
          sessions: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                alias: { type: "string" },
                peer: { type: "string" },
                endpoint: { type: "string" },
                sessionId: { type: "string" },
                remoteSessionId: { type: "string" },
                exposure: { type: "string" },
                title: { type: "string" },
                agentPreset: { type: "string" },
                model: { type: "string" },
                cwd: { type: "string" },
                workspace: { type: "string" },
                running: { type: "boolean" },
                bound: { type: "boolean" },
                shared: { type: "boolean" },
                latch: { type: "string" },
                lastActivity: { type: "string" },
                participants: { type: "array", items: { type: "string" } },
                summary: { type: "string" },
                archived: { type: "boolean" },
                error: failureSchema()
              },
              required: ["alias", "peer"]
            }
          },
          note: { type: "string" },
          notes: { type: "array", items: { type: "string" } },
          error: failureSchema()
        },
        required: ["ok"]
      },
      render: (_args, value) => [{ type: "text", text: renderSessions(value) }]
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow5(args);
      const filterRaw = typeof request.device === "string" && request.device !== "" ? request.device : typeof request.alias === "string" && request.alias !== "" ? request.alias : void 0;
      const query = typeof request.query === "string" && request.query.trim() !== "" ? request.query.trim() : void 0;
      const includeArchived = request.archived === true || request.includeArchived === true;
      const cursor = typeof request.cursor === "string" && request.cursor !== "" ? request.cursor : void 0;
      const limit = typeof request.limit === "number" && Number.isSafeInteger(request.limit) && request.limit > 0 ? request.limit : void 0;
      let document;
      try {
        document = readPairingDocument(pairingsPath);
      } catch (error) {
        return { ok: false, device: "", sessions: [], error: badRequest4(errorText2(error)).error };
      }
      let targets;
      try {
        targets = listingTargets(pairingsPath, config, document, filterRaw);
      } catch (error) {
        return { ok: false, device: document.device, sessions: [], error: badRequest4(errorText2(error)).error };
      }
      const { dialable, offlineStickRows, deviceLabel } = targets;
      const works = await Promise.all(dialable.map(async (pairing) => {
        const base = {
          alias: pairing.alias,
          peer: targetNameOf(pairing),
          endpoint: endpointDescriptionOf(pairing),
          exposure: pairing.exposure ?? ""
        };
        const errorRow = (error) => ({
          ...base,
          sessionId: "",
          remoteSessionId: pairing.remoteSessionId ?? "",
          running: false,
          shared: false,
          participants: [],
          bound: false,
          summary: "",
          error
        });
        const runProbe = async (signal, reached) => {
          const client = makeClient4(pairing, config, document.device, effectiveDeps);
          const handshake = await client.handshake(signal);
          reached?.();
          if (handshake.capabilities.includes("session-discovery")) {
            const archivedIds = isLocalPairing(pairing) ? localArchivedSessionIds(ctx) : void 0;
            const targetRows = limit ?? 25;
            const rows = [];
            const seen = /* @__PURE__ */ new Set();
            let pageCursor = cursor;
            let pages = 0;
            let cutShort = false;
            let access2;
            let nextCursor2;
            for (; ; ) {
              if (pages >= FIND_MAX_PAGES) {
                cutShort = true;
                break;
              }
              pages += 1;
              const page = await client.sessions({
                alias: dialAlias(pairing),
                ...query === void 0 ? {} : { query },
                ...pageCursor === void 0 ? {} : { cursor: pageCursor },
                ...limit === void 0 ? {} : { limit }
              }, signal);
              if (access2 === void 0 && page.access !== void 0) access2 = page.access;
              nextCursor2 = page.nextCursor;
              for (const entry2 of page.sessions) {
                if (seen.has(entry2.sessionId)) continue;
                seen.add(entry2.sessionId);
                const entryRecord = narrow5(entry2);
                const archivedKnown = archivedIds !== void 0 || typeof entryRecord.archived === "boolean";
                const archived = archivedIds?.has(entry2.sessionId) === true || entryRecord.archived === true;
                if (archivedKnown && archived && !includeArchived) continue;
                if (rows.length >= targetRows) {
                  cutShort = true;
                  break;
                }
                rows.push({
                  ...base,
                  sessionId: entry2.sessionId,
                  remoteSessionId: pairing.remoteSessionId ?? (entry2.bound ? entry2.sessionId : ""),
                  exposure: handshake.capabilities.includes("session-discovery") ? base.exposure : base.exposure,
                  ...entry2.title === void 0 ? {} : { title: entry2.title },
                  ...entry2.agentPreset === void 0 ? {} : { agentPreset: entry2.agentPreset },
                  ...entry2.model === void 0 ? {} : { model: modelLabel(entry2.model) },
                  ...entry2.cwd === void 0 ? {} : { cwd: entry2.cwd },
                  ...entry2.workspaceTitle === void 0 && entry2.workspaceId === void 0 ? {} : { workspace: entry2.workspaceTitle ?? entry2.workspaceId },
                  running: entry2.running,
                  bound: entry2.bound,
                  shared: entry2.shared,
                  ...archivedKnown ? { archived } : {},
                  ...entry2.latch === void 0 ? {} : { latch: entry2.latch },
                  lastActivity: new Date(entry2.lastActivity).toISOString(),
                  participants: entry2.participants.map((participant) => participant.name === void 0 ? participant.kind : `${participant.kind}:${participant.name}${participant.device === void 0 ? "" : `@${participant.device}`}`),
                  summary: `${entry2.running ? "running" : entry2.latch ?? "idle"}${entry2.shared ? " \xB7 shared" : ""}${entry2.bound ? " \xB7 bound" : ""}${archivedKnown && archived ? " \xB7 archived" : ""}`
                });
              }
              if (rows.length >= targetRows) break;
              if (page.nextCursor === void 0) break;
              pageCursor = page.nextCursor;
            }
            if (rows.length === 0 && nextCursor2 === void 0) {
              rows.push({ ...base, sessionId: "", remoteSessionId: "", bound: false, running: false, shared: false, participants: [], summary: "no visible sessions" });
            }
            return {
              alias: pairing.alias,
              rows,
              ...access2 === void 0 ? {} : { access: access2 },
              ...nextCursor2 === void 0 ? {} : { nextCursor: nextCursor2 },
              ...cutShort ? { note: `listing stopped after ${String(pages)} pages; more sessions may exist` } : {}
            };
          }
          warnAskCapabilities(handshake, effectiveDeps, ["session-discovery"]);
          const listed = await client.list({}, signal);
          const entry = listed.pairings.find((candidate) => candidate.alias === dialAlias(pairing));
          return {
            alias: pairing.alias,
            rows: [{
              ...base,
              sessionId: entry?.sessionId ?? "",
              remoteSessionId: pairing.remoteSessionId ?? entry?.sessionId ?? "",
              exposure: entry?.exposure ?? base.exposure,
              bound: entry?.bound ?? false,
              running: false,
              shared: false,
              participants: [],
              ...entry?.latch === void 0 ? {} : { latch: entry.latch },
              ...entry?.lastActivity === void 0 ? {} : { lastActivity: new Date(entry.lastActivity).toISOString() },
              summary: entry === void 0 ? "the host lists no pairing under this alias" : entry.summary
            }]
          };
        };
        if (filterRaw !== void 0) {
          try {
            return await runProbe(void 0);
          } catch (error) {
            return { alias: pairing.alias, rows: [errorRow(failureFrom3(error, pairing.endpoint).error)] };
          }
        }
        const outcome = await probePairingWithinBudget(pairing, deviceProbeOptions, runProbe);
        return outcome.ok ? outcome.value : { alias: pairing.alias, rows: [errorRow(outcome.error)] };
      }));
      const sessions = [];
      let access;
      let nextCursor;
      const notes = [];
      for (const work of works) {
        if (access === void 0 && work.access !== void 0) access = work.access;
        if (dialable.length === 1 && nextCursor === void 0 && work.nextCursor !== void 0) nextCursor = work.nextCursor;
        if (work.note !== void 0) notes.push(`${work.alias}: ${work.note}`);
        sessions.push(...work.rows);
      }
      sessions.push(...offlineStickRows);
      const fallbackNote = notes.length > 0 ? void 0 : dialable.length > 1 && nextCursor === void 0 ? "pagination cursor is per-device; target one device to page a long listing" : sessions.length === 0 ? "no paired devices and no sessions on this host" : void 0;
      return {
        ok: true,
        device: deviceLabel,
        ...access === void 0 ? {} : { access },
        sessions,
        ...nextCursor === void 0 ? {} : { nextCursor },
        ...notes.length === 0 ? {} : { note: notes.join("; "), notes },
        ...fallbackNote === void 0 ? {} : { note: fallbackNote }
      };
    }
  });
  ctx.tools.register({
    name: "peer_find",
    annotations: { readOnlyHint: true },
    description: [
      "Find the remote Session your human intends on a paired device. This is peer_sessions narrowed to a",
      "decision: search the host's visible Sessions by `query` (title, cwd, workspace, preset, session id)",
      "and optionally `running`, then attach with peer_ask sessionId or create a fresh one with peer_create.",
      "Access follows the pair exposure: debug/user pairs see every Session, answer-only pairs only shared",
      "ones. Read-only."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", description: "Pairing alias OR device name to search. Omit to search every paired device." },
        alias: { type: "string", description: "Alias form of `device` (compatibility)." },
        query: { type: "string", description: "Case-insensitive filter over title, cwd, workspace, preset, and session id." },
        title: { type: "string", description: "Case-insensitive filter over the session title." },
        workspace: { type: "string", description: "Case-insensitive filter over workspace title, workspace id, or cwd." },
        preset: { type: "string", description: "Case-insensitive filter over the agent preset." },
        content: { type: "string", description: "Search message content where the target supports it (local session search; remote hosts that advertise session-search)." },
        message: { type: "string", description: "Alias of `content`." },
        running: { type: "boolean", description: "When true, return only Sessions that are running right now." },
        archived: { type: "boolean", description: "When true, include archived chats (left out by default)." },
        includeArchived: { type: "boolean", description: "Alias of `archived`." },
        limit: { type: "number", description: "Maximum rows per device (host page limit, at most 100)." }
      },
      required: []
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          device: { type: "string" },
          access: { type: "string" },
          sessions: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                alias: { type: "string" },
                peer: { type: "string" },
                endpoint: { type: "string" },
                sessionId: { type: "string" },
                remoteSessionId: { type: "string" },
                exposure: { type: "string" },
                title: { type: "string" },
                agentPreset: { type: "string" },
                model: { type: "string" },
                cwd: { type: "string" },
                workspace: { type: "string" },
                running: { type: "boolean" },
                bound: { type: "boolean" },
                shared: { type: "boolean" },
                latch: { type: "string" },
                lastActivity: { type: "string" },
                participants: { type: "array", items: { type: "string" } },
                summary: { type: "string" },
                archived: { type: "boolean" },
                error: failureSchema()
              },
              required: ["alias", "peer"]
            }
          },
          note: { type: "string" },
          notes: { type: "array", items: { type: "string" } },
          error: failureSchema()
        },
        required: ["ok"]
      },
      render: (_args, value) => [{ type: "text", text: renderSessions(value) }]
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow5(args);
      const filterRaw = typeof request.device === "string" && request.device !== "" ? request.device : typeof request.alias === "string" && request.alias !== "" ? request.alias : void 0;
      const query = typeof request.query === "string" && request.query.trim() !== "" ? request.query.trim() : void 0;
      const titleFilter = nonEmptyTextOf("title", request.title);
      if (titleFilter !== void 0 && !titleFilter.ok) return badRequest4(titleFilter.message);
      const workspaceFilter = nonEmptyTextOf("workspace", request.workspace);
      if (workspaceFilter !== void 0 && !workspaceFilter.ok) return badRequest4(workspaceFilter.message);
      const presetFilter = nonEmptyTextOf("preset", request.preset);
      if (presetFilter !== void 0 && !presetFilter.ok) return badRequest4(presetFilter.message);
      const contentFilter = nonEmptyTextOf("content", request.content) ?? nonEmptyTextOf("message", request.message);
      if (contentFilter !== void 0 && !contentFilter.ok) return badRequest4(contentFilter.message);
      const runningOnly = request.running === true;
      const includeArchived = request.archived === true || request.includeArchived === true;
      const limit = typeof request.limit === "number" && Number.isSafeInteger(request.limit) && request.limit > 0 ? request.limit : void 0;
      let document;
      try {
        document = readPairingDocument(pairingsPath);
      } catch (error) {
        return { ok: false, device: "", sessions: [], error: badRequest4(errorText2(error)).error };
      }
      let targets;
      try {
        targets = listingTargets(pairingsPath, config, document, filterRaw);
      } catch (error) {
        return { ok: false, device: document.device, sessions: [], error: badRequest4(errorText2(error)).error };
      }
      const { dialable, offlineStickRows, deviceLabel } = targets;
      const works = await Promise.all(dialable.map(async (pairing) => {
        const base = { alias: pairing.alias, peer: targetNameOf(pairing), endpoint: endpointDescriptionOf(pairing), exposure: pairing.exposure ?? "" };
        const errorRow = (error) => ({
          ...base,
          sessionId: "",
          remoteSessionId: pairing.remoteSessionId ?? "",
          running: false,
          shared: false,
          participants: [],
          bound: false,
          summary: "",
          error
        });
        const runProbe = async (signal, reached) => {
          const client = makeClient4(pairing, config, document.device, effectiveDeps);
          const handshake = await client.handshake(signal);
          reached?.();
          if (!handshake.capabilities.includes("session-discovery")) {
            if (contentFilter?.ok === true) {
              return { alias: pairing.alias, rows: [errorRow({ code: "peer/capability-missing", message: "content search not available on this target" })] };
            }
            const listed = await client.list({}, signal);
            const entry = listed.pairings.find((candidate) => candidate.alias === dialAlias(pairing));
            if (runningOnly) return { alias: pairing.alias, rows: [] };
            return {
              alias: pairing.alias,
              rows: [{
                ...base,
                sessionId: entry?.sessionId ?? "",
                remoteSessionId: pairing.remoteSessionId ?? entry?.sessionId ?? "",
                exposure: entry?.exposure ?? base.exposure,
                bound: entry?.bound ?? false,
                running: false,
                shared: false,
                participants: [],
                ...entry?.latch === void 0 ? {} : { latch: entry.latch },
                summary: entry?.summary ?? "the host lists no pairing under this alias"
              }]
            };
          }
          let contentIds;
          if (contentFilter?.ok === true) {
            if (isLocalPairing(pairing)) {
              const found = await localSearchSessionIds(ctx, contentFilter.value);
              if ("failure" in found) return { alias: pairing.alias, rows: [errorRow(found.failure)] };
              contentIds = found.ids;
            } else if (handshake.capabilities.includes("session-search")) {
              const found = narrow5(await client.callNamespace("peer", "searchSessions", { alias: dialAlias(pairing), query: contentFilter.value }, signal));
              const ids = Array.isArray(found.sessionIds) ? found.sessionIds : [];
              contentIds = new Set(ids.filter((id) => typeof id === "string"));
            } else {
              return { alias: pairing.alias, rows: [errorRow({ code: "peer/capability-missing", message: `content search not available on ${targetNameOf(pairing)}` })] };
            }
          }
          const archivedIds = isLocalPairing(pairing) ? localArchivedSessionIds(ctx) : void 0;
          const targetRows = limit ?? FIND_PAGE_SIZE;
          const rows = [];
          const seen = /* @__PURE__ */ new Set();
          let cursor;
          let pages = 0;
          let cutShort = false;
          let access2;
          for (; ; ) {
            if (pages >= FIND_MAX_PAGES) {
              cutShort = true;
              break;
            }
            pages += 1;
            const page = await client.sessions({
              alias: dialAlias(pairing),
              ...query === void 0 ? {} : { query },
              ...cursor === void 0 ? {} : { cursor },
              limit: FIND_PAGE_SIZE
            }, signal);
            if (access2 === void 0 && page.access !== void 0) access2 = page.access;
            for (const entry of page.sessions) {
              if (seen.has(entry.sessionId)) continue;
              seen.add(entry.sessionId);
              const entryRecord = narrow5(entry);
              const archivedKnown = archivedIds !== void 0 || typeof entryRecord.archived === "boolean";
              const archived = archivedIds?.has(entry.sessionId) === true || entryRecord.archived === true;
              if (archivedKnown && archived && !includeArchived) continue;
              if (runningOnly && !entry.running) continue;
              if (titleFilter?.ok === true && !(entry.title ?? "").toLowerCase().includes(titleFilter.value.toLowerCase())) continue;
              if (workspaceFilter?.ok === true) {
                const haystack = `${entry.workspaceTitle ?? ""} ${entry.workspaceId ?? ""} ${entry.cwd ?? ""}`.toLowerCase();
                if (!haystack.includes(workspaceFilter.value.toLowerCase())) continue;
              }
              if (presetFilter?.ok === true && !(entry.agentPreset ?? "").toLowerCase().includes(presetFilter.value.toLowerCase())) continue;
              if (contentIds !== void 0 && !contentIds.has(entry.sessionId)) continue;
              if (rows.length >= targetRows) {
                cutShort = true;
                break;
              }
              rows.push({
                ...base,
                sessionId: entry.sessionId,
                remoteSessionId: pairing.remoteSessionId ?? (entry.bound ? entry.sessionId : ""),
                ...entry.title === void 0 ? {} : { title: entry.title },
                ...entry.agentPreset === void 0 ? {} : { agentPreset: entry.agentPreset },
                ...entry.model === void 0 ? {} : { model: modelLabel(entry.model) },
                ...entry.cwd === void 0 ? {} : { cwd: entry.cwd },
                ...entry.workspaceTitle === void 0 && entry.workspaceId === void 0 ? {} : { workspace: entry.workspaceTitle ?? entry.workspaceId },
                running: entry.running,
                bound: entry.bound,
                shared: entry.shared,
                ...archivedKnown ? { archived } : {},
                ...entry.latch === void 0 ? {} : { latch: entry.latch },
                lastActivity: new Date(entry.lastActivity).toISOString(),
                participants: entry.participants.map((participant) => participant.name === void 0 ? participant.kind : `${participant.kind}:${participant.name}${participant.device === void 0 ? "" : `@${participant.device}`}`),
                summary: `${entry.running ? "running" : entry.latch ?? "idle"}${entry.shared ? " \xB7 shared" : ""}${entry.bound ? " \xB7 bound" : ""}${archivedKnown && archived ? " \xB7 archived" : ""}`
              });
            }
            if (rows.length >= targetRows) {
              if (page.nextCursor !== void 0) cutShort = true;
              break;
            }
            if (page.nextCursor === void 0) break;
            cursor = page.nextCursor;
          }
          if (pages >= FIND_MAX_PAGES && cursor !== void 0) cutShort = true;
          return {
            alias: pairing.alias,
            rows,
            ...access2 === void 0 ? {} : { access: access2 },
            ...cutShort ? { note: `search stopped after ${String(pages)} pages; more sessions may match` } : {}
          };
        };
        if (filterRaw !== void 0) {
          try {
            return await runProbe(void 0);
          } catch (error) {
            return { alias: pairing.alias, rows: [errorRow(failureFrom3(error, pairing.endpoint).error)] };
          }
        }
        const outcome = await probePairingWithinBudget(pairing, deviceProbeOptions, runProbe);
        return outcome.ok ? outcome.value : { alias: pairing.alias, rows: [errorRow(outcome.error)] };
      }));
      const sessions = [];
      let access;
      const notes = [];
      for (const work of works) {
        if (access === void 0 && work.access !== void 0) access = work.access;
        if (work.note !== void 0) notes.push(`${work.alias}: ${work.note}`);
        sessions.push(...work.rows);
      }
      sessions.push(...offlineStickRows);
      return {
        ok: true,
        device: deviceLabel,
        ...access === void 0 ? {} : { access },
        sessions,
        ...notes.length === 0 ? {} : { note: notes.join("; "), notes }
      };
    }
  });
  ctx.tools.register({
    name: "peer_create",
    description: [
      "Create (or adopt) a Session on a paired device as the user would, without prompting it yet. The",
      "host assigns the Workspace from the cwd exactly like a user-created Session, titles it from the first",
      "prompt, and lists it in the target's normal sidebar and TUI. Pass cwd/workspaceId, an agent preset,",
      "and optionally a provider/model/chain route. Feed the returned sessionId to peer_ask."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", description: "Pairing alias OR device name that exposes a create block." },
        alias: { type: "string", description: "Alias form of `device` (compatibility)." },
        requestId: { type: "string", description: "Idempotency key; a retry with the same payload replays the same Session." },
        sessionId: { type: "string", description: "Adopt this existing Session instead of creating a new one (must already be bound to the alias)." },
        workspaceId: { type: "string", description: "Existing Workspace to create the Session in." },
        cwd: { type: "string", description: "Working directory; the host derives the Workspace from it." },
        preset: { type: "string", description: "Agent preset to compose the Session with." },
        provider: { type: "string", description: "Provider route to pin (with model)." },
        model: { type: "string", description: "Model id to pin (with provider)." },
        chain: { type: "string", description: "Model-group id the Session carries." },
        reasoningEffort: { type: "string", description: "Reasoning effort for the pinned route." },
        title: { type: "string", description: "Title for a freshly created Session (ignored when adopting)." },
        maxTotalTokens: { type: "number", description: "Token ceiling for the Session." }
      },
      required: []
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          alias: { type: "string" },
          peer: { type: "string" },
          endpoint: { type: "string" },
          sessionId: { type: "string" },
          created: { type: "boolean" },
          replayed: { type: "boolean" },
          requestId: { type: "string" },
          note: { type: "string" },
          error: failureSchema()
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const record2 = narrow5(value);
        if (record2.ok !== true) {
          const error = narrow5(record2.error);
          return [{ type: "text", text: `peer_create failed [${String(error.code ?? "unknown")}]: ${String(error.message ?? "")}` }];
        }
        return [{
          type: "text",
          text: `peer_create: ${record2.created === true ? "created" : "adopted"} ${String(record2.sessionId)} on ${String(record2.alias)}${record2.replayed === true ? " (replayed)" : ""}${typeof record2.note === "string" && record2.note !== "" ? ` \u2014 ${record2.note}` : ""}`
        }];
      }
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const request = narrow5(args);
      let alias;
      try {
        alias = requireAlias2(typeof request.device === "string" && request.device !== "" ? request.device : request.alias);
      } catch (error) {
        return failureFrom3(error, "");
      }
      const text2 = (key) => typeof request[key] === "string" && request[key] !== "" ? request[key] : void 0;
      const requestId = text2("requestId") ?? `peer-bridge-create-${randomUUID2()}`;
      const sessionId = text2("sessionId");
      const workspaceId = text2("workspaceId");
      const cwd = text2("cwd");
      const preset = text2("preset");
      const provider = text2("provider");
      const model = text2("model");
      const chain = text2("chain");
      const reasoningEffort = text2("reasoningEffort");
      const title = text2("title");
      const maxTotalTokens = typeof request.maxTotalTokens === "number" && Number.isSafeInteger(request.maxTotalTokens) && request.maxTotalTokens > 0 ? request.maxTotalTokens : void 0;
      const { pairing, document } = resolveEntry(pairingsPath, alias);
      const client = makeClient4(pairing, config, document.device, effectiveDeps);
      try {
        const value = await client.create({
          alias: dialAlias(pairing),
          participant: participantOf(config, document, pairing),
          requestId,
          ...sessionId === void 0 ? {} : { sessionId },
          ...workspaceId === void 0 ? {} : { workspaceId },
          ...cwd === void 0 ? {} : { cwd },
          ...preset === void 0 ? {} : { agentPreset: preset },
          ...provider === void 0 ? {} : { provider },
          ...model === void 0 ? {} : { model },
          ...chain === void 0 ? {} : { chain },
          ...reasoningEffort === void 0 ? {} : { reasoningEffort },
          ...title === void 0 ? {} : { title },
          ...maxTotalTokens === void 0 ? {} : { maxTotalTokens }
        });
        return {
          ok: true,
          alias,
          peer: pairing.peer,
          endpoint: pairing.endpoint,
          sessionId: value.target.sessionId,
          created: value.created,
          replayed: value.replayed === true,
          requestId,
          note: "prompt it with peer_ask sessionId; its title, workspace, and live state follow user-session rules on the target"
        };
      } catch (error) {
        return { ...failureFrom3(error, pairing.endpoint), alias, peer: pairing.peer, endpoint: pairing.endpoint, requestId };
      }
    }
  });
  ctx.tools.register({
    name: "peer_read",
    annotations: { readOnlyHint: true },
    description: [
      "Read the bounded transcript tail of a peer session plus its normalized status",
      "(idle/running/waiting_for_user/failed), last assistant text, and pending question.",
      "Use it to check what a session created or prompted with peer_create/peer_ask has done.",
      'Address a paired device by alias/device, or THIS host with alias "self" (or "local").',
      "Read-only."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        alias: { type: "string", description: 'Pairing alias or device name; "self"/"local" targets this host.' },
        device: { type: "string", description: "Alias form of `alias` (compatibility)." },
        sessionId: { type: "string", description: "Specific Session to read (default: the alias-pinned or peer-created Session)." },
        session: { type: "string", description: "Session title/name to resolve instead of sessionId; an ambiguous name returns the candidates." },
        limit: { type: "number", description: "Recent messages to return (1..100, default 20)." },
        maxChars: { type: "number", description: "Maximum characters kept per message (64..65536, default 4000)." },
        before: { type: "number", description: "History paging: return messages strictly before this event sequence (exclusive; use nextCursor from a prior page)." },
        cursor: { type: "string", description: "Alias of `before` (the nextCursor string from a prior page)." }
      },
      required: []
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          alias: { type: "string" },
          endpoint: { type: "string" },
          sessionId: { type: "string" },
          status: { type: "string" },
          latch: { type: "string" },
          lastAssistantText: { type: "string" },
          pendingQuestion: questionSchema(),
          messages: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                role: { type: "string" },
                text: { type: "string" },
                turn: { type: "number" },
                time: { type: "number" },
                truncated: { type: "boolean" }
              },
              required: ["role", "text"]
            }
          },
          hasMore: { type: "boolean" },
          nextCursor: { type: "string" },
          currentStep: { type: "string" },
          runningTools: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                name: { type: "string" },
                status: { type: "string" },
                argumentPreview: { type: "string" }
              },
              required: ["name"]
            }
          },
          subagents: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                sessionId: { type: "string" },
                label: { type: "string" },
                state: { type: "string" },
                latestOutput: { type: "string" }
              },
              required: ["sessionId", "state"]
            }
          },
          results: { type: "array", items: { type: "string" } },
          liveDetails: { type: "boolean" },
          note: { type: "string" },
          error: failureSchema()
        },
        required: ["ok"]
      },
      render: (_args, value) => [{ type: "text", text: renderRead(value) }]
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow5(args);
      const targetRaw = typeof request.alias === "string" && request.alias !== "" ? request.alias : typeof request.device === "string" && request.device !== "" ? request.device : void 0;
      if (targetRaw === void 0) return badRequest4('peer_read needs alias (or device); use "self" for this host');
      const alias = requireAlias2(targetRaw);
      const sessionIdArg = typeof request.sessionId === "string" && request.sessionId !== "" ? request.sessionId : void 0;
      const sessionNameArg = nonEmptyTextOf("session", request.session);
      if (sessionNameArg !== void 0 && !sessionNameArg.ok) return badRequest4(sessionNameArg.message);
      const limit = typeof request.limit === "number" && Number.isSafeInteger(request.limit) && request.limit > 0 ? request.limit : void 0;
      const maxChars = typeof request.maxChars === "number" && Number.isSafeInteger(request.maxChars) && request.maxChars > 0 ? request.maxChars : void 0;
      const beforeRaw = request.before ?? request.cursor;
      const before = typeof beforeRaw === "number" && Number.isSafeInteger(beforeRaw) && beforeRaw > 0 ? beforeRaw : typeof beforeRaw === "string" && /^\d+$/u.test(beforeRaw) ? Number(beforeRaw) : void 0;
      if (beforeRaw !== void 0 && before === void 0) return badRequest4("before/cursor must be a positive integer sequence");
      let resolved;
      try {
        resolved = resolveEntry(pairingsPath, alias);
      } catch (error) {
        return failureFrom3(error, LOCAL_ENDPOINT);
      }
      const { pairing, document } = resolved;
      const client = makeClient4(pairing, config, document.device, effectiveDeps);
      try {
        const handshake = await client.handshake();
        const gap = capabilityGap(handshake.capabilities, "transcript-tail");
        if (gap !== void 0) return { ...gap, alias, endpoint: endpointDescriptionOf(pairing) };
        let sessionId = sessionIdArg;
        if (sessionId === void 0 && sessionNameArg?.ok === true) {
          const named = await resolveSessionName(client, pairing, sessionNameArg.value);
          if (!named.ok) return badRequest4(named.message);
          sessionId = named.sessionId;
        }
        const target = sessionId === void 0 ? targetOf(pairing) : { kind: "session", sessionId };
        const value = narrow5(await client.transcript({
          target,
          ...limit === void 0 ? {} : { limit },
          ...maxChars === void 0 ? {} : { maxChars }
        }));
        const targetRecord = narrow5(value.target);
        const resolvedSessionId = typeof targetRecord.sessionId === "string" ? targetRecord.sessionId : "";
        let messages = [];
        let hasMore = false;
        let nextCursor;
        try {
          const page = await readMessagePage(client, target, before, limit ?? 20, maxChars ?? 4e3);
          messages = page.messages;
          hasMore = page.hasMore;
          nextCursor = page.nextCursor;
          if (messages.length === 0 && before === void 0 && Array.isArray(value.messages) && value.messages.length > 0) {
            messages = value.messages;
            hasMore = value.hasMore === true;
          }
        } catch {
          messages = Array.isArray(value.messages) ? value.messages : [];
          hasMore = value.hasMore === true;
        }
        let digest;
        const debugAdvertised = handshake.capabilities.includes("debug-surface");
        if (isLocalPairing(pairing)) {
          digest = await localDigestOf(ctx, resolvedSessionId);
        } else if (debugAdvertised) {
          try {
            digest = narrow5(narrow5(await client.debugDigest({ target, recentTools: 20 })).digest);
          } catch {
            digest = void 0;
          }
        }
        const digestState = narrow5(digest?.state);
        const recentToolCalls = Array.isArray(digest?.recentToolCalls) ? digest.recentToolCalls : [];
        const runningTools = recentToolCalls.filter((call) => call.status === "running").map((call) => ({
          name: String(call.tool ?? ""),
          status: "running",
          ...typeof call.argumentPreview === "string" ? { argumentPreview: call.argumentPreview } : {}
        }));
        const subagentTree = Array.isArray(digest?.subagentTree) ? digest.subagentTree : [];
        const subagents = subagentTree.map((child) => {
          const childId = String(child.childSessionId ?? "");
          const latest = isLocalPairing(pairing) ? localChildLatestOutput(ctx, childId) : void 0;
          return {
            sessionId: childId,
            ...typeof child.preset === "string" ? { label: child.preset } : {},
            state: String(child.status ?? "unknown"),
            ...latest !== void 0 ? { latestOutput: latest } : typeof child.queryPreview === "string" ? { latestOutput: child.queryPreview } : {}
          };
        });
        const lastTool = recentToolCalls.at(-1);
        const currentStep = runningTools.length > 0 ? `running ${runningTools.map((tool) => tool.name).join(", ")}` : lastTool !== void 0 ? `last tool ${String(lastTool.tool ?? "")} (${String(lastTool.status ?? "unknown")})` : typeof digestState.latch === "string" ? `latch ${digestState.latch}` : "";
        const results = messages.filter((message) => message.role === "assistant" && typeof message.text === "string").map((message) => String(message.text));
        return {
          ok: true,
          alias,
          endpoint: endpointDescriptionOf(pairing),
          sessionId: resolvedSessionId,
          status: typeof value.status === "string" ? value.status : "idle",
          latch: typeof value.latch === "string" ? value.latch : "unknown",
          lastAssistantText: typeof value.lastAssistantText === "string" ? value.lastAssistantText : "",
          ...value.pendingQuestion === void 0 ? {} : { pendingQuestion: value.pendingQuestion },
          messages,
          hasMore,
          ...nextCursor === void 0 ? {} : { nextCursor },
          ...currentStep === "" ? {} : { currentStep },
          runningTools,
          subagents,
          results,
          liveDetails: digest !== void 0,
          ...digest === void 0 && !isLocalPairing(pairing) ? {
            note: debugAdvertised ? "status and messages are complete; the live step, running tools and sub-agents are left out because debug access is off for this device (optional: Connections \u2192 device \u2192 Advanced on that device)" : "live step, running tools and sub-agents need debug access on this target; returned status and transcript only"
          } : {}
        };
      } catch (error) {
        return failureFrom3(error, pairing.endpoint);
      }
    }
  });
  ctx.tools.register({
    name: "peer_peek",
    annotations: { readOnlyHint: true },
    description: [
      "Ask a question ABOUT a chat without touching it: calls the target's sideChat.ask (a read-only side",
      "agent with the whole session in reach) and returns its answer plus the point of the chat it is based",
      "on. It never writes to, queues in, or interrupts the target chat. When the target does not offer a",
      "side chat, it falls back to the bounded state and transcript tail from peer_read and says so.",
      "Use peer_peek to understand a running or finished chat; use peer_ask to actually message it."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        alias: { type: "string", description: 'Pairing alias or device name; "self"/"local" targets this host.' },
        device: { type: "string", description: "Alias form of `alias` (compatibility)." },
        sessionId: { type: "string", description: "Session to ask about (default: the alias-pinned Session)." },
        session: { type: "string", description: "Session title/name to resolve instead of sessionId; an ambiguous name returns the candidates." },
        question: { type: "string", description: "The question about the chat." },
        threadId: { type: "string", description: "Continue an existing side-chat thread." },
        provider: { type: "string", description: "Provider for the side chat (default: the target's free model group)." },
        model: { type: "string", description: "Model for the side chat." },
        effort: { type: "string", description: "Reasoning effort for the side chat." }
      },
      required: ["question"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          alias: { type: "string" },
          endpoint: { type: "string" },
          sessionId: { type: "string" },
          sideChat: { type: "boolean" },
          threadId: { type: "string" },
          answer: { type: "string" },
          provider: { type: "string" },
          model: { type: "string" },
          asOfSeq: { type: "number" },
          asOf: {},
          running: { type: "boolean" },
          mainChatStatus: { type: "string" },
          mainChatRunning: { type: "boolean" },
          status: { type: "string" },
          latch: { type: "string" },
          lastAssistantText: { type: "string" },
          pendingQuestion: questionSchema(),
          messages: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                role: { type: "string" },
                text: { type: "string" },
                turn: { type: "number" },
                time: { type: "number" },
                truncated: { type: "boolean" }
              },
              required: ["role", "text"]
            }
          },
          hasMore: { type: "boolean" },
          note: { type: "string" },
          error: failureSchema()
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const record2 = narrow5(value);
        if (record2.ok !== true) {
          const error = narrow5(record2.error);
          return [{ type: "text", text: `peer_peek failed [${String(error.code ?? "unknown")}]: ${String(error.message ?? "")}${typeof error.hint === "string" && error.hint !== "" ? ` \u2014 ${error.hint}` : ""}` }];
        }
        if (record2.sideChat === true) {
          const basis = record2.asOfSeq === void 0 ? "" : ` (as of seq ${String(record2.asOfSeq)}${record2.asOf === void 0 ? "" : `, ${String(record2.asOf)}`})`;
          const states = [
            record2.running === true ? "side-chat thread still running" : "",
            record2.mainChatRunning === true ? "main chat is running" : ""
          ].filter((part) => part !== "");
          return [{
            type: "text",
            text: `side chat on ${String(record2.alias)} session ${String(record2.sessionId)}${record2.provider === void 0 ? "" : ` via ${String(record2.provider)}/${String(record2.model ?? "")}`}${basis}:
${String(record2.answer ?? "")}${states.length === 0 ? "" : `
(${states.join("; ")})`}`
          }];
        }
        return [{ type: "text", text: `no side chat available on ${String(record2.alias)}; the question was NOT answered. Returned bounded state and transcript tail.
${renderRead({ ...record2, ok: true })}` }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow5(args);
      const targetRaw = typeof request.alias === "string" && request.alias !== "" ? request.alias : typeof request.device === "string" && request.device !== "" ? request.device : void 0;
      if (targetRaw === void 0) return badRequest4('peer_peek needs alias (or device); use "self" for this host');
      const alias = requireAlias2(targetRaw);
      const question = typeof request.question === "string" ? request.question.trim() : "";
      if (question === "") return badRequest4("peer_peek needs a non-empty question");
      const sessionIdArg = typeof request.sessionId === "string" && request.sessionId !== "" ? request.sessionId : void 0;
      const sessionNameArg = nonEmptyTextOf("session", request.session);
      if (sessionNameArg !== void 0 && !sessionNameArg.ok) return badRequest4(sessionNameArg.message);
      const threadId = nonEmptyTextOf("threadId", request.threadId);
      if (threadId !== void 0 && !threadId.ok) return badRequest4(threadId.message);
      const provider = nonEmptyTextOf("provider", request.provider);
      if (provider !== void 0 && !provider.ok) return badRequest4(provider.message);
      const model = nonEmptyTextOf("model", request.model);
      if (model !== void 0 && !model.ok) return badRequest4(model.message);
      const effort = nonEmptyTextOf("effort", request.effort);
      if (effort !== void 0 && !effort.ok) return badRequest4(effort.message);
      let resolved;
      try {
        resolved = resolveEntry(pairingsPath, alias);
      } catch (error) {
        return failureFrom3(error, LOCAL_ENDPOINT);
      }
      const { pairing, document } = resolved;
      const client = makeClient4(pairing, config, document.device, effectiveDeps);
      try {
        let sessionId = sessionIdArg;
        if (sessionId === void 0 && sessionNameArg?.ok === true) {
          const named = await resolveSessionName(client, pairing, sessionNameArg.value);
          if (!named.ok) return badRequest4(named.message);
          sessionId = named.sessionId;
        }
        if (sessionId === void 0) {
          if (pairing.remoteSessionId !== void 0) sessionId = pairing.remoteSessionId;
          else {
            const state = narrow5(await client.state(targetOf(pairing)));
            const targetRecord = narrow5(state.target);
            if (typeof targetRecord.sessionId === "string") sessionId = targetRecord.sessionId;
          }
        }
        if (sessionId === void 0) return badRequest4("peer_peek could not resolve a session id on this target");
        const askRequest = {
          sessionId,
          question,
          ...threadId?.ok === true ? { threadId: threadId.value } : {},
          ...provider?.ok === true ? { provider: provider.value } : {},
          ...model?.ok === true ? { model: model.value } : {},
          ...effort?.ok === true ? { effort: effort.value } : {}
        };
        try {
          const value = narrow5(isLocalPairing(pairing) ? await client.callNamespace("sideChat", "ask", askRequest) : await peekRemote(client, { ...askRequest, participant: participantOf(config, document, pairing) }));
          let mainChatStatus;
          let mainChatRunning;
          try {
            const stateValue = narrow5(await client.state({ kind: "session", sessionId }));
            const state = narrow5(stateValue.state);
            const pendingAsks = Array.isArray(state.pendingAsks) ? state.pendingAsks : [];
            const lastTurnEnd = narrow5(state.lastTurnEnd);
            mainChatStatus = statusFromLatch(
              typeof state.latch === "string" ? state.latch : "idle",
              pendingAsks,
              typeof lastTurnEnd.reason === "string" ? lastTurnEnd.reason : void 0
            );
            mainChatRunning = mainChatStatus === "running";
          } catch {
          }
          return {
            ok: true,
            alias,
            endpoint: endpointDescriptionOf(pairing),
            sessionId,
            sideChat: true,
            ...typeof value.threadId === "string" ? { threadId: value.threadId } : {},
            answer: typeof value.answer === "string" ? value.answer : "",
            ...typeof value.provider === "string" ? { provider: value.provider } : {},
            ...typeof value.model === "string" ? { model: value.model } : {},
            ...typeof value.asOfSeq === "number" ? { asOfSeq: value.asOfSeq } : {},
            ...value.asOf === void 0 ? {} : { asOf: value.asOf },
            ...typeof value.running === "boolean" ? { running: value.running } : {},
            ...mainChatStatus === void 0 ? {} : { mainChatStatus },
            ...mainChatRunning === void 0 ? {} : { mainChatRunning }
          };
        } catch (error) {
          if (error instanceof PeerBridgeError && error.code.startsWith("side-chat/")) {
            return {
              ok: false,
              alias,
              endpoint: endpointDescriptionOf(pairing),
              sessionId,
              error: { code: error.code, message: error.message, hint: sideChatHint(error.code) }
            };
          }
          const unavailable = error instanceof PeerBridgeError && (error.code === "peer/unavailable" || error.code === "gateway/lookup-not-found" || error.code === "gateway/not-found" || error.code === "peer/capability-missing" || error.details.reason === "namespace-unavailable");
          if (!unavailable) return failureFrom3(error, pairing.endpoint);
          const target = { kind: "session", sessionId };
          const value = narrow5(await client.transcript({ target, limit: 20, maxChars: 4e3 }));
          const targetRecord = narrow5(value.target);
          return {
            ok: true,
            alias,
            endpoint: endpointDescriptionOf(pairing),
            sessionId: typeof targetRecord.sessionId === "string" ? targetRecord.sessionId : sessionId,
            sideChat: false,
            answer: "",
            status: typeof value.status === "string" ? value.status : "idle",
            latch: typeof value.latch === "string" ? value.latch : "unknown",
            lastAssistantText: typeof value.lastAssistantText === "string" ? value.lastAssistantText : "",
            ...value.pendingQuestion === void 0 ? {} : { pendingQuestion: value.pendingQuestion },
            messages: Array.isArray(value.messages) ? value.messages : [],
            hasMore: value.hasMore === true,
            note: "no side chat was available on this target; the question was NOT answered; returned bounded state and transcript tail"
          };
        }
      } catch (error) {
        return failureFrom3(error, pairing.endpoint);
      }
    }
  });
  ctx.tools.register({
    name: "peer_rename",
    description: [
      "Rename a chat (and optionally change its agent preset) on this host, a paired device, or a USB",
      "stick. Works the same for self, peers and sticks; a target that does not support renaming returns",
      "a clear unsupported error. Use peer_find to find the session id first."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        alias: { type: "string", description: 'Pairing alias or device name; "self"/"local" targets this host.' },
        device: { type: "string", description: "Alias form of `alias` (compatibility)." },
        sessionId: { type: "string", description: "Session to rename (default: the alias-pinned Session)." },
        session: { type: "string", description: "Session title/name to resolve instead of sessionId; an ambiguous name returns the candidates." },
        title: { type: "string", description: "New title for the chat." },
        preset: { type: "string", description: "New agent preset for the chat." },
        agent: { type: "string", description: "Alias of `preset`." }
      },
      required: []
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          alias: { type: "string" },
          endpoint: { type: "string" },
          sessionId: { type: "string" },
          title: { type: "string" },
          agentPreset: { type: "string" },
          renamed: { type: "boolean" },
          note: { type: "string" },
          error: failureSchema()
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const record2 = narrow5(value);
        if (record2.ok !== true) {
          const error = narrow5(record2.error);
          return [{ type: "text", text: `peer_rename failed [${String(error.code ?? "unknown")}]: ${String(error.message ?? "")}` }];
        }
        return [{
          type: "text",
          text: `renamed ${String(record2.sessionId)} on ${String(record2.alias)}${typeof record2.title === "string" && record2.title !== "" ? ` to ${JSON.stringify(record2.title)}` : ""}${typeof record2.agentPreset === "string" && record2.agentPreset !== "" ? ` (agent ${record2.agentPreset})` : ""}${typeof record2.note === "string" && record2.note !== "" ? ` \u2014 ${record2.note}` : ""}`
        }];
      }
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const request = narrow5(args);
      const targetRaw = typeof request.alias === "string" && request.alias !== "" ? request.alias : typeof request.device === "string" && request.device !== "" ? request.device : void 0;
      if (targetRaw === void 0) return badRequest4('peer_rename needs alias (or device); use "self" for this host');
      const alias = requireAlias2(targetRaw);
      const titleArg = nonEmptyTextOf("title", request.title);
      if (titleArg !== void 0 && !titleArg.ok) return badRequest4(titleArg.message);
      const presetArg = nonEmptyTextOf("preset", request.preset) ?? nonEmptyTextOf("agent", request.agent);
      if (presetArg !== void 0 && !presetArg.ok) return badRequest4(presetArg.message);
      const title = titleArg?.ok === true ? titleArg.value : void 0;
      const preset = presetArg?.ok === true ? presetArg.value : void 0;
      if (title === void 0 && preset === void 0) return badRequest4("peer_rename needs a title or a preset/agent to change");
      const sessionIdArg = typeof request.sessionId === "string" && request.sessionId !== "" ? request.sessionId : void 0;
      const sessionNameArg = nonEmptyTextOf("session", request.session);
      if (sessionNameArg !== void 0 && !sessionNameArg.ok) return badRequest4(sessionNameArg.message);
      let resolved;
      try {
        resolved = resolveEntry(pairingsPath, alias);
      } catch (error) {
        return failureFrom3(error, LOCAL_ENDPOINT);
      }
      const { pairing, document } = resolved;
      const client = makeClient4(pairing, config, document.device, effectiveDeps);
      try {
        const handshake = await client.handshake();
        let sessionId = sessionIdArg;
        if (sessionId === void 0 && sessionNameArg?.ok === true) {
          const named = await resolveSessionName(client, pairing, sessionNameArg.value);
          if (!named.ok) return badRequest4(named.message);
          sessionId = named.sessionId;
        }
        if (sessionId === void 0) {
          if (pairing.remoteSessionId !== void 0) sessionId = pairing.remoteSessionId;
          else {
            const state = narrow5(await client.state(targetOf(pairing)));
            const targetRecord = narrow5(state.target);
            if (typeof targetRecord.sessionId === "string") sessionId = targetRecord.sessionId;
          }
        }
        if (sessionId === void 0) return badRequest4("peer_rename could not resolve a session id on this target");
        if (isLocalPairing(pairing)) {
          const get = ctx.get;
          if (title !== void 0) {
            const controller = get?.call(ctx, "sessionController");
            if (typeof controller?.rename !== "function") {
              return { ok: false, alias, endpoint: endpointDescriptionOf(pairing), sessionId, error: { code: "peer/capability-missing", message: "this host cannot rename sessions" } };
            }
            await controller.rename({ sessionId, title });
          }
          if (preset !== void 0) {
            const agents = get?.call(ctx, "agents");
            const presets = get?.call(ctx, "agentPresets");
            const agent = agents?.get?.(sessionId);
            if (agent === void 0 || typeof presets?.select !== "function") {
              return { ok: false, alias, endpoint: endpointDescriptionOf(pairing), sessionId, error: { code: "peer/capability-missing", message: "this host cannot change a session agent preset" } };
            }
            await presets.select(agent, preset);
          }
          return {
            ok: true,
            alias,
            endpoint: endpointDescriptionOf(pairing),
            sessionId,
            ...title === void 0 ? {} : { title },
            ...preset === void 0 ? {} : { agentPreset: preset },
            renamed: true,
            note: "applied on this host"
          };
        }
        if (!handshake.capabilities.includes("session-rename")) {
          return {
            ok: false,
            alias,
            endpoint: endpointDescriptionOf(pairing),
            sessionId,
            error: { code: "peer/capability-missing", message: "this target does not support renaming sessions; upgrade the host" }
          };
        }
        const value = narrow5(await client.callNamespace("peer", "rename", {
          target: { kind: "session", sessionId },
          participant: participantOf(config, document, pairing),
          ...title === void 0 ? {} : { title },
          ...preset === void 0 ? {} : { agentPreset: preset }
        }));
        return {
          ok: true,
          alias,
          endpoint: endpointDescriptionOf(pairing),
          sessionId,
          ...typeof value.title === "string" ? { title: value.title } : title === void 0 ? {} : { title },
          ...typeof value.agentPreset === "string" ? { agentPreset: value.agentPreset } : preset === void 0 ? {} : { agentPreset: preset },
          renamed: true,
          note: "applied on the target"
        };
      } catch (error) {
        return failureFrom3(error, pairing.endpoint);
      }
    }
  });
  ctx.tools.register({
    name: "peer_archive",
    description: [
      'Archive a session on a paired device (or THIS host with alias "self"/"local") in the target',
      "Workspace registry \u2014 the same archive set the GUI uses, so the session leaves normal lists.",
      "An active session is refused unless `stopActivity` is true. Works with the existing peer",
      "tools; prefer peer_sessions/peer_find to find the session id first."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        alias: { type: "string", description: 'Pairing alias or device name; "self"/"local" targets this host.' },
        device: { type: "string", description: "Alias form of `alias` (compatibility)." },
        sessionId: { type: "string", description: "Session to archive (default: the alias-pinned or peer-created Session)." },
        stopActivity: { type: "boolean", description: "Stop running work first when the Session is active." }
      },
      required: []
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          alias: { type: "string" },
          endpoint: { type: "string" },
          sessionId: { type: "string" },
          archived: { type: "boolean" },
          stopped: { type: "boolean" },
          error: failureSchema()
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const record2 = narrow5(value);
        if (record2.ok !== true) {
          const error = narrow5(record2.error);
          return [{ type: "text", text: `peer_archive failed [${String(error.code ?? "unknown")}]: ${String(error.message ?? "")}` }];
        }
        return [{ type: "text", text: `archived ${String(record2.sessionId)} on ${String(record2.alias)}${record2.stopped === true ? " (work stopped)" : ""}` }];
      }
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const request = narrow5(args);
      const targetRaw = typeof request.alias === "string" && request.alias !== "" ? request.alias : typeof request.device === "string" && request.device !== "" ? request.device : void 0;
      if (targetRaw === void 0) return badRequest4('peer_archive needs alias (or device); use "self" for this host');
      const alias = requireAlias2(targetRaw);
      const sessionIdArg = typeof request.sessionId === "string" && request.sessionId !== "" ? request.sessionId : void 0;
      let resolved;
      try {
        resolved = resolveEntry(pairingsPath, alias);
      } catch (error) {
        return failureFrom3(error, LOCAL_ENDPOINT);
      }
      const { pairing, document } = resolved;
      const client = makeClient4(pairing, config, document.device, effectiveDeps);
      try {
        const handshake = await client.handshake();
        const gap = capabilityGap(handshake.capabilities, "session-archive");
        if (gap !== void 0) return { ...gap, alias, endpoint: pairing.endpoint };
        const target = sessionIdArg === void 0 ? targetOf(pairing) : { kind: "session", sessionId: sessionIdArg };
        const value = narrow5(await client.archive({
          target,
          participant: participantOf(config, document, pairing),
          ...request.stopActivity === true ? { stopActivity: true } : {}
        }));
        const targetRecord = narrow5(value.target);
        return {
          ok: true,
          alias,
          endpoint: pairing.endpoint,
          sessionId: typeof targetRecord.sessionId === "string" ? targetRecord.sessionId : "",
          archived: value.archived === true,
          stopped: value.stopped === true
        };
      } catch (error) {
        return failureFrom3(error, pairing.endpoint);
      }
    }
  });
  ctx.tools.register({
    name: "peer_models",
    description: [
      "List the models and chains a paired peer lets you select for its sessions, with each route's",
      "capabilities (tool calling, vision, context window, zero price, gating, whether prompts train on",
      "it, and the reasoning efforts it accepts) and each chain member's live state (ready, cooling",
      "down until a time, or retired). Read-only. Use it before choosing a route for peer_ask or",
      "peer_switch_model. The peer enforces its own allow list, so the result already excludes what you",
      "may not use; when the peer cannot offer model choice at all, the result says to upgrade the host.",
      "The alias names the pairing (the member device in the fleet convention) and is the same string",
      "on both devices \u2014 it is NOT the target host name."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Pairing alias of the peer session." },
        limit: { type: "number", description: "Maximum rows in this page; the peer clamps it." },
        cursor: { type: "string", description: "Opaque cursor from a previous page's nextCursor." },
        zeroPrice: { type: "boolean", description: "Only routes the peer can prove are free of charge." },
        tools: { type: "boolean", description: "Only routes the peer can prove support tool calling." }
      },
      required: ["alias"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          alias: { type: "string" },
          chains: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                id: { type: "string" },
                label: { type: "string" },
                dynamic: { type: "boolean" },
                members: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      provider: { type: "string" },
                      model: { type: "string" },
                      state: { type: "string", enum: ["ready", "cooldown", "deprecated"] },
                      cooldownUntil: { type: "number" }
                    },
                    required: ["provider", "model", "state"]
                  }
                }
              },
              required: ["id", "dynamic", "members"]
            }
          },
          models: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                provider: { type: "string" },
                model: { type: "string" },
                tools: { oneOf: [{ type: "boolean" }, { type: "string" }] },
                vision: { oneOf: [{ type: "boolean" }, { type: "string" }] },
                contextWindow: { type: "number" },
                zeroPrice: { oneOf: [{ type: "boolean" }, { type: "string" }] },
                gated: { oneOf: [{ type: "boolean" }, { type: "string" }] },
                trainsOnData: { type: "string", enum: ["yes", "no", "unknown"] },
                reasoningEfforts: { type: "array", items: { type: "string" } }
              },
              required: ["provider", "model", "tools", "vision", "zeroPrice", "gated", "trainsOnData", "reasoningEfforts"]
            }
          },
          nextCursor: { type: "string" },
          selectable: {
            type: "object",
            additionalProperties: false,
            properties: {
              chains: { type: "array", items: { type: "string" } },
              models: { type: "array", items: { type: "string" } },
              reasoningEfforts: { type: "array", items: { type: "string" } },
              requireZeroPrice: { type: "boolean" },
              requireNoTraining: { type: "boolean" },
              requireTools: { type: "boolean" },
              allowSwitch: { type: "string", enum: ["never", "idle-only"] }
            },
            required: ["chains", "models", "requireZeroPrice", "requireNoTraining", "requireTools", "allowSwitch"]
          },
          error: failureSchema()
        },
        required: ["ok"]
      },
      render: (_args, value) => [{ type: "text", text: renderModels(value) }]
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow5(args);
      const alias = requireAlias2(request.alias);
      const filter = modelsFilterOf(request);
      if (filter !== void 0 && !filter.ok) return badRequest4(filter.message);
      const limit = positiveIntegerOf("limit", request.limit);
      if (limit !== void 0 && !limit.ok) return badRequest4(limit.message);
      const cursor = nonEmptyTextOf("cursor", request.cursor);
      if (cursor !== void 0 && !cursor.ok) return badRequest4(cursor.message);
      const { pairing, document } = resolveEntry(pairingsPath, alias);
      const client = makeClient4(pairing, config, document.device, effectiveDeps);
      try {
        const handshake = await client.handshake();
        const gap = capabilityGap(handshake.capabilities, "model-discovery");
        if (gap !== void 0) return gap;
        const value = await client.models({
          alias: dialAlias(pairing),
          participant: participantOf(config, document, pairing),
          ...filter === void 0 ? {} : { filter: filter.value },
          ...cursor === void 0 ? {} : { cursor: cursor.value },
          ...limit === void 0 ? {} : { limit: limit.value }
        });
        return {
          ok: true,
          alias,
          chains: value.chains,
          models: value.models,
          ...value.nextCursor === void 0 ? {} : { nextCursor: value.nextCursor },
          selectable: value.selectableByThisAlias
        };
      } catch (error) {
        return failureFrom3(error, pairing.endpoint);
      }
    }
  });
  ctx.tools.register({
    name: "peer_switch_model",
    description: [
      "Move a paired peer session to another model or chain for its next turn. The session must be",
      "idle; a running or waiting session refuses the switch. Name provider and model, or a chain id",
      "(a chain alone runs its first ready member), optionally with a reasoning effort. The peer",
      "enforces its own allow list, so a refusal names the reason and the refused route; read",
      "peer_models first to see what is selectable. Mutating: this changes the remote session, not",
      "this one. The result reports the applied route, the previous one when known, and whether this",
      "call was an already-applied retry.",
      "The alias names the pairing (the member device in the fleet convention) and is the same string",
      "on both devices \u2014 it is NOT the target host name."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Pairing alias of the peer session." },
        sessionId: { type: "string", description: "Existing Session to switch (default: the alias-bound Session). Required on self when no Session is bound; find it with peer_find." },
        provider: { type: "string", description: "Provider id of the route to run (with model)." },
        model: { type: "string", description: "Model id of the route to run (with provider)." },
        chain: { type: "string", description: "Chain id to run instead of, or narrowing, an explicit route." },
        reasoningEffort: { type: "string", description: "Adapter-supported reasoning effort for the chosen route." },
        requestId: {
          type: "string",
          description: "Optional retry key: reuse the value from a failed attempt to replay it instead of switching twice."
        }
      },
      required: ["alias"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          alias: { type: "string" },
          requestId: { type: "string" },
          selection: {
            type: "object",
            additionalProperties: false,
            properties: {
              provider: { type: "string" },
              model: { type: "string" },
              chain: { type: "string" },
              reasoningEffort: { type: "string" }
            },
            required: ["provider", "model"]
          },
          previous: {
            type: "object",
            additionalProperties: false,
            properties: {
              provider: { type: "string" },
              model: { type: "string" },
              chain: { type: "string" },
              reasoningEffort: { type: "string" }
            },
            required: ["provider", "model"]
          },
          replayed: { type: "boolean" },
          note: { type: "string" },
          error: failureSchema()
        },
        required: ["ok"]
      },
      render: (_args, value) => [{ type: "text", text: renderSwitch(value) }]
    },
    async execute(args) {
      const request = narrow5(args);
      const alias = requireAlias2(request.alias);
      const session = nonEmptyTextOf("sessionId", request.sessionId);
      if (session !== void 0 && !session.ok) return badRequest4(session.message);
      const route = switchRouteOf(request);
      if (!route.ok) return badRequest4(route.message);
      const requestId = nonEmptyTextOf("requestId", request.requestId);
      if (requestId !== void 0 && !requestId.ok) return badRequest4(requestId.message);
      const { pairing, document } = resolveEntry(pairingsPath, alias);
      const client = makeClient4(pairing, config, document.device, effectiveDeps);
      const id = requestId === void 0 ? `peer-bridge-${randomUUID2()}` : requestId.value;
      try {
        const handshake = await client.handshake();
        const gap = capabilityGap(handshake.capabilities, "model-switch");
        if (gap !== void 0) return gap;
        const value = await client.selectModel({
          target: sessionTargetOf(pairing, session?.value),
          participant: participantOf(config, document, pairing),
          requestId: id,
          provider: route.value.provider ?? "",
          model: route.value.model ?? "",
          ...route.value.chain === void 0 ? {} : { chain: route.value.chain },
          ...route.value.reasoningEffort === void 0 ? {} : { reasoningEffort: route.value.reasoningEffort }
        });
        return {
          ok: true,
          alias,
          requestId: id,
          selection: value.selected,
          ...value.previous === void 0 ? {} : { previous: value.previous },
          replayed: value.replayed === true,
          note: value.replayed === true ? "this switch was already applied; the result is the original one" : "the remote session will run the selected route on its next turn"
        };
      } catch (error) {
        const failure2 = failureFrom3(error, pairing.endpoint);
        return { ...failure2, alias, requestId: id };
      }
    }
  });
  ctx.tools.register({
    name: "peer_settings_get",
    description: [
      "Read the deployment settings this pairing allows: the default model/chain, persona/seat routes,",
      "provider enablement, and picker model visibility. Requires the host to advertise settings-control",
      "and the pair to be user-owned at debug exposure (or explicitly opted in). Read-only."
    ].join(" "),
    parameters: {
      type: "object",
      properties: { alias: { type: "string", description: "Pairing alias of the target device." } },
      required: ["alias"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          alias: { type: "string" },
          settings: { type: "object" },
          error: failureSchema()
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const record2 = narrow5(value);
        if (record2.ok !== true) return [{ type: "text", text: `peer_settings_get failed [${String(narrow5(record2.error).code ?? "unknown")}]: ${String(narrow5(record2.error).message ?? "")}` }];
        const settings = narrow5(record2.settings);
        const model = narrow5(settings.defaultModel);
        const providers = Array.isArray(settings.providers) ? settings.providers : [];
        const enabled = providers.filter((provider) => narrow5(provider).enabled === true).map((provider) => String(narrow5(provider).provider));
        return [{ type: "text", text: `settings on ${String(record2.alias)}: default ${modelLabel({ provider: String(model.provider ?? ""), model: String(model.model ?? ""), ...typeof model.chain === "string" ? { chain: model.chain } : {} }) || "not set"}; providers enabled: ${enabled.length === 0 ? "none" : enabled.join(", ")}` }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow5(args);
      const alias = requireAlias2(request.alias);
      const { pairing, document } = resolveEntry(pairingsPath, alias);
      const client = makeClient4(pairing, config, document.device, effectiveDeps);
      try {
        const handshake = await client.handshake();
        const gap = capabilityGap(handshake.capabilities, "settings-control");
        if (gap !== void 0) return gap;
        const settings = await client.settingsGet({ target: targetOf(pairing), participant: participantOf(config, document, pairing) });
        return { ok: true, alias, settings };
      } catch (error) {
        return await stickSettingsFailure(error, pairing, pairing.endpoint, client);
      }
    }
  });
  ctx.tools.register({
    name: "peer_settings_set",
    description: [
      "Change deployment settings on a paired device through the same settings.mutate path its Settings UI",
      "uses, so the target UI updates live and connections sync sees a normal user edit. Closed change kinds:",
      "default-model (provider/model[/chain|reasoningEffort]), persona-route (persona + provider/model, or clear),",
      "provider-enabled (provider, enabled), model-visibility (provider, model, hidden). Requires settings-control."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Pairing alias of the target device." },
        requestId: { type: "string", description: "Optional retry key for a lost reply." },
        userConfirmed: { type: "boolean", description: "Set true after the owner explicitly said yes to this exact action, for example when a change widens access (enabling a provider or unhiding a model). Recorded in the audit entry; not sent to older hosts." },
        changes: {
          type: "array",
          description: "One or more closed-set settings changes, applied in order.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              kind: { type: "string", enum: ["default-model", "persona-route", "provider-enabled", "model-visibility"] },
              provider: { type: "string" },
              model: { type: "string" },
              chain: { type: "string" },
              reasoningEffort: { type: "string" },
              persona: { type: "string" },
              clear: { type: "boolean" },
              enabled: { type: "boolean" },
              hidden: { type: "boolean" }
            },
            required: ["kind"]
          }
        }
      },
      required: ["alias", "changes"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          alias: { type: "string" },
          settings: { type: "object" },
          error: failureSchema()
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const record2 = narrow5(value);
        return [{
          type: "text",
          text: record2.ok === true ? `settings applied on ${String(record2.alias)}` : `peer_settings_set failed [${String(narrow5(record2.error).code ?? "unknown")}]: ${String(narrow5(record2.error).message ?? "")}`
        }];
      }
    },
    async execute(args) {
      const request = narrow5(args);
      const alias = requireAlias2(request.alias);
      const changes = request.changes;
      if (!Array.isArray(changes) || changes.length === 0) return badRequest4("peer_settings_set needs a non-empty changes array");
      const requestId = nonEmptyTextOf("requestId", request.requestId);
      if (requestId !== void 0 && !requestId.ok) return badRequest4(requestId.message);
      const { pairing, document } = resolveEntry(pairingsPath, alias);
      const client = makeClient4(pairing, config, document.device, effectiveDeps);
      try {
        const handshake = await client.handshake();
        const gap = capabilityGap(handshake.capabilities, "settings-control");
        if (gap !== void 0) return gap;
        const value = await client.settingsSet({
          target: targetOf(pairing),
          participant: participantOf(config, document, pairing),
          ...requestId?.ok === true ? { requestId: requestId.value } : {},
          changes
        });
        return { ok: true, alias, settings: value.view };
      } catch (error) {
        return await stickSettingsFailure(error, pairing, pairing.endpoint, client);
      }
    }
  });
  ctx.tools.register({
    name: "peer_providers",
    description: "List the providers a paired device reports (enablement and whether the route is currently usable). Compact view; requires settings-control.",
    parameters: {
      type: "object",
      properties: { alias: { type: "string", description: "Pairing alias of the target device." } },
      required: ["alias"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { ok: { type: "boolean" }, alias: { type: "string" }, providers: { type: "array", items: { type: "object" } }, error: failureSchema() },
        required: ["ok"]
      },
      render: (_args, value) => {
        const record2 = narrow5(value);
        if (record2.ok !== true) return [{ type: "text", text: `peer_providers failed [${String(narrow5(record2.error).code ?? "unknown")}]: ${String(narrow5(record2.error).message ?? "")}` }];
        const providers = Array.isArray(record2.providers) ? record2.providers.map((provider) => narrow5(provider)) : [];
        return [{ type: "text", text: providers.length === 0 ? `no providers reported on ${String(record2.alias)}` : providers.map((provider) => `\u2022 ${String(provider.provider)} ${provider.enabled === true ? "enabled" : "disabled"}${provider.usable === true ? "" : " (unusable)"}`).join("\n") }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow5(args);
      const alias = requireAlias2(request.alias);
      const { pairing, document } = resolveEntry(pairingsPath, alias);
      const client = makeClient4(pairing, config, document.device, effectiveDeps);
      try {
        const handshake = await client.handshake();
        const gap = capabilityGap(handshake.capabilities, "settings-control");
        if (gap !== void 0) return gap;
        const settings = await client.settingsGet({ target: targetOf(pairing), participant: participantOf(config, document, pairing) });
        return { ok: true, alias, providers: settings.providers };
      } catch (error) {
        return await stickSettingsFailure(error, pairing, pairing.endpoint, client);
      }
    }
  });
  ctx.tools.register({
    name: "peer_ask",
    description: [
      "Send a message to a paired peer session as an attributed peer turn, then follow the remote",
      "session until the turn reaches a terminal state and return the remote answer (or the structured",
      "failure when the turn failed). If the followed turn enters waiting_approval, the call returns",
      'EARLY with status "waiting_approval" and the pending ask(s) (askId, kind, toolName, reason)',
      "instead of blocking: decide each with peer_asks/peer_answer, then call peer_ask again with",
      "resume set to the returned requestId to follow the same turn to completion. A host that goes",
      "silent mid-follow (for example a sleeping laptop) is detected by a reachability probe after",
      'the configured probeIntervalMs and returns status "host_unreachable" without cancelling the',
      "remote turn. Remote asks that",
      "appear while following are surfaced locally for the operator to answer. The remote runs with",
      "its OWN tools, workspace, and approvals.",
      "The alias names the pairing (the member device in the fleet convention) and is the same string",
      "on both devices \u2014 it is NOT the target host name."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Pairing alias or device name of the peer session to prompt." },
        message: { type: "string", description: "The message to send (plain text); omit when resuming." },
        sessionId: {
          type: "string",
          description: [
            "Attach and prompt an EXISTING session discovered with peer_sessions instead of the alias-pinned",
            "pinned/created session. The host enforces its sessionAccess policy and records attribution."
          ].join(" ")
        },
        session: { type: "string", description: "Session title/name to resolve instead of sessionId; an ambiguous name returns the candidates." },
        mode: {
          type: "string",
          enum: ["queue", "steer", "replace"],
          description: "queue (default) adds a turn; steer injects into the running step; replace stops the active turn and its descendant cascade, waits bounded for that turn to end (never dropping queued messages), then sends the message. A route change also needs true idle and is refused before cancelling when queued messages would run next. If the turn does not end in time, the new message is NOT sent."
        },
        preset: { type: "string", description: "When this call creates a session: the agent preset to compose it with." },
        agent: { type: "string", description: "Alias of `preset`, for callers that name an agent role." },
        waitMs: { type: "number", description: `How long to follow, in milliseconds (default ${String(waitMs)}).` },
        resume: {
          type: "string",
          description: [
            "A requestId from a prior peer_ask result (waiting_approval or pending): continues",
            "following that same remote turn to its terminal state without sending the message again."
          ].join(" ")
        },
        requestId: { type: "string", description: "Retry key from a lost reply. Retry with the same message and create options; use resume to follow without resending." },
        provider: { type: "string", description: "When this call creates the session: provider of the route it starts on (with model)." },
        model: { type: "string", description: "When this call creates the session: model it starts on (with provider)." },
        chain: { type: "string", description: "When this call creates the session: chain id it starts on (its first ready member runs)." },
        reasoningEffort: { type: "string", description: "When this call creates the session: reasoning effort for the chosen route or chain." },
        cwd: { type: "string", description: "When this call creates the session: working directory (within the pairing create limit)." },
        maxTotalTokens: { type: "number", description: "When this call creates the session: token ceiling; the peer stops the session when it is reached." },
        limits: {
          type: "object",
          description: "Worker-parity limits; on an ordinary host only limits.maxTotalTokens (the token ceiling) is enforceable.",
          properties: { maxTotalTokens: { type: "number" } }
        }
      },
      required: ["alias"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          pending: { type: "boolean" },
          alias: { type: "string" },
          sessionId: { type: "string" },
          created: { type: "boolean" },
          requestId: { type: "string" },
          createRequestId: { type: "string" },
          disposition: { type: "string" },
          terminalState: { type: "string" },
          instanceId: { type: "string" },
          replayed: { type: "boolean" },
          admitted: { type: "boolean" },
          resumed: { type: "boolean" },
          status: { type: "string" },
          settled: { type: "boolean" },
          superseded: { type: "boolean" },
          turn: { type: "number" },
          terminal: { type: "string" },
          error: failureSchema(),
          remoteError: {
            type: "object",
            additionalProperties: false,
            properties: {
              code: { type: "string" },
              message: { type: "string" },
              provider: { type: "string" },
              model: { type: "string" }
            },
            required: ["code", "message"]
          },
          answer: { type: "string" },
          asks: { type: "array", items: { type: "string" } },
          pendingAsks: { type: "array", items: askItemSchema() },
          latch: { type: "string" },
          cursor: { type: "number" },
          queuedBefore: { type: "number" },
          prepend: { type: "boolean" },
          replaceNote: { type: "string" },
          note: { type: "string" }
        },
        required: ["ok"]
      },
      render: (_args, value) => [{ type: "text", text: renderAsk(value) }]
    },
    async execute(args, exec) {
      const request = narrow5(args);
      const alias = requireAlias2(request.alias);
      const message = typeof request.message === "string" ? request.message : "";
      const resumeRaw = request.resume;
      if (resumeRaw !== void 0 && (typeof resumeRaw !== "string" || resumeRaw === "")) {
        return { ok: false, error: { code: "gateway/bad-request", message: "resume must be the requestId string from a prior peer_ask result" } };
      }
      const resume = typeof resumeRaw === "string" ? resumeRaw : void 0;
      const requestId = nonEmptyTextOf("requestId", request.requestId);
      if (requestId !== void 0 && !requestId.ok) return badRequest4(requestId.message);
      if (resume !== void 0 && requestId !== void 0) return badRequest4("peer_ask takes either resume or requestId, not both");
      if (resume !== void 0 && message.trim() !== "") {
        return { ok: false, error: { code: "gateway/bad-request", message: "resume continues a followed turn; drop message (the first peer_ask already sent it)" } };
      }
      if (resume === void 0 && message.trim() === "") return { ok: false, error: { code: "gateway/bad-request", message: "peer_ask needs a non-empty message" } };
      if (message.length > MAX_MESSAGE_CHARS) {
        return { ok: false, error: { code: "gateway/bad-request", message: `peer_ask message exceeds ${String(MAX_MESSAGE_CHARS)} characters` } };
      }
      const limits = createLimitsOf(request.limits);
      if (limits !== void 0 && !limits.ok) return badRequest4(limits.message);
      const createRouting = askCreateRoutingOf({
        ...request,
        maxTotalTokens: request.maxTotalTokens ?? (limits?.ok === true ? limits.value.maxTotalTokens : void 0)
      });
      if (!createRouting.ok) return badRequest4(createRouting.message);
      const cwdArg = nonEmptyTextOf("cwd", request.cwd);
      if (cwdArg !== void 0 && !cwdArg.ok) return badRequest4(cwdArg.message);
      const sessionIdArg = nonEmptyTextOf("sessionId", request.sessionId);
      if (sessionIdArg !== void 0 && !sessionIdArg.ok) return badRequest4(sessionIdArg.message);
      const sessionNameArg = nonEmptyTextOf("session", request.session);
      if (sessionNameArg !== void 0 && !sessionNameArg.ok) return badRequest4(sessionNameArg.message);
      const modeRaw = request.mode;
      if (modeRaw !== void 0 && modeRaw !== "queue" && modeRaw !== "steer" && modeRaw !== "replace") {
        return badRequest4('mode must be one of "queue", "steer", "replace"');
      }
      const mode = modeRaw === "steer" || modeRaw === "replace" ? modeRaw : "queue";
      if (resume !== void 0 && mode !== "queue") return badRequest4("resume continues a followed turn; mode applies only to a new prompt");
      const presetArg = nonEmptyTextOf("preset", request.preset) ?? nonEmptyTextOf("agent", request.agent);
      if (presetArg !== void 0 && !presetArg.ok) return badRequest4(presetArg.message);
      const sessionId = sessionIdArg?.ok === true ? sessionIdArg.value : void 0;
      const sessionName = sessionNameArg?.ok === true ? sessionNameArg.value : void 0;
      const createPreset = presetArg?.ok === true ? presetArg.value : void 0;
      const routeKeys = ["provider", "model", "chain", "reasoningEffort"];
      const hasRoute = routeKeys.some((key) => createRouting.value[key] !== void 0);
      const existingRoute = sessionId !== void 0 || sessionName !== void 0 ? {
        ...createRouting.value.provider === void 0 ? {} : { provider: createRouting.value.provider },
        ...createRouting.value.model === void 0 ? {} : { model: createRouting.value.model },
        ...createRouting.value.chain === void 0 ? {} : { chain: createRouting.value.chain },
        ...createRouting.value.reasoningEffort === void 0 ? {} : { reasoningEffort: createRouting.value.reasoningEffort }
      } : void 0;
      if ((sessionId !== void 0 || sessionName !== void 0) && (cwdArg?.ok === true || createPreset !== void 0 || createRouting.value.maxTotalTokens !== void 0)) {
        return badRequest4("sessionId/session prompts an existing session; cwd/preset/maxTotalTokens options apply only when creating a new one");
      }
      const createRoutingForRun = sessionId !== void 0 || sessionName !== void 0 ? hasRoute ? {} : createRouting.value : createRouting.value;
      const requestedWait = typeof request.waitMs === "number" && Number.isFinite(request.waitMs) && request.waitMs > 0 ? Math.trunc(request.waitMs) : waitMs;
      const engagementRequestId = requestId?.value ?? `peer-ask-${randomUUID2()}`;
      let engagement;
      const onEngagement = (event) => {
        if (event.type === "open") {
          if (engagement !== void 0 && engagementOpen(engagement) && engagement.sessionId === event.sessionId) return;
          engagement = openEngagement(engagements, {
            ...exec.agent?.session === void 0 ? {} : { callerSessionId: exec.agent.session.id },
            alias,
            sessionId: event.sessionId,
            requestId: engagementRequestId
          }, "ask");
          persistEngagements();
          return;
        }
        if (event.type === "notice") {
          if (engagement !== void 0 && appendEngagementNotice(engagement, event.notice)) {
            deliver(exec.agent, interimNoticeText(alias, engagement.sessionId, event.notice));
            persistEngagements();
          }
          return;
        }
        if (engagement !== void 0 && closeEngagement(engagement, event.settlement)) {
          persistEngagements();
        }
      };
      return runAsk(ctx, {
        pairingsPath,
        noticesPath,
        waitMs: requestedWait,
        settleMs,
        probeIntervalMs,
        remoteApprovals,
        config,
        signal: AbortSignal.any([exec.signal, closed.signal]),
        cardSignal: closed.signal,
        askCards,
        agent: exec.agent,
        alias,
        message,
        ...resume === void 0 ? {} : { resume },
        ...requestId === void 0 ? {} : { requestId: requestId.value },
        ...exec.agent?.session === void 0 ? {} : { toolCallKey: JSON.stringify([exec.agent.session.id, exec.callId]) },
        ...sessionId === void 0 ? {} : { sessionId },
        ...sessionName === void 0 ? {} : { sessionName },
        mode,
        ...existingRoute === void 0 || Object.keys(existingRoute).length === 0 ? {} : { existingRoute },
        ...createPreset === void 0 ? {} : { createPreset },
        ...cwdArg?.ok === true ? { createCwd: cwdArg.value } : {},
        ...exec.agent === void 0 ? {} : { hopCount: outboundHopCountOf(exec.agent) },
        createRouting: createRoutingForRun,
        allowCreate: true,
        onEngagement,
        onSessionChanged: emitSessionChanged,
        deps: effectiveDeps
      });
    }
  });
  ctx.tools.register({
    name: "peer_asks",
    annotations: { readOnlyHint: true },
    description: "List retained asks on a paired peer session, including expired asks. Only pending approvals and questions can take a new decision with peer_answer.",
    parameters: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Pairing alias of the peer session." },
        sessionId: { type: "string", description: "Session whose asks are listed (default: the alias-bound Session). Required on self when no Session is bound; find it with peer_find." }
      },
      required: ["alias"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          alias: { type: "string" },
          sessionId: { type: "string" },
          latch: { type: "string" },
          instanceId: { type: "string" },
          asks: {
            type: "array",
            items: askItemSchema()
          },
          error: failureSchema()
        },
        required: ["ok"]
      },
      render: (_args, value) => [{ type: "text", text: renderAsks(value) }]
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow5(args);
      const alias = requireAlias2(request.alias);
      const session = nonEmptyTextOf("sessionId", request.sessionId);
      if (session !== void 0 && !session.ok) return badRequest4(session.message);
      const { pairing, document } = resolveEntry(pairingsPath, alias);
      const client = makeClient4(pairing, config, document.device, effectiveDeps);
      try {
        const handshake = await client.handshake();
        if (handshake.capabilities.includes("durable-asks")) {
          const value2 = await client.asks({ alias: dialAlias(pairing), sessionId: session?.value ?? pairing.remoteSessionId });
          const sessionId = session?.value ?? pairing.remoteSessionId ?? value2.asks[0]?.sessionId;
          return {
            ok: true,
            alias,
            instanceId: value2.instanceId,
            ...sessionId === void 0 ? {} : { sessionId },
            asks: value2.asks.map((ask) => ({
              ...askPayload(ask),
              state: ask.state,
              ...ask.settlementReason === void 0 ? {} : { settlementReason: ask.settlementReason },
              ...ask.answeredBy === void 0 ? {} : { answeredBy: answeredByPayload(ask.answeredBy) }
            }))
          };
        }
        warnAskCapabilities(handshake, effectiveDeps, ["durable-asks"]);
        const value = await client.state(sessionTargetOf(pairing, session?.value));
        return {
          ok: true,
          alias,
          sessionId: value.target.sessionId,
          latch: value.state.latch,
          asks: value.state.pendingAsks.map((ask) => ({ ...askPayload(ask), state: "pending" }))
        };
      } catch (error) {
        return failureFrom3(error, pairing.endpoint);
      }
    }
  });
  ctx.tools.register({
    name: "peer_answer",
    description: [
      "Answer one pending ask on a paired peer session. Approvals take outcome allowed-once or rejected;",
      "questions take answers[] naming each question id and the selected option labels (see peer_asks for",
      "the ids and options). Reuse requestId and the same decision after a lost reply; an expired ask",
      "cannot take a new decision. An ask marked needsUser is refused until you ask your user and pass",
      "userConfirmed: true with their decision. A malformed selection is rejected here with the",
      "reason and never reaches the host."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Pairing alias of the peer session (or device for an exec ask)." },
        device: { type: "string", description: "Alias form of `alias` for an exec ask returned by peer_exec/peer_fs_write." },
        sessionId: { type: "string", description: "Session that raised the ask (default: the alias-bound Session). Required on self when no Session is bound; find it with peer_find." },
        askId: { type: "string", description: "Remote ask id from peer_asks, peer_ask, or a peer_exec/peer_fs_write waiting_approval result." },
        requestId: { type: "string", description: "Retry ID from an earlier answer; reuse only with the same decision." },
        outcome: { type: "string", enum: ["allowed-once", "rejected"], description: "Approval outcome (allowed-always is not grantable from a peer)." },
        answers: {
          type: "array",
          description: "Question-ask answer: one entry per remote question id with the selected option labels.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              id: { type: "string", description: "Question id from peer_asks." },
              selected: { type: "array", items: { type: "string" }, description: "Selected option labels." },
              custom: { type: "string", description: "Optional free-text answer." }
            },
            required: ["id", "selected"]
          }
        },
        userConfirmed: { type: "boolean", description: "Set only after the user explicitly decided this exact ask. Required for an ask marked needsUser and to allow a peer_exec or peer_fs_write ask; never set it on your own judgement." }
      },
      required: ["askId"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          alias: { type: "string" },
          askId: { type: "string" },
          requestId: { type: "string" },
          replayed: { type: "boolean" },
          payloadHash: { type: "string" },
          instanceId: { type: "string" },
          settled: { type: "boolean" },
          alreadyAnswered: { type: "boolean" },
          confirmation: { type: "string" },
          note: { type: "string" },
          error: failureSchema()
        },
        required: ["ok"]
      },
      render: (_args, value) => [{ type: "text", text: renderAnswer(value) }]
    },
    async execute(args) {
      const request = narrow5(args);
      const aliasRaw = typeof request.alias === "string" && request.alias !== "" ? request.alias : typeof request.device === "string" && request.device !== "" ? request.device : void 0;
      if (aliasRaw === void 0) return badRequest4("peer_answer needs an alias (or device)");
      const alias = aliasRaw;
      const session = nonEmptyTextOf("sessionId", request.sessionId);
      if (session !== void 0 && !session.ok) return badRequest4(session.message);
      const askId = typeof request.askId === "string" && request.askId !== "" ? request.askId : void 0;
      if (askId === void 0) return { ok: false, error: { code: "gateway/bad-request", message: "peer_answer needs an askId" } };
      if (!remoteApprovals) {
        return {
          ok: false,
          error: {
            code: "peer/forbidden",
            message: "remote peer answers are disabled in worker mode without an end-to-end job/fence binding"
          }
        };
      }
      const retry = nonEmptyTextOf("requestId", request.requestId);
      if (retry !== void 0 && !retry.ok) return badRequest4(retry.message);
      const outcome = request.outcome;
      const rawAnswers = Array.isArray(request.answers) ? request.answers : void 0;
      if (outcome !== void 0 && rawAnswers !== void 0) {
        return badRequest4("peer_answer takes either outcome (approval) or answers (question), not both");
      }
      if (outcome === void 0 && rawAnswers === void 0) {
        return badRequest4("peer_answer needs outcome for an approval ask or answers[] for a question ask");
      }
      if (outcome !== void 0 && outcome !== "allowed-once" && outcome !== "rejected") {
        return badRequest4("peer_answer outcome must be allowed-once or rejected (allowed-always is not grantable from a peer)");
      }
      const { pairing, document } = resolveEntry(pairingsPath, alias);
      const client = makeClient4(pairing, config, document.device, effectiveDeps);
      const participant = participantOf(config, document, pairing);
      if (outcome === "allowed-once" || outcome === "rejected") {
        const execAnswer = await tryExecAnswer(client, alias, askId, outcome, userConfirmedOf(request), askCards);
        if (execAnswer !== void 0) return execAnswer;
      }
      let target = sessionTargetOf(pairing, session?.value);
      let answer;
      let durableAsks = false;
      let confirmation = {};
      try {
        const handshake = await client.handshake();
        warnAskCapabilities(handshake, effectiveDeps, ["ask-idempotent-answer"]);
        if (userConfirmedOf(request) && handshake.capabilities.includes("session-approvals")) confirmation = { userConfirmed: true };
        durableAsks = handshake.capabilities.includes("durable-asks");
      } catch (error) {
        return failureFrom3(error, pairing.endpoint);
      }
      if (outcome !== void 0) {
        answer = { kind: "approval", outcome };
      } else {
        const parsed = parseQuestionSelections(rawAnswers ?? []);
        if (!parsed.ok) return badRequest4(parsed.message);
        let pending;
        try {
          if (durableAsks) {
            const value = await client.asks({ alias: dialAlias(pairing), sessionId: session?.value ?? pairing.remoteSessionId });
            const retained = value.asks.find((candidate) => candidate.askId === askId);
            pending = retained;
            if (retained !== void 0) target = { kind: "session", sessionId: retained.sessionId };
          } else {
            const value = await client.state(target);
            pending = value.state.pendingAsks.find((candidate) => candidate.askId === askId);
          }
        } catch (error) {
          return failureFrom3(error, pairing.endpoint);
        }
        if (pending === void 0) {
          return badRequest4(`no pending ask ${askId} on ${alias} \u2014 it may have settled or the session changed; re-run peer_asks`);
        }
        if (pending.kind !== "question") {
          return badRequest4(`ask ${askId} is an approval ask; answer it with outcome allowed-once or rejected`);
        }
        const normalized = normalizeQuestionSelections(pending.questions ?? [], parsed.selections);
        if (!normalized.ok) return badRequest4(normalized.message);
        answer = { kind: "question", answer: normalized.answer };
      }
      let requestId;
      try {
        requestId = retry?.value ?? recordAnswerId(dirname6(noticesPath), pairing, participant, askId);
      } catch {
        return { ok: false, settled: false, error: { code: "peer/unavailable", message: "Could not record the local answer retry ID; no answer was sent." } };
      }
      try {
        const value = await client.answer({
          target,
          participant,
          askId,
          requestId,
          answer,
          ...confirmation
        });
        askCards.abort(askId, new Error("answered by calling agent"));
        return {
          ok: value.accepted === true && value.settled === true,
          alias,
          askId,
          requestId,
          settled: value.settled === true,
          replayed: value.replayed,
          payloadHash: value.payloadHash,
          instanceId: value.instanceId,
          confirmation: "confirmed",
          note: value.replayed === true ? "The host replayed the recorded answer; no new decision was delivered." : answer.kind === "question" ? "question settled; the first answer won" : "ask settled; the first answer won"
        };
      } catch (error) {
        const conflict = error instanceof PeerBridgeError && error.code === "peer/conflict";
        if (conflict) askCards.abort(askId, new Error("ask settled elsewhere"));
        if (error instanceof PeerBridgeError && (error.code === "peer/target-unreachable" || error.code === "peer/result-unknown" || error.details.reason === "missing-result-envelope")) {
          const reread = await client.state(target).catch(() => void 0);
          const gone = reread !== void 0 && !reread.state.pendingAsks.some((candidate) => candidate.askId === askId);
          const message = gone ? "The answer reply was lost and the ask is no longer pending. This does not establish who answered or whether it expired; reuse the same request ID and decision to check for replay." : "The answer reply was lost; reuse the same request ID and decision to check for replay.";
          return { ok: false, alias, askId, requestId, settled: false, confirmation: "lost", note: message, error: { code: "peer/target-unreachable", message } };
        }
        const refusal = answerRefusal(error);
        const failure2 = failureFrom3(error, pairing.endpoint);
        return {
          ok: false,
          alias,
          askId,
          requestId,
          settled: false,
          note: refusal ?? (conflict ? "another participant already answered this ask (peer/conflict) \u2014 report it; do not retry blind" : failure2.error.message),
          error: refusal === void 0 ? failure2.error : { ...failure2.error, message: refusal }
        };
      }
    }
  });
  ctx.tools.register({
    name: "peer_dispatch",
    description: [
      "Start a background task on a paired device and return immediately with a handle. Creates a NEW",
      "remote session (optionally with a chosen agent preset, model, and cwd), prompts it with `task`,",
      "and keeps following out of band. When the remote turn settles, the result (final assistant text,",
      "terminal status, errors, and any ask summary) is delivered back into THIS session as a notification",
      "message, and peer_result(handle) fetches it on demand. Use peer_sessions to find an existing",
      "session and peer_ask to prompt it synchronously instead. The alias names the pairing or the device."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", description: "Pairing alias OR device name to dispatch to." },
        alias: { type: "string", description: "Alias form of `device` (kept for compatibility)." },
        task: { type: "string", description: "The prompt to send to the remote session." },
        sessionId: { type: "string", description: "Dispatch to this existing session instead of creating a new one." },
        session: { type: "string", description: "Session title/name to resolve instead of sessionId; an ambiguous name returns the candidates." },
        mode: {
          type: "string",
          enum: ["queue", "steer", "replace"],
          description: "queue (default) adds a turn; steer injects into the running step; replace stops the active turn and its descendant cascade, waits bounded for that turn to end (never dropping queued messages), then sends the task. A route change also needs true idle and is refused before cancelling when queued messages would run next. If the turn does not end in time, the task is NOT sent."
        },
        preset: { type: "string", description: "Agent preset to compose the remote session with." },
        agent: { type: "string", description: "Alias of `preset`." },
        cwd: { type: "string", description: "Working directory for the new remote session (within the pairing create limit)." },
        provider: { type: "string", description: "Provider of the route the new session starts on (with model)." },
        model: { type: "string", description: "Model the new session starts on (with provider)." },
        chain: { type: "string", description: "Chain id the new session starts on." },
        reasoningEffort: { type: "string", description: "Reasoning effort for the chosen route/chain." },
        maxTotalTokens: { type: "number", description: "Token ceiling for the new session; the peer stops it when reached." },
        limits: {
          type: "object",
          description: "Worker-parity limits; on an ordinary host only limits.maxTotalTokens is enforceable.",
          properties: { maxTotalTokens: { type: "number" } }
        },
        waitMs: { type: "number", description: "Overall background wall-clock bound before the handle is reported failed." }
      },
      required: []
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          handle: { type: "string" },
          alias: { type: "string" },
          peer: { type: "string" },
          endpoint: { type: "string" },
          sessionId: { type: "string" },
          status: { type: "string" },
          note: { type: "string" },
          error: failureSchema()
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const record2 = narrow5(value);
        return [{
          type: "text",
          text: record2.ok === true ? `dispatched ${String(record2.handle)} \u2192 ${String(record2.peer)} session ${String(record2.sessionId)} \xB7 the result arrives here when the turn settles (peer_result("${String(record2.handle)}"))` : `peer_dispatch failed [${String(narrow5(record2.error).code ?? "unknown")}]: ${String(narrow5(record2.error).message ?? "")}`
        }];
      }
    },
    async execute(args, exec) {
      const request = narrow5(args);
      const target = typeof request.device === "string" && request.device !== "" ? request.device : typeof request.alias === "string" && request.alias !== "" ? request.alias : void 0;
      if (target === void 0) return badRequest4("peer_dispatch needs device (alias or device name)");
      const task = typeof request.task === "string" ? request.task : "";
      if (task.trim() === "") return badRequest4("peer_dispatch needs a non-empty task");
      if (task.length > MAX_MESSAGE_CHARS) return badRequest4(`task exceeds ${String(MAX_MESSAGE_CHARS)} characters`);
      const limits = createLimitsOf(request.limits);
      if (limits !== void 0 && !limits.ok) return badRequest4(limits.message);
      const routing = askCreateRoutingOf({
        ...request,
        maxTotalTokens: request.maxTotalTokens ?? (limits?.ok === true ? limits.value.maxTotalTokens : void 0)
      });
      if (!routing.ok) return badRequest4(routing.message);
      const presetArg = nonEmptyTextOf("preset", request.preset) ?? nonEmptyTextOf("agent", request.agent);
      if (presetArg !== void 0 && !presetArg.ok) return badRequest4(presetArg.message);
      const cwdArg = nonEmptyTextOf("cwd", request.cwd);
      if (cwdArg !== void 0 && !cwdArg.ok) return badRequest4(cwdArg.message);
      const sessionIdArg = nonEmptyTextOf("sessionId", request.sessionId);
      if (sessionIdArg !== void 0 && !sessionIdArg.ok) return badRequest4(sessionIdArg.message);
      const sessionNameArg = nonEmptyTextOf("session", request.session);
      if (sessionNameArg !== void 0 && !sessionNameArg.ok) return badRequest4(sessionNameArg.message);
      const modeRaw = request.mode;
      if (modeRaw !== void 0 && modeRaw !== "queue" && modeRaw !== "steer" && modeRaw !== "replace") {
        return badRequest4('mode must be one of "queue", "steer", "replace"');
      }
      const mode = modeRaw === "steer" || modeRaw === "replace" ? modeRaw : "queue";
      const preset = presetArg?.ok === true ? presetArg.value : void 0;
      const cwd = cwdArg?.ok === true ? cwdArg.value : void 0;
      const existingSessionId = sessionIdArg?.ok === true ? sessionIdArg.value : void 0;
      const existingSessionName = sessionNameArg?.ok === true ? sessionNameArg.value : void 0;
      if ((existingSessionId !== void 0 || existingSessionName !== void 0) && (cwd !== void 0 || preset !== void 0 || routing.value.maxTotalTokens !== void 0)) {
        return badRequest4("sessionId/session dispatches to an existing session; cwd/preset/maxTotalTokens apply only when creating a new one");
      }
      let resolved;
      try {
        resolved = resolveEntry(pairingsPath, target);
      } catch (error) {
        return badRequest4(errorText2(error));
      }
      const { pairing, document } = resolved;
      const participant = participantOf(config, document, pairing);
      const client = makeClient4(pairing, config, document.device, effectiveDeps);
      const handle = `dispatch-${randomUUID2()}`;
      const createRequestId = `peer-dispatch-create-${randomUUID2()}`;
      let sessionId;
      let existingRoute;
      try {
        const handshake = await client.handshake();
        if (existingSessionId !== void 0 || existingSessionName !== void 0) {
          let targetSessionId = existingSessionId;
          if (targetSessionId === void 0 && existingSessionName !== void 0) {
            const named = await resolveSessionName(client, pairing, existingSessionName);
            if (!named.ok) return badRequest4(named.message);
            targetSessionId = named.sessionId;
          }
          if (targetSessionId === void 0) return badRequest4("peer_dispatch could not resolve the existing session");
          try {
            await client.state({ kind: "session", sessionId: targetSessionId });
          } catch (error) {
            const failure2 = failureFrom3(error, pairing.endpoint);
            const code = failure2.error.code;
            const label = code === "peer/target-unreachable" || code === "device_offline" || code === "peer/result-unknown" ? "could not be reached" : code === "peer/not-found" || code === "peer/not-paired" ? "was not found" : code === "peer/forbidden" || code === "gateway/forbidden" || code === "gateway/unauthorized" ? "was refused" : "is not accessible";
            return {
              ...failure2,
              alias: pairing.alias,
              endpoint: endpointDescriptionOf(pairing),
              sessionId: targetSessionId,
              error: {
                ...failure2.error,
                message: `the existing chat ${targetSessionId} on ${pairing.alias} ${label}: ${failure2.error.message}`
              }
            };
          }
          sessionId = targetSessionId;
          const routeKeys = ["provider", "model", "chain", "reasoningEffort"];
          if (routeKeys.some((key) => routing.value[key] !== void 0)) {
            existingRoute = {
              ...routing.value.provider === void 0 ? {} : { provider: routing.value.provider },
              ...routing.value.model === void 0 ? {} : { model: routing.value.model },
              ...routing.value.chain === void 0 ? {} : { chain: routing.value.chain },
              ...routing.value.reasoningEffort === void 0 ? {} : { reasoningEffort: routing.value.reasoningEffort }
            };
          }
        } else {
          warnAskCapabilities(handshake, effectiveDeps, ["session-create", "session-attach", "create-receipts"]);
          const value = await client.create({
            alias: dialAlias(pairing),
            participant,
            requestId: createRequestId,
            ...cwd === void 0 ? {} : { cwd },
            ...preset === void 0 ? {} : { agentPreset: preset },
            ...routing.value
          });
          sessionId = value.target.sessionId;
        }
      } catch (error) {
        return failureFrom3(error, pairing.endpoint);
      }
      const dispatchRequestId = `peer-dispatch-run-${randomUUID2()}`;
      const record2 = {
        handle,
        caller: exec.agent,
        ...exec.agent?.session === void 0 ? {} : { callerSessionId: exec.agent.session.id },
        alias: pairing.alias,
        ...isStickPairing(pairing) ? { stickId: pairing.peer } : {},
        sessionId,
        requestId: dispatchRequestId,
        createdAt: Date.now(),
        status: "running",
        notified: false
      };
      rememberDispatch(record2);
      const overallMs = typeof request.waitMs === "number" && Number.isFinite(request.waitMs) && request.waitMs > 0 ? Math.trunc(request.waitMs) : waitMs;
      const hopCount = exec.agent === void 0 ? 0 : outboundHopCountOf(exec.agent);
      void watchDispatch(record2, overallMs, {
        message: task,
        mode,
        ...existingRoute === void 0 ? {} : { existingRoute },
        ...hopCount === 0 ? {} : { hopCount }
      });
      return {
        ok: true,
        handle,
        alias: pairing.alias,
        peer: pairing.peer,
        sessionId,
        status: "running",
        note: "background dispatch started; its result is delivered into this session when the remote turn settles"
      };
    }
  });
  ctx.tools.register({
    name: "peer_result",
    annotations: { readOnlyHint: true },
    description: "Fetch the recorded outcome of a peer_dispatch handle (status, final answer, structured errors). Use after the settlement notification, or to poll a running dispatch.",
    parameters: {
      type: "object",
      properties: {
        handle: { type: "string", description: "The handle returned by peer_dispatch." }
      },
      required: ["handle"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          handle: { type: "string" },
          alias: { type: "string" },
          sessionId: { type: "string" },
          status: { type: "string" },
          createdAt: { type: "string" },
          settledAt: { type: "string" },
          settlement: { type: "string" },
          answer: { type: "string" },
          terminalState: { type: "string" },
          result: {},
          error: failureSchema(),
          note: { type: "string" }
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const record2 = narrow5(value);
        const failure2 = dispatchFailure(record2.settlement, record2.result);
        return [{
          type: "text",
          text: record2.ok === true ? `peer_result ${String(record2.handle)} [${String(record2.status)}]${typeof record2.answer === "string" && record2.answer !== "" ? ` \u2014 ${record2.answer}` : ""}${failure2 === void 0 ? "" : ` \u2014 ${failure2}`}${typeof record2.note === "string" && record2.note !== "" ? ` (${record2.note})` : ""}` : `peer_result failed: ${String(narrow5(record2.error).message ?? "")}`
        }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow5(args);
      const handle = typeof request.handle === "string" && request.handle !== "" ? request.handle : void 0;
      if (handle === void 0) return badRequest4("peer_result needs a handle");
      const record2 = dispatches.get(handle);
      if (record2 === void 0) {
        return { ok: false, error: { code: "peer/not-found", message: `no dispatch handle ${JSON.stringify(handle)} on this host` } };
      }
      const online = record2.stickId === void 0 || stickTargetLink(pairingsPath, record2.stickId).state === "online";
      if (record2.status === "unknown" && online) {
        record2.status = "running";
        record2.error = void 0;
        record2.settlement = void 0;
        record2.settledAt = void 0;
        await Promise.race([watchDispatch(record2, waitMs), delay2(RESULT_REFRESH_MS, closed.signal)]);
        if (record2.status === "running") record2.notified = false;
        persistDispatches();
      }
      const shaped = record2.result === void 0 ? {} : narrow5(record2.result);
      const answer = typeof shaped.answer === "string" ? shaped.answer : "";
      return {
        ok: true,
        handle,
        alias: record2.alias,
        ...record2.sessionId === void 0 ? {} : { sessionId: record2.sessionId },
        status: record2.status,
        createdAt: new Date(record2.createdAt).toISOString(),
        ...record2.settledAt === void 0 ? {} : { settledAt: new Date(record2.settledAt).toISOString() },
        ...record2.settlement === void 0 ? {} : { settlement: record2.settlement },
        ...answer === "" ? {} : { answer },
        ...typeof shaped.terminalState === "string" ? { terminalState: shaped.terminalState } : {},
        ...record2.result === void 0 ? {} : { result: record2.result },
        ...record2.error === void 0 ? {} : { error: record2.error },
        note: record2.status === "running" ? online ? "remote turn still running; the result is also delivered as a notification when it settles" : "the PC is not connected, so the outcome is not known yet; the result is delivered as a notification once the PC is back" : ""
      };
    }
  });
  ctx.tools.register({
    name: "peer_cancel",
    description: "Cancel the active turn on a paired peer session, attributed to this caller. A human on the remote preempts peers; this asks the remote to stop.",
    parameters: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Pairing alias of the peer session." },
        sessionId: { type: "string", description: "Session whose active turn is stopped (default: the alias-bound Session). Required on self when no Session is bound; find it with peer_find." }
      },
      required: ["alias"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          alias: { type: "string" },
          cancelled: { type: "boolean" },
          stopIntent: stopIntentSchema(),
          confirmation: { type: "string" },
          note: { type: "string" },
          error: failureSchema()
        },
        required: ["ok"]
      },
      render: (_args, value) => {
        const record2 = narrow5(value);
        return [{
          type: "text",
          text: record2.ok === true ? `${record2.cancelled === true ? "Stop requested on" : "No active turn reported on"} ${String(record2.alias)} \u2014 ${String(record2.note ?? "")}${record2.stopIntent === void 0 ? "" : `
${stopIntentText(record2.stopIntent)}`}` : `peer_cancel failed: ${String(narrow5(record2.error).message ?? "")}`
        }];
      }
    },
    async execute(args) {
      const request = narrow5(args);
      const alias = requireAlias2(request.alias);
      const session = nonEmptyTextOf("sessionId", request.sessionId);
      if (session !== void 0 && !session.ok) return badRequest4(session.message);
      const { pairing, document } = resolveEntry(pairingsPath, alias);
      const client = makeClient4(pairing, config, document.device, effectiveDeps);
      try {
        const value = await client.cancel({ target: sessionTargetOf(pairing, session?.value), participant: participantOf(config, document, pairing) });
        if (value.stopIntent === void 0) effectiveDeps.onCompatibilityWarning?.("peer cancel did not report stop-intent");
        return {
          ok: true,
          alias,
          cancelled: value.cancelled,
          ...value.stopIntent === void 0 ? {} : { stopIntent: value.stopIntent },
          confirmation: "confirmed",
          note: value.cancelled ? "remote Stop was requested; this does not prove teardown" : "remote session had no active turn"
        };
      } catch (error) {
        if (error instanceof PeerBridgeError && (error.code === "peer/target-unreachable" || error.code === "peer/result-unknown")) {
          const reread = await client.state(sessionTargetOf(pairing, session?.value)).catch(() => void 0);
          if (reread !== void 0 && reread.state.latch !== "running") {
            return {
              ok: true,
              alias,
              cancelled: false,
              confirmation: "lost",
              ...reread.state.stopIntent === void 0 ? {} : { stopIntent: reread.state.stopIntent },
              note: "the cancel confirmation was lost (transport failure); the remote reports no active turn \u2014 it may have completed or been cancelled"
            };
          }
        }
        return failureFrom3(error, pairing.endpoint);
      }
    }
  });
  for (const record2 of dispatches.values()) {
    record2.caller ??= liveCaller(record2);
    if (record2.status === "running") void watchDispatch(record2, waitMs);
    else if (!record2.notified) deliverDispatchNotice(record2, persistDispatches);
  }
}
function isLinkLoss(result, deadline, linkChanged) {
  const shaped = narrow5(result);
  if (shaped.terminal !== void 0 || shaped.status === "waiting_approval") return false;
  if (linkChanged) return true;
  const kind = classifyPeerSettlement(result).kind;
  if (kind === "target-unreachable" || kind === "timeout" && Date.now() < deadline - 100) return true;
  const { code } = narrow5(shaped.error);
  return code === "device_offline" || code === "peer/result-unknown" || code === "peer/forbidden";
}
function defaultDispatchPath(noticesDir) {
  return join5(noticesDir, "peer-bridge", "dispatches.json");
}
function loadDispatches(path) {
  const out = /* @__PURE__ */ new Map();
  try {
    if (!existsSync2(path)) return out;
    const raw = JSON.parse(readFileSync4(path, "utf8"));
    if (raw.version !== 1 || !Array.isArray(raw.records)) return out;
    for (const value of raw.records) {
      if (value === null || typeof value !== "object") continue;
      const row = value;
      if (typeof row.handle !== "string" || typeof row.alias !== "string" || typeof row.createdAt !== "number") continue;
      const status = row.status === "settled" || row.status === "failed" || row.status === "unknown" ? row.status : "running";
      out.set(row.handle, {
        handle: row.handle,
        caller: void 0,
        ...typeof row.callerSessionId === "string" ? { callerSessionId: row.callerSessionId } : {},
        alias: row.alias,
        ...typeof row.stickId === "string" ? { stickId: row.stickId } : {},
        createdAt: row.createdAt,
        ...typeof row.sessionId === "string" ? { sessionId: row.sessionId } : {},
        ...typeof row.requestId === "string" ? { requestId: row.requestId } : {},
        status,
        ...typeof row.settledAt === "number" ? { settledAt: row.settledAt } : {},
        ...row.result === void 0 ? {} : { result: row.result },
        ...row.error !== void 0 && typeof row.error === "object" ? { error: row.error } : {},
        ...typeof row.settlement === "string" ? { settlement: row.settlement } : {},
        notified: row.notified === true
      });
    }
  } catch {
  }
  return out;
}
function saveDispatches(path, records) {
  try {
    mkdirSync4(dirname6(path), { recursive: true, mode: 448 });
    const rows = [];
    for (const record2 of records.values()) {
      rows.push({
        handle: record2.handle,
        ...record2.callerSessionId === void 0 ? {} : { callerSessionId: record2.callerSessionId },
        alias: record2.alias,
        ...record2.stickId === void 0 ? {} : { stickId: record2.stickId },
        createdAt: record2.createdAt,
        ...record2.sessionId === void 0 ? {} : { sessionId: record2.sessionId },
        ...record2.requestId === void 0 ? {} : { requestId: record2.requestId },
        status: record2.status,
        ...record2.settledAt === void 0 ? {} : { settledAt: record2.settledAt },
        ...record2.result === void 0 ? {} : { result: record2.result },
        ...record2.error === void 0 ? {} : { error: record2.error },
        ...record2.settlement === void 0 ? {} : { settlement: record2.settlement },
        notified: record2.notified
      });
    }
    let body = JSON.stringify({ version: 1, records: rows });
    if (body.length > 15e5) {
      for (const row of rows) {
        if (row.status !== "running") row.result = void 0;
      }
      body = JSON.stringify({ version: 1, records: rows });
    }
    writeFileSync2(path, body, { mode: 384 });
  } catch {
  }
}
function warnAskCapabilities(host, deps, capabilities) {
  for (const capability of capabilities) {
    if (!host.capabilities.includes(capability)) deps.onCompatibilityWarning?.(`peer host does not advertise ${capability}`);
  }
}
function lostInputReply(client, kind, alias, requestId, createRequestId, error) {
  if (!(error instanceof PeerBridgeError)) return void 0;
  const reason = error.details.reason;
  if (error.code !== "peer/target-unreachable" && error.code !== "peer/result-unknown" && reason !== "missing-result-envelope" && !(error.code === "peer/unavailable" && reason === "receipt-finalize-failed")) return void 0;
  return (async () => {
    const receipt = await client.receipt({ alias, requestId: kind === "create" ? createRequestId : requestId, kind }, AbortSignal.timeout(HOST_PROBE_TIMEOUT_MS)).catch(() => void 0);
    const dispositions = kind === "create" ? ["created", "adopted"] : ["queued", "claimed", "cancelled_before_dispatch", "terminal"];
    const disposition = receipt?.found === true && dispositions.includes(receipt.disposition) ? receipt.disposition : "unknown";
    return {
      ok: false,
      alias,
      requestId,
      ...kind === "create" ? { createRequestId } : {},
      disposition,
      ...receipt?.sessionId === void 0 ? {} : { sessionId: receipt.sessionId },
      ...receipt?.instanceId === void 0 ? {} : { instanceId: receipt.instanceId },
      ...receipt?.terminalState === void 0 ? {} : { terminalState: receipt.terminalState },
      error: { code: error.code, message: `Peer ${kind} reply could not be confirmed; receipt disposition: ${disposition}.` }
    };
  })();
}
async function runAsk(ctx, options) {
  const result = await runAskInner(ctx, options);
  const settlement = classifyPeerSettlement(result);
  const shaped = narrow5(result);
  const sessionId = typeof shaped.sessionId === "string" ? shaped.sessionId : void 0;
  if (options.isInterim?.(result) === true) return result;
  if (settlement.kind !== "waiting-approval") {
    options.onEngagement?.({ type: "settle", settlement, ...sessionId === void 0 ? {} : { sessionId } });
  }
  const answer = typeof shaped.answer === "string" && shaped.answer !== "" ? shaped.answer.slice(0, 1e3) : void 0;
  const errorRecord = shaped.error === void 0 ? void 0 : narrow5(shaped.error);
  const error = errorRecord !== void 0 && typeof errorRecord.code === "string" ? { code: errorRecord.code, message: String(errorRecord.message ?? "") } : void 0;
  options.onSessionChanged?.({
    alias: options.alias,
    ...sessionId === void 0 ? {} : { sessionId },
    ...options.resume === void 0 && options.requestId !== void 0 ? { requestId: options.requestId } : {},
    status: sessionChangedStatus(settlement.kind),
    settlement: settlement.kind,
    ...answer === void 0 ? {} : { answer },
    ...error === void 0 ? {} : { error },
    at: (/* @__PURE__ */ new Date()).toISOString()
  });
  return result;
}
async function runAskInner(ctx, options) {
  const { pairing, document } = resolveEntry(options.pairingsPath, options.alias);
  const client = makeClient4(pairing, options.config, document.device, options.deps);
  const participant = participantOf(options.config, document, pairing);
  const resumed = options.resume !== void 0 && options.resume !== "";
  const requestId = options.resume ?? options.requestId ?? (options.toolCallKey === void 0 ? `peer-bridge-${randomUUID2()}` : `peer-bridge-${createHash3("sha256").update(options.toolCallKey).digest("hex")}`);
  const createRequestId = `peer-bridge-create-${createHash3("sha256").update(requestId).digest("hex")}`;
  let created = false;
  let createAttempted = false;
  let handshake;
  try {
    handshake = await client.handshake();
    warnAskCapabilities(handshake, options.deps, ["bounded-follow", "ask-idempotent-answer"]);
  } catch (error) {
    return failureFrom3(error, pairing.endpoint);
  }
  let resolvedSessionId = options.sessionId;
  if (resolvedSessionId === void 0 && options.sessionName !== void 0 && !resumed) {
    const named = await resolveSessionName(client, pairing, options.sessionName);
    if (!named.ok) return badRequest4(named.message);
    resolvedSessionId = named.sessionId;
  }
  let requestedTarget = resolvedSessionId === void 0 ? targetOf(pairing) : { kind: "session", sessionId: resolvedSessionId };
  if (resolvedSessionId !== void 0 && !resumed) {
    warnAskCapabilities(handshake, options.deps, ["session-attach"]);
    try {
      await client.attach({ alias: dialAlias(pairing), participant, sessionId: resolvedSessionId });
    } catch (error) {
      return failureFrom3(error, pairing.endpoint);
    }
  }
  const hopCount = options.hopCount;
  let baseline;
  const createOrReplay = async () => {
    createAttempted = true;
    const defaults = pairing.create ?? {};
    const routeOverride = options.createRouting.provider !== void 0 || options.createRouting.chain !== void 0;
    const routing = { ...routeOverride ? {} : pairing.createRouting ?? {}, ...options.createRouting };
    warnAskCapabilities(handshake, options.deps, [
      "session-create",
      "create-receipts",
      ...routing.provider !== void 0 || routing.chain !== void 0 ? ["model-routing-at-create"] : [],
      ...routing.maxTotalTokens === void 0 ? [] : ["token-ceiling"]
    ]);
    const preset = options.createPreset ?? (typeof defaults.agentPreset === "string" ? defaults.agentPreset : void 0);
    const value = await client.create({
      alias: dialAlias(pairing),
      participant,
      requestId: createRequestId,
      ...options.createCwd !== void 0 ? { cwd: options.createCwd } : typeof defaults.cwd === "string" ? { cwd: defaults.cwd } : {},
      ...preset === void 0 ? {} : { agentPreset: preset },
      ...routing
    });
    created = value.created;
    requestedTarget = { kind: "session", sessionId: value.target.sessionId };
    return client.state(requestedTarget);
  };
  try {
    baseline = await client.state(requestedTarget);
  } catch (error) {
    const code = error instanceof PeerBridgeError ? error.code : "";
    if (resumed || !options.allowCreate || requestedTarget.kind !== "alias" || code !== "peer/not-paired" && code !== "peer/not-found") {
      return failureFrom3(error, pairing.endpoint);
    }
    try {
      baseline = await createOrReplay();
    } catch (createError) {
      return lostInputReply(client, "create", dialAlias(pairing), requestId, createRequestId, createError) ?? { ...failureFrom3(createError, pairing.endpoint), requestId, createRequestId };
    }
  }
  if (!resumed && !createAttempted && requestedTarget.kind === "alias" && handshake.capabilities.includes("input-disposition") && (options.requestId !== void 0 || Object.keys(options.createRouting).length > 0)) {
    try {
      const prior = await client.receipt({ alias: dialAlias(pairing), requestId: createRequestId, kind: "create" }, AbortSignal.timeout(HOST_PROBE_TIMEOUT_MS));
      if (prior.found) baseline = await createOrReplay();
    } catch (error) {
      return (createAttempted ? lostInputReply(client, "create", dialAlias(pairing), requestId, createRequestId, error) : void 0) ?? { ...failureFrom3(error, pairing.endpoint), requestId, createRequestId };
    }
  }
  if (options.onEngagement !== void 0) {
    options.onEngagement({ type: "open", sessionId: baseline.target.sessionId });
  }
  const mode = options.mode ?? "queue";
  const route = options.existingRoute;
  const hasRoute = route !== void 0 && Object.keys(route).length > 0;
  if (!resumed && mode === "steer" && !handshake.capabilities.includes("prompt-steer")) {
    return { ok: false, alias: pairing.alias, sessionId: baseline.target.sessionId, error: { code: "peer/capability-missing", message: "this target does not support steering a running turn; upgrade the host" } };
  }
  if (!resumed && hasRoute) {
    const routeError = existingRouteError(route);
    if (routeError !== void 0) return badRequest4(routeError);
    if (!handshake.capabilities.includes("model-switch")) {
      return { ok: false, alias: pairing.alias, sessionId: baseline.target.sessionId, error: { code: "peer/capability-missing", message: "this target does not support switching models; upgrade the host" } };
    }
  }
  let replaying = false;
  if (!resumed && (mode === "replace" || hasRoute) && options.requestId !== void 0 && handshake.capabilities.includes("input-disposition")) {
    try {
      const prior = await client.receipt({ alias: dialAlias(pairing), requestId, kind: "prompt" }, AbortSignal.timeout(HOST_PROBE_TIMEOUT_MS));
      replaying = prior.found;
    } catch (error) {
      return { ...failureFrom3(error, pairing.endpoint), requestId };
    }
  }
  const baselineState = narrow5(baseline.state);
  const queuedBefore = typeof baselineState.queuedMessages === "number" && Number.isSafeInteger(baselineState.queuedMessages) && baselineState.queuedMessages >= 0 ? baselineState.queuedMessages : void 0;
  const canPrepend = handshake.capabilities.includes("prompt-prepend");
  const baselineLast = narrow5(baselineState.lastTurnEnd);
  const replaceBaselineTurn = typeof baselineLast.turn === "number" ? Number(baselineLast.turn) : void 0;
  const baselineSince = typeof baselineState.since === "number" ? baselineState.since : void 0;
  const baselineLastAt = typeof baselineLast.at === "number" ? baselineLast.at : void 0;
  const leadTurnOpen = typeof baselineState.turnOpen === "boolean" ? baselineState.turnOpen : baseline.state.latch === "running" || baseline.state.latch === "waiting_subagents" && (baselineLastAt === void 0 || baselineSince === void 0 || baselineLastAt < baselineSince);
  let replaceNote;
  let prependUsed = false;
  if (!resumed && mode === "replace" && !replaying) {
    const activeTurn = leadTurnOpen;
    const activeDescendants2 = baseline.state.activeDescendants > 0;
    const active = baseline.state.latch !== "idle" || activeDescendants2;
    if (active && hasRoute) {
      if (queuedBefore === void 0) {
        return {
          ok: false,
          alias: pairing.alias,
          sessionId: baseline.target.sessionId,
          error: {
            code: "peer/conflict",
            message: "a route change needs an idle session, but this host does not report queued messages; the old task was NOT stopped and the new message was NOT sent"
          }
        };
      }
      if (queuedBefore > 0) {
        return {
          ok: false,
          alias: pairing.alias,
          sessionId: baseline.target.sessionId,
          error: {
            code: "peer/conflict",
            message: `a route change needs an idle session, but ${String(queuedBefore)} queued message(s) would run next; the old task was NOT stopped and the new message was NOT sent`
          }
        };
      }
    }
    if (active) {
      try {
        await client.cancel({ target: requestedTarget, participant, dropQueued: false });
      } catch (error) {
        return failureFrom3(error, pairing.endpoint);
      }
      const waitMs = Math.min(options.waitMs, REPLACE_IDLE_TIMEOUT_MS);
      try {
        if (activeTurn) {
          const ended = await waitForTurnEnd(client, requestedTarget, replaceBaselineTurn, waitMs, options.signal);
          if (!ended) {
            if (options.signal.aborted) {
              return {
                ok: false,
                alias: pairing.alias,
                sessionId: baseline.target.sessionId,
                requestId,
                admitted: false,
                error: { code: "peer/aborted", message: "the old task was stopped and the new message was NOT sent (cancelled)" }
              };
            }
            return {
              ok: false,
              pending: true,
              alias: pairing.alias,
              sessionId: baseline.target.sessionId,
              requestId,
              admitted: false,
              error: {
                code: "peer/conflict",
                message: "the old task was asked to stop but its turn did not end in time; the new message was NOT sent"
              },
              note: "the old task was asked to stop; the new message was NOT sent. Retry with the same requestId after the turn ends."
            };
          }
        }
        if (activeDescendants2) {
          const stopped = await waitForDescendantsStopped(client, requestedTarget, waitMs, options.signal);
          if (!stopped) {
            if (options.signal.aborted) {
              return {
                ok: false,
                alias: pairing.alias,
                sessionId: baseline.target.sessionId,
                requestId,
                admitted: false,
                error: { code: "peer/aborted", message: "the old task was stopped and the new message was NOT sent (cancelled)" }
              };
            }
            return {
              ok: false,
              pending: true,
              alias: pairing.alias,
              sessionId: baseline.target.sessionId,
              requestId,
              admitted: false,
              error: {
                code: "peer/conflict",
                message: "the old task was asked to stop but its sub-agents did not stop in time; the new message was NOT sent"
              }
            };
          }
        }
      } catch (error) {
        return failureFrom3(error, pairing.endpoint);
      }
      if (options.signal.aborted) {
        return {
          ok: false,
          alias: pairing.alias,
          sessionId: baseline.target.sessionId,
          requestId,
          admitted: false,
          error: { code: "peer/aborted", message: "the old task was stopped and the new message was NOT sent (cancelled)" }
        };
      }
      if (hasRoute) {
        let idle;
        try {
          idle = await waitForIdle(client, requestedTarget, waitMs, options.signal);
        } catch (error) {
          return failureFrom3(error, pairing.endpoint);
        }
        if (!idle) {
          return {
            ok: false,
            pending: true,
            alias: pairing.alias,
            sessionId: baseline.target.sessionId,
            requestId,
            admitted: false,
            error: {
              code: "peer/conflict",
              message: "the old task was stopped, but the session did not become idle for the route change; the route was NOT changed and the new message was NOT sent"
            }
          };
        }
      }
    }
  }
  if (!resumed && hasRoute && !replaying) {
    if (mode !== "replace") {
      const busy = baseline.state.latch !== "idle" || baseline.state.activeDescendants > 0;
      if (busy) {
        return {
          ok: false,
          alias: pairing.alias,
          sessionId: baseline.target.sessionId,
          error: { code: "peer/conflict", message: "the session is busy; a model switch requires an idle session and no message was sent" }
        };
      }
    }
    if (mode === "replace" && queuedBefore !== void 0 && queuedBefore > 0) {
      return {
        ok: false,
        alias: pairing.alias,
        sessionId: baseline.target.sessionId,
        error: {
          code: "peer/conflict",
          message: `a route change needs an idle session, but ${String(queuedBefore)} queued message(s) would run next; the route was NOT changed and the new message was NOT sent`
        }
      };
    }
    try {
      await client.selectModel({
        target: requestedTarget,
        participant,
        requestId: `peer-bridge-route-${createHash3("sha256").update(requestId).digest("hex")}`,
        provider: route.provider ?? "",
        model: route.model ?? "",
        ...route.chain === void 0 ? {} : { chain: route.chain },
        ...route.reasoningEffort === void 0 ? {} : { reasoningEffort: route.reasoningEffort }
      });
    } catch (error) {
      return failureFrom3(error, pairing.endpoint);
    }
  }
  if (!resumed && mode === "replace" && !replaying) {
    if (canPrepend) {
      prependUsed = true;
      replaceNote = queuedBefore === void 0 ? "the new message was placed ahead of any queued messages" : `the new message was placed ahead of ${String(queuedBefore)} queued message(s)`;
    } else if (queuedBefore !== void 0 && queuedBefore > 0) {
      replaceNote = `${String(queuedBefore)} queued message(s) run before the new message`;
    } else if (queuedBefore === void 0) {
      replaceNote = "this host does not report queued messages; any queued messages run before the new message";
    }
  }
  if (!createAttempted && Object.keys(options.createRouting).length > 0) {
    return badRequest4(resumed ? "peer_ask resume cannot change the model; call peer_switch_model first if the turn needs another route" : "peer_ask model options apply only when this call creates the session; this session already exists \u2014 use peer_switch_model to change its model");
  }
  let prompt;
  if (!resumed) {
    warnAskCapabilities(handshake, options.deps, ["prompt-receipts", "input-disposition"]);
    try {
      if (requestedTarget.kind === "alias") {
        let sessionId = baseline.target.sessionId;
        if (options.requestId !== void 0 && handshake.capabilities.includes("input-disposition")) {
          const prior = await client.receipt({ alias: dialAlias(pairing), requestId, kind: "prompt" }, AbortSignal.timeout(HOST_PROBE_TIMEOUT_MS));
          if (prior.found && prior.sessionId !== void 0 && prior.sessionId !== sessionId) {
            requestedTarget = { kind: "session", sessionId: prior.sessionId };
            baseline = await client.state(requestedTarget);
            sessionId = baseline.target.sessionId;
          }
        }
        requestedTarget = { kind: "session", sessionId };
      }
    } catch (error) {
      return { ...failureFrom3(error, pairing.endpoint), requestId };
    }
    try {
      prompt = await client.prompt({
        target: requestedTarget,
        participant,
        requestId,
        content: [{ type: "text", text: options.message }],
        ...mode === "steer" ? { mode: "steer" } : {},
        ...prependUsed ? { prepend: true } : {},
        ...hopCount === void 0 ? {} : { hopCount }
      });
    } catch (error) {
      return lostInputReply(client, "prompt", dialAlias(pairing), requestId, createRequestId, error) ?? { ...failureFrom3(error, pairing.endpoint), requestId };
    }
  }
  const input = {
    ...createAttempted ? { createRequestId } : {},
    ...prompt?.disposition === void 0 ? {} : { disposition: prompt.disposition },
    ...prompt?.terminalState === void 0 ? {} : { terminalState: prompt.terminalState },
    ...prompt?.replayed === void 0 ? {} : { replayed: prompt.replayed },
    ...queuedBefore === void 0 ? {} : { queuedBefore },
    ...prependUsed ? { prepend: true } : {},
    ...replaceNote === void 0 ? {} : { replaceNote },
    instanceId: prompt?.instanceId ?? handshake.instanceId
  };
  const baselineTurn = options.requestId !== void 0 || prompt?.replayed === true ? 0 : baseline.state.lastTurnEnd?.turn ?? 0;
  if (prompt?.disposition === "cancelled_before_dispatch") {
    return { ...input, ok: false, alias: pairing.alias, sessionId: baseline.target.sessionId, requestId, created, admitted: true };
  }
  const controller = new AbortController();
  const cardsAbort = new AbortController();
  const cardSignal = options.cardSignal ?? options.signal;
  const notifiedAsks = /* @__PURE__ */ new Set();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.waitMs);
  const relayAbort = () => {
    controller.abort();
  };
  options.signal.addEventListener("abort", relayAbort, { once: true });
  let lastFrameAt = Date.now();
  let hostSilent = false;
  const watchdog = options.probeIntervalMs > 0 ? (async () => {
    while (!controller.signal.aborted) {
      await delay2(options.probeIntervalMs, controller.signal);
      if (controller.signal.aborted) return;
      if (Date.now() - lastFrameAt < options.probeIntervalMs) continue;
      const reachable = await client.probe(requestedTarget, { timeoutMs: HOST_PROBE_TIMEOUT_MS, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!reachable) {
        hostSilent = true;
        controller.abort();
        return;
      }
    }
  })() : void 0;
  const asks = /* @__PURE__ */ new Map();
  let latch = baseline.state.latch;
  let cursor = baseline.cursor;
  const admitted = !resumed;
  let terminal;
  let detached = false;
  let approvalPause = false;
  let activeDescendants = baseline.state.activeDescendants;
  let descendantsExact = baseline.state.descendantsExact;
  let pendingNow = baseline.state.pendingAsks;
  let pendingAskCount = pendingNow.length;
  const answerParts = [];
  let answerTurn;
  const seenSeqs = /* @__PURE__ */ new Set();
  let admittedTurn = resumed ? baseline.state.latch === "idle" && baseline.state.lastTurnEnd !== void 0 ? baseline.state.lastTurnEnd.turn : baselineTurn + 1 : void 0;
  let observedTurn;
  let admissionSeen = false;
  let abandoned = false;
  let quietExpired = false;
  let repairing = false;
  let quietTimer;
  const clearQuiet = () => {
    if (quietTimer !== void 0) {
      clearTimeout(quietTimer);
      quietTimer = void 0;
    }
  };
  const armQuiet = () => {
    clearQuiet();
    quietTimer = setTimeout(() => {
      quietExpired = true;
      controller.abort();
    }, options.settleMs);
  };
  const settledNow = () => !repairing && isPeerSessionSettled({
    terminal,
    latch,
    activeDescendants,
    descendantsExact,
    pendingAskCount
  });
  const inFlight = /* @__PURE__ */ new Set();
  const withdrawMissing = (pending) => {
    const present = new Set(pending.map((ask) => ask.askId));
    for (const record2 of asks.values()) {
      if (present.has(record2.askId) || record2.withdrawn === true) continue;
      if (record2.decision !== void 0 || record2.relay !== void 0) continue;
      record2.withdrawn = true;
      record2.note = "settled elsewhere first (another device answered) \u2014 local card dismissed";
      options.onEngagement?.({
        type: "notice",
        notice: {
          kind: "ask-answered",
          detail: "the target operator answered the pending ask first"
        }
      });
      record2.card.abort(new Error("remote ask settled before the local answer"));
      options.askCards.release(record2.askId);
    }
  };
  const watchPausedAsks = (pending) => {
    const ids = new Set(pending.map((ask) => ask.askId));
    if (ids.size === 0) return;
    const deadline = Date.now() + PAUSED_ASK_WATCH_MS;
    const watchSignal = AbortSignal.any([cardSignal, cardsAbort.signal]);
    void (async () => {
      let interval = 500;
      while (!watchSignal.aborted && Date.now() < deadline) {
        await sleepUnref2(interval, watchSignal);
        if (watchSignal.aborted) break;
        try {
          const state = await client.state(requestedTarget);
          const remaining = state.state.pendingAsks;
          withdrawMissing(remaining);
          if (!remaining.some((ask) => ids.has(ask.askId))) return;
        } catch {
        }
        interval = Math.min(interval * 2, 5e3);
      }
      withdrawMissing([]);
    })();
  };
  const surface = (pending) => {
    const task = surfacePending(
      ctx,
      client,
      options.noticesPath,
      pairing,
      participant,
      requestedTarget,
      pending,
      asks,
      options.remoteApprovals,
      AbortSignal.any([cardSignal, cardsAbort.signal]),
      options.agent,
      options.askCards
    ).catch((error) => {
      ctx.logger?.warn?.(`enpoi-peer-bridge: surfacing remote asks failed: ${errorText2(error)}`);
    }).finally(() => {
      inFlight.delete(task);
    });
    inFlight.add(task);
  };
  const surfaceFrame = async (pending) => {
    withdrawMissing(pending);
    for (const ask of pending) {
      if (notifiedAsks.has(ask.askId)) continue;
      notifiedAsks.add(ask.askId);
      options.onEngagement?.({
        type: "notice",
        notice: {
          kind: "ask-pending",
          askId: ask.askId,
          detail: askPendingNoticeText(pairing.alias, ask)
        }
      });
    }
    while (inFlight.size >= MAX_SURFACE_TASKS) await Promise.race(inFlight);
    surface(pending);
  };
  const absorb = (record2) => {
    if (recordPromptRequestId(record2) === requestId) {
      if (!admissionSeen) {
        admissionSeen = true;
        const turn2 = recordTurn(record2) ?? observedTurn;
        if (turn2 !== void 0) admittedTurn = turn2;
      }
    }
    if (typeof record2.seq === "number") {
      if (seenSeqs.has(record2.seq)) return;
      seenSeqs.add(record2.seq);
    }
    const turn = recordTurn(record2);
    if (record2.type === "user/message" && admittedTurn !== void 0 && recordPromptRequestId(record2) !== requestId) {
      const promptTurn = turn ?? observedTurn;
      if (promptTurn !== void 0 && promptTurn !== admittedTurn && recordSourceKind(record2) === "user") abandoned = true;
      const actor = recordParticipant(record2);
      if (recordSourceKind(record2) === "user" && actor?.kind !== "peer" && promptTurn !== void 0 && promptTurn >= admittedTurn) {
        options.onEngagement?.({
          type: "notice",
          notice: {
            kind: promptTurn === admittedTurn ? "steered" : "interrupted",
            turn: promptTurn,
            detail: `the target operator ${promptTurn === admittedTurn ? "steered" : "interrupted"} the followed turn`
          }
        });
      }
    }
    if (record2.type === "turn/start" && turn !== void 0) {
      observedTurn = turn;
      if (admissionSeen && admittedTurn === void 0) admittedTurn = turn;
      return;
    }
    if (admittedTurn === void 0 && admissionSeen && turn !== void 0) admittedTurn = turn;
    const floor = admittedTurn ?? baselineTurn + 1;
    const attributed = admittedTurn !== void 0 && turn !== void 0 && turn >= admittedTurn && (!abandoned || turn <= admittedTurn);
    if (!attributed) return;
    if (record2.type === "assistant/message" && turn !== void 0 && turn >= floor) {
      const text2 = recordAssistantText(record2);
      if (text2 !== "") {
        if (answerTurn === void 0 || turn > answerTurn) {
          answerTurn = turn;
          answerParts.length = 0;
        }
        if (turn === answerTurn) answerParts.push(text2);
      }
      return;
    }
    const end = recordTerminal(record2);
    if (end !== void 0 && end.turn >= floor) {
      if (answerTurn !== void 0 && answerTurn !== end.turn) {
        answerTurn = void 0;
        answerParts.length = 0;
      }
      terminal = end;
    }
  };
  try {
    for await (const frame of client.follow({ target: requestedTarget }, controller.signal)) {
      lastFrameAt = Date.now();
      if (frame.type === "gap") {
        repairing = true;
        clearQuiet();
        continue;
      }
      if (frame.type === "snapshot") {
        repairing = false;
        cursor = frame.cursor;
        latch = frame.state.latch;
        activeDescendants = frame.state.activeDescendants;
        descendantsExact = frame.state.descendantsExact;
        pendingNow = frame.state.pendingAsks;
        pendingAskCount = pendingNow.length;
        for (const record2 of frame.records) absorb(record2);
        await surfaceFrame(pendingNow);
      } else if (frame.type === "state") {
        cursor = frame.cursor;
        latch = frame.state.latch;
        activeDescendants = frame.state.activeDescendants;
        descendantsExact = frame.state.descendantsExact;
        pendingNow = frame.state.pendingAsks;
        pendingAskCount = pendingNow.length;
        await surfaceFrame(pendingNow);
      } else if (frame.type === "event") {
        cursor = Math.max(cursor, frame.record.seq);
        absorb(frame.record);
      } else if (frame.type === "end") {
        if (frame.reason === "target-detached") detached = true;
        else repairing = false;
        break;
      }
      if (repairing) continue;
      if (latch === "waiting_approval" && pendingNow.length > 0) {
        approvalPause = true;
        break;
      }
      if (abandoned && terminal !== void 0) break;
      if (terminal !== void 0) {
        if (settledNow()) armQuiet();
        else clearQuiet();
      }
    }
  } catch (error) {
    const gapFailure = error instanceof PeerBridgeError && error.code === "peer/gap";
    if (gapFailure && terminal !== void 0 && !timedOut && !controller.signal.aborted) {
      try {
        const confirmed = await client.state(requestedTarget);
        latch = confirmed.state.latch;
        activeDescendants = confirmed.state.activeDescendants;
        descendantsExact = confirmed.state.descendantsExact;
        pendingNow = confirmed.state.pendingAsks;
        pendingAskCount = pendingNow.length;
        cursor = Math.max(cursor, confirmed.cursor);
      } catch {
      }
      if (!settledNow()) {
        return { ...failureFrom3(error, pairing.endpoint), ...input, requestId, admitted, alias: pairing.alias, sessionId: baseline.target.sessionId };
      }
    } else if (!timedOut && !controller.signal.aborted) {
      return { ...failureFrom3(error, pairing.endpoint), ...input, requestId, admitted, alias: pairing.alias, sessionId: baseline.target.sessionId };
    }
  } finally {
    clearTimeout(timer);
    clearQuiet();
    options.signal.removeEventListener("abort", relayAbort);
    controller.abort();
    if (approvalPause) {
      await Promise.allSettled(watchdog === void 0 ? [] : [watchdog]);
    } else {
      cardsAbort.abort();
      await Promise.allSettled([...inFlight, ...watchdog === void 0 ? [] : [watchdog]]);
    }
  }
  if (quietExpired) {
    try {
      const confirmed = await client.state(requestedTarget);
      latch = confirmed.state.latch;
      activeDescendants = confirmed.state.activeDescendants;
      descendantsExact = confirmed.state.descendantsExact;
      pendingAskCount = confirmed.state.pendingAsks.length;
      cursor = Math.max(cursor, confirmed.cursor);
    } catch {
    }
  }
  if (hostSilent) {
    return {
      ...input,
      ok: false,
      pending: true,
      status: "host_unreachable",
      settled: false,
      alias: pairing.alias,
      sessionId: baseline.target.sessionId,
      created,
      requestId,
      admitted,
      ...resumed ? { resumed: true } : {},
      answer: answerParts.join("\n").trim(),
      asks: askLines(asks),
      pendingAsks: pendingNow.map(askPayload),
      latch,
      cursor,
      note: [
        `the remote host stopped answering mid-turn (no frame for ${String(options.probeIntervalMs)}ms and the reachability probe failed) \u2014 it may be asleep`,
        "the remote turn was NOT cancelled and may resume if the host wakes",
        `call peer_ask again with resume: ${JSON.stringify(requestId)} to re-follow`
      ].join(" \u2014 ")
    };
  }
  if (detached) {
    return {
      ...input,
      ok: false,
      pending: true,
      alias: pairing.alias,
      sessionId: baseline.target.sessionId,
      created,
      requestId,
      admitted,
      ...resumed ? { resumed: true } : {},
      asks: askLines(asks),
      latch,
      cursor,
      note: "the remote pairing/session binding disappeared (target-detached)"
    };
  }
  if (approvalPause) {
    watchPausedAsks(pendingNow);
    const ids = pendingNow.map((ask) => ask.askId);
    return {
      ...input,
      ok: false,
      pending: true,
      status: "waiting_approval",
      settled: false,
      alias: pairing.alias,
      sessionId: baseline.target.sessionId,
      created,
      requestId,
      admitted,
      ...resumed ? { resumed: true } : {},
      asks: askLines(asks),
      pendingAsks: pendingNow.map(askPayload),
      latch,
      cursor,
      note: [
        `the remote turn is waiting_approval on ${String(ids.length)} ask(s): ${ids.join(", ")}`,
        `decide each with peer_asks/peer_answer, then call peer_ask again with resume: ${JSON.stringify(requestId)}`,
        "to follow the same turn to completion (no message is re-sent)"
      ].join(" \u2014 ")
    };
  }
  const answer = answerParts.join("\n").trim();
  if (terminal === void 0) {
    return {
      ...input,
      ok: false,
      pending: true,
      alias: pairing.alias,
      sessionId: baseline.target.sessionId,
      created,
      requestId,
      admitted,
      ...resumed ? { resumed: true } : {},
      answer,
      asks: askLines(asks),
      latch,
      cursor,
      note: `no terminal within ${String(options.waitMs)}ms \u2014 the remote turn is still live (follow it again with peer_ask resume: ${JSON.stringify(requestId)}, or ds peer follow)`
    };
  }
  if (abandoned && !repairing) {
    return {
      ...input,
      ok: terminal.reason === "completed",
      settled: true,
      superseded: true,
      alias: pairing.alias,
      sessionId: baseline.target.sessionId,
      created,
      requestId,
      admitted,
      ...resumed ? { resumed: true } : {},
      turn: terminal.turn,
      terminal: terminal.reason,
      ...terminal.error === void 0 ? {} : {
        remoteError: {
          code: terminal.error.code ?? "unknown",
          message: terminal.error.message ?? "",
          provider: terminal.error.provider ?? "",
          model: terminal.error.model ?? ""
        }
      },
      answer,
      asks: askLines(asks),
      cursor,
      note: `a different operator's prompt opened a later turn after turn ${String(terminal.turn)} ended; returning this turn's own result \u2014 follow the alias again to collect the remainder`
    };
  }
  if (!settledNow()) {
    return {
      ...input,
      ok: false,
      pending: true,
      settled: false,
      alias: pairing.alias,
      sessionId: baseline.target.sessionId,
      created,
      requestId,
      admitted,
      ...resumed ? { resumed: true } : {},
      turn: terminal.turn,
      terminal: terminal.reason,
      ...terminal.error === void 0 ? {} : {
        remoteError: {
          code: terminal.error.code ?? "unknown",
          message: terminal.error.message ?? "",
          provider: terminal.error.provider ?? "",
          model: terminal.error.model ?? ""
        }
      },
      answer,
      asks: askLines(asks),
      latch,
      cursor,
      note: repairing ? "Peer follow lost continuity; history repair did not finish. Follow again to collect the remainder." : `remote turn ${String(terminal.turn)} ended: ${terminal.reason} but the session was not settled when following stopped (${unsettledSummary(latch, activeDescendants, pendingAskCount)}) \u2014 follow again to collect the remainder`
    };
  }
  if (terminal.reason !== "completed") {
    return {
      ...input,
      ok: false,
      settled: true,
      alias: pairing.alias,
      sessionId: baseline.target.sessionId,
      created,
      requestId,
      admitted,
      ...resumed ? { resumed: true } : {},
      turn: terminal.turn,
      terminal: terminal.reason,
      ...terminal.error === void 0 ? {} : {
        remoteError: {
          code: terminal.error.code ?? "unknown",
          message: terminal.error.message ?? "",
          provider: terminal.error.provider ?? "",
          model: terminal.error.model ?? ""
        }
      },
      answer,
      asks: askLines(asks),
      cursor,
      note: `remote turn ${String(terminal.turn)} ended: ${terminal.reason}`
    };
  }
  return {
    ...input,
    ok: true,
    settled: true,
    alias: pairing.alias,
    sessionId: baseline.target.sessionId,
    created,
    requestId,
    admitted,
    ...resumed ? { resumed: true } : {},
    turn: terminal.turn,
    terminal: "completed",
    answer,
    asks: askLines(asks),
    cursor,
    note: asks.size === 0 ? "" : "remote asks were raised locally; see asks[] for the decisions relayed"
  };
}
function unsettledSummary(latch, activeDescendants, pendingAskCount) {
  if (activeDescendants > 0) return `${String(activeDescendants)} live descendant(s)`;
  if (pendingAskCount > 0) return `${String(pendingAskCount)} pending ask(s)`;
  if (latch === "running") return "a turn is still running";
  if (latch === "waiting_subagents") return "descendants are still settling";
  if (latch === "waiting_approval") return "an ask is pending";
  return "the quiet window had not elapsed";
}
async function surfacePending(ctx, client, noticesPath, pairing, participant, target, pending, asks, remoteApprovals, signal, agent, askCards) {
  const sessionLabel = target.kind === "session" ? target.sessionId : pairing.remoteSessionId ?? pairing.alias;
  const tasks = [];
  for (const ask of pending) {
    if (asks.has(ask.askId) || askCards.has(ask.askId)) continue;
    const record2 = {
      askId: ask.askId,
      kind: ask.kind,
      ...ask.kind === "approval" && ask.toolName !== void 0 ? { toolName: ask.toolName } : {},
      ...ask.kind === "approval" && ask.reason !== void 0 ? { reason: ask.reason } : {},
      surfaced: "notice",
      summary: askSummary(ask),
      card: new AbortController()
    };
    if (!askCards.register(ask.askId, record2.card)) continue;
    asks.set(ask.askId, record2);
    const askSignal = AbortSignal.any([signal, record2.card.signal]);
    tasks.push(surfaceOneAsk(
      ctx,
      client,
      noticesPath,
      pairing,
      participant,
      target,
      ask,
      record2,
      askSignal,
      remoteApprovals,
      agent,
      sessionLabel
    ).finally(() => {
      askCards.release(ask.askId);
    }));
  }
  await Promise.all(tasks);
}
async function surfaceOneAsk(ctx, client, noticesPath, pairing, participant, target, ask, record2, askSignal, remoteApprovals, agent, sessionLabel) {
  if (!remoteApprovals) {
    record2.decision = "unsurfaced";
    record2.note = "remote ask is refused in worker mode: no end-to-end job/fence binding";
    recordAskNotice(noticesPath, pairing.alias, sessionLabel, ask, record2.note);
    return;
  }
  if (ask.kind === "question") {
    await surfaceQuestion(ctx, client, noticesPath, pairing, participant, target, ask, record2, askSignal, agent);
    return;
  }
  const approval = ctx.get("approval");
  if (approval === void 0 || agent === void 0) {
    record2.decision = "unsurfaced";
    record2.note = "local approval service unavailable; ask recorded as a durable notice and answerable via peer_answer";
    recordAskNotice(noticesPath, pairing.alias, sessionLabel, ask, record2.note);
    return;
  }
  let decision;
  try {
    const outcome = await approval.request({
      agent,
      toolName: ask.toolName ?? "peer.ask",
      reason: askLabel(pairing.alias, sessionLabel, ask, pairFingerprint(pairing)),
      signal: askSignal
    });
    if (record2.withdrawn === true || record2.card.signal.aborted) {
      record2.decision = "cancelled";
      return;
    }
    decision = outcome === "allowed-always" || outcome === "allowed-always-broad" ? "allowed-once" : outcome;
    record2.surfaced = "approval";
  } catch {
    if (record2.withdrawn === true || record2.card.signal.aborted) {
      record2.decision = "cancelled";
      return;
    }
    decision = "unsurfaced";
  }
  const mapped = localDecisionToPeerAnswer(decision);
  record2.decision = decision;
  if (mapped.outcome === void 0) {
    record2.note = mapped.note;
    recordAskNotice(noticesPath, pairing.alias, sessionLabel, ask, mapped.note);
    return;
  }
  try {
    await relayAnswer(client, noticesPath, pairing, target, participant, ask, { kind: "approval", outcome: mapped.outcome }, record2, mapped.note);
  } catch (error) {
    const code = error instanceof PeerBridgeError ? error.code : "unknown";
    record2.relay = code === "peer/conflict" ? "conflict" : code === "peer/not-found" ? "not-found" : "failed";
    record2.note = answerRefusal(error) ?? (code === "peer/conflict" ? "another participant answered first (peer/conflict) \u2014 not retried" : `relay failed [${code}]${record2.answerRequestId === void 0 ? "" : "; reuse the answer request ID with the same decision"}`);
  }
}
async function surfaceQuestion(ctx, client, noticesPath, pairing, participant, target, ask, record2, signal, agent) {
  const sessionLabel = target.kind === "session" ? target.sessionId : pairing.remoteSessionId ?? pairing.alias;
  const questions = ask.kind === "question" ? ask.questions ?? [] : [];
  const userQuestions = ctx.get("userQuestions");
  if (userQuestions === void 0 || questions.length === 0) {
    record2.decision = "unsurfaced";
    record2.note = "local user-questions service unavailable; question ask recorded with its options and answerable via peer_answer";
    recordAskNotice(noticesPath, pairing.alias, sessionLabel, ask, record2.note);
    return;
  }
  let answer;
  try {
    answer = await userQuestions.ask({
      questions: questions.map((question) => ({
        id: question.id,
        question: question.question,
        ...question.detail === void 0 ? {} : { detail: question.detail },
        ...question.header === void 0 ? {} : { header: question.header },
        ...question.options === void 0 ? {} : { options: question.options.map((option) => ({ label: option.label, ...option.description === void 0 ? {} : { description: option.description } })) },
        ...question.multiSelect === void 0 ? {} : { multiSelect: question.multiSelect }
      })),
      ...agent === void 0 ? {} : { agent },
      signal
    });
    if (record2.withdrawn === true || record2.card.signal.aborted) {
      record2.decision = "cancelled";
      return;
    }
    record2.surfaced = "question";
    record2.selected = answer.answers.flatMap((item) => item.selected);
  } catch (error) {
    if (record2.withdrawn === true || record2.card.signal.aborted) {
      record2.decision = "cancelled";
      return;
    }
    record2.decision = "unsurfaced";
    record2.note = `local question answerer declined (${errorText2(error)}); question ask recorded with its options and answerable via peer_answer`;
    recordAskNotice(noticesPath, pairing.alias, sessionLabel, ask, record2.note);
    return;
  }
  try {
    await relayAnswer(client, noticesPath, pairing, target, participant, ask, { kind: "question", answer }, record2, "local question answered \u2192 relayed");
  } catch (error) {
    const code = error instanceof PeerBridgeError ? error.code : "unknown";
    record2.relay = code === "peer/conflict" ? "conflict" : code === "peer/not-found" ? "not-found" : "failed";
    record2.note = answerRefusal(error) ?? (code === "peer/conflict" ? "another participant answered first (peer/conflict) \u2014 not retried" : `relay failed [${code}]${record2.answerRequestId === void 0 ? "" : "; reuse the answer request ID with the same decision"}`);
  }
}
async function relayAnswer(client, noticesPath, pairing, target, participant, ask, answer, record2, note) {
  const askId = ask.askId;
  const requestId = recordAnswerId(dirname6(noticesPath), pairing, participant, askId);
  record2.answerRequestId = requestId;
  const result = await client.answer({ target, participant, askId, requestId, answer, ...relayAnswerExtras(ask) });
  if (result.accepted !== true || result.settled !== true) {
    record2.relay = "failed";
    record2.note = "The host did not confirm answer settlement.";
    return;
  }
  record2.relay = "settled";
  record2.note = result.replayed === true ? "the host replayed the recorded answer; no new decision was delivered" : note;
}
function recordAnswerId(directory, pairing, participant, askId) {
  const fingerprint = createHash3("sha256").update(JSON.stringify([pairing.endpoint, pairing.alias, participant.device, participant.name, askId])).digest("hex");
  const requestId = `peer-bridge-answer-${fingerprint}`;
  const store = join5(directory, "answer-requests");
  mkdirSync4(store, { recursive: true, mode: 448 });
  try {
    writeFileSync2(join5(store, fingerprint), `${requestId}
`, { flag: "wx", mode: 384 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  return requestId;
}
function answerRefusal(error) {
  if (!(error instanceof PeerBridgeError)) return void 0;
  switch (error.details.reason) {
    case "request-id-reuse":
      return "This answer request ID belongs to a different decision. Do not retry with changed answers.";
    case "ask-already-settled":
      return "The ask was already settled; this answer did not settle it.";
    case "stale-generation":
      return "The worker restarted; this ask is no longer answerable. Do not retry.";
    case "ask-expired":
      return "The ask expired (including after a worker restart) and is no longer answerable. Do not retry.";
    case "ask-not-found":
      return "The host no longer has this ask for the selected session. Read peer_asks before taking another action.";
    case "ask-store-unavailable":
      return "The host ask journal is unavailable; no answer was confirmed.";
    case "needs-user":
      return "This ask needs the user. Ask your user for a decision, then call peer_answer again with userConfirmed: true.";
    case "ask-write-failed":
      return "The host could not persist the answer; reuse the same request ID and decision if retrying.";
    default:
      return void 0;
  }
}
function recordAskNotice(path, alias, sessionId, ask, note) {
  const notice = {
    at: Date.now(),
    alias,
    sessionId,
    askId: ask.askId,
    kind: ask.kind,
    ...ask.kind === "approval" && ask.toolName !== void 0 ? { toolName: ask.toolName } : {},
    ...ask.kind === "approval" && ask.reason !== void 0 ? { reason: ask.reason } : {},
    ...ask.kind === "question" ? { questions: ask.questions ?? [] } : {},
    note
  };
  appendAskNotice(path, notice);
}
function localPairingOf(target) {
  const pairing = {
    alias: "self",
    peer: target.device(),
    endpoint: target.endpoint,
    exposure: "debug",
    create: {}
  };
  pairing[LOCAL_PAIRING] = target;
  return pairing;
}
function questionSchema() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      askId: { type: "string" },
      questions: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string" },
            question: { type: "string" },
            options: { type: "array", items: { type: "string" } },
            multiSelect: { type: "boolean" }
          },
          required: ["id", "question", "options"]
        }
      }
    },
    required: ["askId", "questions"]
  };
}
function pendingQuestionOf(asks) {
  const question = asks.find((ask) => ask.kind === "question");
  if (question === void 0) return void 0;
  return {
    askId: question.askId,
    questions: (question.questions ?? []).map((item) => ({
      id: item.id,
      question: item.question,
      options: (item.options ?? []).map((option) => option.label),
      ...item.multiSelect === true ? { multiSelect: true } : {}
    }))
  };
}
function statusFromLatch(latch, pendingAsks, lastTurnReason) {
  if (latch === "running" || latch === "waiting_subagents") return "running";
  if (latch === "waiting_approval" || pendingAsks.some((ask) => ask.kind === "question")) return "waiting_for_user";
  if (lastTurnReason === "error" || lastTurnReason === "failed") return "failed";
  return "idle";
}
function workspacesOf(page) {
  const record2 = narrow5(page);
  const rows = Array.isArray(record2.sessions) ? record2.sessions : [];
  const names = /* @__PURE__ */ new Set();
  for (const row of rows) {
    const entry = narrow5(row);
    const label = typeof entry.workspaceTitle === "string" && entry.workspaceTitle !== "" ? entry.workspaceTitle : typeof entry.workspaceId === "string" ? entry.workspaceId : void 0;
    if (label !== void 0 && label !== "") names.add(label);
  }
  return [...names];
}
async function probePairingWithinBudget(pairing, options, run) {
  const key = `${pairing.alias}\0${pairing.endpoint}`;
  const cached = options.offlineCache.get(key);
  if (cached !== void 0) {
    if (cached.until > Date.now()) return { ok: false, error: { ...cached.error } };
    options.offlineCache.delete(key);
  }
  const controller = new AbortController();
  let settled = false;
  let timer;
  let rejectDeadline = () => {
  };
  const deadline = new Promise((_, reject) => {
    rejectDeadline = reject;
  });
  deadline.catch(() => {
  });
  const arm = (ms, error) => {
    if (timer !== void 0) clearTimeout(timer);
    timer = setTimeout(() => {
      if (settled) return;
      controller.abort(error);
      rejectDeadline(error);
    }, ms);
    timer.unref?.();
  };
  const reached = () => {
    if (settled || controller.signal.aborted) return;
    arm(DEVICE_WORK_TIMEOUT_MS, new PeerBridgeError(
      "peer/timeout",
      `${targetNameOf(pairing)} is online but did not finish within ${String(DEVICE_WORK_TIMEOUT_MS / 1e3)} seconds`,
      pairing.endpoint,
      { endpoint: pairing.endpoint, reason: "device-slow" }
    ));
  };
  if (isLocalPairing(pairing)) {
    reached();
  } else if (options.probeTimeoutMs > 0) {
    arm(options.probeTimeoutMs, new PeerBridgeError(
      "peer/target-unreachable",
      `peer probe timed out after ${String(options.probeTimeoutMs)}ms`,
      pairing.endpoint,
      { endpoint: pairing.endpoint, reason: "status-probe-timeout" }
    ));
  }
  try {
    const value = await Promise.race([run(controller.signal, reached), deadline]);
    options.offlineCache.delete(key);
    return { ok: true, value };
  } catch (error) {
    const failure2 = failureFrom3(error, pairing.endpoint).error;
    if (options.offlineCacheMs > 0 && failure2.code === "device_offline" && !isLocalPairing(pairing)) {
      options.offlineCache.set(key, { until: Date.now() + options.offlineCacheMs, error: failure2 });
    }
    return { ok: false, error: failure2 };
  } finally {
    settled = true;
    if (timer !== void 0) clearTimeout(timer);
  }
}
async function probeDeviceStatus(pairing, localDevice, config, deps, options) {
  const outcome = await probePairingWithinBudget(pairing, options, async (signal, reached) => {
    const client = makeClient4(pairing, config, localDevice, deps);
    const handshake = await client.handshake(signal);
    reached();
    if (!handshake.capabilities.includes("session-discovery")) return [];
    try {
      return workspacesOf(await client.sessions({ alias: dialAlias(pairing), limit: 100 }, signal));
    } catch {
      return [];
    }
  });
  const entry = {
    id: pairing.alias,
    name: targetNameOf(pairing),
    alias: pairing.alias,
    online: outcome.ok,
    workspaces: outcome.ok ? outcome.value : []
  };
  if (!outcome.ok) {
    entry.error = outcome.error;
    const lastSeen = outcome.error.lastSeen ?? lastSeenByEndpoint.get(pairing.endpoint);
    if (lastSeen !== void 0) entry.lastSeen = lastSeen;
  }
  return entry;
}
async function listDevicesStatus(pairingsPath, config, deps, options) {
  const localTarget = localTargets.get(pairingsPath);
  const deviceName = localTarget?.device() ?? config.device ?? "local";
  let document;
  try {
    document = readPairingDocument(pairingsPath);
  } catch {
    document = void 0;
  }
  const localDevice = document?.device !== void 0 && document.device !== "" ? document.device : deviceName;
  const selfProbe = (async () => {
    if (localTarget === void 0) return void 0;
    const pairing = localPairingOf(localTarget);
    const online = localTarget.service() !== void 0;
    const entry = {
      id: "self",
      name: deviceName,
      alias: "self",
      online,
      local: true,
      workspaces: []
    };
    if (online) {
      try {
        const client = makeClient4(pairing, config, deviceName, deps);
        entry.workspaces = workspacesOf(await client.sessions({ alias: "self", limit: 100 }));
      } catch {
      }
    }
    return entry;
  })();
  const remoteProbes = (document === void 0 ? [] : callerPairings(document)).map(async (pairing) => await probeDeviceStatus(pairing, localDevice, config, deps, options));
  const fileAliases = new Set(document === void 0 ? [] : callerPairings(document).map((pairing) => pairing.alias));
  const stickProbes = listStickTargets(pairingsPath).filter((target) => !fileAliases.has(target.name)).map(async (target) => {
    if (!target.online) {
      return {
        id: target.name,
        name: target.stickName,
        alias: target.name,
        online: false,
        workspaces: [],
        error: { code: "peer/target-unreachable", message: "PC not connected" }
      };
    }
    return await probeDeviceStatus(stickPairingOf(target), localDevice, config, deps, options);
  });
  const [selfEntry, remoteEntries] = await Promise.all([selfProbe, Promise.all([...remoteProbes, ...stickProbes])]);
  const devices = [
    ...selfEntry === void 0 ? [] : [selfEntry],
    ...remoteEntries
  ];
  return { ok: true, device: deviceName, devices };
}
function localDeviceNameOf(pairingsPath, config, document) {
  const localTarget = localTargets.get(pairingsPath);
  return localTarget?.device() ?? config.device ?? (document.device !== "" ? document.device : "local");
}
function listingTargets(pairingsPath, config, document, filterRaw) {
  if (filterRaw !== void 0) {
    const pairing = resolveEntry(pairingsPath, filterRaw).pairing;
    return { dialable: [pairing], offlineStickRows: [], deviceLabel: targetNameOf(pairing) };
  }
  const localTarget = localTargets.get(pairingsPath);
  const self = localTarget === void 0 ? [] : [localPairingOf(localTarget)];
  const file = callerPairings(document);
  const fileAliases = new Set(file.map((pairing) => pairing.alias));
  const sticks = listStickTargets(pairingsPath).filter((target) => !fileAliases.has(target.name));
  const online = sticks.filter((target) => target.online).map((target) => stickPairingOf(target));
  const offline = sticks.filter((target) => !target.online).map((target) => ({
    alias: target.name,
    peer: target.stickName,
    endpoint: "usb-stick relay",
    exposure: "",
    sessionId: "",
    remoteSessionId: "",
    running: false,
    shared: false,
    participants: [],
    bound: false,
    summary: "",
    error: { code: "peer/target-unreachable", message: "PC not connected" }
  }));
  const dialable = [...self, ...file, ...online];
  const deviceLabel = dialable.length === 1 ? targetNameOf(dialable[0]) : document.device !== "" ? document.device : localDeviceNameOf(pairingsPath, config, document);
  return { dialable, offlineStickRows: offline, deviceLabel };
}
async function localDigestOf(ctx, sessionId) {
  try {
    const service = ctx.get?.("sessionController");
    if (typeof service?.digest !== "function") return void 0;
    return narrow5(await service.digest({ sessionId, recentTools: 20 }));
  } catch {
    return void 0;
  }
}
function localArchivedSessionIds(ctx) {
  try {
    const registry = ctx.get?.("workspaceRegistry");
    return new Set(Array.isArray(registry?.archivedSessionIds) ? registry.archivedSessionIds : []);
  } catch {
    return /* @__PURE__ */ new Set();
  }
}
async function peekRemote(client, request) {
  const handshake = await client.handshake();
  if (!handshake.capabilities.includes("session-peek")) {
    throw new PeerBridgeError("peer/capability-missing", "this target has no side chat for paired devices; update it", "", {});
  }
  const { sessionId, ...rest } = request;
  return client.callNamespace("peer", "peek", { ...rest, target: { kind: "session", sessionId } });
}
function modelLabel(model) {
  if (model.provider === "" && model.model === "") return model.chain ?? "";
  return `${model.provider}/${model.model}${model.chain === void 0 ? "" : ` (${model.chain})`}`;
}
async function localSearchSessionIds(ctx, query) {
  try {
    const service = ctx.get?.("sessionQuery");
    if (typeof service?.searchSessions !== "function") {
      return { failure: { code: "peer/capability-missing", message: "content search not available on this host" } };
    }
    const ids = /* @__PURE__ */ new Set();
    let cursor;
    for (let pages = 0; pages < FIND_MAX_PAGES; pages += 1) {
      let answer;
      try {
        answer = await service.searchSessions({
          query,
          // Chat messages only, as on a paired device.
          eventFilters: [
            { kind: "type", values: ["user/message", "assistant/message"] },
            { kind: "surface", values: ["current"] }
          ],
          limit: FIND_PAGE_SIZE,
          ...cursor === void 0 ? {} : { cursor }
        });
      } catch (error) {
        if (cursor === void 0 || narrow5(error).code !== "SESSION_QUERY_STALE_CURSOR") throw error;
        ids.clear();
        cursor = void 0;
        continue;
      }
      const page = narrow5(answer);
      const items = Array.isArray(page.items) ? page.items : [];
      for (const item of items) {
        const header = narrow5(item.header);
        if (typeof header.id === "string") ids.add(header.id);
      }
      const next = page.nextCursor;
      if (typeof next !== "string" || next === "") break;
      cursor = next;
    }
    return { ids };
  } catch (error) {
    return { failure: { code: "peer/unavailable", message: `content search failed: ${errorText2(error)}` } };
  }
}
function localChildLatestOutput(ctx, childId) {
  try {
    const sessions = ctx.get?.("sessions");
    const events = sessions?.get?.(childId)?.snapshotEvents?.() ?? [];
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type !== "assistant/message") continue;
      const data = narrow5(event.data);
      const message = narrow5(data.message);
      const content = Array.isArray(message.content) ? message.content : [];
      const text2 = content.filter((block) => block.type === "text" && typeof block.text === "string").map((block) => String(block.text)).join("\n").trim();
      if (text2 !== "") return text2.slice(0, 2e3);
    }
  } catch {
  }
  return void 0;
}
async function readMessagePage(client, target, beforeExclusive, limit, maxChars) {
  let cursor;
  if (beforeExclusive !== void 0) {
    cursor = beforeExclusive - 1;
  } else {
    const state = narrow5(await client.state(target));
    if (typeof state.cursor === "number" && Number.isSafeInteger(state.cursor) && state.cursor >= 0) cursor = state.cursor;
  }
  if (cursor === void 0 || cursor < 0) return { messages: [], hasMore: false };
  const collected = [];
  let oldestConsumed;
  let hasMore = false;
  let pages = 0;
  const MAX_PAGES = 20;
  while (pages < MAX_PAGES) {
    pages += 1;
    const page = narrow5(await client.page({ target, throughSeq: cursor, maxMessages: Math.min(limit * 4, 400) }));
    const records = Array.isArray(page.records) ? page.records : [];
    hasMore = page.hasMore === true;
    if (records.length === 0) break;
    const seqs = records.map((record2) => typeof record2.seq === "number" ? record2.seq : void 0).filter((seq) => seq !== void 0);
    const pageOldest = seqs.length > 0 ? Math.min(...seqs) : void 0;
    const pageMessages = [];
    for (const record2 of records) {
      const type = record2.type;
      if (type !== "user/message" && type !== "assistant/message") continue;
      const data = narrow5(record2.data);
      const content = type === "user/message" ? Array.isArray(data.content) ? data.content : [] : Array.isArray(narrow5(data.message).content) ? narrow5(data.message).content : [];
      const text2 = content.map((block) => block?.type === "text" && typeof block.text === "string" ? block.text : "").join("\n");
      if (text2.trim() === "") continue;
      const truncated = text2.length > maxChars;
      pageMessages.push({
        message: {
          role: type === "user/message" ? "user" : "assistant",
          text: truncated ? text2.slice(0, maxChars) : text2,
          ...typeof data.turn === "number" ? { turn: data.turn } : {},
          ...typeof record2.time === "number" ? { time: record2.time } : {},
          ...truncated ? { truncated: true } : {}
        },
        ...typeof record2.seq === "number" ? { seq: record2.seq } : {}
      });
    }
    collected.unshift(...pageMessages);
    if (pageOldest !== void 0) oldestConsumed = pageOldest;
    if (collected.length >= limit) break;
    if (!hasMore || pageOldest === void 0 || pageOldest <= 0) break;
    if (pageOldest >= cursor) break;
    cursor = pageOldest - 1;
  }
  let kept = collected;
  let nextCursor;
  if (collected.length > limit) {
    kept = collected.slice(-limit);
    const seq = kept[0]?.seq ?? oldestConsumed;
    if (seq !== void 0 && seq > 0) nextCursor = String(seq);
  } else if (hasMore && oldestConsumed !== void 0 && oldestConsumed > 0) {
    nextCursor = String(oldestConsumed);
  }
  return {
    messages: kept.map((entry) => entry.message),
    hasMore: nextCursor !== void 0,
    ...nextCursor === void 0 ? {} : { nextCursor }
  };
}
async function resolveSessionName(client, pairing, name2) {
  const handshake = await client.handshake();
  if (!handshake.capabilities.includes("session-discovery")) {
    return { ok: false, message: "this target does not support session discovery, so a session name cannot be resolved; pass sessionId" };
  }
  const needle = name2.toLowerCase();
  const exact = [];
  const partial = [];
  let cursor;
  let pages = 0;
  let cutShort = false;
  for (; ; ) {
    if (pages >= FIND_MAX_PAGES) {
      cutShort = true;
      break;
    }
    pages += 1;
    const page = await client.sessions({
      alias: dialAlias(pairing),
      query: name2,
      limit: FIND_PAGE_SIZE,
      ...cursor === void 0 ? {} : { cursor }
    });
    for (const entry of page.sessions) {
      const title = (entry.title ?? "").toLowerCase();
      const row = { sessionId: entry.sessionId, ...entry.title === void 0 ? {} : { title: entry.title } };
      if (title === needle) exact.push(row);
      else if (title.includes(needle)) partial.push(row);
    }
    if (exact.length > 10 || partial.length > 10) {
      cutShort = true;
      break;
    }
    if (page.nextCursor === void 0) break;
    cursor = page.nextCursor;
  }
  const matches = exact.length > 0 ? exact : partial;
  if (matches.length === 1) return { ok: true, sessionId: matches[0].sessionId };
  if (matches.length === 0) {
    return {
      ok: false,
      message: `no session on ${pairing.alias} matches ${JSON.stringify(name2)}${cutShort ? " (search stopped after the page bound; more sessions may exist)" : ""}`
    };
  }
  const candidates = matches.slice(0, 10).map((entry) => `${entry.sessionId}${entry.title === void 0 ? "" : ` (${entry.title})`}`).join(", ");
  return {
    ok: false,
    message: `session name ${JSON.stringify(name2)} is ambiguous on ${pairing.alias}; candidates: ${candidates}${cutShort ? " (search stopped after the page bound; more candidates may exist)" : ""}`
  };
}
function resolveEntry(pairingsPath, alias) {
  if (isLocalAlias(alias)) {
    const target = localTargets.get(pairingsPath);
    if (target === void 0) {
      throw new PeerBridgeError("peer/unavailable", "no local peer target is registered for this bridge", LOCAL_ENDPOINT, { reason: "local-unavailable" });
    }
    const pairing = localPairingOf(target);
    const document = { version: 1, device: pairing.peer, pairings: [pairing] };
    return { pairing, document };
  }
  return resolveCallerTarget(pairingsPath, alias);
}
function sessionTargetOf(pairing, sessionId) {
  return sessionId === void 0 ? targetOf(pairing) : { kind: "session", sessionId };
}
function targetOf(pairing) {
  return pairing.remoteSessionId === void 0 ? { kind: "alias", alias: dialAlias(pairing) } : { kind: "session", sessionId: pairing.remoteSessionId };
}
function participantOf(config, document, pairing) {
  const name2 = config.device !== void 0 && config.device !== "" ? config.device : document.device !== "" ? document.device : "local";
  return { kind: "peer", name: config.participantName ?? name2, device: callerDevice(pairing, name2) };
}
function makeClient4(pairing, config, device, deps = {}) {
  const local = pairing[LOCAL_PAIRING];
  if (local !== void 0) {
    return new LocalPeerClient(local, config.device ?? device ?? local.device());
  }
  return buildPeerClient(pairing, {
    pairingsPath: config.pairingsPath,
    device: config.device ?? (device !== void 0 && device !== "" ? device : void 0) ?? pairing.peer,
    ...config.maxReconnects === void 0 ? {} : { maxReconnects: config.maxReconnects },
    ...deps.fetch === void 0 ? {} : { fetch: deps.fetch },
    ...deps.webSocket === void 0 ? {} : { webSocket: deps.webSocket },
    ...deps.onWarning === void 0 ? {} : { onWarning: deps.onWarning },
    ...deps.onCompatibilityWarning === void 0 ? {} : { onCompatibilityWarning: deps.onCompatibilityWarning },
    onContact: () => {
      noteContact(pairing.endpoint);
    }
  });
}
function narrow5(args) {
  return typeof args === "object" && args !== null ? args : {};
}
function capabilityGap(capabilities, capability) {
  if (capabilities.includes(capability)) return void 0;
  return { ok: false, error: { code: "peer/capability-missing", message: `host does not advertise ${capability}; upgrade the host` } };
}
function nonEmptyTextOf(name2, value) {
  if (value === void 0 || value === null) return void 0;
  if (typeof value !== "string" || value.trim() === "") return { ok: false, message: `${name2} must be a non-empty string` };
  return { ok: true, value: value.trim() };
}
function positiveIntegerOf(name2, value) {
  if (value === void 0 || value === null) return void 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return { ok: false, message: `${name2} must be a positive integer` };
  return { ok: true, value };
}
function modelsFilterOf(request) {
  const filter = {};
  for (const name2 of ["zeroPrice", "tools"]) {
    const raw = request[name2];
    if (raw === void 0) continue;
    if (typeof raw !== "boolean") return { ok: false, message: `${name2} must be a boolean` };
    if (raw) filter[name2] = true;
  }
  return Object.keys(filter).length === 0 ? void 0 : { ok: true, value: filter };
}
function switchRouteOf(request) {
  const provider = nonEmptyTextOf("provider", request.provider);
  const model = nonEmptyTextOf("model", request.model);
  const chain = nonEmptyTextOf("chain", request.chain);
  const effort = nonEmptyTextOf("reasoningEffort", request.reasoningEffort);
  for (const parsed of [provider, model, chain, effort]) {
    if (parsed !== void 0 && !parsed.ok) return parsed;
  }
  const providerValue = provider?.ok === true ? provider.value : void 0;
  const modelValue = model?.ok === true ? model.value : void 0;
  const chainValue = chain?.ok === true ? chain.value : void 0;
  const effortValue = effort?.ok === true ? effort.value : void 0;
  if (providerValue === void 0 !== (modelValue === void 0)) {
    return { ok: false, message: "peer_switch_model needs provider and model together" };
  }
  if (providerValue === void 0 && chainValue === void 0) {
    return { ok: false, message: "peer_switch_model needs provider+model or a chain" };
  }
  if (effortValue !== void 0 && providerValue === void 0 && chainValue === void 0) {
    return { ok: false, message: "a reasoning effort needs a route or a chain to apply to" };
  }
  return {
    ok: true,
    value: {
      ...providerValue === void 0 ? {} : { provider: providerValue },
      ...modelValue === void 0 ? {} : { model: modelValue },
      ...chainValue === void 0 ? {} : { chain: chainValue },
      ...effortValue === void 0 ? {} : { reasoningEffort: effortValue }
    }
  };
}
function createLimitsOf(value) {
  if (value === void 0 || value === null) return void 0;
  if (typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, message: "limits must be an object" };
  }
  const record2 = value;
  for (const key of Object.keys(record2)) {
    if (key === "maxTotalTokens") continue;
    return { ok: false, message: `limits.${key} is a worker-job limit and is not enforceable through a peer ask/dispatch on this host` };
  }
  const ceiling = positiveIntegerOf("limits.maxTotalTokens", record2.maxTotalTokens);
  if (ceiling !== void 0 && !ceiling.ok) return ceiling;
  const maxTotalTokens = ceiling?.ok === true ? ceiling.value : void 0;
  return maxTotalTokens === void 0 ? { ok: true, value: {} } : { ok: true, value: { maxTotalTokens } };
}
function askCreateRoutingOf(request) {
  const provider = nonEmptyTextOf("provider", request.provider);
  const model = nonEmptyTextOf("model", request.model);
  const chain = nonEmptyTextOf("chain", request.chain);
  const effort = nonEmptyTextOf("reasoningEffort", request.reasoningEffort);
  const ceiling = positiveIntegerOf("maxTotalTokens", request.maxTotalTokens);
  for (const parsed of [provider, model, chain, effort, ceiling]) {
    if (parsed !== void 0 && !parsed.ok) return parsed;
  }
  const providerValue = provider?.ok === true ? provider.value : void 0;
  const modelValue = model?.ok === true ? model.value : void 0;
  const chainValue = chain?.ok === true ? chain.value : void 0;
  const effortValue = effort?.ok === true ? effort.value : void 0;
  const ceilingValue = ceiling?.ok === true ? ceiling.value : void 0;
  if (providerValue === void 0 !== (modelValue === void 0)) {
    return { ok: false, message: "peer_ask needs provider and model together" };
  }
  if (effortValue !== void 0 && providerValue === void 0 && chainValue === void 0) {
    return { ok: false, message: "a reasoning effort needs provider+model or a chain to apply to" };
  }
  return {
    ok: true,
    value: {
      ...providerValue === void 0 ? {} : { provider: providerValue },
      ...modelValue === void 0 ? {} : { model: modelValue },
      ...chainValue === void 0 ? {} : { chain: chainValue },
      ...effortValue === void 0 ? {} : { reasoningEffort: effortValue },
      ...ceilingValue === void 0 ? {} : { maxTotalTokens: ceilingValue }
    }
  };
}
function badRequest4(message) {
  return { ok: false, error: { code: "gateway/bad-request", message } };
}
function parseQuestionSelections(raw) {
  if (raw.length === 0) return { ok: false, message: "answers[] is empty; name at least one question id with its selected labels" };
  const selections = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) return { ok: false, message: "every answers[] entry must be an object {id, selected[]}" };
    const item = entry;
    if (typeof item.id !== "string" || item.id === "") return { ok: false, message: "every answers[] entry needs a string question id" };
    if (!Array.isArray(item.selected) || !item.selected.every((label) => typeof label === "string")) {
      return { ok: false, message: `answers[] entry ${JSON.stringify(item.id)} needs selected[] as an array of option labels` };
    }
    if (item.custom !== void 0 && typeof item.custom !== "string") {
      return { ok: false, message: `answers[] entry ${JSON.stringify(item.id)} has a non-string custom value` };
    }
    selections.push({
      id: item.id,
      selected: [...item.selected],
      ...typeof item.custom === "string" ? { custom: item.custom } : {}
    });
  }
  return { ok: true, selections };
}
function requireAlias2(value) {
  if (typeof value !== "string" || value === "") {
    throw new PeerBridgeError("gateway/bad-request", "alias must be a non-empty string", "");
  }
  return value;
}
function placePeerNotice(agent, text2) {
  const message = createUserMessage({
    content: [{ type: "text", text: text2 }],
    source: { kind: "enpoi-peer-notice", form: "notice", summary: text2.split("\n", 1)[0] ?? text2 }
  });
  if (agent.status === "idle") agent.followup(message);
  else agent.steer(message);
}
function dispatchFailure(settlement, result) {
  if (settlement !== "failed") return void 0;
  const detail = classifyPeerSettlement(result);
  return `error [${detail.code ?? "failed"}]: ${detail.message ?? detail.summary}`;
}
function deliverDispatchNotice(record2, onChanged) {
  const agent = record2.caller;
  if (agent === void 0 || record2.notified) return;
  const shaped = record2.result === void 0 ? {} : narrow5(record2.result);
  const answer = typeof shaped.answer === "string" ? shaped.answer : "";
  const heading = `[peer_dispatch ${record2.handle}] ${record2.status === "unknown" ? "outcome unknown" : `remote turn ${record2.status}`}${record2.settlement === void 0 ? "" : ` (${record2.settlement})`} on ${record2.alias}${record2.sessionId === void 0 ? "" : ` session ${record2.sessionId}`}`;
  const detail = record2.status === "unknown" ? record2.error?.message ?? "the connection was lost" : record2.status === "failed" ? `error [${record2.error?.code ?? record2.settlement ?? "unknown"}]: ${record2.error?.message ?? "the dispatch did not produce a completion"}` : [answer, dispatchFailure(record2.settlement, record2.result)].filter(Boolean).join("\n") || "no assistant text was returned";
  try {
    placePeerNotice(agent, `${heading}
${detail}`);
    record2.notified = true;
    onChanged?.();
  } catch {
  }
}
function outboundHopCountOf(agent) {
  try {
    const events = agent.session.snapshotEvents();
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event.type !== "user/message") continue;
      const source = event.data.source;
      if (source?.kind !== "user") continue;
      const participant = source.participant;
      if (participant?.kind !== "peer") return 0;
      return typeof participant.hopCount === "number" && Number.isSafeInteger(participant.hopCount) && participant.hopCount >= 0 ? participant.hopCount + 1 : 1;
    }
  } catch {
  }
  return 0;
}
async function stickExecMode(client) {
  try {
    const handshake = await client.callNamespace("peer.exec", "handshake", {});
    return typeof handshake.mode === "string" ? handshake.mode : void 0;
  } catch {
    return void 0;
  }
}
async function stickSettingsFailure(error, pairing, endpoint, client) {
  if (!isStickPairing(pairing) || !(error instanceof PeerBridgeError)) return failureFrom3(error, endpoint);
  if (error.code === "peer/target-unreachable") {
    return {
      ok: false,
      error: {
        code: "peer/target-unreachable",
        message: "the USB stick is offline or not reachable; start it and try again",
        endpoint,
        hint: "Start the stick, then retry."
      }
    };
  }
  if (error.code === "peer/device-too-old") {
    return {
      ok: false,
      error: {
        code: "peer/device-too-old",
        message: "this USB stick needs an update to allow settings control (update the stick)",
        endpoint,
        hint: "Update the stick from the server, then start it again."
      }
    };
  }
  if (error.code === "peer/forbidden") {
    const reason = typeof error.details.reason === "string" ? error.details.reason : void 0;
    if (reason === "stick-relay-endpoint") {
      const mode = await stickExecMode(client);
      if (mode === "ask" || mode === "off") {
        return {
          ok: false,
          error: {
            code: "peer/forbidden",
            message: `the USB stick is on ${mode === "ask" ? "Ask" : "Off"}; settings can be changed only while the stick is on Allow. Change the mode on the stick, then retry`,
            endpoint,
            hint: "Change the stick mode to Allow on the stick itself."
          }
        };
      }
      return {
        ok: false,
        error: {
          code: "peer/device-too-old",
          message: "this USB stick needs an update to allow settings control (update the stick)",
          endpoint,
          hint: "Update the stick from the server, then start it again."
        }
      };
    }
    if (reason === "settings-refused") {
      return {
        ok: false,
        error: {
          code: "peer/forbidden",
          message: "the USB stick refused settings control for this pairing; check the stick mode or update the stick",
          endpoint,
          hint: "Change the stick mode to Allow on the stick, or update the stick."
        }
      };
    }
  }
  return failureFrom3(error, endpoint);
}
function failureFrom3(error, endpoint) {
  if (error instanceof PeerBridgeError) {
    const reason = error.details.reason;
    const safeMessage = error.code === "peer/conflict" && reason === "request-id-reuse" ? "This request ID already belongs to a different payload. Reuse the original payload, or use a new ID for new work." : error.code === "peer/unavailable" && typeof reason === "string" && reason.startsWith("receipt-") ? reason === "receipt-write-failed" ? "The host could not persist the input receipt." : "The host receipt store could not confirm this request." : error.message;
    const offline = error.code === "peer/target-unreachable";
    const lastSeen = lastSeenByEndpoint.get(error.endpoint);
    const guidance = offline ? void 0 : hintFor2(error.code, typeof reason === "string" ? reason : void 0, error.details).hint;
    return {
      ok: false,
      error: {
        code: offline ? "device_offline" : error.code,
        message: offline ? `REMOTE TARGET UNREACHABLE: ${error.endpoint}` : safeMessage,
        endpoint: error.endpoint,
        ...offline ? {
          reason: "peer/target-unreachable",
          hint: "the peer device did not answer; the caller owns backoff",
          ...lastSeen === void 0 ? {} : { lastSeen }
        } : guidance === void 0 ? {} : { hint: guidance }
      }
    };
  }
  const code = error?.code;
  return {
    ok: false,
    error: {
      code: typeof code === "string" ? code : "gateway/internal",
      message: errorText2(error),
      endpoint
    }
  };
}
function errorText2(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
function sleepUnref2(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      resolve();
    };
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
function sideChatHint(code) {
  switch (code) {
    case "side-chat/no-free-model":
      return "no free model is available for the side chat; choose a provider/model or try again later";
    case "side-chat/busy":
      return "the side chat is busy; retry or use another thread";
    case "side-chat/timeout":
      return "the side chat timed out; retry the question";
    case "side-chat/session-not-found":
      return "the target session was not found; check the session id";
    case "side-chat/thread-not-found":
      return "the side-chat thread was not found; omit threadId to start a new thread";
    case "side-chat/stopped":
      return "the side chat was stopped";
    case "side-chat/limit":
      return "the side chat reached its limit; start a new thread or shorten the question";
    case "side-chat/invalid-route":
      return "the requested provider/model/effort is not valid for the side chat";
    case "side-chat/failed":
      return "the side chat failed; retry or choose another model";
    default:
      return "the side chat could not answer; retry or use peer_read for the bounded transcript";
  }
}
function existingRouteError(route) {
  if (route.provider === void 0 !== (route.model === void 0)) return "provider and model must be provided together";
  if (route.provider === void 0 && route.chain === void 0) return "a route needs provider+model or a chain";
  if (route.reasoningEffort !== void 0 && route.provider === void 0 && route.chain === void 0) return "a reasoning effort needs a route or a chain";
  return void 0;
}
function isFatalReadError(error) {
  if (!(error instanceof PeerBridgeError)) return false;
  return error.code === "peer/forbidden" || error.code === "peer/not-found" || error.code === "peer/not-paired" || error.code === "gateway/unauthorized" || error.code === "gateway/forbidden" || error.code === "gateway/not-found" || error.code === "gateway/bad-request";
}
async function waitForIdle(client, target, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs;
  for (; ; ) {
    if (signal.aborted) return false;
    try {
      const value = narrow5(await client.state(target));
      const state = narrow5(value.state);
      if (state.latch === "idle" && (typeof state.activeDescendants !== "number" || state.activeDescendants === 0)) return true;
    } catch (error) {
      if (isFatalReadError(error)) throw error;
    }
    if (Date.now() >= deadline) return false;
    await delay2(Math.min(REPLACE_IDLE_POLL_MS, Math.max(1, deadline - Date.now())), signal);
  }
}
async function waitForTurnEnd(client, target, baselineTurn, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs;
  for (; ; ) {
    if (signal.aborted) return false;
    try {
      const value = narrow5(await client.state(target));
      const state = narrow5(value.state);
      const last = narrow5(state.lastTurnEnd);
      const turn = typeof last.turn === "number" ? last.turn : void 0;
      if (baselineTurn === void 0) {
        if (turn !== void 0) return true;
      } else if (turn !== void 0 && turn > baselineTurn) {
        return true;
      }
      if (state.latch === "idle") return true;
    } catch (error) {
      if (isFatalReadError(error)) throw error;
    }
    if (Date.now() >= deadline) return false;
    await delay2(Math.min(REPLACE_IDLE_POLL_MS, Math.max(1, deadline - Date.now())), signal);
  }
}
async function waitForDescendantsStopped(client, target, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs;
  for (; ; ) {
    if (signal.aborted) return false;
    try {
      const value = narrow5(await client.state(target));
      const state = narrow5(value.state);
      if (typeof state.activeDescendants !== "number" || state.activeDescendants === 0) return true;
    } catch (error) {
      if (isFatalReadError(error)) throw error;
    }
    if (Date.now() >= deadline) return false;
    await delay2(Math.min(REPLACE_IDLE_POLL_MS, Math.max(1, deadline - Date.now())), signal);
  }
}
function delay2(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    let timer;
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
function failureSchema() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      code: { type: "string" },
      message: { type: "string" },
      endpoint: { type: "string" },
      hint: { type: "string" },
      reason: { type: "string" },
      lastSeen: { type: "string" }
    },
    required: ["code", "message"]
  };
}
function answeredByPayload(value) {
  const record2 = narrow5(value);
  const actor = narrow5(record2.actor);
  const texts = (source, keys) => Object.fromEntries(keys.flatMap((key) => typeof source[key] === "string" ? [[key, source[key]]] : []));
  const who = texts(actor, ["kind", "name", "device"]);
  return {
    ...texts(record2, ["requestId", "payloadHash"]),
    ...typeof record2.userConfirmed === "boolean" ? { userConfirmed: record2.userConfirmed } : {},
    ...Object.keys(who).length === 0 ? {} : { actor: who }
  };
}
function askItemSchema() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      askId: { type: "string" },
      kind: { type: "string" },
      toolName: { type: "string" },
      reason: { type: "string" },
      questions: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string" },
            question: { type: "string" },
            multiSelect: { type: "boolean" },
            options: { type: "array", items: { type: "string" } }
          },
          required: ["id", "question", "options"]
        }
      },
      since: { type: "number" },
      state: { type: "string" },
      settlementReason: { type: "string" },
      answeredBy: { type: "object", additionalProperties: false, properties: {
        requestId: { type: "string" },
        payloadHash: { type: "string" },
        userConfirmed: { type: "boolean" },
        actor: { type: "object", additionalProperties: false, properties: { kind: { type: "string" }, name: { type: "string" }, device: { type: "string" } } }
      } }
    },
    required: ["askId", "kind", "since"]
  };
}
function askPayload(ask) {
  return {
    askId: ask.askId,
    kind: ask.kind,
    toolName: ask.kind === "approval" ? ask.toolName ?? "" : "",
    reason: ask.kind === "approval" ? ask.reason ?? "" : "",
    questions: ask.kind === "question" ? (ask.questions ?? []).map((question) => ({
      id: question.id,
      question: question.question,
      multiSelect: question.multiSelect === true,
      options: (question.options ?? []).map((option) => option.label)
    })) : [],
    since: ask.since
  };
}
function askLines(asks) {
  return [...asks.values()].map((record2) => {
    const parts = [record2.summary];
    if (record2.decision !== void 0) parts.push(`decision=${record2.decision}`);
    if (record2.selected !== void 0 && record2.selected.length > 0) parts.push(`selected=${record2.selected.join(",")}`);
    if (record2.relay !== void 0) parts.push(`relay=${record2.relay}`);
    if (record2.answerRequestId !== void 0) parts.push(`answer requestId=${record2.answerRequestId}`);
    if (record2.note !== void 0 && record2.note !== "") parts.push(record2.note);
    return parts.join(" \u2014 ");
  });
}
function renderStatus(value) {
  const record2 = narrow5(value);
  if (record2.ok !== true) {
    const error = narrow5(record2.error);
    return `peer_status failed [${String(error.code ?? "unknown")}]: ${String(error.message ?? "")}${error.endpoint === void 0 ? "" : ` (${String(error.endpoint)})`}`;
  }
  if (Array.isArray(record2.devices)) {
    const rows = record2.devices;
    if (rows.length === 0) return `no devices on ${String(record2.device ?? "this host")}`;
    return [
      `devices on ${String(record2.device ?? "this host")}:`,
      ...rows.map((row) => {
        const workspaces = Array.isArray(row.workspaces) ? row.workspaces : [];
        const error = row.error === void 0 ? void 0 : narrow5(row.error);
        return `\u2022 ${String(row.id)} (${String(row.name)}) [${row.online === true ? "online" : "offline"}${row.local === true ? ", local" : ""}]${workspaces.length === 0 ? "" : ` workspaces: ${workspaces.join(", ")}`}${typeof row.lastSeen === "string" ? ` lastSeen=${row.lastSeen}` : ""}${error === void 0 ? "" : ` \u2014 [${String(error.code ?? "unknown")}] ${String(error.message ?? "")}`}`;
      })
    ].join("\n");
  }
  const host = narrow5(record2.host);
  const pendingAsks = Array.isArray(record2.pendingAsks) ? record2.pendingAsks : [];
  return [
    `peer ${String(record2.alias)} \u2192 ${String(host.device ?? "")} @ ${String(record2.endpoint)}${host.instanceId === void 0 ? "" : ` (instance ${String(host.instanceId)})`}`,
    `session ${String(record2.sessionId)} (${String(record2.exposure)}) bound=${String(record2.bound)}`,
    `latch ${String(record2.latch)} (${String(record2.latchSource)}), descendants ${String(record2.activeDescendants)}, model ${String(record2.model)}`,
    ...record2.stopIntent === void 0 ? [] : [stopIntentText(record2.stopIntent)],
    pendingAsks.length === 0 ? "no pending asks" : `pending: ${pendingAsks.join("; ")}`,
    ...typeof record2.status === "string" ? [`status ${record2.status}`] : [],
    ...typeof record2.lastAssistantText === "string" && record2.lastAssistantText !== "" ? [`last assistant: ${record2.lastAssistantText}`] : [],
    ...record2.pendingQuestion === void 0 ? [] : [`pending question: ${JSON.stringify(record2.pendingQuestion)}`],
    ...record2.identity === void 0 ? [] : [`identity ${renderIdentityLine(record2.identity)}`],
    ...record2.snapshot === void 0 ? [] : [renderSnapshotLine(record2.snapshot)]
  ].join("\n");
}
function renderIdentityLine(value) {
  const identity = narrow5(value);
  const target = `${String(identity.targetAlias ?? "")} (${String(identity.targetDevice ?? "")})${identity.targetIsSelf === true ? " [this worker host]" : ""}`;
  return `worker=${String(identity.workerHost ?? "")} \u2192 target=${target}; hub/operator owned by hub`;
}
function renderSnapshotLine(value) {
  const snapshot = narrow5(value);
  const stable = narrow5(snapshot.stable);
  const dynamic = narrow5(snapshot.dynamic);
  const gpu = narrow5(stable.gpu);
  const freshness = narrow5(snapshot.freshness);
  const unknown = Array.isArray(freshness.unknown) ? freshness.unknown : [];
  const os = [stable.os, stable.arch].filter((part) => typeof part === "string" && part !== "").join("/") || "unknown";
  const gpuLabel = gpu.availability === "present" ? `present${typeof gpu.name === "string" ? ` (${gpu.name})` : ""}${gpu.vramBytes === void 0 ? "" : ` ${Math.round(gpu.vramBytes / (1024 * 1024))}MiB`}` : String(gpu.availability ?? "unknown");
  return `snapshot ${os} cpu=${String(stable.cpuCount ?? "unknown")} mem=${String(stable.memoryBytes ?? "unknown")} gpu=${gpuLabel} online=${String(dynamic.online === true)} observedAt=${String(freshness.observedAt ?? dynamic.observedAt ?? "")}${unknown.length === 0 ? "" : ` unknown=${unknown.join(",")}`}`;
}
function stopIntentSchema() {
  const keys = {
    requestedAt: "number",
    keepInbox: "boolean",
    turnState: "string",
    activeDescendants: "number",
    descendantsExact: "boolean",
    inFlightTools: "number",
    quiescence: "string"
  };
  return { type: "object", additionalProperties: false, properties: Object.fromEntries(Object.entries(keys).map(([key, type]) => [key, { type }])) };
}
function stopIntentText(value) {
  const stop = narrow5(value);
  const tools = stop.inFlightTools === void 0 ? "" : `, in-flight tools ${String(stop.inFlightTools)}`;
  return `Stop ${stop.requestedAt === void 0 ? "not recorded" : "requested"}; inbox kept; turn ${String(stop.turnState)}, descendants ${String(stop.activeDescendants)} (exact=${String(stop.descendantsExact)})${tools}; quiescence ${stop.quiescence === "observed" ? "observed, not proof of teardown" : "unknown"}.`;
}
function renderSessions(value) {
  const record2 = narrow5(value);
  const sessions = Array.isArray(record2.sessions) ? record2.sessions : [];
  if (record2.ok !== true && sessions.length === 0) {
    const error = narrow5(record2.error);
    return `peer_sessions failed [${String(error.code ?? "unknown")}]: ${String(error.message ?? "")}`;
  }
  if (sessions.length === 0) return `no sessions on ${String(record2.device ?? "")}${record2.access === void 0 ? "" : ` (access ${String(record2.access)})`}`;
  const header = record2.access === void 0 ? `device ${String(record2.device ?? "")} \xB7 ${String(sessions.length)} pairing(s)` : `device ${String(record2.device ?? "")} \xB7 ${String(sessions.length)} session row(s) \xB7 access ${String(record2.access)}`;
  return [
    header,
    ...sessions.map((session) => {
      const error = session.error === void 0 ? void 0 : narrow5(session.error);
      if (error !== void 0) {
        return `\u2022 ${String(session.alias)} \u2192 ${String(session.peer)} @ ${String(session.endpoint)} \xB7 unreachable [${String(error.code ?? "unknown")}] ${String(error.message ?? "")}`;
      }
      const discovered = typeof session.title === "string" || typeof session.model === "string" || typeof session.cwd === "string" || typeof session.agentPreset === "string" || Array.isArray(session.participants) && session.participants.length > 0;
      if (!discovered) {
        const state = `${session.remoteSessionId === "" ? "not bound" : `session ${String(session.remoteSessionId)}`} (${String(session.exposure ?? "")}) bound=${String(session.bound === true)} latch=${String(session.latch ?? "unknown")}${session.summary === "" ? "" : ` \u2014 ${String(session.summary)}`}`;
        return `\u2022 ${String(session.alias)} \u2192 ${String(session.peer)} @ ${String(session.endpoint)} \xB7 ${state}`;
      }
      const id = String(session.sessionId || session.remoteSessionId || "");
      const title = typeof session.title === "string" && session.title !== "" ? ` ${JSON.stringify(session.title)}` : "";
      const model = typeof session.model === "string" && session.model !== "" ? ` model=${session.model}` : "";
      const cwd = typeof session.cwd === "string" && session.cwd !== "" ? ` cwd=${session.cwd}` : "";
      const preset = typeof session.agentPreset === "string" && session.agentPreset !== "" ? ` preset=${session.agentPreset}` : "";
      const parts = Array.isArray(session.participants) && session.participants.length > 0 ? ` people=${session.participants.join(",")}` : "";
      return `\u2022 ${String(session.alias)} \u2192 ${String(session.peer)} \xB7 ${id === "" ? "no session" : id}${title}${preset}${model}${cwd} [${session.running === true ? "running" : String(session.latch ?? "idle")}${session.bound === true ? ", bound" : ""}${session.shared === true ? ", shared" : ""}${session.archived === true ? ", archived" : ""}]${parts}${typeof session.summary === "string" && session.summary !== "" ? ` \u2014 ${session.summary}` : ""}`;
    })
  ].join("\n");
}
function routeFacts(model) {
  const known = (value) => value === true ? "yes" : value === "unknown" ? "unknown" : "no";
  const facts = [
    `tools=${known(model.tools)}`,
    `vision=${known(model.vision)}`,
    `free=${known(model.zeroPrice)}`,
    `gated=${known(model.gated)}`,
    `trains=${String(model.trainsOnData ?? "unknown")}`
  ];
  if (typeof model.contextWindow === "number") facts.push(`context=${String(model.contextWindow)}`);
  const efforts = Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts : [];
  if (efforts.length > 0) facts.push(`efforts=${efforts.join(",")}`);
  return facts.join(", ");
}
function listOrNone(value) {
  const items = Array.isArray(value) ? value.map((item) => String(item)) : [];
  return items.length === 0 ? "none" : items.join(", ");
}
function renderModels(value) {
  const record2 = narrow5(value);
  if (record2.ok !== true) {
    const error = narrow5(record2.error);
    return `peer_models failed [${String(error.code ?? "unknown")}]: ${String(error.message ?? "")}`;
  }
  const chains = Array.isArray(record2.chains) ? record2.chains : [];
  const models = Array.isArray(record2.models) ? record2.models : [];
  const lines = [`peer ${String(record2.alias)} \u2014 ${String(models.length)} route(s), ${String(chains.length)} chain(s)`];
  for (const chain of chains) {
    const members = Array.isArray(chain.members) ? chain.members : [];
    const rendered = members.map((member) => {
      const until = member.state === "cooldown" && typeof member.cooldownUntil === "number" ? ` until ${new Date(member.cooldownUntil).toISOString()}` : "";
      return `${String(member.provider)}/${String(member.model)} ${String(member.state)}${until}`;
    });
    lines.push(`chain ${String(chain.id)}${chain.dynamic === true ? " (dynamic)" : ""}: ${rendered.join("; ")}`);
  }
  if (models.length === 0 && chains.length === 0) lines.push("no route is selectable on this peer");
  for (const model of models) lines.push(`\u2022 ${String(model.provider)}/${String(model.model)} \u2014 ${routeFacts(model)}`);
  const selectable = narrow5(record2.selectable);
  lines.push([
    `selectable: chains ${listOrNone(selectable.chains)}`,
    `models ${listOrNone(selectable.models)}`,
    `switching ${String(selectable.allowSwitch ?? "never")}`,
    selectable.requireZeroPrice === true ? "free routes only" : "",
    selectable.requireNoTraining === true ? "no-training routes only" : "",
    selectable.requireTools === true ? "tool-calling routes only" : ""
  ].filter((part) => part !== "").join(", "));
  if (typeof record2.nextCursor === "string") {
    lines.push(`more routes available \u2014 call again with cursor ${JSON.stringify(record2.nextCursor)}`);
  }
  return lines.join("\n");
}
function renderSwitch(value) {
  const record2 = narrow5(value);
  if (record2.ok !== true) {
    const error = narrow5(record2.error);
    return `peer_switch_model failed [${String(error.code ?? "unknown")}]: ${String(error.message ?? "")}`;
  }
  const selection = narrow5(record2.selection);
  const details = [
    selection.chain === void 0 ? void 0 : `chain ${String(selection.chain)}`,
    selection.reasoningEffort === void 0 ? void 0 : `effort ${String(selection.reasoningEffort)}`
  ].filter((part) => part !== void 0);
  const lines = [`switched ${String(record2.alias)} to ${String(selection.provider)}/${String(selection.model)}${details.length === 0 ? "" : ` (${details.join(", ")})`}`];
  const previous = record2.previous === void 0 ? void 0 : narrow5(record2.previous);
  if (previous !== void 0) {
    lines.push(`previous route ${String(previous.provider)}/${String(previous.model)}${previous.chain === void 0 ? "" : ` (chain ${String(previous.chain)})`}`);
  }
  if (record2.replayed === true) lines.push("this exact switch was already applied; the session is unchanged");
  else if (typeof record2.note === "string" && record2.note !== "") lines.push(record2.note);
  return lines.join("\n");
}
function renderRead(value) {
  const record2 = narrow5(value);
  if (record2.ok !== true) {
    const error = narrow5(record2.error);
    return `peer_read failed [${String(error.code ?? "unknown")}]: ${String(error.message ?? "")}`;
  }
  const messages = Array.isArray(record2.messages) ? record2.messages : [];
  const runningTools = Array.isArray(record2.runningTools) ? record2.runningTools : [];
  const subagents = Array.isArray(record2.subagents) ? record2.subagents : [];
  const lines = [
    `peer_read ${String(record2.alias)} session ${String(record2.sessionId)} \u2014 status ${String(record2.status)} (latch ${String(record2.latch)})`,
    ...typeof record2.currentStep === "string" && record2.currentStep !== "" ? [`current step: ${record2.currentStep}`] : [],
    ...runningTools.length === 0 ? [] : [`running tools: ${runningTools.map((tool) => `${String(tool.name)}${typeof tool.argumentPreview === "string" ? `(${tool.argumentPreview})` : ""}`).join(", ")}`],
    ...subagents.length === 0 ? [] : [`sub-agents: ${subagents.map((child) => `${String(child.sessionId)} [${String(child.state)}]${typeof child.latestOutput === "string" && child.latestOutput !== "" ? ` \u2014 ${child.latestOutput}` : ""}`).join("; ")}`],
    ...typeof record2.lastAssistantText === "string" && record2.lastAssistantText !== "" ? [`last assistant: ${record2.lastAssistantText}`] : [],
    ...record2.pendingQuestion === void 0 ? [] : [`pending question: ${JSON.stringify(record2.pendingQuestion)}`],
    ...record2.hasMore === true ? [`(older messages exist before this tail${typeof record2.nextCursor === "string" ? `; page with before=${record2.nextCursor}` : ""})`] : [],
    ...typeof record2.note === "string" && record2.note !== "" ? [record2.note] : []
  ];
  for (const message of messages) {
    lines.push(`\u2022 ${String(message.role)}${message.turn === void 0 ? "" : ` (turn ${String(message.turn)})`}: ${String(message.text)}${message.truncated === true ? " \u2026" : ""}`);
  }
  if (messages.length === 0) lines.push("no user/assistant messages in the window");
  return lines.join("\n");
}
function renderAsk(value) {
  const record2 = narrow5(value);
  if (record2.disposition !== void 0 && (record2.error !== void 0 || record2.disposition === "cancelled_before_dispatch")) {
    const outcome = record2.terminalState === void 0 ? "" : ` (${String(record2.terminalState)})`;
    const create = record2.createRequestId === void 0 ? "" : `; create requestId ${String(record2.createRequestId)}`;
    const error = narrow5(record2.error);
    const detail = typeof error.message === "string" ? ` ${error.message}` : "";
    return `Remote input disposition: ${String(record2.disposition)}${outcome} \u2014 requestId ${String(record2.requestId)}${create}.${detail} No automatic resend.`;
  }
  if (record2.error !== void 0 && record2.ok !== true && record2.pending !== true) {
    const error = narrow5(record2.error);
    if (error.code === "peer/target-unreachable") {
      const message = String(error.message ?? "");
      return message.startsWith("REMOTE TARGET UNREACHABLE") ? message : `REMOTE TARGET UNREACHABLE: ${message}`;
    }
    return `peer_ask failed [${String(error.code ?? "unknown")}]: ${String(error.message ?? "")}`;
  }
  const lines = [];
  if (record2.status === "waiting_approval") {
    const pendingAsks = Array.isArray(record2.pendingAsks) ? record2.pendingAsks : [];
    lines.push(`REMOTE TURN WAITING FOR APPROVAL on ${String(record2.alias)} (session ${String(record2.sessionId)}).`);
    lines.push(renderAsks({ ok: true, alias: record2.alias, latch: record2.latch, asks: pendingAsks }));
    lines.push(`decide with peer_asks/peer_answer, then call peer_ask again with resume: ${JSON.stringify(String(record2.requestId))} to follow the same turn to completion.`);
    if (Array.isArray(record2.asks) && record2.asks.length > 0) lines.push(`asks: ${record2.asks.join("; ")}`);
    return lines.join("\n");
  }
  if (record2.status === "host_unreachable") {
    lines.push(`REMOTE TARGET WENT SILENT (unreachable) mid-turn on ${String(record2.alias)} (session ${String(record2.sessionId)}, latch ${String(record2.latch ?? "unknown")}, cursor ${String(record2.cursor ?? 0)}).`);
    lines.push(`It may be asleep; the remote turn was NOT cancelled and may resume if the host wakes \u2014 call peer_ask again with resume: ${JSON.stringify(String(record2.requestId))} to re-follow.`);
    if (typeof record2.answer === "string" && record2.answer !== "") lines.push(record2.answer);
    if (Array.isArray(record2.asks) && record2.asks.length > 0) lines.push(`asks: ${record2.asks.join("; ")}`);
    return lines.join("\n");
  }
  if (record2.pending === true) {
    lines.push(`REMOTE TURN STILL RUNNING on ${String(record2.alias)} (${String(record2.note ?? "")}).`);
    if (Array.isArray(record2.asks) && record2.asks.length > 0) lines.push(`asks: ${record2.asks.join("; ")}`);
    return lines.join("\n");
  }
  const remoteError = record2.remoteError === void 0 ? void 0 : narrow5(record2.remoteError);
  if (record2.terminal === "cancelled" || record2.terminal === "aborted") {
    lines.push(`REMOTE TURN ${String(record2.terminal).toUpperCase()} on ${String(record2.alias)} (session ${String(record2.sessionId)}, turn ${String(record2.turn)}).`);
    if (remoteError !== void 0) lines.push(`remote error [${String(remoteError.code)}] ${String(remoteError.message)}`);
  } else if (record2.terminal !== "completed") {
    lines.push(`REMOTE TURN FAILED on ${String(record2.alias)}: ${String(record2.terminal)}${remoteError === void 0 ? "" : ` [${String(remoteError.code)}] ${String(remoteError.message)}`}`);
  } else {
    lines.push(`remote answer from ${String(record2.alias)} (session ${String(record2.sessionId)}):`);
  }
  if (typeof record2.answer === "string" && record2.answer !== "") lines.push(record2.answer);
  if (Array.isArray(record2.asks) && record2.asks.length > 0) lines.push(`asks: ${record2.asks.join("; ")}`);
  if (record2.created === true) lines.push("(a new remote session was created for this alias)");
  if (record2.superseded === true) lines.push("(a different operator prompted the session after this turn ended; the result above is our own turn)");
  if (typeof record2.replaceNote === "string" && record2.replaceNote !== "") lines.push(`(${record2.replaceNote})`);
  return lines.join("\n");
}
function renderAsks(value) {
  const record2 = narrow5(value);
  if (record2.ok !== true) return `peer_asks failed: ${String(narrow5(record2.error).message ?? "")}`;
  const asks = Array.isArray(record2.asks) ? record2.asks : [];
  if (asks.length === 0) return record2.instanceId === void 0 ? `no pending asks on ${String(record2.alias)} (latch ${String(record2.latch)})` : `no retained asks on ${String(record2.alias)}`;
  return [
    `${String(asks.length)} ${record2.instanceId === void 0 ? "pending" : "retained"} ask(s) on ${String(record2.alias)}:`,
    ...asks.map((ask) => {
      if (ask.state !== void 0 && ask.state !== "pending") return `\u2022 ${String(ask.askId)} ${String(ask.kind)}: ${String(ask.state)}${ask.settlementReason === "host-restarted" ? " (worker restarted)" : ""} \u2014 not answerable`;
      if (String(ask.kind) === "question") {
        const questions = Array.isArray(ask.questions) ? ask.questions : [];
        const rendered = questions.map((question) => renderQuestion({
          id: String(question.id),
          question: String(question.question),
          options: Array.isArray(question.options) ? question.options.map((label) => ({ label })) : [],
          multiSelect: question.multiSelect === true
        })).join("; ");
        return `\u2022 ${String(ask.askId)} question ${rendered} \u2014 answer with peer_answer answers[]`;
      }
      return `\u2022 ${String(ask.askId)} ${String(ask.kind)} ${String(ask.toolName ?? "")} ${String(ask.reason ?? "")}`.trim();
    })
  ].join("\n");
}
async function tryExecAnswer(client, alias, askId, outcome, userConfirmed, askCards) {
  let pending;
  try {
    const value = await client.callNamespace("peer.exec", "pending", {});
    pending = Array.isArray(value.asks) ? value.asks : [];
  } catch {
    pending = void 0;
  }
  const answerExec = async () => {
    if (outcome === "allowed-once" && !userConfirmed) {
      return {
        ok: false,
        alias,
        askId,
        settled: false,
        error: {
          code: "peer/forbidden",
          message: "This device asks a person before running commands or writing files. Ask your user, then call peer_answer again with userConfirmed: true, or wait for an answer on a device."
        }
      };
    }
    try {
      const value = await client.callNamespace("peer.exec", "answer", { askId, outcome });
      askCards.abort(askId, new Error("answered by calling agent"));
      return {
        ok: value.accepted === true,
        alias,
        askId,
        settled: value.accepted === true,
        confirmation: "confirmed",
        note: value.accepted === true ? "exec ask settled; the first answer won" : "exec ask was already settled"
      };
    } catch (error) {
      return await execAnswerFailure(client, alias, askId, error);
    }
  };
  if (pending !== void 0 && pending.some((ask) => ask.askId === askId)) return await answerExec();
  try {
    const result = await client.callNamespace("peer.exec", "result", { askId });
    if (result.status === "pending") return await answerExec();
    askCards.abort(askId, new Error("exec ask already settled"));
    return {
      ok: true,
      alias,
      askId,
      settled: true,
      alreadyAnswered: true,
      note: result.status === "done" ? "the ask was already answered (by the user on the target device or another surface); call peer_exec/peer_fs_write with resume: askId to fetch the result" : "the ask was already answered and the operation failed; call peer_exec/peer_fs_write with resume: askId to fetch the failure"
    };
  } catch {
    return void 0;
  }
}
async function execAnswerFailure(client, alias, askId, error) {
  if (error instanceof PeerBridgeError && (error.code === "peer/not-found" || error.code === "peer/conflict" || error.details.reason === "ask-not-yours")) {
    try {
      const result = await client.callNamespace("peer.exec", "result", { askId });
      if (result.status === "pending") {
        return { ok: false, alias, askId, settled: false, error: { code: error.code, message: "the exec ask is still pending; retry the answer" } };
      }
      return {
        ok: true,
        alias,
        askId,
        settled: true,
        alreadyAnswered: true,
        note: result.status === "done" ? "the ask was already answered (by the user on the target device or another surface); call peer_exec/peer_fs_write with resume: askId to fetch the result" : "the ask was already answered and the operation failed; call peer_exec/peer_fs_write with resume: askId to fetch the failure"
      };
    } catch {
      return { ok: false, alias, askId, settled: false, error: { code: error.code, message: "the exec ask is no longer pending and no result is retained" } };
    }
  }
  const failure2 = failureFrom3(error, alias);
  return { ok: false, alias, askId, settled: false, error: failure2.error };
}
function renderAnswer(value) {
  const record2 = narrow5(value);
  const retry = typeof record2.requestId === "string" ? ` (requestId ${record2.requestId})` : "";
  if (record2.ok === true) return `${record2.settled === true ? "Answer settled" : "Answer not confirmed"} for ${String(record2.askId)} on ${String(record2.alias)} \u2014 ${String(record2.note ?? "")}${retry}`;
  const error = narrow5(record2.error);
  const detail = typeof record2.note === "string" && record2.note !== "" ? record2.note : String(error.message ?? "");
  return `peer_answer failed [${String(error.code ?? "unknown")}] ${String(record2.askId ?? "")}: ${detail}${retry}`;
}
export {
  Config,
  apply,
  inject,
  name,
  placePeerNotice,
  registerTools
};
