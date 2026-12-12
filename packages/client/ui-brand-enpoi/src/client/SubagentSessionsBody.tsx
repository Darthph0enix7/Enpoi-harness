/**
 * Subagent Sessions — the right Sidebar tab body
 * (`sidebar.right.pane.tab` key `enpoi-subagent-sessions`, kind
 * `subagent-sessions`).
 *
 * The dispatch lineage as a tree: the current session's top-most `parentId`
 * ancestor (the main session) is the one root, every descendant hangs below it
 * with depth indentation, and clicking any row opens its session through the
 * injected `openSession` (the apply-world `ctx.sessions.open`). Lineage comes
 * from the list projection (`parentId` / `origin: 'subagent'`); parent catalog
 * metadata fills only an absent parent and supplies a creation time when the
 * list row has no update time. Sibling order is running-first, then latest
 * update/creation, so active and recent children stay near the root while each
 * subtree remains contiguous. The 50-row cap keeps the current row and its
 * ancestors visible. A missing selected row retains only the same session's
 * last tree, never another root's, and refresh re-pulls the host baseline
 * through `ctx.sessions.refresh`; the store remains the live data channel.
 *
 * Rows lead with the agent identity, never the query: the persona is parsed
 * from the host's subagent identity projection (`council debater: Critic` →
 * `Critic`), then from a role the title names — a `<role>:` prefix resolved
 * through the settings-backed role registry, else a registry role mentioned in
 * the title — with the registry label or the title-cased role id as the label;
 * the session title stays as the secondary line and the hover tooltip. A
 * pending list snapshot (reconnect, first load) keeps the last rendered tree
 * on screen instead of flashing the empty state.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { registryRoleLabel, type RoleRegistryMap } from './role-registry.ts'
import { SubagentSessionsIcon } from './sidebar-icons.tsx'
import type { BrandT } from './locales.ts'
import { ContextRunsSection } from './ContextRunsSection.tsx'
import type { ContextRunsT } from './ContextRunsList.tsx'
import css from './SubagentSessionsBody.module.css'

/** One session derived from the list projection. */
interface LineageNode {
  id: SessionId
  title: string
  /** Durable subagent identity label from the list projection, e.g. `council debater: Critic`. */
  subagentLabel: string | undefined
  parentId: SessionId | undefined
  origin: 'subagent' | undefined
  running: boolean
  completed: boolean
  updatedAt: number
}

/** One pre-order tree row: a lineage node plus its indent depth. */
interface TreeRow extends LineageNode {
  depth: number
  current: boolean
}

/** Durable catalog facts used only when the list row omits them. */
interface CatalogMeta {
  /** Unambiguous direct parent, absent when competing catalogs claim the child. */
  parentId?: SessionId
  /** Direct-child creation time used when the list row carries no update time. */
  createdAt: number
}

/** The built lineage: one resolved root and the root → current path. */
interface Lineage {
  rows: TreeRow[]
  /** True when `currentId` is listed and its root was resolved. */
  rooted: boolean
  rootId?: SessionId
  path: SessionId[]
}

/** Rows drawn at once; the current path stays visible inside the cap. */
const MAX_ROWS = 50

/** Extra left padding per tree depth, in pixels. */
const INDENT_STEP = 14

/** Injected business face of the Subagent Sessions tab (built in apply from ctx). */
export interface SubagentSessionsInjected {
  /** The settings-backed role registry as a bound `useRoleRegistry` hook. */
  hooks: { roleRegistry: HostObservable<RoleRegistryMap> }
  /**
   * Select a listed subagent session as current.
   * @param id - session identity from the list projection.
   */
  openSession: (id: SessionId) => void
  /**
   * Open one subagent child through its durable direct-parent address. The host
   * refuses history for a subagent-origin Session addressed as an ordinary
   * session ("subagent Sessions require their durable parent address"), so the
   * catalog-derived address is the only usable path for a child.
   * @param address - parent, child, and delegation mode from the catalog.
   */
  openChild: (address: SubagentAddress) => void
  /** Re-pull the host session-list baseline. */
  refreshSessions: () => Promise<void>
  /** Context-runs copy namespace (the sibling section below the list). */
  runsT?: ContextRunsT
}

