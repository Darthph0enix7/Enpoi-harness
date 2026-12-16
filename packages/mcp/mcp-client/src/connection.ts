/**
 * Connection supervisor: owns the MCP client/transport generations for one
 * plugin instance, keeps the harness tool registry in sync with the live
 * generation, and — when the connection drops — restarts the configured
 * server with bounded exponential backoff.
 *
 * One outage shares one attempt budget (`maxAttempts` consecutive failed
 * attempts, delays doubling from `initialDelayMs` up to `maxDelayMs`). A
 * connection that stays up past the stability window closes the outage, so
 * the next disconnect starts a fresh budget while a crash-looping server —
 * even one whose connects briefly succeed — still exhausts the cap instead of
 * restarting forever. Exhaustion unregisters the server's tools and stops;
 * a changed credential binding or a fresh instance resets that budget.
 *
 * @module
 */

import { Client } from '@modelcontextprotocol/client'
import type { Context } from '@deepseek-ai/cordis'
import { scopeOf, type ScopeKey } from '@deepseek-ai/dsh-scope'
import { assertNever, deepEqualJson, type JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ServerContext } from './server-context.ts'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { withDeadline } from './deadline.ts'
import { McpAuthorizationRequired, McpLocalError, mcpRequestError, McpToolError, oauthFailure } from './diagnostic.ts'
import type { McpOAuthCredentials, McpOAuthGrant } from './oauth-credentials.ts'
import type { McpStatusCell } from './status.ts'
import type { McpCloseResult } from './types.ts'
import { runWithMcpSession, waitForHeaderProvider } from './header-context.ts'
import type { McpHeaderProvider } from './header-context.ts'
import { sanitizeError, SecretRedactor } from './redact.ts'
import { resolveHeaderPolicy, staticHttpRedactor } from './transport.ts'
import type { HeaderPolicy, TransportHardening } from './transport.ts'
import { McpGeneration } from './generation.ts'
import { McpTemplateBinding } from './credentials.ts'
import { MissingTemplateValue } from './templates.ts'
import { McpToolRegistrationError, syncTools } from './tools.ts'
import { McpToolLoader } from './tool-loading.ts'
import type { ToolDisposers } from './tools.ts'
import type { Config } from './index.ts'

/** Automatic reconnect policy for one MCP server connection. */
export interface ReconnectConfig {
  /** Reconnect automatically after a lost connection (default true). */
  enabled?: boolean
  /** First reconnect delay in milliseconds; doubles per consecutive failed attempt (default 500). */
  initialDelayMs?: number
  /** Backoff ceiling in milliseconds; also the uptime after which the attempt budget resets (default 30000). */
  maxDelayMs?: number
  /** Consecutive failed attempts per outage before giving up for good (default 10). */
  maxAttempts?: number
}

/** Defaults shared by the Config schema and {@link resolveReconnectPolicy}. */
export const RECONNECT_DEFAULTS: Required<ReconnectConfig> = Object.freeze({
  enabled: true,
  initialDelayMs: 500,
  maxDelayMs: 30_000,
  maxAttempts: 10,
})

/** Default UTF-8 byte limit for attributed server instructions. */
export const DEFAULT_MAX_INSTRUCTION_BYTES = 32_768

/** Fully resolved reconnect policy captured at plugin load. */
export type ResolvedReconnectPolicy = Readonly<Required<ReconnectConfig>>

/**
 * The one explicit resolve step from raw reconnect config to the policy the
 * supervisor runs. Programmatic construction may bypass Schemastery
 * normalization, so every default and bound is re-judged here — misconfiguration
 * fails the plugin instance at load.
 *
 * @param config - Raw `reconnect` config; omission uses the defaults.
 * @param path - Diagnostic prefix naming the config location in thrown messages.
 * @returns The frozen resolved policy.
 */
