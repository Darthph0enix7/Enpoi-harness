import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { keeperOrphanMigration, migrateKeeperOrphan } from '../src/index.ts'

let home: string
let previousHome: string | undefined
beforeEach(() => {
  previousHome = process.env.DSH_HOME
  home = mkdtempSync(join(tmpdir(), 'dsh-keeper-orphan-'))
  process.env.DSH_HOME = home
})
afterEach(() => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

describe('personas.keeper orphan migration', () => {
  it('copies a persona chain into the canonical leaf when it is unset, then clears the orphan', () => {
    const ops = keeperOrphanMigration({
      personas: { keeper: { chain: 'free', provider: 'kilo', model: 'x:free' } },
      parameters: { context: {} },
    })
    expect(ops).toEqual([
      { op: 'set', path: ['parameters', 'context', 'keeper', 'chain'], value: 'free' },
      { op: 'set', path: ['personas', 'keeper'], value: null },
    ])
  })

  it('derives provider/model when the persona carries no chain', () => {
    const ops = keeperOrphanMigration({
      personas: { keeper: { provider: 'openai', model: 'gpt-5.2' } },
    })
    expect(ops).toEqual([
      { op: 'set', path: ['parameters', 'context', 'keeper', 'chain'], value: 'openai/gpt-5.2' },
      { op: 'set', path: ['personas', 'keeper'], value: null },
    ])
  })

  it('keeps an already-set canonical chain and only removes the orphan', () => {
    const ops = keeperOrphanMigration({
      personas: { keeper: { chain: 'free' } },
      parameters: { context: { keeper: { chain: 'openai/gpt-5.2' } } },
    })
    expect(ops).toEqual([{ op: 'set', path: ['personas', 'keeper'], value: null }])
  })

  it('removes an empty orphan but skips installs without one', () => {
    expect(keeperOrphanMigration({ personas: { keeper: {} } })).toEqual([
      { op: 'set', path: ['personas', 'keeper'], value: null },
    ])
    expect(keeperOrphanMigration({ personas: {} })).toEqual([])
    expect(keeperOrphanMigration(undefined)).toEqual([])
  })

  it('applies the plan through the live settings mutate path, idempotently', async () => {
    const mutate = async (): Promise<void> => {}
    const document = {
      personas: { keeper: { chain: 'free' } },
      parameters: { context: {} },
    }
    const calls: unknown[] = []
    const ctx = {
      get: (name: string) => name === 'settings'
        ? {
          describe: () => [{ ns: 'enpoi-orchestration', value: document }],
          mutate: (ns: string, ops: unknown) => { calls.push([ns, ops]); return mutate() },
        }
        : undefined,
    }
    await migrateKeeperOrphan(ctx as never)
    expect(calls).toEqual([[
      'enpoi-orchestration',
      [
        { op: 'set', path: ['parameters', 'context', 'keeper', 'chain'], value: 'free' },
        { op: 'set', path: ['personas', 'keeper'], value: null },
      ],
    ]])
    // A second boot sees the orphan gone and writes nothing.
    document.personas = {} as never
    calls.length = 0
    await migrateKeeperOrphan(ctx as never)
    expect(calls).toEqual([])
  })
})
