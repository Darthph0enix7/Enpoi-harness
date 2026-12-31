/**
 * dsh-enpoi-tool-groups — group catalog: shipped defaults, operator-document
 * resolution, the presentation deny set, the model-facing menu, and the pure
 * action planner behind the `tool_groups` meta-tool.
 *
 * Groups are data. The defaults below are derived from the live wire registry
 * (`deepseek-harness/scripts/tool-inventory/roster-baseline.json`,
 * 50/50/53 @ 2026-10-02: orchestrator and sysadmin drop the Creator group's
 * three harness-authoring tools) and frozen here. Only the Creator seat
 * pre-attaches its own authoring trio; every other on-demand family starts
 * detached on a fresh session.
 * The operator document `enpoi-orchestration.toolGroups` overrides `enabled`,
 * `members`, `mode`, and `seats` per group, defines custom groups for ids
 * outside the shipped set, and overrides `preAttach` per seat. Operator member
 * names are validated against the live tool registry roster: a name the roster
 * does not know is dropped with a warning and never becomes a deny (fail
 * open). Everything not named by a group is never denied — the presentation
 * filter fails open.
 *
 * @module dsh-enpoi-tool-groups/catalog
 */

import { toolGroupText, type HostLocale } from './locales.js'

/** Whether a group is always presented or attachable on demand. */
export type ToolGroupMode = 'static' | 'on-demand'

/** One group definition (shipped default or operator-overridden). */
export interface ToolGroupDefinition {
  /** Stable group id used by the menu and the meta-tool. */
  readonly id: string
  /** Human-facing label. */
  readonly label: string
  /** One-line purpose rendered in the menu. */
  readonly purpose: string
  /** Exact registry tool names this group owns. */
  readonly members: readonly string[]
  /** `static` groups are always presented; `on-demand` groups attach per session. */
  readonly mode: ToolGroupMode
  /** Seat ids that start with this group attached (group-level default). */
  readonly preAttach: readonly string[]
  /**
   * When present, the group belongs to these seats ALONE: every other seat's
   * prompt menu and meta-tool listing omit it, and an attach that names it is
   * refused. `preAttach` still decides which listed seat starts attached.
   */
  readonly seats?: readonly string[]
  /** Operator switch; `false` means never present and never attachable. */
  readonly enabled: boolean
  /**
   * Hub direct-call surface (doc 120 C1): when true, the tools of this
   * on-demand group stay callable (and listed for the hub) through the
   * Jarvis `tool.call` path even while the group is detached from a model
   * session. Shipped true only for the `peer` family.
   */
  readonly directCall?: boolean
}

/** One seat's resolved pre-attach list. */
export interface SeatPreAttach {
  readonly seat: string
  readonly groups: readonly string[]
}

/** How a seat treats tools that belong to no group it may use. */
export type UnlistedToolPolicy = 'keep' | 'deny'

/** Per-seat presentation policy read from `toolGroups.seats.<seat>`. */
export interface SeatToolGroupPolicy {
  /**
   * `keep` (default, operator seats) leaves an ungrouped tool presented
   * (fail open); `deny` (the Jarvis seat) removes every roster tool that is
   * not a member of a static group or attached on-demand group the seat allows.
   */
  readonly unlisted: UnlistedToolPolicy
  /** Per-seat group on/off toggles, merged over the shipped seat defaults. */
  readonly groups: Readonly<Record<string, boolean>>
}

/** Shipped per-seat policies; the operator document overrides them. */
export const SHIPPED_SEAT_POLICIES: Readonly<Record<string, SeatToolGroupPolicy>> = Object.freeze({
  // The Jarvis seat sees only its own working surface: file/shell/web/ask/
  // todo/skill/subagent tools, the delegation-answer pair, its Jarvis memory
  // store, mounted MCP tools (hub, Jarvis-owned servers), Jarvis
  // skill/assistant tools and the peer families. The peer families are ON
  // DEMAND: listed in the menu and attachable through `tool_groups`, never
  // attached by default, so `tool_groups` stays meaningful on this seat.
  // Browser MCP is on-demand too (the hub server stays static). Everything
  // else is denied by absence, not by prompt prose.
  jarvis: Object.freeze({
    unlisted: 'deny',
    groups: Object.freeze({
      core: true, agents: true, memory: true, mcp: true, 'mcp-browser': true,
      jarvis: true, 'jarvis-admin': true, scripts: true,
      sessions: true, devices: true,
    }),
  }),
})

/**
 * Shipped per-seat pre-attach defaults (doc 120 C1): the Jarvis worker runs
 * single-turn jobs, so its peer session family is attached from the first
 * turn instead of waiting for an attach turn. An operator
 * `toolGroups.seats.<seat>.preAttach` override replaces this list.
 */
export const SHIPPED_SEAT_PREATTACH: Readonly<Record<string, readonly string[]>> = Object.freeze({
  jarvis: Object.freeze(['sessions', 'devices']),
})

/**
 * Retired group ids → the shipped ids that replaced them. Live operator data
 * (settings toggles/overrides, session `tool-groups/change` logs, remote
 * clients) may still carry the pre-regrouping ids; every read path resolves
 * them so no session or settings document breaks.
 *
 * `automation` is handled specially in settings resolution because its id
 * still exists as the read half; attached-state migration has no `automation`
 * entry (the old group was static and never appears in an attached set).
 */
export const LEGACY_GROUP_ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  whiteboard: Object.freeze(['board']),
  context: Object.freeze(['recall']),
  reporting: Object.freeze(['debug']),
  peer: Object.freeze(['sessions']),
  'peer-host': Object.freeze(['devices']),
  'peer-admin': Object.freeze(['devices']),
  connections: Object.freeze(['connections', 'connections-admin']),
})

/** Expand legacy group ids in an attached set; unknown ids pass through unchanged. */
export function migrateAttachedGroupIds(ids: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    const targets = LEGACY_GROUP_ALIASES[id]
    const mapped = targets ?? [id]
    for (const target of mapped) {
      if (seen.has(target)) continue
      seen.add(target)
      out.push(target)
    }
  }
  return out
}

/**
 * Expand legacy group ids named by an attach/detach/preAttach list. The old
 * `connections` pre-attach becomes both halves; a bare legacy id in a group
 * toggle is expanded by the settings resolver instead.
 */
export function expandLegacyGroupIds(ids: readonly string[]): string[] {
  return migrateAttachedGroupIds(ids)
}

/** Shipped auto-detach threshold for unused on-demand groups (0 = never). */
export const DEFAULT_AUTO_DETACH_TURNS = 20

