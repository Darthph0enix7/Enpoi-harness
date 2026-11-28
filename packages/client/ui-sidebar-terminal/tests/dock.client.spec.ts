// @vitest-environment jsdom
/** The bottom dock's tab store: persistence boundary, per-Session selection and closes. */
import { beforeEach, describe, expect, it } from 'vitest'
import { clampDockHeight, DOCK_HEIGHT_DEFAULT, DOCK_HEIGHT_MIN, TerminalDock } from '../src/client/dock.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

const s1 = 's1' as SessionId
const s2 = 's2' as SessionId

beforeEach(() => { window.localStorage.clear() })

describe('TerminalDock store', () => {
  it('opens a tab in its Session, shows it and reopens the dock', () => {
    const dock = new TerminalDock()
    dock.state.set({ ...dock.state.getSnapshot(), open: false })
    const tab = dock.open(s1)
    const session = dock.session(s1)
    expect(session.tabs).toEqual([tab])
    expect(session.active).toBe(tab.key)
    expect(dock.state.getSnapshot().open).toBe(true)
    expect(tab.contentId).toContain(s1)
    expect(tab.contentId).toContain(tab.key)
  })

  it('keeps Sessions independent and closes with a fallback selection', () => {
    const dock = new TerminalDock()
    const first = dock.open(s1)
    const second = dock.open(s1)
    dock.open(s2)
    expect(dock.session(s1).tabs.map(tab => tab.key)).toEqual([first.key, second.key])
    expect(dock.session(s1).active).toBe(second.key)
    expect(dock.close(s1, second.key)).toMatchObject({ key: second.key })
    expect(dock.session(s1).active).toBe(first.key)
    expect(dock.close(s1, 'missing')).toBeUndefined()
  })

  it('only activates known occurrences', () => {
    const dock = new TerminalDock()
    const first = dock.open(s1)
    const second = dock.open(s1)
    dock.activate(s1, first.key)
    expect(dock.session(s1).active).toBe(first.key)
    dock.activate(s1, 'missing')
    expect(dock.session(s1).active).toBe(first.key)
    expect(second.key).not.toBe(first.key)
  })

  it('toggles and clamps persisted height', () => {
    const dock = new TerminalDock()
    expect(dock.state.getSnapshot().height).toBe(DOCK_HEIGHT_DEFAULT)
    dock.toggle()
    expect(dock.state.getSnapshot().open).toBe(true)
    dock.setHeight(10)
    expect(dock.state.getSnapshot().height).toBe(DOCK_HEIGHT_MIN)
    dock.setHeight(100_000)
    expect(dock.state.getSnapshot().height).toBe(clampDockHeight(100_000, window.innerHeight))
  })

  it('drops tabs from the removed fork transport and keeps valid records on reload', () => {
    window.localStorage.setItem('dsh.client.terminal.dock.v1', JSON.stringify({
      open: true, height: 300,
      bySession: {
        s1: { tabs: [{ key: 'd1', contentId: 'c1', title: 'one' }, { key: 2, contentId: 'bad' }], active: 'missing' },
        s2: 'not-a-session',
      },
    }))
    const dock = new TerminalDock()
    expect(dock.state.getSnapshot().open).toBe(true)
    expect(dock.session(s1)).toEqual({ tabs: [{ key: 'd1', contentId: 'c1', title: 'one' }], active: 'd1' })
    expect(dock.session(s2)).toEqual({ tabs: [], active: undefined })
    expect(dock.allTabs()).toEqual([{ sessionId: s1, tabId: 'd1', contentId: 'c1' }])
  })
})
