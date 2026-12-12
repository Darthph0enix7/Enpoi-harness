/** Resumable project-history backfill: progress, pause, kill/resume and FTS coverage. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { openContextStore, type ContextStore } from '@deepseek-ai/dsh-context-store'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { ProjectBackfill, backfillStatus, type BackfillOptions } from '../src/backfill.ts'
import { RecallIndex } from '../src/indexer.ts'

const homes: string[] = []

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-backfill-'))
  homes.push(home)
  return home
}

afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})

function userEvents(count: number, sessionId = 'session-1'): SessionEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    type: 'user/message',
    seq: index,
    time: Date.now(),
    data: createUserMessage({
      content: [{ type: 'text', text: `alpha directive number ${String(index)} for ${sessionId}` }],
      source: { kind: 'user' },
    }),
    surfaceOp: 'append',
  }) as unknown as SessionEvent)
}

async function setup(): Promise<{ store: ContextStore; index: RecallIndex }> {
  const home = await tempHome()
  const store = await openContextStore({ dshHome: home, projectId: 'project-a' })
  const index = new RecallIndex(store, undefined, { chunkTokens: 64 })
  return { store, index }
}

function runnerOptions(
  store: ContextStore,
  index: RecallIndex,
  events: SessionEvent[],
  overrides: Partial<BackfillOptions> = {},
): BackfillOptions {
  return {
    store,
    index,
    projectId: 'project-a',
    listSessions: async () => [{ id: 'session-1', cwd: '/work/project-a' }],
    readEvents: async () => events,
    belongs: () => true,
    chunkTokens: 64,
    batchEvents: 2,
    ...overrides,
  }
}

function userChunkCount(store: ContextStore): number {
  const row = store.db.prepare(
    "SELECT COUNT(*) AS n FROM recall_chunks WHERE project_id = 'project-a' AND source = 'user-message'",
  ).get() as { n: number }
  return Number(row.n)
}

describe('project backfill', () => {
  it('indexes existing history, reports progress and marks the session done', async () => {
    const events = userEvents(10)
    const { store, index } = await setup()
    const progress: number[] = []
    const runner = new ProjectBackfill(runnerOptions(store, index, events, {
      onProgress: status => progress.push(status.eventsDone),
    }))
    await runner.start()
    const status = runner.status()
    expect(status.sessionsTotal).toBe(1)
    expect(status.sessionsDone).toBe(1)
    expect(status.eventsDone).toBe(10)
    expect(status.eventsTotal).toBe(10)
    expect(status.message).toContain('indexed')
    expect(progress.length).toBeGreaterThan(1)
    expect(userChunkCount(store)).toBe(10)
    expect(store.search('alpha')).toHaveLength(10)
    await store.close()
  })

  it('resumes from the persisted cursor after a kill without duplicating rows', async () => {
    const events = userEvents(12)
    const { store, index } = await setup()
    let stopped = false
    const first = new ProjectBackfill(runnerOptions(store, index, events, {
      batchEvents: 1,
      onProgress: (status) => {
        if (!stopped && status.eventsDone >= 3) {
          stopped = true
          first.stop()
        }
      },
    }))
    await first.start()
    expect(stopped).toBe(true)
    const partial = userChunkCount(store)
    expect(partial).toBeGreaterThan(0)
    expect(partial).toBeLessThan(12)

    const second = new ProjectBackfill(runnerOptions(store, index, events, { batchEvents: 1 }))
    await second.start()
    expect(second.status().sessionsDone).toBe(1)
    expect(second.status().eventsDone).toBe(12)
    expect(userChunkCount(store)).toBe(12)
    await store.close()
  })

  it('pauses at a batch boundary while a turn streams and resumes afterwards', async () => {
    const events = userEvents(8)
    const { store, index } = await setup()
    const runner = new ProjectBackfill(runnerOptions(store, index, events, {
      batchEvents: 1,
      pauseMs: 5,
    }))
    runner.setPaused(true)
    const running = runner.start()
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(runner.status().running).toBe(true)
    expect(runner.status().eventsDone).toBeLessThan(8)
    runner.setPaused(false)
    await running
    expect(runner.status().eventsDone).toBe(8)
    await store.close()
  })

  it('reads backfill status for a project that never ran', async () => {
    const { store } = await setup()
    const status = backfillStatus(store, 'project-a')
    expect(status.sessionsTotal).toBe(0)
    expect(status.message).toBe('backfill idle')
    await store.close()
  })
})
