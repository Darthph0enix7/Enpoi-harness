var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __knownSymbol = (name2, symbol) => (symbol = Symbol[name2]) ? symbol : /* @__PURE__ */ Symbol.for("Symbol." + name2);
var __typeError = (msg) => {
  throw TypeError(msg);
};
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
var __decoratorStart = (base) => [, , , __create(base?.[__knownSymbol("metadata")] ?? null)];
var __decoratorStrings = ["class", "method", "getter", "setter", "accessor", "field", "value", "get", "set"];
var __expectFn = (fn) => fn !== void 0 && typeof fn !== "function" ? __typeError("Function expected") : fn;
var __decoratorContext = (kind, name2, done, metadata, fns) => ({ kind: __decoratorStrings[kind], name: name2, metadata, addInitializer: (fn) => done._ ? __typeError("Already initialized") : fns.push(__expectFn(fn || null)) });
var __decoratorMetadata = (array, target) => __defNormalProp(target, __knownSymbol("metadata"), array[3]);
var __runInitializers = (array, flags, self, value) => {
  for (var i = 0, fns = array[flags >> 1], n = fns && fns.length; i < n; i++) flags & 1 ? fns[i].call(self) : value = fns[i].call(self, value);
  return value;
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
var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);
var __accessCheck = (obj, member, msg) => member.has(obj) || __typeError("Cannot " + msg);
var __privateIn = (member, obj) => Object(obj) !== obj ? __typeError('Cannot use the "in" operator on this value') : member.has(obj);
var __privateGet = (obj, member, getter) => (__accessCheck(obj, member, "read from private field"), getter ? getter.call(obj) : member.get(obj));
var __privateSet = (obj, member, value, setter) => (__accessCheck(obj, member, "write to private field"), setter ? setter.call(obj, value) : member.set(obj, value), value);
var __privateMethod = (obj, member, method) => (__accessCheck(obj, member, "access private method"), method);

