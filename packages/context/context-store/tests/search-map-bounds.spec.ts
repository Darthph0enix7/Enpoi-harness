/** Bounded reads and deletions while the search map is still building. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  advanceSearchMapStep,
  contextDatabasePath,
  openContextStore,
  prepareSearchMap,
  searchDocuments,
  searchSessionFor,
  searchTextFor,
} from '../src/index.ts'
import {
  deleteProjectSearchDocumentsSync,
  deleteSessionSearchDocumentsSync,
} from '../src/fts.ts'

const homes: string[] = []

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-search-map-bounds-'))
  homes.push(home)
  return home
}

afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})

async function rawDatabase(home: string, projectId: string): Promise<DatabaseSync> {
  const store = await openContextStore({ dshHome: home, projectId })
  await store.close()
  return new DatabaseSync(contextDatabasePath(home, projectId))
}

function insertFts(db: DatabaseSync, sourceId: string, sessionId: string, text: string, projectId = 'project-a'): void {
  for (const table of ['fts_unicode', 'fts_trigram']) {
    db.prepare(
      `INSERT INTO ${table} (text, source, source_id, project_id, session_id) VALUES (?, ?, ?, ?, ?)`,
    ).run(text, 'user-message', sourceId, projectId, sessionId)
  }
}

function setBuilding(db: DatabaseSync, cursor: number): void {
  db.prepare("INSERT INTO meta (key, value) VALUES ('fts_map_state', 'building') ON CONFLICT(key) DO UPDATE SET value = 'building'").run()
  db.prepare("INSERT INTO meta (key, value) VALUES ('fts_map_unicode_cursor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(cursor))
  db.prepare("INSERT INTO meta (key, value) VALUES ('fts_map_trigram_cursor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(cursor))
  db.prepare("INSERT INTO meta (key, value) VALUES ('fts_map_unicode_done', '0') ON CONFLICT(key) DO UPDATE SET value = '0'").run()
  db.prepare("INSERT INTO meta (key, value) VALUES ('fts_map_trigram_done', '0') ON CONFLICT(key) DO UPDATE SET value = '0'").run()
  db.prepare("INSERT INTO meta (key, value) VALUES ('fts_map_stale_done', '0') ON CONFLICT(key) DO UPDATE SET value = '0'").run()
}

function capturePrepare(db: DatabaseSync): { sql: string[]; restore: () => void } {
  const original = db.prepare.bind(db)
  const sql: string[] = []
  ;(db as unknown as { prepare: typeof db.prepare }).prepare = ((statement: string) => {
    sql.push(statement)
    return original(statement)
  })
  return { sql, restore: () => { (db as unknown as { prepare: typeof db.prepare }).prepare = original } }
}

describe('search map bounds', () => {
  it('bounds searchTextFor and searchSessionFor misses while the map is building', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const db = await rawDatabase(home, projectId)
    try {
      insertFts(db, 'seq:1', 's1', 'alpha beta gamma', projectId)
      insertFts(db, 'seq:2', 's1', 'delta epsilon zeta', projectId)
      setBuilding(db, 1)
      // A document in the unprocessed tail is still found.
      insertFts(db, 'seq:tail', 's2', 'tail document omega', projectId)

      const capture = capturePrepare(db)
      try {
        expect(searchTextFor(db, 'user-message', 'missing')).toBe('')
        expect(searchSessionFor(db, 'user-message', 'missing')).toBeUndefined()
        expect(searchTextFor(db, 'user-message', 'seq:tail')).toBe('tail document omega')
        expect(searchSessionFor(db, 'user-message', 'seq:tail')).toBe('s2')
      } finally {
        capture.restore()
      }
      const fullScans = capture.sql.filter(sql =>
        /FROM fts_(unicode|trigram) WHERE source = \? AND source_id = \?/u.test(sql))
      expect(fullScans).toEqual([])
      const boundedScans = capture.sql.filter(sql =>
        /FROM fts_unicode_content WHERE id > \? AND c1 = \? AND c2 = \?/u.test(sql))
      expect(boundedScans.length).toBeGreaterThan(0)
    } finally {
      db.close()
    }
  })

  it('bounds session and project deletion while the map is building and hides deleted rows', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const db = await rawDatabase(home, projectId)
    try {
      insertFts(db, 'seq:1', 's1', 'alpha beta gamma', projectId)
      insertFts(db, 'seq:2', 's2', 'delta epsilon zeta', projectId)
      insertFts(db, 'seq:3', 's3', 'theta iota kappa', projectId)
      setBuilding(db, 0)

      const capture = capturePrepare(db)
      try {
        deleteSessionSearchDocumentsSync(db, 's1')
      } finally {
        capture.restore()
      }
      const fullDeletes = capture.sql.filter(sql =>
        /DELETE FROM fts_(unicode|trigram) WHERE session_id = \?/u.test(sql))
      expect(fullDeletes).toEqual([])
      // The deleted session is hidden immediately even though its FTS rows
      // have not been reached by the build yet.
      expect(searchDocuments(db, projectId, 'alpha')).toHaveLength(0)
      expect(searchDocuments(db, projectId, 'delta')).toHaveLength(1)

      const captureProject = capturePrepare(db)
      try {
        deleteProjectSearchDocumentsSync(db, projectId)
      } finally {
        captureProject.restore()
      }
      const fullProjectDeletes = captureProject.sql.filter(sql =>
        /DELETE FROM fts_(unicode|trigram) WHERE project_id = \?/u.test(sql))
      expect(fullProjectDeletes).toEqual([])
      expect(searchDocuments(db, projectId, 'delta')).toHaveLength(0)
      expect(searchDocuments(db, projectId, 'theta')).toHaveLength(0)

      // The build pass removes the remaining FTS rows and clears the pending
      // scope markers.
      db.exec('BEGIN IMMEDIATE')
      prepareSearchMap(db)
      db.exec('COMMIT')
      for (;;) {
        db.exec('BEGIN IMMEDIATE')
        const ready = advanceSearchMapStep(db, 10)
        db.exec('COMMIT')
        if (ready) break
      }
      const remaining = db.prepare('SELECT COUNT(*) AS n FROM fts_unicode').get() as { n: number }
      expect(remaining.n).toBe(0)
      const pending = db.prepare('SELECT COUNT(*) AS n FROM fts_pending_scope_delete').get() as { n: number }
      expect(pending.n).toBe(0)
    } finally {
      db.close()
    }
  })
})
