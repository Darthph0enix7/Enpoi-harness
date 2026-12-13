/**
 * Capabilities Control Center — the global capabilities tab body
 * (`sidebar.right.pane.tab` key `enpoi-capabilities`, kind `capabilities`).
 *
 * Every row is derived from a live host source, so the drawer can only show a
 * capability the deployment actually has, and a new entry appears with no code
 * change:
 *
 * - MCP servers: `enpoi-orchestration.mcpServers` (id + serverName/url) with
 *   the host heartbeat in `enpoi-orchestration.mcpStatus`; enabled state is
 *   `capabilities.mcp[id] === true` — the same predicate the mount path uses
 *   (the fiber only spawns on an explicit true).
 * - Skills: the session-addressed `skills.list` catalog; enabled state is
 *   `capabilities.skills[name] !== false` — the same rule the pre-dispatch
 *   guard applies (only an explicit false shadows a skill).
 * - Subagents: the effective role registry (`enpoiRoles.list`) with each
 *   DELEGATABLE role's label, group, and registry ordering. A role marked
 *   `spawnable: false` (the Oracle) is tool-only: it has no spawn affordance
 *   here and appears once under Tool Flags through its own tool id.
 * - Councils: the council registry (`enpoiCouncil.list`) with each council's
 *   label, seats, and retired state.
 * - Tool flags: the stored `capabilities.tools` keys not covered by a role or
 *   council row, plus the supervision catalog entries (the Oracle reviewer,
 *   the background Keeper) listed unconditionally. The pre-dispatch guard and
 *   the tool-schema strip consume these flags directly, and there is no host
 *   registry that enumerates the core tool names, so stored keys are the live
 *   source for every other flag: a fresh home strips the stored capabilities
 *   section, and without the static supervision set the Oracle would have no
 *   row anywhere. {@link TOOL_FLAG_KEYS} supplies their copy; a registry row
 *   with the same id always wins over a flag row.
 *
 * Each row carries an enable/disable switch (`ui-primitives` `Switch`) that
 * writes `capabilities.<kind>.<id>` through the shared optimistic
 * {@link toggleCapability} writer: 0ms local flip, rollback on a rejected
 * write. Catalog authoring — add, remove, edit — stays on the Settings →
 * Dynamic page, linked from the header; the shared writers below stay exported
 * for that page (`McpPanel` / `SkillsPanel`). A mount failure reported by the
 * host lands in `mcpStatus[id].error` and renders per row.
 *
 * Skill catalog addressing: the tab's own `sessionId` is the first candidate;
 * when the host refuses to inspect it (legacy v0/v1 session logs), the newest
 * session ids follow, up to five, before the page reports an explicit
 * "skill catalog unavailable" error with a Retry instead of pretending the
 * catalog is empty. The catalog re-reads when the tab becomes visible.
 *
 * The module-level cache is the page's state channel (same discipline as the
 * persona/params stores): synchronous 0ms snapshot on mount, optimistic local
 * toggles with rollback, background persistence.
 */
import { useState, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { DisclosureRow, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { sameJsonValue } from '@deepseek-ai/dsh-client-store'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { BrandEnpoiKey, BrandT } from './locales.ts'
import { AGENT_MODELS_KIND } from './kinds.ts'
import {
  countPermissionRules,
  getPermissionsViewState,
  refreshFromServer as refreshPermissionsView,
  subscribePermissionsView,
  type PermissionsConfig,
} from './permissions-model.ts'
import { ensureSettingsFresh, getEnpoiNamespacePresence, isSettingsCacheFresh, readEnpoiNamespace, SETTINGS_MOUNT_STALE_MS } from './settings-refresh.ts'
import { KNOWN_CAPABILITIES, PROTECTED_CAPABILITIES } from './capability-catalog.ts'
import {
  effectiveValueOf, isOverridden, isSessionMounted, mountServerForSession, scopingModeOf, setCapabilityOverride,
  unmountServerForSession, type CapabilityOverrideRecord, type ScopingMode,
} from './capability-scoping.ts'
import type { FleetCouncil, FleetCouncilSeat } from './role-registry.ts'
import css from './CapabilitiesBody.module.css'

/** How many session ids the skill catalog tries before reporting unavailable. */
const MAX_SKILL_SESSION_CANDIDATES = 5

/** CSS-module reads are `string | undefined` under noUncheckedIndexedAccess; keys are static. */
function c(name: string): string {
  return css[name] ?? ''
}

/** Monochrome plug glyph shared by the guide capsule and the MCP section header. */
function iconPlug(size: number, strokeWidth = 1.3): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M5.5 1.5v3M10.5 1.5v3M3.5 7h9v1.5a4.5 4.5 0 0 1-9 0V7ZM8 13v1.5" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function iconSparkle(size = 12): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M8 1.5 9.3 6.7 14.5 8 9.3 9.3 8 14.5 6.7 9.3 1.5 8 6.7 6.7 8 1.5Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
    </svg>
  )
}

function iconCouncil(size = 12): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
      <circle cx="8" cy="3.75" r="2" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="3.5" cy="11.75" r="2" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="12.5" cy="11.75" r="2" stroke="currentColor" strokeWidth="1.2" />
      <path d="M6.6 5.4 4.9 9.9M9.4 5.4l1.7 4.5M5.5 11.75h5" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
    </svg>
  )
}

function iconTerminal(size = 12): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" stroke="currentColor" strokeWidth="1.3" />
      <path d="m4.75 6.5 2 1.75-2 1.75M8.75 10.25h2.75" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** Monochrome tab glyph for Capabilities (thin stroke, currentColor), also the guide capsule icon. */
export function CapabilitiesIcon({
  size = 16,
  className,
}: {
  size?: number | undefined
  active?: boolean | undefined
  className?: string | undefined
}) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" className={className}>
      <path d="M5.5 1.5v3M10.5 1.5v3M3.5 7h9v1.5a4.5 4.5 0 0 1-9 0V7ZM8 13v1.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export interface CapabilitiesState {
  tools: Record<string, boolean>
  skills: Record<string, boolean>
  mcp: Record<string, boolean>
}

/**
 * Cross-plugin door into the Settings panel (wired from `apply` through the
 * `settingsUi` service). A module-level slot keeps this pure-presentation
 * component free of ctx; the drawer links to Permissions and Dynamic with it.
 */
let openSettingsHandler: ((id: string) => void) | null = null

/** Install (or clear with `null`) the settings opener used by this drawer. */
export function setOpenSettingsHandler(handler: ((id: string) => void) | null): void {
  openSettingsHandler = handler
}

/** Open Settings on one registered section when the shell is present. */
function openSettings(section: string): void {
  openSettingsHandler?.(section)
}

/** Title-case one capability id for a row with no registry label. */
function titleCaseId(id: string): string {
  return id.split(/[-_]+/).filter(Boolean).map(word => (word.length <= 3 ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1))).join(' ')
}

/** Operator-facing label for one skill discovery source; unknown values pass through. */
function sourceLabel(source: string, t: BrandT): string {
  switch (source) {
    case 'session': return t('capsSourceSession')
    case 'bundled': return t('capsSourceBundled')
    case 'user-dsh':
    case 'user-agents': return t('capsSourceUser')
    case 'project-dsh':
    case 'project-agents': return t('capsSourceProject')
    case 'custom': return t('capsSourceCustom')
    case 'runtime': return t('capsSourceRuntime')
    default: return source
  }
}

/** Live skill rows discovered host-side via skills.list (OpenCode-parity dynamics). */
export interface DynamicSkillEntry {
  name: string
  description: string
  modelInvocable: boolean
  /** Whether the composer's `/name` can invoke it (absent on older hosts). */
  userInvocable?: boolean
  /** Discovery source bucket (`bundled`, `user-dsh`, `project-agents`, `custom`, …). */
  source?: string
}

/** One live tool from `enpoiCapabilities.registeredTools` (every registered tool). */
export interface DynamicToolEntry {
  name: string
}

/** One tool group from `toolGroups.list` (seat-filtered, including static rows). */
export interface DynamicToolGroupEntry {
  id: string
  label: string
  purpose: string
  mode: string
  enabled: boolean
  attached: boolean
}

/** Host-side MCP reachability heartbeat (enpoi-capabilities writes enpoi-orchestration.mcpStatus). */
export interface McpStatusEntry {
  state: 'online' | 'down'
  mounted: boolean
  checkedAt: number
  authError?: boolean
  /** Last mount failure reported by the host; cleared by a successful mount. */
  error?: string
}

/** Server catalog entries (enpoi-orchestration.mcpServers). */
export interface McpServerEntry {
  serverName?: string
  transport?: string
  url?: string
  apiKeyEnv?: string
  headers?: Record<string, string>
  /** `on-demand` servers are mounted per session; absent = always-on. */
  mode?: string
}

/** One effective role row (`enpoiRoles.list`) rendered by the Subagents section. */
export interface LiveRoleEntry {
  id: string
  label?: string
  group?: string
  /** Whether the generic `subagent` tool may spawn it; `false` = tool-only. */
  spawnable?: boolean
  /** Contributing plugin (`plugin:<source>`) when no operator entry overrides it. */
  source?: string
}

/**
 * Operator-facing dictionary keys for tool flags whose stored id is not
 * self-describing. Purely presentational: an unknown stored flag keeps the
 * generic copy, and a row the registries below already cover is never
 * duplicated. The supervision entries are also listed through
 * {@link SUPERVISION_TOOL_FLAG_IDS} even when no stored flag names them.
 */
const TOOL_FLAG_KEYS: Readonly<Record<string, { nameKey: BrandEnpoiKey; descriptionKey: BrandEnpoiKey; badgeKey?: BrandEnpoiKey }>> = {
  oracle_review: {
    nameKey: 'capsToolFlagOracleName',
    descriptionKey: 'capsToolFlagOracleDescription',
    badgeKey: 'capsToolFlagOracleBadge',
  },
  keeper: {
    nameKey: 'capsToolFlagKeeperName',
    descriptionKey: 'capsToolFlagKeeperDescription',
    badgeKey: 'capsToolFlagKeeperBadge',
  },
}

