/**
 * Derives the workspace browser tree from caller-projected Workspace and
 * Session order. Every Session outside a Workspace trails in one collapsed
 * "Other sessions" group; only the selected blank Session remains visible.
 */
import {
  type SessionListState, type SessionSearchResultItem, type SessionSearchResultSummary,
  type SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { selectSessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {
  SessionStatus, SessionStatusSnapshot,
} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { TextSearchIndex, type SearchKeys } from '@deepseek-ai/dsh-util-text-search'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { workspaceTitleOf } from '@deepseek-ai/dsh-util-workspace-path'

/** Group key for Sessions outside every Workspace. */
export const UNGROUPED_KEY = ''

/** Group-key prefix for one virtual folder bucket of Ungrouped Sessions sharing a cwd. */
export const VIRTUAL_CWD_PREFIX = 'cwd:'

/**
 * Stable group key for the virtual folder holding every unaccounted Session
 * whose cwd is `cwd`. Trailing separators are normalized so `/a/b` and
 * `/a/b/` share one bucket.
 * @param cwd - Session working directory.
 * @returns the `cwd:`-prefixed group key.
 */
export function virtualCwdKey(cwd: string): string {
  return `${VIRTUAL_CWD_PREFIX}${folderPath(cwd)}`
}

/**
 * Whether a group key names a virtual cwd folder rather than a real Workspace.
 * @param key - group key.
 * @returns true for {@link VIRTUAL_CWD_PREFIX} keys.
 */
export function isVirtualGroupKey(key: string): boolean {
  return key.startsWith(VIRTUAL_CWD_PREFIX)
}

/**
 * Shorten a Host path for a virtual folder label: a POSIX path under the
 * account home renders with `~`; Windows paths are accepted too.
 * @param cwd - directory path.
 * @param home - Host account home, when known.
 * @returns the shortened path, or the path itself.
 */
export function shortenCwd(cwd: string, home: string | undefined): string {
  if (cwd === '') return cwd
  if (home !== undefined && home !== '') {
    const root = folderPath(home)
    const child = folderPath(cwd)
    if (child === root) return '~'
    if (child.startsWith(`${root}/`)) return `~/${child.slice(root.length + 1)}`
  }
  return cwd
}

/**
 * Resolve the Workspace browser group that owns one Session.
 * @param workspaces - authoritative Workspace membership.
 * @param sessionId - Session whose browser group is required.
 * @returns owning Workspace id, or {@link UNGROUPED_KEY} when no Workspace accounts for it.
 */
export function owningGroupKey(
  workspaces: readonly WorkspaceView[],
  sessionId: SessionId,
): string {
  return (workspaces.find(workspace => workspace.sessionIds.includes(sessionId))
    ?.workspaceId as string | undefined) ?? UNGROUPED_KEY
}

/** Pending interaction kinds with dedicated Workspace-row presentation. */
export type SessionPendingInteractionStatus = 'approval' | 'plan-review' | 'question'
type SessionStatuses = SessionStatusSnapshot

/** Active quota-reset wait facts carried onto a Session row. */
export interface SessionQuotaWaitNode {
  readonly provider?: string
  readonly model?: string
  readonly resetAt: number
  readonly windowMinutes?: number
}

function quotaWaitNode(status: SessionStatus | undefined): SessionQuotaWaitNode | undefined {
  const wait = status?.quotaWait
  if (wait === undefined) return undefined
  return {
    ...wait.provider === undefined ? {} : { provider: wait.provider },
    ...wait.model === undefined ? {} : { model: wait.model },
    resetAt: wait.resetAt,
    ...wait.windowMinutes === undefined ? {} : { windowMinutes: wait.windowMinutes },
  }
}

function mainSessionId(list: SessionListState): SessionId | undefined {
  return Object.values(list.byId)
    .find(session => (session.retainedBy.mainView ?? 0) > 0)?.id
}

/** One top-level session row in a group or the flat list. */
export interface SessionNode {
  id: SessionId
  /** Stored title, or empty; the renderer localizes blank and unnamed row labels. */
  title: string
  /** The provisional blank session (renderer shows the localized New Session title). */
  blank: boolean
  /** A Session-scoped UI consumer is awaiting this user. */
  pendingInteraction?: SessionPendingInteractionStatus
  /** Active deterministic quota-reset wait, when the Session is parked. */
  quotaWait?: SessionQuotaWaitNode
  running: boolean
  /** Running direct children in the loaded subagent catalog. */
  runningSubagentCount: number
  /** Host-confirmed unread completion or explicit unread mark. */
  completed: boolean
  /** Latest unread completion ended with an execution error. */
  failed: boolean
  /** In the registry-global pin set: leads its section, reorderable only among pinned rows. */
  pinned: boolean
  /** In the registry-global archive set: shown grayed in place and not openable. */
  archived: boolean
  updatedAt: number
  /** Workspace root the Session works in; absent when the Host reports none or an empty path. */
  cwd?: string
  /** Peer devices whose agents prompted this Session; renders a compact badge. */
  peerParticipants?: readonly string[]
}

/** Session order selected by the Workspace browser. */
export type SessionOrderBy = 'manual' | 'updated'

/** One workspace group section: header row facts + visible top-level session rows. */
export interface GroupNode {
  /** Group key: the workspace id, {@link UNGROUPED_KEY}, or a virtual `cwd:` key. */
  key: string
  /** Backing Workspace id; absent for the ungrouped bucket and virtual cwd folders. */
  workspaceId: WorkspaceId | undefined
  cwd: string | undefined
  /** Workspace creation time (epoch ms); absent for ungrouped and virtual groups. */
  createdAt: number | undefined
  label: string
  /** True for the synthetic Other group (Sessions outside every Workspace). */
  virtual?: boolean
  /** Total visible sessions in the group. */
  sessionCount: number
  expanded: boolean
  /** The group contains the selected session (active folder tint; supplied here so the renderer never scans). */
  containsCurrent: boolean
  /** Visible session rows (empty while the group is folded). */
  sessions: readonly SessionNode[]
}

/** One flat search row combining list metadata with an optional content match. */
export interface SearchResultNode {
  id: SessionId
  title: string
  workspace: string
  /** A Session-scoped UI consumer is awaiting this user. */
  pendingInteraction?: SessionPendingInteractionStatus
  /** Active deterministic quota-reset wait, when the Session is parked. */
  quotaWait?: SessionQuotaWaitNode
  running: boolean
  /** Running direct children in the loaded subagent catalog. */
  runningSubagentCount: number
  /** Host-confirmed unread completion or explicit unread mark. */
  completed: boolean
  /** Latest unread completion ended with an execution error. */
  failed: boolean
  /** In the registry-global archive set: shown grayed and not openable. */
  archived: boolean
  snippet?: string
}

/** Bounded merged search projection plus the refine-query hint bit. */
export interface SearchResultSet {
  items: readonly SearchResultNode[]
  hasMore: boolean
}

/** Viewing state consumed by the derivation. */
export interface TreeView {
  expandedGroups: readonly string[]
  /** Browser-local order for Sessions without a backing Workspace account. */
  ungroupedOrder?: readonly string[]
  /**
   * Host aggregate counts keyed by normalized cwd. The Other group total uses
   * this aggregate so it paints before every member row has been paged in.
   */
  cwdCounts?: Readonly<Record<string, number>>
}

interface Group {
  key: string
  workspaceId: WorkspaceId | undefined
  cwd: string | undefined
  createdAt: number | undefined
  label: string
  sessions: SessionSummary[]
  /** Host-reported member count for a virtual folder, when known. */
  reportedCount?: number
}

/**
 * Directory display label: basename of the path (both separators accepted).
 * Ungrouped-bucket fallback for surfaces without a workspace title.
 * @param cwd - directory path, or undefined for the ungrouped bucket.
 * @returns basename, the raw cwd when it has no basename, or an empty ungrouped marker.
 */
export function workspaceLabel(cwd: string | undefined): string {
  if (cwd === undefined || cwd === '') return ''
  const base = workspaceTitleOf(cwd)
  return base !== '' ? base : cwd
}

/**
 * Project known account members by current Session recency.
 * @param sessionIds - authoritative account membership.
 * @param summaries - current Session summaries; members without a summary are omitted until it arrives.
 * @returns known members newest first, with Session identity as the deterministic tie-break.
 */
export function orderByRecency(
  sessionIds: readonly SessionId[],
  summaries: SessionListState['byId'],
): SessionId[] {
  return sessionIds.flatMap((id) => {
    const summary = summaries[id]
    if (summary === undefined) return []
    return [{ id, rank: summary.updatedAt }]
  })
    .sort((a, b) => {
      if (a.rank !== b.rank) return b.rank - a.rank
      return a.id < b.id ? -1 : 1
    })
    .map(member => member.id)
}

/**
 * Reconcile a browser-local manual order with current account membership.
 * Saved entries retain their relative order; new ordinary members follow them by recency.
 * @param memberIds - authoritative account membership.
 * @param savedOrder - previously saved browser-local order.
 * @param summaries - current Session metadata; unknown new members wait for their summaries.
 * @param rowState - global pin and archive membership; only account members can supplement the order.
 * @returns saved relative positions plus missing members ordered by pin, recency, and archive status.
 */
export function reconcileManualOrder(
  memberIds: readonly SessionId[],
  savedOrder: readonly string[] | undefined,
  summaries: SessionListState['byId'],
  rowState?: Pick<SessionRowState, 'pinnedSessionIds' | 'archivedSessionIds'>,
): SessionId[] {
  const members = new Map(memberIds.map(id => [id as string, id]))
  const included = new Set<string>()
  const ordered: SessionId[] = []
  for (const key of savedOrder ?? []) {
    const id = members.get(key)
    if (id === undefined || included.has(key)) continue
    ordered.push(id)
    included.add(key)
  }
  const archived = new Set(rowState?.archivedSessionIds)
  const pins: SessionId[] = []
  for (const sessionId of rowState?.pinnedSessionIds ?? []) {
    const id = members.get(sessionId)
    if (id === undefined || included.has(id) || archived.has(id) || summaries[id] === undefined) continue
    pins.push(id)
    included.add(id)
  }
  const ordinary: SessionId[] = []
  const archives: SessionId[] = []
  for (const id of orderByRecency([...members.values()].filter(id => !included.has(id)), summaries)) {
    if (archived.has(id)) archives.push(id)
    else ordinary.push(id)
  }
  return [...pins, ...ordered, ...ordinary, ...archives]
}

/**
 * Keep the selected provisional New Session ahead of either base order.
 * @param order - recency or reconciled manual order.
 * @param currentBlank - selected blank Session in this account, when present.
 * @returns a copy with the selected blank first and no duplicate slot.
 */
export function pinCurrentBlank(
  order: readonly SessionId[],
  currentBlank: SessionId | undefined,
): SessionId[] {
  if (currentBlank === undefined) return [...order]
  return [currentBlank, ...order.filter(id => id !== currentBlank)]
}

/**
 * Archived-row visibility choice: the default hides archived rows, `show`
 * mixes them into their kept slots, and `only` restricts the view (and
 * search) to archived rows.
 */
export type ArchivedFilter = 'default' | 'show' | 'only'

/**
 * Ordinary sessions are visible; among blank sessions, only the current one
 * is visible. Subagent children use their parent header catalog; archived
 * sessions follow the archived filter, while their accounting slots remain
 * either way so unarchiving restores position.
 */
function sessionVisible(
  session: SessionSummary,
  current: SessionId | undefined,
  archived: ReadonlySet<SessionId>,
  archivedFilter: ArchivedFilter,
): boolean {
  if (session.origin === 'subagent') return false
  if (session.blank && session.id !== current) return false
  switch (archivedFilter) {
    case 'default':
      return !archived.has(session.id)
    case 'show':
      return true
    case 'only':
      return archived.has(session.id)
    /* v8 ignore next 2 -- closed-union backstop; only reached if the filter is forged */
    default:
      return assertNever(archivedFilter)
  }
}

/** Registry-global row state consumed by every tree derivation. */
export interface SessionRowState {
  /** Registry-global pin ids; pinned rows lead their section in the local order. */
  pinnedSessionIds: readonly SessionId[]
  /** Archive set; members keep their slots and show grayed while visible. */
  archivedSessionIds: readonly SessionId[]
  /** Archived-row visibility choice applied to lists and search alike. */
  archivedFilter: ArchivedFilter
}

/**
 * Keep the visible New Session placeholder first, then partition pinned and
 * ordinary rows without changing either partition's caller order.
 */
function sectionMembers(
  members: readonly SessionSummary[],
  pinned: ReadonlySet<SessionId>,
  archived: ReadonlySet<SessionId>,
): SessionSummary[] {
  const placeholders: SessionSummary[] = []
  const leading: SessionSummary[] = []
  const rest: SessionSummary[] = []
  for (const member of members) {
    if (member.blank) placeholders.push(member)
    else if (!archived.has(member.id) && pinned.has(member.id)) leading.push(member)
    else rest.push(member)
  }
  return [...placeholders, ...leading, ...rest]
}

/**
 * A blank session is the selected Workspace's provisional New Session row;
 * its canonical title never enters search (blank rows are query-excluded)
 * and the renderer localizes its display label. Unnamed history also yields an
 * empty title for localization and does not match a directory-name title search.
 */
function sessionTitle(session: SessionSummary): string {
  return session.blank ? '' : (session.title?.trim() ?? '')
}

/** Build one group without projecting session lineage into presentation. */
function buildGroup(
  key: string,
  workspaceId: WorkspaceId | undefined,
  cwd: string | undefined,
  createdAt: number | undefined,
  label: string,
  members: readonly SessionSummary[],
  reportedCount?: number,
): Group {
  return {
    key, workspaceId, cwd, createdAt, label, sessions: [...members],
    ...(reportedCount === undefined ? {} : { reportedCount }),
  }
}

/**
 * Read what one group's scoped Host window says about its size under the
 * active archive filter.
 * @param list - Session list carrying the scoped windows.
 * @param key - Workspace id, or the Ungrouped key.
 * @param archivedFilter - active archive filter.
 * @returns undefined when no window answers for this filter; otherwise the Host
 *   total while older rows are unloaded, or no total once every row is loaded
 *   and the live rows themselves are the count.
 */
function scopedCount(
  list: SessionListState,
  key: string,
  archivedFilter: ArchivedFilter,
): { readonly total?: number } | undefined {
  const window = list.workspaceWindows?.[key]
  const requested = archivedFilter === 'default' ? 'exclude' : archivedFilter === 'only' ? 'only' : 'include'
  if (window?.total === undefined || window.archived !== requested) return undefined
  return window.hasMore ? { total: window.total } : {}
}

/** Apply a stored Ungrouped order and append newly loose Sessions by recency. */
function orderedUngrouped(
  members: readonly SessionSummary[],
  stored: readonly string[] | undefined,
  summaries: SessionListState['byId'],
): SessionSummary[] {
  const byId = new Map(members.map(session => [session.id as string, session]))
  const ids = stored === undefined
    ? orderByRecency(members.map(session => session.id), summaries)
    : reconcileManualOrder(members.map(session => session.id), stored, summaries)
  return ids.flatMap((id) => {
    const session = byId.get(id)
    /* v8 ignore next -- ids are projected exclusively from the members used to build byId. */
    return session === undefined ? [] : [session]
  })
}

/**
 * Group Sessions by Workspace: one group per caller-ordered entity, with
 * members resolved from caller-ordered sessionIds.
 *
 * A Session whose cwd exactly equals a registered Workspace root is shown
 * under that Workspace even when the registry does not list it as a member.
 * This is a display-only projection — nothing is written — and it fixes the
 * bare `~` bucket that used to sit beside the Workspace that owns `/home/adam`.
 * Every other Session outside a Workspace lands in the single Other group,
 * ordered newest-first (or by the browser-local Ungrouped order). The Other
 * group total uses the Host `cwdCounts` aggregate so it paints before its
 * member rows are paged in.
 */
function groupByWorkspace(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  archived: ReadonlySet<SessionId>,
  archivedFilter: ArchivedFilter,
  ungroupedOrder: readonly string[] | undefined,
  cwdCounts: Readonly<Record<string, number>> | undefined,
): Group[] {
  const current = mainSessionId(list)
  const groups: Group[] = []
  const accounted = new Set<SessionId>()
  const groupByPath = new Map<string, Group>()
  for (const workspace of workspaces) {
    const members: SessionSummary[] = []
    for (const id of workspace.sessionIds) {
      const summary = list.byId[id]
      if (summary === undefined) continue // account may lead the list pull; the row appears when the summary lands
      accounted.add(id)
      if (!sessionVisible(summary, current, archived, archivedFilter)) continue
      members.push(summary)
    }
    // The archived-only view lists archives, not the Workspace inventory, so
    // a Workspace without archived Sessions contributes no group. With scoped
    // Host windows, keep it until its window proves the filter has no rows so
    // an older archived page can still be requested.
    if (archivedFilter === 'only' && members.length === 0) {
      const windowState = list.workspaceWindows?.[workspace.workspaceId]
      const keepForWindow = list.workspaceWindows !== undefined
        && (windowState === undefined || windowState.archived !== 'only'
          || windowState.total === undefined || windowState.total > 0)
      if (!keepForWindow) continue
    }
    // The Host root-cwd aggregate makes the header count truthful for the
    // Sessions that display-attach to this Workspace (a large `adam` root) even
    // before their rows page in; `max` avoids double-counting the loaded set.
    const rootAggregate = cwdCounts?.[folderPath(workspace.path)]
    const scoped = scopedCount(list, workspace.workspaceId, archivedFilter)
    const group = buildGroup(
      workspace.workspaceId, workspace.workspaceId, workspace.path,
      Date.parse(workspace.createdAt), workspace.title, members,
      scoped === undefined
        ? (rootAggregate === undefined ? undefined : Math.max(rootAggregate, members.length))
        : scoped.total,
    )
    groups.push(group)
    groupByPath.set(folderPath(workspace.path), group)
  }
  const stray = list.ids
    .map(id => list.byId[id])
    .filter((s): s is SessionSummary =>
      s !== undefined && !accounted.has(s.id) && sessionVisible(s, current, archived, archivedFilter))
  // Partition the strays: an exact Workspace-root cwd display-attaches to that
  // Workspace; everything else is Other.
  const other: SessionSummary[] = []
  const attached = new Map<Group, SessionSummary[]>()
  for (const session of stray) {
    const cwd = session.cwd
    if (cwd !== undefined && cwd !== '') {
      const owner = groupByPath.get(folderPath(cwd))
      if (owner !== undefined) {
        const bucket = attached.get(owner)
        if (bucket === undefined) attached.set(owner, [session])
        else bucket.push(session)
        continue
      }
    }
    other.push(session)
  }
  // Display-attached strays follow the Workspace's authoritative members,
  // newest first, without joining its persisted order.
  for (const [group, extra] of attached) {
    group.sessions.push(...orderedUngrouped(extra, ungroupedOrder, list.byId))
  }
  // Other total: the catalog-wide aggregate minus cwds owned by a Workspace
  // root, plus loaded cwd-less rows the aggregate cannot know. This is
  // best-effort (the aggregate does not distinguish Workspace members whose
  // cwd is a subdirectory) but it paints a useful total before paging.
  const workspacePaths = new Set(workspaces.map(workspace => folderPath(workspace.path)))
  let aggregate = 0
  for (const [cwd, count] of Object.entries(cwdCounts ?? {})) {
    if (workspacePaths.has(cwd)) continue
    aggregate += count
  }
  const cwdless = other.reduce((sum, session) => sum + (session.cwd === undefined || session.cwd === '' ? 1 : 0), 0)
  const otherScoped = scopedCount(list, UNGROUPED_KEY, archivedFilter)
  const otherRemains = otherScoped === undefined ? aggregate > 0 : (otherScoped.total ?? 0) > 0
  if (other.length > 0 || otherRemains) {
    groups.push(buildGroup(
      UNGROUPED_KEY,
      undefined,
      undefined,
      undefined,
      '',
      orderedUngrouped(other, ungroupedOrder, list.byId),
      otherScoped === undefined ? Math.max(aggregate + cwdless, other.length) : otherScoped.total,
    ))
  }
  return groups
}

/** Keep navigation presentation independent from domain-owned interaction objects. */
function visiblePendingKind(kind: string | undefined): SessionPendingInteractionStatus | undefined {
  switch (kind) {
    case 'approval':
    case 'plan-review':
    case 'question':
      return kind
    default:
      return undefined
  }
}

function runningChildCount(
  list: SessionListState,
  parentId: SessionId,
  statuses: SessionStatuses,
  projectionValues?: Readonly<Partial<SessionSummary['projectionValues']>>,
): number {
  const catalog = list.projectionsBySession[parentId]?.values.subagentCatalog
    ?? projectionValues?.subagentCatalog
  return catalog?.reduce(
    (count, child) => count + ((statuses.get(child.id)?.running ?? list.byId[child.id]?.running) === true ? 1 : 0),
    0,
  ) ?? 0
}

function sessionNode(
  s: SessionSummary,
  list: SessionListState,
  statuses: SessionStatuses,
  pinned: ReadonlySet<SessionId>,
  archived: ReadonlySet<SessionId>,
): SessionNode {
  const status = statuses.get(s.id)
  const pendingInteraction = visiblePendingKind(status?.pendingInteraction?.kind)
  const quotaWait = quotaWaitNode(status)
  // Rows show the checkout the Session works in; grouping stays with the header's original project.
  const root = selectSessionDirectory(list, s.id)
  return {
    id: s.id,
    title: sessionTitle(s),
    blank: s.blank,
    ...(quotaWait === undefined ? {} : { quotaWait }),
    running: status?.running ?? s.running,
    runningSubagentCount: runningChildCount(list, s.id, statuses),
    completed: status?.completionUnread === true,
    failed: status?.completionFailed === true,
    pinned: !archived.has(s.id) && pinned.has(s.id),
    archived: archived.has(s.id),
    updatedAt: s.updatedAt,
    ...(root === undefined || root === '' ? {} : { cwd: root }),
    ...(s.peerParticipants === undefined || s.peerParticipants.length === 0
      ? {} : { peerParticipants: s.peerParticipants }),
    ...(pendingInteraction === undefined ? {} : { pendingInteraction }),
  }
}

/**
 * Derive the workspace browser groups with every session as a top-level row.
 *
 * Every group shows, except that the archived-only filter drops groups
 * without visible members; sessions populate under expanded groups with
 * pinned rows leading in the selected local order. Blank sessions are
 * excluded except for the selected provisional New Session row; archived
 * sessions keep their slots and appear per the archived filter. Content
 * search lives outside this derivation (see {@link deriveSearchResults}).
 * @param list - sessions list snapshot (`mainView` retention feeds containsCurrent).
 * @param workspaces - real Workspaces in Host group order with caller-projected Session order.
 * @param rowState - registry-global pin and archive sets plus the archived filter.
 * @param statuses - unified UI status by Session.
 * @param view - local expansion arrays.
 * @returns group sections in render order.
 */
export function deriveGroups(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  rowState: SessionRowState,
  statuses: SessionStatuses,
  view: TreeView,
): GroupNode[] {
  const archived = new Set(rowState.archivedSessionIds)
  const pinned = new Set(rowState.pinnedSessionIds)
  const expandedGroups = new Set(view.expandedGroups)
  const current = mainSessionId(list)
  // Every Session outside a Workspace belongs to the single Other group; an
  // exact Workspace-root cwd is display-attached there, so the owner lookup is
  // the Workspace membership only.
  const currentGroup = current === undefined
    ? undefined
    : (workspaces.find(workspace => workspace.sessionIds.includes(current))?.workspaceId
      ?? UNGROUPED_KEY)
  const groups: GroupNode[] = []
  for (const g of groupByWorkspace(
    list, workspaces, archived, rowState.archivedFilter, view.ungroupedOrder, view.cwdCounts,
  )) {
    const expanded = expandedGroups.has(g.key)
    groups.push({
      key: g.key,
      workspaceId: g.workspaceId,
      cwd: g.cwd,
      createdAt: g.createdAt,
      label: g.label,
      // Synthetic (non-Workspace) groups: today only the Other group.
      virtual: g.workspaceId === undefined,
      sessionCount: g.reportedCount ?? g.sessions.length,
      expanded,
      containsCurrent: g.key === currentGroup,
      sessions: expanded
        ? sectionMembers(g.sessions, pinned, archived)
          .map(session => sessionNode(session, list, statuses, pinned, archived))
        : [],
    })
  }
  return groups
}

/**
 * Select complete flat-list membership, independently of archive visibility.
 * @param list - sessions list snapshot.
 * @returns known ordinary Session ids, including archives and only the current blank.
 */
export function sessionMemberIds(list: SessionListState): SessionId[] {
  return visibleSessionIds(list, [], 'show')
}

/**
 * Select visible flat-list members without deriving row presentation or ordering.
 * @param list - sessions list snapshot.
 * @param archivedSessionIds - registry-global archive set.
 * @param archivedFilter - archived-row visibility choice.
 * @returns known visible Session ids in list order, including ordinary forks and only the current blank.
 */
export function visibleSessionIds(
  list: SessionListState,
  archivedSessionIds: readonly SessionId[],
  archivedFilter: ArchivedFilter,
): SessionId[] {
  const archived = new Set(archivedSessionIds)
  const current = mainSessionId(list)
  return list.ids.filter((id) => {
    const s = list.byId[id]
    return s !== undefined && sessionVisible(s, current, archived, archivedFilter)
  })
}

/**
 * Derive flat rows from the browser's complete ordered Session ids, with
 * pinned rows fronted ahead of the supplied order.
 * @param list - sessions list snapshot used to select the ids.
 * @param sessionIds - complete account members in the selected order, including hidden archives.
 * @param rowState - registry-global pin and archive sets plus the archived filter.
 * @param statuses - unified UI status by Session.
 * @returns flat rows in sectioned order with current status indicators.
 */
export function deriveFlat(
  list: SessionListState,
  sessionIds: readonly SessionId[],
  rowState: SessionRowState,
  statuses: SessionStatuses,
): SessionNode[] {
  const archived = new Set(rowState.archivedSessionIds)
  const pinned = new Set(rowState.pinnedSessionIds)
  const current = mainSessionId(list)
  const members = sessionIds.flatMap((id) => {
    const session = list.byId[id]
    return session !== undefined && sessionVisible(session, current, archived, rowState.archivedFilter)
      ? [session]
      : []
  })
  return sectionMembers(members, pinned, archived)
    .map(session => sessionNode(session, list, statuses, pinned, archived))
}

/** Display label of each Session's Workspace: its first Workspace's title, else its cwd label. */
function workspaceLabels(
  workspaces: readonly WorkspaceView[],
): (summary: { id: SessionId; cwd?: string | undefined; workspaceTitle?: string | undefined }) => string {
  const workspaceBySession = new Map<SessionId, string>()
  for (const workspace of workspaces) {
    for (const sessionId of workspace.sessionIds) {
      if (!workspaceBySession.has(sessionId)) workspaceBySession.set(sessionId, workspace.title)
    }
  }
  return summary => workspaceBySession.get(summary.id) ?? summary.workspaceTitle ?? workspaceLabel(summary.cwd)
}

/**
 * Search index over the Sessions sidebar search can show, newest first: title
 * and Workspace match fuzzily, the Session id as a substring. Blank placeholders
 * are left out because their canonical title displays localized.
 * @param list - session metadata authority.
 * @param workspaces - Workspace membership and display labels.
 * @param archivedSessionIds - registry-global archive set (members match per the archived filter).
 * @param archivedFilter - archived-row visibility choice; search follows it.
 * @param previous - the index of an earlier list; its prepared titles, labels, and ids are reused.
 * @returns the index {@link deriveSearchResults} searches.
 */
export function sessionSearchIndex(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  archivedSessionIds: readonly SessionId[],
  archivedFilter: ArchivedFilter,
  previous?: TextSearchIndex<SessionSummary>,
): TextSearchIndex<SessionSummary> {
  const archived = new Set(archivedSessionIds)
  const current = mainSessionId(list)
  const labelOf = workspaceLabels(workspaces)
  const visible = list.ids.filter((id) => {
    const summary = list.byId[id]
    return summary !== undefined && !summary.blank && sessionVisible(summary, current, archived, archivedFilter)
  })
  const sessions = orderByRecency(visible, list.byId).map(id => list.byId[id] as SessionSummary)
  const keys = (summary: SessionSummary): SearchKeys => ({ fuzzy: [sessionTitle(summary), labelOf(summary)], substring: [summary.id] })
  return previous === undefined ? new TextSearchIndex(sessions, keys) : previous.update(sessions, keys)
}

/**
 * Merge immediate title/Workspace/Session id fuzzy matches with ranked Host content
 * matches. Local rows lead best match first, newest first among equal matches;
 * content-only rows retain backend order, and duplicate sessions receive the
 * backend snippet in place.
 * @param list - session metadata authority.
 * @param workspaces - Workspace membership and display labels.
 * @param query - caller text; surrounding whitespace is ignored.
 * @param archivedSessionIds - registry-global archive set (members match per the archived filter).
 * @param archivedFilter - archived-row visibility choice; search follows it.
 * @param statuses - unified UI status by Session.
 * @param content - ranked Host content-search page.
 * @param limit - protocol-owned maximum merged row count.
 * @param index - {@link sessionSearchIndex} of the same list, Workspaces, and archive choice.
 * @returns bounded deduplicated flat rows and a refine-query hint bit.
 */
export function deriveSearchResults(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  query: string,
  archivedSessionIds: readonly SessionId[],
  archivedFilter: ArchivedFilter,
  statuses: SessionStatuses,
  content: { items: readonly SessionSearchResultItem[]; hasMore: boolean },
  limit: number,
  index: TextSearchIndex<SessionSummary>,
): SearchResultSet {
  if (query.trim() === '') return { items: [], hasMore: false }
  const archived = new Set(archivedSessionIds)
  const labelOf = workspaceLabels(workspaces)
  const contentBySession = new Map<SessionId, SessionSearchResultItem>()
  const remoteBySession = new Map<SessionId, SessionSearchResultItem>()
  for (const item of content.items) {
    if (!remoteBySession.has(item.sessionId)) remoteBySession.set(item.sessionId, item)
    if (item.match !== 'metadata' && item.snippet !== '' && !contentBySession.has(item.sessionId)) {
      contentBySession.set(item.sessionId, item)
    }
  }

  const orderedLocal = index.search(query)

  const ordered: Array<
    | { readonly kind: 'listed'; readonly summary: SessionSummary }
    | { readonly kind: 'remote'; readonly summary: SessionSearchResultSummary }
  > = []
  const included = new Set<SessionId>()
  const includeListed = (summary: SessionSummary): void => {
    if (included.has(summary.id)) return
    included.add(summary.id)
    ordered.push({ kind: 'listed', summary })
  }
  const includeRemote = (summary: SessionSearchResultSummary): void => {
    if (included.has(summary.sessionId)) return
    included.add(summary.sessionId)
    ordered.push({ kind: 'remote', summary })
  }
  for (const summary of orderedLocal) includeListed(summary)
  for (const item of content.items) {
    const listed = list.byId[item.sessionId]
    if (listed !== undefined) {
      if (!listed.blank && searchRowVisible(listed.origin, archived.has(listed.id), archivedFilter)) {
        includeListed(listed)
      }
      continue
    }
    const summary = item.summary
    if (summary === undefined || summary.blank) continue
    if (!searchRowVisible(summary.origin, archived.has(summary.sessionId), archivedFilter)) continue
    includeRemote(summary)
  }

  return {
    items: ordered.slice(0, limit).map((entry) => {
      const summary = entry.summary
      const id = entry.kind === 'listed' ? entry.summary.id : entry.summary.sessionId
      const match = contentBySession.get(id)
      const status = statuses.get(id)
      const pendingInteraction = visiblePendingKind(status?.pendingInteraction?.kind)
      const quotaWait = quotaWaitNode(status)
      const title = entry.kind === 'listed'
        ? sessionTitle(entry.summary)
        : (entry.summary.title?.trim() ?? '')
      const cwd = summary.cwd
      const workspaceTitle = entry.kind === 'remote' ? entry.summary.workspaceTitle : undefined
      return {
        id,
        title,
        workspace: labelOf({
          id,
          ...(cwd === undefined ? {} : { cwd }),
          ...(workspaceTitle === undefined ? {} : { workspaceTitle }),
        }),
        ...(quotaWait === undefined ? {} : { quotaWait }),
        running: status?.running ?? summary.running,
        runningSubagentCount: runningChildCount(list, id, statuses, summary.projectionValues),
        ...(pendingInteraction === undefined
          ? {}
          : { pendingInteraction }),
        completed: status?.completionUnread === true,
        failed: status?.completionFailed === true,
        archived: archived.has(id),
        ...match === undefined ? {} : { snippet: match.snippet },
      }
    }),
    hasMore: content.hasMore || ordered.length > limit,
  }
}

/** Whether one search-visible row matches the archived filter and hidden-row rules. */
function searchRowVisible(
  origin: 'subagent' | undefined,
  archived: boolean,
  archivedFilter: ArchivedFilter,
): boolean {
  if (origin === 'subagent') return false
  switch (archivedFilter) {
    case 'default':
      return !archived
    case 'show':
      return true
    case 'only':
      return archived
    /* v8 ignore next 2 -- closed-union backstop; only reached if the filter is forged */
    default:
      return assertNever(archivedFilter)
  }
}

/** Normalize separators for comparison without interpreting POSIX backslashes as separators. */
function folderPath(path: string): string {
  const windows = /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')
  return (windows ? path.replaceAll('\\', '/') : path).replace(/\/+$/, '')
}

/**
 * Find the nearest registered ancestor, excluding the Workspace directory itself.
 * Paths use Host spelling; matching is case-sensitive, like Workspace identity.
 * @param path - Workspace directory.
 * @param parents - registered Workspace directory paths.
 * @returns the owning parent path, or undefined when no parent contains the Workspace.
 */
export function owningParentFolder(path: string, parents: readonly string[]): string | undefined {
  const child = folderPath(path)
  let owner: string | undefined
  let length = -1
  for (const parent of parents) {
    const root = folderPath(parent)
    if (root.length > length && child !== root && child.startsWith(`${root}/`)) {
      owner = parent
      length = root.length
    }
  }
  return owner
}
