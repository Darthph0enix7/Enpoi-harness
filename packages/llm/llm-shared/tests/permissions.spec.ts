import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ModelPermissionStore } from '../src/permissions.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-llm-shared-perm-'))
  dirs.push(dir)
  return join(dir, 'model-permissions.json')
}

describe('model permission store', () => {
  it('stores, updates, lists, and removes permissions with mode 0600', async () => {
    const path = tempPath()
    const store = new ModelPermissionStore({ path, now: () => 1000 })
    expect(store.list()).toEqual([])
    const first = await store.set({
      stickId: 'stick-1',
      machineId: 'machine-1',
      provider: 'scripted',
      model: 'model-a',
      dailyTokenLimit: 500,
    })
    expect(first.id).toBeTruthy()
    expect(first.createdAt).toBe(1000)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const updated = await store.set({
      stickId: 'stick-1',
      machineId: 'machine-1',
      provider: 'scripted',
      model: 'model-a',
      dailyTokenLimit: 1000,
    })
    expect(updated.id).toBe(first.id)
    expect(updated.dailyTokenLimit).toBe(1000)
    expect(store.list()).toHaveLength(1)
    expect(await store.remove(first.id)).toBe(true)
    expect(store.list()).toEqual([])
    expect(await store.remove(first.id)).toBe(false)
  })

  it('fails closed on a damaged file and never overwrites it', async () => {
    const path = tempPath()
    const damaged = '{"version":1,"permissions":[{"id":"x","unknown":true}]}\n'
    writeFileSync(path, damaged, { mode: 0o600 })
    const store = new ModelPermissionStore({ path })
    expect(() => store.list()).toThrow()
    await expect(store.set({
      stickId: 'stick-1',
      machineId: 'machine-1',
      provider: 'scripted',
      model: 'model-a',
    })).rejects.toThrow()
    await expect(store.remove('x')).rejects.toThrow()
    expect(readFileSync(path, 'utf8')).toBe(damaged)
  })

  it('fails closed on invalid JSON and on a wrong document shape', async () => {
    for (const damaged of ['not json', '{"version":2,"permissions":[]}', '{"version":1,"permissions":{},"extra":1}']) {
      const path = tempPath()
      writeFileSync(path, damaged, { mode: 0o600 })
      const store = new ModelPermissionStore({ path })
      expect(() => store.list()).toThrow()
      expect(readFileSync(path, 'utf8')).toBe(damaged)
    }
  })
})
