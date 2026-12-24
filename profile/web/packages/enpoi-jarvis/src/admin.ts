/**
 * Jarvis operator administration behind the `enpoiJarvis` Remote namespace.
 *
 * Every action the Web/TUI settings surface offers is a plain method here —
 * settings writes, MCP server / skill / assistant tool / memory CRUD and the
 * status overview — so agents and the CLI can do exactly what the UI does.
 * Writes go through the harness settings service with the namespace revision
 * fence; list edits re-read on conflict when the caller pinned no revision.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Config, McpServerConfig } from './index.ts'
import type { JarvisMemory, MemoryFact } from './memory.ts'
import {
  canonicalJarvisToolName, defaultJarvisToolCommand, isJarvisParamName, isPathWithin, jarvisParamType,
  quoteShellPath, readToolManifest,
} from './preset.ts'
import { DEFAULT_JARVIS_PROMPT, JARVIS_ROLES } from './prompt.ts'
import type { WorkerCore } from './core.ts'
import {
  groupAllowedForSeat, groupVisibleTo, resolveToolGroups, seatPolicyFor,
  type ToolGroupDefinition,
} from '../../enpoi-tool-groups/src/catalog.ts'
import type { JobChange, StatusEvent } from './protocol/types.ts'
import { defaultJarvisRoles, normalizeJarvisRoles, parseRoleRoute, type JarvisOwnedRole } from './roles.ts'

/** One settings path op (setting or unsetting a value under a namespace). */
export interface JarvisPathOp {
  op: 'set' | 'unset'
  path: string[]
  value?: unknown
}

/** One settings namespace descriptor (the structural subset the admin reads). */
export interface JarvisNamespaceDescriptor {
  ns: string
  revision?: number
  value?: unknown
  base?: unknown
  user?: unknown
}

/** The narrow settings-service surface this admin needs. */
export interface JarvisSettingsHandle {
  describe?: (options?: { redactSecrets?: boolean }) => readonly JarvisNamespaceDescriptor[]
  mutate?: (ns: string, ops: readonly JarvisPathOp[], revision?: number) => Promise<void>
}

/** Shipped defaults the UI offers for reset actions. */
export interface JarvisDefaultsView {
  prompt: string
  roles: { errand: string; organizer: string }
}

/** One owned-role save/remove result. */
export interface JarvisRoleListResult {
  ok: boolean
  conflict?: boolean
  reason?: string
  role?: JarvisOwnedRole
  roles?: readonly JarvisOwnedRole[]
}

/** One tool group row as the Jarvis settings tab shows it. */
export interface JarvisSeatGroupRow {
  id: string
  label: string
  purpose: string
  mode: ToolGroupDefinition['mode']
  /** Operator switch for the group itself (false = hidden everywhere). */
  enabled: boolean
  /** Whether the Jarvis seat may use this group. */
  on: boolean
}

/** The Jarvis tool-groups seat policy view. */
export interface JarvisSeatGroupsView {
  seat: string
  unlisted: string
  groups: JarvisSeatGroupRow[]
}

/** The Jarvis settings namespace as the settings surface edits it. */
export interface JarvisSettingsView {
  ns: string
  revision: number
  writable: boolean
  value: Record<string, unknown>
  base?: unknown
  user?: unknown
  defaults: JarvisDefaultsView
}

/** Result of one settings write. */
export type JarvisMutateResult =
  | { ok: true; view: JarvisSettingsView }
  | { ok: false; conflict: boolean; reason: string }

/** One MCP server row: stored config plus its live mount status. */
export interface JarvisMcpServerView extends McpServerConfig {
  status: {
    state: string
    toolCount?: number
    lastError?: string
    reason?: string
  }
}

/** One Jarvis-owned skill summary. */
export interface JarvisSkillSummary {
  name: string
  description: string
  path: string
}

/** One skill with its markdown body. */
export interface JarvisSkillView extends JarvisSkillSummary {
  content: string
}

/** One assistant-authored tool row (manifest normalized). */
export interface JarvisToolView {
  id: string
  name: string
  description: string
  command: string
  args: string[]
  params: Record<string, { type: string; description?: string; required?: boolean }>
  timeoutMs: number
  readOnly?: boolean
}

/** One text file shown beside a tool (script, README, ...). */
export interface JarvisToolFile {
  name: string
  path: string
  sizeBytes: number
  content: string
  truncated: boolean
}

/** One tool with its manifest row and directory files. */
export interface JarvisToolDetail {
  tool: JarvisToolView
  files: JarvisToolFile[]
}

/** Overview shown on the Jarvis settings tab. */
export interface JarvisStatusView {
  enabled: boolean
  pluginVersion: string
  port: number | null
  preset: { ok: boolean; error?: string }
  orchestrator: { sessionId: string; state: string }
  queue: { queued: readonly { jobId: string; fence: number; goal?: string }[]; running: readonly { jobId: string; fence: number; goal?: string }[] }
  openAsks: readonly { askId: string; jobId: string; kind: string; expiresAt: string }[]
  lastError: string | null
  routes: { orchestrator: string; subagents: string }
  hub: {
    url: string
    mcpUrl: string
    credentialRef: string
    configured: boolean
    state: string
    toolCount?: number
    lastError: string | null
  }
  mcp: unknown
  memory: unknown
  skills: unknown
  tools: unknown
  toolManifestErrors: unknown
  skillsDir: string
  toolsDir: string
  /** PROVISIONAL: most recent self-admin change entries for the status view. */
  recentChanges?: readonly JobChange[]
}

/** Memory facts view. */
export interface JarvisMemoryStatus {
  path: string
  sizeBytes: number
  facts: number
  codingStore: string
  searchOtherStores: boolean
}

/** One credential reference suggestion. */
export interface JarvisCredentialRef {
  ref: string
  configured?: boolean
}

