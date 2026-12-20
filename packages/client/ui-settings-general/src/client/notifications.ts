/**
 * Pure browser-notification policy and copy formatting: turn-end title/body
 * resolution over preset and role registry rows, dedupe keys, preference
 * defaults, and the focus/visibility decision. DOM, Host RPC, and storage
 * live in the notification center and settings controller.
 */
import type { SettingsKey } from './locales.ts'

/** Terminal outcome carried by the forwarded `api-session/turn-end` event. */
export type TurnOutcome = 'completed' | 'failed' | 'stopped'

/** User-facing desktop notification preferences (Host-synced fields). */
export interface NotificationPreferences {
  /** Master switch; effective only once browser permission is granted. */
  enabled: boolean
  /** Whether delegated subagent turns raise notifications too. */
  includeSubagents: boolean
  /** Whether a visible, focused tab on the same session still notifies. */
  notifyWhenFocused: boolean
  /** Whether failed and stopped turns notify. */
  notifyOnFailures: boolean
  /** Whether Context Keeper/summariser fold outcomes notify. */
  includeContextSummaries: boolean
  /** Whether pending approval asks notify. */
  includeApprovals: boolean
  /** Whether quota-reset park waits and automatic resumptions notify. */
  includeQuota: boolean
}

/** Shipped notification preference defaults. */
export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = Object.freeze({
  enabled: true,
  includeSubagents: true,
  notifyWhenFocused: false,
  notifyOnFailures: true,
  includeContextSummaries: true,
  includeApprovals: true,
  includeQuota: true,
})

/** Browser permission state, including the unsupported non-secure case. */
export type NotificationPermissionState = 'unsupported' | 'default' | 'granted' | 'denied'

/** Host Config field names carrying the notification preferences. */
export const NOTIFICATION_FIELDS = {
  enabled: 'desktopNotifications',
  includeSubagents: 'desktopNotificationsSubagents',
  notifyWhenFocused: 'desktopNotificationsFocused',
  notifyOnFailures: 'desktopNotificationsFailures',
  includeContextSummaries: 'desktopNotificationsContext',
  includeApprovals: 'desktopNotificationsApprovals',
  includeQuota: 'desktopNotificationsQuota',
} as const

/** Structural view of the Host Config section as the browser receives it. */
export interface NotificationConfigFields {
  desktopNotifications?: boolean | undefined
  desktopNotificationsSubagents?: boolean | undefined
  desktopNotificationsFocused?: boolean | undefined
  desktopNotificationsFailures?: boolean | undefined
  desktopNotificationsContext?: boolean | undefined
  desktopNotificationsApprovals?: boolean | undefined
  desktopNotificationsQuota?: boolean | undefined
}

/**
 * Resolve preferences from a Host Config section, falling back to shipped defaults.
 * @param fields - accepted Host Config values, or undefined before the first read.
 * @returns complete preference set.
 */
export function notificationPreferencesOf(fields: NotificationConfigFields | undefined): NotificationPreferences {
  return {
    enabled: fields?.desktopNotifications ?? DEFAULT_NOTIFICATION_PREFERENCES.enabled,
    includeSubagents: fields?.desktopNotificationsSubagents ?? DEFAULT_NOTIFICATION_PREFERENCES.includeSubagents,
    notifyWhenFocused: fields?.desktopNotificationsFocused ?? DEFAULT_NOTIFICATION_PREFERENCES.notifyWhenFocused,
    notifyOnFailures: fields?.desktopNotificationsFailures ?? DEFAULT_NOTIFICATION_PREFERENCES.notifyOnFailures,
    includeContextSummaries: fields?.desktopNotificationsContext ?? DEFAULT_NOTIFICATION_PREFERENCES.includeContextSummaries,
    includeApprovals: fields?.desktopNotificationsApprovals ?? DEFAULT_NOTIFICATION_PREFERENCES.includeApprovals,
    includeQuota: fields?.desktopNotificationsQuota ?? DEFAULT_NOTIFICATION_PREFERENCES.includeQuota,
  }
}

/** One preset row as the client roster reports it. */
export interface PresetNameSource {
  readonly id: string
  readonly name?: string | undefined
}

/** One effective role row as the role registry reports it. */
export interface RoleNameSource {
  readonly id: string
  readonly label?: string | undefined
}

/**
 * Title-case an opaque id (`my_role` → `My Role`). Used only as the fallback
 * when a registry row carries no display name; never overrides one.
 * @param id - preset or role id.
 * @returns readable label.
 */