/**
 * Supervision tool-only capabilities the drawer lists unconditionally: the
 * Oracle reviewer and the background Keeper have no spawnable role row, and a
 * fresh home strips the stored `capabilities` section, so without this set
 * neither would have a row anywhere. The list is the union of the shipped
 * tool-flag copy and the supervision-kind entries of the settings catalog.
 */
const SUPERVISION_TOOL_FLAG_IDS: readonly string[] = [
  ...new Set([
    ...Object.keys(TOOL_FLAG_KEYS),
    ...KNOWN_CAPABILITIES.filter(cap => cap.kind === 'tool' && cap.category === 'supervision').map(cap => cap.id),
  ]),
]

/**
 * One council row (`enpoiCouncil.list`) rendered by the Councils section and
 * consumed by the Agent Models fleet grouping.
 */
export interface LiveCouncilEntry extends FleetCouncil {
  /** Seat count when the registry reports only a count (a `seats` array wins). */
  seatCount?: number
  /** Whether the council itself is enabled (a retired council stays listed). */
  enabled?: boolean
}

let globalCapsState: CapabilitiesState = { tools: {}, skills: {}, mcp: {} }
let globalSkills: DynamicSkillEntry[] = []
let globalSkillsError: string | null = null
let globalSkillsLoading = false
let globalTools: DynamicToolEntry[] = []
let globalToolsError: string | null = null
let globalToolGroups: DynamicToolGroupEntry[] = []
let globalToolGroupsError: string | null = null
let globalMcpStatus: Record<string, McpStatusEntry> = {}
let globalMcpServers: Record<string, McpServerEntry> = {}
let globalRoles: LiveRoleEntry[] = []
let globalRolesError: string | null = null
let globalCouncils: LiveCouncilEntry[] = []
let globalCouncilsError: string | null = null

let snapshotCache: {
  caps: CapabilitiesState
  skills: DynamicSkillEntry[]
  skillsError: string | null
  skillsLoading: boolean
  tools: DynamicToolEntry[]
  toolsError: string | null
  toolGroups: DynamicToolGroupEntry[]
  toolGroupsError: string | null
  mcpStatus: Record<string, McpStatusEntry>
  mcpServers: Record<string, McpServerEntry>
  roles: LiveRoleEntry[]
  rolesError: string | null
  councils: LiveCouncilEntry[]
  councilsError: string | null
} = {
  caps: globalCapsState,
  skills: globalSkills,
  skillsError: globalSkillsError,
  skillsLoading: globalSkillsLoading,
  tools: globalTools,
  toolsError: globalToolsError,
  toolGroups: globalToolGroups,
  toolGroupsError: globalToolGroupsError,
  mcpStatus: globalMcpStatus,
  mcpServers: globalMcpServers,
  roles: globalRoles,
  rolesError: globalRolesError,
  councils: globalCouncils,
  councilsError: globalCouncilsError,
}

const listeners = new Set<() => void>()

function subscribe(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

function notify(): void {
  snapshotCache = {
    caps: globalCapsState,
    skills: globalSkills,
    skillsError: globalSkillsError,
    skillsLoading: globalSkillsLoading,
    tools: globalTools,
    toolsError: globalToolsError,
    toolGroups: globalToolGroups,
    toolGroupsError: globalToolGroupsError,
    mcpStatus: globalMcpStatus,
    mcpServers: globalMcpServers,
    roles: globalRoles,
    rolesError: globalRolesError,
    councils: globalCouncils,
    councilsError: globalCouncilsError,
  }
  for (const fn of listeners) fn()
}

let rpcSeq = 0

/** Unique wire rpcId per request (the gateway echoes it; duplicates race). */
function nextRpcId(prefix: string): string {
  rpcSeq += 1
  return `${prefix}-${rpcSeq}`
}

/** The settings.describe view of one enpoi-orchestration namespace. */
interface OrchestrationNamespaceView {
  ns?: string
  /** Monotonic namespace revision; the fence for catalog writes. */
  revision?: number
  value?: {
    capabilities?: Partial<CapabilitiesState>
    mcpStatus?: Record<string, McpStatusEntry>
    mcpServers?: Record<string, McpServerEntry>
    permissions?: PermissionsConfig
  }
}

/** Doc 55 permission policy wire types live in permissions-model.ts. */

/**
 * Read the enpoi-orchestration namespace through the package's shared
 * coalesced read: concurrent callers (the other stores included) share one
 * settings.describe.
 * @returns the namespace view, or undefined on a failed or malformed answer.
 */
async function describeOrchestration(): Promise<OrchestrationNamespaceView | undefined> {
  return await readEnpoiNamespace() as unknown as OrchestrationNamespaceView | undefined
}

/** One skills.list attempt; success carries the catalog, failure the reason to show. */
async function fetchSkillCatalog(sessionId: string): Promise<
  { ok: true; skills: DynamicSkillEntry[] } | { ok: false; reason: string }
> {
  try {
    const res = await fetch('/api/skills.list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'skills.list',
        rpcId: nextRpcId('caps-skills'),
        payload: { args: { request: { sessionId, invocation: 'model' } } },
      }),
    })
    if (!res.ok) return { ok: false, reason: `gateway responded ${res.status}` }
    const json = await res.json() as {
      result?: {
        ok?: boolean
        value?: {
          skills?: Array<{
            name?: unknown
            description?: unknown
            modelInvocable?: unknown
            userInvocable?: unknown
            source?: unknown
          }>
        }
        error?: { message?: unknown }
      }
    }
    const result = json?.result
    if (result?.ok !== true) {
      const message = result?.error?.message
      return { ok: false, reason: typeof message === 'string' && message !== '' ? message : 'skill catalog request was rejected' }
    }
    const rows = result.value?.skills
    if (!Array.isArray(rows)) return { ok: false, reason: 'skill catalog response was malformed' }
    const skills: DynamicSkillEntry[] = []
    for (const row of rows) {
      if (typeof row.name !== 'string' || row.name === '') continue
      skills.push({
        name: row.name,
        description: typeof row.description === 'string' ? row.description : '',
        modelInvocable: row.modelInvocable === true,
        ...(typeof row.userInvocable === 'boolean' ? { userInvocable: row.userInvocable } : {}),
        ...(typeof row.source === 'string' && row.source !== '' ? { source: row.source } : {}),
      })
    }
    return { ok: true, skills }
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Read the skill catalog, trying the tab's session first and then the newest
 * session ids (newest first, up to {@link MAX_SKILL_SESSION_CANDIDATES}) until
 * one resolves. Failure publishes an explicit reason instead of an empty list.
 * @param sessionIds - candidate session ids, most relevant first.
 */
export async function refreshSkills(sessionIds: readonly string[]): Promise<void> {
  const candidates: string[] = []
  for (const id of sessionIds) {
    if (id === '' || candidates.includes(id)) continue
    candidates.push(id)
    if (candidates.length >= MAX_SKILL_SESSION_CANDIDATES) break
  }
  if (candidates.length === 0) {
    globalSkillsError = 'no session available to resolve the skill catalog'
    globalSkillsLoading = false
    notify()
    return
  }
  globalSkillsLoading = true
  globalSkillsError = null
  notify()
  let reason = 'skill catalog request failed'
  for (const sessionId of candidates) {
    const attempt = await fetchSkillCatalog(sessionId)
    if (attempt.ok) {
      globalSkills = attempt.skills
      globalSkillsError = null
      globalSkillsLoading = false
      notify()
      return
    }
    reason = attempt.reason
  }
  globalSkillsError = reason
  globalSkillsLoading = false
  notify()
}

/**
 * Read every tool the runtime currently registers (`enpoiCapabilities.
 * registeredTools`). This is the same registry the model's tool surface is
 * built from, so plugin-contributed and MCP tools appear without a client
 * code change. Failure publishes a reason instead of clearing the last list.
 */
export async function refreshTools(): Promise<void> {
  try {
    const res = await fetch('/api/enpoiCapabilities.registeredTools', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'enpoiCapabilities.registeredTools',
        rpcId: nextRpcId('caps-tools'),
        payload: { args: {} },
      }),
    })
    if (!res.ok) {
      globalToolsError = `gateway responded ${res.status}`
      notify()
      return
    }
    const json = await res.json() as { result?: { ok?: boolean; value?: { tools?: unknown }; error?: { message?: unknown } } }
    const result = json.result
    if (result?.ok !== true || !Array.isArray(result.value?.tools)) {
      const message = result?.error?.message
      globalToolsError = typeof message === 'string' && message !== '' ? message : 'tool registry unavailable'
      notify()
      return
    }
    const tools: DynamicToolEntry[] = []
    for (const raw of result.value.tools) {
      if (typeof raw !== 'string' || raw === '') continue
      tools.push({ name: raw })
    }
    globalTools = tools
    globalToolsError = null
    notify()
  } catch (err: unknown) {
    globalToolsError = err instanceof Error ? err.message : String(err)
    notify()
  }
}

/**
 * Read the session's seat-filtered tool groups (`toolGroups.list`): every
 * group the runtime can attach, including static rows and disabled ones, plus
 * the attached set that the model-facing `tool_groups` surface uses.
 * @param sessionId - live session whose seat selects the catalog; empty skips the read.
 */
