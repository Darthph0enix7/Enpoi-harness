/**
 * Per-root-session durable item state (`tool-optimization/state`) and session
 * lineage resolution for the tool optimizer.
 *
 * The state lives in the root session's own event log (ignorable) so resume
 * restores it and every subagent child reaches the same root session through
 * its `parentSession` lineage. Never global storage.
 *
 * @module dsh-enpoi-tool-optimization/state
 */

import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { classifySessionAuthority } from '../../enpoi-capabilities/src/session-authority.ts'
import {
  EMPTY_SESSION_TOOL_ITEMS,
  type SessionScriptItem,
  type SessionSkillItem,
  type SessionToolItems,
} from './plan.ts'

/** The state event name appended to the root session log. */
export const STATE_EVENT = 'tool-optimization/state'
/** The telemetry event name appended to the root session log. */
export const TELEMETRY_EVENT = 'tool-optimization/telemetry'
/** Marker event appended when a maintenance analysis run starts (excluded from evidence streams). */
export const MAINTENANCE_EVENT = 'tool-optimization/maintenance'
/** Stable marker value identifying maintenance-analysis runs/evidence. */
export const MAINTENANCE_EVIDENCE_MARKER = 'maintenance:enpoi-tool-analysis'

/** Minimal session shape read here (real Session or test fixture). */
export interface SessionLike {
  readonly id: string
  readonly header: {
    readonly id?: string
    readonly parentSession?: string
    readonly isSeeded?: boolean
    readonly origin?: string
    readonly delegationDepth?: number
    readonly agentPreset?: string
  }
  readonly seq: number
  eventAt(seq: number): { readonly type: string; readonly seq?: number; readonly data?: unknown } | undefined
  append(type: string, data: unknown, options?: { ignorable?: true }): unknown
  ownEvents?: () => readonly { readonly type?: string; readonly data?: unknown }[]
  snapshotEvents?: () => readonly SessionEvent[]
}

/** Minimal agent shape read here. */
export interface AgentLike {
  readonly id?: string
  readonly session: SessionLike
  readonly ctx?: unknown
  readonly options?: Record<string, unknown>
  readonly model?: { current?: () => { readonly provider?: string; readonly model?: string; readonly chain?: string } | undefined }
}

/** Minimal context services read here. */
export interface StoreContext {
  get(name: string): unknown
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Session-created skills/scripts owned by one root session (ignorable). */
    'tool-optimization/state': {
      readonly version: 1
      readonly skills: readonly SessionSkillItem[]
      readonly scripts: readonly SessionScriptItem[]
    }
    /** One optimization attempt's compact telemetry row (ignorable). */
    'tool-optimization/telemetry': Record<string, unknown>
    /** One maintenance-analysis run marker (excluded from its own evidence stream). */
    'tool-optimization/maintenance': {
      readonly version: 1
      readonly marker: string
      readonly kind: string
      readonly runId: string
      readonly at: number
    }
  }
}

/** Read one event's data as a record. */
export function eventData(event: { readonly data?: unknown } | undefined): Record<string, unknown> | undefined {
  const data = event?.data
  return data !== null && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : undefined
}

/** Scan one session's log backwards for the newest event of a type. */
export function latestEvent(session: SessionLike, type: string): { readonly type: string; readonly seq?: number; readonly data?: unknown } | undefined {
  for (let index = session.seq - 1; index >= 0; index -= 1) {
    const event = session.eventAt(index)
    if (event?.type === type) return event
  }
  return undefined
}

/** Whether a session header classifies as a root session. */
export function isRootSession(session: SessionLike): boolean {
  return classifySessionAuthority(session.header).kind === 'root'
}

/**
 * Whether a session carries the maintenance-run marker (its own events must
 * never feed a maintenance evidence stream).
 * @param session - session-like log.
 * @returns true when the header origin or any event marks a maintenance run.
 */
