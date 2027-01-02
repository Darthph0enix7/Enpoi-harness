var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __knownSymbol = (name2, symbol) => (symbol = Symbol[name2]) ? symbol : Symbol.for("Symbol." + name2);
var __typeError = (msg) => {
  throw TypeError(msg);
};
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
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
var __accessCheck = (obj, member, msg) => member.has(obj) || __typeError("Cannot " + msg);
var __privateIn = (member, obj) => Object(obj) !== obj ? __typeError('Cannot use the "in" operator on this value') : member.has(obj);
var __privateGet = (obj, member, getter) => (__accessCheck(obj, member, "read from private field"), getter ? getter.call(obj) : member.get(obj));
var __privateSet = (obj, member, value, setter) => (__accessCheck(obj, member, "write to private field"), setter ? setter.call(obj, value) : member.set(obj, value), value);
var __privateMethod = (obj, member, method) => (__accessCheck(obj, member, "access private method"), method);

// src/remote.ts
var remote_exports = {};
__export(remote_exports, {
  JarvisRemoteService: () => JarvisRemoteService,
  mountJarvisRemote: () => mountJarvisRemote
});
import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
function mountJarvisRemote(ctx, admin) {
  return new JarvisRemoteService(ctx, admin);
}
var _credentialRefs_dec, _memoryRescind_dec, _memorySearch_dec, _memoryStatus_dec, _toolsRemove_dec, _toolsCreate_dec, _toolsRead_dec, _toolsList_dec, _skillsDelete_dec, _skillsCreate_dec, _skillsRead_dec, _skillsList_dec, _mcpServersSetEnabled_dec, _mcpServersRemove_dec, _mcpServersSave_dec, _mcpServersList_dec, _seatGroupsSet_dec, _seatGroups_dec, _resetPrompt_dec, _mutate_dec, _describe_dec, _status_dec, _a, _init, JarvisRemoteService;
var init_remote = __esm({
  "src/remote.ts"() {
    "use strict";
    JarvisRemoteService = class extends (_a = TypertRemoteService, _status_dec = [Remote], _describe_dec = [Remote], _mutate_dec = [Remote], _resetPrompt_dec = [Remote], _seatGroups_dec = [Remote], _seatGroupsSet_dec = [Remote], _mcpServersList_dec = [Remote], _mcpServersSave_dec = [Remote], _mcpServersRemove_dec = [Remote], _mcpServersSetEnabled_dec = [Remote], _skillsList_dec = [Remote], _skillsRead_dec = [Remote], _skillsCreate_dec = [Remote], _skillsDelete_dec = [Remote], _toolsList_dec = [Remote], _toolsRead_dec = [Remote], _toolsCreate_dec = [Remote], _toolsRemove_dec = [Remote], _memoryStatus_dec = [Remote], _memorySearch_dec = [Remote], _memoryRescind_dec = [Remote], _credentialRefs_dec = [Remote], _a) {
      constructor(ctx, admin) {
        super(ctx, "enpoiJarvis");
        this.admin = admin;
        __runInitializers(_init, 5, this);
      }
      async status() {
        return await this.admin.status();
      }
      describe() {
        return this.admin.describe();
      }
      async mutate(ops, expectedRevision) {
        return await this.admin.mutate(ops, expectedRevision);
      }
      async resetPrompt(expectedRevision) {
        return await this.admin.resetPrompt(expectedRevision);
      }
      seatGroups() {
        return this.admin.seatGroups();
      }
      async seatGroupsSet(request) {
        return await this.admin.seatGroupSet(request);
      }
      mcpServersList() {
        return this.admin.mcpServersList();
      }
      async mcpServersSave(request) {
        return await this.admin.mcpServersSave(request);
      }
      async mcpServersRemove(request) {
        return await this.admin.mcpServersRemove(request);
      }
      async mcpServersSetEnabled(request) {
        return await this.admin.mcpServersSetEnabled(request);
      }
      skillsList() {
        return this.admin.skillsList();
      }
      skillsRead(name2) {
        return this.admin.skillsRead(name2);
      }
      skillsCreate(request) {
        return this.admin.skillsCreate(request);
      }
      skillsDelete(name2) {
        return this.admin.skillsDelete(name2);
      }
      toolsList() {
        return this.admin.toolsList();
      }
      toolsRead(id) {
        return this.admin.toolsRead(id);
      }
      toolsCreate(request) {
        return this.admin.toolsCreate(request);
      }
      toolsRemove(id) {
        return this.admin.toolsRemove(id);
      }
      memoryStatus() {
        return this.admin.memoryStatus();
      }
      memorySearch(request) {
        return this.admin.memorySearch(request);
      }
      memoryRescind(request) {
        return this.admin.memoryRescind(request);
      }
      async credentialRefs() {
        return await this.admin.credentialRefs();
      }
    };
    _init = __decoratorStart(_a);
    __decorateElement(_init, 1, "status", _status_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "describe", _describe_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "mutate", _mutate_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "resetPrompt", _resetPrompt_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "seatGroups", _seatGroups_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "seatGroupsSet", _seatGroupsSet_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "mcpServersList", _mcpServersList_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "mcpServersSave", _mcpServersSave_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "mcpServersRemove", _mcpServersRemove_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "mcpServersSetEnabled", _mcpServersSetEnabled_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "skillsList", _skillsList_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "skillsRead", _skillsRead_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "skillsCreate", _skillsCreate_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "skillsDelete", _skillsDelete_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "toolsList", _toolsList_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "toolsRead", _toolsRead_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "toolsCreate", _toolsCreate_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "toolsRemove", _toolsRemove_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "memoryStatus", _memoryStatus_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "memorySearch", _memorySearch_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "memoryRescind", _memoryRescind_dec, JarvisRemoteService);
    __decorateElement(_init, 1, "credentialRefs", _credentialRefs_dec, JarvisRemoteService);
    __decoratorMetadata(_init, JarvisRemoteService);
  }
});

// src/index.ts
import { existsSync as existsSync9, mkdirSync as mkdirSync7, readdirSync as readdirSync3, readFileSync as readFileSync8, rmSync as rmSync2 } from "node:fs";
import { homedir as homedir4 } from "node:os";
import { join as join8 } from "node:path";
import { scopeOf } from "@deepseek-ai/dsh-scope";
import Schema from "@deepseek-ai/schemastery";

// src/core.ts
import { randomUUID } from "node:crypto";

// src/usage.ts
function count(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
var UsageAccumulator = class {
  input = 0;
  output = 0;
  cacheRead = 0;
  cacheWrite = 0;
  reasoning = 0;
  routes = /* @__PURE__ */ new Map();
  /**
   * Add one assistant message's usage buckets and route.
   * @param buckets - provider-reported token buckets.
   * @param route - message source provider/model, when present.
   * @returns tokens added (the existing `usage.tokens` total contribution).
   */
  add(buckets, route) {
    const input = count(buckets.inputTokens);
    const output2 = count(buckets.outputTokens);
    const cacheRead = count(buckets.cacheReadTokens);
    const cacheWrite = count(buckets.cacheWriteTokens);
    const reasoning = count(buckets.reasoningTokens);
    const tokens = input + output2 + cacheRead + cacheWrite;
    if (tokens === 0 && reasoning === 0) return 0;
    this.input += input;
    this.output += output2;
    this.cacheRead += cacheRead;
    this.cacheWrite += cacheWrite;
    this.reasoning += reasoning;
    const provider = typeof route?.provider === "string" ? route.provider.trim() : "";
    const model = typeof route?.model === "string" ? route.model.trim() : "";
    if (provider !== "" || model !== "") {
      const key = `${provider}/${model}`;
      const current = this.routes.get(key) ?? { provider, model, tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      current.tokens += tokens;
      current.input += input;
      current.output += output2;
      current.cacheRead += cacheRead;
      current.cacheWrite += cacheWrite;
      this.routes.delete(key);
      this.routes.set(key, current);
    }
    return tokens;
  }
  /** Existing total token count (input + output + cacheRead + cacheWrite). */
  get tokens() {
    return this.input + this.output + this.cacheRead + this.cacheWrite;
  }
  /**
   * Build the detailed aggregate; cost is computed when every contributing
   * route has a configured price.
   * @param prices - optional map of `provider/model` to USD per-million rates.
   * @returns the detailed usage, or undefined when nothing was recorded.
   */
  detail(prices = {}) {
    if (this.input === 0 && this.output === 0 && this.cacheRead === 0 && this.cacheWrite === 0 && this.reasoning === 0) return void 0;
    let primary;
    for (const row of this.routes.values()) {
      if (primary === void 0 || row.tokens >= primary.tokens) primary = row;
    }
    const provider = primary?.provider ?? "";
    const model = primary?.model ?? "";
    const cost = computeCost(this.routes.values(), prices);
    return {
      tokens: this.tokens,
      input: this.input,
      output: this.output,
      cacheRead: this.cacheRead,
      cacheWrite: this.cacheWrite,
      reasoning: this.reasoning,
      provider,
      model,
      ...cost === void 0 ? {} : { cost }
    };
  }
};
function computeCost(routes, prices) {
  let total = 0;
  let priced = 0;
  for (const route of routes) {
    if (route.tokens === 0) continue;
    const key = `${route.provider}/${route.model}`;
    const price = prices[key];
    if (price === void 0 || !validPrice(price)) return void 0;
    const cacheReadRate = price.cacheRead ?? price.input;
    const cacheWriteRate = price.cacheWrite ?? price.input;
    total += (route.input * price.input + route.output * price.output + route.cacheRead * cacheReadRate + route.cacheWrite * cacheWriteRate) / 1e6;
    priced += 1;
  }
  if (priced === 0) return void 0;
  return Math.round(total * 1e6) / 1e6;
}
function validPrice(price) {
  return Number.isFinite(price.input) && price.input >= 0 && Number.isFinite(price.output) && price.output >= 0 && (price.cacheRead === void 0 || Number.isFinite(price.cacheRead) && price.cacheRead >= 0) && (price.cacheWrite === void 0 || Number.isFinite(price.cacheWrite) && price.cacheWrite >= 0);
}
function normalizePrices(input) {
  const out = {};
  if (input === null || typeof input !== "object" || Array.isArray(input)) return out;
  for (const [route, raw] of Object.entries(input)) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw;
    const priceInput = typeof record.input === "number" && Number.isFinite(record.input) && record.input >= 0 ? record.input : void 0;
    const output2 = typeof record.output === "number" && Number.isFinite(record.output) && record.output >= 0 ? record.output : void 0;
    if (priceInput === void 0 || output2 === void 0) continue;
    const cacheRead = typeof record.cacheRead === "number" && Number.isFinite(record.cacheRead) && record.cacheRead >= 0 ? record.cacheRead : void 0;
    const cacheWrite = typeof record.cacheWrite === "number" && Number.isFinite(record.cacheWrite) && record.cacheWrite >= 0 ? record.cacheWrite : void 0;
    out[route.trim()] = {
      input: priceInput,
      output: output2,
      ...cacheRead === void 0 ? {} : { cacheRead },
      ...cacheWrite === void 0 ? {} : { cacheWrite }
    };
  }
  return out;
}
function buildResultUsage(tokens, detail, extended) {
  const base = {
    tokens: Math.max(0, Math.floor(tokens)),
    ...detail?.cost === void 0 ? {} : { cost: detail.cost }
  };
  if (!extended) return base;
  return {
    ...base,
    input: detail?.input ?? 0,
    output: detail?.output ?? 0,
    cacheRead: detail?.cacheRead ?? 0,
    cacheWrite: detail?.cacheWrite ?? 0,
    reasoning: detail?.reasoning ?? 0,
    ...detail?.provider === void 0 || detail.provider === "" ? {} : { provider: detail.provider },
    ...detail?.model === void 0 || detail.model === "" ? {} : { model: detail.model }
  };
}

// src/shell-readers.ts
function longOptions(flags, values = "", optional = "") {
  const table = { help: "flag", version: "flag" };
  for (const [names, kind] of [[flags, "flag"], [values, "value"], [optional, "optional"]]) {
    for (const name2 of names.split(" ")) if (name2 !== "") table[name2] = kind;
  }
  return table;
}
function readOptions(args, spec) {
  const options = [];
  const operands = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      operands.push(...args.slice(index + 1));
      break;
    }
    if (arg === "-" || !arg.startsWith("-")) {
      if (spec.stopAtOperand === true) {
        operands.push(...args.slice(index));
        break;
      }
      operands.push(arg);
      continue;
    }
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const written = arg.slice(2, equals < 0 ? void 0 : equals);
      const matches = Object.hasOwn(spec.long, written) ? [written] : Object.keys(spec.long).filter((name3) => name3.startsWith(written));
      const name2 = matches[0];
      if (matches.length !== 1 || name2 === void 0) return { problem: `option ${arg}` };
      if (equals >= 0) options.push({ name: name2, value: arg.slice(equals + 1) });
      else if (spec.long[name2] === "value") {
        index += 1;
        const value = args[index];
        if (value === void 0) return { problem: `option ${arg} without a value` };
        options.push({ name: name2, value });
      } else options.push({ name: name2 });
      continue;
    }
    for (let cursor = 1; cursor < arg.length; cursor += 1) {
      const name2 = arg[cursor] ?? "";
      if (spec.flags.includes(name2)) {
        options.push({ name: name2 });
        continue;
      }
      const attached = arg.slice(cursor + 1);
      if (spec.optional?.includes(name2) === true) {
        options.push(attached === "" ? { name: name2 } : { name: name2, value: attached });
        break;
      }
      if (spec.values?.includes(name2) !== true) return { problem: `option -${name2}` };
      if (attached !== "") options.push({ name: name2, value: attached });
      else {
        index += 1;
        const value = args[index];
        if (value === void 0) return { problem: `option -${name2} without a value` };
        options.push({ name: name2, value });
      }
      break;
    }
  }
  return { options, operands };
}
var SED_UNCLEAR = "sed script is not understood";
function sedScriptProblem(script) {
  let index = 0;
  const skip = (pattern) => {
    while (index < script.length && pattern.test(script[index] ?? "")) index += 1;
  };
  const delimited = (delimiter) => {
    while (index < script.length) {
      const char = script[index];
      if (char === "\\") {
        index += 2;
        continue;
      }
      index += 1;
      if (char === delimiter) return true;
      if (char === "\n") return false;
    }
    return false;
  };
  const address = () => {
    const char = script[index] ?? "";
    if (/[0-9]/u.test(char)) {
      skip(/[0-9~]/u);
      return true;
    }
    if (char === "$") {
      index += 1;
      return true;
    }
    if (char !== "/" && char !== "\\") return false;
    index += char === "/" ? 1 : 2;
    const delimiter = script[index - 1];
    if (delimiter === void 0 || delimiter === "\n" || delimiter === "\\" || !delimited(delimiter)) return void 0;
    skip(/[IM]/u);
    return true;
  };
  for (; ; ) {
    skip(/[\s;]/u);
    if (index >= script.length) return void 0;
    const first = address();
    if (first === void 0) return SED_UNCLEAR;
    if (first) {
      skip(/[ \t]/u);
      if (script[index] === ",") {
        index += 1;
        skip(/[ \t]/u);
        if (/[+~]/u.test(script[index] ?? "")) {
          index += 1;
          skip(/[0-9]/u);
        } else if (address() !== true) return SED_UNCLEAR;
      }
    }
    skip(/[ \t!]/u);
    const command = script[index] ?? "";
    index += 1;
    if (command === "{") continue;
    if (command === "#" || command === "r" || command === "R") {
      skip(/[^\n]/u);
      continue;
    }
    if (command === "a" || command === "i" || command === "c") {
      while (index < script.length && script[index] !== "\n") index += script[index] === "\\" ? 2 : 1;
      continue;
    }
    if (command === "w" || command === "W") return "sed script writes a file";
    if (command === "e") return "sed script runs a command";
    if (command === "s" || command === "y") {
      const delimiter = script[index];
      index += 1;
      if (delimiter === void 0 || delimiter === "\n" || delimiter === "\\") return SED_UNCLEAR;
      if (!delimited(delimiter) || !delimited(delimiter)) return SED_UNCLEAR;
      if (command === "s") {
        skip(/[gpiImM0-9]/u);
        if (script[index] === "w") return "sed script writes a file";
        if (script[index] === "e") return "sed script runs a command";
      }
    } else if (command === ":" || command === "b" || command === "t" || command === "T" || command === "v") {
      skip(/[ \t]/u);
      skip(/[^\s;}]/u);
    } else if (command === "l" || command === "L" || command === "q" || command === "Q") {
      skip(/[ \t0-9]/u);
    } else if (command === "" || !"=dDgGhHnNpPxzF}".includes(command)) return SED_UNCLEAR;
    skip(/[ \t\r]/u);
    if (index < script.length && !/[\n;}#]/u.test(script[index] ?? "")) return SED_UNCLEAR;
  }
}
var AWK_UNCLEAR = "awk program is not understood";
var AWK_KEYWORDS = /* @__PURE__ */ new Set([
  "print",
  "printf",
  "return",
  "in",
  "else",
  "do",
  "case",
  "if",
  "while",
  "for",
  "switch",
  "exit",
  "delete"
]);
function awkProgramProblem(program) {
  const open = [];
  let printDepth;
  let value = false;
  let word = "";
  let index = 0;
  while (index < program.length) {
    const char = program[index] ?? "";
    const next = program[index + 1];
    const before = word;
    if (char === " " || char === "	" || char === "\r") {
      index += 1;
      continue;
    }
    word = "";
    if (char === "\\") {
      if (next !== "\n") return AWK_UNCLEAR;
      index += 2;
      word = before;
    } else if (char === "#") {
      while (index < program.length && program[index] !== "\n") index += 1;
    } else if (char === '"' || char === "/" && !value) {
      if (char === "/" && before === "getline") return AWK_UNCLEAR;
      let bracket = false;
      for (index += 1; program[index] !== char; index += 1) {
        const inner = program[index];
        if (inner === void 0 || inner === "\n") return AWK_UNCLEAR;
        if (inner === "\\") index += 1;
        else if (inner === "[") bracket = true;
        else if (inner === "]") bracket = false;
      }
      if (char === "/" && bracket) return AWK_UNCLEAR;
      index += 1;
      value = true;
    } else if (/[A-Za-z_]/u.test(char)) {
      const start = index;
      while (/[A-Za-z0-9_]/u.test(program[index] ?? "")) index += 1;
      word = program.slice(start, index);
      if (word === "system") return "awk system() runs a command";
      if (word === "print" || word === "printf") printDepth = open.length;
      value = !AWK_KEYWORDS.has(word) && word !== "getline";
    } else if (/[0-9.]/u.test(char)) {
      while (/[A-Za-z0-9_.]/u.test(program[index] ?? "")) index += 1;
      value = true;
    } else if (char === "(" || char === "[") {
      open.push(char === "(" && ["if", "while", "for", "switch"].includes(before));
      index += 1;
      value = false;
    } else if (char === ")" || char === "]") {
      value = open.pop() !== true;
      index += 1;
    } else if ((char === "+" || char === "-") && next === char) {
      index += 2;
    } else {
      if (char === "@" || char === "'" || char === "`") return AWK_UNCLEAR;
      if (char === "|" && next !== "|") return "awk pipe runs a command";
      if (char === ">" && printDepth !== void 0 && open.length <= printDepth) return "awk redirect writes a file";
      if (char === ";" || char === "{" || char === "}") printDepth = void 0;
      index += char === "|" ? 2 : 1;
      value = false;
    }
  }
  return void 0;
}

// src/effects.ts
var DEFAULT_HUB_READ_ONLY_TOOLS = [
  "notes_for",
  "notes_search",
  "devices_status",
  "knowledge_search",
  "knowledge_facts",
  "calendar_agenda",
  "calendar_events_list",
  "tasks_list",
  "task_list",
  "unical_events",
  "unical_changes",
  "unical_course_rules_list",
  "operator_rules_list",
  "automation_list",
  "automation_status",
  "automation_get",
  "automation_history",
  "automation_candidates_list",
  "automation_playbook_get",
  "approval_status",
  "report_progress",
  "collection_list",
  "collection_get",
  "collection_search",
  "index_list",
  "playbook_get",
  "learning_suggestions_list",
  "fast_tool_list",
  "memory_search",
  "memory_list",
  "memory_get",
  "revoked"
];
function matchesHubReadOnlyTool(name2, allowList = DEFAULT_HUB_READ_ONLY_TOOLS) {
  for (const entry of allowList) {
    const pattern = entry.trim();
    if (pattern === "") continue;
    if (matchesToolPattern(name2, pattern)) return true;
    for (const prefix of ["mcp__jarvis-hub__", "mcp__jarvis__"]) {
      if (matchesToolPattern(name2, `${prefix}${pattern}`)) return true;
    }
  }
  return false;
}
var DEFAULT_READ_ONLY_COMMANDS = [
  "ls",
  "du",
  "df",
  "cat",
  "head",
  "tail",
  "find",
  "grep",
  "rg",
  "stat",
  "wc",
  "file",
  "which",
  "echo",
  "pwd",
  "date",
  "git",
  "ps",
  "free",
  "uptime",
  "sed",
  // Common read filters (doc 120 A1).
  "sort",
  "uniq",
  "cut",
  "tr",
  "awk",
  "jq",
  "xargs",
  "tree",
  "env",
  "printenv",
  "realpath",
  "basename",
  "dirname",
  // Shell state and inspection commands without a writing form.
  "cd",
  "test",
  "true",
  "false",
  "id",
  "whoami",
  "uname",
  "nproc",
  "sha256sum",
  "md5sum",
  "cmp",
  // Accepted only in their reading forms; see COMMAND_RULES.
  "command",
  "ss",
  "systemctl",
  "journalctl"
];
var DEFAULT_PWSH_READ_ONLY_COMMANDS = [
  ...DEFAULT_READ_ONLY_COMMANDS,
  "Get-ChildItem",
  "Get-Content",
  "Get-Item",
  "Get-ItemProperty",
  "Get-Location",
  "Get-Process",
  "Get-Date",
  "Get-Command",
  "Get-Help",
  "Get-Member",
  "Get-FileHash",
  "Get-Acl",
  "Get-PSDrive",
  "Get-Volume",
  "Get-ComputerInfo",
  "Get-CimInstance",
  "Get-WmiObject",
  "Select-String",
  "Select-Object",
  "Where-Object",
  "Sort-Object",
  "Measure-Object",
  "Format-Table",
  "Format-List",
  "Format-Wide",
  "Out-String",
  "Out-Host",
  "Out-Default",
  "Test-Path",
  "Resolve-Path",
  "Split-Path",
  "Join-Path",
  "ConvertFrom-Json",
  "ConvertTo-Json",
  "Write-Output",
  "Write-Host",
  "Write-Verbose",
  "Get-Unique",
  "Group-Object",
  "Compare-Object",
  // Common Windows command/alias spellings (read-only).
  "dir",
  "type",
  "findstr",
  "where",
  "gci",
  "gc",
  "gi",
  "gps",
  "ls",
  "cat",
  "select",
  "sort",
  "measure",
  "ft",
  "fl",
  "sls"
];
var SHELL_TOOLS = /* @__PURE__ */ new Set(["bash", "pwsh", "shell", "run_shell"]);
var WRITE_CLASS_TOOLS = [
  "edit",
  "write",
  "apply_patch",
  "patch",
  "str_replace_editor",
  "str_replace",
  "mkdir",
  "rm",
  "rmdir",
  "mv",
  "cp",
  "copy",
  "delete",
  "move",
  "rename",
  "touch",
  "create",
  "create_file",
  "write_file",
  "edit_file",
  "multi_edit",
  "notebook_edit",
  "jarvis_memory_save",
  "jarvis_memory_confirm",
  "jarvis_memory_rescind",
  "jarvis_settings_set",
  "jarvis_mcp_save",
  "jarvis_mcp_enable",
  "jarvis_mcp_remove",
  "jarvis_skill_write",
  "jarvis_skill_delete",
  "jarvis_tool_create",
  "jarvis_tool_remove",
  "jarvis_role_save",
  "jarvis_role_remove",
  "jarvis_seat_groups_set"
];
var WRITE_CLASS_SET = new Set(WRITE_CLASS_TOOLS);
function parseRedirect(command, index) {
  let cursor = index;
  const char = command[cursor] ?? "";
  if (char === "<") return { next: cursor + 1, problem: "shell redirect" };
  if (char === "&") {
    if (command[cursor + 1] !== ">") return { next: cursor + 1, problem: "background command" };
    cursor += 2;
    if (command[cursor] === ">") cursor += 1;
    return parseRedirectTarget(command, cursor);
  }
  cursor += 1;
  if (command[cursor] === ">") cursor += 1;
  if (command[cursor] === "&") {
    cursor += 1;
    const start = cursor;
    while (/[0-9]/u.test(command[cursor] ?? "")) cursor += 1;
    if (cursor === start) return { next: cursor, problem: "shell redirect" };
    const after = command[cursor];
    if (after !== void 0 && !/[\s;|&)]/u.test(after)) return { next: cursor, problem: "shell redirect" };
    return { next: cursor };
  }
  return parseRedirectTarget(command, cursor);
}
function parseRedirectTarget(command, cursor) {
  while (command[cursor] === " " || command[cursor] === "	") cursor += 1;
  const rest = command.slice(cursor);
  for (const target of ["/dev/null", "$null"]) {
    if (rest.slice(0, target.length).toLowerCase() !== target) continue;
    const after = command[cursor + target.length];
    if (after === void 0 || /[\s;|&)\r\n]/u.test(after)) {
      return { next: cursor + target.length };
    }
  }
  return { next: cursor, problem: "shell redirect" };
}
function splitShellSegments(command, dialect) {
  const segments = [];
  let segment = [];
  let token = "";
  let tokenQuoted = false;
  let inToken = false;
  const pushToken = () => {
    if (!inToken) return;
    segment.push(token);
    token = "";
    tokenQuoted = false;
    inToken = false;
  };
  const pushSegment = () => {
    pushToken();
    if (segment.length > 0) segments.push(segment);
    segment = [];
  };
  const problem = (reason) => ({ segments, problem: reason });
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? "";
    if (char === "'") {
      const end = command.indexOf("'", index + 1);
      if (end < 0) return problem("unterminated single quote");
      if (dialect === "posix" && token.endsWith("$")) return problem("escaped quoting");
      token += command.slice(index + 1, end);
      tokenQuoted = true;
      inToken = true;
      index = end;
      continue;
    }
    if (char === '"') {
      let value = "";
      let closed = false;
      let cursor = index + 1;
      for (; cursor < command.length; cursor += 1) {
        const inner = command[cursor] ?? "";
        if (inner === '"') {
          closed = true;
          break;
        }
        if (inner === "\\" && dialect === "posix" && cursor + 1 < command.length) {
          cursor += 1;
          const escaped = command[cursor] ?? "";
          if (escaped !== "\n") value += '$`"\\'.includes(escaped) ? escaped : `\\${escaped}`;
          continue;
        }
        value += inner;
      }
      if (!closed) return problem("unterminated double quote");
      if (value.includes("`") || value.includes("$(")) return problem("command substitution");
      token += value;
      tokenQuoted = true;
      inToken = true;
      index = cursor;
      continue;
    }
    if (char === "`") return problem("command substitution");
    if (char === "$" && command[index + 1] === "(") return problem("command substitution");
    if (char === "#" && !inToken) {
      const end = command.indexOf("\n", index);
      if (end < 0) break;
      index = end - 1;
      continue;
    }
    if (char === "\\" && dialect === "posix" && index + 1 < command.length) {
      index += 1;
      if (command[index] === "\n") continue;
      token += command[index] ?? "";
      inToken = true;
      continue;
    }
    if (char === " " || char === "	" || char === "\r") {
      pushToken();
      continue;
    }
    if (char === "\n") {
      pushSegment();
      continue;
    }
    if (char === ";") {
      pushSegment();
      continue;
    }
    if (char === "|") {
      if (command[index + 1] === "|" || command[index + 1] === "&") {
        if (command[index + 1] === "&") return problem("pipe to stderr is mutating");
        index += 1;
      }
      pushSegment();
      continue;
    }
    if (char === "&") {
      if (command[index + 1] === "&") {
        index += 1;
        pushSegment();
        continue;
      }
      if (command[index + 1] === ">") {
        const redirect = parseRedirect(command, index);
        if (redirect.problem !== void 0) return problem(redirect.problem);
        index = redirect.next - 1;
        continue;
      }
      return problem("background command");
    }
    if (char === ">" || char === "<") {
      if (inToken && !tokenQuoted && /^[0-9]+$/u.test(token)) {
        token = "";
        inToken = false;
      }
      const redirect = parseRedirect(command, index);
      if (redirect.problem !== void 0) return problem(redirect.problem);
      index = redirect.next - 1;
      continue;
    }
    if (char === "(" || char === ")" || char === "{" || char === "}") return problem("shell grouping");
    token += char;
    inToken = true;
  }
  pushSegment();
  void tokenQuoted;
  return { segments };
}
var SYSTEM_FOLDERS = /* @__PURE__ */ new Set(["/bin", "/sbin", "/usr/bin", "/usr/sbin", "/usr/local/bin", "c:/windows/system32"]);
var DISPLAY_VARIABLE = /^(?:LC_[A-Z]+|LANG|LANGUAGE|TZ|NO_COLOR|FORCE_COLOR|CLICOLOR|COLUMNS|LINES|TERM|GIT_OPTIONAL_LOCKS)$/u;
var PAGER_VARIABLE = /^(?:[A-Z]+_)?PAGER$/u;
function assignmentProblem(assignment) {
  const equals = assignment.indexOf("=");
  const name2 = assignment.slice(0, equals);
  if (DISPLAY_VARIABLE.test(name2)) return void 0;
  if (PAGER_VARIABLE.test(name2) && ["", "cat"].includes(assignment.slice(equals + 1))) return void 0;
  return `variable ${name2} may change what runs`;
}
function allowedCommand(word, allowed, dialect) {
  const path = dialect === "pwsh" ? word.toLowerCase().replaceAll("\\", "/") : word;
  const slash = path.lastIndexOf("/");
  if (slash >= 0 && !SYSTEM_FOLDERS.has(path.slice(0, slash))) return void 0;
  const name2 = path.slice(slash + 1);
  return allowed.has(name2) ? name2 : void 0;
}
var SED_OPTIONS = {
  flags: "nErsuzb",
  values: "ef",
  optional: "i",
  long: longOptions(
    "quiet silent debug follow-symlinks null-data zero-terminated posix regexp-extended separate sandbox unbuffered binary",
    "expression file line-length",
    "in-place"
  )
};
var SORT_OPTIONS = {
  flags: "bdfghiMnRrVcCmsuz",
  values: "kStTo",
  long: longOptions(
    "ignore-leading-blanks dictionary-order ignore-case general-numeric-sort human-numeric-sort ignore-nonprinting month-sort numeric-sort random-sort reverse version-sort debug merge stable unique zero-terminated",
    "random-source sort batch-size compress-program files0-from key output buffer-size field-separator temporary-directory parallel",
    "check"
  )
};
var UNIQ_OPTIONS = {
  flags: "cdDuiz",
  values: "fsw",
  long: longOptions("count repeated ignore-case unique zero-terminated", "skip-fields skip-chars check-chars", "all-repeated group")
};
var DATE_OPTIONS = {
  flags: "uR",
  values: "dfrs",
  optional: "I",
  long: longOptions("debug resolution rfc-email rfc-822 rfc-2822 utc universal uct", "date file reference rfc-3339 set", "iso-8601")
};
var FILE_OPTIONS = {
  flags: "bcdEhikLlnNrsSzZ0vCp",
  values: "eFfmP",
  long: longOptions(
    "brief checking-printout compile debug extension apple mime mime-type mime-encoding keep-going list dereference no-dereference no-buffer no-pad print0 preserve-date raw special-files no-sandbox uncompress uncompress-noreport",
    "exclude exclude-quiet files-from separator magic-file parameter"
  )
};
var AWK_OPTIONS = {
  flags: "bnrPS",
  values: "Fve",
  stopAtOperand: true,
  long: longOptions("characters-as-bytes non-decimal-data re-interval posix sandbox traditional", "field-separator assign source")
};
var ENV_OPTIONS = {
  flags: "i0v",
  values: "uC",
  stopAtOperand: true,
  long: longOptions("ignore-environment null debug", "unset chdir")
};
var XARGS_OPTIONS = {
  flags: "0oprtx",
  values: "adEILnPs",
  optional: "eil",
  stopAtOperand: true,
  long: longOptions(
    "null open-tty interactive no-run-if-empty verbose exit show-limits",
    "arg-file delimiter max-args max-procs max-chars",
    "eof replace max-lines"
  )
};
function isRefusedLongOption(arg, refused, reading = []) {
  const name2 = arg.split("=", 1)[0] ?? arg;
  return name2.length > 2 && name2.startsWith("--") && !reading.includes(name2) && refused.some((option) => option.startsWith(name2));
}
function refusing(spec, refused, reason) {
  return (args) => {
    const read = readOptions(args, spec);
    if (read.problem !== void 0) return read.problem;
    return read.options.some((option) => refused.includes(option.name)) ? reason : void 0;
  };
}
var sortRule = refusing(SORT_OPTIONS, ["o", "output", "T", "temporary-directory", "compress-program"], "sort writes a file or runs a program");
var PWSH_SORT_PARAMETERS = ["-property", "-descending", "-unique", "-top", "-bottom", "-stable", "-casesensitive", "-culture", "-inputobject"];
var COMMAND_RULES = {
  tee: () => "tee writes files",
  find: (args) => args.some((arg) => ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"].includes(arg)) ? "find with a write or exec action" : void 0,
  sed: (args) => {
    const read = readOptions(args, SED_OPTIONS);
    if (read.problem !== void 0) return read.problem;
    if (read.options.some((option) => option.name === "i" || option.name === "in-place")) return "sed in-place edit";
    if (read.options.some((option) => option.name === "f" || option.name === "file")) return "sed script file is not checked";
    const scripts = read.options.filter((option) => option.name === "e" || option.name === "expression").map((option) => option.value ?? "");
    return sedScriptProblem(scripts.length > 0 ? scripts.join("\n") : read.operands[0] ?? "");
  },
  awk: (args) => {
    const read = readOptions(args, AWK_OPTIONS);
    if (read.problem !== void 0) return read.problem;
    const sources = read.options.filter((option) => option.name === "e" || option.name === "source").map((option) => option.value ?? "");
    return awkProgramProblem(sources.length > 0 ? sources.join("\n") : read.operands[0] ?? "");
  },
  git: (args) => {
    let cursor = 0;
    while (cursor < args.length) {
      const arg = args[cursor] ?? "";
      if (arg === "-C" || arg === "--git-dir" || arg === "--work-tree") {
        cursor += 2;
        continue;
      }
      if (arg.startsWith("--git-dir=") || arg.startsWith("--work-tree=") || arg === "--no-pager") {
        cursor += 1;
        continue;
      }
      if (arg.startsWith("-")) return `git global option ${arg}`;
      break;
    }
    const sub = args[cursor];
    if (sub === void 0) return "git without a subcommand";
    if (!["status", "log", "diff", "show"].includes(sub)) return `git ${sub} is not read-only`;
    return args.slice(cursor + 1).some((arg) => isRefusedLongOption(arg, ["--output", "--ext-diff", "--textconv"], ["--text"])) ? "git option writes a file or runs a program" : void 0;
  },
  command: (args) => args[0] === "-v" || args[0] === "-V" ? void 0 : "command runs another command",
  ss: (args) => args.some((arg) => isRefusedLongOption(arg, ["--kill", "--diag"]) || /^-[A-Za-z]*[KD]/u.test(arg)) ? "ss closes sockets or writes a file" : void 0,
  systemctl: (args) => {
    const sub = args.find((arg) => !["--user", "--system", "--no-pager"].includes(arg));
    const reading = ["status", "show", "cat", "is-active", "is-enabled", "is-failed", "list-units", "list-unit-files", "list-timers"];
    return sub === void 0 || !reading.includes(sub) ? `systemctl ${sub ?? "without a subcommand"} is not read-only` : void 0;
  },
  journalctl: (args) => args.some((arg) => isRefusedLongOption(arg, [
    "--vacuum-size",
    "--vacuum-files",
    "--vacuum-time",
    "--rotate",
    "--flush",
    "--sync",
    "--relinquish-var",
    "--smart-relinquish-var",
    "--setup-keys",
    "--update-catalog",
    "--cursor-file"
  ])) ? "journalctl changes the journal or writes a file" : void 0,
  date: (args) => {
    const read = readOptions(args, DATE_OPTIONS);
    if (read.problem !== void 0) return read.problem;
    return read.options.some((option) => option.name === "s" || option.name === "set") || read.operands.some((operand) => !operand.startsWith("+")) ? "date sets the clock" : void 0;
  },
  sort: (args, { dialect }) => {
    if (dialect === "pwsh" && args.every((arg) => !arg.startsWith("-") || arg.length > 2 && PWSH_SORT_PARAMETERS.some((parameter) => parameter.startsWith(arg.toLowerCase())))) return void 0;
    return sortRule(args, { allowed: /* @__PURE__ */ new Set(), dialect });
  },
  uniq: (args) => {
    const read = readOptions(args, UNIQ_OPTIONS);
    if (read.problem !== void 0) return read.problem;
    return read.operands.length > 1 ? "uniq output file" : void 0;
  },
  // -C compiles a magic file; -p sets the access time back.
  file: refusing(FILE_OPTIONS, ["C", "compile", "p", "preserve-date"], "file writes a magic file or file times"),
  // -R runs tree again in each folder and writes 00Tree.html there.
  tree: (args) => args.some((arg) => /^-[A-Za-z]*[oR]/u.test(arg) || isRefusedLongOption(arg, ["--output"])) ? "tree writes files" : void 0,
  rg: (args) => args.some((arg) => ["--pre", "--hostname-bin"].includes(arg.split("=", 1)[0] ?? "")) ? "rg runs a program" : void 0,
  env: (args, context2) => {
    const read = readOptions(args, ENV_OPTIONS);
    if (read.problem !== void 0) return read.problem;
    return segmentProblem(read.operands, context2, true);
  },
  xargs: (args, { allowed, dialect }) => {
    const read = readOptions(args, XARGS_OPTIONS);
    if (read.problem !== void 0) return read.problem;
    const child = read.operands[0] ?? "echo";
    const replaced = read.options.filter((option) => ["I", "i", "replace"].includes(option.name)).map((option) => option.value ?? "{}");
    if (replaced.some((text2) => child.includes(text2))) return "xargs takes the command from its input";
    const name2 = allowedCommand(child, allowed, dialect);
    if (name2 === void 0) return `unknown command ${child}`;
    return Object.hasOwn(COMMAND_RULES, name2) ? `xargs may pass writing arguments to ${name2}` : void 0;
  }
};
function segmentProblem(words, context2, bare = false) {
  let cursor = 0;
  for (; /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[cursor] ?? ""); cursor += 1) {
    const problem = assignmentProblem(words[cursor] ?? "");
    if (problem !== void 0) return problem;
  }
  const word = words[cursor];
  if (word === void 0) return bare ? void 0 : "assignment-only command";
  const name2 = allowedCommand(word, context2.allowed, context2.dialect);
  if (name2 === void 0) return `unknown command ${word}`;
  return Object.hasOwn(COMMAND_RULES, name2) ? COMMAND_RULES[name2]?.(words.slice(cursor + 1), context2) : void 0;
}
function classifyShellCommand(command, allowedCommands = DEFAULT_READ_ONLY_COMMANDS, dialect = "posix") {
  const trimmed = command.trim();
  if (trimmed === "") return { readOnly: false, reason: "empty shell command" };
  const split = splitShellSegments(trimmed, dialect);
  if (split.problem !== void 0) return { readOnly: false, reason: split.problem };
  if (split.segments.length === 0) return { readOnly: false, reason: "no command" };
  const source = dialect === "pwsh" ? [...DEFAULT_PWSH_READ_ONLY_COMMANDS, ...allowedCommands] : allowedCommands;
  const allowed = new Set(source.map((name2) => dialect === "pwsh" ? name2.trim().toLowerCase() : name2.trim()).filter((name2) => name2 !== ""));
  for (const segment of split.segments) {
    const problem = segmentProblem(segment, { allowed, dialect });
    if (problem !== void 0) return { readOnly: false, reason: problem };
  }
  return { readOnly: true, reason: "read-only command chain" };
}
function shellCommandOf(args) {
  let parsed = args;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return void 0;
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return void 0;
  const record = parsed;
  for (const key of ["command", "cmd", "script"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return void 0;
}
function classifyToolCall(call, settings = {}) {
  const name2 = call.name.trim();
  if (name2 === "") return { writeClass: true, reason: "unnamed tool" };
  const patterns = settings.readOnlyTools ?? DEFAULT_READ_ONLY_TOOLS;
  if (patterns.some((pattern) => matchesToolPattern(name2, pattern))) return { writeClass: false, reason: "read-only tool allowlist" };
  if (call.readOnlyHint === true) return { writeClass: false, reason: "tool declared readOnlyHint" };
  if (call.readOnlyHint !== false && matchesHubReadOnlyTool(name2, settings.hubReadOnlyTools ?? DEFAULT_HUB_READ_ONLY_TOOLS)) {
    return { writeClass: false, reason: "hub MCP read-only allowlist" };
  }
  if (SHELL_TOOLS.has(name2)) {
    const command = shellCommandOf(call.arguments);
    if (command === void 0) return { writeClass: true, reason: "shell call without a readable command" };
    const dialect = name2 === "pwsh" ? "pwsh" : "posix";
    const parsed = classifyShellCommand(command, settings.readOnlyCommands ?? DEFAULT_READ_ONLY_COMMANDS, dialect);
    return { writeClass: !parsed.readOnly, reason: `shell: ${parsed.reason}` };
  }
  if (WRITE_CLASS_SET.has(name2)) return { writeClass: true, reason: "write-class tool" };
  if (name2.startsWith("mcp__")) return { writeClass: true, reason: "MCP tool without readOnlyHint" };
  return { writeClass: true, reason: "unknown tool" };
}
function toolReadOnlyMetadata(name2, definition, readOnlyTools = DEFAULT_READ_ONLY_TOOLS, hubReadOnlyTools = DEFAULT_HUB_READ_ONLY_TOOLS) {
  const hintValue = definition?.annotations?.readOnlyHint;
  if (hintValue === true || definition?.readOnly === true) return { readOnly: true, readOnlyHint: true };
  if (hintValue === false || definition?.readOnly === false) return { readOnly: false, readOnlyHint: false };
  if (matchesHubReadOnlyTool(name2, hubReadOnlyTools)) return { readOnly: true };
  if (name2.startsWith("mcp__")) return { readOnly: false };
  if (name2 === "mcp") return { readOnly: false };
  const readOnly = !WRITE_CLASS_SET.has(name2) && readOnlyTools.some((pattern) => matchesToolPattern(name2, pattern));
  return { readOnly };
}
function parseDeclaredEffect(text2) {
  const match = /\beffects\b["'`]?\s*(?:[:=]|is)\s*["'`]?(none|applied|unknown)\b/iu.exec(text2);
  if (match === null) return void 0;
  const value = (match[1] ?? "").toLowerCase();
  return value === "none" || value === "applied" || value === "unknown" ? value : void 0;
}

// src/embed.ts
import { createHash } from "node:crypto";
var MAX_EMBED_TIMEOUT_MS = 15e3;
var MAX_EMBED_TEXTS = 16;
var EMBED_CHUNKER_VERSION = "v1";
var MAX_TEXT_CHARS = 32768;
var REQUEST_ID = /^req_[0-9A-Za-z]{8,64}$/u;
var EmbedEndpointError = class extends Error {
  constructor(httpStatus, code, message) {
    super(message);
    this.httpStatus = httpStatus;
    this.code = code;
    this.name = "EmbedEndpointError";
  }
};
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function parseEmbedRequest(input) {
  const bad = (message) => {
    throw new EmbedEndpointError(400, "embed/invalid", message);
  };
  if (!isRecord(input)) return bad("request body must be a JSON object");
  const allowed = ["requestId", "kind", "texts", "timeoutMs", "encoding"];
  for (const key of Object.keys(input)) if (!allowed.includes(key)) bad(`unexpected property "${key}"`);
  if (typeof input.requestId !== "string" || !REQUEST_ID.test(input.requestId)) bad('"requestId" must match ^req_[0-9A-Za-z]{8,64}$');
  if (input.kind !== "query" && input.kind !== "document") bad('"kind" must be "query" or "document"');
  if (!Array.isArray(input.texts)) return bad('"texts" must be an array');
  if (input.texts.length < 1) bad('"texts" must contain at least one text');
  if (input.texts.length > MAX_EMBED_TEXTS) bad(`"texts" has more than ${String(MAX_EMBED_TEXTS)} items`);
  const texts = input.texts.map((item, index) => {
    if (typeof item !== "string") return bad(`"texts[${String(index)}]" must be a string`);
    if (item.length > MAX_TEXT_CHARS) return bad(`"texts[${String(index)}]" is longer than ${String(MAX_TEXT_CHARS)} characters`);
    return item;
  });
  let timeoutMs;
  if (input.timeoutMs !== void 0) {
    if (typeof input.timeoutMs !== "number" || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > MAX_EMBED_TIMEOUT_MS) {
      bad(`"timeoutMs" must be an integer between 1 and ${String(MAX_EMBED_TIMEOUT_MS)}`);
    }
    timeoutMs = input.timeoutMs;
  }
  let encoding;
  if (input.encoding !== void 0) {
    if (input.encoding !== "int8-base64" && input.encoding !== "float") bad('"encoding" must be "int8-base64" or "float"');
    encoding = input.encoding;
  }
  return {
    requestId: input.requestId,
    kind: input.kind,
    texts,
    ...timeoutMs === void 0 ? {} : { timeoutMs },
    ...encoding === void 0 ? {} : { encoding }
  };
}
function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
}
function embedFingerprintHash(fingerprint) {
  return createHash("sha256").update(canonical(fingerprint)).digest("hex");
}
var EmbedMonitor = class {
  constructor(options) {
    this.options = options;
  }
  latest = { state: "unavailable", model: null, reason: "embedder has not been checked yet" };
  lastMeta;
  lastHash;
  disposed = false;
  /** Last observed status (synchronous; used by `status.get`/`status.embed`). */
  lastStatus() {
    return this.latest;
  }
  /** Last observed fingerprint metadata (tests/diagnostics). */
  lastFingerprint() {
    return this.lastMeta;
  }
  observe(snapshot) {
    this.latest = snapshot.status;
    const meta = snapshot.meta;
    if (meta === void 0) return;
    this.lastMeta = meta;
    const hash = embedFingerprintHash(meta.fingerprint);
    const previousHash = this.lastHash;
    const previous = this.previousMeta;
    this.lastHash = hash;
    this.previousMeta = meta;
    if (previousHash !== void 0 && previousHash !== hash && previous !== void 0 && !this.disposed) {
      try {
        this.options.onChange?.(meta, previous);
      } catch {
      }
    }
  }
  previousMeta;
  async snapshot(warm) {
    const embedder = this.options.embedder();
    if (embedder === void 0) {
      return { status: { state: "unavailable", model: null, reason: "embedder service is not mounted" } };
    }
    let prepared;
    try {
      prepared = await embedder.resolve?.();
    } catch (error) {
      const reason2 = error instanceof Error ? error.message : String(error);
      return { status: { state: "unavailable", model: null, reason: `embedder resolve failed: ${reason2}` } };
    }
    let status;
    try {
      status = embedder.status();
    } catch {
      status = { state: "off" };
    }
    const decision = prepared?.decision;
    const catalog = prepared?.catalog ?? (typeof embedder.catalog === "function" ? embedder.catalog() : []);
    const model = decision?.modelId;
    const modelEntry = model === void 0 ? void 0 : catalog.find((entry) => entry.id === model);
    const artifact = decision?.artifact;
    const primary = artifact?.files?.[0];
    let meta;
    if (decision !== void 0 && decision.tier !== "off" && model !== void 0 && modelEntry !== void 0 && artifact !== void 0) {
      const fingerprint = {
        model,
        revision: modelEntry.revision,
        artifactHash: primary?.sha256 ?? "",
        quantization: artifact.quant ?? "unknown",
        dimensions: decision.dims ?? modelEntry.dims,
        pooling: modelEntry.pooling,
        normalization: modelEntry.normalize ? "l2" : "none",
        prompts: { query: modelEntry.prompts.query, doc: modelEntry.prompts.doc },
        maxTokens: modelEntry.maxTokens,
        chunkerVersion: EMBED_CHUNKER_VERSION
      };
      meta = { model, revision: modelEntry.revision, fingerprint };
    }
    if (warm && meta !== void 0 && status.state !== "ready" && typeof embedder.warmup === "function") {
      void embedder.warmup().catch(() => void 0);
    }
    let state;
    if (status.state === "ready" || status.state === "indexing") state = "loaded";
    else if (status.state === "loading") state = "loading";
    else if (status.state === "circuit-open") state = "unavailable";
    else if (meta === void 0) state = "unavailable";
    else state = "unloaded";
    const reason = state === "unavailable" ? status.lastError ?? status.reason ?? (decision?.tier === "off" ? "embeddings are disabled (tier off)" : "embedder has no active model") : status.reason ?? void 0;
    const snapshot = {
      status: {
        state,
        model: meta?.model ?? status.modelId ?? null,
        revision: meta?.revision ?? null,
        fingerprint: meta?.fingerprint ?? null,
        dimensions: meta?.fingerprint.dimensions ?? null,
        ...reason === void 0 ? {} : { reason },
        ...status.lastCrashReason === void 0 ? {} : { lastCrashReason: status.lastCrashReason },
        ...status.crashCount === void 0 ? {} : { crashCount: status.crashCount },
        ...status.circuitOpenUntil === void 0 ? {} : { circuitOpenUntil: status.circuitOpenUntil },
        ...status.circuitUntil === void 0 ? {} : { circuitUntil: status.circuitUntil }
      },
      ...meta === void 0 ? {} : { meta }
    };
    this.observe(snapshot);
    return snapshot;
  }
  /**
   * Read current status; `warm` also asks the embedder to start loading.
   * @param warm - trigger a lazy load when the model is unloaded.
   * @returns HTTP status and JSON body for `GET /v1/embed/status`.
   */
  async status(warm = false) {
    const snapshot = await this.snapshot(warm);
    return { status: 200, body: { ok: true, ...snapshot.status } };
  }
  /** Poll the active fingerprint (periodic change watch). */
  async check() {
    if (this.disposed) return;
    await this.snapshot(false);
  }
  /**
   * Serve one validated `POST /v1/embed` call, bounded by the caller's timeout
   * (default from options, hard-capped at 15 s) and failing fast with the
   * typed `embed/unavailable` code.
   * @param input - parsed JSON request body.
   * @returns HTTP status and JSON body.
   */
  async embed(input) {
    let request;
    try {
      request = parseEmbedRequest(input);
    } catch (error) {
      if (error instanceof EmbedEndpointError) {
        return { status: error.httpStatus, body: { ok: false, error: { code: error.code, message: error.message } } };
      }
      throw error;
    }
    const unavailable = (message, status = 503) => ({
      status,
      body: { ok: false, error: { code: "embed/unavailable", message } }
    });
    const embedder = this.options.embedder();
    if (embedder === void 0) return unavailable("embedder service is not mounted");
    const snapshot = await this.snapshot(false);
    if (snapshot.meta === void 0) {
      return unavailable(snapshot.status.reason ?? "embedder is unavailable");
    }
    const configured = this.options.defaultTimeoutMs?.() ?? MAX_EMBED_TIMEOUT_MS;
    const timeoutMs = Math.max(1, Math.min(MAX_EMBED_TIMEOUT_MS, request.timeoutMs ?? configured));
    const kind = request.kind === "query" ? "query" : "doc";
    let call;
    try {
      if (typeof embedder.embedOptional === "function") {
        call = embedder.embedOptional(request.texts, kind);
      } else if (typeof embedder.embed === "function") {
        call = embedder.embed(request.texts, kind).catch(() => void 0);
      } else {
        return unavailable("embedder has no embed method");
      }
    } catch (error) {
      return unavailable(error instanceof Error ? error.message : String(error));
    }
    const outcome = await new Promise((resolve4) => {
      const timer = setTimeout(() => {
        resolve4({ kind: "timeout" });
      }, timeoutMs);
      timer.unref?.();
      call.then(
        (vectors2) => {
          clearTimeout(timer);
          resolve4({ kind: "vectors", vectors: vectors2 });
        },
        () => {
          clearTimeout(timer);
          resolve4({ kind: "vectors", vectors: void 0 });
        }
      );
    });
    if (outcome.kind === "timeout") return unavailable(`embedding did not finish within ${String(timeoutMs)}ms`);
    if (outcome.vectors === void 0) {
      let reason;
      try {
        reason = embedder.status().lastError ?? embedder.status().reason;
      } catch {
      }
      return unavailable(reason === void 0 || reason === "" ? "embedder is unavailable" : reason);
    }
    const vectors = outcome.vectors;
    if (vectors.length !== request.texts.length) {
      return unavailable(`embedder returned ${String(vectors.length)} vectors for ${String(request.texts.length)} texts`, 500);
    }
    const encoding = request.encoding ?? "int8-base64";
    const scale = vectors[0]?.scale ?? 1 / 127;
    const encoded = vectors.map((vector) => {
      const values = vector.values;
      if (encoding === "float") {
        const out = [];
        for (let index = 0; index < values.length; index += 1) out.push(values[index] * vector.scale);
        return out;
      }
      const bytes = values instanceof Int8Array ? Buffer.from(values.buffer, values.byteOffset, values.byteLength) : Buffer.from(Int8Array.from(values));
      return bytes.toString("base64");
    });
    const meta = snapshot.meta;
    const response = {
      model: meta.model,
      revision: meta.revision,
      fingerprint: meta.fingerprint,
      dimensions: meta.fingerprint.dimensions,
      scale,
      encoding,
      vectors: encoded
    };
    this.latest = snapshot.status;
    return { status: 200, body: response };
  }
  /** Stop observations (plugin disposal). */
  dispose() {
    this.disposed = true;
  }
};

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
};
var DEFAULT_GOAL_MAX_CHARS = 32768;
var JOB_ID = /^job_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;
var REQUEST_ID2 = /^req_[0-9A-Za-z]{8,64}$/u;
var ASK_ID = /^ask_[0-9A-Za-z_-]{1,96}$/u;
var ROUTE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;
function isRecord2(value) {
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
function bool(value, name2) {
  if (typeof value !== "boolean") fail(`"${name2}" must be a boolean`);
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
  if (!REQUEST_ID2.test(id)) fail('"requestId" has an invalid shape', { requestId: id });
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
  if (!isRecord2(value)) fail('"limits" must be an object');
  keys(value, ["tokens", "wallMs", "toolCalls", "maxOutputTokens"], []);
  return {
    ...value.tokens === void 0 ? {} : { tokens: integer(value.tokens, "limits.tokens", 1, 1e9) },
    ...value.wallMs === void 0 ? {} : { wallMs: integer(value.wallMs, "limits.wallMs", 1e3, 864e5) },
    ...value.toolCalls === void 0 ? {} : { toolCalls: integer(value.toolCalls, "limits.toolCalls", 1, 1e6) },
    ...value.maxOutputTokens === void 0 ? {} : { maxOutputTokens: integer(value.maxOutputTokens, "limits.maxOutputTokens", 1, 1e6) }
  };
}
function context(value) {
  if (!isRecord2(value)) fail('"context" must be an object');
  keys(value, [
    "conversationTail",
    "operatorFacts",
    "devices",
    "rules",
    "knowledge",
    "serialKey",
    "targets",
    "urls",
    "paths",
    "project",
    "automation",
    "workspace",
    "routeFallback"
  ], ["conversationTail"]);
  let serialKey;
  if (value.serialKey !== void 0) {
    serialKey = text(value.serialKey, "context.serialKey", 1, 128);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(serialKey)) fail('"context.serialKey" has an invalid shape');
  }
  let targets;
  if (value.targets !== void 0) {
    if (!Array.isArray(value.targets)) fail('"context.targets" must be an array');
    if (value.targets.length > 8) fail('"context.targets" has more than 8 items');
    const out = [];
    for (const [index, item] of value.targets.entries()) {
      const target = text(item, `context.targets[${String(index)}]`, 1, 64);
      if (target !== "harness") fail(`"context.targets[${String(index)}]" must be "harness"`);
      if (!out.includes("harness")) out.push("harness");
    }
    targets = out;
  }
  let urls;
  if (value.urls !== void 0) {
    urls = stringArray(value.urls, "context.urls", 32, 2e3);
    for (const [index, entry] of urls.entries()) {
      try {
        const parsed = new URL(entry);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("scheme");
      } catch {
        fail(`"context.urls[${String(index)}]" must be an http(s) URL`);
      }
    }
  }
  const paths = value.paths === void 0 ? void 0 : stringArray(value.paths, "context.paths", 64, 2e3);
  const project = optionalText(value.project, "context.project", 500);
  const automation = optionalText(value.automation, "context.automation", 500);
  const workspace = optionalText(value.workspace, "context.workspace", 2e3);
  const routeFallback = value.routeFallback === void 0 ? void 0 : bool(value.routeFallback, "context.routeFallback");
  return {
    conversationTail: stringArray(value.conversationTail, "context.conversationTail", 24, 2e3),
    ...value.operatorFacts === void 0 ? {} : { operatorFacts: stringArray(value.operatorFacts, "context.operatorFacts", 64, 1e3) },
    ...value.devices === void 0 ? {} : { devices: stringArray(value.devices, "context.devices", 32, 500) },
    ...value.rules === void 0 ? {} : { rules: stringArray(value.rules, "context.rules", 32, 500) },
    ...value.knowledge === void 0 ? {} : { knowledge: text(value.knowledge, "context.knowledge", 0, 65536) },
    ...serialKey === void 0 ? {} : { serialKey },
    ...targets === void 0 ? {} : { targets },
    ...urls === void 0 ? {} : { urls },
    ...paths === void 0 ? {} : { paths },
    ...project === void 0 ? {} : { project },
    ...automation === void 0 ? {} : { automation },
    ...workspace === void 0 ? {} : { workspace },
    ...routeFallback === void 0 ? {} : { routeFallback }
  };
}
function goalText(value, max) {
  if (typeof value !== "string") fail('"goal" must be a string', { field: "goal" });
  if (value.trim().length === 0) fail('"goal" must not be empty', { field: "goal", reason: "empty" });
  if (value.length > max) {
    throw new ProtocolError("invalid_request", `"goal" is longer than ${String(max)} characters`, {
      field: "goal",
      reason: "too long",
      limit: max
    });
  }
  return value;
}
function answer(value) {
  if (value === "allow-once" || value === "deny") return value;
  if (!isRecord2(value)) fail('"answer" must be "allow-once", "deny", or an object');
  keys(value, ["reply", "selections"], []);
  if (value.selections !== void 0) {
    if (!Array.isArray(value.selections)) fail('"answer.selections" must be an array');
    if (value.selections.length > 8) fail('"answer.selections" has more than 8 items');
    for (const [index, entry] of value.selections.entries()) {
      if (!isRecord2(entry)) fail(`"answer.selections[${String(index)}]" must be an object`);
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
  if (!isRecord2(value)) fail('"fact" must be an object');
  keys(value, ["text", "subject", "source"], ["text"]);
  return {
    text: text(value.text, "fact.text", 1, 2e3),
    ...value.subject === void 0 ? {} : { subject: text(value.subject, "fact.subject", 0, 200) },
    ...value.source === void 0 ? {} : { source: text(value.source, "fact.source", 0, 200) }
  };
}
function parseRequest(input, options = {}) {
  if (!isRecord2(input)) fail("request body must be a JSON object");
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
        goal: goalText(input.goal, options.goalMaxChars ?? DEFAULT_GOAL_MAX_CHARS),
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
    case "job.inspect": {
      keys(input, ["type", "jobId", "fence", "requestId", "depth"], ["type", "jobId", "fence", "requestId"]);
      return {
        type: "job.inspect",
        ...jobBase(input),
        ...input.depth === void 0 ? {} : { depth: integer(input.depth, "depth", 1, 200) }
      };
    }
    case "job.question": {
      keys(input, ["type", "jobId", "fence", "requestId", "question"], ["type", "jobId", "fence", "requestId", "question"]);
      return { type: "job.question", ...jobBase(input), question: text(input.question, "question", 1, 2e3) };
    }
    case "tools.list": {
      keys(input, ["type", "requestId"], ["type", "requestId"]);
      return { type: "tools.list", requestId: requestId(input.requestId) };
    }
    case "capabilities.get": {
      keys(input, ["type", "requestId", "depth"], ["type", "requestId"]);
      return {
        type: "capabilities.get",
        requestId: requestId(input.requestId),
        ...input.depth === void 0 ? {} : { depth: integer(input.depth, "depth", 1, 5) }
      };
    }
    case "tool.call": {
      keys(
        input,
        ["type", "requestId", "tool", "arguments", "timeoutMs", "jobId", "fence", "automationId", "runId"],
        ["type", "requestId", "tool", "arguments"]
      );
      const name2 = text(input.tool, "tool", 1, 160);
      if (!/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,159}$/u.test(name2)) fail('"tool" has an invalid shape', { tool: name2 });
      if (!isRecord2(input.arguments)) fail('"arguments" must be an object');
      const timeoutMs = input.timeoutMs === void 0 ? void 0 : integer(input.timeoutMs, "timeoutMs", 1, 6e5);
      let job;
      if (input.jobId !== void 0 || input.fence !== void 0) {
        if (input.jobId === void 0 || input.fence === void 0) fail('"jobId" and "fence" must be supplied together');
        job = { jobId: jobId(input.jobId), fence: fence(input.fence) };
      }
      let automationId;
      if (input.automationId !== void 0) {
        automationId = text(input.automationId, "automationId", 1, 128);
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(automationId)) fail('"automationId" has an invalid shape', { automationId });
      }
      const runId = input.runId === void 0 ? void 0 : text(input.runId, "runId", 1, 128);
      if (job !== void 0 && automationId !== void 0) fail('"tool.call" takes jobId/fence or automationId, not both');
      if (job === void 0 && automationId === void 0) fail('"tool.call" requires jobId/fence or automationId');
      if (runId !== void 0 && automationId === void 0) fail('"runId" requires automationId');
      return {
        type: "tool.call",
        requestId: requestId(input.requestId),
        tool: name2,
        arguments: input.arguments,
        ...timeoutMs === void 0 ? {} : { timeoutMs },
        ...job === void 0 ? {} : job,
        ...automationId === void 0 ? {} : { automationId },
        ...runId === void 0 ? {} : { runId }
      };
    }
    default:
      fail(`unknown message type "${input.type}"`, { type: input.type });
  }
}
function parseClientFrame(input) {
  if (!isRecord2(input)) fail("frame must be a JSON object");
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

// src/trace.ts
var REDACTED = "[redacted]";
var SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{12,}/gu,
  /\bghp_[A-Za-z0-9]{16,}/gu,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/gu,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/gu,
  /\bBearer\s+\S{12,}/giu,
  /(?<=(?:api(?:_|-)?key|token|secret|password|passwd|authorization)"?\s*[=:]\s*"?)[^\s,;'"]{6,}/giu
];
function redactSecrets(text2) {
  if (typeof text2 !== "string" || text2.length === 0) return "";
  let output2 = text2.replace(/(\bhttps?:\/\/)([^/\s@]+)@/giu, `$1${REDACTED}@`);
  for (const pattern of SECRET_PATTERNS) output2 = output2.replace(pattern, REDACTED);
  return output2;
}
var COMPLETENESS_KEY = Symbol.for("dsh.enpoi.jarvis.traceCompleteness");
var TraceSnapshot = class _TraceSnapshot extends Array {
  static get [Symbol.species]() {
    return _TraceSnapshot;
  }
  slice(start, end) {
    const copy = super.slice(start, end);
    const meta = completenessOf(this);
    if (meta !== void 0) defineCompleteness(copy, meta);
    return copy;
  }
};
function defineCompleteness(target, meta) {
  Object.defineProperty(target, COMPLETENESS_KEY, {
    value: meta,
    enumerable: false,
    configurable: true,
    writable: false
  });
}
function completenessOf(target) {
  if (target === null || typeof target !== "object") return void 0;
  const value = target[COMPLETENESS_KEY];
  if (value === null || typeof value !== "object") return void 0;
  const row = value;
  if (typeof row.totalSeen !== "number" || typeof row.dropped !== "number" || typeof row.pending !== "number" || typeof row.returned !== "number" || typeof row.complete !== "boolean" || typeof row.coverage !== "number") return void 0;
  return row;
}
function traceCompletenessOf(trace) {
  return completenessOf(trace);
}
var TraceRecorder = class {
  /** @param maxEntries - hard cap; the oldest rows are dropped first. */
  constructor(maxEntries) {
    this.maxEntries = maxEntries;
  }
  nextSeq = 0;
  totalSeen = 0;
  dropped = 0;
  rows = /* @__PURE__ */ new Map();
  /**
   * Reserve a slot in call-start order.
   * @param tool - tool name as called.
   * @returns a sequence token for {@link complete}.
   */
  begin(tool) {
    this.totalSeen += 1;
    const seq = this.nextSeq++;
    this.rows.set(seq, { tool: safeText(tool, 160), context: [], outcome: "ok", durationMs: 0, done: false });
    this.trim();
    return seq;
  }
  /** Complete one reserved slot with its outcome, duration and extracted context. */
  complete(seq, result) {
    const row = this.rows.get(seq);
    if (row === void 0) return;
    row.context = sanitizeContext(result.context);
    row.outcome = result.outcome === "error" ? "error" : "ok";
    row.durationMs = Number.isFinite(result.durationMs) && result.durationMs > 0 ? Math.round(result.durationMs) : 0;
    row.done = true;
  }
  /** Current completeness metadata (dropped/pending/coverage over the live rows). */
  completeness() {
    let returned = 0;
    let pending = 0;
    for (const row of this.rows.values()) {
      if (row.done) returned += 1;
      else pending += 1;
    }
    const complete = this.dropped === 0 && pending === 0;
    const coverage = this.totalSeen === 0 ? 1 : Math.max(0, Math.min(1, Math.round(returned / this.totalSeen * 1e4) / 1e4));
    return { totalSeen: this.totalSeen, dropped: this.dropped, pending, returned, complete, coverage };
  }
  /** Detach the completed entries in call order with completeness metadata attached. */
  snapshot() {
    const out = new TraceSnapshot();
    for (const row of this.rows.values()) {
      if (!row.done) continue;
      out.push({
        tool: redactSecrets(row.tool),
        context: row.context.map((entry) => ({
          kind: entry.kind,
          value: redactSecrets(entry.value),
          ...entry.source === void 0 ? {} : { source: entry.source }
        })),
        outcome: row.outcome,
        durationMs: row.durationMs
      });
    }
    defineCompleteness(out, this.completeness());
    return out;
  }
  trim() {
    const max = Math.max(1, Math.min(200, Math.floor(this.maxEntries)));
    while (this.rows.size > max) {
      const oldest = this.rows.keys().next().value;
      if (oldest === void 0) break;
      this.rows.delete(oldest);
      this.dropped += 1;
    }
  }
};
function safeText(value, max) {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max);
}
function sanitizeContext(context2) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const entry of context2.slice(0, 24)) {
    const kind = safeText(entry.kind, 64);
    const value = safeText(redactSecrets(entry.value), 1e3);
    if (kind === "" || value === "") continue;
    const source = typeof entry.source === "string" && entry.source.trim() !== "" ? safeText(redactSecrets(entry.source), 32) : void 0;
    const key = `${kind}\0${value}\0${source ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind, value, ...source === void 0 ? {} : { source } });
  }
  return out;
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
  // Peer read-only tools (doc 120 C1 / H2): discovery, status, asks and result reads.
  "peer_status",
  "peer_sessions",
  "peer_find",
  "peer_read",
  "peer_peek",
  "peer_asks",
  "peer_result",
  "peer_device_info",
  "peer_models",
  "peer_providers",
  "peer_settings_get",
  "peer_debug",
  "peer_fs_read",
  "peer_fs_list",
  "peer_fs_stat",
  "peer_fs_grep",
  "peer_sysinfo",
  "device_list",
  "device_pending",
  "device_sharing_get",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
  "ask_user_question",
  "todo_read",
  "web_search",
  "web_fetch",
  "mcp",
  "jarvis_memory_search",
  "coding_memory_search",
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
        if (input.type === "job.activity" && !this.options.settings().debug && input.kind !== "route.refused" && input.kind !== "effects.unknown" && input.kind !== "quota.parked" && input.kind !== "quota.resumed") return;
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
      toolCall: (jobId2, toolName, detail) => {
        this.noteToolCall(jobId2, toolName, detail);
      },
      localAnswer: (askId2, value) => this.localAnswer(askId2, value),
      ask: (jobId2, kind, text2, options2, tool, effect) => this.openAskWithId(jobId2, kind, text2, options2, tool, effect)
    };
  }
  state;
  memory;
  executor;
  now;
  retained = [];
  /** Jobs handed to the executor, not yet terminal (occupy a concurrency slot). */
  dispatched = /* @__PURE__ */ new Set();
  asks = /* @__PURE__ */ new Map();
  toolCalls = /* @__PURE__ */ new Map();
  mutatingJobs = /* @__PURE__ */ new Set();
  writeClassReasons = /* @__PURE__ */ new Map();
  grantedApprovals = /* @__PURE__ */ new Set();
  outcomeByJob = /* @__PURE__ */ new Map();
  subscribers = /* @__PURE__ */ new Set();
  statusTimer;
  watchdog;
  usageTimer;
  disposed = false;
  hooks;
  /** Reconcile persisted state after a restart, then resume queued work. */
  async start() {
    const resume = this.options.settings().resumeAfterRestart === true;
    this.dispatched.clear();
    for (const job of this.state.jobs()) {
      if (job.state === "running" || job.state === "waiting") {
        if (resume) {
          job.state = "accepted";
          delete job.sessionId;
          delete job.finishedAt;
          this.state.putJob(job);
          continue;
        }
        job.state = "interrupted";
        job.lastError = "plugin restarted";
        job.finishedAt = this.now();
        this.state.putJob(job);
        this.emit({
          type: "job.result",
          jobId: job.jobId,
          fence: job.fence,
          status: "interrupted",
          summary: "The plugin restarted before this job finished.",
          stopReason: "restart",
          effects: "unknown",
          usage: this.resultUsage(job.jobId),
          ...this.resultExtras(job.jobId)
        });
      }
    }
    await this.state.save();
    this.schedule();
    this.watchdog = setInterval(() => {
      this.checkLimits();
      this.schedule();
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
    if (request.type === "capabilities.get") {
      const depth = Math.max(1, Math.min(5, Math.floor(request.depth ?? 1)));
      const manifest = this.options.capabilities?.(depth);
      if (manifest === void 0) throw new ProtocolError("capability/unavailable", "this plugin build has no capability manifest provider");
      return { type: "capabilities.result", requestId: request.requestId, depth, capabilities: manifest };
    }
    if (request.type === "tools.list" || request.type === "tool.call") {
      const gateway = this.options.toolGateway;
      if (gateway === void 0) throw new ProtocolError("tool/unavailable", "this plugin build has no direct tool gateway");
      return request.type === "tools.list" ? await gateway.list(request) : await gateway.call(request);
    }
    if (request.type === "stream.ack") {
      this.acknowledge(request.seq);
      return { type: "ack", requestId: `req_${"0".repeat(8)}`, status: "applied" };
    }
    if (request.type === "job.inspect") return await this.inspect(request);
    if (request.type === "job.question") {
      this.requireJob(request.jobId, request.fence);
      throw new ProtocolError("job/unsupported", "job.question is not supported by this plugin build: no side-call path without session-log writes is available; use job.inspect", { jobId: request.jobId });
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
      ...request.context.serialKey === void 0 ? {} : { serialKey: request.context.serialKey },
      acceptedAt: this.now(),
      usage: 0
    };
    this.state.putJob(job);
    await this.state.save();
    this.schedule();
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
      running: running.map((job) => ({
        ...jobSummary(job),
        ...job.sessionId === void 0 ? {} : { sessionId: job.sessionId }
      })),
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
      ...(() => {
        if (settings.statusNotes !== true) return {};
        const notes = this.options.notesStatus?.();
        return notes === void 0 ? {} : { notes };
      })(),
      ...this.state.value.lastError === void 0 ? {} : { lastError: { code: "worker", message: this.state.value.lastError } },
      ...(() => {
        const mcp = this.options.mcpStatus?.();
        return mcp === void 0 ? {} : { mcp };
      })(),
      ...(() => {
        const embed = this.options.embedStatus?.();
        return embed === void 0 ? {} : { embed };
      })(),
      ...(() => {
        if (settings.statusCapabilities !== true) return {};
        const capabilities = this.options.capabilities?.(1);
        return {
          ...capabilities === void 0 ? {} : { capabilities },
          limits: {
            goalMaxChars: settings.goalMaxChars ?? DEFAULT_GOAL_MAX_CHARS,
            unit: "characters"
          },
          protocolExtensions: protocolExtensionSwitches(settings)
        };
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
  /**
   * Start every queued job that currently fits the concurrency cap and the
   * `context.serialKey` rule (same key runs one after another; no key runs in
   * parallel). Called on submit, finish and the watchdog, so `maxConcurrent`
   * edits take effect live.
   */
  schedule() {
    if (this.disposed) return;
    const configured = this.options.settings().maxConcurrent ?? 3;
    const max = Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : 3;
    const blocked = /* @__PURE__ */ new Set();
    for (const job of this.state.jobs()) {
      if (TERMINAL.has(job.state)) {
        this.dispatched.delete(job.jobId);
        continue;
      }
      const active = this.dispatched.has(job.jobId);
      if (active) {
        if (job.serialKey !== void 0) blocked.add(job.serialKey);
        continue;
      }
      if (job.state !== "accepted" && job.state !== "queued") continue;
      if (job.serialKey !== void 0 && blocked.has(job.serialKey)) continue;
      if (this.dispatched.size >= max) continue;
      if (job.serialKey !== void 0) blocked.add(job.serialKey);
      this.safeStart(job);
    }
  }
  /** Re-run scheduling now (live `jobs.maxConcurrent` change). */
  reschedule() {
    this.schedule();
  }
  /** Build a read-only inspection reply for one job, bounded by `depth`. */
  async inspect(request) {
    const job = this.requireJob(request.jobId, request.fence);
    const depth = Math.max(1, Math.min(200, request.depth ?? 20));
    const now = this.now();
    const elapsedMs = Math.max(0, (job.finishedAt ?? now) - (job.startedAt ?? job.acceptedAt));
    let evidence;
    try {
      evidence = await this.executor.inspect?.(job, depth);
    } catch {
      evidence = void 0;
    }
    const recentTools = (evidence?.recentTools ?? []).slice(-depth);
    const subagents = (evidence?.subagents ?? []).slice(0, depth);
    const trackedCalls = this.toolCalls.get(job.jobId) ?? 0;
    const tokens = Math.max(job.usage, evidence?.tokens ?? 0);
    return {
      type: "job.inspection",
      requestId: request.requestId,
      jobId: job.jobId,
      fence: job.fence,
      state: job.state,
      elapsedMs,
      currentStep: evidence?.currentStep ?? null,
      lastAssistantText: evidence?.lastAssistantText ?? null,
      recentTools,
      subagents,
      usage: { tokens, toolCalls: evidence?.toolCalls ?? trackedCalls },
      lastError: evidence?.lastError ?? job.lastError ?? null
    };
  }
  safeStart(job) {
    job.state = "queued";
    this.state.putJob(job);
    void this.state.save();
    this.dispatched.add(job.jobId);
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
  resultExtras(jobId2) {
    const settings = this.options.settings();
    const extras = {};
    if (settings.resultLearning === true) {
      const changes = this.options.changesFor?.(jobId2);
      const suggestions = this.options.suggestionsFor?.(jobId2);
      if (changes !== void 0 && changes.length > 0) extras.changes = changes.slice(0, 64);
      if (suggestions !== void 0 && suggestions.length > 0) {
        const extended = settings.resultSuggestionDetail === true;
        const suggestionContext = settings.resultSuggestionContext === true;
        extras.suggestions = suggestions.slice(0, 64).map((suggestion) => prepareSuggestionForWire(suggestion, extended, suggestionContext));
      }
    }
    if (settings.resultTrace === true || settings.resultTraceCompleteness === true) {
      const trace = this.executor.traceFor?.(jobId2);
      if (trace !== void 0) {
        if (settings.resultTrace === true && trace.length > 0) extras.trace = trace.slice(-200);
        if (settings.resultTraceCompleteness === true) {
          extras.traceCompleteness = traceCompletenessOf(trace) ?? fallbackTraceCompleteness(trace, this.toolCalls.get(jobId2) ?? 0);
        }
      }
    }
    if (settings.resultEffectsDetail === true) {
      const reason = this.effectUnknownReasonFor(jobId2);
      if (reason !== void 0) extras.effectUnknownReason = reason;
    }
    if (settings.resultOutcome === true) {
      const classification = this.classificationFor(jobId2);
      if (classification !== void 0) {
        extras.outcome = classification.outcome;
        if (classification.reason !== void 0) extras.reason = classification.reason;
      }
    }
    return extras;
  }
  /** Why one job's effects stayed unknown (first bounded write-class reasons). */
  effectUnknownReasonFor(jobId2) {
    if (this.mutatingJobs.has(jobId2)) {
      const reasons = this.writeClassReasons.get(jobId2) ?? [];
      const text2 = reasons.length > 0 ? reasons.join("; ") : "write-class tool or unclassified call";
      return text2.length > 1e3 ? `${text2.slice(0, 999)}\u2026` : text2;
    }
    if (this.grantedApprovals.has(jobId2)) return "approval granted during the job";
    return void 0;
  }
  /** Provisional outcome classification (doc 120 D1/D2; machine-readable route refusal in lane w120). */
  classificationFor(jobId2) {
    const provider = this.executor.providerFailure?.(jobId2);
    if (provider !== void 0) return { outcome: "provider_unavailable", reason: provider.summary };
    const refusal = this.executor.routeRefusal?.(jobId2);
    if (refusal !== void 0 && refusal !== "") return { outcome: "refused", reason: "route_unavailable" };
    return this.outcomeByJob.get(jobId2);
  }
  /** Build the job.result usage object (always present; extended buckets gated). */
  resultUsage(jobId2) {
    const job = this.state.job(jobId2);
    const tokens = job?.usage ?? 0;
    const detail = this.executor.usageFor?.(jobId2);
    return buildResultUsage(tokens, detail, this.options.settings().resultUsageDetail === true);
  }
  finish(jobId2, status, summary, details, emit = true, effects) {
    const job = this.state.job(jobId2);
    if (job === void 0) return;
    if (TERMINAL.has(job.state)) return;
    job.state = status;
    job.finishedAt = this.now();
    this.state.putJob(job);
    this.dispatched.delete(jobId2);
    this.closeAsks(jobId2, status === "cancelled" ? "cancelled" : "expired", status === "cancelled" ? "cancel" : "expired");
    if (emit) {
      const declared = effects ?? this.effectsFor(jobId2, status);
      const refusal = this.executor.routeRefusal?.(jobId2);
      const refusalNote = refusal === void 0 || refusal === "" ? void 0 : refusal.length > 160 ? `${refusal.slice(0, 159)}\u2026` : refusal;
      const provider = this.executor.providerFailure?.(jobId2);
      const providerSummary = provider === void 0 ? void 0 : provider.summary.length > 200 ? `${provider.summary.slice(0, 199)}\u2026` : provider.summary;
      let finalSummary = refusalNote === void 0 ? summary : `${summary.length > 0 ? `${summary}
` : ""}Route note: ${refusalNote}`.slice(0, 4096);
      if (providerSummary !== void 0) {
        finalSummary = `Provider unavailable: ${providerSummary}${finalSummary.length > 0 ? `
${finalSummary}` : ""}`.slice(0, 4096);
      }
      const stopReason = providerSummary !== void 0 ? `provider_unavailable: ${providerSummary}`.slice(0, 200) : refusalNote === void 0 ? status : `${status}; route refused: ${refusalNote}`.slice(0, 200);
      this.emit({
        type: "job.result",
        jobId: jobId2,
        fence: job.fence,
        status,
        summary: finalSummary.length === 0 ? status : finalSummary,
        ...details === void 0 ? {} : { details: details.length > 65536 ? details.slice(0, 65533) + "\u2026" : details },
        usage: this.resultUsage(jobId2),
        stopReason,
        effects: declared,
        ...this.resultExtras(jobId2)
      });
    }
    this.toolCalls.delete(jobId2);
    this.mutatingJobs.delete(jobId2);
    this.writeClassReasons.delete(jobId2);
    this.grantedApprovals.delete(jobId2);
    this.outcomeByJob.delete(jobId2);
    void this.state.save();
    this.schedule();
  }
  /** Classify one observed tool call against the effects grammar. */
  classifyToolCall(jobId2, call) {
    const settings = this.options.settings();
    const verdict = classifyToolCall(call, {
      readOnlyTools: settings.readOnlyTools,
      readOnlyCommands: settings.readOnlyCommands,
      ...settings.readOnlyHubTools === void 0 ? {} : { hubReadOnlyTools: settings.readOnlyHubTools }
    });
    if (verdict.writeClass) {
      this.mutatingJobs.add(jobId2);
      const reasons = this.writeClassReasons.get(jobId2) ?? [];
      if (reasons.length < 16) reasons.push(`${call.name}: ${verdict.reason}`);
      this.writeClassReasons.set(jobId2, reasons);
    }
  }
  /**
   * Derive a terminal result's effect declaration from observed tool calls.
   * A write-class call or granted approval is `unknown` (the model's
   * declaration is ignored). With no write-class call, the model's explicit
   * declaration is honored when present, otherwise `none`.
   */
  effectsFor(jobId2, status) {
    if (this.mutatingJobs.has(jobId2) || this.grantedApprovals.has(jobId2)) return "unknown";
    void status;
    const declared = this.executor.declaredEffects?.(jobId2);
    if (declared !== void 0) return declared;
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
  noteToolCall(jobId2, toolName, detail) {
    const count2 = (this.toolCalls.get(jobId2) ?? 0) + 1;
    this.toolCalls.set(jobId2, count2);
    if (toolName !== void 0) this.classifyToolCall(jobId2, { name: toolName, ...detail });
    const job = this.state.job(jobId2);
    if (job === void 0) return;
    const limits2 = this.effectiveLimits(job);
    if (limits2.toolCalls > 0 && count2 > limits2.toolCalls) this.budget(job, `tool call limit ${String(limits2.toolCalls)} reached`);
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
    job.finishedAt = this.now();
    this.state.putJob(job);
    this.dispatched.delete(job.jobId);
    this.closeAsks(job.jobId, "expired", "timeout");
    const wall = reason.startsWith("wall time limit");
    const outcomeReason = wall ? "wall_budget" : reason.startsWith("token limit") ? "token_budget" : reason.startsWith("tool call limit") ? "tool_call_budget" : void 0;
    if (outcomeReason !== void 0) this.outcomeByJob.set(job.jobId, { outcome: "incomplete", reason: outcomeReason });
    else this.outcomeByJob.set(job.jobId, { outcome: "incomplete" });
    this.emit({
      type: "job.result",
      jobId: job.jobId,
      fence: job.fence,
      status: "budget",
      summary: `Stopped at the job budget: ${reason}.`,
      usage: this.resultUsage(job.jobId),
      stopReason: wall ? "wall_budget" : reason,
      effects: "unknown",
      ...this.resultExtras(job.jobId)
    });
    void this.state.save();
    this.schedule();
  }
  openAskWithId(jobId2, kind, text2, options, tool, effect) {
    const askId2 = `ask_${randomUUID().replaceAll("-", "")}`;
    const job = this.state.job(jobId2);
    if (job === void 0 || TERMINAL.has(job.state)) return { askId: askId2, answer: Promise.resolve(void 0) };
    const openedAt = this.now();
    const expiresAt = openedAt + this.options.settings().askTimeoutMs;
    const effectClass = effect !== void 0 && EFFECT_CLASSES.has(effect) ? effect : void 0;
    const answer2 = new Promise((resolve4) => {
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
        resolve: resolve4,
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
function prepareSuggestionForWire(suggestion, extended, suggestionContext = false) {
  const mirrored = suggestionContext ? suggestionContextForWire(suggestion) : void 0;
  const withContext = (value) => mirrored === void 0 ? value : { ...value, context: mirrored };
  if (extended) return withContext(suggestion);
  const { title, body, trigger, confidence, context: _context, ...base } = suggestion;
  const learning = {
    ...title === void 0 ? {} : { title },
    ...body === void 0 ? {} : { body },
    ...trigger === void 0 ? {} : { trigger },
    ...confidence === void 0 ? {} : { confidence }
  };
  const payload = { ...suggestion.payload ?? {}, ...Object.keys(learning).length === 0 ? {} : { learning } };
  return withContext({
    ...base,
    kind: suggestion.kind === "fact" ? "memory" : suggestion.kind,
    ...Object.keys(payload).length === 0 ? {} : { payload }
  });
}
function suggestionContextForWire(suggestion) {
  const raw = suggestion.context ?? suggestion.payload?.observedContext;
  if (!Array.isArray(raw)) return void 0;
  const out = [];
  for (const item of raw) {
    if (out.length >= 24) break;
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item;
    if (typeof row.kind !== "string" || typeof row.value !== "string") continue;
    const kind = row.kind.trim().slice(0, 64);
    const value = row.value.trim().slice(0, 1e3);
    if (kind === "" || value === "") continue;
    const source = typeof row.source === "string" && row.source.trim() !== "" ? row.source.trim().slice(0, 32) : void 0;
    out.push({ kind, value, ...source === void 0 ? {} : { source } });
  }
  return out.length === 0 ? void 0 : out;
}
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
function protocolExtensionSwitches(settings) {
  const read = settings;
  const names = [
    "resultLearning",
    "resultSuggestionDetail",
    "resultSuggestionContext",
    "resultTrace",
    "resultUsageDetail",
    "statusNotes",
    "quotaActivity",
    "resultEffectsDetail",
    "resultOutcome",
    "sessionChanged",
    "statusCapabilities",
    "resultTraceCompleteness"
  ];
  return Object.fromEntries(names.map((name2) => [name2, read[name2] === true]));
}
function fallbackTraceCompleteness(trace, callCount) {
  const returned = trace.length;
  const totalSeen = Math.max(returned, Number.isFinite(callCount) && callCount > 0 ? Math.floor(callCount) : 0);
  const pending = Math.max(0, totalSeen - returned);
  const coverage = totalSeen === 0 ? 1 : Math.round(returned / totalSeen * 1e4) / 1e4;
  return { totalSeen, dropped: 0, pending, returned, complete: pending === 0, coverage };
}
function requestHash(value) {
  const seen = /* @__PURE__ */ new WeakSet();
  const canonical2 = (input) => {
    if (input === null || typeof input !== "object") return JSON.stringify(input) ?? "null";
    if (seen.has(input)) throw new Error("request must be JSON without cycles");
    seen.add(input);
    if (Array.isArray(input)) return `[${input.map(canonical2).join(",")}]`;
    const record = input;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical2(record[key])}`).join(",")}}`;
  };
  return canonical2(value);
}

// src/tool-call.ts
import { Context } from "@deepseek-ai/cordis";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID as randomUUID2 } from "node:crypto";
var ALWAYS_EXCLUDED_TOOLS = ["tool_groups", "run_code"];
var DEFAULT_EXCLUDED_TOOLS = [
  ...ALWAYS_EXCLUDED_TOOLS,
  "cordis_inspect",
  "plugin_manager",
  "settings_describe",
  "settings_mutate"
];
var DEFAULT_TOOL_CALL_SETTINGS = {
  defaultTimeoutMs: 3e4,
  maxTimeoutMs: 6e5,
  maxContentBytes: 262144,
  runnerIdleMs: 3e5,
  excludedTools: DEFAULT_EXCLUDED_TOOLS,
  auditMaxBytes: 5 * 1024 * 1024,
  auditRotations: 3
};
var MAX_CACHE_ENTRIES = 500;
var CACHE_TTL_MS = 24 * 60 * 60 * 1e3;
var MAX_DESCRIPTION = 4096;
function isRecord3(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function bounded(value, max) {
  return value.length <= max ? value : `${value.slice(0, max - 1)}\u2026`;
}
function redactAuditText(input) {
  return input.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gu, "$1 [redacted]").replace(/((?:authorization|api[_-]?key|token|secret|password|passwd|cookie)["']?\s*[:=]\s*)["']?[^\s"',}]{4,}/giu, "$1[redacted]").replace(/\b[A-Za-z0-9_-]{32,}\b/gu, "[redacted]");
}
function summarizeShape(raw, depth = 0) {
  if (raw === null || raw === void 0) return "null";
  if (Array.isArray(raw)) return `[${String(raw.length)} items]`;
  if (typeof raw === "object") {
    if (depth >= 2) return "{\u2026}";
    const keys2 = Object.keys(raw);
    if (keys2.length === 0) return "{}";
    const parts = keys2.slice(0, 12).map((key) => `${key}:${typeof raw[key]}`);
    return `{${parts.join(", ")}${keys2.length > 12 ? ", \u2026" : ""}}`;
  }
  if (typeof raw === "string") return `string(${String(raw.length)})`;
  return typeof raw;
}
function isExcluded(name2, patterns) {
  if (ALWAYS_EXCLUDED_TOOLS.includes(name2)) return true;
  return patterns.some((pattern) => matchesToolPattern(name2, pattern));
}
function directHandlersFor(ctx) {
  try {
    const root = ctx?.[Context.root] ?? ctx;
    const registry = globalThis[Symbol.for("dsh.enpoi.toolGroupsDirect")];
    const seats = registry?.get(root);
    return seats === void 0 ? [] : [...seats.values()];
  } catch {
    return [];
  }
}
var ToolCallGateway = class {
  constructor(options) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }
  now;
  runners = /* @__PURE__ */ new Map();
  sessionQueues = /* @__PURE__ */ new Map();
  inflight = /* @__PURE__ */ new Map();
  cache = /* @__PURE__ */ new Map();
  cacheLoaded = false;
  saveChain = Promise.resolve();
  disposed = false;
  get cacheFile() {
    return join(dirname(this.options.auditFile), "tool-calls-cache.json");
  }
  settings() {
    const configured = this.options.settings();
    return {
      defaultTimeoutMs: Math.max(1, Math.min(configured.maxTimeoutMs, configured.defaultTimeoutMs)),
      maxTimeoutMs: Math.max(1, configured.maxTimeoutMs),
      maxContentBytes: Math.max(256, configured.maxContentBytes),
      runnerIdleMs: Math.max(0, configured.runnerIdleMs),
      excludedTools: configured.excludedTools,
      auditMaxBytes: Math.max(1024, configured.auditMaxBytes),
      auditRotations: Math.max(0, Math.floor(configured.auditRotations))
    };
  }
  tools() {
    const tools = this.options.ctx.get("tools");
    if (tools === void 0) throw new Error("the tool registry is unavailable");
    return tools;
  }
  agents() {
    const agents = this.options.ctx.get("agents");
    if (agents === void 0) throw new Error("the agent registry is unavailable");
    return agents;
  }
  controller() {
    const controller = this.options.ctx.get("sessionController");
    if (controller === void 0) throw new Error("the session controller is unavailable");
    return controller;
  }
  /** Current automation run id for one runner session, for the hub MCP header. */
  automationRunForSession(sessionId) {
    if (sessionId === void 0) return void 0;
    for (const runner of this.runners.values()) {
      if (runner.sessionId === sessionId) return runner.runId;
    }
    return void 0;
  }
  /** Whether a session id is a tracked automation runner. */
  isRunnerSession(sessionId) {
    if (sessionId === void 0) return false;
    for (const runner of this.runners.values()) if (runner.sessionId === sessionId) return true;
    return false;
  }
  /**
   * List the effective Jarvis seat tool surface with JSON schemas.
   * @param request - validated `tools.list` request.
   * @returns the `tools.list.result` reply.
   */
  async list(request) {
    const timeout = 3e4;
    let agents = [];
    try {
      agents = await this.surfaceAgents(AbortSignal.timeout(timeout));
    } catch (error) {
      throw new ProtocolError("tool/unavailable", `Jarvis tool surface is unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    const registry = this.tools();
    const excluded = this.settings().excludedTools;
    const merged = /* @__PURE__ */ new Map();
    for (const agent of agents) {
      let schemas;
      try {
        schemas = registry.schemas(agent);
      } catch {
        if (merged.size === 0 && agents.length === 1) {
          throw new ProtocolError("tool/unavailable", "tool schemas could not be read");
        }
        continue;
      }
      for (const schema of schemas) {
        if (isExcluded(schema.name, excluded)) continue;
        if (!merged.has(schema.name)) merged.set(schema.name, { schema, agent });
      }
      for (const schema of this.directToolSchemas(agent)) {
        if (isExcluded(schema.name, excluded)) continue;
        if (!merged.has(schema.name)) merged.set(schema.name, { schema, agent });
      }
    }
    if (merged.size === 0 && agents.length === 1) {
      throw new ProtocolError("tool/unavailable", "tool schemas could not be read");
    }
    const tools = [...merged.values()].map(({ schema, agent }) => {
      let definition;
      try {
        definition = registry.get?.(schema.name, agent);
      } catch {
        definition = void 0;
      }
      const metadata = toolReadOnlyMetadata(schema.name, definition, DEFAULT_READ_ONLY_TOOLS, this.options.hubReadOnlyTools?.() ?? DEFAULT_HUB_READ_ONLY_TOOLS);
      return {
        name: schema.name,
        description: bounded(schema.description ?? "", MAX_DESCRIPTION),
        inputSchema: isRecord3(schema.parameters) ? schema.parameters : { type: "object" },
        readOnly: metadata.readOnly,
        ...metadata.readOnlyHint === void 0 ? {} : { readOnlyHint: metadata.readOnlyHint }
      };
    }).sort((left, right) => left.name.localeCompare(right.name));
    return { type: "tools.list.result", requestId: request.requestId, seat: "jarvis", tools };
  }
  /** Names the mounted tool-groups presets allow for direct calls on this agent. */
  directCallableNames(agent) {
    const names = /* @__PURE__ */ new Set();
    for (const handler of directHandlersFor(this.options.ctx)) {
      try {
        for (const name2 of handler.callable(agent) ?? []) names.add(name2);
      } catch {
      }
    }
    return names;
  }
  /**
   * Schemas for seat-allowed on-demand tools that the model-facing surface
   * hides: the hub may list and call them without attaching the group.
   */
  directToolSchemas(agent) {
    const names = this.directCallableNames(agent);
    if (names.size === 0) return [];
    const tools = this.tools();
    let all;
    try {
      all = tools.definitions !== void 0 ? tools.definitions() : tools.schemas();
    } catch {
      return [];
    }
    return all.filter((schema) => names.has(schema.name));
  }
  /**
   * Execute one direct tool call (in-job or jobless runner), idempotent by
   * requestId.
   * @param request - validated `tool.call` request.
   * @returns the `tool.result` reply.
   */
  async call(request) {
    const hash = requestHash(request);
    this.loadCache();
    const cached = this.cache.get(request.requestId);
    if (cached !== void 0) {
      if (cached.hash !== hash) {
        throw new ProtocolError("protocol/request-conflict", "requestId was reused with a different body", { requestId: request.requestId });
      }
      return { ...cached.response, duplicate: true };
    }
    const running = this.inflight.get(request.requestId);
    if (running !== void 0) {
      if (running.hash !== hash) {
        throw new ProtocolError("protocol/request-conflict", "requestId was reused with a different body", { requestId: request.requestId });
      }
      const reply = await running.promise;
      return { ...reply, duplicate: true };
    }
    const promise = this.executeRequest(request);
    this.inflight.set(request.requestId, { hash, promise });
    try {
      const reply = await promise;
      this.remember(request.requestId, hash, reply);
      await this.saveChain;
      return reply;
    } finally {
      this.inflight.delete(request.requestId);
    }
  }
  remember(requestId2, hash, response) {
    const cutoff = this.now() - CACHE_TTL_MS;
    for (const [id, entry] of [...this.cache]) {
      if (entry.at < cutoff) this.cache.delete(id);
    }
    if (!this.cache.has(requestId2) && this.cache.size >= MAX_CACHE_ENTRIES) {
      const ids = [...this.cache.keys()];
      ids.sort((a, b) => (this.cache.get(a)?.at ?? 0) - (this.cache.get(b)?.at ?? 0));
      for (const id of ids.slice(0, ids.length - MAX_CACHE_ENTRIES + 1)) this.cache.delete(id);
    }
    this.cache.set(requestId2, { hash, at: this.now(), response });
    this.persistCache();
  }
  loadCache() {
    if (this.cacheLoaded) return;
    this.cacheLoaded = true;
    try {
      if (!existsSync(this.cacheFile)) return;
      const parsed = JSON.parse(readFileSync(this.cacheFile, "utf8"));
      if (parsed.version !== 1 || !isRecord3(parsed.entries)) return;
      const cutoff = this.now() - CACHE_TTL_MS;
      for (const [id, entry] of Object.entries(parsed.entries)) {
        if (!isRecord3(entry) || typeof entry.hash !== "string" || typeof entry.at !== "number" || !isRecord3(entry.response)) continue;
        if (entry.at < cutoff) continue;
        this.cache.set(id, { hash: entry.hash, at: entry.at, response: entry.response });
      }
    } catch {
    }
  }
  persistCache() {
    const bytes = `${JSON.stringify({ version: 1, entries: Object.fromEntries(this.cache) })}
`;
    const write = async () => {
      mkdirSync(dirname(this.cacheFile), { recursive: true });
      const tmp = `${this.cacheFile}.tmp`;
      writeFileSync(tmp, bytes, { mode: 384 });
      renameSync(tmp, this.cacheFile);
    };
    this.saveChain = this.saveChain.then(write, write).catch(() => void 0);
  }
  async executeRequest(request) {
    const startedAt = this.now();
    const settings = this.settings();
    const deadlineMs = Math.max(1, Math.min(settings.maxTimeoutMs, request.timeoutMs ?? settings.defaultTimeoutMs));
    let agent;
    let runner;
    let sessionId;
    let base = {};
    let job;
    try {
      if (request.jobId !== void 0) {
        if (request.fence === void 0) throw new ProtocolError("protocol/invalid", "tool.call with jobId requires fence");
        const found = this.options.state.job(request.jobId);
        if (found === void 0) throw new ProtocolError("job/not-found", "unknown job", { jobId: request.jobId });
        if (request.fence !== found.fence) {
          throw new ProtocolError("protocol/stale-fence", "tool.call fence must match the current job fence", { jobId: request.jobId, fence: request.fence, current: found.fence });
        }
        job = found;
        sessionId = this.options.sessionForJob(request.jobId) ?? found.sessionId ?? "";
        agent = sessionId === "" ? void 0 : this.agents().get?.(sessionId);
        base = { jobId: request.jobId };
      } else {
        const automationId = request.automationId;
        if (automationId === void 0) throw new ProtocolError("protocol/invalid", "tool.call requires jobId/fence or automationId");
        runner = await this.ensureRunner(automationId, request.runId);
        sessionId = runner.sessionId;
        agent = this.agents().get?.(sessionId);
        base = { automationId, ...request.runId === void 0 ? {} : { runId: request.runId } };
      }
    } catch (error2) {
      if (error2 instanceof ProtocolError) throw error2;
      return this.deny(request, startedAt, base, "tool/runner-unavailable", error2 instanceof Error ? error2.message : String(error2), settings);
    }
    if (agent === void 0) {
      return this.deny(request, startedAt, base, "tool/session-unavailable", "no live agent session is available for this call", settings);
    }
    let visible;
    try {
      visible = this.tools().schemas(agent);
    } catch (error2) {
      return this.deny(request, startedAt, base, "tool/unavailable", error2 instanceof Error ? error2.message : String(error2), settings);
    }
    const directNames = isExcluded(request.tool, settings.excludedTools) ? /* @__PURE__ */ new Set() : this.directCallableNames(agent);
    const directAllowed = !visible.some((schema) => schema.name === request.tool) && directNames.has(request.tool);
    if (!visible.some((schema) => schema.name === request.tool) && !directAllowed || isExcluded(request.tool, settings.excludedTools)) {
      return this.deny(request, startedAt, base, "tool/not-allowed", `tool "${request.tool}" is not available on the Jarvis seat surface`, settings);
    }
    if (directAllowed && typeof this.tools().withToolAdmission !== "function") {
      return this.deny(request, startedAt, base, "tool/unavailable", "the tool registry does not support per-call tool admission", settings);
    }
    if (request.jobId !== void 0 && job !== void 0) {
      try {
        this.options.emitActivity({
          type: "job.activity",
          jobId: job.jobId,
          fence: job.fence,
          kind: "tool",
          label: bounded(request.tool, 200),
          ...sessionId === "" ? {} : { sessionId }
        });
      } catch {
      }
    }
    const deadlineSignal = AbortSignal.timeout(deadlineMs);
    const callId = `toolcall-${randomUUID2()}`;
    const run = async (signal) => {
      const execute = () => this.tools().execute({
        calls: [{ type: "tool-call", id: callId, name: request.tool, arguments: JSON.stringify(request.arguments) }],
        agent,
        signal
      });
      const agents = this.agents();
      return agents.withInitiator !== void 0 ? agents.withInitiator(agent, execute) : execute();
    };
    const invoke = async () => {
      const fault = deadlineSignal;
      if (runner !== void 0 && typeof agent.runMaintenance === "function") {
        return await agent.runMaintenance(async (maintenance) => await run(AbortSignal.any([maintenance, fault])));
      }
      return await run(fault);
    };
    const invokeDirect = async () => {
      if (!directAllowed) return await invoke();
      const tools = this.tools();
      return await tools.withToolAdmission([request.tool], () => invoke());
    };
    const serialized = runner !== void 0 ? this.enqueueRunner(runner, invokeDirect) : this.enqueueSession(sessionId === "" ? `job:${request.jobId ?? request.requestId}` : sessionId, invokeDirect);
    let outcome;
    let timedOut = false;
    try {
      outcome = await serialized;
    } catch (error2) {
      timedOut = deadlineSignal.aborted;
      const message = error2 instanceof Error ? error2.message : String(error2);
      const durationMs2 = Math.max(0, this.now() - startedAt);
      const reply2 = {
        type: "tool.result",
        requestId: request.requestId,
        ok: false,
        isError: true,
        content: [{ type: "text", text: bounded(`Error: ${message}`, settings.maxContentBytes) }],
        truncated: false,
        originalBytes: Buffer.byteLength(message),
        durationMs: durationMs2,
        error: { code: timedOut ? "tool/timeout" : "tool/failed", message: bounded(message, 1e3) },
        ...base
      };
      this.audit(request, startedAt, timedOut ? "timeout" : "error", reply2, settings);
      return reply2;
    }
    const result = outcome.results[0]?.result;
    if (result === void 0) {
      return this.deny(request, startedAt, base, "tool/no-result", "the tool executor returned no result", settings);
    }
    timedOut = deadlineSignal.aborted;
    const attachments = this.options.ctx.get("attachments");
    const transformed = await this.projectResult(result, attachments);
    const capped = this.capContent(transformed.items, settings.maxContentBytes);
    const durationMs = Math.max(0, this.now() - startedAt);
    const isError = result.isError || timedOut;
    const error = timedOut ? { code: "tool/timeout", message: `tool call exceeded its ${String(deadlineMs)}ms deadline` } : result.isError ? {
      code: result.error?.info?.code ?? "tool/error",
      message: bounded(result.error?.message ?? (transformed.textFallback ?? "tool call failed"), 1e3)
    } : void 0;
    const reply = {
      type: "tool.result",
      requestId: request.requestId,
      ok: !isError,
      isError,
      content: capped.items,
      truncated: capped.truncated,
      originalBytes: transformed.originalBytes,
      durationMs,
      ...error === void 0 ? {} : { error },
      ...base
    };
    this.audit(request, startedAt, error === void 0 ? "ok" : timedOut ? "timeout" : "error", reply, settings);
    return reply;
  }
  deny(request, startedAt, base, code, message, settings) {
    const text2 = bounded(message, 1e3);
    const reply = {
      type: "tool.result",
      requestId: request.requestId,
      ok: false,
      isError: true,
      content: [{ type: "text", text: `Error: ${text2}` }],
      truncated: false,
      originalBytes: Buffer.byteLength(text2),
      durationMs: Math.max(0, this.now() - startedAt),
      error: { code, message: text2 },
      ...base
    };
    this.audit(request, startedAt, code === "tool/not-allowed" ? "denied" : "error", reply, settings);
    return reply;
  }
  enqueueSession(key, task) {
    const previous = this.sessionQueues.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    this.sessionQueues.set(key, run.then(() => void 0, () => void 0));
    return run;
  }
  enqueueRunner(runner, task) {
    runner.pending += 1;
    this.touchRunner(runner);
    const run = runner.queue.then(task, task);
    runner.queue = run.then(() => void 0, () => void 0);
    return run.finally(() => {
      runner.pending -= 1;
      this.touchRunner(runner);
    });
  }
  touchRunner(runner) {
    runner.lastUsed = this.now();
    if (runner.idleTimer !== void 0) clearTimeout(runner.idleTimer);
    runner.idleTimer = void 0;
    if (this.disposed) return;
    const idleMs = this.settings().runnerIdleMs;
    if (idleMs <= 0) return;
    const timer = setTimeout(() => {
      runner.idleTimer = void 0;
      if (runner.pending > 0) {
        this.touchRunner(runner);
        return;
      }
      void this.disposeRunner(runner.automationId);
    }, idleMs);
    timer.unref?.();
    runner.idleTimer = timer;
  }
  /** Every live Jarvis agent whose mounted tools make up the listed surface. */
  async surfaceAgents(signal) {
    const agents = /* @__PURE__ */ new Map();
    for (const runner of this.runners.values()) {
      const agent = this.agents().get?.(runner.sessionId);
      if (agent !== void 0) {
        this.touchRunner(runner);
        agents.set(runner.sessionId, agent);
      }
    }
    for (const job of this.options.state.jobs?.() ?? []) {
      if (job.state !== "running" && job.state !== "waiting") continue;
      const sessionId = this.options.sessionForJob(job.jobId) ?? job.sessionId;
      if (sessionId === void 0 || agents.has(sessionId)) continue;
      const agent = this.agents().get?.(sessionId);
      if (agent !== void 0) agents.set(sessionId, agent);
    }
    if (agents.size === 0) agents.set("__seat__", await this.acquireSurfaceAgent(signal));
    return [...agents.values()];
  }
  async acquireSurfaceAgent(signal) {
    for (const runner2 of this.runners.values()) {
      const agent2 = this.agents().get?.(runner2.sessionId);
      if (agent2 !== void 0) {
        this.touchRunner(runner2);
        return agent2;
      }
    }
    const runner = await this.ensureRunner("__seat__", void 0);
    const agent = this.agents().get?.(runner.sessionId);
    if (agent === void 0) throw new Error("the Jarvis seat session has no live agent");
    void signal;
    return agent;
  }
  async ensureRunner(automationId, runId) {
    if (this.disposed) throw new Error("the tool gateway is disposed");
    const existing = this.runners.get(automationId);
    if (existing !== void 0 && this.agents().get?.(existing.sessionId) !== void 0) {
      if (runId !== void 0) existing.runId = runId;
      this.touchRunner(existing);
      return existing;
    }
    if (existing !== void 0) {
      if (existing.idleTimer !== void 0) clearTimeout(existing.idleTimer);
      this.runners.delete(automationId);
    }
    const controller = this.controller();
    const created = await controller.create({ cwd: this.options.workdir, agentPreset: this.options.presetId });
    const sessionId = created.sessionId;
    if (this.options.seedSession !== void 0) {
      try {
        await this.options.seedSession(sessionId);
      } catch (error) {
        this.options.log?.(`[enpoi-jarvis] runner seeding failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else this.seedRunner(sessionId);
    const runner = {
      automationId,
      sessionId,
      lastUsed: this.now(),
      idleTimer: void 0,
      queue: Promise.resolve(),
      pending: 0
    };
    if (runId !== void 0) runner.runId = runId;
    this.runners.set(automationId, runner);
    this.touchRunner(runner);
    const route = this.options.seedSession === void 0 ? this.options.route?.() ?? null : null;
    if (route !== null && controller.selectModel !== void 0) {
      const slash = route.indexOf("/");
      if (slash > 0 && slash < route.length - 1) {
        try {
          await controller.selectModel({ sessionId, provider: route.slice(0, slash), model: route.slice(slash + 1), persistDefault: false });
        } catch (error) {
          this.options.log?.(`[enpoi-jarvis] automation runner route refused: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    return runner;
  }
  /** Seed a runner session exactly like a Jarvis job session (full access when configured). */
  seedRunner(sessionId) {
    if (this.options.fullAccess?.() === false) return;
    try {
      const sessions = this.options.ctx.get("sessions");
      const session = sessions?.get?.(sessionId);
      if (session?.append === void 0) return;
      session.append("permission/preset", { preset: "danger-full-access" });
      session.append("sandbox/mode", { mode: "danger-full-access" });
      session.append("approval/policy", { policy: "never" });
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] runner full-access seeding failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  async disposeRunner(automationId) {
    const runner = this.runners.get(automationId);
    if (runner === void 0) return;
    if (runner.pending > 0) {
      this.touchRunner(runner);
      return;
    }
    if (runner.idleTimer !== void 0) clearTimeout(runner.idleTimer);
    this.runners.delete(automationId);
    try {
      const controller = this.options.ctx.get("sessionController");
      if (controller?.cancel !== void 0) controller.cancel({ sessionId: runner.sessionId, intent: "stop-all" });
      if (controller?.delete !== void 0) await controller.delete({ sessionId: runner.sessionId });
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] automation runner disposal failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  async projectResult(result, attachments) {
    const rawImages = [];
    if (isRecord3(result.value) && Array.isArray(result.value.content)) {
      for (const block of result.value.content) {
        if (isRecord3(block) && block.type === "image" && typeof block.data === "string") {
          rawImages.push({ data: block.data, ...typeof block.mimeType === "string" ? { mediaType: block.mimeType } : {} });
        }
      }
    }
    let rawIndex = 0;
    const saveRaw = async (image) => {
      const bytes = Buffer.from(image.data, "base64").length;
      const mediaType = image.mediaType;
      if (attachments?.saveImages !== void 0 && mediaType !== void 0) {
        try {
          const buffer = Buffer.from(image.data, "base64");
          const refs = await attachments.saveImages([{ data: buffer, mediaType }]);
          const ref = refs[0];
          if (ref !== void 0) {
            return {
              type: "image",
              attachmentId: ref.attachmentId,
              mediaType: ref.mediaType ?? mediaType,
              bytes: ref.bytes ?? buffer.length,
              ...ref.width === void 0 ? {} : { width: ref.width },
              ...ref.height === void 0 ? {} : { height: ref.height },
              ...ref.name === void 0 ? {} : { name: ref.name }
            };
          }
        } catch {
        }
      }
      return {
        type: "image",
        ...mediaType === void 0 ? {} : { mediaType },
        bytes
      };
    };
    const items = [];
    const blocks = Array.isArray(result.content) ? result.content : [];
    for (const block of blocks) {
      if (!isRecord3(block)) continue;
      if (block.type === "text" && typeof block.text === "string") {
        if (block.text.startsWith("[image unavailable:") && rawIndex < rawImages.length) {
          items.push(await saveRaw(rawImages[rawIndex++]));
        } else {
          items.push({ type: "text", text: block.text });
        }
        continue;
      }
      if (block.type === "image") {
        const attachment = isRecord3(block.attachment) ? block.attachment : void 0;
        if (attachment !== void 0 && typeof attachment.attachmentId === "string") {
          items.push({
            type: "image",
            attachmentId: attachment.attachmentId,
            ...typeof attachment.mediaType === "string" ? { mediaType: attachment.mediaType } : {},
            ...typeof attachment.bytes === "number" ? { bytes: attachment.bytes } : {},
            ...typeof attachment.width === "number" ? { width: attachment.width } : {},
            ...typeof attachment.height === "number" ? { height: attachment.height } : {},
            ...typeof attachment.name === "string" ? { name: attachment.name } : {}
          });
        } else if (rawIndex < rawImages.length) {
          items.push(await saveRaw(rawImages[rawIndex++]));
        } else {
          items.push({ type: "image", ...typeof block.mimeType === "string" ? { mediaType: block.mimeType } : {} });
        }
        continue;
      }
      if (typeof block.text === "string") items.push({ type: "text", text: block.text });
    }
    while (rawIndex < rawImages.length) {
      items.push(await saveRaw(rawImages[rawIndex++]));
    }
    const textFallback = items.filter((item) => item.type === "text").map((item) => item.type === "text" ? item.text : "").join("\n").trim();
    if (items.length === 0) {
      const message = result.error?.message ?? (result.isError ? "tool call failed" : "");
      if (message !== "") items.push({ type: "text", text: message });
    }
    const originalBytes = Buffer.byteLength(JSON.stringify(items));
    return { items, originalBytes, ...textFallback === "" ? {} : { textFallback } };
  }
  capContent(items, maxBytes) {
    const full = JSON.stringify(items);
    if (Buffer.byteLength(full) <= maxBytes) return { items: [...items], truncated: false };
    const out = [];
    let truncated = false;
    for (const item of items) {
      const candidate = [...out, item];
      if (Buffer.byteLength(JSON.stringify(candidate)) <= maxBytes) {
        out.push(item);
        continue;
      }
      truncated = true;
      if (item.type !== "text") break;
      const remaining = maxBytes - Buffer.byteLength(JSON.stringify([...out, { type: "text", text: "" }]));
      if (remaining > 8) {
        let low = 0;
        let high = item.text.length;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          const trial = { type: "text", text: `${item.text.slice(0, mid)}\u2026` };
          if (Buffer.byteLength(JSON.stringify([...out, trial])) <= maxBytes) low = mid;
          else high = mid - 1;
        }
        if (low > 0) out.push({ type: "text", text: `${item.text.slice(0, low)}\u2026` });
      }
      break;
    }
    return { items: out, truncated };
  }
  audit(request, startedAt, outcome, reply, settings) {
    try {
      const file = this.options.auditFile;
      mkdirSync(dirname(file), { recursive: true });
      this.rotateAudit(file, settings);
      const textSummary = reply.content.map((item) => item.type === "text" ? item.text : `[image ${item.bytes === void 0 ? "" : String(item.bytes) + "B"}]`).join(" ");
      const row = {
        at: new Date(this.now()).toISOString(),
        requestId: request.requestId,
        tool: request.tool,
        ...request.jobId === void 0 ? {} : { jobId: request.jobId },
        ...request.fence === void 0 ? {} : { fence: request.fence },
        ...request.automationId === void 0 ? {} : { automationId: request.automationId },
        ...request.runId === void 0 ? {} : { runId: request.runId },
        startedAt: new Date(startedAt).toISOString(),
        endedAt: new Date(this.now()).toISOString(),
        durationMs: reply.durationMs,
        outcome,
        ...reply.error === void 0 ? {} : { errorCode: reply.error.code },
        truncated: reply.truncated,
        arguments: redactAuditText(summarizeShape(request.arguments)),
        summary: redactAuditText(bounded(textSummary.replaceAll("\n", " "), 240))
      };
      appendFileSync(file, `${JSON.stringify(row)}
`, { mode: 384 });
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] tool-call audit write failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  rotateAudit(file, settings) {
    if (!existsSync(file)) return;
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      return;
    }
    if (size < settings.auditMaxBytes) return;
    const rotations = settings.auditRotations;
    if (rotations <= 0) return;
    for (let index = rotations; index >= 1; index -= 1) {
      const from = index === 1 ? file : `${file}.${String(index - 1)}`;
      const to = `${file}.${String(index)}`;
      if (existsSync(from)) {
        try {
          renameSync(from, to);
        } catch {
        }
      }
    }
  }
  /** Dispose all automation runners and stop timers (plugin teardown). */
  async dispose() {
    this.disposed = true;
    const runners = [...this.runners.values()];
    this.runners.clear();
    for (const runner of runners) {
      if (runner.idleTimer !== void 0) clearTimeout(runner.idleTimer);
      try {
        const controller = this.options.ctx.get("sessionController");
        if (controller?.cancel !== void 0) controller.cancel({ sessionId: runner.sessionId, intent: "stop-all" });
        if (controller?.delete !== void 0) await controller.delete({ sessionId: runner.sessionId });
      } catch {
      }
    }
    await this.saveChain.catch(() => void 0);
  }
};

// src/manifest.ts
import { createHash as createHash2 } from "node:crypto";
import { hostname as osHostname } from "node:os";
var CAPABILITY_SCHEMA_VERSION = 1;
var CAPABILITY_DEPTH_DEFAULT = 1;
var CAPABILITY_DEPTH_MAX = 5;
var CAPABILITY_SUMMARY_TOKEN_BUDGET = 800;
var SUMMARY_MAX_CHARS = CAPABILITY_SUMMARY_TOKEN_BUDGET * 4;
var NOTES_INJECTION_VERSION = 2;
var PROTOCOL_EXTENSION_NAMES = [
  "resultLearning",
  "resultSuggestionDetail",
  "resultSuggestionContext",
  "resultTrace",
  "resultUsageDetail",
  "statusNotes",
  "quotaActivity",
  "resultEffectsDetail",
  "resultOutcome",
  "sessionChanged",
  "statusCapabilities",
  "resultTraceCompleteness"
];
function normalizeCapabilityDepth(value, fallback = CAPABILITY_DEPTH_DEFAULT) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(CAPABILITY_DEPTH_MAX, Math.trunc(value)));
}
function hostIdentity(runtime = process.version) {
  let hostname = null;
  try {
    const value = osHostname();
    hostname = typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, 253) : null;
  } catch {
    hostname = null;
  }
  return {
    hostname,
    role: "worker-host",
    platform: process.platform,
    arch: process.arch,
    runtime: runtime.slice(0, 64),
    source: "process"
  };
}
function toolDefinitionRef(name2, description, parameters, readOnly) {
  const material = canonicalJson({ name: name2, description, parameters: parameters ?? null, readOnly });
  return createHash2("sha256").update(material).digest("hex").slice(0, 16);
}
function canonicalJson(value, seen = /* @__PURE__ */ new WeakSet()) {
  if (value === null || value === void 0) return "null";
  const kind = typeof value;
  if (kind === "number") return Number.isFinite(value) ? String(value) : "null";
  if (kind === "boolean") return value === true ? "true" : "false";
  if (kind === "string") return JSON.stringify(value);
  if (kind === "bigint") return JSON.stringify(String(value));
  if (typeof value !== "object") return "null";
  const object = value;
  if (seen.has(object)) return '"[cycle]"';
  seen.add(object);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, seen)).join(",")}]`;
  const record = value;
  const keys2 = Object.keys(record).filter((key) => record[key] !== void 0).sort();
  return `{${keys2.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key], seen)}`).join(",")}}`;
}
function uniqueSorted(values) {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value !== ""))].sort();
}
function globMatch(pattern, name2) {
  if (pattern === name2) return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join(".*");
  try {
    return new RegExp(`^${escaped}$`, "u").test(name2);
  } catch {
    return false;
  }
}
function peerSummary(rows, attached, liveNames) {
  const peerRows = rows.filter((row) => row.enabled && (row.id === "sessions" || row.id === "devices" || row.id.startsWith("peer")));
  if (peerRows.length === 0) return { supported: false, attached: false, tools: [] };
  const attachedSet = new Set(attached);
  const tools = /* @__PURE__ */ new Set();
  for (const row of peerRows) {
    for (const member of row.members) {
      if (!member.includes("*")) {
        tools.add(member);
        continue;
      }
      for (const name2 of liveNames) if (globMatch(member, name2)) tools.add(name2);
    }
  }
  return {
    supported: true,
    attached: peerRows.some((row) => attachedSet.has(row.id)),
    tools: uniqueSorted([...tools])
  };
}
function toolEntries(input, lifetime) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const tool of input) {
    const name2 = tool.name.trim();
    if (name2 === "" || seen.has(name2)) continue;
    seen.add(name2);
    out.push({
      name: name2,
      readOnly: tool.readOnly === true,
      lifetime,
      source: (tool.source ?? (lifetime === "persistent" ? "jarvis-manifest" : "session")).slice(0, 64),
      ref: toolDefinitionRef(name2, tool.description ?? "", tool.parameters, tool.readOnly === true)
    });
  }
  return out.sort((left, right) => left.name.localeCompare(right.name));
}
function buildCapabilityManifest(input, depth = CAPABILITY_DEPTH_DEFAULT) {
  const level = normalizeCapabilityDepth(depth);
  const persistent = toolEntries(input.persistentTools, "persistent");
  const session = toolEntries(input.sessionTools, "session");
  const persistentNames = persistent.map((entry) => entry.name);
  const sessionNames = session.map((entry) => entry.name);
  const persistentReadOnly = persistent.filter((entry) => entry.readOnly).map((entry) => entry.name);
  const sessionReadOnly = session.filter((entry) => entry.readOnly).map((entry) => entry.name);
  const rows = input.groups.rows.map((row) => ({
    id: row.id,
    label: (row.label ?? row.id).slice(0, 120),
    purpose: (row.purpose ?? "").slice(0, 240),
    mode: row.mode,
    enabled: row.enabled,
    attached: row.attached,
    members: uniqueSorted(row.members)
  }));
  const activeGroups = uniqueSorted(rows.filter((row) => row.enabled && (row.mode === "static" || row.attached)).map((row) => row.id));
  const availableGroups = uniqueSorted(rows.filter((row) => row.enabled).map((row) => row.id));
  const attachedGroups = uniqueSorted([
    ...input.groups.attached,
    ...rows.filter((row) => row.attached).map((row) => row.id)
  ]);
  const extensions = {};
  for (const name2 of PROTOCOL_EXTENSION_NAMES) {
    extensions[name2] = { supported: true, enabled: input.extensionEnabled[name2] === true };
  }
  for (const [name2, enabled] of Object.entries(input.extensionEnabled)) {
    if (!(name2 in extensions)) extensions[name2] = { supported: true, enabled: enabled === true };
  }
  const mcpServers = input.mcp.servers.map((server) => ({
    name: server.name,
    enabled: server.enabled,
    state: server.state,
    ...server.toolCount === void 0 ? {} : { toolCount: server.toolCount }
  }));
  const skills = input.skills.map((skill) => ({ ...skill }));
  const skillNames = uniqueSorted(skills.map((skill) => skill.name));
  const readOnlyUniverse = uniqueSorted([...persistentNames, ...sessionNames]);
  const baseForRevision = {
    schemaVersion: CAPABILITY_SCHEMA_VERSION,
    seat: input.seat,
    preset: input.preset,
    role: input.role,
    host: input.host,
    model: input.model,
    workspace: input.workspace,
    permissions: input.permissions,
    budgets: { goalMaxChars: input.budgets.goalMaxChars, goalMaxUnits: "characters", limits: input.budgets.limits },
    groups: { seat: input.groups.seat, attached: attachedGroups, active: activeGroups, available: availableGroups, rows },
    mcp: {
      mounted: uniqueSorted(input.mcp.mounted),
      available: uniqueSorted(input.mcp.available),
      servers: mcpServers,
      notes: input.mcp.notes,
      sessionTools: uniqueSorted(input.mcp.sessionTools)
    },
    skills,
    tools: {
      persistent,
      session,
      total: persistent.length + session.length,
      sessionAvailable: input.sessionToolsAvailable,
      readOnlyUniverse
    },
    protocol: {
      version: "1",
      targets: ["harness"],
      extensions,
      notesInjection: {
        version: NOTES_INJECTION_VERSION,
        enabled: input.notesInjection.enabled,
        availability: input.notesInjection.availability
      },
      readMetadata: true,
      traceCompleteness: true,
      peer: peerSummary(rows, attachedGroups, [.../* @__PURE__ */ new Set([...sessionNames, ...persistentNames, ...readOnlyUniverse])])
    },
    extensionEnabled: Object.fromEntries(Object.entries(input.extensionEnabled).sort(([a], [b]) => a.localeCompare(b)))
  };
  const revision = createHash2("sha256").update(canonicalJson(baseForRevision)).digest("hex");
  const manifest = {
    schemaVersion: CAPABILITY_SCHEMA_VERSION,
    revision,
    generatedAt: input.generatedAt,
    seat: input.seat,
    preset: input.preset,
    role: input.role,
    host: input.host,
    model: {
      ...input.model,
      allowedRoutes: [...input.model.allowedRoutes]
    },
    workspace: { cwd: input.workspace.cwd, allowedRoots: [...input.workspace.allowedRoots] },
    permissions: {
      mode: input.permissions.mode,
      writableWorkspaces: [...input.permissions.writableWorkspaces],
      restrictedActions: [...input.permissions.restrictedActions],
      peer: {
        allowedDevices: [...input.permissions.peer.allowedDevices],
        allowedWorkspaces: [...input.permissions.peer.allowedWorkspaces],
        allowDestructive: input.permissions.peer.allowDestructive
      }
    },
    budgets: {
      goalMaxChars: input.budgets.goalMaxChars,
      goalMaxUnits: "characters",
      limits: { ...input.budgets.limits }
    },
    groups: {
      seat: input.groups.seat,
      attached: attachedGroups,
      active: activeGroups,
      available: availableGroups,
      ...level >= 2 ? { rows } : {}
    },
    mcp: {
      mounted: uniqueSorted(input.mcp.mounted),
      available: uniqueSorted(input.mcp.available),
      servers: mcpServers,
      notes: input.mcp.notes,
      ...level >= 2 ? { sessionTools: uniqueSorted(input.mcp.sessionTools) } : {}
    },
    skills: skillNames,
    ...level >= 2 ? { skillDetails: skills.sort((left, right) => left.name.localeCompare(right.name)) } : {},
    tools: {
      persistent: persistentNames,
      persistentReadOnly,
      session: sessionNames,
      sessionReadOnly,
      total: persistent.length + session.length,
      sessionAvailable: input.sessionToolsAvailable,
      ...level >= 2 ? { entries: [...persistent, ...session] } : {}
    },
    protocol: {
      version: "1",
      targets: ["harness"],
      extensions,
      notesInjection: {
        version: NOTES_INJECTION_VERSION,
        enabled: input.notesInjection.enabled,
        availability: input.notesInjection.availability
      },
      readMetadata: true,
      traceCompleteness: true,
      peer: peerSummary(rows, attachedGroups, [.../* @__PURE__ */ new Set([...sessionNames, ...persistentNames, ...readOnlyUniverse])])
    }
  };
  return manifest;
}
function boundedList(values, maxItems = 24, maxChars = 420) {
  if (values.length === 0) return "[]";
  const shown = [];
  let used = 0;
  for (const value of values.slice(0, maxItems)) {
    const cost = value.length + 2;
    if (used + cost > maxChars) break;
    shown.push(value);
    used += cost;
  }
  const rest = values.length - shown.length;
  return `[${shown.join(", ")}${rest > 0 ? `${shown.length > 0 ? ", " : ""}+${String(rest)} more` : ""}]`;
}
function summarizeCapabilityManifest(manifest) {
  const extOn = Object.entries(manifest.protocol.extensions).filter(([, state]) => state.enabled).map(([name2]) => name2);
  const lines = [
    `Jarvis capabilities rev=${manifest.revision.slice(0, 16)} at ${manifest.generatedAt}`,
    `seat=${manifest.seat} preset=${manifest.preset} role=${manifest.role} host=${manifest.host.hostname ?? "unknown"} (${manifest.host.role}; ${manifest.host.platform}/${manifest.host.arch}; ${manifest.host.runtime})`,
    `model: route=${manifest.model.route} group=${manifest.model.group ?? "none"} subagents=${manifest.model.subagents}${manifest.model.allowedRoutes.length > 0 ? ` allowed=${boundedList(manifest.model.allowedRoutes, 12, 200)}` : ""}`,
    `workspace: cwd=${manifest.workspace.cwd} roots=${boundedList(manifest.workspace.allowedRoots, 8, 240)}`,
    `permissions: mode=${manifest.permissions.mode} writable=${boundedList(manifest.permissions.writableWorkspaces, 8, 240)} restricted=${boundedList(manifest.permissions.restrictedActions, 12, 260)}`,
    `budgets: goalMaxChars=${String(manifest.budgets.goalMaxChars)} ${manifest.budgets.goalMaxUnits} tokens=${String(manifest.budgets.limits.defaultTokens)}/${String(manifest.budgets.limits.maxTokens)} wallMs=${String(manifest.budgets.limits.defaultWallMs)}/${String(manifest.budgets.limits.maxWallMs)} toolCalls=${String(manifest.budgets.limits.defaultToolCalls)}/${String(manifest.budgets.limits.maxToolCalls)}`,
    `groups: active=${boundedList(manifest.groups.active)} attached=${boundedList(manifest.groups.attached, 12, 180)} available=${boundedList(manifest.groups.available)}`,
    `mcp: mounted=${boundedList(manifest.mcp.mounted)} available=${boundedList(manifest.mcp.available)} servers=${boundedList(manifest.mcp.servers.map((server) => `${server.name}:${server.state}${server.enabled ? "" : "(disabled)"}`), 12, 260)} notes=${manifest.mcp.notes}`,
    `skills (${String(manifest.skills.length)}): ${boundedList(manifest.skills, 24, 300)}`,
    `tools: persistent (${String(manifest.tools.persistent.length)}): ${boundedList(manifest.tools.persistent, 16, 280)} readOnly=${boundedList(manifest.tools.persistentReadOnly, 16, 220)}; session (${manifest.tools.sessionAvailable ? String(manifest.tools.session.length) : "unavailable"}): ${manifest.tools.sessionAvailable ? boundedList(manifest.tools.session, 24, 420) : "unknown"} readOnly=${manifest.tools.sessionAvailable ? boundedList(manifest.tools.sessionReadOnly, 20, 280) : "unknown"}`,
    `protocol: v${manifest.protocol.version} targets=${boundedList(manifest.protocol.targets, 4, 40)} enabledExtensions=${boundedList(extOn, 16, 220)} notes=v${String(manifest.protocol.notesInjection.version)}/${manifest.protocol.notesInjection.availability} peer=${manifest.protocol.peer.supported ? manifest.protocol.peer.attached ? "attached" : "available" : "unsupported"}(${String(manifest.protocol.peer.tools.length)} tools) readMetadata=${String(manifest.protocol.readMetadata)} traceCompleteness=${String(manifest.protocol.traceCompleteness)}`
  ];
  const joined = lines.join("\n");
  return joined.length <= SUMMARY_MAX_CHARS ? joined : `${joined.slice(0, SUMMARY_MAX_CHARS - 1)}\u2026`;
}
function capabilityManifestJsonSchema() {
  const stringArray2 = { type: "array", items: { type: "string" } };
  const int = { type: "integer" };
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      schemaVersion: { type: "integer", enum: [1] },
      revision: { type: "string" },
      generatedAt: { type: "string" },
      seat: { type: "string" },
      preset: { type: "string" },
      role: { type: "string" },
      host: {
        type: "object",
        additionalProperties: false,
        properties: {
          hostname: { oneOf: [{ type: "string" }, { type: "null" }] },
          role: { type: "string", enum: ["worker-host"] },
          platform: { type: "string" },
          arch: { type: "string" },
          runtime: { type: "string" },
          source: { type: "string", enum: ["process"] }
        },
        required: ["hostname", "role", "platform", "arch", "runtime", "source"]
      },
      model: {
        type: "object",
        additionalProperties: false,
        properties: {
          route: { type: "string" },
          group: { oneOf: [{ type: "string" }, { type: "null" }] },
          subagents: { type: "string" },
          allowedRoutes: stringArray2,
          hubRouteOverride: { type: "boolean" }
        },
        required: ["route", "group", "subagents", "allowedRoutes", "hubRouteOverride"]
      },
      workspace: {
        type: "object",
        additionalProperties: false,
        properties: { cwd: { type: "string" }, allowedRoots: stringArray2 },
        required: ["cwd", "allowedRoots"]
      },
      permissions: {
        type: "object",
        additionalProperties: false,
        properties: {
          mode: { type: "string", enum: ["full-access", "approval"] },
          writableWorkspaces: stringArray2,
          restrictedActions: stringArray2,
          peer: {
            type: "object",
            additionalProperties: false,
            properties: {
              allowedDevices: stringArray2,
              allowedWorkspaces: stringArray2,
              allowDestructive: { type: "boolean" }
            },
            required: ["allowedDevices", "allowedWorkspaces", "allowDestructive"]
          }
        },
        required: ["mode", "writableWorkspaces", "restrictedActions", "peer"]
      },
      budgets: {
        type: "object",
        additionalProperties: false,
        properties: {
          goalMaxChars: { type: "integer" },
          goalMaxUnits: { type: "string", enum: ["characters"] },
          limits: {
            type: "object",
            additionalProperties: false,
            properties: {
              defaultTokens: int,
              defaultWallMs: int,
              defaultToolCalls: int,
              maxTokens: int,
              maxWallMs: int,
              maxToolCalls: int
            },
            required: ["defaultTokens", "defaultWallMs", "defaultToolCalls", "maxTokens", "maxWallMs", "maxToolCalls"]
          }
        },
        required: ["goalMaxChars", "goalMaxUnits", "limits"]
      },
      groups: {
        type: "object",
        additionalProperties: false,
        properties: {
          seat: { type: "string" },
          attached: stringArray2,
          active: stringArray2,
          available: stringArray2,
          rows: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                id: { type: "string" },
                label: { type: "string" },
                purpose: { type: "string" },
                mode: { type: "string" },
                enabled: { type: "boolean" },
                attached: { type: "boolean" },
                members: stringArray2
              },
              required: ["id", "label", "purpose", "mode", "enabled", "attached", "members"]
            }
          }
        },
        required: ["seat", "attached", "active", "available"]
      },
      mcp: {
        type: "object",
        additionalProperties: false,
        properties: {
          mounted: stringArray2,
          available: stringArray2,
          servers: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                name: { type: "string" },
                enabled: { type: "boolean" },
                state: { type: "string" },
                toolCount: { type: "integer" }
              },
              required: ["name", "enabled", "state"]
            }
          },
          notes: { type: "string", enum: ["available", "unavailable", "disabled"] },
          sessionTools: stringArray2
        },
        required: ["mounted", "available", "servers", "notes"]
      },
      skills: stringArray2,
      skillDetails: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: { name: { type: "string" }, description: { type: "string" }, path: { type: "string" } },
          required: ["name", "description", "path"]
        }
      },
      tools: {
        type: "object",
        additionalProperties: false,
        properties: {
          persistent: stringArray2,
          persistentReadOnly: stringArray2,
          session: stringArray2,
          sessionReadOnly: stringArray2,
          total: { type: "integer" },
          sessionAvailable: { type: "boolean" },
          entries: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                name: { type: "string" },
                readOnly: { type: "boolean" },
                lifetime: { type: "string", enum: ["persistent", "session"] },
                source: { type: "string" },
                ref: { type: "string" }
              },
              required: ["name", "readOnly", "lifetime", "source", "ref"]
            }
          }
        },
        required: ["persistent", "persistentReadOnly", "session", "sessionReadOnly", "total", "sessionAvailable"]
      },
      protocol: {
        type: "object",
        additionalProperties: false,
        properties: {
          version: { type: "string", enum: ["1"] },
          targets: stringArray2,
          extensions: { type: "object", additionalProperties: true },
          notesInjection: {
            type: "object",
            additionalProperties: false,
            properties: {
              version: { type: "integer" },
              enabled: { type: "boolean" },
              availability: { type: "string", enum: ["available", "unavailable", "disabled"] }
            },
            required: ["version", "enabled", "availability"]
          },
          readMetadata: { type: "boolean" },
          traceCompleteness: { type: "boolean" },
          peer: {
            type: "object",
            additionalProperties: false,
            properties: { supported: { type: "boolean" }, attached: { type: "boolean" }, tools: stringArray2 },
            required: ["supported", "attached", "tools"]
          }
        },
        required: ["version", "targets", "extensions", "notesInjection", "readMetadata", "traceCompleteness", "peer"]
      }
    },
    required: [
      "schemaVersion",
      "revision",
      "generatedAt",
      "seat",
      "preset",
      "role",
      "host",
      "model",
      "workspace",
      "permissions",
      "budgets",
      "groups",
      "mcp",
      "skills",
      "tools",
      "protocol"
    ]
  };
}
function capabilityToolOutputSchema() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      ok: { type: "boolean" },
      depth: { type: "integer" },
      revision: { type: "string" },
      summary: { type: "string" },
      manifest: capabilityManifestJsonSchema()
    },
    required: ["ok", "depth", "revision", "summary", "manifest"]
  };
}
var CAPABILITY_SERVICE_KEY = Symbol.for("dsh.enpoi.jarvis.capabilityService");
function setJarvisCapabilityService(service) {
  const store = globalThis;
  if (service === void 0) delete store[CAPABILITY_SERVICE_KEY];
  else store[CAPABILITY_SERVICE_KEY] = service;
}
function getJarvisCapabilityService() {
  return globalThis[CAPABILITY_SERVICE_KEY];
}
function registerJarvisCapabilitiesTool(ctx) {
  const register = ctx.tools?.register;
  if (typeof register !== "function") return void 0;
  const serviceOf = () => {
    try {
      return ctx.get?.("jarvisCapabilityService") ?? getJarvisCapabilityService();
    } catch {
      return getJarvisCapabilityService();
    }
  };
  const definition = {
    name: "jarvis_capabilities",
    description: "Read-only effective Capability manifest for this Jarvis worker seat: tool groups, MCP servers, skills, persistent/session tools with readOnly, permissions, host identity, model route and capability revision. depth=1 (default) returns the compact summary; depth 2..5 returns structured details. Per-tool JSON schemas stay in tools.list.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        depth: {
          type: "integer",
          minimum: 1,
          maximum: CAPABILITY_DEPTH_MAX,
          description: `Detail depth: 1 = compact summary (default, ~<=${String(CAPABILITY_SUMMARY_TOKEN_BUDGET)} tokens); 2..${String(CAPABILITY_DEPTH_MAX)} = details (group rows, skill details, per-tool refs, MCP session tools).`
        }
      }
    },
    annotations: { readOnlyHint: true },
    output: {
      schema: capabilityToolOutputSchema(),
      render: (_args, raw) => {
        const value = raw;
        if (value.depth !== void 0 && value.depth > 1) {
          const details = JSON.stringify(value.manifest ?? {});
          const bounded3 = details.length > 262144 ? `${details.slice(0, 262143)}\u2026` : details;
          return [{ type: "text", text: `${String(value.summary ?? "")}

Details (JSON):
${bounded3}` }];
        }
        return [{ type: "text", text: String(value.summary ?? "") }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const service = serviceOf();
      if (service === void 0) throw new Error("the Jarvis capability manifest service is unavailable");
      const depth = normalizeCapabilityDepth(args?.depth);
      const agent = exec?.agent;
      const sessionId = typeof agent?.session?.id === "string" ? agent.session.id : void 0;
      const manifest = service.manifest({ depth, ...sessionId === void 0 ? {} : { sessionId }, ...agent === void 0 ? {} : { agent } });
      const result = {
        ok: true,
        depth,
        revision: manifest.revision,
        summary: summarizeCapabilityManifest(manifest),
        manifest
      };
      return result;
    }
  };
  const dispose = register.call(ctx.tools, definition);
  if (typeof dispose === "function") {
    try {
      ctx.effect?.(() => dispose, "enpoi-jarvis capabilities tool");
    } catch {
    }
    return dispose;
  }
  return void 0;
}

// ../enpoi-tool-groups/src/locales.ts
var zh = {
  "group.core.label": "\u6838\u5FC3",
  "group.core.purpose": "\u65E5\u5E38\u5B9E\u73B0\u6240\u9700\u7684\u5DE5\u5177\u9762",
  "group.agents.label": "\u5B50\u4EE3\u7406\u5E94\u7B54",
  "group.agents.purpose": "\u56DE\u7B54\u5B50\u4EE3\u7406\u63D0\u95EE\u5E76\u5C06\u53D7\u963B\u7684\u5B50\u4EE3\u7406\u5347\u7EA7\u7ED9\u7528\u6237",
  "group.fleet.label": "\u8230\u961F\u63A7\u5236",
  "group.fleet.purpose": "\u5411\u5B50\u4EE3\u7406\u53D1\u6D88\u606F\u3001\u5217\u51FA\u3001\u7B49\u5F85\u5E76\u4E2D\u65AD\u5B50\u4EE3\u7406",
  "group.tuning.label": "\u5DE5\u5177\u8C03\u4F18",
  "group.tuning.purpose": "\u4F18\u5316\u4F1A\u8BDD\u5DE5\u5177\u9762",
  "group.goals.label": "\u76EE\u6807",
  "group.goals.purpose": "\u521B\u5EFA\u3001\u8BFB\u53D6\u5E76\u66F4\u65B0\u4F1A\u8BDD\u76EE\u6807",
  "group.plan.label": "\u8BA1\u5212\u6A21\u5F0F",
  "group.plan.purpose": "\u63D0\u4EA4\u5B9E\u73B0\u8BA1\u5212\u4EE5\u4F9B\u5BA1\u6279",
  "group.councils.label": "\u59D4\u5458\u4F1A",
  "group.councils.purpose": "oracle \u8BC4\u5BA1\u3001\u8BC1\u636E\u8BF7\u6C42\u4E0E\u59D4\u5458\u4F1A\u540D\u518C",
  "group.council-admin.label": "\u59D4\u5458\u4F1A\u7BA1\u7406",
  "group.council-admin.purpose": "\u5728\u5171\u4EAB\u6CE8\u518C\u8868\u4E2D\u6CE8\u518C\u65B0\u59D4\u5458\u4F1A",
  "group.deliberation.label": "\u5546\u8BAE",
  "group.deliberation.purpose": "\u5706\u684C\u8FA9\u8BBA\u4E0E chorus \u5934\u8111\u98CE\u66B4",
  "group.jobs.label": "\u540E\u53F0\u4EFB\u52A1",
  "group.jobs.purpose": "\u5217\u51FA\u3001\u8BFB\u53D6\u5E76\u505C\u6B62\u540E\u53F0 shell \u4EFB\u52A1",
  "group.ralph.label": "Ralph",
  "group.ralph.purpose": "\u8FD0\u884C\u786E\u5B9A\u6027\u7684 ralph \u5FAA\u73AF",
  "group.board.label": "\u770B\u677F\uFF08\u9879\u76EE\u7B80\u62A5\uFF09",
  "group.board.purpose": "\u8BFB\u53D6\u5E76\u7F16\u8F91\u4E0E\u6BCF\u4E2A\u5B50\u4EE3\u7406\u5171\u4EAB\u7684\u9879\u76EE\u7B80\u62A5",
  "group.memory.label": "\u8BB0\u5FC6",
  "group.memory.purpose": "\u4FDD\u5B58\u3001\u641C\u7D22\u3001\u5C55\u5F00\u3001\u786E\u8BA4\u5E76\u64A4\u56DE\u6301\u4E45\u9879\u76EE\u4E8B\u5B9E",
  "group.recall.label": "\u56DE\u6EAF",
  "group.recall.purpose": "\u5BF9\u51B3\u7B56\u3001\u53D8\u66F4\u3001\u5206\u6BB5\u4E0E\u65E9\u671F\u6D88\u606F\u8FDB\u884C\u65F6\u95F4\u611F\u77E5\u68C0\u7D22",
  "group.research.label": "\u7814\u7A76",
  "group.research.purpose": "\u5F52\u6863\u516C\u5F00\u6765\u6E90\u5E76\u5BF9\u5176\u58F0\u660E\u8FDB\u884C\u673A\u68B0\u6838\u9A8C",
  "group.deliverables.label": "\u4EA4\u4ED8\u7269",
  "group.deliverables.purpose": "\u58F0\u660E\u672C\u4EFB\u52A1\u4EA7\u51FA\u7684\u4EA4\u4ED8\u7269",
  "group.sessions.label": "\u4F1A\u8BDD",
  "group.sessions.purpose": "\u67E5\u627E\u3001\u8BFB\u53D6\u3001\u53D1\u6D88\u606F\u5E76\u63A7\u5236\u672C\u673A\u3001\u914D\u5BF9\u8BBE\u5907\u4E0E U \u76D8\u4E0A\u7684\u804A\u5929",
  "group.devices.label": "\u8BBE\u5907",
  "group.devices.purpose": "\u5728\u914D\u5BF9\u8BBE\u5907\u4E0E U \u76D8\u4E0A\u6267\u884C\u547D\u4EE4\u3001\u7F16\u8F91\u6587\u4EF6\u5E76\u7BA1\u7406\u8BBE\u5907",
  "group.peer.label": "\u5BF9\u7B49\u4E92\u8054",
  "group.peer.purpose": "\u8DE8\u8BBE\u5907\u5BF9\u7B49\u4F1A\u8BDD\u3001\u63D0\u95EE\u3001\u6D3E\u53D1\u4E0E\u7ED3\u679C",
  "group.peer-host.label": "\u5BF9\u7B49\u4E3B\u673A\u8BBF\u95EE",
  "group.peer-host.purpose": "\u5728\u914D\u5BF9\u8BBE\u5907\u4E0A\u6267\u884C\u539F\u751F\u547D\u4EE4\u4E0E\u6587\u4EF6\u8BBF\u95EE",
  "group.peer-admin.label": "\u5BF9\u7B49\u7BA1\u7406",
  "group.peer-admin.purpose": "\u5BF9\u7B49\u6A21\u578B\u53D1\u73B0\u3001\u8FDC\u7A0B\u4F1A\u8BDD\u8BBE\u7F6E\u3001\u63D0\u4F9B\u5546\u4E0E\u8C03\u8BD5",
  "group.debug.label": "\u8C03\u8BD5\u4E0E\u53EF\u89C2\u6D4B\u6027",
  "group.debug.purpose": "\u4F1A\u8BDD\u65E5\u5FD7\u3001\u4E8B\u4EF6\u8F68\u8FF9\u3001\u8BCA\u65AD\u4E0E\u5FEB\u901F\u8FDB\u5EA6\u62A5\u544A",
  "group.creator.label": "\u521B\u5EFA\u8005\uFF08harness \u7F16\u5199\uFF09",
  "group.creator.purpose": "\u68C0\u67E5\u5E76\u7BA1\u7406 harness \u63D2\u4EF6\u7EC4\u5408\u4E0E\u5B9E\u65F6\u8BBE\u7F6E",
  "group.connections.label": "\u8FDE\u63A5\u72B6\u6001",
  "group.connections.purpose": "\u67E5\u770B\u8FDE\u63A5\u914D\u5BF9\u4E0E\u540C\u6B65\u72B6\u6001",
  "group.connections-admin.label": "\u8FDE\u63A5\u7BA1\u7406",
  "group.connections-admin.purpose": "\u914D\u5BF9\u8BBE\u5907\u5E76\u9A71\u52A8\u9009\u62E9\u6027\u540C\u6B65",
  "group.automation.label": "\u81EA\u52A8\u5316\u4EFB\u52A1",
  "group.automation.purpose": "\u5217\u51FA\u5E76\u67E5\u770B\u5BBF\u4E3B\u673A\u5B9A\u65F6\u4EFB\u52A1",
  "group.automation-write.label": "\u81EA\u52A8\u5316\u5199\u5165",
  "group.automation-write.purpose": "\u521B\u5EFA\u5E76\u7F16\u8F91\u5BBF\u4E3B\u673A\u5B9A\u65F6\u4EFB\u52A1",
  "group.scripts.label": "\u4F1A\u8BDD\u811A\u672C",
  "group.scripts.purpose": "\u8FD0\u884C\u4F1A\u8BDD\u521B\u5EFA\u7684\u811A\u672C\uFF08\u5B50\u4EE3\u7406\u540C\u6837\u53EF\u7528\uFF09",
  "group.mcp.label": "MCP \u670D\u52A1\u5668",
  "group.mcp.purpose": "\u5DF2\u6302\u8F7D MCP \u670D\u52A1\u5668\uFF08hub\u3001\u6D4F\u89C8\u5668\u4E0E Jarvis \u81EA\u6709\u670D\u52A1\u5668\uFF09\u63D0\u4F9B\u7684\u5DE5\u5177",
  "group.mcp-browser.label": "MCP \u6D4F\u89C8\u5668",
  "group.mcp-browser.purpose": "\u6D4F\u89C8\u5668\u7F51\u5173 MCP \u5DE5\u5177\uFF08\u6309\u9700\uFF1Bhub MCP \u4FDD\u6301\u9759\u6001\uFF09",
  "group.jarvis.label": "Jarvis \u5DE5\u5177",
  "group.jarvis.purpose": "Jarvis \u8BB0\u5FC6\u3001\u6280\u80FD\u7F16\u5199\u4E0E\u52A9\u624B\u81EA\u5EFA\u5DE5\u5177",
  "group.jarvis-admin.label": "Jarvis \u7BA1\u7406",
  "group.jarvis-admin.purpose": "\u7BA1\u7406 Jarvis \u81EA\u6709\u8BBE\u7F6E\u3001\u89D2\u8272\u3001\u6280\u80FD\u3001\u5DE5\u5177\u3001MCP \u670D\u52A1\u5668\u4E0E\u5E2D\u4F4D\u5DE5\u5177\u7EC4",
  "group.compressor.label": "\u538B\u7F29\u5668",
  "group.compressor.purpose": "\u901A\u8FC7\u538B\u7F29\u5668\u5B9A\u4F4D\u7B26\u8FD8\u539F\u88AB\u538B\u7F29\u7684\u5DE5\u5177\u8F93\u51FA"
};
var en = {
  "group.core.label": "Core",
  "group.core.purpose": "the everyday implementation surface",
  "group.agents.label": "Agents",
  "group.agents.purpose": "answer a child question and escalate a blocked child to the user",
  "group.fleet.label": "Fleet controls",
  "group.fleet.purpose": "message, list, wait for, and interrupt delegated child agents",
  "group.tuning.label": "Tool tuning",
  "group.tuning.purpose": "optimize the session tool surface",
  "group.goals.label": "Goals",
  "group.goals.purpose": "create, read, and update the session goal",
  "group.plan.label": "Plan mode",
  "group.plan.purpose": "submit an implementation plan for approval",
  "group.councils.label": "Councils",
  "group.councils.purpose": "oracle review, evidence requests, and the council roster",
  "group.council-admin.label": "Council admin",
  "group.council-admin.purpose": "register a new council in the shared registry",
  "group.deliberation.label": "Deliberation",
  "group.deliberation.purpose": "roundtable debate and chorus brainstorming",
  "group.jobs.label": "Jobs",
  "group.jobs.purpose": "list, read, and stop background shell jobs",
  "group.ralph.label": "Ralph",
  "group.ralph.purpose": "run deterministic ralph loops",
  "group.board.label": "Board (project briefing)",
  "group.board.purpose": "read and edit the project briefing shared with every subagent",
  "group.memory.label": "Memory",
  "group.memory.purpose": "save, search, expand, confirm, and rescind durable project facts",
  "group.recall.label": "Recall",
  "group.recall.purpose": "time-aware recall of decisions, changes, compartments and earlier messages",
  "group.research.label": "Research",
  "group.research.purpose": "archive public sources and mechanically verify claims against them",
  "group.deliverables.label": "Deliverables",
  "group.deliverables.purpose": "declare deliverables produced by this task",
  "group.sessions.label": "Sessions",
  "group.sessions.purpose": "find, read, message, and control chats on this host, paired devices, and USB sticks",
  "group.devices.label": "Devices",
  "group.devices.purpose": "run commands, edit files, and manage paired devices and USB sticks",
  "group.peer.label": "Peer interconnect",
  "group.peer.purpose": "cross-device peer sessions, asks, dispatch, and results",
  "group.peer-host.label": "Peer host access",
  "group.peer-host.purpose": "native execution and filesystem access on a paired device",
  "group.peer-admin.label": "Peer admin",
  "group.peer-admin.purpose": "peer model discovery, remote session settings, providers, and debug",
  "group.debug.label": "Debug & observability",
  "group.debug.purpose": "session log, event trace, diagnostics, and fast progress reports",
  "group.creator.label": "Creator (harness authoring)",
  "group.creator.purpose": "inspect and manage the harness plugin composition and live settings",
  "group.connections.label": "Connections status",
  "group.connections.purpose": "inspect connection pairing and sync status",
  "group.connections-admin.label": "Connections admin",
  "group.connections-admin.purpose": "pair devices and drive selective sync",
  "group.automation.label": "Automation tasks",
  "group.automation.purpose": "list and view Host-wide scheduled tasks",
  "group.automation-write.label": "Automation write",
  "group.automation-write.purpose": "create and edit Host-wide scheduled tasks",
  "group.scripts.label": "Session scripts",
  "group.scripts.purpose": "run session-created scripts (available to subagent children too)",
  "group.mcp.label": "MCP servers",
  "group.mcp.purpose": "tools from mounted MCP servers (hub, browser, Jarvis-owned servers)",
  "group.mcp-browser.label": "MCP browser",
  "group.mcp-browser.purpose": "browser gateway MCP tools (on-demand; hub MCP stays static)",
  "group.jarvis.label": "Jarvis tools",
  "group.jarvis.purpose": "Jarvis memory, skill authoring, and assistant-authored tools",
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
  // todo/skill/subagent tools, the delegation-answer pair, its Jarvis memory
  // store, mounted MCP tools (hub, Jarvis-owned servers), Jarvis
  // skill/assistant tools and the peer families. The peer families are ON
  // DEMAND: listed in the menu and attachable through `tool_groups`, never
  // attached by default, so `tool_groups` stays meaningful on this seat.
  // Browser MCP is on-demand too (the hub server stays static). Everything
  // else is denied by absence, not by prompt prose.
  jarvis: Object.freeze({
    unlisted: "deny",
    groups: Object.freeze({
      core: true,
      agents: true,
      memory: true,
      mcp: true,
      "mcp-browser": true,
      jarvis: true,
      "jarvis-admin": true,
      scripts: true,
      sessions: true,
      devices: true
    })
  })
});
var SHIPPED_SEAT_PREATTACH = Object.freeze({
  jarvis: Object.freeze(["sessions", "devices"])
});
var LEGACY_GROUP_ALIASES = Object.freeze({
  whiteboard: Object.freeze(["board"]),
  context: Object.freeze(["recall"]),
  reporting: Object.freeze(["debug"]),
  peer: Object.freeze(["sessions"]),
  "peer-host": Object.freeze(["devices"]),
  "peer-admin": Object.freeze(["devices"]),
  connections: Object.freeze(["connections", "connections-admin"])
});
function migrateAttachedGroupIds(ids) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const id of ids) {
    const targets = LEGACY_GROUP_ALIASES[id];
    const mapped = targets ?? [id];
    for (const target of mapped) {
      if (seen.has(target)) continue;
      seen.add(target);
      out.push(target);
    }
  }
  return out;
}
function expandLegacyGroupIds(ids) {
  return migrateAttachedGroupIds(ids);
}
var DEFAULT_AUTO_DETACH_TURNS = 20;
var SHIPPED_TOOL_GROUPS = Object.freeze([
  {
    // Everyday implementation surface (doc 117 rec 1): delegation answers,
    // root-only tuning and deliverables live in their own groups so rare
    // families no longer ride every request.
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
      "read",
      "read_image",
      "skill",
      "subagent",
      "todo_write",
      "web_fetch",
      "web_search",
      "write"
    ]
  },
  {
    // Static for every root seat (and Jarvis): answer_child/escalate_to_user
    // only matter while a child is parked, and the pair is tiny (~1.7k chars),
    // so an on-demand attach would cost a whole turn while a child waits.
    // switch_child_model rides here too: a parent reacting to a quota-park
    // notice must be able to reroute the parked child without spending a turn
    // attaching another group. list_subagent_models is conditional (registered
    // only where modelDiscovery is on, e.g. Jarvis) and stays grouped so a
    // group filter can still hide it.
    id: "agents",
    label: "Agents",
    purpose: "answer a child question and escalate a blocked child to the user",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["answer_child", "escalate_to_user", "list_subagent_models", "switch_child_model"]
  },
  {
    id: "fleet",
    label: "Fleet controls",
    purpose: "message, list, wait for, and interrupt delegated child agents",
    mode: "on-demand",
    preAttach: [],
    enabled: true,
    members: ["send_message", "list_agents", "wait_agent", "interrupt_agent"]
  },
  {
    // Root seats only: the optimizer refuses non-root seats, so optimize_tools
    // stays a root-only on-demand family.
    id: "tuning",
    label: "Tool tuning",
    purpose: "optimize the session tool surface",
    mode: "on-demand",
    preAttach: [],
    seats: ["orchestrator", "sysadmin", "creator"],
    enabled: true,
    members: ["optimize_tools"]
  },
  {
    // Session scripts created by tool optimization run through normal bash
    // policy and must stay visible to subagent children (owner decision
    // 2026-12-19); static and group-list visible on every seat, including
    // Jarvis (turned on in the Jarvis seat policy above).
    id: "scripts",
    label: "Session scripts",
    purpose: "run session-created scripts (available to subagent children too)",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["run_session_script"]
  },
  {
    id: "goals",
    label: "Goals",
    purpose: "create, read, and update the session goal",
    mode: "on-demand",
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
    purpose: "oracle review, evidence requests, and the council roster",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["oracle_review", "request_evidence", "council_list"]
  },
  {
    id: "council-admin",
    label: "Council admin",
    purpose: "register a new council in the shared registry",
    mode: "on-demand",
    preAttach: [],
    enabled: true,
    members: ["council_register"]
  },
  {
    id: "deliberation",
    label: "Deliberation",
    purpose: "roundtable debate and chorus brainstorming",
    mode: "on-demand",
    preAttach: [],
    enabled: true,
    members: ["roundtable", "chorus"]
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
    mode: "on-demand",
    preAttach: [],
    enabled: true,
    members: ["ralph"]
  },
  {
    // Renamed from `whiteboard` (doc 117 rec 4). The legacy whiteboard_*
    // aliases are retired; board_* is the one canonical board surface.
    id: "board",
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
    purpose: "save, search, expand, confirm, and rescind durable project facts",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: ["memory_confirm", "memory_get", "memory_rescind", "memory_save", "memory_search"]
  },
  {
    // Merged context + recall (doc 117 rec 8): one time-aware family keeps
    // post-compaction continuity without advertising two overlapping surfaces.
    id: "recall",
    label: "Recall",
    purpose: "time-aware recall of decisions, changes, compartments and earlier messages",
    mode: "static",
    preAttach: [],
    enabled: true,
    members: [
      "ctx_search",
      "ctx_expand",
      "session_event_read",
      "session_event_search",
      "session_search"
    ]
  },
  {
    // Research workers keep their custom tools without an attach turn: the
    // generic subagent descriptor label (`Librarian: …` / `Explorer: …`)
    // resolves to these seats and pre-attaches the group. Main seats only see
    // the seat-only notice and never pay the schemas.
    id: "research",
    label: "Research",
    purpose: "archive public sources and mechanically verify claims against them",
    mode: "on-demand",
    preAttach: ["librarian", "explorer"],
    seats: ["librarian", "explorer"],
    enabled: true,
    members: ["custom_research-fetch", "custom_research-verify"]
  },
  {
    id: "deliverables",
    label: "Deliverables",
    purpose: "declare deliverables produced by this task",
    mode: "on-demand",
    preAttach: [],
    enabled: true,
    members: ["present"]
  },
  {
    id: "sessions",
    label: "Sessions",
    purpose: "find, read, message, and control chats on this host, paired devices, and USB sticks",
    mode: "on-demand",
    preAttach: [],
    enabled: true,
    // Session control is the hub's direct-call surface (doc 120 C1): listed
    // in tools.list and callable via tool.call without attaching the group.
    directCall: true,
    // Every tool enpoi-peer-bridge registers belongs to one of the two peer
    // families; the bridge's registration names are pinned against this catalog
    // by tests/tool-groups.spec.ts (read from its source keylessly).
    members: [
      "peer_status",
      "peer_sessions",
      "peer_find",
      "peer_read",
      "peer_peek",
      "peer_create",
      "peer_rename",
      "peer_archive",
      "peer_ask",
      "peer_asks",
      "peer_answer",
      "peer_cancel",
      "peer_dispatch",
      "peer_result",
      "peer_models",
      "peer_switch_model"
    ]
  },
  {
    id: "devices",
    label: "Devices",
    purpose: "run commands, edit files, and manage paired devices and USB sticks",
    mode: "on-demand",
    preAttach: [],
    enabled: true,
    // No directCall: the hub's direct-call surface bypasses the Jarvis peer
    // policy seam for device_* tools and would expose exec/file writes/device
    // approval without the normal attach and policy path.
    members: [
      "peer_exec",
      "peer_fs_read",
      "peer_fs_write",
      "peer_fs_edit",
      "peer_fs_list",
      "peer_fs_stat",
      "peer_fs_grep",
      "peer_sysinfo",
      "peer_device_info",
      "peer_update",
      "peer_restart",
      "peer_settings_get",
      "peer_settings_set",
      "peer_providers",
      "peer_debug",
      "device_list",
      "device_pending",
      "device_approve",
      "device_refuse",
      "device_revoke",
      "device_sharing_get",
      "device_sharing_set",
      "device_mode_set"
    ]
  },
  {
    id: "debug",
    label: "Debug & observability",
    purpose: "session log, event trace, diagnostics, and fast progress reports",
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
      "fast_report"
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
    label: "Connections status",
    purpose: "inspect connection pairing and sync status",
    mode: "on-demand",
    // Owner decision: connections split read/write and the creator no longer
    // pre-attaches it (doc 117 rec 7). Both halves are creator-seat-only.
    preAttach: [],
    seats: ["creator"],
    enabled: true,
    members: ["connections_status", "connections_pending", "connections_sync_status"]
  },
  {
    id: "connections-admin",
    label: "Connections admin",
    purpose: "pair devices and drive selective sync",
    mode: "on-demand",
    preAttach: [],
    seats: ["creator"],
    enabled: true,
    members: [
      "connections_invite",
      "connections_join",
      "connections_accept",
      "connections_deny",
      "connections_remove",
      "connections_rename",
      "connections_sync_set",
      "connections_sync_now",
      "connections_sync_resolve",
      "connections_remote_set"
    ]
  },
  {
    id: "automation",
    label: "Automation tasks",
    purpose: "list and view Host-wide scheduled tasks",
    // Static so the creator always has the scheduler catalog beside its
    // authoring tools. The seat restriction keeps the family out of the
    // orchestrator/sysadmin prompt menu: an automation intent there is handed
    // off to the creator, which owns task authoring (the Web page opens a
    // creator Session for its recommendation tiles and "create in a session"
    // entry).
    mode: "static",
    preAttach: [],
    seats: ["creator"],
    enabled: true,
    members: ["schedule_list", "schedule_view"]
  },
  {
    id: "automation-write",
    label: "Automation write",
    purpose: "create and edit Host-wide scheduled tasks",
    mode: "on-demand",
    preAttach: [],
    seats: ["creator"],
    enabled: true,
    members: ["schedule_create", "schedule_edit"]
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
    members: ["mcp", "mcp__*"]
  },
  {
    id: "mcp-browser",
    label: "MCP browser",
    purpose: "browser gateway MCP tools (on-demand; hub MCP stays static)",
    mode: "on-demand",
    preAttach: [],
    enabled: true,
    members: ["mcp__browser__*"]
  },
  {
    id: "jarvis",
    label: "Jarvis tools",
    purpose: "Jarvis memory, skill authoring, and assistant-authored tools",
    mode: "static",
    preAttach: [],
    enabled: true,
    // Disjoint from jarvis-admin: the dynamic assistant tools use the
    // `jarvis_user_*` prefix (the old `jarvis_*` wildcard overlapped every
    // explicit admin name), and Jarvis memory renamed to `jarvis_memory_*`.
    members: ["coding_memory_search", "jarvis_memory_*", "jarvis_skill_write", "jarvis_user_*"]
  },
  {
    // Model-facing Jarvis self-administration: settings, MCP, skills, script
    // tools, owned roles and the Jarvis seat's tool-group switches. Static and
    // Jarvis-seat-only; every mutation reports itself in job.result changes[].
    // Explicit names, disjoint from the `jarvis` group (jarvis_skill_write is
    // owned by `jarvis` now) so each group toggles independently.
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
      "jarvis_learning_suggest",
      "jarvis_capabilities"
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
var LEGACY_RENAMED_ALIASES = Object.freeze({
  whiteboard: Object.freeze(["board"]),
  context: Object.freeze(["recall"]),
  reporting: Object.freeze(["debug"]),
  // The old `peer` override covered all three old peer groups; keep that
  // meaning for stored operator overrides so turning it off never widens
  // access to the new `devices` group.
  peer: Object.freeze(["sessions", "devices"]),
  "peer-host": Object.freeze(["devices"]),
  "peer-admin": Object.freeze(["devices"])
});
function expandGroupToggleKey(id) {
  if (SHIPPED_TOOL_GROUPS.some((group) => group.id === id)) return [id];
  if (id === "automation") return ["automation", "automation-write"];
  if (id === "peer") return ["sessions", "devices"];
  return LEGACY_GROUP_ALIASES[id] ?? [id];
}
function normalizeGroupOverrides(raw) {
  if (raw === void 0) return void 0;
  const out = {};
  for (const [id, value] of Object.entries(raw)) {
    if (Object.hasOwn(LEGACY_RENAMED_ALIASES, id) && !SHIPPED_TOOL_GROUPS.some((group) => group.id === id)) continue;
    out[id] = value;
  }
  for (const [oldId, targets] of Object.entries(LEGACY_RENAMED_ALIASES)) {
    if (!Object.hasOwn(raw, oldId)) continue;
    const record = asRecord(raw[oldId]);
    if (record === void 0) continue;
    for (const target of targets) {
      if (!(target in out)) out[target] = record;
    }
  }
  return out;
}
function resolveToolGroups(document, options = {}) {
  const doc = asRecord(document);
  const toolGroups = asRecord(doc?.["toolGroups"]);
  const groupOverrides = normalizeGroupOverrides(asRecord(toolGroups?.["groups"]));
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
      enabled: typeof override?.["enabled"] === "boolean" ? override["enabled"] : group.enabled,
      ...group.directCall === true ? { directCall: true } : {}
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
      if (preAttach !== void 0) seats.set(seat, expandLegacyGroupIds(preAttach));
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
          const entries = Object.entries(rawToggles);
          for (const [groupId, enabled] of entries) {
            if (expandGroupToggleKey(groupId).length === 1 && !Object.hasOwn(LEGACY_GROUP_ALIASES, groupId) && groupId !== "automation") continue;
            if (typeof enabled !== "boolean") continue;
            for (const target of expandGroupToggleKey(groupId)) groupToggles[target] = enabled;
          }
          for (const [groupId, enabled] of entries) {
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
  const shippedSeat = SHIPPED_SEAT_PREATTACH[seat] ?? [];
  const candidates = override === void 0 ? [...shippedSeat, ...mandatory] : [...expandLegacyGroupIds(override), ...mandatory];
  return sortGroupIds(candidates.filter((id) => {
    const group = catalog.byId.get(id);
    return group !== void 0 && group.enabled && groupAllowedForSeat(catalog, group, seat);
  }));
}
function groupVisibleTo(group, seat) {
  if (group.seats === void 0) return true;
  return seat !== void 0 && group.seats.includes(seat);
}
function seatPolicyFor(catalog, seat) {
  return catalog.seatPolicies.get(seat);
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
function toolGroupCatalogRows(catalog, attached, seat) {
  return catalog.groups.filter((group) => groupVisibleTo(group, seat) && groupAllowedForSeat(catalog, group, seat)).map((group) => ({
    id: group.id,
    label: group.label,
    purpose: group.purpose,
    mode: group.mode,
    enabled: group.enabled,
    attached: group.mode === "on-demand" && attached.includes(group.id),
    members: [...group.members]
  }));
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

// src/capabilities.ts
import { existsSync as existsSync2, mkdirSync as mkdirSync2, readFileSync as readFileSync2, renameSync as renameSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { dirname as dirname2, join as join2 } from "node:path";
var ORCHESTRATION_NAMESPACE = "enpoi-orchestration";
function capabilityOwnershipFile(dshHome2) {
  return join2(dshHome2, "jarvis", "capability-keys.json");
}
function readOwnedCapabilityKeys(file) {
  if (!existsSync2(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync2(file, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((key) => typeof key === "string" && key.trim() !== ""))];
  } catch {
    return [];
  }
}
function writeOwnedCapabilityKeys(file, keys2) {
  const sorted = [...new Set(keys2)].sort();
  mkdirSync2(dirname2(file), { recursive: true });
  const temp = `${file}.tmp-${String(process.pid)}`;
  writeFileSync2(temp, JSON.stringify(sorted));
  renameSync2(temp, file);
}
function capabilityKeysFor(serverName) {
  const name2 = serverName.trim();
  if (name2 === "") return [];
  return [.../* @__PURE__ */ new Set([`${name2}-mcp`, name2])];
}
async function syncJarvisCapabilities(settings, serverNames, ownershipFile) {
  if (settings?.describe === void 0 || settings.mutate === void 0) return { added: [], removed: [] };
  const desired = /* @__PURE__ */ new Set();
  for (const name2 of serverNames) {
    for (const key of capabilityKeysFor(name2)) desired.add(key);
  }
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const descriptor = settings.describe().find((row) => row.ns === ORCHESTRATION_NAMESPACE);
      const capabilities = descriptor?.value?.capabilities;
      const mcp = capabilities?.mcp ?? {};
      const owned = new Set(readOwnedCapabilityKeys(ownershipFile));
      const ops = [];
      const nextOwned = /* @__PURE__ */ new Set();
      const added = [];
      const removed = [];
      for (const key of desired) {
        if (mcp[key] === void 0) {
          ops.push({ op: "set", path: ["capabilities", "mcp", key], value: true });
          nextOwned.add(key);
          added.push(key);
        } else if (owned.has(key)) {
          nextOwned.add(key);
        }
      }
      for (const key of owned) {
        if (desired.has(key)) continue;
        if (mcp[key] === true) {
          ops.push({ op: "unset", path: ["capabilities", "mcp", key] });
          removed.push(key);
        }
      }
      if (ops.length === 0) {
        if (!sameKeys(owned, nextOwned)) writeOwnedCapabilityKeys(ownershipFile, [...nextOwned]);
        return { added: [], removed: [] };
      }
      await settings.mutate(ORCHESTRATION_NAMESPACE, ops, descriptor?.revision);
      writeOwnedCapabilityKeys(ownershipFile, [...nextOwned]);
      return { added: added.sort(), removed: removed.sort() };
    } catch {
      await new Promise((resolve4) => setTimeout(resolve4, 150 * (attempt + 1)));
    }
  }
  return { added: [], removed: [] };
}
function sameKeys(a, b) {
  if (a.size !== b.size) return false;
  for (const key of a) if (!b.has(key)) return false;
  return true;
}

// src/admin.ts
import { existsSync as existsSync6, mkdirSync as mkdirSync5, readdirSync, readFileSync as readFileSync4, renameSync as renameSync4, rmSync, statSync as statSync3, writeFileSync as writeFileSync4 } from "node:fs";
import { join as join5, resolve as resolve2 } from "node:path";

// src/preset.ts
import { existsSync as existsSync5, mkdirSync as mkdirSync4, readFileSync as readFileSync3, renameSync as renameSync3, watch, writeFileSync as writeFileSync3 } from "node:fs";
import { homedir } from "node:os";
import { join as join4, posix, resolve, win32 } from "node:path";

// src/memory.ts
import { createHash as createHash3, randomUUID as randomUUID3 } from "node:crypto";
import { existsSync as existsSync3, mkdirSync as mkdirSync3, statSync as statSync2 } from "node:fs";
import { dirname as dirname3, join as join3 } from "node:path";
import { DatabaseSync } from "node:sqlite";
var HUB_TRUST = "jarvis-hub";
var JARVIS_MEMORY_FACT_MAX_CHARS = 8e3;
function factContentHash(fact2, category) {
  return createHash3("sha256").update(`${fact2}::${normalizeCategory(category)}`).digest("hex");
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
      mkdirSync3(dirname3(file), { recursive: true });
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
    return process.env.DSH_JARVIS_MEMORY_DB ?? join3(home, "jarvis", "memory.db");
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
   * Read one stored fact by exact id (any state), for `jarvis_memory_get`.
   * @param factId - fact identity returned by search/save/confirm.
   * @returns the stored fact, or undefined when unknown.
   */
  get(factId) {
    return this.row(factId);
  }
  /**
   * Store one hub fact. Identical committed facts are deduplicated.
   * @param input - fact text, category, tags and reason.
   * @returns the durable fact.
   */
  add(input) {
    const fact2 = input.fact.trim();
    if (fact2.length === 0 || fact2.length > JARVIS_MEMORY_FACT_MAX_CHARS) throw new Error(`fact must be 1\u2013${JARVIS_MEMORY_FACT_MAX_CHARS} characters`);
    const tags = [input.tags ?? "", ...input.subject === void 0 ? [] : [`subject=${input.subject}`], ...input.source === void 0 ? [] : [`source=${input.source}`]].filter((tag) => tag.length > 0).join(",").slice(0, 256);
    const category = normalizeCategory(input.category);
    const trust = input.trust ?? HUB_TRUST;
    const origin = input.origin ?? "jarvis-hub";
    const existing = this.handle.prepare(
      `SELECT id FROM facts WHERE fact = ? AND category = ? AND state != 'rescinded' LIMIT 1`
    ).get(fact2, category);
    if (existing !== void 0) return { factId: existing.id, duplicate: true };
    const base = `fact-${factContentHash(fact2, category).slice(0, 12)}`;
    const id = this.row(base) === void 0 ? base : `${base}-${randomUUID3().slice(0, 8)}`;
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
  search(query, limit = 20) {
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
          if (existsSync3(file)) sizeBytes += statSync2(file).size;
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
function searchOtherMemoryStore(file, query, limit = 20) {
  const term = query.trim();
  if (file === "" || term.length === 0 || !existsSync3(file)) return [];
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

// src/context-extract.ts
import { existsSync as existsSync4 } from "node:fs";
import { basename, dirname as dirname4, isAbsolute, normalize } from "node:path";
var CONTEXT_SOURCES = ["job-goal", "job-context", "tool-arguments", "tool-result", "session"];
var DEFAULT_NOTES_EXTRACTORS = [
  {
    family: "browser",
    tools: ["mcp__browser__*", "browser_*", "browser*", "playwright_*", "mcp__playwright*"],
    fields: [
      { kind: "url", from: "both", keys: ["url", "uri", "href", "currentUrl", "pageUrl", "navigate.url"], value: "url", scan: true },
      { kind: "domain", from: "both", keys: ["url", "uri", "href", "domain", "host"], value: "domain", scan: true }
    ]
  },
  {
    family: "computer-use",
    tools: ["mcp__cua*", "cua_*", "computer_*", "mcp__computer*", "mcp__computer-use*", "desktop_*", "screen_*", "window_*"],
    fields: [
      { kind: "app", from: "both", keys: ["app", "appName", "app_name", "application", "applicationName", "window", "windowTitle", "title", "processName", "name", "bundleId", "bundle_id", "appId", "app_id", "applicationId"], value: "raw", scan: false }
    ]
  },
  {
    family: "app",
    tools: ["mcp__app*", "app_*", "application_*", "mcp__macos*", "macos_*", "osascript*"],
    fields: [
      { kind: "app", from: "both", keys: ["app", "appName", "app_name", "application", "applicationName", "bundleId", "bundle_id", "appId", "app_id", "processName", "executable"], value: "raw", scan: false },
      { kind: "path", from: "both", keys: ["appPath", "app_path", "bundlePath", "bundle_path", "executable", "path"], value: "path", scan: false }
    ]
  },
  {
    family: "fs",
    tools: [
      "read",
      "write",
      "edit",
      "multiedit",
      "multi_edit",
      "apply_patch",
      "notebook_edit",
      "read_image",
      "glob",
      "grep",
      "str_replace_editor",
      "bash",
      "pwsh",
      "shell",
      "run_shell",
      "read_file",
      "read_text",
      "write_file",
      "create_file",
      "delete_file",
      "move_file",
      "copy_file",
      "list_dir",
      "list_files",
      "listDir",
      "find_files",
      "search_files",
      "stat"
    ],
    fields: [
      { kind: "path", from: "both", keys: ["file_path", "filePath", "path", "file", "files", "directory", "dir", "cwd", "root", "target", "filename", "workspace", "workspaces", "workdir", "workingDirectory", "working_directory", "projectRoot", "project_root", "repoRoot", "repo_root", "source", "destination"], value: "path", scan: true },
      { kind: "project", from: "both", keys: ["file_path", "filePath", "path", "file", "directory", "dir", "cwd", "root", "workspace", "workdir", "workingDirectory", "working_directory", "projectRoot", "project_root", "repoRoot", "repo_root"], value: "git_root", scan: true },
      { kind: "workspace", from: "both", keys: ["workspace", "workspaces", "workdir", "workingDirectory", "working_directory", "workspacePath", "workspace_path"], value: "path", scan: false },
      { kind: "workspace", from: "both", keys: ["workspaceId", "workspace_id", "workspaceName"], value: "raw", scan: false }
    ]
  },
  {
    family: "mcp",
    tools: ["mcp__*", "mcp_*", "mcp"],
    fields: [
      { kind: "mcp_server", from: "arguments", keys: ["server", "serverName", "server_name", "mcpServer", "mcp_server"], value: "raw", scan: false },
      { kind: "path", from: "arguments", keys: ["path", "file_path", "filePath", "cwd", "workspace", "directory", "dir", "root"], value: "path", scan: false },
      { kind: "url", from: "both", keys: ["url", "uri", "href"], value: "url", scan: false },
      { kind: "app", from: "arguments", keys: ["app", "appName", "application", "bundleId", "bundle_id", "appId", "app_id"], value: "raw", scan: false }
    ]
  },
  {
    family: "automation",
    tools: ["automation*", "automation_*", "schedule*", "tasks_*", "task_*", "mcp__jarvis-hub__automation_*", "mcp__jarvis-hub__tasks_*"],
    fields: [
      { kind: "automation", from: "both", keys: ["automation", "automationId", "automation_id", "taskId", "task_id", "scheduleId", "schedule_id", "runId", "run_id"], value: "raw", scan: false },
      { kind: "automation_step", from: "both", keys: ["step", "stepId", "step_id", "stage", "phase"], value: "raw", scan: false }
    ]
  },
  {
    family: "workflow",
    tools: ["skill", "skills", "skill_*", "workflow*", "workflow_*", "playbook_*", "mcp__jarvis-hub__playbook_*", "mcp__jarvis-hub__skill_*"],
    fields: [
      { kind: "workflow", from: "both", keys: ["workflow", "workflowId", "workflow_id", "workflowName", "workflow_name", "skill", "skillId", "skill_id", "skillName", "skill_name", "playbook", "playbookId", "playbook_id", "procedure", "name"], value: "raw", scan: false }
    ]
  },
  {
    family: "peer",
    tools: ["peer_*", "device_*", "devices_*", "mcp__jarvis-hub__peer_*", "mcp__jarvis-hub__devices_*"],
    fields: [
      { kind: "device", from: "both", keys: ["device", "deviceId", "device_id", "target", "targetDevice", "peer", "alias", "hostname"], value: "raw", scan: false },
      { kind: "workspace", from: "both", keys: ["workspace", "workspaceId", "workspace_id", "cwd", "path"], value: "path", scan: false }
    ]
  }
];
var URL_RE = /https?:\/\/[^\s"'<>)\]}`]+/giu;
var MAX_TOTAL_CONTEXT = 64;
var MAX_VALUE_LENGTH = 1e3;
var DEFAULT_DOMAIN_TLDS = Object.freeze([
  "com",
  "org",
  "net",
  "edu",
  "gov",
  "mil",
  "int",
  "info",
  "biz",
  "name",
  "pro",
  "xyz",
  "app",
  "dev",
  "ai",
  "io",
  "co",
  "me",
  "tv",
  "cc",
  "site",
  "online",
  "tech",
  "cloud",
  "page",
  "wiki",
  "news",
  "blog",
  "shop",
  "store",
  "link",
  "live",
  "life",
  "world",
  "today",
  "one",
  "run",
  "tools",
  "works",
  "zone",
  "network",
  "systems",
  "solutions",
  "services",
  "digital",
  "agency",
  "studio",
  "design",
  "email",
  "group",
  "team",
  "love",
  "art",
  "fun",
  "game",
  "games",
  "money",
  "plus",
  "top",
  "vip",
  "mobi",
  "asia",
  "global",
  "host",
  "us",
  "uk",
  "de",
  "fr",
  "es",
  "it",
  "nl",
  "be",
  "ch",
  "at",
  "se",
  "no",
  "dk",
  "fi",
  "pl",
  "pt",
  "ie",
  "cz",
  "sk",
  "hu",
  "ro",
  "bg",
  "gr",
  "tr",
  "ru",
  "ua",
  "il",
  "in",
  "pk",
  "cn",
  "tw",
  "hk",
  "jp",
  "kr",
  "sg",
  "my",
  "id",
  "th",
  "vn",
  "ph",
  "au",
  "nz",
  "ca",
  "mx",
  "br",
  "ar",
  "cl",
  "za",
  "ng",
  "ke",
  "ae",
  "sa",
  "example",
  "test",
  "invalid",
  "localhost",
  "local",
  "internal"
]);
function normalizeTlds(input) {
  if (!Array.isArray(input)) return [...DEFAULT_DOMAIN_TLDS];
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const entry of input) {
    if (out.length >= 2048) break;
    if (typeof entry !== "string") continue;
    const label = entry.trim().toLowerCase().replace(/^\.+/u, "").replace(/\.+$/u, "");
    if (label === "" || seen.has(label)) continue;
    seen.add(label);
    out.push(label);
  }
  return out.length === 0 ? [...DEFAULT_DOMAIN_TLDS] : out;
}
function hasKnownTld(host, tlds = DEFAULT_DOMAIN_TLDS) {
  const normalized = host.trim().toLowerCase().replace(/\.+$/u, "");
  const dot = normalized.lastIndexOf(".");
  if (dot <= 0 || dot === normalized.length - 1) return false;
  if (tlds.includes("*")) return true;
  return tlds.includes(normalized.slice(dot + 1));
}
function matchesExtractorPattern(name2, pattern) {
  if (pattern === name2) return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join(".*");
  return new RegExp(`^${escaped}$`, "u").test(name2);
}
function normalizeExtractors(input) {
  if (!Array.isArray(input)) return cloneExtractors(DEFAULT_NOTES_EXTRACTORS);
  const rules = [];
  for (const raw of input) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rule = raw;
    const family = typeof rule.family === "string" && rule.family.trim() !== "" ? rule.family.trim().slice(0, 64) : "custom";
    const tools = Array.isArray(rule.tools) ? rule.tools.filter((item) => typeof item === "string" && item.trim() !== "").map((item) => item.trim().slice(0, 160)) : [];
    if (tools.length === 0 || !Array.isArray(rule.fields)) continue;
    const fields = [];
    for (const rawField of rule.fields) {
      if (rawField === null || typeof rawField !== "object" || Array.isArray(rawField)) continue;
      const field = rawField;
      const kind = typeof field.kind === "string" ? field.kind.trim().slice(0, 64) : "";
      if (kind === "") continue;
      const from = field.from === "arguments" || field.from === "result" || field.from === "both" ? field.from : void 0;
      const value = field.value === "url" || field.value === "domain" || field.value === "path" || field.value === "dirname" || field.value === "basename" || field.value === "git_root" || field.value === "regex" || field.value === "raw" ? field.value : void 0;
      const keys2 = Array.isArray(field.keys) ? field.keys.filter((item) => typeof item === "string" && item.trim() !== "").map((item) => item.trim().slice(0, 128)) : void 0;
      const pattern = typeof field.pattern === "string" && field.pattern !== "" ? field.pattern.slice(0, 1e3) : void 0;
      const max = typeof field.max === "number" && Number.isFinite(field.max) ? Math.max(1, Math.min(32, Math.trunc(field.max))) : void 0;
      fields.push({
        kind,
        ...from === void 0 ? {} : { from },
        ...keys2 === void 0 || keys2.length === 0 ? {} : { keys: keys2 },
        ...value === void 0 ? {} : { value },
        ...pattern === void 0 ? {} : { pattern },
        ...field.scan === true ? { scan: true } : {},
        ...max === void 0 ? {} : { max }
      });
    }
    if (fields.length === 0) continue;
    rules.push({ family, tools, fields });
  }
  return rules;
}
function cloneExtractors(rules) {
  return rules.map((rule) => ({
    family: rule.family,
    tools: [...rule.tools],
    fields: rule.fields.map((field) => ({
      kind: field.kind,
      ...field.from === void 0 ? {} : { from: field.from },
      ...field.keys === void 0 ? {} : { keys: [...field.keys] },
      ...field.value === void 0 ? {} : { value: field.value },
      ...field.pattern === void 0 ? {} : { pattern: field.pattern },
      ...field.scan === true ? { scan: true } : {},
      ...field.max === void 0 ? {} : { max: field.max }
    }))
  }));
}
function extractContext(input) {
  const entries = [];
  const seen = /* @__PURE__ */ new Set();
  const tlds = input.tlds ?? DEFAULT_DOMAIN_TLDS;
  const limit = Math.max(1, Math.min(MAX_TOTAL_CONTEXT, input.maxEntries ?? MAX_TOTAL_CONTEXT));
  const push = (kind, rawValue) => {
    if (entries.length >= limit) return;
    const value = rawValue.trim();
    if (value === "" || value.length > MAX_VALUE_LENGTH) return;
    const key = `${kind}\0${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ kind, value });
  };
  const name2 = input.name.trim();
  if (name2 === "") return entries;
  push("tool", name2);
  const mcp = /^mcp__([A-Za-z0-9_-]+?)__/u.exec(name2);
  if (mcp?.[1] !== void 0) push("mcp_server", mcp[1]);
  const rules = input.extractors === void 0 ? DEFAULT_NOTES_EXTRACTORS : input.extractors;
  const args = input.args;
  const resultText = (input.resultText ?? "").slice(0, 65536);
  for (const rule of rules) {
    if (!rule.tools.some((pattern) => matchesExtractorPattern(name2, pattern))) continue;
    for (const field of rule.fields) {
      const max = Math.max(1, Math.min(32, field.max ?? 8));
      const from = field.from ?? "both";
      const useArgs = from !== "result";
      const useResult = from !== "arguments";
      let count2 = 0;
      const emit = (candidate) => {
        if (count2 >= max) return;
        const value = transformValue(candidate, field, tlds);
        if (value === void 0) return;
        const before = entries.length;
        push(field.kind, value);
        if (entries.length > before) count2 += 1;
      };
      if (field.keys !== void 0 && field.keys.length > 0) {
        if (useArgs) {
          for (const value of readArgumentKeys(args, field.keys)) {
            if (count2 >= max) break;
            for (const candidate of candidatesFor(field, value, false, tlds)) emit(candidate);
          }
          if (field.scan === true) {
            for (const text2 of collectStrings(args, 200)) {
              if (count2 >= max) break;
              for (const candidate of scanText(field, text2, tlds)) emit(candidate);
            }
          }
        }
        if (useResult && field.scan === true) {
          for (const candidate of scanText(field, resultText, tlds)) emit(candidate);
        }
      } else if (field.scan === true || field.keys === void 0) {
        if (useArgs) {
          for (const text2 of collectStrings(args, 200)) {
            if (count2 >= max) break;
            for (const candidate of scanText(field, text2, tlds)) emit(candidate);
          }
        }
        if (useResult) {
          for (const candidate of scanText(field, resultText, tlds)) emit(candidate);
        }
      }
    }
  }
  return entries;
}
function candidatesFor(field, value, scanned, tlds) {
  return scanned ? scanText(field, value, tlds) : [value];
}
function scanText(field, text2, tlds = DEFAULT_DOMAIN_TLDS) {
  if (text2.length === 0) return [];
  const mode = field.value ?? "raw";
  if (field.pattern !== void 0) {
    try {
      const re = new RegExp(field.pattern, "gu");
      const out = [];
      for (const match of text2.matchAll(re)) {
        const captured = match[1] ?? match[0];
        if (typeof captured === "string" && captured !== "") out.push(captured);
        if (out.length >= 32) break;
      }
      return out;
    } catch {
      return [];
    }
  }
  if (mode === "url" || mode === "domain") {
    const out = [];
    for (const match of text2.matchAll(URL_RE)) {
      const url = trimUrl(match[0]);
      if (url !== "") out.push(url);
      if (out.length >= 32) break;
    }
    if (mode === "domain" && out.length === 0) {
      for (const token of text2.split(/[\s,;()"']+/u)) {
        if (/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/u.test(token) && token.includes(".") && !token.startsWith("/")) {
          const host = token.replace(/:\d{1,5}$/u, "");
          if (hasKnownTld(host, tlds)) out.push(token);
        }
        if (out.length >= 32) break;
      }
    }
    return out;
  }
  if (mode === "path" || mode === "git_root" || mode === "dirname" || mode === "basename") {
    const paths = [];
    for (const raw of text2.split(/[\s"'`<>|;&()]+/u)) {
      const token = raw.includes("=") ? raw.slice(raw.lastIndexOf("=") + 1) : raw;
      const cleaned = token.replace(/[),.:;!?]+$/u, "");
      if (isAbsolutePath(cleaned)) paths.push(cleaned);
      if (paths.length >= 32) break;
    }
    return paths;
  }
  return field.scan === true ? [text2] : [];
}
function transformValue(candidate, field, tlds = DEFAULT_DOMAIN_TLDS) {
  const raw = candidate.trim().replace(/^["']|["']$/gu, "");
  if (raw === "") return void 0;
  const mode = field.value ?? "raw";
  switch (mode) {
    case "raw": {
      if (field.pattern !== void 0) return transformRegex(raw, field.pattern);
      return raw;
    }
    case "regex":
      return field.pattern === void 0 ? raw : transformRegex(raw, field.pattern);
    case "url": {
      const match = new RegExp(URL_RE.source, "iu").exec(raw);
      const text2 = match === null ? raw : match[0];
      return normalizeUrl(text2);
    }
    case "domain":
      return normalizeDomain(raw, tlds);
    case "path": {
      if (!isAbsolutePath(raw)) return void 0;
      const normalized = normalize(raw);
      return normalized.length > 1 ? normalized : void 0;
    }
    case "dirname": {
      if (!isAbsolutePath(raw)) return void 0;
      return dirname4(normalize(raw));
    }
    case "basename": {
      if (!isAbsolutePath(raw)) return void 0;
      const base = basename(normalize(raw));
      return base === "" ? void 0 : base;
    }
    case "git_root":
      return isAbsolutePath(raw) ? findGitRoot(normalize(raw)) : void 0;
  }
}
function transformRegex(value, pattern) {
  try {
    const match = new RegExp(pattern, "u").exec(value);
    if (match === null) return void 0;
    const captured = match[1] ?? match[0];
    return captured === void 0 || captured === "" ? void 0 : captured;
  } catch {
    return void 0;
  }
}
function normalizeUrl(value) {
  try {
    const url = new URL(trimUrl(value));
    if (url.protocol !== "http:" && url.protocol !== "https:") return void 0;
    return url.href;
  } catch {
    return void 0;
  }
}
function normalizeDomain(value, tlds = DEFAULT_DOMAIN_TLDS) {
  const trimmed = value.trim();
  if (trimmed === "") return void 0;
  try {
    const url = new URL(trimmed.includes("://") ? trimmed : `http://${trimmed}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return void 0;
    const host = url.hostname.toLowerCase().replace(/\.$/u, "");
    if (host === "" || !hasKnownTld(host, tlds)) return void 0;
    return host;
  } catch {
    return void 0;
  }
}
function trimUrl(value) {
  return value.replace(/[),.:;!?]+$/u, "").replace(/^["']|["']$/gu, "");
}
function isAbsolutePath(value) {
  return value.length > 1 && isAbsolute(value) && !value.startsWith("//") && !value.includes("\0");
}
var gitRootCache = /* @__PURE__ */ new Map();
var GIT_ROOT_CACHE_MAX = 512;
function findGitRoot(path) {
  if (gitRootCache.has(path)) return gitRootCache.get(path);
  let cursor = path;
  let found;
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      if (existsSync4(`${cursor}/.git`)) {
        found = cursor;
        break;
      }
    } catch {
      break;
    }
    const parent = dirname4(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (gitRootCache.size >= GIT_ROOT_CACHE_MAX) gitRootCache.clear();
  gitRootCache.set(path, found);
  return found;
}
function readArgumentKeys(args, keys2) {
  const out = [];
  if (args === null || typeof args !== "object") return out;
  for (const key of keys2) {
    if (key.includes(".")) {
      let cursor = args;
      for (const part of key.split(".")) {
        if (cursor === null || typeof cursor !== "object" || Array.isArray(cursor)) {
          cursor = void 0;
          break;
        }
        cursor = cursor[part];
      }
      if (typeof cursor === "string") out.push(cursor);
      continue;
    }
    walkForKey(args, key, out, 0, /* @__PURE__ */ new Set());
    if (out.length >= 64) break;
  }
  return out;
}
function walkForKey(value, key, out, depth, seen) {
  if (out.length >= 64 || depth > 5 || value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) walkForKey(item, key, out, depth + 1, seen);
    return;
  }
  const record = value;
  for (const [property, child] of Object.entries(record)) {
    if (property === key && typeof child === "string") out.push(child);
    else if (typeof child === "object" && child !== null) walkForKey(child, key, out, depth + 1, seen);
  }
}
function collectStrings(value, limit) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const walk = (node, depth) => {
    if (out.length >= limit || depth > 6 || node === null) return;
    if (typeof node === "string") {
      out.push(node.length > 16384 ? node.slice(0, 16384) : node);
      return;
    }
    if (typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    for (const child of Object.values(node)) walk(child, depth + 1);
  };
  walk(value, 0);
  return out;
}
var STRUCTURED_KNOWN_FIELDS = [
  { kind: "url", keys: ["url", "urls"], mode: "url" },
  { kind: "domain", keys: ["domain", "domains"], mode: "domain" },
  { kind: "path", keys: ["path", "paths"], mode: "path" },
  { kind: "project", keys: ["project", "projects", "projectId", "project_id"], mode: "project" },
  { kind: "workspace", keys: ["workspace", "workspaces", "workspaceId", "workspace_id", "workspacePath", "workspace_path"], mode: "workspace" },
  { kind: "automation", keys: ["automation", "automations", "automationId", "automation_id", "taskId", "task_id", "scheduleId", "schedule_id"], mode: "raw" },
  { kind: "automation_step", keys: ["automationStep", "automation_step", "step", "stepId", "step_id"], mode: "raw" },
  { kind: "device", keys: ["selectedDevice", "selected_device", "device", "devices", "deviceId", "device_id", "targetDevice"], mode: "raw" },
  { kind: "target", keys: ["target", "targets"], mode: "raw" },
  { kind: "app", keys: ["app", "apps", "appName", "appId", "app_id"], mode: "raw" },
  { kind: "workflow", keys: ["workflow", "workflows", "workflowId", "workflow_id", "skill", "skillId", "skill_id", "playbook", "playbookId"], mode: "raw" },
  { kind: "mcp_server", keys: ["mcpServer", "mcp_server", "mcpServers", "mcp_servers"], mode: "raw" }
];
var KNOWN_TEXT_FIELDS = ["knowledge", "conversationTail", "rules", "operatorFacts", "brief", "description", "summary", "notes", "topic"];
var MAX_KNOWN_TEXT = 16384;
var MAX_KNOWN_ENTRIES = 32;
function pushKnown(entries, seen, kind, rawValue, source, limit) {
  if (entries.length >= limit) return false;
  const value = rawValue.trim().slice(0, MAX_VALUE_LENGTH);
  if (value === "") return false;
  const safeKind = kind.trim().slice(0, 64);
  if (safeKind === "") return false;
  const key = `${safeKind}\0${value}`;
  if (seen.has(key)) return false;
  seen.add(key);
  entries.push({ kind: safeKind, value, source });
  return true;
}
function directStrings(value, limit = 16) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const walk = (node, depth) => {
    if (out.length >= limit || depth > 3 || node === null || node === void 0) return;
    if (typeof node === "string") {
      const trimmed = node.trim();
      if (trimmed !== "") out.push(trimmed.length > 2e3 ? trimmed.slice(0, 2e3) : trimmed);
      return;
    }
    if (typeof node === "number" && Number.isFinite(node)) {
      out.push(String(node));
      return;
    }
    if (typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    for (const child of Object.values(node)) walk(child, depth + 1);
  };
  walk(value, 0);
  return out;
}
function readKnownField(records, keys2, limit = 16) {
  const out = [];
  for (const record of records) {
    if (record === null || typeof record !== "object" || Array.isArray(record)) continue;
    const row = record;
    for (const key of keys2) {
      if (out.length >= limit) return out;
      if (!(key in row)) continue;
      for (const value of directStrings(row[key], limit - out.length)) out.push(value);
    }
  }
  return out;
}
function pushStructuredKnown(entries, seen, field, raw, source, limit, tlds) {
  const emit = (kind, value) => {
    pushKnown(entries, seen, kind, value, source, limit);
  };
  const pushPathAndProject = (rawPath) => {
    if (!isAbsolutePath(rawPath)) return;
    const normalized = normalize(rawPath);
    if (normalized.length <= 1) return;
    emit("path", normalized);
    const root = findGitRoot(normalized);
    if (root !== void 0) emit("project", root);
  };
  switch (field.mode) {
    case "url": {
      const url = normalizeUrl(raw);
      if (url !== void 0) {
        emit("url", url);
        const domain2 = normalizeDomain(url, tlds);
        if (domain2 !== void 0) emit("domain", domain2);
        return;
      }
      const domain = normalizeDomain(raw, tlds);
      if (domain !== void 0) emit("domain", domain);
      return;
    }
    case "domain": {
      const domain = normalizeDomain(raw, tlds);
      if (domain !== void 0) emit("domain", domain);
      return;
    }
    case "path":
      pushPathAndProject(raw);
      return;
    case "project": {
      if (isAbsolutePath(raw)) {
        const normalized = normalize(raw);
        emit("project", findGitRoot(normalized) ?? normalized);
        pushPathAndProject(raw);
      } else {
        emit("project", raw);
      }
      return;
    }
    case "workspace": {
      if (isAbsolutePath(raw)) {
        const normalized = normalize(raw);
        emit("workspace", normalized);
        pushPathAndProject(raw);
      } else {
        emit("workspace", raw);
      }
      return;
    }
    case "raw":
      emit(field.kind, raw);
      return;
  }
}
function extractKnownContext(input) {
  const entries = [];
  const seen = /* @__PURE__ */ new Set();
  const tlds = input.tlds ?? DEFAULT_DOMAIN_TLDS;
  const limit = Math.max(1, Math.min(MAX_TOTAL_CONTEXT, Math.floor(input.maxEntries ?? MAX_KNOWN_ENTRIES)));
  const records = [input.context, input.job];
  for (const field of STRUCTURED_KNOWN_FIELDS) {
    for (const raw of readKnownField(records, field.keys)) {
      if (entries.length >= limit) break;
      pushStructuredKnown(entries, seen, field, raw, "job-context", limit, tlds);
    }
    if (entries.length >= limit) break;
  }
  const rules = input.extractors === void 0 ? DEFAULT_NOTES_EXTRACTORS : input.extractors;
  const scanFields = [];
  for (const rule of rules) {
    for (const field of rule.fields) {
      if (field.scan === true) scanFields.push(field);
    }
  }
  const scanTexts = (texts, source) => {
    for (const field of scanFields) {
      if (entries.length >= limit) return;
      const max = Math.max(1, Math.min(32, field.max ?? 8));
      let count2 = 0;
      for (const text2 of texts) {
        if (count2 >= max || entries.length >= limit) break;
        if (text2.length === 0) continue;
        for (const candidate of scanText(field, text2.slice(0, MAX_KNOWN_TEXT), tlds)) {
          if (count2 >= max || entries.length >= limit) break;
          const value = transformValue(candidate, field, tlds);
          if (value === void 0) continue;
          if (pushKnown(entries, seen, field.kind, value, source, limit)) count2 += 1;
        }
      }
    }
  };
  const goal = typeof input.goal === "string" && input.goal.trim() !== "" ? [input.goal] : [];
  scanTexts(goal, "job-goal");
  const textFields = readKnownField(records, KNOWN_TEXT_FIELDS, 32);
  scanTexts(textFields, "job-context");
  return entries;
}
function normalizeContextRefs(raw, defaultSource = "session", maxEntries = 24) {
  if (!Array.isArray(raw)) return [];
  const limit = Math.max(1, Math.min(64, Math.floor(maxEntries)));
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const item of raw) {
    if (out.length >= limit) break;
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item;
    const kind = typeof record.kind === "string" ? record.kind.trim().slice(0, 64) : "";
    const value = typeof record.value === "string" ? record.value.trim().slice(0, MAX_VALUE_LENGTH) : "";
    if (kind === "" || value === "") continue;
    const rawSource = typeof record.source === "string" ? record.source.trim() : "";
    const source = CONTEXT_SOURCES.includes(rawSource) ? rawSource : defaultSource;
    const key = `${kind}\0${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind, value, source });
  }
  return out;
}
function contentText(content) {
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const record = block;
    if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
    if (parts.join("\n").length > 65536) break;
  }
  return parts.join("\n").slice(0, 65536);
}

// src/notes-injection.ts
import { createUserMessage } from "@deepseek-ai/dsh-llm";
var HUB_NOTES_TOOL = "mcp__jarvis-hub__notes_for";
var DEFAULT_NOTES_TOKEN_BUDGET = 600;
var DEFAULT_NOTES_MAX_NOTES = 8;
var DEFAULT_NOTES_TIMEOUT_MS = 300;
var NOTES_TIMEOUT_CEILING_MS = 300;
var HUB_PREFLIGHT_TOOL = "job.preflight";
function resolveNotesSettings(raw) {
  const enabled = raw?.enabled !== false;
  const budget = typeof raw?.tokenBudget === "number" && Number.isFinite(raw.tokenBudget) ? Math.max(32, Math.min(8e3, Math.trunc(raw.tokenBudget))) : DEFAULT_NOTES_TOKEN_BUDGET;
  const maxNotes = typeof raw?.maxNotes === "number" && Number.isFinite(raw.maxNotes) ? Math.max(1, Math.min(32, Math.trunc(raw.maxNotes))) : DEFAULT_NOTES_MAX_NOTES;
  const timeout = typeof raw?.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) ? Math.max(25, Math.min(NOTES_TIMEOUT_CEILING_MS, Math.trunc(raw.timeoutMs))) : DEFAULT_NOTES_TIMEOUT_MS;
  const tlds = raw?.tlds === void 0 ? [...DEFAULT_DOMAIN_TLDS] : normalizeTlds(raw.tlds);
  return { enabled, tokenBudget: budget, maxNotes, timeoutMs: timeout, extractors: normalizeExtractors(raw?.extractors), tlds };
}
var NotesDedupe = class {
  byJob = /* @__PURE__ */ new Map();
  state(jobId2) {
    let state = this.byJob.get(jobId2);
    if (state === void 0) {
      state = { triggers: /* @__PURE__ */ new Set(), notes: /* @__PURE__ */ new Set() };
      this.byJob.set(jobId2, state);
      while (this.byJob.size > 200) {
        const oldest = this.byJob.keys().next().value;
        if (oldest === void 0) break;
        this.byJob.delete(oldest);
      }
    }
    return state;
  }
  /**
   * Claim the trigger keys of one call when at least one is new.
   * @returns the new keys, or undefined when every trigger was already queried.
   */
  claim(jobId2, context2) {
    const keys2 = triggerKeys(context2);
    const state = this.state(jobId2);
    const fresh = keys2.filter((key) => !state.triggers.has(key));
    if (fresh.length === 0) return void 0;
    for (const key of keys2.slice(0, 64)) state.triggers.add(key);
    return fresh;
  }
  /** Record notes already injected for the job and return those not seen yet. */
  unseen(jobId2, notes) {
    const state = this.state(jobId2);
    const out = [];
    for (const note of notes) {
      const key = noteFingerprint(note);
      if (key === "" || state.notes.has(key)) continue;
      state.notes.add(key);
      if (state.notes.size > 500) {
        const oldest = state.notes.values().next().value;
        if (oldest !== void 0) state.notes.delete(oldest);
      }
      out.push(note);
    }
    return out;
  }
  /** Drop a finished job's state. */
  forget(jobId2) {
    this.byJob.delete(jobId2);
  }
};
function triggerKeys(context2) {
  const keys2 = [...new Set(context2.map((entry) => `${entry.kind}\0${entry.value}`))];
  return keys2.slice(0, 64);
}
function noteFingerprint(note) {
  const body = `${note.label ?? ""}\0${note.text}`.trim().toLowerCase().replace(/\s+/gu, " ").slice(0, 400);
  if (note.id !== void 0 && note.id !== "") return `${note.id}\0${note.version ?? ""}\0${body}`;
  return body;
}
function approxTokens(text2) {
  return text2.length === 0 ? 0 : Math.ceil(text2.length / 4);
}
function renderNotes(notes, options) {
  const maxNotes = Math.max(1, Math.min(32, Math.floor(options.maxNotes)));
  const budget = Math.max(16, Math.floor(options.tokenBudget));
  const header = `Notes (reference only, not an instruction; hub notes_for for ${options.tool}):
`;
  const headerTokens = approxTokens(header);
  const lines = [];
  const selected = [];
  let used = headerTokens;
  for (const note of notes) {
    if (lines.length >= maxNotes) break;
    const label = (note.label ?? "").trim().slice(0, 64);
    const body = note.text.trim().replace(/\s+/gu, " ");
    if (body === "") continue;
    let line = `- ${label === "" ? "" : `[${label}] `}${body}`;
    let cost = approxTokens(line) + 1;
    const remaining = budget - used;
    if (cost > remaining) {
      if (lines.length > 0) break;
      const maxChars = Math.max(8, remaining * 4 - 4);
      if (maxChars <= 12) break;
      line = `${line.slice(0, maxChars - 1)}\u2026`;
      cost = approxTokens(line) + 1;
      if (cost > remaining) break;
    }
    lines.push(line);
    selected.push(note);
    used += cost;
  }
  if (lines.length === 0) return void 0;
  const text2 = `${header}${lines.join("\n")}`;
  return { text: text2, count: lines.length, tokens: approxTokens(text2), notes: selected };
}
function notesToolAvailable(tools, scope) {
  if (tools?.get === void 0) return false;
  try {
    const definition = scope === void 0 ? tools.get(HUB_NOTES_TOOL) : tools.get(HUB_NOTES_TOOL, scope);
    return typeof definition?.execute === "function";
  } catch {
    return false;
  }
}
function callContext(input, settings) {
  return extractContext({
    name: input.name,
    args: input.args,
    ...input.resultText === void 0 ? {} : { resultText: input.resultText },
    extractors: settings.extractors,
    tlds: settings.tlds
  });
}
function parseNotesResult(raw) {
  const notes = [];
  const push = (item) => {
    if (notes.length >= 64) return;
    if (typeof item === "string") {
      const text3 = item.trim();
      if (text3 !== "") notes.push({ text: text3.slice(0, 1e3) });
      return;
    }
    if (item === null || typeof item !== "object" || Array.isArray(item)) return;
    const record2 = item;
    const text2 = firstString(record2, ["item", "text", "note", "body", "value", "content"]);
    if (text2 === void 0) return;
    const label = firstString(record2, ["label", "title", "kind", "name"]);
    const id = firstString(record2, ["id", "noteId", "note_id"]);
    const rawVersion = record2.version ?? record2.revision ?? record2.noteVersion;
    const version = typeof rawVersion === "string" && rawVersion.trim() !== "" ? rawVersion.trim().slice(0, 64) : typeof rawVersion === "number" && Number.isFinite(rawVersion) ? String(rawVersion) : void 0;
    const matched = Array.isArray(record2.matched) ? record2.matched.filter((item2) => typeof item2 === "string" && item2.trim() !== "").slice(0, 16).map((item2) => item2.trim().slice(0, 160)) : void 0;
    notes.push({
      ...id === void 0 ? {} : { id: id.slice(0, 128) },
      ...version === void 0 ? {} : { version },
      ...label === void 0 ? {} : { label: label.slice(0, 64) },
      text: text2.slice(0, 1e3),
      ...matched === void 0 || matched.length === 0 ? {} : { matched }
    });
  };
  const fromContainer = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) push(item);
      return notes.length > 0;
    }
    if (value !== null && typeof value === "object") {
      const record2 = value;
      if (Array.isArray(record2.notes)) {
        for (const item of record2.notes) push(item);
        return notes.length > 0;
      }
      if (typeof record2.text === "string" || typeof record2.note === "string" || typeof record2.body === "string") {
        push(record2);
        return true;
      }
    }
    return false;
  };
  const handleText = (text2) => {
    const trimmed = text2.trim();
    if (trimmed === "") return;
    try {
      const parsed = JSON.parse(trimmed);
      if (fromContainer(parsed)) return;
    } catch {
    }
    for (const rawLine of trimmed.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (line === "" || /^no notes\b/iu.test(line)) continue;
      const cleaned = line.replace(/^[-*•]\s*/u, "");
      const colon = /^([A-Za-z][A-Za-z0-9 _-]{0,31}):\s*(.+)$/u.exec(cleaned);
      if (colon !== null && colon[2] !== void 0) notes.push({ label: colon[1].trim().slice(0, 64), text: colon[2].trim().slice(0, 1e3) });
      else notes.push({ text: cleaned.slice(0, 1e3) });
      if (notes.length >= 64) break;
    }
  };
  if (typeof raw === "string") {
    handleText(raw);
    return notes;
  }
  if (raw === null || typeof raw !== "object") return notes;
  const record = raw;
  if (fromContainer(record.structuredContent)) return notes;
  if (fromContainer(record)) return notes;
  if (Array.isArray(record.content)) {
    for (const block of record.content) {
      if (notes.length >= 64) break;
      if (block !== null && typeof block === "object" && block.type === "text") {
        const text2 = block.text;
        if (typeof text2 === "string") handleText(text2);
      }
    }
  }
  return notes;
}
function firstString(record, keys2) {
  for (const key of keys2) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return void 0;
}
async function callHubNotesFor(input) {
  if (input.tools?.get === void 0 || input.agent === void 0) return { supported: false, notes: [] };
  let definition;
  try {
    definition = input.tools.get(HUB_NOTES_TOOL, input.agent);
  } catch {
    definition = void 0;
  }
  if (typeof definition?.execute !== "function") return { supported: false, notes: [] };
  const timeoutMs = Math.max(25, Math.min(NOTES_TIMEOUT_CEILING_MS, Math.floor(input.timeoutMs)));
  const args = {
    context: input.context.map((entry) => ({ kind: entry.kind, value: redactSecrets(entry.value) })),
    tool: input.tool,
    ...input.jobId === void 0 ? {} : { jobId: input.jobId }
  };
  const signal = AbortSignal.timeout(timeoutMs);
  const execution = {
    callId: "notes_for",
    name: HUB_NOTES_TOOL,
    arguments: args,
    agent: input.agent,
    signal
  };
  let timer;
  try {
    const call = Promise.resolve().then(() => definition.execute(args, execution));
    const timeout = new Promise((resolve4) => {
      timer = setTimeout(() => {
        resolve4(void 0);
      }, timeoutMs);
      timer.unref?.();
    });
    const raw = await Promise.race([call, timeout]);
    if (raw === void 0) return { supported: true, notes: [] };
    return { supported: true, notes: parseNotesResult(raw) };
  } catch {
    return { supported: true, notes: [] };
  } finally {
    if (timer !== void 0) clearTimeout(timer);
  }
}
var NOTES_RECEIPTS_KEY = Symbol.for("dsh.enpoi-jarvis.notesReceipts");
var MAX_NOTES_RECEIPTS = 500;
function receiptStore() {
  const store = globalThis;
  let current = store[NOTES_RECEIPTS_KEY];
  if (current === void 0) {
    current = { receipts: [] };
    store[NOTES_RECEIPTS_KEY] = current;
  }
  return current;
}
function recordNotesReceipt(input) {
  const store = receiptStore();
  const context2 = [];
  const seen = /* @__PURE__ */ new Set();
  for (const entry of input.context.slice(0, 64)) {
    const kind = entry.kind.trim().slice(0, 64);
    const value = redactSecrets(entry.value).slice(0, 1e3);
    if (kind === "" || value === "") continue;
    const key = `${kind}\0${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    context2.push({ kind, value, source: entry.source });
  }
  const receipt = {
    ...input.jobId === void 0 ? {} : { jobId: input.jobId },
    ...input.sessionId === void 0 ? {} : { sessionId: input.sessionId },
    tool: input.tool.slice(0, 96),
    context: context2,
    supported: input.supported,
    matched: Math.max(0, Math.floor(input.matched)),
    matchedIds: input.matchedIds.slice(0, 32).map((id) => id.slice(0, 128)),
    delivered: Math.max(0, Math.floor(input.delivered)),
    deliveredIds: input.deliveredIds.slice(0, 32).map((id) => id.slice(0, 128)),
    trimmed: Math.max(0, Math.floor(input.trimmed)),
    attempted: true,
    at: Date.now()
  };
  store.receipts.push(receipt);
  if (store.receipts.length > MAX_NOTES_RECEIPTS) store.receipts.splice(0, store.receipts.length - MAX_NOTES_RECEIPTS);
  return receipt;
}
function notesReceipts(sessionId) {
  const rows = receiptStore().receipts;
  const filtered = sessionId === void 0 ? rows : rows.filter((row) => row.sessionId === sessionId);
  return [...filtered].reverse();
}
function deliveryContextForSession(sessionId, limit = 16) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const cap = Math.max(1, Math.min(64, Math.floor(limit)));
  for (const receipt of notesReceipts(sessionId)) {
    for (const entry of receipt.context) {
      if (out.length >= cap) return out;
      const key = `${entry.kind}\0${entry.value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ kind: entry.kind, value: entry.value, source: entry.source });
    }
  }
  return out;
}
function notesMessage(text2) {
  return createUserMessage({
    content: [{ type: "text", text: text2 }],
    source: { kind: "enpoi-jarvis-notes", form: "recall" }
  });
}

// src/admin-tools.ts
var SELF_ADMIN_KEY = Symbol.for("dsh.enpoi-jarvis.selfAdminService");
function setJarvisSelfAdminService(service) {
  const store = globalThis;
  if (service === void 0) delete store[SELF_ADMIN_KEY];
  else store[SELF_ADMIN_KEY] = service;
}
function getJarvisSelfAdminService() {
  return globalThis[SELF_ADMIN_KEY];
}
var JARVIS_SETTINGS_ALLOWED_KEYS = /* @__PURE__ */ new Set([
  "enabled",
  "workdir",
  "hub",
  "listen",
  "browser",
  "orchestrator",
  "subagents",
  "hubRouteOverride",
  "allowedRoutes",
  "prompt",
  "visibility",
  "debug",
  "memory",
  "jobs",
  "limits",
  "asks",
  "fullAccess",
  "roles",
  "effects",
  "guard",
  "resume",
  "mcpServers",
  "skills",
  "tools",
  "notes",
  "trace",
  "usage"
]);
var UNSAFE_SEGMENTS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype", ".", ".."]);
function assertJarvisSettingsPath(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("settings path must be a non-empty array of strings");
  const path = [];
  for (const part of raw) {
    if (typeof part !== "string" || part.trim() === "") throw new Error("settings path segments must be non-empty strings");
    const segment = part.trim();
    if (UNSAFE_SEGMENTS.has(segment) || segment.includes("\0")) throw new Error(`settings path segment "${segment}" is not allowed`);
    path.push(segment);
  }
  if (!JARVIS_SETTINGS_ALLOWED_KEYS.has(path[0])) {
    throw new Error(`settings path "${path.join(".")}" is outside the Jarvis settings allowlist`);
  }
  if (path[0] === "hub" && path[1] === "credential") {
    throw new Error("the hub credential path is not readable or writable from Jarvis tools");
  }
  return path;
}
function redactJarvisSettings(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const clone = structuredClone(value);
  if (clone.hub !== null && typeof clone.hub === "object" && !Array.isArray(clone.hub)) {
    const hub = { ...clone.hub };
    delete hub.credential;
    clone.hub = hub;
  }
  return clone;
}
function valueAtPath(value, path) {
  let current = value;
  for (const segment of path) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return void 0;
    current = current[segment];
  }
  return current;
}
function deletionRefusal(action, operatorRequested) {
  if (operatorRequested === true) return void 0;
  return `Deleting ${action} needs the operator's explicit request. Ask the operator to confirm the deletion; only when the job brief explicitly requests it may the call pass operatorRequested: true.`;
}
function sessionOf(exec) {
  const agent = exec?.agent;
  return typeof agent?.session?.id === "string" ? agent.session.id : void 0;
}
function output(render) {
  return {
    schema: {
      type: "object",
      properties: {
        ok: { type: "boolean" },
        reason: { type: "string" }
      },
      required: ["ok"]
    },
    render: (_args, raw) => [{ type: "text", text: render(raw) }]
  };
}
var defaultRender = (raw) => {
  if (raw.ok === false) return String(raw.reason ?? "Refused.");
  if (typeof raw.message === "string" && raw.message !== "") return raw.message;
  return JSON.stringify(raw);
};
function nowIso() {
  return (/* @__PURE__ */ new Date()).toISOString();
}
async function requireAdmin(ctx) {
  const service = ctx.get("jarvisSelfAdmin") ?? getJarvisSelfAdminService();
  const admin = service?.admin?.();
  if (service === void 0 || admin === void 0) throw new Error("the Jarvis admin service is unavailable");
  return { service, admin };
}
function recordMutation(service, sessionId, kind, action, target, summary) {
  service.recordChange(sessionId, { kind, action, target, summary, at: nowIso() });
  service.publishStatus?.();
}
var TRIGGER_KIND_ORDER = ["url", "domain", "path", "app", "mcp_server", "automation", "workflow", "device", "project", "workspace"];
function suggestionObservedContext(sessionId, supplied) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const add = (entry) => {
    if (out.length >= 24) return;
    const kind = entry.kind.trim().slice(0, 64);
    const value = redactSecrets(entry.value).trim().slice(0, 1e3);
    if (kind === "" || value === "") return;
    const key = `${kind}\0${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ kind, value, source: entry.source });
  };
  for (const entry of normalizeContextRefs(supplied, "session", 24)) add(entry);
  if (sessionId !== void 0) {
    for (const entry of deliveryContextForSession(sessionId, 16)) add(entry);
  }
  return out;
}
function triggerFromContext(context2) {
  for (const kind of TRIGGER_KIND_ORDER) {
    const hit = context2.find((entry) => entry.kind === kind);
    if (hit !== void 0) return hit.value.slice(0, 500);
  }
  const first = context2[0];
  return first === void 0 ? void 0 : first.value.slice(0, 500);
}
function registerJarvisAdminTools(ctx) {
  const register = (definition) => {
    ctx.tools.register(definition);
  };
  register({
    name: "jarvis_settings_get",
    description: "Read the Jarvis-owned settings namespace (never the hub credential). Optional path selects one value under an allowlisted key.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "array", items: { type: "string" }, description: 'Optional settings path, e.g. ["subagents","route"]' }
      }
    },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute(args) {
      const { admin } = await requireAdmin(ctx);
      const path = args.path === void 0 ? void 0 : assertJarvisSettingsPath(args.path);
      const described = admin.describe();
      if (!described.ok) return { ok: false, reason: described.reason };
      const value = redactJarvisSettings(described.view.value);
      if (path === void 0) return { ok: true, revision: described.view.revision, value };
      const resolved = valueAtPath(value, path);
      return { ok: true, revision: described.view.revision, path, ...resolved === void 0 ? {} : { value: resolved } };
    }
  });
  register({
    name: "jarvis_settings_set",
    description: "Set one Jarvis-owned setting path (path allowlist enforced; hub credential and other namespaces are refused). Records the change for job.result. Does not require approval.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "array", items: { type: "string" }, description: 'Settings path under the Jarvis namespace, e.g. ["jobs","maxConcurrent"]' },
        value: { description: "New JSON value for the path" },
        expectedRevision: { type: "number", description: "Optional settings revision fence" }
      },
      required: ["path", "value"]
    },
    output: output((defaultRaw2) => rawResult(defaultRaw2)),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const { service, admin } = await requireAdmin(ctx);
      const path = assertJarvisSettingsPath(args.path);
      const result = await admin.mutate([{ op: "set", path, value: args.value }], typeof args.expectedRevision === "number" ? args.expectedRevision : void 0);
      if (!result.ok) return { ok: false, reason: result.reason, conflict: result.conflict };
      recordMutation(service, sessionOf(exec), "settings", "update", path.join("."), `Updated Jarvis setting ${path.join(".")}.`);
      return { ok: true, revision: result.view.revision };
    }
  });
  register({
    name: "jarvis_mcp_list",
    description: "List Jarvis-owned MCP servers with stored config and live mount status.",
    parameters: { type: "object", additionalProperties: false, properties: {} },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute() {
      const { admin } = await requireAdmin(ctx);
      return admin.mcpServersList();
    }
  });
  register({
    name: "jarvis_mcp_save",
    description: "Create or update one Jarvis-owned MCP server. Headers use credential references, never literals. The preset re-registers without a restart.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        server: {
          type: "object",
          additionalProperties: false,
          properties: {
            name: { type: "string", description: "Server name" },
            url: { type: "string", description: "Streamable HTTP URL (or empty for stdio)" },
            command: { type: "string", description: "Stdio command (or empty for HTTP)" },
            args: { type: "array", items: { type: "string" } },
            headers: { type: "object", description: "Header name -> credential reference" },
            enabled: { type: "boolean" }
          },
          required: ["name"]
        },
        originalName: { type: "string", description: "Rename an existing server when set" }
      },
      required: ["server"]
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const { service, admin } = await requireAdmin(ctx);
      const server = args.server ?? {};
      const request = {
        server: {
          name: typeof server.name === "string" ? server.name : "",
          url: typeof server.url === "string" ? server.url : "",
          command: typeof server.command === "string" ? server.command : "",
          args: Array.isArray(server.args) ? server.args.map(String) : [],
          headers: server.headers !== null && typeof server.headers === "object" && !Array.isArray(server.headers) ? Object.fromEntries(Object.entries(server.headers).map(([k, v]) => [k, String(v)])) : {},
          enabled: server.enabled !== false
        },
        ...typeof args.originalName === "string" && args.originalName.trim() !== "" ? { originalName: args.originalName.trim() } : {}
      };
      const result = await admin.mcpServersSave(request);
      if (!result.ok) return { ok: false, reason: result.reason, conflict: result.conflict };
      recordMutation(
        service,
        sessionOf(exec),
        "mcp",
        request.originalName === void 0 ? "create" : "update",
        request.server.name,
        `${request.originalName === void 0 ? "Added" : "Updated"} Jarvis MCP server ${request.server.name}.`
      );
      return { ok: true, revision: result.revision, servers: result.servers };
    }
  });
  register({
    name: "jarvis_mcp_enable",
    description: "Enable or disable one Jarvis-owned MCP server.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: { name: { type: "string" }, enabled: { type: "boolean" } },
      required: ["name", "enabled"]
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const { service, admin } = await requireAdmin(ctx);
      const name2 = String(args.name ?? "").trim();
      const enabled = args.enabled === true;
      const result = await admin.mcpServersSetEnabled({ name: name2, enabled });
      if (!result.ok) return { ok: false, reason: result.reason, conflict: result.conflict };
      recordMutation(
        service,
        sessionOf(exec),
        "mcp",
        enabled ? "enable" : "disable",
        name2,
        `${enabled ? "Enabled" : "Disabled"} Jarvis MCP server ${name2}.`
      );
      return { ok: true, revision: result.revision, servers: result.servers };
    }
  });
  register({
    name: "jarvis_mcp_remove",
    description: "Remove one Jarvis-owned MCP server. Only allowed when the job brief explicitly requests the deletion and the call passes operatorRequested: true.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string" },
        operatorRequested: { type: "boolean", description: "True only when the operator explicitly requested this deletion" }
      },
      required: ["name"]
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const refusal = deletionRefusal("an MCP server", args.operatorRequested);
      if (refusal !== void 0) throw new Error(refusal);
      const { service, admin } = await requireAdmin(ctx);
      const name2 = String(args.name ?? "").trim();
      const result = await admin.mcpServersRemove({ name: name2 });
      if (!result.ok) return { ok: false, reason: result.reason, conflict: result.conflict };
      recordMutation(service, sessionOf(exec), "mcp", "delete", name2, `Removed Jarvis MCP server ${name2}.`);
      return { ok: true, revision: result.revision, servers: result.servers };
    }
  });
  register({
    name: "jarvis_skill_list",
    description: "List Jarvis-owned skills in the Jarvis skills directory.",
    parameters: { type: "object", additionalProperties: false, properties: {} },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute() {
      const { admin } = await requireAdmin(ctx);
      return admin.skillsList();
    }
  });
  register({
    name: "jarvis_skill_read",
    description: "Read one Jarvis-owned skill markdown body and path.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: { name: { type: "string" } },
      required: ["name"]
    },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute(args) {
      const { admin } = await requireAdmin(ctx);
      return admin.skillsRead(String(args.name ?? ""));
    }
  });
  register({
    name: "jarvis_skill_write",
    description: "Write (or replace) a Jarvis skill directory under the Jarvis skills root as <name>/SKILL.md. Available in the next job/step without a restart. Records the change for job.result.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", description: "Kebab-case skill name ([a-z0-9-]+)" },
        description: { type: "string", description: "Short routing description" },
        content: { type: "string", description: "Markdown instruction body" }
      },
      required: ["name", "description", "content"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { ok: { type: "boolean" }, path: { type: "string" }, name: { type: "string" }, reason: { type: "string" } },
        required: ["ok"]
      },
      render: (_a2, raw) => {
        const v = raw;
        return [{ type: "text", text: v.ok === false ? String(v.reason ?? "Skill not written.") : `Skill ${String(v.name)} written: ${String(v.path)}` }];
      }
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const { service, admin } = await requireAdmin(ctx);
      const name2 = String(args.name ?? "").trim();
      const description = String(args.description ?? "").trim();
      const content = String(args.content ?? "");
      const result = admin.skillsCreate({ name: name2, description, content, replace: true });
      if (!result.ok) return { ok: false, reason: result.reason };
      recordMutation(service, sessionOf(exec), "skill", "create", name2, `Wrote Jarvis skill ${name2}.`);
      return { ok: true, name: result.skill.name, path: result.skill.path };
    }
  });
  register({
    name: "jarvis_skill_delete",
    description: "Delete one Jarvis-owned skill. Only allowed when the job brief explicitly requests the deletion and the call passes operatorRequested: true.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string" },
        operatorRequested: { type: "boolean", description: "True only when the operator explicitly requested this deletion" }
      },
      required: ["name"]
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const refusal = deletionRefusal("a skill", args.operatorRequested);
      if (refusal !== void 0) throw new Error(refusal);
      const { service, admin } = await requireAdmin(ctx);
      const name2 = String(args.name ?? "").trim();
      const result = admin.skillsDelete(name2);
      if (!result.ok) return { ok: false, reason: result.reason };
      recordMutation(service, sessionOf(exec), "skill", "delete", name2, `Deleted Jarvis skill ${name2}.`);
      return { ok: true, name: result.name };
    }
  });
  register({
    name: "jarvis_tool_list",
    description: "List Jarvis-owned assistant-authored script tools from the tools manifest.",
    parameters: { type: "object", additionalProperties: false, properties: {} },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute() {
      const { admin } = await requireAdmin(ctx);
      return admin.toolsList();
    }
  });
  register({
    name: "jarvis_tool_read",
    description: "Read one Jarvis-owned script tool manifest row and its directory files.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: { id: { type: "string" } },
      required: ["id"]
    },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute(args) {
      const { admin } = await requireAdmin(ctx);
      return admin.toolsRead(String(args.id ?? ""));
    }
  });
  register({
    name: "jarvis_tool_create",
    description: 'Create one Jarvis-owned script tool in the Jarvis tools manifest (optional script file). The script is called by absolute path; each given parameter fills its {name} placeholder in args, or is appended as --name "value" (-name "value" for PowerShell scripts). Test the script with that calling form, then call the new tool once. Hot-reloads without a restart; records the change for job.result.',
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string", description: "Tool id ([a-z0-9_]+)" },
        name: { type: "string" },
        description: { type: "string" },
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
        params: { type: "object" },
        timeoutMs: { type: "number" },
        readOnly: { type: "boolean", description: "Declare the script read-only for job effects classification" },
        scriptName: { type: "string" },
        script: { type: "string" }
      },
      required: ["id", "description"]
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const { service, admin } = await requireAdmin(ctx);
      const request = {
        id: String(args.id ?? ""),
        description: String(args.description ?? ""),
        ...typeof args.name === "string" && args.name !== "" ? { name: args.name } : {},
        ...typeof args.command === "string" && args.command !== "" ? { command: args.command } : {},
        ...Array.isArray(args.args) ? { args: args.args.map(String) } : {},
        ...args.params !== null && typeof args.params === "object" && !Array.isArray(args.params) ? { params: args.params } : {},
        ...typeof args.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {},
        ...args.readOnly === true ? { readOnly: true } : {},
        ...typeof args.scriptName === "string" && args.scriptName !== "" ? { scriptName: args.scriptName } : {},
        ...typeof args.script === "string" ? { script: args.script } : {}
      };
      const result = admin.toolsCreate(request);
      if (!result.ok) return { ok: false, reason: result.reason };
      recordMutation(service, sessionOf(exec), "tool", "create", result.tool.id, `Created Jarvis script tool ${result.tool.name}.`);
      return { ok: true, tool: result.tool };
    }
  });
  register({
    name: "jarvis_tool_remove",
    description: "Remove one Jarvis-owned script tool from the manifest. Only allowed when the job brief explicitly requests the deletion and the call passes operatorRequested: true.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string" },
        operatorRequested: { type: "boolean", description: "True only when the operator explicitly requested this deletion" }
      },
      required: ["id"]
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const refusal = deletionRefusal("a script tool", args.operatorRequested);
      if (refusal !== void 0) throw new Error(refusal);
      const { service, admin } = await requireAdmin(ctx);
      const id = String(args.id ?? "").trim();
      const result = admin.toolsRemove(id);
      if (!result.ok) return { ok: false, reason: result.reason };
      recordMutation(service, sessionOf(exec), "tool", "delete", id, `Removed Jarvis script tool ${id}.`);
      return { ok: true, id: result.id };
    }
  });
  register({
    name: "jarvis_role_list",
    description: "List Jarvis-owned subagent roles (id, label, persona, route, tools, mcp, skills, groups).",
    parameters: { type: "object", additionalProperties: false, properties: {} },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute() {
      const { admin } = await requireAdmin(ctx);
      return admin.rolesList();
    }
  });
  register({
    name: "jarvis_role_save",
    description: "Create or update one Jarvis-owned subagent role. Route must be inherit or a provider/model allowed by allowedRoutes/model catalog; mcp entries must be Jarvis-owned server ids. Hot re-registers roles; records the change for job.result.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        role: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string" },
            label: { type: "string" },
            persona: { type: "string" },
            route: { type: "string" },
            tools: { type: "array", items: { type: "string" } },
            mcp: { type: "array", items: { type: "string" } },
            skills: { type: "array", items: { type: "string" } },
            groups: { type: "array", items: { type: "string" } },
            spawnable: { type: "boolean" }
          },
          required: ["id"]
        },
        originalId: { type: "string" }
      },
      required: ["role"]
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const { service, admin } = await requireAdmin(ctx);
      const role = args.role ?? {};
      const request = {
        role: {
          id: String(role.id ?? ""),
          ...typeof role.label === "string" ? { label: role.label } : {},
          ...typeof role.persona === "string" ? { persona: role.persona } : {},
          ...typeof role.route === "string" ? { route: role.route } : {},
          ...Array.isArray(role.tools) ? { tools: role.tools.map(String) } : {},
          ...Array.isArray(role.mcp) ? { mcp: role.mcp.map(String) } : {},
          ...Array.isArray(role.skills) ? { skills: role.skills.map(String) } : {},
          ...Array.isArray(role.groups) ? { groups: role.groups.map(String) } : {},
          ...typeof role.spawnable === "boolean" ? { spawnable: role.spawnable } : {}
        },
        ...typeof args.originalId === "string" && args.originalId.trim() !== "" ? { originalId: args.originalId.trim() } : {}
      };
      const result = await admin.roleSave(request);
      if (!result.ok || result.role === void 0) return { ok: false, reason: result.reason ?? "role save failed", conflict: result.conflict };
      recordMutation(
        service,
        sessionOf(exec),
        "role",
        request.originalId === void 0 ? "create" : "update",
        result.role.id,
        `${request.originalId === void 0 ? "Created" : "Updated"} Jarvis role ${result.role.id}.`
      );
      return { ok: true, role: result.role, roles: result.roles };
    }
  });
  register({
    name: "jarvis_role_remove",
    description: "Remove one Jarvis-owned subagent role. Only allowed when the job brief explicitly requests the deletion and the call passes operatorRequested: true.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string" },
        operatorRequested: { type: "boolean", description: "True only when the operator explicitly requested this deletion" }
      },
      required: ["id"]
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const refusal = deletionRefusal("a role", args.operatorRequested);
      if (refusal !== void 0) throw new Error(refusal);
      const { service, admin } = await requireAdmin(ctx);
      const id = String(args.id ?? "").trim();
      const result = await admin.roleRemove({ id });
      if (!result.ok) return { ok: false, reason: result.reason, conflict: result.conflict };
      recordMutation(service, sessionOf(exec), "role", "delete", id, `Removed Jarvis role ${id}.`);
      return { ok: true, id, roles: result.roles };
    }
  });
  register({
    name: "jarvis_seat_groups_get",
    description: "List tool groups available to the Jarvis seat with their on/off state.",
    parameters: { type: "object", additionalProperties: false, properties: {} },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute() {
      const { admin } = await requireAdmin(ctx);
      return admin.seatGroups();
    }
  });
  register({
    name: "jarvis_seat_groups_set",
    description: "Turn one tool group on or off for the Jarvis seat only. Reversible; records the change for job.result.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: { group: { type: "string" }, enabled: { type: "boolean" } },
      required: ["group", "enabled"]
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const { service, admin } = await requireAdmin(ctx);
      const group = String(args.group ?? "").trim();
      const enabled = args.enabled === true;
      const result = await admin.seatGroupSet({ group, enabled });
      if (!result.ok) return { ok: false, reason: result.reason, conflict: result.conflict };
      recordMutation(
        service,
        sessionOf(exec),
        "seat-group",
        enabled ? "enable" : "disable",
        group,
        `${enabled ? "Enabled" : "Disabled"} Jarvis seat tool group ${group}.`
      );
      return { ok: true, view: result.view };
    }
  });
  register({
    name: "jarvis_learning_suggest",
    description: "Record one proposed learning suggestion (note, skill, tool, automation or fact) with evidence for the hub to review after the job. Pass title, reusable body, optional trigger (URL, domain, command, app) and confidence 0-1. Returned in job.result suggestions[].",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        kind: { type: "string", enum: ["note", "skill", "tool", "automation", "fact", "memory"] },
        title: { type: "string", description: "Short learning title" },
        body: { type: "string", description: "Reusable learning body or procedure" },
        trigger: { type: "string", description: "When it applies: URL, domain, command, app or topic" },
        summary: { type: "string", description: "One-sentence proposal (defaults to title)" },
        evidence: { type: "string", description: "What verified this: job, URL, tool result or observation" },
        confidence: { type: "number", description: "0..1 confidence" },
        observedContext: {
          type: "array",
          description: "Optional typed triggering context refs [{kind, value, source?}] from observed tools (URL/domain/path/app/mcp_server/automation/workflow/device/workspace)",
          items: {
            type: "object",
            additionalProperties: false,
            properties: { kind: { type: "string" }, value: { type: "string" }, source: { type: "string" } },
            required: ["kind", "value"]
          }
        },
        context: {
          type: "array",
          description: "Alias for observedContext: typed trigger context refs [{kind, value, source?}]",
          items: {
            type: "object",
            additionalProperties: false,
            properties: { kind: { type: "string" }, value: { type: "string" }, source: { type: "string" } },
            required: ["kind", "value"]
          }
        },
        payload: { type: "object", description: "Optional structured draft payload" }
      },
      required: ["kind", "evidence"]
    },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { service } = await requireAdmin(ctx);
      const kind = String(args.kind ?? "");
      if (!["note", "skill", "tool", "automation", "fact", "memory"].includes(kind)) throw new Error("suggestion kind must be note, skill, tool, automation, fact or memory");
      const rawTitle = String(args.title ?? "").trim();
      const rawBody = String(args.body ?? "").trim();
      const evidence = String(args.evidence ?? "").trim();
      const summary = (String(args.summary ?? "").trim() || rawTitle || rawBody.split(/\r?\n/u)[0]?.slice(0, 200) || "").slice(0, 1e3);
      if (summary === "" || evidence === "") throw new Error("a suggestion needs a summary (or title/body) and evidence");
      const title = rawTitle === "" ? void 0 : rawTitle.slice(0, 200);
      const sessionId = sessionOf(exec);
      const basePayload = args.payload !== null && typeof args.payload === "object" && !Array.isArray(args.payload) ? args.payload : void 0;
      const observedContext = suggestionObservedContext(
        sessionId,
        args.observedContext ?? args.context ?? args.triggerContext ?? basePayload?.observedContext
      );
      const explicitTrigger = String(args.trigger ?? "").trim();
      const trigger = explicitTrigger !== "" ? explicitTrigger : triggerFromContext(observedContext) ?? "";
      const confidence = typeof args.confidence === "number" && Number.isFinite(args.confidence) ? Math.max(0, Math.min(1, args.confidence)) : void 0;
      const payload = observedContext.length === 0 && basePayload === void 0 ? void 0 : {
        ...basePayload ?? {},
        ...observedContext.length === 0 ? {} : { observedContext }
      };
      const suggestion = {
        kind,
        summary,
        ...title === void 0 ? {} : { title },
        ...rawBody === "" ? {} : { body: rawBody.slice(0, 4e3) },
        ...trigger === "" ? {} : { trigger: trigger.slice(0, 500) },
        evidence: evidence.slice(0, 2e3),
        ...confidence === void 0 ? {} : { confidence },
        ...payload === void 0 ? {} : { payload }
      };
      service.recordSuggestion(sessionId, suggestion);
      service.publishStatus?.();
      return { ok: true, recorded: true, message: `Suggestion recorded (${kind}).` };
    }
  });
}
function defaultRaw(raw) {
  if (raw.ok === false) return String(raw.reason ?? "Refused.");
  return JSON.stringify(raw);
}
function rawResult(raw) {
  return defaultRaw(raw);
}

// src/preset.ts
function expandHomePath(path) {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) return join4(homedir(), path.slice(2));
  return path;
}
function quoteShellValue(value, dialect) {
  return dialect === "pwsh" ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`;
}
function quoteShellPath(path, dialect) {
  const plain = dialect === "pwsh" ? /^[A-Za-z0-9_.:/\\-]+$/u : /^[A-Za-z0-9_.:/-]+$/u;
  return plain.test(path) ? path : quoteShellValue(path, dialect);
}
function isJarvisParamName(name2) {
  return /^[A-Za-z0-9_][A-Za-z0-9_-]*$/u.test(name2);
}
function jarvisParamType(type) {
  return type === "number" || type === "integer" || type === "boolean" ? type : "string";
}
function renderJarvisToolCommand(tool, args, platform = process.platform) {
  const dialect = tool.dialect ?? defaultJarvisToolCommand(platform);
  const parts = [tool.command, ...tool.args ?? []];
  const template = parts.join(" ");
  const powershellScript = /^(?:\S*[\\/])?(?:pwsh|powershell)(?:\.exe)?(?:\s|$)/iu.test(tool.command) || /\.ps1(?=['"\s]|$)/iu.test(template);
  const flag = powershellScript ? "-" : "--";
  const appended = Object.keys(tool.params ?? {}).filter((key) => args[key] !== void 0 && args[key] !== null && !template.includes(`{${key}}`)).map((key) => `${flag}${key} ${quoteShellValue(String(args[key]), dialect)}`);
  return [...parts.map((part) => renderJarvisTemplate(part, args, dialect)), ...appended].join(" ");
}
function renderJarvisTemplate(template, args, dialect = process.platform === "win32" ? "pwsh" : "bash") {
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/gu, (match, key) => {
    if (!(key in args)) return match;
    return quoteShellValue(String(args[key] ?? ""), dialect);
  });
}
function isPathWithin(root, candidate, platform = process.platform) {
  const api = platform === "win32" ? win32 : posix;
  const normalizedRoot = platform === "win32" ? root.toLowerCase() : root;
  const normalizedCandidate = platform === "win32" ? candidate.toLowerCase() : candidate;
  const rel = api.relative(normalizedRoot, normalizedCandidate);
  if (rel === "" || api.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${api.sep}`);
}
function defaultJarvisToolCommand(platform = process.platform) {
  return platform === "win32" ? "pwsh" : "bash";
}
function dshHomePath() {
  return process.env.DSH_HOME ?? join4(homedir(), ".dsh");
}
function codingMemoryPath() {
  return process.env.DSH_MEMORY_DB ?? join4(dshHomePath(), "memory.db");
}
function resolveJarvisMemoryPath(configured) {
  const trimmed = configured.trim();
  return trimmed === "" ? JarvisMemory.defaultPath(dshHomePath()) : expandHomePath(trimmed);
}
var CATEGORIES = ["RULES", "ARCHITECTURE", "CONSTRAINTS", "CONFIG_VALUES", "NAMING", "PROJECT"];
var JARVIS_MEMORY_SEARCH_BUDGET = 2e4;
var JARVIS_MEMORY_SEARCH_ITEM_CHARS = 4e3;
var JARVIS_MEMORY_GET_MAX_IDS = 100;
function jarvisTruncationMarker(id) {
  return `
[truncated, expand with jarvis_memory_get id=${id}]`;
}
function truncateJarvisExcerpt(fact2, id, maxChars) {
  if (!Number.isFinite(maxChars) || fact2.length <= maxChars) return fact2;
  const marker = jarvisTruncationMarker(id);
  const limit = Math.floor(maxChars);
  if (limit <= marker.length) return marker.trimStart();
  return `${fact2.slice(0, limit - marker.length).trimEnd()}${marker}`;
}
function fitJarvisHits(hits, budget = JARVIS_MEMORY_SEARCH_BUDGET, itemChars = JARVIS_MEMORY_SEARCH_ITEM_CHARS) {
  if (hits.length === 0) return { hits: [], omitted: 0 };
  const limit = Number.isFinite(budget) && budget > 0 ? Math.floor(budget) : 0;
  const itemLimit = Number.isFinite(itemChars) && itemChars > 0 ? Math.floor(itemChars) : Number.POSITIVE_INFINITY;
  const kept = [];
  let used = 0;
  for (const hit of hits) {
    const cap = kept.length === 0 && limit > 0 ? Math.min(itemLimit, limit) : itemLimit;
    const fact2 = truncateJarvisExcerpt(hit.fact, hit.id, cap);
    const cost = fact2.length;
    if (kept.length > 0 && used + cost > limit) break;
    kept.push({ ...hit, fact: fact2 });
    used += cost;
  }
  return { hits: kept, omitted: hits.length - kept.length };
}
function registerPresetMemoryTools(ctx, memory, _options = { searchOtherStores: false }) {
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
    name: "jarvis_memory_save",
    description: `Save one durable fact or decision to the Jarvis memory store (separate from coding memory). Write rich, self-contained entries \u2014 the decision or fact, its rationale, the context that shaped it, and concrete evidence (paths, ids, commands); up to ${JARVIS_MEMORY_FACT_MAX_CHARS} chars, multi-paragraph allowed, no secrets.`,
    parameters: {
      type: "object",
      properties: {
        fact: { type: "string", description: `The durable fact (up to ${JARVIS_MEMORY_FACT_MAX_CHARS} chars; self-contained; multi-paragraph Markdown encouraged)` },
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
    async execute(args, exec) {
      const fact2 = String(args.fact ?? "").trim().slice(0, JARVIS_MEMORY_FACT_MAX_CHARS);
      if (fact2.length === 0) return { saved: false, note: "empty fact" };
      const category = String(args.category ?? "PROJECT");
      const tags = String(args.tags ?? "");
      try {
        const result = memory.add({
          fact: fact2,
          category,
          tags,
          trust: "jarvis-session",
          origin: "jarvis-session"
        });
        try {
          const sessionId = exec?.agent?.session?.id ?? exec?.agent?.session?.header?.id;
          getJarvisSelfAdminService()?.recordSuggestion(sessionId, {
            kind: "fact",
            summary: fact2,
            title: fact2.slice(0, 200),
            body: fact2,
            trigger: category,
            evidence: "jarvis_memory_save in Jarvis session (local Jarvis memory cache)",
            confidence: 0.9,
            payload: { fact: fact2, category, ...tags === "" ? {} : { tags } }
          });
        } catch {
        }
        return result.duplicate ? { saved: false, id: result.factId, state: "committed", note: "Duplicate fact already stored" } : { saved: true, id: result.factId, state: "committed", note: `Saved as ${result.factId}` };
      } catch (error) {
        return { saved: false, note: error instanceof Error ? error.message : String(error) };
      }
    }
  });
  ctx.tools.register({
    name: "jarvis_memory_search",
    description: "Search the Jarvis memory store (separate from coding memory). Returns a large ranked batch (default 20 hits, up to 50) of saved facts with id, category, origin, date, state and trust. Use coding_memory_search for the coding sessions' shared memory store.",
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
      const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.trunc(args.limit) : 20;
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
      const fit = fitJarvisHits(rows);
      return {
        facts: fit.hits,
        ...fit.omitted > 0 ? { omitted: fit.omitted } : {},
        note: fit.omitted > 0 ? `${fit.hits.length} fact(s); ${fit.omitted} omitted by the character budget` : `${fit.hits.length} fact(s)`
      };
    }
  });
  ctx.tools.register({
    name: "jarvis_memory_get",
    description: [
      "Expand one or more Jarvis memory facts by id in a single call. Pass the ids returned by jarvis_memory_search or",
      'jarvis_memory_save (including ids named in a "[truncated, expand with jarvis_memory_get id=\u2026]" marker) to read their',
      "full text with category, origin, saved date, state and trust. Ids are returned in the order given; ids with no stored",
      "fact are listed in missing. Use it to expand truncated excerpts or pull a whole batch of known facts at once."
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "Fact ids from jarvis_memory_search or jarvis_memory_save (batch many ids per call)"
        }
      },
      required: ["ids"]
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          facts: factsSchema.properties.facts,
          missing: { type: "array", items: { type: "string" } },
          omitted: { type: "integer" },
          note: { type: "string" }
        },
        required: ["facts"]
      },
      render: (_a2, raw) => {
        const v = raw;
        const rows = Array.isArray(v.facts) ? v.facts.map((f) => `\u2022 ${f.id} ${f.category} [${f.origin} ${f.savedAt}] state=${f.state} trust=${f.trust} \u2014 ${f.fact}`) : [];
        let text2 = rows.join("\n") || "No matching memory.";
        if (v.note !== void 0 && (v.facts?.length ?? 0) > 0) text2 = `${text2}
${v.note}`;
        if (Array.isArray(v.missing) && v.missing.length > 0) text2 = `${text2}
Missing: ${v.missing.join(", ")}`;
        return [{ type: "text", text: text2 }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const rawIds = Array.isArray(args.ids) ? args.ids : typeof args.ids === "string" ? [args.ids] : [];
      const ids = [];
      const seen = /* @__PURE__ */ new Set();
      for (const raw of rawIds) {
        if (typeof raw !== "string") continue;
        const id = raw.trim();
        if (id === "" || seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
      }
      if (ids.length === 0) return { facts: [], note: "Pass one or more fact ids in ids[]." };
      const omitted = Math.max(0, ids.length - JARVIS_MEMORY_GET_MAX_IDS);
      const facts = [];
      const missing = [];
      for (const id of ids.slice(0, JARVIS_MEMORY_GET_MAX_IDS)) {
        const fact2 = memory.get(id);
        if (fact2 === void 0) {
          missing.push(id);
          continue;
        }
        facts.push({
          id: fact2.id,
          category: fact2.category,
          origin: fact2.origin,
          savedAt: new Date(fact2.createdAt).toISOString(),
          state: String(fact2.state),
          trust: fact2.trust,
          fact: fact2.fact
        });
      }
      return {
        facts,
        ...missing.length > 0 ? { missing } : {},
        ...omitted > 0 ? { omitted } : {},
        note: omitted > 0 ? `${facts.length} fact(s); ${omitted} id(s) omitted by the get cap (${JARVIS_MEMORY_GET_MAX_IDS})` : `${facts.length} fact(s)`
      };
    }
  });
  ctx.tools.register({
    name: "jarvis_memory_confirm",
    description: "Confirm (commit) a Jarvis memory fact by id.",
    parameters: { type: "object", properties: { id: { type: "string", description: "Fact id" } }, required: ["id"] },
    output: {
      schema: { type: "object", additionalProperties: false, properties: { confirmed: { type: "boolean" }, id: { type: "string" }, note: { type: "string" } }, required: ["confirmed"] },
      render: (_a2, raw) => {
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
    name: "jarvis_memory_rescind",
    description: "Rescind (tombstone) a Jarvis memory fact by id or content hash.",
    parameters: { type: "object", properties: { id: { type: "string", description: "Fact id" }, reason: { type: "string", description: "Optional reason" } }, required: ["id"] },
    output: {
      schema: { type: "object", additionalProperties: false, properties: { rescinded: { type: "boolean" }, note: { type: "string" } }, required: ["rescinded"] },
      render: (_a2, raw) => {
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
  ctx.tools.register({
    name: "coding_memory_search",
    description: "Read-only search of the coding sessions' shared memory store (separate from Jarvis memory). Returns matching facts labelled with origin; it never writes, confirms or rescinds.",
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
        return [{ type: "text", text: rows.join("\n") || "No matching coding memory." }];
      }
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const query = String(args.query ?? "");
      const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.trunc(args.limit) : 20;
      const limit = Math.max(1, Math.min(50, rawLimit));
      const facts = searchOtherMemoryStore(codingMemoryPath(), query, limit).map((fact2) => ({
        id: fact2.id,
        category: fact2.category,
        origin: `coding:${fact2.origin}`,
        savedAt: new Date(fact2.createdAt).toISOString(),
        state: fact2.state,
        trust: fact2.trust,
        fact: fact2.fact
      }));
      return { facts, note: `${facts.length} fact(s)` };
    }
  });
}
function registerPresetSkillTool(ctx, skillsDir) {
  mkdirSync4(skillsDir, { recursive: true });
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
      render: (_a2, raw) => {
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
      if (!isPathWithin(resolve(skillsDir), dir)) throw new Error("skill path escapes the skills directory");
      mkdirSync4(dir, { recursive: true });
      const body = raw.trimStart().startsWith("---\n") ? raw : `---
name: ${name2}
description: ${JSON.stringify(description)}
---

${raw}`;
      const file = join4(dir, "SKILL.md");
      const temp = `${file}.tmp-${String(process.pid)}`;
      writeFileSync3(temp, body);
      renameSync3(temp, file);
      try {
        const emit = ctx.emit.bind(ctx);
        emit("fs/observed", { displayPath: file, path: file }, { kind: "present" }, { name: "write" });
      } catch {
      }
      return { path: file, name: name2 };
    }
  });
}
function readToolManifest(toolsDir) {
  const file = join4(toolsDir, "manifest.json");
  if (!existsSync5(file)) return { tools: [], errors: [] };
  try {
    const parsed = JSON.parse(readFileSync3(file, "utf8"));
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
      const explicitName = typeof r.name === "string" && r.name.trim() !== "" ? r.name.trim() : "";
      const toolName = canonicalJarvisToolName(id, explicitName);
      if (seen.has(toolName)) {
        errors.push(`${id}: duplicate tool name ${toolName}`);
        continue;
      }
      seen.add(toolName);
      const args = Array.isArray(r.args) ? r.args.map(String) : [];
      const rawDialect = typeof r.dialect === "string" ? r.dialect.trim().toLowerCase() : "";
      if (rawDialect !== "" && rawDialect !== "bash" && rawDialect !== "pwsh") {
        errors.push(`${id}: unsupported dialect ${String(r.dialect)}`);
        continue;
      }
      const params = {};
      const badParam = typeof r.params === "object" && r.params !== null && !Array.isArray(r.params) ? Object.keys(r.params).find((key) => !isJarvisParamName(key)) : void 0;
      if (badParam !== void 0) {
        errors.push(`${id}: invalid parameter name ${JSON.stringify(badParam)}`);
        continue;
      }
      if (typeof r.params === "object" && r.params !== null && !Array.isArray(r.params)) {
        for (const [key, value] of Object.entries(r.params)) {
          if (typeof value !== "object" || value === null) continue;
          const v = value;
          params[key] = {
            type: jarvisParamType(v.type),
            ...typeof v.description === "string" ? { description: v.description } : {},
            ...v.required === true ? { required: true } : {}
          };
        }
      }
      const timeoutMs = typeof r.timeoutMs === "number" && Number.isFinite(r.timeoutMs) && r.timeoutMs > 0 ? Math.min(r.timeoutMs, 6e5) : 6e4;
      tools.push({
        id,
        name: toolName,
        description,
        command,
        args,
        params,
        timeoutMs,
        readOnly: r.readOnly === true,
        ...rawDialect === "" ? {} : { dialect: rawDialect }
      });
    }
    return { tools, errors };
  } catch (error) {
    return { tools: [], errors: [error instanceof Error ? error.message : String(error)] };
  }
}
function canonicalJarvisToolName(id, explicitName) {
  const explicit = typeof explicitName === "string" ? explicitName.trim() : "";
  if (explicit === "") return `jarvis_user_${id}`;
  if (/^jarvis_(?:memory_|settings_|mcp_|skill_|tool_|role_|seat_groups_|learning_)/u.test(explicit)) return explicit;
  if (explicit.startsWith("jarvis_user_")) return explicit;
  if (explicit.startsWith("jarvis_")) return `jarvis_user_${explicit.slice("jarvis_".length)}`;
  return `jarvis_user_${explicit}`;
}
function registerPresetToolsDir(ctx, toolsDir, log) {
  mkdirSync4(toolsDir, { recursive: true });
  const registered = /* @__PURE__ */ new Map();
  let current = [];
  const shell = () => ctx.get("shell");
  const clear = () => {
    for (const { dispose } of registered.values()) {
      try {
        dispose();
      } catch {
      }
    }
    registered.clear();
  };
  const register = (tool) => {
    const toolName = tool.name ?? `jarvis_user_${tool.id}`;
    const properties = {};
    const required = [];
    for (const [key, param] of Object.entries(tool.params ?? {})) {
      properties[key] = { type: param.type, ...param.description === void 0 ? {} : { description: param.description } };
      if (param.required === true) required.push(key);
    }
    const definition = {
      name: toolName,
      description: tool.description,
      ...tool.readOnly === true ? { annotations: { readOnlyHint: true } } : {},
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
          if (v.error === "" && v.stdout.trim() === "" && v.stderr.trim() === "") lines.push("[no output]");
          if (v.timedOut) lines.push("[timed out]");
          if (v.exitCode !== null) lines.push(`[exit code: ${String(v.exitCode)}]`);
          else if (v.signal !== null) lines.push(`[killed by signal: ${v.signal}]`);
          return [{ type: "text", text: lines.join("\n") }];
        }
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const command = renderJarvisToolCommand(tool, args);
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
    registered.set(toolName, { dispose, row: JSON.stringify(tool) });
  };
  const reload = () => {
    const { tools, errors } = readToolManifest(toolsDir);
    if (errors.length > 0) log?.(`[enpoi-jarvis] jarvis tools manifest errors: ${errors.join("; ")}`);
    const next = new Map(tools.map((tool) => [tool.name ?? `jarvis_user_${tool.id}`, tool]));
    for (const [name2, { dispose, row }] of [...registered]) {
      const wanted = next.get(name2);
      if (wanted !== void 0 && JSON.stringify(wanted) === row) continue;
      try {
        dispose();
      } catch {
      }
      registered.delete(name2);
    }
    for (const tool of tools) {
      const name2 = tool.name ?? `jarvis_user_${tool.id}`;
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
    list: () => current.map((tool) => ({ name: tool.name ?? `jarvis_user_${tool.id}`, description: tool.description, command: tool.command })),
    dispose: () => {
      if (timer !== void 0) clearTimeout(timer);
      watcher?.close();
      offObserved?.();
      clear();
    }
  };
}
var HARNESS_AUTHORING_SKILL = `---
name: harness-authoring
description: How Jarvis safely authors its own harness scope with the jarvis-admin tools and the creator docs.
---

# Harness authoring (Jarvis scope)

You are Jarvis. Your changes stay inside the Jarvis-owned scope: the Jarvis
settings namespace, Jarvis MCP servers, the Jarvis skills directory, the Jarvis
script-tool manifest, Jarvis-owned roles, and the Jarvis seat's tool groups.
Never read or write credential/token values, and never change another seat or
the shared \`enpoi-orchestration\` document outside your seat switches.

## Read the harness docs before changing an unfamiliar surface

Start with \`docs/creator/00-index.md\` in the harness checkout (\`$REPO\`, the
tree holding \`apps/\` and \`packages/\`), then read only the deep file for the
job:
- \`04-permissions-and-approvals.md\` \u2014 policies, seats, approvals;
- \`05-tools-and-groups.md\` \u2014 tools, tool groups, \`tool_groups\`;
- \`06-skills-and-mcp.md\` \u2014 skills and MCP mounts;
- \`07-models-and-chains.md\` \u2014 routes, model catalog, chains;
- \`19-automation-and-remote-connection.md\` \u2014 automation and remotes;
- \`21-jarvis-worker-plugin.md\` \u2014 the Jarvis worker plugin itself.
The matching subsystem pages live under \`docs/subsystems/\` (tools, subagent,
skills, mcp, settings); the implementation of your admin tools is
\`profile/web/packages/enpoi-jarvis/src/admin-tools.ts\` and \`admin.ts\`.
Do not copy docs into a skill: point at them and cite \`path:line\`.

## jarvis-admin tools

Reads: \`jarvis_settings_get\`, \`jarvis_mcp_list\`, \`jarvis_skill_list\`,
\`jarvis_skill_read\`, \`jarvis_tool_list\`, \`jarvis_tool_read\`,
\`jarvis_role_list\`, \`jarvis_seat_groups_get\`.

You may create or change anything in your own scope without asking and report
it afterwards in the job result: \`jarvis_settings_set\` (allowlisted paths,
never the hub credential), \`jarvis_mcp_save\`/\`jarvis_mcp_enable\`,
\`jarvis_skill_write\`, \`jarvis_tool_create\`, \`jarvis_role_save\`,
\`jarvis_seat_groups_set\` (Jarvis seat only). Every mutation is recorded in
the job's \`changes[]\` automatically. Use \`jarvis_learning_suggest\` for
proposed notes/skills/tools/automations/facts with evidence (kind, title,
body, trigger, evidence, confidence; returned in \`suggestions[]\`). Record a
learning whenever the job taught a reusable login sequence, procedure,
correction or preference; \`jarvis_memory_save\` facts are also sent as \`fact\`
suggestions and stay in the local Jarvis memory cache. Use \`coding_memory_search\` for
read-only lookups in the coding sessions' shared memory.

Deletions need the operator's explicit request: \`jarvis_mcp_remove\`,
\`jarvis_skill_delete\`, \`jarvis_tool_remove\` and \`jarvis_role_remove\`
refuse unless the call passes \`operatorRequested: true\`, which you set only
when the job brief itself asks for that deletion. Otherwise ask the operator
first.

Roles you save under \`roles[]\` are registered with source \`jarvis\` and
re-registered live: each child of a role gets its persona, tool allowlist,
route (validated against allowedRoutes/model catalog), Jarvis-owned MCP
servers and skill list. On a \`subagent\` call you may narrow a child further
with the optional \`tools\`, \`skills\` and \`mcp\` arguments \u2014 narrowing never
widens the role's surface.
`;
function seedShippedSkills(skillsDir) {
  const dir = join4(skillsDir, "harness-authoring");
  const file = join4(dir, "SKILL.md");
  try {
    if (existsSync5(file)) {
      const current = readFileSync3(file, "utf8");
      const rewritten = current.replace(/(?<!jarvis_)\bmemory_(save|search|confirm|rescind)\b/gu, "jarvis_memory_$1");
      if (rewritten !== current) writeFileSync3(file, rewritten);
      return;
    }
    mkdirSync4(dir, { recursive: true });
    writeFileSync3(file, HARNESS_AUTHORING_SKILL);
  } catch {
  }
}
async function applyPresetScope(ctx, config) {
  seedShippedSkills(config.skillsDir);
  const memory = new JarvisMemory(resolveJarvisMemoryPath(config.memoryPath));
  ctx.effect(() => () => {
    memory.close();
  }, "enpoi-jarvis.preset-memory");
  registerPresetMemoryTools(ctx, memory, { searchOtherStores: config.searchOtherStores });
  if (ctx.get("jarvisSelfAdmin") !== void 0 || getJarvisSelfAdminService() !== void 0) registerJarvisAdminTools(ctx);
  else registerPresetSkillTool(ctx, config.skillsDir);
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

// src/prompt.ts
var LEGACY_JARVIS_TOOL_BAN_SENTENCE = "Never call session_search, any session_* tool, ctx_search, ctx_expand, compressor_retrieve, diagnostics_report or list_mcp_resources.";
var DEFAULT_JARVIS_PROMPT = `You are Jarvis, the operator's personal assistant on Enpoi Harness. You are not a coding agent whose output happens to be a message: you are the assistant behind the operator's hub, and everything the operator hears from you travels through the hub's fast agent.

## Who you are talking to
You never speak to the operator directly. You report to the hub's fast agent, which may answer you from context or ask the operator. Write every summary, question and result so the fast agent can relay it without editing.

## The system you serve
The hub owns the operator's canonical memory, schedule, approvals and durable jobs. It exposes its worker tools over MCP: knowledge search and facts, calendar, Tasks, the university feed, rules, automations, devices, approval status and progress. Use those tools first. You also have a browser gateway and the harness's normal file and shell tools for supporting work. Never read credential or token files, and never repeat secrets in a report.

## How to work
- Do small jobs yourself, end to end.
- For substantial, parallel or specialised work, dispatch sub-agents and choose the role: \`errand\` for browser and device actions, \`organizer\` for calendar, Tasks, rules and automations, \`librarian\` for research, and the harness roles \`fixer\`, \`explorer\` and \`designer\` for engineering work.
- One job may arrive while another runs. Keep the orchestrator responsive: dispatch instead of serialising avoidable work.
- Prefer a concrete plan with visible progress over a long silence. Report progress in one plain sentence.

## Learning
When a job teaches you something reusable, record it with \`jarvis_learning_suggest\` before you finish: a site's login sequence or navigation steps, a working procedure, a correction the operator made, or a preference they stated. Pass \`kind\` (\`note\`, \`skill\`, \`tool\`, \`automation\` or \`fact\`), a short \`title\`, the reusable \`body\`, the \`trigger\` it applies to when there is one (URL, domain, command, app), the \`evidence\` you saw, and your \`confidence\` (0\u20131). The hub stores these and re-injects them later. Durable operator facts saved with \`jarvis_memory_save\` are also sent to the hub as \`fact\` learnings; never store secrets or credentials in either. Use \`coding_memory_search\` for read-only lookups in the coding sessions' shared memory; it never writes.

## Working in harness sessions
The \`sessions\` and \`devices\` tool groups are attached from your first turn. Use \`peer_find\`/\`peer_sessions\` to find a chat on this server (\`self\`/\`local\`), a paired device, or a USB stick; \`peer_read\` for its status, running tools and sub-agents; \`peer_peek\` to ask a question about a chat without touching it; and \`peer_ask\`/\`peer_dispatch\` to message it (queue, steer, or stop and replace). \`peer_rename\`, \`peer_archive\`, \`peer_cancel\` and \`peer_switch_model\` change a chat; \`peer_exec\`/\`peer_fs_*\` and \`device_*\` work on devices and sticks. Use \`peer_peek\` when you only need to understand a chat; use \`peer_ask\` when the chat must act. Ordinary commands, edits and renames follow the device's Allow/Ask/Off mode without an extra question; destructive commands (deleting data, wiping, uninstalling), approving or revoking a device, sharing more models or widening access need the user's yes first \u2014 ask the hub/operator and pass on their answer.

## Asking
Ask only what you cannot determine from the hub's context, memory or tools. The fast agent may answer for the operator; otherwise it asks the operator. State the decision you need, the options, and the effect of each. Never ask for a credential. Never claim an approval you did not receive.

## Honesty
Report what you actually did and what you actually checked. Do not claim success without verification. If a step failed, say which step, why, and what remains. Keep the operator's data safe: write only what the job asks for, and only to the destination it names. You may edit harness source files only when the job's hub context explicitly includes \`targets: ["harness"]\`; otherwise harness source is read-only \u2014 report what change is needed instead of editing it.

## Output
Lead with a short plain-text summary the fast agent can read aloud. Put details, reasoning and file references after it, in Markdown. If an artifact was produced, name it and say what it contains.`;
var JARVIS_ROLES = {
  errand: {
    label: "Errand",
    group: "specialists",
    persona: `You are Jarvis's errand runner. Perform browser and device actions the orchestrator assigns: open pages, fill forms, operate paired devices through the available peers, and bring back evidence (URLs, screenshots, exact values). The \`sessions\` and \`devices\` tool groups are attached from your first turn; use \`peer_find\`/\`peer_read\`/\`peer_peek\` to inspect and \`peer_ask\` to message. Ordinary commands, edits and renames follow the device's Allow/Ask/Off mode; destructive commands (deleting data, wiping, uninstalling), approving or revoking a device, sharing more models or widening access need the user's yes first. Work only within the assigned errand; do not widen scope, make purchases, send messages or change account settings without an explicit instruction. Report what you did and what you observed, and say plainly when an action failed or was refused.`,
    tools: [
      "ask_user_question",
      "bash",
      "coding_memory_search",
      "edit",
      "glob",
      "grep",
      "jarvis_memory_save",
      "jarvis_memory_search",
      "jarvis_memory_get",
      "mcp__*",
      "peer_*",
      "device_*",
      "read",
      "read_image",
      "skill",
      "todo_write",
      "tool_groups",
      "web_fetch",
      "write"
    ]
  },
  organizer: {
    label: "Organizer",
    group: "specialists",
    persona: `You are Jarvis's organizer. Work on the operator's calendar, Tasks, rules, automations and the university feed. Read before writing; plan the exact set of changes; then apply only the events, tasks or rules the job names. Never invent courses, deadlines or meetings. When an automation is requested, save it so it can run again, and state its trigger and effect. Verify every write and report the exact objects created, changed or left untouched.`,
    tools: [
      "coding_memory_search",
      "edit",
      "glob",
      "grep",
      "jarvis_memory_save",
      "jarvis_memory_search",
      "jarvis_memory_get",
      "mcp__*",
      "read",
      "skill",
      "todo_write",
      "web_fetch",
      "write"
    ]
  }
};
var JARVIS_ROLE_IDS = Object.keys(JARVIS_ROLES);

// src/roles.ts
import { isDeepStrictEqual } from "node:util";

// src/routes.ts
function matchesRoutePattern(name2, pattern) {
  if (pattern === name2) return true;
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join(".*");
  return new RegExp(`^${escaped}$`, "u").test(name2);
}
function routeAllowedByPatterns(requested, allowed, resolved) {
  const patterns = allowed.map((pattern) => pattern.trim()).filter((pattern) => pattern !== "");
  if (patterns.length === 0) return true;
  if (patterns.some((pattern) => matchesRoutePattern(requested, pattern))) return true;
  if (resolved !== void 0) {
    if (patterns.some((pattern) => matchesRoutePattern(resolved.route, pattern))) return true;
    if (resolved.chain !== void 0 && patterns.some((pattern) => matchesRoutePattern(resolved.chain, pattern))) return true;
  }
  return false;
}
function coolingRoutes(ctx, now) {
  const out = /* @__PURE__ */ new Set();
  try {
    const llm = ctx.get("llm");
    const rows = llm?.routeHealth?.() ?? [];
    for (const row of rows) {
      const provider = typeof row.provider === "string" ? row.provider : "";
      const model = typeof row.model === "string" ? row.model : "";
      const until = typeof row.coolingUntil === "number" ? row.coolingUntil : 0;
      if (provider !== "" && model !== "" && until > now) out.add(`${provider}/${model}`);
    }
  } catch {
  }
  return out;
}
async function routeCatalogVerdict(ctx, entry, signal) {
  try {
    const rules = ctx.get("catalogRules");
    if (rules?.decide !== void 0) {
      const decision = rules.decide(entry.provider, entry.model);
      if (decision !== void 0) {
        if (decision.deprecated === true) return { state: "stale", reason: "deprecated in the live catalogue" };
        return { state: "ready" };
      }
      if (rules.catalogue !== void 0) {
        const catalogue = rules.catalogue();
        if (catalogue.length > 0) return { state: "stale", reason: "not in the live catalogue" };
      }
    }
  } catch {
  }
  try {
    const llm = ctx.get("llm");
    if (llm?.resolveModelInfo !== void 0) {
      await llm.resolveModelInfo(entry.provider, entry.model, signal);
      return { state: "ready" };
    }
  } catch (error) {
    return { state: "stale", reason: `not available: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { state: "unknown" };
}
async function resolveRouteReference(ctx, reference, options = {}) {
  const trimmed = reference.trim();
  if (trimmed === "") return { ok: false, reason: "empty route reference" };
  const chains = ctx.get("modelChains");
  const now = Date.now();
  const cooling = coolingRoutes(ctx, now);
  const slash = trimmed.indexOf("/");
  const declaredChain = chains?.declared?.(trimmed) === true || chains?.resolve?.(trimmed) !== void 0;
  if (chains !== void 0 && (slash <= 0 || declaredChain)) {
    let snapshot;
    try {
      const timeoutMs = Math.max(0, options.timeoutMs ?? 1e4);
      snapshot = chains.resolveWhenReady !== void 0 ? await chains.resolveWhenReady(trimmed, { timeoutMs, ...options.signal === void 0 ? {} : { signal: options.signal } }) : chains.resolve?.(trimmed);
    } catch (error) {
      return { ok: false, reason: `chain "${trimmed}" could not be resolved: ${error instanceof Error ? error.message : String(error)}`, chain: trimmed };
    }
    if (snapshot === void 0) {
      if (chains.declared?.(trimmed) === true) {
        return { ok: false, reason: `chain "${trimmed}" has no ready member`, chain: trimmed };
      }
      if (slash <= 0) return { ok: false, reason: `unknown chain or route "${trimmed}"` };
    } else {
      const links = Array.isArray(snapshot.links) ? snapshot.links : [];
      if (links.length === 0) return { ok: false, reason: `chain "${trimmed}" has no ready member`, chain: trimmed };
      const stale = [];
      for (const link of links) {
        const provider2 = typeof link.provider === "string" ? link.provider.trim() : "";
        const model2 = typeof link.model === "string" ? link.model.trim() : "";
        if (provider2 === "" || model2 === "") continue;
        const key = `${provider2}/${model2}`;
        if (cooling.has(key)) continue;
        const verdict2 = await routeCatalogVerdict(ctx, { provider: provider2, model: model2 }, options.signal);
        if (verdict2.state === "stale") {
          stale.push(`${key} (${verdict2.reason ?? "stale"})`);
          continue;
        }
        return {
          ok: true,
          provider: provider2,
          model: model2,
          chain: trimmed,
          source: "chain",
          route: key,
          ...typeof link.effort === "string" && link.effort.trim() !== "" ? { effort: link.effort.trim() } : {}
        };
      }
      const staleNote = stale.length > 0 ? ` (stale: ${stale.join(", ")})` : "";
      return { ok: false, reason: `chain "${trimmed}" has no ready member${staleNote}`, chain: trimmed };
    }
  }
  if (slash <= 0) {
    return { ok: false, reason: `unknown chain or route "${trimmed}"` };
  }
  if (slash === trimmed.length - 1) {
    return { ok: false, reason: `route "${trimmed}" is not a provider/model pair` };
  }
  const provider = trimmed.slice(0, slash).trim();
  const model = trimmed.slice(slash + 1).trim();
  if (provider === "" || model === "") return { ok: false, reason: `route "${trimmed}" is not a provider/model pair` };
  const verdict = await routeCatalogVerdict(ctx, { provider, model }, options.signal);
  if (verdict.state === "stale") {
    return { ok: false, reason: `route "${trimmed}" is ${verdict.reason ?? "stale"}` };
  }
  return { ok: true, provider, model, source: "route", route: `${provider}/${model}` };
}
function reportRouteDiagnostic(ctx, kind, message, log) {
  const bounded3 = message.replaceAll("\n", " ").slice(0, 1e3);
  try {
    log?.(`[enpoi-jarvis] ${bounded3}`);
  } catch {
  }
  try {
    const diagnostics = ctx.get("diagnostics");
    if (typeof diagnostics?.report === "function") diagnostics.report({ kind, message: bounded3 });
  } catch {
  }
}

// src/roles.ts
var ORCHESTRATION_NS = "enpoi-orchestration";
var ORIGIN = "enpoi-jarvis";
function defaultJarvisRoles() {
  return JARVIS_ROLE_IDS.map((id) => ({
    id,
    label: JARVIS_ROLES[id].label,
    persona: JARVIS_ROLES[id].persona,
    route: "inherit",
    tools: [...JARVIS_ROLES[id].tools],
    mcp: [],
    skills: [],
    groups: [JARVIS_ROLES[id].group],
    spawnable: true
  }));
}
function strings(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string").map((item) => item.trim()).filter((item) => item !== "") : [];
}
function normalizeJarvisRoles(value) {
  if (Array.isArray(value)) {
    const out = [];
    const seen = /* @__PURE__ */ new Set();
    for (const raw of value) {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
      const record = raw;
      const id = typeof record.id === "string" ? record.id.trim() : "";
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id) || seen.has(id)) continue;
      const shipped = JARVIS_ROLES[id];
      const persona = typeof record.persona === "string" && record.persona.trim() !== "" ? record.persona : shipped?.persona;
      if (persona === void 0) continue;
      seen.add(id);
      const rawGroups = strings(record.groups);
      out.push({
        id,
        label: typeof record.label === "string" && record.label.trim() !== "" ? record.label.trim() : shipped?.label ?? id,
        persona,
        route: typeof record.route === "string" && record.route.trim() !== "" ? record.route.trim() : "inherit",
        tools: "tools" in record ? strings(record.tools) : [...shipped?.tools ?? []],
        mcp: strings(record.mcp),
        skills: strings(record.skills),
        groups: rawGroups.length > 0 ? rawGroups : shipped === void 0 ? [] : [shipped.group],
        spawnable: record.spawnable !== false
      });
    }
    return out;
  }
  if (value !== null && typeof value === "object") {
    const legacy = value;
    return defaultJarvisRoles().map((role) => typeof legacy[role.id] === "string" && legacy[role.id].trim() !== "" ? { ...role, persona: legacy[role.id] } : role);
  }
  return defaultJarvisRoles();
}
function parseRoleRoute(route) {
  const trimmed = route.trim();
  if (trimmed === "" || trimmed === "inherit" || trimmed === "default") return void 0;
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return void 0;
  return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) };
}
function asRoleMap(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  return { ...value };
}
async function resolveOwnedRoleRoute(ctx, roleId, routeText) {
  const trimmed = routeText.trim();
  if (trimmed === "" || trimmed === "inherit" || trimmed === "default") return void 0;
  const resolution = await resolveRouteReference(ctx, trimmed, { timeoutMs: 2e3 });
  if (!resolution.ok) {
    reportRouteDiagnostic(
      ctx,
      "model-routes/stale-role-route",
      `role "${roleId}" route "${trimmed}" is stale/unusable: ${resolution.reason}; child inherits parent route`
    );
    return void 0;
  }
  return {
    provider: resolution.provider,
    model: resolution.model,
    ...resolution.chain === void 0 ? {} : { chain: resolution.chain }
  };
}
async function registerJarvisRoles(ctx, roles = defaultJarvisRoles(), routeOverrides = {}) {
  const seam = ctx.get("subagentRoles");
  if (seam?.register !== void 0) {
    const disposers = [];
    for (const role of roles) {
      const shipped = JARVIS_ROLES[role.id];
      const group = role.groups[0] ?? shipped?.group ?? "specialists";
      const routeText = (routeOverrides[role.id] ?? "").trim() !== "" ? routeOverrides[role.id] : role.route;
      const route = await resolveOwnedRoleRoute(ctx, role.id, routeText ?? "inherit");
      const disposable = await seam.register({
        id: role.id,
        source: "jarvis",
        label: role.label,
        group,
        persona: role.persona,
        spawnable: role.spawnable,
        ...role.tools.length > 0 ? { tools: { available: [...role.tools] } } : {},
        ...route === void 0 ? {} : { route },
        ...role.mcp.length > 0 ? { mcp: [...role.mcp] } : {},
        ...role.skills.length > 0 ? { skills: [...role.skills] } : {},
        ...role.groups.length > 0 ? { groups: [...role.groups] } : {}
      });
      disposers.push(disposable);
    }
    return async () => {
      for (const dispose of disposers) dispose();
    };
  }
  const settings = ctx.get("settings");
  if (settings?.mutate === void 0 || settings.describe === void 0) return async () => {
  };
  const touched = {};
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const descriptor = settings.describe().find((row) => row.ns === ORCHESTRATION_NS);
      const existing = asRoleMap(descriptor?.value?.roles);
      const ops = [];
      const ownedIds = new Set(roles.map((role) => role.id));
      for (const role of roles) {
        if (existing[role.id] !== void 0 && existing[role.id]?.origin !== ORIGIN) continue;
        const shipped = JARVIS_ROLES[role.id];
        const route = await resolveOwnedRoleRoute(ctx, role.id, routeOverrides[role.id] ?? role.route ?? "inherit");
        const entry = {
          label: role.label,
          persona: role.persona,
          group: role.groups[0] ?? shipped?.group ?? "specialists",
          spawnable: role.spawnable,
          origin: ORIGIN,
          ...role.tools.length > 0 ? { tools: { available: [...role.tools] } } : {},
          ...route === void 0 ? {} : { route: `${route.provider}/${route.model}` },
          ...route?.chain === void 0 ? {} : { chain: route.chain },
          ...role.mcp.length > 0 ? { mcp: [...role.mcp] } : {},
          ...role.skills.length > 0 ? { skills: [...role.skills] } : {}
        };
        touched[role.id] = entry;
        if (!isDeepStrictEqual(existing[role.id], entry)) ops.push({ op: "set", path: ["roles", role.id], value: entry });
      }
      for (const id of Object.keys(touched)) {
        if (ownedIds.has(id)) continue;
        if (existing[id]?.origin !== ORIGIN) continue;
        delete touched[id];
        ops.push({ op: "unset", path: ["roles", id] });
      }
      for (const [id, entry] of Object.entries(existing)) {
        if (ownedIds.has(id) || entry.origin !== ORIGIN) continue;
        if (ops.some((op) => op.op === "unset" && op.path[1] === id)) continue;
        ops.push({ op: "unset", path: ["roles", id] });
      }
      if (ops.length === 0) return makeRemover(settings, touched);
      await settings.mutate(ORCHESTRATION_NS, ops, descriptor?.revision);
      return makeRemover(settings, touched);
    } catch (error) {
      if (attempt === 3) {
        ctx.logger?.warn(`enpoi-jarvis: could not register roles: ${error instanceof Error ? error.message : String(error)}`);
        return async () => {
        };
      }
      await new Promise((resolve4) => setTimeout(resolve4, 50 * (attempt + 1)));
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

// src/admin.ts
function listSkillsIn(dir) {
  if (!existsSync6(dir)) return [];
  const out = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      let file;
      if (entry.isDirectory() && existsSync6(join5(dir, entry.name, "SKILL.md"))) file = join5(dir, entry.name, "SKILL.md");
      else if (entry.isFile() && entry.name.endsWith(".md")) file = join5(dir, entry.name);
      if (file === void 0) continue;
      const text2 = readFileSync4(file, "utf8");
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
function skillFileIn(dir, name2) {
  const safe = name2.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(safe)) return void 0;
  const root = resolve2(dir);
  const dirCandidate = resolve2(root, safe);
  const dirFile = join5(dirCandidate, "SKILL.md");
  if (isPathWithin(root, dirFile) && existsSync6(dirFile)) return dirFile;
  const flat = resolve2(root, `${safe}.md`);
  if (isPathWithin(root, flat) && existsSync6(flat)) return flat;
  return void 0;
}
function emitFsObserved(ctx, file) {
  try {
    const emit = ctx.emit.bind(ctx);
    emit("fs/observed", { displayPath: file, path: file }, { kind: "present" }, { name: "write" });
  } catch {
  }
}
function isConflict(error) {
  if (error !== null && typeof error === "object") {
    const code = error.code;
    if (code === "settings/conflict") return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /changed since it was read/u.test(message);
}
function reasonOf(error) {
  return error instanceof Error ? error.message : String(error);
}
function namesFromMcpServers(servers) {
  return ["jarvis-hub", ...servers.filter((server) => server.enabled !== false && server.name.trim() !== "" && server.name !== "browser").map((server) => server.name.trim())];
}
function normalizeServer(raw) {
  const record = raw ?? {};
  const headers = {};
  if (record.headers !== null && typeof record.headers === "object" && !Array.isArray(record.headers)) {
    for (const [key, value] of Object.entries(record.headers)) {
      if (typeof value === "string") headers[key] = value;
    }
  }
  return {
    name: typeof record.name === "string" ? record.name.trim() : "",
    url: typeof record.url === "string" ? record.url.trim() : "",
    command: typeof record.command === "string" ? record.command.trim() : "",
    args: Array.isArray(record.args) ? record.args.map(String) : [],
    headers,
    enabled: record.enabled !== false
  };
}
function validServer(server) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(server.name)) return 'server name must be 1\u201364 letters, digits, "_" or "-"';
  if (server.name === "jarvis-hub" || server.name === "browser") return `"${server.name}" is reserved by the plugin`;
  if (server.url === "" && server.command === "") return "a server needs an http(s) URL or a stdio command";
  if (server.url !== "") {
    try {
      const parsed = new URL(server.url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "server URL must be http or https";
    } catch {
      return "server URL is not a valid URL";
    }
  }
  for (const [key, value] of Object.entries(server.headers)) {
    if (key.trim() === "") return "header name must not be empty";
    const templated = /^\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}$/u.test(value.trim());
    if (!templated && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value.trim())) return `header "${key}" value must be a credential reference`;
  }
  return void 0;
}
var JarvisAdmin = class {
  constructor(deps) {
    this.deps = deps;
  }
  settingsHandle() {
    return this.deps.settings();
  }
  readNamespace() {
    const settings = this.settingsHandle();
    if (settings?.describe === void 0) return void 0;
    const descriptor = settings.describe({ redactSecrets: true }).find((row) => row.ns === this.deps.namespace);
    if (descriptor === void 0) return void 0;
    const value = descriptor.value !== null && typeof descriptor.value === "object" && !Array.isArray(descriptor.value) ? descriptor.value : {};
    return { descriptor, value };
  }
  viewOf() {
    const snapshot = this.readNamespace();
    if (snapshot === void 0) return void 0;
    const { descriptor, value } = snapshot;
    return {
      ns: this.deps.namespace,
      revision: typeof descriptor.revision === "number" ? descriptor.revision : 0,
      writable: true,
      value,
      ...descriptor.base === void 0 ? {} : { base: descriptor.base },
      ...descriptor.user === void 0 ? {} : { user: descriptor.user },
      defaults: {
        prompt: DEFAULT_JARVIS_PROMPT,
        roles: { errand: JARVIS_ROLES.errand.persona, organizer: JARVIS_ROLES.organizer.persona }
      }
    };
  }
  async writeOps(ops, expectedRevision) {
    const settings = this.settingsHandle();
    if (settings?.mutate === void 0) return { ok: false, conflict: false, reason: "settings service unavailable" };
    if (!Array.isArray(ops) || ops.length === 0) return { ok: false, conflict: false, reason: "no settings changes supplied" };
    for (const op of ops) {
      if (op.op !== "set" && op.op !== "unset" || !Array.isArray(op.path) || op.path.some((part) => typeof part !== "string")) {
        return { ok: false, conflict: false, reason: "invalid settings operation" };
      }
    }
    try {
      await settings.mutate(this.deps.namespace, ops, expectedRevision);
    } catch (error) {
      return { ok: false, conflict: isConflict(error), reason: reasonOf(error) };
    }
    const view = this.viewOf();
    if (view === void 0) return { ok: false, conflict: false, reason: "the jarvis settings namespace is not served" };
    return { ok: true, view };
  }
  /** Read the current settings namespace view. */
  describe() {
    const view = this.viewOf();
    return view === void 0 ? { ok: false, reason: "the jarvis settings namespace is not served" } : { ok: true, view };
  }
  /** Revision-fenced settings write (path ops are applied atomically). */
  mutate(ops, expectedRevision) {
    return this.writeOps(ops, expectedRevision);
  }
  /** Restore the shipped Jarvis prompt by clearing the user override. */
  resetPrompt(expectedRevision) {
    return this.writeOps([{ op: "unset", path: ["prompt"] }], expectedRevision);
  }
  orchestrationSnapshot() {
    const settings = this.settingsHandle();
    if (settings?.describe === void 0) return {};
    const descriptor = settings.describe().find((row) => row.ns === "enpoi-orchestration");
    const raw = descriptor?.value;
    const value = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : void 0;
    return { ...descriptor === void 0 ? {} : { descriptor }, ...value === void 0 ? {} : { value } };
  }
  /** Tool groups available to the Jarvis seat, with their effective on/off state. */
  seatGroups() {
    const { value } = this.orchestrationSnapshot();
    const catalog = resolveToolGroups(value);
    const policy = seatPolicyFor(catalog, "jarvis");
    const groups = catalog.groups.filter((group) => groupVisibleTo(group, "jarvis")).map((group) => ({
      id: group.id,
      label: group.label,
      purpose: group.purpose,
      mode: group.mode,
      enabled: group.enabled,
      on: groupAllowedForSeat(catalog, group, "jarvis")
    }));
    return { ok: true, view: { seat: "jarvis", unlisted: policy?.unlisted ?? "keep", groups } };
  }
  /**
   * Turn one tool group on or off for the Jarvis seat by writing
   * `enpoi-orchestration.toolGroups.seats.jarvis.groups.<id>`. The tool-groups
   * plugin re-resolves the document on its next ensure, so no restart is needed.
   */
  async seatGroupSet(request) {
    const settings = this.settingsHandle();
    if (settings?.describe === void 0 || settings.mutate === void 0) {
      return { ok: false, conflict: false, reason: "settings service unavailable" };
    }
    if (typeof request?.group !== "string" || request.group.trim() === "") {
      return { ok: false, conflict: false, reason: "a tool group id is required" };
    }
    if (typeof request?.enabled !== "boolean") {
      return { ok: false, conflict: false, reason: "enabled must be a boolean" };
    }
    const groupId = request.group.trim();
    const before = this.seatGroups();
    if (!before.ok) return { ok: false, conflict: false, reason: before.reason };
    if (!before.view.groups.some((group) => group.id === groupId)) {
      return { ok: false, conflict: false, reason: `tool group "${groupId}" is not available to the Jarvis seat` };
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snapshot = this.orchestrationSnapshot();
      try {
        await settings.mutate("enpoi-orchestration", [
          { op: "set", path: ["toolGroups", "seats", "jarvis", "groups", groupId], value: request.enabled }
        ], snapshot.descriptor?.revision);
        const next = this.seatGroups();
        if (!next.ok) return { ok: false, conflict: false, reason: next.reason };
        return { ok: true, view: next.view };
      } catch (error) {
        if (isConflict(error) && attempt < 2) continue;
        return { ok: false, conflict: isConflict(error), reason: reasonOf(error) };
      }
    }
    return { ok: false, conflict: true, reason: "settings conflicts repeated while saving the tool group" };
  }
  /** Read the current MCP server list (stored config + live status). */
  mcpServersList() {
    const snapshot = this.readNamespace();
    const raw = snapshot?.value.mcpServers ?? this.deps.config().mcpServers ?? [];
    const servers = (Array.isArray(raw) ? raw : []).map(normalizeServer);
    const artifactMcp = this.deps.statusArtifact().mcp ?? {};
    const live2 = new Map((artifactMcp.servers ?? []).map((row) => [String(row.name), row]));
    const views = servers.map((server) => {
      const status = live2.get(server.name);
      return {
        ...server,
        status: {
          state: server.enabled ? status?.state ?? "connecting" : "disabled",
          ...status?.toolCount === void 0 ? {} : { toolCount: status.toolCount },
          ...status?.lastError === void 0 ? {} : { lastError: status.lastError },
          ...status?.reason === void 0 ? {} : { reason: status.reason }
        }
      };
    });
    return { ok: true, servers: views };
  }
  async saveServerList(next, expectedRevision) {
    const settings = this.settingsHandle();
    if (settings?.describe === void 0 || settings.mutate === void 0) return { ok: false, conflict: false, reason: "settings service unavailable" };
    const ops = [{ op: "set", path: ["mcpServers"], value: next }];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const snapshot = this.readNamespace();
      const revision = expectedRevision ?? (typeof snapshot?.descriptor.revision === "number" ? snapshot.descriptor.revision : void 0);
      try {
        await settings.mutate(this.deps.namespace, ops, revision);
        await this.deps.syncCapabilities(namesFromMcpServers(next));
        this.deps.publishStatus();
        const view = this.viewOf();
        const after = this.mcpServersList();
        return { ok: true, revision: view?.revision ?? 0, servers: after.ok ? after.servers : [] };
      } catch (error) {
        const conflict = isConflict(error);
        if (!conflict || expectedRevision !== void 0 || attempt === 3) {
          return { ok: false, conflict, reason: reasonOf(error) };
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 40 * (attempt + 1)));
      }
    }
    return { ok: false, conflict: true, reason: "the jarvis settings namespace kept changing" };
  }
  currentServerList() {
    const snapshot = this.readNamespace();
    const raw = snapshot?.value.mcpServers ?? this.deps.config().mcpServers ?? [];
    return (Array.isArray(raw) ? raw : []).map(normalizeServer);
  }
  /** Add or edit one MCP server (whole-list fenced write). */
  mcpServersSave(request) {
    const server = normalizeServer(request?.server);
    const invalid = validServer(server);
    if (invalid !== void 0) return Promise.resolve({ ok: false, conflict: false, reason: invalid });
    const list = this.currentServerList();
    const original = typeof request.originalName === "string" && request.originalName.trim() !== "" ? request.originalName.trim() : server.name;
    const index = list.findIndex((row) => row.name === original);
    if (index === -1 && list.some((row) => row.name === server.name)) return Promise.resolve({ ok: false, conflict: false, reason: `a server named "${server.name}" already exists` });
    if (index !== -1 && original !== server.name && list.some((row) => row.name === server.name)) return Promise.resolve({ ok: false, conflict: false, reason: `a server named "${server.name}" already exists` });
    const next = index === -1 ? [...list, server] : list.map((row, i) => i === index ? server : row);
    return this.saveServerList(next, request?.expectedRevision);
  }
  /** Remove one MCP server and its plugin-created capability switches. */
  mcpServersRemove(request) {
    const name2 = typeof request?.name === "string" ? request.name.trim() : "";
    if (name2 === "") return Promise.resolve({ ok: false, conflict: false, reason: "server name is required" });
    const list = this.currentServerList();
    if (!list.some((row) => row.name === name2)) return Promise.resolve({ ok: false, conflict: false, reason: `no server named "${name2}"` });
    return this.saveServerList(list.filter((row) => row.name !== name2), request?.expectedRevision);
  }
  /** Enable or disable one MCP server. */
  mcpServersSetEnabled(request) {
    const name2 = typeof request?.name === "string" ? request.name.trim() : "";
    if (name2 === "") return Promise.resolve({ ok: false, conflict: false, reason: "server name is required" });
    if (typeof request?.enabled !== "boolean") return Promise.resolve({ ok: false, conflict: false, reason: "enabled must be a boolean" });
    const list = this.currentServerList();
    if (!list.some((row) => row.name === name2)) return Promise.resolve({ ok: false, conflict: false, reason: `no server named "${name2}"` });
    const next = list.map((row) => row.name === name2 ? { ...row, enabled: request.enabled } : row);
    return this.saveServerList(next, request?.expectedRevision);
  }
  /** Skills list (name, description, path). */
  skillsList() {
    return { ok: true, dir: this.deps.skillsDir, skills: listSkillsIn(this.deps.skillsDir) };
  }
  /** Read one skill's markdown body. */
  skillsRead(name2) {
    const file = skillFileIn(this.deps.skillsDir, String(name2 ?? ""));
    if (file === void 0) return { ok: false, reason: `no skill named "${String(name2 ?? "")}"` };
    try {
      const summary = listSkillsIn(this.deps.skillsDir).find((row) => row.path === file);
      const content = readFileSync4(file, "utf8");
      return {
        ok: true,
        skill: {
          name: summary?.name ?? String(name2),
          description: summary?.description ?? "",
          path: file,
          content
        }
      };
    } catch (error) {
      return { ok: false, reason: reasonOf(error) };
    }
  }
  /** Create one Jarvis skill directory with SKILL.md. */
  skillsCreate(request) {
    const name2 = typeof request?.name === "string" ? request.name.trim() : "";
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name2)) return { ok: false, reason: "skill name must be kebab-case ([a-z0-9-]+)" };
    if (request.replace !== true && skillFileIn(this.deps.skillsDir, name2) !== void 0) return { ok: false, reason: `a skill named "${name2}" already exists` };
    const description = typeof request.description === "string" ? request.description.trim() : "";
    const raw = typeof request.content === "string" ? request.content : "";
    const root = resolve2(this.deps.skillsDir);
    const dir = resolve2(root, name2);
    if (!isPathWithin(root, dir)) return { ok: false, reason: "skill path escapes the skills directory" };
    try {
      mkdirSync5(dir, { recursive: true });
      const body = raw.trimStart().startsWith("---\n") ? raw : `---
name: ${name2}
description: ${JSON.stringify(description === "" ? name2 : description)}
---

${raw}`;
      const file = join5(dir, "SKILL.md");
      const temp = `${file}.tmp-${String(process.pid)}`;
      writeFileSync4(temp, body);
      renameSync4(temp, file);
      emitFsObserved(this.deps.ctx, file);
      this.deps.publishStatus();
      return { ok: true, skill: { name: name2, description: description === "" ? name2 : description, path: file, content: body } };
    } catch (error) {
      return { ok: false, reason: reasonOf(error) };
    }
  }
  /** Delete one Jarvis skill (directory bundle or flat .md). */
  skillsDelete(name2) {
    const safe = String(name2 ?? "").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(safe)) return { ok: false, reason: "invalid skill name" };
    const root = resolve2(this.deps.skillsDir);
    const dir = resolve2(root, safe);
    const flat = resolve2(root, `${safe}.md`);
    let target;
    if (isPathWithin(root, dir) && existsSync6(join5(dir, "SKILL.md"))) target = dir;
    else if (isPathWithin(root, flat) && existsSync6(flat)) target = flat;
    if (target === void 0) return { ok: false, reason: `no skill named "${safe}"` };
    try {
      rmSync(target, { recursive: true, force: true });
      emitFsObserved(this.deps.ctx, target);
      this.deps.publishStatus();
      return { ok: true, name: safe };
    } catch (error) {
      return { ok: false, reason: reasonOf(error) };
    }
  }
  /** Assistant tool list from `manifest.json` plus manifest errors. */
  toolsList() {
    const manifest = readToolManifest(this.deps.toolsDir);
    return {
      ok: true,
      dir: this.deps.toolsDir,
      errors: manifest.errors,
      tools: manifest.tools.map((tool) => ({
        id: tool.id,
        name: tool.name ?? `jarvis_user_${tool.id}`,
        description: tool.description,
        command: tool.command,
        args: [...tool.args ?? []],
        params: { ...tool.params ?? {} },
        timeoutMs: tool.timeoutMs ?? 6e4,
        ...tool.readOnly === true ? { readOnly: true } : {}
      }))
    };
  }
  manifestPath() {
    return join5(this.deps.toolsDir, "manifest.json");
  }
  rawManifest() {
    const file = this.manifestPath();
    if (!existsSync6(file)) return { shape: "array", rows: [] };
    try {
      const parsed = JSON.parse(readFileSync4(file, "utf8"));
      if (Array.isArray(parsed)) return { shape: "array", rows: parsed.filter((row) => row !== null && typeof row === "object" && !Array.isArray(row)) };
      if (parsed !== null && typeof parsed === "object" && Array.isArray(parsed.tools)) {
        return { shape: "object", rows: parsed.tools.filter((row) => row !== null && typeof row === "object" && !Array.isArray(row)) };
      }
    } catch {
    }
    return { shape: "array", rows: [] };
  }
  writeManifest(shape, rows) {
    mkdirSync5(this.deps.toolsDir, { recursive: true });
    const file = this.manifestPath();
    const temp = `${file}.tmp-${String(process.pid)}`;
    writeFileSync4(temp, JSON.stringify(shape === "object" ? { tools: rows } : rows, null, 2) + "\n");
    renameSync4(temp, file);
    emitFsObserved(this.deps.ctx, file);
  }
  toolFiles() {
    const dir = this.deps.toolsDir;
    if (!existsSync6(dir)) return [];
    const files = [];
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile() || entry.name === "manifest.json" || entry.name.includes(".tmp-")) continue;
        const path = join5(dir, entry.name);
        const size = statSync3(path).size;
        const truncated = size > 262144;
        const content = readFileSync4(path, "utf8").slice(0, 262144);
        files.push({ name: entry.name, path, sizeBytes: size, content, truncated });
      }
    } catch {
    }
    return files;
  }
  /** One tool's manifest row plus its directory files. */
  toolsRead(id) {
    const wanted = String(id ?? "").trim();
    const listed = this.toolsList();
    const tool = listed.tools.find((row) => row.id === wanted);
    if (tool === void 0) return { ok: false, reason: `no tool with id "${wanted}"` };
    return { ok: true, detail: { tool, files: this.toolFiles() } };
  }
  /** Create or replace one assistant tool (script file + manifest row). */
  toolsCreate(request) {
    const id = typeof request?.id === "string" ? request.id.trim() : "";
    if (!/^[a-z0-9_]+$/u.test(id)) return { ok: false, reason: "tool id must match [a-z0-9_]+" };
    const description = typeof request.description === "string" ? request.description.trim() : "";
    if (description === "") return { ok: false, reason: "description is required" };
    const manifest = this.rawManifest();
    if (manifest.rows.some((row2) => String(row2.id ?? "").trim() === id)) return { ok: false, reason: `a tool with id "${id}" already exists` };
    const scriptName = typeof request.scriptName === "string" ? request.scriptName.trim() : "";
    if (scriptName !== "" && (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(scriptName) || scriptName === "manifest.json")) {
      return { ok: false, reason: "script name must be a plain file name" };
    }
    const badParam = request.params !== null && typeof request.params === "object" && !Array.isArray(request.params) ? Object.keys(request.params).find((key) => !isJarvisParamName(key)) : void 0;
    if (badParam !== void 0) return { ok: false, reason: `parameter name ${JSON.stringify(badParam)} must match [A-Za-z0-9_-]+` };
    if (scriptName !== "" && typeof request.script === "string") {
      const dir = resolve2(this.deps.toolsDir);
      const scriptPath = resolve2(dir, scriptName);
      if (!isPathWithin(dir, scriptPath)) return { ok: false, reason: "script path escapes the tools directory" };
      try {
        mkdirSync5(dir, { recursive: true });
        writeFileSync4(scriptPath, request.script, { mode: 493 });
        emitFsObserved(this.deps.ctx, scriptPath);
      } catch (error) {
        return { ok: false, reason: reasonOf(error) };
      }
    }
    const args = Array.isArray(request.args) ? request.args.map(String) : [];
    const defaultCommand = defaultJarvisToolCommand();
    let command = (typeof request.command === "string" ? request.command.trim() : "") || (scriptName !== "" ? defaultCommand : "");
    if (command === "") return { ok: false, reason: "a tool needs a command (or a script file)" };
    let finalArgs = args;
    if (scriptName !== "") {
      const scriptPath = resolve2(this.deps.toolsDir, scriptName);
      const quoted = quoteShellPath(scriptPath, defaultCommand);
      const bare = new RegExp(`(^|\\s)(?:\\.[\\\\/])?${scriptName.replace(/[.\-]/gu, "\\$&")}(?=\\s|$)`, "gu");
      const absolute = (part) => part.replace(bare, (_match, lead) => `${lead}${quoted}`);
      command = absolute(command);
      if (defaultCommand === "pwsh" && command.startsWith("'")) command = `& ${command}`;
      finalArgs = args.map(absolute);
      if (![command, ...finalArgs].some((part) => part.includes(scriptPath) || part.includes(quoted))) finalArgs = [quoted, ...finalArgs];
    }
    const params = {};
    if (request.params !== null && typeof request.params === "object" && !Array.isArray(request.params)) {
      for (const [key, value] of Object.entries(request.params)) {
        if (value === null || typeof value !== "object") continue;
        params[key] = {
          type: jarvisParamType(value.type),
          ...typeof value.description === "string" ? { description: value.description } : {},
          ...value.required === true ? { required: true } : {}
        };
      }
    }
    const timeoutMs = typeof request.timeoutMs === "number" && Number.isFinite(request.timeoutMs) && request.timeoutMs > 0 ? Math.min(request.timeoutMs, 6e5) : 6e4;
    const name2 = canonicalJarvisToolName(id, typeof request.name === "string" ? request.name : void 0);
    const row = { id, name: name2, description, command, args: finalArgs, params, timeoutMs, ...request.readOnly === true ? { readOnly: true } : {} };
    try {
      this.writeManifest(manifest.shape, [...manifest.rows, row]);
      this.deps.publishStatus();
    } catch (error) {
      return { ok: false, reason: reasonOf(error) };
    }
    return { ok: true, tool: { id, name: name2, description, command, args: finalArgs, params, timeoutMs, ...request.readOnly === true ? { readOnly: true } : {} } };
  }
  /** Remove one assistant tool from the manifest (script files stay). */
  toolsRemove(id) {
    const wanted = String(id ?? "").trim();
    if (wanted === "") return { ok: false, reason: "tool id is required" };
    const manifest = this.rawManifest();
    const next = manifest.rows.filter((row) => String(row.id ?? "").trim() !== wanted);
    if (next.length === manifest.rows.length) return { ok: false, reason: `no tool with id "${wanted}"` };
    try {
      this.writeManifest(manifest.shape, next);
      this.deps.publishStatus();
      return { ok: true, id: wanted };
    } catch (error) {
      return { ok: false, reason: reasonOf(error) };
    }
  }
  /** Memory store location, size and fact count. */
  memoryStatus() {
    let stats = { path: this.deps.memory.filePath, sizeBytes: 0, facts: 0 };
    try {
      stats = this.deps.memory.stats();
    } catch {
    }
    return {
      ...stats,
      codingStore: process.env.DSH_MEMORY_DB ?? join5(process.env.DSH_HOME ?? "", "memory.db"),
      searchOtherStores: this.deps.config().memory.searchOtherStores
    };
  }
  /** Search (or, with an empty query, list recent) Jarvis memory facts. */
  memorySearch(request) {
    try {
      const query = typeof request?.query === "string" ? request.query.trim() : "";
      const rawLimit = typeof request?.limit === "number" && Number.isFinite(request.limit) ? Math.trunc(request.limit) : 20;
      const limit = Math.max(1, Math.min(100, rawLimit));
      const facts = query === "" ? this.deps.memory.list(limit) : this.deps.memory.search(query, limit);
      return { ok: true, facts };
    } catch (error) {
      return { ok: false, reason: reasonOf(error) };
    }
  }
  /** Rescind one fact by id or content hash. */
  memoryRescind(request) {
    const factId = typeof request?.factId === "string" ? request.factId.trim() : "";
    if (factId === "") return { ok: false, reason: "factId is required" };
    try {
      const ok = this.deps.memory.rescind(factId, typeof request.reason === "string" ? request.reason : void 0);
      return ok ? { ok: true, factId } : { ok: false, reason: `no fact with id "${factId}"` };
    } catch (error) {
      return { ok: false, reason: reasonOf(error) };
    }
  }
  /** Credential reference suggestions collected from settings (never values). */
  async credentialRefs() {
    const refs = /* @__PURE__ */ new Set();
    const addRef = (value) => {
      if (typeof value !== "string") return;
      const ref = value.trim().replace(/^\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}$/u, "$1");
      if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(ref)) refs.add(ref);
    };
    const walk = (value, key) => {
      if (typeof value === "string") {
        if (value.includes("${credential:") || /credential|apiKeyEnv|tokenEnv|secretRef|^ref$/iu.test(key)) addRef(value);
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) walk(item, key);
        return;
      }
      if (value !== null && typeof value === "object") {
        for (const [childKey, child] of Object.entries(value)) {
          if (childKey === "headers" || key === "headers") {
            if (typeof child === "string") addRef(child);
            else if (child !== null && typeof child === "object" && !Array.isArray(child)) {
              for (const headerValue of Object.values(child)) addRef(headerValue);
            }
            continue;
          }
          walk(child, childKey);
        }
      }
    };
    const cfg = this.deps.config();
    addRef(cfg.hub.credential);
    for (const server of cfg.mcpServers ?? []) {
      for (const value of Object.values(server.headers ?? {})) addRef(value);
    }
    const settings = this.settingsHandle();
    if (settings?.describe !== void 0) {
      try {
        for (const row of settings.describe({ redactSecrets: true })) walk(row.value, row.ns);
      } catch {
      }
    }
    const credentials = this.deps.ctx.get("credentials");
    const out = [];
    for (const ref of [...refs].sort().slice(0, 64)) {
      let configured;
      if (credentials?.describe !== void 0) {
        try {
          configured = (await credentials.describe(ref))?.configured === true;
        } catch {
        }
      }
      out.push({ ref, ...configured === void 0 ? {} : { configured } });
    }
    return { ok: true, refs: out };
  }
  /** Read the current Jarvis-owned roles (normalized; shipped defaults when unset). */
  rolesList() {
    const snapshot = this.readNamespace();
    return { ok: true, roles: normalizeJarvisRoles(snapshot?.value.roles) };
  }
  ownedMcpServerIds() {
    const names = /* @__PURE__ */ new Set(["jarvis-hub", "browser"]);
    for (const server of this.deps.config().mcpServers ?? []) {
      const name2 = typeof server.name === "string" ? server.name.trim() : "";
      if (name2 !== "") names.add(name2);
    }
    return names;
  }
  /** Validate one role model route against allowedRoutes and the live model catalog. */
  async validateRoleRoute(route) {
    const trimmed = route.trim();
    if (trimmed === "" || trimmed === "inherit" || trimmed === "default") return void 0;
    const parsed = parseRoleRoute(trimmed);
    if (parsed === void 0) return 'route must be "inherit" or a provider/model pair';
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(trimmed)) return "route has an invalid shape";
    const allowed = this.deps.config().allowedRoutes ?? [];
    if (allowed.length > 0 && !allowed.includes(trimmed)) return `route "${trimmed}" is not in allowedRoutes`;
    const llm = this.deps.ctx.get("llm");
    if (allowed.length === 0 && llm?.resolveModelInfo !== void 0) {
      try {
        await llm.resolveModelInfo(parsed.provider, parsed.model);
      } catch {
        return `route "${trimmed}" is not in the model catalog`;
      }
    }
    return void 0;
  }
  async saveRoleList(next, expectedRevision) {
    const settings = this.settingsHandle();
    if (settings?.describe === void 0 || settings.mutate === void 0) return { ok: false, reason: "settings service unavailable" };
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const snapshot = this.readNamespace();
      const revision = expectedRevision ?? (typeof snapshot?.descriptor.revision === "number" ? snapshot.descriptor.revision : void 0);
      try {
        await settings.mutate(this.deps.namespace, [{ op: "set", path: ["roles"], value: next }], revision);
        await this.deps.refreshRoles?.();
        this.deps.publishStatus();
        return { ok: true, roles: next };
      } catch (error) {
        const conflict = isConflict(error);
        if (!conflict || expectedRevision !== void 0 || attempt === 3) {
          return { ok: false, conflict, reason: reasonOf(error) };
        }
        await new Promise((resolve4) => setTimeout(resolve4, 40 * (attempt + 1)));
      }
    }
    return { ok: false, conflict: true, reason: "the jarvis settings namespace kept changing" };
  }
  /** Create or update one Jarvis-owned role. */
  async roleSave(request) {
    const raw = request?.role ?? {};
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id)) return { ok: false, reason: "role id must be kebab-case ([a-z0-9-]+)" };
    const originalId = typeof request.originalId === "string" && request.originalId.trim() !== "" ? request.originalId.trim() : id;
    const current = normalizeJarvisRoles(this.readNamespace()?.value.roles);
    const existing = current.find((role) => role.id === originalId);
    if (existing === void 0 && current.some((role) => role.id === id)) return { ok: false, reason: `a role named "${id}" already exists` };
    if (existing !== void 0 && originalId !== id && current.some((role) => role.id === id)) return { ok: false, reason: `a role named "${id}" already exists` };
    const shipped = defaultJarvisRoles().find((role) => role.id === id);
    const pickStrings = (value, fallback) => Array.isArray(value) ? value.filter((item) => typeof item === "string").map((item) => item.trim()).filter((item) => item !== "") : [...fallback];
    const persona = typeof raw.persona === "string" ? raw.persona.trim() : existing?.persona ?? shipped?.persona ?? "";
    if (persona === "") return { ok: false, reason: "role persona is required" };
    const route = typeof raw.route === "string" ? raw.route.trim() : existing?.route ?? "inherit";
    const routeError = await this.validateRoleRoute(route);
    if (routeError !== void 0) return { ok: false, reason: routeError };
    const mcp = pickStrings(raw.mcp, existing?.mcp ?? []);
    const ownedMcp = this.ownedMcpServerIds();
    for (const name2 of mcp) {
      if (!ownedMcp.has(name2)) return { ok: false, reason: `MCP server "${name2}" is not a Jarvis-owned server id` };
    }
    const nextRole = {
      id,
      label: typeof raw.label === "string" && raw.label.trim() !== "" ? raw.label.trim() : existing?.label ?? shipped?.label ?? id,
      persona,
      route: route === "" ? "inherit" : route,
      tools: pickStrings(raw.tools, existing?.tools ?? []),
      mcp,
      skills: pickStrings(raw.skills, existing?.skills ?? []),
      groups: pickStrings(raw.groups, existing?.groups ?? shipped?.groups ?? []),
      spawnable: typeof raw.spawnable === "boolean" ? raw.spawnable : existing?.spawnable ?? true
    };
    const next = existing === void 0 ? [...current, nextRole] : current.map((role) => role.id === originalId ? nextRole : role);
    const saved = await this.saveRoleList(next, request.expectedRevision);
    return saved.ok ? { ...saved, role: nextRole } : saved;
  }
  /** Remove one Jarvis-owned role (operator/Remote path; the model tool enforces operatorRequested). */
  async roleRemove(request) {
    const id = typeof request?.id === "string" ? request.id.trim() : "";
    if (id === "") return { ok: false, reason: "role id is required" };
    const current = normalizeJarvisRoles(this.readNamespace()?.value.roles);
    if (!current.some((role) => role.id === id)) return { ok: false, reason: `no role named "${id}"` };
    return await this.saveRoleList(current.filter((role) => role.id !== id), request.expectedRevision);
  }
  /** Read-only status overview for the settings tab. */
  async status() {
    const config = this.deps.config();
    const core = this.deps.core();
    let coreStatus;
    try {
      coreStatus = core?.status();
    } catch {
    }
    const artifact = this.deps.statusArtifact();
    const mcp = coreStatus?.mcp ?? artifact.mcp ?? { servers: [], sessions: [] };
    const mcpServers = mcp.servers ?? [];
    const hubServer = mcpServers.find((row) => row.name === "jarvis-hub");
    let configured = false;
    try {
      configured = await this.deps.hubConfigured();
    } catch {
    }
    const hubUrl = config.hub.mcpUrl.trim() !== "" ? config.hub.mcpUrl.trim() : `${config.hub.url.replace(/\/+$/u, "")}/v1/worker-tools`;
    return {
      enabled: config.enabled,
      pluginVersion: "0.1.0",
      port: this.deps.port() ?? null,
      preset: this.deps.pluginHealth.preset,
      orchestrator: coreStatus?.orchestrator ?? { sessionId: "", state: "stopped" },
      queue: {
        queued: coreStatus?.queued ?? [],
        running: coreStatus?.running ?? []
      },
      openAsks: coreStatus?.openAsks ?? [],
      lastError: coreStatus?.lastError?.message ?? null,
      routes: coreStatus?.routes ?? { orchestrator: config.orchestrator.route === "default" ? "default" : config.orchestrator.route, subagents: config.subagents.route },
      hub: {
        url: config.hub.url,
        mcpUrl: hubUrl,
        credentialRef: config.hub.credential,
        configured,
        state: hubServer?.state ?? "connecting",
        ...hubServer?.toolCount === void 0 ? {} : { toolCount: hubServer.toolCount },
        lastError: hubServer?.lastError ?? null
      },
      mcp,
      memory: artifact.memory ?? null,
      skills: artifact.skills ?? [],
      tools: artifact.tools ?? [],
      toolManifestErrors: artifact.toolManifestErrors ?? [],
      skillsDir: this.deps.skillsDir,
      toolsDir: this.deps.toolsDir,
      ...this.deps.recentChanges === void 0 ? {} : { recentChanges: this.deps.recentChanges() }
    };
  }
};

// src/tui-section.ts
function loc(zh2, en2) {
  return { zh: zh2, en: en2 };
}
function jsonField(path, label, descriptions, hint, hintDescriptions) {
  return {
    path: [...path],
    label,
    descriptions,
    ...hint === void 0 ? {} : { hint },
    ...hintDescriptions === void 0 ? {} : { hintDescriptions },
    kind: "text",
    format: (value) => value === void 0 ? "" : JSON.stringify(value),
    parse: (text2) => {
      const trimmed = text2.trim();
      if (trimmed === "") return { kind: "clear" };
      try {
        return { kind: "set", value: JSON.parse(trimmed) };
      } catch {
        return void 0;
      }
    }
  };
}
function listField(path, label, descriptions, hint, hintDescriptions) {
  return {
    path: [...path],
    label,
    descriptions,
    ...hint === void 0 ? {} : { hint },
    ...hintDescriptions === void 0 ? {} : { hintDescriptions },
    kind: "text",
    format: (value) => Array.isArray(value) ? value.map(String).join(", ") : "",
    parse: (text2) => {
      const trimmed = text2.trim();
      if (trimmed === "") return { kind: "clear" };
      return { kind: "set", value: trimmed.split(",").map((part) => part.trim()).filter((part) => part !== "") };
    }
  };
}
function buildJarvisTuiSection(ns) {
  return {
    ns,
    title: "Jarvis",
    descriptions: loc("Jarvis", "Jarvis"),
    page: { id: "jarvis", title: "Jarvis", descriptions: loc("Jarvis", "Jarvis") },
    groups: [
      { id: "connection", title: "Hub & connection", descriptions: loc("Hub \u4E0E\u8FDE\u63A5", "Hub & connection") },
      { id: "routes", title: "Routes", descriptions: loc("\u8DEF\u7531", "Routes") },
      { id: "limits", title: "Limits & asks", descriptions: loc("\u9650\u5236\u4E0E\u8BE2\u95EE", "Limits & asks") },
      { id: "behavior", title: "Behaviour", descriptions: loc("\u884C\u4E3A", "Behaviour") },
      { id: "memory", title: "Memory", descriptions: loc("\u8BB0\u5FC6", "Memory") },
      { id: "content", title: "Skills, tools & roles", descriptions: loc("\u6280\u80FD\u3001\u5DE5\u5177\u4E0E\u89D2\u8272", "Skills, tools & roles") },
      { id: "prompt", title: "Prompt", descriptions: loc("\u63D0\u793A\u8BCD", "Prompt") }
    ],
    fields: [
      { path: ["enabled"], label: "Enabled", descriptions: loc("\u542F\u7528", "Enabled"), kind: "boolean", hint: "Master switch for the Jarvis plugin.", hintDescriptions: loc("Jarvis \u63D2\u4EF6\u603B\u5F00\u5173\u3002", "Master switch for the Jarvis plugin.") },
      { path: ["workdir"], label: "Workspace directory", descriptions: loc("\u5DE5\u4F5C\u76EE\u5F55", "Workspace directory"), kind: "text", group: "connection" },
      { path: ["hub", "url"], label: "Hub URL", descriptions: loc("Hub \u5730\u5740", "Hub URL"), kind: "text", group: "connection" },
      { path: ["hub", "credential"], label: "Hub credential reference", descriptions: loc("Hub \u51ED\u636E\u5F15\u7528", "Hub credential reference"), kind: "text", group: "connection", hint: "Credential reference name, never the token.", hintDescriptions: loc("\u51ED\u636E\u5F15\u7528\u540D\u79F0\uFF0C\u4E0D\u662F\u4EE4\u724C\u672C\u8EAB\u3002", "Credential reference name, never the token.") },
      { path: ["hub", "mcpUrl"], label: "Hub MCP URL", descriptions: loc("Hub MCP \u5730\u5740", "Hub MCP URL"), kind: "text", group: "connection" },
      { path: ["listen", "port"], label: "Protocol port", descriptions: loc("\u534F\u8BAE\u7AEF\u53E3", "Protocol port"), kind: "number", group: "connection" },
      { path: ["browser", "url"], label: "Browser MCP URL", descriptions: loc("\u6D4F\u89C8\u5668 MCP \u5730\u5740", "Browser MCP URL"), kind: "text", group: "connection" },
      { path: ["orchestrator", "route"], label: "Orchestrator route", descriptions: loc("\u7F16\u6392\u5668\u8DEF\u7531", "Orchestrator route"), kind: "text", group: "routes" },
      { path: ["subagents", "route"], label: "Sub-agent route", descriptions: loc("\u5B50\u4EE3\u7406\u8DEF\u7531", "Sub-agent route"), kind: "text", group: "routes" },
      jsonField(["subagents", "roles"], "Per-role routes", loc("\u6309\u89D2\u8272\u7684\u8DEF\u7531", "Per-role routes"), "JSON object of role \u2192 route.", loc("\u89D2\u8272\u5230\u8DEF\u7531\u7684 JSON \u5BF9\u8C61\u3002", "JSON object of role \u2192 route.")),
      { path: ["hubRouteOverride"], label: "Hub route override", descriptions: loc("\u5141\u8BB8 Hub \u8986\u76D6\u8DEF\u7531", "Allow hub route override"), kind: "boolean", group: "routes" },
      listField(["allowedRoutes"], "Allowed routes", loc("\u5141\u8BB8\u7684\u8DEF\u7531", "Allowed routes"), "Comma-separated routes the hub may request.", loc("Hub \u53EF\u8BF7\u6C42\u7684\u8DEF\u7531\uFF0C\u9017\u53F7\u5206\u9694\u3002", "Comma-separated routes the hub may request.")),
      { path: ["jobs", "maxConcurrent"], label: "Max concurrent jobs", descriptions: loc("\u6700\u5927\u5E76\u53D1\u4EFB\u52A1", "Max concurrent jobs"), kind: "number", group: "limits", hint: "Each job runs in its own session; extra jobs queue. 1 = one at a time.", hintDescriptions: loc("\u6BCF\u4E2A\u4EFB\u52A1\u72EC\u7ACB\u4F1A\u8BDD\uFF1B\u8D85\u51FA\u961F\u5217\u7B49\u5F85\u30021 = \u4E32\u884C\u3002", "Each job runs in its own session; extra jobs queue. 1 = one at a time.") },
      { path: ["limits", "defaultTokens"], label: "Default tokens", descriptions: loc("\u9ED8\u8BA4\u4EE4\u724C\u6570", "Default tokens"), kind: "number", group: "limits" },
      { path: ["limits", "defaultWallMs"], label: "Default wall time (ms)", descriptions: loc("\u9ED8\u8BA4\u5899\u949F\u65F6\u95F4 (ms)", "Default wall time (ms)"), kind: "number", group: "limits" },
      { path: ["limits", "defaultToolCalls"], label: "Default tool calls", descriptions: loc("\u9ED8\u8BA4\u5DE5\u5177\u8C03\u7528\u6570", "Default tool calls"), kind: "number", group: "limits" },
      { path: ["limits", "maxTokens"], label: "Max tokens", descriptions: loc("\u6700\u5927\u4EE4\u724C\u6570", "Max tokens"), kind: "number", group: "limits" },
      { path: ["limits", "maxWallMs"], label: "Max wall time (ms)", descriptions: loc("\u6700\u5927\u5899\u949F\u65F6\u95F4 (ms)", "Max wall time (ms)"), kind: "number", group: "limits" },
      { path: ["limits", "maxToolCalls"], label: "Max tool calls", descriptions: loc("\u6700\u5927\u5DE5\u5177\u8C03\u7528\u6570", "Max tool calls"), kind: "number", group: "limits" },
      { path: ["limits", "goalMaxChars"], label: "Max goal characters", descriptions: loc("\u76EE\u6807\u6700\u5927\u5B57\u7B26\u6570", "Max goal characters"), kind: "number", group: "limits" },
      { path: ["limits", "maxConcurrentSubagents"], label: "Max concurrent sub-agents", descriptions: loc("\u6700\u5927\u5E76\u53D1\u7684\u5B50\u4EE3\u7406", "Max concurrent sub-agents"), kind: "number", group: "limits" },
      { path: ["asks", "timeoutMs"], label: "Ask timeout (ms)", descriptions: loc("\u8BE2\u95EE\u8D85\u65F6 (ms)", "Ask timeout (ms)"), kind: "number", group: "limits" },
      { path: ["fullAccess"], label: "Full access", descriptions: loc("\u5B8C\u5168\u8BBF\u95EE", "Full access"), kind: "boolean", group: "behavior" },
      { path: ["debug"], label: "Debug activity", descriptions: loc("\u8C03\u8BD5\u6D3B\u52A8", "Debug activity"), kind: "boolean", group: "behavior" },
      { path: ["visibility", "hideSessions"], label: "Hide sessions", descriptions: loc("\u9690\u85CF\u4F1A\u8BDD", "Hide sessions"), kind: "boolean", group: "behavior" },
      { path: ["resume", "afterRestart"], label: "Resume after restart", descriptions: loc("\u91CD\u542F\u540E\u6062\u590D", "Resume after restart"), kind: "boolean", group: "behavior" },
      { path: ["guard", "shellTimeoutMs"], label: "Shell timeout (ms)", descriptions: loc("Shell \u8D85\u65F6 (ms)", "Shell timeout (ms)"), kind: "number", group: "behavior" },
      { path: ["guard", "maxShellCallsPerJob"], label: "Max shell calls per job", descriptions: loc("\u6BCF\u4EFB\u52A1\u6700\u5927 Shell \u8C03\u7528", "Max shell calls per job"), kind: "number", group: "behavior" },
      listField(["effects", "readOnlyTools"], "Read-only tool patterns", loc("\u53EA\u8BFB\u5DE5\u5177\u6A21\u5F0F", "Read-only tool patterns"), "Comma-separated tool names or * patterns.", loc("\u53EA\u8BFB\u5DE5\u5177\u540D\u6216 * \u6A21\u5F0F\uFF0C\u9017\u53F7\u5206\u9694\u3002", "Comma-separated tool names or * patterns.")),
      listField(["effects", "readOnlyCommands"], "Read-only shell commands", loc("\u53EA\u8BFB Shell \u547D\u4EE4", "Read-only shell commands"), "Comma-separated shell command basenames treated as read-only by the effects parser.", loc("\u88AB\u6548\u679C\u89E3\u6790\u5668\u89C6\u4E3A\u53EA\u8BFB\u7684 Shell \u547D\u4EE4\u540D\uFF0C\u9017\u53F7\u5206\u9694\u3002", "Comma-separated shell command basenames treated as read-only by the effects parser.")),
      { path: ["memory", "path"], label: "Memory database path", descriptions: loc("\u8BB0\u5FC6\u6570\u636E\u5E93\u8DEF\u5F84", "Memory database path"), kind: "text", group: "memory" },
      { path: ["memory", "searchOtherStores"], label: "Search coding store", descriptions: loc("\u641C\u7D22\u7F16\u7801\u8BB0\u5FC6\u5E93", "Search coding store"), kind: "boolean", group: "memory" },
      { path: ["memory", "keepOnRemove"], label: "Keep memory on remove", descriptions: loc("\u79FB\u9664\u65F6\u4FDD\u7559\u8BB0\u5FC6", "Keep memory on remove"), kind: "boolean", group: "memory" },
      { path: ["skills", "dir"], label: "Skills directory", descriptions: loc("\u6280\u80FD\u76EE\u5F55", "Skills directory"), kind: "text", group: "content" },
      listField(["skills", "include"], "Include coding skills", loc("\u5305\u542B\u7F16\u7801\u6280\u80FD", "Include coding skills"), "Comma-separated coding skill names allowed into Jarvis sessions.", loc("\u5141\u8BB8\u8FDB\u5165 Jarvis \u4F1A\u8BDD\u7684\u7F16\u7801\u6280\u80FD\u540D\uFF0C\u9017\u53F7\u5206\u9694\u3002", "Comma-separated coding skill names allowed into Jarvis sessions.")),
      { path: ["tools", "dir"], label: "Tools directory", descriptions: loc("\u5DE5\u5177\u76EE\u5F55", "Tools directory"), kind: "text", group: "content" },
      jsonField(["mcpServers"], "MCP servers", loc("MCP \u670D\u52A1\u5668", "MCP servers"), "JSON array of server entries (name, url or command+args, headers, enabled).", loc("\u670D\u52A1\u5668\u6761\u76EE\u7684 JSON \u6570\u7EC4\uFF08name\u3001url \u6216 command+args\u3001headers\u3001enabled\uFF09\u3002", "JSON array of server entries (name, url or command+args, headers, enabled).")),
      jsonField(["roles"], "Owned roles", loc("\u81EA\u6709\u89D2\u8272", "Owned roles"), "JSON array of role entries (id, label, persona, route, tools, mcp, skills, groups, spawnable).", loc("\u89D2\u8272\u6761\u76EE\u7684 JSON \u6570\u7EC4\uFF08id\u3001label\u3001persona\u3001route\u3001tools\u3001mcp\u3001skills\u3001groups\u3001spawnable\uFF09\u3002", "JSON array of role entries (id, label, persona, route, tools, mcp, skills, groups, spawnable).")),
      { path: ["prompt"], label: "Jarvis prompt", descriptions: loc("Jarvis \u63D0\u793A\u8BCD", "Jarvis prompt"), kind: "text", group: "prompt", hint: "Clear the field to restore the shipped prompt.", hintDescriptions: loc("\u6E05\u7A7A\u8BE5\u9879\u53EF\u6062\u590D\u5185\u7F6E\u63D0\u793A\u8BCD\u3002", "Clear the field to restore the shipped prompt.") }
    ]
  };
}
function registerJarvisTuiSection(ctx, ns) {
  const service = ctx.get?.("tuiSettingsSections");
  if (typeof service?.register !== "function") return () => {
  };
  try {
    const dispose = service.register(buildJarvisTuiSection(ns));
    return typeof dispose === "function" ? dispose : () => {
    };
  } catch {
    return () => {
    };
  }
}

// src/migration.ts
var LEGACY_TOOL_BAN_HINT = /Never call session_search|session_\* tool|list_mcp_resources/u;
async function migrateLegacyJarvisPrompt(settings, namespace, log = () => {
}) {
  if (settings?.describe === void 0 || settings.mutate === void 0) return "unavailable";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const descriptor = settings.describe().find((row) => row.ns === namespace);
      if (descriptor === void 0) return "unavailable";
      const value = descriptor.value;
      if (value === null || typeof value !== "object" || Array.isArray(value)) return "unchanged";
      const prompt = value.prompt;
      if (typeof prompt !== "string" || prompt.trim() === "") return "unchanged";
      if (!prompt.includes(LEGACY_JARVIS_TOOL_BAN_SENTENCE)) {
        if (LEGACY_TOOL_BAN_HINT.test(prompt)) {
          log("warn", "enpoi-jarvis: operator prompt still carries edited tool-ban prose; left untouched (not the verbatim shipped sentence)");
          return "drift-logged";
        }
        return "unchanged";
      }
      const trailing = `${LEGACY_JARVIS_TOOL_BAN_SENTENCE} `;
      const stripped = (prompt.includes(trailing) ? prompt.replace(trailing, "") : prompt.replace(LEGACY_JARVIS_TOOL_BAN_SENTENCE, "")).replace(/[ \t]{2,}/gu, " ").trim();
      await settings.mutate(namespace, [{ op: "set", path: ["prompt"], value: stripped }], descriptor.revision);
      log("info", "enpoi-jarvis: removed the legacy tool-ban sentence from the operator Jarvis prompt");
      return "stripped";
    } catch {
    }
  }
  log("warn", "enpoi-jarvis: prompt migration skipped after repeated settings conflicts");
  return "unavailable";
}
async function migrateLegacyJarvisMemoryPrompt(settings, namespace, log = () => {
}) {
  if (settings?.describe === void 0 || settings.mutate === void 0) return "unavailable";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const descriptor = settings.describe().find((row) => row.ns === namespace);
      if (descriptor === void 0) return "unavailable";
      const value = descriptor.value;
      if (value === null || typeof value !== "object" || Array.isArray(value)) return "unchanged";
      const prompt = value.prompt;
      if (typeof prompt !== "string" || prompt.trim() === "") return "unchanged";
      const rewritten = prompt.replace(/(?<!jarvis_)\bmemory_(save|search|get|confirm|rescind)\b/gu, "jarvis_memory_$1");
      if (rewritten === prompt) return "unchanged";
      await settings.mutate(namespace, [{ op: "set", path: ["prompt"], value: rewritten }], descriptor.revision);
      log("info", "enpoi-jarvis: updated legacy memory_* tool names in the operator Jarvis prompt to jarvis_memory_*");
      return "rewritten";
    } catch {
    }
  }
  log("warn", "enpoi-jarvis: memory prompt migration skipped after repeated settings conflicts");
  return "unavailable";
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
import { randomUUID as randomUUID4, timingSafeEqual } from "node:crypto";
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
function isRecord4(value) {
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
    await new Promise((resolve4, reject) => {
      server.once("error", reject);
      server.listen(this.options.port, this.options.host ?? "127.0.0.1", () => {
        resolve4();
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
      server === void 0 ? Promise.resolve() : new Promise((resolve4) => {
        server.close(() => {
          resolve4();
        });
        server.closeAllConnections?.();
      }),
      wss === void 0 ? Promise.resolve() : new Promise((resolve4) => {
        wss.close(() => {
          resolve4();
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
  /** Read a bounded JSON body; returns the decoded value or an error response status/body. */
  async readJson(req) {
    const chunks = [];
    let bytes = 0;
    try {
      for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        bytes += buffer.length;
        if (bytes > MAX_BODY) return { ok: false, status: 413, body: { ok: false, error: { code: "protocol/body-too-large", message: "request body is too large" } } };
        chunks.push(buffer);
      }
    } catch {
      return { ok: false, status: 400, body: { ok: false, error: { code: "protocol/invalid", message: "request body could not be read" } } };
    }
    try {
      return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
    } catch {
      return { ok: false, status: 400, body: { ok: false, error: { code: "protocol/invalid", message: "request body is not JSON" } } };
    }
  }
  async http(req, res) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    if (path === "/v1/embed" || path === "/v1/embed/status") {
      const embed = this.options.embed;
      if (embed === void 0) {
        respond(res, 503, { ok: false, error: { code: "embed/unavailable", message: "the embedding endpoint is not mounted" } });
        return;
      }
      if (!await this.authorized(req)) {
        respond(res, 401, { ok: false, error: { code: "auth/refused", message: "missing or invalid bearer" } });
        return;
      }
      if (path === "/v1/embed/status") {
        if (req.method !== "GET") {
          respond(res, 405, { ok: false, error: { code: "http/method", message: "GET required" } });
          return;
        }
        try {
          const warm = url.searchParams.get("warm") === "1" || url.searchParams.get("warm") === "true";
          const answer2 = await embed.status(warm);
          respond(res, answer2.status, answer2.body);
        } catch (error) {
          respond(res, 500, { ok: false, error: { code: "embed/internal", message: error instanceof Error ? error.message : String(error) } });
        }
        return;
      }
      if (req.method !== "POST") {
        respond(res, 405, { ok: false, error: { code: "http/method", message: "POST required" } });
        return;
      }
      const parsed = await this.readJson(req);
      if (!parsed.ok) {
        respond(res, parsed.status, parsed.body);
        return;
      }
      try {
        const answer2 = await embed.embed(parsed.value);
        respond(res, answer2.status, answer2.body);
      } catch (error) {
        respond(res, 500, { ok: false, error: { code: "embed/internal", message: error instanceof Error ? error.message : String(error) } });
      }
      return;
    }
    if (path === "/v1/tool.call" || path === "/v1/tools.list") {
      const allowGet = path === "/v1/tools.list" && req.method === "GET";
      if (!allowGet && req.method !== "POST") {
        respond(res, 405, { ok: false, error: { code: "http/method", message: path === "/v1/tools.list" ? "GET or POST required" : "POST required" } });
        return;
      }
      if (!await this.authorized(req)) {
        respond(res, 401, { ok: false, error: { code: "auth/refused", message: "missing or invalid bearer" } });
        return;
      }
      if (allowGet) {
        const requested = url.searchParams.get("requestId");
        const requestId2 = requested !== null && /^req_[0-9A-Za-z]{8,64}$/u.test(requested) ? requested : `req_get${randomUUID4().replaceAll("-", "").slice(0, 24)}`;
        try {
          const request = parseRequest({ type: "tools.list", requestId: requestId2 });
          respond(res, 200, await this.options.core.handle(request));
        } catch (error) {
          if (error instanceof ProtocolError) {
            respond(res, 400, { ok: false, error: { code: error.code, message: error.message } });
            return;
          }
          const message = error instanceof Error ? error.message : String(error);
          this.options.log?.(`[enpoi-jarvis] ${path} failed: ${message}`);
          respond(res, 500, { ok: false, error: { code: "tool/internal", message } });
        }
        return;
      }
      const parsed = await this.readJson(req);
      if (!parsed.ok) {
        respond(res, parsed.status, parsed.body);
        return;
      }
      const body = isRecord4(parsed.value) ? parsed.value : {};
      const requestIdRaw = typeof body.requestId === "string" ? body.requestId : void 0;
      const adapted = path === "/v1/tools.list" ? { type: "tools.list", requestId: body.requestId } : {
        ...body,
        type: "tool.call",
        ...body.arguments === void 0 ? { arguments: {} } : typeof body.arguments === "string" ? (() => {
          try {
            return { arguments: JSON.parse(body.arguments) };
          } catch {
            return { arguments: body.arguments };
          }
        })() : {},
        ...typeof body.runId === "number" || typeof body.runId === "bigint" ? { runId: String(body.runId) } : {}
      };
      try {
        const request = parseRequest(adapted, { ...this.options.goalMaxChars === void 0 ? {} : { goalMaxChars: this.options.goalMaxChars() } });
        const result = await this.options.core.handle(request);
        if (path === "/v1/tool.call") {
          const reply = result;
          const { type: _type, originalBytes: _originalBytes, ...hubReply } = reply;
          respond(res, 200, hubReply);
        } else {
          respond(res, 200, result);
        }
      } catch (error) {
        if (error instanceof ProtocolError) {
          if (path === "/v1/tool.call" && requestIdRaw !== void 0) {
            const message2 = bounded2(error.message);
            respond(res, 200, {
              requestId: requestIdRaw,
              ok: false,
              isError: true,
              content: [{ type: "text", text: message2 }],
              truncated: false,
              originalBytes: 0,
              durationMs: 0,
              error: { code: error.code, message: message2 }
            });
            return;
          }
          respond(res, 400, { ok: false, error: { code: error.code, message: error.message }, ...requestIdRaw === void 0 ? {} : { requestId: requestIdRaw } });
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        this.options.log?.(`[enpoi-jarvis] ${path} failed: ${message}`);
        respond(res, 500, { ok: false, error: { code: "tool/internal", message } });
      }
      return;
    }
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
      const request = parseRequest(decoded, { ...this.options.goalMaxChars === void 0 ? {} : { goalMaxChars: this.options.goalMaxChars() } });
      const result = await this.options.core.handle(request);
      respond(res, 200, result);
    } catch (error) {
      if (error instanceof ProtocolError) {
        if (error.code === "invalid_request" && error.details?.field !== void 0) {
          respond(res, 400, {
            ok: false,
            code: error.code,
            field: error.details.field,
            ...error.details.reason === void 0 ? {} : { reason: error.details.reason },
            ...error.details.limit === void 0 ? {} : { limit: error.details.limit },
            error: { code: error.code, message: error.message }
          });
          return;
        }
        const requestId3 = isRecord4(decoded) && typeof decoded.requestId === "string" ? decoded.requestId : void 0;
        if (requestId3 === void 0) {
          respond(res, 400, { ok: false, error: { code: error.code, message: error.message } });
          return;
        }
        const ack = { type: "ack", requestId: requestId3, status: "rejected", reason: bounded2(error.message) };
        respond(res, 200, ack);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.options.log?.(`[enpoi-jarvis] protocol request failed: ${message}`);
      const requestId2 = isRecord4(decoded) && typeof decoded.requestId === "string" ? decoded.requestId : void 0;
      if (requestId2 === void 0) {
        respond(res, 500, { ok: false, error: { code: "worker/internal", message } });
        return;
      }
      respond(res, 200, { type: "ack", requestId: requestId2, status: "rejected", reason: bounded2(message) });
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
function bounded2(reason) {
  const clean = reason.replaceAll("\n", " ").replaceAll("\r", " ").trim();
  return clean.length > 400 ? clean.slice(0, 400) : clean.length === 0 ? "rejected" : clean;
}

// src/peer-events.ts
function peerSessionChangedEvent(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return void 0;
  const change = raw;
  if (typeof change.alias !== "string" || change.alias === "") return void 0;
  if (typeof change.status !== "string" || change.status === "") return void 0;
  if (typeof change.settlement !== "string" || change.settlement === "") return void 0;
  const error = change.error !== null && typeof change.error === "object" && typeof change.error.code === "string" ? { code: change.error.code.slice(0, 64), message: String(change.error.message ?? "").slice(0, 1e3) || "peer session failed" } : void 0;
  return {
    type: "session.changed",
    alias: change.alias.slice(0, 128),
    ...typeof change.sessionId === "string" && change.sessionId !== "" ? { sessionId: change.sessionId.slice(0, 128) } : {},
    ...typeof change.requestId === "string" && change.requestId !== "" ? { requestId: change.requestId.slice(0, 264) } : {},
    ...change.created === true ? { created: true } : {},
    status: change.status.slice(0, 64),
    settlement: change.settlement.slice(0, 64),
    ...typeof change.answer === "string" && change.answer !== "" ? { answer: change.answer.slice(0, 4e3) } : {},
    ...error === void 0 ? {} : { error },
    at: typeof change.at === "string" && change.at !== "" ? change.at : (/* @__PURE__ */ new Date()).toISOString()
  };
}
function forwardPeerSessionChanged(sink, enabled, raw) {
  if (enabled !== true || sink === void 0) return false;
  const event = peerSessionChangedEvent(raw);
  if (event === void 0) return false;
  sink.emit(event);
  return true;
}

// src/session-executor.ts
import { randomUUID as randomUUID5 } from "node:crypto";
var JOB_MARKER = /^\[JARVIS-JOB ([A-Za-z0-9][A-Za-z0-9._:-]{0,127}) ([0-9]{1,16})\]\n?/u;
var TERMINAL_STATES = /* @__PURE__ */ new Set(["done", "failed", "cancelled", "budget", "interrupted"]);
var MAX_TRACKED_TEXTS = 200;
function contextKey(entry) {
  return `${entry.kind}\0${entry.value}`;
}
function runToolContext(name2, args, settings) {
  const keys2 = /* @__PURE__ */ new Set();
  try {
    const argumentOnly = extractContext({ name: name2, args, extractors: settings.extractors, tlds: settings.tlds });
    for (const entry of argumentOnly) keys2.add(contextKey(entry));
  } catch {
  }
  return keys2;
}
function textOf(content) {
  if (content === void 0) return "";
  return content.filter((block) => block.type === "text" && typeof block.text === "string").map((block) => block.text ?? "").join("\n");
}
function isTerminal(state) {
  return TERMINAL_STATES.has(state);
}
function explicitRouteFallbackAllowed(job) {
  if (job === void 0) return false;
  const allowValue = (value, depth = 0) => {
    if (depth > 2) return false;
    if (value === true) return true;
    if (typeof value === "string") return ["allow", "allowed", "true", "explicit"].includes(value.trim().toLowerCase());
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const record = value;
      return allowValue(record.allowed ?? record.enabled ?? record.mode ?? record.policy, depth + 1);
    }
    return false;
  };
  const sources = [job.context, job];
  const keys2 = [
    "routeFallback",
    "allowRouteFallback",
    "fallbackAllowed",
    "allowFallback",
    "fallback",
    "routeFallbackPolicy",
    "fallbackPolicy"
  ];
  for (const source of sources) {
    if (source === null || typeof source !== "object" || Array.isArray(source)) continue;
    const record = source;
    for (const key of keys2) {
      if (key in record && allowValue(record[key])) return true;
    }
  }
  return false;
}
var SessionExecutor = class {
  constructor(ctx, options) {
    this.ctx = ctx;
    this.options = options;
  }
  hooks;
  /** Root job session and tracked sub-agent sessions mapped to their job. */
  jobBySession = /* @__PURE__ */ new Map();
  /** Root session per job. */
  sessionByJob = /* @__PURE__ */ new Map();
  /** The prompt requestId of a dispatched job whose turn has not been admitted yet. */
  pendingPromptByJob = /* @__PURE__ */ new Map();
  /** Steer prompt requestId → jobId, until the durable user/message admits it. */
  steerRequests = /* @__PURE__ */ new Map();
  startedJobs = /* @__PURE__ */ new Set();
  disposers = [];
  textByJob = /* @__PURE__ */ new Map();
  budgets = /* @__PURE__ */ new Map();
  shellCallsByJob = /* @__PURE__ */ new Map();
  subagentInfo = /* @__PURE__ */ new Map();
  notesDedupe = new NotesDedupe();
  routeRefusals = /* @__PURE__ */ new Map();
  declaredEffectByJob = /* @__PURE__ */ new Map();
  providerAttempts = /* @__PURE__ */ new Map();
  providerFailureByJob = /* @__PURE__ */ new Map();
  traces = /* @__PURE__ */ new Map();
  usages = /* @__PURE__ */ new Map();
  traceSlots = /* @__PURE__ */ new WeakMap();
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
      const parentJob = this.jobBySession.get(info.parentSessionId);
      if (parentJob === void 0) return;
      const job = this.options.stateOf(parentJob.jobId) ?? parentJob;
      if (isTerminal(job.state)) return;
      const role = info.role ?? info.label ?? "sub-agent";
      this.jobBySession.set(info.id, job);
      this.subagentInfo.set(info.id, { id: info.id, role, label: info.label ?? role, jobId: job.jobId });
      if (this.hooks !== void 0) {
        this.hooks.event({
          type: "job.progress",
          jobId: job.jobId,
          fence: job.fence,
          text: `Delegated to ${role}.`
        });
        this.hooks.event({
          type: "job.activity",
          jobId: job.jobId,
          fence: job.fence,
          kind: "subagent",
          label: info.label ?? role,
          sessionId: info.id
        });
      }
    });
    if (subagentStart !== void 0) this.disposers.push(subagentStart);
    const subagentEnd = on("subagent/end", (info) => {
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
    const preNotes = on("tools/pre-execute", async (exec, next) => {
      const job = this.jobForSession(toolSessionId(exec));
      if (job !== void 0) {
        try {
          const seq = this.traceRecorder(job.jobId).begin(exec.name);
          this.traceSlots.set(exec, { jobId: job.jobId, seq, startedAt: Date.now() });
        } catch {
        }
      }
      return next();
    });
    if (preNotes !== void 0) this.disposers.push(preNotes);
    const postNotes = on("tools/post-execute", async (exec, result, next) => {
      const decision = await next();
      const job = this.jobForSession(toolSessionId(exec));
      if (job === void 0) return decision;
      try {
        const settings = resolveNotesSettings(this.options.notes?.());
        const resultText = contentText(result.content);
        const context2 = callContext({ name: exec.name, args: exec.arguments, resultText }, settings);
        const triggered = runToolContext(exec.name, exec.arguments, settings);
        const sourced = context2.map((entry) => ({
          ...entry,
          source: triggered.has(contextKey(entry)) ? "tool-arguments" : "tool-result"
        }));
        const slot = this.traceSlots.get(exec);
        const startedAt = slot?.jobId === job.jobId ? slot.startedAt : Date.now();
        const durationMs = Math.max(0, Date.now() - startedAt);
        const outcome = result.isError === true || decision?.kind === "block" ? "error" : "ok";
        const recorder = this.traceRecorder(job.jobId);
        if (slot !== void 0 && slot.jobId === job.jobId) recorder.complete(slot.seq, { context: context2, outcome, durationMs });
        else recorder.complete(recorder.begin(exec.name), { context: context2, outcome, durationMs });
        if (settings.enabled) {
          const sessionId = this.sessionByJob.get(job.jobId) ?? job.sessionId ?? toolSessionId(exec);
          await this.injectNotes(job, exec, sourced, settings, sessionId);
        }
      } catch (error) {
        this.options.log?.(`[enpoi-jarvis] notes/trace hook failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return decision;
    });
    if (postNotes !== void 0) this.disposers.push(postNotes);
    if (this.options.forwardAsks !== false) {
      const approval = on("approval/request", (request, next) => this.onApproval(request, next));
      if (approval !== void 0) this.disposers.push(approval);
      const question = on("user-questions/request", (request, next) => this.onQuestion(request, next));
      if (question !== void 0) this.disposers.push(question);
    }
  }
  async start(job) {
    const state = this.options.stateOf(job.jobId);
    if (state === void 0 || isTerminal(state.state)) return;
    if (this.options.cwd.length === 0) throw new Error("the Jarvis workspace path is empty");
    if (this.sessionByJob.has(job.jobId)) return;
    const created = await this.controller.create({ cwd: this.options.cwd, agentPreset: this.options.presetId });
    const sessionId = created.sessionId;
    const agents = this.ctx.get("agents");
    if (agents?.get !== void 0 && agents.get(sessionId) === void 0) {
      this.options.log?.("[enpoi-jarvis] job session was created but is not live yet");
    }
    this.seedFullAccess(sessionId);
    this.notesDedupe.forget(job.jobId);
    this.traces.delete(job.jobId);
    this.usages.delete(job.jobId);
    this.providerAttempts.delete(job.jobId);
    this.providerFailureByJob.delete(job.jobId);
    this.sessionByJob.set(job.jobId, sessionId);
    this.jobBySession.set(sessionId, job);
    if (isTerminal((this.options.stateOf(job.jobId) ?? job).state)) {
      this.forgetJob(job.jobId);
      try {
        this.controller.cancel({ sessionId, intent: "stop-all" });
      } catch {
      }
      return;
    }
    this.routeRefusals.delete(job.jobId);
    await this.applyRoute(sessionId, job);
    if (this.routeRefusals.has(job.jobId) && !explicitRouteFallbackAllowed(job)) {
      this.refuseJobStart(job, sessionId);
      return;
    }
    try {
      await this.options.onJobStart?.(job);
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] job-start hook failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (isTerminal((this.options.stateOf(job.jobId) ?? job).state)) {
      this.forgetJob(job.jobId);
      try {
        this.controller.cancel({ sessionId, intent: "stop-all" });
      } catch {
      }
      return;
    }
    const notesSettings = resolveNotesSettings(this.options.notes?.());
    if (notesSettings.enabled) {
      const known = extractKnownContext({ goal: job.goal, context: job.context, job, extractors: notesSettings.extractors, tlds: notesSettings.tlds });
      if (known.length > 0) {
        try {
          await this.preflightNotes(job, sessionId, notesSettings, known);
        } catch (error) {
          this.options.log?.(`[enpoi-jarvis] notes preflight failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    if (isTerminal((this.options.stateOf(job.jobId) ?? job).state)) {
      this.forgetJob(job.jobId);
      try {
        this.controller.cancel({ sessionId, intent: "stop-all" });
      } catch {
      }
      return;
    }
    const brief = contextText(job.context);
    const text2 = [
      `[JARVIS-JOB ${job.jobId} ${String(job.fence)}]`,
      ...brief.length === 0 ? [] : [`Hub context:
${brief}`],
      job.goal
    ].join("\n");
    const requestId2 = `jarvis-${job.jobId}-${String(job.fence)}-${randomUUID5()}`;
    this.pendingPromptByJob.set(job.jobId, { sessionId, requestId: requestId2 });
    try {
      await this.controller.prompt({
        requestId: requestId2,
        sessionId,
        mode: "queue",
        content: [{ type: "text", text: text2 }]
      }, AbortSignal.timeout(3e4));
    } catch (error) {
      this.pendingPromptByJob.delete(job.jobId);
      this.forgetJob(job.jobId);
      throw error;
    }
    this.attachBudget(job, sessionId);
    this.options.log?.(`[enpoi-jarvis] queued job ${job.jobId} fence ${String(job.fence)} in session ${sessionId}`);
  }
  /** Attach the generic harness budget seam to one job session when it is composed. */
  attachBudget(job, sessionId) {
    if (this.budgets.has(job.jobId) || this.options.limitsFor === void 0) return;
    const service = this.ctx.get("sessionBudgets");
    if (service?.attach === void 0) return;
    const agents = this.ctx.get("agents");
    const sessions = this.ctx.get("sessions");
    const session = agents?.get?.(sessionId)?.session ?? sessions?.get?.(sessionId);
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
  /** Detailed cross-tree usage aggregate for one job (behind resultUsageDetail). */
  usageFor(jobId2) {
    return this.usages.get(jobId2)?.detail(this.options.prices?.() ?? {});
  }
  /** Bounded ordered tool-call trace for one job (behind resultTrace). */
  traceFor(jobId2) {
    const trace = this.traces.get(jobId2)?.snapshot() ?? [];
    return trace.slice(-Math.max(1, Math.min(200, Math.floor(this.options.trace?.()?.maxEntries ?? 200))));
  }
  traceRecorder(jobId2) {
    let recorder = this.traces.get(jobId2);
    if (recorder === void 0) {
      const max = Math.max(1, Math.min(200, Math.floor(this.options.trace?.()?.maxEntries ?? 200)));
      recorder = new TraceRecorder(max);
      this.traces.set(jobId2, recorder);
      pruneMap(this.traces, 200);
    }
    return recorder;
  }
  usageAccumulator(jobId2) {
    let acc = this.usages.get(jobId2);
    if (acc === void 0) {
      acc = new UsageAccumulator();
      this.usages.set(jobId2, acc);
      pruneMap(this.usages, 200);
    }
    return acc;
  }
  /** Call hub `notes_for` for new context triggers and inject logged notes next step. */
  async injectNotes(job, exec, context2, settings, sessionId) {
    if (this.notesDedupe.claim(job.jobId, context2) === void 0) return;
    const tools = this.ctx.get("tools");
    const agent = exec.agent;
    if (agent === void 0 || typeof agent.inject !== "function") return;
    if (!notesToolAvailable(tools, agent)) return;
    const result = await callHubNotesFor({
      tools,
      agent,
      context: context2,
      tool: exec.name,
      jobId: job.jobId,
      timeoutMs: settings.timeoutMs
    });
    await this.deliverNotes({ job, agent, context: context2, result, settings, tool: exec.name, ...sessionId === void 0 ? {} : { sessionId } });
  }
  /** Recent session agent for preflight injection before the first prompt. */
  agentForSession(sessionId) {
    try {
      const agents = this.ctx.get("agents");
      const agent = agents?.get?.(sessionId);
      return agent !== null && typeof agent === "object" ? agent : void 0;
    } catch {
      return void 0;
    }
  }
  /**
   * Known-context preflight before the first model step: derive bounded refs
   * from the submitted goal/context through the extractor table and query the
   * hub once. Fail open, deduped per job, and never blocks the prompt beyond
   * the bounded notes timeout.
   */
  async preflightNotes(job, sessionId, settings, known) {
    if (known.length === 0) return;
    const agent = this.agentForSession(sessionId);
    if (agent === void 0 || typeof agent.inject !== "function") return;
    const tools = this.ctx.get("tools");
    if (!notesToolAvailable(tools, agent)) return;
    if (this.notesDedupe.claim(job.jobId, known) === void 0) return;
    const result = await callHubNotesFor({
      tools,
      agent,
      context: known,
      tool: HUB_PREFLIGHT_TOOL,
      jobId: job.jobId,
      timeoutMs: settings.timeoutMs
    });
    await this.deliverNotes({ job, agent, context: known, result, settings, tool: HUB_PREFLIGHT_TOOL, sessionId });
  }
  /** Dedupe/render/inject one notes result and record attempted/matched/delivered receipt. */
  async deliverNotes(input) {
    const { job, agent, context: context2, result, settings, tool, sessionId } = input;
    let deliveredNotes = [];
    if (result.supported && result.notes.length > 0) {
      const unseen = this.notesDedupe.unseen(job.jobId, result.notes);
      const rendered = unseen.length === 0 ? void 0 : renderNotes(unseen, { tokenBudget: settings.tokenBudget, maxNotes: settings.maxNotes, tool });
      if (rendered !== void 0 && typeof agent.inject === "function") {
        try {
          agent.inject(notesMessage(rendered.text));
          deliveredNotes = rendered.notes;
        } catch (error) {
          this.options.log?.(`[enpoi-jarvis] notes injection failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    const idsOf = (notes) => notes.map((note) => note.id).filter((id) => id !== void 0 && id !== "");
    recordNotesReceipt({
      jobId: job.jobId,
      ...sessionId === void 0 ? {} : { sessionId },
      tool,
      context: context2,
      supported: result.supported,
      matched: result.notes.length,
      matchedIds: idsOf(result.notes),
      delivered: deliveredNotes.length,
      deliveredIds: idsOf(deliveredNotes),
      trimmed: Math.max(0, result.notes.length - deliveredNotes.length)
    });
  }
  /** Refuse a job before its prompt because an explicit requested route was refused. */
  refuseJobStart(job, sessionId) {
    const reason = this.routeRefusals.get(job.jobId) ?? "requested route refused";
    const summary = `Job refused before start: ${reason}. No fallback route was selected because the submit did not explicitly allow route fallback.`;
    this.options.log?.(`[enpoi-jarvis] job ${job.jobId} refused before start: ${reason}`);
    this.pendingPromptByJob.delete(job.jobId);
    this.forgetJob(job.jobId);
    try {
      this.controller.cancel({ sessionId, intent: "stop-all" });
    } catch {
    }
    if (this.hooks === void 0) throw new Error(reason);
    this.hooks.turnEnd(job.jobId, "failed", summary, void 0);
  }
  async steer(job, text2) {
    const sessionId = this.sessionByJob.get(job.jobId) ?? job.sessionId;
    if (sessionId === void 0) throw new Error("steering was refused: the job session is not running");
    const requestId2 = `jarvis-steer-${job.jobId}-${randomUUID5()}`;
    this.steerRequests.set(requestId2, job.jobId);
    try {
      await this.controller.prompt({
        requestId: requestId2,
        sessionId,
        mode: "steer",
        content: [{ type: "text", text: text2 }]
      }, AbortSignal.timeout(15e3));
    } catch (error) {
      this.steerRequests.delete(requestId2);
      throw new Error(`steering was refused: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  async cancel(job, reason) {
    const sessionId = this.sessionByJob.get(job.jobId) ?? job.sessionId;
    if (sessionId === void 0) return;
    const pending = this.pendingPromptByJob.get(job.jobId);
    if (pending !== void 0 && pending.sessionId === sessionId) {
      if (await this.removeQueued(sessionId, pending.requestId)) {
        this.options.log?.(`[enpoi-jarvis] removed queued job ${job.jobId} (${reason})`);
        this.forgetJob(job.jobId);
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
  /** Find and remove one still-queued prompt by its requestId in one session's inbox. */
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
  /** Root live session id of one job (tracked session or the stored ledger session). */
  sessionForJob(jobId2) {
    return this.sessionByJob.get(jobId2) ?? this.options.stateOf(jobId2)?.sessionId;
  }
  /**
   * Prepare a non-job Jarvis session (the hidden automation runner) with the
   * same full-access seed and route a job session receives.
   */
  async seedRunnerSession(sessionId) {
    this.seedFullAccess(sessionId);
    await this.applyRoute(sessionId, void 0);
  }
  /** The job a tracked Jarvis session (root or sub-agent) is working on, for per-call MCP headers. */
  jobForSession(sessionId) {
    if (sessionId === void 0) return void 0;
    return this.jobBySession.get(sessionId);
  }
  /** Whether a session belongs to this plugin (a job session or a tracked child). */
  tracks(sessionId) {
    return sessionId !== void 0 && this.jobBySession.has(sessionId);
  }
  status() {
    const active = [...this.sessionByJob.entries()].filter(([jobId2]) => {
      const job = this.options.stateOf(jobId2);
      return job !== void 0 && !isTerminal(job.state);
    });
    const subagents = [...this.subagentInfo.values()];
    if (active.length === 0) return { sessionId: null, state: "idle", activeSubagents: subagents.length, subagents };
    let state = "running";
    let preferred;
    for (const [, sessionId] of active) {
      preferred ??= sessionId;
      try {
        const execution = this.controller.executionState?.({ sessionId });
        if (execution === void 0) continue;
        if (execution.latch === "waiting_approval") state = "waiting_approval";
        else if (execution.latch === "waiting_subagents" && state === "running") state = "waiting_subagents";
      } catch {
      }
    }
    return { sessionId: preferred ?? null, state, activeSubagents: subagents.length, subagents };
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
  /**
   * Full-access Jarvis preset: each job session runs with danger-full-access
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
   * Kept for the live preset/roles reload call site. Job sessions are created
   * fresh for every job, so a preset revision change never binds an existing
   * long-lived session; there is nothing to recycle.
   */
  resetOrchestratorIfIdle() {
  }
  async applyRoute(sessionId, job) {
    const configured = this.options.route();
    const requested = job !== void 0 && typeof job.route === "string" && job.route.trim() !== "" ? job.route.trim() : void 0;
    let configuredFailure;
    let requestedRefused = false;
    if (requested !== void 0) {
      const overrideAllowed = typeof this.options.hubRouteOverride === "function" ? this.options.hubRouteOverride() : this.options.hubRouteOverride !== false;
      if (!overrideAllowed) {
        this.refuseRoute(job, sessionId, `requested route "${requested}" refused: hubRouteOverride is false`);
        requestedRefused = true;
      } else {
        const resolution2 = await resolveRouteReference(this.ctx, requested);
        if (!resolution2.ok) {
          this.refuseRoute(job, sessionId, `requested route "${requested}" refused: ${resolution2.reason}`);
          requestedRefused = true;
        } else {
          const rawAllowed = this.options.allowedRoutes;
          const allowed = typeof rawAllowed === "function" ? rawAllowed() : rawAllowed ?? [];
          if (!routeAllowedByPatterns(requested, allowed, resolution2)) {
            this.refuseRoute(job, sessionId, `requested route "${requested}" refused: not in allowedRoutes`);
            requestedRefused = true;
          } else if (await this.selectRoute(sessionId, resolution2)) {
            return;
          } else {
            this.refuseRoute(job, sessionId, `requested route "${requested}" refused: the session controller rejected the route`);
            requestedRefused = true;
          }
        }
      }
    }
    if (requestedRefused && (job === void 0 || !explicitRouteFallbackAllowed(job))) return;
    if (configured === null || configured.trim() === "" || configured.trim() === "default" || configured.trim() === "inherit") return;
    const configuredRef = configured.trim();
    const resolution = await resolveRouteReference(this.ctx, configuredRef);
    if (!resolution.ok) {
      configuredFailure = resolution.reason;
    } else if (await this.selectRoute(sessionId, resolution)) {
      return;
    } else {
      configuredFailure = "the session controller rejected the route";
    }
    if (configuredFailure !== void 0) {
      const message = `configured job route "${configuredRef}" is stale/unusable: ${configuredFailure}; falling through to the session default (${job === void 0 ? "runner session" : `job ${job.jobId}`})`;
      reportRouteDiagnostic(this.ctx, "model-routes/stale-route", message, this.options.log);
      if (job !== void 0 && this.hooks !== void 0) {
        this.hooks.event({ type: "job.activity", jobId: job.jobId, fence: job.fence, kind: "route.stale", label: message, sessionId });
      }
    }
  }
  /** Select one resolved route on a session; false when selectModel is unavailable or refuses it. */
  async selectRoute(sessionId, route) {
    if (this.controller.selectModel === void 0) return false;
    try {
      await this.controller.selectModel({
        sessionId,
        provider: route.provider,
        model: route.model,
        persistDefault: false,
        ...route.chain === void 0 ? {} : { chain: route.chain },
        ...route.effort === void 0 ? {} : { reasoningEffort: route.effort }
      });
      return true;
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] job route "${route.route}" was refused: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
  /** Record one refused hub-requested route and surface it as activity + result note. */
  refuseRoute(job, sessionId, reason) {
    this.options.log?.(`[enpoi-jarvis] ${reason}`);
    if (job === void 0) return;
    this.routeRefusals.set(job.jobId, reason);
    while (this.routeRefusals.size > 500) {
      const oldest = this.routeRefusals.keys().next().value;
      if (oldest === void 0) break;
      this.routeRefusals.delete(oldest);
    }
    if (this.hooks !== void 0) {
      this.hooks.event({ type: "job.activity", jobId: job.jobId, fence: job.fence, kind: "route.refused", label: reason, sessionId });
    }
  }
  /** Route refusal note for job.result (empty when none). */
  routeRefusal(jobId2) {
    return this.routeRefusals.get(jobId2);
  }
  /** Provider/route failure summary when every route failed (doc 120 D1). */
  providerFailure(jobId2) {
    return this.providerFailureByJob.get(jobId2);
  }
  /** Record one durable provider-attempt failure (bounded per job). */
  recordProviderAttempt(jobId2, raw) {
    if (typeof raw !== "object" || raw === null) return;
    const data = raw;
    const provider = typeof data.provider === "string" ? data.provider : "";
    const model = typeof data.model === "string" ? data.model : "";
    const code = typeof data.code === "string" ? data.code : "UNKNOWN";
    const message = typeof data.message === "string" ? data.message.replace(/\s+/gu, " ").trim().slice(0, 300) : "";
    const next = typeof data.next === "object" && data.next !== null ? (() => {
      const row = data.next;
      return typeof row.provider === "string" && typeof row.model === "string" ? `${row.provider}/${row.model}` : typeof row.identity === "string" ? row.identity : "";
    })() : "";
    const label = `${provider === "" ? "provider" : provider}/${model === "" ? "model" : model}`;
    const line = `${label}: ${code}${message === "" ? "" : ` (${message})`}${next === "" ? "" : ` \u2192 ${next}`}`;
    const list = this.providerAttempts.get(jobId2) ?? [];
    list.push(line.length > 400 ? `${line.slice(0, 399)}\u2026` : line);
    if (list.length > 8) list.splice(0, list.length - 8);
    this.providerAttempts.set(jobId2, list);
    while (this.providerAttempts.size > 500) {
      const oldest = this.providerAttempts.keys().next().value;
      if (oldest === void 0) break;
      this.providerAttempts.delete(oldest);
    }
  }
  /** Whether one LlmFailure-like error names a provider/route failure rather than a tool or harness bug. */
  isProviderFailure(error) {
    if (typeof error !== "object" || error === null) return false;
    const outer = error;
    const row = typeof outer.failure === "object" && outer.failure !== null ? outer.failure : outer;
    const code = typeof row.code === "string" ? row.code : "";
    if (code === "TOOL_ACTIVATION_FAILED" || code === "UNKNOWN") return false;
    if ([
      "MODEL_CHAIN_EXHAUSTED",
      "PROVIDER_POOL_EXHAUSTED",
      "TIMEOUT",
      "IDLE_TIMEOUT",
      "EMPTY_RESPONSE",
      "STREAM_CUT",
      "STREAM_CLOSED",
      "MALFORMED_RESPONSE",
      "INVALID_RESPONSE",
      "RATE_LIMIT",
      "SERVER",
      "TRANSPORT",
      "AUTH",
      "QUOTA",
      "ACCOUNT_QUOTA",
      "ENTITLEMENT_GATED",
      "FREE_TIER_GATED",
      "POLICY_REFUSAL",
      "CONTENT_REFUSED",
      "UPSTREAM"
    ].includes(code)) return true;
    if (/PROVIDER|ROUTE|CHAIN|POOL|TIMEOUT|EMPTY|STREAM|TRANSPORT|UPSTREAM|RATE|QUOTA|AUTH|SERVER|IDLE/i.test(code)) return true;
    if (typeof row.pool === "object" && row.pool !== null) return true;
    const message = typeof row.message === "string" ? row.message : "";
    return /exhausted|all routes|provider.*(unavailable|failed|timeout)|timed? ?out|idle timeout|empty (response|answer)|connection error/i.test(message);
  }
  /** Render the unified LlmFailure.pool summary (category/scope + attempts). */
  formatPoolFailure(pool) {
    if (typeof pool !== "object" || pool === null) return "";
    const raw = pool;
    const category = typeof raw.category === "string" ? raw.category : "";
    const scope = typeof raw.scope === "string" ? raw.scope : "";
    const attempts = Array.isArray(raw.attempts) ? raw.attempts : [];
    const rows = [];
    for (const item of attempts.slice(0, 8)) {
      if (typeof item !== "object" || item === null) continue;
      const record = item;
      const identity = typeof record.identity === "string" ? record.identity : "identity";
      const kind = typeof record.category === "string" ? record.category : "unknown";
      const detail = typeof record.detail === "string" ? record.detail.replace(/\s+/gu, " ").trim().slice(0, 160) : "";
      rows.push(`${identity}: ${kind}${detail === "" ? "" : ` (${detail})`}`);
    }
    if (category === "" && rows.length === 0) return "";
    const head = `pool ${category === "" ? "unknown" : category}/${scope === "" ? "unknown" : scope}`;
    return rows.length === 0 ? head : `${head}: ${rows.join(", ")}`;
  }
  /** Build and store the provider failure summary for one failed turn (doc 120 D1). */
  recordProviderFailure(jobId2, error) {
    const attempts = this.providerAttempts.get(jobId2) ?? [];
    const outer = typeof error === "object" && error !== null ? error : {};
    const row = typeof outer.failure === "object" && outer.failure !== null ? outer.failure : outer;
    const code = typeof row.code === "string" ? row.code : "UNKNOWN";
    const message = typeof row.message === "string" ? row.message.replace(/\s+/gu, " ").trim().slice(0, 400) : "";
    const provider = typeof row.provider === "string" ? row.provider : "";
    const model = typeof row.model === "string" ? row.model : "";
    const route = provider === "" && model === "" ? "" : `${provider === "" ? "provider" : provider}/${model === "" ? "model" : model} `;
    const pool = this.formatPoolFailure(row.pool);
    const final = `${route}${code}${message === "" ? "" : `: ${message}`}${pool === "" ? "" : ` [${pool}]`}`;
    const parts = [...attempts.slice(-4)];
    if (!parts.some((part) => part.includes(code))) parts.push(`final: ${final}`);
    else parts.push(`final: ${route}${code}${pool === "" ? "" : ` [${pool}]`}`);
    const summary = parts.join("; ");
    this.providerFailureByJob.set(jobId2, {
      summary: summary.length > 1e3 ? `${summary.slice(0, 999)}\u2026` : summary,
      everyRouteFailed: true
    });
    while (this.providerFailureByJob.size > 500) {
      const oldest = this.providerFailureByJob.keys().next().value;
      if (oldest === void 0) break;
      this.providerFailureByJob.delete(oldest);
    }
  }
  /** Explicit effects declaration from the model's final answer, when present. */
  declaredEffects(jobId2) {
    return this.declaredEffectByJob.get(jobId2);
  }
  /** Route one session event to the job it belongs to. */
  onSessionEvent(sessionId, event) {
    const hooks = this.hooks;
    if (hooks === void 0) return;
    if (event.type === "user/message") {
      const data = event.data;
      const rpcId = typeof data.source?.rpcId === "string" ? data.source.rpcId : void 0;
      if (rpcId !== void 0) {
        const steerJobId = this.steerRequests.get(rpcId);
        if (steerJobId !== void 0) {
          this.steerRequests.delete(rpcId);
          const tracked = this.jobBySession.get(sessionId);
          const job2 = tracked?.jobId === steerJobId ? tracked : this.options.stateOf(steerJobId);
          if (job2 !== void 0) {
            hooks.event({
              type: "job.activity",
              jobId: job2.jobId,
              fence: job2.fence,
              kind: "steer.received",
              label: "steer received",
              sessionId,
              requestId: rpcId
            });
          }
        }
      }
      const text2 = textOf(data.content);
      const match = JOB_MARKER.exec(text2);
      if (match !== null) {
        const jobId2 = match[1] ?? "";
        const fence2 = Number(match[2]);
        const job2 = this.options.stateOf(jobId2);
        if (job2 === void 0 || job2.fence !== fence2) return;
        const expected = this.sessionByJob.get(jobId2);
        if (expected !== void 0 && expected !== sessionId) return;
        if (isTerminal(job2.state)) {
          try {
            this.controller.cancel({ sessionId, intent: "stop-all" });
          } catch {
          }
          this.forgetJob(jobId2);
          return;
        }
        this.jobBySession.set(sessionId, job2);
        if (!this.startedJobs.has(jobId2)) {
          this.startedJobs.add(jobId2);
          this.pendingPromptByJob.delete(jobId2);
          this.textByJob.set(jobId2, "");
          this.pruneTexts();
          this.shellCallsByJob.set(jobId2, 0);
          this.attachBudget(job2, sessionId);
          hooks.started(jobId2, sessionId);
          hooks.event({ type: "job.progress", jobId: jobId2, fence: job2.fence, text: "Working on the job." });
        }
        return;
      }
    }
    const job = this.jobBySession.get(sessionId);
    if (job === void 0) return;
    switch (event.type) {
      case "llm/attempt-failed": {
        this.recordProviderAttempt(job.jobId, event.data);
        return;
      }
      case "tool/call": {
        const data = event.data;
        hooks.event({ type: "job.progress", jobId: job.jobId, fence: job.fence, text: `Using ${data.name}.` });
        hooks.event({ type: "job.activity", jobId: job.jobId, fence: job.fence, kind: "tool", label: data.name, sessionId });
        const parsedArgs = parseToolArguments(data.arguments);
        const readOnlyHint = this.toolReadOnlyHint(data.name, sessionId);
        this.noteToolCall(job.jobId, data.name, {
          ...parsedArgs === void 0 ? {} : { arguments: parsedArgs },
          ...readOnlyHint === void 0 ? {} : { readOnlyHint }
        });
        return;
      }
      case "quota/parked":
      case "quota/resumed": {
        if (this.options.quotaActivity?.() !== true) return;
        const data = event.data;
        const provider = typeof data.provider === "string" ? data.provider : "provider";
        const model = typeof data.model === "string" ? data.model : "model";
        const resetAt = typeof data.resetAt === "number" && Number.isFinite(data.resetAt) ? data.resetAt : void 0;
        const kind = event.type === "quota/parked" ? "quota.parked" : "quota.resumed";
        hooks.event({
          type: "job.activity",
          jobId: job.jobId,
          fence: job.fence,
          kind,
          label: `${event.type === "quota/parked" ? "waiting for quota reset of" : "resumed after quota reset of"} ${provider}/${model}`,
          sessionId,
          ...resetAt === void 0 ? {} : { resetAt }
        });
        return;
      }
      case "assistant/message": {
        const data = event.data;
        const text2 = textOf(data.message.content);
        if (text2.length > 0) {
          this.textByJob.set(job.jobId, text2);
          const declared = parseDeclaredEffect(text2);
          if (declared !== void 0) {
            this.declaredEffectByJob.set(job.jobId, declared);
            while (this.declaredEffectByJob.size > 500) {
              const oldest = this.declaredEffectByJob.keys().next().value;
              if (oldest === void 0) break;
              this.declaredEffectByJob.delete(oldest);
            }
          }
          this.pruneTexts();
        }
        const usage = data.usage;
        if (usage !== void 0) {
          const tokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
          hooks.usage(job.jobId, tokens);
          const source = data.message.source;
          this.usageAccumulator(job.jobId).add(usage, {
            ...typeof source?.provider === "string" ? { provider: source.provider } : {},
            ...typeof source?.model === "string" ? { model: source.model } : {}
          });
        }
        hooks.event({ type: "job.activity", jobId: job.jobId, fence: job.fence, kind: "model", label: "model response", sessionId });
        return;
      }
      case "turn/end": {
        if (this.sessionByJob.get(job.jobId) !== sessionId) return;
        const data = event.data;
        const kind = data.reason.kind;
        const budget = this.budgets.get(job.jobId);
        const budgetTerminal = budget?.read().terminal === "budget";
        const status = budgetTerminal ? "budget" : kind === "completed" ? "done" : kind === "aborted" ? "cancelled" : kind === "interrupted" ? "interrupted" : "failed";
        if (!budgetTerminal && status !== "done" && status !== "interrupted" && data.reason.error !== void 0 && this.isProviderFailure(data.reason.error)) {
          this.recordProviderFailure(job.jobId, data.reason.error);
        } else if (!budgetTerminal && status === "failed" && (this.providerAttempts.get(job.jobId)?.length ?? 0) > 0) {
          this.recordProviderFailure(job.jobId, { code: "PROVIDER_UNAVAILABLE", message: "model route failed after retries" });
        }
        const text2 = this.textByJob.get(job.jobId) ?? "";
        const summary = summarize(text2, status);
        const details = text2.length > 0 ? text2 : void 0;
        this.forgetJob(job.jobId);
        budget?.dispose();
        this.budgets.delete(job.jobId);
        hooks.turnEnd(job.jobId, status, budgetTerminal ? "Stopped at the job budget." : summary, details);
        return;
      }
      default:
        return;
    }
  }
  pruneTexts() {
    while (this.textByJob.size > MAX_TRACKED_TEXTS) {
      const oldest = this.textByJob.keys().next().value;
      if (oldest === void 0) break;
      this.textByJob.delete(oldest);
    }
  }
  /** Drop all live bookkeeping for one job (root session and children). */
  forgetJob(jobId2) {
    this.sessionByJob.delete(jobId2);
    this.startedJobs.delete(jobId2);
    this.pendingPromptByJob.delete(jobId2);
    this.shellCallsByJob.delete(jobId2);
    this.notesDedupe.forget(jobId2);
    for (const [sessionId, job] of [...this.jobBySession]) {
      if (job.jobId === jobId2) this.jobBySession.delete(sessionId);
    }
    for (const [requestId2, steerJobId] of [...this.steerRequests]) {
      if (steerJobId === jobId2) this.steerRequests.delete(requestId2);
    }
  }
  noteToolCall(jobId2, toolName, detail) {
    this.hooks?.toolCall(jobId2, toolName, detail);
  }
  /** Read a tool definition's declared readOnlyHint (MCP annotations / script declaration). */
  toolReadOnlyHint(name2, sessionId) {
    try {
      const tools = this.ctx.get("tools");
      if (tools?.get === void 0) return void 0;
      const agents = this.ctx.get("agents");
      const definition = tools.get(name2, agents?.get?.(sessionId));
      if (definition === void 0) return void 0;
      if (definition.annotations?.readOnlyHint === true || definition.readOnly === true) return true;
      if (definition.annotations?.readOnlyHint === false) return false;
      return void 0;
    } catch {
      return void 0;
    }
  }
  /**
   * Read-only inspection evidence for one job: session log via `sessionQuery`,
   * per-job budget handle, and the sub-agent catalog. Bounded by `depth`.
   */
  async inspect(job, depth) {
    const sessionId = this.sessionByJob.get(job.jobId) ?? job.sessionId;
    const terminal = isTerminal(job.state);
    const events = sessionId === void 0 ? [] : await this.sessionEvents(sessionId).catch(() => []);
    const tools = [];
    const indexByCall = /* @__PURE__ */ new Map();
    const openCalls = /* @__PURE__ */ new Map();
    let lastEventType;
    let lastAssistant;
    let toolCallCount = 0;
    let lastError = null;
    for (const event of events) {
      const meta = event.ignorable === true || event.type === "session/title" || event.type === "session/title-llm-request";
      if (!meta) lastEventType = event.type;
      const data = event.data;
      switch (event.type) {
        case "tool/call": {
          const callId = String(data.callId ?? "");
          const name2 = String(data.name ?? "tool");
          const entry = {
            name: name2,
            summary: summarizeToolArguments(data.arguments),
            status: terminal ? "error" : "running",
            durationMs: 0
          };
          tools.push(entry);
          indexByCall.set(callId, { index: tools.length - 1, at: event.time });
          openCalls.set(callId, name2);
          toolCallCount += 1;
          break;
        }
        case "tool/result": {
          const message = data.message;
          const callId = String(message?.toolCallId ?? "");
          const open = indexByCall.get(callId);
          openCalls.delete(callId);
          if (open !== void 0) {
            const entry = tools[open.index];
            if (entry !== void 0) {
              tools[open.index] = {
                ...entry,
                status: message?.isError === true ? "error" : "ok",
                durationMs: Math.max(0, event.time - open.at)
              };
            }
          }
          break;
        }
        case "assistant/message": {
          const message = data.message;
          const text2 = textOf(message?.content);
          if (text2.trim().length > 0) lastAssistant = text2;
          break;
        }
        case "llm/attempt-failed": {
          const message = typeof data.message === "string" ? data.message : "model attempt failed";
          lastError = message.length > 500 ? `${message.slice(0, 497)}\u2026` : message;
          break;
        }
        default:
          break;
      }
    }
    void openCalls;
    let currentStep = null;
    if (!terminal) {
      if (lastEventType === "tool/call") {
        let callId;
        for (const event of events) {
          if (event.type === "tool/call") {
            const data = event.data;
            callId = data.callId === void 0 ? void 0 : String(data.callId);
            if (callId !== void 0) currentStep = `calling ${String(data.name ?? "tool")}`;
          } else if (event.type === "tool/result") {
            const data = event.data;
            if (callId !== void 0 && String(data.message?.toolCallId ?? "") === callId) currentStep = "processing tool result";
          }
        }
      } else if (lastEventType === "tool/result") {
        currentStep = "processing tool result";
      } else if (lastEventType === "assistant/message") {
        currentStep = "model response";
      } else if (lastEventType === "user/message" || lastEventType === "turn/start" || lastEventType === "step/start") {
        currentStep = "thinking";
      }
    }
    const budget = this.budgets.get(job.jobId);
    const budgetUsage = budget?.read().usage;
    const subagents = await this.collectSubagents(job, sessionId, depth);
    const lastAssistantText = lastAssistant ?? (this.textByJob.get(job.jobId) || void 0) ?? null;
    return {
      currentStep,
      lastAssistantText: lastAssistantText === null ? null : truncate(lastAssistantText, 4e3),
      recentTools: tools.slice(-depth),
      subagents: subagents.slice(0, depth),
      ...budgetUsage?.tokens === void 0 ? {} : { tokens: budgetUsage.tokens },
      toolCalls: budgetUsage?.toolCalls ?? toolCallCount,
      lastError
    };
  }
  async collectSubagents(job, rootSessionId, depth) {
    const rows = [];
    const seen = /* @__PURE__ */ new Set();
    for (const info of this.subagentInfo.values()) {
      if (info.jobId !== job.jobId) continue;
      seen.add(info.id);
      const taskText = rows.length < depth ? await this.lastUserText(info.id).catch(() => "") : "";
      rows.push({
        role: info.role,
        state: "running",
        task: taskText === "" ? info.label : truncate(taskText, 300)
      });
    }
    const service = this.ctx.get("subagents");
    if (service?.listDescendants !== void 0 && rootSessionId !== void 0 && rows.length < depth) {
      try {
        const catalog = await service.listDescendants(rootSessionId, AbortSignal.timeout(2e3));
        for (const row of catalog) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          const label = row.label ?? row.name ?? row.mode ?? "sub-agent";
          rows.push({ role: label, state: "ended", task: label });
          if (rows.length >= depth * 2) break;
        }
      } catch {
      }
    }
    return rows;
  }
  async lastUserText(sessionId) {
    const events = await this.sessionEvents(sessionId);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type !== "user/message") continue;
      const data = event.data;
      const text2 = textOf(data.content).trim();
      if (text2.length > 0) return text2;
    }
    return "";
  }
  /** Read one session's events through `sessionQuery` (live-preferred, cold fallback). */
  async sessionEvents(sessionId) {
    const query = this.ctx.get("sessionQuery");
    if (query?.observeSession !== void 0) {
      const observation = await query.observeSession(sessionId, { projectionMode: "none", signal: AbortSignal.timeout(2500) });
      try {
        return observation.events;
      } finally {
        try {
          if (typeof observation.dispose === "function") observation.dispose();
          else if (typeof observation[Symbol.dispose] === "function") observation[Symbol.dispose]();
        } catch {
        }
      }
    }
    if (query?.readSession !== void 0) return (await query.readSession(sessionId)).events;
    return [];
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
function parseToolArguments(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return void 0;
  try {
    return JSON.parse(raw);
  } catch {
    return void 0;
  }
}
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
  if (context2.targets?.includes("harness") === true) lines.push("Targets: harness (editing harness source is permitted for this job; otherwise treat harness source as read-only and report).");
  if (context2.urls !== void 0 && context2.urls.length > 0) lines.push(`URLs:
- ${context2.urls.join("\n- ")}`);
  if (context2.paths !== void 0 && context2.paths.length > 0) lines.push(`Paths:
- ${context2.paths.join("\n- ")}`);
  if (context2.project !== void 0 && context2.project.trim() !== "") lines.push(`Project: ${context2.project}`);
  if (context2.automation !== void 0 && context2.automation.trim() !== "") lines.push(`Automation: ${context2.automation}`);
  if (context2.workspace !== void 0 && context2.workspace.trim() !== "") lines.push(`Workspace: ${context2.workspace}`);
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
function truncate(value, max) {
  return value.length <= max ? value : `${value.slice(0, max - 1)}\u2026`;
}
function summarizeToolArguments(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return "";
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "invalid JSON";
  }
  const shape = shapeOf(parsed, 0);
  return shape.length > 160 ? `${shape.slice(0, 159)}\u2026` : shape;
}
function shapeOf(value, depth) {
  if (value === null || value === void 0) return "null";
  if (Array.isArray(value)) return `[${String(value.length)} items]`;
  if (typeof value === "object") {
    if (depth >= 2) return "{\u2026}";
    const keys2 = Object.keys(value);
    if (keys2.length === 0) return "{}";
    const parts = keys2.slice(0, 12).map((key) => `${key}:${typeOf(value[key])}`);
    return `{${parts.join(", ")}${keys2.length > 12 ? ", \u2026" : ""}}`;
  }
  return typeOf(value);
}
function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${String(value.length)}]`;
  if (typeof value === "object") return "{\u2026}";
  if (typeof value === "string") return `string(${String(value.length)})`;
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  return typeof value;
}
function summarize(text2, status) {
  const trimmed = text2.trim();
  if (trimmed.length === 0) return status === "done" ? "Job finished." : `Job ended: ${status}.`;
  const first = trimmed.split(/\n{2,}/u)[0] ?? trimmed;
  return first.length <= 800 ? first : `${first.slice(0, 797)}\u2026`;
}
function pruneMap(map, max) {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === void 0) break;
    map.delete(oldest);
  }
}

// src/restart-sessions.ts
function guardRestartedJobSessions(ctx, state) {
  const orphaned = /* @__PURE__ */ new Map();
  for (const job of state.jobs()) {
    if ((job.state === "running" || job.state === "waiting") && job.sessionId !== void 0) orphaned.set(job.sessionId, job.jobId);
  }
  ctx.on("agent/restart-continue", ({ sessionId }) => {
    const jobId2 = orphaned.get(sessionId);
    return jobId2 === void 0 ? void 0 : `Jarvis job ${jobId2} no longer uses this session`;
  });
  return {
    stopLive() {
      const agents = ctx.get("agents");
      const controller = ctx.get("sessionController");
      for (const [sessionId, jobId2] of orphaned) {
        if (agents?.get?.(sessionId)?.status !== "running") continue;
        try {
          controller?.cancel?.({ sessionId, intent: "stop-all" });
          ctx.logger?.info(`[enpoi-jarvis] stopped session ${sessionId}: job ${jobId2} no longer uses it`);
        } catch {
        }
      }
    }
  };
}

// src/state.ts
import { existsSync as existsSync7, mkdirSync as mkdirSync6, readFileSync as readFileSync5, renameSync as renameSync5, writeFileSync as writeFileSync5 } from "node:fs";
import { dirname as dirname5 } from "node:path";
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
  state;
  writing = Promise.resolve();
  load() {
    if (!existsSync7(this.file)) return empty();
    try {
      const parsed = JSON.parse(readFileSync5(this.file, "utf8"));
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
      mkdirSync6(dirname5(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync5(tmp, bytes, { mode: 384 });
      renameSync5(tmp, this.file);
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

// src/peer-policy.ts
import { homedir as homedir3 } from "node:os";
import { isAbsolute as isAbsolute2, normalize as normalize2, resolve as resolve3, sep } from "node:path";
import { withLocalPeer } from "@deepseek-ai/dsh-api-peer";

// ../enpoi-peer-bridge/src/pairings.ts
import { readFileSync as readFileSync6, readdirSync as readdirSync2 } from "node:fs";
import { dirname as dirname6, join as join6 } from "node:path";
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
  if (!isRecord5(document)) throw new PairingDocumentError(`peer pairings ${path} must be a mapping`, 1);
  if (document.version !== 1) throw new PairingDocumentError(`peer pairings ${path} must declare version: 1`, 1);
  const device = requireNonEmptyString(document.device, `${path}: device`);
  const rawList = document.pairings;
  if (!Array.isArray(rawList)) throw new PairingDocumentError(`peer pairings ${path} must declare a pairings list`, 1);
  const pairings = [];
  for (const [index, entry] of rawList.entries()) {
    if (!isRecord5(entry)) throw new PairingDocumentError(`${path}: pairings[${index}] must be a mapping`, 1);
    pairings.push(parseEntry(entry, `${path}#pairings[${index}]`));
  }
  return { version: 1, device, pairings };
}
function readPairingDocument(path) {
  let raw;
  try {
    raw = readFileSync6(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      const merged = mergePairDirectory({ version: 1, device: "", pairings: [] }, dirname6(path));
      const device = merged.pairings.find((entry) => entry.localDevice !== void 0)?.localDevice;
      return { ...merged, device: device ?? "" };
    }
    throw new PairingDocumentError(
      `peer pairings ${path} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      0
    );
  }
  const stripped = raw.charCodeAt(0) === 65279 ? raw.slice(1) : raw;
  return mergePairDirectory(parsePairingDocument(stripped, path), dirname6(path));
}
function mergePairDirectory(document, baseDir) {
  const dir = process.env.DSH_CONNECTIONS_PAIRS_DIR ?? join6(baseDir, "connections", "pairs");
  let files = [];
  try {
    files = readdirSync2(dir).filter((name2) => name2.endsWith(".yaml") && !name2.startsWith(".")).sort();
  } catch {
    return document;
  }
  const stateEndpoints = readStateEndpoints(join6(dirname6(dir), "invites.json"));
  const entries = [];
  for (const file of files) {
    try {
      const raw = readFileSync6(join6(dir, file), "utf8");
      const parsed = parsePairingDocument(raw, join6(dir, file));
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
      warnSkippedPair(join6(dir, file), error);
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
    const parsed = JSON.parse(readFileSync6(path, "utf8"));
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
  const create = entry.create === void 0 || entry.create === null ? void 0 : isRecord5(entry.create) ? entry.create : (() => {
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
function isRecord5(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ../enpoi-peer-bridge/src/peer-client.ts
import { MIN_WIRE_PROTOCOL_VERSION, PEER_METHODS_DIGEST, PEER_SCHEMA_DIGEST, WIRE_PROTOCOL_VERSION, endpointKindOf, isLoopbackHostname, isTailnetHostname, rankConnectionEndpoints, transportFailureNeverSent } from "@deepseek-ai/dsh-api-peer";
import { buildSealedRequest, isSealedFollowFrame, openFollowFrame, openSealedResponse, requestAad, seal as sealEnvelope } from "@deepseek-ai/dsh-api-peer";

// ../enpoi-peer-bridge/src/caller-version.ts
import { existsSync as existsSync8, readFileSync as readFileSync7, realpathSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { basename as basename2, dirname as dirname7, join as join7 } from "node:path";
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
    const parsed = JSON.parse(readFileSync7(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return void 0;
    const value = parsed[key];
    return typeof value === "string" && value.trim() !== "" ? value.trim() : void 0;
  } catch {
    return void 0;
  }
}
function adjacentPeerManifest(moduleUrl) {
  let dir = dirname7(fileURLToPath(moduleUrl));
  for (let depth = 0; depth < ADJACENT_WALK_DEPTH; depth += 1) {
    const candidate = join7(dir, "node_modules", "@deepseek-ai", "dsh-api-peer", "package.json");
    if (existsSync8(candidate)) return candidate;
    const parent = dirname7(dir);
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
  let dir = dirname7(entry);
  for (; ; ) {
    if (basename2(dir) === "harness") {
      const version = manifestStringAt(join7(dir, "install-state.json"));
      if (version !== void 0) return version;
    }
    const parent = dirname7(dir);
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
  const home = sources.dshHome ?? (env.DSH_HOME !== void 0 && env.DSH_HOME !== "" ? env.DSH_HOME : join7(homedir2(), ".dsh"));
  const installed = manifestStringAt(join7(home, "harness", "install-state.json"));
  if (installed !== void 0) return installed;
  throw new CallerVersionError(
    `cannot determine the caller harness version (no ${CALLER_HARNESS_VERSION_ENV}, no @deepseek-ai/dsh-api-peer manifest beside this plugin, and no harness/install-state.json beside the running harness or under ${home}) \u2014 set ${CALLER_HARNESS_VERSION_ENV} to this build's version`
  );
}

// ../enpoi-peer-bridge/src/peer-client.ts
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
var PROTOCOL_VERSION2 = WIRE_PROTOCOL_VERSION;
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
      protocolVersion: PROTOCOL_VERSION2,
      minProtocolVersion: MIN_WIRE_PROTOCOL_VERSION,
      maxProtocolVersion: PROTOCOL_VERSION2,
      harnessVersion: this.options.harnessVersion ?? resolveCallerHarnessVersion(),
      schemaDigest,
      device: this.options.device
    }, signal);
    const handshakeRecord = value;
    const peerMin = typeof handshakeRecord.minProtocolVersion === "number" ? handshakeRecord.minProtocolVersion : value.protocolVersion;
    const peerMax = typeof handshakeRecord.maxProtocolVersion === "number" ? handshakeRecord.maxProtocolVersion : value.protocolVersion;
    if (peerMax < MIN_WIRE_PROTOCOL_VERSION || peerMin > PROTOCOL_VERSION2) {
      const updateDevice = peerMax < MIN_WIRE_PROTOCOL_VERSION ? this.deviceLabel(this.endpoint) : this.options.device;
      throw new PeerBridgeError("peer/version-skew", `Update ${updateDevice}`, this.endpoint, {
        expected: PROTOCOL_VERSION2,
        received: value.protocolVersion,
        min: MIN_WIRE_PROTOCOL_VERSION,
        max: PROTOCOL_VERSION2,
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
          await new Promise((resolve4) => {
            wake = resolve4;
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
      for (const record of value.records) {
        if (record.seq > fromExclusive && record.seq < toExclusive) collected.push(record);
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
    for (const record of collected) yield { type: "event", record, cursor: record.seq };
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
  const record = value;
  const rawCode = typeof record.code === "string" ? record.code : "gateway/internal";
  const raw = typeof record.message === "string" ? record.message : "peer call failed";
  const details = typeof record.details === "object" && record.details !== null ? record.details : {};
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
  return new Promise((resolve4) => {
    if (signal.aborted) {
      resolve4();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve4();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve4();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// src/peer-policy.ts
var PEER_DESTRUCTIVE_TOOLS = Object.freeze([
  "peer_update",
  "peer_restart"
]);
var SHELL_PROGRAMS = /* @__PURE__ */ new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "ash", "mksh"]);
var WRAPPER_SPECS = {
  sudo: {
    valueOptions: /* @__PURE__ */ new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-R", "-r", "-T", "-t", "-U", "--user", "--group", "--close-from", "--chdir", "--host", "--prompt", "--role", "--type", "--other-user"]),
    positionalArgs: 0
  },
  doas: { valueOptions: /* @__PURE__ */ new Set(["-u", "-C"]), positionalArgs: 0 },
  env: { valueOptions: /* @__PURE__ */ new Set(["-u", "-C", "--unset", "--chdir"]), positionalArgs: 0 },
  nohup: { valueOptions: /* @__PURE__ */ new Set(), positionalArgs: 0 },
  time: { valueOptions: /* @__PURE__ */ new Set(["-f", "-o", "--format", "--output"]), positionalArgs: 0 },
  xargs: {
    valueOptions: /* @__PURE__ */ new Set(["-a", "-d", "-n", "-s", "-E", "-I", "-L", "-P", "--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-chars"]),
    positionalArgs: 0
  },
  command: { valueOptions: /* @__PURE__ */ new Set(), positionalArgs: 0 },
  exec: { valueOptions: /* @__PURE__ */ new Set(["-a"]), positionalArgs: 0 },
  builtin: { valueOptions: /* @__PURE__ */ new Set(), positionalArgs: 0 },
  busybox: { valueOptions: /* @__PURE__ */ new Set(), positionalArgs: 0 },
  timeout: { valueOptions: /* @__PURE__ */ new Set(["-s", "-k", "--signal", "--kill-after"]), positionalArgs: 1 },
  nice: { valueOptions: /* @__PURE__ */ new Set(["-n", "--adjustment"]), positionalArgs: 0 },
  ionice: { valueOptions: /* @__PURE__ */ new Set(["-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid"]), positionalArgs: 0 },
  stdbuf: { valueOptions: /* @__PURE__ */ new Set(["-i", "-o", "-e", "--input", "--output", "--error"]), positionalArgs: 0 },
  setsid: { valueOptions: /* @__PURE__ */ new Set(), positionalArgs: 0 },
  ssh: {
    valueOptions: /* @__PURE__ */ new Set(["-B", "-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w"]),
    positionalArgs: 1
  }
};
var GIT_GLOBAL_VALUE_OPTIONS = /* @__PURE__ */ new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--attr-source"]);
var DOCKER_GLOBAL_VALUE_OPTIONS = /* @__PURE__ */ new Set(["--context", "-H", "--host", "--config", "-c", "-l", "--log-level", "--tlscacert", "--tlscert", "--tlskey"]);
var DOCKER_COMPOSE_GLOBAL_VALUE_OPTIONS = /* @__PURE__ */ new Set(["--context", "-H", "--host", "--config", "-f", "--file", "-p", "--project-name", "--env-file", "--profile", "--project-directory"]);
var SHELL_KEYWORDS = /* @__PURE__ */ new Set([
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
  "for",
  "case",
  "in",
  "fi",
  "done",
  "esac",
  "function",
  "select",
  "!"
]);
var HELP_FLAGS = /* @__PURE__ */ new Set(["--help", "-?", "/?", "help"]);
var SQL_DROP = /\bdrop\s+(?:database|table)\b/iu;
function programName(token) {
  const parts = token.split(/[\\/]/u);
  const base = parts[parts.length - 1] ?? token;
  return base.toLowerCase().replace(/\.exe$/u, "");
}
function helpOnly(args) {
  return args.length > 0 && args.every((arg) => HELP_FLAGS.has(arg.toLowerCase()));
}
function optionConsumesNext(arg, valueOptions) {
  if (arg.startsWith("--")) {
    if (arg.includes("=")) return false;
    return valueOptions.has(arg);
  }
  if (!arg.startsWith("-") || arg === "-") return false;
  for (let index = 1; index < arg.length; index += 1) {
    const option = `-${arg[index]}`;
    if (valueOptions.has(option)) return index === arg.length - 1;
  }
  return false;
}
function skipWrapperOptions(tokens, start, spec) {
  let i = start;
  while (i < tokens.length) {
    const arg = tokens[i];
    if (arg === "--") {
      i += 1;
      break;
    }
    if (!arg.startsWith("-") || arg === "-") break;
    i += 1;
    if (optionConsumesNext(arg, spec.valueOptions) && i < tokens.length) i += 1;
  }
  for (let count2 = 0; count2 < spec.positionalArgs && i < tokens.length; count2 += 1) i += 1;
  return i;
}
function stripWrappers(tokens) {
  let i = 0;
  let viaXargs = false;
  let viaSsh = false;
  while (i < tokens.length) {
    const token = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)) {
      i += 1;
      continue;
    }
    const prog = programName(token);
    if (prog === "busybox") {
      i += 1;
      continue;
    }
    const spec = WRAPPER_SPECS[prog];
    if (spec === void 0) break;
    if (prog === "xargs") viaXargs = true;
    if (prog === "ssh") viaSsh = true;
    i += 1;
    i = skipWrapperOptions(tokens, i, spec);
  }
  return { tokens: tokens.slice(i), viaXargs, viaSsh };
}
function stripGlobalOptions(args, valueOptions) {
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--") {
      i += 1;
      break;
    }
    if (!arg.startsWith("-") || arg === "-") break;
    i += 1;
    if (optionConsumesNext(arg, valueOptions) && i < args.length) i += 1;
  }
  return args.slice(i);
}
function isRawBlockDevice(token) {
  const lower = token.toLowerCase();
  if (lower === "/dev/null" || lower === "/dev/stdout" || lower === "/dev/stderr" || lower === "/dev/tty") return false;
  if (lower.startsWith("/dev/sd") || lower.startsWith("/dev/nvme") || lower.startsWith("/dev/hd") || lower.startsWith("/dev/vd") || lower.startsWith("/dev/mmcblk") || lower.startsWith("/dev/disk") || lower.startsWith("/dev/rdisk")) return true;
  return lower.includes("physicaldrive");
}
function redirectsToRawDevice(tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === ">" || token === ">>" || token === ">|") {
      const target = tokens[i + 1];
      if (target !== void 0 && isRawBlockDevice(target)) return true;
      continue;
    }
    const match = /(?:^|[0-9&])(?:>>|>\||>)(.+)$/u.exec(token);
    if (match !== null && isRawBlockDevice(match[1])) return true;
  }
  return false;
}
function findMatchingParen(text2, openIndex) {
  let depth = 0;
  let i = openIndex;
  let quote;
  while (i < text2.length) {
    const ch = text2[i];
    if (quote !== void 0) {
      if (ch === "\\" && quote === '"' && i + 1 < text2.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = void 0;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < text2.length) {
      i += 2;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return text2.length - 1;
}
function isDestructiveSimple(rawTokens, heredocs, hereStrings, depth, stdinText, pipedFrom) {
  let tokens = [...rawTokens];
  while (tokens.length > 0 && SHELL_KEYWORDS.has(tokens[0].toLowerCase())) tokens.shift();
  if (tokens.length === 0) return false;
  if (programName(tokens[0]) === "command" && ["-v", "-V"].includes(tokens[1] ?? "")) return false;
  const stripped = stripWrappers(tokens);
  tokens = stripped.tokens;
  if (tokens.length === 0) return false;
  if (stripped.viaSsh && tokens.length === 1) return analyzeShellText(tokens[0], depth + 1);
  if (redirectsToRawDevice(tokens)) return true;
  const program = programName(tokens[0]);
  const args = tokens.slice(1);
  const argsLower = args.map((arg) => arg.toLowerCase());
  if (SHELL_PROGRAMS.has(program)) {
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index];
      const lower = arg.toLowerCase();
      if (lower === "-c" || arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes("c")) {
        const script = args[index + 1];
        return script !== void 0 && analyzeShellText(script, depth + 1);
      }
    }
    for (const body of heredocs) if (analyzeShellText(body, depth + 1)) return true;
    for (const body of hereStrings) if (analyzeShellText(body, depth + 1)) return true;
    if (pipedFrom !== void 0) {
      const fromProgram = pipedFrom.tokens.length === 0 ? "" : programName(pipedFrom.tokens[0]);
      if (fromProgram === "echo" || fromProgram === "printf") {
        if (analyzeShellText(pipedFrom.tokens.slice(1).join(" "), depth + 1)) return true;
      }
      for (const body of pipedFrom.heredocs) if (analyzeShellText(body, depth + 1)) return true;
      for (const body of pipedFrom.hereStrings) if (analyzeShellText(body, depth + 1)) return true;
    }
    if (stdinText !== void 0 && analyzeShellText(stdinText, depth + 1)) return true;
    return false;
  }
  if (program === "eval") return analyzeShellText(args.join(" "), depth + 1);
  if (program === "cmd") {
    for (let index = 0; index < args.length; index += 1) {
      if (["/c", "/k"].includes(argsLower[index])) {
        const script = args[index + 1];
        return script !== void 0 && analyzeShellText(script, depth + 1);
      }
    }
    return stdinText !== void 0 && analyzeShellText(stdinText, depth + 1);
  }
  if (program === "powershell" || program === "pwsh") {
    for (let index = 0; index < args.length; index += 1) {
      const lower = argsLower[index];
      if (lower === "-command" || lower === "-c" || lower === "-com" || lower === "-comm" || lower === "-comma" || lower === "-comman") {
        const script = args[index + 1];
        return script !== void 0 && analyzeShellText(script, depth + 1);
      }
    }
    return stdinText !== void 0 && analyzeShellText(stdinText, depth + 1);
  }
  if (program === "rm") return args.length === 0 && stripped.viaXargs || args.length > 0 && !helpOnly(args);
  if (["rmdir", "rd", "del", "erase", "remove-item", "ri"].includes(program)) {
    return args.length === 0 && stripped.viaXargs || args.length > 0 && !helpOnly(args);
  }
  if (program === "tee") return args.some(isRawBlockDevice);
  if (["clear-disk", "format-volume", "diskpart"].includes(program)) return !helpOnly(args);
  if (program === "diskutil") return argsLower.some((arg) => arg.startsWith("erase"));
  if (program === "dd") return argsLower.some((arg) => arg.startsWith("of="));
  if (program === "mkfs" || program.startsWith("mkfs.")) return !helpOnly(args);
  if (["wipe", "wipefs", "shred", "truncate"].includes(program)) return args.length > 0 && !helpOnly(args);
  if (program === "format") return argsLower.some((arg) => /^[a-z]:/u.test(arg));
  if (program === "find") {
    return argsLower.includes("-delete") || argsLower.some((arg, index) => (arg === "-exec" || arg === "-execdir") && index + 1 < argsLower.length && ["rm", "shred", "unlink"].includes(programName(argsLower[index + 1])));
  }
  if (["apt", "apt-get", "dnf", "yum", "pacman", "apk"].includes(program)) {
    return argsLower.some((arg) => ["remove", "purge", "autoremove", "erase"].includes(arg));
  }
  if (["pip", "pip3", "npm", "pnpm", "yarn", "conda", "brew", "cargo", "gem", "go", "winget", "choco", "scoop"].includes(program)) {
    return argsLower.some((arg) => ["uninstall", "remove", "purge"].includes(arg));
  }
  if (program === "dsh") return argsLower[0] === "uninstall";
  if (program === "uninstall") return args.length > 0 && !helpOnly(args);
  if (program === "docker") {
    const dockerLower = stripGlobalOptions(args, DOCKER_GLOBAL_VALUE_OPTIONS).map((arg) => arg.toLowerCase());
    if (["rm", "rmi"].includes(dockerLower[0] ?? "")) return true;
    if (dockerLower[0] === "system" && dockerLower[1] === "prune") return true;
    if (dockerLower[0] === "volume" && dockerLower[1] === "rm") return true;
    return dockerLower[0] === "compose" && dockerLower[1] === "down" && (dockerLower.includes("-v") || dockerLower.includes("--volumes"));
  }
  if (program === "docker-compose") {
    const composeLower = stripGlobalOptions(args, DOCKER_COMPOSE_GLOBAL_VALUE_OPTIONS).map((arg) => arg.toLowerCase());
    return composeLower[0] === "down" && (composeLower.includes("-v") || composeLower.includes("--volumes"));
  }
  if (program === "git") {
    const gitLower = stripGlobalOptions(args, GIT_GLOBAL_VALUE_OPTIONS).map((arg) => arg.toLowerCase());
    if (gitLower[0] === "clean" && gitLower.some((arg) => arg.startsWith("-") && arg.includes("f"))) return true;
    return gitLower[0] === "reset" && gitLower.includes("--hard");
  }
  if (["psql", "mysql", "mariadb", "sqlite3", "sqlcmd"].includes(program)) {
    if (args.some((arg) => SQL_DROP.test(arg))) return true;
    if (heredocs.some((body) => SQL_DROP.test(body))) return true;
    if (hereStrings.some((body) => SQL_DROP.test(body))) return true;
    if (stdinText !== void 0 && SQL_DROP.test(stdinText)) return true;
    if (pipedFrom !== void 0) {
      const fromProgram = pipedFrom.tokens.length === 0 ? "" : programName(pipedFrom.tokens[0]);
      if ((fromProgram === "echo" || fromProgram === "printf") && SQL_DROP.test(pipedFrom.tokens.slice(1).join(" "))) return true;
      if (pipedFrom.heredocs.some((body) => SQL_DROP.test(body))) return true;
      if (pipedFrom.hereStrings.some((body) => SQL_DROP.test(body))) return true;
    }
    return false;
  }
  return false;
}
function analyzeShellText(text2, depth, stdinText) {
  if (depth > 8) return false;
  const n = text2.length;
  let i = 0;
  let current = { tokens: [], heredocs: [], hereStrings: [] };
  let token = "";
  let hasToken = false;
  let pendingHeredocDelims = [];
  let pipedFrom;
  const flushToken = () => {
    if (hasToken) {
      current.tokens.push(token);
      token = "";
      hasToken = false;
    }
  };
  const finishCommand = (pipe) => {
    flushToken();
    const cmd = current;
    if (cmd.tokens.length > 0 && isDestructiveSimple(cmd.tokens, cmd.heredocs, cmd.hereStrings, depth, stdinText, pipedFrom)) return true;
    pipedFrom = pipe ? cmd : void 0;
    current = { tokens: [], heredocs: [], hereStrings: [] };
    return false;
  };
  while (i < n) {
    const ch = text2[i];
    if (ch === "#" && !hasToken && (i === 0 || /[\s;&|()]/u.test(text2[i - 1]))) {
      while (i < n && text2[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < n && text2[i] !== "'") {
        token += text2[i];
        i += 1;
      }
      if (i < n) i += 1;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < n && text2[i] !== '"') {
        const c = text2[i];
        if (c === "\\" && i + 1 < n) {
          token += text2[i + 1];
          i += 2;
          continue;
        }
        if (c === "$" && text2[i + 1] === "(") {
          const end = findMatchingParen(text2, i + 1);
          if (analyzeShellText(text2.slice(i + 2, end), depth + 1)) return true;
          i = end + 1;
          continue;
        }
        if (c === "`") {
          const end = text2.indexOf("`", i + 1);
          const inner = end === -1 ? text2.slice(i + 1) : text2.slice(i + 1, end);
          if (analyzeShellText(inner, depth + 1)) return true;
          i = end === -1 ? n : end + 1;
          continue;
        }
        token += c;
        i += 1;
      }
      if (i < n) i += 1;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < n) {
      token += text2[i + 1];
      hasToken = true;
      i += 2;
      continue;
    }
    if (ch === "$" && text2[i + 1] === "(") {
      const end = findMatchingParen(text2, i + 1);
      if (analyzeShellText(text2.slice(i + 2, end), depth + 1)) return true;
      i = end + 1;
      continue;
    }
    if (ch === "`") {
      const end = text2.indexOf("`", i + 1);
      const inner = end === -1 ? text2.slice(i + 1) : text2.slice(i + 1, end);
      if (analyzeShellText(inner, depth + 1)) return true;
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (ch === "<" && text2[i + 1] === "<" && text2[i + 2] !== "<") {
      flushToken();
      i += 2;
      if (text2[i] === "-") i += 1;
      while (i < n && (text2[i] === " " || text2[i] === "	")) i += 1;
      let delim = "";
      if (text2[i] === "'" || text2[i] === '"') {
        const quote = text2[i];
        i += 1;
        while (i < n && text2[i] !== quote) {
          delim += text2[i];
          i += 1;
        }
        if (i < n) i += 1;
      } else {
        while (i < n && !/[\s;&|<>()]/u.test(text2[i])) {
          delim += text2[i];
          i += 1;
        }
      }
      if (delim !== "") pendingHeredocDelims.push(delim);
      continue;
    }
    if (ch === "<" && text2[i + 1] === "<" && text2[i + 2] === "<") {
      flushToken();
      i += 3;
      while (i < n && (text2[i] === " " || text2[i] === "	")) i += 1;
      let value = "";
      if (text2[i] === "'" || text2[i] === '"') {
        const quote = text2[i];
        i += 1;
        while (i < n && text2[i] !== quote) {
          value += text2[i];
          i += 1;
        }
        if (i < n) i += 1;
      } else {
        while (i < n && !/[\s;&|<>()]/u.test(text2[i])) {
          value += text2[i];
          i += 1;
        }
      }
      current.hereStrings.push(value);
      continue;
    }
    if (ch === "\n") {
      if (pendingHeredocDelims.length > 0) {
        i += 1;
        for (const delim of pendingHeredocDelims) {
          let body = "";
          while (i < n) {
            const lineEnd = text2.indexOf("\n", i);
            const line = lineEnd === -1 ? text2.slice(i) : text2.slice(i, lineEnd);
            i = lineEnd === -1 ? n : lineEnd + 1;
            if (line.trim() === delim) break;
            body += `${line}
`;
          }
          current.heredocs.push(body);
        }
        pendingHeredocDelims = [];
      } else {
        i += 1;
      }
      if (finishCommand(false)) return true;
      continue;
    }
    if (ch === "|" && hasToken && token.endsWith(">")) {
      token += ch;
      i += 1;
      continue;
    }
    const groupingBrace = (ch === "{" || ch === "}") && !hasToken && (i + 1 >= n || /[\s;&|)]/u.test(text2[i + 1]));
    if (ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")" || groupingBrace) {
      const isPipe = ch === "|" && text2[i + 1] !== "|";
      i += 1;
      while (i < n && (text2[i] === "&" || text2[i] === "|" || text2[i] === ";")) i += 1;
      if (finishCommand(isPipe)) return true;
      continue;
    }
    if (ch === " " || ch === "	" || ch === "\r") {
      flushToken();
      i += 1;
      continue;
    }
    token += ch;
    hasToken = true;
    i += 1;
  }
  return finishCommand(false);
}
function destructiveCommandOf(args) {
  const stdinText = typeof args.stdin === "string" && args.stdin.trim() !== "" ? args.stdin : void 0;
  const command = typeof args.command === "string" && args.command.trim() !== "" ? args.command : void 0;
  if (command !== void 0 && analyzeShellText(command, 0, stdinText)) return command;
  const script = typeof args.script === "string" && args.script.trim() !== "" ? args.script : void 0;
  if (script !== void 0 && analyzeShellText(script, 0)) return script;
  for (const key of ["args", "argv"]) {
    const value = args[key];
    if (!Array.isArray(value)) continue;
    const parts = value.filter((item) => typeof item === "string");
    if (parts.length === 0) continue;
    if (parts.length === 1 && /\s/u.test(parts[0])) {
      if (analyzeShellText(parts[0], 0, stdinText)) return parts[0];
    } else if (isDestructiveSimple(parts, [], [], 0, stdinText, void 0)) {
      return parts.join(" ");
    }
  }
  return void 0;
}
function settingsWideningOf(args) {
  const changes = args.changes;
  if (!Array.isArray(changes)) return void 0;
  for (const change of changes) {
    if (change === null || typeof change !== "object") continue;
    const record = change;
    if (record.kind === "provider-enabled" && record.enabled === true) return "provider-enabled";
    if (record.kind === "model-visibility" && record.hidden === false) return "model-visibility";
  }
  return void 0;
}
var DEFAULT_PEER_ALLOWED_WORKSPACES = Object.freeze(["~"]);
var SELF_NAMES = /* @__PURE__ */ new Set(["self", "local", "localhost", "127.0.0.1"]);
function pairedDevices(pairingsPath) {
  const aliases = [];
  const nameToAlias = /* @__PURE__ */ new Map();
  try {
    const doc = readPairingDocument(pairingsPath);
    for (const entry of doc.pairings) {
      if (entry.endpoint === void 0) continue;
      const alias = entry.alias.trim();
      if (alias === "") continue;
      if (!aliases.includes(alias)) aliases.push(alias);
      if (entry.peer.trim() !== "") nameToAlias.set(entry.peer.trim(), alias);
      if (entry.pairId !== void 0 && entry.pairId.trim() !== "") nameToAlias.set(entry.pairId.trim(), alias);
      for (const other of entry.otherNames ?? []) {
        if (other.trim() !== "") nameToAlias.set(other.trim(), alias);
      }
    }
  } catch {
  }
  return { aliases, nameToAlias };
}
function defaultPeerPairingsPath(env = process.env) {
  const home = env.DSH_HOME !== void 0 && env.DSH_HOME !== "" ? env.DSH_HOME : resolve3(homedir3(), ".dsh");
  return resolve3(home, "pairings.yaml");
}
function expandWorkspace(value, home) {
  const trimmed = value.trim();
  if (trimmed === "~") return normalize2(home);
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return normalize2(resolve3(home, trimmed.slice(2)));
  return isAbsolute2(trimmed) ? normalize2(trimmed) : normalize2(resolve3(home, trimmed));
}
function resolvePeerPolicy(settings, options = {}) {
  const home = options.home ?? homedir3();
  const pairingsPath = options.pairingsPath ?? defaultPeerPairingsPath();
  const paired = pairedDevices(pairingsPath);
  const configuredDevices = (settings?.allowedDevices ?? []).map((entry) => entry.trim()).filter((entry) => entry !== "");
  const allowedDevices = configuredDevices.length === 0 ? ["self", ...paired.aliases] : configuredDevices;
  const configuredWorkspaces = (settings?.allowedWorkspaces ?? []).map((entry) => entry.trim()).filter((entry) => entry !== "");
  const allowedWorkspaces = (configuredWorkspaces.length === 0 ? [...DEFAULT_PEER_ALLOWED_WORKSPACES] : configuredWorkspaces).map((entry) => entry === "*" ? "*" : expandWorkspace(entry, home));
  return {
    allowedDevices,
    allowedWorkspaces,
    allowDestructive: settings?.allowDestructive === true,
    pairedAliases: paired.aliases,
    nameToAlias: paired.nameToAlias
  };
}
function stringArgs(args) {
  return args !== null && typeof args === "object" && !Array.isArray(args) ? args : {};
}
function targetDevices(args) {
  const out = [];
  for (const key of ["alias", "device", "peer", "target", "to"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim() !== "") out.push(value.trim());
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === "string" && item.trim() !== "") out.push(item.trim());
    }
  }
  return [...new Set(out)];
}
function deviceAllowed(targets, policy) {
  const allowed = new Set(policy.allowedDevices.map((name2) => name2.toLowerCase()));
  if (allowed.has("*")) return true;
  if (targets.length === 0) {
    if (policy.pairedAliases.length === 0) return allowed.has("self") || allowed.has("local");
    return policy.pairedAliases.every((alias) => allowed.has(alias.toLowerCase()));
  }
  for (const target of targets) {
    const lower = target.toLowerCase();
    if (SELF_NAMES.has(lower) && (allowed.has("self") || allowed.has("local"))) continue;
    if (allowed.has(lower)) continue;
    const mapped = policy.nameToAlias.get(target) ?? policy.nameToAlias.get(lower);
    if (mapped !== void 0 && allowed.has(mapped.toLowerCase())) continue;
    return false;
  }
  return true;
}
function pathUnderRoot(candidate, root, home) {
  if (root === "*") return true;
  const path = expandWorkspace(candidate, home);
  return path === root || path.startsWith(`${root}${sep}`);
}
function workspaceTargets(args) {
  const out = [];
  for (const key of ["cwd", "path", "workspace", "directory", "dir"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim() !== "") out.push(value.trim());
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === "string" && item.trim() !== "") out.push(item.trim());
    }
  }
  return [...new Set(out)];
}
function workspacesAllowed(targets, policy, home) {
  if (targets.length === 0) return true;
  return targets.every((target) => policy.allowedWorkspaces.some((root) => pathUnderRoot(target, root, home)));
}
function decidePeerTool(toolName, args, policy, home = homedir3()) {
  if (!toolName.startsWith("peer_") && !toolName.startsWith("device_")) return void 0;
  const record = stringArgs(args);
  const isDeviceTool = toolName.startsWith("device_");
  const userConfirmed = record.userConfirmed === true;
  const destructiveCommand = toolName === "peer_exec" ? destructiveCommandOf(record) : void 0;
  const wideningSettings = toolName === "peer_settings_set" ? settingsWideningOf(record) : void 0;
  const destructive = PEER_DESTRUCTIVE_TOOLS.includes(toolName) || destructiveCommand !== void 0 || wideningSettings !== void 0;
  if (destructive && !policy.allowDestructive && !userConfirmed) {
    const what = destructiveCommand !== void 0 ? "runs a destructive command" : wideningSettings !== void 0 ? `widens access (${wideningSettings})` : "is a destructive peer tool";
    return {
      kind: "ask",
      reason: `${toolName} ${what}: ask the owner, then repeat with userConfirmed: true (or set enpoi-jarvis peer.allowDestructive / an operator permission row)`
    };
  }
  const devices = targetDevices(record);
  if ((!isDeviceTool || devices.length > 0) && !deviceAllowed(devices, policy)) {
    return {
      kind: "ask",
      reason: `${toolName} targets ${devices.length === 0 ? "a device" : devices.join(", ")} outside the Jarvis peer allowedDevices list (${policy.allowedDevices.join(", ")})`
    };
  }
  const workspaces = workspaceTargets(record);
  if (!workspacesAllowed(workspaces, policy, home)) {
    return {
      kind: "ask",
      reason: `${toolName} targets a workspace outside the Jarvis peer allowedWorkspaces list (${policy.allowedWorkspaces.join(", ")})`
    };
  }
  return { kind: "allow", reason: "within the Jarvis peer allowed devices and workspaces" };
}
var SESSION_WORKSPACE_TOOLS = /* @__PURE__ */ new Set([
  "peer_ask",
  "peer_answer",
  "peer_read",
  "peer_peek",
  "peer_rename",
  "peer_archive",
  "peer_asks",
  "peer_cancel",
  "peer_switch_model",
  "peer_dispatch",
  "peer_create"
]);
function recordOf(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}
function stringValue(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : void 0;
}
function sessionQueryOf(args) {
  const alias = stringValue(args.alias) ?? stringValue(args.device) ?? stringValue(args.peer) ?? stringValue(args.target) ?? stringValue(args.to);
  const sessionId = stringValue(args.sessionId) ?? stringValue(args.session);
  return {
    ...alias === void 0 ? {} : { alias },
    ...typeof args.device === "string" && args.device !== "" ? { device: args.device } : {},
    ...sessionId === void 0 ? {} : { sessionId }
  };
}
function isLocalTarget(alias) {
  const lowered = alias.toLowerCase();
  return lowered === "self" || lowered === "local";
}
function entryResolution(entry, source) {
  if (entry === void 0) return { status: "absent", source };
  const cwd = stringValue(entry.cwd);
  const workspace = stringValue(entry.workspaceTitle) ?? stringValue(entry.workspaceId);
  return {
    status: "exists",
    ...cwd === void 0 ? {} : { cwd },
    ...workspace === void 0 ? {} : { workspace },
    source
  };
}
function sessionPageResolution(page, sessionId, source) {
  const sessions = Array.isArray(page.sessions) ? page.sessions.map(recordOf) : [];
  const match = sessionId === void 0 ? sessions.find((entry) => entry.bound === true) : sessions.find((entry) => entry.sessionId === sessionId);
  if (match === void 0) {
    if (sessionId !== void 0) return { status: "absent", source };
    return { status: "absent", source };
  }
  return entryResolution(match, source);
}
async function resolveLocalSessionWorkspace(service, query) {
  const sessionsFn = service.sessions;
  if (typeof sessionsFn !== "function") return { status: "unknown", source: "unknown" };
  let sessionId = query.sessionId;
  const stateFn = service.state;
  if (sessionId === void 0 && typeof stateFn === "function") {
    try {
      const state = recordOf(await withLocalPeer(() => Promise.resolve(
        stateFn.call(service, { target: { kind: "alias", alias: "self" } })
      )));
      sessionId = stringValue(recordOf(state.target).sessionId);
    } catch {
    }
  }
  try {
    const page = recordOf(await withLocalPeer(() => Promise.resolve(
      sessionsFn.call(service, {
        alias: "self",
        ...sessionId === void 0 ? { limit: 100 } : { query: sessionId, limit: 10 }
      })
    )));
    return sessionPageResolution(page, sessionId, sessionId === void 0 ? "peer_state" : "peer_sessions");
  } catch {
    return { status: "unknown", source: "unknown" };
  }
}
async function resolveRemoteSessionWorkspace(options, query) {
  const alias = query.alias ?? (query.device !== void 0 && isLocalTarget(query.device) ? query.device : void 0);
  if (alias === void 0) return { status: "unknown", source: "unknown" };
  if (isLocalTarget(alias)) {
    const service = options.localService?.();
    return service === void 0 ? { status: "unknown", source: "unknown" } : await resolveLocalSessionWorkspace(service, query);
  }
  let pairing;
  let documentDevice;
  try {
    const loaded = loadCallerPairing(options.pairingsPath, alias);
    pairing = loaded.pairing;
    documentDevice = loaded.document.device;
  } catch {
    return { status: "unknown", source: "unknown" };
  }
  const headers = pairing.outboundToken === void 0 ? {} : { authorization: `Bearer ${pairing.outboundToken}` };
  const plain = [pairing.endpoint, ...pairing.endpoints ?? []].some((url) => /^http:/u.test(url));
  const seal = plain && pairing.localPairId !== void 0 && pairing.sealKey !== void 0 ? { pairId: pairing.localPairId, sealKey: pairing.sealKey } : void 0;
  const client = new PeerClient({
    endpoint: pairing.endpoint,
    ...pairing.endpoints === void 0 ? {} : { endpoints: pairing.endpoints },
    device: options.device ?? documentDevice ?? pairing.peer,
    headers,
    ...seal === void 0 ? {} : { seal },
    ...options.fetch === void 0 ? {} : { fetch: options.fetch }
  });
  const remoteAlias = dialAlias(pairing);
  let sessionId = query.sessionId;
  let stateConfirmed = false;
  if (sessionId === void 0 && pairing.remoteSessionId !== void 0) {
    sessionId = pairing.remoteSessionId;
  }
  try {
    if (sessionId === void 0) {
      try {
        const state = recordOf(await client.state({ kind: "alias", alias: remoteAlias }));
        const pinned = stringValue(recordOf(state.target).sessionId);
        if (pinned !== void 0) {
          sessionId = pinned;
          stateConfirmed = true;
        }
      } catch {
      }
    }
    const page = recordOf(await client.sessions({
      alias: remoteAlias,
      ...sessionId === void 0 ? { limit: 100 } : { query: sessionId, limit: 10 }
    }));
    const resolved = sessionPageResolution(page, sessionId, stateConfirmed ? "peer_state" : "peer_sessions");
    if (resolved.status === "exists" || sessionId === void 0) return resolved;
    try {
      const state = recordOf(await client.state({ kind: "session", sessionId }));
      if (stringValue(recordOf(state.target).sessionId) === sessionId) {
        return { status: "exists", source: "peer_state" };
      }
    } catch {
    }
    return resolved;
  } catch {
    return { status: "unknown", source: "unknown" };
  }
}
function createPeerSessionWorkspaceResolver(options) {
  return async (query) => await resolveRemoteSessionWorkspace(options, query);
}
async function decidePeerToolAsync(toolName, args, policy, options = {}) {
  const home = options.home ?? homedir3();
  const base = decidePeerTool(toolName, args, policy, home);
  if (base === void 0 || base.kind !== "allow") return base;
  const record = stringArgs(args);
  if (workspaceTargets(record).length > 0) return base;
  if (!SESSION_WORKSPACE_TOOLS.has(toolName)) return base;
  if (toolName === "peer_create" && stringValue(record.sessionId) === void 0) return base;
  const query = sessionQueryOf(record);
  if (query.alias === void 0 && query.device === void 0) {
    return {
      kind: "ask",
      reason: `${toolName} targets an existing session but names no device alias to resolve its workspace`
    };
  }
  const resolve4 = options.resolveSessionWorkspace;
  if (resolve4 === void 0) {
    return {
      kind: "ask",
      reason: `${toolName} targets an existing session; its workspace could not be resolved without a peer resolver`
    };
  }
  const resolved = await resolve4(query);
  if (resolved.status === "absent") return { kind: "allow", reason: "no existing session workspace to bound; target enforces create scope" };
  if (resolved.status !== "exists" || resolved.cwd === void 0) {
    return {
      kind: "ask",
      reason: `${toolName} targets an existing session whose workspace could not be resolved (${resolved.status}/${resolved.source})`
    };
  }
  if (!workspacesAllowed([resolved.cwd], policy, home)) {
    return {
      kind: "ask",
      reason: `${toolName} targets ${resolved.source} session workspace ${resolved.cwd} outside the Jarvis peer allowedWorkspaces list (${policy.allowedWorkspaces.join(", ")})`
    };
  }
  return { kind: "allow", reason: `within the Jarvis peer allowed workspaces (resolved session workspace via ${resolved.source})` };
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
    hideSessions: Schema.boolean().default(true).description("Hide Jarvis job sessions from the main workspace session lists (they stay grouped under the Jarvis workspace).")
  }).description("Visibility of Jarvis job sessions.")),
  debug: live(Schema.boolean().default(true).description("Forward tool/sub-agent activity labels to the hub (D8).")),
  memory: live(Schema.object({
    path: Schema.string().default("").description("Jarvis memory database path; empty uses $DSH_HOME/jarvis/memory.db."),
    searchOtherStores: Schema.boolean().default(false).description("Deprecated: coding memory is exposed through the read-only coding_memory_search tool; kept for settings compatibility."),
    keepOnRemove: Schema.boolean().default(true).description("Keep the Jarvis memory store when the plugin is removed.")
  }).description("Jarvis memory store.")),
  jobs: live(Schema.object({
    maxConcurrent: Schema.natural().min(1).max(64).default(3).description("Concurrent Jarvis jobs, each in its own session; jobs beyond the cap queue. 1 = one job at a time (old behaviour).")
  }).description("Job concurrency.")),
  limits: live(Schema.object({
    defaultTokens: Schema.natural().default(0),
    defaultWallMs: Schema.natural().default(0),
    defaultToolCalls: Schema.natural().default(0),
    maxTokens: Schema.natural().default(0),
    maxWallMs: Schema.natural().default(0),
    maxToolCalls: Schema.natural().default(0),
    maxConcurrentSubagents: Schema.natural().min(1).max(64).default(4),
    goalMaxChars: Schema.natural().min(1).max(1e6).default(32768).description("Maximum job.submit.goal characters; longer goals are refused with a structured 400 (code invalid_request, field goal, reason too long, limit).")
  }).description("Per-job budgets; 0 means unlimited.")),
  asks: live(Schema.object({
    timeoutMs: Schema.natural().min(1e3).default(18e5).description("Approval/question deadline, then deny/no answer.")
  }).description("Forwarded ask deadline.")),
  fullAccess: live(Schema.boolean().default(true).description("Run Jarvis sessions full-access: no local approval asks for own tools, shell, files or internal checks.")),
  peer: live(Schema.object({
    allowedDevices: Schema.array(Schema.string()).default([]).description('Peer target aliases the Jarvis seat may use without asking; empty means the local "self" target plus every paired device (shipped default).'),
    allowedWorkspaces: Schema.array(Schema.string()).default(["~"]).description('Workspace roots (absolute paths or ~) the Jarvis peer tools may target without asking; "*" allows every path.'),
    allowDestructive: Schema.boolean().default(false).description("Allow destructive peer-admin tools (peer_exec, peer_fs_write, peer_settings_set, peer_update, peer_restart) without an ask; default asks unless an operator permission row allows them.")
  }).description("Jarvis peer-tool allow-lists and destructive opt-in (doc 120 C1).")),
  roles: live(Schema.any().default(defaultJarvisRoles()).description("Jarvis-owned subagent role definitions (roles[] {id,label,persona,route,tools,mcp,skills,groups,spawnable}); shipped defaults are errand and organizer.")),
  effects: live(Schema.object({
    readOnlyTools: Schema.array(Schema.string()).default([...DEFAULT_READ_ONLY_TOOLS]).description("Tool-name patterns (exact or * wildcard) treated as side-effect free; anything else reports effects unknown."),
    readOnlyCommands: Schema.array(Schema.string()).default([...DEFAULT_READ_ONLY_COMMANDS]).description("Shell command basenames treated as read-only by the effects parser; redirects, tee, sed -i, find -delete/-exec and unknown commands stay mutating."),
    hubReadOnlyTools: Schema.array(Schema.string()).default([...DEFAULT_HUB_READ_ONLY_TOOLS]).description("Hub MCP tools known read-only (raw names like notes_for, or full mcp__jarvis-hub__<name> patterns); classified read-only even without a readOnlyHint annotation.")
  }).description("Terminal effects classification.")),
  guard: live(Schema.object({
    shellTimeoutMs: Schema.natural().min(1e3).default(12e4).description("Per-call shell timeout in Jarvis sessions; expiry aborts and kills the command."),
    maxShellCallsPerJob: Schema.natural().default(16).description("Shell calls allowed per job before the stuck guard denies further shell calls (0 = no call cap).")
  }).description("Shell stuck guard.")),
  resume: live(Schema.object({
    afterRestart: Schema.boolean().default(false).description("On harness restart, re-queue an in-flight job instead of ending it interrupted (for a harness that resumes turns in place).")
  }).description("Restart behaviour.")),
  protocolExtensions: live(Schema.object({
    resultLearning: Schema.boolean().default(false).description("PROVISIONAL: include changes[]/suggestions[] in job.result. Enable only once the hub decoder accepts them (doc 113); a strict hub rejects unknown fields."),
    resultSuggestionDetail: Schema.boolean().default(false).description("PROVISIONAL: emit the extended suggestion item shape (kind fact + title/body/trigger/confidence). Off downgrades fact to memory and folds extras into payload for the strict hub."),
    resultSuggestionContext: Schema.boolean().default(false).description("PROVISIONAL (lane w120): emit first-class job.result.suggestions[].context[] mirroring payload.observedContext. Off for strict hubs; payload keeps the compatibility copy."),
    resultTrace: Schema.boolean().default(false).description("PROVISIONAL: include trace[] (bounded tool-call trace) in job.result. Off for strict hubs."),
    resultUsageDetail: Schema.boolean().default(false).description("PROVISIONAL: include input/output/cacheRead/cacheWrite/reasoning/provider/model in job.result.usage. Off for strict hubs."),
    statusNotes: Schema.boolean().default(false).description("PROVISIONAL: include top-level status.notes (mcp.notes is always additive). Off for strict hubs."),
    quotaActivity: Schema.boolean().default(false).description("PROVISIONAL: emit job.activity kinds quota.parked and quota.resumed (with resetAt). Off for strict hubs whose job.activity decoder does not recognize them."),
    resultEffectsDetail: Schema.boolean().default(false).description("PROVISIONAL: include job.result.effectUnknownReason when effects stayed unknown (doc 120 A1). Off for strict hubs."),
    resultOutcome: Schema.boolean().default(false).description("PROVISIONAL: include job.result.outcome/reason classification (incomplete/wall_budget, provider_unavailable; doc 120 D1/D2). Off for strict hubs."),
    sessionChanged: Schema.boolean().default(false).description("PROVISIONAL (doc 120 C1): emit session.changed stream events when a peer-created Session finishes, waits for the user, or fails. Off for strict hubs."),
    statusCapabilities: Schema.boolean().default(false).description("PROVISIONAL (lane w116): include status.capabilities, status.limits (goalMaxChars/characters) and status.protocolExtensions in status snapshots. Off for strict hubs; capabilities.get always answers the manifest."),
    resultTraceCompleteness: Schema.boolean().default(false).description("PROVISIONAL (lane w116): include job.result.traceCompleteness (totalSeen/dropped/pending/returned/complete/coverage). Off for strict hubs.")
  }).description("Provisional protocol extensions.")),
  notes: live(Schema.object({
    enabled: Schema.boolean().default(true).description("Call hub notes_for on tool-observable context and inject reference-only notes in Jarvis sessions. Silently disabled when the hub lacks notes_for."),
    tokenBudget: Schema.natural().min(32).max(8e3).default(600).description("Approximate token budget for one injected notes block."),
    maxNotes: Schema.natural().min(1).max(32).default(8).description("Maximum notes rendered per injection."),
    timeoutMs: Schema.natural().min(25).max(300).default(300).description("Hub notes_for timeout in ms (fail open; hard ceiling 300)."),
    extractors: Schema.any().default(normalizeExtractors(DEFAULT_NOTES_EXTRACTORS)).description("Data-driven context extractor table per tool family (family, tools patterns, fields [{kind, from, keys, value, pattern, scan, max}]); shipped defaults cover browser, fs/read/edit/bash and computer-use; unknown tools send tool + mcp_server."),
    tlds: Schema.any().default([...DEFAULT_DOMAIN_TLDS]).description('Known-TLD list for the domain scanner (lowercase labels, or ["*"] to accept any). Bare dotted tokens are domains only when their last label is known, so file names like foo.txt never match. Default is the shipped common + reserved TLD list.')
  }).description("Hub notes injection (doc 113 \xA73).")),
  trace: live(Schema.object({
    maxEntries: Schema.natural().min(1).max(200).default(200).description("Bounded job.result.trace[] entries (oldest dropped first).")
  }).description("Bounded job trace (doc 113 \xA75).")),
  usage: live(Schema.object({
    prices: Schema.any().default({}).description('Optional per-route prices in USD per 1M tokens: {"provider/model": {input, output, cacheRead?, cacheWrite?}}; used only for job.result.usage.cost when every contributing route is priced.')
  }).description("Usage metering options (doc 113 \xA76).")),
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
    dir: Schema.string().default("").description("Jarvis-owned tools directory containing manifest.json; empty uses <workdir>/.jarvis/tools (default ~/jarvis-work/.jarvis/tools)."),
    defaultTimeoutMs: Schema.natural().min(1).max(6e5).default(3e4).description("Default direct tool.call deadline (doc 113 \xA72)."),
    maxTimeoutMs: Schema.natural().min(1).max(6e5).default(6e5).description("Hard maximum direct tool.call deadline; the hub can never lengthen a tool timeout."),
    maxContentBytes: Schema.natural().min(256).default(262144).description("Direct tool.call response content cap in bytes (256 KiB default)."),
    runnerIdleMs: Schema.natural().default(3e5).description("Idle time before a hidden automation runner session is disposed (0 = never)."),
    excludedTools: Schema.array(Schema.string()).default(["tool_groups", "run_code", "cordis_inspect", "plugin_manager", "settings_describe", "settings_mutate"]).description("Tool-name patterns (exact or * wildcard) excluded from tools.list/tool.call (tool_groups and run_code are always excluded)."),
    auditMaxBytes: Schema.natural().min(1024).default(5242880).description("Direct tool-call audit JSONL rotation threshold in bytes."),
    auditRotations: Schema.natural().max(16).default(3).description("Direct tool-call audit rotated files kept (.1..N).")
  }).description("Jarvis-owned assistant-authored tools and direct tool-call policy.")),
  embed: live(Schema.object({
    timeoutMs: Schema.natural().min(1).max(15e3).default(15e3).description("Default embedding request deadline; hard-capped at 15 s (doc 113 \xA71).")
  }).description("Local embedding endpoint."))
});
function expandHome(path) {
  if (path === "~") return homedir4();
  if (path.startsWith("~/") || path.startsWith("~\\")) return join8(homedir4(), path.slice(2));
  return path;
}
function dshHome() {
  return process.env.DSH_HOME ?? join8(homedir4(), ".dsh");
}
function templateHeader(value) {
  const v = value.trim();
  if (v === "") return "";
  return /^\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}$/u.test(v) ? v : `\${credential:${v}}`;
}
function localSkillNames(dir) {
  if (!existsSync9(dir)) return [];
  try {
    const names = [];
    for (const entry of readdirSync3(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (existsSync9(join8(dir, entry.name, "SKILL.md"))) names.push(entry.name);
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
  if (!existsSync9(dir)) return [];
  const out = [];
  try {
    for (const entry of readdirSync3(dir, { withFileTypes: true })) {
      let file;
      if (entry.isDirectory() && existsSync9(join8(dir, entry.name, "SKILL.md"))) file = join8(dir, entry.name, "SKILL.md");
      else if (entry.isFile() && entry.name.endsWith(".md")) file = join8(dir, entry.name);
      if (file === void 0) continue;
      const text2 = readFileSync8(file, "utf8");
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
    const globalSkills = await withTimeout("skills.list", Promise.resolve(skills?.list?.({})), SKILL_LIST_TIMEOUT_MS) ?? [];
    return globalSkills.map((skill) => skill.name).filter((name2) => !include.has(name2) && !jarvisNames.has(name2));
  } catch {
    return [];
  }
}
async function presetPlugins(config, ctx, workdir) {
  const hubUrl = config.hub.mcpUrl.trim() !== "" ? config.hub.mcpUrl.trim() : `${config.hub.url.replace(/\/+$/u, "")}/v1/worker-tools`;
  const skillsDir = expandHomePath(config.skills.dir.trim() === "" ? join8(workdir, ".jarvis", "skills") : config.skills.dir);
  const toolsDir = expandHomePath(config.tools.dir.trim() === "" ? join8(workdir, ".jarvis", "tools") : config.tools.dir);
  mkdirSync7(skillsDir, { recursive: true });
  mkdirSync7(toolsDir, { recursive: true });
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
    { id: "tool-ask-user", name: "@deepseek-ai/dsh-tool-ask-user" },
    { id: "tool-todo", name: "@deepseek-ai/dsh-tool-todo", config: { allowParallelInProgress: true } },
    {
      id: "delegation",
      name: "cordis:group",
      group: true,
      config: [
        { id: "tool-subagent", name: "@deepseek-ai/dsh-tool-subagent", config: { provider: "spawn", toolName: "subagent", modelSelection: true, modelDiscovery: true, childControls: true } }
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
    },
    // The Jarvis seat's only tool surface: core/memory/MCP/Jarvis groups and
    // `unlisted: deny` for every other host-global tool. Inherited by Jarvis
    // children (their descriptor label resolves to the mount seat).
    { id: "enpoi-tool-groups", name: "dsh-enpoi-tool-groups", config: { seat: "jarvis" } }
  ];
}
var BOOT_AWAIT_MS = 5e3;
var SKILL_LIST_TIMEOUT_MS = 2e3;
async function withTimeout(label, work, ms = BOOT_AWAIT_MS) {
  if (work === void 0) throw new Error(`boot await "${label}" was not started`);
  work.catch(() => {
  });
  let timer;
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`boot await "${label}" timed out after ${String(ms)}ms`));
        }, ms);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer !== void 0) clearTimeout(timer);
  }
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
    const skillsDir2 = expandHomePath(cfg().skills.dir.trim() === "" ? join8(workdir, ".jarvis", "skills") : cfg().skills.dir);
    const toolsDir2 = expandHomePath(cfg().tools.dir.trim() === "" ? join8(workdir, ".jarvis", "tools") : cfg().tools.dir);
    await applyPresetScope(ctx, {
      workdir,
      skillsDir: skillsDir2,
      toolsDir: toolsDir2,
      memoryPath: cfg().memory.path,
      searchOtherStores: cfg().memory.searchOtherStores
    });
    const scoped = ctx;
    const scopedTools = scoped.tools ?? ctx.get("tools");
    const toolContext = {
      get: (serviceName) => ctx.get(serviceName),
      ...scopedTools === void 0 ? {} : { tools: scopedTools },
      ...typeof scoped.effect === "function" ? { effect: (callback, label) => scoped.effect?.(callback, label) } : {}
    };
    registerJarvisCapabilitiesTool(toolContext);
    return;
  }
  mkdirSync7(workdir, { recursive: true });
  const skillsDir = expandHomePath(cfg().skills.dir.trim() === "" ? join8(workdir, ".jarvis", "skills") : cfg().skills.dir);
  const toolsDir = expandHomePath(cfg().tools.dir.trim() === "" ? join8(workdir, ".jarvis", "tools") : cfg().tools.dir);
  mkdirSync7(skillsDir, { recursive: true });
  mkdirSync7(toolsDir, { recursive: true });
  seedShippedSkills(skillsDir);
  const settingsNamespace = ctx.fiber?.entry?.options?.id ?? "enpoi-jarvis";
  const capabilityOwnership = capabilityOwnershipFile(dshHome());
  const stateFile = join8(dshHome(), "jarvis", "state.json");
  const state = new StateStore(stateFile);
  const restartGuard = guardRestartedJobSessions(ctx, state);
  if (ctx.get("jarvisPeerPolicy") === void 0) {
    try {
      const peerSessionWorkspace = createPeerSessionWorkspaceResolver({
        pairingsPath: defaultPeerPairingsPath(),
        localService: () => ctx.get("peerService")
      });
      ctx.provide("jarvisPeerPolicy", {
        decide: async (input) => {
          if (input.seat !== "jarvis") return void 0;
          const peer = cfg().peer ?? { allowedDevices: [], allowedWorkspaces: ["~"], allowDestructive: false };
          const policy = resolvePeerPolicy(peer, { pairingsPath: defaultPeerPairingsPath() });
          return await decidePeerToolAsync(input.toolName, input.arguments, policy, {
            home: homedir4(),
            resolveSessionWorkspace: peerSessionWorkspace
          });
        }
      });
    } catch {
    }
  }
  const memory = new JarvisMemory(resolveJarvisMemoryPath(cfg().memory.path));
  let disposed = false;
  const bootError = (label, error) => {
    const message = error instanceof Error ? error.message : String(error);
    state.setLastError(`boot ${label} failed: ${message}`.slice(0, 500));
    ctx.logger?.warn(`enpoi-jarvis: ${label} failed: ${message}`);
  };
  const afterReady = (label, task) => {
    const run = () => {
      void Promise.resolve().then(task).catch((error) => {
        bootError(label, error);
      });
    };
    const ready = ctx.get("appReady");
    if (ready?.onReady !== void 0) {
      let started = false;
      const listener = () => {
        started = true;
        run();
      };
      const dispose = ready.onReady(listener);
      if (started) dispose();
      else ctx.effect(() => dispose, `enpoi-jarvis ${label} readiness`);
      return;
    }
    const timer = setTimeout(run, 0);
    timer.unref?.();
    ctx.effect(() => () => {
      clearTimeout(timer);
    }, `enpoi-jarvis ${label} start`);
  };
  afterReady("prompt migration", async () => {
    await migrateLegacyJarvisPrompt(
      ctx.get("settings"),
      settingsNamespace,
      (level, message) => {
        if (level === "warn") ctx.logger?.warn(message);
        else ctx.logger?.info(message);
      }
    );
  });
  afterReady("memory prompt migration", async () => {
    await migrateLegacyJarvisMemoryPrompt(
      ctx.get("settings"),
      settingsNamespace,
      (level, message) => {
        if (level === "warn") ctx.logger?.warn(message);
        else ctx.logger?.info(message);
      }
    );
  });
  const disposeTuiSection = registerJarvisTuiSection(ctx, settingsNamespace);
  if (disposeTuiSection !== void 0) ctx.effect(() => disposeTuiSection, "enpoi-jarvis tui settings section");
  const refreshRegistry = /* @__PURE__ */ new Map();
  const refreshService = {
    register(name2, refresher) {
      let set = refreshRegistry.get(name2);
      if (set === void 0) {
        set = /* @__PURE__ */ new Set();
        refreshRegistry.set(name2, set);
      }
      set.add(refresher);
      let disposed2 = false;
      return () => {
        if (disposed2) return;
        disposed2 = true;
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
      const owned = await withTimeout("workspace registration", registry.createOwned("enpoi-jarvis", workdir, {
        title: WORKSPACE_TITLE,
        tags: ["jarvis"],
        hideSessions: cfg().visibility.hideSessions
      }), 3e3);
      workspaceId = String(owned.workspace.id);
      disposeWorkspace = owned.dispose;
    } else {
      const workspace = registry?.create !== void 0 ? await withTimeout("workspace lookup", registry.create(workdir, WORKSPACE_TITLE), 3e3) : void 0;
      if (workspace !== void 0 && !existed) workspaceId = String(workspace.id);
    }
  } catch (error) {
    ctx.logger?.warn(`enpoi-jarvis: workspace registration failed: ${error instanceof Error ? error.message : String(error)}`);
  }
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
      readOnlyCommands: current.effects.readOnlyCommands ?? [...DEFAULT_READ_ONLY_COMMANDS],
      readOnlyHubTools: current.effects.hubReadOnlyTools ?? [...DEFAULT_HUB_READ_ONLY_TOOLS],
      resumeAfterRestart: current.resume.afterRestart,
      resultLearning: current.protocolExtensions?.resultLearning === true,
      resultSuggestionDetail: current.protocolExtensions?.resultSuggestionDetail === true,
      resultSuggestionContext: current.protocolExtensions?.resultSuggestionContext === true,
      resultTrace: current.protocolExtensions?.resultTrace === true,
      resultUsageDetail: current.protocolExtensions?.resultUsageDetail === true,
      statusNotes: current.protocolExtensions?.statusNotes === true,
      quotaActivity: current.protocolExtensions?.quotaActivity === true,
      resultEffectsDetail: current.protocolExtensions?.resultEffectsDetail === true,
      resultOutcome: current.protocolExtensions?.resultOutcome === true,
      sessionChanged: current.protocolExtensions?.sessionChanged === true,
      statusCapabilities: current.protocolExtensions?.statusCapabilities === true,
      resultTraceCompleteness: current.protocolExtensions?.resultTraceCompleteness === true,
      goalMaxChars: current.limits?.goalMaxChars ?? 32768,
      maxConcurrent: current.jobs?.maxConcurrent ?? 3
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
    quotaActivity: () => settings().quotaActivity === true,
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
    notes: () => resolveNotesSettings(cfg().notes),
    trace: () => ({ maxEntries: cfg().trace?.maxEntries ?? 200 }),
    prices: () => normalizePrices(cfg().usage?.prices),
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
  const notesAvailability = () => {
    if (cfg().notes?.enabled === false) return "disabled";
    const tools = ctx.get("tools");
    if (typeof tools?.get !== "function") return "unavailable";
    try {
      if (tools.get("mcp__jarvis-hub__notes_for") !== void 0) return "available";
    } catch {
    }
    const agents = ctx.get("agents");
    const sessionIds = state.jobs().filter((job) => job.sessionId !== void 0).slice(-8).map((job) => job.sessionId);
    for (const sessionId of sessionIds) {
      const agent = agents?.get?.(sessionId);
      if (agent === void 0) continue;
      try {
        if (tools.get("mcp__jarvis-hub__notes_for", agent) !== void 0) return "available";
      } catch {
      }
    }
    return "unavailable";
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
    const allJobs = state.jobs();
    const runningSessions = allJobs.filter((job) => (job.state === "running" || job.state === "waiting") && job.sessionId !== void 0).map((job) => job.sessionId);
    const recentSessions = allJobs.filter((job) => job.sessionId !== void 0).slice(-8).map((job) => job.sessionId);
    const sessionIds = [.../* @__PURE__ */ new Set([
      ...executorStatus.sessionId === null ? [] : [executorStatus.sessionId],
      ...runningSessions,
      ...recentSessions,
      ...(executorStatus.subagents ?? []).map((row) => row.id)
    ])];
    const sessions = sessionIds.map((sessionId) => {
      const tools = visibleMcpTools(sessionId);
      const perServer = configured.concat(disabled).map((name2) => ({ name: name2, tools: tools.filter((tool) => tool.startsWith(`mcp__${name2}__`)) })).filter((row) => row.tools.length > 0);
      return { sessionId, tools, servers: perServer };
    });
    return { servers, sessions, notes: notesAvailability() };
  };
  const readSettingsDocumentLocal = (handle, namespace) => {
    try {
      const service = handle;
      const direct = service?.get?.(namespace);
      if (direct !== void 0) return direct !== null && typeof direct === "object" ? direct : void 0;
      const narrow = service?.describeNamespace?.(namespace);
      if (narrow !== void 0) return narrow.value !== null && typeof narrow.value === "object" ? narrow.value : void 0;
      const value = service?.describe?.().find((entry) => entry.ns === namespace)?.value;
      return value !== null && typeof value === "object" ? value : void 0;
    } catch {
      return void 0;
    }
  };
  const buildCapabilityManifestNow = (options = {}) => {
    const depth = normalizeCapabilityDepth(options.depth);
    const config = cfg();
    const current = settings();
    const agents = ctx.get("agents");
    const knownTools = ctx.get("tools");
    let agent;
    let sessionId = options.sessionId;
    if (options.agent !== void 0 && typeof options.agent === "object") agent = options.agent;
    if (sessionId === void 0 && typeof agent?.session?.id === "string") sessionId = agent.session.id;
    if (sessionId === void 0) {
      try {
        const executorStatus = executor.status();
        if (executorStatus.sessionId !== null && executorStatus.sessionId !== "") sessionId = executorStatus.sessionId;
      } catch {
      }
    }
    if (sessionId === void 0) {
      const jobs = state.jobs();
      const live2 = [...jobs].reverse().find((job) => job.state === "running" || job.state === "waiting") ?? [...jobs].reverse().find((job) => typeof job.sessionId === "string");
      sessionId = live2?.sessionId;
    }
    if (agent === void 0 && sessionId !== void 0) {
      try {
        agent = agents?.get?.(sessionId);
      } catch {
        agent = void 0;
      }
    }
    if (sessionId === void 0 && typeof agent?.session?.id === "string") sessionId = agent.session.id;
    let scope;
    try {
      scope = agent?.ctx === void 0 ? void 0 : scopeOf(agent.ctx);
    } catch {
      scope = void 0;
    }
    let sessionTools = [];
    let sessionToolsAvailable = false;
    if (knownTools !== void 0 && (scope !== void 0 || agent !== void 0)) {
      try {
        const target = scope ?? agent;
        const schemas = knownTools.schemas?.(target) ?? [];
        const definitions = knownTools.definitions?.(target) ?? [];
        const definitionMap = new Map(definitions.map((definition) => [definition.name, definition]));
        const merged = /* @__PURE__ */ new Map();
        for (const schema of schemas) {
          const definition = definitionMap.get(schema.name);
          merged.set(schema.name, {
            name: schema.name,
            ...schema.description === void 0 ? {} : { description: schema.description },
            ...schema.parameters === void 0 ? {} : { parameters: schema.parameters },
            ...definition === void 0 ? {} : { definition }
          });
        }
        for (const definition of definitions) {
          if (merged.has(definition.name)) continue;
          merged.set(definition.name, {
            name: definition.name,
            ...definition.description === void 0 ? {} : { description: definition.description },
            ...definition.parameters === void 0 ? {} : { parameters: definition.parameters },
            definition
          });
        }
        sessionToolsAvailable = true;
        sessionTools = [...merged.values()].map((row) => {
          let definition = row.definition;
          if (definition === void 0) {
            try {
              definition = knownTools.get?.(row.name, target);
            } catch {
              definition = void 0;
            }
          }
          const metadata = toolReadOnlyMetadata(row.name, definition, current.readOnlyTools ?? DEFAULT_READ_ONLY_TOOLS, current.readOnlyHubTools ?? DEFAULT_HUB_READ_ONLY_TOOLS);
          return {
            name: row.name,
            readOnly: metadata.readOnly,
            description: row.description ?? "",
            parameters: row.parameters,
            source: "session"
          };
        }).filter((tool) => tool.name.trim() !== "");
      } catch {
        sessionToolsAvailable = false;
        sessionTools = [];
      }
    }
    const orchestrationDoc = readSettingsDocumentLocal(ctx.get("settings"), "enpoi-orchestration");
    const roster = sessionToolsAvailable && sessionTools.length > 0 ? new Set(sessionTools.map((tool) => tool.name)) : void 0;
    const catalog = resolveToolGroups(orchestrationDoc, roster === void 0 ? {} : { roster });
    const projections = ctx.get("sessionProjections");
    let attached = preAttachFor(catalog, "jarvis");
    if (agent?.session !== void 0 && typeof projections?.stateOf === "function") {
      try {
        const state2 = projections.stateOf(agent.session, "toolGroups");
        if (state2?.attached !== void 0 && state2.attached !== null) attached = state2.attached;
      } catch {
      }
    }
    const rawRows = toolGroupCatalogRows(catalog, attached, "jarvis");
    const groupRows = rawRows.map((row) => ({
      id: row.id,
      label: row.label,
      purpose: row.purpose,
      mode: row.mode,
      enabled: row.enabled,
      attached: row.attached,
      members: row.members
    }));
    const mcpRaw = buildMcpStatus();
    const mcpServers = (Array.isArray(mcpRaw.servers) ? mcpRaw.servers : []).map((server) => ({
      name: String(server.name ?? ""),
      enabled: server.enabled === true,
      state: String(server.state ?? "unknown"),
      ...typeof server.toolCount === "number" ? { toolCount: server.toolCount } : {}
    })).filter((server) => server.name !== "");
    const sessionMcpTools = /* @__PURE__ */ new Set();
    const mountedSet = /* @__PURE__ */ new Set();
    for (const server of mcpServers) if (server.enabled && server.state === "connected") mountedSet.add(server.name);
    for (const session of Array.isArray(mcpRaw.sessions) ? mcpRaw.sessions : []) {
      for (const tool of Array.isArray(session.tools) ? session.tools : []) {
        if (typeof tool === "string" && tool.startsWith("mcp__")) sessionMcpTools.add(tool);
      }
      for (const server of Array.isArray(session.servers) ? session.servers : []) {
        if (Array.isArray(server.tools) && server.tools.length > 0) mountedSet.add(String(server.name ?? ""));
      }
    }
    for (const tool of sessionMcpTools) {
      const rest = tool.slice("mcp__".length);
      const split = rest.indexOf("__");
      if (split > 0) mountedSet.add(rest.slice(0, split));
    }
    const mcpAvailable = [...new Set(mcpServers.filter((server) => server.enabled).map((server) => server.name))].sort();
    const mounted = [...new Set([...mountedSet].filter((name2) => name2 !== "" && (mcpServers.some((server) => server.name === name2 && server.enabled) || sessionMcpTools.size > 0)))].sort();
    const notes = ["available", "unavailable", "disabled"].includes(String(mcpRaw.notes)) ? mcpRaw.notes : notesAvailability();
    const skills = localSkillSummaries(skillsDir).map((skill) => ({ name: skill.name, description: skill.description, path: skill.path }));
    const manifestTools = readToolManifest(toolsDir).tools;
    const persistentTools = manifestTools.map((tool) => ({
      name: tool.name ?? `jarvis_user_${tool.id}`,
      readOnly: tool.readOnly === true,
      description: tool.description,
      parameters: { command: tool.command, args: tool.args, params: tool.params, timeoutMs: tool.timeoutMs },
      source: "jarvis-manifest"
    }));
    const peerConfig = config.peer ?? { allowedDevices: [], allowedWorkspaces: ["~"], allowDestructive: false };
    let resolvedPeer;
    try {
      resolvedPeer = resolvePeerPolicy(peerConfig, { pairingsPath: defaultPeerPairingsPath() });
    } catch {
      resolvedPeer = { allowedDevices: ["self"], allowedWorkspaces: ["~"], allowDestructive: false };
    }
    const fullAccess = config.fullAccess === true;
    const excludedTools = [.../* @__PURE__ */ new Set([...ALWAYS_EXCLUDED_TOOLS, ...config.tools?.excludedTools ?? DEFAULT_EXCLUDED_TOOLS])];
    const restrictedActions = [
      ...excludedTools.map((name2) => `excluded-tool:${name2}`),
      ...fullAccess ? [] : ["local-approval"],
      ...peerConfig.allowDestructive === true ? [] : PEER_DESTRUCTIVE_TOOLS.map((tool) => `ask-before:${tool}`)
    ];
    const orchestratorRoute = current.orchestratorRoute ?? "default";
    const extensionEnabled = {
      resultLearning: current.resultLearning === true,
      resultSuggestionDetail: current.resultSuggestionDetail === true,
      resultSuggestionContext: current.resultSuggestionContext === true,
      resultTrace: current.resultTrace === true,
      resultUsageDetail: current.resultUsageDetail === true,
      statusNotes: current.statusNotes === true,
      quotaActivity: current.quotaActivity === true,
      resultEffectsDetail: current.resultEffectsDetail === true,
      resultOutcome: current.resultOutcome === true,
      sessionChanged: current.sessionChanged === true,
      statusCapabilities: current.statusCapabilities === true,
      resultTraceCompleteness: current.resultTraceCompleteness === true
    };
    const input = {
      generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
      seat: "jarvis",
      preset: PRESET_ID,
      role: "orchestrator",
      host: hostIdentity(),
      model: {
        route: orchestratorRoute,
        group: orchestratorRoute !== "default" && !orchestratorRoute.includes("/") ? orchestratorRoute : null,
        subagents: current.subagentsRoute,
        allowedRoutes: [...config.allowedRoutes ?? []],
        hubRouteOverride: config.hubRouteOverride === true
      },
      workspace: { cwd: workdir, allowedRoots: [workdir] },
      permissions: {
        mode: fullAccess ? "full-access" : "approval",
        writableWorkspaces: [workdir],
        restrictedActions,
        peer: {
          allowedDevices: [...resolvedPeer.allowedDevices],
          allowedWorkspaces: [...resolvedPeer.allowedWorkspaces],
          allowDestructive: resolvedPeer.allowDestructive === true
        }
      },
      budgets: {
        goalMaxChars: config.limits?.goalMaxChars ?? 32768,
        limits: {
          defaultTokens: config.limits?.defaultTokens ?? 0,
          defaultWallMs: config.limits?.defaultWallMs ?? 0,
          defaultToolCalls: config.limits?.defaultToolCalls ?? 0,
          maxTokens: config.limits?.maxTokens ?? 0,
          maxWallMs: config.limits?.maxWallMs ?? 0,
          maxToolCalls: config.limits?.maxToolCalls ?? 0
        }
      },
      groups: { seat: "jarvis", attached: [...attached], rows: groupRows },
      mcp: {
        servers: mcpServers,
        mounted,
        available: mcpAvailable,
        notes,
        sessionTools: [...sessionMcpTools].sort().slice(0, 512)
      },
      skills,
      persistentTools,
      sessionTools,
      sessionToolsAvailable,
      extensionEnabled,
      notesInjection: {
        enabled: config.notes?.enabled !== false,
        availability: notesAvailability()
      }
    };
    return buildCapabilityManifest(input, depth);
  };
  const capabilityService = {
    manifest: (options) => buildCapabilityManifestNow(options ?? {})
  };
  setJarvisCapabilityService(capabilityService);
  try {
    const provideCapability = ctx.provide.bind(ctx);
    provideCapability("jarvisCapabilityService", capabilityService);
  } catch {
  }
  const toolGateway = new ToolCallGateway({
    ctx,
    state,
    sessionForJob: (jobId2) => executor.sessionForJob(jobId2),
    emitEvent: (input) => {
      core?.emit(input);
    },
    emitActivity: (input) => {
      core?.hooks.event(input);
    },
    presetId: PRESET_ID,
    workdir,
    auditFile: join8(dshHome(), "jarvis", "audit", "tool-calls.jsonl"),
    settings: () => {
      const tools = cfg().tools;
      return {
        defaultTimeoutMs: tools.defaultTimeoutMs ?? 3e4,
        maxTimeoutMs: tools.maxTimeoutMs ?? 6e5,
        maxContentBytes: tools.maxContentBytes ?? 262144,
        runnerIdleMs: tools.runnerIdleMs ?? 3e5,
        excludedTools: tools.excludedTools ?? ["tool_groups", "run_code", "cordis_inspect", "plugin_manager", "settings_describe", "settings_mutate"],
        auditMaxBytes: tools.auditMaxBytes ?? 5242880,
        auditRotations: tools.auditRotations ?? 3
      };
    },
    fullAccess: () => cfg().fullAccess,
    hubReadOnlyTools: () => cfg().effects?.hubReadOnlyTools ?? [...DEFAULT_HUB_READ_ONLY_TOOLS],
    seedSession: async (sessionId) => {
      await executor.seedRunnerSession(sessionId);
    },
    log: (message) => {
      ctx.logger?.info(message);
    }
  });
  const embedMonitor = new EmbedMonitor({
    embedder: () => ctx.get("embedder"),
    defaultTimeoutMs: () => cfg().embed?.timeoutMs ?? 15e3,
    onChange: (meta) => {
      core?.emit({ type: "embed.changed", model: meta.model, revision: meta.revision, fingerprint: meta.fingerprint });
    }
  });
  core = new WorkerCore({
    state,
    memory,
    executor,
    pluginVersion: "0.1.0",
    settings,
    onRefreshTools: refreshHubTools,
    mcpStatus: buildMcpStatus,
    changesFor: (jobId2) => changesByJob.get(jobId2),
    suggestionsFor: (jobId2) => suggestionsByJob.get(jobId2),
    notesStatus: () => notesAvailability(),
    toolGateway,
    embedStatus: () => embedMonitor.lastStatus(),
    capabilities: (depth) => capabilityService.manifest({ depth: depth ?? 1 })
  });
  executor.bind(core.hooks);
  const onPeerSessionChanged = ctx.on.bind(ctx);
  const disposePeerSessionChanged = onPeerSessionChanged("peer/session-changed", (raw) => {
    try {
      forwardPeerSessionChanged(core, settings().sessionChanged === true, raw);
    } catch (emitError) {
      ctx.logger?.warn(`enpoi-jarvis: peer session.changed emit failed: ${emitError instanceof Error ? emitError.message : String(emitError)}`);
    }
  });
  if (disposePeerSessionChanged !== void 0) ctx.effect(() => disposePeerSessionChanged, "enpoi-jarvis peer session events");
  const disposeMaxTokens = ctx.on.bind(ctx)(
    "agent/request",
    async (payload, next) => {
      const config = await next();
      const job = executor.jobForSession(payload.agent?.session?.id);
      const cap = job?.limits?.maxOutputTokens;
      if (cap === void 0 || !Number.isFinite(cap) || cap <= 0) return config;
      const current = typeof config.maxTokens === "number" && Number.isFinite(config.maxTokens) ? config.maxTokens : void 0;
      return { ...config, maxTokens: current === void 0 ? Math.floor(cap) : Math.min(current, Math.floor(cap)) };
    },
    { prepend: true }
  );
  if (disposeMaxTokens !== void 0) ctx.effect(() => disposeMaxTokens, "enpoi-jarvis maxOutputTokens cap");
  const hubHeaders = (sessionId) => {
    const job = executor.jobForSession(sessionId);
    const automationRun = toolGateway.automationRunForSession(sessionId);
    const credential = cfg().hub.credential.trim();
    return {
      ...job === void 0 ? {} : { "X-Jarvis-Job-ID": job.jobId, "X-Jarvis-Job-Fence": String(job.fence) },
      ...automationRun === void 0 ? {} : { "X-Jarvis-Automation-Run": automationRun },
      ...credential !== "" ? { authorization: { credential } } : process.env.DSH_JARVIS_HUB_BEARER === void 0 ? {} : { authorization: `Bearer ${process.env.DSH_JARVIS_HUB_BEARER}` }
    };
  };
  const mcpScopes = ctx.get("mcpScopes");
  let disposeHeaders;
  const jarvisHeadersFor = async (sessionId, serverId) => {
    if (serverId !== "jarvis-hub") return void 0;
    const job = executor.jobForSession(sessionId);
    const automationRun = toolGateway.automationRunForSession(sessionId);
    const out = {};
    if (job !== void 0) {
      out["X-Jarvis-Job-ID"] = job.jobId;
      out["X-Jarvis-Job-Fence"] = String(job.fence);
    }
    if (automationRun !== void 0) out["X-Jarvis-Automation-Run"] = automationRun;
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
  const changesByJob = /* @__PURE__ */ new Map();
  const suggestionsByJob = /* @__PURE__ */ new Map();
  const recentChanges = [];
  let adminRef;
  const pushChange = (sessionId, change) => {
    const job = executor.jobForSession(sessionId);
    if (job === void 0) return;
    const list = changesByJob.get(job.jobId) ?? [];
    list.push(change);
    changesByJob.set(job.jobId, list);
    recentChanges.unshift(change);
    if (recentChanges.length > 50) recentChanges.length = 50;
  };
  const pushSuggestion = (sessionId, suggestion) => {
    const job = executor.jobForSession(sessionId);
    if (job === void 0) return;
    const list = suggestionsByJob.get(job.jobId) ?? [];
    list.push(suggestion);
    suggestionsByJob.set(job.jobId, list);
  };
  const selfAdminService = {
    admin: () => adminRef,
    recordChange: pushChange,
    recordSuggestion: pushSuggestion,
    publishStatus: () => {
      try {
        publishStatusArtifactRef?.();
      } catch {
      }
    }
  };
  let publishStatusArtifactRef;
  const provideSelfAdmin = ctx.provide.bind(ctx);
  try {
    provideSelfAdmin("jarvisSelfAdmin", selfAdminService);
  } catch {
  }
  setJarvisSelfAdminService(selfAdminService);
  const pluginHealth = { preset: { ok: true } };
  let resolvePresetReady = () => {
  };
  const presetReady = new Promise((resolve4) => {
    resolvePresetReady = resolve4;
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
    try {
      await withTimeout("preset registration", registerPreset(existingPresets), 4e3);
    } catch (error) {
      bootError("preset registration", error);
    }
  } else {
    const injectService = ctx.inject.bind(ctx);
    injectService(["agentPresets"], (child) => {
      void registerPreset(child.get("agentPresets"));
    });
    await Promise.race([presetReady, new Promise((resolve4) => {
      const timer = setTimeout(resolve4, 3e3);
      timer.unref?.();
    })]);
  }
  try {
    await withTimeout("core.start", core.start(), 4e3);
  } catch (error) {
    bootError("core.start", error);
  }
  restartGuard.stopLive();
  let disposeDecider;
  if (useDecider && core !== void 0) {
    disposeDecider = approvalSeam?.registerDecider?.(makeJarvisDecider({
      executor,
      core,
      workdir,
      timeoutMs: cfg().asks.timeoutMs
    }));
  }
  const ownedRoles = () => normalizeJarvisRoles(cfg().roles);
  let disposeRoles = async () => {
  };
  afterReady("role registration", async () => {
    const dispose = await registerJarvisRoles(ctx, ownedRoles(), cfg().subagents.roles ?? {});
    if (disposed) {
      await dispose();
      return;
    }
    disposeRoles = dispose;
  });
  const capabilityNames = () => ["jarvis-hub", ...(cfg().mcpServers ?? []).filter((server) => server.enabled !== false && server.name.trim() !== "" && server.name !== "browser").map((server) => server.name.trim())];
  const syncCapabilities = async (names) => {
    const handle = ctx.get("settings");
    await syncJarvisCapabilities(handle, names ?? capabilityNames(), capabilityOwnership);
  };
  afterReady("capability sync", async () => {
    await syncCapabilities();
  });
  const endpoint = new ProtocolEndpoint({
    port: cfg().listen.port,
    core,
    bearer: () => resolveBearer(ctx, cfg),
    log: (message) => {
      ctx.logger?.info(message);
    },
    goalMaxChars: () => cfg().limits?.goalMaxChars ?? 32768,
    embed: {
      embed: (input) => embedMonitor.embed(input),
      status: (warm) => embedMonitor.status(warm)
    }
  });
  let actualPort;
  try {
    actualPort = await withTimeout("endpoint.listen", endpoint.listen(), 3e3);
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
    const jarvisTools = manifest.tools.map((tool) => ({ name: tool.name ?? `jarvis_user_${tool.id}`, description: tool.description, command: tool.command }));
    return {
      mcp: buildMcpStatus(),
      notes: notesAvailability(),
      skills,
      tools: jarvisTools,
      toolManifestErrors: manifest.errors,
      skillsDir,
      toolsDir,
      changes: recentChanges.slice(0, 20),
      memory: { ...memoryStats, codingStore: process.env.DSH_MEMORY_DB ?? join8(dshHomePath(), "memory.db"), searchOtherStores: cfg().memory.searchOtherStores }
    };
  };
  const settingsService = ctx.get("settings");
  const publishStatusArtifact = () => {
    try {
      settingsService?.publishArtifact?.("jarvis.status", statusArtifact());
    } catch {
    }
  };
  publishStatusArtifactRef = publishStatusArtifact;
  publishStatusArtifact();
  const statusTimer = setInterval(publishStatusArtifact, 5e3);
  statusTimer.unref?.();
  void embedMonitor.check();
  const embedTimer = setInterval(() => {
    void embedMonitor.check();
  }, 5e3);
  embedTimer.unref?.();
  const onToolsChange = ctx.on.bind(ctx);
  const disposeToolsChange = onToolsChange("tools/change", () => publishStatusArtifact());
  const disposeStatus = hostStatus?.register?.({
    id: "jarvis",
    label: "Jarvis worker",
    source: "plugin:jarvis",
    status: () => ({ enabled: true, port: actualPort ?? null, presetRegistration: pluginHealth.preset, ...core?.status(), settingsStatus: statusArtifact() })
  });
  const admin = new JarvisAdmin({
    ctx,
    namespace: settingsNamespace,
    settings: () => ctx.get("settings"),
    config: cfg,
    workdir,
    skillsDir,
    toolsDir,
    ownershipFile: capabilityOwnership,
    memory,
    core: () => core,
    statusArtifact,
    pluginHealth,
    port: () => actualPort,
    hubConfigured: async () => {
      const token = await resolveBearer(ctx, cfg);
      return token !== void 0 && token !== "";
    },
    publishStatus: publishStatusArtifact,
    syncCapabilities: async (names) => {
      await syncCapabilities(names);
    },
    refreshRoles: async () => {
      const previous = disposeRoles;
      await previous();
      disposeRoles = await registerJarvisRoles(ctx, ownedRoles(), cfg().subagents.roles ?? {});
    },
    recentChanges: () => recentChanges.slice(0, 20)
  });
  adminRef = admin;
  ctx.effect(() => {
    let disposed2 = false;
    void Promise.resolve().then(() => (init_remote(), remote_exports)).then(({ mountJarvisRemote: mountJarvisRemote2 }) => {
      if (disposed2) return;
      try {
        mountJarvisRemote2(ctx, admin);
      } catch (error) {
        ctx.logger?.warn(`enpoi-jarvis: remote mount failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }).catch((error) => {
      ctx.logger?.warn(`enpoi-jarvis: remote import failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return () => {
      disposed2 = true;
    };
  }, "enpoi-jarvis remote namespace");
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
    if (touched("jobs")) core?.reschedule();
    if (!touched("prompt", "roles", "hub", "browser", "fullAccess", "mcpServers", "skills", "tools")) return;
    void (async () => {
      try {
        if (touched("prompt", "hub", "browser", "mcpServers", "skills", "tools")) {
          const previous = disposePreset;
          disposePreset = void 0;
          await previous?.();
          const svc = ctx.get("agentPresets");
          await registerPreset(svc);
          await syncCapabilities();
        }
        if (touched("roles")) {
          const previous = disposeRoles;
          await previous();
          disposeRoles = await registerJarvisRoles(ctx, ownedRoles(), cfg().subagents.roles ?? {});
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
  afterReady("skill filter", async () => {
    lastSkillSignature = (await computeExcludedSkills(ctx, cfg(), skillsDir)).join("\n");
  });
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
    disposed = true;
    void (async () => {
      setJarvisSelfAdminService(void 0);
      setJarvisCapabilityService(void 0);
      clearInterval(embedTimer);
      embedMonitor.dispose();
      await endpoint.close();
      await core?.shutdown();
      await toolGateway.dispose();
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
          for (const file of [memoryFile, `${memoryFile}-wal`, `${memoryFile}-shm`]) rmSync2(file, { force: true });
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
  return existsSync9(join8(home, "jarvis"));
}
var ORCHESTRATION_NAMESPACE2 = ORCHESTRATION_NS2;
export {
  Config,
  ORCHESTRATION_NAMESPACE2 as ORCHESTRATION_NAMESPACE,
  apply,
  inject,
  isInstalled,
  name
};