export async function refreshToolGroups(sessionId: string): Promise<void> {
  if (sessionId === '') {
    globalToolGroups = []
    globalToolGroupsError = null
    notify()
    return
  }
  try {
    const res = await fetch('/api/toolGroups.list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'toolGroups.list',
        rpcId: nextRpcId('caps-tool-groups'),
        payload: { args: { request: { sessionId } } },
      }),
    })
    if (!res.ok) {
      globalToolGroupsError = `gateway responded ${res.status}`
      notify()
      return
    }
    const json = await res.json() as { result?: { ok?: boolean; value?: { groups?: unknown }; error?: { message?: unknown } } }
    const result = json.result
    if (result?.ok !== true || !Array.isArray(result.value?.groups)) {
      const message = result?.error?.message
      globalToolGroupsError = typeof message === 'string' && message !== '' ? message : 'tool-group registry unavailable'
      notify()
      return
    }
    const groups: DynamicToolGroupEntry[] = []
    for (const raw of result.value.groups) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
      const row = raw as Record<string, unknown>
      if (typeof row.id !== 'string' || row.id === '') continue
      groups.push({
        id: row.id,
        label: typeof row.label === 'string' && row.label !== '' ? row.label : row.id,
        purpose: typeof row.purpose === 'string' ? row.purpose : '',
        mode: typeof row.mode === 'string' ? row.mode : 'static',
        enabled: row.enabled !== false,
        attached: row.attached === true,
      })
    }
    globalToolGroups = groups
    globalToolGroupsError = null
    notify()
  } catch (err: unknown) {
    globalToolGroupsError = err instanceof Error ? err.message : String(err)
    notify()
  }
}

/**
 * Attach/detach one on-demand tool group on the live session, or enable/disable
 * a static group in settings. The returned `ok` is the write's accepted state;
 * the caller refreshes the group list so the toggle reflects the proven set.
 * @param sessionId - live session the group belongs to.
 * @param group - the group row being toggled.
 * @param next - desired enabled/attached state.
 * @returns whether the write was accepted.
 */
export async function toggleToolGroup(
  sessionId: string,
  group: DynamicToolGroupEntry,
  next: boolean,
): Promise<boolean> {
  if (sessionId === '') return false
  try {
    if (group.mode === 'on-demand') {
      const res = await fetch('/api/toolGroups.set', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          method: 'toolGroups.set',
          rpcId: nextRpcId('caps-tool-group-set'),
          payload: { args: { request: { sessionId, ...(next ? { attach: [group.id] } : { detach: [group.id] }) } } },
        }),
      })
      if (!res.ok) return false
      const json = await res.json() as { result?: { ok?: boolean } }
      if (json?.result?.ok !== true) return false
      await refreshToolGroups(sessionId)
      return true
    }
    const res = await fetch('/api/settings.mutate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'settings.mutate',
        rpcId: nextRpcId('caps-tool-group-toggle'),
        payload: { args: { ns: 'enpoi-orchestration', ops: [{ op: 'set', path: ['toolGroups', 'groups', group.id, 'enabled'], value: next }] } },
      }),
    })
    if (!res.ok) return false
    const json = await res.json() as { result?: { ok?: boolean } }
    if (json?.result?.ok !== true) return false
    await refreshToolGroups(sessionId)
    return true
  } catch {
    return false
  }
}

/** Re-read MCP heartbeat + server catalog from settings.describe (cheap, periodic while visible). */
export async function refreshMcpStatus(): Promise<void> {
  try {
    const orch = await describeOrchestration()
    let changed = false
    if (orch?.value?.mcpStatus !== undefined && typeof orch.value.mcpStatus === 'object') {
      // Notify only when the heartbeat actually moved; the 15 s poll otherwise
      // forces every capability subscriber to re-render on an idle page.
      if (!sameJsonValue(globalMcpStatus, orch.value.mcpStatus)) {
        globalMcpStatus = orch.value.mcpStatus
        changed = true
      }
    }
    if (orch?.value?.mcpServers !== undefined && typeof orch.value.mcpServers === 'object') {
      if (!sameJsonValue(globalMcpServers, orch.value.mcpServers)) {
        globalMcpServers = orch.value.mcpServers
        changed = true
      }
    }
    if (changed) notify()
  } catch {
    // keep last known status on transient failures
  }
}

/** Read the effective role registry (`enpoiRoles.list`). */
export async function refreshRoles(): Promise<void> {
  try {
    const res = await fetch('/api/enpoiRoles.list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'enpoiRoles.list',
        rpcId: nextRpcId('caps-roles'),
        payload: { args: {} },
      }),
    })
    if (!res.ok) {
      globalRolesError = `gateway responded ${res.status}`
      notify()
      return
    }
    const json = await res.json() as { result?: { ok?: boolean; value?: { roles?: unknown }; error?: { message?: unknown } } }
    const result = json?.result
    if (result?.ok !== true || !Array.isArray(result.value?.roles)) {
      const message = result?.error?.message
      globalRolesError = typeof message === 'string' && message !== '' ? message : 'role registry unavailable'
      notify()
      return
    }
    const roles: LiveRoleEntry[] = []
    for (const raw of result.value.roles) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
      const row = raw as Record<string, unknown>
      if (typeof row.id !== 'string' || row.id === '') continue
      roles.push({
        id: row.id,
        ...(typeof row.label === 'string' && row.label !== '' ? { label: row.label } : {}),
        ...(typeof row.group === 'string' && row.group !== '' ? { group: row.group } : {}),
        ...(typeof row.spawnable === 'boolean' ? { spawnable: row.spawnable } : {}),
        ...(typeof row.source === 'string' && row.source !== '' ? { source: row.source } : {}),
      })
    }
    globalRoles = roles
    globalRolesError = null
    notify()
  } catch (err: unknown) {
    globalRolesError = err instanceof Error ? err.message : String(err)
    notify()
  }
}

/** Parse one council seat out of the registry answer, dropping rows without an id. */
function parseCouncilSeat(raw: unknown): FleetCouncilSeat | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec.id !== 'string' || rec.id === '') return undefined
  const seat: FleetCouncilSeat = { id: rec.id }
  if (typeof rec.label === 'string' && rec.label !== '') seat.label = rec.label
  if (typeof rec.family === 'string' && rec.family !== '') seat.family = rec.family
  return seat
}

/** One in-flight council read; concurrent callers share it. */
let councilsInFlight: Promise<void> | undefined

/** A call that arrived during the in-flight read, so it gets a trailing read. */
let councilsQueued = false

/** When the last council read succeeded (0 = never); a mount inside the window reuses it. */
let councilsLoadedAt = 0

/**
 * Read the council registry (`enpoiCouncil.list`). Concurrent callers share one
 * request; a caller that arrives during a read gets a trailing read, so a
 * trigger is never swallowed.
 * @returns a promise settled when this call's read (or the trailing one) finishes.
 */
export function refreshCouncils(): Promise<void> {
  if (councilsInFlight !== undefined) {
    councilsQueued = true
    return councilsInFlight
  }
  const run = async (): Promise<void> => {
    do {
      councilsQueued = false
      await readCouncils()
    } while (councilsQueued)
    councilsInFlight = undefined
  }
  councilsInFlight = run()
  return councilsInFlight
}

/** One read of the council registry into the module snapshot. */
async function readCouncils(): Promise<void> {
  try {
    const res = await fetch('/api/enpoiCouncil.list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'enpoiCouncil.list',
        rpcId: nextRpcId('caps-councils'),
        payload: { args: {} },
      }),
    })
    if (!res.ok) {
      globalCouncilsError = `gateway responded ${res.status}`
      notify()
      return
    }
    const json = await res.json() as { result?: { ok?: boolean; value?: { councils?: unknown }; error?: { message?: unknown } } }
    const result = json.result
    if (result?.ok !== true || !Array.isArray(result.value?.councils)) {
      const message = result?.error?.message
      globalCouncilsError = typeof message === 'string' && message !== '' ? message : 'council registry unavailable'
      notify()
      return
    }
    const councils: LiveCouncilEntry[] = []
    for (const raw of result.value.councils) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
      const row = raw as Record<string, unknown>
      if (typeof row.id !== 'string' || row.id === '') continue
      const entry: LiveCouncilEntry = { id: row.id }
      if (typeof row.label === 'string' && row.label !== '') entry.label = row.label
      if (Array.isArray(row.seats)) {
        entry.seats = row.seats.map(parseCouncilSeat).filter((seat): seat is FleetCouncilSeat => seat !== undefined)
      } else if (typeof row.seatCount === 'number') {
        entry.seatCount = row.seatCount
      }
      if (Array.isArray(row.arbiters)) {
        entry.arbiters = row.arbiters.filter((id): id is string => typeof id === 'string' && id !== '')
      }
      if (typeof row.enabled === 'boolean') entry.enabled = row.enabled
      councils.push(entry)
    }
    globalCouncils = councils
    globalCouncilsError = null
    councilsLoadedAt = Date.now()
    notify()
  } catch (err: unknown) {
    globalCouncilsError = err instanceof Error ? err.message : String(err)
    notify()
  }
}

/**
 * View-mount path: a council read within `maxAgeMs` paints without a request;
 * an older or missing one starts the shared re-read.
 * @param maxAgeMs - the freshness window in milliseconds.
 */
export function ensureCouncilsFresh(maxAgeMs: number): void {
  if (councilsLoadedAt !== 0 && Date.now() - councilsLoadedAt < maxAgeMs) return
  void refreshCouncils()
}

/** Synchronous council-registry snapshot reader for the fleet grouping (stable between notifies). */
export function getCouncilRegistry(): readonly LiveCouncilEntry[] {
  return snapshotCache.councils
}

/**
 * Subscribe to council-registry changes (boot reads, pushes, reconnects).
 * @param listener - called after each council snapshot change.
 * @returns unsubscribe function.
 */
export function subscribeCouncilRegistry(listener: () => void): () => void {
  return subscribe(listener)
}

let capabilitiesPrimed = false

/**
 * Revision last applied to the capability snapshot. A read answering the same
 * revision carries the document this snapshot already holds, so it is skipped
 * without a notify.
 */
let appliedOrchestrationRevision: number | undefined

