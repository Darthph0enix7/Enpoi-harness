// @vitest-environment jsdom
/**
 * The dock's mounted-shell contract: the parked dock stays mounted so a reopen
 * retargets its transform, the open body exists only while riding, and the
 * column marker tracks the dock height.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import type { ThemeSnapshot } from '@deepseek-ai/dsh-client-ui-theme/client'
import { TerminalDock } from '../src/client/terminal.tsx'
import type { TerminalDockProps } from '../src/client/dock-contract.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

const noop = (): void => { /* the spec only observes rendering */ }
const session = 's1' as SessionId
const theme: ThemeSnapshot = {
  preference: 'light', fontSizes: { text: 14, code: 11, terminal: 13 },
  fontFamilies: { text: '', code: '', terminal: '' },
  active: { id: 'light', colorScheme: 'light', tokens: {} }, themes: [], revision: 0,
}

/** Props for one dock snapshot; the terminal surface is empty so no xterm mounts. */
function dockProps(open: boolean, height = 260): TerminalDockProps {
  return {
    t: (key: string) => key,
    useSessions: (selector: (state: unknown) => unknown) => selector({ ids: [session], byId: { [session]: { cwd: '/tmp' } } }),
    useDock: (selector: (state: unknown) => unknown) => selector({
      open, height,
      bySession: { [session]: { tabs: [], active: undefined } },
    }),
    useTheme: (selector: (state: ThemeSnapshot) => unknown) => selector(theme),
    useDockTerminal: () => undefined,
    view: () => ({ mount: () => noop }) as never,
    openTab: noop, closeTab: noop, activateTab: noop, toggleDock: noop, setDockHeight: noop,
  } as unknown as TerminalDockProps
}

afterEach(() => {
  cleanup()
  document.body.removeAttribute('data-enpoi-bottom-dock-open')
  document.documentElement.style.removeProperty('--enpoi-bottom-dock-height')
  vi.useRealTimers()
})

describe('TerminalDock shell', () => {
  it('keeps the parked dock mounted without an open marker or a terminal body', () => {
    const { container } = render(<TerminalDock {...dockProps(false)} />)
    const dock = container.querySelector<HTMLElement>('[data-enpoi-bottom-dock]')
    expect(dock).not.toBeNull()
    expect(dock?.hasAttribute('data-enpoi-bottom-dock-open')).toBe(false)
    expect(container.querySelector('[data-enpoi-bottom-terminal-body]')).toBeNull()
    expect(document.body.hasAttribute('data-enpoi-bottom-dock-open')).toBe(false)
  })

  it('marks the open dock and renders its body', () => {
    const { container } = render(<TerminalDock {...dockProps(true)} />)
    const dock = container.querySelector<HTMLElement>('[data-enpoi-bottom-dock]')
    expect(dock?.hasAttribute('data-enpoi-bottom-dock-open')).toBe(true)
    expect(container.querySelector('[data-enpoi-bottom-terminal-empty]')).not.toBeNull()
    expect(document.body.hasAttribute('data-enpoi-bottom-dock-open')).toBe(true)
    expect(document.documentElement.style.getPropertyValue('--enpoi-bottom-dock-height')).toBe('260px')
  })

  it('keeps the column marker through the closing ride and clears it at settle', () => {
    vi.useFakeTimers()
    const view = render(<TerminalDock {...dockProps(true)} />)
    expect(document.body.hasAttribute('data-enpoi-bottom-dock-open')).toBe(true)
    view.rerender(<TerminalDock {...dockProps(false)} />)
    expect(document.body.hasAttribute('data-enpoi-bottom-dock-open')).toBe(true)
    expect(document.documentElement.style.getPropertyValue('--enpoi-bottom-dock-height')).toBe('0px')
    act(() => { vi.runAllTimers() })
    expect(document.body.hasAttribute('data-enpoi-bottom-dock-open')).toBe(false)
  })
})