export function resolveReconnectPolicy(config: ReconnectConfig | undefined, path: string): ResolvedReconnectPolicy {
  if (config !== undefined) {
    for (const key of Object.keys(config)) {
      if (!Object.hasOwn(RECONNECT_DEFAULTS, key)) throw new Error(`${path}.${key} is not a reconnect option`)
    }
  }
  const enabled = config?.enabled ?? RECONNECT_DEFAULTS.enabled
  const initialDelayMs = config?.initialDelayMs ?? RECONNECT_DEFAULTS.initialDelayMs
  const maxDelayMs = config?.maxDelayMs ?? RECONNECT_DEFAULTS.maxDelayMs
  const maxAttempts = config?.maxAttempts ?? RECONNECT_DEFAULTS.maxAttempts
  /* jscpd:ignore-start — domain-specific delay validation parallels llm retry-policy; not extractable */
  if (!Number.isFinite(initialDelayMs) || initialDelayMs <= 0 || initialDelayMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`${path}.initialDelayMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs <= 0 || maxDelayMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`${path}.maxDelayMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  if (initialDelayMs > maxDelayMs) {
    throw new Error(`${path}.initialDelayMs must be less than or equal to maxDelayMs`)
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`${path}.maxAttempts must be a positive integer`)
  }
  /* jscpd:ignore-end */
  return Object.freeze({ enabled, initialDelayMs, maxDelayMs, maxAttempts })
}

/** Result from the initial connection attempt, for startup-await semantics. */
export interface ConnectionOutcome {
  /** If the initial connection or tool sync failed, the error; otherwise absent. */
  error?: unknown
}

/** Handle for one plugin instance's supervised connection. */
export interface ConnectionHandle extends ServerContext {
  /**
   * Settles when the first connection attempt completes or the instance is disposed.
   * The supervisor applies its retry or credential-wait policy; the caller
   * decides whether a failed startup is fatal via `failOnStartupError`.
   */
  ready: Promise<ConnectionOutcome>
  /**
   * Stop reconnection, cancel owned work, and unregister this server's tools.
   * Cleanup is bounded by `closeTimeoutMs`; incomplete cleanup is recorded in
   * the status cell and blocks replacement.
   */
  dispose(): Promise<void>
}

function connectionRedactor(config: Config): { redactor: SecretRedactor; headerPolicy?: HeaderPolicy } {
  if (config.transport === 'streamable-http') {
    const headerPolicy = resolveHeaderPolicy(config)
    return { redactor: staticHttpRedactor(config, headerPolicy), headerPolicy }
  }
  const redactor = new SecretRedactor()
  for (const [name, value] of Object.entries(config.env)) redactor.addEnv(name, value)
  return { redactor }
}

function scopeSessionIdOf(ctx: Context): string | undefined {
  const scope = scopeOf(ctx)
  if (scope !== undefined && 'id' in scope) {
    const id = scope.id
    if (typeof id === 'string' && id.length > 0) return id
  }
  return undefined
}

/**
 * Start the supervised connection for one MCP server and keep it alive per
 * the reconnect policy. The first attempt starts in a microtask; the caller
 * must register disposal before yielding.
 *
 * @param ctx - Cordis context providing the `tools` registry and logger.
 * @param config - Resolved plugin config selecting the transport and server identity.
 * @param policy - Resolved reconnect policy from {@link resolveReconnectPolicy}.
 * @param status - Instance status cell this supervisor publishes transitions to.
 * @param oauth - optional passive grant and refresh provider.
 * @returns Handle with a `ready` promise for startup-await and a `dispose` for teardown.
 */