/** Prime the capability map + MCP state once when the first tab mounts. */
function applyOrchestration(orch: Awaited<ReturnType<typeof describeOrchestration>>): void {
  if (orch === undefined) return
  if (orch.revision !== undefined && orch.revision === appliedOrchestrationRevision) return
  appliedOrchestrationRevision = orch.revision
  const serverCaps = orch?.value?.capabilities
  if (serverCaps !== undefined) {
    const next: CapabilitiesState = { tools: {}, skills: {}, mcp: {} }
    if (serverCaps.tools !== undefined) Object.assign(next.tools, serverCaps.tools)
    if (serverCaps.skills !== undefined) Object.assign(next.skills, serverCaps.skills)
    if (serverCaps.mcp !== undefined) Object.assign(next.mcp, serverCaps.mcp)
    globalCapsState = next
    notify()
  }
  if (orch?.value?.mcpStatus !== undefined && typeof orch.value.mcpStatus === 'object') {
    globalMcpStatus = orch.value.mcpStatus
    notify()
  }
  if (orch?.value?.mcpServers !== undefined && typeof orch.value.mcpServers === 'object') {
    globalMcpServers = orch.value.mcpServers
    notify()
  }
}

/**
 * Re-read this namespace and repaint: the cross-client settings subscription
 * calls it when another client changes capabilities (skills, tools, MCPs).
 */
export async function refreshCapabilities(): Promise<void> {
  try {
    applyOrchestration(await describeOrchestration())
  } catch {
    // keep last known state on transient failures
  }
}

export async function primeCapabilities(): Promise<void> {
  if (capabilitiesPrimed) return
  capabilitiesPrimed = true
  try {
    applyOrchestration(await describeOrchestration())
  } catch {
    // keep last known state on transient failures
  }
}

/** Per-key toggle generations: a stale failure never rolls back a newer write. */
const toggleGenerations = new Map<string, number>()

/**
 * Restore one capability's previous value after a failed write. A newer toggle
 * for the same key (already optimistically applied) is left untouched, and a
 * key that did not exist before is removed without a dynamic delete.
 * @param kind - capability family.
 * @param id - capability id.
 * @param generation - the toggle generation that attempted the write.
 * @param had - whether the key existed before that attempt.
 * @param previousValue - the value before that attempt.
 */
function rollbackCapability(
  kind: 'tool' | 'skill' | 'mcp',
  id: string,
  generation: number,
  had: boolean,
  previousValue: boolean | undefined,
): void {
  if (toggleGenerations.get(`${kind}:${id}`) !== generation) return
  const next: CapabilitiesState = {
    tools: { ...globalCapsState.tools },
    skills: { ...globalCapsState.skills },
    mcp: { ...globalCapsState.mcp },
  }
  const family = kind === 'tool' ? next.tools : kind === 'skill' ? next.skills : next.mcp
  const repaired: Record<string, boolean> = {}
  for (const [key, value] of Object.entries(family)) {
    if (key !== id) repaired[key] = value
  }
  if (had) repaired[id] = previousValue === true
  if (kind === 'tool') next.tools = repaired
  else if (kind === 'skill') next.skills = repaired
  else next.mcp = repaired
  globalCapsState = next
  notify()
}

export async function toggleCapability(kind: 'tool' | 'skill' | 'mcp', id: string, enabled: boolean): Promise<boolean> {
  if (PROTECTED_CAPABILITIES.has(id) && !enabled) return false

  const generation = (toggleGenerations.get(`${kind}:${id}`) ?? 0) + 1
  toggleGenerations.set(`${kind}:${id}`, generation)
  const source = kind === 'tool' ? globalCapsState.tools : kind === 'skill' ? globalCapsState.skills : globalCapsState.mcp
  const had = Object.hasOwn(source, id)
  const previousValue = source[id]
  const next: CapabilitiesState = {
    tools: { ...globalCapsState.tools },
    skills: { ...globalCapsState.skills },
    mcp: { ...globalCapsState.mcp },
  }

  if (kind === 'tool') next.tools[id] = enabled
  if (kind === 'skill') next.skills[id] = enabled
  if (kind === 'mcp') next.mcp[id] = enabled

  globalCapsState = next
  notify()
  const failed = (): false => {
    rollbackCapability(kind, id, generation, had, previousValue)
    return false
  }

  try {
    const res = await fetch('/api/settings.mutate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'settings.mutate',
        rpcId: nextRpcId('caps-toggle'),
        payload: {
          args: {
            ns: 'enpoi-orchestration',
            ops: [{ op: 'set', path: ['capabilities', kind === 'tool' ? 'tools' : kind === 'skill' ? 'skills' : 'mcp', id], value: enabled }],
          },
        },
      }),
    })
    if (!res.ok) return failed()
    // The gateway answers HTTP 200 for business failures too; only an explicit
    // `ok: true` result counts as persisted.
    const json = await res.json() as { result?: { ok?: boolean } }
    if (json?.result?.ok !== true) return failed()
    return true
  } catch {
    return failed()
  }
}

/**
 * Drop one stored capability flag that no longer names a live tool (a stale
 * `capabilities.tools.<id>` key). Optimistic 0ms removal with rollback.
 * @param id - stored tool flag key to remove.
 * @returns whether the write persisted.
 */
export async function removeToolFlag(id: string): Promise<boolean> {
  const previous = globalCapsState
  const next: CapabilitiesState = {
    tools: Object.fromEntries(Object.entries(previous.tools).filter(([key]) => key !== id)),
    skills: { ...previous.skills },
    mcp: { ...previous.mcp },
  }
  globalCapsState = next
  notify()
  try {
    const res = await fetch('/api/settings.mutate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'settings.mutate',
        rpcId: nextRpcId('caps-stale-remove'),
        payload: { args: { ns: 'enpoi-orchestration', ops: [{ op: 'unset', path: ['capabilities', 'tools', id] }] } },
      }),
    })
    if (!res.ok) {
      globalCapsState = previous
      notify()
      return false
    }
    const json = await res.json() as { result?: { ok?: boolean } }
    if (json?.result?.ok !== true) {
      globalCapsState = previous
      notify()
      return false
    }
    return true
  } catch {
    globalCapsState = previous
    notify()
    return false
  }
}

export type CapabilitiesBodyProps = PropsRuntime<'sidebar.right.pane.tab'> & PropsLocale<'brandEnpoi'>

/** Outcome of one MCP catalog write: persisted, or the reason to show the operator. */
export type McpWriteResult = { ok: true } | { ok: false; reason: string }

/** One path op inside the enpoi-orchestration namespace. */
interface McpSettingsOp {
  op: 'set' | 'unset'
  path: string[]
  value?: unknown
}

/** How many times a fenced catalog write re-reads and retries on conflict. */
const MAX_MCP_WRITE_RETRIES = 3

/** Whether a string is an http(s) URL the mount machinery can dial. */
function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/** Post one catalog write fenced by the revision read from describe. */
async function postMcpMutation(ops: McpSettingsOp[], expectedRevision: number | undefined): Promise<{ ok: boolean; conflict: boolean }> {
  const args: Record<string, unknown> = { ns: 'enpoi-orchestration', ops }
  if (expectedRevision !== undefined) args.expectedRevision = expectedRevision
  try {
    const res = await fetch('/api/settings.mutate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'settings.mutate',
        rpcId: nextRpcId('caps-mcp-write'),
        payload: { args },
      }),
    })
    if (!res.ok) return { ok: false, conflict: false }
    const json = await res.json() as { result?: { ok?: boolean; error?: { code?: string } } }
    if (json?.result?.ok === true) return { ok: true, conflict: false }
    return { ok: false, conflict: json?.result?.error?.code === 'settings/conflict' }
  } catch {
    // Transport failure: not a revision conflict, so the caller stops retrying.
    return { ok: false, conflict: false }
  }
}

/** One add-server form submission. */
export interface McpServerInput {
  serverName: string
  url: string
  apiKeyEnv?: string
  headers?: Record<string, string>
}

/**
 * Add one MCP server at `enpoi-orchestration.mcpServers.<id>`. Validation
 * rejects an empty id, a non-http(s) url, and an id already in the live
 * catalog. The row is published optimistically at 0ms and rolls back when the
 * write does not persist; the write is fenced by the namespace revision read
 * from describe, and a `settings/conflict` re-reads and retries
 * {@link MAX_MCP_WRITE_RETRIES} times.
 * @param input - the form's values.
 * @returns whether the entry persisted, or the reason it did not.
 */
export async function addMcpServer(input: McpServerInput): Promise<McpWriteResult> {
  const id = input.serverName.trim()
  if (id === '') return { ok: false, reason: 'server id is required' }
  const url = input.url.trim()
  if (!isHttpUrl(url)) return { ok: false, reason: 'url must be an http(s) address' }
  if (globalMcpServers[id] !== undefined) return { ok: false, reason: `server id "${id}" already exists` }
  const entry: McpServerEntry = {
    serverName: id,
    transport: 'streamable-http',
    url,
    ...(input.apiKeyEnv !== undefined && input.apiKeyEnv.trim() !== '' ? { apiKeyEnv: input.apiKeyEnv.trim() } : {}),
    ...(input.headers !== undefined && Object.keys(input.headers).length > 0 ? { headers: { ...input.headers } } : {}),
  }
  const previous = globalMcpServers
  globalMcpServers = { ...globalMcpServers, [id]: entry }
  notify()
  for (let attempt = 0; attempt <= MAX_MCP_WRITE_RETRIES; attempt++) {
    const view = await describeOrchestration()
    if (view === undefined) {
      globalMcpServers = previous
      notify()
      return { ok: false, reason: 'settings service is unavailable' }
    }
    if (view.value?.mcpServers?.[id] !== undefined) {
      // Another client added the id first: keep the server's catalog, drop ours.
      globalMcpServers = view.value.mcpServers
      notify()
      return { ok: false, reason: `server id "${id}" already exists` }
    }
    const outcome = await postMcpMutation([{ op: 'set', path: ['mcpServers', id], value: entry }], view.revision)
    if (outcome.ok) return { ok: true }
    if (!outcome.conflict) {
      globalMcpServers = previous
      notify()
      return { ok: false, reason: 'settings write was rejected' }
    }
  }
  globalMcpServers = previous
  notify()
  return { ok: false, reason: 'settings write conflicted repeatedly' }
}

