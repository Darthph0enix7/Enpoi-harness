/**
 * A plugin start ends (or re-queues) every job that was still open, so the
 * sessions of those jobs must not keep working without a job.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { guardRestartedJobSessions } from '../src/restart-sessions.ts'
import { StateStore, type StoredJob } from '../src/state.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function setup(live: Record<string, 'idle' | 'running'> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-restart-'))
  roots.push(root)
  const state = new StateStore(join(root, 'state.json'))
  const put = (jobId: string, jobState: StoredJob['state'], sessionId?: string) => {
    state.putJob({ jobId, fence: 1, state: jobState, goal: 'x', acceptedAt: 1, usage: 0, ...sessionId === undefined ? {} : { sessionId } })
  }
  put('running', 'running', 's-running')
  put('waiting', 'waiting', 's-waiting')
  put('done', 'done', 's-done')
  put('accepted', 'accepted')
  const listeners = new Map<string, (payload: { sessionId: string }) => unknown>()
  const cancels: unknown[] = []
  const ctx = {
    on: (name: string, listener: (payload: { sessionId: string }) => unknown) => { listeners.set(name, listener); return () => { listeners.delete(name) } },
    get: (name: string) => name === 'agents'
      ? { get: (id: string) => live[id] === undefined ? undefined : { status: live[id] } }
      : name === 'sessionController' ? { cancel: (request: unknown) => { cancels.push(request) } } : undefined,
    logger: { info: () => {} },
  }
  const guard = guardRestartedJobSessions(ctx as never, state)
  const ask = (sessionId: string) => listeners.get('agent/restart-continue')?.({ sessionId })
  return { state, guard, ask, cancels }
}

it('refuses to continue only the sessions of jobs that were open at start', () => {
  const f = setup()
  // The answer stays the same after core.start() has closed or re-queued the jobs.
  f.state.job('running')!.state = 'interrupted'
  delete f.state.job('waiting')!.sessionId
  expect(f.ask('s-running')).toContain('running')
  expect(f.ask('s-waiting')).toContain('waiting')
  // An ended job's session the operator opened again, and foreign sessions, continue.
  expect(f.ask('s-done')).toBeUndefined()
  expect(f.ask('s-other')).toBeUndefined()
})

it('stops such a session when only the plugin restarted and it is still working', () => {
  const f = setup({ 's-running': 'running', 's-waiting': 'idle', 's-done': 'running' })
  f.guard.stopLive()
  expect(f.cancels).toEqual([{ sessionId: 's-running', intent: 'stop-all' }])
})
