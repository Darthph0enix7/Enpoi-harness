/**
 * Desktop notification policy: title/body formatting over preset, role, and
 * user-role registries; per-(session, turn) dedupe and replay suppression;
 * focus/visibility/preference gating; single-tab leader election; click
 * activation; settings-controller permission flow; list-snapshot facts.
 */
import { describe, expect, it, vi } from 'vitest'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import { en } from '../src/client/locales.ts'
import {
  NotificationDedupe, NotificationLeader, NOTIFICATION_LEADER_KEY, NOTIFICATION_SEEN_KEY,
  DEFAULT_NOTIFICATION_PREFERENCES, approvalNotificationKey, approvalNotificationTitle, formatModelLabel,
  notificationBody, notificationPreferencesOf, notificationTag, notificationTitle,
  resolvePresetDisplayName, resolveSubagentDisplayName, shouldNotify, shouldNotifyApproval, titleCaseId,
  type KeyValueStorage, type NotificationPermissionState,
  type NotificationPreferences, type NotificationTranslate, type TurnOutcome,
} from '../src/client/notifications.ts'
import {
  NotificationCenter, memoryStorage, notificationStorage,
  type NotificationCenterDeps, type NotificationTurnEvent, type ShownNotification,
} from '../src/client/notification-center.ts'
import {
  NotificationSettingsController,
  type NotificationConfigSource, type NotificationPermissionSource,
} from '../src/client/notification-settings.ts'
import {
  NotificationRegistries, fetchEffectiveRoleRows, parseRoleRows,
} from '../src/client/notification-registries.ts'
import {
  mainSessionIdFromList, parentTitleFromList, sessionFactsFromList,
} from '../src/client/notification-session.ts'

const t: NotificationTranslate = (key, params) => {
  const template = en[key]
  return template.replace(/\{(\w+)\}/gu, (match, name: string) => params?.[name] ?? match)
}

class FakeStorage implements KeyValueStorage {
  readonly values = new Map<string, string>()
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  setItem(key: string, value: string): void { this.values.set(key, value) }
  removeItem(key: string): void { this.values.delete(key) }
}

interface Harness {
  readonly shown: ShownNotification[]
  readonly focused: number[]
  readonly opened: string[]
  emit(event: NotificationTurnEvent): void
  readonly deps: NotificationCenterDeps
  readonly preferences: { value: NotificationPreferences }
}