/**
 * Remove one MCP server from the catalog (`unset` of its
 * `enpoi-orchestration.mcpServers.<id>` key), fenced by the namespace revision
 * read from describe with the same conflict retry as {@link addMcpServer}.
 * The row disappears optimistically and returns when the write does not persist.
 * A cache miss — the id has no stored record in the local catalog view — is
 * reported instead of answering ok, so a caller never treats a no-op as a
 * removal.
 * @param id - catalog key to remove.
 * @returns whether the removal persisted, or the reason it did not.
 */
export async function removeMcpServer(id: string): Promise<McpWriteResult> {
  const previous = globalMcpServers
  if (previous[id] === undefined) return { ok: false, reason: `no stored mcpServers.${id} record to remove` }
  const next = Object.fromEntries(
    Object.entries(previous).filter(([key]) => key !== id),
  ) as typeof previous
  globalMcpServers = next
  notify()
  for (let attempt = 0; attempt <= MAX_MCP_WRITE_RETRIES; attempt++) {
    const view = await describeOrchestration()
    if (view === undefined) {
      globalMcpServers = previous
      notify()
      return { ok: false, reason: 'settings service is unavailable' }
    }
    const outcome = await postMcpMutation([{ op: 'unset', path: ['mcpServers', id] }], view.revision)
    if (outcome.ok) return { ok: true }
    if (!outcome.conflict) {
      globalMcpServers = previous
      notify()
      return { ok: false, reason: 'settings write was rejected' }
    }
  }
  globalMcpServers = previous
  notify()
  return { ok: false, reason: 'settings write conflicted repeatedly' }
}

/**
 * Doc 55 permissions Tier-1 strip: a read-only counts row over the live
 * policy (global + per-agent tool rules, standing grants). Full editing
 * lives in the Settings page's Permissions section; no cross-surface
 * settings-open action is exposed to tab components, so no link is offered.
 */
function PermissionsSection({ t }: { t: BrandT }) {
  const [counts, setCounts] = useState<{ rules: number; grants: number } | null>(null)
  const [failed, setFailed] = useState(false)

  // Counts come from the permissions store, not a private fetch: the strip
  // paints the shared 0ms cache, follows every pushed refresh, and a mount
  // that finds the cache cold or stale re-reads through the same coalescing.
  useEffect(() => {
    const paint = (): void => {
      const state = getPermissionsViewState()
      if (state.view === undefined) {
        setFailed(true)
        return
      }
      setFailed(false)
      setCounts(countPermissionRules(state.view.value?.permissions))
    }
    paint()
    if (getPermissionsViewState().view === undefined || !isSettingsCacheFresh(SETTINGS_MOUNT_STALE_MS)) {
      void refreshPermissionsView().then(paint)
    }
    return subscribePermissionsView(paint)
  }, [])

  return (
    <section className={c('group')} key="permissions">
      <div className={c('groupHead')}>
        <div className={c('groupHeadLeft')}>
          <span className={c('groupIcon')}>{iconTerminal()}</span>
          <span className={c('groupTitle')}>{t('capsGroupPermissions')}</span>
        </div>
        {counts !== null && (
          <span className={c('countBadge')}>
            {counts.rules} {counts.rules === 1 ? t('capsRuleOne') : t('capsRuleMany')} · {counts.grants} {counts.grants === 1 ? t('capsGrantOne') : t('capsGrantMany')}
          </span>
        )}
      </div>
      {counts === null ? (
        <div className={c('empty')}>
          {failed
            ? getEnpoiNamespacePresence() === 'missing'
              ? t('capsPermUnavailableProfile')
              : t('capsPermUnavailable')
            : t('capsLoadingPolicy')}
        </div>
      ) : (
        <div className={c('permHint')}>
          {t('capsPermHint', { policy: 'ask' })}
          {' '}
          <button type="button" className={c('footLink')} onClick={() => { openSettings('permissions') }}>
            {t('capsEditRules')}
          </button>
        </div>
      )}
    </section>
  )
}

/** One drawer row: a live capability with the kind whose state key it writes. */
interface LiveRow {
  id: string
  name: string
  description: string
  kind: 'tool' | 'skill' | 'mcp'
  /** Small trailing tag: registry group, 'retired', 'user-only', … */
  badge?: string
  /** Discovery source bucket (skills only). */
  source?: string
  /** Localized discovery-source chip rendered beside a skill row. */
  sourceTag?: string
  /** A stored flag that no longer names a live tool: dimmed with a remove action. */
  stale?: boolean
}

/** Whether one row reads as enabled under the same rule the enforcement applies. */
function rowEnabled(row: LiveRow, caps: CapabilitiesState): boolean {
  if (row.kind === 'mcp') return caps.mcp[row.id] === true
  if (row.kind === 'skill') return caps.skills[row.id] !== false
  return caps.tools[row.id] !== false
}

