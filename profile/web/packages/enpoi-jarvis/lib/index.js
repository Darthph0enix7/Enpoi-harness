// src/index.ts
import { existsSync as existsSync4, mkdirSync as mkdirSync4, readdirSync, readFileSync as readFileSync3, rmSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join3 } from "node:path";
import { scopeOf } from "@deepseek-ai/dsh-scope";
import Schema from "@deepseek-ai/schemastery";

// src/core.ts
import { randomUUID } from "node:crypto";

// src/protocol/validate.ts
var ProtocolError = class extends Error {
  /**
   * @param code - stable machine code (`protocol/invalid`, `protocol/stale-fence`, …).
   * @param message - one human-readable sentence.
   * @param details - optional structured detail.
   */
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
    this.name = "ProtocolError";
  }
  code;
  details;
};
var JOB_ID = /^job_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;
var REQUEST_ID = /^req_[0-9A-Za-z]{8,64}$/u;
var ASK_ID = /^ask_[0-9A-Za-z_-]{1,96}$/u;
var ROUTE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function fail(message, details) {
  throw new ProtocolError("protocol/invalid", message, details);
}
function keys(value, allowed, required) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`unexpected property "${key}"`, { key });
  }
  for (const key of required) {
    if (!(key in value)) fail(`missing property "${key}"`, { key });
  }
}
function text(value, name2, min, max) {
  if (typeof value !== "string") fail(`"${name2}" must be a string`);
  if (value.trim().length === 0 && min > 0) fail(`"${name2}" must not be empty`);
  if (value.length < min) fail(`"${name2}" is shorter than ${String(min)}`);
  if (value.length > max) fail(`"${name2}" is longer than ${String(max)}`);
  return value;
}
function optionalText(value, name2, max) {
  if (value === void 0) return void 0;
  if (typeof value !== "string") fail(`"${name2}" must be a string`);
  if (value.length > max) fail(`"${name2}" is longer than ${String(max)}`);
  return value;
}
function integer(value, name2, min, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) fail(`"${name2}" must be a safe integer`);
  if (value < min) fail(`"${name2}" must be at least ${String(min)}`);
  if (value > max) fail(`"${name2}" must be at most ${String(max)}`);
  return value;
}
function stringArray(value, name2, maxItems, maxLength) {
  if (!Array.isArray(value)) fail(`"${name2}" must be an array`);
  if (value.length > maxItems) fail(`"${name2}" has more than ${String(maxItems)} items`);
  return value.map((item, index) => text(item, `${name2}[${String(index)}]`, 0, maxLength));
}
function jobId(value, name2 = "jobId") {
  const id = text(value, name2, 1, 128);
  if (!JOB_ID.test(id)) fail(`"${name2}" has an invalid shape`, { [name2]: id });
  return id;
}
function requestId(value) {
  const id = text(value, "requestId", 1, 128);
  if (!REQUEST_ID.test(id)) fail('"requestId" has an invalid shape', { requestId: id });
  return id;
}
function askId(value) {
  const id = text(value, "askId", 1, 128);
  if (!ASK_ID.test(id)) fail('"askId" has an invalid shape', { askId: id });
  return id;
}
function fence(value) {
  return integer(value, "fence", 1);
}
function jobBase(value) {
  return {
    jobId: jobId(value.jobId),
    fence: fence(value.fence),
    requestId: requestId(value.requestId)
  };
}
function limits(value) {
  if (value === void 0) return void 0;
  if (!isRecord(value)) fail('"limits" must be an object');
  keys(value, ["tokens", "wallMs", "toolCalls"], []);
  return {
    ...value.tokens === void 0 ? {} : { tokens: integer(value.tokens, "limits.tokens", 1, 1e9) },
    ...value.wallMs === void 0 ? {} : { wallMs: integer(value.wallMs, "limits.wallMs", 1e3, 864e5) },
    ...value.toolCalls === void 0 ? {} : { toolCalls: integer(value.toolCalls, "limits.toolCalls", 1, 1e6) }
  };
}
function context(value) {
  if (!isRecord(value)) fail('"context" must be an object');
  keys(value, ["conversationTail", "operatorFacts", "devices", "rules", "knowledge"], ["conversationTail"]);
  return {
    conversationTail: stringArray(value.conversationTail, "context.conversationTail", 24, 2e3),
    ...value.operatorFacts === void 0 ? {} : { operatorFacts: stringArray(value.operatorFacts, "context.operatorFacts", 64, 1e3) },
    ...value.devices === void 0 ? {} : { devices: stringArray(value.devices, "context.devices", 32, 500) },
    ...value.rules === void 0 ? {} : { rules: stringArray(value.rules, "context.rules", 32, 500) },
    ...value.knowledge === void 0 ? {} : { knowledge: text(value.knowledge, "context.knowledge", 0, 65536) }
  };
}
function answer(value) {
  if (value === "allow-once" || value === "deny") return value;
  if (!isRecord(value)) fail('"answer" must be "allow-once", "deny", or an object');
  keys(value, ["reply", "selections"], []);
  if (value.selections !== void 0) {
    if (!Array.isArray(value.selections)) fail('"answer.selections" must be an array');
    if (value.selections.length > 8) fail('"answer.selections" has more than 8 items');
    for (const [index, entry] of value.selections.entries()) {
      if (!isRecord(entry)) fail(`"answer.selections[${String(index)}]" must be an object`);
      keys(entry, ["id", "selected", "custom"], ["id", "selected"]);
      text(entry.id, "answer.selections[].id", 0, 96);
      if (!Array.isArray(entry.selected) || entry.selected.length > 12) fail('"answer.selections[].selected" must be an array of at most 12');
      entry.selected.forEach((item, i) => text(item, `answer.selections[].selected[${String(i)}]`, 0, 200));
      optionalText(entry.custom, "answer.selections[].custom", 2e3);
    }
  }
  const reply = optionalText(value.reply, "answer.reply", 4e3);
  return {
    ...reply === void 0 ? {} : { reply },
    ...value.selections === void 0 ? {} : {
      selections: value.selections.map((entry) => ({
        id: String(entry.id),
        selected: entry.selected.map(String),
        ...entry.custom === void 0 ? {} : { custom: String(entry.custom) }
      }))
    }
  };
}
function fact(value) {
  if (!isRecord(value)) fail('"fact" must be an object');
  keys(value, ["text", "subject", "source"], ["text"]);
  return {
    text: text(value.text, "fact.text", 1, 2e3),
    ...value.subject === void 0 ? {} : { subject: text(value.subject, "fact.subject", 0, 200) },
    ...value.source === void 0 ? {} : { source: text(value.source, "fact.source", 0, 200) }
  };
}
function parseRequest(input) {
  if (!isRecord(input)) fail("request body must be a JSON object");
  if (input.protocolVersion !== void 0) fail('unexpected property "protocolVersion"', { key: "protocolVersion" });
  if (typeof input.type !== "string") fail('"type" must be a string');
  switch (input.type) {
    case "job.submit": {
      keys(
        input,
        ["type", "jobId", "fence", "requestId", "goal", "context", "limits", "route", "priority"],
        ["type", "jobId", "fence", "requestId", "goal", "context"]
      );
      const route = input.route === void 0 ? void 0 : text(input.route, "route", 1, 128);
      if (route !== void 0 && !ROUTE.test(route)) fail('"route" has an invalid shape');
      if (input.priority !== void 0 && input.priority !== "low" && input.priority !== "normal" && input.priority !== "high") {
        fail('"priority" must be low, normal, or high');
      }
      return {
        type: "job.submit",
        ...jobBase(input),
        goal: text(input.goal, "goal", 1, 8192),
        context: context(input.context),
        ...limits(input.limits) === void 0 ? {} : { limits: limits(input.limits) },
        ...route === void 0 ? {} : { route },
        ...input.priority === void 0 ? {} : { priority: input.priority }
      };
    }
    case "job.steer": {
      keys(input, ["type", "jobId", "fence", "requestId", "text"], ["type", "jobId", "fence", "requestId", "text"]);
      return { type: "job.steer", ...jobBase(input), text: text(input.text, "text", 1, 8192) };
    }
    case "job.cancel": {
      keys(input, ["type", "jobId", "fence", "requestId", "reason"], ["type", "jobId", "fence", "requestId", "reason"]);
      return { type: "job.cancel", ...jobBase(input), reason: text(input.reason, "reason", 1, 500) };
    }
    case "ask.answer": {
      keys(
        input,
        ["type", "askId", "jobId", "fence", "requestId", "answer", "answeredBy"],
        ["type", "askId", "jobId", "fence", "requestId", "answer", "answeredBy"]
      );
      if (input.answeredBy !== "operator" && input.answeredBy !== "fast-agent") fail('"answeredBy" must be "operator" or "fast-agent"');
      return {
        type: "ask.answer",
        ...jobBase(input),
        askId: askId(input.askId),
        answer: answer(input.answer),
        answeredBy: input.answeredBy
      };
    }
    case "memory.add": {
      keys(input, ["type", "requestId", "fact", "reason"], ["type", "requestId", "fact", "reason"]);
      return {
        type: "memory.add",
        requestId: requestId(input.requestId),
        fact: fact(input.fact),
        reason: text(input.reason, "reason", 0, 500)
      };
    }
    case "memory.confirm":
    case "memory.rescind": {
      keys(input, ["type", "requestId", "factId", "reason"], ["type", "requestId", "factId", "reason"]);
      return {
        type: input.type,
        requestId: requestId(input.requestId),
        factId: text(input.factId, "factId", 1, 96),
        reason: text(input.reason, "reason", 0, 500)
      };
    }
    case "status.get": {
      keys(input, ["type", "requestId"], ["type", "requestId"]);
      return { type: "status.get", requestId: requestId(input.requestId) };
    }
    case "tools.refresh": {
      keys(input, ["type", "requestId"], ["type", "requestId"]);
      return { type: "tools.refresh", requestId: requestId(input.requestId) };
    }
    case "stream.ack": {
      keys(input, ["type", "seq"], ["type", "seq"]);
      return { type: "stream.ack", seq: integer(input.seq, "seq", 0) };
    }
    default:
      fail(`unknown message type "${input.type}"`, { type: input.type });
  }
}
function parseClientFrame(input) {
  if (!isRecord(input)) fail("frame must be a JSON object");
  if (input.protocolVersion !== void 0) fail('unexpected property "protocolVersion"', { key: "protocolVersion" });
  if (input.type === "stream.ack") {
    keys(input, ["type", "seq"], ["type", "seq"]);
    return { type: "stream.ack", seq: integer(input.seq, "seq", 0) };
  }
  if (input.type === "stream.hello") {
    keys(input, ["type", "cursor"], ["type"]);
    return { type: "stream.hello", ...input.cursor === void 0 ? {} : { cursor: integer(input.cursor, "cursor", 0) } };
  }
  fail(`unknown frame type "${String(input.type)}"`);
}

