/**
 * The `enpoiCapabilities` Remote namespace owner over the shared Typert
 * Gateway.
 *
 * Kept out of the test import graph: the `@Remote` method decorator is
 * metadata the unit-test transform would have to parse, so the pure
 * projection lives in `mcp-tools.ts` and only the bundle imports this file
 * (dynamically, like the mcp-client mount above it).
 */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  mcpToolNames, registeredToolNames, removeMcpServerFenced,
  type McpCatalogSettings, type McpToolsView, type RegisteredToolsView, type SettingsPathOp,
} from './mcp-tools'
import { TOGGLE_PROTECTED_CAPABILITIES, type CapabilitiesState } from './types'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** A protected infrastructure/core capability cannot be switched off. */
    'capability/protected': { readonly kind: string; readonly id: string }
  }
}

/** The orchestration namespace every capability toggle lives in. */
const ORCHESTRATION_NS = 'enpoi-orchestration'

/** Capability map names accepted by the toggle writer. */
export type CapabilityToggleKind = 'tools' | 'skills' | 'mcp'

/** Current capability toggles plus the namespace revision they were read at. */
export interface CapabilityTogglesValue {
  readonly capabilities: CapabilitiesState
  /** Settings revision for the conditional write; absent when the service has none. */
  readonly revision?: number
}

/** One capability toggle write result. */
export interface CapabilityToggleResult {
  readonly ok: boolean
  /** Fresh namespace revision after a successful write. */
  readonly revision?: number
  /** Refusal or conflict detail on failure. */
  readonly reason?: string
}

/** The live tool registry as this RPC reads it. */
interface ToolSchemaSource {
  schemas?: () => Array<{ name: string }>
}

/**
 * The live-capabilities remote namespace: `enpoiCapabilities.mcpTools()` and
 * `enpoiCapabilities.registeredTools()` over the shared Typert Gateway. Every
 * method reads fresh per call — the client never caches a mount state.
 */
export class EnpoiCapabilitiesService extends TypertRemoteService {
  /**
   * @param ctx - owning Host Context (the Typert binding is installed by the base).
   */
  constructor(ctx: Context) {
    super(ctx, 'enpoiCapabilities')
  }

  /**
   * Every MCP tool the runtime currently registers, read from the tool
   * registry on each call (`ctx.tools.schemas()`), so mounting or unmounting
   * a server changes the answer immediately. Failure posture is fail-open:
   * an unavailable registry or settings service answers an empty list.
   * @returns the sorted `mcp__<server>__<tool>` public names.
   */
  @Remote
  async mcpTools(): Promise<McpToolsView> {
    try {
      const tools = this.ctx.get('tools') as ToolSchemaSource | undefined
      const schemas = tools?.schemas?.() ?? []
      return { tools: mcpToolNames(schemas.map(schema => schema.name)) }
    } catch {
      // Advisory read: an unavailable registry must not fail the settings page.
      return { tools: [] }
    }
  }

  /**
   * Every tool the runtime currently registers (native, profile plugins, and
   * `mcp__<server>__<tool>` names alike), read fresh from the tool registry on
   * each call (`ctx.tools.schemas()`). The Permissions matrix and the Dynamic
   * → Roles tool grid build their rows from this projection, so any future
   * tool appears automatically. Failure posture is fail-open: an unavailable
   * registry answers an empty list.
   * @returns the sorted unique public tool names.
   */
  @Remote
  async registeredTools(): Promise<RegisteredToolsView> {
    try {
      const tools = this.ctx.get('tools') as ToolSchemaSource | undefined
      const schemas = tools?.schemas?.() ?? []
      return { tools: registeredToolNames(schemas.map(schema => schema.name)) }
    } catch {
      // Advisory read: an unavailable registry must not fail the settings page.
      return { tools: [] }
    }
  }

  /**
   * The capability toggles the Web Capabilities drawer renders: the global
   * `enpoi-orchestration.capabilities` maps plus the namespace revision the
   * drawer's revision-fenced writes use. Failure posture is fail-open: an
   * absent settings service answers empty maps without a revision.
   * @returns the global tool/skill/MCP toggles and their settings revision.
   */
  @Remote
  async capabilityToggles(): Promise<CapabilityTogglesValue> {
    try {
      const descriptor = this.orchestrationDescriptor()
      const value = descriptor?.value as { capabilities?: Partial<CapabilitiesState> } | undefined
      const capabilities = value?.capabilities
      return {
        capabilities: {
          tools: { ...(capabilities?.tools ?? {}) },
          skills: { ...(capabilities?.skills ?? {}) },
          mcp: { ...(capabilities?.mcp ?? {}) },
        },
        ...(descriptor?.revision === undefined ? {} : { revision: descriptor.revision }),
      }
    } catch {
      return { capabilities: { tools: {}, skills: {}, mcp: {} } }
    }
  }