export function sessionIsMaintenanceRun(session: SessionLike): boolean {
  if (session.header.origin === MAINTENANCE_EVIDENCE_MARKER) return true
  for (let index = session.seq - 1; index >= 0; index -= 1) {
    const event = session.eventAt(index)
    if (event?.type === MAINTENANCE_EVENT) return true
  }
  return false
}

/**
 * Append one durable maintenance-run marker to the session log.
 * @param session - session-like log.
 * @param payload - run id, kind and timestamp.
 */
export function markMaintenanceRun(
  session: SessionLike,
  payload: { readonly runId: string; readonly kind?: string; readonly at?: number },
): void {
  session.append(MAINTENANCE_EVENT, {
    version: 1,
    marker: MAINTENANCE_EVIDENCE_MARKER,
    kind: payload.kind ?? 'analyze_tools',
    runId: payload.runId,
    at: payload.at ?? 0,
  }, { ignorable: true })
}

/** Compact usage/catalog stats read from one session log for maintenance analysis. */
export interface SessionUsageStats {
  readonly toolCalls: Readonly<Record<string, number>>
  readonly folds: number
  readonly maintenanceMarked: boolean
  readonly excludedMaintenanceCalls: number
}

/**
 * Read bounded usage stats from one session, excluding maintenance runs and
 * maintenance-tool calls from their own evidence stream.
 * @param session - session-like log.
 * @param recentTurns - how many trailing turns to scan.
 * @param options - tool names that never count as evidence.
 * @returns usage stats.
 */
export function readSessionUsage(
  session: SessionLike,
  recentTurns: number,
  options: { readonly excludeToolNames?: readonly string[] } = {},
): SessionUsageStats {
  const maintenanceMarked = sessionIsMaintenanceRun(session)
  const excludedNames = new Set(options.excludeToolNames ?? [])
  const counts: Record<string, number> = {}
  let excludedMaintenanceCalls = 0
  let folds = 0
  let turnsSeen = 0
  for (let index = session.seq - 1; index >= 0; index -= 1) {
    const event = session.eventAt(index)
    if (event === undefined) continue
    if (event.type === 'compaction/end') {
      if (eventData(event)?.['error'] === undefined) folds += 1
      continue
    }
    if (event.type === 'turn/end') {
      turnsSeen += 1
      if (turnsSeen > recentTurns) break
      continue
    }
    if (event.type !== 'tool/call') continue
    const data = eventData(event)
    const name = data?.['name']
    if (typeof name !== 'string' || name === '') continue
    const markedMaintenance = data?.['marker'] === MAINTENANCE_EVIDENCE_MARKER
      || data?.['maintenance'] === true
      || excludedNames.has(name)
      || maintenanceMarked
    if (markedMaintenance) {
      excludedMaintenanceCalls += 1
      continue
    }
    counts[name] = (counts[name] ?? 0) + 1
  }
  return { toolCalls: counts, folds, maintenanceMarked, excludedMaintenanceCalls }
}

function readItemsFromPayload(data: unknown): SessionToolItems {
  const record = eventData({ data })
  if (record === undefined) return EMPTY_SESSION_TOOL_ITEMS
  const skillsRaw = record['skills']
  const scriptsRaw = record['scripts']
  const skills: SessionSkillItem[] = []
  if (Array.isArray(skillsRaw)) {
    for (const item of skillsRaw) {
      const row = eventData({ data: item })
      if (row === undefined) continue
      if (typeof row['name'] !== 'string' || typeof row['description'] !== 'string' || typeof row['body'] !== 'string') continue
      const createdFold = typeof row['createdFold'] === 'number' && Number.isFinite(row['createdFold']) ? row['createdFold'] : 0
      const lastUsedFold = typeof row['lastUsedFold'] === 'number' && Number.isFinite(row['lastUsedFold']) ? row['lastUsedFold'] : createdFold
      skills.push({ name: row['name'], description: row['description'], body: row['body'], createdFold, lastUsedFold })
    }
  }
  const scripts: SessionScriptItem[] = []
  if (Array.isArray(scriptsRaw)) {
    for (const item of scriptsRaw) {
      const row = eventData({ data: item })
      if (row === undefined) continue
      if (typeof row['name'] !== 'string' || typeof row['description'] !== 'string'
        || typeof row['language'] !== 'string' || typeof row['body'] !== 'string') continue
      const createdFold = typeof row['createdFold'] === 'number' && Number.isFinite(row['createdFold']) ? row['createdFold'] : 0
      const lastUsedFold = typeof row['lastUsedFold'] === 'number' && Number.isFinite(row['lastUsedFold']) ? row['lastUsedFold'] : createdFold
      scripts.push({
        name: row['name'],
        description: row['description'],
        language: row['language'],
        body: row['body'],
        readOnly: row['readOnly'] !== false,
        createdFold,
        lastUsedFold,
      })
    }
  }
  return { skills, scripts }
}