function harness(overrides: Partial<NotificationCenterDeps> = {}): Harness {
  const listeners = new Set<(event: NotificationTurnEvent) => void>()
  const shown: ShownNotification[] = []
  const focused: number[] = []
  const opened: string[] = []
  const preferences = { value: { ...DEFAULT_NOTIFICATION_PREFERENCES } }
  const storage = new FakeStorage()
  const deps: NotificationCenterDeps = {
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    preferences: () => preferences.value,
    permission: () => 'granted',
    session: () => ({
      sessionId: 's1', displayTitle: 'Fix parser', isSubagent: false,
      preset: 'orchestrator', model: { provider: 'deepseek', model: 'deepseek-chat' },
    }),
    parentTitle: () => undefined,
    presets: () => [{ id: 'orchestrator', name: 'Orchestrator' }],
    roles: () => [{ id: 'fixer' }],
    catalogGroups: () => [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
    currentMainSessionId: () => undefined,
    visibleAndFocused: () => false,
    translate: () => t,
    show: (notification) => { shown.push(notification) },
    focusWindow: () => { focused.push(1) },
    openSession: (id) => { opened.push(id) },
    dedupe: new NotificationDedupe(storage),
    leader: new NotificationLeader(storage, 'tab-a'),
    ...overrides,
  }
  return { shown, focused, opened, deps, preferences, emit: (event) => { for (const listener of listeners) listener(event) } }
}

function fakeConfig(initial: Record<string, boolean> = {}) {
  const value: Record<string, boolean> = { ...initial }
  let accept = true
  const listeners = new Set<() => void>()
  const sets: [string, boolean][] = []
  const source: NotificationConfigSource = {
    getSnapshot: () => ({ value }),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: async (field, next) => {
      sets.push([field, next as boolean])
      if (!accept) return false
      value[field] = next as boolean
      for (const listener of listeners) listener()
      return true
    },
  }
  const notify = (): void => { for (const listener of listeners) listener() }
  return { source, sets, value, refuseNext: () => { accept = false }, notify, setAccept: (next: boolean) => { accept = next } }
}

function fakePermission(
  initial: NotificationPermissionState,
  result?: NotificationPermissionState,
) {
  let state = initial
  let requestResult = result
  const listeners = new Set<() => void>()
  const source: NotificationPermissionSource = {
    get: () => state,
    request: async () => {
      if (requestResult !== undefined) {
        state = requestResult
        requestResult = undefined
      }
      for (const listener of listeners) listener()
      return state
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return { source, notify: () => { for (const listener of listeners) listener() }, set: (next: typeof state) => { state = next } }
}

function summary(id: string, patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: SessionId(id),
    displayTitle: patch.displayTitle ?? id,
    running: false,
    retainedBy: {},
    blank: false,
    updatedAt: 1,
    ...patch,
  }
}

describe('notification formatting', () => {
  it('resolves preset display names from the roster, user presets, and fallbacks', () => {
    expect(resolvePresetDisplayName('orchestrator', [{ id: 'orchestrator', name: 'Orchestrator' }], 'Agent')).toBe('Orchestrator')
    expect(resolvePresetDisplayName('custom', [{ id: 'custom', name: 'My Custom Agent' }], 'Agent')).toBe('My Custom Agent')
    expect(resolvePresetDisplayName('my-agent', [], 'Agent')).toBe('My Agent')
    expect(resolvePresetDisplayName(null, [], 'Agent')).toBe('Agent')
    expect(resolvePresetDisplayName('', [], 'Agent')).toBe('Agent')
    expect(titleCaseId('code_reviewer-roles')).toBe('Code Reviewer Roles')
    expect(titleCaseId('')).toBe('')
  })

  it('resolves subagent role display names from built-in, labeled user roles, and fallback', () => {
    const roles = [
      { id: 'fixer' },
      { id: 'explorer', label: 'Code Explorer' },
      { id: 'reviewer', label: 'Code Reviewer' },
    ]
    expect(resolveSubagentDisplayName({ label: 'Fixer: patch the parser' }, roles, 'Subagent')).toBe('Fixer')
    expect(resolveSubagentDisplayName({ title: 'explorer: map modules' }, roles, 'Subagent')).toBe('Code Explorer')
    expect(resolveSubagentDisplayName({ label: 'check auth', title: 'reviewer: check auth' }, roles, 'Subagent')).toBe('Code Reviewer')
    expect(resolveSubagentDisplayName({ label: 'council debater: explorer notes' }, roles, 'Subagent')).toBe('Code Explorer')
    expect(resolveSubagentDisplayName({ label: 'only a task label' }, roles, 'Subagent')).toBe('Subagent')
    expect(resolveSubagentDisplayName({}, roles, 'Subagent')).toBe('Subagent')
  })

  it('formats titles and two-line bodies for completion, failure, stop, and subagents', () => {
    expect(notificationTitle('Orchestrator', 'completed', t)).toBe('Orchestrator finished')
    expect(notificationTitle('Fixer', 'failed', t)).toBe('Fixer failed')
    expect(notificationTitle('Fixer', 'stopped', t)).toBe('Fixer stopped')
    const main = notificationBody({
      outcome: 'completed', agentName: 'Orchestrator', isSubagent: false,
      sessionTitle: 'Fix parser', modelLabel: 'DeepSeek/DeepSeek Chat',
    }, t)
    expect(main).toBe('Fix parser\nDeepSeek/DeepSeek Chat')
    const sub = notificationBody({
      outcome: 'completed', agentName: 'Fixer', isSubagent: true,
      sessionTitle: 'child title', parentTitle: 'Parent task', modelLabel: 'DeepSeek/DeepSeek Chat',
    }, t)
    expect(sub).toBe('in Parent task\nDeepSeek/DeepSeek Chat')
    expect(notificationBody({ outcome: 'completed', agentName: 'Fixer', isSubagent: true, sessionTitle: 'child title' }, t))
      .toBe('child title')
    expect(notificationBody({ outcome: 'completed', agentName: 'Fixer', isSubagent: false }, t)).toBe('')
  })

  it('formats short model labels from the catalog and falls back to provider/model', () => {
    const groups = [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }]
    expect(formatModelLabel({ provider: 'deepseek', model: 'deepseek-chat' }, groups)).toBe('DeepSeek/DeepSeek Chat')
    expect(formatModelLabel({ provider: 'openai', model: 'gpt-4o' }, groups)).toBe('openai/gpt-4o')
    expect(formatModelLabel({ provider: 'openai', model: 'gpt-4o' }, undefined)).toBe('openai/gpt-4o')
    expect(formatModelLabel(null, groups)).toBeUndefined()
    expect(formatModelLabel({ provider: ' ', model: 'gpt' }, groups)).toBeUndefined()
  })

  it('derives preferences from Host Config fields with shipped defaults', () => {
    expect(notificationPreferencesOf(undefined)).toEqual(DEFAULT_NOTIFICATION_PREFERENCES)
    expect(notificationPreferencesOf({ desktopNotifications: false, desktopNotificationsSubagents: false })).toMatchObject({
      enabled: false, includeSubagents: false, notifyWhenFocused: false, notifyOnFailures: true,
    })
  })
})

describe('notification delivery policy', () => {
  const base = {
    preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES },
    permission: 'granted' as const,
    outcome: 'completed' as TurnOutcome,
    isSubagent: false,
    viewingSession: false,
    duplicate: false,
  }

  it('gates on enabled, permission, subagent preference, failures, focus, and dedupe', () => {
    expect(shouldNotify(base)).toBe(true)
    expect(shouldNotify({ ...base, preferences: { ...base.preferences, enabled: false } })).toBe(false)
    expect(shouldNotify({ ...base, permission: 'default' })).toBe(false)
    expect(shouldNotify({ ...base, permission: 'denied' })).toBe(false)
    expect(shouldNotify({ ...base, permission: 'unsupported' })).toBe(false)
    expect(shouldNotify({ ...base, isSubagent: true, preferences: { ...base.preferences, includeSubagents: false } })).toBe(false)
    expect(shouldNotify({ ...base, outcome: 'failed', preferences: { ...base.preferences, notifyOnFailures: false } })).toBe(false)
    expect(shouldNotify({ ...base, outcome: 'stopped', preferences: { ...base.preferences, notifyOnFailures: false } })).toBe(false)
    expect(shouldNotify({ ...base, viewingSession: true })).toBe(false)
    expect(shouldNotify({ ...base, viewingSession: true, preferences: { ...base.preferences, notifyWhenFocused: true } })).toBe(true)
    expect(shouldNotify({ ...base, duplicate: true })).toBe(false)
  })

  it('notifies once per (session, turn) and suppresses duplicates across reloads', () => {
    const storage = new FakeStorage()
    const first = harness({ dedupe: new NotificationDedupe(storage), leader: new NotificationLeader(storage, 'tab-a') })
    const center = new NotificationCenter(first.deps)
    first.emit({ sessionId: 's1', turn: 3, outcome: 'completed' })
    first.emit({ sessionId: 's1', turn: 3, outcome: 'completed' })
    expect(first.shown).toHaveLength(1)
    expect(first.shown[0]).toMatchObject({
      title: 'Orchestrator finished',
      body: 'Fix parser\nDeepSeek/DeepSeek Chat',
      tag: notificationTag('s1', 3),
      sessionId: 's1', turn: 3, outcome: 'completed',
    })
    center.dispose()
    // A reloaded tab with shared storage still knows the turn was handled.
    const second = harness({ dedupe: new NotificationDedupe(storage), leader: new NotificationLeader(storage, 'tab-b') })
    const reloaded = new NotificationCenter(second.deps)
    second.emit({ sessionId: 's1', turn: 3, outcome: 'completed' })
    expect(second.shown).toHaveLength(0)
    second.emit({ sessionId: 's1', turn: 4, outcome: 'failed' })
    expect(second.shown.map(item => item.title)).toEqual(['Orchestrator failed'])
    reloaded.dispose()
    expect(JSON.parse(storage.getItem(NOTIFICATION_SEEN_KEY) ?? '[]')).toContain('s1:4')
  })

  it('suppresses the visible, focused tab viewing the same session unless the setting allows it', () => {
    const viewing: Partial<NotificationCenterDeps> = {
      visibleAndFocused: () => true,
      currentMainSessionId: () => 's1',
    }
    const suppressed = harness(viewing)
    const center = new NotificationCenter(suppressed.deps)
    suppressed.emit({ sessionId: 's1', turn: 1, outcome: 'completed' })
    expect(suppressed.shown).toEqual([])
    center.dispose()
    const allowed = harness({ ...viewing })
    allowed.preferences.value.notifyWhenFocused = true
    const allowedCenter = new NotificationCenter(allowed.deps)
    allowed.emit({ sessionId: 's1', turn: 1, outcome: 'completed' })
    expect(allowed.shown).toHaveLength(1)
    allowedCenter.dispose()
    const other = harness({ ...viewing, currentMainSessionId: () => 'other' })
    const otherCenter = new NotificationCenter(other.deps)
    other.emit({ sessionId: 's1', turn: 1, outcome: 'completed' })
    expect(other.shown).toHaveLength(1)
    otherCenter.dispose()
  })

  it('notifies only from the leader tab', () => {
    const storage = new FakeStorage()
    let now = 1000
    const leaderA = new NotificationLeader(storage, 'tab-a', () => now, 3000)
    const leaderB = new NotificationLeader(storage, 'tab-b', () => now, 3000)
    expect(leaderA.isLeader()).toBe(true)
    const tabA = harness({ leader: leaderA })
    const tabB = harness({ leader: leaderB })
    const centerA = new NotificationCenter(tabA.deps)
    const centerB = new NotificationCenter(tabB.deps)
    tabA.emit({ sessionId: 's1', turn: 1, outcome: 'completed' })
    expect(tabA.shown).toHaveLength(1)
    expect(tabB.shown).toHaveLength(0)
    // B observes independently; only its leader lease blocks it until A expires.
    now = 5000
    expect(leaderB.isLeader()).toBe(true)
    centerA.dispose()
    centerB.dispose()
  })

  it('formats subagent events with the parent title and exposes failure outcomes', () => {
    const h = harness({
      session: () => ({
        sessionId: 'child', isSubagent: true, parentId: 's1', preset: null,
        subagentLabel: 'Fixer: patch the parser', displayTitle: 'Fixer: patch the parser',
        model: { provider: 'deepseek', model: 'deepseek-chat' },
      }),
      parentTitle: () => 'Parent task',
      roles: () => [{ id: 'fixer' }],
    })
    const center = new NotificationCenter(h.deps)
    h.emit({ sessionId: 'child', turn: 2, outcome: 'stopped' })
    expect(h.shown[0]).toMatchObject({
      title: 'Fixer stopped',
      body: 'in Parent task\nDeepSeek/DeepSeek Chat',
    })
    center.dispose()
  })

  it('activates a notification click by focusing the window and opening its session', () => {
    const h = harness()
    const center = new NotificationCenter(h.deps)
    center.activate('s9')
    expect(h.focused).toHaveLength(1)
    expect(h.opened).toEqual(['s9'])
    center.dispose()
  })
})

