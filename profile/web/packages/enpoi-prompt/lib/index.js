// src/index.ts
import Schema from "@deepseek-ai/schemastery";
var name = "enpoi-prompt";
var inject = ["systemPrompt"];
var Config = Schema.object({
  harnessName: Schema.string().default("Enpoi Harness"),
  identity: Schema.string().default("You are an AI agent powered by {{harnessName}}."),
  replacements: Schema.array(Schema.object({
    from: Schema.string().required(),
    to: Schema.string().required()
  })).default([]),
  sectionOverrides: Schema.dict(Schema.string()).default({}),
  stripSections: Schema.array(Schema.string()).default([]),
  compactSdk: Schema.boolean().default(true)
});
var BLOCKED_FINGERPRINTS = [
  {
    from: "The browser provides no implicit DOM, route, or screenshot context.",
    to: "The browser does not automatically expose page structure, route, or screenshot context."
  },
  {
    from: "You are Claude Code, Anthropic's official CLI for Claude.",
    to: "You are a coding assistant."
  },
  {
    from: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
    to: "You are a coding assistant."
  },
  {
    from: "You are Codex, an agent based on GPT-5.",
    to: "You are a coding assistant."
  },
  {
    from: "You are ZCode",
    to: "You are a coding assistant"
  },
  {
    from: "tools.opencode.session_move",
    to: "tools.session_move"
  }
];
function resolveConfig(config = {}) {
  const harnessName = (config.harnessName ?? "Enpoi Harness").trim() || "Enpoi Harness";
  const replacements = [
    { from: "DeepSeek Harness", to: harnessName },
    ...BLOCKED_FINGERPRINTS,
    ...config.replacements ?? []
  ];
  const identityTemplate = config.identity ?? "You are an AI agent powered by {{harnessName}}.";
  let identityText = identityTemplate.replaceAll("{{harnessName}}", harnessName).trim();
  for (const { from, to } of replacements) {
    if (from.length > 0 && identityText.includes(from)) identityText = identityText.split(from).join(to);
  }
  const defaultOverrides = {
    "harness:source": `The runtime context names the ${harnessName} implementation checkout. The checkout location and current working directory are separate values and may differ; never infer the working directory from the checkout path. Use pwd to determine the current working directory. Use this checkout only to inspect or extend ${harnessName} itself.`,
    "app:web-surface": `You are interacting with the user through the ${harnessName} Web GUI whose URL the runtime context names. When the user refers to "this page", "this GUI", or "this app" without naming another target, they mean this GUI. The browser does not automatically expose page structure, route, or screenshot context. Do not start a replacement server unless the user asks; if one is needed, use a managed background job and verify its exact URL.`
  };
  return {
    harnessName,
    identityText,
    replacements,
    sectionOverrides: { ...defaultOverrides, ...config.sectionOverrides ?? {} },
    stripSections: config.stripSections ?? [],
    compactSdk: config.compactSdk ?? true
  };
}
function compactSdkText(text) {
  return text.replace(/\/\*\*[\s\S]*?\*\//g, "").replace(/\n{3,}/g, "\n\n").trimEnd();
}
function transformPromptPresentation(presentation, config) {
  const sections = [];
  for (const section of presentation.sections) {
    if (config.stripSections.includes(section.name)) continue;
    let text = section.text;
    let interpolate = section.interpolate;
    if (section.name === "harness:identity") {
      const provider = presentation.variables?.provider;
      const model = presentation.variables?.model;
      const chain = presentation.variables?.chain;
      const route = provider !== void 0 && provider !== "" && model !== void 0 && model !== "" ? `
Current route: ${provider}/${model}${chain !== void 0 && chain !== "" ? ` (chain: ${chain})` : ""}` : "";
      text = `${config.identityText}${route}`;
      interpolate = false;
    } else if (config.sectionOverrides[section.name] !== void 0) {
      text = config.sectionOverrides[section.name];
      interpolate = false;
    } else {
      for (const { from, to } of config.replacements) {
        if (from.length > 0 && text.includes(from)) text = text.split(from).join(to);
      }
      if (config.compactSdk && section.name === "tools:sdk") text = compactSdkText(text);
    }
    const next = { ...section, text };
    if (interpolate === void 0) delete next.interpolate;
    else next.interpolate = interpolate;
    sections.push(next);
  }
  return { ...presentation, sections };
}
function apply(ctx, config = {}) {
  const resolved = resolveConfig(config);
  const dispose = ctx.on("system-prompt/assemble", (async (_assembly, _context, next) => {
    const assembled = await next();
    return transformPromptPresentation(assembled, resolved);
  }));
  ctx.effect(() => dispose, "enpoi-prompt: system prompt customization");
  process.stderr.write(`[enpoi-prompt] mounted (harnessName=${resolved.harnessName})
`);
}
export {
  Config,
  apply,
  compactSdkText,
  inject,
  name,
  resolveConfig,
  transformPromptPresentation
};