// src/core.ts
var TERMINAL = /* @__PURE__ */ new Set(["done", "failed", "cancelled", "budget", "interrupted"]);
var MAX_RETAINED_EVENTS = 2e3;
var USAGE_FLUSH_MS = 2e3;
var EFFECT_CLASSES = /* @__PURE__ */ new Set(["R0", "R1", "R2", "R3"]);
var DEFAULT_READ_ONLY_TOOLS = [
  "read",
  "read_image",
  "glob",
  "grep",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
  "ask_user_question",
  "todo_read",
  "web_search",
  "web_fetch",
  "mcp",
  "memory_search",
  "skill",
  "mcp__jarvis-hub__knowledge_search",
  "mcp__jarvis-hub__knowledge_facts",
  "mcp__jarvis-hub__calendar_agenda",
  "mcp__jarvis-hub__calendar_events_list",
  "mcp__jarvis-hub__tasks_list",
  "mcp__jarvis-hub__devices_status",
  "mcp__jarvis-hub__unical_events",
  "mcp__jarvis-hub__unical_changes",
  "mcp__jarvis-hub__unical_course_rules_list",
  "mcp__jarvis-hub__operator_rules_list",
  "mcp__jarvis-hub__automation_list",
  "mcp__jarvis-hub__automation_status",
  "mcp__jarvis-hub__approval_status",
  "mcp__jarvis-hub__report_progress",
  // Bare hub names (prefixed form above is what the MCP bridge registers; the
  // bare names keep older fixtures and direct tool names classified honestly).
  "knowledge_search",
  "knowledge_facts",
  "calendar_agenda",
  "calendar_events_list",
  "tasks_list",
  "devices_status",
  "unical_events",
  "unical_changes",
  "unical_course_rules_list",
  "operator_rules_list",
  "automation_list",
  "automation_status",
  "approval_status",
  "report_progress"
];
function matchesToolPattern(name2, pattern) {
  if (pattern === name2) return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join(".*");
  return new RegExp(`^${escaped}$`, "u").test(name2);
}
var WorkerCore = class {
  constructor(options) {
    this.options = options;
    this.state = options.state;
    this.memory = options.memory;
    this.executor = options.executor;
    this.now = options.now ?? Date.now;
    this.hooks = {
      event: (input) => {
        if (input.type === "job.activity" && !this.options.settings().debug) return;
        this.emit(input);
      },
      started: (jobId2, sessionId) => {
        this.started(jobId2, sessionId);
      },
      usage: (jobId2, tokens) => {
        this.addUsage(jobId2, tokens);
      },
      turnEnd: (jobId2, status, summary, details) => {
        this.finish(jobId2, status, summary, details);
      },
      toolCall: (jobId2, toolName) => {
        this.noteToolCall(jobId2, toolName);
      },
      localAnswer: (askId2, value) => this.localAnswer(askId2, value),
      ask: (jobId2, kind, text2, options2, tool, effect) => this.openAskWithId(jobId2, kind, text2, options2, tool, effect)
    };
  }
  options;
  state;
  memory;
  executor;
  now;
  retained = [];
  asks = /* @__PURE__ */ new Map();
  toolCalls = /* @__PURE__ */ new Map();
  mutatingJobs = /* @__PURE__ */ new Set();
  grantedApprovals = /* @__PURE__ */ new Set();
  subscribers = /* @__PURE__ */ new Set();
  statusTimer;
  watchdog;
  usageTimer;
  disposed = false;
  hooks;
  /** Reconcile persisted state after a restart, then resume queued work. */
  async start() {
    const resume = this.options.settings().resumeAfterRestart === true;
    for (const job of this.state.jobs()) {
      if (job.state === "running" || job.state === "waiting") {
        if (resume) {
          job.state = "accepted";
          this.state.putJob(job);
          continue;
        }
        job.state = "interrupted";
        job.lastError = "plugin restarted";
        this.state.putJob(job);
        this.emit({
          type: "job.result",
          jobId: job.jobId,
          fence: job.fence,
          status: "interrupted",
          summary: "The plugin restarted before this job finished.",
          stopReason: "restart",
          effects: "unknown"
        });
      }
    }
    await this.state.save();
    for (const job of this.state.jobs()) {
      if (job.state === "accepted" || job.state === "queued") {
        this.safeStart(job);
      }
    }
    this.watchdog = setInterval(() => {
      this.checkLimits();
    }, 5e3);
    this.watchdog.unref?.();
    this.statusTimer = setInterval(() => {
      this.publishStatus();
    }, 3e4);
    this.statusTimer.unref?.();
  }
  /** Stop timers and reject pending asks without touching the executor. */
  async shutdown() {
    this.disposed = true;
    if (this.statusTimer !== void 0) clearInterval(this.statusTimer);
    if (this.watchdog !== void 0) clearInterval(this.watchdog);
    if (this.usageTimer !== void 0) clearTimeout(this.usageTimer);
    for (const ask of this.asks.values()) {
      if (ask.timer !== void 0) clearTimeout(ask.timer);
      ask.resolve(void 0);
    }
    this.asks.clear();
    await this.state.save();
  }
  /** Subscribe one stream; the callback receives live events after replay. */
  subscribe(listener) {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }
  /** Retained events with `seq > cursor`, oldest first. */
  replay(cursor) {
    return this.retained.filter((row) => row.seq > cursor).map((row) => row.event);
  }
  /**
   * Re-announce every still-open ask on a freshly connected stream. A hub that
   * restarted may have lost its in-memory ask projection while the plugin
   * legitimately kept the job and its asks alive; the same askId lets the hub
   * de-duplicate when its state survived a transient reconnect. Also refreshes
   * the hub's job view through `onStreamConnected` callbacks.
   */
  reannounceOpenAsks() {
    for (const ask of this.asks.values()) this.emit(askOpenEvent(ask));
  }
  /** Current sequence head. */
  get seq() {
    return this.state.value.seq;
  }
  /** Last acknowledged event sequence (the durable resume floor). */
  get acknowledged() {
    return this.state.value.ackedSeq;
  }
  /** Acknowledge events; drops them from the retained buffer. */
  acknowledge(seq) {
    this.state.ack(seq);
    while (this.retained.length > 0 && (this.retained[0]?.seq ?? 0) <= seq) this.retained.shift();
    void this.state.save();
  }
  /**
   * Handle one validated request and return its JSON response: an `ack` for
   * mutations, the status snapshot for `status.get`.
   */
  async handle(request) {
    if (request.type === "status.get") return this.status();
    if (request.type === "stream.ack") {
      this.acknowledge(request.seq);
      return { type: "ack", requestId: `req_${"0".repeat(8)}`, status: "applied" };
    }
    if (request.type === "tools.refresh") {
      try {
        await this.options.onRefreshTools?.();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.state.setLastError(`tool refresh failed: ${message}`.slice(0, 500));
        return { type: "ack", requestId: request.requestId, status: "rejected", reason: `tool refresh failed: ${message}`.slice(0, 500) };
      }
      return { type: "ack", requestId: request.requestId, status: "accepted" };
    }
    const requestId2 = request.requestId;
    const remembered = this.state.remembered(requestId2);
    if (remembered !== void 0) {
      const hash = requestHash(request);
      if (remembered.hash !== hash) {
        throw new ProtocolError("protocol/request-conflict", "requestId was reused with a different body", { requestId: requestId2 });
      }
      const prior = remembered.response;
      return { ...prior, status: "duplicate" };
    }
    const response = await this.dispatch(request);
    this.state.rememberRequest(requestId2, requestHash(request), response);
    await this.state.save();
    return response;
  }
  async dispatch(request) {
    switch (request.type) {
      case "job.submit":
        return this.submit(request);
      case "job.steer":
        return this.steer(request);
      case "job.cancel":
        return this.cancel(request);
      case "ask.answer":
        return this.answer(request);
      case "memory.add":
        return this.memoryAdd(request);
      case "memory.confirm":
        return this.memoryConfirm(request);
      case "memory.rescind":
        return this.memoryRescind(request);
    }
  }
  ack(request, status, reason) {
    return {
      type: "ack",
      requestId: request.requestId,
      status,
      ...reason === void 0 ? {} : { reason },
      ...request.jobId === void 0 ? {} : { jobId: request.jobId },
      ...request.fence === void 0 ? {} : { fence: request.fence }
    };
  }
  async submit(request) {
    const existing = this.state.job(request.jobId);
    if (existing !== void 0 && request.fence < existing.fence) {
      throw new ProtocolError("protocol/stale-fence", "a newer fence already owns this job", { jobId: request.jobId, fence: request.fence, current: existing.fence });
    }
    if (existing !== void 0 && request.fence === existing.fence) {
      return this.ack(request, "duplicate");
    }
    if (existing !== void 0 && (existing.state === "running" || existing.state === "waiting")) {
      this.finish(existing.jobId, "interrupted", "Superseded by a new fence.", void 0, true, "unknown");
      await this.executor.cancel(existing, "superseded by a new fence");
    }
    const job = {
      jobId: request.jobId,
      fence: request.fence,
      state: "accepted",
      goal: request.goal,
      context: request.context,
      ...request.limits === void 0 ? {} : { limits: request.limits },
      ...request.route === void 0 ? {} : { route: request.route },
      ...request.priority === void 0 ? {} : { priority: request.priority },
      acceptedAt: this.now(),
      usage: 0
    };
    this.state.putJob(job);
    await this.state.save();
    this.safeStart(job);
    return this.ack(request, "accepted");
  }
  async steer(request) {
    const job = this.requireJob(request.jobId, request.fence);
    if (job.state !== "running") throw new ProtocolError("job/not-running", "steering requires the job turn to be active", { jobId: job.jobId, state: job.state });
    await this.executor.steer(job, request.text);
    return this.ack(request, "accepted");
  }
  async cancel(request) {
    const job = this.requireJob(request.jobId, request.fence);
    if (TERMINAL.has(job.state)) return this.ack(request, "duplicate");
    this.closeAsks(job.jobId, "cancelled", "cancel");
    this.finish(job.jobId, "cancelled", `Cancelled: ${request.reason}`, void 0, true, this.effectsFor(job.jobId, "cancelled"));
    try {
      await this.executor.cancel(job, request.reason);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.state.setLastError(`cancel failed for ${job.jobId}: ${message}`);
    }
    return this.ack(request, "accepted");
  }
  async answer(request) {
    const ask = this.asks.get(request.askId);
    if (ask === void 0) throw new ProtocolError("ask/already-settled", "no pending ask with that id", { askId: request.askId });
    if (ask.jobId !== request.jobId || ask.fence !== request.fence) {
      throw new ProtocolError("ask/stale-fence", "the ask belongs to a different job generation", { askId: request.askId });
    }
    if (ask.kind === "approval" && typeof request.answer !== "string") {
      throw new ProtocolError("protocol/invalid", 'an approval ask takes "allow-once" or "deny"');
    }
    if (ask.kind === "question" && typeof request.answer === "string") {
      throw new ProtocolError("protocol/invalid", "a question ask takes a reply or selections object");
    }
    if (ask.kind === "approval" && request.answer === "allow-once") this.grantedApprovals.add(ask.jobId);
    this.settle(ask, request.answer, request.answeredBy);
    return this.ack(request, "accepted");
  }
  memoryAdd(request) {
    this.memory.add({
      fact: request.fact.text,
      ...request.fact.subject === void 0 ? {} : { subject: request.fact.subject },
      ...request.fact.source === void 0 ? {} : { source: request.fact.source },
      ...request.reason === "" ? {} : { reason: request.reason }
    });
    return this.ack(request, "accepted");
  }
  memoryConfirm(request) {
    const ok = this.memory.confirm(request.factId, request.reason);
    return ok ? this.ack(request, "accepted") : this.ack(request, "rejected", "unknown or rescinded fact");
  }
  memoryRescind(request) {
    const ok = this.memory.rescind(request.factId, request.reason);
    return ok ? this.ack(request, "accepted") : this.ack(request, "rejected", "unknown fact");
  }
  /** Status snapshot shared by `status.get` and the periodic event. */
  status() {
    const settings = this.options.settings();
    const jobs = this.state.jobs();
    const running = jobs.filter((job) => job.state === "running" || job.state === "waiting");
    const queued = jobs.filter((job) => job.state === "accepted" || job.state === "queued");
    const executor = this.executor.status();
    const state = executor.state === "missing" ? "stopped" : executor.state === "idle" ? "idle" : "busy";
    const subagents = executor.subagents ?? [];
    return {
      type: "status",
      protocolVersion: "1",
      pluginVersion: this.options.pluginVersion,
      orchestrator: { sessionId: executor.sessionId ?? "", state },
      queued: queued.map(jobSummary),
      running: running.map(jobSummary),
      openAsks: [...this.asks.values()].map((ask) => ({
        askId: ask.askId,
        jobId: ask.jobId,
        kind: ask.kind,
        expiresAt: new Date(ask.expiresAt).toISOString()
      })),
      subagents: subagents.map((row) => ({ id: row.id, role: row.role, jobId: row.jobId })),
      routes: {
        orchestrator: settings.orchestratorRoute ?? "default",
        subagents: settings.subagentsRoute ?? "inherit"
      },
      usage: jobs.filter((job) => job.usage > 0).map((job) => ({ jobId: job.jobId, tokens: job.usage })),
      ...this.state.value.lastError === void 0 ? {} : { lastError: { code: "worker", message: this.state.value.lastError } },
      ...(() => {
        const mcp = this.options.mcpStatus?.();
        return mcp === void 0 ? {} : { mcp };
      })()
    };
  }
  /** Emit the periodic status event. */
  publishStatus() {
    if (this.disposed) return;
    this.emit(this.status());
  }
  requireJob(jobId2, fence2) {
    const job = this.state.job(jobId2);
    if (job === void 0) throw new ProtocolError("job/not-found", "unknown job", { jobId: jobId2 });
    if (fence2 < job.fence) throw new ProtocolError("protocol/stale-fence", "a newer fence already owns this job", { jobId: jobId2, fence: fence2, current: job.fence });
    if (fence2 > job.fence) throw new ProtocolError("protocol/stale-fence", "steer/cancel must carry the current fence; re-submit to adopt a new one", { jobId: jobId2, fence: fence2, current: job.fence });
    return job;
  }
  safeStart(job) {
    job.state = "queued";
    this.state.putJob(job);
    void this.state.save();
    void this.executor.start(job).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      this.state.setLastError(message);
      this.finish(job.jobId, "failed", `The orchestrator could not start the job: ${message}`, void 0, true, "unknown");
    });
  }
  started(jobId2, sessionId) {
    const job = this.state.job(jobId2);
    if (job === void 0 || TERMINAL.has(job.state)) return;
    job.state = "running";
    job.startedAt = this.now();
    job.sessionId = sessionId;
    this.state.putJob(job);
    this.state.setLastError(void 0);
    this.emit({ type: "job.accepted", jobId: jobId2, fence: job.fence, sessionId });
    void this.state.save();
  }
  finish(jobId2, status, summary, details, emit = true, effects) {
    const job = this.state.job(jobId2);
    if (job === void 0) return;
    if (TERMINAL.has(job.state) && job.state !== "interrupted") return;
    job.state = status;
    this.state.putJob(job);
    this.closeAsks(jobId2, status === "cancelled" ? "cancelled" : "expired", status === "cancelled" ? "cancel" : "expired");
    if (emit) {
      const declared = effects ?? this.effectsFor(jobId2, status);
      this.emit({
        type: "job.result",
        jobId: jobId2,
        fence: job.fence,
        status,
        summary,
        ...details === void 0 ? {} : { details: details.length > 65536 ? details.slice(0, 65533) + "\u2026" : details },
        usage: { tokens: job.usage },
        stopReason: status,
        effects: declared
      });
    }
    this.toolCalls.delete(jobId2);
    this.mutatingJobs.delete(jobId2);
    this.grantedApprovals.delete(jobId2);
    void this.state.save();
  }
  /** Whether a tool call is side-effect free under the current settings. */
  isReadOnlyTool(name2) {
    if (name2 === void 0 || name2 === "") return false;
    const patterns = this.options.settings().readOnlyTools ?? DEFAULT_READ_ONLY_TOOLS;
    return patterns.some((pattern) => matchesToolPattern(name2, pattern));
  }
  /** Derive a terminal result's effect declaration from observed tool calls. */
  effectsFor(jobId2, status) {
    if (this.mutatingJobs.has(jobId2) || this.grantedApprovals.has(jobId2)) return "unknown";
    void status;
    return "none";
  }
  addUsage(jobId2, tokens) {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    const job = this.state.job(jobId2);
    if (job === void 0) return;
    job.usage += Math.floor(tokens);
    this.state.putJob(job);
    if (this.usageTimer === void 0) {
      this.usageTimer = setTimeout(() => {
        this.usageTimer = void 0;
        void this.state.save();
      }, USAGE_FLUSH_MS);
      this.usageTimer.unref?.();
    }
    this.checkLimits(job);
  }
  effectiveLimits(job) {
    const settings = this.options.settings();
    const pick = (requested, fallback, ceiling) => {
      const base = requested !== void 0 && requested > 0 ? requested : fallback;
      if (ceiling > 0 && base > 0) return Math.min(base, ceiling);
      return ceiling > 0 && base === 0 ? ceiling : base;
    };
    return {
      tokens: pick(job.limits?.tokens, settings.defaultTokens, settings.maxTokens),
      wallMs: pick(job.limits?.wallMs, settings.defaultWallMs, settings.maxWallMs),
      toolCalls: pick(job.limits?.toolCalls, settings.defaultToolCalls, settings.maxToolCalls)
    };
  }
  /** Record one tool call; a tool-call ceiling is a budget terminal. */
  noteToolCall(jobId2, toolName) {
    const count = (this.toolCalls.get(jobId2) ?? 0) + 1;
    this.toolCalls.set(jobId2, count);
    if (!this.isReadOnlyTool(toolName)) this.mutatingJobs.add(jobId2);
    const job = this.state.job(jobId2);
    if (job === void 0) return;
    const limits2 = this.effectiveLimits(job);
    if (limits2.toolCalls > 0 && count > limits2.toolCalls) this.budget(job, `tool call limit ${String(limits2.toolCalls)} reached`);
  }
  checkLimits(only) {
    const jobs = only === void 0 ? this.state.jobs() : [only];
    for (const job of jobs) {
      if (job.state !== "running") continue;
      const limits2 = this.effectiveLimits(job);
      if (this.executor.budgetExceeded?.(job.jobId) === true) {
        this.budget(job, "session budget reached");
        continue;
      }
      if (limits2.tokens > 0 && job.usage >= limits2.tokens) {
        this.budget(job, `token limit ${String(limits2.tokens)} reached`);
        continue;
      }
      if (limits2.wallMs > 0 && job.startedAt !== void 0 && this.now() - job.startedAt >= limits2.wallMs) {
        this.budget(job, `wall time limit ${String(limits2.wallMs)}ms reached`);
      }
    }
  }
  budget(job, reason) {
    if (job.state !== "running") return;
    void this.executor.cancel(job, "budget").catch(() => void 0);
    job.state = "budget";
    this.state.putJob(job);
    this.closeAsks(job.jobId, "expired", "timeout");
    this.emit({
      type: "job.result",
      jobId: job.jobId,
      fence: job.fence,
      status: "budget",
      summary: `Stopped at the job budget: ${reason}.`,
      usage: { tokens: job.usage },
      stopReason: reason,
      effects: "unknown"
    });
    void this.state.save();
  }
  openAskWithId(jobId2, kind, text2, options, tool, effect) {
    const askId2 = `ask_${randomUUID().replaceAll("-", "")}`;
    const job = this.state.job(jobId2);
    if (job === void 0 || TERMINAL.has(job.state)) return { askId: askId2, answer: Promise.resolve(void 0) };
    const openedAt = this.now();
    const expiresAt = openedAt + this.options.settings().askTimeoutMs;
    const effectClass = effect !== void 0 && EFFECT_CLASSES.has(effect) ? effect : void 0;
    const answer2 = new Promise((resolve2) => {
      const ask = {
        askId: askId2,
        jobId: jobId2,
        fence: job.fence,
        kind,
        text: text2,
        options: options ?? [],
        ...tool === void 0 ? {} : { tool: tool.slice(0, 96) },
        ...effectClass === void 0 ? {} : { effect: effectClass },
        openedAt,
        expiresAt,
        resolve: resolve2,
        timer: void 0
      };
      ask.timer = setTimeout(() => {
        this.settle(ask, void 0, "timeout");
      }, Math.max(1, this.options.settings().askTimeoutMs));
      ask.timer.unref?.();
      this.asks.set(askId2, ask);
      this.emit(askOpenEvent(ask));
    });
    return { askId: askId2, answer: answer2 };
  }
  settle(ask, value, by) {
    if (this.asks.get(ask.askId) !== ask) return;
    this.asks.delete(ask.askId);
    if (ask.timer !== void 0) clearTimeout(ask.timer);
    const outcome = value === void 0 ? by === "cancel" ? "cancelled" : by === "expired" ? "expired" : "timeout" : "answered";
    const closer = value === void 0 ? "plugin" : by === "local" ? "local" : by === "operator" ? "operator" : by === "fast-agent" ? "fast-agent" : "plugin";
    this.emit({ type: "ask.closed", askId: ask.askId, jobId: ask.jobId, fence: ask.fence, outcome, by: closer });
    ask.resolve(value);
  }
  /** Settle a local Web/TUI answer; the first answer always wins. */
  localAnswer(askId2, value) {
    const ask = this.asks.get(askId2);
    if (ask === void 0) return false;
    if (ask.kind === "approval" && value === "allow-once") this.grantedApprovals.add(ask.jobId);
    this.settle(ask, value, "local");
    return true;
  }
  /**
   * Close one open hub ask because the decider seam settled it locally (the
   * Web/TUI chain won the race). Emits the protocol `ask.closed` event and
   * resolves the waiter with no hub answer.
   */
  closeFromLocal(askId2, _outcome) {
    const ask = this.asks.get(askId2);
    if (ask === void 0) return false;
    this.asks.delete(askId2);
    if (ask.timer !== void 0) clearTimeout(ask.timer);
    this.emit({ type: "ask.closed", askId: askId2, jobId: ask.jobId, fence: ask.fence, outcome: "answered", by: "local" });
    ask.resolve(void 0);
    return true;
  }
  closeAsks(jobId2, outcome, by) {
    for (const ask of [...this.asks.values()]) {
      if (ask.jobId !== jobId2) continue;
      this.settle(ask, void 0, by === "cancel" ? "cancel" : by === "expired" ? "expired" : "timeout");
    }
    void outcome;
  }
  /** Emit one event: assign seq (except status), retain, broadcast and persist. */
  emit(input) {
    if (input.type === "status") {
      for (const listener of this.subscribers) {
        try {
          listener(input);
        } catch {
          this.subscribers.delete(listener);
        }
      }
      return input;
    }
    const seq = this.state.nextSeq();
    const event = { ...input, seq };
    this.retained.push({ seq, event });
    while (this.retained.length > MAX_RETAINED_EVENTS) this.retained.shift();
    for (const listener of this.subscribers) {
      try {
        listener(event);
      } catch {
        this.subscribers.delete(listener);
      }
    }
    void this.state.save();
    return event;
  }
  /** Debug flag for activity projection. */
  get debug() {
    return this.options.settings().debug;
  }
};
function askOpenEvent(ask) {
  return {
    type: "ask.open",
    askId: ask.askId,
    jobId: ask.jobId,
    fence: ask.fence,
    kind: ask.kind,
    text: ask.text,
    options: ask.options,
    ...ask.tool === void 0 ? {} : { tool: ask.tool },
    ...ask.effect === void 0 ? {} : { effect: ask.effect },
    expiresAt: new Date(ask.expiresAt).toISOString()
  };
}
function jobSummary(job) {
  return {
    jobId: job.jobId,
    fence: job.fence,
    ...job.goal.length > 0 ? { goal: job.goal.length > 200 ? `${job.goal.slice(0, 200)}` : job.goal } : {}
  };
}
function requestHash(value) {
  const seen = /* @__PURE__ */ new WeakSet();
  const canonical = (input) => {
    if (input === null || typeof input !== "object") return JSON.stringify(input) ?? "null";
    if (seen.has(input)) throw new Error("request must be JSON without cycles");
    seen.add(input);
    if (Array.isArray(input)) return `[${input.map(canonical).join(",")}]`;
    const record = input;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  };
  return canonical(value);
}