export function titleCaseId(id: string): string {
  return id
    .replace(/[_-]+/gu, ' ')
    .trim()
    .split(/\s+/u)
    .filter(word => word !== '')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

/**
 * Resolve the main-session agent display name from the live preset roster.
 * @param presetId - durable `agentPreset` projection value.
 * @param presets - live roster rows.
 * @param fallback - localized fallback when the session names no preset.
 * @returns the preset display name.
 */
export function resolvePresetDisplayName(
  presetId: string | null | undefined,
  presets: readonly PresetNameSource[],
  fallback: string,
): string {
  if (typeof presetId !== 'string' || presetId.trim() === '') return fallback
  const row = presets.find(preset => preset.id === presetId)
  const name = row?.name?.trim()
  if (name !== undefined && name !== '') return name
  return titleCaseId(presetId) || fallback
}

/** A role prefix carried by a title or descriptor label (`Fixer: patch the parser`). */
function rolePrefix(text: string): { prefix: string; rest: string } | undefined {
  const match = /^\s*(?:the\s+)?([^:]{1,48}?)\s*:\s*(.+)$/iu.exec(text)
  if (match?.[1] === undefined || match[2] === undefined) return undefined
  const prefix = match[1].trim()
  if (prefix === '') return undefined
  return { prefix, rest: match[2].trim() }
}

/** Generic prefixes the host puts before a persona name in an identity label. */
const GENERIC_LABEL_PREFIX = /^\s*(?:council\s+debater|subagent|agent|child|persona|worker)\s*:\s*/iu

function roleMatches(roles: readonly RoleNameSource[], text: string): RoleNameSource | undefined {
  const needle = text.trim().toLowerCase().replace(/^the\s+/u, '')
  if (needle === '') return undefined
  return roles.find(role =>
    role.id.toLowerCase().replace(/^the\s+/u, '') === needle
    || (role.label?.trim().toLowerCase() === needle))
}

function mentionedRole(roles: readonly RoleNameSource[], text: string): RoleNameSource | undefined {
  for (const role of roles) {
    const names = [role.id, role.label]
    for (const name of names) {
      if (name === undefined || name.trim() === '') continue
      const escaped = name.trim().replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
      if (new RegExp(`\\b${escaped}\\b`, 'iu').test(text)) return role
    }
  }
  return undefined
}

function roleDisplayName(role: RoleNameSource, fallback: string): string {
  const label = role.label?.trim()
  if (label !== undefined && label !== '') return label
  return titleCaseId(role.id) || fallback
}

/**
 * Resolve a subagent's role display name from its durable label/title using
 * the live role registry (built-in, plugin, and user-created roles).
 * @param fields - descriptor label and session title text to inspect.
 * @param roles - effective role registry rows.
 * @param fallback - localized fallback when no role resolves.
 * @returns role display name.
 */
export function resolveSubagentDisplayName(
  fields: { readonly label?: string | undefined; readonly title?: string | undefined },
  roles: readonly RoleNameSource[],
  fallback: string,
): string {
  for (const text of [fields.label, fields.title]) {
    if (text === undefined || text.trim() === '') continue
    const prefix = rolePrefix(text)
    if (prefix !== undefined) {
      const role = roleMatches(roles, prefix.prefix)
      if (role !== undefined) return roleDisplayName(role, fallback)
    }
  }
  for (const text of [fields.label, fields.title]) {
    if (text === undefined || text.trim() === '') continue
    const stripped = text.replace(GENERIC_LABEL_PREFIX, '').trim()
    const named = mentionedRole(roles, stripped)
    if (named !== undefined) return roleDisplayName(named, fallback)
  }
  return fallback
}

/** One model row in the shared model catalog. */
export interface ModelCatalogModel {
  readonly id: string
  readonly name?: string | undefined
}

/** One provider group in the shared model catalog. */
export interface ModelCatalogGroup {
  readonly id: string
  readonly name?: string | undefined
  readonly models: readonly ModelCatalogModel[]
}

/** Provider/model selection recorded by a session projection. */
export interface ModelSelectionRef {
  readonly provider: string
  readonly model: string
}

/**
 * Format the short model label the picker shows: provider group name and
 * model name when the catalog knows them, raw `provider/model` otherwise.
 * @param selection - recorded session selection.
 * @param groups - shared model catalog groups, when loaded.
 * @returns short display label, or undefined without a selection.
 */
export function formatModelLabel(
  selection: ModelSelectionRef | null | undefined,
  groups: readonly ModelCatalogGroup[] | undefined,
): string | undefined {
  if (selection === null || selection === undefined) return undefined
  const provider = selection.provider.trim()
  const model = selection.model.trim()
  if (provider === '' || model === '') return undefined
  const group = groups?.find(entry => entry.id === provider)
  const modelRow = group?.models.find(entry => entry.id === model)
  const providerName = group?.name?.trim() || provider
  const modelName = modelRow?.name?.trim() || model
  return `${providerName}/${modelName}`
}

/** Everything the notification formatter reads for one ended turn. */
export interface TurnNotificationFacts {
  readonly outcome: TurnOutcome
  readonly agentName: string
  readonly isSubagent: boolean
  readonly sessionTitle?: string | undefined
  readonly parentTitle?: string | undefined
  readonly modelLabel?: string | undefined
}

/** Localized lookup over the settings dictionary. */
export type NotificationTranslate = (key: SettingsKey, params?: Record<string, string>) => string

/**
 * Localized notification title for one ended turn.
 * @param agentName - resolved agent display name.
 * @param outcome - terminal turn outcome.
 * @param t - localized lookup.
 * @returns notification title.
 */
export function notificationTitle(agentName: string, outcome: TurnOutcome, t: NotificationTranslate): string {
  const key: SettingsKey = outcome === 'failed'
    ? 'notification.failed'
    : outcome === 'stopped' ? 'notification.stopped' : 'notification.finished'
  return t(key, { agent: agentName })
}

/**
 * Two-line notification body: session (or parent) title and short model label.
 * @param facts - formatted turn facts.
 * @param t - localized lookup.
 * @returns body text with at most two lines.
 */
export function notificationBody(facts: TurnNotificationFacts, t: NotificationTranslate): string {
  const sessionLine = facts.isSubagent
    ? (facts.parentTitle !== undefined && facts.parentTitle.trim() !== ''
      ? t('notification.inParent', { title: facts.parentTitle.trim() })
      : facts.sessionTitle?.trim() ?? '')
    : facts.sessionTitle?.trim() ?? ''
  const modelLine = facts.modelLabel?.trim() ?? ''
  return [sessionLine, modelLine].filter(line => line !== '').join('\n')
}

/**
 * Notification tag identifying one (session, turn) pair across tabs.
 * @param sessionId - Session identity.
 * @param turn - durable turn number.
 * @returns stable tag string.
 */
export function notificationTag(sessionId: string, turn: number): string {
  return `dsh-agent-${sessionId}-${turn}`
}

/**
 * Dedupe key for one (session, turn) pair.
 * @param sessionId - Session identity.
 * @param turn - durable turn number.
 * @returns stable dedupe key.
 */
export function notificationKey(sessionId: string, turn: number): string {
  return `${sessionId}:${turn}`
}

/** Inputs for the delivery decision. */
export interface DeliveryDecisionInput {
  readonly preferences: NotificationPreferences
  readonly permission: NotificationPermissionState
  readonly outcome: TurnOutcome
  readonly isSubagent: boolean
  /** Visible, focused tab currently showing this exact session. */
  readonly viewingSession: boolean
  /** Whether this (session, turn) was already handled. */
  readonly duplicate: boolean
}

/**
 * Decide whether one ended turn should raise a notification.
 * @param input - preferences, permission, session state, and dedupe fact.
 * @returns true when the notification is useful and allowed.
 */
export function shouldNotify(input: DeliveryDecisionInput): boolean {
  if (!input.preferences.enabled || input.permission !== 'granted') return false
  if (input.isSubagent && !input.preferences.includeSubagents) return false
  if (input.outcome !== 'completed' && !input.preferences.notifyOnFailures) return false
  if (input.viewingSession && !input.preferences.notifyWhenFocused) return false
  return !input.duplicate
}

/**
 * Outcome carried by a Keeper/summariser fold signal: finished, failed to the
 * deterministic floor, the hold timer expired while the Keeper was still
 * running (deterministic floor landed), or a late Keeper result upgraded an
 * applied deterministic fold in place.
 */
export type ContextFoldStatus = 'finished' | 'failed' | 'timed-out' | 'late-upgrade'

/** Everything the Context summary notification formatter reads. */
export interface ContextFoldNotificationFacts {
  readonly status: ContextFoldStatus
  readonly sessionTitle: string
  readonly modelLabel?: string | undefined
  readonly tokensBefore?: number | undefined
  readonly tokensAfter?: number | undefined
  readonly reason?: string | undefined
}

/** Compact token count for notification copy (`351k`, `1.2M`). */
export function formatNotificationTokens(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/u, '')}M`
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`
  return String(Math.round(value))
}

