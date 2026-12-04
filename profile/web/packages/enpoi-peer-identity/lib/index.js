// src/index.ts
import { createHash } from "node:crypto";
import { getDshRuntimeVersion } from "@deepseek-ai/dsh-app-boot";
import Schema from "@deepseek-ai/schemastery";
var name = "enpoi-peer-identity";
var Config = Schema.object({
  presetId: Schema.string(),
  harnessVersion: Schema.string(),
  compositionId: Schema.string(),
  settingsRevision: Schema.string(),
  settingsNamespace: Schema.string()
});
function providesIdentityDetail(service) {
  return service !== void 0 && typeof service.describeDetail === "function" && typeof service.describeComposition === "function";
}
var PEER_IDENTITY_LIMITS = Object.freeze({
  maxToolNames: 128,
  maxToolNameLength: 128,
  maxMcpServers: 64,
  maxServerNameLength: 64,
  maxSettingsNamespaces: 64,
  maxNamespaceLength: 96,
  maxCompositionBundles: 32,
  maxBundleNameLength: 128,
  maxCompositionIdLength: 128,
  maxReleaseLength: 64,
  maxRevisionLength: 128
});
var HARNESS_VERSION = getDshRuntimeVersion();
var MCP_TOOL_PREFIX = "mcp__";
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value).filter(([, item]) => item !== void 0).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}
function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
function normalizedTools(schemas) {
  const rows = [];
  for (const schema of schemas) {
    if (typeof schema.name !== "string" || schema.name === "") return void 0;
    rows.push({
      name: schema.name,
      description: schema.description,
      parameters: schema.parameters,
      ...schema.deferLoading === true ? { deferLoading: true } : {}
    });
  }
  rows.sort((a, b) => a.name < b.name ? -1 : 1);
  return rows;
}
function readCore(ctx, sessionId, config) {
  const agents = ctx.get("agents");
  const sessions = ctx.get("sessions");
  const tools = ctx.get("tools");
  const agent = agents?.get?.(sessionId);
  const session = agent?.session;
  if (agent === void 0 || session === void 0) {
    void sessions?.get?.(sessionId);
    return { status: "unavailable", reason: "no-live-session" };
  }
  if (tools?.schemas === void 0) return { status: "unavailable", reason: "tools-unavailable" };
  let schemas;
  try {
    schemas = tools.schemas(agent);
  } catch {
    return { status: "unavailable", reason: "tool-scope-unavailable" };
  }
  if (!Array.isArray(schemas)) return { status: "unavailable", reason: "tool-scope-unavailable" };
  const normalized = normalizedTools(schemas);
  if (normalized === void 0) return { status: "unavailable", reason: "tool-schema-invalid" };
  if (normalized.length === 0) return { status: "unavailable", reason: "tool-scope-unavailable" };
  const headerPreset = session.header?.agentPreset;
  const presetId = typeof headerPreset === "string" && headerPreset !== "" ? headerPreset : config.presetId;
  if (presetId === void 0 || presetId === "") return { status: "unavailable", reason: "preset-unavailable" };
  return { presetId, tools: normalized };
}
function legacySummary(core, harnessVersion, configDigest) {
  const hash = sha256Hex(canonicalJson({
    presetId: core.presetId,
    harnessVersion,
    tools: core.tools,
    configDigest
  }));
  return { hash, toolNames: core.tools.map((row) => row.name) };
}
function resolveSettings(ctx, config) {
  if (config.settingsRevision !== void 0 && config.settingsRevision !== "") {
    return {
      status: "available",
      revision: config.settingsRevision,
      source: "configured",
      namespaces: [],
      scope: { kind: "configured-override" }
    };
  }
  const settings = ctx.get("settings");
  if (settings === void 0) return { status: "unavailable", reason: "settings-absent" };
  try {
    const wanted = config.settingsNamespace;
    let rows;
    if (wanted !== void 0 && wanted !== "") {
      const describeNamespace = settings.describeNamespace;
      const one = typeof describeNamespace === "function" ? describeNamespace.call(settings, wanted, { redactSecrets: true }) : settings.describe({ redactSecrets: true }).find((row) => row.ns === wanted);
      if (one === void 0) return { status: "unavailable", reason: "settings-namespace-absent" };
      rows = [one];
    } else {
      rows = settings.describe({ redactSecrets: true });
    }
    if (!Array.isArray(rows)) return { status: "unavailable", reason: "settings-read-failed" };
    const namespaces = [];
    for (const row of rows) {
      const ns = row.ns;
      if (typeof ns !== "string" || ns === "") return { status: "unavailable", reason: "settings-read-failed" };
      if (!Number.isSafeInteger(row.revision) || row.revision < 0) {
        return { status: "unavailable", reason: "settings-read-failed" };
      }
      namespaces.push({ ns, revision: row.revision });
    }
    namespaces.sort((a, b) => a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0);
    return {
      status: "available",
      revision: sha256Hex(canonicalJson(namespaces)),
      source: "settings.describe",
      namespaces,
      scope: {
        kind: "live-editable-namespaces",
        namespaceCount: namespaces.length,
        revisionScope: "process",
        resetsOnRestart: true
      }
    };
  } catch {
    return { status: "unavailable", reason: "settings-read-failed" };
  }
}
function observedMcpNamespaces(toolNames) {
  const seen = /* @__PURE__ */ new Set();
  for (const name2 of toolNames) {
    if (!name2.startsWith(MCP_TOOL_PREFIX)) continue;
    const rest = name2.slice(MCP_TOOL_PREFIX.length);
    const separator = rest.indexOf("__");
    if (separator <= 0) continue;
    seen.add(rest.slice(0, separator));
  }
  return [...seen].sort();
}
function mcpStateOf(status) {
  switch (status.state) {
    case "connected":
    case "connecting":
    case "reconnecting":
    case "closed":
    case "waiting-credentials":
    case "waiting-authorization":
    case "disabled":
      return status.state;
    case "failed":
      if (status.reason === "load") return "failed-load";
      if (status.reason === "cleanup") return "failed-cleanup";
      return "failed-connection";
    default:
      return "unknown";
  }
}
function resolveMcp(ctx, toolNames) {
  const observed = observedMcpNamespaces(toolNames);
  const manager = ctx.get("mcpManager");
  if (manager === void 0 || typeof manager.list !== "function") {
    return { status: "unavailable", reason: "mcp-manager-absent", observed };
  }
  let views;
  try {
    views = manager.list();
  } catch {
    return { status: "unavailable", reason: "mcp-manager-read-failed", observed };
  }
  if (!Array.isArray(views)) return { status: "unavailable", reason: "mcp-manager-read-failed", observed };
  const configured = views.map((view) => ({
    name: view.name,
    configured: view.configured,
    usable: view.status.state === "connected",
    state: mcpStateOf(view.status)
  }));
  configured.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return { status: "available", configured, observed };
}
function resolveCompositionPresetId(ctx, config) {
  if (config.presetId !== void 0 && config.presetId !== "") return config.presetId;
  const registry = ctx.get("agentPresets");
  const defaultId = registry?.defaultId;
  return typeof defaultId === "string" && defaultId !== "" ? defaultId : void 0;
}
function computeCompositionProfile(input) {
  const composition = {
    id: input.composition.status === "available" ? input.composition.id : null,
    release: input.composition.release,
    bundles: input.composition.bundles ?? []
  };
  return {
    hash: sha256Hex(canonicalJson({
      presetId: input.presetId,
      harnessVersion: input.harnessVersion,
      composition,
      configDigest: input.configDigest
    })),
    presetId: input.presetId
  };
}
function resolveComposition(ctx, config) {
  const release = config.harnessVersion ?? HARNESS_VERSION;
  const profile = ctx.get("profileContext");
  const bundles = profile === void 0 || !Array.isArray(profile.startedBundles) ? void 0 : profile.startedBundles.filter((bundle) => bundle !== "").slice().sort();
  const configured = config.compositionId;
  const profileName = profile !== void 0 && profile.name !== "" ? profile.name : void 0;
  const id = configured !== void 0 && configured !== "" ? configured : profileName;
  const present = bundles === void 0 || bundles.length === 0 ? {} : { bundles };
  if (id === void 0) {
    return {
      status: "unavailable",
      reason: profile === void 0 ? "profile-context-absent" : "composition-id-absent",
      release,
      ...present
    };
  }
  return { status: "available", id, release, ...present };
}
function computeEffectiveSurfaceDigest(input) {
  const composition = {
    id: input.composition.status === "available" ? input.composition.id : null,
    release: input.composition.release,
    bundles: input.composition.bundles ?? []
  };
  const mcp = {
    configured: input.mcp.status === "available" ? input.mcp.configured.filter((row) => row.configured).map((row) => row.name).sort() : null,
    observed: input.mcp.observed
  };
  const settings = input.settings.status === "available" ? { revision: input.settings.revision, source: input.settings.source, scope: input.settings.scope } : { revision: null, reason: input.settings.reason };
  return sha256Hex(canonicalJson({
    hash: input.hash,
    configDigest: input.configDigest,
    presetId: input.presetId,
    harnessVersion: input.harnessVersion,
    toolDigest: input.toolDigest,
    composition,
    mcp,
    settings
  }));
}
function boundLimit(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
function boundNames(values, maxCount, maxLength) {
  const count = boundLimit(maxCount);
  const length = boundLimit(maxLength);
  const bounded = [];
  let truncated = values.length > count;
  for (const value of values.slice(0, count)) {
    if (value.length > length) {
      bounded.push(value.slice(0, length));
      truncated = true;
    } else {
      bounded.push(value);
    }
  }
  return { values: bounded, truncated };
}
function truncateName(value, maxLength) {
  const length = boundLimit(maxLength);
  return value.length > length ? value.slice(0, length) : value;
}
function wireComposition(composition, limits) {
  const bundles = boundNames(composition.bundles ?? [], limits.maxCompositionBundles, limits.maxBundleNameLength);
  const release = truncateName(composition.release, limits.maxReleaseLength);
  if (composition.status === "available") {
    const id = boundNames([composition.id], 1, limits.maxCompositionIdLength);
    return {
      status: "available",
      id: id.values[0] ?? "",
      idTruncated: id.truncated,
      release,
      bundles: bundles.values,
      bundlesTruncated: bundles.truncated
    };
  }
  return {
    status: "unavailable",
    reason: composition.reason,
    release,
    bundles: bundles.values,
    bundlesTruncated: bundles.truncated
  };
}
function wireMcp(mcp, limits) {
  const observed = boundNames(mcp.observed, limits.maxMcpServers, limits.maxServerNameLength);
  if (mcp.status === "available") {
    const count = boundLimit(limits.maxMcpServers);
    const configured = mcp.configured.slice(0, count).map((row) => ({
      name: truncateName(row.name, limits.maxServerNameLength),
      configured: row.configured,
      usable: row.usable,
      state: row.state
    }));
    const truncated = mcp.configured.length > count || mcp.configured.some((row) => row.name.length > limits.maxServerNameLength);
    return {
      status: "available",
      observed: observed.values,
      observedTruncated: observed.truncated,
      configured,
      configuredTruncated: truncated
    };
  }
  return {
    status: "unavailable",
    reason: mcp.reason,
    observed: observed.values,
    observedTruncated: observed.truncated
  };
}
function wireSettings(settings, limits) {
  if (settings.status !== "available") {
    return { status: "unavailable", reason: settings.reason };
  }
  const count = boundLimit(limits.maxSettingsNamespaces);
  const namespaces = settings.namespaces.slice(0, count).map((row) => ({
    ns: truncateName(row.ns, limits.maxNamespaceLength),
    revision: row.revision
  }));
  const truncated = settings.namespaces.length > count || settings.namespaces.some((row) => row.ns.length > limits.maxNamespaceLength);
  return {
    status: "available",
    revision: truncateName(settings.revision, limits.maxRevisionLength),
    source: settings.source,
    namespaces,
    namespacesTruncated: truncated,
    scope: settings.scope
  };
}
function toPeerIdentityWireView(detail, limits = PEER_IDENTITY_LIMITS) {
  if (detail.status !== "verified") return { status: "unavailable", reason: detail.reason };
  const toolNames = boundNames(detail.toolNames, limits.maxToolNames, limits.maxToolNameLength);
  return {
    status: "verified",
    hash: detail.hash,
    presetId: detail.presetId,
    configDigest: detail.configDigest,
    effectiveSurfaceDigest: detail.effectiveSurfaceDigest,
    composition: wireComposition(detail.composition, limits),
    toolNames: toolNames.values,
    toolNamesTruncated: toolNames.truncated,
    mcp: wireMcp(detail.mcp, limits),
    settings: wireSettings(detail.settings, limits)
  };
}
function apply(ctx, config = {}) {
  const harnessVersion = config.harnessVersion ?? HARNESS_VERSION;
  const configDigest = sha256Hex(canonicalJson({
    presetId: config.presetId ?? null,
    harnessVersion,
    settingsRevision: config.settingsRevision ?? null
  }));
  const describe = (sessionId) => {
    const core = readCore(ctx, sessionId, config);
    if (!("presetId" in core)) return void 0;
    const summary = legacySummary(core, harnessVersion, configDigest);
    return {
      hash: summary.hash,
      presetId: core.presetId,
      toolNames: summary.toolNames,
      configDigest
    };
  };
  const describeDetail = (sessionId) => {
    const core = readCore(ctx, sessionId, config);
    if (!("presetId" in core)) return core;
    const summary = legacySummary(core, harnessVersion, configDigest);
    const composition = resolveComposition(ctx, config);
    const mcp = resolveMcp(ctx, summary.toolNames);
    const settings = resolveSettings(ctx, config);
    const effectiveSurfaceDigest = computeEffectiveSurfaceDigest({
      hash: summary.hash,
      configDigest,
      presetId: core.presetId,
      harnessVersion,
      toolDigest: sha256Hex(canonicalJson(core.tools)),
      composition,
      mcp,
      settings
    });
    return {
      status: "verified",
      hash: summary.hash,
      presetId: core.presetId,
      configDigest,
      effectiveSurfaceDigest,
      toolNames: summary.toolNames,
      composition,
      mcp,
      settings
    };
  };
  const describeComposition = () => {
    const composition = resolveComposition(ctx, config);
    const presetId = resolveCompositionPresetId(ctx, config);
    return {
      status: "composition-only",
      composition,
      ...presetId === void 0 ? {} : { profile: computeCompositionProfile({ presetId, harnessVersion, composition, configDigest }) }
    };
  };
  const service = { describe, describeDetail, describeComposition };
  ctx.provide("peerProfileIdentity", service);
}
export {
  Config,
  PEER_IDENTITY_LIMITS,
  apply,
  name,
  providesIdentityDetail,
  toPeerIdentityWireView
};