/** The resolved catalog: shipped defaults merged with the operator document. */
export interface ResolvedToolGroups {
  readonly groups: readonly ToolGroupDefinition[]
  readonly byId: ReadonlyMap<string, ToolGroupDefinition>
  /** Seat overrides read from `toolGroups.seats.<seat>.preAttach`. */
  readonly seats: ReadonlyMap<string, readonly string[]>
  /** Per-seat policies (shipped defaults merged with the operator document). */
  readonly seatPolicies: ReadonlyMap<string, SeatToolGroupPolicy>
  /** Turns an attached on-demand group may stay unused before auto-detach; 0 = never. */
  readonly autoDetachTurns: number
}

/** Options for {@link resolveToolGroups}: live-roster validation and warning routing. */
export interface ResolveToolGroupsOptions {
  /**
   * Known tool names (the live registry roster). When present and non-empty, an
   * operator-provided member missing from it is dropped with a warning.
   * Omitted or empty means no roster is available: operator members pass
   * through unvalidated (fail open). Shipped default membership is never
   * validated, so a resolve before late plugins register cannot shrink it.
   */
  readonly roster?: ReadonlySet<string>
  /** Receives one line per dropped member, ignored custom group, or malformed override value; omitted = silent. */
  readonly warn?: (message: string) => void
  /**
   * Locale for the shipped group labels and purposes; omitted means English.
   * Operator-defined custom groups keep their authored copy verbatim.
   */
  readonly locale?: HostLocale
}