/** Localized title for one context-fold notification: `<status> — <session>`. */
export function contextFoldNotificationTitle(
  sessionTitle: string,
  status: ContextFoldStatus,
  t: NotificationTranslate,
): string {
  const key = status === 'failed' ? 'notification.keeperFailed'
    : status === 'timed-out' ? 'notification.keeperTimedOut'
      : status === 'late-upgrade' ? 'notification.keeperFinishedLate'
        : 'notification.keeperFinished'
  const label = t(key)
  const suffix = sessionTitle.trim()
  return suffix === '' ? label : `${label} — ${suffix}`
}

/** Body for one context-fold notification: `<model> · 351k→150k` or the failure reason. */
export function contextFoldNotificationBody(
  facts: ContextFoldNotificationFacts,
  t: NotificationTranslate,
): string {
  if (facts.status === 'failed' || facts.status === 'timed-out') {
    const reason = facts.reason?.trim() ?? ''
    if (reason !== '') return reason
    return t(facts.status === 'timed-out' ? 'notification.keeperTimedOutUnknown' : 'notification.keeperFailedUnknown')
  }
  const parts: string[] = []
  const model = facts.modelLabel?.trim() ?? ''
  if (model !== '') parts.push(model)
  if (facts.tokensBefore !== undefined && facts.tokensAfter !== undefined) {
    parts.push(`${formatNotificationTokens(facts.tokensBefore)}→${formatNotificationTokens(facts.tokensAfter)}`)
  }
  return parts.join(' · ')
}

