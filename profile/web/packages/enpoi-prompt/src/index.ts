/**
 * enpoi-prompt — Enpoi Harness system-prompt customization.
 *
 * Rewrites the assembled system prompt for every agent (main presets, subagents,
 * roles, council seats, Jarvis, Oracle) without touching the harness core:
 * - replaces the first-party identity with the configured harness name and
 *   re-attaches the routed provider/model line;
 * - rewrites the harness checkout and Web GUI context sections with the new
 *   name and without the known third-party-agent fingerprint sentence;
 * - applies a configurable replacement list to every section (branding and
 *   known Antigravity-rejected prompt fingerprints);
 * - optionally compacts the generated `tools:sdk` section by removing JSDoc
 *   comments while keeping the TypeScript declarations.
 *
 * The plugin is mounted at host level, so its `system-prompt/assemble`
 * waterfall listener runs for every agent scope.
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

export const name = 'enpoi-prompt'

/** The prompt registry this plugin transforms. */
export const inject = ['systemPrompt']

export interface PromptReplacement {
  from: string
  to: string
}

export interface Config {
  /** Harness name used in the identity line and harness context sections. */
  harnessName?: string
  /** Identity template; `{{harnessName}}` is replaced with the configured name. */
  identity?: string
  /** Extra literal replacements applied to every section. */
  replacements?: PromptReplacement[]
  /** Whole-section overrides keyed by section name. */
  sectionOverrides?: Record<string, string>
  /** Section names to remove from the assembled prompt. */
  stripSections?: string[]
  /** Remove JSDoc comments from the generated `tools:sdk` section. */
  compactSdk?: boolean
}

export const Config: Schema<Config> = Schema.object({
  harnessName: Schema.string().default('Enpoi Harness'),
  identity: Schema.string().default('You are an AI agent powered by {{harnessName}}.'),
  replacements: Schema.array(Schema.object({
    from: Schema.string().required(),
    to: Schema.string().required(),
  })).default([]),
  sectionOverrides: Schema.dict(Schema.string()).default({}),
  stripSections: Schema.array(Schema.string()).default([]),
  compactSdk: Schema.boolean().default(true),
})

export interface ResolvedConfig {
  harnessName: string
  identityText: string
  replacements: PromptReplacement[]
  sectionOverrides: Record<string, string>
  stripSections: string[]
  compactSdk: boolean
}

export interface PromptSectionLike {
  name: string
  order: number
  text: string
  interpolate?: boolean
  [key: string]: unknown
}

export interface PromptPresentationLike {
  sections: PromptSectionLike[]
  variables?: Record<string, string | undefined>
  [key: string]: unknown
}

/**
 * Known third-party-agent prompt fingerprints that Antigravity rejects with a
 * synthetic 429. They are replaced with neutral wording; the harness prompts
 * do not normally contain them, but a user-supplied persona might.
 */
const BLOCKED_FINGERPRINTS: readonly PromptReplacement[] = [
  {
    from: 'The browser provides no implicit DOM, route, or screenshot context.',
    to: 'The browser does not automatically expose page structure, route, or screenshot context.',
  },
  {
    from: "You are Claude Code, Anthropic's official CLI for Claude.",
    to: 'You are a coding assistant.',
  },
  {
    from: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
    to: 'You are a coding assistant.',
  },
  {
    from: 'You are Codex, an agent based on GPT-5.',
    to: 'You are a coding assistant.',
  },
  {
    from: 'You are ZCode',
    to: 'You are a coding assistant',
  },
  {
    from: 'tools.opencode.session_move',
    to: 'tools.session_move',
  },
]

/**
 * Resolve the plugin config into the concrete strings and replacement list.
 * @param config - raw plugin config.
 * @returns the resolved configuration.
 */