/** Dependencies handed to the admin at plugin apply time. */
export interface JarvisAdminDeps {
  ctx: Context
  namespace: string
  settings: () => JarvisSettingsHandle | undefined
  config: () => Config
  workdir: string
  skillsDir: string
  toolsDir: string
  ownershipFile: string
  memory: JarvisMemory
  core: () => WorkerCore | undefined
  statusArtifact: () => Record<string, unknown>
  pluginHealth: { preset: { ok: boolean; error?: string } }
  port: () => number | undefined
  hubConfigured: () => Promise<boolean>
  publishStatus: () => void
  syncCapabilities: (serverNames?: readonly string[]) => Promise<void>
  /** Re-register the Jarvis-owned roles after a settings change. */
  refreshRoles?: () => Promise<void>
  /** Most recent self-admin changes (artifact/status). */
  recentChanges?: () => readonly JobChange[]
}

/** Read skill summaries from a local skills directory (dir bundles and flat md). */
export function listSkillsIn(dir: string): JarvisSkillSummary[] {
  if (!existsSync(dir)) return []
  const out: JarvisSkillSummary[] = []
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      let file: string | undefined
      if (entry.isDirectory() && existsSync(join(dir, entry.name, 'SKILL.md'))) file = join(dir, entry.name, 'SKILL.md')
      else if (entry.isFile() && entry.name.endsWith('.md')) file = join(dir, entry.name)
      if (file === undefined) continue
      const text = readFileSync(file, 'utf8')
      const front = /^---\n([\s\S]*?)\n---/u.exec(text)?.[1] ?? ''
      const nameMatch = /^name:\s*(.+)$/mu.exec(front)
      const descMatch = /^description:\s*(.+)$/mu.exec(front)
      const fallback = file.endsWith('SKILL.md') ? entry.name : entry.name.slice(0, -3)
      out.push({
        name: (nameMatch?.[1] ?? fallback).trim().replace(/^["']|["']$/gu, ''),
        description: (descMatch?.[1] ?? '').trim().replace(/^["']|["']$/gu, ''),
        path: file,
      })
    }
  } catch { /* best effort */ }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

function skillFileIn(dir: string, name: string): string | undefined {
  const safe = name.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(safe)) return undefined
  const root = resolve(dir)
  const dirCandidate = resolve(root, safe)
  const dirFile = join(dirCandidate, 'SKILL.md')
  if (isPathWithin(root, dirFile) && existsSync(dirFile)) return dirFile
  const flat = resolve(root, `${safe}.md`)
  if (isPathWithin(root, flat) && existsSync(flat)) return flat
  return undefined
}

function emitFsObserved(ctx: Context, file: string): void {
  try {
    const emit = ctx.emit.bind(ctx) as (event: string, ...args: unknown[]) => void
    emit('fs/observed', { displayPath: file, path: file }, { kind: 'present' }, { name: 'write' })
  } catch { /* the directory watcher still notices */ }
}

function isConflict(error: unknown): boolean {
  if (error !== null && typeof error === 'object') {
    const code = (error as { code?: unknown }).code
    if (code === 'settings/conflict') return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return /changed since it was read/u.test(message)
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function namesFromMcpServers(servers: readonly McpServerConfig[]): string[] {
  return ['jarvis-hub', ...servers
    .filter(server => server.enabled !== false && server.name.trim() !== '' && server.name !== 'browser')
    .map(server => server.name.trim())]
}

function normalizeServer(raw: unknown): McpServerConfig {
  const record = (raw ?? {}) as Record<string, unknown>
  const headers: Record<string, string> = {}
  if (record.headers !== null && typeof record.headers === 'object' && !Array.isArray(record.headers)) {
    for (const [key, value] of Object.entries(record.headers as Record<string, unknown>)) {
      if (typeof value === 'string') headers[key] = value
    }
  }
  return {
    name: typeof record.name === 'string' ? record.name.trim() : '',
    url: typeof record.url === 'string' ? record.url.trim() : '',
    command: typeof record.command === 'string' ? record.command.trim() : '',
    args: Array.isArray(record.args) ? record.args.map(String) : [],
    headers,
    enabled: record.enabled !== false,
  }
}

function validServer(server: McpServerConfig): string | undefined {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(server.name)) return 'server name must be 1–64 letters, digits, "_" or "-"'
  if (server.name === 'jarvis-hub' || server.name === 'browser') return `"${server.name}" is reserved by the plugin`
  if (server.url === '' && server.command === '') return 'a server needs an http(s) URL or a stdio command'
  if (server.url !== '') {
    try {
      const parsed = new URL(server.url)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'server URL must be http or https'
    } catch { return 'server URL is not a valid URL' }
  }
  for (const [key, value] of Object.entries(server.headers)) {
    if (key.trim() === '') return 'header name must not be empty'
    const templated = /^\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}$/u.test(value.trim())
    if (!templated && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value.trim())) return `header "${key}" value must be a credential reference`
  }
  return undefined
}

/** The Jarvis admin surface shared by the Remote and the plugin. */
export class JarvisAdmin {
  constructor(private readonly deps: JarvisAdminDeps) {}

  private settingsHandle(): JarvisSettingsHandle | undefined {
    return this.deps.settings()
  }

  private readNamespace(): { descriptor: JarvisNamespaceDescriptor; value: Record<string, unknown> } | undefined {
    const settings = this.settingsHandle()
    if (settings?.describe === undefined) return undefined
    const descriptor = settings.describe({ redactSecrets: true }).find(row => row.ns === this.deps.namespace)
    if (descriptor === undefined) return undefined
    const value = descriptor.value !== null && typeof descriptor.value === 'object' && !Array.isArray(descriptor.value)
      ? descriptor.value as Record<string, unknown>
      : {}
    return { descriptor, value }
  }

  private viewOf(): JarvisSettingsView | undefined {
    const snapshot = this.readNamespace()
    if (snapshot === undefined) return undefined
    const { descriptor, value } = snapshot
    return {
      ns: this.deps.namespace,
      revision: typeof descriptor.revision === 'number' ? descriptor.revision : 0,
      writable: true,
      value,
      ...descriptor.base === undefined ? {} : { base: descriptor.base },
      ...descriptor.user === undefined ? {} : { user: descriptor.user },
      defaults: {
        prompt: DEFAULT_JARVIS_PROMPT,
        roles: { errand: JARVIS_ROLES.errand.persona, organizer: JARVIS_ROLES.organizer.persona },
      },
    }
  }

  private async writeOps(ops: readonly JarvisPathOp[], expectedRevision?: number): Promise<JarvisMutateResult> {
    const settings = this.settingsHandle()
    if (settings?.mutate === undefined) return { ok: false, conflict: false, reason: 'settings service unavailable' }
    if (!Array.isArray(ops) || ops.length === 0) return { ok: false, conflict: false, reason: 'no settings changes supplied' }
    for (const op of ops) {
      if ((op.op !== 'set' && op.op !== 'unset') || !Array.isArray(op.path) || op.path.some((part: unknown) => typeof part !== 'string')) {
        return { ok: false, conflict: false, reason: 'invalid settings operation' }
      }
    }
    try {
      await settings.mutate(this.deps.namespace, ops, expectedRevision)
    } catch (error) {
      return { ok: false, conflict: isConflict(error), reason: reasonOf(error) }
    }
    const view = this.viewOf()
    if (view === undefined) return { ok: false, conflict: false, reason: 'the jarvis settings namespace is not served' }
    return { ok: true, view }
  }

  /** Read the current settings namespace view. */
  describe(): { ok: true; view: JarvisSettingsView } | { ok: false; reason: string } {
    const view = this.viewOf()
    return view === undefined ? { ok: false, reason: 'the jarvis settings namespace is not served' } : { ok: true, view }
  }

  /** Revision-fenced settings write (path ops are applied atomically). */
  mutate(ops: readonly JarvisPathOp[], expectedRevision?: number): Promise<JarvisMutateResult> {
    return this.writeOps(ops, expectedRevision)
  }

  /** Restore the shipped Jarvis prompt by clearing the user override. */
  resetPrompt(expectedRevision?: number): Promise<JarvisMutateResult> {
    return this.writeOps([{ op: 'unset', path: ['prompt'] }], expectedRevision)
  }

  private orchestrationSnapshot(): { descriptor?: JarvisNamespaceDescriptor; value?: Record<string, unknown> } {
    const settings = this.settingsHandle()
    if (settings?.describe === undefined) return {}
    const descriptor = settings.describe().find(row => row.ns === 'enpoi-orchestration')
    const raw = descriptor?.value
    const value = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? raw as Record<string, unknown>
      : undefined
    return { ...(descriptor === undefined ? {} : { descriptor }), ...(value === undefined ? {} : { value }) }
  }

  /** Tool groups available to the Jarvis seat, with their effective on/off state. */
  seatGroups(): { ok: true; view: JarvisSeatGroupsView } | { ok: false; reason: string } {
    const { value } = this.orchestrationSnapshot()
    const catalog = resolveToolGroups(value)
    const policy = seatPolicyFor(catalog, 'jarvis')
    const groups: JarvisSeatGroupRow[] = catalog.groups
      .filter(group => groupVisibleTo(group, 'jarvis'))
      .map(group => ({
        id: group.id,
        label: group.label,
        purpose: group.purpose,
        mode: group.mode,
        enabled: group.enabled,
        on: groupAllowedForSeat(catalog, group, 'jarvis'),
      }))
    return { ok: true, view: { seat: 'jarvis', unlisted: policy?.unlisted ?? 'keep', groups } }
  }

  /**
   * Turn one tool group on or off for the Jarvis seat by writing
   * `enpoi-orchestration.toolGroups.seats.jarvis.groups.<id>`. The tool-groups
   * plugin re-resolves the document on its next ensure, so no restart is needed.
   */
  async seatGroupSet(request: { group: string; enabled: boolean }): Promise<
    | { ok: true; view: JarvisSeatGroupsView }
    | { ok: false; conflict: boolean; reason: string }
  > {
    const settings = this.settingsHandle()
    if (settings?.describe === undefined || settings.mutate === undefined) {
      return { ok: false, conflict: false, reason: 'settings service unavailable' }
    }
    if (typeof request?.group !== 'string' || request.group.trim() === '') {
      return { ok: false, conflict: false, reason: 'a tool group id is required' }
    }
    if (typeof request?.enabled !== 'boolean') {
      return { ok: false, conflict: false, reason: 'enabled must be a boolean' }
    }
    const groupId = request.group.trim()
    const before = this.seatGroups()
    if (!before.ok) return { ok: false, conflict: false, reason: before.reason }
    if (!before.view.groups.some(group => group.id === groupId)) {
      return { ok: false, conflict: false, reason: `tool group "${groupId}" is not available to the Jarvis seat` }
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snapshot = this.orchestrationSnapshot()
      try {
        await settings.mutate('enpoi-orchestration', [
          { op: 'set', path: ['toolGroups', 'seats', 'jarvis', 'groups', groupId], value: request.enabled },
        ], snapshot.descriptor?.revision)
        const next = this.seatGroups()
        if (!next.ok) return { ok: false, conflict: false, reason: next.reason }
        return { ok: true, view: next.view }
      } catch (error) {
        if (isConflict(error) && attempt < 2) continue
        return { ok: false, conflict: isConflict(error), reason: reasonOf(error) }
      }
    }
    return { ok: false, conflict: true, reason: 'settings conflicts repeated while saving the tool group' }
  }

  /** Read the current MCP server list (stored config + live status). */
  mcpServersList(): { ok: true; servers: JarvisMcpServerView[] } | { ok: false; reason: string } {
    const snapshot = this.readNamespace()
    const raw = (snapshot?.value.mcpServers ?? this.deps.config().mcpServers ?? []) as unknown
    const servers = (Array.isArray(raw) ? raw : []).map(normalizeServer)
    const artifactMcp = (this.deps.statusArtifact().mcp ?? {}) as { servers?: readonly { name?: string; state?: string; toolCount?: number; lastError?: string; reason?: string }[] }
    const live = new Map((artifactMcp.servers ?? []).map(row => [String(row.name), row]))
    const views: JarvisMcpServerView[] = servers.map((server) => {
      const status = live.get(server.name)
      return {
        ...server,
        status: {
          state: server.enabled ? (status?.state ?? 'connecting') : 'disabled',
          ...status?.toolCount === undefined ? {} : { toolCount: status.toolCount },
          ...status?.lastError === undefined ? {} : { lastError: status.lastError },
          ...status?.reason === undefined ? {} : { reason: status.reason },
        },
      }
    })
    return { ok: true, servers: views }
  }

  private async saveServerList(next: readonly McpServerConfig[], expectedRevision?: number): Promise<{ ok: true; revision: number; servers: JarvisMcpServerView[] } | { ok: false; conflict: boolean; reason: string }> {
    const settings = this.settingsHandle()
    if (settings?.describe === undefined || settings.mutate === undefined) return { ok: false, conflict: false, reason: 'settings service unavailable' }
    const ops: JarvisPathOp[] = [{ op: 'set', path: ['mcpServers'], value: next }]
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const snapshot = this.readNamespace()
      const revision = expectedRevision ?? (typeof snapshot?.descriptor.revision === 'number' ? snapshot.descriptor.revision : undefined)
      try {
        await settings.mutate(this.deps.namespace, ops, revision)
        await this.deps.syncCapabilities(namesFromMcpServers(next))
        this.deps.publishStatus()
        const view = this.viewOf()
        const after = this.mcpServersList()
        return { ok: true, revision: view?.revision ?? 0, servers: after.ok ? after.servers : [] }
      } catch (error) {
        const conflict = isConflict(error)
        if (!conflict || expectedRevision !== undefined || attempt === 3) {
          return { ok: false, conflict, reason: reasonOf(error) }
        }
        await new Promise(resolveDelay => setTimeout(resolveDelay, 40 * (attempt + 1)))
      }
    }
    return { ok: false, conflict: true, reason: 'the jarvis settings namespace kept changing' }
  }

  private currentServerList(): McpServerConfig[] {
    const snapshot = this.readNamespace()
    const raw = (snapshot?.value.mcpServers ?? this.deps.config().mcpServers ?? []) as unknown
    return (Array.isArray(raw) ? raw : []).map(normalizeServer)
  }

  /** Add or edit one MCP server (whole-list fenced write). */
  mcpServersSave(request: { server: McpServerConfig; originalName?: string; expectedRevision?: number }): Promise<{ ok: true; revision: number; servers: JarvisMcpServerView[] } | { ok: false; conflict: boolean; reason: string }> {
    const server = normalizeServer(request?.server)
    const invalid = validServer(server)
    if (invalid !== undefined) return Promise.resolve({ ok: false, conflict: false, reason: invalid })
    const list = this.currentServerList()
    const original = typeof request.originalName === 'string' && request.originalName.trim() !== '' ? request.originalName.trim() : server.name
    const index = list.findIndex(row => row.name === original)
    if (index === -1 && list.some(row => row.name === server.name)) return Promise.resolve({ ok: false, conflict: false, reason: `a server named "${server.name}" already exists` })
    if (index !== -1 && original !== server.name && list.some(row => row.name === server.name)) return Promise.resolve({ ok: false, conflict: false, reason: `a server named "${server.name}" already exists` })
    const next = index === -1 ? [...list, server] : list.map((row, i) => i === index ? server : row)
    return this.saveServerList(next, request?.expectedRevision)
  }

  /** Remove one MCP server and its plugin-created capability switches. */
  mcpServersRemove(request: { name: string; expectedRevision?: number }): Promise<{ ok: true; revision: number; servers: JarvisMcpServerView[] } | { ok: false; conflict: boolean; reason: string }> {
    const name = typeof request?.name === 'string' ? request.name.trim() : ''
    if (name === '') return Promise.resolve({ ok: false, conflict: false, reason: 'server name is required' })
    const list = this.currentServerList()
    if (!list.some(row => row.name === name)) return Promise.resolve({ ok: false, conflict: false, reason: `no server named "${name}"` })
    return this.saveServerList(list.filter(row => row.name !== name), request?.expectedRevision)
  }

  /** Enable or disable one MCP server. */
  mcpServersSetEnabled(request: { name: string; enabled: boolean; expectedRevision?: number }): Promise<{ ok: true; revision: number; servers: JarvisMcpServerView[] } | { ok: false; conflict: boolean; reason: string }> {
    const name = typeof request?.name === 'string' ? request.name.trim() : ''
    if (name === '') return Promise.resolve({ ok: false, conflict: false, reason: 'server name is required' })
    if (typeof request?.enabled !== 'boolean') return Promise.resolve({ ok: false, conflict: false, reason: 'enabled must be a boolean' })
    const list = this.currentServerList()
    if (!list.some(row => row.name === name)) return Promise.resolve({ ok: false, conflict: false, reason: `no server named "${name}"` })
    const next = list.map(row => row.name === name ? { ...row, enabled: request.enabled } : row)
    return this.saveServerList(next, request?.expectedRevision)
  }

  /** Skills list (name, description, path). */
  skillsList(): { ok: true; dir: string; skills: JarvisSkillSummary[] } {
    return { ok: true, dir: this.deps.skillsDir, skills: listSkillsIn(this.deps.skillsDir) }
  }

  /** Read one skill's markdown body. */
  skillsRead(name: string): { ok: true; skill: JarvisSkillView } | { ok: false; reason: string } {
    const file = skillFileIn(this.deps.skillsDir, String(name ?? ''))
    if (file === undefined) return { ok: false, reason: `no skill named "${String(name ?? '')}"` }
    try {
      const summary = listSkillsIn(this.deps.skillsDir).find(row => row.path === file)
      const content = readFileSync(file, 'utf8')
      return {
        ok: true,
        skill: {
          name: summary?.name ?? String(name),
          description: summary?.description ?? '',
          path: file,
          content,
        },
      }
    } catch (error) {
      return { ok: false, reason: reasonOf(error) }
    }
  }

  /** Create one Jarvis skill directory with SKILL.md. */
  skillsCreate(request: { name: string; description?: string; content: string; replace?: boolean }): { ok: true; skill: JarvisSkillView } | { ok: false; reason: string } {
    const name = typeof request?.name === 'string' ? request.name.trim() : ''
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name)) return { ok: false, reason: 'skill name must be kebab-case ([a-z0-9-]+)' }
    if (request.replace !== true && skillFileIn(this.deps.skillsDir, name) !== undefined) return { ok: false, reason: `a skill named "${name}" already exists` }
    const description = typeof request.description === 'string' ? request.description.trim() : ''
    const raw = typeof request.content === 'string' ? request.content : ''
    const root = resolve(this.deps.skillsDir)
    const dir = resolve(root, name)
    if (!isPathWithin(root, dir)) return { ok: false, reason: 'skill path escapes the skills directory' }
    try {
      mkdirSync(dir, { recursive: true })
      const body = raw.trimStart().startsWith('---\n') ? raw : `---\nname: ${name}\ndescription: ${JSON.stringify(description === '' ? name : description)}\n---\n\n${raw}`
      const file = join(dir, 'SKILL.md')
      const temp = `${file}.tmp-${String(process.pid)}`
      writeFileSync(temp, body)
      renameSync(temp, file)
      emitFsObserved(this.deps.ctx, file)
      this.deps.publishStatus()
      return { ok: true, skill: { name, description: description === '' ? name : description, path: file, content: body } }
    } catch (error) {
      return { ok: false, reason: reasonOf(error) }
    }
  }

  /** Delete one Jarvis skill (directory bundle or flat .md). */
  skillsDelete(name: string): { ok: true; name: string } | { ok: false; reason: string } {
    const safe = String(name ?? '').trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(safe)) return { ok: false, reason: 'invalid skill name' }
    const root = resolve(this.deps.skillsDir)
    const dir = resolve(root, safe)
    const flat = resolve(root, `${safe}.md`)
    let target: string | undefined
    if (isPathWithin(root, dir) && existsSync(join(dir, 'SKILL.md'))) target = dir
    else if (isPathWithin(root, flat) && existsSync(flat)) target = flat
    if (target === undefined) return { ok: false, reason: `no skill named "${safe}"` }
    try {
      rmSync(target, { recursive: true, force: true })
      emitFsObserved(this.deps.ctx, target)
      this.deps.publishStatus()
      return { ok: true, name: safe }
    } catch (error) {
      return { ok: false, reason: reasonOf(error) }
    }
  }

  /** Assistant tool list from `manifest.json` plus manifest errors. */
  toolsList(): { ok: true; dir: string; tools: JarvisToolView[]; errors: string[] } {
    const manifest = readToolManifest(this.deps.toolsDir)
    return {
      ok: true,
      dir: this.deps.toolsDir,
      errors: manifest.errors,
      tools: manifest.tools.map(tool => ({
        id: tool.id,
        name: tool.name ?? `jarvis_user_${tool.id}`,
        description: tool.description,
        command: tool.command,
        args: [...(tool.args ?? [])],
        params: { ...(tool.params ?? {}) },
        timeoutMs: tool.timeoutMs ?? 60_000,
        ...tool.readOnly === true ? { readOnly: true } : {},
      })),
    }
  }

  private manifestPath(): string {
    return join(this.deps.toolsDir, 'manifest.json')
  }

  private rawManifest(): { shape: 'array' | 'object'; rows: Record<string, unknown>[] } {
    const file = this.manifestPath()
    if (!existsSync(file)) return { shape: 'array', rows: [] }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
      if (Array.isArray(parsed)) return { shape: 'array', rows: parsed.filter((row): row is Record<string, unknown> => row !== null && typeof row === 'object' && !Array.isArray(row)) }
      if (parsed !== null && typeof parsed === 'object' && Array.isArray((parsed as { tools?: unknown }).tools)) {
        return { shape: 'object', rows: ((parsed as { tools: unknown[] }).tools).filter((row): row is Record<string, unknown> => row !== null && typeof row === 'object' && !Array.isArray(row)) }
      }
    } catch { /* rewritten below */ }
    return { shape: 'array', rows: [] }
  }

  private writeManifest(shape: 'array' | 'object', rows: readonly Record<string, unknown>[]): void {
    mkdirSync(this.deps.toolsDir, { recursive: true })
    const file = this.manifestPath()
    const temp = `${file}.tmp-${String(process.pid)}`
    writeFileSync(temp, JSON.stringify(shape === 'object' ? { tools: rows } : rows, null, 2) + '\n')
    renameSync(temp, file)
    emitFsObserved(this.deps.ctx, file)
  }

  private toolFiles(): JarvisToolFile[] {
    const dir = this.deps.toolsDir
    if (!existsSync(dir)) return []
    const files: JarvisToolFile[] = []
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile() || entry.name === 'manifest.json' || entry.name.includes('.tmp-')) continue
        const path = join(dir, entry.name)
        const size = statSync(path).size
        const truncated = size > 262_144
        const content = readFileSync(path, 'utf8').slice(0, 262_144)
        files.push({ name: entry.name, path, sizeBytes: size, content, truncated })
      }
    } catch { /* best effort */ }
    return files
  }

  /** One tool's manifest row plus its directory files. */
  toolsRead(id: string): { ok: true; detail: JarvisToolDetail } | { ok: false; reason: string } {
    const wanted = String(id ?? '').trim()
    const listed = this.toolsList()
    const tool = listed.tools.find(row => row.id === wanted)
    if (tool === undefined) return { ok: false, reason: `no tool with id "${wanted}"` }
    return { ok: true, detail: { tool, files: this.toolFiles() } }
  }

  /** Create or replace one assistant tool (script file + manifest row). */
  toolsCreate(request: {
    id: string
    name?: string
    description: string
    command?: string
    args?: string[]
    params?: Record<string, { type?: string; description?: string; required?: boolean }>
    timeoutMs?: number
    readOnly?: boolean
    scriptName?: string
    script?: string
  }): { ok: true; tool: JarvisToolView } | { ok: false; reason: string } {
    const id = typeof request?.id === 'string' ? request.id.trim() : ''
    if (!/^[a-z0-9_]+$/u.test(id)) return { ok: false, reason: 'tool id must match [a-z0-9_]+' }
    const description = typeof request.description === 'string' ? request.description.trim() : ''
    if (description === '') return { ok: false, reason: 'description is required' }
    const manifest = this.rawManifest()
    if (manifest.rows.some(row => String(row.id ?? '').trim() === id)) return { ok: false, reason: `a tool with id "${id}" already exists` }
    const scriptName = typeof request.scriptName === 'string' ? request.scriptName.trim() : ''
    if (scriptName !== '' && (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(scriptName) || scriptName === 'manifest.json')) {
      return { ok: false, reason: 'script name must be a plain file name' }
    }
    const badParam = request.params !== null && typeof request.params === 'object' && !Array.isArray(request.params)
      ? Object.keys(request.params).find(key => !isJarvisParamName(key)) : undefined
    if (badParam !== undefined) return { ok: false, reason: `parameter name ${JSON.stringify(badParam)} must match [A-Za-z0-9_-]+` }
    if (scriptName !== '' && typeof request.script === 'string') {
      const dir = resolve(this.deps.toolsDir)
      const scriptPath = resolve(dir, scriptName)
      if (!isPathWithin(dir, scriptPath)) return { ok: false, reason: 'script path escapes the tools directory' }
      try {
        mkdirSync(dir, { recursive: true })
        writeFileSync(scriptPath, request.script, { mode: 0o755 })
        emitFsObserved(this.deps.ctx, scriptPath)
      } catch (error) {
        return { ok: false, reason: reasonOf(error) }
      }
    }
    const args = Array.isArray(request.args) ? request.args.map(String) : []
    const defaultCommand = defaultJarvisToolCommand()
    let command = (typeof request.command === 'string' ? request.command.trim() : '') || (scriptName !== '' ? defaultCommand : '')
    if (command === '') return { ok: false, reason: 'a tool needs a command (or a script file)' }
    let finalArgs = args
    if (scriptName !== '') {
      // The tool does not run inside the tools directory, so the script is
      // always named by absolute path, whatever the command is.
      const scriptPath = resolve(this.deps.toolsDir, scriptName)
      const quoted = quoteShellPath(scriptPath, defaultCommand)
      const bare = new RegExp(`(^|\\s)(?:\\.[\\\\/])?${scriptName.replace(/[.\-]/gu, '\\$&')}(?=\\s|$)`, 'gu')
      const absolute = (part: string): string => part.replace(bare, (_match, lead: string) => `${lead}${quoted}`)
      command = absolute(command)
      // PowerShell needs the call operator to run a quoted path.
      if (defaultCommand === 'pwsh' && command.startsWith("'")) command = `& ${command}`
      finalArgs = args.map(absolute)
      if (![command, ...finalArgs].some(part => part.includes(scriptPath) || part.includes(quoted))) finalArgs = [quoted, ...finalArgs]
    }
    const params: Record<string, { type: string; description?: string; required?: boolean }> = {}
    if (request.params !== null && typeof request.params === 'object' && !Array.isArray(request.params)) {
      for (const [key, value] of Object.entries(request.params)) {
        if (value === null || typeof value !== 'object') continue
        params[key] = {
          type: jarvisParamType((value as { type?: unknown }).type),
          ...typeof (value as { description?: unknown }).description === 'string' ? { description: (value as { description: string }).description } : {},
          ...(value as { required?: unknown }).required === true ? { required: true } : {},
        }
      }
    }
    const timeoutMs = typeof request.timeoutMs === 'number' && Number.isFinite(request.timeoutMs) && request.timeoutMs > 0 ? Math.min(request.timeoutMs, 600_000) : 60_000
    const name = canonicalJarvisToolName(id, typeof request.name === 'string' ? request.name : undefined)
    const row: Record<string, unknown> = { id, name, description, command, args: finalArgs, params, timeoutMs, ...request.readOnly === true ? { readOnly: true } : {} }
    try {
      this.writeManifest(manifest.shape, [...manifest.rows, row])
      this.deps.publishStatus()
    } catch (error) {
      return { ok: false, reason: reasonOf(error) }
    }
    return { ok: true, tool: { id, name, description, command, args: finalArgs, params, timeoutMs, ...request.readOnly === true ? { readOnly: true } : {} } }
  }

  /** Remove one assistant tool from the manifest (script files stay). */
  toolsRemove(id: string): { ok: true; id: string } | { ok: false; reason: string } {
    const wanted = String(id ?? '').trim()
    if (wanted === '') return { ok: false, reason: 'tool id is required' }
    const manifest = this.rawManifest()
    const next = manifest.rows.filter(row => String(row.id ?? '').trim() !== wanted)
    if (next.length === manifest.rows.length) return { ok: false, reason: `no tool with id "${wanted}"` }
    try {
      this.writeManifest(manifest.shape, next)
      this.deps.publishStatus()
      return { ok: true, id: wanted }
    } catch (error) {
      return { ok: false, reason: reasonOf(error) }
    }
  }

  /** Memory store location, size and fact count. */
  memoryStatus(): JarvisMemoryStatus {
    let stats: { path: string; sizeBytes: number; facts: number } = { path: this.deps.memory.filePath, sizeBytes: 0, facts: 0 }
    try { stats = this.deps.memory.stats() } catch { /* closed */ }
    return {
      ...stats,
      codingStore: process.env.DSH_MEMORY_DB ?? join(process.env.DSH_HOME ?? '', 'memory.db'),
      searchOtherStores: this.deps.config().memory.searchOtherStores,
    }
  }

  /** Search (or, with an empty query, list recent) Jarvis memory facts. */
  memorySearch(request: { query?: string; limit?: number }): { ok: true; facts: MemoryFact[] } | { ok: false; reason: string } {
    try {
      const query = typeof request?.query === 'string' ? request.query.trim() : ''
      const rawLimit = typeof request?.limit === 'number' && Number.isFinite(request.limit) ? Math.trunc(request.limit) : 20
      const limit = Math.max(1, Math.min(100, rawLimit))
      const facts = query === '' ? this.deps.memory.list(limit) : this.deps.memory.search(query, limit)
      return { ok: true, facts }
    } catch (error) {
      return { ok: false, reason: reasonOf(error) }
    }
  }

  /** Rescind one fact by id or content hash. */
  memoryRescind(request: { factId: string; reason?: string }): { ok: true; factId: string } | { ok: false; reason: string } {
    const factId = typeof request?.factId === 'string' ? request.factId.trim() : ''
    if (factId === '') return { ok: false, reason: 'factId is required' }
    try {
      const ok = this.deps.memory.rescind(factId, typeof request.reason === 'string' ? request.reason : undefined)
      return ok ? { ok: true, factId } : { ok: false, reason: `no fact with id "${factId}"` }
    } catch (error) {
      return { ok: false, reason: reasonOf(error) }
    }
  }

  /** Credential reference suggestions collected from settings (never values). */
  async credentialRefs(): Promise<{ ok: true; refs: JarvisCredentialRef[] }> {
    const refs = new Set<string>()
    const addRef = (value: unknown): void => {
      if (typeof value !== 'string') return
      const ref = value.trim().replace(/^\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}$/u, '$1')
      if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(ref)) refs.add(ref)
    }
    const walk = (value: unknown, key: string): void => {
      if (typeof value === 'string') {
        if (value.includes('${credential:') || /credential|apiKeyEnv|tokenEnv|secretRef|^ref$/iu.test(key)) addRef(value)
        return
      }
      if (Array.isArray(value)) {
        for (const item of value) walk(item, key)
        return
      }
      if (value !== null && typeof value === 'object') {
        for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
          if (childKey === 'headers' || key === 'headers') {
            if (typeof child === 'string') addRef(child)
            else if (child !== null && typeof child === 'object' && !Array.isArray(child)) {
              for (const headerValue of Object.values(child as Record<string, unknown>)) addRef(headerValue)
            }
            continue
          }
          walk(child, childKey)
        }
      }
    }
    const cfg = this.deps.config()
    addRef(cfg.hub.credential)
    for (const server of cfg.mcpServers ?? []) {
      for (const value of Object.values(server.headers ?? {})) addRef(value)
    }
    const settings = this.settingsHandle()
    if (settings?.describe !== undefined) {
      try {
        for (const row of settings.describe({ redactSecrets: true })) walk(row.value, row.ns)
      } catch { /* best effort */ }
    }
    const credentials = this.deps.ctx.get('credentials') as { describe?: (ref: string) => Promise<{ configured?: boolean }> } | undefined
    const out: JarvisCredentialRef[] = []
    for (const ref of [...refs].sort().slice(0, 64)) {
      let configured: boolean | undefined
      if (credentials?.describe !== undefined) {
        try { configured = (await credentials.describe(ref))?.configured === true } catch { /* unknown */ }
      }
      out.push({ ref, ...configured === undefined ? {} : { configured } })
    }
    return { ok: true, refs: out }
  }

  /** Read the current Jarvis-owned roles (normalized; shipped defaults when unset). */
  rolesList(): { ok: true; roles: JarvisOwnedRole[] } {
    const snapshot = this.readNamespace()
    return { ok: true, roles: normalizeJarvisRoles(snapshot?.value.roles) }
  }

  private ownedMcpServerIds(): Set<string> {
    const names = new Set<string>(['jarvis-hub', 'browser'])
    for (const server of this.deps.config().mcpServers ?? []) {
      const name = typeof server.name === 'string' ? server.name.trim() : ''
      if (name !== '') names.add(name)
    }
    return names
  }

  /** Validate one role model route against allowedRoutes and the live model catalog. */
  private async validateRoleRoute(route: string): Promise<string | undefined> {
    const trimmed = route.trim()
    if (trimmed === '' || trimmed === 'inherit' || trimmed === 'default') return undefined
    const parsed = parseRoleRoute(trimmed)
    if (parsed === undefined) return 'route must be "inherit" or a provider/model pair'
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(trimmed)) return 'route has an invalid shape'
    const allowed = this.deps.config().allowedRoutes ?? []
    if (allowed.length > 0 && !allowed.includes(trimmed)) return `route "${trimmed}" is not in allowedRoutes`
    const llm = this.deps.ctx.get('llm') as { resolveModelInfo?: (provider: string, model: string) => Promise<unknown> } | undefined
    if (allowed.length === 0 && llm?.resolveModelInfo !== undefined) {
      try {
        await llm.resolveModelInfo(parsed.provider, parsed.model)
      } catch {
        return `route "${trimmed}" is not in the model catalog`
      }
    }
    return undefined
  }

  private async saveRoleList(next: readonly JarvisOwnedRole[], expectedRevision?: number): Promise<JarvisRoleListResult> {
    const settings = this.settingsHandle()
    if (settings?.describe === undefined || settings.mutate === undefined) return { ok: false, reason: 'settings service unavailable' }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const snapshot = this.readNamespace()
      const revision = expectedRevision ?? (typeof snapshot?.descriptor.revision === 'number' ? snapshot.descriptor.revision : undefined)
      try {
        await settings.mutate(this.deps.namespace, [{ op: 'set', path: ['roles'], value: next }], revision)
        await this.deps.refreshRoles?.()
        this.deps.publishStatus()
        return { ok: true, roles: next }
      } catch (error) {
        const conflict = isConflict(error)
        if (!conflict || expectedRevision !== undefined || attempt === 3) {
          return { ok: false, conflict, reason: reasonOf(error) }
        }
        await new Promise(resolve => setTimeout(resolve, 40 * (attempt + 1)))
      }
    }
    return { ok: false, conflict: true, reason: 'the jarvis settings namespace kept changing' }
  }

  /** Create or update one Jarvis-owned role. */
  async roleSave(request: { role: Partial<JarvisOwnedRole> & { id?: string }; originalId?: string; expectedRevision?: number }): Promise<JarvisRoleListResult> {
    const raw = request?.role ?? {}
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id)) return { ok: false, reason: 'role id must be kebab-case ([a-z0-9-]+)' }
    const originalId = typeof request.originalId === 'string' && request.originalId.trim() !== '' ? request.originalId.trim() : id
    const current = normalizeJarvisRoles(this.readNamespace()?.value.roles)
    const existing = current.find(role => role.id === originalId)
    if (existing === undefined && current.some(role => role.id === id)) return { ok: false, reason: `a role named "${id}" already exists` }
    if (existing !== undefined && originalId !== id && current.some(role => role.id === id)) return { ok: false, reason: `a role named "${id}" already exists` }
    const shipped = defaultJarvisRoles().find(role => role.id === id)
    const pickStrings = (value: unknown, fallback: readonly string[]): string[] => Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(item => item !== '')
      : [...fallback]
    const persona = typeof raw.persona === 'string' ? raw.persona.trim() : existing?.persona ?? shipped?.persona ?? ''
    if (persona === '') return { ok: false, reason: 'role persona is required' }
    const route = typeof raw.route === 'string' ? raw.route.trim() : existing?.route ?? 'inherit'
    const routeError = await this.validateRoleRoute(route)
    if (routeError !== undefined) return { ok: false, reason: routeError }
    const mcp = pickStrings(raw.mcp, existing?.mcp ?? [])
    const ownedMcp = this.ownedMcpServerIds()
    for (const name of mcp) {
      if (!ownedMcp.has(name)) return { ok: false, reason: `MCP server "${name}" is not a Jarvis-owned server id` }
    }
    const nextRole: JarvisOwnedRole = {
      id,
      label: typeof raw.label === 'string' && raw.label.trim() !== '' ? raw.label.trim() : existing?.label ?? shipped?.label ?? id,
      persona,
      route: route === '' ? 'inherit' : route,
      tools: pickStrings(raw.tools, existing?.tools ?? []),
      mcp,
      skills: pickStrings(raw.skills, existing?.skills ?? []),
      groups: pickStrings(raw.groups, existing?.groups ?? shipped?.groups ?? []),
      spawnable: typeof raw.spawnable === 'boolean' ? raw.spawnable : existing?.spawnable ?? true,
    }
    const next = existing === undefined
      ? [...current, nextRole]
      : current.map(role => role.id === originalId ? nextRole : role)
    const saved = await this.saveRoleList(next, request.expectedRevision)
    return saved.ok ? { ...saved, role: nextRole } : saved
  }

  /** Remove one Jarvis-owned role (operator/Remote path; the model tool enforces operatorRequested). */
  async roleRemove(request: { id: string; expectedRevision?: number }): Promise<JarvisRoleListResult> {
    const id = typeof request?.id === 'string' ? request.id.trim() : ''
    if (id === '') return { ok: false, reason: 'role id is required' }
    const current = normalizeJarvisRoles(this.readNamespace()?.value.roles)
    if (!current.some(role => role.id === id)) return { ok: false, reason: `no role named "${id}"` }
    return await this.saveRoleList(current.filter(role => role.id !== id), request.expectedRevision)
  }

  /** Read-only status overview for the settings tab. */
  async status(): Promise<JarvisStatusView> {
    const config = this.deps.config()
    const core = this.deps.core()
    let coreStatus: StatusEvent | undefined
    try { coreStatus = core?.status() } catch { /* starting/stopped */ }
    const artifact = this.deps.statusArtifact()
    const mcp = (coreStatus as StatusEvent | undefined)?.mcp ?? (artifact.mcp as JarvisStatusView['mcp']) ?? { servers: [], sessions: [] }
    const mcpServers = ((mcp as { servers?: readonly { name?: string; state?: string; toolCount?: number; lastError?: string }[] }).servers ?? [])
    const hubServer = mcpServers.find(row => row.name === 'jarvis-hub')
    let configured = false
    try { configured = await this.deps.hubConfigured() } catch { /* unknown */ }
    const hubUrl = config.hub.mcpUrl.trim() !== '' ? config.hub.mcpUrl.trim() : `${config.hub.url.replace(/\/+$/u, '')}/v1/worker-tools`
    return {
      enabled: config.enabled,
      pluginVersion: '0.1.0',
      port: this.deps.port() ?? null,
      preset: this.deps.pluginHealth.preset,
      orchestrator: coreStatus?.orchestrator ?? { sessionId: '', state: 'stopped' },
      queue: {
        queued: coreStatus?.queued ?? [],
        running: coreStatus?.running ?? [],
      },
      openAsks: coreStatus?.openAsks ?? [],
      lastError: coreStatus?.lastError?.message ?? null,
      routes: coreStatus?.routes ?? { orchestrator: config.orchestrator.route === 'default' ? 'default' : config.orchestrator.route, subagents: config.subagents.route },
      hub: {
        url: config.hub.url,
        mcpUrl: hubUrl,
        credentialRef: config.hub.credential,
        configured,
        state: hubServer?.state ?? 'connecting',
        ...hubServer?.toolCount === undefined ? {} : { toolCount: hubServer.toolCount },
        lastError: hubServer?.lastError ?? null,
      },
      mcp,
      memory: artifact.memory ?? null,
      skills: artifact.skills ?? [],
      tools: artifact.tools ?? [],
      toolManifestErrors: artifact.toolManifestErrors ?? [],
      skillsDir: this.deps.skillsDir,
      toolsDir: this.deps.toolsDir,
      ...this.deps.recentChanges === undefined ? {} : { recentChanges: this.deps.recentChanges() },
    }
  }
}
