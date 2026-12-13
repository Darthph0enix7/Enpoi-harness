/** Boot migration: legacy sync state becomes the W70 settings leaf-merge shape. */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { SyncStateStore } from '../src/connections/sync/state.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it('backs up and upgrades a legacy settings item without peerHash', () => {
  const root = mkdtempSync(join(tmpdir(), 'sync-migrate-'))
  roots.push(root)
  const file = join(root, 'sync-state.json')
  writeFileSync(file, `${JSON.stringify({
    version: 1,
    deviceId: 'self',
    counter: 4,
    revision: 1,
    pins: {},
    pairs: {
      peer: {
        modes: {}, items: {
          'settings:parameters': { hash: 'abc123', vector: { self: 2, peer: 3 }, updatedAt: 1 },
          'providers:default': { hash: 'def456', vector: { self: 1 }, updatedAt: 1 },
        },
      },
    },
    log: [],
  })}\n`)
  const store = new SyncStateStore(root, () => 'self')
  expect(store.migrateLegacy()).toBe(true)
  const migrated = JSON.parse(readFileSync(file, 'utf8')) as {
    version: number
    pairs: { peer: { items: Record<string, { peerHash?: string; baseHash?: string }> } }
  }
  expect(migrated.version).toBe(2)
  expect(migrated.pairs.peer.items['settings:parameters']?.peerHash).toBe('abc123')
  expect(migrated.pairs.peer.items['providers:default']?.peerHash).toBeUndefined()
  const backups = readdirSync(join(root, 'backups'))
  expect(backups).toHaveLength(1)
  expect(backups[0]).toMatch(/^sync-state\.pre-w70-/u)
  // Idempotent: a second boot does not rewrite or add a backup.
  expect(store.migrateLegacy()).toBe(false)
  expect(readdirSync(join(root, 'backups'))).toHaveLength(1)
})

it('leaves a current document and a malformed document untouched', () => {
  const root = mkdtempSync(join(tmpdir(), 'sync-migrate-'))
  roots.push(root)
  const file = join(root, 'sync-state.json')
  writeFileSync(file, `${JSON.stringify({ version: 2, deviceId: 'self', counter: 0, revision: 0, pins: {}, pairs: {}, log: [] })}\n`)
  const store = new SyncStateStore(root, () => 'self')
  expect(store.migrateLegacy()).toBe(false)
  writeFileSync(file, '{not json')
  expect(store.migrateLegacy()).toBe(false)
  expect(readFileSync(file, 'utf8')).toBe('{not json')
})
