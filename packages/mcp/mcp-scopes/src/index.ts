/**
 * Scoped MCP mounts and per-call header providers (`ctx.mcpScopes`).
 *
 * A plugin mounts an MCP server only while a session matching its scope is
 * alive, and supplies per-call HTTP headers from live session metadata
 * (`jobId`, `fence`, tags, preset). Header values may name a credential
 * reference, so no secret enters plugin Config, a tool schema, the session
 * log, or error text.
 *
 * @module @deepseek-ai/dsh-mcp-scopes
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Session } from '@deepseek-ai/dsh-session'
// Type-only: declares `ctx.mcpHeaderProvider`, the transport seam this service satisfies.
import type {} from '@deepseek-ai/dsh-mcp-client'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mcpScopes: McpScopeService
  }
}

/** Read-only session projection a scope matches on. */
export interface McpScopeSession {
  readonly id: string
  readonly cwd?: string
  readonly workspace?: string
  readonly preset?: string | null
  readonly tags: readonly string[]
  readonly origin?: string
}

/** One header value: a literal, or a credential reference resolved per call. */
export type McpHeaderValue = string | { readonly credential: string }

/** Per-call header contribution for one server and scope. */
export interface McpHeaderSpec {
  /** Stable id within the contributing plugin. */
  readonly id: string
  /** MCP `serverName` this contribution targets. */
  readonly server: string
  /** Whether this contribution applies to the calling session; omit for every session. */
  match?(session: McpScopeSession): boolean
  /**
   * Resolve headers for one call. Called with the live session view, or
   * `undefined` outside a session call.
   * @param session - the calling session, when known.
   * @returns header values; a credential reference is resolved per call.
   */
  headers(session: McpScopeSession | undefined): Promise<Record<string, McpHeaderValue>> | Record<string, McpHeaderValue>
}

/** One scoped MCP mount. */
export interface McpScopeMount {
  /** Stable id within the contributing plugin. */
  readonly id: string
  /** Unique MCP server name to mount while a matching session is alive. */
  readonly name: string
  /** Validated mcp-manager registration entry. */
  readonly entry: Record<string, unknown>
  /** Sessions that keep the server mounted; omit to mount for the plugin's lifetime. */
  match?(session: McpScopeSession): boolean
  /** Per-call headers contributed for this server while mounted. */
  headers?(session: McpScopeSession | undefined): Promise<Record<string, McpHeaderValue>> | Record<string, McpHeaderValue>
}

/** Plugin configuration. */
export interface Config {
  /** How long a credential-resolved header value may persist per call (0 = no cache). */
  headerCacheMs?: number
}

/** Structural session store. */
interface SessionStoreSeam {
  list(): readonly Session[]
  get(id: string): Session | undefined
}

/** Structural credentials service. */
interface CredentialsSeam {
  resolve(ref: unknown): Promise<{ readonly value: string } | undefined>
}

/** Structural mcp-manager registration. */
interface McpManagerSeam {
  register(name: string, entry: never): () => void
}

/** Structural workspace lookup. */
interface WorkspaceLookup {
  list(): readonly {
    readonly id: unknown
    readonly path: string
    readonly tags?: readonly string[]
    readonly sessionIds?: readonly unknown[]
  }[]
}

/** Structural preset lookup. */
interface PresetLookup {
  presetForSession?(session: Session): string | null
}

interface MountRecord {
  readonly spec: McpScopeMount
  active: Set<string>
  dispose: (() => void) | undefined
  disposeHeaders: (() => void) | undefined
}

/** Scoped MCP mounts and per-call header aggregation. */
export class McpScopeService extends Service {
  static Config: z<Config> = z.object({
    headerCacheMs: z.natural().default(0),
  })

  private readonly headers: McpHeaderSpec[] = []
  private readonly mounts = new Map<string, MountRecord>()
  private readonly refreshers = new Map<string, Set<() => Promise<void> | void>>()

  constructor(ctx: Context, public config: Config) {
    super(ctx, 'mcpScopes')
  }

