import { expect, it } from 'vitest'
import type { JobRegisteredData, JobSettledData } from '@deepseek-ai/dsh-jobs'
import { RECENT_JOBS_LIMIT, recentJobsProjectionDefinition } from '../src/recent.ts'
import { harness, registerAgent, startJob } from './host-harness.ts'

it('keeps a settled job after the live registry dropped it', async () => {
  const ctx = await harness()
  const handle = await ctx.sessionProjections.register(recentJobsProjectionDefinition)
  const alice = await registerAgent(ctx, 'alice')
  const job = startJob(ctx, { label: 'mine', owner: alice.id })
  expect(handle.stateOf(alice.session).jobs).toEqual([])
  await job.settle({ status: 'completed', detail: 'exit code: 0' })
  await alice.disposeScope()
  expect(ctx.jobs.list(alice.id)).toEqual([])
  expect(handle.stateOf(alice.session).jobs).toMatchObject([{ id: job.id, label: 'mine', status: 'completed', detail: 'exit code: 0' }])
})

it('skips jobs inherited from another session and keeps only the newest', async () => {
  const ctx = await harness()
  const handle = await ctx.sessionProjections.register(recentJobsProjectionDefinition)
  const alice = await registerAgent(ctx, 'alice')
  const settle = (id: string, owner: string) => {
    const base = { jobId: id, owner, kind: 'bash', label: id, startedAt: 1 } as JobRegisteredData
    const settled: JobSettledData = { ...base, finishedAt: 2, status: 'completed', cause: 'producer', producerReported: true }
    alice.session.append('job/settled', settled)
  }
  settle('foreign', 'bob')
  for (let index = 0; index <= RECENT_JOBS_LIMIT; index += 1) settle(`job-${index}`, 'alice')
  const ids = handle.stateOf(alice.session).jobs.map(job => job.id)
  expect(ids).toHaveLength(RECENT_JOBS_LIMIT)
  expect(ids[0]).toBe('job-1')
})
