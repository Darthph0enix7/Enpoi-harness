/** Reopen verification after normal writes and detection of older-build writes. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  contextDatabasePath,
  openContextStore,
  type ContextStore,
  type LedgerEntry,
  type SearchDocument,
} from '../src/index.ts'
import { deleteProjectSearchDocumentsSync } from '../src/fts.ts'

const homes: string[] = []

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-search-map-reopen-'))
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

function meta(store: ContextStore, key: string): string | undefined {
  const row = store.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value
}

function buildCounts(store: ContextStore): { unicode: string | undefined; trigram: string | undefined } {
  return {
    unicode: meta(store, 'fts_map_build_unicode_count'),
    trigram: meta(store, 'fts_map_build_trigram_count'),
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

function ledgerEntry(id: string, projectId = 'project-a'): LedgerEntry {
  return {
    id,
    kind: 'decision',
    projectId,
    sessionId: 'session-a',
    createdAt: '2026-01-01T00:00:00.000Z',
    seqs: [1],
    source: 'recorder',
    actor: 'recorder',
    status: 'active',
    supersedes: [],
    subject: `subject ${id}`,
    data: { what: `entry ${id}` },
  }
}

function ledgerEvent(seq: number, entry: LedgerEntry): SessionEvent {
  return { type: 'context/ledger', seq, time: 1_700_000_000_000 + seq, data: { entry } } as unknown as SessionEvent
}

async function reopen(home: string, projectId: string): Promise<ContextStore> {
  const store = await openContextStore({ dshHome: home, projectId })
  await store.whenSearchMapReady()
  return store
}

describe('search map reopen verification', () => {
  it('verifies without rebuilding after normal inserts, updates and deletes', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const store = await openContextStore({ dshHome: home, projectId })
    await store.whenSearchMapReady()
    await store.upsertSearchDocument(doc('user-message', 'seq:1', 's1', 'alpha beta gamma', projectId))
    await store.upsertSearchDocument(doc('user-message', 'seq:2', 's1', 'delta epsilon zeta', projectId))
    await store.upsertSearchDocument(doc('user-message', 'seq:3', 's1', 'theta iota kappa', projectId))
    await store.upsertSearchDocument(doc('user-message', 'seq:2', 's1', 'delta replaced lambda', projectId))
    await store.deleteSearchDocument('user-message', 'seq:3')
    const before = buildCounts(store)
    await store.close()

    const reopened = await reopen(home, projectId)
    try {
      expect(buildCounts(reopened)).toEqual(before)
      expect(reopened.search('replaced lambda')).toHaveLength(1)
      expect(reopened.search('theta')).toHaveLength(0)
    } finally {
      await reopened.close()
    }
  })

  it('verifies without rebuilding after session and project deletion', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const store = await openContextStore({ dshHome: home, projectId })
    await store.whenSearchMapReady()
    await store.upsertSearchDocument(doc('user-message', 'seq:1', 's1', 'alpha beta gamma', projectId))
    await store.upsertSearchDocument(doc('user-message', 'seq:2', 's2', 'delta epsilon zeta', projectId))
    await store.deleteSession('s1')
    const before = buildCounts(store)
    await store.close()

    const reopened = await reopen(home, projectId)
    try {
      expect(buildCounts(reopened)).toEqual(before)
      expect(reopened.search('alpha')).toHaveLength(0)
      expect(reopened.search('delta')).toHaveLength(1)
      // Project deletion through the store helper keeps the map consistent.
      reopened.db.exec('BEGIN IMMEDIATE')
      deleteProjectSearchDocumentsSync(reopened.db, projectId)
      reopened.db.exec('COMMIT')
      const afterProject = buildCounts(reopened)
      await reopened.close()
      const again = await reopen(home, projectId)
      try {
        expect(buildCounts(again)).toEqual(afterProject)
        expect(again.search('delta')).toHaveLength(0)
      } finally {
        await again.close()
      }
    } finally {
      await reopened.close().catch(() => undefined)
    }
  })

  it('verifies without rebuilding after prune and rebuild', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const store = await openContextStore({ dshHome: home, projectId })
    await store.whenSearchMapReady()
    for (let session = 0; session < 3; session += 1) {
      for (let index = 0; index < 10; index += 1) {
        await store.upsertSearchDocument({
          source: 'user-message',
          sourceId: `s${session}:${index}`,
          projectId,
          sessionId: `s${session}`,
          text: `session ${session} doc ${index} ` + 'alpha beta gamma delta '.repeat(80),
        })
      }
    }
    const cap = Math.floor((await store.sizeBytes()) / 2)
    await store.pruneToCap(cap)
    const beforePrune = buildCounts(store)
    await store.close()

    const reopened = await reopen(home, projectId)
    try {
      expect(buildCounts(reopened)).toEqual(beforePrune)
      await reopened.rebuildFromEvents([
        ledgerEvent(1, ledgerEntry('L1', projectId)),
        ledgerEvent(2, ledgerEntry('L2', projectId)),
      ])
      const beforeRebuild = buildCounts(reopened)
      await reopened.close()
      const again = await reopen(home, projectId)
      try {
        expect(buildCounts(again)).toEqual(beforeRebuild)
        expect(again.search('subject L1')).toHaveLength(1)
      } finally {
        await again.close()
      }
    } finally {
      await reopened.close().catch(() => undefined)
    }
  })

  it('verifies without rebuilding when a normal write replaces the highest rowid', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const store = await openContextStore({ dshHome: home, projectId })
    await store.whenSearchMapReady()
    await store.upsertSearchDocument(doc('user-message', 'seq:1', 's1', 'alpha beta gamma', projectId))
    await store.upsertSearchDocument(doc('user-message', 'seq:2', 's1', 'delta epsilon zeta', projectId))
    // seq:2 is the highest rowid; replacing it reuses that rowid.
    await store.upsertSearchDocument(doc('user-message', 'seq:2', 's1', 'delta replaced omega', projectId))
    const before = buildCounts(store)
    await store.close()

    const reopened = await reopen(home, projectId)
    try {
      expect(buildCounts(reopened)).toEqual(before)
      expect(reopened.search('replaced omega')).toHaveLength(1)
      expect(reopened.search('epsilon')).toHaveLength(0)
    } finally {
      await reopened.close()
    }
  })

  it('detects an older-build insert, delete and highest-rowid replacement', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const path = contextDatabasePath(home, projectId)
    const store = await openContextStore({ dshHome: home, projectId })
    await store.whenSearchMapReady()
    await store.upsertSearchDocument(doc('user-message', 'seq:1', 's1', 'alpha beta gamma', projectId))
    await store.upsertSearchDocument(doc('user-message', 'seq:2', 's1', 'delta epsilon zeta', projectId))
    await store.close()

    // Older build inserts a new document behind the map.
    const rawInsert = new DatabaseSync(path)
    oldUpsert(rawInsert, doc('user-message', 'seq:3', 's1', 'inserted behind map', projectId))
    rawInsert.close()
    const afterInsert = await reopen(home, projectId)
    try {
      expect(afterInsert.search('inserted behind')).toHaveLength(1)
    } finally {
      await afterInsert.close()
    }

    // Older build deletes a document behind the map.
    const rawDelete = new DatabaseSync(path)
    oldDelete(rawDelete, 'user-message', 'seq:1')
    rawDelete.close()
    const afterDelete = await reopen(home, projectId)
    try {
      expect(afterDelete.search('alpha')).toHaveLength(0)
    } finally {
      await afterDelete.close()
    }

    // Older build replaces the highest rowid with a different source id: the
    // count and highest rowid stay the same, but the map row is stale.
    const rawReplace = new DatabaseSync(path)
    const maxRow = rawReplace.prepare(
      "SELECT rowid FROM fts_unicode WHERE source = 'user-message' AND source_id = 'seq:3'",
    ).get() as { rowid: number }
    oldDelete(rawReplace, 'user-message', 'seq:3')
    oldUpsert(rawReplace, doc('user-message', 'seq:4', 's1', 'replacement at highest rowid', projectId))
    const newRow = rawReplace.prepare(
      "SELECT rowid FROM fts_unicode WHERE source = 'user-message' AND source_id = 'seq:4'",
    ).get() as { rowid: number }
    expect(newRow.rowid).toBe(maxRow.rowid)
    rawReplace.close()
    const afterReplace = await reopen(home, projectId)
    try {
      expect(afterReplace.search('replacement at highest')).toHaveLength(1)
      expect(afterReplace.search('inserted behind')).toHaveLength(0)
    } finally {
      await afterReplace.close()
    }
  })

  it('detects an older-build text replacement that keeps count and highest rowid', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const path = contextDatabasePath(home, projectId)
    const store = await openContextStore({ dshHome: home, projectId })
    await store.whenSearchMapReady()
    await store.upsertSearchDocument(doc('user-message', 'seq:1', 's1', 'alpha beta gamma', projectId))
    await store.upsertSearchDocument(doc('user-message', 'seq:2', 's1', 'delta epsilon zeta', projectId))
    await store.close()

    const raw = new DatabaseSync(path)
    const maxRow = raw.prepare(
      "SELECT rowid FROM fts_unicode WHERE source = 'user-message' AND source_id = 'seq:2'",
    ).get() as { rowid: number }
    oldDelete(raw, 'user-message', 'seq:2')
    oldUpsert(raw, doc('user-message', 'seq:2', 's1', 'delta replaced in place', projectId))
    const newRow = raw.prepare(
      "SELECT rowid FROM fts_unicode WHERE source = 'user-message' AND source_id = 'seq:2'",
    ).get() as { rowid: number }
    expect(newRow.rowid).toBe(maxRow.rowid)
    raw.close()

    const reopened = await reopen(home, projectId)
    try {
      expect(reopened.search('replaced in place')).toHaveLength(1)
      expect(reopened.search('epsilon')).toHaveLength(0)
    } finally {
      await reopened.close()
    }
  })
})
