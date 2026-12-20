// @vitest-environment jsdom
/**
 * Quota-reset park card copy: real route, local reset clock, live countdown,
 * window info, both actions, resumed/cancelled endings, and omission of
 * missing fields (never `unknown`).
 */
import { createElement } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  QuotaParkNodeView, quotaClockTime, quotaRemainingLabel, quotaRouteLabel, quotaWindowLabel,
} from '../src/client/chat/MessageItem.tsx'
import type { QuotaParkChatData } from '../src/client/contract/chat-nodes.ts'
import { en } from '../src/client/locale.ts'

const t = ((key: string, params?: Record<string, string | number>) => {
  const template = (en as Record<string, string>)[key] ?? key
  return template.replace(/\{(\w+)\}/gu, (match, name: string) => {
    const value = params?.[name]
    return value === undefined ? match : String(value)
  })
}) as never

type Data = Partial<QuotaParkChatData>
const View = QuotaParkNodeView as unknown as (props: Record<string, unknown>) => ReturnType<typeof createElement>

function mount(data: Data, cancel = vi.fn()) {
  const node = {
    key: 'quota-park:1', id: '1', kind: 'quota-park', target: 'chat', seq: 1,
    data: { phase: 'parked', resetAt: 0, turn: 1, step: 1, seq: 1, time: 0, ...data },
  }
  const view = render(createElement(View, { node, cancel, t }))
  return { view, cancel }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('quota-park card', () => {
  it('shows the real route, local reset clock, live countdown, and window', () => {
    vi.useFakeTimers()
    const now = Date.parse('2026-12-01T10:00:00Z')
    vi.setSystemTime(now)
    const resetAt = now + ((2 * 60 + 13) * 60 + 20) * 1_000
    mount({ provider: 'cliproxyapi', model: 'gpt-6.3-astra', resetAt, windowMinutes: 300 })
    const time = quotaClockTime(resetAt)
    expect(screen.getByRole('status').textContent).toContain(
      `Quota of cliproxyapi/gpt-6.3-astra exhausted — waiting until ${time} (in 2 h 13 min), then continues automatically`,
    )
    expect(screen.getByRole('status').textContent).toContain('quota window 5 h')
    expect(screen.getByRole('status').textContent).not.toContain('unknown')

    act(() => { vi.advanceTimersByTime(60_000) })
    expect(screen.getByRole('status').textContent).toContain('(in 2 h 12 min)')
  })

  it('offers Cancel and a model-picker affordance without auto-switching', () => {
    vi.useFakeTimers()
    const now = Date.parse('2026-12-01T10:00:00Z')
    vi.setSystemTime(now)
    const { cancel } = mount({ provider: 'cliproxyapi', model: 'gpt-6.3-astra', resetAt: now + 600_000 })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(cancel).toHaveBeenCalledTimes(1)
    const opened = vi.fn()
    window.addEventListener('dsh:model-picker-open', opened)
    fireEvent.click(screen.getByRole('button', { name: 'Continue now with another model' }))
    window.removeEventListener('dsh:model-picker-open', opened)
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it('omits missing and legacy-unknown fields instead of rendering unknown', () => {
    vi.useFakeTimers()
    const now = Date.parse('2026-12-01T10:00:00Z')
    vi.setSystemTime(now)
    mount({ provider: 'unknown', model: 'unknown', resetAt: now + 600_000 })
    const text = screen.getByRole('status').textContent ?? ''
    expect(text).toContain('Quota exhausted — waiting until')
    expect(text).not.toContain('unknown')
    expect(text).not.toContain('quota window')
    cleanup()
    mount({ resetAt: now + 600_000, provider: 'cliproxyapi' })
    expect(screen.getByRole('status').textContent).toContain('Quota of cliproxyapi exhausted')
  })

  it('shows resumed-at and cancelled endings without actions', () => {
    const resumedAt = Date.parse('2026-12-01T12:13:00Z')
    mount({ phase: 'resumed', provider: 'cliproxyapi', model: 'gpt-6.3-astra', outcome: 'reset', resumedAt })
    expect(screen.getByRole('status').textContent).toBe(
      `Resumed at ${quotaClockTime(resumedAt)} — continuing with cliproxyapi/gpt-6.3-astra`,
    )
    expect(screen.queryByRole('button')).toBeNull()
    cleanup()
    mount({ phase: 'resumed', provider: 'unknown', model: 'unknown', outcome: 'cancelled' })
    expect(screen.getByRole('status').textContent).toBe('Cancelled — the turn stopped; send a message to continue')
    expect(screen.getByRole('status').textContent).not.toContain('unknown')
  })

  it('formats route, remaining wait, and window helpers', () => {
    expect(quotaRouteLabel('anthropic', 'claude')).toBe('anthropic/claude')
    expect(quotaRouteLabel('anthropic', undefined)).toBe('anthropic')
    expect(quotaRouteLabel('unknown', 'unknown')).toBeUndefined()
    expect(quotaRemainingLabel(45_000, t)).toBe('45 s')
    expect(quotaRemainingLabel(13 * 60_000, t)).toBe('13 min')
    expect(quotaWindowLabel(90, t)).toBe('1 h 30 min')
  })
})
