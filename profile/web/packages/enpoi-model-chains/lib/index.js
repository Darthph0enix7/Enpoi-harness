// src/index.ts
import Schema from "@deepseek-ai/schemastery";
import { readCatalogRouteState, readOrchestrationDocument } from "dsh-enpoi-contracts";
var name = "enpoi-model-chains";
var BuiltinChainSelectorSchema = Schema.object({
  when: Schema.dict(Schema.any()).required(),
  adopt: Schema.boolean().default(false),
  label: Schema.string()
});
var BuiltinChainLinkSchema = Schema.object({
  provider: Schema.string().required(),
  model: Schema.string().required(),
  effort: Schema.string()
});
var BuiltinChainSchema = Schema.object({
  label: Schema.string(),
  links: Schema.array(BuiltinChainLinkSchema).default([]),
  selectors: Schema.array(BuiltinChainSelectorSchema).default([]),
  fallbackLinks: Schema.array(BuiltinChainLinkSchema).default([]),
  attempts: Schema.natural().min(1),
  onCut: Schema.union(["failover", "continue"]),
  disabled: Schema.boolean().default(false)
});
var SHIPPED_FREE_FALLBACK_LINKS = Object.freeze([
  Object.freeze({ provider: "kilo", model: "baidu/ernie-5.5-flash-preview:free" }),
  Object.freeze({ provider: "kilo", model: "nvidia/nemotron-3-ultra-550b-a55b:free" }),
  Object.freeze({ provider: "kilo", model: "nvidia/nemotron-3.5-lightning:free" })
]);
var SHIPPED_FREE_CHAIN = Object.freeze({
  label: "Free",
  selectors: Object.freeze([Object.freeze({
    when: Object.freeze({
      zeroPrice: true,
      tools: true,
      gated: false,
      minContextWindow: 65536
    }),
    adopt: true
  })]),
  fallbackLinks: SHIPPED_FREE_FALLBACK_LINKS,
  disabled: false
});
var SHIPPED_BUILTIN_CHAINS = Object.freeze({
  free: SHIPPED_FREE_CHAIN
});
var Config = Schema.object({
  builtinChains: Schema.dict(BuiltinChainSchema).default(structuredClone(SHIPPED_BUILTIN_CHAINS))
});
function builtinChainsOf(config) {
  return config?.builtinChains ?? SHIPPED_BUILTIN_CHAINS;
}
var LEGACY_FREE_GROUP_ID = "free";
var LEGACY_FREE_MIGRATION = "legacy-free";
var RETIRED_OPENCODE_FREE_MODELS = Object.freeze([
  "ling-3.0-flash-fin-free"
]);
var RETIRED_OPENCODE_PROVIDER = "opencode";
var RETIRED_ROW_FIELDS = /* @__PURE__ */ new Set(["label", "links", "attempts", "onCut", "disabled"]);
var RETIRED_LINK_FIELDS = /* @__PURE__ */ new Set(["provider", "model"]);
function isRetiredFreeModel(model) {
  return RETIRED_OPENCODE_FREE_MODELS.includes(model) || model.endsWith("-free");
}
function isRetiredFreeRow(raw) {
  if (!isRecord(raw)) return false;
  if (Object.keys(raw).some((field) => !RETIRED_ROW_FIELDS.has(field))) return false;
  if (raw.disabled !== true) return false;
  const links = raw.links;
  if (!Array.isArray(links) || links.length === 0) return false;
  return links.every((link) => isRecord(link) && Object.keys(link).every((field) => RETIRED_LINK_FIELDS.has(field)) && link.provider === RETIRED_OPENCODE_PROVIDER && typeof link.model === "string" && isRetiredFreeModel(link.model));
}
function legacyFreeWarning(linkCount) {
  return `[enpoi-model-chains] chain "${LEGACY_FREE_GROUP_ID}": ignored the retired static free row (${String(linkCount)} ${RETIRED_OPENCODE_PROVIDER}/*-free link(s), disabled) and applied the shipped free group \u2014 "Customize" writes a real row; editing the legacy row stops the migration
`;
}
var inject = ["settings", "catalogRules"];
var ORCH_NS = "enpoi-orchestration";
var DEFAULT_CHAIN_READINESS_TIMEOUT_MS = 1e4;
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nonEmptyString(value) {
  if (typeof value !== "string") return void 0;
  const trimmed = value.trim();
  return trimmed === "" ? void 0 : trimmed;
}
function parseChainSelector(raw, warn) {
  if (!isRecord(raw)) {
    warn("selector is not an object \u2014 ignored\n");
    return void 0;
  }
  if (!isRecord(raw.when) || Object.keys(raw.when).length === 0) {
    warn('selector has no "when" object \u2014 ignored\n');
    return void 0;
  }
  const label = nonEmptyString(raw.label);
  return Object.freeze({
    when: Object.freeze({ ...raw.when }),
    adopt: raw.adopt === true,
    ...label !== void 0 ? { label } : {}
  });
}
function parseChainRaw(id, raw, warn) {
  if (raw === void 0 || raw === null) return void 0;
  if (!isRecord(raw)) {
    warn(`[enpoi-model-chains] chain "${id}" is not an object \u2014 ignored
`);
    return void 0;
  }
  const disabled = raw.disabled === true;
  const rawLinks = raw.links;
  if (rawLinks !== void 0 && !Array.isArray(rawLinks)) {
    warn(`[enpoi-model-chains] chain "${id}" has no links array \u2014 ignored
`);
    return void 0;
  }
  const links = [];
  let dropped = 0;
  for (const candidate of rawLinks ?? []) {
    if (!isRecord(candidate)) {
      dropped += 1;
      continue;
    }
    const provider = nonEmptyString(candidate.provider);
    const model = nonEmptyString(candidate.model);
    if (provider === void 0 || model === void 0) {
      dropped += 1;
      continue;
    }
    const effort = nonEmptyString(candidate.effort);
    links.push(Object.freeze({ provider, model, ...effort !== void 0 ? { effort } : {} }));
  }
  if (dropped > 0) {
    warn(`[enpoi-model-chains] chain "${id}": dropped ${dropped} malformed link(s) \u2014 provider and model are required
`);
  }
  const rawFallback = raw.fallbackLinks;
  if (rawFallback !== void 0 && !Array.isArray(rawFallback)) {
    warn(`[enpoi-model-chains] chain "${id}": fallbackLinks is not an array \u2014 ignored
`);
  }
  const fallbackLinks = [];
  let droppedFallback = 0;
  for (const candidate of Array.isArray(rawFallback) ? rawFallback : []) {
    if (!isRecord(candidate)) {
      droppedFallback += 1;
      continue;
    }
    const provider = nonEmptyString(candidate.provider);
    const model = nonEmptyString(candidate.model);
    if (provider === void 0 || model === void 0) {
      droppedFallback += 1;
      continue;
    }
    const effort = nonEmptyString(candidate.effort);
    fallbackLinks.push(Object.freeze({ provider, model, ...effort !== void 0 ? { effort } : {} }));
  }
  if (droppedFallback > 0) {
    warn(`[enpoi-model-chains] chain "${id}": dropped ${droppedFallback} malformed fallback link(s) \u2014 provider and model are required
`);
  }
  const selectors = [];
  let droppedSelectors = 0;
  if (raw.selectors !== void 0) {
    if (!Array.isArray(raw.selectors)) {
      warn(`[enpoi-model-chains] chain "${id}": selectors is not an array \u2014 ignored
`);
    } else {
      for (const candidate of raw.selectors) {
        const selector = parseChainSelector(candidate, (line) => {
          warn(`[enpoi-model-chains] chain "${id}": ${line}`);
        });
        if (selector === void 0) {
          droppedSelectors += 1;
          continue;
        }
        selectors.push(selector);
      }
      if (droppedSelectors > 0) {
        warn(`[enpoi-model-chains] chain "${id}": dropped ${droppedSelectors} malformed selector(s)
`);
      }
    }
  }
  if (links.length === 0 && selectors.length === 0 && fallbackLinks.length === 0) {
    warn(`[enpoi-model-chains] chain "${id}" has no usable links or selectors \u2014 ignored
`);
    return void 0;
  }
  const label = nonEmptyString(raw.label);
  const attemptsValue = raw.attempts;
  const attempts = typeof attemptsValue === "number" && Number.isFinite(attemptsValue) && attemptsValue >= 1 ? Math.floor(attemptsValue) : void 0;
  const onCut = raw.onCut === "continue" ? "continue" : raw.onCut === "failover" ? "failover" : void 0;
  const millis = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : void 0;
  const roundsValue = raw.rounds;
  const rounds = typeof roundsValue === "number" && Number.isFinite(roundsValue) && roundsValue >= 1 ? Math.floor(roundsValue) : void 0;
  const firstByteTimeoutMs = millis(raw.firstByteTimeoutMs);
  const idleTimeoutMs = millis(raw.idleTimeoutMs);
  return {
    disabled,
    chain: Object.freeze({
      id,
      ...label !== void 0 ? { label } : {},
      links: Object.freeze(links),
      ...selectors.length > 0 ? { selectors: Object.freeze(selectors) } : {},
      ...fallbackLinks.length > 0 ? { fallbackLinks: Object.freeze(fallbackLinks) } : {},
      ...attempts !== void 0 ? { attempts } : {},
      ...onCut !== void 0 ? { onCut } : {},
      ...firstByteTimeoutMs !== void 0 ? { firstByteTimeoutMs } : {},
      ...idleTimeoutMs !== void 0 ? { idleTimeoutMs } : {},
      ...rounds !== void 0 ? { rounds } : {}
    })
  };
}
function parseChainEntry(id, raw, warn) {
  const parsed = parseChainRaw(id, raw, warn);
  if (parsed === void 0 || parsed.disabled) return void 0;
  return parsed.chain;
}
function readRawChains(ctx) {
  try {
    const doc = readOrchestrationDocument(ctx.get("settings"));
    if (!isRecord(doc)) return {};
    const chains = doc.chains;
    if (chains === void 0) return {};
    if (!isRecord(chains)) {
      process.stderr.write(`[enpoi-model-chains] "${ORCH_NS}.chains" is not a map \u2014 ignored
`);
      return {};
    }
    return chains;
  } catch (error) {
    process.stderr.write(`[enpoi-model-chains] cannot read "${ORCH_NS}.chains": ${String(error)}
`);
    return {};
  }
}
function emptyChainWarning(chainId) {
  return `[enpoi-model-chains] chain "${chainId}": no model is available \u2014 no usable links or selector matches; keeping the declared group empty until a member returns
`;
}
function linkKey(link) {
  return `${link.provider}/${link.model}`;
}
var ModelChainsResolver = class {
  /**
   * @param readRaw - reader for the raw `chains` map (ctx-bound in production).
   * @param options - optional selector expander, warning sink, and built-in inventory.
   */
  constructor(readRaw, options = {}) {
    this.readRaw = readRaw;
    this.options = options;
    this.raw = this.readRaw();
    this.builtin = options.builtinChains ?? {};
  }
  readRaw;
  options;
  raw;
  cache = /* @__PURE__ */ new Map();
  warned = /* @__PURE__ */ new Set();
  selectorWarned = /* @__PURE__ */ new Set();
  announced = /* @__PURE__ */ new Set();
  lastResolved = /* @__PURE__ */ new Map();
  baselines = /* @__PURE__ */ new Map();
  staleReported = /* @__PURE__ */ new Set();
  /** Built-in groups: a settings row with the same id replaces one entirely. */
  builtin;
  /** Memoized resolved-group projection; cleared whenever an input moves. */
  resolved;
  /** Re-read the settings document; the next resolve builds fresh snapshots. */
  refresh() {
    this.raw = this.readRaw();
    this.cache.clear();
    this.resolved = void 0;
    this.baselines.clear();
  }
  /**
   * Refresh once when the constructor read an empty document.
   *
   * The plugin can be mounted before the Loader has materialized the settings
   * document, so the constructor may legitimately see `{}`. The first real
   * resolve then re-reads once; without this a chain would keep answering the
   * shipped built-in until some unrelated settings event fired.
   * @returns true when a fresh read produced a non-empty document.
   */
  refreshIfEmpty() {
    if (Object.keys(this.raw).length > 0) return false;
    this.refresh();
    return Object.keys(this.raw).length > 0;
  }
  /**
   * Drop the memoized projection without re-baselining selectors. A catalogue
   * change moves what the selectors match but is not an operator adoption
   * decision, so `adopt: false` baselines must survive it.
   */
  invalidateResolvedGroups() {
    this.resolved = void 0;
  }
  /**
   * Why one route link is stale in the live catalogue, or undefined when it is
   * usable (or the catalogue cannot prove it). A dropped link is reported
   * once through `onStaleMember`.
   * @param chainId - owning chain id (or the route string for a plain pair).
   * @param link - candidate link.
   * @returns a short stale reason, or undefined.
   */
  staleReason(chainId, link) {
    if (this.options.routeState === void 0) return void 0;
    let state;
    try {
      state = this.options.routeState(link.provider, link.model);
    } catch {
      return void 0;
    }
    if (state !== "missing" && state !== "deprecated") return void 0;
    const key = `${chainId}\0${linkKey(link)}`;
    if (!this.staleReported.has(key)) {
      this.staleReported.add(key);
      try {
        this.options.onStaleMember?.({
          chainId,
          provider: link.provider,
          model: link.model,
          reason: state === "deprecated" ? "deprecated in the live catalogue" : "not in the live catalogue"
        });
      } catch {
      }
    }
    return state === "deprecated" ? "deprecated in the live catalogue" : "not in the live catalogue";
  }
  /** Filter stale links out of one ordered list, collecting warning lines. */
  filterLinks(chainId, links, warnings) {
    const out = [];
    for (const link of links) {
      const reason = this.staleReason(chainId, link);
      if (reason !== void 0) {
        warnings.push(`[enpoi-model-chains] chain "${chainId}": skipped stale member "${linkKey(link)}" (${reason})
`);
        continue;
      }
      out.push(link);
    }
    return out;
  }
  /**
   * Project every stored group into its resolved state for the published
   * artifact. Disabled groups are included (clients render them as disabled)
   * and the projection never records an adoption baseline, so publishing it
   * cannot change what a later `resolve()` answers.
   * @returns the resolved state of every usable group, keyed by group id.
   */
  resolvedGroups() {
    if (this.resolved !== void 0) return this.resolved;
    const groups = {};
    const project = (id, raw, source) => {
      const migration = source === "settings" ? this.migrationOf(id) : void 0;
      const effective = migration === void 0 ? raw : this.builtin[id];
      const parseWarnings = [];
      const parsed = parseChainRaw(id, effective, (line) => parseWarnings.push(line));
      if (parsed === void 0) return;
      const { chain, disabled } = parsed;
      const expanded = this.expandChain(chain, false, false);
      groups[id] = Object.freeze({
        id,
        ...chain.label !== void 0 ? { label: chain.label } : {},
        links: chain.links,
        selectors: chain.selectors ?? Object.freeze([]),
        selectorMatches: Object.freeze(expanded.selectorMatches),
        members: Object.freeze(expanded.links),
        candidates: Object.freeze(expanded.candidates),
        warnings: Object.freeze([
          ...migration !== void 0 ? [legacyFreeWarning(migration.linkCount)] : [],
          ...parseWarnings,
          ...expanded.warnings
        ]),
        ...chain.attempts !== void 0 ? { attempts: chain.attempts } : {},
        ...chain.onCut !== void 0 ? { onCut: chain.onCut } : {},
        ...chain.firstByteTimeoutMs !== void 0 ? { firstByteTimeoutMs: chain.firstByteTimeoutMs } : {},
        ...chain.idleTimeoutMs !== void 0 ? { idleTimeoutMs: chain.idleTimeoutMs } : {},
        ...chain.rounds !== void 0 ? { rounds: chain.rounds } : {},
        disabled,
        source: migration === void 0 ? source : "builtin",
        ...migration === void 0 && source === "settings" && Object.hasOwn(this.builtin, id) ? { overridesBuiltin: true } : {},
        ...migration !== void 0 ? { migratedFrom: LEGACY_FREE_MIGRATION } : {}
      });
    };
    for (const [id, raw] of Object.entries(this.raw)) project(id, raw, "settings");
    for (const [id, raw] of Object.entries(this.builtin)) {
      if (Object.hasOwn(this.raw, id)) continue;
      project(id, raw, "builtin");
    }
    this.resolved = Object.freeze(groups);
    return this.resolved;
  }
  /**
   * Whether the document's row for `id` is the untouched retired free
   * definition a built-in now answers for. Requires both the row and the
   * built-in, so a composition without a `free` built-in keeps the row.
   * @param id - group id being resolved.
   * @returns the retired row's link count when it must be ignored, else undefined.
   */
  migrationOf(id) {
    if (id !== LEGACY_FREE_GROUP_ID) return void 0;
    if (!Object.hasOwn(this.raw, id) || !Object.hasOwn(this.builtin, id)) return void 0;
    const row = this.raw[id];
    if (!isRetiredFreeRow(row)) return void 0;
    const links = isRecord(row) && Array.isArray(row.links) ? row.links : [];
    return { linkCount: links.length };
  }
  /** The warning sink: injected in tests, stderr in production. */
  warn(line) {
    ;
    (this.options.warn ?? ((text) => {
      process.stderr.write(text);
    }))(line);
  }
  /**
   * Parse (and cache) one chain, with per-id warning dedupe. A settings row
   * with the id wins outright — including one that is malformed or disabled,
   * so a row never silently falls back to the built-in it replaced. The one
   * exception is the untouched retired free row, which is ignored so the
   * built-in answers; any operator edit stops that on the next refresh.
   */
  chainOf(key) {
    if (this.cache.has(key)) return this.cache.get(key);
    const hasRow = Object.hasOwn(this.raw, key);
    const raw = hasRow && this.migrationOf(key) !== void 0 ? this.builtin[key] : hasRow ? this.raw[key] : Object.hasOwn(this.builtin, key) ? this.builtin[key] : void 0;
    let reported = false;
    const chain = parseChainEntry(key, raw, (line) => {
      if (reported || this.warned.has(key)) return;
      reported = true;
      this.warned.add(key);
      this.warn(line);
    });
    if (chain !== void 0) this.warned.delete(key);
    this.cache.set(key, chain);
    return chain;
  }
  /**
   * Merge explicit links with selector matches.
   * @param chain - parsed chain.
   * @param announce - whether newly joined links should be announced.
   * @param persist - whether an `adopt: false` baseline may be recorded (the
   *   published artifact projects without touching resolve state).
   * @returns merged links, candidates held back by `adopt: false`, warnings,
   *   and the per-selector expansion the artifact carries.
   */
  expandChain(chain, announce, persist = true) {
    const links = [];
    const seen = /* @__PURE__ */ new Set();
    const warnings = [];
    const candidates = [];
    const selectorMatches = [];
    const add = (link) => {
      const key = linkKey(link);
      if (seen.has(key)) return;
      seen.add(key);
      links.push(link);
    };
    const explicitLinks = this.filterLinks(chain.id, chain.links, warnings);
    for (const link of explicitLinks) add(link);
    const selectors = chain.selectors ?? [];
    selectors.forEach((selector, index) => {
      const selectorWarnings = [];
      if (this.options.expandSelector === void 0) {
        const line = `[enpoi-model-chains] chain "${chain.id}" selector #${String(index + 1)}: catalogRules service absent \u2014 selector ignored
`;
        selectorWarnings.push(line);
        warnings.push(line);
        selectorMatches.push(Object.freeze({
          index,
          when: selector.when,
          adopt: selector.adopt,
          ...selector.label !== void 0 ? { label: selector.label } : {},
          links: Object.freeze([]),
          warnings: Object.freeze(selectorWarnings)
        }));
        return;
      }
      const selectionKey = `${chain.id}#${String(index)}`;
      let expansion;
      try {
        expansion = this.options.expandSelector(selector, chain.id, index);
      } catch (error) {
        const line = `[enpoi-model-chains] chain "${chain.id}" selector #${String(index + 1)} failed: ${error instanceof Error ? error.message : String(error)}
`;
        selectorWarnings.push(line);
        warnings.push(line);
        selectorMatches.push(Object.freeze({
          index,
          when: selector.when,
          adopt: selector.adopt,
          ...selector.label !== void 0 ? { label: selector.label } : {},
          links: Object.freeze([]),
          warnings: Object.freeze(selectorWarnings)
        }));
        return;
      }
      for (const line of expansion.warnings ?? []) {
        selectorWarnings.push(line);
        warnings.push(line);
      }
      const rawMatches = expansion.links.map((link) => Object.freeze({ provider: link.provider, model: link.model }));
      const matches = this.filterLinks(chain.id, rawMatches, warnings);
      selectorMatches.push(Object.freeze({
        index,
        when: selector.when,
        adopt: selector.adopt,
        ...selector.label !== void 0 ? { label: selector.label } : {},
        links: Object.freeze(matches),
        warnings: Object.freeze(selectorWarnings)
      }));
      if (selector.adopt === false) {
        let baseline = this.baselines.get(selectionKey);
        if (baseline === void 0) {
          baseline = new Set(matches.map(linkKey));
          if (persist) this.baselines.set(selectionKey, baseline);
        }
        for (const link of matches) {
          if (baseline.has(linkKey(link))) add(link);
          else candidates.push(link);
        }
      } else {
        for (const link of matches) add(link);
      }
    });
    if (links.length === 0 && chain.fallbackLinks !== void 0) {
      const fallback = this.filterLinks(chain.id, chain.fallbackLinks, warnings);
      for (const link of fallback) add(link);
    }
    if (candidates.length > 0) {
      const names = candidates.map(linkKey).join(", ");
      warnings.push(`[enpoi-model-chains] chain "${chain.id}": ${String(candidates.length)} new selector match(es) awaiting adoption (adopt: false): ${names}
`);
    }
    if (links.length === 0) warnings.push(emptyChainWarning(chain.id));
    if (announce) {
      const previous = this.lastResolved.get(chain.id);
      if (previous !== void 0) {
        const previousKeys = new Set(previous.map(linkKey));
        for (const link of links) {
          const key = linkKey(link);
          const memo = `${chain.id}\0${key}`;
          if (previousKeys.has(key) || this.announced.has(memo)) continue;
          this.announced.add(memo);
          warnings.push(`[enpoi-model-chains] a new model joined chain "${chain.id}": ${key}
`);
        }
      }
    }
    return { links, candidates, warnings, selectorMatches };
  }
  /** Write each expansion warning once per selector position. */
  reportWarnings(chainId, warnings) {
    for (const line of warnings) {
      if (this.selectorWarned.has(line)) continue;
      this.selectorWarned.add(line);
      this.warn(line);
    }
  }
  /**
   * Whether one chain id is declared and enabled, ignoring whether its
   * selectors match anything yet. A settings row and a built-in group both
   * count; a disabled or malformed entry does not.
   * @param id - chain id.
   * @returns true for a declared, enabled group.
   */
  declared(id) {
    const key = typeof id === "string" ? id.trim() : "";
    if (key === "") return false;
    return this.chainOf(key) !== void 0;
  }
  /**
   * Whether the live catalogue still offers one route. An unknown state or a
   * failing catalogue read counts as usable.
   * @param provider - provider route id.
   * @param model - model id within that route.
   * @returns false only for a missing or deprecated route.
   */
  usable(provider, model) {
    try {
      const state = this.options.routeState?.(provider, model);
      return state !== "missing" && state !== "deprecated";
    } catch {
      return true;
    }
  }
  /**
   * Resolve one chain id against the current snapshot.
   * @param id - chain id.
   * @returns the frozen chain, or undefined (unknown/disabled/malformed).
   */
  resolve(id) {
    this.refreshIfEmpty();
    const key = typeof id === "string" ? id.trim() : "";
    if (key === "") return void 0;
    const chain = this.chainOf(key);
    if (chain === void 0) return this.routeChain(key);
    if (chain.selectors === void 0) {
      const warnings = [];
      let links = this.filterLinks(key, chain.links, warnings);
      if (links.length === 0 && chain.fallbackLinks !== void 0) {
        links = this.filterLinks(key, chain.fallbackLinks, warnings);
      }
      if (links.length === 0) warnings.push(emptyChainWarning(key));
      if (warnings.length > 0) this.reportWarnings(key, warnings);
      if (links.length === chain.links.length) return chain;
      const frozenLinks2 = Object.freeze(links.map((link) => Object.freeze(link)));
      this.lastResolved.set(key, frozenLinks2);
      return Object.freeze({ ...chain, links: frozenLinks2 });
    }
    const expanded = this.expandChain(chain, true);
    this.reportWarnings(key, expanded.warnings);
    const frozenLinks = Object.freeze(expanded.links.map((link) => Object.freeze(link)));
    this.lastResolved.set(key, frozenLinks);
    return Object.freeze({ ...chain, links: frozenLinks });
  }
  /**
   * Treat a plain `provider/model` string as a one-link route chain.
   *
   * The Keeper and the summariser seats accept either a declared group id or a
   * plain pair. Group ids always win (a declared id is resolved first), so this
   * fallback only fires for a string no group claims. Splitting on the FIRST
   * slash keeps model ids that themselves contain slashes (for example
   * `openrouter/anthropic/claude`) intact.
   * @param key - trimmed seat value.
   * @returns a frozen single-link chain, or undefined when it is not a pair.
   */
  routeChain(key) {
    if (Object.hasOwn(this.raw, key) || Object.hasOwn(this.builtin, key)) return void 0;
    const slash = key.indexOf("/");
    if (slash <= 0 || slash === key.length - 1) return void 0;
    const provider = key.slice(0, slash).trim();
    const model = key.slice(slash + 1).trim();
    if (provider === "" || model === "") return void 0;
    const link = Object.freeze({ provider, model });
    const stale = this.staleReason(key, link);
    if (stale !== void 0) {
      this.warn(`[enpoi-model-chains] route "${key}": skipped stale route (${stale})
`);
      return void 0;
    }
    return Object.freeze({ id: key, label: key, links: Object.freeze([link]) });
  }
  /**
   * Resolve one chain, waiting in bounded steps for the catalogue while a
   * declared selector group is still empty. The empty result is never cached
   * at the resolver level (selectors already re-expand on every resolve), and
   * each catalogue change gets a fresh resolve; the wait ends as soon as a
   * member appears, the timeout elapses, or the caller aborts.
   * @param id - chain id.
   * @param options - wait bound and caller abort signal.
   * @returns the resolved chain, or `undefined` when it stays empty.
   */
  async resolveWhenReady(id, options = {}) {
    const immediate = this.resolve(id);
    if (immediate !== void 0 && immediate.links.length > 0) return immediate;
    if (!this.declared(id)) return immediate;
    const wait = this.options.waitForCatalogueChange;
    if (wait === void 0) return immediate;
    const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_CHAIN_READINESS_TIMEOUT_MS);
    const deadline = performance.now() + timeoutMs;
    const signal = options.signal;
    while (signal?.aborted !== true) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      const moved = await wait(remaining, signal);
      if (!moved || signal?.aborted === true) break;
      this.invalidateResolvedGroups();
      await Promise.resolve();
      const resolved = this.resolve(id);
      if (resolved !== void 0 && resolved.links.length > 0) return resolved;
    }
    return this.resolve(id);
  }
  /**
   * Preview one chain id without changing what the next resolve answers.
   * @param id - chain id.
   * @returns current/previous links, added/removed keys, held-back candidates.
   */
  preview(id) {
    const key = typeof id === "string" ? id.trim() : "";
    if (key === "") return void 0;
    const chain = this.chainOf(key);
    if (chain === void 0) return void 0;
    if (chain.selectors === void 0) {
      return Object.freeze({
        id: key,
        links: chain.links,
        previous: this.lastResolved.get(key) ?? null,
        added: Object.freeze([]),
        removed: Object.freeze([]),
        candidates: Object.freeze([]),
        warnings: Object.freeze([])
      });
    }
    const expanded = this.expandChain(chain, false);
    const previous = this.lastResolved.get(key) ?? null;
    const currentKeys = expanded.links.map(linkKey);
    const previousKeys = (previous ?? []).map(linkKey);
    const currentSet = new Set(currentKeys);
    const previousSet = new Set(previousKeys);
    return Object.freeze({
      id: key,
      links: Object.freeze(expanded.links.map((link) => Object.freeze(link))),
      previous,
      added: Object.freeze(currentKeys.filter((candidate) => !previousSet.has(candidate))),
      removed: Object.freeze(previousKeys.filter((candidate) => !currentSet.has(candidate))),
      candidates: Object.freeze(expanded.candidates.map((link) => Object.freeze(link))),
      warnings: Object.freeze(expanded.warnings)
    });
  }
};
var RESOLVED_GROUPS_ARTIFACT = "modelChains.resolved";
var CATALOG_NS = "llm-pi-ai";
var ROUTE_HEALTH_ARTIFACT = "llm/route-health";
function apply(ctx, config = {}) {
  const expander = (selector, chainId, selectorIndex) => {
    const rules = ctx.get("catalogRules");
    if (rules?.expandRawSelector !== void 0) return rules.expandRawSelector(selector);
    if (rules?.expandSelector !== void 0) return rules.expandSelector(selector);
    return {
      links: [],
      warnings: [`[enpoi-model-chains] chain "${chainId}" selector #${String(selectorIndex + 1)}: catalogRules service absent \u2014 selector ignored
`]
    };
  };
  const readSettings = () => ctx.get("settings");
  const resolver = new ModelChainsResolver(() => readRawChains(ctx), {
    expandSelector: expander,
    builtinChains: builtinChainsOf(config),
    routeState: (provider, model) => readCatalogRouteState(readSettings(), provider, model),
    onStaleMember: (info) => {
      const line = `[enpoi-model-chains] chain "${info.chainId}" skipped stale member "${info.provider}/${info.model}": ${info.reason}`;
      try {
        const diagnostics = ctx.get("diagnostics");
        diagnostics?.report?.({ kind: "model-routes/stale-member", message: line });
      } catch {
      }
    },
    waitForCatalogueChange: (timeoutMs, signal) => new Promise((resolve) => {
      let settled = false;
      let timer;
      const listen = (event) => ctx.on(event, ((ns) => {
        if (String(ns) !== CATALOG_NS) return;
        finish(true);
      }));
      const offDocument = listen("settings/document-updated");
      const offUpdated = listen("settings/updated");
      const onAbort = () => {
        finish(false);
      };
      const finish = (moved) => {
        if (settled) return;
        settled = true;
        if (timer !== void 0) clearTimeout(timer);
        offDocument();
        offUpdated();
        signal?.removeEventListener("abort", onAbort);
        resolve(moved);
      };
      timer = setTimeout(() => {
        finish(false);
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted === true) finish(false);
    })
  });
  const publishResolvedGroups = () => {
    const writer = ctx.get("settings");
    writer?.publishArtifact?.(RESOLVED_GROUPS_ARTIFACT, resolver.resolvedGroups());
  };
  const publishRouteHealth = () => {
    const llm = ctx.get("llm");
    if (typeof llm?.routeHealth !== "function") return;
    let view;
    try {
      view = llm.routeHealth();
    } catch {
      return;
    }
    const writer = ctx.get("settings");
    writer?.publishArtifact?.(ROUTE_HEALTH_ARTIFACT, view);
  };
  ctx.provide("modelChains", {
    resolve: (id) => {
      const resolved = resolver.resolve(id);
      publishResolvedGroups();
      return resolved;
    },
    resolveWhenReady: async (id, options) => {
      const resolved = await resolver.resolveWhenReady(id, options);
      publishResolvedGroups();
      return resolved;
    },
    declared: (id) => resolver.declared(id),
    usable: (provider, model) => resolver.usable(provider, model),
    preview: (id) => resolver.preview(id)
  });
  const pendingNamespaces = /* @__PURE__ */ new Set();
  let refreshScheduled = false;
  const runNamespaceChange = () => {
    refreshScheduled = false;
    const keys = new Set(pendingNamespaces);
    pendingNamespaces.clear();
    if (keys.has(ORCH_NS)) {
      resolver.refresh();
      publishResolvedGroups();
    }
    if (!keys.has(CATALOG_NS)) return;
    resolver.invalidateResolvedGroups();
    queueMicrotask(publishResolvedGroups);
  };
  const onNamespaceChange = ((ns) => {
    const key = String(ns);
    if (key !== ORCH_NS && key !== CATALOG_NS) return;
    pendingNamespaces.add(key);
    if (refreshScheduled) return;
    refreshScheduled = true;
    setImmediate(runNamespaceChange);
  });
  ctx.on("settings/document-updated", onNamespaceChange);
  ctx.on("settings/updated", onNamespaceChange);
  ctx.on("llm/route-health-updated", publishRouteHealth);
  publishResolvedGroups();
  publishRouteHealth();
  process.stderr.write("[enpoi-model-chains] mounted\n");
}
export {
  BuiltinChainSchema,
  Config,
  DEFAULT_CHAIN_READINESS_TIMEOUT_MS,
  LEGACY_FREE_GROUP_ID,
  LEGACY_FREE_MIGRATION,
  ModelChainsResolver,
  RESOLVED_GROUPS_ARTIFACT,
  RETIRED_OPENCODE_FREE_MODELS,
  ROUTE_HEALTH_ARTIFACT,
  SHIPPED_BUILTIN_CHAINS,
  SHIPPED_FREE_CHAIN,
  SHIPPED_FREE_FALLBACK_LINKS,
  apply,
  builtinChainsOf,
  inject,
  isRetiredFreeModel,
  isRetiredFreeRow,
  name,
  parseChainEntry,
  parseChainSelector,
  readRawChains
};