  /**
   * Toggle one global capability in `enpoi-orchestration.capabilities.<kind>.<id>`
   * with the same revision-fenced `settings.mutate` op the Web drawer posts.
   * A protected infrastructure capability is never disabled. A stale
   * `expectedRevision` re-reads and retries; a changed id is never silently
   * overwritten.
   * @param kind - target map (`tools`, `skills`, or `mcp`).
   * @param id - capability id inside that map.
   * @param enabled - the new boolean value.
   * @param expectedRevision - revision the caller read; absent re-reads before writing.
   * @returns whether the write landed, the fresh revision, or the refusal reason.
   */
  @Remote
  async setCapabilityToggle(
    kind: CapabilityToggleKind,
    id: string,
    enabled: boolean,
    expectedRevision?: number,
  ): Promise<CapabilityToggleResult> {
    if (kind !== 'tools' && kind !== 'skills' && kind !== 'mcp') {
      return { ok: false, reason: `unknown capability map "${String(kind)}"` }
    }
    if (id === '') return { ok: false, reason: 'missing capability id' }
    if (!enabled && TOGGLE_PROTECTED_CAPABILITIES.has(id)) {
      throw new RemoteError(
        'capability/protected',
        `capability "${id}" is protected and cannot be disabled`,
        { kind, id },
      )
    }
    const settings = this.ctx.get('settings') as McpCatalogSettings | undefined
    if (settings?.mutate === undefined) {
      return { ok: false, reason: 'the settings service is unavailable' }
    }
    let revision = expectedRevision
    const ops: SettingsPathOp[] = [{ op: 'set', path: ['capabilities', kind, id], value: enabled }]
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (revision === undefined) revision = this.orchestrationDescriptor()?.revision
      try {
        await settings.mutate(ORCHESTRATION_NS, ops, revision)
        const fresh = this.orchestrationDescriptor()?.revision
        return { ok: true, ...(fresh === undefined ? {} : { revision: fresh }) }
      } catch (error) {
        if (isSettingsConflict(error) && attempt < 2) {
          revision = undefined
          continue
        }
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
    }
    return { ok: false, reason: 'settings write conflicted repeatedly' }
  }

  /** The live `enpoi-orchestration` descriptor this service reads and fences against. */
  private orchestrationDescriptor(): { ns: string; revision?: number; value?: unknown } | undefined {
    const settings = this.ctx.get('settings') as McpCatalogSettings | undefined
    return settings?.describe?.().find((entry: { ns: string }) => entry.ns === ORCHESTRATION_NS)
  }

  /**
   * One session's capability overrides (skills/tools), read from the
   * session-scoped override service. Failure posture is fail-open: an
   * unavailable service answers an empty record.
   * @param sessionId - the session whose overrides are read.
   * @returns the override record.
   */
  @Remote
  async capabilityOverrides(sessionId: string): Promise<{ overrides: { skills: Record<string, boolean>; tools: Record<string, boolean>; mcp: Record<string, boolean> } }> {
    try {
      const sessions = this.ctx.get('sessions') as { get?: (id: string) => unknown } | undefined
      const session = sessions?.get?.(sessionId)
      const service = this.ctx.get('capabilityOverrides') as
        | { read?: (session: unknown) => { skills: Record<string, boolean>; tools: Record<string, boolean>; mcp: Record<string, boolean> } }
        | undefined
      if (session === undefined || service?.read === undefined) return { overrides: { skills: {}, tools: {}, mcp: {} } }
      return { overrides: service.read(session) }
    } catch {
      return { overrides: { skills: {}, tools: {}, mcp: {} } }
    }
  }