describe('NotificationLeader and dedupe storage', () => {
  it('elects one leader, expires stale leases, renews, and releases', () => {
    const storage = new FakeStorage()
    let now = 100
    const a = new NotificationLeader(storage, 'a', () => now, 3000)
    const b = new NotificationLeader(storage, 'b', () => now, 3000)
    expect(a.isLeader()).toBe(true)
    expect(b.isLeader()).toBe(false)
    a.renew()
    expect(JSON.parse(storage.getItem(NOTIFICATION_LEADER_KEY) ?? '{}')).toMatchObject({ tabId: 'a' })
    now = 5000
    expect(b.isLeader()).toBe(true)
    a.release()
    expect(JSON.parse(storage.getItem(NOTIFICATION_LEADER_KEY) ?? '{}')).toMatchObject({ tabId: 'b' })
    b.release()
    expect(storage.getItem(NOTIFICATION_LEADER_KEY)).toBeNull()
  })

  it('survives unavailable storage and caps remembered dedupe keys', () => {
    const bad: KeyValueStorage = {
      getItem: () => { throw new Error('blocked') },
      setItem: () => { throw new Error('blocked') },
      removeItem: () => { throw new Error('blocked') },
    }
    const dedupe = new NotificationDedupe(bad)
    expect(dedupe.has('a', 1)).toBe(false)
    dedupe.mark('a', 1)
    dedupe.mark('a', 1)
    expect(dedupe.has('a', 1)).toBe(true)
    const leader = new NotificationLeader(bad, 'x')
    expect(leader.isLeader()).toBe(true)
    leader.renew()
    leader.release()
    const storage = new FakeStorage()
    const capped = new NotificationDedupe(storage)
    for (let turn = 1; turn <= 205; turn += 1) capped.mark('s', turn)
    const seen = JSON.parse(storage.getItem(NOTIFICATION_SEEN_KEY) ?? '[]') as string[]
    expect(seen).toHaveLength(200)
    expect(capped.has('s', 1)).toBe(false)
    expect(capped.has('s', 205)).toBe(true)
    expect(notificationStorage(() => undefined)).not.toBeNull()
    expect(notificationStorage(() => { throw new Error('no') })).not.toBeNull()
    expect(memoryStorage().getItem('x')).toBeNull()
  })
})

