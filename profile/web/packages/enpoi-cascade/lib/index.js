// src/index.ts
import { join } from "node:path";
import { homedir } from "node:os";
import { appendFileSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
var name = "enpoi-cascade";
var LOG_MAX_BYTES = 2 * 1024 * 1024;
function diag(line) {
  try {
    const home = process.env.DSH_HOME ?? homedir();
    const dir = home.endsWith(".dsh") ? home : join(home, ".dsh");
    const file = join(dir, "logs", "enpoi-cascade.log");
    mkdirSync(join(dir, "logs"), { recursive: true });
    const text = `${(/* @__PURE__ */ new Date()).toISOString()} ${line}
`;
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
    }
    if (size > 0 && size + Buffer.byteLength(text, "utf8") > LOG_MAX_BYTES) {
      try {
        unlinkSync(`${file}.1`);
      } catch {
      }
      try {
        renameSync(file, `${file}.1`);
      } catch {
      }
    }
    appendFileSync(file, text);
  } catch {
  }
}
function revertSpan(entries, sessionId, fromSeq) {
  const selected = /* @__PURE__ */ new Set();
  for (const entry of entries) {
    if (entry.kind === "child" && entry.parentId === sessionId && entry.seq > fromSeq) {
      selected.add(entry.id);
    }
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const entry of entries) {
      if (entry.kind !== "child" || selected.has(entry.id)) continue;
      if (selected.has(entry.parentId)) {
        selected.add(entry.id);
        grew = true;
      }
    }
  }
  return entries.filter((entry) => entry.kind === "child" && selected.has(entry.id));
}
async function interruptDescendants(ctx, agent, scope) {
  const subagents = ctx.get("subagents");
  const sessionId = agent.id;
  if (subagents === void 0 || ctx.get("agents")?.get(sessionId) !== agent) return;
  let entries;
  try {
    entries = await subagents.listDescendants(sessionId);
  } catch (error) {
    diag(`descendant enumeration failed for ${sessionId}: ${String(error)}`);
    return;
  }
  const targets = scope.kind === "all" ? entries : revertSpan(entries, sessionId, scope.fromSeq);
  let interrupted = 0;
  for (const entry of targets) {
    if (entry.kind !== "child" || entry.mode !== "continuable") continue;
    try {
      subagents.interrupt(entry.id, { kind: "ancestor", agent });
      interrupted += 1;
    } catch (error) {
      diag(`interrupt of ${entry.id} refused: ${String(error)}`);
    }
  }
  diag(
    `user stop (${scope.kind}) for ${sessionId} \u2014 interrupted ${interrupted} continuable descendant(s) of ${entries.length} enumerated`
  );
}
function apply(ctx) {
  const pending = /* @__PURE__ */ new Set();
  function deferInterrupt(agent, scope) {
    if (scope.kind === "all") {
      if (pending.has(scope.window)) return;
      pending.add(scope.window);
    }
    setTimeout(() => {
      diag(`user stop detected for session ${agent.id} \u2014 interrupting continuable descendants (${scope.kind})`);
      void interruptDescendants(ctx, agent, scope).catch((error) => {
        ctx.logger.warn(`[enpoi-cascade] descendant interrupt failed: ${String(error)}`);
      }).finally(() => {
        if (scope.kind === "all") pending.delete(scope.window);
      });
    }, 0);
  }
  ctx.on("subagent/stop-all", (agent, window) => {
    deferInterrupt(agent, { kind: "all", window });
  });
  ctx.on("session/event", (session, event) => {
    if (event.type !== "turn/end") return;
    const reason = event.data.reason;
    if (reason.kind !== "aborted") return;
    const cancelCause = reason.reason;
    if (cancelCause === void 0 || cancelCause.kind !== "user") return;
    if (cancelCause.intent === "detach") {
      diag(`detach stop for ${session.id} \u2014 continuable descendants keep running`);
      return;
    }
    if (cancelCause.intent !== "revert") return;
    const fromSeq = cancelCause.revertFromSeq;
    if (fromSeq === void 0) {
      diag(`revert stop for ${session.id} carried no revertFromSeq \u2014 no descendants interrupted`);
      return;
    }
    const agent = ctx.get("agents")?.get(session.id);
    if (agent?.session === session) deferInterrupt(agent, { kind: "revert", fromSeq });
  });
}
export {
  apply,
  name
};
