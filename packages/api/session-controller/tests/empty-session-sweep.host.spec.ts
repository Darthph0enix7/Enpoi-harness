import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { pruneEmptySessions } from '../src/empty-session-sweep.ts'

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