// src/decider.ts
function makeJarvisDecider(options) {
  const { executor, core, workdir } = options;
  const opened = /* @__PURE__ */ new Map();
  return {
    id: "enpoi-jarvis",
    priority: 10,
    timeoutMs: options.timeoutMs,
    timeoutOutcome: "defer",
    match(session) {
      return executor.tracks(session.id) || session.preset === "jarvis" || session.tags.includes("jarvis") || session.cwd === workdir;
    },
    async onAsk(ask) {
      const job = executor.jobForSession(ask.session.id);
      if (job === void 0) return void 0;
      if (ask.kind === "approval") {
        const pending2 = core.hooks.ask(
          job.jobId,
          "approval",
          ask.reason ?? `Allow ${ask.toolName}?`,
          [{ label: "Allow once" }, { label: "Deny" }],
          ask.toolName
        );
        opened.set(ask.askId, pending2.askId);
        const answer3 = await pending2.answer;
        opened.delete(ask.askId);
        if (answer3 === void 0) return void 0;
        return { kind: "approval", outcome: answer3 === "allow-once" ? "allow-once" : "deny" };
      }
      const text2 = ask.questions.map((question) => question.detail === void 0 ? question.question : `${question.question}
${question.detail}`).join("\n\n");
      const choices = ask.questions.flatMap((question) => (question.options ?? []).map((option) => ({ label: option.label })));
      const pending = core.hooks.ask(job.jobId, "question", text2, choices.length === 0 ? void 0 : choices);
      opened.set(ask.askId, pending.askId);
      const answer2 = await pending.answer;
      opened.delete(ask.askId);
      if (answer2 === void 0 || typeof answer2 === "string") return void 0;
      const selections = answer2.selections ?? [];
      const firstId = ask.questions[0]?.id ?? "reply";
      const answers = selections.length > 0 ? selections.map((item, index) => {
        const id = ask.questions.some((question) => question.id === item.id) ? item.id : ask.questions[index]?.id ?? item.id;
        return { id, selected: [...item.selected], ...item.custom === void 0 ? {} : { custom: item.custom } };
      }) : answer2.reply === void 0 ? [] : [{ id: firstId, selected: [], custom: answer2.reply }];
      if (answers.length === 0) return void 0;
      return { kind: "question", answers };
    },
    onClosed(closed) {
      if (closed.by === "decider") return;
      const askId2 = opened.get(closed.askId);
      if (askId2 === void 0) return;
      opened.delete(closed.askId);
      const outcome = closed.kind === "approval" ? closed.outcome === "allow-once" ? "allow-once" : "deny" : "answered";
      core.closeFromLocal(askId2, outcome);
    }
  };
}

// src/endpoint.ts
import { timingSafeEqual } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:http";
function loadWs() {
  const candidates = [
    import.meta.url,
    ...process.env.DSH_ROOT === void 0 ? [] : [`${process.env.DSH_ROOT}/packages/api/gateway/package.json`],
    `${process.cwd()}/packages/api/gateway/package.json`,
    `${process.cwd()}/../api/gateway/package.json`
  ];
  for (const anchor of candidates) {
    try {
      return createRequire(anchor)("ws");
    } catch {
    }
  }
  throw new Error('the "ws" package is not resolvable; install the profile or set DSH_ROOT to the harness checkout');
}
var { WebSocket, WebSocketServer } = loadWs();
var MAX_BODY = 512 * 1024;
var MAX_STREAM_BUFFER = 2 * 1024 * 1024;
var REQUEST_PATHS = /* @__PURE__ */ new Set(["/v1/protocol/request", "/v1/rpc"]);
var STREAM_PATHS = /* @__PURE__ */ new Set(["/v1/protocol/stream", "/v1/events"]);
var HEALTH_PATHS = /* @__PURE__ */ new Set(["/v1/protocol/health", "/health"]);
function isRecord2(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function loopbackHost(req) {
  const host = req.headers.host ?? "";
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/u.test(host);
}
function bearerOf(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return void 0;
  const token = header.slice("Bearer ".length).trim();
  return token.length === 0 ? void 0 : token;
}
function sameToken(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
function respond(res, status, body) {
  if (res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}
var ProtocolEndpoint = class {
  constructor(options) {
    this.options = options;
  }
  options;
  server;
  wss;
  socket;
  unsubscribe;
  /** Bind the listener; resolves with the actual port (`0` asks the OS). */
  async listen() {
    const server = createServer((req, res) => {
      void this.http(req, res);
    });
    this.server = server;
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY, perMessageDeflate: false });
    this.wss = wss;
    server.on("upgrade", (req, socket, head) => {
      void this.upgrade(req, socket, head);
    });
    await new Promise((resolve2, reject) => {
      server.once("error", reject);
      server.listen(this.options.port, this.options.host ?? "127.0.0.1", () => {
        resolve2();
      });
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("protocol endpoint has no TCP address");
    this.options.log?.(`[enpoi-jarvis] protocol endpoint on 127.0.0.1:${String(address.port)}`);
    return address.port;
  }
  /** Close the socket, stream and listener. */
  async close() {
    this.unsubscribe?.();
    this.unsubscribe = void 0;
    this.socket?.close();
    this.socket = void 0;
    const server = this.server;
    const wss = this.wss;
    this.server = void 0;
    this.wss = void 0;
    await Promise.all([
      server === void 0 ? Promise.resolve() : new Promise((resolve2) => {
        server.close(() => {
          resolve2();
        });
        server.closeAllConnections?.();
      }),
      wss === void 0 ? Promise.resolve() : new Promise((resolve2) => {
        wss.close(() => {
          resolve2();
        });
      })
    ]);
  }
  async authorized(req) {
    if (!loopbackHost(req) || req.headers.origin !== void 0) return false;
    const token = bearerOf(req);
    if (token === void 0) return false;
    const expected = await this.options.bearer();
    return expected !== void 0 && expected.length > 0 && sameToken(token, expected);
  }
  async http(req, res) {
    const path = (req.url ?? "").split("?")[0] ?? "";
    if (HEALTH_PATHS.has(path)) {
      if (req.method !== "GET") {
        respond(res, 405, { ok: false, error: { code: "http/method", message: "GET required" } });
        return;
      }
      if (!await this.authorized(req)) {
        respond(res, 401, { ok: false, error: { code: "auth/refused", message: "missing or invalid bearer" } });
        return;
      }
      respond(res, 200, { ok: true, protocolVersion: "1" });
      return;
    }
    if (!REQUEST_PATHS.has(path) || req.method !== "POST") {
      respond(res, 404, { ok: false, error: { code: "http/not-found", message: "unknown endpoint" } });
      return;
    }
    if (!await this.authorized(req)) {
      respond(res, 401, { ok: false, error: { code: "auth/refused", message: "missing or invalid bearer" } });
      return;
    }
    const chunks = [];
    let bytes = 0;
    try {
      for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        bytes += buffer.length;
        if (bytes > MAX_BODY) {
          respond(res, 413, { ok: false, error: { code: "protocol/body-too-large", message: "request body is too large" } });
          return;
        }
        chunks.push(buffer);
      }
    } catch {
      respond(res, 400, { ok: false, error: { code: "protocol/invalid", message: "request body could not be read" } });
      return;
    }
    let decoded;
    try {
      decoded = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      respond(res, 400, { ok: false, error: { code: "protocol/invalid", message: "request body is not JSON" } });
      return;
    }
    try {
      const request = parseRequest(decoded);
      const result = await this.options.core.handle(request);
      respond(res, 200, result);
    } catch (error) {
      if (error instanceof ProtocolError) {
        const requestId3 = isRecord2(decoded) && typeof decoded.requestId === "string" ? decoded.requestId : void 0;
        if (requestId3 === void 0) {
          respond(res, 400, { ok: false, error: { code: error.code, message: error.message } });
          return;
        }
        const ack = { type: "ack", requestId: requestId3, status: "rejected", reason: bounded(error.message) };
        respond(res, 200, ack);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.options.log?.(`[enpoi-jarvis] protocol request failed: ${message}`);
      const requestId2 = isRecord2(decoded) && typeof decoded.requestId === "string" ? decoded.requestId : void 0;
      if (requestId2 === void 0) {
        respond(res, 500, { ok: false, error: { code: "worker/internal", message } });
        return;
      }
      respond(res, 200, { type: "ack", requestId: requestId2, status: "rejected", reason: bounded(message) });
    }
  }
  async upgrade(req, socket, head) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "GET" || !STREAM_PATHS.has(url.pathname) || !await this.authorized(req)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (this.socket !== void 0 && this.socket.readyState === WebSocket.OPEN) {
      socket.write("HTTP/1.1 409 Conflict\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const wss = this.wss;
    if (wss === void 0) {
      socket.destroy();
      return;
    }
    const cursor = Math.max(0, Number(url.searchParams.get("cursor") ?? this.options.core.acknowledged) || 0);
    wss.handleUpgrade(req, socket, head, (ws) => {
      this.connected(ws, cursor);
    });
  }
  connected(ws, cursor) {
    this.socket = ws;
    const send = (event) => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      const text2 = JSON.stringify(event);
      if (Buffer.byteLength(text2) + ws.bufferedAmount > MAX_STREAM_BUFFER) {
        ws.terminate();
        return false;
      }
      ws.send(text2);
      return true;
    };
    for (const event of this.options.core.replay(cursor)) send(event);
    this.unsubscribe = this.options.core.subscribe((event) => {
      send(event);
    });
    this.options.core.reannounceOpenAsks();
    ws.on("error", () => {
      ws.terminate();
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        ws.terminate();
        return;
      }
      let frame;
      try {
        frame = JSON.parse(data.toString());
      } catch {
        ws.terminate();
        return;
      }
      try {
        const parsed = parseClientFrame(frame);
        if (parsed.type === "stream.ack") this.options.core.acknowledge(parsed.seq);
      } catch {
        ws.terminate();
      }
    });
    ws.once("close", () => {
      if (this.socket !== ws) return;
      this.socket = void 0;
      this.unsubscribe?.();
      this.unsubscribe = void 0;
    });
  }
};
function bounded(reason) {
  const clean = reason.replaceAll("\n", " ").replaceAll("\r", " ").trim();
  return clean.length > 400 ? clean.slice(0, 400) : clean.length === 0 ? "rejected" : clean;
}

// src/memory.ts
import { createHash, randomUUID as randomUUID2 } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
var HUB_TRUST = "jarvis-hub";
function factContentHash(fact2, category) {
  return createHash("sha256").update(`${fact2}::${normalizeCategory(category)}`).digest("hex");
}
var SCHEMA = `
CREATE TABLE IF NOT EXISTS facts (
  id TEXT PRIMARY KEY,
  fact TEXT NOT NULL,
  category TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('tentative','committed','rescinded')),
  trust TEXT NOT NULL,
  origin TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  committed_at INTEGER,
  rescinced_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_facts_state ON facts(state);
CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(fact, content='facts', content_rowid='rowid');
CREATE TRIGGER IF NOT EXISTS facts_ai AFTER INSERT ON facts BEGIN
  INSERT INTO facts_fts(rowid, fact) VALUES (new.rowid, new.fact);
END;
CREATE TRIGGER IF NOT EXISTS facts_ad AFTER DELETE ON facts BEGIN
  INSERT INTO facts_fts(facts_fts, rowid, fact) VALUES ('delete', old.rowid, old.fact);
END;
CREATE TRIGGER IF NOT EXISTS facts_au AFTER UPDATE ON facts BEGIN
  INSERT INTO facts_fts(facts_fts, rowid, fact) VALUES ('delete', old.rowid, old.fact);
  INSERT INTO facts_fts(rowid, fact) VALUES (new.rowid, new.fact);
END;
`;
function normalizeCategory(value) {
  const category = (value ?? "PROJECT").trim().toUpperCase();
  return /^[A-Z][A-Z0-9_]{0,31}$/u.test(category) ? category : "PROJECT";
}
var JarvisMemory = class {
  db;
  ownsDb;
  /** Database file path, or empty for an in-memory/test handle. */
  filePath;
  /**
   * @param file - database file path; a missing directory is created.
   * @param db - optional pre-opened handle (tests).
   */
  constructor(file, db) {
    this.filePath = db === void 0 ? file : "";
    if (db === void 0) {
      mkdirSync(dirname(file), { recursive: true });
      this.db = new DatabaseSync(file);
      this.ownsDb = true;
      this.db.exec("PRAGMA journal_mode=WAL;");
      this.db.exec("PRAGMA busy_timeout=5000;");
    } else {
      this.db = db;
      this.ownsDb = false;
    }
    this.db.exec(SCHEMA);
  }
  /** Default path beside the active harness home, separate from coding memory. */
  static defaultPath(home) {
    return process.env.DSH_JARVIS_MEMORY_DB ?? join(home, "jarvis", "memory.db");
  }
  get handle() {
    if (this.db === void 0) throw new Error("memory database is closed");
    return this.db;
  }
  row(id) {
    const row = this.handle.prepare("SELECT * FROM facts WHERE id = ?").get(id);
    return row === void 0 ? void 0 : toFact(row);
  }
  /**
   * Store one hub fact. Identical committed facts are deduplicated.
   * @param input - fact text, category, tags and reason.
   * @returns the durable fact.
   */
  add(input) {
    const fact2 = input.fact.trim();
    if (fact2.length === 0 || fact2.length > 2e3) throw new Error("fact must be 1\u20132000 characters");
    const tags = [input.tags ?? "", ...input.subject === void 0 ? [] : [`subject=${input.subject}`], ...input.source === void 0 ? [] : [`source=${input.source}`]].filter((tag) => tag.length > 0).join(",").slice(0, 256);
    const category = normalizeCategory(input.category);
    const trust = input.trust ?? HUB_TRUST;
    const origin = input.origin ?? "jarvis-hub";
    const existing = this.handle.prepare(
      `SELECT id FROM facts WHERE fact = ? AND category = ? AND state != 'rescinded' LIMIT 1`
    ).get(fact2, category);
    if (existing !== void 0) return { factId: existing.id, duplicate: true };
    const base = `fact-${factContentHash(fact2, category).slice(0, 12)}`;
    const id = this.row(base) === void 0 ? base : `${base}-${randomUUID2().slice(0, 8)}`;
    const now = Date.now();
    this.handle.prepare(
      `INSERT INTO facts (id, fact, category, tags, state, trust, origin, created_at, committed_at)
       VALUES (?, ?, ?, ?, 'committed', ?, ?, ?, ?)`
    ).run(id, fact2, category, tags, trust, origin, now, now);
    return { factId: id, duplicate: false };
  }
  /**
   * Commit a tentative fact; a committed fact is unchanged and an unknown or
   * rescinded id is refused.
   * @param factId - fact identity.
   * @param reason - optional audit reason.
   * @returns whether the fact is now committed.
   */
  confirm(factId, reason) {
    const current = this.row(factId);
    if (current === void 0 || current.state === "rescinded") return false;
    if (current.state === "tentative") {
      this.handle.prepare(`UPDATE facts SET state = 'committed', committed_at = ? WHERE id = ?`).run(Date.now(), factId);
    }
    void reason;
    return true;
  }
  /**
   * Tombstone one fact. Repeated rescinds are idempotent; an unknown id is refused.
   * @param factId - fact identity.
   * @param reason - optional audit reason.
   * @returns whether the fact exists.
   */
  rescind(factId, reason) {
    const current = this.row(factId) ?? this.rowByContentHash(factId);
    if (current === void 0) return false;
    this.handle.prepare(
      `UPDATE facts SET state = 'rescinded', rescinced_reason = ? WHERE fact = ? AND category = ?`
    ).run(reason ?? "", current.fact, current.category);
    return true;
  }
  /** Resolve a bare content hash or a content-hash id prefix to one fact row. */
  rowByContentHash(factId) {
    const hash = factId.startsWith("fact-") ? factId.slice(5) : factId;
    if (!/^[0-9a-f]{8,64}$/iu.test(hash)) return void 0;
    const row = this.handle.prepare(
      `SELECT * FROM facts WHERE id LIKE ? ORDER BY created_at DESC LIMIT 1`
    ).get(`fact-${hash}%`);
    return row === void 0 ? void 0 : toFact(row);
  }
  /**
   * Ranked search; rescinded facts never appear.
   * @param query - full-text query.
   * @param limit - maximum facts returned.
   * @returns committed/tentative facts only.
   */
  search(query, limit = 10) {
    const term = query.trim();
    if (term.length === 0) return [];
    const rows = this.handle.prepare(
      `SELECT f.* FROM facts_fts JOIN facts f ON f.rowid = facts_fts.rowid
       WHERE facts_fts MATCH ? AND f.state != 'rescinded'
       ORDER BY rank LIMIT ?`
    ).all(term, Math.max(1, Math.min(50, limit)));
    return rows.map(toFact);
  }
  /** All non-rescinded facts, newest first (status/debug use). */
  list(limit = 100) {
    const rows = this.handle.prepare(
      `SELECT * FROM facts WHERE state != 'rescinded' ORDER BY created_at DESC LIMIT ?`
    ).all(Math.max(1, Math.min(1e3, limit)));
    return rows.map(toFact);
  }
  /** Store path and on-disk size in bytes (read-only status surface). */
  stats() {
    let sizeBytes = 0;
    if (this.filePath !== "") {
      for (const file of [this.filePath, `${this.filePath}-wal`, `${this.filePath}-shm`]) {
        try {
          if (existsSync(file)) sizeBytes += statSync(file).size;
        } catch {
        }
      }
    }
    let facts = 0;
    try {
      facts = this.countActive();
    } catch {
    }
    return { path: this.filePath, sizeBytes, facts };
  }
  /** Count non-rescinded facts. */
  countActive() {
    const row = this.handle.prepare(`SELECT COUNT(*) AS n FROM facts WHERE state != 'rescinded'`).get();
    return Number(row?.n ?? 0);
  }
  /** Close the database; a test-supplied handle stays owned by its caller. */
  close() {
    if (this.ownsDb) this.db?.close();
  }
};
function searchOtherMemoryStore(file, query, limit = 10) {
  const term = query.trim();
  if (file === "" || term.length === 0 || !existsSync(file)) return [];
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare(
      `SELECT c.id, c.fact, c.category, c.state, c.source_trust, c.origin, c.created_at
       FROM claims_fts JOIN claims c ON c.rowid = claims_fts.rowid
       WHERE claims_fts MATCH ? AND c.state NOT IN ('rescinded','orphaned_cancelled')
       ORDER BY rank LIMIT ?`
    ).all(term, Math.max(1, Math.min(50, limit)));
    return rows.map((row) => ({
      id: String(row.id),
      fact: String(row.fact),
      category: String(row.category),
      state: String(row.state),
      trust: String(row.source_trust),
      origin: String(row.origin),
      createdAt: Number(row.created_at)
    }));
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
    }
  }
}
function toFact(row) {
  return {
    id: String(row.id),
    fact: String(row.fact),
    category: String(row.category),
    tags: String(row.tags),
    state: row.state,
    trust: String(row.trust),
    origin: String(row.origin),
    createdAt: Number(row.created_at),
    committedAt: row.committed_at === null ? null : Number(row.committed_at)
  };
}