/** How long a deferred child open waits for the parent catalog before giving up, in ms. */
const CATALOG_WAIT_MS = 2_500

export type SubagentSessionsBodyProps =
  & PropsRuntime<'sidebar.right.pane.tab'>
  & PropsLocale<'brandEnpoi'>
  & InjectFace<SubagentSessionsInjected>

/** Compact relative age (`2m`, `3h`, `5d`). */
function ageLabel(updatedAt: number, now: number, t: BrandT): string {
  const minutes = Math.floor(Math.max(0, now - updatedAt) / 60_000)
  if (minutes < 1) return t('subagentAgeJustNow')
  if (minutes < 60) return t('subagentAgeMinutes', { count: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('subagentAgeHours', { count: hours })
  return t('subagentAgeDays', { count: Math.floor(hours / 24) })
}

/** Generic role prefixes the host puts before a persona name in an identity label. */
const LABEL_PREFIX = /^\s*(?:council\s+debater|subagent|agent|child|persona|worker)\s*:\s*/i

/** Title-case an all-lowercase persona name; a name already carrying case stays verbatim. */
function titleCasePersona(name: string): string {
  return name === name.toLowerCase()
    ? name.replace(/(^|[\s-])([a-z])/g, (_all, prefix: string, letter: string) => prefix + letter.toUpperCase())
    : name
}

/**
 * Persona name carried by a subagent identity label, or `undefined` when the
 * label holds nothing after its generic prefix.
 * @param label - projection label such as `council debater: Critic`.
 * @returns the title-cased persona, e.g. `Critic`.
 */
function personaFromLabel(label: string): string | undefined {
  const name = label.replace(LABEL_PREFIX, '').trim()
  return name === '' ? undefined : titleCasePersona(name)
}

/** A role prefix carried by a session title (`fixer: fix the bug`). */
function rolePrefixFromTitle(title: string): { role: string; rest: string } | undefined {
  const match = /^\s*([a-z][a-z0-9_-]*)\s*:\s*(.+)$/i.exec(title)
  if (match?.[1] === undefined || match[2] === undefined) return undefined
  const role = match[1].toLowerCase().replace(/^the\s+/, '')
  return { role, rest: match[2].trim() }
}

/**
 * First registry role id named as a whole word in a title (the light fallback
 * for titles the host did not label with a role prefix).
 * @param registry - the effective role registry.
 * @param title - the session display title.
 * @returns the matched role id, or undefined.
 */
function mentionedRole(registry: RoleRegistryMap, title: string): string | undefined {
  const words = new Set(title.toLowerCase().split(/[^a-z0-9_-]+/).filter(Boolean))
  for (const id of Object.keys(registry)) {
    if (words.has(id)) return id
  }
  return undefined
}

/**
 * Primary identity label and secondary session title for one row. The host's
 * subagent identity projection wins, then a registry role named by the title
 * (the registry label, else the title-cased role id), then the row metadata.
 * @param node - the rendered tree row.
 * @param registry - the effective role registry.
 * @returns the leading label and the remaining session title.
 */
function nodeDisplay(node: TreeRow, registry: RoleRegistryMap, t: BrandT): { label: string; cleanTitle: string } {
  // The child's own durable descriptor label (`Designer: design watch controls`)
  // is what the session ran as, so its role prefix beats every later guess —
  // the card in the parent transcript reads the same role, and the two surfaces
  // must never name different specialists.
  const identity = node.subagentLabel === undefined ? undefined : rolePrefixFromTitle(node.subagentLabel)
  const identityRole = identity !== undefined && registry[identity.role] !== undefined ? identity : undefined
  const prefix = rolePrefixFromTitle(node.title)
  const labelled = identityRole ?? (prefix !== undefined && registry[prefix.role] !== undefined ? prefix : undefined)
  if (labelled !== undefined) {
    return { label: registryRoleLabel(registry, labelled.role), cleanTitle: labelled.rest }
  }
  const persona = node.subagentLabel === undefined ? undefined : personaFromLabel(node.subagentLabel)
  if (persona !== undefined) {
    return { label: persona, cleanTitle: node.title }
  }
  const role = mentionedRole(registry, node.title)
  if (role !== undefined) {
    return { label: registryRoleLabel(registry, role), cleanTitle: node.title }
  }
  return {
    label: node.origin === 'subagent'
      ? t('subagentRowSubagent')
      : node.depth === 0 ? t('subagentRowMain') : t('subagentRowSession'),
    cleanTitle: node.title,
  }
}

/** Running/idle/done discriminant shared by the dot and the status column. */
function statusOf(node: LineageNode): 'running' | 'idle' | 'done' {
  if (node.running) return 'running'
  return node.completed ? 'done' : 'idle'
}

/** Localized status label for one row; the dot carries the same discriminant. */
function statusLabel(state: ReturnType<typeof statusOf>, t: BrandT): string {
  return state === 'running'
    ? t('subagentStatusRunning')
    : state === 'done' ? t('subagentStatusDone') : t('subagentStatusIdle')
}

/**
 * Build the lineage tree rooted at the current session's top-most listed
 * ancestor. One root is resolved; a caller retains the previous tree while the
 * selected row is missing instead of rendering every root as a duplicate main.
 * Sibling order puts running and recently updated children first while each
 * subtree stays contiguous.
 * @param nodes - every summary in the list projection.
 * @param currentId - the session the tab is rendered for, when listed.
 * @param catalog - direct-child metadata from loaded parent catalogs.
 * @returns pre-order rows, the resolved root, and the root → current path.
 */
function buildLineage(
  nodes: readonly LineageNode[],
  currentId: SessionId | undefined,
  catalog: ReadonlyMap<SessionId, CatalogMeta>,
): Lineage {
  const byId = new Map<SessionId, LineageNode>()
  for (const node of nodes) byId.set(node.id, node)

  // A listed parent is authoritative; catalog ancestry only fills an absent
  // parent. A parent outside the projection degrades the row to a root.
  const parentOf = new Map<SessionId, SessionId>()
  for (const node of byId.values()) {
    const listed = node.parentId
    const catalogParent = catalog.get(node.id)?.parentId
    const parent = listed === undefined
      ? catalogParent !== undefined && catalogParent !== node.id && byId.has(catalogParent)
        ? catalogParent
        : undefined
      : listed !== node.id && byId.has(listed)
        ? listed
        : undefined
    if (parent !== undefined) parentOf.set(node.id, parent)
  }

  const wouldCycle = (child: SessionId, parent: SessionId): boolean => {
    const seen = new Set<SessionId>()
    let cursor: SessionId | undefined = parent
    while (cursor !== undefined) {
      if (cursor === child || seen.has(cursor)) return true
      seen.add(cursor)
      cursor = parentOf.get(cursor)
    }
    return false
  }
  for (const [child, parent] of [...parentOf]) {
    if (wouldCycle(child, parent)) parentOf.delete(child)
  }

  const children = new Map<SessionId, LineageNode[]>()
  for (const node of byId.values()) {
    const parent = parentOf.get(node.id)
    if (parent === undefined) continue
    const siblings = children.get(parent)
    if (siblings === undefined) children.set(parent, [node])
    else siblings.push(node)
  }

  // One resolved root only. A missing current row is retained by the caller;
  // rendering every root would present unrelated sessions as duplicate mains.
  let rootId: SessionId | undefined
  const path: SessionId[] = []
  if (currentId !== undefined && byId.has(currentId)) {
    const seen = new Set<SessionId>()
    let id: SessionId | undefined = currentId
    while (id !== undefined && !seen.has(id)) {
      seen.add(id)
      path.push(id)
      id = parentOf.get(id)
    }
    path.reverse()
    rootId = path[0]
  }

  /** Sibling order: running first, then latest durable update, then stable identity. */
  const order = (siblings: readonly LineageNode[]): LineageNode[] =>
    [...siblings].sort((left, right) =>
      Number(right.running) - Number(left.running)
      || right.updatedAt - left.updatedAt
      || (left.id < right.id ? -1 : 1))

  // Pre-order walk from the resolved root. Cycle-closing edges were dropped
  // above, so every child is reachable once without a visited set.
  const rows: TreeRow[] = []
  const walk = (node: LineageNode, depth: number): void => {
    rows.push({ ...node, depth, current: node.id === currentId })
    for (const child of order(children.get(node.id) ?? [])) walk(child, depth + 1)
  }
  // `rootId` is always a `byId` key: it comes from the current path, whose
  // every step was accepted only when the listed parent exists.
  if (rootId !== undefined) walk(byId.get(rootId) as LineageNode, 0)

  return { rows, rooted: rootId !== undefined, ...(rootId === undefined ? {} : { rootId }), path }
}

/**
 * Keep the current row and its ancestors visible inside the row cap without
 * reordering the pre-order tree.
 * @param rows - the full prioritized lineage.
 * @param path - root → current identities, empty when no current row is listed.
 * @returns at most {@link MAX_ROWS} rows in tree order.
 */
function visibleLineageRows(rows: readonly TreeRow[], path: readonly SessionId[]): TreeRow[] {
  if (rows.length <= MAX_ROWS) return [...rows]
  const pinnedRows = rows.filter(row => path.includes(row.id)).slice(-MAX_ROWS)
  const pinned = new Set(pinnedRows.map(row => row.id))
  const room = Math.max(0, MAX_ROWS - pinnedRows.length)
  const selected = new Set(rows.filter(row => !pinned.has(row.id)).slice(0, room).map(row => row.id))
  for (const id of pinned) selected.add(id)
  return rows.filter(row => selected.has(row.id))
}

/** Monochrome micro icon (stroke currentColor). */
function MicroIcon({ d, size = 11 }: { d: string; size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  )
}

/** The dispatched-subagent session list for the right-sidebar tab. */
export function SubagentSessionsBody({
  sessionId, useSessions, useRoleRegistry, openSession, openChild, refreshSessions, runsT, t,
}: SubagentSessionsBodyProps) {
  const byId = useSessions(state => state.byId)
  const phase = useSessions(state => state.phase)
  const projections = useSessions(state => state.projectionsBySession)
  const registry = useRoleRegistry(snapshot => snapshot)
  const [refreshing, setRefreshing] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  // Ages stay honest without depending on list churn.
  useEffect(() => {
    const timer = window.setInterval(() => { setNow(Date.now()) }, 30_000)
    return () => { window.clearInterval(timer) }
  }, [])

  // Catalog-derived child addresses: the host accepts a subagent child only
  // through its durable direct-parent address, so every open resolves the
  // address first and falls back to the ordinary path for real sessions.
  const addresses = useMemo(() => {
    const map = new Map<SessionId, SubagentAddress>()
    const ambiguous = new Set<SessionId>()
    for (const [parentSessionId, projection] of Object.entries(projections)) {
      for (const entry of projection.values.subagentCatalog ?? []) {
        // An external child is run by another harness and has no durable session to browse (upstream opens none either).
        if (entry.mode === 'external' || ambiguous.has(entry.id)) continue
        const existing = map.get(entry.id)
        if (existing === undefined) {
          map.set(entry.id, { parentSessionId: parentSessionId as SessionId, childSessionId: entry.id, mode: entry.mode })
        } else if (existing.parentSessionId !== parentSessionId) {
          map.delete(entry.id)
          ambiguous.add(entry.id)
        }
      }
    }
    return map
  }, [projections])

  /** A child whose parent catalog is still loading: select the parent, then open the child. */
  const [deferred, setDeferred] = useState<{ childId: SessionId; parentId: SessionId; deadline: number } | null>(null)

  const openRow = (id: SessionId, parentId?: SessionId): void => {
    const address = addresses.get(id)
    if (address !== undefined) { openChild(address); return }
    if (parentId !== undefined && parentId !== id) {
      // Selecting the parent loads its subagent catalog; the effect below opens
      // the child the moment its address appears.
      openSession(parentId)
      setDeferred({ childId: id, parentId, deadline: Date.now() + CATALOG_WAIT_MS })
      return
    }
    openSession(id)
  }

  useEffect(() => {
    if (deferred === null) return
    const address = addresses.get(deferred.childId)
    if (address !== undefined) {
      openChild(address)
      setDeferred(null)
      return
    }
    // The parent is already selected; if the catalog never answers, stay there
    // rather than triggering the host's plain-session refusal for a child.
    const timer = window.setTimeout(() => { setDeferred(null) }, Math.max(0, deferred.deadline - Date.now()))
    return () => { window.clearTimeout(timer) }
  }, [deferred, addresses, openChild])

  const currentId = sessionId === '' ? undefined : sessionId
  // Catalog facts fill only what a list row omits; competing claims keep their
  // ancestry unresolved rather than selecting an arbitrary parent.
  const catalog = useMemo(() => {
    const claims = new Map<SessionId, CatalogMeta & { ambiguous: boolean }>()
    for (const [parentSessionId, projection] of Object.entries(projections)) {
      for (const entry of projection.values.subagentCatalog ?? []) {
        const existing = claims.get(entry.id)
        if (existing === undefined) {
          claims.set(entry.id, {
            parentId: parentSessionId as SessionId,
            createdAt: entry.createdAt,
            ambiguous: false,
          })
          continue
        }
        if (existing.parentId !== parentSessionId) existing.ambiguous = true
        existing.createdAt = Math.max(existing.createdAt, entry.createdAt)
      }
    }
    const result = new Map<SessionId, CatalogMeta>()
    for (const [id, claim] of claims) {
      result.set(id, {
        createdAt: claim.createdAt,
        ...(claim.ambiguous ? {} : { parentId: claim.parentId }),
      })
    }
    return result
  }, [projections])

  const lineage = useMemo(() => {
    const nodes: LineageNode[] = []
    const known = new Set<SessionId>()
    for (const summary of Object.values(byId)) {
      const id = summary.id
      known.add(id)
      const meta = catalog.get(id)
      nodes.push({
        id,
        title: summary.displayTitle,
        subagentLabel: summary.projectionValues?.subagent?.label,
        parentId: summary.parentId,
        origin: summary.origin,
        running: summary.running,
        completed: summary.projectionValues?.subagentTiming?.lastTurnCompleted === true,
        updatedAt: summary.updatedAt > 0 ? summary.updatedAt : meta?.createdAt ?? 0,
      })
    }
    // The parent's durable catalog is the authoritative record of every child it
    // dispatched. A child the current list snapshot no longer returns (a settled
    // one-shot child whose live scope is gone) stays on this panel, so a failed
    // or finished run never vanishes from the operator's view.
    for (const [parentSessionId, projection] of Object.entries(projections)) {
      for (const entry of projection.values.subagentCatalog ?? []) {
        const childId = entry.id
        if (known.has(childId)) continue
        known.add(childId)
        nodes.push({
          id: childId,
          title: entry.label ?? childId,
          subagentLabel: entry.label,
          parentId: parentSessionId as SessionId,
          origin: 'subagent',
          running: false,
          completed: false,
          updatedAt: entry.createdAt,
        })
      }
    }
    return buildLineage(nodes, currentId, catalog)
  }, [byId, currentId, projections, catalog])

  // A pending list snapshot (reconnect, the first pull after a switch) can
  // arrive with no rows for a moment. Retain only this selected session's last
  // tree: another session's root must never stand in for it.
  const retained = useRef<{
    sessionId: SessionId | undefined
    rows: readonly TreeRow[]
    path: readonly SessionId[]
  } | undefined>(undefined)
  useEffect(() => {
    if (lineage.rooted) {
      retained.current = {
        sessionId: currentId,
        rows: lineage.rows,
        path: lineage.path,
      }
    }
  }, [lineage, currentId])
  const retainedTree = retained.current
  const sameRetainedLineage = retainedTree !== undefined
    && retainedTree.sessionId === currentId
  // A definitive ready snapshot with the selected row absent means removal,
  // not a transient re-pull; only a pending list keeps the same lineage visible.
  const retainedRows = retainedTree !== undefined && sameRetainedLineage
    && !lineage.rooted && phase === 'pending'
    ? retainedTree
    : undefined
  const rows = retainedRows?.rows ?? lineage.rows
  const path = retainedRows?.path ?? lineage.path

  const visibleRows = visibleLineageRows(rows, path)

  const onRefresh = (): void => {
    if (refreshing) return
    setRefreshing(true)
    void refreshSessions().finally(() => { setRefreshing(false) })
  }

  return (
    <div className={css.container}>
      <header className={css.head}>
        <span className={css.headTitle}>{t('subagentTitle')}</span>
        <span className={css.headCount}>
          {t('subagentCountOne', { count: rows.length })}
        </span>
        <button
          type="button"
          className={`${css.refreshBtn}${refreshing ? ` ${css.refreshing}` : ''}`}
          onClick={onRefresh}
          title={t('subagentRefresh')}
          aria-label={t('subagentRefresh')}
        >
          <MicroIcon d="M13 8a5 5 0 11-1.5-3.5M13 2.5V6h-3.5" size={11} />
        </button>
      </header>

      {rows.length === 0 ? (
        <div className={css.empty}>
          <span className={css.emptyIcon}><SubagentSessionsIcon size={18} /></span>
          <span>{t('subagentEmpty')}</span>
        </div>
      ) : (
        <div className={css.list} aria-label={t('subagentLineageAria')}>
          {visibleRows.map((row) => {
            const state = statusOf(row)
            const { label, cleanTitle } = nodeDisplay(row, registry, t)
            return (
              <button
                key={row.id}
                type="button"
                className={css.row}
                data-current={row.current ? 'true' : undefined}
                style={row.depth > 0 ? { paddingLeft: 9 + row.depth * INDENT_STEP } : undefined}
                onClick={() => { openRow(row.id, row.parentId) }}
                title={t('subagentOpenTitle', { title: row.title })}
                aria-current={row.current ? 'true' : undefined}
              >
                {row.depth > 0 && <span className={css.branch} aria-hidden="true" />}
                <span className={css.dot} data-state={state} />
                <span className={css.rowMain}>
                  <span className={css.rowTitle}>{label}</span>
                  {cleanTitle !== label && <span className={css.rowSub}>{cleanTitle}</span>}
                </span>
                <span className={css.status} data-state={state}>
                  {statusLabel(state, t)}
                  <span className={css.age}>{ageLabel(row.updatedAt, now, t)}</span>
                </span>
              </button>
            )
          })}
          {rows.length > visibleRows.length && (
            <div className={css.more}>
              {t('subagentShowing', { shown: visibleRows.length, total: rows.length })}
            </div>
          )}
        </div>
      )}
      {runsT !== undefined && (
        <ContextRunsSection sessionId={typeof sessionId === 'string' ? sessionId : undefined} t={runsT} />
      )}
    </div>
  )
}
