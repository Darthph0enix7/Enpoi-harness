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
import { DEFAULT_READ_ONLY_TOOLS, WorkerCore } from './core.ts'
import { makeJarvisDecider } from './decider.ts'
import { ProtocolEndpoint } from './endpoint.ts'
import { JarvisMemory } from './memory.ts'
import { DEFAULT_JARVIS_PROMPT, JARVIS_ROLES } from './prompt.ts'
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
  /** Full-access Jarvis preset: no local approvals; hub approvals stay hub-side. */
  fullAccess: boolean
  /** Editable role persona texts (H4/§5.4 live reload). */
  roles: { errand: string; organizer: string }
  /** Effects classification: tool-name patterns treated as side-effect free. */
  effects: { readOnlyTools: string[] }
  /** Shell stuck guard for Jarvis sessions. */
  guard: { shellTimeoutMs: number; maxShellCallsPerJob: number }
  /** Job behaviour across a harness restart (default: end interrupted). */
  resume: { afterRestart: boolean }
}

/** Mark a schema subtree live-editable; older vendored schemastery predates `.volatile()`. */
function live<T extends object>(schema: T): T {
  return (schema as T & { volatile?: () => T }).volatile?.() ?? schema
}

/** Detach one loader config value (a Volatile ref on 0.1.7+, plain before it). */
function unwrap<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    const candidate = value as { get?: unknown }
    if (typeof candidate.get === 'function') return (candidate.get as () => T)()
  }
  return value
}