describe('NotificationSettingsController', () => {
  it('defaults on, gates enabling on permission, and persists toggles', async () => {
    const config = fakeConfig()
    const permission = fakePermission('default', 'granted')
    const controller = new NotificationSettingsController(config.source, permission.source)
    const seen: unknown[] = []
    const off = controller.store.subscribe(() => { seen.push(controller.store.getSnapshot()) })
    expect(controller.store.getSnapshot()).toEqual({
      preferences: DEFAULT_NOTIFICATION_PREFERENCES,
      permission: 'default',
      effectiveEnabled: false,
    })
    await controller.setEnabled(true)
    expect(permission.source.get()).toBe('granted')
    expect(config.sets).toEqual([['desktopNotifications', true]])
    expect(controller.store.getSnapshot()).toMatchObject({ permission: 'granted', effectiveEnabled: true })
    await controller.setOption('includeSubagents', false)
    await controller.setOption('notifyWhenFocused', true)
    await controller.setOption('notifyOnFailures', false)
    expect(config.sets.slice(1)).toEqual([
      ['desktopNotificationsSubagents', false],
      ['desktopNotificationsFocused', true],
      ['desktopNotificationsFailures', false],
    ])
    expect(controller.store.getSnapshot().preferences).toMatchObject({
      includeSubagents: false, notifyWhenFocused: true, notifyOnFailures: false,
    })
    await controller.setEnabled(false)
    expect(config.source.getSnapshot().value?.desktopNotifications).toBe(false)
    expect(controller.store.getSnapshot().effectiveEnabled).toBe(false)
    permission.notify()
    config.notify()
    expect(seen.length).toBeGreaterThan(0)
    off()
    controller.dispose()
  })

  it('leaves the switch off on denial or unsupported, and rejects refused writes', async () => {
    const deniedConfig = fakeConfig()
    const denied = new NotificationSettingsController(deniedConfig.source, fakePermission('default', 'denied').source)
    await denied.setEnabled(true)
    expect(deniedConfig.sets).toEqual([])
    expect(denied.store.getSnapshot().effectiveEnabled).toBe(false)
    denied.dispose()
    const unsupportedConfig = fakeConfig()
    const unsupported = new NotificationSettingsController(unsupportedConfig.source, fakePermission('unsupported').source)
    await unsupported.setEnabled(true)
    expect(unsupportedConfig.sets).toEqual([])
    unsupported.dispose()
    const config = fakeConfig({ desktopNotifications: true })
    config.setAccept(false)
    const refused = new NotificationSettingsController(config.source, fakePermission('granted').source)
    await expect(refused.setOption('includeSubagents', false)).rejects.toThrow('not accepted')
    refused.dispose()
  })
})