// src/index.ts
import Schema from "@deepseek-ai/schemastery";
import { Remote, RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";

// src/presets.ts
var BUILT_IN_PRESET_IDS = /* @__PURE__ */ new Set([
  "orchestrator",
  "sysadmin",
  "creator",
  "standard",
  "ptc",
  "minimal",
  "cordis"
]);
var MAX_SUFFIX_CHARS = 32768;
function isPresetId(value) {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}
function pluginRows(config) {
  return Array.isArray(config.plugins) ? config.plugins : [];
}
function personaRow(config) {
  return pluginRows(config).find((row) => row.id === "persona");
}
function personaSuffixOf(config) {
  if (config === void 0) return void 0;
  const suffix = personaRow(config)?.config?.suffix;
  return typeof suffix === "string" ? suffix : void 0;
}
function hasSharedPersona(config) {
  if (config === void 0) return false;
  const prefix = personaRow(config)?.config?.prefix;
  return typeof prefix === "string" && prefix !== "";
}
function withPersonaSuffix(plugins, suffix) {
  const copy = structuredClone(Array.isArray(plugins) ? plugins : []);
  const persona = copy.find((row) => row.id === "persona");
  if (persona === void 0 || persona.config === void 0) {
    throw new Error("preset declares no persona row");
  }
  const prefix = persona.config.prefix;
  if (typeof prefix !== "string" || prefix === "") {
    throw new Error("preset persona declares no shared prefix");
  }
  persona.config = { ...persona.config, prefix, suffix };
  return copy;
}
function nextPresetOrder(configs) {
  let max = 0;
  for (const config of configs) {
    if (typeof config.order === "number" && Number.isFinite(config.order)) max = Math.max(max, config.order);
  }
  return max + 1;
}
function newPresetConfig(base, input) {
  return {
    id: input.id,
    name: input.name,
    description: input.description,
    order: input.order,
    plugins: withPersonaSuffix(base.plugins, input.suffix)
  };
}
function validatePresetInput(input, requireId) {
  if (requireId) {
    if (input.id === void 0 || input.id === "") return 'missing or invalid "id"';
    if (!isPresetId(input.id)) return `invalid preset id "${input.id}": expected kebab-case ([a-z0-9]+(-[a-z0-9]+)*)`;
    if (input.id.length > 48) return `preset id "${input.id}" is longer than 48 characters`;
    if (BUILT_IN_PRESET_IDS.has(input.id)) return `preset id "${input.id}" is reserved by a shipped preset`;
  }
  if (input.name === "") return 'missing or invalid "name"';
  if (input.name.length > 64) return "preset name is longer than 64 characters";
  if (input.description.length > 400) return "preset description is longer than 400 characters";
  if (input.suffix === "") return 'missing or invalid "suffix"';
  if (input.suffix.length > MAX_SUFFIX_CHARS) return `persona is longer than ${MAX_SUFFIX_CHARS} characters`;
  return void 0;
}

// src/index.ts
var name = "enpoi-preset-authoring";
var inject = ["webServer"];
var Config = Schema.object({});
var authoringApi;
async function authoringCall(operation, payload = {}) {
  const api = authoringApi;
  if (api === void 0) {
    throw new RemoteError("agent-preset-authoring/unavailable", "preset authoring is not mounted", {});
  }
  try {
    return await api(operation, payload);
  } catch (error) {
    if (error instanceof PresetError) {
      throw new RemoteError(`agent-preset-authoring/${error.code}`, error.message, {});
    }
    throw error;
  }
}
var _delete_dec, _update_dec, _create_dec, _get_dec, _list_dec, _a, _init;
var PresetAuthoringRemoteService = class extends (_a = TypertRemoteService, _list_dec = [Remote("list")], _get_dec = [Remote("get")], _create_dec = [Remote("create")], _update_dec = [Remote("update")], _delete_dec = [Remote("delete")], _a) {
  /** @param ctx - Host context owning the Typert namespace registry. */
  constructor(ctx) {
    super(ctx, "presetAuthoring", { namespace: "agentPresetAuthoring" });
    __runInitializers(_init, 5, this);
  }
  async list() {
    return await authoringCall("presets.list");
  }
  async get(request) {
    return await authoringCall("presets.get", request);
  }
  async create(request) {
    return await authoringCall("presets.create", request);
  }
  async update(request) {
    return await authoringCall("presets.update", request);
  }
  async delete(request) {
    return await authoringCall("presets.delete", request);
  }
};
_init = __decoratorStart(_a);
__decorateElement(_init, 1, "list", _list_dec, PresetAuthoringRemoteService);
__decorateElement(_init, 1, "get", _get_dec, PresetAuthoringRemoteService);
__decorateElement(_init, 1, "create", _create_dec, PresetAuthoringRemoteService);
__decorateElement(_init, 1, "update", _update_dec, PresetAuthoringRemoteService);
__decorateElement(_init, 1, "delete", _delete_dec, PresetAuthoringRemoteService);
__decoratorMetadata(_init, PresetAuthoringRemoteService);
__publicField(PresetAuthoringRemoteService, "inject", ["typert"]);
function header(headers, name2) {
  const value = headers[name2];
  return typeof value === "string" ? value : void 0;
}
function isLoopbackHostname(hostname) {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const parts = hostname.split(".");
  return parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
function isTrustedRequest(req, trustedHosts) {
  const host = header(req.headers, "host");
  if (host === void 0) return false;
  let hostname;
  try {
    hostname = new URL(`http://${host}`).hostname;
  } catch {
    return false;
  }
  if (isLoopbackHostname(hostname)) return true;
  return trustedHosts.some((entry) => {
    try {
      return new URL(`http://${entry}`).hostname === hostname;
    } catch {
      return false;
    }
  });
}
var PresetError = class extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
  code;
  status;
};
function requireString(payload, key, allowEmpty = false) {
  const record = payload;
  const value = record?.[key];
  if (typeof value !== "string" || !allowEmpty && value.trim() === "") {
    throw new PresetError("bad-request", `missing or invalid "${key}"`, 400);
  }
  return value.trim();
}
var MAX_BODY_BYTES = 512 * 1024;
async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new PresetError("bad-request", "request body too large", 413);
    chunks.push(Buffer.from(chunk));
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new PresetError("bad-request", "malformed JSON body", 400);
  }
}
function writeJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
function writeOk(res, value) {
  writeJson(res, 200, { ok: true, value });
}
function writeError(res, error) {
  const err = error instanceof PresetError ? error : new PresetError("internal", error instanceof Error ? error.message : String(error), 500);
  writeJson(res, err.status, { ok: false, error: { code: err.code, message: err.message } });
}
function presetRowId(id) {
  return `preset-${id}`;
}
function presetIdOf(rowId) {
  return rowId.slice("preset-".length);
}
function requireEditor(ctx) {
  const editor = ctx.get("configEditor");
  if (editor === void 0 || typeof editor.insert !== "function" || typeof editor.remove !== "function") {
    throw new PresetError("internal", "profile config editor is unavailable", 500);
  }
  return editor;
}
function entryConfig(entry) {
  return entry.options.config ?? {};
}
function presetEntries(editor) {
  return editor.entries().filter((entry) => entry.options.id.startsWith("preset-")).map((entry) => ({ entry, id: presetIdOf(entry.options.id), config: entryConfig(entry) })).sort((left, right) => left.id.localeCompare(right.id));
}
function authoringRow(id, entry, config) {
  return {
    id,
    rowId: entry.options.id,
    name: typeof config.name === "string" && config.name !== "" ? config.name : id,
    description: typeof config.description === "string" ? config.description : "",
    order: typeof config.order === "number" ? config.order : void 0,
    builtIn: BUILT_IN_PRESET_IDS.has(id),
    disabled: entry.options.disabled === true,
    hasPersona: hasSharedPersona(config),
    suffixChars: (personaSuffixOf(config) ?? "").length
  };
}
function findPreset(editor, id) {
  const found = editor.entries().find((entry) => entry.options.id === presetRowId(id));
  return found === void 0 ? void 0 : { entry: found, config: entryConfig(found) };
}
function apply(ctx, _config) {
  const hostsOf = (value) => typeof value === "string" ? [value] : Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
  const trustedHosts = (() => {
    const startup = hostsOf(ctx.get("webStartup")?.trustedHosts);
    return startup.length > 0 ? startup : hostsOf(ctx.get("webRuntime")?.trustedHosts);
  })();
  const api = {
    "presets.list": async () => {
      const editor = requireEditor(ctx);
      return {
        presets: presetEntries(editor).map(({ entry, id, config }) => authoringRow(id, entry, config))
      };
    },
    "presets.get": async (payload) => {
      const id = requireString(payload, "id");
      const editor = requireEditor(ctx);
      const found = findPreset(editor, id);
      if (found === void 0) throw new PresetError("not-found", `preset "${id}" does not exist`, 404);
      return {
        ...authoringRow(id, found.entry, found.config),
        suffix: personaSuffixOf(found.config) ?? ""
      };
    },
    "presets.create": async (payload) => {
      const id = requireString(payload, "id");
      const name2 = requireString(payload, "name");
      const description = requireString(payload, "description", true);
      const suffix = requireString(payload, "suffix");
      const baseId = requireString(payload, "base");
      const problem = validatePresetInput({ id, name: name2, description, suffix }, true);
      if (problem !== void 0) throw new PresetError("bad-request", problem, 400);
      const editor = requireEditor(ctx);
      const base = findPreset(editor, baseId);
      if (base === void 0) throw new PresetError("not-found", `base preset "${baseId}" does not exist`, 404);
      if (findPreset(editor, id) !== void 0) {
        throw new PresetError("exists", `preset "${id}" already exists`, 409);
      }
      let config;
      try {
        config = newPresetConfig(base.config, {
          id,
          name: name2,
          description: description === "" ? `Custom preset cloned from ${baseId}` : description,
          suffix,
          order: nextPresetOrder(presetEntries(editor).map((row) => row.config))
        });
      } catch (error) {
        throw new PresetError("bad-request", `cannot clone base preset "${baseId}": ${error instanceof Error ? error.message : String(error)}`, 400);
      }
      await editor.insert({ id: presetRowId(id), name: "@deepseek-ai/dsh-agent-preset", config });
      return { id, rowId: presetRowId(id) };
    },
    "presets.update": async (payload) => {
      const id = requireString(payload, "id");
      const name2 = requireString(payload, "name");
      const description = requireString(payload, "description", true);
      const suffix = requireString(payload, "suffix");
      if (BUILT_IN_PRESET_IDS.has(id)) {
        throw new PresetError("protected", `preset "${id}" is a shipped preset and cannot be edited`, 400);
      }
      const problem = validatePresetInput({ name: name2, description, suffix }, false);
      if (problem !== void 0) throw new PresetError("bad-request", problem, 400);
      const editor = requireEditor(ctx);
      const found = findPreset(editor, id);
      if (found === void 0) throw new PresetError("not-found", `preset "${id}" does not exist`, 404);
      await editor.edit(found.entry, (current) => ({
        ...current,
        name: name2,
        description,
        plugins: withPersonaSuffix(current.plugins, suffix)
      }));
      return { id };
    },
    "presets.delete": async (payload) => {
      const id = requireString(payload, "id");
      if (!isPresetId(id)) {
        throw new PresetError("bad-request", `invalid preset id "${id}"`, 400);
      }
      if (BUILT_IN_PRESET_IDS.has(id)) {
        throw new PresetError("protected", `preset "${id}" is a shipped preset and cannot be deleted`, 400);
      }
      const editor = requireEditor(ctx);
      if (findPreset(editor, id) === void 0) {
        throw new PresetError("not-found", `preset "${id}" does not exist`, 404);
      }
      await editor.remove(presetRowId(id));
      return { id };
    }
  };
  authoringApi = async (operation, payload) => {
    const handler = api[operation];
    if (handler === void 0) throw new PresetError("bad-request", `unknown preset operation "${operation}"`, 404);
    return await handler(payload);
  };
  if (ctx.get("typert") !== void 0) ctx.plugin(PresetAuthoringRemoteService);
  ctx.effect(() => {
    const webServer = ctx.get("webServer");
    if (webServer?.register === void 0) return () => {
    };
    const dispose = webServer.register({
      kind: "prefix",
      path: "/sidebar/presets",
      handler: async (req, res) => {
        const httpReq = req;
        const httpRes = res;
        if (!isTrustedRequest(httpReq, trustedHosts)) {
          writeJson(httpRes, 403, { ok: false, error: { code: "forbidden", message: "forbidden" } });
          return;
        }
        const contentType = header(httpReq.headers, "content-type") ?? "";
        if (!contentType.toLowerCase().includes("application/json")) {
          writeJson(httpRes, 415, { ok: false, error: { code: "bad-request", message: "content-type must be application/json" } });
          return;
        }
        const origin = header(httpReq.headers, "origin");
        if (origin !== void 0 && origin !== "null") {
          let originHost;
          try {
            originHost = new URL(origin).hostname;
          } catch {
            writeJson(httpRes, 403, { ok: false, error: { code: "forbidden", message: "forbidden" } });
            return;
          }
          if (!isLoopbackHostname(originHost) && !trustedHosts.some((entry) => {
            try {
              return new URL(`http://${entry}`).hostname === originHost;
            } catch {
              return false;
            }
          })) {
            writeJson(httpRes, 403, { ok: false, error: { code: "forbidden", message: "forbidden" } });
            return;
          }
        }
        if (httpReq.method !== "POST") {
          writeJson(httpRes, 405, { ok: false, error: { code: "method-error", message: "method not allowed" } });
          return;
        }
        const pathname = new URL(httpReq.url ?? "/", "http://dsh.internal").pathname;
        const method = pathname.startsWith("/sidebar/presets/") ? pathname.slice("/sidebar/presets/".length) : void 0;
        if (method === void 0 || method.includes("/")) {
          writeError(httpRes, new PresetError("not-found", "unknown presets method", 404));
          return;
        }
        try {
          const payload = await readJsonBody(httpReq);
          const handler = api[method];
          if (handler === void 0) {
            throw new PresetError("not-found", `unknown presets method "${method}"`, 404);
          }
          writeOk(httpRes, await handler(payload));
        } catch (error) {
          writeError(httpRes, error);
        }
      }
    });
    return () => {
      if (typeof dispose === "function") dispose();
    };
  }, "dsh-enpoi-preset-authoring: /sidebar/presets routes");
}
export {
  Config,
  PresetAuthoringRemoteService,
  apply,
  inject,
  name
};