/** Shipped defaults, frozen against the live registry roster. */
export const SHIPPED_TOOL_GROUPS: readonly ToolGroupDefinition[] = Object.freeze([
  {
    // Everyday implementation surface (doc 117 rec 1): delegation answers,
    // root-only tuning and deliverables live in their own groups so rare
    // families no longer ride every request.
    id: 'core',
    label: 'Core',
    purpose: 'the everyday implementation surface',
    mode: 'static',
    preAttach: [],
    enabled: true,
    members: [
      'ask_user_question', 'bash', 'edit', 'glob', 'grep', 'read', 'read_image',
      'skill', 'subagent', 'todo_write', 'web_fetch', 'web_search', 'write',
    ],
  },
  {
    // Static for every root seat (and Jarvis): answer_child/escalate_to_user
    // only matter while a child is parked, and the pair is tiny (~1.7k chars),
    // so an on-demand attach would cost a whole turn while a child waits.
    // switch_child_model rides here too: a parent reacting to a quota-park
    // notice must be able to reroute the parked child without spending a turn
    // attaching another group. list_subagent_models is conditional (registered
    // only where modelDiscovery is on, e.g. Jarvis) and stays grouped so a
    // group filter can still hide it.
    id: 'agents',
    label: 'Agents',
    purpose: 'answer a child question and escalate a blocked child to the user',
    mode: 'static',
    preAttach: [],
    enabled: true,
    members: ['answer_child', 'escalate_to_user', 'list_subagent_models', 'switch_child_model'],
  },
  {
    id: 'fleet',
    label: 'Fleet controls',
    purpose: 'message, list, wait for, and interrupt delegated child agents',
    mode: 'on-demand',
    preAttach: [],
    enabled: true,
    members: ['send_message', 'list_agents', 'wait_agent', 'interrupt_agent'],
  },
  {
    // Root seats only: the optimizer refuses non-root seats, so optimize_tools
    // stays a root-only on-demand family.
    id: 'tuning',
    label: 'Tool tuning',
    purpose: 'optimize the session tool surface',
    mode: 'on-demand',
    preAttach: [],
    seats: ['orchestrator', 'sysadmin', 'creator'],
    enabled: true,
    members: ['optimize_tools'],
  },
  {
    // Session scripts created by tool optimization run through normal bash
    // policy and must stay visible to subagent children (owner decision
    // 2026-12-19); static and group-list visible on every seat, including
    // Jarvis (turned on in the Jarvis seat policy above).
    id: 'scripts',
    label: 'Session scripts',
    purpose: 'run session-created scripts (available to subagent children too)',
    mode: 'static',
    preAttach: [],
    enabled: true,
    members: ['run_session_script'],
  },
  {
    id: 'goals',
    label: 'Goals',
    purpose: 'create, read, and update the session goal',
    mode: 'on-demand',
    preAttach: [],
    enabled: true,
    members: ['create_goal', 'get_goal', 'update_goal'],
  },
  {
    id: 'plan',
    label: 'Plan mode',
    purpose: 'submit an implementation plan for approval',
    mode: 'static',
    preAttach: [],
    enabled: true,
    members: ['exit_plan_mode'],
  },
  {
    id: 'councils',
    label: 'Councils',
    purpose: 'oracle review, evidence requests, and the council roster',
    mode: 'static',
    preAttach: [],
    enabled: true,
    members: ['oracle_review', 'request_evidence', 'council_list'],
  },
  {
    id: 'council-admin',
    label: 'Council admin',
    purpose: 'register a new council in the shared registry',
    mode: 'on-demand',
    preAttach: [],
    enabled: true,
    members: ['council_register'],
  },
  {
    id: 'deliberation',
    label: 'Deliberation',
    purpose: 'roundtable debate and chorus brainstorming',
    mode: 'on-demand',
    preAttach: [],
    enabled: true,
    members: ['roundtable', 'chorus'],
  },
  {
    id: 'jobs',
    label: 'Jobs',
    purpose: 'list, read, and stop background shell jobs',
    mode: 'static',
    preAttach: [],
    enabled: true,
    members: ['job_kill', 'job_list', 'job_output'],
  },
  {
    id: 'ralph',
    label: 'Ralph',
    purpose: 'run deterministic ralph loops',
    mode: 'on-demand',
    preAttach: [],
    enabled: true,
    members: ['ralph'],
  },
  {
    // Renamed from `whiteboard` (doc 117 rec 4). The legacy whiteboard_*
    // aliases are retired; board_* is the one canonical board surface.
    id: 'board',
    label: 'Board (project briefing)',
    purpose: 'read and edit the project briefing shared with every subagent',
    mode: 'static',
    preAttach: [],
    enabled: true,
    members: ['board_read', 'board_write'],
  },
  {
    id: 'memory',
    label: 'Memory',
    purpose: 'save, search, expand, confirm, and rescind durable project facts',
    mode: 'static',
    preAttach: [],
    enabled: true,
    members: ['memory_confirm', 'memory_get', 'memory_rescind', 'memory_save', 'memory_search'],
  },
  {
    // Merged context + recall (doc 117 rec 8): one time-aware family keeps
    // post-compaction continuity without advertising two overlapping surfaces.
    id: 'recall',
    label: 'Recall',
    purpose: 'time-aware recall of decisions, changes, compartments and earlier messages',
    mode: 'static',
    preAttach: [],
    enabled: true,
    members: [
      'ctx_search', 'ctx_expand', 'session_event_read', 'session_event_search', 'session_search',
    ],
  },
  {
    // Research workers keep their custom tools without an attach turn: the
    // generic subagent descriptor label (`Librarian: …` / `Explorer: …`)
    // resolves to these seats and pre-attaches the group. Main seats only see
    // the seat-only notice and never pay the schemas.
    id: 'research',
    label: 'Research',
    purpose: 'archive public sources and mechanically verify claims against them',
    mode: 'on-demand',
    preAttach: ['librarian', 'explorer'],
    seats: ['librarian', 'explorer'],
    enabled: true,
    members: ['custom_research-fetch', 'custom_research-verify'],
  },
  {
    id: 'deliverables',
    label: 'Deliverables',
    purpose: 'declare deliverables produced by this task',
    mode: 'on-demand',
    preAttach: [],
    enabled: true,
    members: ['present'],
  },
  {
    id: 'sessions',
    label: 'Sessions',
    purpose: 'find, read, message, and control chats on this host, paired devices, and USB sticks',
    mode: 'on-demand',
    preAttach: [],
    enabled: true,
    // Session control is the hub's direct-call surface (doc 120 C1): listed
    // in tools.list and callable via tool.call without attaching the group.
    directCall: true,
    // Every tool enpoi-peer-bridge registers belongs to one of the two peer
    // families; the bridge's registration names are pinned against this catalog
    // by tests/tool-groups.spec.ts (read from its source keylessly).
    members: [
      'peer_status', 'peer_sessions', 'peer_find', 'peer_read', 'peer_peek', 'peer_create', 'peer_rename',
      'peer_archive', 'peer_ask', 'peer_asks', 'peer_answer', 'peer_cancel', 'peer_dispatch', 'peer_result',
      'peer_models', 'peer_switch_model',
    ],
  },
  {
    id: 'devices',
    label: 'Devices',
    purpose: 'run commands, edit files, and manage paired devices and USB sticks',
    mode: 'on-demand',
    preAttach: [],
    enabled: true,
    // No directCall: the hub's direct-call surface bypasses the Jarvis peer
    // policy seam for device_* tools and would expose exec/file writes/device
    // approval without the normal attach and policy path.
    members: [
      'peer_exec', 'peer_fs_read', 'peer_fs_write', 'peer_fs_edit', 'peer_fs_list', 'peer_fs_stat', 'peer_fs_grep',
      'peer_sysinfo', 'peer_device_info', 'peer_update', 'peer_restart', 'peer_settings_get', 'peer_settings_set',
      'peer_providers', 'peer_debug', 'device_list', 'device_pending', 'device_approve', 'device_refuse',
      'device_revoke', 'device_sharing_get', 'device_sharing_set', 'device_mode_set',
    ],
  },
  {
    id: 'debug',
    label: 'Debug & observability',
    purpose: 'session log, event trace, diagnostics, and fast progress reports',
    mode: 'on-demand',
    // Nothing pre-attaches by default: a fresh session starts with every
    // on-demand family detached and the menu names it as attachable. The
    // personas advertise self-diagnosis, so a seat attaches the group through
    // the `tool_groups` meta-tool when it needs the diagnostics surface. An
    // operator seat override in the document still wins.
    preAttach: [],
    enabled: true,
    members: [
      'diagnostics_report', 'session_debug', 'session_event_trace', 'session_trace', 'fast_report',
    ],
  },
  {
    id: 'creator',
    label: 'Creator (harness authoring)',
    purpose: 'inspect and manage the harness plugin composition and live settings',
    mode: 'on-demand',
    // The Creator seat starts with its authoring family attached; every other
    // seat would not even see the group (`seats`). Harness authoring is the
    // creator's specialty, so orchestrator and sysadmin never SEE the tools —
    // the group's deny filter removes them from the advertised surface and
    // their menu carries a seat-only notice instead of an attach state (the
    // meta-tool listing omits it; the seat guard in `enpoi-capabilities` stays
    // as the execution backstop). The per-seat menu line is a deliberate
    // prompt-prefix difference: a cross-agent switch rebuilds the provider's
    // prefix once; turns within one seat keep the prefix.
    preAttach: ['creator'],
    seats: ['creator'],
    enabled: true,
    members: ['cordis_inspect', 'plugin_manager', 'settings_describe', 'settings_mutate'],
  },
  {
    id: 'connections',
    label: 'Connections status',
    purpose: 'inspect connection pairing and sync status',
    mode: 'on-demand',
    // Owner decision: connections split read/write and the creator no longer
    // pre-attaches it (doc 117 rec 7). Both halves are creator-seat-only.
    preAttach: [],
    seats: ['creator'],
    enabled: true,
    members: ['connections_status', 'connections_pending', 'connections_sync_status'],
  },
  {
    id: 'connections-admin',
    label: 'Connections admin',
    purpose: 'pair devices and drive selective sync',
    mode: 'on-demand',
    preAttach: [],
    seats: ['creator'],
    enabled: true,
    members: [
      'connections_invite', 'connections_join', 'connections_accept', 'connections_deny',
      'connections_remove', 'connections_rename', 'connections_sync_set', 'connections_sync_now',
      'connections_sync_resolve', 'connections_remote_set',
    ],
  },
  {
    id: 'automation',
    label: 'Automation tasks',
    purpose: 'list and view Host-wide scheduled tasks',
    // Static so the creator always has the scheduler catalog beside its
    // authoring tools. The seat restriction keeps the family out of the
    // orchestrator/sysadmin prompt menu: an automation intent there is handed
    // off to the creator, which owns task authoring (the Web page opens a
    // creator Session for its recommendation tiles and "create in a session"
    // entry).
    mode: 'static',
    preAttach: [],
    seats: ['creator'],
    enabled: true,
    members: ['schedule_list', 'schedule_view'],
  },
  {
    id: 'automation-write',
    label: 'Automation write',
    purpose: 'create and edit Host-wide scheduled tasks',
    mode: 'on-demand',
    preAttach: [],
    seats: ['creator'],
    enabled: true,
    members: ['schedule_create', 'schedule_edit'],
  },
  {
    id: 'mcp',
    label: 'MCP servers',
    purpose: 'tools from mounted MCP servers (hub, browser, Jarvis-owned servers)',
    // MCP tool names are dynamic (`mcp__<server>__<tool>`), so the shipped
    // membership is a pattern expanded against the live registry roster.
    mode: 'static',
    preAttach: [],
    enabled: true,
    members: ['mcp', 'mcp__*'],
  },
  {
    id: 'mcp-browser',
    label: 'MCP browser',
    purpose: 'browser gateway MCP tools (on-demand; hub MCP stays static)',
    mode: 'on-demand',
    preAttach: [],
    enabled: true,
    members: ['mcp__browser__*'],
  },
  {
    id: 'jarvis',
    label: 'Jarvis tools',
    purpose: 'Jarvis memory, skill authoring, and assistant-authored tools',
    mode: 'static',
    preAttach: [],
    enabled: true,
    // Disjoint from jarvis-admin: the dynamic assistant tools use the
    // `jarvis_user_*` prefix (the old `jarvis_*` wildcard overlapped every
    // explicit admin name), and Jarvis memory renamed to `jarvis_memory_*`.
    members: ['coding_memory_search', 'jarvis_memory_*', 'jarvis_skill_write', 'jarvis_user_*'],
  },
  {
    // Model-facing Jarvis self-administration: settings, MCP, skills, script
    // tools, owned roles and the Jarvis seat's tool-group switches. Static and
    // Jarvis-seat-only; every mutation reports itself in job.result changes[].
    // Explicit names, disjoint from the `jarvis` group (jarvis_skill_write is
    // owned by `jarvis` now) so each group toggles independently.
    id: 'jarvis-admin',
    label: 'Jarvis admin',
    purpose: 'manage Jarvis-owned settings, roles, skills, tools, MCP servers and seat groups',
    mode: 'static',
    preAttach: [],
    seats: ['jarvis'],
    enabled: true,
    members: [
      'jarvis_settings_get', 'jarvis_settings_set',
      'jarvis_mcp_list', 'jarvis_mcp_save', 'jarvis_mcp_enable', 'jarvis_mcp_remove',
      'jarvis_skill_list', 'jarvis_skill_read', 'jarvis_skill_delete',
      'jarvis_tool_list', 'jarvis_tool_read', 'jarvis_tool_create', 'jarvis_tool_remove',
      'jarvis_role_list', 'jarvis_role_save', 'jarvis_role_remove',
      'jarvis_seat_groups_get', 'jarvis_seat_groups_set',
      'jarvis_learning_suggest', 'jarvis_capabilities',
    ],
  },
  {
    id: 'compressor',
    label: 'Compressor',
    purpose: 'restore crushed tool output from a compressor locator',
    // dsh-compressor registers `compressor_retrieve` only where crushing is
    // mounted; grouping it keeps it off seats that do not allow this group.
    mode: 'static',
    preAttach: [],
    enabled: true,
    members: ['compressor_retrieve'],
  },
])