/** Decide whether one context-fold outcome should raise a notification. */
export function shouldNotifyContextFold(input: {
  readonly preferences: NotificationPreferences
  readonly permission: NotificationPermissionState
  readonly status: ContextFoldStatus
  readonly isSubagent: boolean
  readonly viewingSession: boolean
  readonly duplicate: boolean
}): boolean {
  if (!input.preferences.enabled || input.permission !== 'granted') return false
  if (!input.preferences.includeContextSummaries) return false
  if (input.isSubagent && !input.preferences.includeSubagents) return false
  if ((input.status === 'failed' || input.status === 'timed-out') && !input.preferences.notifyOnFailures) return false
  if (input.viewingSession && !input.preferences.notifyWhenFocused) return false
  return !input.duplicate
}

/** Whether one pending approval ask should raise a desktop notification. */
export function shouldNotifyApproval(input: {
  readonly preferences: NotificationPreferences
  readonly permission: NotificationPermissionState
  readonly viewingSession: boolean
  readonly duplicate: boolean
}): boolean {
  if (!input.preferences.enabled || input.permission !== 'granted') return false
  if (!input.preferences.includeApprovals) return false
  if (input.viewingSession && !input.preferences.notifyWhenFocused) return false
  return !input.duplicate
}

/** Whether one quota park/resume signal should raise a desktop notification. */
export function shouldNotifyQuota(input: {
  readonly preferences: NotificationPreferences
  readonly permission: NotificationPermissionState
  readonly isSubagent: boolean
  readonly viewingSession: boolean
  readonly duplicate: boolean
}): boolean {
  if (!input.preferences.enabled || input.permission !== 'granted') return false
  if (!input.preferences.includeQuota) return false
  if (input.isSubagent && !input.preferences.includeSubagents) return false
  if (input.viewingSession && !input.preferences.notifyWhenFocused) return false
  return !input.duplicate
}

/** Title for one quota park/resume notification. */
export function quotaParkNotificationTitle(
  sessionTitle: string,
  phase: 'parked' | 'resumed',
  t: NotificationTranslate,
): string {
  const label = t(phase === 'parked' ? 'notification.quotaParked' : 'notification.quotaResumed')
  const suffix = sessionTitle.trim()
  return suffix === '' ? label : `${label} — ${suffix}`
}

/** Provider/model route label, omitting absent or legacy-unknown parts. */
export function quotaNotificationRoute(provider?: string, model?: string): string | undefined {
  const clean = (value?: string): string | undefined => {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    if (trimmed === '' || trimmed.toLowerCase() === 'unknown') return undefined
    return trimmed
  }
  const p = clean(provider)
  const m = clean(model)
  if (p !== undefined && m !== undefined) return `${p}/${m}`
  return p ?? m
}