export function CapabilitiesBody({ sessionId, useSessions, useTabInfo, t }: CapabilitiesBodyProps) {
  const { tab } = useTabInfo()
  const view = useSyncExternalStore(subscribe, () => snapshotCache)
  const caps = view.caps
  const visible = tab.visible
  const sessionIds = useSessions(state => state.ids)
  const [pending, setPending] = useState<Record<string, boolean>>({})
  const [writeError, setWriteError] = useState<string | null>(null)
  const [groupPending, setGroupPending] = useState<Record<string, boolean>>({})
  const [groupError, setGroupError] = useState<string | null>(null)
  const [helpOpen, setHelpOpen] = useState(false)
  // Scoping: the blank/new-session page (or no bound session) edits DEFAULTS;
  // a live session edits SESSION OVERRIDES. MCP mounts are session overrides.
  const sessionBlank = useSessions(state => sessionId === undefined ? undefined : state.byId[sessionId]?.blank)
  const mode: ScopingMode = scopingModeOf(sessionId, sessionBlank)
  const overrides = useSessions(state => sessionId === undefined
    ? undefined
    : state.byId[sessionId]?.projectionValues?.capabilityOverrides as CapabilityOverrideRecord | undefined)
  const mountedServers = useSessions(state => sessionId === undefined
    ? undefined
    : (state.byId[sessionId]?.projectionValues?.mcpMounts as { mounted?: readonly string[] } | undefined)?.mounted)
  // Optimistic layer: an RPC-appended session event reaches the client's
  // projection store on the next session frame, so a successful write is
  // mirrored locally until the durable projection catches up (cleared on the
  // next projection change; a failed write never sets it).
  const [optimisticOverrides, setOptimisticOverrides] = useState<CapabilityOverrideRecord | null>(null)
  const [optimisticMounted, setOptimisticMounted] = useState<readonly string[] | null>(null)
  useEffect(() => { setOptimisticOverrides(null) }, [overrides])
  useEffect(() => { setOptimisticMounted(null) }, [mountedServers])
  const effectiveOverrides = optimisticOverrides ?? overrides
  const effectiveMounted = optimisticMounted ?? mountedServers

  // Candidate chain: the tab's own session first, then the newest sessions the
  // list carries. Bounded so an old session never costs a long retry walk.
  const candidates = useMemo(() => {
    const list: string[] = []
    if (typeof sessionId === 'string' && sessionId !== '') list.push(sessionId)
    for (const id of sessionIds) {
      if (list.length >= MAX_SKILL_SESSION_CANDIDATES) break
      const value = String(id)
      if (!list.includes(value)) list.push(value)
    }
    return list
  }, [sessionId, sessionIds])

  // Prime the persisted capability map on the first mount; a tab reopened
  // later re-reads only when the shared cache aged past the mount window.
  useEffect(() => {
    if (capabilitiesPrimed) ensureSettingsFresh(SETTINGS_MOUNT_STALE_MS)
    else void primeCapabilities()
  }, [])
  // Every live source refreshes when the tab becomes visible and when its
  // address chain changes, so a settings write or a new skill/server shows up
  // without a reload.
  useEffect(() => {
    if (!visible) return
    if (candidates.length > 0) void refreshSkills(candidates)
    void refreshTools()
    void refreshToolGroups(candidates[0] ?? '')
    void refreshRoles()
    void refreshCouncils()
    // A tab that becomes visible may have missed a pushed
    // `settings/document-updated` (hidden/unmounted while another client
    // wrote), and the mount freshness gate then paints a stale cache. Re-read
    // the capability maps whenever this page is revealed.
    void refreshCapabilities()
  }, [visible, candidates])
  // MCP heartbeat + server catalog re-poll every 15s while the tab is visible.
  useEffect(() => {
    if (!visible) return
    void refreshMcpStatus()
    const iv = window.setInterval(() => { void refreshMcpStatus() }, 15_000)
    return () => { window.clearInterval(iv) }
  }, [visible])

  // Live rows, in each registry's own order. No entry is listed that the host
  // does not report, and a new entry needs no code change.
  const [skillFilter, setSkillFilter] = useState<string>('all')
  const [openDesc, setOpenDesc] = useState<Record<string, boolean>>({})
  const [openMcp, setOpenMcp] = useState<Record<string, boolean>>({})

  const mcpRows: LiveRow[] = Object.entries(view.mcpServers).map(([id, def]) => {
    const friendly = def.serverName !== undefined && def.serverName !== ''
      ? def.serverName.charAt(0).toUpperCase() + def.serverName.slice(1)
      : titleCaseId(id.replace(/-mcp$/, ''))
    let desc = def.transport !== undefined && def.transport !== ''
      ? def.transport
      : 'MCP server'
    if (def.url !== undefined) {
      try { desc = new URL(def.url).host } catch { /* keep transport label */ }
    }
    return { id, name: `${friendly} MCP`, description: desc, kind: 'mcp' as const }
  })
  // One continuous skill list: the discovery source is a small per-row chip, not
  // a separate block. An unknown source is shown verbatim, never hidden.
  const skillRows: LiveRow[] = view.skills.map(s => ({
    id: s.name,
    name: titleCaseId(s.name),
    description: s.description,
    kind: 'skill' as const,
    ...(s.userInvocable === false ? { badge: t('capsModelOnly') } : {}),
    ...(s.source !== undefined ? { source: s.source, sourceTag: sourceLabel(s.source, t) } : {}),
  }))
  // Source chips (filter row) are only useful when a skill set spans more than
  // one discovery source.
  const skillSourceCounts = new Map<string, { label: string; count: number }>()
  for (const row of skillRows) {
    const key = row.source ?? 'session'
    const label = row.sourceTag ?? sourceLabel(key, t)
    const entry = skillSourceCounts.get(key)
    if (entry === undefined) skillSourceCounts.set(key, { label, count: 1 })
    else entry.count += 1
  }
  const filteredSkillRows = skillFilter === 'all'
    ? skillRows
    : skillRows.filter(row => (row.source ?? 'session') === skillFilter)
  // Delegatable roles only: a tool-only role (the Oracle) has no spawn
  // affordance here — its switch lives on its always-listed supervision tool
  // flag below, under the tool's own enforcement key. Dynamic by data.
  const roleRows: LiveRow[] = view.roles
    .filter(r => r.spawnable !== false)
    .map(r => ({
      id: r.id,
      name: r.label ?? titleCaseId(r.id),
      description: t('capsDescDelegatedRole'),
      kind: 'tool' as const,
      ...(r.group !== undefined ? { badge: r.group } : {}),
      ...(r.source !== undefined ? { sourceTag: t('capsRoleFromPlugin', { source: r.source.replace(/^plugin:/, '') }) } : {}),
    }))
  const councilRows: LiveRow[] = view.councils.map((council) => {
    const seatCount = council.seats?.length ?? council.seatCount
    return {
      id: council.id,
      name: council.label ?? titleCaseId(council.id),
      description: seatCount !== undefined ? t('capsCouncilSeatCount', { count: seatCount }) : t('capsDebateCouncil'),
      kind: 'tool' as const,
      badge: council.enabled === false ? 'retired' : 'council',
    }
  })
  // Every tool the runtime registers (native, plugin) plus stored core flags and
  // the supervision seeds. A stored flag that no longer names a live tool is a
  // stale flag (dimmed, removable) rather than a live capability row.
  const registryIds = new Set([...roleRows, ...councilRows].map(row => row.id))
  const registeredToolNames = new Set(view.tools.map(tool => tool.name))
  const coreFlagIds = new Set<string>()
  for (const id of Object.keys(caps.tools)) if (!id.startsWith('mcp__')) coreFlagIds.add(id)
  for (const name of registeredToolNames) if (!name.startsWith('mcp__')) coreFlagIds.add(name)
  for (const id of SUPERVISION_TOOL_FLAG_IDS) coreFlagIds.add(id)
  // A core stored flag stays a live guard row (the D54 contract): only MCP
  // `mcp__*` flags whose tool disappeared are treated as stale.
  const coreToolRows: LiveRow[] = [...coreFlagIds]
    .filter(id => !registryIds.has(id))
    .map((id) => {
      const keys = TOOL_FLAG_KEYS[id]
      return {
        id,
        name: keys !== undefined ? t(keys.nameKey) : titleCaseId(id.replace(/^mcp__/, '')),
        description: keys !== undefined ? t(keys.descriptionKey) : t('capsToolFlagDescription'),
        kind: 'tool' as const,
        ...(keys?.badgeKey !== undefined ? { badge: t(keys.badgeKey) } : {}),
      }
    })
  const groupRows: LiveRow[] = view.toolGroups.map(group => ({
    id: group.id,
    name: group.label,
    description: group.purpose,
    kind: 'tool' as const,
    badge: group.mode === 'on-demand' ? (group.attached ? 'attached' : 'on-demand') : 'static',
  }))

  // MCP is one section: each configured server is a row with its switch,
  // expandable to the tools it exposes. Stored `mcp__*` flags with no live tool
  // stay visible under their server as dimmed stale rows with a remove action,
  // never as a live capability.
  const registeredMcpNames = [...registeredToolNames].filter(name => name.startsWith('mcp__'))
  const storedMcpIds = Object.keys(caps.tools).filter(id => id.startsWith('mcp__'))
  const liveMcpToolRow = (name: string): LiveRow => ({
    id: name,
    name: titleCaseId(name.replace(/^mcp__/, '')),
    description: '',
    kind: 'tool' as const,
  })
  interface McpSection {
    key: string
    server?: LiveRow
    name: string
    description: string
    tools: LiveRow[]
    stale: string[]
  }
  const usedToolNames = new Set<string>()
  const usedStaleIds = new Set<string>()
  const mcpSections: McpSection[] = []
  for (const row of mcpRows) {
    const def = view.mcpServers[row.id]
    const ids = [def?.serverName, row.id].filter((value): value is string => typeof value === 'string' && value !== '')
    const prefixes = ids.map(value => `mcp__${value}__`)
    const matches = (name: string): boolean => prefixes.some(prefix => name.startsWith(prefix))
    const tools = registeredMcpNames.filter(name => !usedToolNames.has(name) && matches(name))
    const stale = storedMcpIds.filter(id => !usedStaleIds.has(id) && !registeredToolNames.has(id) && matches(id))
    for (const name of tools) usedToolNames.add(name)
    for (const id of stale) usedStaleIds.add(id)
    mcpSections.push({
      key: row.id, server: row, name: row.name, description: row.description,
      tools: tools.map(liveMcpToolRow), stale,
    })
  }
  // Tools/flags whose server is no longer configured still need a home; group
  // them under one explicit "Unassigned" disclosure.
  const leftoverTools = registeredMcpNames.filter(name => !usedToolNames.has(name))
  const leftoverStale = storedMcpIds.filter(id => !usedStaleIds.has(id) && !registeredToolNames.has(id))
  if (leftoverTools.length > 0 || leftoverStale.length > 0) {
    mcpSections.push({
      key: '__unassigned_mcp__', name: t('capsMcpUnassigned'), description: '',
      tools: leftoverTools.map(liveMcpToolRow), stale: leftoverStale,
    })
  }

  /** The override family behind one row kind. */
  const familyOf = (kind: LiveRow['kind']): 'skills' | 'tools' | 'mcp' =>
    kind === 'skill' ? 'skills' : kind === 'tool' ? 'tools' : 'mcp'

  /** Whether one row's MCP server is on-demand (mounts decide its state). */
  const rowOnDemand = (row: LiveRow): boolean => row.kind === 'mcp' && view.mcpServers[row.id]?.mode === 'on-demand'

  /** The effective enabled state for one row (defaults ⊕ overrides ⊕ mounts). */
  const rowEffective = (row: LiveRow): boolean => {
    const family = familyOf(row.kind)
    const defaults = family === 'mcp' ? caps.mcp[row.id] : family === 'skills' ? caps.skills[row.id] : caps.tools[row.id]
    return effectiveValueOf(family, row.id, defaults, effectiveOverrides, effectiveMounted, rowOnDemand(row))
  }

  /** Whether one row is overridden in this session (marker + reset). */
  const rowOverridden = (row: LiveRow): boolean =>
    mode === 'session' && isOverridden(familyOf(row.kind), row.id, effectiveOverrides, effectiveMounted, rowOnDemand(row))

  /**
   * Whether the session's own layer is what turns one row ON — a durable mount
   * or a `true` override.
   */
  const rowSessionMounted = (row: LiveRow): boolean =>
    mode === 'session' && isSessionMounted(familyOf(row.kind), row.id, effectiveOverrides, effectiveMounted, rowOnDemand(row))

  const onToggle = (kind: LiveRow['kind'], id: string, next: boolean): void => {
    setWriteError(null)
    const key = `${kind}:${id}`
    setPending(current => ({ ...current, [key]: true }))
    const done = (accepted: boolean, reason?: string): void => {
      setPending(current => ({ ...current, [key]: false }))
      if (!accepted) setWriteError(reason ?? `Could not persist ${id} — the toggle was rolled back.`)
    }
    if (mode === 'session' && sessionId !== undefined) {
      // Session override: an on-demand MCP server toggles its MOUNT; every
      // other row writes the durable override record.
      if (kind === 'mcp' && rowOnDemand({ id, name: id, description: '', kind })) {
        void (next ? mountServerForSession(sessionId, id) : unmountServerForSession(sessionId, id))
          .then((outcome) => {
            if (outcome.ok) {
              const current = effectiveMounted ?? []
              setOptimisticMounted(next ? [...new Set([...current, id])] : current.filter(server => server !== id))
            }
            done(outcome.ok, outcome.reason === '' ? undefined : `Could not ${next ? 'mount' : 'unmount'} ${id}: ${outcome.reason}`)
          })
        return
      }
      void setCapabilityOverride(sessionId, familyOf(kind), id, next)
        .then((outcome) => {
          if (outcome.ok) {
            const family = familyOf(kind)
            const base = effectiveOverrides ?? { skills: {}, tools: {}, mcp: {} }
            setOptimisticOverrides({ ...base, [family]: { ...base[family], [id]: next } })
          }
          done(outcome.ok, outcome.reason === '' ? undefined : `Could not override ${id}: ${outcome.reason}`)
        })
      return
    }
    void toggleCapability(kind, id, next).then((accepted) => { done(accepted) })
  }

  /** Reset one row to the profile default (session mode only). */
  const onReset = (kind: LiveRow['kind'], id: string): void => {
    if (sessionId === undefined) return
    setWriteError(null)
    const key = `${kind}:${id}`
    setPending(current => ({ ...current, [key]: true }))
    const done = (accepted: boolean, reason?: string): void => {
      setPending(current => ({ ...current, [key]: false }))
      if (!accepted) setWriteError(reason ?? `Could not reset ${id}.`)
    }
    if (kind === 'mcp' && rowOnDemand({ id, name: id, description: '', kind })) {
      void unmountServerForSession(sessionId, id)
        .then((outcome) => {
          if (outcome.ok) setOptimisticMounted((effectiveMounted ?? []).filter(server => server !== id))
          done(outcome.ok, outcome.reason === '' ? undefined : `Could not unmount ${id}: ${outcome.reason}`)
        })
      return
    }
    void setCapabilityOverride(sessionId, familyOf(kind), id, null)
      .then((outcome) => {
        if (outcome.ok) {
          const family = familyOf(kind)
          const base = effectiveOverrides ?? { skills: {}, tools: {}, mcp: {} }
          const next = Object.fromEntries(Object.entries(base[family]).filter(([key]) => key !== id))
          setOptimisticOverrides({ ...base, [family]: next })
        }
        done(outcome.ok, outcome.reason === '' ? undefined : `Could not reset ${id}: ${outcome.reason}`)
      })
  }

  /** Remove one stale stored tool flag (a key with no live tool behind it). */
  const onRemoveStale = (id: string): void => {
    setWriteError(null)
    const key = `tool:${id}`
    setPending(current => ({ ...current, [key]: true }))
    void removeToolFlag(id).then((accepted) => {
      setPending(current => ({ ...current, [key]: false }))
      if (!accepted) setWriteError(`Could not remove stale flag ${id}.`)
    })
  }

  /** The live session tool-group write address: the bound session, else the first candidate. */
  const groupSessionId = typeof sessionId === 'string' && sessionId !== '' ? sessionId : (candidates[0] ?? '')

  /** Toggle one tool group; on-demand groups attach/detach, static groups flip their setting. */
  const onToolGroupToggle = (group: DynamicToolGroupEntry, next: boolean): void => {
    setGroupError(null)
    setGroupPending(current => ({ ...current, [group.id]: true }))
    void toggleToolGroup(groupSessionId, group, next).then((accepted) => {
      setGroupPending(current => ({ ...current, [group.id]: false }))
      if (!accepted) setGroupError(`Could not ${next ? 'enable' : 'disable'} tool group ${group.label}.`)
    })
  }

  const toggleDesc = (key: string): void => {
    setOpenDesc(current => ({ ...current, [key]: !current[key] }))
  }

  const errorBanner = view.skillsError !== null
    ? (
      <div className={c('skillError')}>
        <span className={c('errorLine')} title={view.skillsError}>
          {t('capsSkillUnavailable', { reason: view.skillsError })}
        </span>
        <button type="button" className={c('retryBtn')} onClick={() => { void refreshSkills(candidates) }}>
          {t('commonRetry')}
        </button>
      </div>
    )
    : undefined

  const registryError = (reason: string | null, retry: () => void) => reason !== null
    ? (
      <div className={c('skillError')}>
        <span className={c('errorLine')} title={reason}>{reason}</span>
        <button type="button" className={c('retryBtn')} onClick={retry}>{t('commonRetry')}</button>
      </div>
    )
    : undefined

  // Connection heartbeat for one MCP server row.
  const mcpDot = (id: string): { color: string; glow: string; title: string } => {
    const st = view.mcpStatus[id]
    const enabled = caps.mcp[id] === true
    let color = enabled ? '#34d399' : '#64748b'
    let glow = enabled ? '0 0 5px rgba(52, 211, 153, 0.6)' : 'none'
    let title = ''
    if (st !== undefined) {
      const fresh = Date.now() - st.checkedAt <= 45_000
      if (!fresh) {
        color = '#475569'; glow = 'none'; title = t('capsConnChecking')
      } else if (st.error !== undefined) {
        color = '#e5716f'; glow = '0 0 4px rgba(229, 113, 111, 0.35)'
        title = t('capsConnMountFailed', { reason: st.error })
      } else if (st.state === 'down') {
        color = '#e5716f'; glow = '0 0 4px rgba(229, 113, 111, 0.35)'; title = t('capsConnDown')
      } else if (st.mounted) {
        color = '#34d399'; glow = '0 0 5px rgba(52, 211, 153, 0.6)'; title = t('capsConnMounted')
      } else {
        color = '#67dce7'; glow = '0 0 5px rgba(103, 220, 231, 0.45)'
        title = st.authError === true ? t('capsConnAuthRejected') : t('capsConnOff')
      }
    }
    return { color, glow, title }
  }

  /** One live capability row: name, source/badge tags, one-line description, switch. */
  const renderRow = (row: LiveRow): ReactNode => {
    const isProtected = PROTECTED_CAPABILITIES.has(row.id)
    const enabled = isProtected ? true : rowEffective(row)
    const overridden = !isProtected && rowOverridden(row)
    const sessionMounted = !isProtected && rowSessionMounted(row)
    const key = `${row.kind}:${row.id}`
    const descOpen = openDesc[key] === true
    const dot = mcpDot(row.id)
    return (
      <div
        className={`${c('row')} ${sessionMounted ? c('rowMounted') : ''} ${row.stale ? c('rowStale') : ''}`}
        key={key}
        data-stale-capability={row.stale ? row.id : undefined}
      >
        <div className={c('rowInfo')}>
          <div className={c('rowName')}>
            <span
              className={c('dot')}
              title={row.kind === 'mcp' ? dot.title : undefined}
              style={{ background: dot.color, boxShadow: dot.glow, cursor: row.kind === 'mcp' ? 'help' : undefined }}
            />
            <span>{row.name}</span>
            {row.sourceTag !== undefined && <span className={c('sourceTag')}>{row.sourceTag}</span>}
            {isProtected && <span className={c('coreBadge')}>{t('capsCore')}</span>}
            {row.badge !== undefined && <span className={c('coreBadge')}>{row.badge}</span>}
            {row.stale && <span className={c('staleBadge')}>{t('capsStale')}</span>}
            {sessionMounted
              ? (
                <span className={c('mountBadge')} data-capability-mount={row.id} title={t('capsMountTitle')}>
                  {t('capsMounted')}
                </span>
              )
              : overridden && (
                <span className={c('overrideBadge')} data-capability-override={row.id}>{t('capsSession')}</span>
              )}
          </div>
          {row.description !== '' && (
            <div
              className={`${c('rowDesc')} ${descOpen ? c('rowDescOpen') : ''}`}
              title={row.description}
              data-capability-desc={row.id}
              onClick={() => { toggleDesc(key) }}
            >
              {row.description}
            </div>
          )}
          {row.kind === 'mcp' && view.mcpStatus[row.id]?.error !== undefined
            && Date.now() - (view.mcpStatus[row.id]?.checkedAt ?? 0) <= 45_000 && (
            <div className={c('rowError')} title={view.mcpStatus[row.id]?.error}>
              {t('capsMountFailed', { reason: view.mcpStatus[row.id]?.error })}
            </div>
          )}
        </div>
        <div className={c('rowActions')}>
          {row.stale
            ? (
              <button
                type="button"
                className={c('resetBtn')}
                data-capability-remove-stale={row.id}
                title={t('capsStaleTitle')}
                disabled={pending[key] === true}
                onClick={() => { onRemoveStale(row.id) }}
              >
                {t('capsRemoveStale')}
              </button>
            )
            : (
              <>
                {overridden && (
                  <button
                    type="button"
                    className={c('resetBtn')}
                    data-capability-reset={row.id}
                    title={t('capsResetTitle')}
                    aria-label={t('capsResetAria', { name: row.name })}
                    disabled={pending[key] === true}
                    onClick={() => { onReset(row.kind, row.id) }}
                  >
                    {t('capsReset')}
                  </button>
                )}
                <Switch
                  checked={enabled}
                  onChange={(next) => { onToggle(row.kind, row.id, next) }}
                  label={enabled ? t('capsSwitchDisable', { name: row.name }) : t('capsSwitchEnable', { name: row.name })}
                  disabled={isProtected || pending[key] === true}
                  title={isProtected ? t('capsProtectedTitle') : undefined}
                />
              </>
            )}
        </div>
      </div>
    )
  }

  /** The stale-flag row inside one MCP server disclosure. */
  const renderStaleRow = (id: string): ReactNode => {
    const key = `tool:${id}`
    return (
      <div className={`${c('row')} ${c('rowStale')}`} key={`stale:${id}`} data-stale-capability={id}>
        <div className={c('rowInfo')}>
          <div className={c('rowName')}>
            <span>{titleCaseId(id.replace(/^mcp__/, ''))}</span>
            <span className={c('staleBadge')}>{t('capsStale')}</span>
          </div>
          <div className={c('rowDesc')} title={t('capsStaleTitle')}>{t('capsStaleTitle')}</div>
        </div>
        <div className={c('rowActions')}>
          <button
            type="button"
            className={c('resetBtn')}
            data-capability-remove-stale={id}
            disabled={pending[key] === true}
            onClick={() => { onRemoveStale(id) }}
          >
            {t('capsRemoveStale')}
          </button>
        </div>
      </div>
    )
  }

  const renderGroup = (title: string, icon: ReactNode, rows: readonly LiveRow[], banner?: ReactNode) => {
    const live = rows.filter(row => row.stale !== true)
    const activeCount = live.filter(row => rowEnabled(row, caps)).length
    return (
      <section className={c('group')} key={title}>
        <div className={c('groupHead')}>
          <div className={c('groupHeadLeft')}>
            <span className={c('groupIcon')}>{icon}</span>
            <span className={c('groupTitle')}>{title}</span>
          </div>
          <span className={c('countBadge')}>{activeCount} / {live.length}</span>
        </div>
        {banner}
        <div className={c('list')}>
          {rows.map(renderRow)}
        </div>
      </section>
    )
  }

  // Skills: one section, one continuous list, a source chip per row and a
  // source filter row when more than one source is present.
  const skillsChips = skillSourceCounts.size > 1
    ? (
      <div className={c('chips')} role="group" aria-label={t('capsGroupSkills')}>
        <button
          type="button"
          className={`${c('chip')} ${skillFilter === 'all' ? c('chipActive') : ''}`}
          onClick={() => { setSkillFilter('all') }}
        >
          {t('capsSkillsFilterAll')}
        </button>
        {[...skillSourceCounts.entries()].map(([key, { label, count }]) => (
          <button
            key={key}
            type="button"
            className={`${c('chip')} ${skillFilter === key ? c('chipActive') : ''}`}
            onClick={() => { setSkillFilter(key) }}
          >
            {label} {count}
          </button>
        ))}
      </div>
    )
    : undefined
  const skillsBanner = (
    <>
      {errorBanner}
      {skillsChips}
    </>
  )
  const skillsEmpty = view.skillsError !== null
    ? undefined
    : view.skillsLoading && skillRows.length === 0
      ? <div className={c('empty')}>{t('capsLoadingSkillCatalog')}</div>
      : (
        <div className={c('empty')}>{t('capsSkillsEmpty')}</div>
      )
  const skillsSection = renderGroup(
    t('capsGroupSkills'), iconSparkle(), filteredSkillRows,
    <>
      {skillsBanner}
      {filteredSkillRows.length === 0 ? skillsEmpty : undefined}
    </>,
  )

  // MCP: one section; server rows expand to their tools and stale flags.
  const mcpServerSections = mcpSections.filter(section => section.server !== undefined)
  const mcpEnabledCount = mcpServerSections.filter(section => section.server !== undefined && rowEffective(section.server)).length
  const mcpSection = (
    <section className={c('group')} key="mcp">
      <div className={c('groupHead')}>
        <div className={c('groupHeadLeft')}>
          <span className={c('groupIcon')}>{iconPlug(12, 1.3)}</span>
          <span className={c('groupTitle')}>{t('capsGroupMcp')}</span>
        </div>
        <span className={c('countBadge')}>{mcpEnabledCount} / {mcpServerSections.length}</span>
      </div>
      <div className={c('list')}>
        {mcpSections.length === 0
          ? <div className={c('empty')}>{t('capsMcpEmpty')}</div>
          : mcpSections.map((section) => {
            const open = openMcp[section.key] === true
            const hashChildren = section.tools.length + section.stale.length
            const toggle = (): void => { setOpenMcp(current => ({ ...current, [section.key]: !current[section.key] })) }
            const server = section.server
            const serverId = server?.id
            const dot = server === undefined ? undefined : mcpDot(server.id)
            const serverEnabled = server === undefined ? false : rowEffective(server)
            const serverOverridden = server !== undefined && rowOverridden(server)
            const serverMounted = server !== undefined && rowSessionMounted(server)
            return (
              <div className={c('mcpServer')} key={`mcp-server:${section.key}`}>
                <div className={c('row')}>
                  <div className={c('rowInfo')}>
                    <div className={c('rowName')}>
                      <button
                        type="button"
                        className={c('mcpDisclosure')}
                        aria-expanded={open}
                        aria-label={section.name}
                        onClick={toggle}
                        disabled={hashChildren === 0}
                      >
                        <span className={c('mcpChevron')}>{open ? '▾' : '▸'}</span>
                        {dot !== undefined && (
                          <span className={c('dot')} title={dot.title} style={{ background: dot.color, boxShadow: dot.glow }} />
                        )}
                        <span>{section.name}</span>
                      </button>
                      {hashChildren > 0 && <span className={c('sourceTag')}>{hashChildren}</span>}
                      {serverMounted
                        ? (
                          <span
                            className={c('mountBadge')}
                            data-capability-mount={serverId}
                            title={t('capsMountTitle')}
                          >
                            {t('capsMounted')}
                          </span>
                        )
                        : serverOverridden && (
                          <span className={c('overrideBadge')} data-capability-override={serverId}>{t('capsSession')}</span>
                        )}
                    </div>
                    {section.description !== '' && (
                      <div className={c('rowDesc')} title={section.description}>{section.description}</div>
                    )}
                    {server !== undefined && view.mcpStatus[server.id]?.error !== undefined
                      && Date.now() - (view.mcpStatus[server.id]?.checkedAt ?? 0) <= 45_000 && (
                      <div className={c('rowError')} title={view.mcpStatus[server.id]?.error}>
                        {t('capsMountFailed', { reason: view.mcpStatus[server.id]?.error })}
                      </div>
                    )}
                  </div>
                  <div className={c('rowActions')}>
                    {serverOverridden && server !== undefined && (
                      <button
                        type="button"
                        className={c('resetBtn')}
                        data-capability-reset={server.id}
                        title={t('capsResetTitle')}
                        aria-label={t('capsResetAria', { name: section.name })}
                        disabled={pending[`mcp:${server.id}`] === true}
                        onClick={() => { onReset('mcp', server.id) }}
                      >
                        {t('capsReset')}
                      </button>
                    )}
                    {server !== undefined && (
                      <Switch
                        checked={serverEnabled}
                        onChange={(next) => { onToggle('mcp', server.id, next) }}
                        label={serverEnabled
                          ? t('capsSwitchDisable', { name: section.name })
                          : t('capsSwitchEnable', { name: section.name })}
                        disabled={pending[`mcp:${server.id}`] === true}
                      />
                    )}
                  </div>
                </div>
                {open && (
                  <div className={c('mcpTools')} role="group">
                    {hashChildren === 0
                      ? <div className={c('empty')}>{t('capsMcpNoTools')}</div>
                      : (
                        <>
                          {section.tools.map(renderRow)}
                          {section.stale.map(renderStaleRow)}
                        </>
                      )}
                  </div>
                )}
              </div>
            )
          })}
      </div>
    </section>
  )

  // Tool groups are session-scoped and toggle through the seat control, not
  // the capabilities flag map.
  const groupActiveCount = groupRows.filter((row) => {
    const group = view.toolGroups.find(g => g.id === row.id)
    return group !== undefined && (group.mode === 'on-demand' ? group.attached : group.enabled)
  }).length
  const toolGroupsSection = (
    <section className={c('group')} key="tool-groups">
      <div className={c('groupHead')}>
        <div className={c('groupHeadLeft')}>
          <span className={c('groupIcon')}>{iconTerminal()}</span>
          <span className={c('groupTitle')}>{t('capsGroupToolGroups')}</span>
        </div>
        <span className={c('countBadge')}>{groupActiveCount} / {groupRows.length}</span>
      </div>
      {groupError !== null && (
        <div className={c('skillError')}>
          <span className={c('errorLine')} title={groupError}>{groupError}</span>
        </div>
      )}
      {registryError(view.toolGroupsError, () => { void refreshToolGroups(groupSessionId) })}
      <div className={c('list')}>
        {groupRows.length === 0
          ? <div className={c('empty')}>{t('capsToolGroupsEmpty')}</div>
          : groupRows.map((row) => {
            const group = view.toolGroups.find(g => g.id === row.id)
            if (group === undefined) return null
            const enabled = group.mode === 'on-demand' ? group.attached : group.enabled
            return (
              <div className={c('row')} key={`group:${row.id}`}>
                <div className={c('rowInfo')}>
                  <div className={c('rowName')}>
                    <span className={c('dot')} style={{ background: enabled ? '#34d399' : '#64748b' }} />
                    <span>{row.name}</span>
                    {row.badge !== undefined && <span className={c('coreBadge')}>{row.badge}</span>}
                  </div>
                  <div className={c('rowDesc')}>{row.description}</div>
                </div>
                <div className={c('rowActions')}>
                  <Switch
                    checked={enabled}
                    onChange={(next) => { onToolGroupToggle(group, next) }}
                    label={enabled ? t('capsSwitchDisable', { name: row.name }) : t('capsSwitchEnable', { name: row.name })}
                    disabled={groupPending[group.id] === true || groupSessionId === ''}
                  />
                </div>
              </div>
            )
          })}
      </div>
    </section>
  )

  return (
    <div className={c('container')}>
      <header className={c('head')}>
        <h3 className={c('headTitle')}>{t('capsTitle')}</h3>
        <p className={c('headSub')}>
          {t('capsSubtitle')}
          {' · '}
          <button type="button" className={c('footLink')} onClick={() => { openSettings('dynamic') }}>
            {t('capsManageInSettings')}
          </button>
        </p>
        <div className={c('modeBar')} data-capability-mode={mode}>
          <span className={c('modeBadge')}>{mode === 'session' ? t('capsModeSession') : t('capsModeDefaults')}</span>
          <span className={c('modeHint')}>
            {mode === 'session'
              ? t('capsModeHintSession')
              : t('capsModeHintDefaults')}
          </span>
        </div>
        <DisclosureRow
          icon={iconSparkle(12)}
          title={t('capsHelpTitle')}
          open={helpOpen}
          expandable
          expandOnRowClick
          onToggle={() => { setHelpOpen(value => !value) }}
          className={c('help')}
          titleClassName={c('helpTitle')}
        >
          <div className={c('helpBody')}>
            {mode === 'session' ? t('capsHelpSession') : t('capsHelpDefaults')}
          </div>
        </DisclosureRow>
      </header>

      {writeError !== null && (
        <div className={c('skillError')}>
          <span className={c('errorLine')} title={writeError}>{writeError}</span>
        </div>
      )}

      <div className={c('groups')}>
        <PermissionsSection t={t} />
        {mcpSection}
        {skillsSection}
        {renderGroup(t('capsGroupSubagents'), iconCouncil(), roleRows,
          registryError(view.rolesError, () => { void refreshRoles() }))}
        {renderGroup(t('capsGroupCouncils'), iconCouncil(), councilRows,
          registryError(view.councilsError, () => { void refreshCouncils() }))}
        {toolGroupsSection}
        {renderGroup(t('capsGroupTools'), iconTerminal(), coreToolRows,
          registryError(view.toolsError, () => { void refreshTools() }))}
      </div>

      <footer className={c('foot')}>
        <span>
          {mode === 'session'
            ? t('capsFootSession')
            : t('capsFootDefaults')}
        </span>
        <button
          type="button"
          className={c('footLink')}
          onClick={() => { tab.actions.openTab(AGENT_MODELS_KIND) }}
        >
          {t('tabAgentModels')}
        </button>
      </footer>
    </div>
  )
}
