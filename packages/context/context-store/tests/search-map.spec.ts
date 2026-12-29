/** Indexed search-map: no-scan replace, compatibility, reconciliation and crash safety. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  contextDatabasePath,
  deleteSearchDocumentSync,
  isSearchMapReady,
  migrateSessionProject,
  openContextStore,
  searchTextFor,
  upsertSearchDocumentSync,
  type ContextStore,
  type SearchDocument,
} from '../src/index.ts'

const homes: string[] = []

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-search-map-'))
  homes.push(home)
  return home
}

afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})

function doc(
  source: SearchDocument['source'],
  sourceId: string,
  sessionId: string,
  text: string,
  projectId = 'project-a',
): SearchDocument {
  return { source, sourceId, projectId, sessionId, text }
}

function seedManyDirect(store: ContextStore, count: number, projectId = 'project-a'): void {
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

function oldUpsert(db: DatabaseSync, document: SearchDocument): void {
  for (const table of ['fts_unicode', 'fts_trigram']) {
    db.prepare(`DELETE FROM ${table} WHERE source = ? AND source_id = ?`).run(document.source, document.sourceId)
    if (document.text.length > 0) {
      db.prepare(
        `INSERT INTO ${table} (text, source, source_id, project_id, session_id) VALUES (?, ?, ?, ?, ?)`,
      ).run(document.text, document.source, document.sourceId, document.projectId, document.sessionId)
    }
  }
}

function oldDelete(db: DatabaseSync, source: string, sourceId: string): void {
  for (const table of ['fts_unicode', 'fts_trigram']) {
    db.prepare(`DELETE FROM ${table} WHERE source = ? AND source_id = ?`).run(source, sourceId)
  }
}

function oldDeleteSession(db: DatabaseSync, sessionId: string): void {
  for (const table of ['fts_unicode', 'fts_trigram']) {
    db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId)
  }
}

function oldDeleteProject(db: DatabaseSync, projectId: string): void {
  for (const table of ['fts_unicode', 'fts_trigram']) {
    db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId)
  }
}

function snapshot(store: ContextStore, queries: readonly string[]): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const query of queries) {
    for (const mode of ['unicode', 'trigram'] as const) {
      result[`${mode}:${query}`] = store.search(query, { mode, limit: 50 }).map(hit => ({
        source: hit.source,
        sourceId: hit.sourceId,
        text: hit.text,
      }))
    }
  }
  return result
}

describe('indexed search map', () => {
  it('replaces one document in a 50,000-document store without scanning FTS', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const seeded = await openContextStore({ dshHome: home, projectId })
    seedManyDirect(seeded, 50_000, projectId)
    await seeded.close()

    const store = await openContextStore({ dshHome: home, projectId })
    try {
      // The first build is bounded: open returns before the map is complete.
      expect(isSearchMapReady(store.db)).toBe(false)
      await store.whenSearchMapReady()
      expect(isSearchMapReady(store.db)).toBe(true)

      const originalPrepare = store.db.prepare.bind(store.db)
      const captured: string[] = []
      ;(store.db as unknown as { prepare: typeof store.db.prepare }).prepare = ((sql: string) => {
        captured.push(sql)
        return originalPrepare(sql)
      }) as typeof store.db.prepare
      try {
        await store.upsertSearchDocument(doc(
          'user-message', 'seq:25000', 's0', 'replaced document text alpha beta gamma', projectId,
        ))
      } finally {
        ;(store.db as unknown as { prepare: typeof store.db.prepare }).prepare = originalPrepare
      }

      expect(store.search('replaced document')).toHaveLength(1)
      expect(store.search('seed document number 25000')).toHaveLength(0)

      const mapLookup = captured.find(sql => /FROM fts_doc_map WHERE source = \? AND source_id = \?/u.test(sql))
      expect(mapLookup).toBeDefined()
      const mapPlan = originalPrepare(`EXPLAIN QUERY PLAN ${mapLookup}`).all(null, null) as Array<{ detail: string }>
      expect(mapPlan.some(row => row.detail.includes('SEARCH fts_doc_map'))).toBe(true)

      const ftsReads = captured.filter(sql =>
        /^\s*(SELECT|DELETE|UPDATE)\b/iu.test(sql) && /\bfts_(unicode|trigram)\b/u.test(sql))
      expect(ftsReads.length).toBeGreaterThan(0)
      for (const sql of ftsReads) {
        const parameters = Array.from({ length: (sql.match(/\?/gu) ?? []).length }, () => null)
        const plan = originalPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...parameters) as Array<{ detail: string }>
        for (const row of plan) {
          expect(row.detail).not.toMatch(/SCAN fts_(unicode|trigram) VIRTUAL TABLE INDEX 64:/u)
        }
      }
    } finally {
      await store.close()
    }
  }, 60_000)

  it('keeps search results identical to old-style writes in both modes', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const mapped = await openContextStore({ dshHome: home, projectId })
    const reference = await openContextStore({ dshHome: home, projectId: 'project-ref' })
    try {
      await mapped.whenSearchMapReady()
      const initial = [
        doc('user-message', 'seq:1', 's1', 'alpha beta gamma', projectId),
        doc('user-message', 'seq:2', 's1', 'delta epsilon zeta', projectId),
        doc('ledger', 'L1', 's2', 'alpha ledger decision', projectId),
        doc('trace', 't1', 's2', 'packages/context/store.ts', projectId),
      ]
      for (const document of initial) {
        await mapped.upsertSearchDocument(document)
        oldUpsert(reference.db, { ...document, projectId: 'project-ref' })
      }
      const queries = ['alpha', 'delta', 'packages/context', 'ledger', 'replaced', 'omega']
      expect(snapshot(mapped, queries)).toEqual(snapshot(reference, queries))

      const replaced = doc('user-message', 'seq:1', 's1', 'alpha replaced omega', projectId)
      await mapped.upsertSearchDocument(replaced)
      oldUpsert(reference.db, { ...replaced, projectId: 'project-ref' })
      expect(snapshot(mapped, queries)).toEqual(snapshot(reference, queries))

      await mapped.deleteSearchDocument('user-message', 'seq:2')
      oldDelete(reference.db, 'user-message', 'seq:2')
      expect(snapshot(mapped, queries)).toEqual(snapshot(reference, queries))

      await mapped.deleteSession('s2')
      oldDeleteSession(reference.db, 's2')
      expect(snapshot(mapped, queries)).toEqual(snapshot(reference, queries))
    } finally {
      await mapped.close()
      await reference.close()
    }
  })

  it('keeps project deletion and session migration results identical', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const mapped = await openContextStore({ dshHome: home, projectId })
    const reference = await openContextStore({ dshHome: home, projectId: 'project-ref' })
    try {
      await mapped.whenSearchMapReady()
      const documents = [
        doc('user-message', 'seq:1', 's1', 'alpha beta gamma', projectId),
        doc('user-message', 'seq:2', 's1', 'delta epsilon zeta', projectId),
        doc('ledger', 'L1', 's2', 'alpha ledger decision', projectId),
      ]
      for (const document of documents) {
        await mapped.upsertSearchDocument(document)
        oldUpsert(reference.db, { ...document, projectId: 'project-ref' })
      }
      const queries = ['alpha', 'delta', 'ledger']
      expect(snapshot(mapped, queries)).toEqual(snapshot(reference, queries))

      // Session migration: copy s1 to a target store and delete it from source.
      const mappedTarget = await openContextStore({ dshHome: home, projectId: 'project-target' })
      const referenceTarget = await openContextStore({ dshHome: home, projectId: 'project-ref-target' })
      try {
        await mappedTarget.whenSearchMapReady()
        await migrateSessionProject(mapped, mappedTarget, 's1')
        for (const document of documents.filter(item => item.sessionId === 's1')) {
          oldUpsert(referenceTarget.db, { ...document, projectId: 'project-ref-target' })
        }
        oldDeleteSession(reference.db, 's1')
        expect(snapshot(mapped, queries)).toEqual(snapshot(reference, queries))
        expect(snapshot(mappedTarget, queries)).toEqual(snapshot(referenceTarget, queries))
      } finally {
        await mappedTarget.close()
        await referenceTarget.close()
      }

      // Project deletion: both stores end with no searchable rows.
      await mapped.deleteProject()
      oldDeleteProject(reference.db, 'project-ref')
      expect(reference.search('alpha')).toHaveLength(0)
      const reopened = await openContextStore({ dshHome: home, projectId })
      try {
        await reopened.whenSearchMapReady()
        expect(snapshot(reopened, queries)).toEqual(snapshot(reference, queries))
      } finally {
        await reopened.close()
      }
    } finally {
      await mapped.close().catch(() => undefined)
      await reference.close()
    }
  })

  it('opens an old database without a map and reconciles old-style writes behind its back', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const path = contextDatabasePath(home, projectId)
    const created = await openContextStore({ dshHome: home, projectId })
    await created.upsertSearchDocument(doc('user-message', 'seq:1', 's1', 'alpha beta gamma', projectId))
    await created.upsertSearchDocument(doc('user-message', 'seq:2', 's1', 'delta epsilon zeta', projectId))
    await created.upsertSearchDocument(doc('user-message', 'seq:3', 's1', 'theta iota kappa', projectId))
    await created.close()

    // Simulate a database written by the old build: no map table, no map meta.
    const raw = new DatabaseSync(path)
    raw.exec('DROP TABLE fts_doc_map')
    raw.exec("DELETE FROM meta WHERE key LIKE 'fts_map_%'")
    raw.close()

    const reopened = await openContextStore({ dshHome: home, projectId })
    try {
      await reopened.whenSearchMapReady()
      expect(reopened.search('alpha')).toHaveLength(1)
      await reopened.upsertSearchDocument(doc('user-message', 'seq:2', 's1', 'delta replaced lambda', projectId))
      expect(reopened.search('replaced lambda')).toHaveLength(1)
      await reopened.deleteSearchDocument('user-message', 'seq:3')
      expect(reopened.search('theta')).toHaveLength(0)
    } finally {
      await reopened.close()
    }

    // Old-style writes behind the map's back: insert, replace and delete.
    const behind = await openContextStore({ dshHome: home, projectId })
    await behind.upsertSearchDocument(doc('user-message', 'seq:10', 's1', 'one two three', projectId))
    await behind.upsertSearchDocument(doc('user-message', 'seq:11', 's1', 'four five six', projectId))
    await behind.upsertSearchDocument(doc('user-message', 'seq:12', 's1', 'seven eight nine', projectId))
    await behind.close()

    const rawBehind = new DatabaseSync(path)
    oldUpsert(rawBehind, doc('user-message', 'seq:13', 's1', 'inserted behind map', projectId))
    oldUpsert(rawBehind, doc('user-message', 'seq:11', 's1', 'replaced behind map', projectId))
    oldDelete(rawBehind, 'user-message', 'seq:12')
    rawBehind.close()

    const reconciled = await openContextStore({ dshHome: home, projectId })
    try {
      await reconciled.whenSearchMapReady()
      expect(reconciled.search('inserted behind')).toHaveLength(1)
      expect(reconciled.search('replaced behind')).toHaveLength(1)
      expect(reconciled.search('four five six')).toHaveLength(0)
      expect(reconciled.search('seven eight nine')).toHaveLength(0)
      await reconciled.upsertSearchDocument(doc('user-message', 'seq:13', 's1', 'inserted replaced again', projectId))
      expect(reconciled.search('inserted replaced again')).toHaveLength(1)
      expect(reconciled.search('inserted behind')).toHaveLength(0)
    } finally {
      await reconciled.close()
    }
  })

  it('handles rowid reuse behind the map without deleting the wrong document', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const path = contextDatabasePath(home, projectId)
    const store = await openContextStore({ dshHome: home, projectId })
    await store.upsertSearchDocument(doc('user-message', 'seq:1', 's1', 'alpha beta gamma', projectId))
    await store.upsertSearchDocument(doc('user-message', 'seq:2', 's1', 'delta epsilon zeta', projectId))
    await store.upsertSearchDocument(doc('user-message', 'seq:3', 's1', 'theta iota kappa', projectId))
    await store.close()

    const raw = new DatabaseSync(path)
    const oldRow = raw.prepare(
      "SELECT rowid FROM fts_unicode WHERE source = 'user-message' AND source_id = 'seq:3'",
    ).get() as { rowid: number }
    oldDelete(raw, 'user-message', 'seq:3')
    oldUpsert(raw, doc('user-message', 'seq:4', 's1', 'reused rowid document', projectId))
    const newRow = raw.prepare(
      "SELECT rowid FROM fts_unicode WHERE source = 'user-message' AND source_id = 'seq:4'",
    ).get() as { rowid: number }
    expect(newRow.rowid).toBe(oldRow.rowid)
    raw.close()

    const reopened = await openContextStore({ dshHome: home, projectId })
    try {
      await reopened.whenSearchMapReady()
      expect(reopened.search('reused rowid')).toHaveLength(1)
      expect(reopened.search('theta')).toHaveLength(0)
      // Deleting the old document must not delete the document that reused its rowid.
      await reopened.deleteSearchDocument('user-message', 'seq:3')
      expect(reopened.search('reused rowid')).toHaveLength(1)
      await reopened.upsertSearchDocument(doc('user-message', 'seq:4', 's1', 'reused rowid updated', projectId))
      expect(reopened.search('reused rowid updated')).toHaveLength(1)
      expect(reopened.search('reused rowid document')).toHaveLength(0)
    } finally {
      await reopened.close()
    }
  })

  it('rolls back FTS and map together when a transaction fails', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const store = await openContextStore({ dshHome: home, projectId })
    try {
      await store.whenSearchMapReady()
      await store.upsertSearchDocument(doc('user-message', 'seq:1', 's1', 'original text alpha', projectId))
      const before = store.db.prepare(
        "SELECT unicode_rowid, trigram_rowid FROM fts_doc_map WHERE source = 'user-message' AND source_id = 'seq:1'",
      ).get() as { unicode_rowid: number; trigram_rowid: number }

      store.db.exec('BEGIN IMMEDIATE')
      upsertSearchDocumentSync(store.db, doc('user-message', 'seq:1', 's1', 'failed replacement omega', projectId))
      store.db.exec('ROLLBACK')

      expect(store.search('original text')).toHaveLength(1)
      expect(store.search('failed replacement')).toHaveLength(0)
      expect(searchTextFor(store.db, 'user-message', 'seq:1')).toBe('original text alpha')
      const after = store.db.prepare(
        "SELECT unicode_rowid, trigram_rowid FROM fts_doc_map WHERE source = 'user-message' AND source_id = 'seq:1'",
      ).get() as { unicode_rowid: number; trigram_rowid: number }
      expect(after).toEqual(before)

      store.db.exec('BEGIN IMMEDIATE')
      deleteSearchDocumentSync(store.db, 'user-message', 'seq:1')
      store.db.exec('ROLLBACK')
      expect(store.search('original text')).toHaveLength(1)
      expect(searchTextFor(store.db, 'user-message', 'seq:1')).toBe('original text alpha')
    } finally {
      await store.close()
    }
  })
})
