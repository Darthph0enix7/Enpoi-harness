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

const WORDS = [
  'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota', 'kappa',
  'lambda', 'mu', 'nu', 'xi', 'omicron', 'pi', 'rho', 'sigma', 'tau', 'upsilon', 'phi', 'chi', 'psi', 'omega',
]

function realisticText(prefix: string, index: number): string {
  const target = 1_024 + ((index * 7_919) % 513)
  let text = `${prefix} ${index} `
  let state = index
  while (text.length < target) {
    text += `${WORDS[state % WORDS.length]} `
    state = (state * 1_103_515_245 + 12_345) & 0x7fffffff
  }
  return text.slice(0, target)
}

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
      const text = realisticText('seed document number', index)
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
      content: [{ type: 'text', text: realisticText('backfill event number', index) }],
      source: { kind: 'user' },
    },
    surfaceOp: 'append',
  }) as unknown as SessionEvent)
}

function measureDelay(): { stop: () => number } {
  let last = performance.now()
  let maxDelay = 0
  const timer = setInterval(() => {
    const now = performance.now()
    const delay = now - last - 1
    if (delay > maxDelay) maxDelay = delay
    last = now
  }, 1)
  return {
    stop: () => {
      clearInterval(timer)
      return maxDelay
    },
  }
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

      // Before: the old addChunks awaited only resolved promises and never
      // returned to the event loop for a whole batch.
      const before = measureDelay()
      for (let index = 0; index < 5_000; index += 1) {
        await store.upsertSearchDocument({
          source: 'user-message',
          sourceId: `old:${index}`,
          projectId,
          sessionId: 'old-bench',
          text: realisticText('old document number', index),
        })
      }
      await new Promise(resolve => setTimeout(resolve, 10))
      const beforeMaxDelay = before.stop()

      const events = userEvents(5_000)
      const index = new RecallIndex(store, undefined, { chunkTokens: 2_048 })
      const runner = new ProjectBackfill({
        store,
        index,
        projectId,
        listSessions: async () => [{ id: 'session-bench', cwd: '/work/project-a' }],
        readEvents: async () => events,
        belongs: () => true,
        chunkTokens: 2_048,
        batchEvents: 250,
      })

      const after = measureDelay()
      try {
        await runner.start()
        await new Promise(resolve => setTimeout(resolve, 20))
      } finally {
        const afterMaxDelay = after.stop()
        console.log('backfill-yield', { beforeMaxDelay, afterMaxDelay })
        expect(afterMaxDelay).toBeLessThan(1_500)
        expect(beforeMaxDelay).toBeGreaterThan(afterMaxDelay)
      }

      expect(runner.status().sessionsDone).toBe(1)
      expect(runner.status().eventsDone).toBe(5_000)
      expect(store.search('backfill event number 4999')).toHaveLength(1)
    } finally {
      await store.close()
    }
  }, 300_000)
})
