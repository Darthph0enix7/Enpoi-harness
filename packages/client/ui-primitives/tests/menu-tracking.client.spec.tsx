// @vitest-environment jsdom
/**
 * Menu portal placement lifetime. The merged tree uses the upstream CSS
 * anchor-positioning mechanism (an `anchor-name` on the trigger and
 * `position-anchor` plus `anchor()` offsets on the portaled list) instead of
 * the fork's JavaScript animation-frame placement tracker. These tests pin
 * that replacement: the browser follows the anchor, so no settling-frame loop
 * exists, and the published anchor identity is removed when the menu closes.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Menu } from '../src/Menu.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function installFrames() {
  const requested: number[] = []
  vi.stubGlobal('requestAnimationFrame', (_callback: FrameRequestCallback): number => {
    requested.push(1)
    return requested.length
  })
  vi.stubGlobal('cancelAnimationFrame', (): void => { /* no pending placement frame */ })
  return { requested }
}

function menu(open: boolean, anchorRef?: { current: HTMLElement | null }) {
  return (
    <Menu
      open={open}
      anchorRef={anchorRef}
      anchor={<button type="button">Open</button>}
      items={[{ id: 'action', label: 'Action' }]}
      onClose={() => { /* owner-controlled close */ }}
      portal
    />
  )
}

describe('Menu placement tracking', () => {
  it('places a portaled list with CSS anchor positioning', () => {
    const css = readFileSync(resolve('packages/client/ui-primitives/src/Menu.module.css'), 'utf8')
    expect(css).toContain('position-anchor')
    expect(css).toContain('anchor(bottom)')
  })

  it('publishes the anchor while open and restores it on close', () => {
    const anchor = document.createElement('button')
    document.body.append(anchor)
    const anchorRef = { current: anchor }
    const view = render(menu(true, anchorRef))
    expect(anchor.style.getPropertyValue('anchor-name')).toMatch(/^--dsh-menu-trigger-/u)
    const list = document.body.querySelector<HTMLElement>('[style*="position-anchor"]')
    expect(list).not.toBeNull()
    expect(list?.style.getPropertyValue('position-anchor')).toBe(anchor.style.getPropertyValue('anchor-name'))

    view.rerender(menu(false, anchorRef))
    expect(anchor.style.getPropertyValue('anchor-name')).toBe('')
    expect(document.body.querySelector('[style*="position-anchor"]')).toBeNull()
    view.unmount()
    anchor.remove()
  })

  it('never runs an animation-frame placement loop', () => {
    const frames = installFrames()
    const anchor = document.createElement('button')
    document.body.append(anchor)
    const view = render(menu(true, { current: anchor }))
    act(() => { /* let every effect settle */ })
    expect(frames.requested).toHaveLength(0)
    view.rerender(menu(false, { current: anchor }))
    expect(frames.requested).toHaveLength(0)
    view.unmount()
    anchor.remove()
  })
})

describe('Menu measured fallback without CSS anchor positioning', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals() })

  it('places a portaled list from the anchor rect when anchor-name is unsupported', () => {
    vi.stubGlobal('CSS', { supports: (): boolean => false })
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => { callback(0); return 1 })
    vi.stubGlobal('cancelAnimationFrame', (): void => { /* synchronous settle */ })
    const anchor = document.createElement('button')
    document.body.append(anchor)
    const view = render(menu(true, { current: anchor }))
    const list = document.body.querySelector<HTMLElement>('[data-menu-material]')
    expect(list).not.toBeNull()
    // The fallback writes measured coordinates instead of leaving placement to
    // CSS (which the engine would drop, parking the card at the origin).
    expect(list?.style.position).toBe('fixed')
    expect(list?.style.left).not.toBe('')
    expect(list?.style.top).not.toBe('')
    view.unmount()
    anchor.remove()
  })
})
