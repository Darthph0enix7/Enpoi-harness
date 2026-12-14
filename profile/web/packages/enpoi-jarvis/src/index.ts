/**
 * enpoi-jarvis — the Jarvis worker as a normal harness plugin.
 *
 * When enabled it adds the Jarvis workspace, the `jarvis` preset, two
 * plugin-owned roles, the hub MCP mount, the loopback protocol endpoint and a
 * long-lived orchestrator session. Disposal removes every registration; the
 * Jarvis memory store is kept unless `memory.keepOnRemove` is false.
 *
 * Nothing here is enabled by the shipped profile: the package is composed only
 * when the operator adds the row (or a bundle enables it).
 *
 * @module dsh-enpoi-jarvis
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { WorkerCore } from './core.ts'
import { makeJarvisDecider } from './decider.ts'
import { ProtocolEndpoint } from './endpoint.ts'
import { JarvisMemory } from './memory.ts'
import { DEFAULT_JARVIS_PROMPT } from './prompt.ts'
import { registerJarvisRoles } from './roles.ts'
import { SessionExecutor } from './session-executor.ts'
import { StateStore } from './state.ts'

/** Stable Cordis plugin name. */
export const name = 'enpoi-jarvis'

/** Services this plugin reads when present; none are mandatory at load. */
export const inject = ['sessionController', 'agents']

const PRESET_ID = 'jarvis'
const WORKSPACE_TITLE = 'Jarvis'
const ORCHESTRATION_NS = 'enpoi-orchestration'

/** Plugin settings; every operational choice is a field, not a code constant. */
export interface Config {
  enabled: boolean
  workdir: string
  hub: { url: string; credential: string; mcpUrl: string }
  listen: { port: number }
  browser: { url: string }
  orchestrator: { route: string }
  subagents: { route: string; roles: Record<string, string> }
  hubRouteOverride: boolean
  allowedRoutes: string[]
  prompt: string
  visibility: { hideSessions: boolean }
  debug: boolean
  memory: { searchOtherStores: boolean; keepOnRemove: boolean }
  limits: {
    defaultTokens: number; defaultWallMs: number; defaultToolCalls: number
    maxTokens: number; maxWallMs: number; maxToolCalls: number
    maxConcurrentSubagents: number
  }
  asks: { timeoutMs: number }
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true).description('Master switch for the Jarvis worker plugin.'),
  workdir: Schema.string().default('~/jarvis-work').description('Jarvis workspace directory; created on enable.'),
  hub: Schema.object({
    url: Schema.string().default('http://127.0.0.1:7700').description('Jarvis hub base URL (loopback only).'),
    credential: Schema.string().default('').description('Credential reference holding the hub bearer. Never the token itself.'),
    mcpUrl: Schema.string().default('http://127.0.0.1:7700/v1/worker-tools').description('Hub MCP endpoint (canonical /v1/worker-tools); empty derives <hub.url>/v1/worker-tools.'),
  }).description('Jarvis hub connection.'),
  listen: Schema.object({
    port: Schema.natural().min(0).max(65535).default(3291).description('Loopback protocol port.'),
  }).description('Hub-facing protocol endpoint.'),
  browser: Schema.object({
    url: Schema.string().default('http://127.0.0.1:17746/mcp').description('Browser gateway MCP endpoint.'),
  }).description('Browser gateway mount.'),
  orchestrator: Schema.object({
    route: Schema.string().default('opencode-go/deepseek-v4.1-flash').description('Orchestrator route, or "default" to follow the harness.'),
  }).description('Orchestrator model route (D4).'),
  subagents: Schema.object({
    route: Schema.string().default('inherit').description('Sub-agent route, or "inherit".'),
    roles: Schema.dict(Schema.string()).default({}).description('Per-role sub-agent route overrides.'),
  }).description('Sub-agent routing (D4).'),
  hubRouteOverride: Schema.boolean().default(true).description('Allow a hub-requested per-job route within allowedRoutes.'),
  allowedRoutes: Schema.array(Schema.string()).default([]).description('Routes the hub may request; empty means every harness-visible route.'),
  prompt: Schema.string().default(DEFAULT_JARVIS_PROMPT).description('Jarvis preset prompt. Reset it by restoring this shipped text.'),
  visibility: Schema.object({
    hideSessions: Schema.boolean().default(false).description('Hide Jarvis sessions from the workspace lists (D7).'),
  }).description('Visibility of Jarvis sessions.'),
  debug: Schema.boolean().default(true).description('Forward tool/sub-agent activity labels to the hub (D8).'),
  memory: Schema.object({
    searchOtherStores: Schema.boolean().default(false).description('Reserved: let Jarvis search other memory stores read-only (D9).'),
    keepOnRemove: Schema.boolean().default(true).description('Keep the Jarvis memory store when the plugin is removed.'),
  }).description('Jarvis memory store.'),
  limits: Schema.object({
    defaultTokens: Schema.natural().default(0), defaultWallMs: Schema.natural().default(0), defaultToolCalls: Schema.natural().default(0),
    maxTokens: Schema.natural().default(0), maxWallMs: Schema.natural().default(0), maxToolCalls: Schema.natural().default(0),
    maxConcurrentSubagents: Schema.natural().min(1).max(64).default(4),
  }).description('Per-job budgets; 0 means unlimited.'),
  asks: Schema.object({
    timeoutMs: Schema.natural().min(1000).default(1_800_000).description('Approval/question deadline, then deny/no answer.'),
  }).description('Forwarded ask deadline.'),
})