describe('NotificationRegistries and effective role rows', () => {
  it('caches rows, shares concurrent reads, and keeps the last good rows on failure', async () => {
    let presetResult: readonly { id: string; name?: string }[] | undefined = [{ id: 'orchestrator', name: 'Orchestrator' }]
    let roleResult: readonly { id: string; label?: string }[] | undefined = [{ id: 'fixer' }]
    let presetCalls = 0
    const registries = new NotificationRegistries({
      presets: async () => {
        presetCalls += 1
        if (presetResult === undefined) throw new Error('offline')
        return presetResult
      },
      roles: async () => roleResult,
    })
    expect(registries.presets()).toEqual([])
    await Promise.all([registries.refreshPresets(), registries.refreshPresets()])
    expect(presetCalls).toBe(1)
    expect(registries.presets()).toEqual([{ id: 'orchestrator', name: 'Orchestrator' }])
    await registries.refreshRoles()
    expect(registries.roles()).toEqual([{ id: 'fixer' }])
    presetResult = undefined
    roleResult = undefined
    await registries.refreshPresets()
    await registries.refreshRoles()
    expect(registries.presets()).toEqual([{ id: 'orchestrator', name: 'Orchestrator' }])
    expect(registries.roles()).toEqual([{ id: 'fixer' }])
  })

  it('parses role rows and reads the enpoiRoles RPC fail-open', async () => {
    expect(parseRoleRows({ roles: [{ id: 'fixer', label: 'Fixer' }, { id: '' }, null, { id: 'x' }] }))
      .toEqual([{ id: 'fixer', label: 'Fixer' }, { id: 'x' }])
    expect(parseRoleRows({ roles: 'nope' })).toBeUndefined()
    expect(parseRoleRows(null)).toBeUndefined()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ result: { ok: true, value: { roles: [{ id: 'reviewer', label: 'Code Reviewer' }] } } }) })
    expect(await fetchEffectiveRoleRows()).toEqual([{ id: 'reviewer', label: 'Code Reviewer' }])
    fetchMock.mockResolvedValueOnce({ ok: false })
    expect(await fetchEffectiveRoleRows()).toBeUndefined()
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ result: { ok: false } }) })
    expect(await fetchEffectiveRoleRows()).toBeUndefined()
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => null })
    expect(await fetchEffectiveRoleRows()).toBeUndefined()
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ result: { ok: true, value: { roles: [] } } }) })
    expect(await fetchEffectiveRoleRows()).toEqual([])
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    expect(await fetchEffectiveRoleRows()).toBeUndefined()
    vi.unstubAllGlobals()
  })
})

