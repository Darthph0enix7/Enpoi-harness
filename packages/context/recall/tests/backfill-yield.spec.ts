/** Backfill must yield to the event loop while indexing a large existing store. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { openContextStore, type ContextStore } from '@deepseek-ai/dsh-context-store'
import { ProjectBackfill } from '../src/backfill.ts'
import { RecallIndex } from '../src/indexer.ts'

const homes: string[] = []

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-backfill-yield-'))
  homes.push(home)
  return home
}

afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})

function seedManyDirect(store: ContextStore, count: number, projectId: string): void {
  const unicode = store.db.prepare(
    'INSERT INTO fts_unicode (text, source, source_id, project_id, session_id) VALUES (?, ?, ?, ?, ?)',
  )
  const trigram = store.db.prepare(
    'INSERT INTO fts_trigram (text, source, source_id, project_id, session_id) VALUES (?, ?, ?, ?, ?)',
  )
  store.db.exec('BEGIN')
  try {
    for (let index = 0; index < count; index += 1) {
      const text = `seed document number ${index} alpha beta gamma delta epsilon zeta ${index % 100}`
      unicode.run(text, 'user-message', `seq:${index}`, projectId, `s${index % 1000}`)
      trigram.run(text, 'user-message', `seq:${index}`, projectId, `s${index % 1000}`)
    }
    store.db.exec('COMMIT')
  } catch (error) {
    store.db.exec('ROLLBACK')
    throw error
  }
}

function userEvents(count: number): SessionEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    type: 'user/message',
    seq: 100_000 + index,
    time: Date.now(),
    data: {
      id: `m-${index}`,
      role: 'user',
      content: [{ type: 'text', text: `backfill event number ${index} alpha beta gamma delta` }],
      source: { kind: 'user' },
    },
    surfaceOp: 'append',
  }) as unknown as SessionEvent)
}

describe('backfill event-loop yield', () => {
  it('keeps the maximum event-loop delay bounded while indexing 5,000 documents', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const seeded = await openContextStore({ dshHome: home, projectId })
    seedManyDirect(seeded, 50_000, projectId)
    await seeded.close()

    const store = await openContextStore({ dshHome: home, projectId })
    try {
      await store.whenSearchMapReady()
      const events = userEvents(5_000)
      const index = new RecallIndex(store, undefined, { chunkTokens: 64 })
      const runner = new ProjectBackfill({
        store,
        index,
        projectId,
        listSessions: async () => [{ id: 'session-bench', cwd: '/work/project-a' }],
        readEvents: async () => events,
        belongs: () => true,
        chunkTokens: 64,
        batchEvents: 250,
      })

      let last = performance.now()
      let maxDelay = 0
      let ticks = 0
      const start = performance.now()
      const gaps: string[] = []
      const timer = setInterval(() => {
        const now = performance.now()
        const delay = now - last - 1
        if (delay > maxDelay) maxDelay = delay
        if (delay > 100) gaps.push(`${(now - start).toFixed(0)}ms:+${delay.toFixed(0)}ms`)
        last = now
        ticks += 1
      }, 1)
      try {
        await runner.start()
        await new Promise(resolve => setTimeout(resolve, 20))
      } finally {
        clearInterval(timer)
      }

      expect(runner.status().sessionsDone).toBe(1)
      expect(runner.status().eventsDone).toBe(5_000)
      expect(store.search('backfill event number 4999')).toHaveLength(1)
      console.log('maxDelay', maxDelay, 'gaps', gaps.slice(0, 20).join(', '))
      expect(ticks).toBeGreaterThan(10)
      // Before the fix this was ~12,000 ms (one 250-event batch never yielded).
      expect(maxDelay).toBeLessThan(1_000)
    } finally {
      await store.close()
    }
  }, 120_000)
})
