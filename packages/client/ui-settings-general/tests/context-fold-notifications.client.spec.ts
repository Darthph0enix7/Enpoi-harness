/**
 * Context Keeper/summariser desktop notifications (W92): title/body copy,
 * finished/failed delivery gating over the "Context summaries" preference,
 * per-transaction dedupe, model label + token movement, and settings wiring.
 */
import { describe, expect, it } from 'vitest'
import { en } from '../src/client/locales.ts'
import {
  DEFAULT_NOTIFICATION_PREFERENCES, NotificationDedupe, NotificationLeader,
  contextFoldNotificationBody, contextFoldNotificationTitle, contextFoldNotificationKey,
  formatNotificationTokens, notificationPreferencesOf, shouldNotifyContextFold,
  type KeyValueStorage, type NotificationPreferences, type NotificationTranslate,
} from '../src/client/notifications.ts'
import {
  NotificationCenter, type NotificationCenterDeps, type NotificationContextFoldEvent, type ShownNotification,
} from '../src/client/notification-center.ts'
import { NotificationSettingsController } from '../src/client/notification-settings.ts'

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

function harness(overrides: Partial<NotificationCenterDeps> = {}) {
  const listeners = new Set<(event: NotificationContextFoldEvent) => void>()
  const shown: ShownNotification[] = []
  const preferences = { value: { ...DEFAULT_NOTIFICATION_PREFERENCES } as NotificationPreferences }
  const storage = new FakeStorage()
  const deps: NotificationCenterDeps = {
    subscribe: () => () => {},
    subscribeContextFold: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    preferences: () => preferences.value,
    permission: () => 'granted',
    session: () => ({ sessionId: 's1', displayTitle: 'Fix parser', isSubagent: false }),
    parentTitle: () => undefined,
    presets: () => [],
    roles: () => [],
    catalogGroups: () => [{
      id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
    }],
    currentMainSessionId: () => undefined,
    visibleAndFocused: () => false,
    translate: () => t,
    show: (shownPayload) => { shown.push(shownPayload) },
    focusWindow: () => {},
    openSession: () => {},
    dedupe: new NotificationDedupe(storage),
    leader: new NotificationLeader(storage, 'tab-a'),
    ...overrides,
  }
  const center = new NotificationCenter(deps)
  return {
    center, shown, preferences, storage,
    emit: (event: NotificationContextFoldEvent) => { for (const listener of listeners) listener(event) },
  }
}

describe('context summary notification formatting', () => {
  it('formats compact token counts and the finished/failed copy', () => {
    expect(formatNotificationTokens(999)).toBe('999')
    expect(formatNotificationTokens(351_400)).toBe('351k')
    expect(formatNotificationTokens(1_250_000)).toBe('1.3M')
    expect(formatNotificationTokens(Number.NaN)).toBe('0')
    expect(contextFoldNotificationTitle('Fix parser', 'finished', t)).toBe('Context Keeper finished — Fix parser')
    expect(contextFoldNotificationTitle('', 'failed', t)).toBe('Context Keeper failed')
    expect(contextFoldNotificationBody({
      status: 'finished', sessionTitle: 'Fix parser', modelLabel: 'DeepSeek/DeepSeek Chat',
      tokensBefore: 351_400, tokensAfter: 150_200,
    }, t)).toBe('DeepSeek/DeepSeek Chat · 351k→150k')
    expect(contextFoldNotificationBody({ status: 'failed', sessionTitle: 'Fix parser', reason: 'AUTH dead' }, t)).toBe('AUTH dead')
    expect(contextFoldNotificationBody({ status: 'failed', sessionTitle: 'Fix parser' }, t))
      .toBe('Context Keeper failed')
    expect(contextFoldNotificationTitle('Fix parser', 'timed-out', t)).toBe('Context Keeper timed out — Fix parser')
    expect(contextFoldNotificationTitle('', 'late-upgrade', t)).toBe('Context Keeper finished (late)')
    expect(contextFoldNotificationBody({
      status: 'timed-out', sessionTitle: 'Fix parser', modelLabel: 'DeepSeek/DeepSeek Chat',
      reason: 'Keeper did not finish within 600s',
    }, t)).toBe('Keeper did not finish within 600s')
    expect(contextFoldNotificationBody({
      status: 'late-upgrade', sessionTitle: 'Fix parser', modelLabel: 'DeepSeek/DeepSeek Chat',
      tokensBefore: 351_400, tokensAfter: 150_200,
    }, t)).toBe('DeepSeek/DeepSeek Chat · 351k→150k')
  })

  it('gates on the Context summaries preference, failure pref, focus, and subagents', () => {
    const base = {
      preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES },
      permission: 'granted' as const,
      status: 'finished' as const,
      isSubagent: false,
      viewingSession: false,
      duplicate: false,
    }
    expect(shouldNotifyContextFold(base)).toBe(true)
    expect(shouldNotifyContextFold({ ...base, preferences: { ...base.preferences, includeContextSummaries: false } })).toBe(false)
    const noFailures = { ...base.preferences, notifyOnFailures: false }
    expect(shouldNotifyContextFold({ ...base, status: 'failed', preferences: noFailures })).toBe(false)
    expect(shouldNotifyContextFold({ ...base, status: 'timed-out', preferences: noFailures })).toBe(false)
    expect(shouldNotifyContextFold({ ...base, status: 'timed-out' })).toBe(true)
    expect(shouldNotifyContextFold({ ...base, status: 'late-upgrade' })).toBe(true)
    expect(shouldNotifyContextFold({ ...base, viewingSession: true })).toBe(false)
    const noSubagents = { ...base.preferences, includeSubagents: false }
    expect(shouldNotifyContextFold({ ...base, isSubagent: true, preferences: noSubagents })).toBe(false)
    expect(shouldNotifyContextFold({ ...base, duplicate: true })).toBe(false)
    expect(notificationPreferencesOf({ desktopNotificationsContext: false }).includeContextSummaries).toBe(false)
    expect(DEFAULT_NOTIFICATION_PREFERENCES.includeContextSummaries).toBe(true)
  })
})

