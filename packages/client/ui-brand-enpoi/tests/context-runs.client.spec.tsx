// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { ContextRunsChip, type ContextRunsChipProps } from '../src/client/ContextRunsChip.tsx'
import { ContextRunsList } from '../src/client/ContextRunsList.tsx'
import { ContextRunsSection } from '../src/client/ContextRunsSection.tsx'
import { en } from '../src/client/context-runs-locales.ts'
import type { ContextRunView } from '../src/client/context-runs-client.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

const t = makeTranslate(en as unknown as Record<string, string>)

const RUN: ContextRunView = {
  compactionId: 'c1',
  seq: 42,
  time: new Date(2026, 11, 12, 9, 14).getTime(),
  trigger: 'soft',
  provider: 'kilo',
  model: 'free',
  durationMs: 10_800,
  tokensBefore: 145_000,
  tokensAfter: 39_000,
  ok: true,
  compartments: 2,
}

describe('ContextRunsList', () => {
  it('renders time, trigger, route, duration, tokens, result and compartments', () => {
    const view = render(<ContextRunsList runs={[RUN]} loading={false} error={false} t={t} />)
    const row = view.getByRole('button')
    expect(row.textContent).toContain('09:14')
    expect(row.textContent).toContain('Soft limit')
    expect(row.textContent).toContain('Done')
    expect(row.textContent).toContain('kilo/free')
    expect(row.textContent).toContain('145k → 39k tokens')
    expect(row.textContent).toContain('10.8s')
    expect(row.textContent).toContain('2 comp.')
  })

  it('scrolls to the context card anchor on click', () => {
    const target = document.createElement('div')
    target.setAttribute('data-compaction-seq', '42')
    target.scrollIntoView = vi.fn()
    document.body.appendChild(target)
    const view = render(<ContextRunsList runs={[RUN]} loading={false} error={false} t={t} />)
    fireEvent.click(view.getByRole('button'))
    expect(target.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' })
    target.remove()
  })

  it('shows loading, error and empty states', () => {
    const loading = render(<ContextRunsList runs={[]} loading error={false} t={t} />)
    expect(loading.container.textContent).toContain('Loading context runs')
    cleanup()
    const error = render(<ContextRunsList runs={[]} loading={false} error t={t} />)
    expect(error.getByRole('alert').textContent).toContain('Could not read')
    cleanup()
    const empty = render(<ContextRunsList runs={[]} loading={false} error={false} t={t} />)
    expect(empty.container.textContent).toContain('No context runs yet')
  })
})

describe('ContextRunsChip', () => {
  it('portals the run list to the body so the clipped header cannot hide it', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({
      ok: true,
      json: async () => ({ result: { ok: true, value: { available: true, runs: [RUN] } } }),
    }))
    vi.stubGlobal('fetch', fetchMock)
    const props = { sessionId: 's1', t } as unknown as ContextRunsChipProps
    const view = render(<ContextRunsChip {...props} />)
    const chip = await view.findByRole('button', { name: /Context runs/u })
    fireEvent.click(chip)
    const row = await view.findByText('Soft limit')
    // The popover left the chip subtree; it lives under document.body with a
    // fixed position, matching the subagent and job dropdowns.
    expect(view.container.contains(row)).toBe(false)
    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect((dialog as HTMLElement).style.position).toBe('fixed')
    expect(dialog?.contains(row)).toBe(true)
  })
})

describe('ContextRunsSection', () => {
  it('reads the session runs through the diagnostics remote', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({
      ok: true,
      json: async () => ({ result: { ok: true, value: { available: true, runs: [RUN] } } }),
    }))
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<ContextRunsSection sessionId="s1" t={t} />)
    await waitFor(() => expect(view.getByRole('button').textContent).toContain('Soft limit'))
    const init = fetchMock.mock.calls[0]![1] as { body: string }
    expect(JSON.parse(init.body).payload.args).toEqual({ request: { sessionId: 's1' } })
  })
})
