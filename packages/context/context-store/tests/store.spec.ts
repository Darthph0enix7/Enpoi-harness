/** Store schema, concurrency, corruption, FTS, rebuild, pruning and deletion tests. */

import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  CONTEXT_STORE_SCHEMA_VERSION,
  ContextStore,
  contextDatabasePath,
  deriveRecorderRows,
  migrateSessionProject,
  openContextStore,
  recorderRowToEntry,
  type LedgerEntry,
  type RecorderTarget,
} from '../src/index.ts'
import { readFileSync } from 'node:fs'

const homes: string[] = []

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-context-store-'))
  homes.push(home)
  return home
}

afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})

function entry(id: string, overrides: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    id,
    kind: 'decision',
    projectId: 'project-a',
    sessionId: 'session-a',
    createdAt: '2026-01-01T00:00:00.000Z',
    seqs: [1],
    source: 'recorder',
    actor: 'recorder',
    status: 'active',
    supersedes: [],
    subject: `subject ${id}`,
    data: { what: `entry ${id}` },
    ...overrides,
  }
}

function tables(store: ContextStore): string[] {
  return (store.db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
  ).all() as Array<{ name: string }>).map(row => row.name)
}

describe('context store schema', () => {
  it('migrates an empty database and creates the FTS tables', async () => {
    const home = await tempHome()
    const store = await openContextStore({ dshHome: home, projectId: 'project-a' })
    try {
      const version = store.db.prepare('PRAGMA user_version').get() as { user_version: number }
      expect(version.user_version).toBe(CONTEXT_STORE_SCHEMA_VERSION)
      expect(tables(store)).toEqual(expect.arrayContaining([
        'ledger_entries', 'compartments', 'keeper_block_versions', 'board_versions',
        'digest_map', 'fold_log', 'index_manifest', 'embedding_vectors',
        'fts_unicode', 'fts_trigram', 'recall_chunks', 'embed_queue',
      ]))
    } finally {
      await store.close()
    }
  })

  it('serializes two concurrent writers without losing rows', async () => {
    const home = await tempHome()
    const first = await openContextStore({ dshHome: home, projectId: 'project-a' })
    const second = await openContextStore({ dshHome: home, projectId: 'project-a' })
    try {
      await Promise.all([
        ...Array.from({ length: 30 }, (_, index) => first.insertLedgerEntry(entry(`first-${index}`))),
        ...Array.from({ length: 30 }, (_, index) => second.insertLedgerEntry(entry(`second-${index}`))),
      ])
      expect(first.count('ledger_entries')).toBe(60)
    } finally {
      await first.close()
      await second.close()
    }
  })

  it('opens a newer-schema database on an in-memory schema without touching it', async () => {
    const home = await tempHome()
    const projectId = 'project-downgrade'
    const path = contextDatabasePath(home, projectId)
    const created = await openContextStore({ dshHome: home, projectId })
    await created.insertLedgerEntry(entry('newer-era', { projectId }))
    await created.close()
    const { DatabaseSync } = await import('node:sqlite')
    const raw = new DatabaseSync(path)
    raw.exec(`PRAGMA user_version = ${CONTEXT_STORE_SCHEMA_VERSION + 1}`)
    raw.close()
    const signals: number[] = []
    const store = await openContextStore({
      dshHome: home,
      projectId,
      onIncompatible: (signal) => {
        signals.push(signal.foundVersion)
        expect(signal.buildVersion).toBe(CONTEXT_STORE_SCHEMA_VERSION)
        expect(signal.databasePath).toBe(path)
      },
    })
    try {
      expect(signals).toEqual([CONTEXT_STORE_SCHEMA_VERSION + 1])
      expect(store.incompatible?.foundVersion).toBe(CONTEXT_STORE_SCHEMA_VERSION + 1)
      // The write path keeps working on the throwaway in-memory schema.
      await store.insertLedgerEntry(entry('downgrade-era', { projectId }))
      expect(store.count('ledger_entries')).toBe(1)
      // The newer file is untouched and was not renamed aside.
      const verify = new DatabaseSync(path)
      try {
        expect((verify.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
          .toBe(CONTEXT_STORE_SCHEMA_VERSION + 1)
        expect((verify.prepare('SELECT COUNT(*) AS n FROM ledger_entries').get() as { n: number }).n).toBe(1)
      } finally {
        verify.close()
      }
      const files = await readdir(join(home, 'context', 'projects', projectId))
      expect(files.some(file => file.includes('.corrupt-'))).toBe(false)
    } finally {
      await store.close()
    }
  })

  it('renames a corrupt database aside and opens a fresh one', async () => {
    const home = await tempHome()
    const projectId = 'project-corrupt'
    const path = contextDatabasePath(home, projectId)
    await mkdir(join(home, 'context', 'projects', projectId), { recursive: true })
    await writeFile(path, 'this is not a sqlite database')
    let signalled = false
    const store = await openContextStore({
      dshHome: home,
      projectId,
      onRebuild: (signal) => {
        signalled = true
        expect(signal.projectId).toBe(projectId)
        expect(signal.backupPath).toContain('.corrupt-')
      },
    })
    try {
      expect(signalled).toBe(true)
      expect(store.rebuild).toBeDefined()
      const files = await readdir(join(home, 'context', 'projects', projectId))
      expect(files.some(file => file.includes('.corrupt-'))).toBe(true)
      await store.insertLedgerEntry(entry('after-repair', { projectId }))
      expect(store.count('ledger_entries')).toBe(1)
    } finally {
      await store.close()
    }
  })

  it('folds Turkish/German diacritics and matches paths through trigram', async () => {
    const home = await tempHome()
    const store = await openContextStore({ dshHome: home, projectId: 'project-a' })
    try {
      await store.upsertSearchDocument({
        source: 'ledger', sourceId: 'l1', projectId: 'project-a', sessionId: 's1',
        text: 'Türkçe ğ ş ı İstanbul ölçüm Ärger straße',
      })
      await store.upsertSearchDocument({
        source: 'trace', sourceId: 't1', projectId: 'project-a', sessionId: 's1',
        text: 'src/packages/context-store/src/store.ts',
      })
      expect(store.search('istanbul')).toHaveLength(1)
      expect(store.search('İstanbul')).toHaveLength(1)
      expect(store.search('ğ')).toHaveLength(1)
      expect(store.search('g')).toHaveLength(1)
      expect(store.search('olcum')).toHaveLength(1)
      expect(store.search('arger')).toHaveLength(1)
      expect(store.search('packages/context', { mode: 'trigram' })).toHaveLength(1)
      expect(store.search('store.ts', { mode: 'trigram' })).toHaveLength(1)
      expect(store.search('context-store', { mode: 'trigram' })).toHaveLength(1)
    } finally {
      await store.close()
    }
  })
})

const fixture = (): SessionEvent[] => JSON.parse(
  readFileSync(new URL('./fixtures/recorder-events.json', import.meta.url), 'utf8'),
) as SessionEvent[]

function contextEvent(seq: number, type: string, data: unknown): SessionEvent {
  return { type, seq, time: 1_700_000_000_000 + seq, data } as unknown as SessionEvent
}

describe('context store rebuild', () => {
  it('rebuilds exactly the rows applied live', async () => {
    const home = await tempHome()
    const target: RecorderTarget = { projectId: 'project-a', sessionId: 'session-a' }
    const rows = deriveRecorderRows(fixture(), target)
    const events: SessionEvent[] = rows.map((row, index) => (
      contextEvent(index, 'context/ledger', { entry: recorderRowToEntry(row, target) })
    ))
    events.push(
      contextEvent(1000, 'context/compartment', {
        compartment: {
          id: 'c1', projectId: 'project-a', sessionId: 'session-a', seqFrom: 1, seqTo: 4,
          createdAt: '2026-01-01T00:00:00.000Z', epoch: 0, tier: 'deterministic',
          deterministic: true, title: 'First compartment', body: { bullets: ['one'] },
        },
      }),
      contextEvent(1001, 'context/keeper-block', {
        version: {
          id: 'k1', projectId: 'project-a', sessionId: 'session-a', version: 1,
          createdAt: '2026-01-01T00:00:00.000Z', body: 'Keeper body', source: 'keeper:test',
        },
      }),
      contextEvent(1002, 'context/board', {
        version: {
          id: 'b1', projectId: 'project-a', sessionId: 'session-a', version: 1,
          text: 'Board text', author: 'root', createdAt: '2026-01-01T00:00:00.000Z',
        },
      }),
      contextEvent(1003, 'user/message', { content: [{ type: 'text', text: 'ignored' }] }),
    )
    const live = await openContextStore({ dshHome: home, projectId: 'project-a' })
    let rebuilt: ContextStore | undefined
    try {
      for (const event of events) await live.applyContextEvent(event)
      const stats = await live.rebuildFromEvents(events)
      expect(stats.ledgerEntries).toBe(rows.length)
      expect(stats.compartments).toBe(1)
      expect(stats.keeperBlocks).toBe(1)
      expect(stats.boards).toBe(1)
      expect(stats.ignoredEvents).toBe(1)
      const fresh = await openContextStore({ dshHome: home, projectId: 'project-b' })
      rebuilt = fresh
      await fresh.rebuildFromEvents(events)
      for (const table of ['ledger_entries', 'compartments', 'keeper_block_versions', 'board_versions'] as const) {
        expect(fresh.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all())
          .toEqual(live.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all())
      }
      expect(fresh.db.prepare('SELECT COUNT(*) AS count FROM fts_unicode').get())
        .toEqual(live.db.prepare('SELECT COUNT(*) AS count FROM fts_unicode').get())
    } finally {
      await live.close()
      await rebuilt?.close()
    }
  })
})

describe('context store lifecycle', () => {
  it('moves a session from its pseudo-project and notifies the deletion hook', async () => {
    const home = await tempHome()
    const source = await openContextStore({ dshHome: home, projectId: 'session-session-a' })
    const targetStore = await openContextStore({ dshHome: home, projectId: 'workspace-1' })
    const events: string[] = []
    try {
      source.onDelete(event => events.push(event.kind))
      await source.insertLedgerEntry(entry('moved', { projectId: 'session-session-a' }))
      const moved = await migrateSessionProject(source, targetStore, 'session-a')
      expect(moved).toBe(1)
      expect(source.count('ledger_entries')).toBe(0)
      expect(targetStore.count('ledger_entries')).toBe(1)
      expect(events).toEqual(['session'])
    } finally {
      await source.close()
      await targetStore.close()
    }
  })

  it('prunes only raw-text search rows of the oldest sessions', async () => {
    const home = await tempHome()
    const store = await openContextStore({ dshHome: home, projectId: 'project-a' })
    try {
      await store.insertLedgerEntry(entry('keep'))
      await store.upsertSearchDocument({ source: 'trace', sourceId: 't1', projectId: 'project-a', sessionId: 's1', text: 'first trace' })
      await store.upsertSearchDocument({ source: 'user-message', sourceId: 'u2', projectId: 'project-a', sessionId: 's2', text: 'second message' })
      const result = await store.pruneToCap(0)
      expect(result.deletedSearchRows).toBe(4)
      expect([...result.prunedSessions].sort()).toEqual(['s1', 's2'])
      expect(store.count('ledger_entries')).toBe(1)
      expect(store.search('first', { source: 'trace' })).toHaveLength(0)
      expect(store.search('entry keep')).toHaveLength(1)
    } finally {
      await store.close()
    }
  })

  it('deletes a project folder and closes the handle', async () => {
    const home = await tempHome()
    const store = await openContextStore({ dshHome: home, projectId: 'project-delete' })
    await store.insertLedgerEntry(entry('gone', { projectId: 'project-delete' }))
    const deleted: string[] = []
    store.onDelete(event => deleted.push(event.kind))
    await store.deleteProject()
    expect(store.isClosed).toBe(true)
    expect(deleted).toEqual(['project'])
    await expect(readdir(join(home, 'context', 'projects', 'project-delete'))).rejects.toThrow()
  })
})

describe('context store maintenance', () => {
  it('checkpoints and truncates the WAL when idle', async () => {
    const home = await tempHome()
    const store = await openContextStore({ dshHome: home, projectId: 'project-wal' })
    try {
      for (let index = 0; index < 50; index += 1) {
        await store.insertLedgerEntry(entry(`wal-${index}`, { projectId: 'project-wal' }))
      }
      const wal = `${contextDatabasePath(home, 'project-wal')}-wal`
      const before = await stat(wal).catch(() => ({ size: 0 }))
      expect(before.size).toBeGreaterThan(0)
      expect(await store.checkpoint()).toBe(true)
      const after = await stat(wal).catch(() => ({ size: 0 }))
      expect(after.size).toBe(0)
    } finally {
      await store.close()
    }
  })

  it('pruneToCap keeps ledger, compartment, keeper and board rows', async () => {
    const home = await tempHome()
    const store = await openContextStore({ dshHome: home, projectId: 'project-protect' })
    try {
      await store.insertLedgerEntry(entry('keep-ledger', { projectId: 'project-protect', sessionId: 's-old' }))
      await store.insertCompartment({
        id: 'c1', projectId: 'project-protect', sessionId: 's-old', seqFrom: 0, seqTo: 1,
        createdAt: '2026-01-01T00:00:00.000Z', epoch: 0, tier: 'deterministic', deterministic: true,
        title: 't', body: { text: 'compartment body' },
      })
      await store.insertKeeperBlockVersion({
        id: 'k1', projectId: 'project-protect', sessionId: 's-old', version: 1,
        createdAt: '2026-01-01T00:00:00.000Z', body: 'keeper body', source: 'keeper:test',
      })
      await store.insertBoardVersion({
        id: 'b1', projectId: 'project-protect', sessionId: 's-old', version: 1,
        text: 'board text', author: 'root', createdAt: '2026-01-01T00:00:00.000Z',
      })
      await store.upsertSearchDocument({
        source: 'trace', sourceId: 't1', projectId: 'project-protect', sessionId: 's-old', text: 'searchable trace',
      })
      const result = await store.pruneToCap(0)
      expect(result.deletedSearchRows).toBeGreaterThan(0)
      expect(store.count('ledger_entries')).toBe(1)
      expect(store.count('compartments')).toBe(1)
      expect(store.count('keeper_block_versions')).toBe(1)
      expect(store.count('board_versions')).toBe(1)
    } finally {
      await store.close()
    }
  })
})
