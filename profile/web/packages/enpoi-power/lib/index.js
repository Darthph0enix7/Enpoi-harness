// src/index.ts
import Schema from "@deepseek-ai/schemastery";
var name = "enpoi-power";
var inject = [];
function live(schema) {
  return schema.volatile?.() ?? schema;
}
var Config = Schema.object({
  idleSleep: Schema.object({
    enabled: live(Schema.boolean().default(true).description("Enter light sleep after the idle window.")),
    idleMinutes: live(Schema.number().min(1).max(10080).default(10).description("Idle minutes before light sleep."))
  }).description("In-process light sleep policy."),
  deepSleep: live(Schema.boolean().default(false).description("Reserved: exit the process and rely on socket activation (off)."))
});
var DEFAULT_IDLE_CHECK_MS = 3e4;
function field(value) {
  return typeof value?.get === "function" ? value.get() : value;
}
async function trimHeap() {
  const exposed = globalThis.gc;
  if (typeof exposed === "function") {
    try {
      exposed();
      return;
    } catch {
    }
  }
  try {
    const [v8, vm] = await Promise.all([import("node:v8"), import("node:vm")]);
    v8.setFlagsFromString("--expose_gc");
    try {
      const collect = vm.runInNewContext("gc");
      collect();
    } finally {
      v8.setFlagsFromString("--no-expose_gc");
    }
  } catch {
  }
}
function apply(ctx, config) {
  let state = "awake";
  let lastActivity = Date.now();
  let timer;
  let disposed = false;
  let sleepCount = 0;
  let wakeCount = 0;
  let lastWakeReason;
  let lastSleepAt;
  let lastWakeAt;
  let activeTurns = 0;
  let evaluating = false;
  const visibleSockets = /* @__PURE__ */ new Set();
  const blockers = /* @__PURE__ */ new Map();
  const parkedUntil = /* @__PURE__ */ new Map();
  const parkedSessions = /* @__PURE__ */ new Set();
  const emit = ctx.emit.bind(ctx);
  const on = ctx.on.bind(ctx);
  const enabled = () => field(config.idleSleep?.enabled) !== false;
  const idleMinutes = () => {
    const minutes = Number(field(config.idleSleep?.idleMinutes));
    return Number.isFinite(minutes) && minutes >= 1 ? Math.min(minutes, 10080) : 10;
  };
  const idleMs = () => idleMinutes() * 6e4;
  const schedule = (delayMs) => {
    if (timer !== void 0) {
      clearTimeout(timer);
      timer = void 0;
    }
    if (disposed || state !== "awake" || !enabled()) return;
    const remaining = delayMs ?? Math.max(0, lastActivity + idleMs() - Date.now());
    timer = setTimeout(() => {
      timer = void 0;
      void evaluate();
    }, Math.max(10, Math.min(remaining, 2147483647)));
    timer.unref?.();
  };
  const retry = () => {
    if (disposed || state !== "awake") return;
    timer = setTimeout(() => {
      timer = void 0;
      void evaluate();
    }, DEFAULT_IDLE_CHECK_MS);
    timer.unref?.();
  };
  const enterSleep = () => {
    if (disposed || state === "sleeping") return;
    state = "sleeping";
    sleepCount += 1;
    lastSleepAt = Date.now();
    if (timer !== void 0) {
      clearTimeout(timer);
      timer = void 0;
    }
    emit("power/sleep");
    const embedder = ctx.get("embedder");
    try {
      embedder?.unload?.();
    } catch {
    }
    process.stderr.write(`[enpoi-power] light sleep after ${String(idleMinutes())}m idle (clients=${String(visibleSockets.size)}, turns=${String(activeTurns)})
`);
    void trimHeap();
  };
  const wake = (reason = "explicit") => {
    if (disposed || state !== "sleeping") return;
    state = "awake";
    wakeCount += 1;
    lastWakeReason = reason;
    lastWakeAt = Date.now();
    lastActivity = Date.now();
    emit("power/wake");
    process.stderr.write(`[enpoi-power] awake (${reason}) after ${String(Date.now() - (lastSleepAt ?? Date.now()))}ms sleep
`);
    schedule();
  };
  const touch = (source = "activity") => {
    if (disposed) return;
    lastActivity = Date.now();
    if (state === "sleeping") wake(source);
    else schedule();
  };
  const noteActivity = (source = "activity") => {
    if (disposed) return;
    touch(source);
    emit("power/activity", source);
  };
  const blocked = async () => {
    if (activeTurns > 0 || visibleSockets.size > 0) return true;
    const jobs = ctx.get("jobs");
    try {
      if (jobs?.list?.().some((job) => job.status === "running" || job.status === "stopping")) return true;
    } catch {
    }
    for (const resetAt of parkedUntil.values()) {
      if (Number.isFinite(resetAt) && resetAt <= Date.now() + idleMs()) return true;
    }
    const scheduleService = ctx.get("schedule");
    try {
      const listed = await scheduleService?.list?.({ active: true, limit: 500 });
      const horizon = Date.now() + idleMs();
      if (listed?.items?.some((task) => {
        const at = typeof task.scheduledAt === "string" ? Date.parse(task.scheduledAt) : Number.NaN;
        return Number.isFinite(at) && at <= horizon;
      }) === true) return true;
    } catch {
    }
    for (const blocker of blockers.values()) {
      try {
        if (await blocker()) return true;
      } catch {
      }
    }
    return false;
  };
  const evaluate = async () => {
    if (disposed || state !== "awake" || evaluating) return false;
    if (!enabled()) return false;
    if (Date.now() - lastActivity < idleMs()) {
      schedule();
      return false;
    }
    evaluating = true;
    try {
      if (await blocked()) {
        retry();
        return false;
      }
      if (disposed || state !== "awake" || Date.now() - lastActivity < idleMs()) {
        schedule();
        return false;
      }
      if (await blocked()) {
        retry();
        return false;
      }
      enterSleep();
      return true;
    } finally {
      evaluating = false;
    }
  };
  const service = {
    get state() {
      return state;
    },
    status: () => ({
      state,
      enabled: enabled(),
      idleMinutes: idleMinutes(),
      idleForMs: Math.max(0, Date.now() - lastActivity),
      visibleClients: visibleSockets.size,
      activeTurns,
      sleepCount,
      wakeCount,
      lastWakeReason,
      lastSleepAt,
      lastWakeAt,
      deepSleep: field(config.deepSleep) === true
    }),
    noteActivity,
    wake,
    sleepIfIdle: evaluate,
    registerBlocker: (id, blocker) => {
      blockers.set(id, blocker);
      return () => {
        if (blockers.get(id) === blocker) blockers.delete(id);
      };
    }
  };
  ctx.provide("power", service);
  const trackSocket = (socket) => {
    if (typeof socket !== "object" || socket === null) return;
    if (visibleSockets.has(socket)) return;
    visibleSockets.add(socket);
    const onClose = () => {
      visibleSockets.delete(socket);
    };
    try {
      const target = socket;
      target.once?.("close", onClose);
    } catch {
    }
  };
  const offRequest = on("webserver/request", (...args) => {
    const next = args[2];
    noteActivity("http");
    return typeof next === "function" ? next() : void 0;
  }, { global: true, prepend: true });
  const offUpgrade = on("webserver/upgrade", (...args) => {
    const next = args[4];
    trackSocket(args[1]);
    noteActivity("ws");
    return typeof next === "function" ? next() : void 0;
  }, { global: true, prepend: true });
  const offActivity = on("power/activity", (...args) => {
    touch(typeof args[0] === "string" ? args[0] : "activity");
  }, { global: true });
  const offEvents = on("session/event", (...args) => {
    const session = args[0];
    const key = typeof session?.id === "string" ? session.id : "";
    const event = args[1];
    if (event?.type === "turn/start") {
      activeTurns += 1;
      noteActivity("turn");
    } else if (event?.type === "turn/end") {
      if (key !== "" && parkedSessions.delete(key)) {
        parkedUntil.delete(key);
        activeTurns = Math.max(0, activeTurns - 1);
      } else {
        activeTurns = Math.max(0, activeTurns - 1);
      }
      noteActivity("turn");
    } else if (event?.type === "quota/parked") {
      const resetAt = typeof event.data?.["resetAt"] === "number" ? event.data.resetAt : Number.NaN;
      if (key !== "") {
        parkedUntil.set(key, resetAt);
        if (!parkedSessions.has(key)) {
          parkedSessions.add(key);
          activeTurns = Math.max(0, activeTurns - 1);
        }
      }
      schedule();
    } else if (event?.type === "quota/resumed") {
      if (key !== "") {
        parkedUntil.delete(key);
        if (parkedSessions.delete(key)) activeTurns += 1;
      }
      if (state === "sleeping") wake("quota-resumed");
      else schedule();
    } else if (event?.type === "user/message") {
      noteActivity("message");
    }
  }, { global: true });
  schedule();
  ctx.effect(() => () => {
    disposed = true;
    if (timer !== void 0) {
      clearTimeout(timer);
      timer = void 0;
    }
    visibleSockets.clear();
    offRequest();
    offUpgrade();
    offActivity();
    offEvents();
  }, "enpoi-power: timers and listeners");
}
export {
  Config,
  apply,
  inject,
  name
};