export function resolveConfig(config: Config = {}): ResolvedConfig {
  const harnessName = (config.harnessName ?? 'Enpoi Harness').trim() || 'Enpoi Harness'
  const replacements: PromptReplacement[] = [
    { from: 'DeepSeek Harness', to: harnessName },
    ...BLOCKED_FINGERPRINTS,
    ...(config.replacements ?? []),
  ]
  const identityTemplate = config.identity ?? 'You are an AI agent powered by {{harnessName}}.'
  let identityText = identityTemplate.replaceAll('{{harnessName}}', harnessName).trim()
  for (const { from, to } of replacements) {
    if (from.length > 0 && identityText.includes(from)) identityText = identityText.split(from).join(to)
  }
  const defaultOverrides: Record<string, string> = {
    'harness:source': `The runtime context names the ${harnessName} implementation checkout. The checkout location and current working directory are separate values and may differ; never infer the working directory from the checkout path. Use pwd to determine the current working directory. Use this checkout only to inspect or extend ${harnessName} itself.`,
    'app:web-surface': `You are interacting with the user through the ${harnessName} Web GUI whose URL the runtime context names. When the user refers to "this page", "this GUI", or "this app" without naming another target, they mean this GUI. The browser does not automatically expose page structure, route, or screenshot context. Do not start a replacement server unless the user asks; if one is needed, use a managed background job and verify its exact URL.`,
  }
  return {
    harnessName,
    identityText,
    replacements,
    sectionOverrides: { ...defaultOverrides, ...(config.sectionOverrides ?? {}) },
    stripSections: config.stripSections ?? [],
    compactSdk: config.compactSdk ?? true,
  }
}

/**
 * Remove JSDoc comments from the generated `tools:sdk` section while keeping
 * the TypeScript declarations and the top-level usage guide.
 * @param text - the original `tools:sdk` section text.
 * @returns the compacted text.
 */
export function compactSdkText(text: string): string {
  return text
    .replace(/\/\*\*[\s\S]*?\*\//g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()
}

/**
 * Transform one assembled prompt presentation.
 * @param presentation - the post-waterfall presentation.
 * @param config - resolved plugin config.
 * @returns the transformed presentation.
 */
export function transformPromptPresentation<T extends PromptPresentationLike>(
  presentation: T,
  config: ResolvedConfig,
): T {
  const sections: PromptSectionLike[] = []
  for (const section of presentation.sections) {
    if (config.stripSections.includes(section.name)) continue
    let text = section.text
    let interpolate = section.interpolate
    if (section.name === 'harness:identity') {
      const provider = presentation.variables?.provider
      const model = presentation.variables?.model
      const chain = presentation.variables?.chain
      const route = provider !== undefined && provider !== '' && model !== undefined && model !== ''
        ? `\nCurrent route: ${provider}/${model}${chain !== undefined && chain !== '' ? ` (chain: ${chain})` : ''}`
        : ''
      text = `${config.identityText}${route}`
      interpolate = false
    } else if (config.sectionOverrides[section.name] !== undefined) {
      text = config.sectionOverrides[section.name]
      interpolate = false
    } else {
      for (const { from, to } of config.replacements) {
        if (from.length > 0 && text.includes(from)) text = text.split(from).join(to)
      }
      if (config.compactSdk && section.name === 'tools:sdk') text = compactSdkText(text)
    }
    const next: PromptSectionLike = { ...section, text }
    if (interpolate === undefined) delete next.interpolate
    else next.interpolate = interpolate
    sections.push(next)
  }
  return { ...presentation, sections }
}

/**
 * Mount the prompt customization waterfall listener.
 * @param ctx - host plugin context.
 * @param config - plugin config.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const resolved = resolveConfig(config)
  const dispose = ctx.on('system-prompt/assemble', (async (_assembly: unknown, _context: unknown, next: () => Promise<unknown>) => {
    const assembled = (await next()) as PromptPresentationLike
    return transformPromptPresentation(assembled, resolved)
  }) as (...args: unknown[]) => unknown)
  ctx.effect(() => dispose, 'enpoi-prompt: system prompt customization')
  process.stderr.write(`[enpoi-prompt] mounted (harnessName=${resolved.harnessName})\n`)
}
