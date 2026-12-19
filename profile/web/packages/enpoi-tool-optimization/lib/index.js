// src/index.ts
import { Context } from "@deepseek-ai/cordis";
import Schema from "@deepseek-ai/schemastery";
import { createUserMessage as createUserMessage2 } from "@deepseek-ai/dsh-llm";
import { readOrchestrationDocument as readOrchestrationDocument2 } from "dsh-enpoi-contracts";
import { createScope } from "@deepseek-ai/dsh-scope";

// ../enpoi-tool-groups/src/locales.ts
var zh = {
  "group.core.label": "\u6838\u5FC3",
  "group.core.purpose": "\u65E5\u5E38\u5B9E\u73B0\u6240\u9700\u7684\u5DE5\u5177\u9762",
  "group.goals.label": "\u76EE\u6807",
  "group.goals.purpose": "\u521B\u5EFA\u3001\u8BFB\u53D6\u5E76\u66F4\u65B0\u4F1A\u8BDD\u76EE\u6807",
  "group.plan.label": "\u8BA1\u5212\u6A21\u5F0F",
  "group.plan.purpose": "\u63D0\u4EA4\u5B9E\u73B0\u8BA1\u5212\u4EE5\u4F9B\u5BA1\u6279",
  "group.councils.label": "\u59D4\u5458\u4F1A",
  "group.councils.purpose": "oracle \u8BC4\u5BA1\u3001\u5706\u684C\u8FA9\u8BBA\u4E0E chorus \u5934\u8111\u98CE\u66B4",
  "group.jobs.label": "\u540E\u53F0\u4EFB\u52A1",
  "group.jobs.purpose": "\u5217\u51FA\u3001\u8BFB\u53D6\u5E76\u505C\u6B62\u540E\u53F0 shell \u4EFB\u52A1",
  "group.ralph.label": "Ralph",
  "group.ralph.purpose": "\u8FD0\u884C\u786E\u5B9A\u6027\u7684 ralph \u5FAA\u73AF",
  "group.reporting.label": "\u62A5\u544A",
  "group.reporting.purpose": "\u5FEB\u901F\u7684\u7ED3\u6784\u5316\u8FDB\u5EA6\u62A5\u544A",
  "group.whiteboard.label": "\u770B\u677F\uFF08\u9879\u76EE\u7B80\u62A5\uFF09",
  "group.whiteboard.purpose": "\u8BFB\u53D6\u5E76\u7F16\u8F91\u4E0E\u6BCF\u4E2A\u5B50\u4EE3\u7406\u5171\u4EAB\u7684\u9879\u76EE\u7B80\u62A5",
  "group.memory.label": "\u8BB0\u5FC6",
  "group.memory.purpose": "\u4FDD\u5B58\u3001\u641C\u7D22\u3001\u786E\u8BA4\u5E76\u64A4\u56DE\u6301\u4E45\u9879\u76EE\u4E8B\u5B9E",
  "group.context.label": "\u4E0A\u4E0B\u6587",
  "group.context.purpose": "\u5BF9\u51B3\u7B56\u3001\u53D8\u66F4\u3001\u5206\u6BB5\u4E0E\u65E9\u671F\u6D88\u606F\u8FDB\u884C\u65F6\u95F4\u611F\u77E5\u68C0\u7D22",
  "group.recall.label": "\u56DE\u6EAF",
  "group.recall.purpose": "\u641C\u7D22\u5E76\u8BFB\u53D6\u672C\u4F1A\u8BDD\u53CA\u5176\u4ED6\u4F1A\u8BDD\u7684\u65E9\u671F\u6D88\u606F",
  "group.peer.label": "\u5BF9\u7B49\u4E92\u8054",
  "group.peer.purpose": "\u8DE8\u8BBE\u5907\u5BF9\u7B49\u4F1A\u8BDD\u3001\u6D3E\u53D1\u4E0E\u539F\u751F\u6267\u884C\uFF1A\u72B6\u6001\u3001\u53D1\u73B0\u3001\u63D0\u95EE\u3001\u6587\u4EF6\u3001\u547D\u4EE4",
  "group.debug.label": "\u8C03\u8BD5\u4E0E\u53EF\u89C2\u6D4B\u6027",
  "group.debug.purpose": "\u4F1A\u8BDD\u65E5\u5FD7\u3001\u4E8B\u4EF6\u8F68\u8FF9\u4E0E\u8BCA\u65AD\u68C0\u67E5",
  "group.creator.label": "\u521B\u5EFA\u8005\uFF08harness \u7F16\u5199\uFF09",
  "group.creator.purpose": "\u68C0\u67E5\u5E76\u7BA1\u7406 harness \u63D2\u4EF6\u7EC4\u5408\u4E0E\u5B9E\u65F6\u8BBE\u7F6E",
  "group.connections.label": "\u8FDE\u63A5\u4E0E\u540C\u6B65",
  "group.connections.purpose": "\u914D\u5BF9\u8BBE\u5907\u3001\u67E5\u770B\u8FDE\u63A5\u5E76\u9A71\u52A8\u9009\u62E9\u6027\u540C\u6B65",
  "group.automation.label": "\u81EA\u52A8\u5316\u4EFB\u52A1",
  "group.automation.purpose": "\u521B\u5EFA\u3001\u5217\u51FA\u3001\u67E5\u770B\u5E76\u7F16\u8F91\u5BBF\u4E3B\u673A\u5B9A\u65F6\u4EFB\u52A1",
  "group.mcp.label": "MCP \u670D\u52A1\u5668",
  "group.mcp.purpose": "\u5DF2\u6302\u8F7D MCP \u670D\u52A1\u5668\uFF08hub\u3001\u6D4F\u89C8\u5668\u4E0E Jarvis \u81EA\u6709\u670D\u52A1\u5668\uFF09\u63D0\u4F9B\u7684\u5DE5\u5177",
  "group.jarvis.label": "Jarvis \u5DE5\u5177",
  "group.jarvis.purpose": "Jarvis \u6280\u80FD\u7F16\u5199\u4E0E\u52A9\u624B\u81EA\u5EFA\u5DE5\u5177",
  "group.jarvis-admin.label": "Jarvis \u7BA1\u7406",
  "group.jarvis-admin.purpose": "\u7BA1\u7406 Jarvis \u81EA\u6709\u8BBE\u7F6E\u3001\u89D2\u8272\u3001\u6280\u80FD\u3001\u5DE5\u5177\u3001MCP \u670D\u52A1\u5668\u4E0E\u5E2D\u4F4D\u5DE5\u5177\u7EC4",
  "group.compressor.label": "\u538B\u7F29\u5668",
  "group.compressor.purpose": "\u901A\u8FC7\u538B\u7F29\u5668\u5B9A\u4F4D\u7B26\u8FD8\u539F\u88AB\u538B\u7F29\u7684\u5DE5\u5177\u8F93\u51FA"
};
var en = {
  "group.core.label": "Core",
  "group.core.purpose": "the everyday implementation surface",
  "group.goals.label": "Goals",
  "group.goals.purpose": "create, read, and update the session goal",
  "group.plan.label": "Plan mode",
  "group.plan.purpose": "submit an implementation plan for approval",
  "group.councils.label": "Councils",
  "group.councils.purpose": "oracle review, roundtable debate, and chorus brainstorming",
  "group.jobs.label": "Jobs",
  "group.jobs.purpose": "list, read, and stop background shell jobs",
  "group.ralph.label": "Ralph",
  "group.ralph.purpose": "run deterministic ralph loops",
  "group.reporting.label": "Reporting",
  "group.reporting.purpose": "fast structured progress reports",
  "group.whiteboard.label": "Board (project briefing)",
  "group.whiteboard.purpose": "read and edit the project briefing shared with every subagent",
  "group.memory.label": "Memory",
  "group.memory.purpose": "save, search, confirm, and rescind durable project facts",
  "group.context.label": "Context",
  "group.context.purpose": "time-aware recall of decisions, changes, compartments and earlier messages",
  "group.recall.label": "Recall",
  "group.recall.purpose": "search and read earlier messages of this and other sessions",
  "group.peer.label": "Peer interconnect",
  "group.peer.purpose": "cross-device peer sessions, dispatch, and native execution: status, discovery, asks, files, commands",
  "group.debug.label": "Debug & observability",
  "group.debug.purpose": "session log, event trace, and diagnostics inspection",
  "group.creator.label": "Creator (harness authoring)",
  "group.creator.purpose": "inspect and manage the harness plugin composition and live settings",
  "group.connections.label": "Connections & sync",
  "group.connections.purpose": "pair devices, inspect connections, and drive selective sync",
  "group.automation.label": "Automation tasks",
  "group.automation.purpose": "create, list, view, and edit Host-wide scheduled tasks",
  "group.mcp.label": "MCP servers",
  "group.mcp.purpose": "tools from mounted MCP servers (hub, browser, Jarvis-owned servers)",
  "group.jarvis.label": "Jarvis tools",
  "group.jarvis.purpose": "Jarvis skill authoring and assistant-authored tools",
  "group.jarvis-admin.label": "Jarvis admin",
  "group.jarvis-admin.purpose": "manage Jarvis-owned settings, roles, skills, tools, MCP servers and seat groups",
  "group.compressor.label": "Compressor",
  "group.compressor.purpose": "restore crushed tool output from a compressor locator"
};
function toolGroupText(locale, id, field, fallback) {
  const key = `group.${id}.${field}`;
  const value = (locale === "zh" ? zh : en)[key];
  return value ?? fallback;
}