describe('NotificationCenter context fold delivery', () => {
  it('shows a finished fold with model, tokens, session title, and dedupes per transaction', () => {
    const h = harness()
    const event: NotificationContextFoldEvent = {
      sessionId: 's1', compactionId: 'c1', status: 'finished', tier: 'Keeper',
      provider: 'deepseek', model: 'deepseek-chat', tokensBefore: 351_400, tokensAfter: 150_200,
    }
    h.emit(event)
    h.emit(event)
    expect(h.shown).toHaveLength(1)
    expect(h.shown[0]).toMatchObject({
      kind: 'context-fold',
      compactionId: 'c1',
      sessionId: 's1',
      title: 'Context Keeper finished — Fix parser',
      body: 'DeepSeek/DeepSeek Chat · 351k→150k',
      outcome: 'finished',
      tag: 'dsh-context-fold-s1-c1',
    })
    h.center.dispose()
  })

  it('shows a failed fold with the reason and honors the Context summaries toggle', () => {
    const h = harness()
    h.emit({
      sessionId: 's1', compactionId: 'c2', status: 'failed', provider: 'dead', model: 'seat',
      reason: 'AUTH 401: subscription ended',
    })
    expect(h.shown).toHaveLength(1)
    expect(h.shown[0]).toMatchObject({
      title: 'Context Keeper failed — Fix parser',
      body: 'AUTH 401: subscription ended',
      outcome: 'failed',
    })
    h.center.dispose()

    const off = harness()
    off.preferences.value = { ...DEFAULT_NOTIFICATION_PREFERENCES, includeContextSummaries: false }
    off.emit({ sessionId: 's1', compactionId: 'c3', status: 'finished', provider: 'deepseek', model: 'deepseek-chat' })
    expect(off.shown).toHaveLength(0)
    off.center.dispose()
  })

  it('shows timed-out and late-upgrade folds (W93)', () => {
    const h = harness()
    h.emit({
      sessionId: 's1', compactionId: 'c4', status: 'timed-out', provider: 'freekp', model: 'free-model',
      reason: 'Keeper did not finish within 600s',
    })
    h.emit({
      sessionId: 's1', compactionId: 'c5', status: 'late-upgrade', tier: 'Keeper',
      provider: 'deepseek', model: 'deepseek-chat', tokensBefore: 351_400, tokensAfter: 150_200,
    })
    expect(h.shown).toHaveLength(2)
    expect(h.shown[0]).toMatchObject({
      title: 'Context Keeper timed out — Fix parser',
      body: 'Keeper did not finish within 600s',
      outcome: 'timed-out',
      tag: 'dsh-context-fold-s1-c4',
    })
    expect(h.shown[1]).toMatchObject({
      title: 'Context Keeper finished (late) — Fix parser',
      body: 'DeepSeek/DeepSeek Chat · 351k→150k',
      outcome: 'late-upgrade',
      tag: 'dsh-context-fold-s1-c5',
    })
    h.center.dispose()
  })

  it('tracks context-fold dedupe keys separately from turn keys', () => {
    const storage = new FakeStorage()
    const dedupe = new NotificationDedupe(storage)
    const key = contextFoldNotificationKey('s1', 'c1')
    expect(dedupe.hasKey(key)).toBe(false)
    dedupe.markKey(key)
    expect(dedupe.hasKey(key)).toBe(true)
    expect(dedupe.has('s1', 1)).toBe(false)
  })
})

describe('NotificationSettingsController Context summaries toggle', () => {
  it('persists desktopNotificationsContext through the Config form', async () => {
    const value: Record<string, boolean> = {}
    const listeners = new Set<() => void>()
    const sets: [string, boolean][] = []
    const controller = new NotificationSettingsController({
      getSnapshot: () => ({ value }),
      subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      set: async (field, next) => {
        sets.push([field, next as boolean])
        value[field] = next as boolean
        for (const listener of listeners) listener()
        return true
      },
    }, {
      get: () => 'granted',
      request: async () => 'granted',
      subscribe: () => () => {},
    })
    await controller.setOption('includeContextSummaries', false)
    expect(sets).toEqual([['desktopNotificationsContext', false]])
    expect(controller.store.getSnapshot().preferences.includeContextSummaries).toBe(false)
    controller.dispose()
  })
})