/** Local clock HH:MM with the viewer's zone abbreviation. */
export function quotaNotificationTime(epoch: number): string {
  const date = new Date(epoch)
  const clock = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  try {
    const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' })
      .formatToParts(date)
      .find(part => part.type === 'timeZoneName')?.value
    return zone === undefined || zone === '' ? clock : `${clock} ${zone}`
  } catch (_intlUnavailable) {
    return clock
  }
}

/** Quota window length: whole hours when exact, otherwise minutes. */
export function quotaNotificationWindow(minutes: number, t: NotificationTranslate): string {
  if (minutes % 60 === 0) return t('notification.quotaWindowHours', { hours: String(minutes / 60) })
  if (minutes > 60) {
    return t('notification.quotaWindowHoursMinutes', {
      hours: String(Math.floor(minutes / 60)), minutes: String(minutes % 60),
    })
  }
  return t('notification.quotaWindowMinutes', { minutes: String(minutes) })
}

/** Body for one quota park/resume notification: route, reset clock, continue note. */
export function quotaParkNotificationBody(
  facts: {
    readonly phase: 'parked' | 'resumed'
    readonly provider: string
    readonly model: string
    readonly resetAt: number
    readonly windowMinutes?: number
    readonly resumedAt?: number
  },
  t: NotificationTranslate,
): string {
  const route = quotaNotificationRoute(facts.provider, facts.model)
  const time = quotaNotificationTime(
    facts.phase === 'resumed' && facts.resumedAt !== undefined && Number.isFinite(facts.resumedAt) && facts.resumedAt > 0
      ? facts.resumedAt
      : facts.resetAt,
  )
  if (facts.phase === 'parked') {
    let body = route === undefined
      ? t('notification.quotaParkedBodyNoModel', { time })
      : t('notification.quotaParkedBody', { model: route, time })
    if (facts.windowMinutes !== undefined && Number.isFinite(facts.windowMinutes) && facts.windowMinutes > 0) {
      body = `${body} · ${t('notification.quotaWindow', { window: quotaNotificationWindow(facts.windowMinutes, t) })}`
    }
    return body
  }
  return route === undefined
    ? t('notification.quotaResumedBodyNoModel', { time })
    : t('notification.quotaResumedBody', { model: route, time })
}

/** Dedupe key for one quota park/resume phase of one session wait. */
export function quotaParkNotificationKey(sessionId: string, phase: string, resetAt: number): string {
  return `quota-park:${sessionId}:${phase}:${String(resetAt)}`
}

/** Localized title for one pending approval ask: `Approval needed — <role> in <session>`. */
export function approvalNotificationTitle(
  role: string,
  sessionTitle: string,
  t: NotificationTranslate,
): string {
  const cleanRole = role.trim() === '' ? t('notification.fallbackSubagent') : role.trim()
  const cleanSession = sessionTitle.trim() === '' ? '' : sessionTitle.trim()
  return cleanSession === ''
    ? t('notification.approvalNeededBare', { role: cleanRole })
    : t('notification.approvalNeeded', { role: cleanRole, session: cleanSession })
}

/** Storage key prefix for pending-approval notification dedupe. */
export const APPROVAL_DEDUPE_PREFIX = 'approval:'

/** Dedupe key for one pending approval ask. */
export function approvalNotificationKey(askId: string): string {
  return `${APPROVAL_DEDUPE_PREFIX}${askId}`
}

/** Storage key prefix for Context summary notification dedupe. */
export const CONTEXT_FOLD_DEDUPE_PREFIX = 'context-fold:'

/** Dedupe key for one folded session transaction. */
export function contextFoldNotificationKey(sessionId: string, compactionId: string): string {
  return `${CONTEXT_FOLD_DEDUPE_PREFIX}${sessionId}:${compactionId}`
}

/** Minimal storage surface for dedupe and leader election. */
export interface KeyValueStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** localStorage key holding recently handled (session, turn) keys. */
export const NOTIFICATION_SEEN_KEY = 'dsh_notifications_seen_v1'

/** Upper bound on remembered dedupe keys. */
const SEEN_LIMIT = 200

/**
 * Persistent per-(session, turn) dedupe ledger across reconnects and reloads.
 */
export class NotificationDedupe {
  private readonly seen: string[]
  private readonly present: Set<string>