/** Stable catalog order used for deterministic attached lists. */
const GROUP_ORDER: readonly string[] = SHIPPED_TOOL_GROUPS.map(group => group.id)

/** Read one plain record from an unknown value. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Read one string list, dropping non-strings and duplicates. */
function asStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry === 'string' && entry.length > 0) seen.add(entry)
  }
  return [...seen]
}

/** Read one group mode, accepting only the two literals. */
function asMode(value: unknown): ToolGroupMode | undefined {
  return value === 'static' || value === 'on-demand' ? value : undefined
}

/**
 * Retired tool names that the merge replaced with one consolidated tool. The
 * operator document may still carry the pre-merge names (`cordis_inspect_list`
 * / `cordis_inspect_query`); they are rewritten to `cordis_inspect` at load so
 * an operator's group override keeps working instead of silently shrinking.
 */
const RETIRED_MEMBER_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  cordis_inspect_list: 'cordis_inspect',
  cordis_inspect_query: 'cordis_inspect',
})

/** One migration warning per (group, retired name) per process. */
const migratedMemberWarnings = new Set<string>()

/**
 * Rewrite retired operator member names to their consolidated replacement and
 * de-duplicate. The warning is emitted once per group/name pair, never per
 * resolve (the document is re-resolved on every settings change).
 */
function migrateOperatorMembers(
  groupId: string,
  members: readonly string[],
  options: ResolveToolGroupsOptions,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const member of members) {
    const mapped = RETIRED_MEMBER_ALIASES[member] ?? member
    if (mapped !== member) {
      const key = `${groupId}\u0000${member}`
      if (!migratedMemberWarnings.has(key)) {
        migratedMemberWarnings.add(key)
        options.warn?.(`tool group "${groupId}": migrated retired tool "${member}" to "${mapped}" (the merged tool surface registers one cordis_inspect)`)
      }
    }
    if (!seen.has(mapped)) {
      seen.add(mapped)
      out.push(mapped)
    }
  }
  return out
}

/**
 * Keep only members the live roster knows; every dropped name warns. No roster
 * (omitted or empty) keeps the list untouched — fail open.
 */
function validateMembers(
  groupId: string,
  members: readonly string[],
  options: ResolveToolGroupsOptions,
): string[] {
  const roster = options.roster
  if (roster === undefined || roster.size === 0) return [...members]
  const kept: string[] = []
  for (const member of members) {
    // Pattern members (`mcp__*`, `jarvis_*`) are resolved against the live
    // roster at presentation time; keep them authored verbatim.
    if (member.includes('*') || roster.has(member)) kept.push(member)
    else options.warn?.(`tool group "${groupId}": dropping unknown tool "${member}" (not in the live tool registry roster)`)
  }
  return kept
}

/** Match one tool name against an exact group member or a `*` wildcard. */
export function toolMemberMatches(pattern: string, name: string): boolean {
  if (pattern === name) return true
  if (!pattern.includes('*')) return false
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '.*')
  try {
    return new RegExp(`^${escaped}$`, 'u').test(name)
  } catch {
    return false
  }
}

/**
 * Expand one group member against the live roster. Exact members stand alone;
 * `*` patterns resolve to every matching roster name (none without a roster —
 * fail open on an unknown future tool name).
 */
function expandMember(member: string, roster: ReadonlySet<string> | undefined): string[] {
  if (!member.includes('*')) return [member]
  if (roster === undefined || roster.size === 0) return []
  return [...roster].filter(name => toolMemberMatches(member, name))
}

/**
 * Resolve the `seats` override: absent or malformed keeps the fallback; an
 * empty list clears the restriction (the group becomes shared).
 */
function resolveSeats(
  record: Record<string, unknown> | undefined,
  fallback: readonly string[] | undefined,
): readonly string[] | undefined {
  if (record === undefined || !('seats' in record)) return fallback
  const seats = asStringList(record['seats'])
  if (seats === undefined) return fallback
  return seats.length === 0 ? undefined : seats
}

/** Warn once per override key whose malformed value leaves the shipped value in force. */
function warnMalformed(
  record: Record<string, unknown>,
  groupId: string,
  options: ResolveToolGroupsOptions,
): void {
  if ('members' in record && asStringList(record['members']) === undefined) {
    options.warn?.(`tool group "${groupId}": ignoring malformed members (must be a string list)`)
  }
  if ('mode' in record && asMode(record['mode']) === undefined) {
    options.warn?.(`tool group "${groupId}": ignoring malformed mode (must be "static" or "on-demand")`)
  }
  if ('seats' in record && asStringList(record['seats']) === undefined) {
    options.warn?.(`tool group "${groupId}": ignoring malformed seats (must be a string list)`)
  }
  if ('enabled' in record && typeof record['enabled'] !== 'boolean') {
    options.warn?.(`tool group "${groupId}": ignoring malformed enabled (must be a boolean)`)
  }
}