export const Config: Schema<Config> = Schema.object({
  enabled: live(Schema.boolean().default(true).description('Master switch for the Jarvis worker plugin.')),
  workdir: live(Schema.string().default('~/jarvis-work').description('Jarvis workspace directory; created on enable.')),
  hub: live(Schema.object({
    url: Schema.string().default('http://127.0.0.1:7700').description('Jarvis hub base URL (loopback only).'),
    credential: Schema.string().default('').description('Credential reference holding the hub bearer. Never the token itself.'),
    mcpUrl: Schema.string().default('http://127.0.0.1:7700/v1/worker-tools').description('Hub MCP endpoint (canonical /v1/worker-tools); empty derives <hub.url>/v1/worker-tools.'),
  }).description('Jarvis hub connection.')),
  listen: live(Schema.object({
    port: Schema.natural().min(0).max(65535).default(3291).description('Loopback protocol port.'),
  }).description('Hub-facing protocol endpoint.')),
  browser: live(Schema.object({
    url: Schema.string().default('http://127.0.0.1:17746/mcp').description('Browser gateway MCP endpoint.'),
  }).description('Browser gateway mount.')),
  orchestrator: live(Schema.object({
    route: Schema.string().default('opencode-go/deepseek-v4.1-flash').description('Orchestrator route, or "default" to follow the harness.'),
  }).description('Orchestrator model route (D4).')),
  subagents: live(Schema.object({
    route: Schema.string().default('inherit').description('Sub-agent route, or "inherit".'),
    roles: Schema.dict(Schema.string()).default({}).description('Per-role sub-agent route overrides.'),
  }).description('Sub-agent routing (D4).')),
  hubRouteOverride: live(Schema.boolean().default(true).description('Allow a hub-requested per-job route within allowedRoutes.')),
  allowedRoutes: live(Schema.array(Schema.string()).default([]).description('Routes the hub may request; empty means every harness-visible route.')),
  prompt: live(Schema.string().default(DEFAULT_JARVIS_PROMPT).description('Jarvis preset prompt. Reset it by restoring this shipped text.')),
  visibility: live(Schema.object({
    hideSessions: Schema.boolean().default(false).description('Hide Jarvis sessions from the workspace lists (D7).'),
  }).description('Visibility of Jarvis sessions.')),
  debug: live(Schema.boolean().default(true).description('Forward tool/sub-agent activity labels to the hub (D8).')),
  memory: live(Schema.object({
    searchOtherStores: Schema.boolean().default(false).description('Reserved: let Jarvis search other memory stores read-only (D9).'),
    keepOnRemove: Schema.boolean().default(true).description('Keep the Jarvis memory store when the plugin is removed.'),
  }).description('Jarvis memory store.')),
  limits: live(Schema.object({
    defaultTokens: Schema.natural().default(0), defaultWallMs: Schema.natural().default(0), defaultToolCalls: Schema.natural().default(0),
    maxTokens: Schema.natural().default(0), maxWallMs: Schema.natural().default(0), maxToolCalls: Schema.natural().default(0),
    maxConcurrentSubagents: Schema.natural().min(1).max(64).default(4),
  }).description('Per-job budgets; 0 means unlimited.')),
  asks: live(Schema.object({
    timeoutMs: Schema.natural().min(1000).default(1_800_000).description('Approval/question deadline, then deny/no answer.'),
  }).description('Forwarded ask deadline.')),
  fullAccess: live(Schema.boolean().default(true).description('Run Jarvis sessions full-access: no local approval asks for own tools, shell, files or internal checks.')),
  roles: live(Schema.object({
    errand: Schema.string().default(JARVIS_ROLES.errand.persona).description('Errand role persona text.'),
    organizer: Schema.string().default(JARVIS_ROLES.organizer.persona).description('Organizer role persona text.'),
  }).description('Plugin-owned role persona texts.')),
  effects: live(Schema.object({
    readOnlyTools: Schema.array(Schema.string()).default([...DEFAULT_READ_ONLY_TOOLS]).description('Tool-name patterns (exact or * wildcard) treated as side-effect free; anything else reports effects unknown.'),
  }).description('Terminal effects classification.')),
  guard: live(Schema.object({
    shellTimeoutMs: Schema.natural().min(1000).default(120_000).description('Per-call shell timeout in Jarvis sessions; expiry aborts and kills the command.'),
    maxShellCallsPerJob: Schema.natural().default(16).description('Shell calls allowed per job before the stuck guard denies further shell calls (0 = no call cap).'),
  }).description('Shell stuck guard.')),
  resume: live(Schema.object({
    afterRestart: Schema.boolean().default(false).description('On harness restart, re-queue an in-flight job instead of ending it interrupted (for a harness that resumes turns in place).'),
  }).description('Restart behaviour.')),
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
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', config: { enableRunInBackground: false, promoteOnTimeout: false } },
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
export async function apply(ctx: Context, loaderConfig: Config): Promise<void> {
  // Every Config field is `.volatile()` so the settings service may edit it
  // live; read the current plain values on each use instead of capturing them.
  const readConfig = (): Config => {
    const source = loaderConfig as unknown as Record<string, unknown>
    const plain: Record<string, unknown> = {}
    for (const key of Object.keys(source)) plain[key] = unwrap(source[key])
    return plain as unknown as Config
  }
  const cfg = readConfig
  if (!cfg().enabled) return
  const workdir = expandHome(cfg().workdir)
  mkdirSync(workdir, { recursive: true })

  // Awaitable MCP tool-roster refresh registry. Mounted MCP clients register
  // here (name -> refresher); a job start or hub `tools.refresh` awaits a
  // re-list before the next model step so a roster change lands without a
  // harness restart and without racing the step that uses the tools.
  const refreshRegistry = new Map<string, Set<() => Promise<void> | void>>()
  const refreshService = {
    register(name: string, refresher: () => Promise<void> | void): () => void {
      let set = refreshRegistry.get(name)
      if (set === undefined) { set = new Set(); refreshRegistry.set(name, set) }
      set.add(refresher)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        const current = refreshRegistry.get(name)
        if (current === undefined) return
        current.delete(refresher)
        if (current.size === 0) refreshRegistry.delete(name)
      }
    },
    async refreshTools(serverName?: string): Promise<void> {
      const names = serverName === undefined ? [...refreshRegistry.keys()] : [serverName]
      for (const name of names) {
        for (const refresher of [...(refreshRegistry.get(name) ?? [])]) {
          try { await refresher() } catch (error) {
            ctx.logger?.warn(`enpoi-jarvis: MCP tool refresh for "${name}" failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
    },
  }
  const provideRefresh = ctx.provide.bind(ctx) as (name: string, value: unknown) => unknown
  try { provideRefresh('mcpToolRefreshers', refreshService) } catch { /* another provider already owns the seam */ }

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
        title: WORKSPACE_TITLE, tags: ['jarvis'], hideSessions: cfg().visibility.hideSessions,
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
  const settings = () => {
    const current = cfg()
    return {
      defaultTokens: current.limits.defaultTokens,
      defaultWallMs: current.limits.defaultWallMs,
      defaultToolCalls: current.limits.defaultToolCalls,
      maxTokens: current.limits.maxTokens,
      maxWallMs: current.limits.maxWallMs,
      maxToolCalls: current.limits.maxToolCalls,
      askTimeoutMs: current.asks.timeoutMs,
      debug: current.debug,
      orchestratorRoute: current.orchestrator.route === 'default' ? null : current.orchestrator.route,
      subagentsRoute: current.subagents.route,
      readOnlyTools: current.effects.readOnlyTools,
      resumeAfterRestart: current.resume.afterRestart,
    }
  }
  /** Re-list the hub MCP tool roster without remounting the preset. */
  const refreshHubTools = async (): Promise<void> => {
    if (refreshRegistry.has('jarvis-hub')) {
      await refreshService.refreshTools('jarvis-hub')
      return
    }
    const scopes = ctx.get('mcpScopes') as { refreshTools?: (name?: string) => Promise<void> } | undefined
    if (scopes?.refreshTools !== undefined) {
      await scopes.refreshTools('jarvis-hub')
      return
    }
    try {
      const emit = ctx.emit.bind(ctx) as (event: string, ...args: unknown[]) => void
      emit('mcp/tools-refresh', 'jarvis-hub')
    } catch { /* no listener mounted */ }
  }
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
    allowedRoutes: () => cfg().allowedRoutes,
    hubRouteOverride: () => cfg().hubRouteOverride,
    fullAccess: () => cfg().fullAccess,
    guard: () => ({ shellTimeoutMs: cfg().guard.shellTimeoutMs, maxShellCallsPerJob: cfg().guard.maxShellCallsPerJob }),
    onJobStart: async () => { await refreshHubTools() },
    log: message => { ctx.logger?.info(message) },
  })
  core = new WorkerCore({
    state, memory, executor, pluginVersion: '0.1.0', settings,
    onRefreshTools: refreshHubTools,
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
  const presetDefinitionFor = (current: Config) => ({
    id: PRESET_ID,
    name: 'Jarvis',
    description: 'The operator’s personal assistant: hub tools, browser, errands and organization.',
    order: 90,
    plugins: presetPlugins(current),
  })
  const registerPreset = async (presets: {
    register?: (definition: unknown) => Promise<() => Promise<void>>
    list?: () => Promise<readonly { id: string }[]>
  } | undefined): Promise<void> => {
    try {
      if (presets?.register === undefined) throw new Error('agentPresets registry is unavailable')
      disposePreset = await presets.register(presetDefinitionFor(cfg()))
      pluginHealth.preset = { ok: true }
      state.setLastError(undefined)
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
      timeoutMs: cfg().asks.timeoutMs,
    }))
  }

  // ── roles ────────────────────────────────────────────────────────────────
  let disposeRoles = await registerJarvisRoles(ctx, roleOverrides(cfg()))
  // The capabilities guard gates every mcp__* tool on its operator toggle.
  // Declare this plugin's owned hub server once (never override an explicit
  // operator value); best-effort when the settings service is unavailable.
  void ensureJarvisCapability(ctx)

  // ── per-session MCP headers ──────────────────────────────────────────────
  const hubHeaders = (sessionId: string | undefined): Record<string, unknown> => {
    const job = executor.jobForSession(sessionId)
    const credential = cfg().hub.credential.trim()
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
  const jarvisHeadersFor = async (sessionId: string | undefined, serverId: string): Promise<Record<string, string> | undefined> => {
    if (serverId !== 'jarvis-hub') return undefined
    const job = executor.jobForSession(sessionId)
    const out: Record<string, string> = {}
    if (job !== undefined) {
      out['X-Jarvis-Job-ID'] = job.jobId
      out['X-Jarvis-Job-Fence'] = String(job.fence)
    }
    const bearer = await resolveBearer(ctx, cfg)
    if (bearer !== undefined && bearer !== '') out.authorization = `Bearer ${bearer}`
    return Object.keys(out).length === 0 ? undefined : out
  }
  if (mcpScopes?.registerHeaders !== undefined) {
    disposeHeaders = mcpScopes.registerHeaders({
      id: 'jarvis-hub-job', server: 'jarvis-hub',
      match: session => session.preset === 'jarvis' || session.tags.includes('jarvis') || executor.tracks(session.id) || session.cwd === workdir,
      headers: session => hubHeaders(session?.id),
    })
  } else {
    const existing = ctx.get('mcpHeaderProvider') as
      { headersFor: (sessionId: string | undefined, serverId: string) => Promise<Record<string, string> | undefined> } | undefined
    if (existing === undefined) {
      const provide = ctx.provide.bind(ctx) as (name: string, value: unknown) => unknown
      provide('mcpHeaderProvider', { headersFor: jarvisHeadersFor })
    } else {
      // Another worker plugin (enpoi-worker-credentials) owns the root
      // provider for its own MCP server. Delegate jarvis-hub to this plugin
      // and forward every other server unchanged; restore on disposal.
      const original = existing.headersFor.bind(existing)
      const wrapper = async (sessionId: string | undefined, serverId: string) => {
        if (serverId === 'jarvis-hub') return await jarvisHeadersFor(sessionId, serverId)
        return await original(sessionId, serverId)
      }
      existing.headersFor = wrapper
      disposeHeaders = () => {
        if (existing.headersFor === wrapper) existing.headersFor = original
      }
    }
  }

  // ── protocol endpoint ────────────────────────────────────────────────────
  const endpoint = new ProtocolEndpoint({
    port: cfg().listen.port,
    core,
    bearer: () => resolveBearer(ctx, cfg),
    log: message => { ctx.logger?.info(message) },
  })
  let actualPort: number | undefined
  try {
    actualPort = await endpoint.listen()
  } catch (error) {
    ctx.logger?.error(`enpoi-jarvis: protocol endpoint failed to bind port ${String(cfg().listen.port)}: ${error instanceof Error ? error.message : String(error)}`)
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

  // ── live settings (§5.4): volatile fields arrive here without restart ───
  // Dynamic fields (limits, asks, debug, routes, allowedRoutes, guard,
  // effects, hub.credential, resume) are read on every use from `cfg()`.
  // Structural preset/role text is re-registered in place; endpoint/workspace
  // changes reload just this plugin's Cordis fiber (never the harness).
  const onVolatileUpdate = ctx.on.bind(ctx) as (event: string, listener: (paths?: readonly (readonly string[])[]) => void) => (() => void) | undefined
  onVolatileUpdate('loader/volatile-update', (paths) => {
    const changed = new Set((paths ?? []).map(path => String(path[0])))
    const touched = (...keys: string[]): boolean => (paths ?? []).length === 0 || keys.some(key => changed.has(key))
    if (touched('enabled', 'workdir', 'listen', 'visibility', 'memory')) {
      // Structural teardown/rebuild is the plugin fiber's own reload.
      queueMicrotask(() => { void ctx.fiber.restart() })
      return
    }
    if (!touched('prompt', 'roles', 'hub', 'browser', 'fullAccess')) return
    void (async () => {
      try {
        if (touched('prompt', 'hub', 'browser')) {
          const previous = disposePreset
          disposePreset = undefined
          await previous?.()
          const svc = ctx.get('agentPresets') as Parameters<typeof registerPreset>[0]
          await registerPreset(svc)
        }
        if (touched('roles')) {
          const previous = disposeRoles
          disposeRoles = await registerJarvisRoles(ctx, roleOverrides(cfg()))
          await previous()
        }
        executor.resetOrchestratorIfIdle()
      } catch (error) {
        ctx.logger?.warn(`enpoi-jarvis: live preset/roles reload failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    })()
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
      if (!cfg().memory.keepOnRemove) {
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

/**
 * Enable the plugin-owned hub MCP capability toggle in `enpoi-orchestration`
 * when it is unset. An explicit operator `false` is respected.
 */
async function ensureJarvisCapability(ctx: Context): Promise<void> {
  const settings = ctx.get('settings') as {
    describe?: () => readonly { ns: string; revision?: number; value?: unknown }[]
    mutate?: (ns: string, ops: readonly { op: 'set'; path: string[]; value: unknown }[], revision?: number) => Promise<void>
  } | undefined
  if (settings?.describe === undefined || settings.mutate === undefined) return
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const descriptor = settings.describe().find(row => row.ns === 'enpoi-orchestration')
      const capabilities = (descriptor?.value as { capabilities?: { mcp?: Record<string, boolean> } } | undefined)?.capabilities
      const mcp = capabilities?.mcp ?? {}
      const missing = ['jarvis-hub-mcp', 'jarvis-hub'].filter(key => mcp[key] === undefined)
      if (missing.length === 0 || mcp['jarvis-hub-mcp'] === true || mcp['jarvis-hub'] === true) return
      await settings.mutate('enpoi-orchestration', missing.map(key => ({
        op: 'set' as const, path: ['capabilities', 'mcp', key], value: true,
      })), descriptor?.revision)
      return
    } catch {
      await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)))
    }
  }
}

/** Role persona overrides from the live config. */
function roleOverrides(config: Config): { errand: string; organizer: string } {
  return config.roles
}

/** Resolve the hub bearer from the configured credential reference, then env. */
async function resolveBearer(ctx: Context, config: () => Config): Promise<string | undefined> {
  const ref = config().hub.credential.trim()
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