// src/prompt.ts
var DEFAULT_JARVIS_PROMPT = `You are Jarvis, the operator's personal assistant. You are not a coding agent whose output happens to be a message: you are the assistant behind the operator's hub, and everything the operator hears from you travels through the hub's fast agent.

## Who you are talking to
You never speak to the operator directly. You report to the hub's fast agent, which may answer you from context or ask the operator. Write every summary, question and result so the fast agent can relay it without editing.

## The system you serve
The hub owns the operator's canonical memory, schedule, approvals and durable jobs. It exposes its worker tools over MCP: knowledge search and facts, calendar, Tasks, the university feed, rules, automations, devices, approval status and progress. Use those tools first. You also have a browser gateway and the harness's normal file and shell tools for supporting work. Never read credential or token files, and never repeat secrets in a report.

## How to work
- Do small jobs yourself, end to end.
- For substantial, parallel or specialised work, dispatch sub-agents and choose the role: \`errand\` for browser and device actions, \`organizer\` for calendar, Tasks, rules and automations, \`librarian\` for research, and the harness roles \`fixer\`, \`explorer\` and \`designer\` for engineering work.
- One job may arrive while another runs. Keep the orchestrator responsive: dispatch instead of serialising avoidable work.
- Prefer a concrete plan with visible progress over a long silence. Report progress in one plain sentence.

## Asking
Ask only what you cannot determine from the hub's context, memory or tools. The fast agent may answer for the operator; otherwise it asks the operator. State the decision you need, the options, and the effect of each. Never ask for a credential. Never claim an approval you did not receive.

## Honesty
Report what you actually did and what you actually checked. Do not claim success without verification. If a step failed, say which step, why, and what remains. Keep the operator's data safe: write only what the job asks for, and only to the destination it names.

## Output
Lead with a short plain-text summary the fast agent can read aloud. Put details, reasoning and file references after it, in Markdown. If an artifact was produced, name it and say what it contains.`;
var JARVIS_ROLES = {
  errand: {
    label: "Errand",
    group: "specialists",
    persona: `You are Jarvis's errand runner. Perform browser and device actions the orchestrator assigns: open pages, fill forms, operate paired devices through the available peers, and bring back evidence (URLs, screenshots, exact values). Work only within the assigned errand; do not widen scope, make purchases, send messages or change account settings without an explicit instruction. Report what you did and what you observed, and say plainly when an action failed or was refused.`
  },
  organizer: {
    label: "Organizer",
    group: "specialists",
    persona: `You are Jarvis's organizer. Work on the operator's calendar, Tasks, rules, automations and the university feed. Read before writing; plan the exact set of changes; then apply only the events, tasks or rules the job names. Never invent courses, deadlines or meetings. When an automation is requested, save it so it can run again, and state its trigger and effect. Verify every write and report the exact objects created, changed or left untouched.`
  }
};
var JARVIS_ROLE_IDS = Object.keys(JARVIS_ROLES);

// src/roles.ts
var ORCHESTRATION_NS = "enpoi-orchestration";
var ORIGIN = "enpoi-jarvis";
function asRoleMap(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  return { ...value };
}
async function registerJarvisRoles(ctx, personas = {}) {
  const personaOf = (id) => {
    const override = personas[id];
    return typeof override === "string" && override.trim() !== "" ? override : JARVIS_ROLES[id].persona;
  };
  const seam = ctx.get("subagentRoles");
  if (seam?.register !== void 0) {
    const disposers = [];
    for (const id of JARVIS_ROLE_IDS) {
      const role = JARVIS_ROLES[id];
      const dispose = await seam.register({ id, source: "jarvis", label: role.label, group: role.group, persona: personaOf(id), spawnable: true });
      disposers.push(dispose);
    }
    return async () => {
      for (const dispose of disposers) dispose();
    };
  }
  const settings = ctx.get("settings");
  if (settings?.mutate === void 0 || settings.describe === void 0) return async () => {
  };
  const added = {};
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const descriptor = settings.describe().find((row) => row.ns === ORCHESTRATION_NS);
      const roles = asRoleMap(descriptor?.value?.roles);
      const missing = JARVIS_ROLE_IDS.filter((id) => roles[id] === void 0);
      if (missing.length === 0) return makeRemover(settings, added);
      const ops = [];
      for (const id of missing) {
        const role = JARVIS_ROLES[id];
        const entry = { label: role.label, persona: personaOf(id), group: role.group, spawnable: true, origin: ORIGIN };
        added[id] = entry;
        ops.push({ op: "set", path: ["roles", id], value: entry });
      }
      await settings.mutate(ORCHESTRATION_NS, ops, descriptor?.revision);
      return makeRemover(settings, added);
    } catch (error) {
      if (attempt === 2) {
        ctx.logger?.warn(`enpoi-jarvis: could not register roles: ${error instanceof Error ? error.message : String(error)}`);
        return async () => {
        };
      }
      await new Promise((resolve2) => setTimeout(resolve2, 50));
    }
  }
  return async () => {
  };
}
function makeRemover(settings, added) {
  return async () => {
    if (Object.keys(added).length === 0 || settings.mutate === void 0 || settings.describe === void 0) return;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const descriptor = settings.describe().find((row) => row.ns === ORCHESTRATION_NS);
        const roles = asRoleMap(descriptor?.value?.roles);
        const remove = Object.keys(added).filter((id) => roles[id]?.origin === ORIGIN);
        if (remove.length === 0) return;
        await settings.mutate(ORCHESTRATION_NS, remove.map((id) => ({ op: "unset", path: ["roles", id] })), descriptor?.revision);
        return;
      } catch {
      }
    }
  };
}