export function startConnection(
  ctx: Context, config: Config, policy: ResolvedReconnectPolicy, status: McpStatusCell, oauth?: McpOAuthCredentials,
): ConnectionHandle {
  const label = `mcp-client(${config.serverName})`
  const binding = new McpTemplateBinding(ctx, config)
  const { redactor, headerPolicy } = connectionRedactor(config)
  const scopeSessionId = scopeSessionIdOf(ctx)
  // Non-strict: the provider's fiber may still be finishing apply while its
  // headersFor closure is already usable (preset mount and host plugin share
  // one activation cycle).
  const getHeaderProvider = (): McpHeaderProvider | undefined => ctx.get('mcpHeaderProvider', false)
  const hardening: TransportHardening = {
    ...headerPolicy === undefined ? {} : { headerPolicy },
    ...scopeSessionId === undefined ? {} : { scopeSessionId },
    ...config.transport === 'streamable-http' ? { getHeaderProvider } : {},
    redactor,
  }
  const diagnostic = (error: unknown, operation: string): string => redactor.redact(binding.diagnostic(error, operation))
  const lifetime = new AbortController()
  const readiness = Promise.withResolvers<ConnectionOutcome>()
  const loader = config.toolLoading === 'on-demand'
    ? new McpToolLoader(ctx, config.serverName, config.catalogDescriptionMaxLength)
    : undefined
  type Generation = { wire: McpGeneration; connectedAt?: number }
  let current: Generation | undefined
  let bindingValue: { config?: Config; grantId?: string } | undefined
  let disposed = false
  let serverInstructions = ''
  let disposers: ToolDisposers = new Map()
  let syncChain: Promise<void> = Promise.resolve()
  let settling: Promise<void> = Promise.resolve()
  let reconnectTimer: NodeJS.Timeout | undefined
  let failedAttempts = 0
  let closureFailure: McpCloseResult | undefined
  let checkingCredentials: Promise<void> | undefined
  let credentialsDirty = false
  const isCurrent = (record: Generation): boolean => !disposed && current === record && !record.wire.lifetime.signal.aborted
  const publish = (next: Parameters<McpStatusCell['update']>[0]): void => {
    status.update(next)
    ctx.emit('mcp-client/status', config.serverName, next)
  }

  async function resolveBinding(signal: AbortSignal): Promise<{ config: Config; grant?: McpOAuthGrant }> {
    const resolved = await binding.resolve(signal)
    const grant = oauth !== undefined && resolved.transport === 'streamable-http'
      ? await oauth.read(new URL(resolved.url).href, signal) : undefined
    if (grant !== undefined) binding.remember(grant.tokens.access_token)
    return { config: resolved, ...grant === undefined ? {} : { grant } }
  }

  function authorizationFailed(record: Generation, error: McpAuthorizationRequired): void {
    if (!isCurrent(record)) return
    current = undefined
    stopTimers()
    clearTools()
    // In-flight calls fail with the authorization reason instead of a closed connection.
    settling = close(record, error).then(async () => {
      await syncChain
      clearTools()
      readiness.resolve({ error })
      if (!isStopped()) publish({ state: 'waiting-authorization', reason: error.reason, lastError: error.message })
    })
  }

  function stopTimers(): void {
    clearTimeout(reconnectTimer)
    reconnectTimer = undefined
  }

  function clearTools(): void {
    for (const dispose of disposers.values()) {
      try { dispose() }
      catch (error) {
        closureFailure = { ...status.closure(), cleanupError: diagnostic(error, 'tool cleanup') }
        status.recordClosure(closureFailure)
        ctx.logger.error(`${label}: tool cleanup failed: ${diagnostic(error, 'tool cleanup')}`)
      }
    }
    disposers = new Map()
    serverInstructions = ''
  }

  async function close(record: Generation, reason?: Error): Promise<boolean> {
    const result = await record.wire.close(reason)
    if (!result.closeConfirmed || result.cleanupError !== undefined) closureFailure ??= result
    status.recordClosure(closureFailure ?? result)
    if (closureFailure !== undefined && !disposed) {
      const error = new Error(closureFailure.cleanupError)
      publish({ state: 'failed', reason: 'unclosed-generation', lastError: error.message })
      readiness.resolve({ error })
    }
    return closureFailure === undefined
  }

  function enqueueSync(record: Generation): Promise<void> {
    const run = syncChain.then(async () => {
      if (!isCurrent(record)) return
      await record.wire.run(async (signal) => {
        // The scope session binds startup/discovery requests so a route that
        // requires dynamic headers can resolve them before any tool call.
        disposers = await runWithMcpSession(scopeSessionId, async () => syncTools(record.wire.client, ctx, {
          serverName: config.serverName,
          toolCallTimeoutMs: config.toolCallTimeoutMs,
          signal,
          // Template/OAuth secrets use the binding's documented `[redacted]` marker;
          // the call-local redactor then covers static and per-request header values
          // and any remaining authorization payload.
          redact: (text: string) => binding.redacting ? redactor.redact(binding.redact(text)) : redactor.redact(text),
          redactor,
          ...config.allowedTools === undefined ? {} : { allowedTools: config.allowedTools },
          ...loader === undefined ? {} : { loader },
        }, disposers, () => isCurrent(record)))
      })
    })
    syncChain = run.then(() => undefined, () => undefined)
    return run
  }

  function scheduleReconnect(error: string, connectedAt?: number): void {
    if (disposed || closureFailure !== undefined) return
    if (!policy.enabled) {
      const message = connectedAt !== undefined
        ? 'connection lost and reconnect is disabled — registered tools will fail until an HMR reload or Host restart'
        : 'connection failed and reconnect is disabled — no tools were registered; reload the plugin or restart the Host to connect'
      publish({ state: 'failed', reason: 'reconnect-disabled', lastError: error })
      ctx.logger.error(`${label}: ${message}`)
      return
    }
    if (connectedAt !== undefined && Date.now() - connectedAt >= policy.maxDelayMs) failedAttempts = 0
    failedAttempts++
    if (failedAttempts > policy.maxAttempts) {
      syncChain = syncChain.then(clearTools)
      publish({ state: 'failed', reason: 'gave-up', lastError: error })
      ctx.logger.error(`${label}: giving up after ${policy.maxAttempts} consecutive failed reconnect attempts — tools unregistered; reload the plugin or restart the Host to reconnect`)
      return
    }
    const delayMs = Math.min(policy.maxDelayMs, policy.initialDelayMs * 2 ** (failedAttempts - 1))
    const action = connectedAt !== undefined ? 'connection lost; reconnecting' : 'connection failed; retrying'
    ctx.logger.warn(`${label}: ${action} in ${delayMs}ms (attempt ${failedAttempts}/${policy.maxAttempts})`)
    publish({ state: 'reconnecting', attempt: failedAttempts, maxAttempts: policy.maxAttempts,
      nextRetryAtMs: Date.now() + delayMs, lastError: error })
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      settling = connectGeneration()
    }, delayMs)
    reconnectTimer.unref()
  }

  function lost(record: Generation, error: string): void {
    if (!isCurrent(record)) return
    current = undefined
    settling = close(record).then((confirmed) => {
      readiness.resolve({ error: new Error(error) })
      if (confirmed) scheduleReconnect(error, record.connectedAt)
    })
  }

  function isStopped(): boolean { return disposed || closureFailure !== undefined }

  // Light sleep closes idle MCP connections and reconnects on wake instead of
  // keeping sockets/streams open while the Host is otherwise idle.
  let suspendedForSleep = false
  const onPower = typeof ctx.on === 'function'
    ? ctx.on.bind(ctx) as (event: string, listener: (...args: unknown[]) => void) => () => void
    : undefined
  const offSleep = onPower?.('power/sleep', () => {
    if (disposed || suspendedForSleep) return
    suspendedForSleep = true
    stopTimers()
    const record = current
    current = undefined
    if (record === undefined) return
    if (record.connectedAt !== undefined) {
      publish({ state: 'reconnecting', attempt: 0, maxAttempts: policy.maxAttempts, nextRetryAtMs: Date.now(), lastError: 'paused for light sleep' })
    }
    settling = close(record).then(() => undefined)
  })
  const offWake = onPower?.('power/wake', () => {
    if (disposed || !suspendedForSleep) return
    suspendedForSleep = false
    if (current !== undefined || closureFailure !== undefined) return
    failedAttempts = 0
    settling = connectGeneration()
  })

  function requestCredentialRefresh(): void {
    if (isStopped()) return
    credentialsDirty = true
    checkingCredentials ??= (async () => {
      while (credentialsDirty && !isStopped()) {
        credentialsDirty = false
        let next: { config: Config; grant?: McpOAuthGrant } | undefined
        try { next = await resolveBinding(lifetime.signal) }
        catch (error) {
          if (!(error instanceof MissingTemplateValue) && !(error instanceof McpAuthorizationRequired)) throw error
        }
        const nextValue = next === undefined ? {} : { config: next.config, ...next.grant === undefined ? {} : { grantId: next.grant.id } }
        if (disposed || bindingValue !== undefined && deepEqualJson(nextValue, bindingValue)) continue
        stopTimers()
        const record = current
        const attempt = settling
        current = undefined
        if (record !== undefined) await close(record)
        await attempt
        await syncChain
        stopTimers()
        clearTools()
        if (isStopped()) {
          readiness.resolve({ error: new Error('MCP credential refresh cleanup is incomplete') })
          return
        }
        failedAttempts = 0
        bindingValue = nextValue
        settling = connectGeneration()
      }
    })().catch((error: unknown) => {
      if (!disposed) ctx.logger.error(`${label}: credential refresh failed: ${diagnostic(error, 'credential refresh')}`)
    }).finally(() => {
      checkingCredentials = undefined
      if (credentialsDirty) requestCredentialRefresh()
    })
  }

  if (binding.refs.size > 0) {
    ctx.on('credentials/reference-updated', (ref) => {
      if (binding.refs.has(String(ref))) requestCredentialRefresh()
    })
  }
  // Explicit roster refresh: a harness event (job start, hub message) or the
  // scoped-MCP refresher registry re-lists the current generation, and when
  // the client has given up or lost its connection it reconnects first so the
  // refresh is effective (D2: never acknowledge a refresh that issued no list).
  const latest = (): Generation | undefined => current
  async function requestRefresh(): Promise<void> {
    if (disposed) throw new Error(`${label}: MCP client is disposed`)
    if (closureFailure !== undefined) throw new Error(`${label}: MCP client cleanup incomplete: ${closureFailure.cleanupError ?? 'unconfirmed closure'}`)
    const existing = current
    if (existing !== undefined) {
      if (existing.connectedAt === undefined) {
        await settling.catch(() => undefined)
      } else {
        await syncToolsForRefresh(existing)
        if (latest()?.connectedAt === undefined) {
          throw new Error(`${label}: connection lost during tool refresh: ${refreshErrorText()}`)
        }
        return
      }
    }
    if (current === undefined || current.connectedAt === undefined) {
      // Reconnect after a failed/given-up client: fresh attempt budget + immediate connect.
      stopTimers()
      failedAttempts = 0
      if (current !== undefined) {
        const stale = current
        current = undefined
        await close(stale)
        await syncChain
        clearTools()
        if (isStopped()) throw new Error(`${label}: MCP client is stopped`)
      }
      const run = connectGeneration()
      settling = run
      await run
      if (latest()?.connectedAt === undefined) {
        throw new Error(`${label}: reconnect failed: ${refreshErrorText()}`)
      }
    }
    const after = latest()
    if (after !== undefined) await syncToolsForRefresh(after)
  }
  async function syncToolsForRefresh(record: Generation): Promise<void> {
    if (!isCurrent(record)) throw new Error(`${label}: connection is not current`)
    await enqueueSync(record)
    if (latest()?.connectedAt === undefined) throw new Error(`${label}: tool re-list lost the connection`)
    publish({ state: 'connected', toolCount: loader?.size ?? disposers.size, connectedAt: record.connectedAt ?? Date.now() })
  }
  function refreshErrorText(): string {
    const currentStatus = status.current()
    return 'lastError' in currentStatus && typeof currentStatus.lastError === 'string'
      ? currentStatus.lastError
      : currentStatus.state
  }
  ctx.on('mcp/tools-refresh', (serverName?: string) => {
    if (serverName !== undefined && serverName !== config.serverName) return
    void requestRefresh().catch((error: unknown) => {
      ctx.logger.warn(`${label}: refresh failed: ${diagnostic(error, 'refresh')}`)
    })
  }, { global: true })
  const refreshRegistry = ctx.get('mcpScopes') as {
    registerRefresher?: (name: string, refresher: () => Promise<void> | void) => () => void
  } | undefined
  const refreshFn = async (): Promise<void> => { await requestRefresh() }
  const disposeScopesRefresher = refreshRegistry?.registerRefresher?.(config.serverName, refreshFn)
  let disposePluginRefresher: (() => void) | undefined
  // A service provided by another plugin during its own `apply` is not
  // visible until that fiber is ACTIVE; inject so a preset-level client still
  // joins the registry once the declaring plugin finishes activating.
  ctx.inject(['mcpToolRefreshers'], (child) => {
    const registry = child.get('mcpToolRefreshers') as {
      register?: (name: string, refresher: () => Promise<void> | void) => () => void
    } | undefined
    const register = registry?.register
    if (register === undefined) return
    child.effect(() => {
      disposePluginRefresher = register(config.serverName, refreshFn)
      return () => {
        disposePluginRefresher?.()
        disposePluginRefresher = undefined
      }
    }, 'mcp-client.refresher')
  })
  const disposeRefresher = (): void => {
    disposeScopesRefresher?.()
    disposePluginRefresher?.()
  }
  if (oauth !== undefined) {
    ctx.on('credentials/record-updated', (key) => {
      if (key === oauth.key) requestCredentialRefresh()
    })
  }

  async function connectGeneration(): Promise<void> {
    if (isStopped()) return
    const client = new Client({ name: 'dsh-mcp-client', version: '0.0.1' }, {
      capabilities: {}, versionNegotiation: { mode: 'auto' },
      listChanged: { tools: { autoRefresh: false, debounceMs: 0, onChanged: () => { void refreshTools() } } },
    })
    const record: Generation = { wire: new McpGeneration(client, config.closeTimeoutMs, error => diagnostic(error, 'cleanup'), hardening) }
    current = record
    status.opened()
    publish({ state: 'connecting', attempt: failedAttempts })
    client.onclose = () => {
      if (record.connectedAt !== undefined) lost(record, 'connection closed')
    }
    if (oauth !== undefined) client.onerror = (error) => {
      const failure = oauthFailure(error)
      if (failure === undefined) return
      // A committed grant replacement fails this generation's later requests with `binding` before the
      // pending credential check replaces the generation; that check owns recovery.
      if (failure.reason === 'binding' && (credentialsDirty || checkingCredentials !== undefined)) return
      authorizationFailed(record, failure)
    }
    async function refreshTools(): Promise<void> {
      if (!isCurrent(record)) return
      ctx.logger.info(`${label}: tool list changed, re-syncing`)
      try {
        await enqueueSync(record)
        if (isCurrent(record) && record.connectedAt !== undefined) {
          publish({ state: 'connected', toolCount: loader?.size ?? disposers.size, connectedAt: record.connectedAt })
        }
      } catch (error) {
        if (error instanceof McpToolRegistrationError) lost(record, diagnostic(error, 'tool synchronization'))
        else if (isCurrent(record)) ctx.logger.error(`${label}: tool re-sync failed: ${diagnostic(error, 'tool synchronization')}`)
      }
    }
    try {
      const startedAt = Date.now()
      const remaining = (): number | undefined => config.startupTimeoutMs === undefined ? undefined
        : config.startupTimeoutMs - (Date.now() - startedAt)
      // A streamable-http server that requires dynamic headers must not probe
      // before a header provider exists: wait for one (bounded) so a preset
      // mounted before its header plugin does not burn its retry budget on 401s.
      if (config.transport === 'streamable-http' && config.requireDynamicHeaders) {
        const waitMs = Math.min(config.startupTimeoutMs ?? 5000, 10_000)
        const ready = await waitForHeaderProvider(ctx, record.wire.lifetime.signal, waitMs)
        if (!ready) throw new Error(`${label}: MCP request headers unavailable — header provider did not register within ${waitMs}ms`)
      }
      const next = await record.wire.run(signal => resolveBinding(signal), remaining())
      const resolved = next.config
      bindingValue = { config: resolved, ...next.grant === undefined ? {} : { grantId: next.grant.id } }
      const auth = oauth !== undefined && next.grant !== undefined
        ? oauth.transport(next.grant, record.wire.lifetime.signal, (url, init) => record.wire.run(() => globalThis.fetch(url, init)))
        : undefined
      const authOptions = auth === undefined ? undefined : {
        ...auth.authProvider,
        token: async () => binding.remember(await auth.authProvider.token()),
      }
      await runWithMcpSession(scopeSessionId, () => record.wire.connect(resolved, remaining(), auth?.fetch, authOptions))
      if (!isCurrent(record)) return
      const text = redactor.redact(client.getInstructions()?.trimEnd() ?? '')
      const instructions = text ? `### MCP server: ${config.serverName}\n\n${text}` : ''
      const maxInstructionBytes = config.maxInstructionBytes ?? DEFAULT_MAX_INSTRUCTION_BYTES
      if (Buffer.byteLength(instructions) > maxInstructionBytes) throw new McpLocalError(`${label}: server instructions exceed maxInstructionBytes (${maxInstructionBytes})`, 'MCP_INSTRUCTIONS_TOO_LARGE')
      const sync = enqueueSync(record)
      const budget = remaining()
      await (budget === undefined ? sync : withDeadline(sync, budget, `${label}: startup timed out`))
      if (!isCurrent(record)) return
      record.wire.assertOpen()
      serverInstructions = instructions
      record.connectedAt = Date.now()
      publish({ state: 'connected', toolCount: loader?.size ?? disposers.size, connectedAt: record.connectedAt })
      readiness.resolve({})
      if (failedAttempts > 0) ctx.logger.info(`${label}: reconnected and re-synced tools (attempt ${failedAttempts}/${policy.maxAttempts})`)
    } catch (error) {
      if (current !== record) return
      current = undefined
      const confirmed = await close(record)
      // Startup errors are exposed to logs and the managing surface: bound the
      // text, drop a raw cause, and never echo a dynamic credential value.
      // Local errors (McpLocalError and subclasses, including the tool
      // registration failure) carry only locally-built messages and a stable
      // code consumers branch on, so their identity is preserved; anything
      // carrying upstream text is sanitized.
      readiness.resolve({
        error: binding.redacting
          ? new Error(diagnostic(error, 'startup'))
          : error instanceof McpLocalError
            ? error
            : sanitizeError(error, redactor, `${label}: connection attempt failed`),
      })
      if (disposed || !confirmed) return
      if (error instanceof MissingTemplateValue) {
        bindingValue = {}
        publish({ state: 'waiting-credentials', lastError: diagnostic(error, 'credential resolution') })
        return
      }
      const failure = oauth === undefined ? undefined : oauthFailure(error)
      if (failure !== undefined) {
        bindingValue = {}
        clearTools()
        publish({ state: 'waiting-authorization', reason: failure.reason, lastError: failure.message })
        return
      }
      ctx.logger.warn(`${label}: connection attempt failed: ${diagnostic(error, 'startup')}`)
      scheduleReconnect(diagnostic(error, 'startup'))
    }
  }

  settling = Promise.resolve().then(connectGeneration)

  return {
    ready: readiness.promise,
    instructions: () => serverInstructions,
    ...loader === undefined ? {} : { catalog: (scope: ScopeKey | undefined) => loader.catalog(scope) },
    resources: {
      async request(request, exec): Promise<JsonValue> {
        const record = current
        if (record?.connectedAt === undefined) throw new McpToolError(`${label}: server is disconnected`, 'MCP_SERVER_UNAVAILABLE')
        try {
          return await record.wire.run(async (signal) => {
            const options = { signal: AbortSignal.any([signal, exec.signal]), timeout: config.toolCallTimeoutMs }
            const generation = record.wire.client
            // The SDK answers an unadvertised capability with the same empty page, but
            // writes a console.debug line to stdout, which the ACP profile reserves for JSON-RPC.
            const listable = generation.getServerCapabilities()?.resources !== undefined
            return await runWithMcpSession(exec.agent?.session?.id, async () => {
              switch (request.method) {
                case 'resources/list':
                  return listable
                    ? await generation.listResources(
                      request.cursor === undefined ? undefined : { cursor: request.cursor }, options,
                    ) as JsonValue
                    : { resources: [] }
                case 'resources/templates/list':
                  return listable
                    ? await generation.listResourceTemplates(
                      request.cursor === undefined ? undefined : { cursor: request.cursor }, options,
                    ) as JsonValue
                    : { resourceTemplates: [] }
                case 'resources/read': return await generation.readResource({ uri: request.uri }, options) as JsonValue
                  /* v8 ignore next -- exhaustive over the closed resource request union */
                default: return assertNever(request)
              }
            })
          })
        } catch (error) {
          exec.signal.throwIfAborted()
          throw mcpRequestError(error, request.method, binding.redacting ? text => binding.redact(text) : undefined)
        }
      },
    },
    async dispose(): Promise<void> {
      disposed = true
      offSleep?.()
      offWake?.()
      disposeRefresher?.()
      readiness.resolve({ error: new Error('MCP client disposed') })
      lifetime.abort(new Error('MCP client disposed'))
      stopTimers()
      const record = current
      current = undefined
      if (record !== undefined) await close(record)
      try {
        await withDeadline(Promise.all([settling, syncChain, checkingCredentials]), config.closeTimeoutMs, 'MCP cleanup did not settle')
      } catch (error) {
        closureFailure ??= { ...status.closure(), cleanupError: diagnostic(error, 'cleanup') }
      }
      clearTools()
      const result = closureFailure ?? status.closure()
      status.recordClosure(result)
      publish({ state: 'closed', result })
      if (!result.closeConfirmed || result.cleanupError !== undefined) ctx.logger.error(`${label}: cleanup incomplete`)
    },
  }
}