// ../enpoi-tool-groups/src/catalog.ts
var SHIPPED_SEAT_POLICIES = Object.freeze({
  // The Jarvis seat sees only its own working surface: file/shell/web/ask/
  // todo/skill/subagent tools, its Jarvis memory store, mounted MCP tools
  // (hub, browser, Jarvis-owned servers) and Jarvis skill/assistant tools.
  // Everything else is denied by absence, not by prompt prose.
  jarvis: Object.freeze({
    unlisted: "deny",
    groups: Object.freeze({ core: true, memory: true, mcp: true, jarvis: true, "jarvis-admin": true })
  })
});
var DEFAULT_AUTO_DETACH_TURNS = 20;
var SHIPPED_TOOL_GROUPS = Object.freeze([
  {
    id: "core",
    label: "Core",
    purpose: "the everyday implementation surface",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: [
      "ask_user_question",
      "bash",
      "edit",
      "glob",
      "grep",
      "list_subagent_models",
      "read",
      "read_image",
      "skill",
      "subagent",
      "todo_write",
      "web_fetch",
      "web_search",
      "write",
      "present",
      "answer_child",
      "escalate_to_user",
      "optimize_tools",
      "run_session_script"
    ]
  },
  {
    id: "goals",
    label: "Goals",
    purpose: "create, read, and update the session goal",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["create_goal", "get_goal", "update_goal"]
  },
  {
    id: "plan",
    label: "Plan mode",
    purpose: "submit an implementation plan for approval",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["exit_plan_mode"]
  },
  {
    id: "councils",
    label: "Councils",
    purpose: "oracle review, roundtable debate, and chorus brainstorming",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["chorus", "council_list", "council_register", "oracle_review", "request_evidence", "roundtable"]
  },
  {
    id: "jobs",
    label: "Jobs",
    purpose: "list, read, and stop background shell jobs",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["job_kill", "job_list", "job_output"]
  },
  {
    id: "ralph",
    label: "Ralph",
    purpose: "run deterministic ralph loops",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["ralph"]
  },
  {
    id: "reporting",
    label: "Reporting",
    purpose: "fast structured progress reports",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["fast_report"]
  },
  {
    id: "whiteboard",
    label: "Board (project briefing)",
    purpose: "read and edit the project briefing shared with every subagent",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["board_read", "board_write"]
  },
  {
    id: "memory",
    label: "Memory",
    purpose: "save, search, confirm, and rescind durable project facts",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["memory_confirm", "memory_rescind", "memory_save", "memory_search"]
  },
  {
    // With the context store mounted, recall is the time-aware hybrid search:
    // keyword + semantic over the project's own derived index (D3 §7).
    id: "context",
    label: "Context",
    purpose: "time-aware recall of decisions, changes, compartments and earlier messages",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["ctx_search", "ctx_expand"]
  },
  {
    // Recall stays static and enabled for EVERY seat: the harness promoted
    // session_event_search/read and session_search into an always-available
    // family, so a truncated context is never a dead end. The compaction
    // instruction and the persona both rely on these tools being callable
    // without an attach step.
    id: "recall",
    label: "Recall",
    purpose: "search and read earlier messages of this and other sessions",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["session_event_read", "session_event_search", "session_search"]
  },
  {
    id: "peer",
    label: "Peer interconnect",
    purpose: "cross-device peer sessions, dispatch, and native execution: status, discovery, asks, files, commands",
    mode: "on-demand",
    preAttach: [],
    enabled: true,
    // Every tool enpoi-peer-bridge registers belongs here, INCLUDING the
    // read-only `peer_sessions` discovery listing: an ungrouped registration
    // would stay presented after `detach peer`, so the family could never be
    // hidden as a whole. The bridge's registration names are pinned against
    // this list by tests/tool-groups.spec.ts (read from its source keylessly).
    // `peer_debug` is the one bridge tool in the debug family (below).
    members: [
      "peer_status",
      "peer_sessions",
      "peer_find",
      "peer_create",
      "peer_models",
      "peer_switch_model",
      "peer_ask",
      "peer_asks",
      "peer_answer",
      "peer_cancel",
      "peer_dispatch",
      "peer_result",
      "peer_settings_get",
      "peer_settings_set",
      "peer_providers",
      "peer_exec",
      "peer_fs_read",
      "peer_fs_write",
      "peer_fs_list",
      "peer_fs_stat",
      "peer_fs_grep",
      "peer_sysinfo"
    ]
  },
  {
    id: "debug",
    label: "Debug & observability",
    purpose: "session log, event trace, and diagnostics inspection",
    mode: "on-demand",
    // Nothing pre-attaches by default: a fresh session starts with every
    // on-demand family detached and the menu names it as attachable. The
    // personas advertise self-diagnosis, so a seat attaches the group through
    // the `tool_groups` meta-tool when it needs the diagnostics surface. An
    // operator seat override in the document still wins.
    preAttach: [],
    enabled: true,
    members: [
      "diagnostics_report",
      "session_debug",
      "session_event_trace",
      "session_trace",
      "peer_debug"
    ]
  },
  {
    id: "creator",
    label: "Creator (harness authoring)",
    purpose: "inspect and manage the harness plugin composition and live settings",
    mode: "on-demand",
    // The Creator seat starts with its authoring family attached; every other
    // seat would not even see the group (`seats`). Harness authoring is the
    // creator's specialty, so orchestrator and sysadmin never SEE the tools —
    // the group's deny filter removes them from the advertised surface and
    // their menu carries a seat-only notice instead of an attach state (the
    // meta-tool listing omits it; the seat guard in `enpoi-capabilities` stays
    // as the execution backstop). The per-seat menu line is a deliberate
    // prompt-prefix difference: a cross-agent switch rebuilds the provider's
    // prefix once; turns within one seat keep the prefix.
    preAttach: ["creator"],
    seats: ["creator"],
    enabled: true,
    members: ["cordis_inspect", "plugin_manager", "settings_describe", "settings_mutate"]
  },
  {
    id: "connections",
    label: "Connections & sync",
    purpose: "pair devices, inspect connections, and drive selective sync",
    mode: "on-demand",
    // The creator owns the connections surface by default. `seats` keeps it out
    // of the other main seats' menus until an operator explicitly assigns it by
    // clearing `seats` and adding the group to that seat's `preAttach`.
    preAttach: ["creator"],
    seats: ["creator"],
    enabled: true,
    members: [
      "connections_status",
      "connections_invite",
      "connections_join",
      "connections_pending",
      "connections_accept",
      "connections_deny",
      "connections_remove",
      "connections_rename",
      "connections_sync_status",
      "connections_sync_set",
      "connections_sync_now",
      "connections_sync_resolve",
      "connections_remote_set"
    ]
  },
  {
    id: "automation",
    label: "Automation tasks",
    purpose: "create, list, view, and edit Host-wide scheduled tasks",
    // Static so the creator always has the scheduler beside its authoring tools.
    // The seat restriction keeps the family out of the orchestrator/sysadmin
    // prompt menu: an automation intent there is handed off to the creator,
    // which owns task authoring (the Web page opens a creator Session for its
    // recommendation tiles and "create in a session" entry).
    mode: "static",
    preAttach: [],
    seats: ["creator"],
    enabled: true,
    members: ["schedule_create", "schedule_edit", "schedule_list", "schedule_view"]
  },
  {
    id: "mcp",
    label: "MCP servers",
    purpose: "tools from mounted MCP servers (hub, browser, Jarvis-owned servers)",
    // MCP tool names are dynamic (`mcp__<server>__<tool>`), so the shipped
    // membership is a pattern expanded against the live registry roster.
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["mcp__*"]
  },
  {
    id: "jarvis",
    label: "Jarvis tools",
    purpose: "Jarvis skill authoring and assistant-authored tools",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["jarvis_skill_write", "jarvis_*"]
  },
  {
    // Model-facing Jarvis self-administration: settings, MCP, skills, script
    // tools, owned roles and the Jarvis seat's tool-group switches. Static and
    // Jarvis-seat-only; every mutation reports itself in job.result changes[].
    id: "jarvis-admin",
    label: "Jarvis admin",
    purpose: "manage Jarvis-owned settings, roles, skills, tools, MCP servers and seat groups",
    mode: "static",
    preAttach: [],
    seats: ["jarvis"],
    enabled: true,
    members: [
      "jarvis_settings_get",
      "jarvis_settings_set",
      "jarvis_mcp_list",
      "jarvis_mcp_save",
      "jarvis_mcp_enable",
      "jarvis_mcp_remove",
      "jarvis_skill_list",
      "jarvis_skill_read",
      "jarvis_skill_write",
      "jarvis_skill_delete",
      "jarvis_tool_list",
      "jarvis_tool_read",
      "jarvis_tool_create",
      "jarvis_tool_remove",
      "jarvis_role_list",
      "jarvis_role_save",
      "jarvis_role_remove",
      "jarvis_seat_groups_get",
      "jarvis_seat_groups_set",
      "jarvis_learning_suggest"
    ]
  },
  {
    id: "compressor",
    label: "Compressor",
    purpose: "restore crushed tool output from a compressor locator",
    // dsh-compressor registers `compressor_retrieve` only where crushing is
    // mounted; grouping it keeps it off seats that do not allow this group.
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["compressor_retrieve"]
  }
]);
var GROUP_ORDER = SHIPPED_TOOL_GROUPS.map((group) => group.id);
function asRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function asStringList(value) {
  if (!Array.isArray(value)) return void 0;
  const seen = /* @__PURE__ */ new Set();
  for (const entry of value) {
    if (typeof entry === "string" && entry.length > 0) seen.add(entry);
  }
  return [...seen];
}
function asMode(value) {
  return value === "static" || value === "on-demand" ? value : void 0;
}
var RETIRED_MEMBER_ALIASES = Object.freeze({
  cordis_inspect_list: "cordis_inspect",
  cordis_inspect_query: "cordis_inspect"
});
var migratedMemberWarnings = /* @__PURE__ */ new Set();
function migrateOperatorMembers(groupId, members, options) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const member of members) {
    const mapped = RETIRED_MEMBER_ALIASES[member] ?? member;
    if (mapped !== member) {
      const key = `${groupId}\0${member}`;
      if (!migratedMemberWarnings.has(key)) {
        migratedMemberWarnings.add(key);
        options.warn?.(`tool group "${groupId}": migrated retired tool "${member}" to "${mapped}" (the merged tool surface registers one cordis_inspect)`);
      }
    }
    if (!seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out;
}
function validateMembers(groupId, members, options) {
  const roster = options.roster;
  if (roster === void 0 || roster.size === 0) return [...members];
  const kept = [];
  for (const member of members) {
    if (member.includes("*") || roster.has(member)) kept.push(member);
    else options.warn?.(`tool group "${groupId}": dropping unknown tool "${member}" (not in the live tool registry roster)`);
  }
  return kept;
}
function toolMemberMatches(pattern, name2) {
  if (pattern === name2) return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*");
  try {
    return new RegExp(`^${escaped}$`, "u").test(name2);
  } catch {
    return false;
  }
}
function resolveSeats(record, fallback) {
  if (record === void 0 || !("seats" in record)) return fallback;
  const seats = asStringList(record["seats"]);
  if (seats === void 0) return fallback;
  return seats.length === 0 ? void 0 : seats;
}
function warnMalformed(record, groupId, options) {
  if ("members" in record && asStringList(record["members"]) === void 0) {
    options.warn?.(`tool group "${groupId}": ignoring malformed members (must be a string list)`);
  }
  if ("mode" in record && asMode(record["mode"]) === void 0) {
    options.warn?.(`tool group "${groupId}": ignoring malformed mode (must be "static" or "on-demand")`);
  }
  if ("seats" in record && asStringList(record["seats"]) === void 0) {
    options.warn?.(`tool group "${groupId}": ignoring malformed seats (must be a string list)`);
  }
  if ("enabled" in record && typeof record["enabled"] !== "boolean") {
    options.warn?.(`tool group "${groupId}": ignoring malformed enabled (must be a boolean)`);
  }
}
function resolveToolGroups(document, options = {}) {
  const doc = asRecord(document);
  const toolGroups = asRecord(doc?.["toolGroups"]);
  const groupOverrides = asRecord(toolGroups?.["groups"]);
  const locale = options.locale ?? "en";
  const groups = SHIPPED_TOOL_GROUPS.map((group) => {
    const override = asRecord(groupOverrides?.[group.id]);
    if (override !== void 0) warnMalformed(override, group.id, options);
    const declaredMembers = asStringList(override?.["members"]);
    const members = declaredMembers === void 0 ? void 0 : migrateOperatorMembers(group.id, declaredMembers, options);
    const mode = asMode(override?.["mode"]) ?? group.mode;
    const seats2 = resolveSeats(override, group.seats);
    return {
      id: group.id,
      label: toolGroupText(locale, group.id, "label", group.label),
      purpose: toolGroupText(locale, group.id, "purpose", group.purpose),
      members: members === void 0 ? group.members : validateMembers(group.id, members, options),
      mode,
      preAttach: group.preAttach,
      ...seats2 === void 0 ? {} : { seats: seats2 },
      enabled: typeof override?.["enabled"] === "boolean" ? override["enabled"] : group.enabled
    };
  });
  const shippedIds = new Set(SHIPPED_TOOL_GROUPS.map((group) => group.id));
  const customIds = Object.keys(groupOverrides ?? {}).filter((id) => id.length > 0 && !shippedIds.has(id)).sort((left, right) => left.localeCompare(right));
  for (const id of customIds) {
    const record = asRecord(groupOverrides?.[id]);
    if (record === void 0) {
      options.warn?.(`tool group "${id}": ignored (its definition must be a record)`);
      continue;
    }
    const declared = asStringList(record["members"]);
    if (declared === void 0 || declared.length === 0) {
      options.warn?.(`tool group "${id}": ignored (members must be a non-empty string list)`);
      continue;
    }
    const members = validateMembers(id, migrateOperatorMembers(id, declared, options), options);
    if (members.length === 0) {
      options.warn?.(`tool group "${id}": ignored (no declared member is in the live tool registry roster)`);
      continue;
    }
    warnMalformed(record, id, options);
    const seats2 = resolveSeats(record, void 0);
    groups.push({
      id,
      label: typeof record["label"] === "string" && record["label"].length > 0 ? record["label"] : id,
      purpose: typeof record["purpose"] === "string" && record["purpose"].length > 0 ? record["purpose"] : "operator-defined group",
      members,
      mode: asMode(record["mode"]) ?? "on-demand",
      preAttach: [],
      ...seats2 === void 0 ? {} : { seats: seats2 },
      enabled: typeof record["enabled"] === "boolean" ? record["enabled"] : true
    });
  }
  const byId = new Map(groups.map((group) => [group.id, group]));
  const seats = /* @__PURE__ */ new Map();
  const seatPolicies = /* @__PURE__ */ new Map();
  for (const [seat, policy] of Object.entries(SHIPPED_SEAT_POLICIES)) {
    seatPolicies.set(seat, { unlisted: policy.unlisted, groups: { ...policy.groups } });
  }
  const seatOverrides = asRecord(toolGroups?.["seats"]);
  if (seatOverrides !== void 0) {
    for (const [seat, value] of Object.entries(seatOverrides)) {
      const record = asRecord(value);
      if (record === void 0) {
        if (value !== void 0) options.warn?.(`toolGroups.seats.${seat}: ignoring malformed seat config (must be a record)`);
        continue;
      }
      const preAttach = asStringList(record["preAttach"]);
      if (preAttach !== void 0) seats.set(seat, preAttach);
      const shipped = SHIPPED_SEAT_POLICIES[seat];
      const base = shipped === void 0 ? { unlisted: "keep", groups: {} } : { unlisted: shipped.unlisted, groups: { ...shipped.groups } };
      let unlisted = base.unlisted;
      let touchedPolicy = shipped !== void 0;
      if ("unlisted" in record) {
        if (record["unlisted"] === "deny" || record["unlisted"] === "keep") {
          unlisted = record["unlisted"];
          touchedPolicy = true;
        } else options.warn?.(`toolGroups.seats.${seat}: ignoring malformed unlisted (must be "deny" or "keep")`);
      }
      const groupToggles = { ...base.groups };
      if ("groups" in record) {
        const rawToggles = asRecord(record["groups"]);
        if (rawToggles === void 0) {
          options.warn?.(`toolGroups.seats.${seat}: ignoring malformed groups (must be a record of boolean toggles)`);
        } else {
          touchedPolicy = true;
          for (const [groupId, enabled] of Object.entries(rawToggles)) {
            if (typeof enabled === "boolean") groupToggles[groupId] = enabled;
            else options.warn?.(`toolGroups.seats.${seat}.groups.${groupId}: ignoring malformed toggle (must be a boolean)`);
          }
        }
      }
      if (touchedPolicy) seatPolicies.set(seat, { unlisted, groups: groupToggles });
    }
  }
  let autoDetachTurns = DEFAULT_AUTO_DETACH_TURNS;
  if ("autoDetachTurns" in (toolGroups ?? {})) {
    const raw = toolGroups?.["autoDetachTurns"];
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && Number.isInteger(raw)) autoDetachTurns = raw;
    else options.warn?.("toolGroups.autoDetachTurns: ignoring malformed value (must be a non-negative integer; 0 = never)");
  }
  return { groups, byId, seats, seatPolicies, autoDetachTurns };
}
function preAttachFor(catalog, seat) {
  const override = catalog.seats.get(seat);
  const mandatory = catalog.groups.filter((group) => group.preAttach.includes(seat)).map((group) => group.id);
  const candidates = override === void 0 ? mandatory : [...override, ...mandatory];
  return sortGroupIds(candidates.filter((id) => {
    const group = catalog.byId.get(id);
    return group !== void 0 && group.enabled && groupAllowedForSeat(catalog, group, seat);
  }));
}
function groupVisibleTo(group, seat) {
  if (group.seats === void 0) return true;
  return seat !== void 0 && group.seats.includes(seat);
}
function groupAllowedForSeat(catalog, group, seat) {
  if (!groupVisibleTo(group, seat)) return false;
  if (seat === void 0) return true;
  const policy = catalog.seatPolicies.get(seat);
  if (policy === void 0) return true;
  if (policy.groups[group.id] === false) return false;
  if (policy.unlisted === "deny" && policy.groups[group.id] !== true) return false;
  return true;
}
function sortGroupIds(ids) {
  return [...new Set(ids)].sort((left, right) => {
    const leftIndex = GROUP_ORDER.indexOf(left);
    const rightIndex = GROUP_ORDER.indexOf(right);
    if (leftIndex !== -1 && rightIndex !== -1) return leftIndex - rightIndex;
    if (leftIndex !== -1) return -1;
    if (rightIndex !== -1) return 1;
    return left.localeCompare(right);
  });
}
var COUNCIL_LABEL_SEATS = Object.freeze([
  [/^council chair:/i, "chair"],
  [/^council referee:/i, "referee"],
  [/^council broker:/i, "broker"]
]);
function seatOfDescriptorLabel(label) {
  if (typeof label !== "string") return void 0;
  const trimmed = label.trim();
  if (trimmed === "") return void 0;
  const seat = /^[a-z0-9][a-z0-9-]*\s+seat:\s*([a-z0-9][a-z0-9-]*)$/i.exec(trimmed);
  if (seat !== null && seat[1] !== void 0) return seat[1].toLowerCase();
  for (const [pattern, seatId] of COUNCIL_LABEL_SEATS) {
    if (pattern.test(trimmed)) return seatId;
  }
  return void 0;
}
function planGroupAction(catalog, attached, action, groupId, seat) {
  const group = catalog.byId.get(groupId);
  if (group === void 0) {
    const known = catalog.groups.map((candidate) => candidate.id).join(", ");
    return { ok: false, reason: `unknown tool group "${groupId}" (known: ${known})` };
  }
  if (!groupVisibleTo(group, seat)) {
    return { ok: false, reason: `tool group "${groupId}" is reserved for the ${(group.seats ?? []).join("/")} seat` };
  }
  if (!groupAllowedForSeat(catalog, group, seat)) {
    return { ok: false, reason: `tool group "${groupId}" is turned off for the ${seat ?? "current"} seat` };
  }
  if (!group.enabled) {
    return { ok: false, reason: `tool group "${groupId}" is disabled by the operator` };
  }
  if (group.mode === "static") {
    return { ok: false, reason: `tool group "${groupId}" is always on; there is nothing to ${action}` };
  }
  if (action === "attach") {
    if (attached.has(groupId)) return { ok: false, reason: `tool group "${groupId}" is already attached` };
    return { ok: true, attached: sortGroupIds([...attached, groupId]) };
  }
  if (!attached.has(groupId)) return { ok: false, reason: `tool group "${groupId}" is not attached` };
  return { ok: true, attached: sortGroupIds([...attached].filter((id) => id !== groupId)) };
}