function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}

function dshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

function presetPlugins(config: Config): unknown[] {
  const hubUrl = config.hub.mcpUrl.trim() !== '' ? config.hub.mcpUrl.trim() : `${config.hub.url.replace(/\/+$/u, '')}/v1/worker-tools`
  return [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: config.prompt } },
    { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
    { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { applyPatch: false } },
    { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' },
    { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, searchTimeoutMs: 60000 } },
    { id: 'tool-schedule', name: '@deepseek-ai/dsh-tool-schedule' },
    { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
    { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
    {
      id: 'delegation', name: 'cordis:group', group: true, isolate: { workflowEngine: true }, config: [
        { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control', config: { interrupt: false } },
        { id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'spawn', toolName: 'subagent', modelSelection: true, modelDiscovery: true } },
      ],
    },
    {
      id: 'compaction', name: 'cordis:group', group: true, isolate: { compaction: true, toolResultPruner: true }, config: [
        { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
        { id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner', config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } },
      ],
    },
    {
      id: 'jarvis-hub-mcp', name: '@deepseek-ai/dsh-mcp-client', config: {
        transport: 'streamable-http', serverName: 'jarvis-hub', url: hubUrl, headers: {},
        lazyConnect: false, requireDynamicHeaders: true, failOnStartupError: false,
        includeInstructions: false, toolCallTimeoutMs: 30000, startupTimeoutMs: 5000,
      },
    },
    {
      id: 'browser-gateway-mcp', name: '@deepseek-ai/dsh-mcp-client', config: {
        transport: 'streamable-http', serverName: 'browser', url: config.browser.url, headers: {},
        // The browser gateway exposes its tool list dynamically; lazyConnect
        // requires a static tool roster (mcp-client rejects an empty one), so
        // connect at session mount and tolerate an absent gateway.
        lazyConnect: false, failOnStartupError: false, includeInstructions: false,
        toolCallTimeoutMs: 30000, startupTimeoutMs: 5000,
      },
    },
  ]
}

/**
 * Compose the plugin: workspace, preset, roles, endpoint and memory.
 * Every addition is disposed with the plugin.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  if (!config.enabled) return
  const workdir = expandHome(config.workdir)
  mkdirSync(workdir, { recursive: true })

  // ── workspace ────────────────────────────────────────────────────────────
  const registry = ctx.get('workspaceRegistry') as {
    list?: () => readonly { id: unknown; path: string; owner?: string }[]
    create?: (path: string, title?: string) => Promise<{ id: unknown }>
    createOwned?: (owner: string, path: string, options: { title?: string; tags?: string[]; hideSessions?: boolean }) => Promise<{ workspace: { id: unknown }; dispose: () => Promise<void> }>
    delete?: (id: never) => Promise<boolean>
  } | undefined
  let workspaceId: string | undefined
  let disposeWorkspace: (() => Promise<void>) | undefined
  try {
    const existed = registry?.list?.().some(workspace => workspace.path === workdir) === true
    if (!existed && registry?.createOwned !== undefined) {
      const owned = await registry.createOwned('enpoi-jarvis', workdir, {
        title: WORKSPACE_TITLE, tags: ['jarvis'], hideSessions: config.visibility.hideSessions,
      })
      workspaceId = String(owned.workspace.id)
      disposeWorkspace = owned.dispose
    } else {
      const workspace = await registry?.create?.(workdir, WORKSPACE_TITLE)
      if (workspace !== undefined && !existed) workspaceId = String(workspace.id)
    }
  } catch (error) {
    ctx.logger?.warn(`enpoi-jarvis: workspace registration failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  // ── state, memory, executor, core ────────────────────────────────────────
  const stateFile = join(dshHome(), 'jarvis', 'state.json')
  const state = new StateStore(stateFile)
  const memory = new JarvisMemory(JarvisMemory.defaultPath(dshHome()))
  const settings = () => ({
    defaultTokens: config.limits.defaultTokens,
    defaultWallMs: config.limits.defaultWallMs,
    defaultToolCalls: config.limits.defaultToolCalls,
    maxTokens: config.limits.maxTokens,
    maxWallMs: config.limits.maxWallMs,
    maxToolCalls: config.limits.maxToolCalls,
    askTimeoutMs: config.asks.timeoutMs,
    debug: config.debug,
    orchestratorRoute: config.orchestrator.route === 'default' ? null : config.orchestrator.route,
    subagentsRoute: config.subagents.route,
  })
  let core: WorkerCore | undefined
  // The W66 decider seam starts the local chain first and races it; when it is
  // mounted the executor must not also forward approvals/questions from raw
  // events (that would open one hub ask twice).
  const approvalSeam = ctx.get('approvals') as {
    registerDecider?: (decider: ReturnType<typeof makeJarvisDecider>) => () => void
  } | undefined
  const useDecider = approvalSeam?.registerDecider !== undefined
  const executor = new SessionExecutor(ctx, {
    cwd: workdir,
    presetId: PRESET_ID,
    route: () => settings().orchestratorRoute,
    stateOf: jobId => state.job(jobId),
    limitsFor: job => effectiveLimits(job, settings()),
    forwardAsks: !useDecider,
    allowedRoutes: config.allowedRoutes,
    hubRouteOverride: config.hubRouteOverride,
    log: message => { ctx.logger?.info(message) },
  })
  core = new WorkerCore({
    state, memory, executor, pluginVersion: '0.1.0', settings,
  })
  executor.bind(core.hooks)

  // ── preset ───────────────────────────────────────────────────────────────
  // Registered before core.start(): a job queued at boot creates its session
  // with `agentPreset: 'jarvis'`, so the preset must resolve by then. The
  // registry may activate after this row (the B1 timing failure), so a missing
  // service is bridged by `ctx.inject` rather than silently skipped. A failed
  // registration is loud (journal + host status) and never silently absent.
  const pluginHealth: { preset: { ok: boolean; error?: string } } = { preset: { ok: true } }
  let resolvePresetReady: () => void = () => {}
  const presetReady = new Promise<void>(resolve => { resolvePresetReady = resolve })
  let disposePreset: (() => Promise<void>) | undefined
  const presetDefinition = {
    id: PRESET_ID,
    name: 'Jarvis',
    description: 'The operator’s personal assistant: hub tools, browser, errands and organization.',
    order: 90,
    plugins: presetPlugins(config),
  }
  const registerPreset = async (presets: {
    register?: (definition: unknown) => Promise<() => Promise<void>>
    list?: () => Promise<readonly { id: string }[]>
  } | undefined): Promise<void> => {
    try {
      if (presets?.register === undefined) throw new Error('agentPresets registry is unavailable')
      disposePreset = await presets.register(presetDefinition)
      pluginHealth.preset = { ok: true }
      ctx.logger?.info(`[enpoi-jarvis] agent preset "${PRESET_ID}" registered`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // A duplicate of our own id means a previous generation already declared
      // it (a reload raced disposal); adopt it instead of failing the plugin.
      let adopted = false
      try { adopted = (await presets?.list?.())?.some(row => row.id === PRESET_ID) === true } catch { /* real error */ }
      if (adopted) {
        pluginHealth.preset = { ok: true }
        ctx.logger?.warn(`enpoi-jarvis: preset "${PRESET_ID}" was already registered; reusing it`)
      } else {
        pluginHealth.preset = { ok: false, error: message }
        state.setLastError(`preset registration failed: ${message}`)
        ctx.logger?.error(`enpoi-jarvis: preset registration failed: ${message}`)
      }
    } finally {
      resolvePresetReady()
    }
  }
  const existingPresets = ctx.get('agentPresets') as Parameters<typeof registerPreset>[0]
  if (existingPresets?.register !== undefined) {
    await registerPreset(existingPresets)
  } else {
    const injectService = ctx.inject.bind(ctx) as (services: string[], callback: (child: Context) => void) => unknown
    injectService(['agentPresets'], child => {
      void registerPreset(child.get('agentPresets') as Parameters<typeof registerPreset>[0])
    })
    // Bound the wait so a profile without the registry still serves jobs; a
    // later registration still completes through the inject callback above.
    await Promise.race([presetReady, new Promise<void>(resolve => { const timer = setTimeout(resolve, 3000); timer.unref?.() })])
  }

  await core.start()

  // ── asks through the W66 decider seam ────────────────────────────────────
  let disposeDecider: (() => void) | undefined
  if (useDecider && core !== undefined) {
    disposeDecider = approvalSeam?.registerDecider?.(makeJarvisDecider({
      executor,
      core,
      workdir,
      timeoutMs: config.asks.timeoutMs,
    }))
  }

  // ── roles ────────────────────────────────────────────────────────────────
  const disposeRoles = await registerJarvisRoles(ctx)

  // ── per-session MCP headers ──────────────────────────────────────────────
  const hubHeaders = (sessionId: string | undefined): Record<string, unknown> => {
    const job = executor.jobForSession(sessionId)
    const credential = config.hub.credential.trim()
    return {
      ...(job === undefined ? {} : { 'X-Jarvis-Job-ID': job.jobId, 'X-Jarvis-Job-Fence': String(job.fence) }),
      ...(credential !== '' ? { authorization: { credential } }
        : process.env.DSH_JARVIS_HUB_BEARER === undefined ? {}
          : { authorization: `Bearer ${process.env.DSH_JARVIS_HUB_BEARER}` }),
    }
  }
  const mcpScopes = ctx.get('mcpScopes') as {
    registerHeaders?: (spec: {
      id: string; server: string
      match?: (session: { id: string; preset?: string | null; tags: readonly string[]; cwd?: string }) => boolean
      headers: (session: { id: string } | undefined) => Record<string, unknown>
    }) => () => void
  } | undefined
  let disposeHeaders: (() => void) | undefined
  if (mcpScopes?.registerHeaders !== undefined) {
    disposeHeaders = mcpScopes.registerHeaders({
      id: 'jarvis-hub-job', server: 'jarvis-hub',
      match: session => session.preset === 'jarvis' || session.tags.includes('jarvis') || executor.tracks(session.id) || session.cwd === workdir,
      headers: session => hubHeaders(session?.id),
    })
  } else if (ctx.get('mcpHeaderProvider') === undefined) {
    const provide = ctx.provide.bind(ctx) as (name: string, value: unknown) => unknown
    provide('mcpHeaderProvider', {
      headersFor: async (sessionId: string | undefined, serverId: string) => {
        if (serverId !== 'jarvis-hub') return undefined
        const headers = hubHeaders(sessionId)
        const bearer = await resolveBearer(ctx, config)
        return {
          ...Object.fromEntries(Object.entries(headers).filter(([, value]) => typeof value === 'string')) as Record<string, string>,
          ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
        }
      },
    })
  }

  // ── protocol endpoint ────────────────────────────────────────────────────
  const endpoint = new ProtocolEndpoint({
    port: config.listen.port,
    core,
    bearer: () => resolveBearer(ctx, config),
    log: message => { ctx.logger?.info(message) },
  })
  let actualPort: number | undefined
  try {
    actualPort = await endpoint.listen()
  } catch (error) {
    ctx.logger?.error(`enpoi-jarvis: protocol endpoint failed to bind port ${String(config.listen.port)}: ${error instanceof Error ? error.message : String(error)}`)
  }

  // ── scoped context v2 + host status (W66 seams) ──────────────────────────
  const contextScopes = ctx.get('contextScopes') as {
    register?: (scope: { id: string; engine: 'v2'; priority?: number; match: (session: { id: string; preset?: string | null; tags: readonly string[]; cwd?: string }) => boolean }) => () => void
  } | undefined
  const disposeContext = contextScopes?.register?.({
    id: 'jarvis', engine: 'v2',
    match: session => session.preset === 'jarvis' || session.tags.includes('jarvis') || session.cwd === workdir,
  })
  const hostStatus = ctx.get('hostStatus') as {
    register?: (provider: { id: string; label: string; source: string; status: () => unknown }) => () => void
  } | undefined
  const disposeStatus = hostStatus?.register?.({
    id: 'jarvis', label: 'Jarvis worker', source: 'plugin:jarvis',
    status: () => ({ enabled: true, port: actualPort ?? null, presetRegistration: pluginHealth.preset, ...core?.status() }),
  })

  // ── disposal: remove registrations, keep the memory store by default ─────
  ctx.effect(() => () => {
    void (async () => {
      await endpoint.close()
      await core?.shutdown()
      await executor.dispose()
      disposeDecider?.()
      await disposeRoles()
      await disposePreset?.()
      disposeHeaders?.()
      disposeContext?.()
      disposeStatus?.()
      if (disposeWorkspace !== undefined) {
        try { await disposeWorkspace() } catch { /* operator edits win */ }
      } else if (workspaceId !== undefined && registry?.delete !== undefined) {
        try { await registry.delete(workspaceId as never) } catch { /* already gone */ }
      }
      memory.close()
      if (!config.memory.keepOnRemove) {
        try { rmSync(JarvisMemory.defaultPath(dshHome()), { force: true }) } catch { /* best effort */ }
      }
    })()
  }, 'enpoi-jarvis.dispose')

  ctx.logger?.info(`[enpoi-jarvis] enabled on ${workdir}${actualPort === undefined ? '' : `; protocol on 127.0.0.1:${String(actualPort)}`}`)
}