  /**
   * @param storage - optional storage; memory-only when absent or unavailable.
   */
  constructor(private readonly storage?: KeyValueStorage) {
    this.seen = loadSeen(storage)
    this.present = new Set(this.seen)
  }

  /**
   * Whether this turn was already handled.
   * @param sessionId - Session identity.
   * @param turn - durable turn number.
   * @returns true when previously recorded.
   */
  has(sessionId: string, turn: number): boolean {
    return this.present.has(notificationKey(sessionId, turn))
  }

  /**
   * Record one handled turn.
   * @param sessionId - Session identity.
   * @param turn - durable turn number.
   */
  mark(sessionId: string, turn: number): void {
    this.markKey(notificationKey(sessionId, turn))
  }

  /**
   * Whether an arbitrary stable notification key was already handled.
   * @param key - dedupe key (turn or context-fold).
   * @returns true when previously recorded.
   */
  hasKey(key: string): boolean {
    return this.present.has(key)
  }

  /**
   * Record an arbitrary stable notification key.
   * @param key - dedupe key (turn or context-fold).
   */
  markKey(key: string): void {
    if (this.present.has(key)) return
    this.present.add(key)
    this.seen.push(key)
    while (this.seen.length > SEEN_LIMIT) {
      const removed = this.seen.shift()
      if (removed !== undefined) this.present.delete(removed)
    }
    this.persist()
  }

  private persist(): void {
    try {
      this.storage?.setItem(NOTIFICATION_SEEN_KEY, JSON.stringify(this.seen))
    } catch {
      // Storage unavailable (private mode, quota): memory dedupe still holds.
    }
  }
}

function loadSeen(storage: KeyValueStorage | undefined): string[] {
  try {
    const raw = storage?.getItem(NOTIFICATION_SEEN_KEY)
    if (raw === null || raw === undefined) return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

/** Storage key holding the current notifier tab lease. */
export const NOTIFICATION_LEADER_KEY = 'dsh_notifications_leader_v1'

/** Saved leader lease shape. */
interface LeaderLease {
  readonly tabId: string
  readonly expiresAt: number
}

function parseLease(raw: string | null): LeaderLease | undefined {
  if (raw === null) return undefined
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null) return undefined
    const record = value as { tabId?: unknown; expiresAt?: unknown }
    if (typeof record.tabId !== 'string' || typeof record.expiresAt !== 'number') return undefined
    return { tabId: record.tabId, expiresAt: record.expiresAt }
  } catch {
    return undefined
  }
}

/**
 * Single-tab notifier leader over a shared storage lease. One tab holds the
 * lease while alive; other tabs defer so the browser shows one notification.
 */
export class NotificationLeader {
  private readonly tabId: string

  /**
   * @param storage - shared storage (localStorage in the browser).
   * @param tabId - unique tab identity; random by default.
   * @param now - clock used for lease expiry.
   * @param leaseMs - lease duration; must exceed the heartbeat interval.
   */
  constructor(
    private readonly storage: KeyValueStorage,
    tabId?: string,
    private readonly now: () => number = () => Date.now(),
    private readonly leaseMs = 3000,
  ) {
    this.tabId = tabId ?? randomTabId()
  }

  /**
   * Whether this tab may raise the notification right now; claims or renews
   * the lease when no other live tab holds it.
   * @returns true when this tab is the leader.
   */
  isLeader(): boolean {
    const lease = this.read()
    if (lease !== undefined && lease.tabId !== this.tabId && lease.expiresAt > this.now()) return false
    this.write()
    return true
  }

  /** Refresh the lease when this tab already owns it (heartbeat). */
  renew(): void {
    const lease = this.read()
    if (lease !== undefined && lease.tabId !== this.tabId && lease.expiresAt > this.now()) return
    this.write()
  }

  /** Release the lease when this tab owns it. */
  release(): void {
    try {
      if (this.read()?.tabId === this.tabId) this.storage.removeItem(NOTIFICATION_LEADER_KEY)
    } catch {
      // Storage unavailable: nothing to release.
    }
  }

  private read(): LeaderLease | undefined {
    try {
      return parseLease(this.storage.getItem(NOTIFICATION_LEADER_KEY))
    } catch {
      return undefined
    }
  }

  private write(): void {
    try {
      this.storage.setItem(NOTIFICATION_LEADER_KEY, JSON.stringify({ tabId: this.tabId, expiresAt: this.now() + this.leaseMs }))
    } catch {
      // Storage unavailable: every tab notifies; the Notification tag still dedupes.
    }
  }
}

function randomTabId(): string {
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}