// src/plan.ts
import { isSkillName } from "@deepseek-ai/dsh-skill";
var DEFAULT_TOOL_OPTIMIZATION_SETTINGS = Object.freeze({
  enabled: true,
  trigger: "after-fold",
  route: "",
  maxItems: 5,
  maxDescriptionChars: 200,
  maxSkillBodyChars: 4e3,
  maxScriptBodyChars: 4e3,
  staleFolds: 8,
  recentTurns: 6,
  recentMessages: 6,
  maxSummaryChars: 3e3,
  maxMessageChars: 500,
  maxOutputTokens: 800,
  timeoutMs: 2e4,
  firstByteTimeoutMs: 1e4,
  idleTimeoutMs: 1e4,
  failoverRounds: 2,
  languages: Object.freeze(["bash", "node", "python"])
});
function intField(record, key, fallback, min, max) {
  const value = record[key];
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}
function boolField(record, key, fallback) {
  const value = record[key];
  return typeof value === "boolean" ? value : fallback;
}
function readToolOptimizationSettings(document) {
  const raw = document?.["toolOptimization"];
  const record = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const d = DEFAULT_TOOL_OPTIMIZATION_SETTINGS;
  const trigger = record["trigger"] === "next-turn" ? "next-turn" : record["trigger"] === "after-fold" ? "after-fold" : d.trigger;
  const route = typeof record["route"] === "string" ? record["route"].trim() : d.route;
  const languagesRaw = record["languages"];
  const languages = Array.isArray(languagesRaw) ? [...new Set(languagesRaw.filter((value) => typeof value === "string" && value.trim() !== "").map((value) => value.trim().toLowerCase()))] : [];
  return {
    enabled: boolField(record, "enabled", d.enabled),
    trigger,
    route,
    maxItems: intField(record, "maxItems", d.maxItems, 1, 50),
    maxDescriptionChars: intField(record, "maxDescriptionChars", d.maxDescriptionChars, 20, 2e3),
    maxSkillBodyChars: intField(record, "maxSkillBodyChars", d.maxSkillBodyChars, 100, 1e5),
    maxScriptBodyChars: intField(record, "maxScriptBodyChars", d.maxScriptBodyChars, 100, 1e5),
    staleFolds: intField(record, "staleFolds", d.staleFolds, 0, 1e3),
    recentTurns: intField(record, "recentTurns", d.recentTurns, 1, 100),
    recentMessages: intField(record, "recentMessages", d.recentMessages, 1, 100),
    maxSummaryChars: intField(record, "maxSummaryChars", d.maxSummaryChars, 100, 1e5),
    maxMessageChars: intField(record, "maxMessageChars", d.maxMessageChars, 40, 1e4),
    maxOutputTokens: intField(record, "maxOutputTokens", d.maxOutputTokens, 100, 8e3),
    timeoutMs: intField(record, "timeoutMs", d.timeoutMs, 1e3, 12e4),
    firstByteTimeoutMs: intField(record, "firstByteTimeoutMs", d.firstByteTimeoutMs, 0, 12e4),
    idleTimeoutMs: intField(record, "idleTimeoutMs", d.idleTimeoutMs, 0, 12e4),
    failoverRounds: intField(record, "failoverRounds", d.failoverRounds, 1, 8),
    languages: languages.length > 0 ? Object.freeze(languages) : d.languages
  };
}
var EMPTY_SESSION_TOOL_ITEMS = Object.freeze({ skills: Object.freeze([]), scripts: Object.freeze([]) });
var PLAN_KEYS = Object.freeze([
  "attach",
  "detach",
  "mcpMount",
  "mcpUnmount",
  "createSkill",
  "createScript",
  "remove",
  "note"
]);
var EMPTY_PLAN = Object.freeze({
  attach: Object.freeze([]),
  detach: Object.freeze([]),
  mcpMount: Object.freeze([]),
  mcpUnmount: Object.freeze([]),
  createSkill: Object.freeze([]),
  createScript: Object.freeze([]),
  remove: Object.freeze([]),
  note: ""
});
var PlanRefusal = class extends Error {
  constructor(message) {
    super(message);
    this.name = "PlanRefusal";
  }
};
function asRecord2(value, what) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PlanRefusal(`${what} must be a JSON object`);
  }
  return value;
}
function stringArray(value, field) {
  if (value === void 0 || value === null) return [];
  if (!Array.isArray(value)) throw new PlanRefusal(`${field} must be an array of strings`);
  const out = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new PlanRefusal(`${field} must contain only non-empty strings`);
    }
    const trimmed = entry.trim();
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}
function parsePlan(raw) {
  let value = raw;
  if (typeof raw === "string") {
    const text = raw.trim().replace(/^```(?:json)?\s*/iu, "").replace(/\s*```$/u, "").trim();
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end < start) throw new PlanRefusal("plan is not a JSON object");
    try {
      value = JSON.parse(text.slice(start, end + 1));
    } catch (error) {
      throw new PlanRefusal(`plan JSON did not parse: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const record = asRecord2(value, "plan");
  for (const key of Object.keys(record)) {
    if (!PLAN_KEYS.includes(key)) throw new PlanRefusal(`plan contains unknown field "${key}"`);
  }
  const attach = stringArray(record["attach"], "attach");
  const detach = stringArray(record["detach"], "detach");
  const mcpMount = stringArray(record["mcpMount"], "mcpMount");
  const mcpUnmount = stringArray(record["mcpUnmount"], "mcpUnmount");
  const remove = stringArray(record["remove"], "remove");
  const noteRaw = record["note"];
  if (noteRaw !== void 0 && typeof noteRaw !== "string") throw new PlanRefusal("note must be a string");
  const note = typeof noteRaw === "string" ? noteRaw.trim().slice(0, 500) : "";
  const createSkillRaw = record["createSkill"];
  if (createSkillRaw !== void 0 && createSkillRaw !== null && !Array.isArray(createSkillRaw)) {
    throw new PlanRefusal("createSkill must be an array");
  }
  const createSkill = [];
  for (const [index, entry] of (createSkillRaw ?? []).entries()) {
    const item = asRecord2(entry, `createSkill[${String(index)}]`);
    for (const key of Object.keys(item)) {
      if (key !== "name" && key !== "description" && key !== "body") {
        throw new PlanRefusal(`createSkill[${String(index)}] contains unknown field "${key}"`);
      }
    }
    if (typeof item["name"] !== "string" || typeof item["description"] !== "string" || typeof item["body"] !== "string") {
      throw new PlanRefusal(`createSkill[${String(index)}] requires string name, description and body`);
    }
    createSkill.push({ name: item["name"].trim(), description: item["description"].trim(), body: item["body"] });
  }
  const createScriptRaw = record["createScript"];
  if (createScriptRaw !== void 0 && createScriptRaw !== null && !Array.isArray(createScriptRaw)) {
    throw new PlanRefusal("createScript must be an array");
  }
  const createScript = [];
  for (const [index, entry] of (createScriptRaw ?? []).entries()) {
    const item = asRecord2(entry, `createScript[${String(index)}]`);
    for (const key of Object.keys(item)) {
      if (key !== "name" && key !== "description" && key !== "language" && key !== "body" && key !== "readOnly") {
        throw new PlanRefusal(`createScript[${String(index)}] contains unknown field "${key}"`);
      }
    }
    if (typeof item["name"] !== "string" || typeof item["description"] !== "string" || typeof item["language"] !== "string" || typeof item["body"] !== "string") {
      throw new PlanRefusal(`createScript[${String(index)}] requires string name, description, language and body`);
    }
    if (item["readOnly"] !== void 0 && typeof item["readOnly"] !== "boolean") {
      throw new PlanRefusal(`createScript[${String(index)}].readOnly must be a boolean`);
    }
    createScript.push({
      name: item["name"].trim(),
      description: item["description"].trim(),
      language: item["language"].trim().toLowerCase(),
      body: item["body"],
      readOnly: item["readOnly"] === void 0 ? true : item["readOnly"]
    });
  }
  return { attach, detach, mcpMount, mcpUnmount, createSkill, createScript, remove, note };
}
function builtinNameRefusal(name2, builtinToolNames, catalog) {
  if (builtinToolNames.has(name2)) return `"${name2}" is a built-in tool and cannot be changed by tool optimization`;
  if (catalog.byId.has(name2)) return `"${name2}" is a built-in tool group and cannot be changed by tool optimization`;
  return `"${name2}" is not a session-created skill or script and cannot be removed`;
}
function assertSessionItemName(name2, field) {
  if (!isSkillName(name2)) {
    throw new PlanRefusal(`${field} name "${name2}" must be kebab-case ([a-z0-9]+(-[a-z0-9]+)*)`);
  }
}
function validatePlan(plan, context) {
  const settings = context.settings;
  const catalog = context.catalog;
  const conflict = plan.attach.filter((id) => plan.detach.includes(id));
  if (conflict.length > 0) throw new PlanRefusal(`group "${conflict[0]}" is in both attach and detach`);
  const mcpConflict = plan.mcpMount.filter((id) => plan.mcpUnmount.includes(id));
  if (mcpConflict.length > 0) throw new PlanRefusal(`MCP server "${mcpConflict[0]}" is in both mcpMount and mcpUnmount`);
  let attached = [...context.attached];
  for (const groupId of plan.attach) {
    const decision = planGroupAction(catalog, new Set(attached), "attach", groupId, context.seat);
    if (!decision.ok) throw new PlanRefusal(decision.reason);
    attached = [...decision.attached];
  }
  for (const groupId of plan.detach) {
    const decision = planGroupAction(catalog, new Set(attached), "detach", groupId, context.seat);
    if (!decision.ok) throw new PlanRefusal(decision.reason);
    attached = [...decision.attached];
  }
  const attachedBefore = [...context.attached];
  const newlyAttached = attached.filter((id) => !attachedBefore.includes(id));
  const newlyDetached = attachedBefore.filter((id) => !attached.includes(id));
  if (plan.mcpMount.length > 0 || plan.mcpUnmount.length > 0) {
    if (context.mcpRows === void 0) throw new PlanRefusal("MCP mount service is unavailable in this composition");
    const rows = new Map(context.mcpRows.map((row) => [row.id, row]));
    for (const id of plan.mcpMount) {
      const row = rows.get(id);
      if (row === void 0) throw new PlanRefusal(`unknown MCP server "${id}"`);
      if (row.state !== "available" && row.state !== "mounted") {
        throw new PlanRefusal(`MCP server "${id}" cannot be mounted (state: ${row.state})`);
      }
    }
    for (const id of plan.mcpUnmount) {
      const row = rows.get(id);
      if (row === void 0) throw new PlanRefusal(`unknown MCP server "${id}"`);
      if (row.state !== "mounted") throw new PlanRefusal(`MCP server "${id}" is not mounted`);
    }
  }
  const existingMcpMounted = new Set((context.mcpRows ?? []).filter((row) => row.state === "mounted").map((row) => row.id));
  const effectiveMcpMount = plan.mcpMount.filter((id) => !existingMcpMounted.has(id));
  const effectiveMcpUnmount = plan.mcpUnmount.filter((id) => existingMcpMounted.has(id));
  const existingSkills = new Map(context.existing.skills.map((item) => [item.name, item]));
  const existingScripts = new Map(context.existing.scripts.map((item) => [item.name, item]));
  const removeSkills = /* @__PURE__ */ new Set();
  const removeScripts = /* @__PURE__ */ new Set();
  const removedNames = [];
  for (const name2 of plan.remove) {
    if (context.globalSkillNames.has(name2)) {
      throw new PlanRefusal(`"${name2}" is a global/user skill; tool optimization cannot remove global skills`);
    }
    if (existingSkills.has(name2)) {
      if (removeSkills.has(name2)) throw new PlanRefusal(`remove lists "${name2}" twice`);
      removeSkills.add(name2);
      removedNames.push(name2);
      continue;
    }
    if (existingScripts.has(name2)) {
      if (removeScripts.has(name2)) throw new PlanRefusal(`remove lists "${name2}" twice`);
      removeScripts.add(name2);
      removedNames.push(name2);
      continue;
    }
    throw new PlanRefusal(builtinNameRefusal(name2, context.builtinToolNames, catalog));
  }
  const restrictive = context.restrictive;
  if (restrictive && (plan.createSkill.length > 0 || plan.createScript.length > 0 || plan.remove.length > 0)) {
    throw new PlanRefusal(`permission preset "${context.permissionMode || "restrictive"}" is read-only/plan mode; only attach/detach is allowed`);
  }
  const seen = /* @__PURE__ */ new Set();
  const createdSkills = [];
  for (const entry of plan.createSkill) {
    assertSessionItemName(entry.name, "createSkill");
    if (seen.has(entry.name)) throw new PlanRefusal(`"${entry.name}" is created more than once`);
    seen.add(entry.name);
    if (context.globalSkillNames.has(entry.name)) {
      throw new PlanRefusal(`"${entry.name}" is an existing global/user skill; tool optimization cannot create or modify global skills`);
    }
    if (existingSkills.has(entry.name) && !removeSkills.has(entry.name) || existingScripts.has(entry.name) && !removeScripts.has(entry.name)) {
      throw new PlanRefusal(`session item "${entry.name}" already exists`);
    }
    if (entry.description.length === 0) throw new PlanRefusal(`createSkill "${entry.name}" requires a description`);
    if (entry.description.length > settings.maxDescriptionChars) {
      throw new PlanRefusal(`createSkill "${entry.name}" description exceeds ${String(settings.maxDescriptionChars)} characters`);
    }
    if (entry.body.trim().length === 0) throw new PlanRefusal(`createSkill "${entry.name}" requires a body`);
    if (entry.body.length > settings.maxSkillBodyChars) {
      throw new PlanRefusal(`createSkill "${entry.name}" body exceeds ${String(settings.maxSkillBodyChars)} characters`);
    }
    createdSkills.push({
      name: entry.name,
      description: entry.description,
      body: entry.body,
      createdFold: context.currentFold,
      lastUsedFold: context.currentFold
    });
  }
  const createdScripts = [];
  for (const entry of plan.createScript) {
    assertSessionItemName(entry.name, "createScript");
    if (seen.has(entry.name)) throw new PlanRefusal(`"${entry.name}" is created more than once`);
    seen.add(entry.name);
    if (context.globalSkillNames.has(entry.name)) {
      throw new PlanRefusal(`"${entry.name}" is an existing global/user skill; tool optimization cannot create or modify global skills`);
    }
    if (existingSkills.has(entry.name) && !removeSkills.has(entry.name) || existingScripts.has(entry.name) && !removeScripts.has(entry.name)) {
      throw new PlanRefusal(`session item "${entry.name}" already exists`);
    }
    if (entry.description.length === 0) throw new PlanRefusal(`createScript "${entry.name}" requires a description`);
    if (entry.description.length > settings.maxDescriptionChars) {
      throw new PlanRefusal(`createScript "${entry.name}" description exceeds ${String(settings.maxDescriptionChars)} characters`);
    }
    if (!settings.languages.includes(entry.language)) {
      throw new PlanRefusal(`createScript "${entry.name}" language "${entry.language}" is not allowed (${settings.languages.join(", ")})`);
    }
    if (entry.body.trim().length === 0) throw new PlanRefusal(`createScript "${entry.name}" requires a body`);
    if (entry.body.length > settings.maxScriptBodyChars) {
      throw new PlanRefusal(`createScript "${entry.name}" body exceeds ${String(settings.maxScriptBodyChars)} characters`);
    }
    createdScripts.push({
      name: entry.name,
      description: entry.description,
      language: entry.language,
      body: entry.body,
      readOnly: entry.readOnly,
      createdFold: context.currentFold,
      lastUsedFold: context.currentFold
    });
  }
  const nextSkills = [
    ...context.existing.skills.filter((item) => !removeSkills.has(item.name)),
    ...createdSkills
  ];
  const nextScripts = [
    ...context.existing.scripts.filter((item) => !removeScripts.has(item.name)),
    ...createdScripts
  ];
  const itemCount = nextSkills.length + nextScripts.length;
  if (itemCount > settings.maxItems) {
    throw new PlanRefusal(`session-created item cap exceeded: ${String(itemCount)} > max ${String(settings.maxItems)} items per session`);
  }
  const parts = [];
  if (newlyAttached.length > 0) parts.push(`attached ${newlyAttached.join(", ")}`);
  if (newlyDetached.length > 0) parts.push(`detached ${newlyDetached.join(", ")}`);
  if (effectiveMcpMount.length > 0) parts.push(`mounted MCP ${effectiveMcpMount.join(", ")}`);
  if (effectiveMcpUnmount.length > 0) parts.push(`unmounted MCP ${effectiveMcpUnmount.join(", ")}`);
  if (createdSkills.length > 0) parts.push(`created session skill ${createdSkills.map((item) => item.name).join(", ")}`);
  if (createdScripts.length > 0) parts.push(`created session script ${createdScripts.map((item) => item.name).join(", ")}`);
  if (removedNames.length > 0) parts.push(`removed session item ${removedNames.join(", ")}`);
  return {
    plan,
    attachedBefore,
    attachedAfter: attached,
    mcpMount: effectiveMcpMount,
    mcpUnmount: effectiveMcpUnmount,
    nextItems: { skills: nextSkills, scripts: nextScripts },
    changed: parts.length > 0,
    summary: parts.join("; ")
  };
}
function renderNotice(summary, note) {
  const head = `Tools optimized: ${summary}`;
  return note.length > 0 ? `${head}. Note: ${note}` : `${head}.`;
}

// src/prompt.ts
import { BlockAssembler, createUserMessage } from "@deepseek-ai/dsh-llm";
import { readOrchestrationDocument } from "dsh-enpoi-contracts";

// ../enpoi-capabilities/src/session-authority.ts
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

// src/state.ts
var STATE_EVENT = "tool-optimization/state";
var TELEMETRY_EVENT = "tool-optimization/telemetry";
function eventData(event) {
  const data = event?.data;
  return data !== null && typeof data === "object" && !Array.isArray(data) ? data : void 0;
}
function latestEvent(session, type) {
  for (let index = session.seq - 1; index >= 0; index -= 1) {
    const event = session.eventAt(index);
    if (event?.type === type) return event;
  }
  return void 0;
}
function isRootSession(session) {
  return classifySessionAuthority(session.header).kind === "root";
}
function readItemsFromPayload(data) {
  const record = eventData({ data });
  if (record === void 0) return EMPTY_SESSION_TOOL_ITEMS;
  const skillsRaw = record["skills"];
  const scriptsRaw = record["scripts"];
  const skills = [];
  if (Array.isArray(skillsRaw)) {
    for (const item of skillsRaw) {
      const row = eventData({ data: item });
      if (row === void 0) continue;
      if (typeof row["name"] !== "string" || typeof row["description"] !== "string" || typeof row["body"] !== "string") continue;
      const createdFold = typeof row["createdFold"] === "number" && Number.isFinite(row["createdFold"]) ? row["createdFold"] : 0;
      const lastUsedFold = typeof row["lastUsedFold"] === "number" && Number.isFinite(row["lastUsedFold"]) ? row["lastUsedFold"] : createdFold;
      skills.push({ name: row["name"], description: row["description"], body: row["body"], createdFold, lastUsedFold });
    }
  }
  const scripts = [];
  if (Array.isArray(scriptsRaw)) {
    for (const item of scriptsRaw) {
      const row = eventData({ data: item });
      if (row === void 0) continue;
      if (typeof row["name"] !== "string" || typeof row["description"] !== "string" || typeof row["language"] !== "string" || typeof row["body"] !== "string") continue;
      const createdFold = typeof row["createdFold"] === "number" && Number.isFinite(row["createdFold"]) ? row["createdFold"] : 0;
      const lastUsedFold = typeof row["lastUsedFold"] === "number" && Number.isFinite(row["lastUsedFold"]) ? row["lastUsedFold"] : createdFold;
      scripts.push({
        name: row["name"],
        description: row["description"],
        language: row["language"],
        body: row["body"],
        readOnly: row["readOnly"] !== false,
        createdFold,
        lastUsedFold
      });
    }
  }
  return { skills, scripts };
}
function serializeItems(items) {
  return {
    version: 1,
    skills: items.skills.map((item) => ({ ...item })),
    scripts: items.scripts.map((item) => ({ ...item }))
  };
}
var SessionToolStore = class {
  constructor(ctx) {
    this.ctx = ctx;
  }
  sessions = /* @__PURE__ */ new Map();
  cache = /* @__PURE__ */ new WeakMap();
  /** Remember a live session for parent-child lineage resolution. */
  noteSession(session) {
    if (typeof session?.id === "string" && session.id !== "") this.sessions.set(session.id, session);
  }
  /** Drop one disposed session. */
  forgetSession(id) {
    this.sessions.delete(id);
  }
  /** Resolve one session id to a live session object. */
  sessionById(id) {
    const known = this.sessions.get(id);
    if (known !== void 0) return known;
    const agents = this.ctx.get("agents");
    const viaAgent = agents?.get?.(id)?.session;
    if (viaAgent !== void 0) {
      this.noteSession(viaAgent);
      return viaAgent;
    }
    const sessions = this.ctx.get("sessions");
    const viaStore = sessions?.get?.(id);
    if (viaStore !== void 0) {
      this.noteSession(viaStore);
      return viaStore;
    }
    return void 0;
  }
  /**
   * Resolve the root session for an agent/session/scope value. A child walks
   * `parentSession` until a root header; an unresolvable lineage returns
   * undefined (never leaks another session's items).
   * @param scope - agent, session, or a preset scope key.
   * @returns the root session, if one can be resolved.
   */
  rootSessionOf(scope) {
    if (scope === null || typeof scope !== "object") return void 0;
    const candidate = scope;
    let current;
    if (candidate.session !== void 0 && typeof candidate.session === "object" && typeof candidate.session.eventAt === "function") {
      current = candidate.session;
    } else if (typeof candidate.eventAt === "function" && candidate.header !== void 0) {
      current = candidate;
    } else {
      return void 0;
    }
    this.noteSession(current);
    for (let hop = 0; hop < 32; hop += 1) {
      const authority = classifySessionAuthority(current.header);
      if (authority.kind === "root" || authority.kind === "missing") return current;
      if (authority.parentSessionId === void 0) return void 0;
      const parent = this.sessionById(authority.parentSessionId);
      if (parent === void 0) return void 0;
      current = parent;
    }
    return void 0;
  }
  /** The fold index: number of clean `compaction/end` events in the log. */
  currentFold(session) {
    let folds = 0;
    for (let index = 0; index < session.seq; index += 1) {
      const event = session.eventAt(index);
      if (event?.type === "compaction/end") {
        const data = eventData(event);
        if (data?.["error"] === void 0) folds += 1;
      }
    }
    return folds;
  }
  /** Read the newest durable session-item state (cached by log length). */
  readItems(session) {
    const cached = this.cache.get(session);
    if (cached !== void 0 && cached.seq === session.seq) return cached.items;
    let items = EMPTY_SESSION_TOOL_ITEMS;
    for (let index = session.seq - 1; index >= 0; index -= 1) {
      const event = session.eventAt(index);
      if (event?.type !== STATE_EVENT) continue;
      items = readItemsFromPayload(event.data);
      break;
    }
    this.cache.set(session, { seq: session.seq, items });
    return items;
  }
  /** Append a complete post-change item state to the root session log. */
  appendItems(session, items) {
    session.append(STATE_EVENT, serializeItems(items), { ignorable: true });
    this.cache.set(session, { seq: session.seq, items });
  }
  /** Mark one session-created skill used in the current fold (no-op when unchanged). */
  markSkillUsed(scope, name2) {
    const root = this.rootSessionOf(scope);
    if (root === void 0) return;
    const items = this.readItems(root);
    const fold = this.currentFold(root);
    const index = items.skills.findIndex((item) => item.name === name2);
    if (index < 0) return;
    const skill = items.skills[index];
    if (skill === void 0 || skill.lastUsedFold === fold) return;
    const skills = [...items.skills];
    skills[index] = { ...skill, lastUsedFold: fold };
    this.appendItems(root, { skills, scripts: [...items.scripts] });
  }
  /** Mark one session-created script used in the current fold (no-op when unchanged). */
  markScriptUsed(scope, name2) {
    const root = this.rootSessionOf(scope);
    if (root === void 0) return;
    const items = this.readItems(root);
    const fold = this.currentFold(root);
    const index = items.scripts.findIndex((item) => item.name === name2);
    if (index < 0) return;
    const script = items.scripts[index];
    if (script === void 0 || script.lastUsedFold === fold) return;
    const scripts = [...items.scripts];
    scripts[index] = { ...script, lastUsedFold: fold };
    this.appendItems(root, { skills: [...items.skills], scripts });
  }
};
function asSession(session) {
  return session;
}

// src/prompt.ts
var PLANNER_SYSTEM_PROMPT = [
  "You optimize the model-facing tool surface of one root coding-agent session at a fold boundary.",
  "Return STRICT JSON only, no markdown fence, with exactly these keys:",
  '{"attach":string[],"detach":string[],"mcpMount":string[],"mcpUnmount":string[],"createSkill":[{"name":string,"description":string,"body":string}],"createScript":[{"name":string,"description":string,"language":string,"body":string,"readOnly":boolean}],"remove":string[],"note":string}',
  "Rules:",
  "- Attach/detach only enable/disable the listed on-demand tool groups. Never name built-in tools or static groups.",
  "- Mount/unmount only configured MCP servers listed in mcpServers; do not invent ids.",
  "- Session-created skills/scripts are the ONLY things you may create or remove; names must be unique kebab-case.",
  "- Only remove entries listed in sessionSkills or sessionScripts; never touch global/user skills or built-in tools.",
  "- Respect caps: total session-created items after the plan must be <= caps.maxItems; respect description/body caps and caps.languages; keep bodies compact and practical (they are loaded only on demand).",
  "- When permission.restrictive is true, plan ONLY attach/detach (and MCP attach/detach): no create/remove.",
  "- Prefer no change when the surface already fits the task. Keep the note one short sentence."
].join("\n");
function asRecord3(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function clip(text, max) {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 3))}...`;
}
function contentText(content) {
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    const record = asRecord3(block);
    if (record?.["type"] === "text" && typeof record["text"] === "string") parts.push(record["text"]);
  }
  return parts.join("\n").trim();
}
function readFoldSummary(session) {
  for (let index = session.seq - 1; index >= 0; index -= 1) {
    const event = session.eventAt(index);
    if (event === void 0) continue;
    if (event.type === "compaction/summary") {
      const data = eventData(event);
      const summary = data?.["summary"];
      const text = Array.isArray(summary) ? contentText(summary) : typeof data?.["text"] === "string" ? data["text"] : "";
      if (text !== "") return text;
    } else if (event.type === "state/checkpoint") {
      const data = eventData(event);
      if (typeof data?.["text"] === "string" && data["text"].trim() !== "") return data["text"];
    } else if (event.type === "context/keeper-block") {
      const data = eventData(event);
      const version = asRecord3(data?.["version"]);
      const body = typeof version?.["body"] === "string" ? version["body"] : typeof data?.["body"] === "string" ? data["body"] : "";
      if (body.trim() !== "") return body;
    }
  }
  return "";
}
function readLastUserMessages(session, limit, maxChars) {
  const out = [];
  for (let index = session.seq - 1; index >= 0 && out.length < limit; index -= 1) {
    const event = session.eventAt(index);
    if (event?.type !== "user/message") continue;
    const data = eventData(event);
    const source = asRecord3(data?.["source"]);
    if (source?.["kind"] !== "user") continue;
    const text = contentText(data?.["content"]);
    if (text === "") continue;
    out.push({ seq: event.seq ?? index, text: clip(text, maxChars) });
  }
  return out.reverse();
}
function readRecentToolCalls(session, recentTurns) {
  const counts = {};
  let turnsSeen = 0;
  for (let index = session.seq - 1; index >= 0; index -= 1) {
    const event = session.eventAt(index);
    if (event === void 0) continue;
    if (event.type === "turn/end") {
      turnsSeen += 1;
      if (turnsSeen > recentTurns) break;
      continue;
    }
    if (event.type !== "tool/call") continue;
    const data = eventData(event);
    const name2 = data?.["name"];
    if (typeof name2 === "string" && name2 !== "") counts[name2] = (counts[name2] ?? 0) + 1;
  }
  return counts;
}
function seatOfAgent(agent) {
  try {
    const events = agent.session.ownEvents?.() ?? [];
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type !== "subagent/descriptor") continue;
      const label = asRecord3(event.data)?.["label"];
      return seatOfDescriptorLabel(typeof label === "string" ? label : void 0) ?? (typeof agent.session.header.agentPreset === "string" ? agent.session.header.agentPreset : "orchestrator");
    }
  } catch {
  }
  return typeof agent.session.header.agentPreset === "string" ? agent.session.header.agentPreset : "orchestrator";
}
function readPermissionMode(ctx, session) {
  const service = ctx.get("permissionPresets");
  let servicePreset = "";
  try {
    const value = service?.current?.(session);
    if (typeof value === "string") servicePreset = value;
  } catch {
    servicePreset = "";
  }
  const presetEvent = eventData(latestEvent(session, "permission/preset"))?.["preset"];
  const sandboxEvent = eventData(latestEvent(session, "sandbox/mode"))?.["mode"];
  const approvalEvent = eventData(latestEvent(session, "approval/policy"))?.["policy"];
  const planEvent = eventData(latestEvent(session, "plan/mode"))?.["active"];
  const shell = ctx.get("shell");
  const approval = ctx.get("approval");
  const preset = servicePreset || (typeof presetEvent === "string" ? presetEvent : "");
  const sandbox = typeof sandboxEvent === "string" ? sandboxEvent : typeof shell?.sandboxMode === "string" ? shell.sandboxMode : "";
  const approvalPolicy = typeof approvalEvent === "string" ? approvalEvent : typeof approval?.config?.policy === "string" ? approval.config.policy : "";
  const planActive = planEvent === true;
  const restrictive = planActive || sandbox === "read-only" || /(^|[-_\s])(read-?only|sandbox|plan)([-_\s]|$)/iu.test(preset);
  return {
    preset,
    sandbox,
    approval: approvalPolicy,
    planActive,
    restrictive
  };
}
function attachedGroupsOf(ctx, agent, catalog) {
  const seat = seatOfAgent(agent);
  try {
    const projections = ctx.get("sessionProjections");
    const state = projections?.stateOf?.(agent.session, "toolGroups");
    if (state?.attached != null) return [...state.attached];
  } catch {
  }
  return preAttachFor(catalog, seat);
}
async function buildPlannerInput(ctx, agent, settings, tools, fold) {
  const session = agent.session;
  const document = readOrchestrationDocument(ctx.get("settings"));
  const catalog = resolveToolGroups(document);
  const seat = seatOfAgent(agent);
  const attached = attachedGroupsOf(ctx, agent, catalog);
  const attachedSet = new Set(attached);
  const recentToolCalls = readRecentToolCalls(session, settings.recentTurns);
  const toolGroups = catalog.groups.filter((group) => groupVisibleTo(group, seat) || groupAllowedForSeat(catalog, group, seat)).map((group) => {
    let callCount = 0;
    for (const [toolName, count] of Object.entries(recentToolCalls)) {
      if (group.members.some((member) => toolMemberMatches(member, toolName))) callCount += count;
    }
    const isAttached = group.mode === "static" ? group.enabled && groupAllowedForSeat(catalog, group, seat) : attachedSet.has(group.id);
    return {
      id: group.id,
      label: group.label,
      purpose: group.purpose,
      mode: group.mode,
      enabled: group.enabled,
      attached: isAttached,
      callCount,
      memberCount: group.members.length
    };
  });
  const mcpService = ctx.get("mcpMounts");
  let mcpServers;
  if (typeof mcpService?.list === "function") {
    try {
      const rows = mcpService.list(session);
      if (Array.isArray(rows)) {
        mcpServers = rows.map((row) => ({
          id: typeof row.id === "string" ? row.id : "",
          state: typeof row.state === "string" ? row.state : "unknown",
          mode: typeof row.mode === "string" ? row.mode : "always-on",
          enabled: row.enabled === true,
          toolCount: typeof row.toolCount === "number" ? row.toolCount : 0
        })).filter((row) => row.id !== "");
      }
    } catch {
      mcpServers = void 0;
    }
  }
  let globalSkills = [];
  try {
    const skills = ctx.get("skills");
    if (typeof skills?.list === "function") {
      const rows = await skills.list({ scope: agent });
      const sessionNames = new Set(tools.skills.map((item) => item.name));
      globalSkills = rows.filter((row) => typeof row.name === "string" && typeof row.description === "string" && !sessionNames.has(row.name)).map((row) => ({
        name: row.name,
        description: clip(row.description, Math.min(160, settings.maxDescriptionChars)),
        source: typeof row.source === "string" ? row.source : "global"
      }));
    }
  } catch {
    globalSkills = [];
  }
  const itemRows = (items) => items.map((item) => {
    const unusedFolds = Math.max(0, fold - item.lastUsedFold);
    return {
      name: item.name,
      description: clip(item.description, Math.min(160, settings.maxDescriptionChars)),
      unusedFolds,
      stale: settings.staleFolds > 0 && unusedFolds >= settings.staleFolds,
      bodyChars: item.body.length
    };
  });
  let toolCount = 0;
  let schemaChars = 0;
  try {
    const toolsService = ctx.get("tools");
    const schemas = toolsService?.schemas?.(agent) ?? [];
    toolCount = schemas.length;
    schemaChars = JSON.stringify(schemas).length;
  } catch {
  }
  const permission = readPermissionMode(ctx, session);
  const foldSummary = clip(readFoldSummary(session), settings.maxSummaryChars);
  const lastUserMessages = readLastUserMessages(session, settings.recentMessages, settings.maxMessageChars);
  return {
    foldSummary,
    lastUserMessages,
    currentSurface: { toolCount, schemaChars, recentToolCalls },
    toolGroups,
    attachedGroups: attached,
    mcpServers: mcpServers ?? [],
    mcpAvailable: mcpServers !== void 0,
    globalSkills,
    sessionSkills: itemRows(tools.skills),
    sessionScripts: itemRows(tools.scripts),
    staleFolds: settings.staleFolds,
    permission,
    caps: {
      maxItems: settings.maxItems,
      maxDescriptionChars: settings.maxDescriptionChars,
      maxSkillBodyChars: settings.maxSkillBodyChars,
      maxScriptBodyChars: settings.maxScriptBodyChars,
      languages: settings.languages,
      allowCreate: !permission.restrictive
    }
  };
}
function parseRouteString(route) {
  const trimmed = route.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return void 0;
  const provider = trimmed.slice(0, slash).trim();
  const model = trimmed.slice(slash + 1).trim();
  if (provider === "" || model === "") return void 0;
  return { provider, model };
}
function resolvePlannerRoute(ctx, agent, settings) {
  if (settings.route !== "") return parseRouteString(settings.route);
  try {
    const current = agent.model?.current?.();
    if (current !== void 0 && typeof current.provider === "string" && current.provider !== "" && typeof current.model === "string" && current.model !== "") {
      return {
        provider: current.provider,
        model: current.model,
        ...typeof current.chain === "string" && current.chain !== "" ? { chain: current.chain } : {}
      };
    }
  } catch {
  }
  try {
    const projections = ctx.get("sessionProjections");
    const state = projections?.stateOf?.(agent.session, "modelSelection");
    const chosen = state?.next ?? state?.lastUsed ?? void 0;
    if (chosen !== void 0 && typeof chosen["provider"] === "string" && chosen["provider"] !== "" && typeof chosen["model"] === "string" && chosen["model"] !== "") {
      return {
        provider: chosen["provider"],
        model: chosen["model"],
        ...typeof chosen["chain"] === "string" && chosen["chain"] !== "" ? { chain: chosen["chain"] } : {}
      };
    }
  } catch {
  }
  const options = agent.options;
  const provider = options?.["provider"];
  const model = options?.["model"];
  if (typeof provider === "string" && provider !== "" && typeof model === "string" && model !== "") {
    const chain = options?.["chain"];
    return {
      provider,
      model,
      ...typeof chain === "string" && chain !== "" ? { chain } : {}
    };
  }
  return void 0;
}
var PlannerAttemptTimeout = class extends Error {
  category;
  constructor(category, message) {
    super(message);
    this.name = "PlannerAttemptTimeout";
    this.category = category;
  }
};
function swallowAbandoned(promise) {
  try {
    void promise?.catch(() => void 0);
  } catch {
  }
}
function resolvePlannerLinks(ctx, route) {
  const primary = {
    provider: route.provider,
    model: route.model,
    ...route.reasoningEffort === void 0 ? {} : { reasoningEffort: route.reasoningEffort }
  };
  if (route.chain === void 0) return [primary];
  const service = ctx.get("modelChains");
  let groupLinks = [];
  try {
    groupLinks = service?.resolve?.(route.chain)?.links ?? [];
  } catch {
    groupLinks = [];
  }
  const links = [primary];
  const seen = /* @__PURE__ */ new Set([`${route.provider}/${route.model}`]);
  for (const link of groupLinks) {
    if (typeof link?.provider !== "string" || link.provider.length === 0 || typeof link.model !== "string" || link.model.length === 0) continue;
    const key = `${link.provider}/${link.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const effort = typeof link.effort === "string" && link.effort.length > 0 ? link.effort : route.reasoningEffort;
    links.push({
      provider: link.provider,
      model: link.model,
      ...effort === void 0 ? {} : { reasoningEffort: effort }
    });
  }
  return links;
}
async function runPlannerLink(ctx, input, link, settings) {
  const llm = ctx.get("llm");
  if (typeof llm?.stream !== "function") throw new Error("llm service is unavailable");
  const controller = new AbortController();
  const options = {
    provider: link.provider,
    model: link.model,
    ...link.reasoningEffort === void 0 ? {} : { reasoningEffort: link.reasoningEffort },
    system: PLANNER_SYSTEM_PROMPT,
    maxTokens: settings.maxOutputTokens,
    temperature: 0,
    signal: controller.signal,
    messages: [createUserMessage({
      content: [{ type: "text", text: JSON.stringify(input) }],
      source: { kind: "user" }
    })]
  };
  const iterator = llm.stream(options)[Symbol.asyncIterator]();
  const assembler = new BlockAssembler();
  let first = true;
  const startedAt = performance.now();
  try {
    for (; ; ) {
      const elapsed = performance.now() - startedAt;
      const totalRemaining = settings.timeoutMs - elapsed;
      if (totalRemaining <= 0) {
        throw new PlannerAttemptTimeout("timeout", `planner attempt timeout after ${String(settings.timeoutMs)}ms`);
      }
      let limit = first ? settings.firstByteTimeoutMs : settings.idleTimeoutMs;
      let label = first ? "first byte" : "idle";
      let category = first ? "timeout" : "idle";
      if (limit <= 0 || limit > totalRemaining) {
        limit = totalRemaining;
        label = "attempt";
        category = "timeout";
      }
      let timer;
      let expired = false;
      const next = iterator.next();
      const guard = next.catch((error) => {
        if (expired) return { done: true, value: void 0 };
        throw error;
      });
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(new PlannerAttemptTimeout(
            category,
            `planner ${label} timeout after ${String(Math.max(1, Math.round(limit)))}ms`
          ));
        }, Math.max(1, limit));
      });
      let result;
      try {
        result = await Promise.race([guard, deadline]);
      } catch (error) {
        if (error instanceof PlannerAttemptTimeout) {
          controller.abort(error);
          swallowAbandoned(next);
          try {
            swallowAbandoned(iterator.return?.(void 0));
          } catch {
          }
        }
        throw error;
      } finally {
        if (timer !== void 0) clearTimeout(timer);
      }
      if (result.done) break;
      first = false;
      assembler.push(result.value);
    }
  } finally {
    controller.abort("planner attempt finished");
  }
  const finish = assembler.finish;
  if (finish?.kind === "error" || finish?.kind === "aborted") {
    throw new Error(finish.failure?.message ?? `planner stream ended ${finish.kind}`);
  }
  if (finish?.kind === "max-tokens") throw new Error("planner output reached maxTokens");
  if (finish?.kind === "tool-calls") throw new Error("planner unexpectedly requested a tool");
  const blocks = assembler.blocks();
  const text = blocks.filter((block) => block.type === "text" && typeof block.text === "string").map((block) => block.text).join("").trim();
  if (text === "") throw new Error("planner returned an empty response");
  return text;
}
function createLlmPlanner(ctx, settings) {
  return async (input, route) => {
    const llm = ctx.get("llm");
    if (typeof llm?.stream !== "function") throw new Error("llm service is unavailable");
    const links = resolvePlannerLinks(ctx, route);
    const reasons = [];
    const rounds = Math.max(1, Math.floor(settings.failoverRounds ?? 2));
    for (let round = 0; round < rounds; round += 1) {
      for (const link of links) {
        try {
          return await runPlannerLink(ctx, input, link, settings);
        } catch (error) {
          const detail = (error instanceof Error ? error.message : String(error)).replace(/\s+/gu, " ").trim();
          reasons.push(`${link.provider}/${link.model}${rounds > 1 ? ` round ${String(round + 1)}` : ""}: ${detail}`);
        }
      }
    }
    throw new Error(`tool-optimization planner failed on every link: ${reasons.join("; ")}`);
  };
}

// src/index.ts
var name = "enpoi-tool-optimization";
var inject = ["tools"];
var Config = Schema.object({});
var OPTIMIZE_TOOLS_TOOL = "optimize_tools";
var RUN_SESSION_SCRIPT_TOOL = "run_session_script";
var SESSION_SKILL_PROVIDER = "enpoi-session-skills";
var ROOT_SEATS = /* @__PURE__ */ new Set(["orchestrator", "sysadmin", "creator"]);
function toolGroupControlHandler(ctx, agent) {
  const registry = globalThis[Symbol.for("dsh.enpoi.toolGroupControl")];
  const root = ctx[Context.root] ?? ctx;
  const handlers = registry?.get(root);
  if (handlers === void 0) return void 0;
  const preset = typeof agent.session.header.agentPreset === "string" && agent.session.header.agentPreset !== "" ? agent.session.header.agentPreset : seatOfAgent(agent);
  return handlers.get(preset) ?? handlers.get(seatOfAgent(agent));
}
function schemaStats(ctx, agent) {
  try {
    const tools = ctx.get("tools");
    const schemas = tools?.schemas?.(agent) ?? [];
    return { count: schemas.length, chars: JSON.stringify(schemas).length };
  } catch {
    return { count: 0, chars: 0 };
  }
}
function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
function scriptCommand(language, body) {
  switch (language.toLowerCase()) {
    case "bash":
    case "sh":
    case "shell":
      return { command: body };
    case "node":
    case "javascript":
    case "js":
      return { command: `node --input-type=module -e ${shellQuote(body)}` };
    case "python":
    case "python3":
      return { command: `python3 -c ${shellQuote(body)}` };
    default:
      return { error: `unsupported script language "${language}"` };
  }
}
function resultText(result) {
  const record = result !== null && typeof result === "object" ? result : void 0;
  const content = record?.["content"];
  if (!Array.isArray(content)) return "";
  return content.map((block) => {
    const entry = block !== null && typeof block === "object" ? block : void 0;
    return entry?.["type"] === "text" && typeof entry["text"] === "string" ? entry["text"] : "";
  }).filter((text) => text !== "").join("\n");
}
function apply(ctx, _config = {}, seams = {}) {
  const storeCtx = ctx;
  const store = new SessionToolStore(storeCtx);
  const now = seams.now ?? (() => Date.now());
  const schedule = seams.schedule ?? ((task) => {
    setImmediate(task);
  });
  const logLine = seams.log ?? ((line) => {
    process.stderr.write(`[enpoi-tool-optimization] ${line}
`);
  });
  const liveAgents = /* @__PURE__ */ new Map();
  const pendingNextTurn = /* @__PURE__ */ new Set();
  const optimizeRestrictions = /* @__PURE__ */ new Map();
  let invalidateSkills;
  let providerRegistered = false;
  const settings = () => readToolOptimizationSettings(readOrchestrationDocument2(storeCtx.get("settings")));
  const agentOf = (sessionId) => {
    const direct = liveAgents.get(sessionId);
    if (direct !== void 0) return direct;
    const agents = storeCtx.get("agents");
    const live = agents?.get?.(sessionId);
    if (live !== void 0) {
      liveAgents.set(live.id ?? live.session.id, live);
      store.noteSession(live.session);
      return live;
    }
    return void 0;
  };
  const noteAgent = (agent) => {
    if (agent === null || typeof agent !== "object") return void 0;
    const candidate = agent;
    if (candidate.session === void 0 || typeof candidate.session !== "object") return void 0;
    const id = candidate.session.id;
    if (typeof id === "string" && id !== "") {
      liveAgents.set(id, candidate);
      store.noteSession(candidate.session);
    }
    return candidate;
  };
  const reportFailure = (kind, message, session) => {
    try {
      logLine(`tool-optimization/${kind}: ${message}`);
    } catch {
    }
    try {
      const diagnostics = storeCtx.get("diagnostics");
      diagnostics?.report?.({ kind: `tool-optimization/${kind}`, message });
    } catch {
    }
    if (session !== void 0) {
      try {
        session.append(TELEMETRY_EVENT, {
          version: 1,
          ok: false,
          reason: message,
          at: now()
        }, { ignorable: true });
      } catch {
      }
    }
  };
  const appendTelemetry = (session, payload) => {
    try {
      session.append(TELEMETRY_EVENT, { version: 1, at: now(), ...payload }, { ignorable: true });
    } catch (error) {
      logLine(`telemetry append failed: ${String(error)}`);
    }
  };
  const mcpRowsOf = (sessionLike) => {
    const service2 = storeCtx.get("mcpMounts");
    if (typeof service2?.list !== "function") return void 0;
    try {
      const rows = service2.list(sessionLike);
      if (!Array.isArray(rows)) return void 0;
      return rows.filter((row) => typeof row.id === "string").map((row) => ({
        id: row.id,
        state: typeof row.state === "string" ? row.state : "unknown"
      }));
    } catch {
      return void 0;
    }
  };
  const globalSkillNamesOf = async (agent, sessionSkillNames) => {
    const names = /* @__PURE__ */ new Set();
    try {
      const skills = storeCtx.get("skills");
      if (typeof skills?.list === "function") {
        const rows = await skills.list({ scope: agent });
        for (const row of rows) {
          if (typeof row.name === "string" && !sessionSkillNames.has(row.name)) names.add(row.name);
        }
      }
    } catch {
    }
    return names;
  };
  const builtinToolNamesOf = () => {
    const names = /* @__PURE__ */ new Set();
    try {
      const tools2 = storeCtx.get("tools");
      const defs = tools2?.definitions?.() ?? tools2?.schemas?.() ?? [];
      for (const def of defs) if (typeof def.name === "string") names.add(def.name);
    } catch {
    }
    return names;
  };
  const buildSkillProvider = () => ({
    name: SESSION_SKILL_PROVIDER,
    list(options) {
      const root = store.rootSessionOf(options?.scope);
      if (root === void 0) return Promise.resolve([]);
      const items = store.readItems(root);
      return Promise.resolve(items.skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        invocation: { modelInvocable: true, userInvocable: true },
        source: "session",
        provider: SESSION_SKILL_PROVIDER,
        rank: 20,
        locator: { rootId: root.id, name: skill.name }
      })));
    },
    get(candidate, options) {
      const root = store.rootSessionOf(options?.scope);
      const name2 = typeof candidate?.locator === "object" && candidate.locator !== null ? candidate.locator.name : candidate?.name;
      if (root === void 0 || typeof name2 !== "string") return Promise.resolve(void 0);
      const skill = store.readItems(root).skills.find((item) => item.name === name2);
      if (skill === void 0) return Promise.resolve(void 0);
      return Promise.resolve({
        name: skill.name,
        description: skill.description,
        invocation: { modelInvocable: true, userInvocable: true },
        source: "session",
        provider: SESSION_SKILL_PROVIDER,
        rank: 20,
        content: skill.body,
        metadata: { rootSessionId: root.id }
      });
    }
  });
  const registerWithSkillsService = (skills) => {
    if (providerRegistered || typeof skills?.registerProvider !== "function") return;
    providerRegistered = true;
    try {
      skills.registerProvider((control) => {
        invalidateSkills = control.invalidate;
        return buildSkillProvider();
      });
    } catch (error) {
      providerRegistered = false;
      logLine(`session skill provider registration failed: ${String(error)}`);
    }
  };
  const skillsNow = storeCtx.get("skills");
  if (skillsNow !== void 0) registerWithSkillsService(skillsNow);
  else {
    try {
      const inject2 = ctx.inject;
      inject2?.(["skills"], (scope) => {
        registerWithSkillsService(scope.get("skills"));
      });
    } catch {
    }
  }
  const optimizeEligible = (agent) => {
    if (!isRootSession(agent.session)) return false;
    const preset = typeof agent.session.header.agentPreset === "string" && agent.session.header.agentPreset !== "" ? agent.session.header.agentPreset : void 0;
    if (preset === void 0) return true;
    return ROOT_SEATS.has(preset);
  };
  const releaseOptimizeRestriction = (key) => {
    const record = optimizeRestrictions.get(key);
    if (record === void 0) return;
    optimizeRestrictions.delete(key);
    try {
      record.dispose();
    } catch {
    }
  };
  const syncOptimizeToolVisibility = (agent) => {
    const key = agent.session.id;
    const eligible = optimizeEligible(agent);
    if (eligible) {
      releaseOptimizeRestriction(key);
      return;
    }
    if (optimizeRestrictions.has(key)) return;
    try {
      const agentCtx = agent.ctx;
      let dispose;
      let ownedScope;
      if (typeof agentCtx?.tools?.restrict === "function") {
        dispose = agentCtx.tools.restrict({ deny: [OPTIMIZE_TOOLS_TOOL] });
      } else {
        ownedScope = createScope(ctx, agent);
        const scopedTools = ownedScope.ctx.get("tools") ?? ownedScope.ctx.tools;
        if (typeof scopedTools?.restrict === "function") dispose = scopedTools.restrict({ deny: [OPTIMIZE_TOOLS_TOOL] });
        if (dispose === void 0) void ownedScope.dispose();
      }
      const scopeToDispose = ownedScope;
      if (dispose !== void 0) {
        optimizeRestrictions.set(key, {
          dispose: () => {
            dispose();
            if (scopeToDispose !== void 0) void scopeToDispose.dispose();
          }
        });
      }
    } catch (error) {
      logLine(`optimize_tools visibility restriction failed for ${key}: ${String(error)}`);
    }
  };
  const runOptimization = async (agent, options) => {
    const startedAt = now();
    const session = agent.session;
    const effectiveSettings = settings();
    if (!effectiveSettings.enabled) {
      return { ok: false, changed: false, summary: "", reason: "tool optimization is disabled", notice: "" };
    }
    if (!isRootSession(session)) {
      return { ok: false, changed: false, summary: "", reason: "tool optimization runs only on root sessions", notice: "" };
    }
    const before = schemaStats(storeCtx, agent);
    const document = readOrchestrationDocument2(storeCtx.get("settings"));
    const catalog = resolveToolGroups(document);
    const seat = seatOfAgent(agent);
    let attached;
    try {
      const projections = storeCtx.get("sessionProjections");
      const state = projections?.stateOf?.(session, "toolGroups");
      attached = state?.attached != null ? [...state.attached] : preAttachFor(catalog, seat);
    } catch {
      attached = preAttachFor(catalog, seat);
    }
    const existing = store.readItems(session);
    const currentFold = store.currentFold(session);
    const permission = readPermissionMode(storeCtx, session);
    const mcpRows = mcpRowsOf(session);
    const globalSkillNames = await globalSkillNamesOf(agent, new Set(existing.skills.map((item) => item.name)));
    const builtinToolNames = builtinToolNamesOf();
    let rawPlan;
    let routeUsed;
    if (options.plan !== void 0) {
      rawPlan = options.plan;
    } else {
      routeUsed = resolvePlannerRoute(storeCtx, agent, effectiveSettings);
      if (routeUsed === void 0) {
        throw new PlanRefusal(effectiveSettings.route !== "" ? `toolOptimization.route "${effectiveSettings.route}" is not a provider/model route` : "no session route is available for the optimizer model call");
      }
      const input = await buildPlannerInput(storeCtx, agent, effectiveSettings, existing, currentFold);
      const planner = seams.planner ?? createLlmPlanner(storeCtx, effectiveSettings);
      rawPlan = await planner(input, routeUsed);
    }
    const parsed = parsePlan(rawPlan);
    const validated = validatePlan(parsed, {
      settings: effectiveSettings,
      catalog,
      seat,
      attached,
      mcpRows,
      existing,
      globalSkillNames,
      builtinToolNames,
      restrictive: permission.restrictive,
      permissionMode: permission.preset || permission.sandbox || "restrictive",
      currentFold
    });
    const routeLabel = routeUsed === void 0 ? "" : `${routeUsed.provider}/${routeUsed.model}`;
    if (options.dryRun === true) {
      return {
        ok: true,
        changed: validated.changed,
        summary: validated.summary,
        reason: "",
        notice: validated.changed ? renderNotice(validated.summary, parsed.note) : "",
        plan: parsed,
        ...routeLabel === "" ? {} : { route: routeLabel },
        metrics: {
          beforeTools: before.count,
          afterTools: before.count,
          beforeSchemaChars: before.chars,
          afterSchemaChars: before.chars
        }
      };
    }
    let after = before;
    if (validated.changed) {
      const sessionValue = asSession(session);
      const attachIds = validated.attachedAfter.filter((id) => !validated.attachedBefore.includes(id));
      const detachIds = validated.attachedBefore.filter((id) => !validated.attachedAfter.includes(id));
      const mcpService = storeCtx.get("mcpMounts");
      for (const id of validated.mcpMount) {
        if (typeof mcpService?.mount !== "function") throw new PlanRefusal("MCP mount service is unavailable");
        const outcome = await mcpService.mount(sessionValue, id);
        if (outcome?.ok !== true) throw new PlanRefusal(`MCP mount "${id}" failed: ${outcome?.reason ?? "unknown error"}`);
      }
      for (const id of validated.mcpUnmount) {
        if (typeof mcpService?.unmount !== "function") throw new PlanRefusal("MCP unmount service is unavailable");
        const outcome = await mcpService.unmount(sessionValue, id);
        if (outcome?.ok !== true) throw new PlanRefusal(`MCP unmount "${id}" failed: ${outcome?.reason ?? "unknown error"}`);
      }
      if (attachIds.length > 0 || detachIds.length > 0) {
        const handler = toolGroupControlHandler(storeCtx, agent);
        if (handler === void 0) throw new PlanRefusal("tool group control handler is unavailable for this session");
        const applied = await handler(agent, {
          ...attachIds.length > 0 ? { attach: attachIds } : {},
          ...detachIds.length > 0 ? { detach: detachIds } : {},
          rebuildPresentation: true
        });
        if (applied === void 0) throw new PlanRefusal("tool group control returned no applied set");
      }
      const itemsChanged = validated.nextItems.skills.length !== existing.skills.length || validated.nextItems.scripts.length !== existing.scripts.length || JSON.stringify(validated.nextItems) !== JSON.stringify(existing);
      if (itemsChanged) {
        store.appendItems(session, validated.nextItems);
        try {
          invalidateSkills?.();
        } catch {
        }
      }
      const notice = renderNotice(validated.summary, parsed.note);
      try {
        asSession(session).append("user/message", createUserMessage2({
          content: [{ type: "text", text: notice }],
          source: { kind: "tool-optimization", form: "notice", summary: "Tools optimized" }
        }), { surfaceOp: "append" });
      } catch (error) {
        logLine(`notice append failed: ${String(error)}`);
      }
      after = schemaStats(storeCtx, agent);
      const telemetryActions = {
        attach: attachIds,
        detach: detachIds,
        mcpMount: validated.mcpMount,
        mcpUnmount: validated.mcpUnmount,
        createSkill: parsed.createSkill.map((item) => item.name),
        createScript: parsed.createScript.map((item) => item.name),
        remove: parsed.remove
      };
      appendTelemetry(session, {
        ok: true,
        trigger: options.trigger,
        changed: true,
        route: routeLabel,
        beforeTools: before.count,
        afterTools: after.count,
        beforeSchemaChars: before.chars,
        afterSchemaChars: after.chars,
        durationMs: Math.max(0, now() - startedAt),
        permissionPreset: permission.preset,
        actions: telemetryActions,
        summary: validated.summary
      });
      return {
        ok: true,
        changed: true,
        summary: validated.summary,
        reason: "",
        notice,
        plan: parsed,
        ...routeLabel === "" ? {} : { route: routeLabel },
        metrics: {
          beforeTools: before.count,
          afterTools: after.count,
          beforeSchemaChars: before.chars,
          afterSchemaChars: after.chars
        }
      };
    }
    appendTelemetry(session, {
      ok: true,
      trigger: options.trigger,
      changed: false,
      route: routeLabel,
      beforeTools: before.count,
      afterTools: after.count,
      beforeSchemaChars: before.chars,
      afterSchemaChars: after.chars,
      durationMs: Math.max(0, now() - startedAt),
      permissionPreset: permission.preset,
      actions: { attach: [], detach: [], mcpMount: [], mcpUnmount: [], createSkill: [], createScript: [], remove: [] },
      summary: ""
    });
    return {
      ok: true,
      changed: false,
      summary: "",
      reason: "",
      notice: "",
      plan: parsed,
      ...routeLabel === "" ? {} : { route: routeLabel },
      metrics: {
        beforeTools: before.count,
        afterTools: after.count,
        beforeSchemaChars: before.chars,
        afterSchemaChars: after.chars
      }
    };
  };
  const runOptimizationSafe = async (agent, options) => {
    if (agent === void 0) {
      return { ok: false, changed: false, summary: "", reason: "no live agent for session", notice: "" };
    }
    try {
      return await runOptimization(agent, options);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      reportFailure("failed", reason, agent.session);
      return { ok: false, changed: false, summary: "", reason, notice: "" };
    }
  };
  const PLAN_PARAMETERS = {
    type: "object",
    additionalProperties: false,
    properties: {
      attach: { type: "array", items: { type: "string" }, description: "On-demand tool group ids to attach." },
      detach: { type: "array", items: { type: "string" }, description: "Attached on-demand tool group ids to detach." },
      mcpMount: { type: "array", items: { type: "string" }, description: "Configured MCP server ids to mount." },
      mcpUnmount: { type: "array", items: { type: "string" }, description: "Mounted MCP server ids to unmount." },
      createSkill: {
        type: "array",
        description: "Session-created skills (never global; bounded by the session item cap).",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            name: { type: "string" },
            description: { type: "string" },
            body: { type: "string" }
          },
          required: ["name", "description", "body"]
        }
      },
      createScript: {
        type: "array",
        description: "Session-created runnable scripts (run through the normal bash/permission pipeline).",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            name: { type: "string" },
            description: { type: "string" },
            language: { type: "string" },
            body: { type: "string" },
            readOnly: { type: "boolean" }
          },
          required: ["name", "description", "language", "body"]
        }
      },
      remove: { type: "array", items: { type: "string" }, description: "Names of session-created skills/scripts to remove." },
      note: { type: "string", description: "One short sentence shown in the logged notice." }
    }
  };
  const tools = storeCtx.get("tools");
  tools?.register?.({
    name: OPTIMIZE_TOOLS_TOOL,
    description: "Apply a bounded tool-surface plan to this session: attach/detach on-demand tool groups, mount/unmount configured MCP servers, and create/remove session-local skills/scripts. Built-in tools, static groups and global skills can never be changed. Use it when the current surface is clearly oversized or missing a family for the task ahead.",
    parameters: PLAN_PARAMETERS,
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          changed: { type: "boolean" },
          summary: { type: "string" },
          reason: { type: "string" }
        },
        required: ["ok", "changed", "summary", "reason"]
      },
      render: (_args, value) => [{
        type: "text",
        text: value.ok === true ? value.changed === true ? `Tools optimized: ${value.summary ?? ""}.` : "Tools already optimal: no change." : `optimize_tools refused: ${value.reason ?? "unknown reason"}`
      }]
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const agent = exec?.agent;
      if (agent === void 0) return { ok: false, changed: false, summary: "", reason: "optimize_tools requires a live session" };
      if (!optimizeEligible(agent)) {
        return { ok: false, changed: false, summary: "", reason: "optimize_tools is available only to root orchestrator/sysadmin/creator sessions" };
      }
      const result = await runOptimizationSafe(agent, { trigger: "manual", plan: args });
      return { ok: result.ok, changed: result.changed, summary: result.summary, reason: result.reason };
    }
  });
  tools?.register?.({
    name: RUN_SESSION_SCRIPT_TOOL,
    description: "Run a session-created script by name (scripts are visible to this session and its subagent children). The script runs through the normal bash permission/sandbox pipeline, exactly like calling bash yourself.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", description: "Session-created script name." }
      },
      required: ["name"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          name: { type: "string" },
          text: { type: "string" },
          reason: { type: "string" }
        },
        required: ["ok", "name", "text", "reason"]
      },
      render: (_args, value) => [{
        type: "text",
        text: value.ok === true ? value.text ?? "" : `run_session_script ${value.name ?? ""} failed: ${value.reason ?? "unknown error"}`
      }]
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const name2 = args !== null && typeof args === "object" ? args["name"] : void 0;
      if (typeof name2 !== "string" || name2.trim() === "") return { ok: false, name: "", text: "", reason: "name is required" };
      const agent = exec?.agent;
      if (agent === void 0) return { ok: false, name: name2, text: "", reason: "run_session_script requires a live session" };
      const root = store.rootSessionOf(agent);
      if (root === void 0) return { ok: false, name: name2, text: "", reason: "session lineage could not be resolved" };
      const script = store.readItems(root).scripts.find((item) => item.name === name2);
      if (script === void 0) return { ok: false, name: name2, text: "", reason: `session script "${name2}" not found` };
      store.markScriptUsed(agent, name2);
      const built = scriptCommand(script.language, script.body);
      if ("error" in built) return { ok: false, name: name2, text: "", reason: built.error };
      const toolsService = storeCtx.get("tools");
      if (typeof toolsService?.execute !== "function") return { ok: false, name: name2, text: "", reason: "tool execution service is unavailable" };
      try {
        const batch = await toolsService.execute({
          calls: [{
            id: `script-${String(now())}-${Math.random().toString(36).slice(2)}`,
            name: "bash",
            arguments: JSON.stringify({ command: built.command })
          }],
          signal: exec?.signal ?? new AbortController().signal,
          agent,
          ...exec?.toolSet === void 0 ? {} : { toolSet: exec.toolSet }
        });
        const result = batch.results?.[0]?.result;
        const text = resultText(result);
        const ok = result?.isError !== true;
        return { ok, name: name2, text, reason: ok ? "" : text || "script failed" };
      } catch (error) {
        return { ok: false, name: name2, text: "", reason: error instanceof Error ? error.message : String(error) };
      }
    }
  });
  try {
    ctx.on("tools/pre-execute", ((exec, next) => {
      if (exec?.name === OPTIMIZE_TOOLS_TOOL && exec.agent !== void 0 && !optimizeEligible(exec.agent)) {
        return Promise.resolve({
          kind: "deny",
          reason: "optimize_tools is available only to root orchestrator/sysadmin/creator sessions"
        });
      }
      if (exec?.name === "skill" && exec.agent !== void 0) {
        const raw = exec.arguments;
        const arg = raw !== null && typeof raw === "object" ? raw["name"] : void 0;
        if (typeof arg === "string" && arg !== "") store.markSkillUsed(exec.agent, arg);
      }
      return next();
    }), { prepend: true });
  } catch (error) {
    logLine(`pre-execute hook registration failed: ${String(error)}`);
  }
  const syncAllAgents = () => {
    for (const [id, agent] of liveAgents) {
      if (agent.session.id !== id) liveAgents.delete(id);
    }
    try {
      const agents = storeCtx.get("agents");
      for (const agent of agents?.list?.() ?? []) noteAgent(agent);
    } catch {
    }
    for (const agent of liveAgents.values()) syncOptimizeToolVisibility(agent);
  };
  try {
    ctx.on("agent/created", ((payload) => {
      const agent = noteAgent(payload?.agent);
      if (agent !== void 0) syncOptimizeToolVisibility(agent);
    }));
    ctx.on("agent/status", ((payload) => {
      if (payload?.status !== "running") return;
      const agent = noteAgent(payload?.agent);
      if (agent !== void 0) syncOptimizeToolVisibility(agent);
    }));
    ctx.on("agent/disposed", ((payload) => {
      const agent = payload?.agent;
      const id = agent?.session?.id ?? agent?.id;
      if (typeof id !== "string") return;
      liveAgents.delete(id);
      releaseOptimizeRestriction(id);
    }));
    ctx.on("skills/change", (() => {
    }));
  } catch (error) {
    logLine(`lifecycle hook registration failed: ${String(error)}`);
  }
  syncAllAgents();
  let pendingRetry = 0;
  try {
    ctx.on("session/event", ((sessionLike, event) => {
      const type = typeof event?.type === "string" ? event.type : "";
      store.noteSession(sessionLike);
      if (type === "agent-preset/selected") {
        const agent2 = agentOf(sessionLike.id);
        if (agent2 !== void 0) syncOptimizeToolVisibility(agent2);
        return;
      }
      if (type !== "compaction/end") return;
      const data = eventData(event);
      if (data?.["error"] !== void 0) return;
      if (!isRootSession(sessionLike)) return;
      const effective = settings();
      if (!effective.enabled) return;
      const agent = agentOf(sessionLike.id);
      if (agent === void 0) return;
      if (effective.trigger === "next-turn") {
        pendingNextTurn.add(sessionLike.id);
        return;
      }
      schedule(() => {
        if (pendingRetry > 100) return;
        pendingRetry += 1;
        void runOptimizationSafe(agentOf(sessionLike.id) ?? agent, { trigger: "after-fold" }).finally(() => {
          pendingRetry = Math.max(0, pendingRetry - 1);
        });
      });
    }));
    ctx.on("agent/pre-step", (async (payload, next) => {
      const agent = noteAgent(payload?.agent);
      if (agent !== void 0 && pendingNextTurn.has(agent.session.id)) {
        pendingNextTurn.delete(agent.session.id);
        await runOptimizationSafe(agent, { trigger: "next-turn" });
      }
      return next();
    }));
    ctx.on("session/disposed", ((session) => {
      if (typeof session?.id === "string") {
        pendingNextTurn.delete(session.id);
        store.forgetSession(session.id);
        liveAgents.delete(session.id);
        releaseOptimizeRestriction(session.id);
      }
    }));
  } catch (error) {
    logLine(`trigger hook registration failed: ${String(error)}`);
  }
  const service = {
    optimize: (agent, options) => runOptimizationSafe(noteAgent(agent), {
      trigger: options?.trigger ?? "manual",
      ...options?.plan === void 0 ? {} : { plan: options.plan },
      ...options?.dryRun === void 0 ? {} : { dryRun: options.dryRun }
    }),
    settings,
    state: (session) => {
      if (session === null || typeof session !== "object") return { skills: [], scripts: [] };
      const root = store.rootSessionOf(session) ?? session;
      return store.readItems(root);
    }
  };
  try {
    ctx.provide("toolOptimization", service);
  } catch {
  }
  logLine("mounted");
}
export {
  Config,
  OPTIMIZE_TOOLS_TOOL,
  RUN_SESSION_SCRIPT_TOOL,
  SESSION_SKILL_PROVIDER,
  apply,
  inject,
  name
};