/** Effective hard limits: the request wins, otherwise the default, clamped by max. */
function effectiveLimits(job: { limits?: { tokens?: number; wallMs?: number; toolCalls?: number } }, settings: ReturnType<typeof settingsShape>): { tokens: number; wallMs: number; toolCalls: number } {
  const pick = (requested: number | undefined, fallback: number, ceiling: number): number => {
    const base = requested !== undefined && requested > 0 ? requested : fallback
    if (ceiling > 0 && base > 0) return Math.min(base, ceiling)
    return ceiling > 0 && base === 0 ? ceiling : base
  }
  return {
    tokens: pick(job.limits?.tokens, settings.defaultTokens, settings.maxTokens),
    wallMs: pick(job.limits?.wallMs, settings.defaultWallMs, settings.maxWallMs),
    toolCalls: pick(job.limits?.toolCalls, settings.defaultToolCalls, settings.maxToolCalls),
  }
}

/** The settings shape shared by the core and the executor (type helper). */
function settingsShape(): {
  defaultTokens: number; defaultWallMs: number; defaultToolCalls: number
  maxTokens: number; maxWallMs: number; maxToolCalls: number
  askTimeoutMs: number; debug: boolean; orchestratorRoute: string | null; subagentsRoute: string
} {
  return {
    defaultTokens: 0, defaultWallMs: 0, defaultToolCalls: 0, maxTokens: 0, maxWallMs: 0, maxToolCalls: 0,
    askTimeoutMs: 0, debug: false, orchestratorRoute: null, subagentsRoute: 'inherit',
  }
}

/** Resolve the hub bearer from the configured credential reference, then env. */
async function resolveBearer(ctx: Context, config: Config): Promise<string | undefined> {
  const ref = config.hub.credential.trim()
  if (ref !== '') {
    const credentials = ctx.get('credentials') as { resolve?: (ref: string) => Promise<{ value: string } | undefined> } | undefined
    try {
      const resolved = await credentials?.resolve?.(ref)
      if (resolved?.value !== undefined && resolved.value !== '') return resolved.value
    } catch {
      // Fall through to the environment reference.
    }
  }
  const env = process.env.DSH_JARVIS_HUB_BEARER
  return env === undefined || env === '' ? undefined : env
}

/** Whether the plugin has already created its state directory (diagnostic). */
export function isInstalled(home = dshHome()): boolean {
  return existsSync(join(home, 'jarvis'))
}

/** The orchestration namespace this plugin reads for global role registration. */
export const ORCHESTRATION_NAMESPACE = ORCHESTRATION_NS