/** Legacy ids that no longer exist as current group ids (renamed). */
const LEGACY_RENAMED_ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  whiteboard: Object.freeze(['board']),
  context: Object.freeze(['recall']),
  reporting: Object.freeze(['debug']),
  // The old `peer` override covered all three old peer groups; keep that
  // meaning for stored operator overrides so turning it off never widens
  // access to the new `devices` group.
  peer: Object.freeze(['sessions', 'devices']),
  'peer-host': Object.freeze(['devices']),
  'peer-admin': Object.freeze(['devices']),
})

/** Expand one legacy group-toggle key to the current ids it governs. */
function expandGroupToggleKey(id: string): readonly string[] {
  if (SHIPPED_TOOL_GROUPS.some(group => group.id === id)) return [id]
  if (id === 'automation') return ['automation', 'automation-write']
  // Stored seat toggles for the old `peer` family governed all three old
  // groups; keep both new groups under the same toggle.
  if (id === 'peer') return ['sessions', 'devices']
  return LEGACY_GROUP_ALIASES[id] ?? [id]
}

/**
 * Translate legacy `toolGroups.groups` override keys (renamed group ids only).
 * Current ids — including the split families' primary ids (`peer`,
 * `connections`, `automation`) — keep their authored override, so a new
 * operator override always means the current group. Explicit current-id
 * overrides always win over a legacy alias.
 */
function normalizeGroupOverrides(raw: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined
  const out: Record<string, unknown> = {}
  for (const [id, value] of Object.entries(raw)) {
    if (Object.hasOwn(LEGACY_RENAMED_ALIASES, id) && !SHIPPED_TOOL_GROUPS.some(group => group.id === id)) continue
    out[id] = value
  }
  for (const [oldId, targets] of Object.entries(LEGACY_RENAMED_ALIASES)) {
    if (!Object.hasOwn(raw, oldId)) continue
    const record = asRecord(raw[oldId])
    if (record === undefined) continue
    for (const target of targets) {
      if (!(target in out)) out[target] = record
    }
  }
  return out
}

/**
 * Resolve the effective catalog from the operator document. Never throws and
 * never removes a shipped group: a malformed or missing document leaves the
 * shipped defaults in force (fail open).
 *
 * Per-group overrides: `enabled` (boolean), `members` (string list, REPLACES
 * the shipped membership wholesale — omitted shipped members become ungrouped
 * and are therefore never denied), `mode` (`static` | `on-demand`), and
 * `seats` (string list; an empty list clears the shipped restriction). An id
 * outside the shipped set defines a custom group: `members` must be a
 * non-empty string list, `label` defaults to the id, `purpose` to
 * `operator-defined group`, `mode` defaults to `on-demand`, `enabled` to
 * `true`, and it never pre-attaches.
 *
 * @param document - the `enpoi-orchestration` document, or undefined.
 * @param options - live-roster validation and warning routing; empty = no validation.
 * @returns groups in stable order (shipped order, then custom groups lexical) plus per-seat pre-attach overrides.
 */
export function resolveToolGroups(
  document: unknown,
  options: ResolveToolGroupsOptions = {},
): ResolvedToolGroups {
  const doc = asRecord(document)
  const toolGroups = asRecord(doc?.['toolGroups'])
  const groupOverrides = normalizeGroupOverrides(asRecord(toolGroups?.['groups']))
  const locale = options.locale ?? 'en'
  const groups: ToolGroupDefinition[] = SHIPPED_TOOL_GROUPS.map((group): ToolGroupDefinition => {
    const override = asRecord(groupOverrides?.[group.id])
    if (override !== undefined) warnMalformed(override, group.id, options)
    const declaredMembers = asStringList(override?.['members'])
    const members = declaredMembers === undefined
      ? undefined
      : migrateOperatorMembers(group.id, declaredMembers, options)
    const mode = asMode(override?.['mode']) ?? group.mode
    const seats = resolveSeats(override, group.seats)
    return {
      id: group.id,
      label: toolGroupText(locale, group.id, 'label', group.label),
      purpose: toolGroupText(locale, group.id, 'purpose', group.purpose),
      members: members === undefined ? group.members : validateMembers(group.id, members, options),
      mode,
      preAttach: group.preAttach,
      ...(seats === undefined ? {} : { seats }),
      enabled: typeof override?.['enabled'] === 'boolean' ? override['enabled'] : group.enabled,
      ...(group.directCall === true ? { directCall: true } : {}),
    }
  })
  const shippedIds = new Set(SHIPPED_TOOL_GROUPS.map(group => group.id))
  const customIds = Object.keys(groupOverrides ?? {})
    .filter(id => id.length > 0 && !shippedIds.has(id))
    .sort((left, right) => left.localeCompare(right))
  for (const id of customIds) {
    const record = asRecord(groupOverrides?.[id])
    if (record === undefined) {
      options.warn?.(`tool group "${id}": ignored (its definition must be a record)`)
      continue
    }
    const declared = asStringList(record['members'])
    if (declared === undefined || declared.length === 0) {
      options.warn?.(`tool group "${id}": ignored (members must be a non-empty string list)`)
      continue
    }
    const members = validateMembers(id, migrateOperatorMembers(id, declared, options), options)
    if (members.length === 0) {
      options.warn?.(`tool group "${id}": ignored (no declared member is in the live tool registry roster)`)
      continue
    }
    warnMalformed(record, id, options)
    const seats = resolveSeats(record, undefined)
    groups.push({
      id,
      label: typeof record['label'] === 'string' && record['label'].length > 0 ? record['label'] : id,
      purpose: typeof record['purpose'] === 'string' && record['purpose'].length > 0 ? record['purpose'] : 'operator-defined group',
      members,
      mode: asMode(record['mode']) ?? 'on-demand',
      preAttach: [],
      ...(seats === undefined ? {} : { seats }),
      enabled: typeof record['enabled'] === 'boolean' ? record['enabled'] : true,
    })
  }
  const byId = new Map(groups.map(group => [group.id, group] as const))
  const seats = new Map<string, readonly string[]>()
  const seatPolicies = new Map<string, SeatToolGroupPolicy>()
  for (const [seat, policy] of Object.entries(SHIPPED_SEAT_POLICIES)) {
    seatPolicies.set(seat, { unlisted: policy.unlisted, groups: { ...policy.groups } })
  }
  const seatOverrides = asRecord(toolGroups?.['seats'])
  if (seatOverrides !== undefined) {
    for (const [seat, value] of Object.entries(seatOverrides)) {
      const record = asRecord(value)
      if (record === undefined) {
        if (value !== undefined) options.warn?.(`toolGroups.seats.${seat}: ignoring malformed seat config (must be a record)`)
        continue
      }
      const preAttach = asStringList(record['preAttach'])
      if (preAttach !== undefined) seats.set(seat, expandLegacyGroupIds(preAttach))
      const shipped = SHIPPED_SEAT_POLICIES[seat]
      const base: SeatToolGroupPolicy = shipped === undefined
        ? { unlisted: 'keep', groups: {} }
        : { unlisted: shipped.unlisted, groups: { ...shipped.groups } }
      let unlisted: UnlistedToolPolicy = base.unlisted
      let touchedPolicy = shipped !== undefined
      if ('unlisted' in record) {
        if (record['unlisted'] === 'deny' || record['unlisted'] === 'keep') {
          unlisted = record['unlisted']
          touchedPolicy = true
        } else options.warn?.(`toolGroups.seats.${seat}: ignoring malformed unlisted (must be "deny" or "keep")`)
      }
      const groupToggles: Record<string, boolean> = { ...base.groups }
      if ('groups' in record) {
        const rawToggles = asRecord(record['groups'])
        if (rawToggles === undefined) {
          options.warn?.(`toolGroups.seats.${seat}: ignoring malformed groups (must be a record of boolean toggles)`)
        } else {
          touchedPolicy = true
          const entries = Object.entries(rawToggles)
          // Legacy ids first so an explicit current-id toggle in the same
          // document always wins.
          for (const [groupId, enabled] of entries) {
            if (expandGroupToggleKey(groupId).length === 1 && !Object.hasOwn(LEGACY_GROUP_ALIASES, groupId) && groupId !== 'automation') continue
            if (typeof enabled !== 'boolean') continue
            for (const target of expandGroupToggleKey(groupId)) groupToggles[target] = enabled
          }
          for (const [groupId, enabled] of entries) {
            if (typeof enabled === 'boolean') groupToggles[groupId] = enabled
            else options.warn?.(`toolGroups.seats.${seat}.groups.${groupId}: ignoring malformed toggle (must be a boolean)`)
          }
        }
      }
      if (touchedPolicy) seatPolicies.set(seat, { unlisted, groups: groupToggles })
    }
  }
  let autoDetachTurns = DEFAULT_AUTO_DETACH_TURNS
  if ('autoDetachTurns' in (toolGroups ?? {})) {
    const raw = toolGroups?.['autoDetachTurns']
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && Number.isInteger(raw)) autoDetachTurns = raw
    else options.warn?.('toolGroups.autoDetachTurns: ignoring malformed value (must be a non-negative integer; 0 = never)')
  }
  return { groups, byId, seats, seatPolicies, autoDetachTurns }
}