describe('notification session facts', () => {
  it('reads title, preset, model, parent, and subagent identity from the list snapshot', () => {
    const parent = summary('parent', { displayTitle: 'Parent task', retainedBy: { mainView: 1 } })
    const child = summary('child', {
      displayTitle: 'Fixer: patch',
      parentId: SessionId('parent'),
      origin: 'subagent',
      projectionValues: {
        subagent: { mode: 'continuable', label: 'Fixer: patch', seq: SessionSeq(1) },
        agentPreset: null,
        modelSelection: {
          lastUsed: { provider: 'deepseek', model: 'deepseek-chat' },
          next: { provider: 'deepseek', model: 'other' },
        },
      },
    })
    const roster = summary('roster', {
      displayTitle: 'Orchestrator task',
      projectionValues: {
        agentPreset: 'orchestrator',
        modelSelection: { lastUsed: null, next: { provider: 'deepseek', model: 'deepseek-chat' } },
      },
    })
    const list: SessionListState = {
      ids: [parent.id, child.id, roster.id],
      byId: { [parent.id]: parent, [child.id]: child, [roster.id]: roster },
      phase: 'ready',
      projectionsBySession: {
        [parent.id]: {
          state: 'ready',
          error: null,
          values: { subagentCatalog: [{ id: SessionId('catalog-child'), mode: 'one-shot', label: 'Explorer: map', createdAt: 1, seq: SessionSeq(1) }] },
        },
      },
    }
    expect(sessionFactsFromList(list, parent.id)).toMatchObject({ sessionId: 'parent', isSubagent: false, displayTitle: 'Parent task' })
    expect(sessionFactsFromList(list, child.id)).toMatchObject({
      isSubagent: true, parentId: 'parent', subagentLabel: 'Fixer: patch',
      model: { provider: 'deepseek', model: 'deepseek-chat' },
    })
    expect(sessionFactsFromList(list, roster.id)).toMatchObject({
      preset: 'orchestrator', model: { provider: 'deepseek', model: 'deepseek-chat' },
    })
    expect(sessionFactsFromList(list, SessionId('catalog-child'))).toMatchObject({
      isSubagent: true, parentId: 'parent', subagentLabel: 'Explorer: map', displayTitle: 'Explorer: map', model: null,
    })
    expect(sessionFactsFromList(list, SessionId('missing'))).toBeUndefined()
    expect(parentTitleFromList(list, 'parent')).toBe('Parent task')
    expect(parentTitleFromList(list, 'missing')).toBeUndefined()
    expect(mainSessionIdFromList(list)).toBe(parent.id)
  })
})