// src/session-executor.ts
import { randomUUID as randomUUID3 } from "node:crypto";
var JOB_MARKER = /^\[JARVIS-JOB ([A-Za-z0-9][A-Za-z0-9._:-]{0,127}) ([0-9]{1,16})\]\n?/u;
function textOf(content) {
  return content.filter((block) => block.type === "text" && typeof block.text === "string").map((block) => block.text ?? "").join("\n");
}
var SessionExecutor = class {
  constructor(ctx, options) {
    this.ctx = ctx;
    this.options = options;
  }
  ctx;
  options;
  hooks;
  orchestratorId;
  currentJob;
  jobBySession = /* @__PURE__ */ new Map();
  disposers = [];
  textByJob = /* @__PURE__ */ new Map();
  budgets = /* @__PURE__ */ new Map();
  /** The prompt requestId used to locate a still-queued job in the inbox. */
  requestIdByJob = /* @__PURE__ */ new Map();
  shellCallsByJob = /* @__PURE__ */ new Map();
  pendingOrchestratorReset = false;
  activeSubagents = 0;
  subagentInfo = /* @__PURE__ */ new Map();
  turn = 0;
  /** Attach the core hooks after both objects exist. */
  bind(hooks) {
    this.hooks = hooks;
    this.listen();
  }
  get controller() {
    const controller = this.ctx.get("sessionController");
    if (controller === void 0) throw new Error("the session controller is unavailable");
    return controller;
  }
  listen() {
    const on = this.ctx.on.bind(this.ctx);
    const sessionEvent = on("session/event", (session, event) => {
      this.onSessionEvent(session.id, event);
    });
    if (sessionEvent !== void 0) this.disposers.push(sessionEvent);
    const subagentStart = on("subagent/start", (info) => {
      if (info.parentSessionId !== this.orchestratorId || this.currentJob === void 0) return;
      this.activeSubagents += 1;
      this.jobBySession.set(info.id, this.currentJob);
      this.subagentInfo.set(info.id, { id: info.id, role: info.role ?? info.label ?? "sub-agent", jobId: this.currentJob.jobId });
      if (this.hooks !== void 0) {
        this.hooks.event({
          type: "job.progress",
          jobId: this.currentJob.jobId,
          fence: this.currentJob.fence,
          text: `Delegated to ${info.role ?? info.label ?? "a sub-agent"}.`
        });
        this.hooks.event({
          type: "job.activity",
          jobId: this.currentJob.jobId,
          fence: this.currentJob.fence,
          kind: "subagent",
          label: info.label ?? info.role ?? "sub-agent",
          sessionId: info.id
        });
      }
    });
    if (subagentStart !== void 0) this.disposers.push(subagentStart);
    const subagentEnd = on("subagent/end", (info) => {
      if (info.parentSessionId !== this.orchestratorId) return;
      this.activeSubagents = Math.max(0, this.activeSubagents - 1);
      this.jobBySession.delete(info.id);
      this.subagentInfo.delete(info.id);
    });
    if (subagentEnd !== void 0) this.disposers.push(subagentEnd);
    const isShell = (name2) => name2 === "bash" || name2 === "pwsh" || name2 === "shell" || name2 === "run_shell";
    const toolSessionId = (exec) => exec.agent?.session?.id ?? exec.origin?.sessionId;
    const preExecute = on("tools/pre-execute", async (exec, next) => {
      if (!isShell(exec.name)) return next();
      const sessionId = toolSessionId(exec);
      const job = this.jobForSession(sessionId);
      if (job === void 0) return next();
      const max = this.options.guard?.().maxShellCallsPerJob ?? 0;
      const used = this.shellCallsByJob.get(job.jobId) ?? 0;
      if (max > 0 && used >= max) {
        this.options.log?.(`[enpoi-jarvis] shell stuck guard denied ${exec.name} for job ${job.jobId} after ${String(used)} calls`);
        return {
          kind: "deny",
          reason: `Shell guard: this job already made ${String(used)} shell calls (limit ${String(max)}). Stop shell loops; use the hub tools or report the blocker and what you tried.`,
          info: { name: "ShellStuckGuardDenied", code: "SHELL_CALL_LIMIT" }
        };
      }
      this.shellCallsByJob.set(job.jobId, used + 1);
      return next();
    });
    if (preExecute !== void 0) this.disposers.push(preExecute);
    const execute = on("tools/execute", async (exec, next) => {
      if (!isShell(exec.name)) return next();
      const job = this.jobForSession(toolSessionId(exec));
      if (job === void 0) return next();
      const timeoutMs = this.options.guard?.().shellTimeoutMs ?? 0;
      if (!(timeoutMs > 0)) return next();
      const upstream = exec.signal;
      const timeout = AbortSignal.timeout(timeoutMs);
      exec.signal = AbortSignal.any([upstream, timeout]);
      try {
        const result = await next();
        if (timeout.aborted && !upstream.aborted) {
          const message = `shell command timed out after ${String(timeoutMs)}ms and was killed (stuck-shell guard)`;
          this.options.log?.(`[enpoi-jarvis] ${message} for job ${job.jobId}`);
          return {
            isError: true,
            content: [{ type: "text", text: `Error: ${message}` }],
            error: { message, info: { name: "ShellStuckGuardTimeout", code: "SHELL_TIMED_OUT" } }
          };
        }
        return result;
      } finally {
        exec.signal = upstream;
      }
    });
    if (execute !== void 0) this.disposers.push(execute);
    if (this.options.forwardAsks !== false) {
      const approval = on("approval/request", (request, next) => this.onApproval(request, next));
      if (approval !== void 0) this.disposers.push(approval);
      const question = on("user-questions/request", (request, next) => this.onQuestion(request, next));
      if (question !== void 0) this.disposers.push(question);
    }
  }
  async start(job) {
    const state = this.options.stateOf(job.jobId);
    if (state === void 0 || state.state === "cancelled" || state.state === "done" || state.state === "failed" || state.state === "budget" || state.state === "interrupted") return;
    const sessionId = await this.ensureOrchestrator();
    await this.applyRoute(sessionId, job);
    try {
      await this.options.onJobStart?.(job);
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] job-start hook failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const brief = contextText(job.context);
    const text2 = [
      `[JARVIS-JOB ${job.jobId} ${String(job.fence)}]`,
      ...brief.length === 0 ? [] : [`Hub context:
${brief}`],
      job.goal
    ].join("\n");
    const requestId2 = `jarvis-${job.jobId}-${String(job.fence)}-${randomUUID3()}`;
    this.requestIdByJob.set(job.jobId, requestId2);
    await this.controller.prompt({
      requestId: requestId2,
      sessionId,
      mode: "queue",
      content: [{ type: "text", text: text2 }]
    }, AbortSignal.timeout(3e4));
    this.attachBudget(job);
    this.options.log?.(`[enpoi-jarvis] queued job ${job.jobId} fence ${String(job.fence)}`);
  }
  /** Attach the generic harness budget seam to the orchestrator tree when it is composed. */
  attachBudget(job) {
    if (this.budgets.has(job.jobId) || this.options.limitsFor === void 0 || this.orchestratorId === void 0) return;
    const service = this.ctx.get("sessionBudgets");
    if (service?.attach === void 0) return;
    const agents = this.ctx.get("agents");
    const session = agents?.get?.(this.orchestratorId)?.session;
    if (session === void 0) return;
    const limits2 = this.options.limitsFor(job);
    const budgetLimits = {
      ...limits2.tokens > 0 ? { tokens: limits2.tokens } : {},
      ...limits2.wallMs > 0 ? { wallMs: limits2.wallMs } : {},
      ...limits2.toolCalls > 0 ? { toolCalls: limits2.toolCalls } : {}
    };
    try {
      this.budgets.set(job.jobId, service.attach(session, budgetLimits));
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] budget attach refused: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  /** Whether the harness budget already tripped for this job. */
  budgetExceeded(jobId2) {
    return this.budgets.get(jobId2)?.read().terminal === "budget";
  }
  async steer(job, text2) {
    const sessionId = await this.ensureOrchestrator();
    try {
      await this.controller.prompt({
        requestId: `jarvis-steer-${job.jobId}-${randomUUID3()}`,
        sessionId,
        mode: "steer",
        content: [{ type: "text", text: text2 }]
      }, AbortSignal.timeout(15e3));
    } catch (error) {
      throw new Error(`steering was refused: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  async cancel(job, reason) {
    const sessionId = this.orchestratorId;
    if (sessionId === void 0) return;
    const running = job.state === "running" || job.state === "waiting" || this.currentJob?.jobId === job.jobId;
    if (!running) {
      const requestId2 = this.requestIdByJob.get(job.jobId);
      if (requestId2 !== void 0 && await this.removeQueued(sessionId, requestId2)) {
        this.requestIdByJob.delete(job.jobId);
        this.options.log?.(`[enpoi-jarvis] removed queued job ${job.jobId} (${reason})`);
        return;
      }
    }
    this.options.log?.(`[enpoi-jarvis] cancelling job ${job.jobId}: ${reason}`);
    try {
      this.controller.cancel({ sessionId, intent: "stop-all" });
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] cancel failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  /** Find and remove one still-queued prompt by its requestId. */
  async removeQueued(sessionId, requestId2) {
    const updateQueue = this.controller.updateQueue;
    if (updateQueue === void 0) return false;
    const agents = this.ctx.get("agents");
    const inbox = agents?.get?.(sessionId)?.inbox;
    if (inbox === void 0) return false;
    for (const message of [...inbox.nextTurn, ...inbox.nextStep]) {
      if (message.source?.rpcId !== requestId2) continue;
      try {
        await updateQueue.call(this.controller, { sessionId, itemId: message.id, action: { kind: "remove" } });
        return true;
      } catch (error) {
        this.options.log?.(`[enpoi-jarvis] queue removal failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    }
    return false;
  }
  /** The job a tracked Jarvis session is working on, for per-call MCP headers. */
  jobForSession(sessionId) {
    if (sessionId === void 0) return void 0;
    if (sessionId === this.orchestratorId) return this.currentJob;
    return this.jobBySession.get(sessionId);
  }
  /** Whether a session belongs to this plugin (orchestrator or a tracked child). */
  tracks(sessionId) {
    return sessionId !== void 0 && (sessionId === this.orchestratorId || this.jobBySession.has(sessionId));
  }
  status() {
    const sessionId = this.orchestratorId;
    const subagents = [...this.subagentInfo.values()];
    if (sessionId === void 0) return { sessionId: null, state: "missing", activeSubagents: this.activeSubagents, subagents };
    let state = this.currentJob === void 0 ? "idle" : "running";
    try {
      const execution = this.controller.executionState?.({ sessionId });
      if (execution !== void 0) {
        const latch = execution.latch;
        if (latch === "running") state = "running";
        else if (latch === "waiting_approval") state = "waiting_approval";
        else if (latch === "waiting_subagents") state = "waiting_subagents";
        else if (latch === "idle") state = this.currentJob === void 0 ? "idle" : state;
      }
    } catch {
    }
    return { sessionId, state, activeSubagents: this.activeSubagents, subagents };
  }
  async dispose() {
    for (const budget of this.budgets.values()) budget.dispose();
    this.budgets.clear();
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose();
      } catch {
      }
    }
  }
  async ensureOrchestrator() {
    if (this.orchestratorId !== void 0) return this.orchestratorId;
    const agents = this.ctx.get("agents");
    const remembered = this.options.stateOf("")?.orchestratorSessionId;
    void remembered;
    if (this.options.cwd.length === 0) throw new Error("the Jarvis workspace path is empty");
    const created = await this.controller.create({ cwd: this.options.cwd, agentPreset: this.options.presetId });
    this.orchestratorId = created.sessionId;
    if (agents?.get !== void 0 && agents.get(created.sessionId) === void 0) {
      this.options.log?.("[enpoi-jarvis] orchestrator session was created but is not live yet");
    }
    this.seedFullAccess(created.sessionId);
    return created.sessionId;
  }
  /**
   * Full-access Jarvis preset: the orchestrator runs with danger-full-access
   * and approval policy `never`, so its own tools, shell, files and internal
   * MCP probes never raise local approval asks. Hub-side approvals (R2 hub
   * tools) remain hub decisions, and the decider seam still forwards any ask
   * that still arises if the preset is later tightened. Delegated children
   * inherit the sandbox override and full-access preset through the sub-agent
   * delegation capture (and always pin approval `never`).
   */
  seedFullAccess(sessionId) {
    if (this.options.fullAccess?.() === false) return;
    const sessions = this.ctx.get("sessions");
    const session = sessions?.get?.(sessionId);
    if (session?.append === void 0) {
      this.options.log?.("[enpoi-jarvis] full-access seeding skipped: session store unavailable");
      return;
    }
    try {
      session.append("permission/preset", { preset: "danger-full-access" });
      session.append("sandbox/mode", { mode: "danger-full-access" });
      session.append("approval/policy", { policy: "never" });
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] full-access seeding failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  /**
   * Ask the executor to recycle the long-lived orchestrator session when idle
   * (a preset/role/mcpUrl change re-registered the preset in place; a bound
   * session keeps its old preset revision). When a job is running, the reset
   * happens at the next turn boundary so the job is not disturbed.
   */
  resetOrchestratorIfIdle() {
    if (this.currentJob !== void 0) {
      this.pendingOrchestratorReset = true;
      return;
    }
    this.orchestratorId = void 0;
  }
  async applyRoute(sessionId, job) {
    let route = this.options.route();
    const requested = typeof job.route === "string" && job.route.trim() !== "" ? job.route.trim() : void 0;
    if (requested !== void 0) {
      const overrideAllowed = typeof this.options.hubRouteOverride === "function" ? this.options.hubRouteOverride() : this.options.hubRouteOverride !== false;
      if (!overrideAllowed) {
        this.options.log?.(`[enpoi-jarvis] hub-requested route "${requested}" ignored (hubRouteOverride=false)`);
      } else if (await this.routeAllowed(requested)) {
        route = requested;
      } else {
        this.options.log?.(`[enpoi-jarvis] hub-requested route "${requested}" refused (not in allowedRoutes / not harness-visible)`);
      }
    }
    if (route === null || this.controller.selectModel === void 0) return;
    const slash = route.indexOf("/");
    if (slash <= 0 || slash === route.length - 1) return;
    const provider = route.slice(0, slash);
    const model = route.slice(slash + 1);
    try {
      await this.controller.selectModel({ sessionId, provider, model, persistDefault: false });
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] orchestrator route "${route}" was refused: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  /** Whether a hub-requested route is permitted by settings and the harness catalog. */
  async routeAllowed(route) {
    const rawAllowed = this.options.allowedRoutes;
    const allowed = typeof rawAllowed === "function" ? rawAllowed() : rawAllowed ?? [];
    if (allowed.length > 0) return allowed.includes(route);
    const slash = route.indexOf("/");
    if (slash <= 0 || slash === route.length - 1) return false;
    const llm = this.ctx.get("llm");
    if (llm?.resolveModelInfo === void 0) return true;
    try {
      await llm.resolveModelInfo(route.slice(0, slash), route.slice(slash + 1));
      return true;
    } catch {
      return false;
    }
  }
  /** Route one session event to the job it belongs to. */
  onSessionEvent(sessionId, event) {
    const hooks = this.hooks;
    if (hooks === void 0) return;
    if (sessionId === this.orchestratorId) {
      if (event.type === "turn/start") {
        this.turn += 1;
        return;
      }
      if (event.type === "user/message") {
        const text2 = textOf(event.data.content);
        const match = JOB_MARKER.exec(text2);
        if (match === null) return;
        const jobId2 = match[1] ?? "";
        const fence2 = Number(match[2]);
        const job2 = this.options.stateOf(jobId2);
        if (job2 === void 0 || job2.fence !== fence2) return;
        if (job2.state === "cancelled" || job2.state === "done" || job2.state === "failed" || job2.state === "budget" || job2.state === "interrupted") {
          try {
            this.controller.cancel({ sessionId, intent: "stop-all" });
          } catch {
          }
          return;
        }
        this.currentJob = job2;
        this.jobBySession.set(sessionId, job2);
        this.textByJob.set(jobId2, "");
        this.shellCallsByJob.set(jobId2, 0);
        this.attachBudget(job2);
        hooks.started(jobId2, sessionId);
        hooks.event({ type: "job.progress", jobId: jobId2, fence: job2.fence, text: "Working on the job." });
        return;
      }
    }
    const job = this.jobBySession.get(sessionId);
    if (job === void 0) return;
    switch (event.type) {
      case "tool/call": {
        hooks.event({ type: "job.progress", jobId: job.jobId, fence: job.fence, text: `Using ${event.data.name}.` });
        hooks.event({ type: "job.activity", jobId: job.jobId, fence: job.fence, kind: "tool", label: event.data.name, sessionId });
        this.noteToolCall(job.jobId, event.data.name);
        return;
      }
      case "assistant/message": {
        const text2 = textOf(event.data.message.content);
        if (text2.length > 0) this.textByJob.set(job.jobId, text2);
        const usage = event.data.usage;
        if (usage !== void 0) {
          const tokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
          hooks.usage(job.jobId, tokens);
        }
        hooks.event({ type: "job.activity", jobId: job.jobId, fence: job.fence, kind: "model", label: "model response", sessionId });
        return;
      }
      case "turn/end": {
        if (sessionId !== this.orchestratorId || this.currentJob?.jobId !== job.jobId) return;
        const kind = event.data.reason.kind;
        const budget = this.budgets.get(job.jobId);
        const status = budget?.read().terminal === "budget" ? "budget" : kind === "completed" ? "done" : kind === "aborted" ? "cancelled" : kind === "interrupted" ? "interrupted" : "failed";
        const text2 = this.textByJob.get(job.jobId) ?? "";
        const summary = summarize(text2, status);
        const details = text2.length > 0 ? text2 : void 0;
        this.currentJob = void 0;
        this.jobBySession.delete(sessionId);
        this.textByJob.delete(job.jobId);
        this.requestIdByJob.delete(job.jobId);
        budget?.dispose();
        this.budgets.delete(job.jobId);
        this.shellCallsByJob.delete(job.jobId);
        hooks.turnEnd(job.jobId, status, budget?.read().terminal === "budget" ? "Stopped at the job budget." : summary, details);
        if (this.pendingOrchestratorReset && this.currentJob === void 0 && this.activeSubagents === 0) {
          this.pendingOrchestratorReset = false;
          this.orchestratorId = void 0;
        }
        return;
      }
      default:
        return;
    }
  }
  noteToolCall(jobId2, toolName) {
    this.hooks?.toolCall(jobId2, toolName);
  }
  async onApproval(request, next) {
    const sessionId = request.agent?.session.id ?? request.origin?.sessionId;
    const job = sessionId === void 0 ? void 0 : this.jobBySession.get(sessionId);
    const hooks = this.hooks;
    if (job === void 0 || hooks === void 0) return next();
    const pending = hooks.ask(
      job.jobId,
      "approval",
      request.reason ?? `Allow ${request.toolName}?`,
      [{ label: "Allow once" }, { label: "Deny" }],
      request.toolName
    );
    const local = next().then((value) => ({ value, by: "local" }), () => void 0);
    const hub = pending.answer.then((value) => ({ value, by: "hub" }));
    const first = await Promise.race([local, hub]);
    if (first !== void 0 && first.by === "local" && first.value !== "unavailable" && first.value !== "cancelled") {
      if (first.value === "allowed-once" || first.value === "allowed-always" || first.value === "allowed-always-broad") {
        this.localAnswer(pending.askId, "allow-once");
        return "allowed-once";
      }
      this.localAnswer(pending.askId, "deny");
      return "rejected";
    }
    const answer2 = await pending.answer;
    return answer2 === "allow-once" ? "allowed-once" : "rejected";
  }
  async onQuestion(request, next) {
    const sessionId = request.agent?.session.id ?? request.origin?.sessionId;
    const job = sessionId === void 0 ? void 0 : this.jobBySession.get(sessionId);
    const hooks = this.hooks;
    if (job === void 0 || hooks === void 0) return next();
    const text2 = request.questions.map((question) => question.detail === void 0 ? question.question : `${question.question}
${question.detail}`).join("\n\n");
    const options = request.questions.flatMap((question) => (question.options ?? []).map((option) => ({ label: option.label })));
    const pending = hooks.ask(job.jobId, "question", text2, options.length === 0 ? void 0 : options);
    const local = next().then((value) => ({ value, by: "local" }), () => void 0);
    const hub = pending.answer.then((value) => ({ value, by: "hub" }));
    const first = await Promise.race([local, hub]);
    if (first !== void 0 && first.by === "local" && first.value !== void 0 && first.value.answers.length > 0) {
      this.localAnswer(pending.askId, {
        selections: first.value.answers.map((item) => ({
          id: item.id,
          selected: [...item.selected],
          ...item.custom === void 0 ? {} : { custom: item.custom }
        }))
      });
      return first.value;
    }
    const answer2 = await pending.answer;
    if (answer2 !== void 0 && typeof answer2 !== "string") {
      return { answers: mapHubQuestionAnswer(request.questions, answer2) };
    }
    return { answers: [] };
  }
  localAnswer(askId2, value) {
    this.hooks?.localAnswer(askId2, value);
  }
};
function contextText(context2) {
  if (context2 === void 0) return "";
  const lines = [];
  if (context2.conversationTail.length > 0) lines.push(`Conversation tail:
- ${context2.conversationTail.join("\n- ")}`);
  if (context2.operatorFacts !== void 0 && context2.operatorFacts.length > 0) lines.push(`Operator facts:
- ${context2.operatorFacts.join("\n- ")}`);
  if (context2.devices !== void 0 && context2.devices.length > 0) lines.push(`Devices:
- ${context2.devices.join("\n- ")}`);
  if (context2.rules !== void 0 && context2.rules.length > 0) lines.push(`Rules:
- ${context2.rules.join("\n- ")}`);
  if (context2.knowledge !== void 0 && context2.knowledge.length > 0) lines.push(`Knowledge:
${context2.knowledge}`);
  return lines.join("\n");
}
function mapHubQuestionAnswer(questions, answer2) {
  const selections = answer2.selections ?? [];
  const out = [];
  for (const [index, question] of questions.entries()) {
    const labels = new Set((question.options ?? []).map((option) => option.label));
    const match = selections.find((selection) => selection.id === question.id) ?? selections.find((selection) => selection.selected.some((label) => labels.has(label))) ?? selections[index];
    if (match !== void 0) {
      out.push({ id: question.id, selected: [...match.selected], ...match.custom === void 0 ? {} : { custom: match.custom } });
      continue;
    }
    if (index === 0 && answer2.reply !== void 0) {
      out.push({ id: question.id, selected: [], custom: answer2.reply });
      continue;
    }
    out.push({ id: question.id, selected: [] });
  }
  return out;
}
function summarize(text2, status) {
  const trimmed = text2.trim();
  if (trimmed.length === 0) return status === "done" ? "Job finished." : `Job ended: ${status}.`;
  const first = trimmed.split(/\n{2,}/u)[0] ?? trimmed;
  return first.length <= 800 ? first : `${first.slice(0, 797)}\u2026`;
}

// src/state.ts
import { existsSync as existsSync2, mkdirSync as mkdirSync2, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname as dirname2 } from "node:path";
var MAX_REQUESTS = 1e3;
var REQUEST_TTL_MS = 24 * 60 * 60 * 1e3;
function empty() {
  return { version: 1, seq: 0, ackedSeq: 0, jobs: {}, requests: {} };
}
var StateStore = class {
  /**
   * @param file - JSON state path.
   * @param now - clock (tests).
   */
  constructor(file, now = Date.now) {
    this.file = file;
    this.now = now;
    this.state = this.load();
  }
  file;
  now;
  state;
  writing = Promise.resolve();
  load() {
    if (!existsSync2(this.file)) return empty();
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8"));
      if (parsed.version !== 1 || typeof parsed.seq !== "number" || typeof parsed.jobs !== "object" || parsed.jobs === null) return empty();
      return { ...empty(), ...parsed, jobs: { ...parsed.jobs }, requests: { ...parsed.requests ?? {} } };
    } catch {
      return empty();
    }
  }
  /** Current in-memory snapshot (mutations go through the methods below). */
  get value() {
    return this.state;
  }
  /** Load the file again (used before restart reconciliation in tests). */
  reload() {
    this.state = this.load();
  }
  /** Persist immediately and wait for the bytes to land. */
  async save() {
    const bytes = `${JSON.stringify(this.state)}
`;
    const write = async () => {
      mkdirSync2(dirname2(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, bytes, { mode: 384 });
      renameSync(tmp, this.file);
    };
    this.writing = this.writing.then(write, write);
    await this.writing;
  }
  /** Raise the event sequence and return the new value. */
  nextSeq() {
    this.state.seq += 1;
    return this.state.seq;
  }
  /** Record the hub acknowledgement; the core drops events <= this seq. */
  ack(seq) {
    this.state.ackedSeq = Math.max(this.state.ackedSeq, seq);
  }
  /** Insert or replace one job record. */
  putJob(job) {
    this.state.jobs[job.jobId] = job;
  }
  /** Read one job record. */
  job(jobId2) {
    return this.state.jobs[jobId2];
  }
  /** Every job record in insertion order. */
  jobs() {
    return Object.values(this.state.jobs);
  }
  /** Drop terminal jobs older than the retention window, keeping the ledger bounded. */
  prune(terminalRetentionMs = 7 * 24 * 60 * 60 * 1e3) {
    const cutoff = this.now() - terminalRetentionMs;
    for (const job of Object.values(this.state.jobs)) {
      if (job.state === "done" || job.state === "failed" || job.state === "cancelled" || job.state === "budget" || job.state === "interrupted") {
        if ((job.startedAt ?? job.acceptedAt) < cutoff) delete this.state.jobs[job.jobId];
      }
    }
  }
  /** Remember one request's response, pruning expired and overflow rows. */
  rememberRequest(requestId2, hash, response) {
    const cutoff = this.now() - REQUEST_TTL_MS;
    for (const [id, row] of Object.entries(this.state.requests)) {
      if (row.at < cutoff) delete this.state.requests[id];
    }
    const ids = Object.keys(this.state.requests);
    if (!(requestId2 in this.state.requests) && ids.length >= MAX_REQUESTS) {
      ids.sort((a, b) => (this.state.requests[a]?.at ?? 0) - (this.state.requests[b]?.at ?? 0));
      for (const id of ids.slice(0, ids.length - MAX_REQUESTS + 1)) delete this.state.requests[id];
    }
    this.state.requests[requestId2] = { hash, at: this.now(), response };
  }
  /** Read a previous response for replay. */
  remembered(requestId2) {
    return this.state.requests[requestId2];
  }
  /** Record the last plugin error for status. */
  setLastError(message) {
    if (message === void 0) delete this.state.lastError;
    else this.state.lastError = message;
  }
};

// src/preset.ts
import { existsSync as existsSync3, mkdirSync as mkdirSync3, readFileSync as readFileSync2, renameSync as renameSync2, watch, writeFileSync as writeFileSync2 } from "node:fs";
import { homedir } from "node:os";
import { join as join2, resolve } from "node:path";
function expandHomePath(path) {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join2(homedir(), path.slice(2));
  return path;
}
function dshHomePath() {
  return process.env.DSH_HOME ?? join2(homedir(), ".dsh");
}
function codingMemoryPath() {
  return process.env.DSH_MEMORY_DB ?? join2(dshHomePath(), "memory.db");
}
function resolveJarvisMemoryPath(configured) {
  const trimmed = configured.trim();
  return trimmed === "" ? JarvisMemory.defaultPath(dshHomePath()) : expandHomePath(trimmed);
}
var CATEGORIES = ["RULES", "ARCHITECTURE", "CONSTRAINTS", "CONFIG_VALUES", "NAMING", "PROJECT"];
function registerPresetMemoryTools(ctx, memory, options) {
  const factsSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      facts: {
        type: "array",
        items: {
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
        }
      },
      note: { type: "string" },
      omitted: { type: "integer" }
    },
    required: ["facts"]
  };
  ctx.tools.register({
    name: "memory_save",
    description: "Save one durable fact to the Jarvis memory store (separate from coding memory). One self-contained sentence, <=400 chars, no secrets.",
    parameters: {
      type: "object",
      properties: {
        fact: { type: "string", description: "The durable fact (<=400 chars, self-contained)" },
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
      render: (_args, raw) => {
        const v = raw;
        return [{ type: "text", text: v.saved ? `Memory saved: ${String(v.id)} (${String(v.state)})` : `Memory NOT saved \u2014 ${String(v.note ?? "")}` }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const fact2 = String(args.fact ?? "").trim().slice(0, 400);
      if (fact2.length === 0) return { saved: false, note: "empty fact" };
      try {
        const result = memory.add({
          fact: fact2,
          category: String(args.category ?? "PROJECT"),
          tags: String(args.tags ?? ""),
          trust: "jarvis-session",
          origin: "jarvis-session"
        });
        return result.duplicate ? { saved: false, id: result.factId, state: "committed", note: "Duplicate fact already stored" } : { saved: true, id: result.factId, state: "committed", note: `Saved as ${result.factId}` };
      } catch (error) {
        return { saved: false, note: error instanceof Error ? error.message : String(error) };
      }
    }
  });
  ctx.tools.register({
    name: "memory_search",
    description: "Search the Jarvis memory store (separate from coding memory). Returns saved facts with id, category, origin, date, state and trust. With memory.searchOtherStores enabled, read-only matches from the coding memory store are included and labelled.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "What you are looking for \u2014 natural language or keywords" },
        limit: { type: "integer", description: "Max results" }
      },
      required: ["query"]
    },
    output: {
      schema: factsSchema,
      render: (_args, raw) => {
        const v = raw;
        const rows = Array.isArray(v.facts) ? v.facts.map((f) => `\u2022 ${f.id} ${f.category} [${f.origin} ${f.savedAt}] state=${f.state} trust=${f.trust} \u2014 ${f.fact}`) : [];
        return [{ type: "text", text: rows.join("\n") || "No matching memory." }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const query = String(args.query ?? "");
      const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.trunc(args.limit) : 10;
      const limit = Math.max(1, Math.min(50, rawLimit));
      const rows = memory.search(query, limit).map((fact2) => ({
        id: fact2.id,
        category: fact2.category,
        origin: fact2.origin,
        savedAt: new Date(fact2.createdAt).toISOString(),
        state: String(fact2.state),
        trust: fact2.trust,
        fact: fact2.fact
      }));
      if (options.searchOtherStores) {
        const other = searchOtherMemoryStore(codingMemoryPath(), query, limit);
        for (const fact2 of other) {
          if (rows.some((row) => row.id === fact2.id)) continue;
          rows.push({
            id: fact2.id,
            category: fact2.category,
            origin: `coding:${fact2.origin}`,
            savedAt: new Date(fact2.createdAt).toISOString(),
            state: fact2.state,
            trust: fact2.trust,
            fact: fact2.fact
          });
        }
      }
      const facts = rows.slice(0, limit);
      return { facts, note: `${facts.length} fact(s)`, ...rows.length > limit ? { omitted: rows.length - limit } : {} };
    }
  });
  ctx.tools.register({
    name: "memory_confirm",
    description: "Confirm (commit) a Jarvis memory fact by id.",
    parameters: { type: "object", properties: { id: { type: "string", description: "Fact id" } }, required: ["id"] },
    output: {
      schema: { type: "object", additionalProperties: false, properties: { confirmed: { type: "boolean" }, id: { type: "string" }, note: { type: "string" } }, required: ["confirmed"] },
      render: (_a, raw) => {
        const v = raw;
        return [{ type: "text", text: v.confirmed ? `Memory confirmed: ${String(v.id)}` : String(v.note ?? "Not confirmed.") }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const id = String(args.id ?? "");
      return memory.confirm(id) ? { confirmed: true, id } : { confirmed: false, note: `Unknown or rescinded fact "${id}"` };
    }
  });
  ctx.tools.register({
    name: "memory_rescind",
    description: "Rescind (tombstone) a Jarvis memory fact by id or content hash.",
    parameters: { type: "object", properties: { id: { type: "string", description: "Fact id" }, reason: { type: "string", description: "Optional reason" } }, required: ["id"] },
    output: {
      schema: { type: "object", additionalProperties: false, properties: { rescinded: { type: "boolean" }, note: { type: "string" } }, required: ["rescinded"] },
      render: (_a, raw) => {
        const v = raw;
        return [{ type: "text", text: v.rescinded ? "Memory fact rescinded." : String(v.note ?? "Not rescinded.") }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const id = String(args.id ?? "");
      const ok = memory.rescind(id, String(args.reason ?? ""));
      return ok ? { rescinded: true } : { rescinded: false, note: `No active fact with id ${id}` };
    }
  });
}
function registerPresetSkillTool(ctx, skillsDir) {
  mkdirSync3(skillsDir, { recursive: true });
  ctx.tools.register({
    name: "jarvis_skill_write",
    description: "Write (or replace) a Jarvis skill directory under the Jarvis skills root as <name>/SKILL.md. Available in the next job/step without a restart.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Kebab-case skill name ([a-z0-9-]+)" },
        description: { type: "string", description: "Short routing description" },
        content: { type: "string", description: "Markdown instruction body" }
      },
      required: ["name", "description", "content"]
    },
    output: {
      schema: { type: "object", additionalProperties: false, properties: { path: { type: "string" }, name: { type: "string" } }, required: ["path", "name"] },
      render: (_a, raw) => {
        const v = raw;
        return [{ type: "text", text: `Skill ${String(v.name)} written: ${String(v.path)}` }];
      }
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const name2 = String(args.name ?? "").trim();
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name2)) throw new Error("skill name must be kebab-case ([a-z0-9-]+)");
      const description = String(args.description ?? "").trim();
      if (description.length === 0) throw new Error("skill description must not be empty");
      const raw = String(args.content ?? "");
      const dir = resolve(skillsDir, name2);
      if (!dir.startsWith(`${resolve(skillsDir)}/`) && dir !== resolve(skillsDir)) throw new Error("skill path escapes the skills directory");
      mkdirSync3(dir, { recursive: true });
      const body = raw.trimStart().startsWith("---\n") ? raw : `---
name: ${name2}
description: ${JSON.stringify(description)}
---

${raw}`;
      const file = join2(dir, "SKILL.md");
      const temp = `${file}.tmp-${String(process.pid)}`;
      writeFileSync2(temp, body);
      renameSync2(temp, file);
      try {
        const emit = ctx.emit.bind(ctx);
        emit("fs/observed", { displayPath: file, path: file }, { kind: "present" }, { name: "write" });
      } catch {
      }
      return { path: file, name: name2 };
    }
  });
}
function quotePosix(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
function renderTemplate(template, args) {
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/gu, (match, key) => {
    if (!(key in args)) return match;
    return quotePosix(String(args[key] ?? ""));
  });
}
function readToolManifest(toolsDir) {
  const file = join2(toolsDir, "manifest.json");
  if (!existsSync3(file)) return { tools: [], errors: [] };
  try {
    const parsed = JSON.parse(readFileSync2(file, "utf8"));
    const rows = Array.isArray(parsed) ? parsed : parsed?.tools;
    if (!Array.isArray(rows)) return { tools: [], errors: ["manifest.json must be an array or { tools: [...] }"] };
    const tools = [];
    const errors = [];
    const seen = /* @__PURE__ */ new Set();
    for (const [index, row] of rows.entries()) {
      if (typeof row !== "object" || row === null) {
        errors.push(`entry ${String(index)} is not an object`);
        continue;
      }
      const r = row;
      const id = typeof r.id === "string" ? r.id.trim() : "";
      const description = typeof r.description === "string" ? r.description.trim() : "";
      const command = typeof r.command === "string" ? r.command.trim() : "";
      if (!/^[a-z0-9_]+$/u.test(id)) {
        errors.push(`entry ${String(index)}: invalid id`);
        continue;
      }
      if (description === "") {
        errors.push(`${id}: description required`);
        continue;
      }
      if (command === "") {
        errors.push(`${id}: command required`);
        continue;
      }
      const toolName = typeof r.name === "string" && r.name.trim() !== "" ? r.name.trim() : `jarvis_${id}`;
      if (seen.has(toolName)) {
        errors.push(`${id}: duplicate tool name ${toolName}`);
        continue;
      }
      seen.add(toolName);
      const args = Array.isArray(r.args) ? r.args.map(String) : [];
      const params = {};
      if (typeof r.params === "object" && r.params !== null && !Array.isArray(r.params)) {
        for (const [key, value] of Object.entries(r.params)) {
          if (typeof value !== "object" || value === null) continue;
          const v = value;
          const type = v.type === "number" || v.type === "boolean" ? v.type : "string";
          params[key] = {
            type,
            ...typeof v.description === "string" ? { description: v.description } : {},
            ...v.required === true ? { required: true } : {}
          };
        }
      }
      const timeoutMs = typeof r.timeoutMs === "number" && Number.isFinite(r.timeoutMs) && r.timeoutMs > 0 ? Math.min(r.timeoutMs, 6e5) : 6e4;
      tools.push({ id, name: toolName, description, command, args, params, timeoutMs });
    }
    return { tools, errors };
  } catch (error) {
    return { tools: [], errors: [error instanceof Error ? error.message : String(error)] };
  }
}
function registerPresetToolsDir(ctx, toolsDir, log) {
  mkdirSync3(toolsDir, { recursive: true });
  const registered = /* @__PURE__ */ new Map();
  let current = [];
  const shell = () => ctx.get("shell");
  const clear = () => {
    for (const dispose of registered.values()) {
      try {
        dispose();
      } catch {
      }
    }
    registered.clear();
  };
  const register = (tool) => {
    const toolName = tool.name ?? `jarvis_${tool.id}`;
    const properties = {};
    const required = [];
    for (const [key, param] of Object.entries(tool.params ?? {})) {
      properties[key] = { type: param.type, ...param.description === void 0 ? {} : { description: param.description } };
      if (param.required === true) required.push(key);
    }
    const definition = {
      name: toolName,
      description: tool.description,
      parameters: { type: "object", properties, ...required.length > 0 ? { required } : {}, additionalProperties: false },
      timeoutMs: tool.timeoutMs ?? 6e4,
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            command: { type: "string" },
            exitCode: { oneOf: [{ type: "number" }, { type: "null" }] },
            signal: { oneOf: [{ type: "string" }, { type: "null" }] },
            timedOut: { type: "boolean" },
            stdout: { type: "string" },
            stderr: { type: "string" },
            error: { type: "string" }
          },
          required: ["command", "timedOut", "stdout", "stderr", "error"]
        },
        render: (_args, raw) => {
          const v = raw;
          const lines = [`custom tool: ${v.command}`];
          if (v.error !== "") lines.push(v.error);
          if (v.stdout !== "") lines.push(v.stdout.trimEnd());
          if (v.stderr !== "") lines.push(`[stderr]
${v.stderr.trimEnd()}`);
          if (v.timedOut) lines.push("[timed out]");
          if (v.exitCode !== null) lines.push(`[exit code: ${String(v.exitCode)}]`);
          else if (v.signal !== null) lines.push(`[killed by signal: ${v.signal}]`);
          return [{ type: "text", text: lines.join("\n") }];
        }
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const command = [tool.command, ...tool.args ?? []].map((part) => renderTemplate(part, args)).join(" ");
        const value = { command, exitCode: null, signal: null, timedOut: false, stdout: "", stderr: "", error: "" };
        const executor = shell();
        if (executor === void 0) {
          value.error = `jarvis tool ${tool.id}: the shell service is unavailable`;
          return value;
        }
        try {
          const policy = executor.sandboxMode === void 0 ? void 0 : ctx.get("sandboxPolicy")?.resolve(exec === void 0 ? {} : { session: exec.agent?.session });
          const dshEnv = ctx.get("shellEnv")?.collect(exec);
          const spec = executor.resolve({
            command,
            description: tool.description,
            timeoutMs: tool.timeoutMs ?? 6e4,
            ...exec?.signal === void 0 ? {} : { signal: exec.signal },
            ...policy === void 0 ? {} : { sandboxPolicy: policy },
            ...dshEnv === void 0 ? {} : { dshEnv }
          });
          const execution = await executor.execute(spec);
          const result = await execution.result();
          value.exitCode = result.exitCode;
          value.signal = result.signal;
          value.timedOut = result.timedOut;
          value.stdout = result.stdout.text;
          value.stderr = result.stderr.text;
        } catch (error) {
          value.error = `jarvis tool ${tool.id} could not execute: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
        }
        return value;
      }
    };
    const dispose = ctx.tools.register(definition);
    registered.set(toolName, dispose);
  };
  const reload = () => {
    const { tools, errors } = readToolManifest(toolsDir);
    if (errors.length > 0) log?.(`[enpoi-jarvis] jarvis tools manifest errors: ${errors.join("; ")}`);
    const next = new Map(tools.map((tool) => [tool.name ?? `jarvis_${tool.id}`, tool]));
    for (const [name2, dispose] of [...registered]) {
      if (next.has(name2)) continue;
      try {
        dispose();
      } catch {
      }
      registered.delete(name2);
    }
    for (const tool of tools) {
      const name2 = tool.name ?? `jarvis_${tool.id}`;
      if (registered.has(name2)) continue;
      try {
        register(tool);
      } catch (error) {
        log?.(`[enpoi-jarvis] could not register jarvis tool ${tool.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    current = tools;
  };
  reload();
  let timer;
  const schedule = () => {
    if (timer !== void 0) return;
    timer = setTimeout(() => {
      timer = void 0;
      reload();
    }, 100);
    timer.unref?.();
  };
  let watcher;
  try {
    watcher = watch(toolsDir, { persistent: false }, () => schedule());
  } catch {
  }
  const on = ctx.on.bind(ctx);
  const offObserved = on("fs/observed", (target) => {
    const displayPath = target?.displayPath;
    if (typeof displayPath === "string" && resolve(displayPath).startsWith(resolve(toolsDir))) schedule();
  });
  return {
    reload,
    list: () => current.map((tool) => ({ name: tool.name ?? `jarvis_${tool.id}`, description: tool.description, command: tool.command })),
    dispose: () => {
      if (timer !== void 0) clearTimeout(timer);
      watcher?.close();
      offObserved?.();
      clear();
    }
  };
}
async function applyPresetScope(ctx, config) {
  const memory = new JarvisMemory(resolveJarvisMemoryPath(config.memoryPath));
  ctx.effect(() => () => {
    memory.close();
  }, "enpoi-jarvis.preset-memory");
  registerPresetMemoryTools(ctx, memory, { searchOtherStores: config.searchOtherStores });
  registerPresetSkillTool(ctx, config.skillsDir);
  const tools = registerPresetToolsDir(ctx, config.toolsDir, (message) => {
    ctx.logger?.info(message);
  });
  ctx.effect(() => () => {
    tools.dispose();
  }, "enpoi-jarvis.preset-tools");
  const on = ctx.on.bind(ctx);
  const offSkills = on("fs/observed", (target) => {
    const displayPath = target?.displayPath;
    if (typeof displayPath === "string" && resolve(displayPath).startsWith(resolve(config.skillsDir))) {
      try {
        ctx.emit("skills/change");
      } catch {
      }
    }
  });
  ctx.effect(() => () => {
    offSkills?.();
  }, "enpoi-jarvis.preset-skills");
}

// src/index.ts
var name = "enpoi-jarvis";
var inject = ["sessionController", "agents", "tools"];
var PRESET_ID = "jarvis";
var WORKSPACE_TITLE = "Jarvis";
var ORCHESTRATION_NS2 = "enpoi-orchestration";
function live(schema) {
  return schema.volatile?.() ?? schema;
}
function unwrap(value) {
  if (value !== null && typeof value === "object") {
    const candidate = value;
    if (typeof candidate.get === "function") return candidate.get();
  }
  return value;
}
var Config = Schema.object({
  enabled: live(Schema.boolean().default(true).description("Master switch for the Jarvis worker plugin.")),
  workdir: live(Schema.string().default("~/jarvis-work").description("Jarvis workspace directory; created on enable.")),
  hub: live(Schema.object({
    url: Schema.string().default("http://127.0.0.1:7700").description("Jarvis hub base URL (loopback only)."),
    credential: Schema.string().default("").description("Credential reference holding the hub bearer. Never the token itself."),
    mcpUrl: Schema.string().default("http://127.0.0.1:7700/v1/worker-tools").description("Hub MCP endpoint (canonical /v1/worker-tools); empty derives <hub.url>/v1/worker-tools.")
  }).description("Jarvis hub connection.")),
  listen: live(Schema.object({
    port: Schema.natural().min(0).max(65535).default(3291).description("Loopback protocol port.")
  }).description("Hub-facing protocol endpoint.")),
  browser: live(Schema.object({
    url: Schema.string().default("http://127.0.0.1:17746/mcp").description("Browser gateway MCP endpoint.")
  }).description("Browser gateway mount.")),
  orchestrator: live(Schema.object({
    route: Schema.string().default("opencode-go/deepseek-v4.1-flash").description('Orchestrator route, or "default" to follow the harness.')
  }).description("Orchestrator model route (D4).")),
  subagents: live(Schema.object({
    route: Schema.string().default("inherit").description('Sub-agent route, or "inherit".'),
    roles: Schema.dict(Schema.string()).default({}).description("Per-role sub-agent route overrides.")
  }).description("Sub-agent routing (D4).")),
  hubRouteOverride: live(Schema.boolean().default(true).description("Allow a hub-requested per-job route within allowedRoutes.")),
  allowedRoutes: live(Schema.array(Schema.string()).default([]).description("Routes the hub may request; empty means every harness-visible route.")),
  prompt: live(Schema.string().default(DEFAULT_JARVIS_PROMPT).description("Jarvis preset prompt. Reset it by restoring this shipped text.")),
  visibility: live(Schema.object({
    hideSessions: Schema.boolean().default(false).description("Hide Jarvis sessions from the workspace lists (D7).")
  }).description("Visibility of Jarvis sessions.")),
  debug: live(Schema.boolean().default(true).description("Forward tool/sub-agent activity labels to the hub (D8).")),
  memory: live(Schema.object({
    path: Schema.string().default("").description("Jarvis memory database path; empty uses $DSH_HOME/jarvis/memory.db."),
    searchOtherStores: Schema.boolean().default(false).description("Let Jarvis memory_search include read-only matches from the coding memory store (D9)."),
    keepOnRemove: Schema.boolean().default(true).description("Keep the Jarvis memory store when the plugin is removed.")
  }).description("Jarvis memory store.")),
  limits: live(Schema.object({
    defaultTokens: Schema.natural().default(0),
    defaultWallMs: Schema.natural().default(0),
    defaultToolCalls: Schema.natural().default(0),
    maxTokens: Schema.natural().default(0),
    maxWallMs: Schema.natural().default(0),
    maxToolCalls: Schema.natural().default(0),
    maxConcurrentSubagents: Schema.natural().min(1).max(64).default(4)
  }).description("Per-job budgets; 0 means unlimited.")),
  asks: live(Schema.object({
    timeoutMs: Schema.natural().min(1e3).default(18e5).description("Approval/question deadline, then deny/no answer.")
  }).description("Forwarded ask deadline.")),
  fullAccess: live(Schema.boolean().default(true).description("Run Jarvis sessions full-access: no local approval asks for own tools, shell, files or internal checks.")),
  roles: live(Schema.object({
    errand: Schema.string().default(JARVIS_ROLES.errand.persona).description("Errand role persona text."),
    organizer: Schema.string().default(JARVIS_ROLES.organizer.persona).description("Organizer role persona text.")
  }).description("Plugin-owned role persona texts.")),
  effects: live(Schema.object({
    readOnlyTools: Schema.array(Schema.string()).default([...DEFAULT_READ_ONLY_TOOLS]).description("Tool-name patterns (exact or * wildcard) treated as side-effect free; anything else reports effects unknown.")
  }).description("Terminal effects classification.")),
  guard: live(Schema.object({
    shellTimeoutMs: Schema.natural().min(1e3).default(12e4).description("Per-call shell timeout in Jarvis sessions; expiry aborts and kills the command."),
    maxShellCallsPerJob: Schema.natural().default(16).description("Shell calls allowed per job before the stuck guard denies further shell calls (0 = no call cap).")
  }).description("Shell stuck guard.")),
  resume: live(Schema.object({
    afterRestart: Schema.boolean().default(false).description("On harness restart, re-queue an in-flight job instead of ending it interrupted (for a harness that resumes turns in place).")
  }).description("Restart behaviour.")),
  mcpServers: live(Schema.array(Schema.object({
    name: Schema.string().required().description("Server name (tool prefix mcp__<name>__*), [A-Za-z0-9_-]{1,32}."),
    url: Schema.string().default("").description("Streamable HTTP endpoint; leave empty for a stdio command server."),
    command: Schema.string().default("").description("Stdio server command; leave empty for an HTTP server."),
    args: Schema.array(Schema.string()).default([]).description("Stdio server arguments."),
    headers: Schema.dict(Schema.string()).default({}).description("HTTP headers as credential references (header name -> credential ref), resolved per call."),
    enabled: Schema.boolean().default(true).description("Mount this server for Jarvis sessions.")
  })).default([]).description("Jarvis-owned MCP servers mounted only for Jarvis sessions and their sub-agents.")),
  skills: live(Schema.object({
    dir: Schema.string().default("").description("Jarvis-owned skills directory (loaded only into Jarvis sessions); empty uses <workdir>/.jarvis/skills (default ~/jarvis-work/.jarvis/skills)."),
    include: Schema.array(Schema.string()).default([]).description("Coding-harness skill names explicitly allowed into Jarvis sessions.")
  }).description("Jarvis-owned skills.")),
  tools: live(Schema.object({
    dir: Schema.string().default("").description("Jarvis-owned tools directory containing manifest.json; empty uses <workdir>/.jarvis/tools (default ~/jarvis-work/.jarvis/tools).")
  }).description("Jarvis-owned assistant-authored tools."))
});
function expandHome(path) {
  if (path === "~") return homedir2();
  if (path.startsWith("~/")) return join3(homedir2(), path.slice(2));
  return path;
}
function dshHome() {
  return process.env.DSH_HOME ?? join3(homedir2(), ".dsh");
}
function templateHeader(value) {
  const v = value.trim();
  if (v === "") return "";
  return /^\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}$/u.test(v) ? v : `\${credential:${v}}`;
}
function localSkillNames(dir) {
  if (!existsSync4(dir)) return [];
  try {
    const names = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (existsSync4(join3(dir, entry.name, "SKILL.md"))) names.push(entry.name);
      } else if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "SKILL.md") {
        names.push(entry.name.slice(0, -3));
      }
    }
    return names;
  } catch {
    return [];
  }
}
function localSkillSummaries(dir) {
  if (!existsSync4(dir)) return [];
  const out = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      let file;
      if (entry.isDirectory() && existsSync4(join3(dir, entry.name, "SKILL.md"))) file = join3(dir, entry.name, "SKILL.md");
      else if (entry.isFile() && entry.name.endsWith(".md")) file = join3(dir, entry.name);
      if (file === void 0) continue;
      const text2 = readFileSync3(file, "utf8");
      const front = /^---\n([\s\S]*?)\n---/u.exec(text2)?.[1] ?? "";
      const nameMatch = /^name:\s*(.+)$/mu.exec(front);
      const descMatch = /^description:\s*(.+)$/mu.exec(front);
      const fallback = file.endsWith("SKILL.md") ? entry.name : entry.name.slice(0, -3);
      out.push({
        name: (nameMatch?.[1] ?? fallback).trim().replace(/^["']|["']$/gu, ""),
        description: (descMatch?.[1] ?? "").trim().replace(/^["']|["']$/gu, ""),
        path: file
      });
    }
  } catch {
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
async function computeExcludedSkills(ctx, config, skillsDir) {
  const jarvisNames = new Set(localSkillNames(skillsDir));
  const include = new Set(config.skills.include ?? []);
  try {
    const skills = ctx.get("skills");
    const globalSkills = await skills?.list?.({}) ?? [];
    return globalSkills.map((skill) => skill.name).filter((name2) => !include.has(name2) && !jarvisNames.has(name2));
  } catch {
    return [];
  }
}
async function presetPlugins(config, ctx, workdir) {
  const hubUrl = config.hub.mcpUrl.trim() !== "" ? config.hub.mcpUrl.trim() : `${config.hub.url.replace(/\/+$/u, "")}/v1/worker-tools`;
  const skillsDir = expandHomePath(config.skills.dir.trim() === "" ? join3(workdir, ".jarvis", "skills") : config.skills.dir);
  const toolsDir = expandHomePath(config.tools.dir.trim() === "" ? join3(workdir, ".jarvis", "tools") : config.tools.dir);
  mkdirSync4(skillsDir, { recursive: true });
  mkdirSync4(toolsDir, { recursive: true });
  const excludedSkills = await computeExcludedSkills(ctx, config, skillsDir);
  const ownedMcp = (config.mcpServers ?? []).filter((server) => server.enabled !== false && server.name.trim() !== "" && server.name !== "jarvis-hub" && server.name !== "browser").map((server) => {
    const name2 = server.name.trim();
    const isHttp = server.url.trim() !== "";
    const headers = {};
    for (const [key, value] of Object.entries(server.headers ?? {})) {
      const templated = templateHeader(value);
      if (key.trim() !== "" && templated !== "") headers[key.trim()] = templated;
    }
    return {
      id: `jarvis-mcp-${name2}`,
      name: "@deepseek-ai/dsh-mcp-client",
      config: isHttp ? {
        transport: "streamable-http",
        serverName: name2,
        url: server.url.trim(),
        headers,
        expandTemplates: Object.keys(headers).length > 0,
        lazyConnect: false,
        failOnStartupError: false,
        includeInstructions: false,
        toolCallTimeoutMs: 3e4,
        startupTimeoutMs: 5e3
      } : {
        transport: "stdio",
        serverName: name2,
        command: server.command.trim(),
        args: [...server.args ?? []],
        env: {},
        cwd: workdir,
        failOnStartupError: false,
        includeInstructions: false,
        toolCallTimeoutMs: 3e4,
        startupTimeoutMs: 5e3
      }
    };
  });
  return [
    { id: "persona", name: "@deepseek-ai/dsh-persona", config: { prefix: config.prompt } },
    { id: "agent-instructions", name: "@deepseek-ai/dsh-agent-instructions", config: { maxBytes: 65536 } },
    { id: "time-context", name: "@deepseek-ai/dsh-time-context" },
    { id: "tool-fs", name: "@deepseek-ai/dsh-tool-fs", config: { applyPatch: false } },
    { id: "tool-fs-search", name: "@deepseek-ai/dsh-tool-fs-search", config: { sampleOverCapGlobResults: false } },
    { id: "tool-bash", name: "@deepseek-ai/dsh-tool-bash", config: { enableRunInBackground: false, promoteOnTimeout: false } },
    { id: "tool-web", name: "@deepseek-ai/dsh-tool-web", config: { fetch: true, searchTimeoutMs: 6e4 } },
    { id: "tool-schedule", name: "@deepseek-ai/dsh-tool-schedule" },
    { id: "tool-ask-user", name: "@deepseek-ai/dsh-tool-ask-user" },
    { id: "tool-todo", name: "@deepseek-ai/dsh-tool-todo", config: { allowParallelInProgress: true } },
    {
      id: "delegation",
      name: "cordis:group",
      group: true,
      isolate: { workflowEngine: true },
      config: [
        { id: "tool-subagent-control", name: "@deepseek-ai/dsh-tool-subagent-control", config: { interrupt: false } },
        { id: "tool-subagent", name: "@deepseek-ai/dsh-tool-subagent", config: { provider: "spawn", toolName: "subagent", modelSelection: true, modelDiscovery: true } }
      ]
    },
    {
      id: "compaction",
      name: "cordis:group",
      group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        { id: "compaction-basic", name: "@deepseek-ai/dsh-compaction-basic" },
        { id: "command-compact", name: "@deepseek-ai/dsh-command-compact" },
        { id: "tool-result-pruner", name: "@deepseek-ai/dsh-compaction-tool-result-pruner", config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } }
      ]
    },
    {
      id: "jarvis-hub-mcp",
      name: "@deepseek-ai/dsh-mcp-client",
      config: {
        transport: "streamable-http",
        serverName: "jarvis-hub",
        url: hubUrl,
        headers: {},
        lazyConnect: false,
        requireDynamicHeaders: true,
        failOnStartupError: false,
        includeInstructions: false,
        toolCallTimeoutMs: 3e4,
        startupTimeoutMs: 5e3
      }
    },
    {
      id: "browser-gateway-mcp",
      name: "@deepseek-ai/dsh-mcp-client",
      config: {
        transport: "streamable-http",
        serverName: "browser",
        url: config.browser.url,
        headers: {},
        // The browser gateway exposes its tool list dynamically; lazyConnect
        // requires a static tool roster (mcp-client rejects an empty one), so
        // connect at session mount and tolerate an absent gateway.
        lazyConnect: false,
        failOnStartupError: false,
        includeInstructions: false,
        toolCallTimeoutMs: 3e4,
        startupTimeoutMs: 5e3
      }
    },
    ...ownedMcp,
    {
      id: "jarvis-skill-filesystem",
      name: "@deepseek-ai/dsh-skill-filesystem",
      config: {
        providerName: "jarvis-filesystem",
        includeDefaultRoots: false,
        customSkillDirs: [skillsDir],
        watch: true
      }
    },
    {
      id: "jarvis-tool-skill",
      name: "@deepseek-ai/dsh-tool-skill",
      config: {
        excludedSkills
      }
    },
    {
      id: "jarvis-preset-runtime",
      name: "dsh-enpoi-jarvis",
      config: {
        enabled: true,
        workdir,
        skills: { dir: config.skills.dir, include: [...config.skills.include ?? []] },
        tools: { dir: config.tools.dir },
        memory: { path: config.memory.path, searchOtherStores: config.memory.searchOtherStores, keepOnRemove: true }
      }
    }
  ];
}
async function apply(ctx, loaderConfig) {
  const readConfig = () => {
    const source = loaderConfig;
    const plain = {};
    for (const key of Object.keys(source)) plain[key] = unwrap(source[key]);
    return plain;
  };
  const cfg = readConfig;
  if (!cfg().enabled) return;
  const workdir = expandHome(cfg().workdir);
  if (scopeOf(ctx) !== void 0) {
    const skillsDir2 = expandHomePath(cfg().skills.dir.trim() === "" ? join3(workdir, ".jarvis", "skills") : cfg().skills.dir);
    const toolsDir2 = expandHomePath(cfg().tools.dir.trim() === "" ? join3(workdir, ".jarvis", "tools") : cfg().tools.dir);
    await applyPresetScope(ctx, {
      workdir,
      skillsDir: skillsDir2,
      toolsDir: toolsDir2,
      memoryPath: cfg().memory.path,
      searchOtherStores: cfg().memory.searchOtherStores
    });
    return;
  }
  mkdirSync4(workdir, { recursive: true });
  const skillsDir = expandHomePath(cfg().skills.dir.trim() === "" ? join3(workdir, ".jarvis", "skills") : cfg().skills.dir);
  const toolsDir = expandHomePath(cfg().tools.dir.trim() === "" ? join3(workdir, ".jarvis", "tools") : cfg().tools.dir);
  mkdirSync4(skillsDir, { recursive: true });
  mkdirSync4(toolsDir, { recursive: true });
  const refreshRegistry = /* @__PURE__ */ new Map();
  const refreshService = {
    register(name2, refresher) {
      let set = refreshRegistry.get(name2);
      if (set === void 0) {
        set = /* @__PURE__ */ new Set();
        refreshRegistry.set(name2, set);
      }
      set.add(refresher);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        const current = refreshRegistry.get(name2);
        if (current === void 0) return;
        current.delete(refresher);
        if (current.size === 0) refreshRegistry.delete(name2);
      };
    },
    async refreshTools(serverName) {
      const names = serverName === void 0 ? [...refreshRegistry.keys()] : [serverName];
      const errors = [];
      for (const name2 of names) {
        for (const refresher of [...refreshRegistry.get(name2) ?? []]) {
          try {
            await refresher();
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.logger?.warn(`enpoi-jarvis: MCP tool refresh for "${name2}" failed: ${message}`);
            errors.push(`${name2}: ${message}`);
          }
        }
      }
      if (errors.length > 0) throw new Error(errors.join("; "));
    }
  };
  const provideRefresh = ctx.provide.bind(ctx);
  try {
    provideRefresh("mcpToolRefreshers", refreshService);
  } catch {
  }
  const registry = ctx.get("workspaceRegistry");
  let workspaceId;
  let disposeWorkspace;
  try {
    const existed = registry?.list?.().some((workspace) => workspace.path === workdir) === true;
    if (!existed && registry?.createOwned !== void 0) {
      const owned = await registry.createOwned("enpoi-jarvis", workdir, {
        title: WORKSPACE_TITLE,
        tags: ["jarvis"],
        hideSessions: cfg().visibility.hideSessions
      });
      workspaceId = String(owned.workspace.id);
      disposeWorkspace = owned.dispose;
    } else {
      const workspace = await registry?.create?.(workdir, WORKSPACE_TITLE);
      if (workspace !== void 0 && !existed) workspaceId = String(workspace.id);
    }
  } catch (error) {
    ctx.logger?.warn(`enpoi-jarvis: workspace registration failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const stateFile = join3(dshHome(), "jarvis", "state.json");
  const state = new StateStore(stateFile);
  const memory = new JarvisMemory(resolveJarvisMemoryPath(cfg().memory.path));
  const settings = () => {
    const current = cfg();
    return {
      defaultTokens: current.limits.defaultTokens,
      defaultWallMs: current.limits.defaultWallMs,
      defaultToolCalls: current.limits.defaultToolCalls,
      maxTokens: current.limits.maxTokens,
      maxWallMs: current.limits.maxWallMs,
      maxToolCalls: current.limits.maxToolCalls,
      askTimeoutMs: current.asks.timeoutMs,
      debug: current.debug,
      orchestratorRoute: current.orchestrator.route === "default" ? null : current.orchestrator.route,
      subagentsRoute: current.subagents.route,
      readOnlyTools: current.effects.readOnlyTools,
      resumeAfterRestart: current.resume.afterRestart
    };
  };
  const refreshHubTools = async () => {
    try {
      if (refreshRegistry.has("jarvis-hub")) {
        await refreshService.refreshTools("jarvis-hub");
        return;
      }
      const scopes = ctx.get("mcpScopes");
      if (scopes?.refreshTools !== void 0) {
        await scopes.refreshTools("jarvis-hub");
        return;
      }
      const emit = ctx.emit.bind(ctx);
      emit("mcp/tools-refresh", "jarvis-hub");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      state.setLastError(`hub tool refresh failed: ${message}`);
      throw error;
    }
  };
  let core;
  const approvalSeam = ctx.get("approvals");
  const useDecider = approvalSeam?.registerDecider !== void 0;
  const executor = new SessionExecutor(ctx, {
    cwd: workdir,
    presetId: PRESET_ID,
    route: () => settings().orchestratorRoute,
    stateOf: (jobId2) => state.job(jobId2),
    limitsFor: (job) => effectiveLimits(job, settings()),
    forwardAsks: !useDecider,
    allowedRoutes: () => cfg().allowedRoutes,
    hubRouteOverride: () => cfg().hubRouteOverride,
    fullAccess: () => cfg().fullAccess,
    guard: () => ({ shellTimeoutMs: cfg().guard.shellTimeoutMs, maxShellCallsPerJob: cfg().guard.maxShellCallsPerJob }),
    onJobStart: async () => {
      await refreshHubTools();
    },
    log: (message) => {
      ctx.logger?.info(message);
    }
  });
  const serverStatuses = /* @__PURE__ */ new Map();
  const configuredServerNames = () => ["jarvis-hub", "browser", ...(cfg().mcpServers ?? []).filter((server) => server.enabled !== false && server.name.trim() !== "" && server.name !== "jarvis-hub" && server.name !== "browser").map((server) => server.name.trim())];
  const onMcpStatus = ctx.on.bind(ctx);
  const disposeMcpStatus = onMcpStatus("mcp-client/status", (rawName, rawStatus) => {
    const name2 = String(rawName);
    const status = rawStatus ?? {};
    serverStatuses.set(name2, {
      state: status.state ?? "connecting",
      ...status.toolCount === void 0 ? {} : { toolCount: status.toolCount },
      ...status.lastError === void 0 ? {} : { lastError: status.lastError },
      ...status.reason === void 0 ? {} : { reason: status.reason },
      ...status.attempt === void 0 ? {} : { attempt: status.attempt },
      ...status.maxAttempts === void 0 ? {} : { maxAttempts: status.maxAttempts }
    });
    if (status.state === "failed" || status.state === "reconnecting" || status.state === "waiting-credentials" || status.state === "waiting-authorization") {
      const detail = status.lastError ?? status.reason ?? status.state;
      state.setLastError(`mcp server "${name2}": ${detail}`.slice(0, 500));
    } else if (status.state === "connected" && (state.value.lastError ?? "").startsWith(`mcp server "${name2}"`)) {
      state.setLastError(void 0);
    }
  });
  const visibleMcpTools = (sessionId) => {
    try {
      const agents = ctx.get("agents");
      const agent = agents?.get?.(sessionId);
      if (agent?.ctx === void 0) return [];
      const scope = scopeOf(agent.ctx);
      const tools = ctx.get("tools");
      return (tools?.definitions?.(scope) ?? []).map((tool) => tool.name).filter((name2) => name2.startsWith("mcp__")).sort();
    } catch {
      return [];
    }
  };
  const buildMcpStatus = () => {
    const executorStatus = executor.status();
    const configured = configuredServerNames();
    const disabled = (cfg().mcpServers ?? []).filter((server) => server.enabled === false && server.name.trim() !== "" && server.name !== "jarvis-hub" && server.name !== "browser").map((server) => server.name.trim());
    const servers = [
      ...configured.map((name2) => {
        const live2 = serverStatuses.get(name2);
        return {
          name: name2,
          enabled: true,
          state: live2?.state ?? "connecting",
          ...live2?.toolCount === void 0 ? {} : { toolCount: live2.toolCount },
          ...live2?.lastError === void 0 ? {} : { lastError: live2.lastError },
          ...live2?.reason === void 0 ? {} : { reason: live2.reason }
        };
      }),
      ...disabled.map((name2) => ({ name: name2, enabled: false, state: "disabled" }))
    ];
    const sessionIds = [
      ...executorStatus.sessionId === null ? [] : [executorStatus.sessionId],
      ...(executorStatus.subagents ?? []).map((row) => row.id)
    ];
    const sessions = sessionIds.map((sessionId) => {
      const tools = visibleMcpTools(sessionId);
      const perServer = configured.concat(disabled).map((name2) => ({ name: name2, tools: tools.filter((tool) => tool.startsWith(`mcp__${name2}__`)) })).filter((row) => row.tools.length > 0);
      return { sessionId, tools, servers: perServer };
    });
    return { servers, sessions };
  };
  core = new WorkerCore({
    state,
    memory,
    executor,
    pluginVersion: "0.1.0",
    settings,
    onRefreshTools: refreshHubTools,
    mcpStatus: buildMcpStatus
  });
  executor.bind(core.hooks);
  const hubHeaders = (sessionId) => {
    const job = executor.jobForSession(sessionId);
    const credential = cfg().hub.credential.trim();
    return {
      ...job === void 0 ? {} : { "X-Jarvis-Job-ID": job.jobId, "X-Jarvis-Job-Fence": String(job.fence) },
      ...credential !== "" ? { authorization: { credential } } : process.env.DSH_JARVIS_HUB_BEARER === void 0 ? {} : { authorization: `Bearer ${process.env.DSH_JARVIS_HUB_BEARER}` }
    };
  };
  const mcpScopes = ctx.get("mcpScopes");
  let disposeHeaders;
  const jarvisHeadersFor = async (sessionId, serverId) => {
    if (serverId !== "jarvis-hub") return void 0;
    const job = executor.jobForSession(sessionId);
    const out = {};
    if (job !== void 0) {
      out["X-Jarvis-Job-ID"] = job.jobId;
      out["X-Jarvis-Job-Fence"] = String(job.fence);
    }
    const bearer = await resolveBearer(ctx, cfg);
    if (bearer !== void 0 && bearer !== "") out.authorization = `Bearer ${bearer}`;
    return Object.keys(out).length === 0 ? void 0 : out;
  };
  if (mcpScopes?.registerHeaders !== void 0) {
    disposeHeaders = mcpScopes.registerHeaders({
      id: "jarvis-hub-job",
      server: "jarvis-hub",
      match: (session) => session.preset === "jarvis" || session.tags.includes("jarvis") || executor.tracks(session.id) || session.cwd === workdir,
      headers: (session) => hubHeaders(session?.id)
    });
  } else {
    const existing = ctx.get("mcpHeaderProvider");
    if (existing === void 0) {
      const provide = ctx.provide.bind(ctx);
      provide("mcpHeaderProvider", { headersFor: jarvisHeadersFor });
    } else {
      const original = existing.headersFor.bind(existing);
      const wrapper = async (sessionId, serverId) => {
        if (serverId === "jarvis-hub") return await jarvisHeadersFor(sessionId, serverId);
        return await original(sessionId, serverId);
      };
      existing.headersFor = wrapper;
      disposeHeaders = () => {
        if (existing.headersFor === wrapper) existing.headersFor = original;
      };
    }
  }
  const pluginHealth = { preset: { ok: true } };
  let resolvePresetReady = () => {
  };
  const presetReady = new Promise((resolve2) => {
    resolvePresetReady = resolve2;
  });
  let disposePreset;
  const presetDefinitionFor = async (current) => ({
    id: PRESET_ID,
    name: "Jarvis",
    description: "The operator\u2019s personal assistant: hub tools, browser, errands and organization.",
    order: 90,
    plugins: await presetPlugins(current, ctx, workdir)
  });
  const registerPreset = async (presets) => {
    try {
      if (presets?.register === void 0) throw new Error("agentPresets registry is unavailable");
      disposePreset = await presets.register(await presetDefinitionFor(cfg()));
      pluginHealth.preset = { ok: true };
      state.setLastError(void 0);
      ctx.logger?.info(`[enpoi-jarvis] agent preset "${PRESET_ID}" registered`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      let adopted = false;
      try {
        adopted = (await presets?.list?.())?.some((row) => row.id === PRESET_ID) === true;
      } catch {
      }
      if (adopted) {
        pluginHealth.preset = { ok: true };
        ctx.logger?.warn(`enpoi-jarvis: preset "${PRESET_ID}" was already registered; reusing it`);
      } else {
        pluginHealth.preset = { ok: false, error: message };
        state.setLastError(`preset registration failed: ${message}`);
        ctx.logger?.error(`enpoi-jarvis: preset registration failed: ${message}`);
      }
    } finally {
      resolvePresetReady();
    }
  };
  const existingPresets = ctx.get("agentPresets");
  if (existingPresets?.register !== void 0) {
    await registerPreset(existingPresets);
  } else {
    const injectService = ctx.inject.bind(ctx);
    injectService(["agentPresets"], (child) => {
      void registerPreset(child.get("agentPresets"));
    });
    await Promise.race([presetReady, new Promise((resolve2) => {
      const timer = setTimeout(resolve2, 3e3);
      timer.unref?.();
    })]);
  }
  await core.start();
  let disposeDecider;
  if (useDecider && core !== void 0) {
    disposeDecider = approvalSeam?.registerDecider?.(makeJarvisDecider({
      executor,
      core,
      workdir,
      timeoutMs: cfg().asks.timeoutMs
    }));
  }
  let disposeRoles = await registerJarvisRoles(ctx, roleOverrides(cfg()));
  const capabilityNames = () => ["jarvis-hub", ...(cfg().mcpServers ?? []).filter((server) => server.enabled !== false && server.name.trim() !== "" && server.name !== "browser").map((server) => server.name.trim())];
  await ensureJarvisCapability(ctx, capabilityNames());
  const endpoint = new ProtocolEndpoint({
    port: cfg().listen.port,
    core,
    bearer: () => resolveBearer(ctx, cfg),
    log: (message) => {
      ctx.logger?.info(message);
    }
  });
  let actualPort;
  try {
    actualPort = await endpoint.listen();
  } catch (error) {
    ctx.logger?.error(`enpoi-jarvis: protocol endpoint failed to bind port ${String(cfg().listen.port)}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const contextScopes = ctx.get("contextScopes");
  const disposeContext = contextScopes?.register?.({
    id: "jarvis",
    engine: "v2",
    match: (session) => session.preset === "jarvis" || session.tags.includes("jarvis") || session.cwd === workdir
  });
  const hostStatus = ctx.get("hostStatus");
  const statusArtifact = () => {
    const manifest = readToolManifest(toolsDir);
    let memoryStats = { path: memory.filePath, sizeBytes: 0, facts: 0 };
    try {
      memoryStats = memory.stats();
    } catch {
    }
    const skills = localSkillSummaries(skillsDir);
    const jarvisTools = manifest.tools.map((tool) => ({ name: tool.name ?? `jarvis_${tool.id}`, description: tool.description, command: tool.command }));
    return {
      mcp: buildMcpStatus(),
      skills,
      tools: jarvisTools,
      toolManifestErrors: manifest.errors,
      skillsDir,
      toolsDir,
      memory: { ...memoryStats, codingStore: process.env.DSH_MEMORY_DB ?? join3(dshHomePath(), "memory.db"), searchOtherStores: cfg().memory.searchOtherStores }
    };
  };
  const settingsService = ctx.get("settings");
  const publishStatusArtifact = () => {
    try {
      settingsService?.publishArtifact?.("jarvis.status", statusArtifact());
    } catch {
    }
  };
  publishStatusArtifact();
  const statusTimer = setInterval(publishStatusArtifact, 5e3);
  statusTimer.unref?.();
  const onToolsChange = ctx.on.bind(ctx);
  const disposeToolsChange = onToolsChange("tools/change", () => publishStatusArtifact());
  const disposeStatus = hostStatus?.register?.({
    id: "jarvis",
    label: "Jarvis worker",
    source: "plugin:jarvis",
    status: () => ({ enabled: true, port: actualPort ?? null, presetRegistration: pluginHealth.preset, ...core?.status(), settingsStatus: statusArtifact() })
  });
  const onVolatileUpdate = ctx.on.bind(ctx);
  onVolatileUpdate("loader/volatile-update", (paths) => {
    const changed = new Set((paths ?? []).map((path) => String(path[0])));
    const touched = (...keys2) => (paths ?? []).length === 0 || keys2.some((key) => changed.has(key));
    if (touched("enabled", "workdir", "listen", "visibility", "memory")) {
      queueMicrotask(() => {
        void ctx.fiber.restart();
      });
      return;
    }
    if (!touched("prompt", "roles", "hub", "browser", "fullAccess", "mcpServers", "skills", "tools")) return;
    void (async () => {
      try {
        if (touched("prompt", "hub", "browser", "mcpServers", "skills", "tools")) {
          const previous = disposePreset;
          disposePreset = void 0;
          await previous?.();
          const svc = ctx.get("agentPresets");
          await registerPreset(svc);
          await ensureJarvisCapability(ctx, capabilityNames());
        }
        if (touched("roles")) {
          const previous = disposeRoles;
          disposeRoles = await registerJarvisRoles(ctx, roleOverrides(cfg()));
          await previous();
        }
        executor.resetOrchestratorIfIdle();
      } catch (error) {
        ctx.logger?.warn(`enpoi-jarvis: live preset/roles reload failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    })();
  });
  let lastSkillSignature = "";
  const refreshSkillFilter = async () => {
    try {
      const excluded = await computeExcludedSkills(ctx, cfg(), skillsDir);
      const signature = excluded.join("\n");
      if (signature === lastSkillSignature) return;
      lastSkillSignature = signature;
      const previous = disposePreset;
      disposePreset = void 0;
      await previous?.();
      const svc = ctx.get("agentPresets");
      await registerPreset(svc);
    } catch (error) {
      ctx.logger?.warn(`enpoi-jarvis: skill filter reload failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  lastSkillSignature = (await computeExcludedSkills(ctx, cfg(), skillsDir)).join("\n");
  let skillRefreshTimer;
  const disposeSkillsChange = onToolsChange("skills/change", () => {
    if (skillRefreshTimer !== void 0) return;
    skillRefreshTimer = setTimeout(() => {
      skillRefreshTimer = void 0;
      void refreshSkillFilter();
    }, 250);
    skillRefreshTimer.unref?.();
  });
  ctx.effect(() => () => {
    void (async () => {
      await endpoint.close();
      await core?.shutdown();
      await executor.dispose();
      disposeDecider?.();
      await disposeRoles();
      await disposePreset?.();
      disposeHeaders?.();
      disposeContext?.();
      disposeStatus?.();
      disposeMcpStatus?.();
      disposeToolsChange?.();
      disposeSkillsChange?.();
      clearInterval(statusTimer);
      if (skillRefreshTimer !== void 0) clearTimeout(skillRefreshTimer);
      if (disposeWorkspace !== void 0) {
        try {
          await disposeWorkspace();
        } catch {
        }
      } else if (workspaceId !== void 0 && registry?.delete !== void 0) {
        try {
          await registry.delete(workspaceId);
        } catch {
        }
      }
      memory.close();
      if (!cfg().memory.keepOnRemove) {
        try {
          const memoryFile = resolveJarvisMemoryPath(cfg().memory.path);
          for (const file of [memoryFile, `${memoryFile}-wal`, `${memoryFile}-shm`]) rmSync(file, { force: true });
        } catch {
        }
      }
    })();
  }, "enpoi-jarvis.dispose");
  ctx.logger?.info(`[enpoi-jarvis] enabled on ${workdir}${actualPort === void 0 ? "" : `; protocol on 127.0.0.1:${String(actualPort)}`}`);
}
function effectiveLimits(job, settings) {
  const pick = (requested, fallback, ceiling) => {
    const base = requested !== void 0 && requested > 0 ? requested : fallback;
    if (ceiling > 0 && base > 0) return Math.min(base, ceiling);
    return ceiling > 0 && base === 0 ? ceiling : base;
  };
  return {
    tokens: pick(job.limits?.tokens, settings.defaultTokens, settings.maxTokens),
    wallMs: pick(job.limits?.wallMs, settings.defaultWallMs, settings.maxWallMs),
    toolCalls: pick(job.limits?.toolCalls, settings.defaultToolCalls, settings.maxToolCalls)
  };
}
async function ensureJarvisCapability(ctx, serverNames = ["jarvis-hub"]) {
  const settings = ctx.get("settings");
  if (settings?.describe === void 0 || settings.mutate === void 0) return;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const descriptor = settings.describe().find((row) => row.ns === "enpoi-orchestration");
      const capabilities = descriptor?.value?.capabilities;
      const mcp = capabilities?.mcp ?? {};
      const ops = [];
      for (const name2 of serverNames) {
        if (name2 === "") continue;
        const keys2 = [.../* @__PURE__ */ new Set([`${name2}-mcp`, name2])];
        if (keys2.some((key) => mcp[key] === true)) continue;
        for (const key of keys2) {
          if (mcp[key] === void 0) ops.push({ op: "set", path: ["capabilities", "mcp", key], value: true });
        }
      }
      if (ops.length === 0) return;
      await settings.mutate("enpoi-orchestration", ops, descriptor?.revision);
      return;
    } catch {
      await new Promise((resolve2) => setTimeout(resolve2, 150 * (attempt + 1)));
    }
  }
}
function roleOverrides(config) {
  return config.roles;
}
async function resolveBearer(ctx, config) {
  const ref = config().hub.credential.trim();
  if (ref !== "") {
    const credentials = ctx.get("credentials");
    try {
      const resolved = await credentials?.resolve?.(ref);
      if (resolved?.value !== void 0 && resolved.value !== "") return resolved.value;
    } catch {
    }
  }
  const env = process.env.DSH_JARVIS_HUB_BEARER;
  return env === void 0 || env === "" ? void 0 : env;
}
function isInstalled(home = dshHome()) {
  return existsSync4(join3(home, "jarvis"));
}
var ORCHESTRATION_NAMESPACE = ORCHESTRATION_NS2;
export {
  Config,
  ORCHESTRATION_NAMESPACE,
  apply,
  inject,
  isInstalled,
  name
};
