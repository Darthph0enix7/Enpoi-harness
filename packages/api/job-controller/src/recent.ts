/** Settled jobs folded from the Session log, so a Host restart does not empty the list. */

import { z } from 'zod'
import type { JobId } from '@deepseek-ai/dsh-jobs/types'
import type {} from '@deepseek-ai/dsh-jobs'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { RecentJob } from './types.ts'

/** Newest settlements kept per Session. */
export const RECENT_JOBS_LIMIT = 20

/** Fold state: the Session itself, and its newest settlements, oldest first. */
export interface RecentJobsState {
  owner: SessionId
  jobs: RecentJob[]
}

const jobSchema = z.object({
  id: z.string().transform(value => value as JobId),
  kind: z.string(),
  label: z.string(),
  status: z.union([z.literal('completed'), z.literal('killed'), z.literal('failed')]),
  detail: z.string().optional(),
  startedAt: z.number(),
  finishedAt: z.number(),
}).transform(({ detail, ...job }): RecentJob => ({ ...job, ...detail === undefined ? {} : { detail } }))

const jobsSchema = z.array(jobSchema)

/** Jobs this Session owned; a fork's inherited records name the original owner and are skipped. */
export const recentJobsProjectionDefinition = {
  key: 'recentJobs',
  stateSchema: z.object({ owner: z.string().transform(value => value as SessionId), jobs: jobsSchema }),
  init: header => ({ owner: header.id, jobs: [] }),
  apply: (state, event) => {
    if (event.type !== 'job/settled' || event.data.owner !== state.owner) return state
    const { jobId, kind, label, status, detail, startedAt, finishedAt } = event.data
    const job: RecentJob = {
      id: jobId, kind, label, status, startedAt, finishedAt, ...detail === undefined ? {} : { detail },
    }
    return { ...state, jobs: [...state.jobs.filter(known => known.id !== jobId), job].slice(-RECENT_JOBS_LIMIT) }
  },
  wire: { viewSchema: jobsSchema, view: state => state.jobs, summary: false },
  stateVersion: 1,
} satisfies ProjectionDefinition<'recentJobs', RecentJobsState>