/**
 * The group ids a seat starts attached with: the operator's per-seat override
 * when present, else the union of group-level `preAttach` entries for that
 * seat. Unknown ids are ignored (fail open toward the base surface).
 * @param catalog - the resolved catalog.
 * @param seat - the seat id (preset identity).
 * @returns attached group ids in catalog order.
 */
export function preAttachFor(catalog: ResolvedToolGroups, seat: string): string[] {
  const override = catalog.seats.get(seat)
  // A group that names this seat in `preAttach` is part of the seat's own
  // purpose (the Creator's authoring trio), so an operator pre-attach override
  // adds to it instead of replacing it. Otherwise an old override such as
  // `creator: [debug]` would silently strip the tools the seat exists for.
  const mandatory = catalog.groups
    .filter(group => group.preAttach.includes(seat))
    .map(group => group.id)
  // Shipped per-seat defaults (Jarvis pre-attaches both peer families).
  const shippedSeat = SHIPPED_SEAT_PREATTACH[seat] ?? []
  const candidates = override === undefined ? [...shippedSeat, ...mandatory] : [...expandLegacyGroupIds(override), ...mandatory]
  return sortGroupIds(candidates.filter((id) => {
    const group = catalog.byId.get(id)
    return group !== undefined && group.enabled && groupAllowedForSeat(catalog, group, seat)
  }))
}

/**
 * Whether one group belongs to one seat. A group without `seats` is shared;
 * a group with `seats` is invisible and unattachable everywhere else.
 * @param group - one catalog group.
 * @param seat - the asking seat id, or undefined for no known seat.
 * @returns true when the seat may see and attach the group.
 */
export function groupVisibleTo(group: ToolGroupDefinition, seat: string | undefined): boolean {
  if (group.seats === undefined) return true
  return seat !== undefined && group.seats.includes(seat)
}

/**
 * The effective per-seat policy, or undefined when the seat has no policy
 * (every operator seat keeps the fail-open defaults).
 * @param catalog - the resolved catalog.
 * @param seat - the seat id.
 * @returns the seat policy, if one applies.
 */
export function seatPolicyFor(catalog: ResolvedToolGroups, seat: string): SeatToolGroupPolicy | undefined {
  return catalog.seatPolicies.get(seat)
}

/**
 * Whether one group is on for one seat. A seat without a policy follows the
 * shared `seats` restriction alone (fail open). A seat with a policy may turn
 * a group off explicitly; a seat with `unlisted: deny` only allows groups its
 * policy turns on.
 * @param catalog - the resolved catalog.
 * @param group - one catalog group.
 * @param seat - the asking seat id.
 * @returns true when the seat may see and attach the group.
 */
export function groupAllowedForSeat(
  catalog: ResolvedToolGroups,
  group: ToolGroupDefinition,
  seat: string | undefined,
): boolean {
  if (!groupVisibleTo(group, seat)) return false
  if (seat === undefined) return true
  const policy = catalog.seatPolicies.get(seat)
  if (policy === undefined) return true
  if (policy.groups[group.id] === false) return false
  if (policy.unlisted === 'deny' && policy.groups[group.id] !== true) return false
  return true
}

/** One presentable on-demand group row shared by the meta-tool and Remote listing. */
export interface ToolGroupRow {
  readonly id: string
  readonly label: string
  readonly purpose: string
  readonly mode: string
  readonly enabled: boolean
  readonly attached: boolean
  readonly members: readonly string[]
}

/**
 * Project the enabled on-demand groups one seat may see, with their current
 * attach state. This is the single row builder behind the `tool_groups` list
 * action and the `toolGroups.list` Remote method.
 * @param catalog - the resolved catalog.
 * @param attached - the current attached group ids.
 * @param seat - the asking seat id.
 * @returns one row per enabled, seat-visible on-demand group in catalog order.
 */