function serializeItems(items: SessionToolItems): {
  version: 1
  skills: SessionSkillItem[]
  scripts: SessionScriptItem[]
} {
  return {
    version: 1,
    skills: items.skills.map(item => ({ ...item })),
    scripts: items.scripts.map(item => ({ ...item })),
  }
}

/**
 * One plugin instance's view of sessions: root lineage, fold index and the
 * root session's durable session-item state.
 */
export class SessionToolStore {
  private readonly sessions = new Map<string, SessionLike>()
  private readonly cache = new WeakMap<object, { readonly seq: number; readonly items: SessionToolItems }>()

  constructor(private readonly ctx: StoreContext) {}

  /** Remember a live session for parent-child lineage resolution. */
  noteSession(session: SessionLike): void {
    if (typeof session?.id === 'string' && session.id !== '') this.sessions.set(session.id, session)
  }

  /** Drop one disposed session. */
  forgetSession(id: string): void {
    this.sessions.delete(id)
  }

  /** Resolve one session id to a live session object. */
  private sessionById(id: string): SessionLike | undefined {
    const known = this.sessions.get(id)
    if (known !== undefined) return known
    const agents = this.ctx.get('agents') as { get?: (key: string) => AgentLike | undefined } | undefined
    const viaAgent = agents?.get?.(id)?.session
    if (viaAgent !== undefined) {
      this.noteSession(viaAgent)
      return viaAgent
    }
    const sessions = this.ctx.get('sessions') as { get?: (key: string) => SessionLike | undefined } | undefined
    const viaStore = sessions?.get?.(id)
    if (viaStore !== undefined) {
      this.noteSession(viaStore)
      return viaStore
    }
    return undefined
  }

  /**
   * Resolve the root session for an agent/session/scope value. A child walks
   * `parentSession` until a root header; an unresolvable lineage returns
   * undefined (never leaks another session's items).
   * @param scope - agent, session, or a preset scope key.
   * @returns the root session, if one can be resolved.
   */
  rootSessionOf(scope: unknown): SessionLike | undefined {
    if (scope === null || typeof scope !== 'object') return undefined
    const candidate = scope as { session?: SessionLike; eventAt?: unknown; header?: unknown }
    let current: SessionLike | undefined
    if (candidate.session !== undefined && typeof candidate.session === 'object'
      && typeof candidate.session.eventAt === 'function') {
      current = candidate.session
    } else if (typeof candidate.eventAt === 'function' && candidate.header !== undefined) {
      current = candidate as unknown as SessionLike
    } else {
      return undefined
    }
    this.noteSession(current)
    for (let hop = 0; hop < 32; hop += 1) {
      const authority = classifySessionAuthority(current.header)
      if (authority.kind === 'root' || authority.kind === 'missing') return current
      if (authority.parentSessionId === undefined) return undefined
      const parent = this.sessionById(authority.parentSessionId)
      if (parent === undefined) return undefined
      current = parent
    }
    return undefined
  }

