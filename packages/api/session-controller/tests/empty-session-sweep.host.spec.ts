import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { pruneEmptySessions, prunePrunedSessionBackups } from '../src/empty-session-sweep.ts'

const roots: string[] = []
function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-empty-sweep-'))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A stored snapshot the sweep sees through `sessionPersistence.list`. */
function snapshot(id: string, options: {
  createdAt: number
  events: readonly string[]
  sizeBytes?: number
  parentSession?: string
  location?: string
}): Record<string, unknown> {
  return {
    header: {
      id,
      version: 5,
      createdAt: options.createdAt,
      isSeeded: false,
      ...options.parentSession === undefined ? {} : { parentSession: options.parentSession },
    },
    revision: 0,
    events: options.events,
    eventCount: options.events.length,
    sizeBytes: options.sizeBytes ?? 300,
    ...options.location === undefined ? {} : { location: { kind: 'jsonl', path: options.location } },
  }
}

/** Minimal host context the sweep reads from. */
function contextWith(persistence: Record<string, unknown>, live: readonly string[] = []): Context {
  return {
    get(name: string) {
      if (name === 'sessionPersistence') return persistence
      if (name === 'sessions') return { get: (id: string) => live.includes(id) ? {} : undefined }
      return undefined
    },
  } as unknown as Context
}

describe('pruneEmptySessions', () => {
  it('prunes only old header-only sessions, backing the artifact up first', async () => {
    const root = scratch()
    const sessions = join(root, 'sessions', '--home--')
    const old = join(sessions, 'session-old', 'session.v5.jsonl.zstd')
    mkdirSync(join(sessions, 'session-old'), { recursive: true })
    writeFileSync(old, 'header')
    const deleted: string[] = []
    const snapshots = [
      // Header + permission seed only: prunable.
      snapshot('session-old', { createdAt: 1_000, events: ['permission/preset', 'sandbox/mode', 'approval/policy', 'session/end-seed'], location: old }),
      // A real conversation: kept.
      snapshot('session-used', { createdAt: 1_000, events: ['permission/preset', 'session/title'] }),
      // A parent with a child Session: kept.
      snapshot('session-parent', { createdAt: 1_000, events: ['permission/preset'] }),
      snapshot('session-child', { createdAt: 1_000, events: ['permission/preset'], parentSession: 'session-parent' }),
      // Live and young Sessions: kept.
      snapshot('session-live', { createdAt: 1_000, events: ['permission/preset'] }),
      snapshot('session-young', { createdAt: Date.now(), events: ['permission/preset'] }),
    ]
    const persistence = {
      async list() { return snapshots },
      async open(id: string) {
        const entry = snapshots.find(candidate => (candidate.header as { id: string }).id === id)!
        return {
          header: entry.header,
          inheritedEventCount: 0,
          async read() {
            return { events: (entry as { events?: string[] }).events?.map((type, index) => ({ type, seq: index, time: 1_000 + index, data: {} })) ?? [], eventState: 'complete' }
          },
          async close() {},
        }
      },
      async delete(id: string) { deleted.push(id) },
      repairNotice() { return undefined },
    }
    const report = await pruneEmptySessions(contextWith(persistence, ['session-live']), { minAgeMs: 60_000 })
    expect(deleted).toEqual(['session-old'])
    expect(report.pruned).toEqual(['session-old'])
    expect(report.kept).toBe(4)
    expect(report.backupDir).toContain('pruned-sessions')
  })
})

describe('pruned-session backup retention', () => {
  it('keeps the newest five backups and never removes one younger than 30 days', async () => {
    const root = scratch()
    const backups = join(root, 'backups', 'pruned-sessions')
    mkdirSync(backups, { recursive: true })
    const now = Date.now() / 1000
    const old = now - 60 * 24 * 60 * 60
    for (let index = 0; index < 7; index += 1) {
      const dir = join(backups, `2026-01-0${index + 1}T00-00-00-000Z`)
      mkdirSync(dir)
      utimesSync(dir, old + index, old + index)
    }
    for (let index = 0; index < 3; index += 1) {
      const dir = join(backups, `2026-02-0${index + 1}T00-00-00-000Z`)
      mkdirSync(dir)
      utimesSync(dir, now - 60, now - 60)
    }
    const removed = await prunePrunedSessionBackups(backups)
    expect(removed.sort()).toEqual([
      '2026-01-01T00-00-00-000Z', '2026-01-02T00-00-00-000Z', '2026-01-03T00-00-00-000Z',
      '2026-01-04T00-00-00-000Z', '2026-01-05T00-00-00-000Z',
    ])
    expect(readdirSync(backups).sort()).toEqual([
      '2026-01-06T00-00-00-000Z', '2026-01-07T00-00-00-000Z',
      '2026-02-01T00-00-00-000Z', '2026-02-02T00-00-00-000Z', '2026-02-03T00-00-00-000Z',
    ])
  })

  it('prunes old backups during a sweep and leaves kept session logs untouched', async () => {
    const root = scratch()
    const sessions = join(root, 'sessions', '--home--')
    const old = join(sessions, 'session-old', 'session.v5.jsonl.zstd')
    const kept = join(sessions, 'session-used', 'session.v5.jsonl.zstd')
    mkdirSync(join(sessions, 'session-old'), { recursive: true })
    mkdirSync(join(sessions, 'session-used'), { recursive: true })
    writeFileSync(old, 'header')
    writeFileSync(kept, 'real conversation')
    const backups = join(root, 'sessions', 'backups', 'pruned-sessions')
    mkdirSync(backups, { recursive: true })
    const now = Date.now() / 1000
    const ancient = now - 60 * 24 * 60 * 60
    for (let index = 0; index < 7; index += 1) {
      const dir = join(backups, `2026-01-0${index + 1}T00-00-00-000Z`)
      mkdirSync(dir)
      utimesSync(dir, ancient + index, ancient + index)
    }
    const snapshots = [
      snapshot('session-old', { createdAt: 1_000, events: ['permission/preset'], location: old }),
      snapshot('session-used', { createdAt: 1_000, events: ['permission/preset', 'session/title'], location: kept }),
    ]
    const persistence = {
      async list() { return snapshots },
      async open(id: string) {
        const entry = snapshots.find(candidate => (candidate.header as { id: string }).id === id)!
        return {
          header: entry.header,
          inheritedEventCount: 0,
          async read() {
            return { events: (entry as { events?: string[] }).events?.map((type, index) => ({ type, seq: index, time: 1_000 + index, data: {} })) ?? [], eventState: 'complete' }
          },
          async close() {},
        }
      },
      async delete() {},
      repairNotice() { return undefined },
    }
    const report = await pruneEmptySessions(contextWith(persistence), { minAgeMs: 60_000 })
    expect(report.pruned).toEqual(['session-old'])
    const remaining = readdirSync(backups)
    // The new backup plus the newest four old ones remain; the oldest three are pruned.
    expect(remaining).toHaveLength(5)
    expect(remaining).not.toContain('2026-01-01T00-00-00-000Z')
    expect(remaining).not.toContain('2026-01-02T00-00-00-000Z')
    expect(remaining).not.toContain('2026-01-03T00-00-00-000Z')
    // The kept session log is untouched.
    expect(readFileSync(kept, 'utf8')).toBe('real conversation')
  })
})
