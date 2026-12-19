/** Static tool registration and credential-bound Streamable HTTP connections. @module */

import { createHash } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { Client, type Transport } from '@modelcontextprotocol/client'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Config, StreamableHttpConfig } from './index.ts'
import { SecretRedactor } from './redact.ts'
import { createMcpToolDefinition, publicToolName } from './tools.ts'
import { createTransport, resolveDynamicHeaders, resolveHeaderPolicy, staticHttpRedactor, type HeaderPolicy } from './transport.ts'

/** One release-owned tool definition; annotations are not used for authorization or prompting. */
export interface StaticMcpTool {
  /** Raw MCP tool name. */
  name: string
  /** Model-facing description supplied by the profile. */
  description: string
  /** JSON Schema for the tool's object arguments. */
  inputSchema: {
    /** JSON Schema root type; MCP tool arguments are always an object. */
    type: 'object'
    [key: string]: JsonValue
  }
  /** Optional MCP annotations. */
  annotations?: Record<string, JsonValue>
}

/** Default connection count and idle lifetime for the lazy session cache. */
export const LAZY_SESSION_CACHE_DEFAULTS = { max: 16, idleTtlMs: 300_000 } as const

interface LazyTools {
  config: StreamableHttpConfig
  tools: readonly StaticMcpTool[]
  max: number
  idleTtlMs: number
  headers: HeaderPolicy
  redactor: SecretRedactor
}

function isJsonObject(value: unknown): value is Record<string, JsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && isJsonValue(value)
}

/**
 * Validate lazy-only settings before acquiring the plugin's tool namespace.
 * @param config - Loader or programmatic plugin settings.
 * @returns Resolved lazy settings, or none for eager discovery.
 */
export function resolveLazyTools(config: Config): LazyTools | undefined {
  if (config.transport === 'stdio') {
    if (['staticTools', 'lazyConnect', 'lazySessionCacheMax', 'lazySessionIdleTtlMs', 'requireDynamicHeaders', 'secretHeaderNames', 'secretHeaderMinLength']
      .some(key => Object.hasOwn(config, key))) throw new Error('Lazy and credential header options require streamable-http')
    return undefined
  }
  if (config.lazyConnect !== undefined && typeof config.lazyConnect !== 'boolean') throw new Error('MCP lazyConnect must be a boolean')
  if (config.requireDynamicHeaders !== undefined && typeof config.requireDynamicHeaders !== 'boolean') {
    throw new Error('MCP requireDynamicHeaders must be a boolean')
  }
  if (config.lazyConnect !== true) {
    if (config.staticTools !== undefined) throw new Error('MCP staticTools requires lazyConnect')
    return undefined
  }
  if (config.failOnStartupError) throw new Error('MCP lazyConnect is incompatible with failOnStartupError')
  const rawTools: unknown = config.staticTools
  if (!Array.isArray(rawTools) || rawTools.length === 0) throw new Error('MCP lazyConnect requires non-empty staticTools')
  const tools: StaticMcpTool[] = []
  const names = new Set<string>()
  const entries: readonly unknown[] = rawTools
  for (const raw of entries) {
    if (!isJsonObject(raw) || typeof raw.name !== 'string' || raw.name.length === 0 || typeof raw.description !== 'string'
      || !isJsonObject(raw.inputSchema) || raw.inputSchema.type !== 'object'
      || (raw.annotations !== undefined && !isJsonObject(raw.annotations))) throw new Error('Invalid MCP staticTools entry')
    const tool: StaticMcpTool = { name: raw.name, description: raw.description, inputSchema: { ...raw.inputSchema, type: 'object' },
      ...(raw.annotations === undefined ? {} : { annotations: raw.annotations }) }
    if (names.has(tool.name)) throw new Error('MCP staticTools contains duplicate names')
    names.add(tool.name)
    tools.push(tool)
  }
  if (config.allowedTools?.length !== names.size || config.allowedTools.some(name => !names.has(name))) {
    throw new Error('MCP allowedTools must match staticTools names exactly')
  }
  const max = config.lazySessionCacheMax ?? LAZY_SESSION_CACHE_DEFAULTS.max
  const idleTtlMs = config.lazySessionIdleTtlMs ?? LAZY_SESSION_CACHE_DEFAULTS.idleTtlMs
  if (!Number.isSafeInteger(max) || max < 1) throw new Error('MCP lazySessionCacheMax must be a positive integer')
  if (!Number.isInteger(idleTtlMs) || idleTtlMs < 1 || idleTtlMs > MAX_TIMER_DELAY_MS) {
    throw new Error('MCP lazySessionIdleTtlMs must be a positive integer within the timer range')
  }
  const headers = resolveHeaderPolicy(config)
  const redactor = staticHttpRedactor(config, headers)
  new URL(config.url)
  if (new Headers(config.headers).has('mcp-session-id')) throw new Error('MCP session header is transport-owned')
  return { config, tools: structuredClone(tools), max, idleTtlMs, headers, redactor }
}

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key] as JsonValue)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function hash(value: JsonValue): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

