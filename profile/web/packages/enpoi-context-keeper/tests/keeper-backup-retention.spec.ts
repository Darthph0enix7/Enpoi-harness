import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let home: string
let previousHome: string | undefined
beforeEach(() => {
  previousHome = process.env.DSH_HOME
  home = mkdtempSync(join(tmpdir(), 'dsh-keeper-backup-'))
  process.env.DSH_HOME = home
})
afterEach(() => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

describe('upgrade-migration backup retention', () => {
  it('keeps the newest five backups and leaves protected data untouched', async () => {
    const profile = join(home, 'profiles', 'web')
    mkdirSync(profile, { recursive: true })
    const patch = join(profile, 'cordis.patch.yml')
    writeFileSync(patch, 'live patch\n')
    const protectedFile = join(home, 'memory.db')
    writeFileSync(protectedFile, 'protected memory')

    const backups = join(home, 'backups', 'upgrade-migrations')
    mkdirSync(backups, { recursive: true })
    const old = Date.now() / 1000 - 60 * 24 * 60 * 60
    for (let index = 0; index < 7; index += 1) {
      const dir = join(backups, `2026-01-0${index + 1}T00-00-00-000Z`)
      mkdirSync(dir)
      writeFileSync(join(dir, 'cordis.patch.yml'), `old ${index}\n`)
      utimesSync(dir, old + index, old + index)
    }

    vi.resetModules()
    const { migrateKeeperOrphan } = await import('../src/index.ts')
    const document = { personas: { keeper: { chain: 'free' } }, parameters: { context: {} } }
    const ctx = {
      get: (name: string) => name === 'settings'
        ? {
          describe: () => [{ ns: 'enpoi-orchestration', value: document }],
          mutate: async () => undefined,
        }
        : undefined,
    }
    await migrateKeeperOrphan(ctx as never)

    const remaining = readdirSync(backups).sort()
    expect(remaining).toHaveLength(5)
    // The two oldest pre-existing backups were pruned; the new backup is kept.
    expect(remaining).not.toContain('2026-01-01T00-00-00-000Z')
    expect(remaining).not.toContain('2026-01-02T00-00-00-000Z')
    expect(remaining).toContain('2026-01-07T00-00-00-000Z')
    // Protected data survives.
    expect(readFileSync(patch, 'utf8')).toBe('live patch\n')
    expect(readFileSync(protectedFile, 'utf8')).toBe('protected memory')
  })
})