  protected async [Service.init](): Promise<void> {
    // The transport resolves `ctx.mcpHeaderProvider`; this service is that
    // provider unless a deployment already supplied its own.
    if (this.ctx.get('mcpHeaderProvider') === undefined) {
      this.ctx.provide('mcpHeaderProvider', {
        headersFor: (sessionId: string | undefined, serverId: string) => this.headersFor(sessionId, serverId),
      })
    }
    this.ctx.on('session/created', (session: Session) => { this.sessionChanged(session) })
    this.ctx.on('session/disposed', (session: Session) => { this.sessionChanged(session) })
    for (const session of this.sessions()) this.sessionChanged(session)
  }

  /**
   * Contribute per-call headers for one server and scope.
   * `ctx.effect(() => ctx.mcpScopes.registerHeaders(spec))` owns disposal.
   * @param spec - server, optional scope, and header resolver.
   * @returns an idempotent disposer.
   */
  registerHeaders(spec: McpHeaderSpec): () => void {
    this.assertId(spec.id, 'header')
    this.headers.push(spec)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const index = this.headers.indexOf(spec)
      if (index >= 0) this.headers.splice(index, 1)
    }
  }

  /**
   * Mount one MCP server while a matching session is alive, and remove it when
   * the last matching session is disposed. A spec without `match` mounts for
   * the registration's lifetime.
   * @param spec - server, entry, scope, and optional headers.
   * @returns an idempotent disposer that unmounts when no other scope holds it.
   */
  mountScoped(spec: McpScopeMount): () => void {
    this.assertId(spec.id, 'mount')
    if (this.mounts.has(spec.id)) throw new Error(`MCP scope mount "${spec.id}" is already registered`)
    const record: MountRecord = { spec, active: new Set(), dispose: undefined, disposeHeaders: undefined }
    this.mounts.set(spec.id, record)
    if (spec.headers !== undefined) {
      record.disposeHeaders = this.registerHeaders({
        id: `${spec.id}:headers`, server: spec.name,
        ...spec.match === undefined ? {} : { match: spec.match },
        headers: spec.headers,
      })
    }
    for (const session of this.sessions()) {
      const view = this.scopeOf(session)
      if (spec.match === undefined || spec.match(view)) record.active.add(view.id)
    }
    this.reconcile(record)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      this.mounts.delete(spec.id)
      record.dispose?.()
      record.dispose = undefined
      record.disposeHeaders?.()
      record.disposeHeaders = undefined
    }
  }

  /**
   * Register a live tool-roster refresher for one mounted MCP server, so a
   * plugin can re-list tools on demand (a new job, a hub message) without
   * remounting. The owner returns a disposer.
   * @param serverName - configured MCP server name.
   * @param refresher - async refresh; failures are contained per refresher.
   * @returns an idempotent disposer.
   */
  registerRefresher(serverName: string, refresher: () => Promise<void> | void): () => void {
    if (typeof serverName !== 'string' || serverName.trim() === '') {
      throw new TypeError('MCP scope refresher server name must not be empty')
    }
    let set = this.refreshers.get(serverName)
    if (set === undefined) {
      set = new Set()
      this.refreshers.set(serverName, set)
    }
    set.add(refresher)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this.refreshers.get(serverName)
      if (current === undefined) return
      current.delete(refresher)
      if (current.size === 0) this.refreshers.delete(serverName)
    }
  }

  /**
   * Re-list tools for one server (or every registered server when omitted).
   * @param serverName - configured MCP server name to refresh.
   * @returns fulfillment after every matching refresher settled.
   */
  async refreshTools(serverName?: string): Promise<void> {
    const names = serverName === undefined ? [...this.refreshers.keys()] : [serverName]
    for (const name of names) {
      const set = this.refreshers.get(name)
      if (set === undefined) continue
      for (const refresher of [...set]) {
        try {
          await refresher()
        } catch (error) {
          this.ctx.logger.warn(`mcp-scopes: tool refresh for "${name}" failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  }

  /**
   * Resolve the merged headers for one outbound MCP HTTP request.
   * @param sessionId - calling session id, when known.
   * @param serverId - configured MCP server name.
   * @returns the header map, or `undefined` when no contribution applies.
   */
  async headersFor(sessionId: string | undefined, serverId: string): Promise<Record<string, string> | undefined> {
    const session = sessionId === undefined ? undefined : this.sessionView(sessionId)
    const out: Record<string, string> = {}
    for (const spec of this.headers) {
      if (spec.server !== serverId && spec.server !== '*') continue
      if (session !== undefined && spec.match !== undefined) {
        try {
          if (!spec.match(session)) continue
        } catch {
          continue
        }
      }
      const values = await spec.headers(session)
      for (const [name, value] of Object.entries(values)) {
        const resolved = await this.resolveValue(value)
        if (resolved !== undefined) out[name] = resolved
      }
    }
    return Object.keys(out).length === 0 ? undefined : out
  }

  private async resolveValue(value: McpHeaderValue): Promise<string | undefined> {
    if (typeof value === 'string') return value
    const credentials = this.ctx.get('credentials') as CredentialsSeam | undefined
    if (credentials === undefined) return undefined
    try {
      const resolved = await credentials.resolve(value.credential)
      return resolved?.value
    } catch {
      // A missing credential drops the header; the transport then fails closed
      // for a server that requires dynamic headers.
      return undefined
    }
  }

  private reconcile(record: MountRecord): void {
    const shouldMount = record.spec.match === undefined || record.active.size > 0
    if (shouldMount && record.dispose === undefined) {
      const manager = this.ctx.get('mcpManager') as McpManagerSeam | undefined
      if (manager === undefined) {
        this.ctx.logger.warn(`mcp-scopes: cannot mount "${record.spec.name}" without the mcp-manager service`)
        return
      }
      record.dispose = manager.register(record.spec.name, record.spec.entry as never)
    } else if (!shouldMount && record.dispose !== undefined) {
      record.dispose()
      record.dispose = undefined
    }
  }

  private sessionChanged(session: Session): void {
    const view = this.scopeOf(session)
    for (const record of this.mounts.values()) {
      if (record.spec.match === undefined) continue
      const alive = this.sessions().some(candidate => String(candidate.id) === view.id)
      let matched = false
      if (alive) {
        try {
          matched = record.spec.match(view)
        } catch {
          matched = false
        }
      }
      if (matched) record.active.add(view.id)
      else record.active.delete(view.id)
      this.reconcile(record)
    }
  }

  private sessions(): readonly Session[] {
    return (this.ctx.get('sessions') as SessionStoreSeam | undefined)?.list() ?? []
  }

  private sessionView(sessionId: string): McpScopeSession | undefined {
    const session = (this.ctx.get('sessions') as SessionStoreSeam | undefined)?.get(sessionId)
    return session === undefined ? undefined : this.scopeOf(session)
  }

  private scopeOf(session: Session): McpScopeSession {
    const header = session.header as {
      readonly cwd?: unknown
      readonly origin?: unknown
      readonly agentPreset?: unknown
    }
    let workspace: string | undefined
    let tags: readonly string[] = []
    try {
      const match = (this.ctx.get('workspaceRegistry') as WorkspaceLookup | undefined)?.list().find(entry =>
        (entry.sessionIds ?? []).some(id => String(id) === String(session.id))
        || entry.path === header.cwd)
      if (match !== undefined) {
        workspace = String(match.id)
        tags = match.tags ?? []
      }
    } catch {
      // A workspace read is best-effort; headers still resolve from the header.
    }
    const presets = this.ctx.get('agentPresets') as PresetLookup | undefined
    let preset: string | null | undefined
    try {
      preset = presets?.presetForSession?.(session)
    } catch {
      preset = undefined
    }
    return {
      id: String(session.id),
      ...typeof header.cwd === 'string' ? { cwd: header.cwd } : {},
      ...workspace === undefined ? {} : { workspace },
      ...preset === undefined ? {} : { preset },
      tags,
      ...typeof header.origin === 'string' ? { origin: header.origin } : {},
    }
  }

  private assertId(id: string, kind: string): void {
    if (typeof id !== 'string' || id.trim() === '') throw new TypeError(`MCP scope ${kind} id must not be empty`)
  }
}

export default McpScopeService
