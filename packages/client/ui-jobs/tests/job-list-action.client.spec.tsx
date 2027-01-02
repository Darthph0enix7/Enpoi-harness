// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { JobsSnapshot, JobView, RecentJob } from '@deepseek-ai/dsh-api-job-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { JobListAction, type JobListActionProps } from '../src/client/JobListAction.tsx'
import { en } from '../src/client/locales.ts'

afterEach(() => { cleanup() })

const SESSION = 'session' as SessionId

/** One running job with no retained output. */
function job(over: Partial<JobView> = {}): JobView {
  return {
    id: 'bash-1' as JobView['id'],
    kind: 'bash',
    label: 'pnpm run build',
    status: 'running',
    startedAt: 1_700_000_000_000,
    output: { total: 0, earliest: 0 },
    ...over,
  }
}

/** Props with a framework-neutral jobs store. */
function props(jobs: readonly JobView[], recent?: readonly RecentJob[]): JobListActionProps {
  const state: JobsSnapshot = { rows: { [SESSION]: [...jobs] }, observed: {} }
  return {
    sessionId: SESSION,
    useJobs: <T,>(select: (value: JobsSnapshot) => T): T => select(state),
    useProjection: () => recent,
    watchRows: () => () => {},
    observe: () => () => {},
    killJob: async () => true,
    t: makeTranslate(en),
  } as unknown as JobListActionProps
}

describe('JobListAction', () => {
  it('portals its popover to the document body so the header clip cannot hide it', () => {
    const view = render(<JobListAction {...props([job()])} />)
    fireEvent.click(screen.getByRole('button', { name: en['count.live.one'].replace('{count}', '1') }))

    const list = screen.getByRole('list', { name: en['list.aria'] })
    // The header cluster clips descendants; only a body-level portal escapes it.
    expect(list.parentElement).toBe(document.body)
    expect(view.container.contains(list)).toBe(false)
    expect(list.style.position).toBe('fixed')
    expect(list.textContent).toContain('pnpm run build')
    // A live row carries the running dot; that is the dropdown's status cue.
    expect(list.querySelector('[data-state="ongoing"]')).not.toBeNull()
  })

  it('lists settled jobs with their terminal reason', () => {
    render(<JobListAction {...props([job({ status: 'completed', finishedAt: 1_700_000_002_000, detail: 'exit code: 0' })])} />)
    fireEvent.click(screen.getByRole('button', { name: en['count.idle.one'].replace('{count}', '1') }))
    const list = screen.getByRole('list', { name: en['list.aria'] })
    expect(list.textContent).toContain('exit code: 0')
  })

  it('keeps logged jobs the live registry lost, and shows a job known to both once', () => {
    const logged = (id: string, label: string): RecentJob => ({
      id: id as JobView['id'], kind: 'bash', label, status: 'completed', startedAt: 1, finishedAt: 2,
    })
    render(<JobListAction {...props([job({ status: 'completed', finishedAt: 3 })], [logged('bash-1', 'pnpm run build'), logged('bash-0', 'before restart')])} />)
    fireEvent.click(screen.getByRole('button', { name: en['count.idle.other'].replace('{count}', '2') }))
    const list = screen.getByRole('list', { name: en['list.aria'] })
    expect(list.textContent).toContain('before restart')
    expect(list.textContent?.match(/pnpm run build/g)).toHaveLength(1)
  })

  it('lists running jobs first, most recently started first, then settled newest-first', () => {
    const jobs = [
      job({ id: 'bash-old' as JobView['id'], label: 'old-live', startedAt: 1 }),
      job({ id: 'bash-new' as JobView['id'], label: 'new-live', startedAt: 3 }),
    ]
    const live = render(<JobListAction {...props(jobs)} />)
    fireEvent.click(screen.getByRole('button', { name: en['count.live.other'].replace('{count}', '2') }))
    const liveText = screen.getByRole('list', { name: en['list.aria'] }).textContent ?? ''
    expect(liveText.indexOf('new-live')).toBeGreaterThanOrEqual(0)
    expect(liveText.indexOf('new-live')).toBeLessThan(liveText.indexOf('old-live'))
    live.unmount()

    // With no live row the settled group opens, newest completion first.
    render(<JobListAction {...props([
      job({ id: 'bash-done-old' as JobView['id'], label: 'done-old', status: 'completed', startedAt: 2, finishedAt: 5 }),
      job({ id: 'bash-done-new' as JobView['id'], label: 'done-new', status: 'completed', startedAt: 4, finishedAt: 9 }),
    ])} />)
    fireEvent.click(screen.getByRole('button', { name: en['count.idle.other'].replace('{count}', '2') }))
    const settledText = screen.getByRole('list', { name: en['list.aria'] }).textContent ?? ''
    expect(settledText.indexOf('done-new')).toBeGreaterThanOrEqual(0)
    expect(settledText.indexOf('done-new')).toBeLessThan(settledText.indexOf('done-old'))
  })
})
