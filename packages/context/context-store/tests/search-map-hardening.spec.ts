/** Search-map crash recovery, bounded writes, duplicates, retries and WAL bounds. */

import { mkdtemp, rm, stat } from 'node:fs/promises'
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
  searchTextFor,
  type ContextStore,
  type SearchDocument,
} from '../src/index.ts'

const homes: string[] = []

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-search-map-hardening-'))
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

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error('waitFor timed out')
    await new Promise(resolve => setTimeout(resolve, 2))
  }
}

function meta(store: ContextStore, key: string): string | undefined {
  const row = store.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value
}

describe('search map hardening', () => {
  it('restarts an interrupted build and maps rows written below the cursor or after done', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const path = contextDatabasePath(home, projectId)
    const seeded = await openContextStore({ dshHome: home, projectId })
    seedManyDirect(seeded, 4_000, projectId)
    await seeded.close()

    const store = await openContextStore({ dshHome: home, projectId })
    await waitFor(() => meta(store, 'fts_map_state') === 'building'
      && Number(meta(store, 'fts_map_unicode_cursor') ?? 0) > 0)
    await store.close()

    const raw = new DatabaseSync(path)
    const victim = raw.prepare(
      "SELECT rowid FROM fts_unicode WHERE source = 'user-message' AND source_id = 'seq:10'",
    ).get() as { rowid: number }
    oldDelete(raw, 'user-message', 'seq:10')
    for (const table of ['fts_unicode', 'fts_trigram']) {
      raw.prepare(
        `INSERT INTO ${table} (rowid, text, source, source_id, project_id, session_id) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(victim.rowid, 'below cursor document', 'user-message', 'seq:below', projectId, 's1')
    }
    raw.prepare("INSERT INTO meta (key, value) VALUES ('fts_map_unicode_done', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run()
    raw.prepare("INSERT INTO meta (key, value) VALUES ('fts_map_trigram_done', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run()
    oldUpsert(raw, doc('user-message', 'seq:after', 's1', 'after done document', projectId))
    raw.close()

    const reopened = await openContextStore({ dshHome: home, projectId })
    try {
      await reopened.whenSearchMapReady()
      expect(reopened.search('below cursor')).toHaveLength(1)
      expect(reopened.search('after done')).toHaveLength(1)
      await reopened.upsertSearchDocument(doc('user-message', 'seq:below', 's1', 'below cursor updated', projectId))
      expect(reopened.search('below cursor updated')).toHaveLength(1)
      expect(reopened.search('below cursor document')).toHaveLength(0)
      const count = reopened.db.prepare(
        "SELECT COUNT(*) AS n FROM fts_unicode WHERE source = 'user-message' AND source_id = 'seq:below'",
      ).get() as { n: number }
      expect(count.n).toBe(1)
    } finally {
      await reopened.close()
    }
  }, 60_000)

  it('writes and deletes during a build without scanning FTS and survives a crash', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const seeded = await openContextStore({ dshHome: home, projectId })
    seedManyDirect(seeded, 20_000, projectId)
    await seeded.close()

    const store = await openContextStore({ dshHome: home, projectId })
    await waitFor(() => meta(store, 'fts_map_state') === 'building'
      && Number(meta(store, 'fts_map_unicode_cursor') ?? 0) > 0)

    const originalPrepare = store.db.prepare.bind(store.db)
    const captured: string[] = []
    ;(store.db as unknown as { prepare: typeof store.db.prepare }).prepare = ((sql: string) => {
      captured.push(sql)
      return originalPrepare(sql)
    })
    try {
      await store.upsertSearchDocument(doc('user-message', 'seq:new', 's1', 'new document during build', projectId))
    } finally {
      ;(store.db as unknown as { prepare: typeof store.db.prepare }).prepare = originalPrepare
    }
    expect(store.search('new document during build')).toHaveLength(1)
    const scans = captured.filter(sql => /FROM fts_(unicode|trigram) WHERE source = \? AND source_id = \?/u.test(sql))
    expect(scans).toEqual([])

    await store.deleteSearchDocument('user-message', 'seq:19999')
    await store.close()

    const reopened = await openContextStore({ dshHome: home, projectId })
    try {
      await reopened.whenSearchMapReady()
      expect(reopened.search('new document during build')).toHaveLength(1)
      expect(reopened.search('seed document number 19999')).toHaveLength(0)
      const count = reopened.db.prepare(
        "SELECT COUNT(*) AS n FROM fts_unicode WHERE source = 'user-message' AND source_id = 'seq:new'",
      ).get() as { n: number }
      expect(count.n).toBe(1)
    } finally {
      await reopened.close()
    }
  }, 60_000)

  it('does not rescan FTS for a mapped row whose rowid is missing', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const store = await openContextStore({ dshHome: home, projectId })
    try {
      await store.whenSearchMapReady()
      await store.upsertSearchDocument(doc('user-message', 'seq:1', 's1', 'alpha beta gamma', projectId))
      store.db.prepare(
        "UPDATE fts_doc_map SET trigram_rowid = 999999 WHERE source = 'user-message' AND source_id = 'seq:1'",
      ).run()

      const originalPrepare = store.db.prepare.bind(store.db)
      const captured: string[] = []
      ;(store.db as unknown as { prepare: typeof store.db.prepare }).prepare = ((sql: string) => {
        captured.push(sql)
        return originalPrepare(sql)
      })
      try {
        expect(searchTextFor(store.db, 'user-message', 'seq:1')).toBe('alpha beta gamma')
        expect(searchTextFor(store.db, 'user-message', 'seq:1')).toBe('alpha beta gamma')
      } finally {
        ;(store.db as unknown as { prepare: typeof store.db.prepare }).prepare = originalPrepare
      }
      const scanPattern = /FROM fts_(unicode|trigram)(?:_content)? WHERE .*(?:source = \? AND source_id = \?|c1 = \? AND c2 = \?)/u
      const scans = captured.filter(sql => scanPattern.test(sql))
      expect(scans).toEqual([])
      const row = store.db.prepare(
        "SELECT trigram_rowid FROM fts_doc_map WHERE source = 'user-message' AND source_id = 'seq:1'",
      ).get() as { trigram_rowid: number }
      // Reads only need the unicode rowid; the stale trigram rowid is left for
      // the write path instead of being resolved with a scan.
      expect(row.trigram_rowid).toBe(999999)

      // While the map is still building, a read of a mapped row still does not
      // scan either FTS table.
      store.db.prepare("UPDATE meta SET value = 'building' WHERE key = 'fts_map_state'").run()
      store.db.prepare(
        "UPDATE fts_doc_map SET trigram_rowid = NULL WHERE source = 'user-message' AND source_id = 'seq:1'",
      ).run()
      const second: string[] = []
      ;(store.db as unknown as { prepare: typeof store.db.prepare }).prepare = ((sql: string) => {
        second.push(sql)
        return originalPrepare(sql)
      })
      try {
        expect(searchTextFor(store.db, 'user-message', 'seq:1')).toBe('alpha beta gamma')
        expect(searchTextFor(store.db, 'user-message', 'seq:1')).toBe('alpha beta gamma')
      } finally {
        ;(store.db as unknown as { prepare: typeof store.db.prepare }).prepare = originalPrepare
      }
      const secondScans = second.filter(sql => scanPattern.test(sql))
      expect(secondScans).toEqual([])
    } finally {
      await store.close()
    }
  })

  it('collapses duplicate FTS rows and verifies instead of rebuilding on the next open', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const path = contextDatabasePath(home, projectId)
    const store = await openContextStore({ dshHome: home, projectId })
    await store.whenSearchMapReady()
    await store.upsertSearchDocument(doc('user-message', 'seq:1', 's1', 'first text alpha', projectId))
    await store.close()

    const raw = new DatabaseSync(path)
    for (const table of ['fts_unicode', 'fts_trigram']) {
      raw.prepare(
        `INSERT INTO ${table} (text, source, source_id, project_id, session_id) VALUES (?, ?, ?, ?, ?)`,
      ).run('second text beta', 'user-message', 'seq:1', projectId, 's1')
    }
    raw.close()

    const reopened = await openContextStore({ dshHome: home, projectId })
    try {
      await reopened.whenSearchMapReady()
      expect(reopened.search('second text beta')).toHaveLength(1)
      expect(reopened.search('first text alpha')).toHaveLength(0)
      const count = reopened.db.prepare(
        "SELECT COUNT(*) AS n FROM fts_unicode WHERE source = 'user-message' AND source_id = 'seq:1'",
      ).get() as { n: number }
      expect(count.n).toBe(1)
    } finally {
      await reopened.close()
    }

    const verify = new DatabaseSync(path)
    verify.exec('BEGIN IMMEDIATE')
    prepareSearchMap(verify)
    verify.exec('COMMIT')
    for (;;) {
      verify.exec('BEGIN IMMEDIATE')
      const ready = advanceSearchMapStep(verify, 10)
      verify.exec('COMMIT')
      if (ready) break
    }
    const buildCount = verify.prepare(
      "SELECT value FROM meta WHERE key = 'fts_map_build_unicode_count'",
    ).get() as { value: string }
    expect(buildCount.value).toBe('0')
    verify.close()
  })

  it('retries a failed maintenance step and resolves waiters', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const path = contextDatabasePath(home, projectId)
    const store = await openContextStore({ dshHome: home, projectId })
    try {
      await store.whenSearchMapReady()
      await store.upsertSearchDocument(doc('user-message', 'seq:1', 's1', 'alpha beta gamma', projectId))
      store.db.prepare("UPDATE meta SET value = 'building' WHERE key = 'fts_map_state'").run()
      store.db.prepare(
        "UPDATE meta SET value = '0' WHERE key LIKE 'fts_map_%cursor' OR key LIKE 'fts_map_%done'",
      ).run()
      store.db.exec('PRAGMA busy_timeout = 0')
      const blocker = new DatabaseSync(path)
      blocker.exec('BEGIN EXCLUSIVE')
      const ready = store.whenSearchMapReady()
      await new Promise(resolve => setTimeout(resolve, 120))
      blocker.exec('ROLLBACK')
      blocker.close()
      await expect(ready).resolves.toBeUndefined()
      expect(isSearchMapReady(store.db)).toBe(true)
    } finally {
      await store.close()
    }
  })

  it('stops retrying and rejects waiters when closed during a retry', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const path = contextDatabasePath(home, projectId)
    const store = await openContextStore({ dshHome: home, projectId })
    await store.whenSearchMapReady()
    await store.upsertSearchDocument(doc('user-message', 'seq:1', 's1', 'alpha beta gamma', projectId))
    store.db.prepare("UPDATE meta SET value = 'building' WHERE key = 'fts_map_state'").run()
    store.db.prepare(
      "UPDATE meta SET value = '0' WHERE key LIKE 'fts_map_%cursor' OR key LIKE 'fts_map_%done'",
    ).run()
    store.db.exec('PRAGMA busy_timeout = 0')
    const blocker = new DatabaseSync(path)
    blocker.exec('BEGIN EXCLUSIVE')
    const ready = store.whenSearchMapReady()
    const assertion = expect(ready).rejects.toThrow(/closed/u)
    await new Promise(resolve => setTimeout(resolve, 20))
    await store.close()
    await assertion
    blocker.exec('ROLLBACK')
    blocker.close()
  })

  it('keeps the WAL bounded during a burst of writes without long checkpoint stalls', async () => {
    const home = await tempHome()
    const projectId = 'project-wal-burst'
    const store = await openContextStore({ dshHome: home, projectId })
    try {
      await store.whenSearchMapReady()
      const wal = `${contextDatabasePath(home, projectId)}-wal`
      const originalExec = store.db.exec.bind(store.db)
      const inline: string[] = []
      ;(store.db as unknown as { exec: (sql: string) => void }).exec = (sql: string) => {
        if (sql.includes('wal_checkpoint')) inline.push(sql)
        originalExec(sql)
      }
      let largest = 0
      try {
        const text = 'alpha beta gamma delta epsilon zeta '.repeat(120)
        for (let index = 0; index < 600; index += 1) {
          await store.upsertSearchDocument({
            source: 'user-message',
            sourceId: `wal:${index}`,
            projectId,
            sessionId: 's',
            text,
          })
          if (index % 10 === 0) await new Promise(resolve => setImmediate(resolve))
          largest = Math.max(largest, (await stat(wal)).size)
        }
      } finally {
        ;(store.db as unknown as { exec: (sql: string) => void }).exec = originalExec
      }
      console.log('wal-burst', { largest })
      expect(largest).toBeLessThan(24 * 1024 * 1024)
      // The disk writes happen in the worker, never on the event loop.
      expect(inline).toEqual([])
    } finally {
      await store.close()
    }
  }, 60_000)

  it('prunes only the oldest sessions needed to get under the cap', async () => {
    const home = await tempHome()
    const store = await openContextStore({ dshHome: home, projectId: 'prune' })
    try {
      await store.whenSearchMapReady()
      for (let session = 0; session < 10; session += 1) {
        for (let index = 0; index < 60; index += 1) {
          const words = Array.from({ length: 300 }, (_, word) => `w${(word * 7919 + index * 31 + session) % 9973}`)
          await store.upsertSearchDocument({
            source: 'user-message',
            sourceId: `s${session}:${index}`,
            projectId: 'prune',
            sessionId: `s${session}`,
            text: words.join(' '),
          })
        }
      }
      // A one-byte excess is covered by merging alone and costs no session.
      const loose = (await store.pruneToCap()).bytesBefore
      const merged = await store.pruneToCap(loose - 1)
      expect(merged.prunedSessions).toEqual([])
      const full = merged.bytesAfter
      const cap = Math.floor(full * 0.8)
      const result = await store.pruneToCap(cap)
      expect(result.bytesAfter).toBeLessThanOrEqual(cap)
      // Deleted rows never shrink the file; judging by file size removed every session.
      expect(result.prunedSessions.length).toBeGreaterThanOrEqual(1)
      expect(result.prunedSessions.length).toBeLessThanOrEqual(5)
      expect(result.prunedSessions).toEqual(Array.from({ length: result.prunedSessions.length }, (_, index) => `s${index}`))
      const left = store.db.prepare('SELECT COUNT(*) AS n FROM fts_doc_map').get() as { n: number }
      expect(left.n).toBe(600 - 60 * result.prunedSessions.length)
    } finally {
      await store.close()
    }
  }, 60_000)
})