export function toolGroupRows(
  catalog: ResolvedToolGroups,
  attached: readonly string[],
  seat: string,
): ToolGroupRow[] {
  return catalog.groups
    .filter(group => group.mode === 'on-demand' && group.enabled && groupAllowedForSeat(catalog, group, seat))
    .map(group => ({
      id: group.id,
      label: group.label,
      purpose: group.purpose,
      mode: group.mode,
      enabled: group.enabled,
      attached: attached.includes(group.id),
      members: [...group.members],
    }))
}

/**
 * Project every seat-visible group with its current state, including disabled
 * and static groups. The Remote settings surface uses this so an operator can
 * see why an on-demand group is unavailable; the model-facing list keeps
 * {@link toolGroupRows}'s enabled/on-demand filter.
 * @param catalog - the resolved catalog.
 * @param attached - the current attached group ids (on-demand only).
 * @param seat - the asking seat id.
 * @returns one row per seat-visible group in catalog order.
 */
export function toolGroupCatalogRows(
  catalog: ResolvedToolGroups,
  attached: readonly string[],
  seat: string,
): ToolGroupRow[] {
  return catalog.groups
    .filter(group => groupVisibleTo(group, seat) && groupAllowedForSeat(catalog, group, seat))
    .map(group => ({
      id: group.id,
      label: group.label,
      purpose: group.purpose,
      mode: group.mode,
      enabled: group.enabled,
      attached: group.mode === 'on-demand' && attached.includes(group.id),
      members: [...group.members],
    }))
}

/** Sort group ids by the stable catalog order (unknown ids last, lexical). */
function sortGroupIds(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort((left, right) => {
    const leftIndex = GROUP_ORDER.indexOf(left)
    const rightIndex = GROUP_ORDER.indexOf(right)
    if (leftIndex !== -1 && rightIndex !== -1) return leftIndex - rightIndex
    if (leftIndex !== -1) return -1
    if (rightIndex !== -1) return 1
    return left.localeCompare(right)
  })
}

/**
 * Council seat label prefixes that do not follow the `<seat> seat:` shape.
 * The spawning engine authors every one of these server-side (never model
 * input), so the mapping is the honest seat identity of the child.
 */
const COUNCIL_LABEL_SEATS: ReadonlyArray<readonly [RegExp, string]> = Object.freeze([
  [/^council chair:/i, 'chair'],
  [/^council referee:/i, 'referee'],
  [/^council broker:/i, 'broker'],
])

/**
 * The seat id a delegated child's `subagent/descriptor` label carries, when it
 * names one. `roundtable seat: pragmatist` → `pragmatist`; the council's
 * chair/referee/broker labels map to their seat ids. An unrecognized label
 * (generic delegation) answers undefined so the caller keeps the mount seat.
 * @param label - the descriptor label authored by the spawning tool.
 * @returns the lowercase seat id, or undefined when the label names none.
 */
export function seatOfDescriptorLabel(label: string | undefined): string | undefined {
  if (typeof label !== 'string') return undefined
  const trimmed = label.trim()
  if (trimmed === '') return undefined
  // The spawning engine labels debater seats `<council id> seat: <seat id>`.
  const seat = /^[a-z0-9][a-z0-9-]*\s+seat:\s*([a-z0-9][a-z0-9-]*)$/i.exec(trimmed)
  if (seat !== null && seat[1] !== undefined) return seat[1].toLowerCase()
  for (const [pattern, seatId] of COUNCIL_LABEL_SEATS) {
    if (pattern.test(trimmed)) return seatId
  }
  return undefined
}

/**
 * The delegated-role id a generic `<Role>: <description>` descriptor label
 * carries, when it names one (e.g. `Librarian: research X` → `librarian`).
 * Council seat labels and free-form labels answer undefined.
 * @param label - the descriptor label authored by the spawning tool.
 * @returns the lowercase leading role id, or undefined.
 */
export function descriptorRoleOf(label: string | undefined): string | undefined {
  if (typeof label !== 'string') return undefined
  const trimmed = label.trim()
  if (trimmed === '') return undefined
  if (/seat:/i.test(trimmed)) return undefined
  const match = /^([A-Za-z][A-Za-z0-9-]*):\s+\S/u.exec(trimmed)
  if (match === null || match[1] === undefined) return undefined
  return match[1].toLowerCase()
}

/**
 * Resolve the seat id a delegated child governs, using the catalog as the
 * data-driven allowlist for role seats: council labels resolve directly; a
 * generic `<Role>: …` label resolves to the role id only when some group names
 * that role in `seats` or `preAttach` (the research group for librarian and
 * explorer). Every other child falls back to the mount seat, so the Jarvis
 * seat policy still applies to Jarvis-owned roles such as errand/organizer.
 * @param label - the newest `subagent/descriptor` label, when any.
 * @param mountSeat - the preset seat that mounted the catalog.
 * @param catalog - the resolved catalog.
 * @returns the governing seat id.
 */
export function resolveDescriptorSeat(label: string | undefined, mountSeat: string, catalog: ResolvedToolGroups): string {
  const direct = seatOfDescriptorLabel(label)
  if (direct !== undefined) return direct
  const role = descriptorRoleOf(label)
  if (role !== undefined && catalog.groups.some(group => group.seats?.includes(role) === true || group.preAttach.includes(role))) {
    return role
  }
  return mountSeat
}

/**
 * Tool names the presentation transport owns. `tools.restrict()` refuses a
 * filter that names one, and the transport is inserted outside capability
 * filtering, so a group definition can never remove it.
 */
const RESERVED_PRESENTATION_NAMES: ReadonlySet<string> = new Set(['run_code'])

/**
 * The exact tool names the presentation filter must deny for one applied
 * attached set.
 *
 * The rule is deny-only and membership-driven: a name is denied ONLY when it
 * is a member of a disabled group, or of an enabled `on-demand` group that is
 * not attached. A tool belonging to no group — and the reserved presentation
 * transport — is never named here, so it stays present (fail open); only
 * explicit `on-demand` membership (or an operator disable) can remove a tool.
 * @param catalog - the resolved catalog.
 * @param attached - applied attached group ids.
 * @returns deny names in catalog order.
 */
/** Optional seat/roster context for {@link denyNames}. */
export interface DenyNamesOptions {
  /** Seat id: applies its policy (group toggles and `unlisted: deny`). */
  readonly seat?: string
  /** Live registry roster: required to expand pattern members and unlisted names. */
  readonly roster?: ReadonlySet<string>
}

/** The meta-tool is never group-filtered, even for an `unlisted: deny` seat. */
const META_TOOL_EXEMPT: ReadonlySet<string> = new Set(['tool_groups'])