  /**
   * Write one session capability override (or reset it with a null value).
   * The change is durable in the session log and hot-applied to that session's
   * surface; the profile default is untouched.
   * @param sessionId - the session to override.
   * @param kind - `skills` or `tools`.
   * @param id - the capability id.
   * @param value - the override value, or null to reset to the default.
   * @returns whether the write succeeded, with the reason on failure.
   */
  @Remote
  async setCapabilityOverride(sessionId: string, kind: string, id: string, value: boolean | null): Promise<{ ok: boolean; reason: string }> {
    try {
      if (kind !== 'skills' && kind !== 'tools' && kind !== 'mcp') return { ok: false, reason: `unknown capability kind "${kind}"` }
      if (id === '') return { ok: false, reason: 'missing capability id' }
      const sessions = this.ctx.get('sessions') as { get?: (id: string) => unknown } | undefined
      const session = sessions?.get?.(sessionId)
      if (session === undefined) return { ok: false, reason: `session "${sessionId}" is not live` }
      const service = this.ctx.get('capabilityOverrides') as
        | { set?: (session: unknown, kind: 'skills' | 'tools' | 'mcp', id: string, value: boolean | null) => unknown }
        | undefined
      if (service?.set === undefined) return { ok: false, reason: 'the override service is unavailable' }
      service.set(session, kind, id, value)
      return { ok: true, reason: '' }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * The OPERATOR view of one session's MCP rows: every configured server,
   * switched-off (master-toggle) servers included and marked `enabled:false`,
   * with the honest mount state. The session header chip filters it to
   * `mounted`. Failure posture is fail-open: an unavailable service answers an
   * empty list.
   * @param sessionId - the session whose rows are read.
   * @returns the rows with tool counts.
   */
  @Remote
  async mcpMounts(sessionId: string): Promise<{ mounts: Array<{ id: string; serverName: string; toolCount: number }> }> {
    try {
      const service = this.ctx.get('mcpMounts') as
        | { list?: (session: { id: string }) => Array<{ id: string; serverName: string; state: string; toolCount: number }> }
        | undefined
      const rows = service?.list?.({ id: sessionId }) ?? []
      return { mounts: rows.filter(row => row.state === 'mounted').map(row => ({ id: row.id, serverName: row.serverName, toolCount: row.toolCount })) }
    } catch {
      return { mounts: [] }
    }
  }

  /**
   * Pull one server into one session (the session-scope enable on the session
   * surface). Any configured server may be pulled, including one the operator
   * switched OFF by default — the master switch sets the default world, not a
   * refusal. On-demand and pulled switched-off servers connect on first use;
   * default-world always-on servers are already connected.
   * @param sessionId - the session to mount for.
   * @param server - the catalog server id.
   * @returns whether the mount succeeded, with the reason on failure.
   */
  @Remote
  async mcpMount(sessionId: string, server: string): Promise<{ ok: boolean; reason: string }> {
    try {
      const sessions = this.ctx.get('sessions') as { get?: (id: string) => unknown } | undefined
      const session = sessions?.get?.(sessionId)
      if (session === undefined) return { ok: false, reason: `session "${sessionId}" is not live` }
      const service = this.ctx.get('mcpMounts') as
        | { mount?: (session: unknown, id: string) => Promise<{ ok: boolean; reason: string }> }
        | undefined
      if (service?.mount === undefined) return { ok: false, reason: 'the mount service is unavailable' }
      return await service.mount(session, server)
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Release one server from one session (the operator's close control on the
   * session surface). The shared connection is disposed when no session holds
   * it and the server is not in the default world (on-demand or switched off
   * by default); a default-world always-on server keeps its connection.
   * @param sessionId - the session to unmount from.
   * @param server - the catalog server id.
   * @returns whether the unmount succeeded, with the reason on failure.
   */
  @Remote
  async mcpUnmount(sessionId: string, server: string): Promise<{ ok: boolean; reason: string }> {
    try {
      const sessions = this.ctx.get('sessions') as { get?: (id: string) => unknown } | undefined
      const session = sessions?.get?.(sessionId)
      if (session === undefined) return { ok: false, reason: `session "${sessionId}" is not live` }
      const service = this.ctx.get('mcpMounts') as
        | { unmount?: (session: unknown, id: string) => Promise<{ ok: boolean; reason: string }> }
        | undefined
      if (service?.unmount === undefined) return { ok: false, reason: 'the mount service is unavailable' }
      return await service.unmount(session, server)
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Remove one catalog MCP server AND every policy row it owned
   * (`mcp__<server>__*` + exact `mcp__<server>__<tool>` rows, global and per
   * agent) in a single revision-fenced settings write, so the Permissions page
   * never accumulates rows for a server that no longer exists.
   * @param id - the `enpoi-orchestration.mcpServers` catalog key.
   * @returns whether the entry was removed and how many policy rows went with it.
   */
  @Remote
  async removeMcpServer(id: string): Promise<{ removed: boolean; rows: number }> {
    const settings = this.ctx.get('settings') as McpCatalogSettings | undefined
    return await removeMcpServerFenced(settings, id)
  }
}

/**
 * Whether a settings failure is the service's stale-revision refusal.
 * @param error - error thrown by `settings.mutate`.
 * @returns true for either conflict spelling.
 */
function isSettingsConflict(error: unknown): boolean {
  const code = (error as { code?: string } | undefined)?.code
  return code === 'SETTINGS_CONFLICT' || code === 'settings/conflict'
}

/**
 * Mount the `enpoiCapabilities` remote namespace on the owning context.
 * @param ctx - owning plugin context.
 */
export function mountCapabilitiesRemote(ctx: Context): void {
  ctx.plugin(EnpoiCapabilitiesService)
}
