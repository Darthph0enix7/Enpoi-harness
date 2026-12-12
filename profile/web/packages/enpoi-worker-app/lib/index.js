// src/index.ts
import { Command } from "commander";
import { Context } from "@deepseek-ai/cordis";
import { parseCmdline } from "@deepseek-ai/dsh-cmdline";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
var name = "worker-startup";
var inject = ["cmdlineArgs"];
var WORKER_STARTUP_SERVICE = "workerStartup";
function integerFlag(program, value, name2, min, max, fallback) {
  if (value === void 0) return fallback;
  if (!/^\d+$/u.test(value)) program.error(`error: ${name2} must be a non-negative integer, got ${JSON.stringify(value)}`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    program.error(`error: ${name2} must be between ${String(min)} and ${String(max)}, got ${JSON.stringify(value)}`);
  }
  return parsed;
}
function workerCommand() {
  return new Command().name("dsh --profile worker").description("Run the headless Enpoi worker: the operator Web composition without a UI, serving only the authenticated peer API on loopback.").helpOption("-h, --help", "show this help").option("--peer-port <port>", "loopback peer port; pass 0 to let the OS pick a free one", "0").option("--peer-max-followers <count>", "concurrent peer.follow streams (default 4)").option("--peer-follow-budget-ms <ms>", "maximum lifetime of one peer.follow stream (default 180000)").addHelpText("after", `
Examples:
  dsh --profile worker --peer-port 3091
  dsh --profile worker --peer-port 0 --peer-follow-budget-ms 600000

The profile must be seeded from the operator's Web profile; run
  node profile/web/scripts/seed-worker-profile.mjs --home <worker-home>
and launch with DSH_HOME=<worker-home>.
`);
}
function apply(ctx) {
  const program = workerCommand();
  program.action(() => {
    const options = program.opts();
    const home = resolveDshHome();
    const declaredHome = process.env.DSH_WORKER_HOME;
    if (declaredHome !== void 0 && declaredHome !== "" && declaredHome !== home) {
      program.error(`error: DSH_WORKER_HOME (${declaredHome}) must equal the active DSH_HOME (${home})`);
    }
    const sourceHome = process.env.DSH_WORKER_SOURCE_HOME;
    if (sourceHome !== void 0 && sourceHome !== "" && sourceHome === home) {
      program.error("error: DSH_WORKER_SOURCE_HOME must differ from the worker DSH_HOME");
    }
    const port = integerFlag(program, options.peerPort, "--peer-port", 0, 65535, 0);
    const maxFollowers = integerFlag(program, options.peerMaxFollowers, "--peer-max-followers", 1, 64, 4);
    const followBudgetMs = integerFlag(program, options.peerFollowBudgetMs, "--peer-follow-budget-ms", 1e3, 864e5, 18e4);
    ctx.provide(WORKER_STARTUP_SERVICE, { port, maxFollowers, followBudgetMs });
  });
  const park = (signal) => new Promise((_resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    signal?.addEventListener("abort", () => {
      reject(signal.reason);
    }, { once: true });
  });
  ctx.on("approval/request", (request) => park(request.signal));
  ctx.on("user-questions/request", (request) => park(request.signal));
  ctx.on("approval/request", (request, next) => {
    const grants = ctx.get("peerJobGrants");
    if (grants?.isGranted?.(request.agent.session.id, request.toolName) === true) {
      return Promise.resolve("allowed-once");
    }
    return next();
  }, { prepend: true });
  const sessionHandlers = () => {
    const registry = globalThis[Symbol.for("dsh.enpoi.peerSessionContext")];
    const root = ctx[Context.root] ?? ctx;
    return registry?.get(root);
  };
  const dispatchSessionContext = async (agent, fields, record) => {
    const preset = typeof agent.session.header.agentPreset === "string" ? agent.session.header.agentPreset : "orchestrator";
    const handler = sessionHandlers()?.get(preset);
    if (handler === void 0) throw new Error(`no session-context control is mounted for preset ${JSON.stringify(preset)}`);
    await handler(agent, fields, record);
  };
  ctx.provide("peerSessionContext", {
    apply: async (agent, fields) => {
      if (fields.systemAppend === void 0 && fields.persona === void 0) return;
      await dispatchSessionContext(agent, fields, true);
    }
  });
  const labelOf = (agent) => {
    const header = agent.session.header;
    const depth = typeof header?.delegationDepth === "number" && Number.isSafeInteger(header.delegationDepth) ? header.delegationDepth : void 0;
    let label;
    for (const event of agent.session.ownEvents?.() ?? []) {
      if (event.type !== "subagent/descriptor") continue;
      if (typeof event.data?.label === "string" && event.data.label.trim() !== "") label = event.data.label.trim();
      break;
    }
    return { ...label === void 0 ? {} : { label }, ...depth === void 0 ? {} : { depth } };
  };
  const findLiveRoot = (agent) => {
    const agents = ctx.get("agents");
    if (agents?.get === void 0) return void 0;
    let current = agent;
    const seen = /* @__PURE__ */ new Set();
    while (current !== void 0) {
      const id = current.session.id;
      if (seen.has(id)) return void 0;
      seen.add(id);
      const parentId = current.session.header.parentSession;
      if (typeof parentId !== "string" || parentId === "") return current;
      const parent = agents.get(parentId);
      if (parent === void 0) return void 0;
      current = parent;
    }
    return void 0;
  };
  ctx.provide("userQuestionForwarder", {
    ask: async (request) => {
      const root = findLiveRoot(request.agent);
      if (root === void 0 || root.id === request.agent.id) {
        throw new Error("no live root agent is available for the child question");
      }
      const userQuestions = ctx.get("userQuestions");
      if (userQuestions?.ask === void 0) throw new Error("the user-questions service is not composed");
      return await userQuestions.ask({
        questions: request.questions,
        agent: root,
        ...request.signal === void 0 ? {} : { signal: request.signal },
        origin: {
          childSessionId: request.origin?.childSessionId ?? request.agent.session.id,
          ...labelOf(request.agent),
          ...request.sourceCallId === void 0 ? {} : { callId: request.sourceCallId }
        }
      });
    }
  });
  ctx.on("agent/created", ({ agent }) => {
    const events = agent.session.ownEvents?.() ?? [];
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type !== "peer/session-context") continue;
      const systemAppend = typeof event.data?.systemAppend === "string" ? event.data.systemAppend : void 0;
      const persona = typeof event.data?.persona === "string" ? event.data.persona : void 0;
      if (systemAppend !== void 0 || persona !== void 0) {
        const fields = {};
        if (systemAppend !== void 0) fields.systemAppend = systemAppend;
        if (persona !== void 0) fields.persona = persona;
        void dispatchSessionContext(agent, fields, false).catch((error) => {
          ctx.logger?.warn(`peer session context reapply failed: ${String(error)}`);
        });
      }
      return;
    }
    return void 0;
  });
  ctx.provide("toolGroupControl", {
    apply: async (agent, selection) => {
      const registry = globalThis[Symbol.for("dsh.enpoi.toolGroupControl")];
      const root = ctx[Context.root] ?? ctx;
      const preset = typeof agent.session.header.agentPreset === "string" ? agent.session.header.agentPreset : "orchestrator";
      const handler = registry?.get(root)?.get(preset);
      if (handler === void 0) throw new Error(`no tool-group control is mounted for preset ${JSON.stringify(preset)}`);
      return handler(agent, selection);
    }
  });
  parseCmdline(ctx, program);
}
export {
  WORKER_STARTUP_SERVICE,
  apply,
  inject,
  name
};