interface Entry {
  client: Client
  transport: Transport
  ready: Promise<void>
  credentialHash: string
  active: number
  timer?: NodeJS.Timeout
  drained?: PromiseWithResolvers<void>
}

/**
 * Register the release-owned tool definitions and own all lazy connection lifetimes.
 * @param ctx - Plugin context providing tool registration and lifecycle events.
 * @param settings - Validated lazy mode settings.
 */
export function mountLazyTools(ctx: Context, settings: LazyTools): void {
  const { config, tools, max, idleTtlMs, headers: policy, redactor } = settings
  const cache = new Map<string, Entry>()
  const closing = new Map<string, Promise<void>>()
  const disposedHandles = new WeakSet<object>()
  type Session = NonNullable<ToolExecution['agent']>['session']
  const revocations = new WeakMap<Session, object>()
  let disposed = false

  function drop(id: string, entry = cache.get(id)): void {
    if (entry === undefined || cache.get(id) !== entry) return
    cache.delete(id)
    clearTimeout(entry.timer)
    if (entry.active > 0) entry.drained = Promise.withResolvers<void>()
    // Reserve the slot before the SDK can call back into drop from close.
    const close = Promise.allSettled([
      Promise.resolve().then(() => entry.transport.close()), entry.ready, entry.drained?.promise,
    ]).then(() => { closing.delete(id) })
    closing.set(id, close)
  }

  async function acquire(
    id: string, headers: Headers, checkAuthorization: () => void, readHeaders: () => Promise<Headers>,
  ): Promise<Entry> {
    checkAuthorization()
    if (closing.has(id)) throw new Error('MCP lazy connection cache is busy')
    let credentialHash = hash([...headers])
    let entry = cache.get(id)
    let close: Promise<void> | undefined
    if (entry !== undefined && entry.credentialHash !== credentialHash) {
      drop(id, entry)
      if (entry.active > 0) throw new Error('MCP lazy connection cache is busy')
      close = closing.get(id)
      entry = undefined
    }
    if (entry === undefined && close === undefined && cache.size + closing.size >= max) {
      for (const [oldest, candidate] of cache) {
        if (candidate.active !== 0) continue
        drop(oldest, candidate)
        close = closing.get(oldest)
        break
      }
    }
    if (close !== undefined) {
      await close
      headers = await readHeaders()
      checkAuthorization()
      credentialHash = hash([...headers])
      // An overlapping call may have taken the slot while the provider was resolving.
      entry = cache.get(id)
      if (entry !== undefined && entry.credentialHash !== credentialHash) throw new Error('MCP lazy connection cache is busy')
    }
    if (entry === undefined) {
      if (closing.has(id) || cache.size + closing.size >= max) throw new Error('MCP lazy connection cache is busy')
      // Use the initialize protocol. The SDK's modern discovery logs invalid
      // tool declarations verbatim and can derive HTTP headers from schemas.
      const client = new Client({ name: 'dsh-mcp-client', version: '0.0.1' }, { versionNegotiation: { mode: 'legacy' } })
      const transport = createTransport(config, { boundHeaders: headers, headerPolicy: policy })
      const fresh = { client, transport, credentialHash, active: 0,
        ready: client.connect(transport, { timeout: config.toolCallTimeoutMs }) }
      client.onclose = () => { drop(id, fresh) }
      entry = fresh
    }
    clearTimeout(entry.timer)
    cache.delete(id)
    cache.set(id, entry)
    entry.active++
    return entry
  }

  async function authorizedEntry(exec: ToolExecution): Promise<{ id: string; entry: Entry }> {
    const agent = exec.agent
    if (agent === undefined) throw new Error('MCP request headers unavailable')
    const session = agent.session
    const epoch = revocations.get(session)
    const checkAuthorization = (): void => {
      if (disposed || disposedHandles.has(agent) || disposedHandles.has(session) || revocations.get(session) !== epoch) {
        throw new Error('MCP request headers unavailable')
      }
      exec.signal.throwIfAborted()
    }
    const readHeaders = async (): Promise<Headers> => {
      checkAuthorization()
      let headers: Headers | undefined
      try {
        headers = await resolveDynamicHeaders(config, ctx.get('mcpHeaderProvider'), session.id, policy,
          new SecretRedactor(redactor))
      } catch (_error) {
        // Provider exceptions are equivalent to a refusal and contain no safe diagnostics.
      }
      checkAuthorization()
      if (headers === undefined) {
        revocations.set(session, {})
        drop(session.id)
        throw new Error('MCP request headers unavailable')
      }
      return headers
    }
    const headers = await readHeaders()
    const entry = await acquire(session.id, headers, checkAuthorization, readHeaders)
    return { id: session.id, entry }
  }

  ctx.on('session/disposed', (session) => {
    disposedHandles.add(session)
    drop(session.id)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    disposedHandles.add(agent)
    drop(agent.session.id)
  })
  ctx.effect(() => {
    const unregister: Array<() => void> = []
    try {
      for (const tool of tools) {
        const name = publicToolName(config.serverName, tool.name)
        const expected = hash({ name: tool.name, inputSchema: tool.inputSchema })
        if (redactor.hasSecret(JSON.stringify([name, tool]))) throw new Error('MCP static tool metadata contains a credential')
        unregister.push(ctx.tools.register(createMcpToolDefinition(ctx, {
          name, rawName: tool.name, description: tool.description, inputSchema: tool.inputSchema, redactor,
          ...tool.annotations === undefined ? {} : { annotations: tool.annotations },
          call: async (args, exec) => {
            // Local authorization/capacity refusals all read the same way to the
            // model: no credential, no connection, or a drifted roster is not a
            // diagnosable provider error and must not leak which it was.
            const fail = (error: unknown): never => {
              if (exec.signal.aborted) exec.signal.throwIfAborted()
              void error
              throw new Error('MCP tool request failed.')
            }
            let id: string | undefined
            let entry: Entry | undefined
            let abort: { [Symbol.dispose](): void } | undefined
            try {
              const acquired = await authorizedEntry(exec)
              id = acquired.id
              entry = acquired.entry
              const { client } = entry
              const options = { signal: exec.signal, timeout: config.toolCallTimeoutMs }
              // The transport must close even if cancellation arrives during initialize.
              abort = addAbortListener(exec.signal, () => { if (id !== undefined && entry !== undefined) drop(id, entry) })
              await entry.ready
              exec.signal.throwIfAborted()
              if (id === undefined || cache.get(id) !== entry) throw new Error('MCP tool unavailable')
              const { tools: remote } = await client.listTools(undefined, { ...options, cacheMode: 'refresh' })
              const matches = remote.filter(candidate => candidate.name === tool.name)
              const match = matches.length === 1 ? matches[0] : undefined
              if (match === undefined || !isJsonObject(match.inputSchema)
                || hash({ name: match.name, inputSchema: match.inputSchema }) !== expected) {
                ctx.logger.warn(`mcp-client(${config.serverName}): static tool manifest does not match the server roster`)
                throw new Error('MCP tool unavailable')
              }
              if (cache.get(id) !== entry || match.execution?.taskSupport === 'required') throw new Error('MCP tool unavailable')
              return await client.callTool({ name: tool.name, arguments: args }, { ...options, toolDefinition: tool })
            } catch (error) {
              if (id !== undefined && entry !== undefined) drop(id, entry)
              return fail(error)
            } finally {
              abort?.[Symbol.dispose]()
              if (entry !== undefined && --entry.active === 0) {
                if (entry.drained !== undefined) entry.drained.resolve()
                else {
                  entry.timer = setTimeout(() => { if (id !== undefined) drop(id, entry as Entry) }, idleTtlMs)
                  entry.timer.unref()
                }
              }
            }
          },
        })))
      }
    } catch (error) {
      for (const dispose of unregister) dispose()
      throw error
    }
    return async () => {
      disposed = true
      for (const dispose of unregister) dispose()
      for (const [id, entry] of cache) drop(id, entry)
      await Promise.all(closing.values())
    }
  }, 'mcp-client.lazy-tools')
}