describe('pending approval ask notifications', () => {
  it('formats the approval title as role in session and honors the preference gate', () => {
    expect(approvalNotificationTitle('Fixer', 'Fix parser', t)).toBe('Approval needed — Fixer in Fix parser')
    expect(approvalNotificationTitle('Fixer', '', t)).toBe('Approval needed — Fixer')
    expect(approvalNotificationTitle('', 'Fix parser', t)).toBe('Approval needed — Subagent in Fix parser')
    expect(approvalNotificationKey('a1')).toBe('approval:a1')
    const base = { preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES }, permission: 'granted' as const, viewingSession: false, duplicate: false }
    expect(shouldNotifyApproval(base)).toBe(true)
    expect(shouldNotifyApproval({ ...base, preferences: { ...base.preferences, includeApprovals: false } })).toBe(false)
    expect(shouldNotifyApproval({ ...base, viewingSession: true })).toBe(false)
    expect(shouldNotifyApproval({
      ...base, viewingSession: true, preferences: { ...base.preferences, notifyWhenFocused: true },
    })).toBe(true)
    expect(shouldNotifyApproval({ ...base, duplicate: true })).toBe(false)
    expect(notificationPreferencesOf({ desktopNotificationsApprovals: false }).includeApprovals)
      .toBe(false)
  })

  it('shows one approval notification per ask through the center and dedupes replays', () => {
    const h = harness()
    const center = new NotificationCenter(h.deps)
    const event = { id: 'child-1:call-9', sessionId: 's1', toolName: 'bash', role: 'Fixer: Adopt harness' }
    center.handleApprovalAsk(event)
    center.handleApprovalAsk(event)
    expect(h.shown).toHaveLength(1)
    expect(h.shown[0]).toMatchObject({
      kind: 'approval', outcome: 'approval', sessionId: 's1', title: 'Approval needed — Fixer in Fix parser', body: 'bash',
    })
    center.dispose()
  })
})
