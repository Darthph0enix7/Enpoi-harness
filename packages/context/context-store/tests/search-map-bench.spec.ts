/** Search-map build benchmark: 100,000 realistic documents (1-4 KB each). */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  advanceSearchMapStep,
  contextDatabasePath,
  isSearchMapReady,
  openContextStore,
  prepareSearchMap,
} from '../src/index.ts'

const homes: string[] = []

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-search-map-bench-'))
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

function realisticText(index: number): string {
  const target = 1_024 + ((index * 7_919) % 3_073)
  let text = `document ${index} `
  let state = index
  while (text.length < target) {
    text += `${WORDS[state % WORDS.length]} `
    state = (state * 1_103_515_245 + 12_345) & 0x7fffffff
  }
  return text.slice(0, target)
}

describe('search map build benchmark', () => {
  it('builds a 100,000-row map in bounded steps', async () => {
    const home = await tempHome()
    const projectId = 'project-bench'
    const store = await openContextStore({ dshHome: home, projectId })
    const unicode = store.db.prepare(
      'INSERT INTO fts_unicode (text, source, source_id, project_id, session_id) VALUES (?, ?, ?, ?, ?)',
    )
    const trigram = store.db.prepare(
      'INSERT INTO fts_trigram (text, source, source_id, project_id, session_id) VALUES (?, ?, ?, ?, ?)',
    )
    store.db.exec('BEGIN')
    for (let index = 0; index < 100_000; index += 1) {
      const text = realisticText(index)
      unicode.run(text, 'user-message', `seq:${index}`, projectId, `s${index % 1000}`)
      trigram.run(text, 'user-message', `seq:${index}`, projectId, `s${index % 1000}`)
    }
    store.db.exec('COMMIT')
    await store.close()

    const db = new DatabaseSync(contextDatabasePath(home, projectId))
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    db.exec('PRAGMA wal_autocheckpoint = 0')
    try {
      // Measure the synchronous work without the commit/fsync noise.
      db.exec('BEGIN IMMEDIATE')
      const prepareStart = performance.now()
      prepareSearchMap(db)
      const prepareMs = performance.now() - prepareStart
      db.exec('ROLLBACK')
      db.exec('BEGIN IMMEDIATE')
      prepareSearchMap(db)
      db.exec('COMMIT')

      let steps = 0
      let maxStepMs = 0
      const buildStart = performance.now()
      for (;;) {
        const stepStart = performance.now()
        db.exec('BEGIN IMMEDIATE')
        const ready = advanceSearchMapStep(db, 6)
        db.exec('COMMIT')
        const stepMs = performance.now() - stepStart
        if (stepMs > maxStepMs) maxStepMs = stepMs
        steps += 1
        if (ready) break
        if (steps > 100_000) throw new Error('map build did not converge')
      }
      const buildMs = performance.now() - buildStart
      console.log('map-bench', { prepareMs, maxStepMs, buildMs, steps })
      expect(isSearchMapReady(db)).toBe(true)
      expect(prepareMs).toBeLessThan(100)
      expect(maxStepMs).toBeLessThan(250)
      expect(buildMs).toBeLessThan(180_000)
      expect(steps).toBeGreaterThan(100)
      const unicodeCount = db.prepare('SELECT COUNT(*) AS n FROM fts_unicode_docsize').get() as { n: number }
      const mapCount = db.prepare(
        'SELECT COUNT(*) AS n FROM fts_doc_map WHERE unicode_rowid > 0',
      ).get() as { n: number }
      expect(unicodeCount.n).toBe(100_000)
      expect(mapCount.n).toBe(100_000)
    } finally {
      db.close()
    }
  }, 300_000)
})
