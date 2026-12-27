import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ModelPermissionStore, ModelUsageStore } from '../src/permissions.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempPath(name = 'model-permissions.json'): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-llm-shared-perm-'))
  dirs.push(dir)
  return join(dir, name)
}

const BASE = {
  grantId: 'grant-1',
  stickId: 'stick-1',
  machineId: 'machine-1',
  provider: 'scripted',
  model: 'model-a',
}

describe('model permission store', () => {
  it('stores, updates, lists, and removes permissions with mode 0600', async () => {
    const path = tempPath()
    const store = new ModelPermissionStore({ path, now: () => 1000 })
    expect(store.list()).toEqual([])
    const first = await store.set({ ...BASE, dailyTokenLimit: 500 })
    expect(first.id).toBeTruthy()
    expect(first.grantId).toBe('grant-1')
    expect(first.createdAt).toBe(1000)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const updated = await store.set({ ...BASE, dailyTokenLimit: 1000 })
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
    await expect(store.set(BASE)).rejects.toThrow()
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

  it('does not activate a permission when its write fails', async () => {
    const path = tempPath()
    let fail = true
    const store = new ModelPermissionStore({
      path,
      write: async (target, content) => {
        if (fail) throw new Error('disk full')
        writeFileSync(target, content, { mode: 0o600 })
      },
    })
    await expect(store.set(BASE)).rejects.toThrow('disk full')
    expect(store.list()).toEqual([])
    fail = false
    const saved = await store.set(BASE)
    expect(store.list()).toEqual([saved])
  })

  it('keeps concurrent set and remove correct when one write fails', async () => {
    const path = tempPath()
    let calls = 0
    const store = new ModelPermissionStore({
      path,
      write: async (target, content) => {
        calls += 1
        if (calls === 1) throw new Error('first write failed')
        writeFileSync(target, content, { mode: 0o600 })
      },
    })
    const results = await Promise.allSettled([
      store.set({ ...BASE, model: 'model-a' }),
      store.set({ ...BASE, model: 'model-b' }),
    ])
    expect(results[0]?.status).toBe('rejected')
    expect(results[1]?.status).toBe('fulfilled')
    expect(store.list().map(permission => permission.model)).toEqual(['model-b'])
  })

  it('refuses a second provider for the same grant and model id', async () => {
    const path = tempPath()
    const store = new ModelPermissionStore({ path })
    await store.set(BASE)
    await expect(store.set({ ...BASE, provider: 'other' })).rejects.toThrow(/already permitted/)
    expect(store.list()).toHaveLength(1)
  })

  it('refuses a file with two providers for the same grant and model id', () => {
    const path = tempPath()
    writeFileSync(path, JSON.stringify({
      version: 1,
      permissions: [
        { id: 'p1', ...BASE, createdAt: 1 },
        { id: 'p2', ...BASE, provider: 'other', createdAt: 2 },
      ],
    }), { mode: 0o600 })
    const store = new ModelPermissionStore({ path })
    expect(() => store.list()).toThrow(/two permissions/)
  })
})

describe('model usage store', () => {
  it('persists daily counts across instances and removes them', async () => {
    const path = tempPath('model-usage.json')
    const first = new ModelUsageStore({ path })
    expect(first.get('p1', '2026-12-27')).toBe(0)
    expect(await first.add('p1', '2026-12-27', 60)).toBe(60)
    expect(await first.add('p1', '2026-12-27', 40)).toBe(100)
    expect(first.get('p1', '2026-12-27')).toBe(100)
    expect(first.get('p1', '2026-12-28')).toBe(0)
    const second = new ModelUsageStore({ path })
    expect(second.get('p1', '2026-12-27')).toBe(100)
    await second.remove('p1')
    expect(second.get('p1', '2026-12-27')).toBe(0)
  })

  it('fails closed on a damaged usage file and never overwrites it', async () => {
    const path = tempPath('model-usage.json')
    const damaged = '{"version":1,"usage":[{"permissionId":"p1","day":"bad","tokens":1}]}\n'
    writeFileSync(path, damaged, { mode: 0o600 })
    const store = new ModelUsageStore({ path })
    expect(() => store.get('p1', '2026-12-27')).toThrow()
    await expect(store.add('p1', '2026-12-27', 10)).rejects.toThrow()
    await expect(store.remove('p1')).rejects.toThrow()
    expect(readFileSync(path, 'utf8')).toBe(damaged)
  })

  it('does not change memory when a usage write fails', async () => {
    const path = tempPath('model-usage.json')
    let fail = true
    const store = new ModelUsageStore({
      path,
      write: async (target, content) => {
        if (fail) throw new Error('disk full')
        writeFileSync(target, content, { mode: 0o600 })
      },
    })
    await expect(store.add('p1', '2026-12-27', 10)).rejects.toThrow('disk full')
    expect(store.get('p1', '2026-12-27')).toBe(0)
    fail = false
    expect(await store.add('p1', '2026-12-27', 10)).toBe(10)
  })
})
