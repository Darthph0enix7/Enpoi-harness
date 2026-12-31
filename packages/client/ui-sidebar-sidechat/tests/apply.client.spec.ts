/**
 * The plugin's registrations and their removal when the plugin goes.
 *
 * The tab registry is real; the slot, locale, shortcut, and Remote faces are
 * recorders, because what matters is what was handed to them and that every
 * registration is gone after dispose.
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import { SidebarRightTabRegistry } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/tab-registry.ts'
import type { PaneId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { SIDE_CHAT_ID, SIDE_CHAT_KIND } from '../src/client/definition.tsx'
import { apply, inject } from '../src/client/index.ts'

interface Recorded {
  name: string
  key: string
  locale: string
  component: unknown
}

const SESSION = 'side-chat-session' as SessionId
const PANE = 'pane-1' as PaneId

async function boot() {
  const ctx = new Context()
  const tabs = new SidebarRightTabRegistry(ctx)
  const registered: Recorded[] = []
  const slots = {
    inject: vi.fn((_name: string, register: () => () => void) => register()),
    register: vi.fn((options: Omit<Recorded, 'component'>, component: unknown) => {
      const entry: Recorded = { ...options, component }
      registered.push(entry)
      return () => { registered.splice(registered.indexOf(entry), 1) }
    }),
  }
  const dictionaries = new Map<string, unknown>()
  const locale = {
    bind: vi.fn(() => (key: string) => key),
    register: vi.fn((ns: string, dicts: unknown) => {
      dictionaries.set(ns, dicts)
      return () => { dictionaries.delete(ns) }
    }),
  }
  const sideChat = {
    ask: vi.fn(),
    threads: vi.fn(),
    stop: vi.fn(),
    close: vi.fn(),
  }
  const modelDirectories = { directoryFor: vi.fn(() => undefined) }
  const sidebar = {
    commandTarget: vi.fn(),
    openTabFromTarget: vi.fn(),
  }
  const commands: ShortcutCommand[] = []
  ctx.provide('shortcuts', { register: (command: ShortcutCommand) => {
    commands.push(command)
    return () => { commands.splice(commands.indexOf(command), 1) }
  } } as never)
  ctx.provide('sidebarRight', sidebar as never)
  ctx.provide('sidebarRightTabs', tabs as never)
  ctx.provide('slots', slots as never)
  ctx.provide('locale', locale as never)
  ctx.provide('remote', { sideChat } as never)
  ctx.provide('remote.sideChat', sideChat as never)
  ctx.provide('remote.settings', { describe: vi.fn(), mutate: vi.fn() } as never)
  ctx.provide('modelDirectories', modelDirectories as never)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { ctx, tabs, registered, dictionaries, fiber, sidebar, commands, slots, sideChat, modelDirectories }
}

describe('ui-sidebar-sidechat apply', () => {
  it('registers the tab type, guide entry, dictionaries, body, title, and shortcut, and removes them on dispose', async () => {
    const h = await boot()
    try {
      expect(h.tabs.get(SIDE_CHAT_KIND)?.id).toBe(SIDE_CHAT_ID)
      expect(h.tabs.guide().map(entry => entry.kind)).toEqual([SIDE_CHAT_KIND])
      const dictionaries = h.dictionaries.get('sidebarChat') as Record<string, unknown>
      expect(Object.keys(dictionaries).sort()).toEqual(['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
      expect(h.registered.map(entry => entry.name).sort()).toEqual([
        'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title',
      ])
      for (const entry of h.registered) {
        expect(entry.key).toBe(SIDE_CHAT_ID)
        expect(entry.component).toBeTypeOf('function')
      }
      expect(h.registered.find(entry => entry.name === 'sidebar.right.pane.tab')?.locale).toBe('sidebarChat')
      expect(h.commands).toHaveLength(1)
      expect(h.commands[0]?.id).toBe('sideChat.open')
      expect(h.commands[0]?.label()).toBe('guide.title')
    } finally {
      await h.fiber.dispose()
    }
    expect(h.tabs.get(SIDE_CHAT_KIND)).toBeUndefined()
    expect(h.dictionaries.size).toBe(0)
    expect(h.registered).toEqual([])
    expect(h.commands).toEqual([])
  })

  it('opens the side chat tab beside the command target and refuses without a selected session', async () => {
    const h = await boot()
    try {
      const command = h.commands[0]!
      const input = { region: 'page', modal: null, target: null } as const
      expect(command.resolve(input)).toEqual({ status: 'blocked', reason: 'shortcut.noSession' })
      const target = { sessionId: SESSION, paneId: PANE, host: 'dock' }
      h.sidebar.commandTarget.mockReturnValue(target)
      const result = command.resolve(input)
      if (result.status !== 'handled') throw new Error('Expected side chat command to be available')
      result.run()
      expect(h.sidebar.openTabFromTarget).toHaveBeenCalledWith(SIDE_CHAT_KIND, target)
    } finally {
      await h.fiber.dispose()
    }
  })
})
