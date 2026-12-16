/**
 * The `enpoiJarvis` Typert Remote namespace: the backend behind the Jarvis
 * settings tab and TUI section. Every UI action is one of these methods, so
 * agents and the CLI can drive the same operations directly.
 *
 * Kept in a lazily imported module because the `@Remote` decorator is
 * compiler-injected metadata that the unit-test import graph does not parse.
 */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {
  JarvisAdmin, JarvisCredentialRef, JarvisMcpServerView, JarvisMemoryStatus, JarvisMutateResult,
  JarvisPathOp, JarvisSeatGroupsView, JarvisSettingsView, JarvisSkillSummary, JarvisSkillView, JarvisStatusView, JarvisToolDetail, JarvisToolView,
} from './admin.ts'
import type { McpServerConfig } from './index.ts'
import type { MemoryFact } from './memory.ts'

/** Result of an MCP server list mutation. */
export interface JarvisMcpListResult {
  ok: boolean
  conflict?: boolean
  reason?: string
  revision?: number
  servers?: JarvisMcpServerView[]
}

/** The service behind the `enpoiJarvis` Remote namespace. */
export class JarvisRemoteService extends TypertRemoteService {
  constructor(ctx: Context, private readonly admin: JarvisAdmin) {
    super(ctx, 'enpoiJarvis')
  }

  /** Read-only status overview for the Jarvis settings tab. */
  @Remote
  async status(): Promise<JarvisStatusView> {
    return await this.admin.status()
  }

  /** Current Jarvis settings namespace view with revision and shipped defaults. */
  @Remote
  describe(): { ok: true; view: JarvisSettingsView } | { ok: false; reason: string } {
    return this.admin.describe()
  }

  /** Revision-fenced settings write (path ops applied atomically). */
  @Remote
  async mutate(ops: JarvisPathOp[], expectedRevision?: number): Promise<JarvisMutateResult> {
    return await this.admin.mutate(ops, expectedRevision)
  }

  /** Restore the shipped Jarvis prompt. */
  @Remote
  async resetPrompt(expectedRevision?: number): Promise<JarvisMutateResult> {
    return await this.admin.resetPrompt(expectedRevision)
  }

  /** Tool groups available to the Jarvis seat with their on/off state. */
  @Remote
  seatGroups(): { ok: true; view: JarvisSeatGroupsView } | { ok: false; reason: string } {
    return this.admin.seatGroups()
  }

  /** Turn one tool group on or off for the Jarvis seat. */
  @Remote
  async seatGroupsSet(request: { group: string; enabled: boolean }): Promise<
    | { ok: true; view: JarvisSeatGroupsView }
    | { ok: false; conflict: boolean; reason: string }
  > {
    return await this.admin.seatGroupSet(request)
  }

  /** MCP servers with stored config and live status. */
  @Remote
  mcpServersList(): { ok: true; servers: JarvisMcpServerView[] } | { ok: false; reason: string } {
    return this.admin.mcpServersList()
  }

  /** Add or edit one MCP server. */
  @Remote
  async mcpServersSave(request: { server: McpServerConfig; originalName?: string; expectedRevision?: number }): Promise<JarvisMcpListResult> {
    return await this.admin.mcpServersSave(request)
  }

  /** Remove one MCP server and its plugin-created capability switches. */
  @Remote
  async mcpServersRemove(request: { name: string; expectedRevision?: number }): Promise<JarvisMcpListResult> {
    return await this.admin.mcpServersRemove(request)
  }

  /** Enable or disable one MCP server. */
  @Remote
  async mcpServersSetEnabled(request: { name: string; enabled: boolean; expectedRevision?: number }): Promise<JarvisMcpListResult> {
    return await this.admin.mcpServersSetEnabled(request)
  }

  /** List Jarvis-owned skills. */
  @Remote
  skillsList(): { ok: true; dir: string; skills: JarvisSkillSummary[] } {
    return this.admin.skillsList()
  }

  /** Read one Jarvis skill's markdown body. */
  @Remote
  skillsRead(name: string): { ok: true; skill: JarvisSkillView } | { ok: false; reason: string } {
    return this.admin.skillsRead(name)
  }

  /** Create one Jarvis skill. */
  @Remote
  skillsCreate(request: { name: string; description?: string; content: string }): { ok: true; skill: JarvisSkillView } | { ok: false; reason: string } {
    return this.admin.skillsCreate(request)
  }

  /** Delete one Jarvis skill. */
  @Remote
  skillsDelete(name: string): { ok: true; name: string } | { ok: false; reason: string } {
    return this.admin.skillsDelete(name)
  }

  /** List assistant-authored tools from the manifest. */
  @Remote
  toolsList(): { ok: true; dir: string; tools: JarvisToolView[]; errors: string[] } {
    return this.admin.toolsList()
  }

  /** Read one assistant tool and its directory files. */
  @Remote
  toolsRead(id: string): { ok: true; detail: JarvisToolDetail } | { ok: false; reason: string } {
    return this.admin.toolsRead(id)
  }

  /** Create one assistant tool (script file + manifest row). */
  @Remote
  toolsCreate(request: {
    id: string
    name?: string
    description: string
    command?: string
    args?: string[]
    params?: Record<string, { type?: string; description?: string; required?: boolean }>
    timeoutMs?: number
    scriptName?: string
    script?: string
  }): { ok: true; tool: JarvisToolView } | { ok: false; reason: string } {
    return this.admin.toolsCreate(request)
  }

  /** Remove one assistant tool from the manifest. */
  @Remote
  toolsRemove(id: string): { ok: true; id: string } | { ok: false; reason: string } {
    return this.admin.toolsRemove(id)
  }

  /** Jarvis memory store location, size and fact count. */
  @Remote
  memoryStatus(): JarvisMemoryStatus {
    return this.admin.memoryStatus()
  }

  /** Search or list Jarvis memory facts. */
  @Remote
  memorySearch(request: { query?: string; limit?: number }): { ok: true; facts: MemoryFact[] } | { ok: false; reason: string } {
    return this.admin.memorySearch(request)
  }

  /** Rescind one Jarvis memory fact. */
  @Remote
  memoryRescind(request: { factId: string; reason?: string }): { ok: true; factId: string } | { ok: false; reason: string } {
    return this.admin.memoryRescind(request)
  }

  /** Credential reference suggestions (names and configured state only). */
  @Remote
  async credentialRefs(): Promise<{ ok: true; refs: JarvisCredentialRef[] }> {
    return await this.admin.credentialRefs()
  }
}

/**
 * Mount the `enpoiJarvis` Remote namespace on one plugin context.
 * @param ctx - the Jarvis plugin's context.
 * @param admin - the plugin's admin instance.
 * @returns the mounted service.
 */
export function mountJarvisRemote(ctx: Context, admin: JarvisAdmin): JarvisRemoteService {
  return new JarvisRemoteService(ctx, admin)
}