export function denyNames(
  catalog: ResolvedToolGroups,
  attached: ReadonlySet<string>,
  options: DenyNamesOptions = {},
): string[] {
  const seat = options.seat
  const roster = options.roster
  const policy = seat === undefined ? undefined : catalog.seatPolicies.get(seat)
  const denied: string[] = []
  const seen = new Set<string>()
  const add = (name: string): void => {
    if (seen.has(name) || RESERVED_PRESENTATION_NAMES.has(name)) return
    seen.add(name)
    denied.push(name)
  }
  const groupHidden = (group: ToolGroupDefinition): boolean => {
    if (!group.enabled || (group.mode === 'on-demand' && !attached.has(group.id))) return true
    if (policy !== undefined && !groupAllowedForSeat(catalog, group, seat)) return true
    return false
  }
  const allowed = new Set<string>()
  for (const group of catalog.groups) {
    const hidden = groupHidden(group)
    for (const member of group.members) {
      const names = expandMember(member, roster)
      if (hidden) for (const name of names) add(name)
      else for (const name of names) allowed.add(name)
    }
  }
  if (policy?.unlisted === 'deny' && roster !== undefined && roster.size > 0) {
    for (const name of [...roster].sort()) {
      if (allowed.has(name) || META_TOOL_EXEMPT.has(name)) continue
      add(name)
    }
  }
  return denied
}

/** One attach/detach decision. */
export type GroupActionPlan =
  | { readonly ok: true; readonly attached: readonly string[] }
  | { readonly ok: false; readonly reason: string }

/**
 * Decide one attach/detach against the current applied set without mutating
 * anything. Every refusal carries the reason the model reads.
 * @param catalog - the resolved catalog.
 * @param attached - applied attached group ids.
 * @param action - `attach` or `detach`.
 * @param groupId - the group the action names.
 * @param seat - the asking seat id; a seat-restricted group refuses other seats.
 * @returns the post-action attached set, or a refusal reason.
 */
export function planGroupAction(
  catalog: ResolvedToolGroups,
  attached: ReadonlySet<string>,
  action: 'attach' | 'detach',
  groupId: string,
  seat?: string,
): GroupActionPlan {
  const legacyTargets = catalog.byId.get(groupId) === undefined ? LEGACY_GROUP_ALIASES[groupId] : undefined
  if (legacyTargets !== undefined) {
    if (legacyTargets.length === 1) {
      groupId = legacyTargets[0]!
    } else if (action === 'attach') {
      let current = new Set(attached)
      let changed = false
      for (const target of legacyTargets) {
        const plan = planGroupAction(catalog, current, 'attach', target, seat)
        if (plan.ok) {
          current = new Set(plan.attached)
          changed = true
        } else if (!plan.reason.includes('is already attached')) {
          return plan
        }
      }
      return changed
        ? { ok: true, attached: sortGroupIds(current) }
        : { ok: false, reason: `tool group "${groupId}" is already attached` }
    } else {
      let current = new Set(attached)
      let changed = false
      for (const target of legacyTargets) {
        if (!current.has(target)) continue
        const plan = planGroupAction(catalog, current, 'detach', target, seat)
        if (!plan.ok) return plan
        current = new Set(plan.attached)
        changed = true
      }
      return changed
        ? { ok: true, attached: sortGroupIds(current) }
        : { ok: false, reason: `tool group "${groupId}" is not attached` }
    }
  }
  const group = catalog.byId.get(groupId)
  if (group === undefined) {
    const known = catalog.groups.map(candidate => candidate.id).join(', ')
    return { ok: false, reason: `unknown tool group "${groupId}" (known: ${known})` }
  }
  if (!groupVisibleTo(group, seat)) {
    return { ok: false, reason: `tool group "${groupId}" is reserved for the ${(group.seats ?? []).join('/')} seat` }
  }
  if (!groupAllowedForSeat(catalog, group, seat)) {
    return { ok: false, reason: `tool group "${groupId}" is turned off for the ${seat ?? 'current'} seat` }
  }
  if (!group.enabled) {
    return { ok: false, reason: `tool group "${groupId}" is disabled by the operator` }
  }
  if (group.mode === 'static') {
    return { ok: false, reason: `tool group "${groupId}" is always on; there is nothing to ${action}` }
  }
  if (action === 'attach') {
    if (attached.has(groupId)) return { ok: false, reason: `tool group "${groupId}" is already attached` }
    return { ok: true, attached: sortGroupIds([...attached, groupId]) }
  }
  if (!attached.has(groupId)) return { ok: false, reason: `tool group "${groupId}" is not attached` }
  return { ok: true, attached: sortGroupIds([...attached].filter(id => id !== groupId)) }
}

/**
 * Render the model-facing menu for the enabled on-demand groups. Static groups
 * are always present and need no menu entry; disabled groups are not offered.
 * A seat-restricted group the seat cannot attach still gets one notice line
 * naming the family and its owning seat, with no attach state and no attach
 * affordance, so the model is aware of every family it cannot use.
 * @param catalog - the resolved catalog.
 * @param attached - the attached group ids the current tool block reflects.
 * @param pending - attached group ids whose change lands at the next turn.
 * @param seat - the seat the menu renders for; omitted means an unknown seat,
 *   which sees only unrestricted groups plus the notices.
 * @returns the menu section text (empty when no on-demand group is available).
 */
export function renderMenuText(
  catalog: ResolvedToolGroups,
  attached: ReadonlySet<string>,
  pending: readonly string[] = [],
  seat?: string,
): string {
  const pendingSet = new Set(pending)
  const lines: string[] = []
  for (const group of catalog.groups) {
    if (group.mode !== 'on-demand' || !group.enabled) continue
    if (!groupVisibleTo(group, seat)) {
      // A seat with an explicit policy (the Jarvis seat) sees only the groups
      // it allows; other seats keep the one-line family notice.
      if (seat === undefined || !catalog.seatPolicies.has(seat)) {
        const owner = (group.seats ?? [])
          .map(seatId => seatId.charAt(0).toUpperCase() + seatId.slice(1))
          .join('/')
        lines.push(`- ${group.id} — ${owner}-seat-only family (${String(group.members.length)} tools)`)
      }
      continue
    }
    if (!groupAllowedForSeat(catalog, group, seat)) continue
    const state = pendingSet.has(group.id)
      ? 'attached — applies from the next model step'
      : attached.has(group.id) ? 'attached' : 'not attached'
    lines.push(`- ${group.id} — ${group.purpose} (${String(group.members.length)} tools, ${state})`)
  }
  if (lines.length === 0) return ''
  return [
    'Tool groups — extra tool families stay off until attached. Call tool_groups with action "attach" and the group id to add one; its tools appear in your tool list from the next model step in the same turn. Detach the same way when a family is no longer needed.',
    ...lines,
  ].join('\n')
}