  /** The fold index: number of clean `compaction/end` events in the log. */
  currentFold(session: SessionLike): number {
    let folds = 0
    for (let index = 0; index < session.seq; index += 1) {
      const event = session.eventAt(index)
      if (event?.type === 'compaction/end') {
        const data = eventData(event)
        if (data?.['error'] === undefined) folds += 1
      }
    }
    return folds
  }

  /** Bounded usage stats for one session, excluding maintenance runs/calls. */
  readUsage(
    session: SessionLike,
    recentTurns: number,
    options: { readonly excludeToolNames?: readonly string[] } = {},
  ): SessionUsageStats {
    return readSessionUsage(session, recentTurns, options)
  }

  /** Read the newest durable session-item state (cached by log length). */
  readItems(session: SessionLike): SessionToolItems {
    const cached = this.cache.get(session)
    if (cached !== undefined && cached.seq === session.seq) return cached.items
    let items: SessionToolItems = EMPTY_SESSION_TOOL_ITEMS
    for (let index = session.seq - 1; index >= 0; index -= 1) {
      const event = session.eventAt(index)
      if (event?.type !== STATE_EVENT) continue
      items = readItemsFromPayload(event.data)
      break
    }
    this.cache.set(session, { seq: session.seq, items })
    return items
  }

  /** Append a complete post-change item state to the root session log. */
  appendItems(session: SessionLike, items: SessionToolItems): void {
    session.append(STATE_EVENT, serializeItems(items), { ignorable: true })
    this.cache.set(session, { seq: session.seq, items })
  }

  /** Mark one session-created skill used in the current fold (no-op when unchanged). */
  markSkillUsed(scope: unknown, name: string): void {
    const root = this.rootSessionOf(scope)
    if (root === undefined) return
    const items = this.readItems(root)
    const fold = this.currentFold(root)
    const index = items.skills.findIndex(item => item.name === name)
    if (index < 0) return
    const skill = items.skills[index]
    if (skill === undefined || skill.lastUsedFold === fold) return
    const skills = [...items.skills]
    skills[index] = { ...skill, lastUsedFold: fold }
    this.appendItems(root, { skills, scripts: [...items.scripts] })
  }

  /** Mark one session-created script used in the current fold (no-op when unchanged). */
  markScriptUsed(scope: unknown, name: string): void {
    const root = this.rootSessionOf(scope)
    if (root === undefined) return
    const items = this.readItems(root)
    const fold = this.currentFold(root)
    const index = items.scripts.findIndex(item => item.name === name)
    if (index < 0) return
    const script = items.scripts[index]
    if (script === undefined || script.lastUsedFold === fold) return
    const scripts = [...items.scripts]
    scripts[index] = { ...script, lastUsedFold: fold }
    this.appendItems(root, { skills: [...items.skills], scripts })
  }
}

/** Brand one string id for the Session type. */
export function sessionIdOf(value: string): SessionId {
  return value as SessionId
}

/** Structural cast used when a session append is called by a generic helper. */
export function asSession(session: SessionLike): Session {
  return session as unknown as Session
}

/**
 * Record one background model call's normalized usage on the owning session log.
 * @param session - session-like log to append to, when available.
 * @param record - caller class, route, usage, and optional correlation label.
 */
export function recordBackgroundUsage(
  session: SessionLike | undefined,
  record: {
    readonly source: string
    readonly provider?: string | undefined
    readonly model?: string | undefined
    readonly usage?: TokenUsage | undefined
    readonly ref?: string | undefined
  },
): void {
  if (session === undefined || record.usage === undefined) return
  try {
    session.append('llm/background-usage', {
      source: record.source,
      ...(record.provider === undefined ? {} : { provider: record.provider }),
      ...(record.model === undefined ? {} : { model: record.model }),
      usage: record.usage,
      ...(record.ref === undefined ? {} : { ref: record.ref }),
    }, { ignorable: true })
  } catch { /* best-effort usage receipt */ }
}
