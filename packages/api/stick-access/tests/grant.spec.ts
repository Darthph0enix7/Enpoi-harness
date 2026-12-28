import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { generateDeviceKeys } from '@deepseek-ai/dsh-api-peer'
import {
  GrantError,
  GrantStore,
  canonicalGrant,
  grantExpired,
  newGrantId,
  parseSignedGrant,
  signGrant,
  verifyGrant,
  type GrantFields,
} from '../src/grant.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-grant-'))
  roots.push(root)
  return root
}

function fields(overrides: Partial<GrantFields> = {}): GrantFields {
  return {
    version: 1,
    grantId: newGrantId(),
    stickId: '00000000-0000-4000-8000-0000000000aa',
    machineId: 'machine-hash',
    ownerDeviceId: '00000000-0000-4000-8000-0000000000bb',
    scope: 'access',
    devices: ['00000000-0000-4000-8000-0000000000bb'],
    models: [],
    issuedAt: 1_000,
    expiresAt: null,
    ...overrides,
  }
}

describe('signed grants', () => {
  it('signs and verifies every field', () => {
    const owner = generateDeviceKeys()
    const grant = signGrant(fields(), owner)
    expect(verifyGrant(grant, owner.ed25519Public, {
      stickId: grant.stickId,
      machineId: grant.machineId,
      ownerDeviceId: grant.ownerDeviceId,
    }, 2_000)).toEqual(grant)
  })

  it('rejects a changed field, another key, another stick, machine, or owner, and expiry', () => {
    const owner = generateDeviceKeys()
    const other = generateDeviceKeys()
    const grant = signGrant(fields(), owner)
    const expected = { stickId: grant.stickId, machineId: grant.machineId, ownerDeviceId: grant.ownerDeviceId }
    for (const changed of [
      { ...grant, grantId: newGrantId() },
      { ...grant, stickId: '00000000-0000-4000-8000-0000000000cc' },
      { ...grant, machineId: 'other-machine' },
      { ...grant, ownerDeviceId: '00000000-0000-4000-8000-0000000000cc' },
      { ...grant, scope: 'access' as const, devices: ['00000000-0000-4000-8000-0000000000cc'] },
      { ...grant, models: ['model-a'] },
      { ...grant, issuedAt: 1_001 },
      { ...grant, expiresAt: 9_999 },
    ]) {
      expect(() => verifyGrant(changed, owner.ed25519Public, expected, 2_000)).toThrow(GrantError)
    }
    expect(() => verifyGrant(grant, other.ed25519Public, expected, 2_000)).toThrow(/signature/u)
    expect(() => verifyGrant(grant, owner.ed25519Public, { ...expected, stickId: '00000000-0000-4000-8000-0000000000cc' }, 2_000)).toThrow(/another stick/u)
    expect(() => verifyGrant(grant, owner.ed25519Public, { ...expected, machineId: 'other' }, 2_000)).toThrow(/another machine/u)
    expect(() => verifyGrant(grant, owner.ed25519Public, { ...expected, ownerDeviceId: '00000000-0000-4000-8000-0000000000cc' }, 2_000)).toThrow(/another owner/u)
    const expiring = signGrant(fields({ expiresAt: 1_500 }), owner)
    expect(grantExpired(expiring, 1_500)).toBe(true)
    expect(() => verifyGrant(expiring, owner.ed25519Public, expected, 1_500)).toThrow(/expired/u)
  })

  it('canonical encoding covers every field and is order-independent for lists', () => {
    const base = fields()
    const canonical = canonicalGrant(base)
    expect(canonical.startsWith('enpoi-stick-grant:v1:')).toBe(true)
    expect(canonicalGrant({ ...base, devices: [...base.devices].reverse() })).toBe(canonical)
    for (const changed of [
      { ...base, version: 1 as const, grantId: newGrantId() },
      { ...base, stickId: '00000000-0000-4000-8000-0000000000cc' },
      { ...base, machineId: null },
      { ...base, ownerDeviceId: '00000000-0000-4000-8000-0000000000cc' },
      { ...base, devices: ['00000000-0000-4000-8000-0000000000cc'] },
      { ...base, models: ['m'] },
      { ...base, issuedAt: 2 },
      { ...base, expiresAt: 3 },
    ]) {
      expect(canonicalGrant(changed)).not.toBe(canonical)
    }
  })

  it('refuses unknown fields and malformed grants', () => {
    const owner = generateDeviceKeys()
    const grant = signGrant(fields(), owner)
    expect(() => parseSignedGrant({ ...grant, extra: 1 })).toThrow(/unknown field/u)
    expect(() => parseSignedGrant({ ...grant, signature: 'short' })).toThrow(/signature/u)
    expect(() => parseSignedGrant({ ...grant, scope: 'models' })).toThrow(/scope/u)
    expect(() => parseSignedGrant({ ...grant, devices: [] })).toThrow(/devices/u)
  })
})

describe('grant store', () => {
  it('persists atomically with mode 0600 and survives a restart', async () => {
    const root = scratch()
    const owner = { deviceId: '00000000-0000-4000-8000-0000000000bb', keys: generateDeviceKeys() }
    const path = join(root, 'grants.json')
    const store = new GrantStore({ path, owner })
    const grant = signGrant(fields({ ownerDeviceId: owner.deviceId }), owner.keys)
    await store.add(grant)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ version: 1, grants: [grant] })
    const restarted = new GrantStore({ path, owner })
    expect(restarted.list()).toEqual([grant])
    expect(restarted.find(grant.stickId, grant.machineId)).toEqual(grant)
  })

  it('keeps what the PC reported beside the grant, and a damaged entry costs only the name', async () => {
    const root = scratch()
    const owner = { deviceId: '00000000-0000-4000-8000-0000000000bb', keys: generateDeviceKeys() }
    const path = join(root, 'grants.json')
    const store = new GrantStore({ path, owner })
    const pc = { pcName: 'office-pc', system: 'windows 11', user: 'sam' }
    const grant = signGrant(fields({ ownerDeviceId: owner.deviceId }), owner.keys)
    await store.addInMemory(grant, pc)
    expect(new GrantStore({ path, owner }).pcOf(grant.grantId)).toEqual(pc)

    const stored = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    writeFileSync(path, JSON.stringify({ ...stored, pcs: { [grant.grantId]: { pcName: 7 } } }))
    const damaged = new GrantStore({ path, owner })
    expect(damaged.list()).toEqual([grant])
    expect(damaged.pcOf(grant.grantId)).toBeUndefined()

    writeFileSync(path, JSON.stringify({ version: 1, grants: [grant] }))
    expect(new GrantStore({ path, owner }).list()).toEqual([grant])

    await store.remove(grant.grantId)
    expect(store.pcOf(grant.grantId)).toBeUndefined()
    expect(readFileSync(path, 'utf8')).not.toContain('office-pc')
  })

  it('keeps a grant without a machine id in memory only', async () => {
    const root = scratch()
    const owner = { deviceId: '00000000-0000-4000-8000-0000000000bb', keys: generateDeviceKeys() }
    const path = join(root, 'grants.json')
    const store = new GrantStore({ path, owner })
    const grant = signGrant(fields({ ownerDeviceId: owner.deviceId, machineId: null }), owner.keys)
    await store.add(grant)
    expect(store.list()).toEqual([grant])
    expect(() => readFileSync(path, 'utf8')).toThrow()
    const restarted = new GrantStore({ path, owner })
    expect(restarted.list()).toEqual([])
  })

  it('removes one grant, all grants for a stick, and expired grants', async () => {
    const root = scratch()
    const owner = { deviceId: '00000000-0000-4000-8000-0000000000bb', keys: generateDeviceKeys() }
    const store = new GrantStore({ path: join(root, 'grants.json'), owner })
    const first = signGrant(fields({ ownerDeviceId: owner.deviceId }), owner.keys)
    const second = signGrant(fields({ ownerDeviceId: owner.deviceId, machineId: 'machine-2' }), owner.keys)
    const expired = signGrant(fields({ ownerDeviceId: owner.deviceId, machineId: 'machine-3', expiresAt: 1_500 }), owner.keys)
    await store.add(first)
    await store.add(second)
    await store.add(expired)
    expect(await store.remove(first.grantId)).toEqual(first)
    expect(store.list()).toHaveLength(2)
    expect(await store.removeExpired(2_000)).toEqual([expired])
    expect(store.list()).toEqual([second])
    expect(await store.removeForStick(second.stickId)).toEqual([second])
    expect(store.list()).toEqual([])
  })

  it('keeps a failed load failed and never overwrites the damaged file', async () => {
    const root = scratch()
    const owner = { deviceId: '00000000-0000-4000-8000-0000000000bb', keys: generateDeviceKeys() }
    const path = join(root, 'grants.json')
    writeFileSync(path, '{broken')
    const store = new GrantStore({ path, owner })
    expect(() => { store.load() }).toThrow()
    const grant = signGrant(fields({ ownerDeviceId: owner.deviceId }), owner.keys)
    await expect(store.add(grant)).rejects.toThrow()
    expect(readFileSync(path, 'utf8')).toBe('{broken')
  })

  it('fails loud on a tampered stored grant', async () => {
    const root = scratch()
    const owner = { deviceId: '00000000-0000-4000-8000-0000000000bb', keys: generateDeviceKeys() }
    const path = join(root, 'grants.json')
    const store = new GrantStore({ path, owner })
    const grant = signGrant(fields({ ownerDeviceId: owner.deviceId }), owner.keys)
    await store.add(grant)
    writeFileSync(path, JSON.stringify({ version: 1, grants: [{ ...grant, machineId: 'tampered' }] }))
    expect(() => { new GrantStore({ path, owner }).load() }).toThrow(/signature/u)
  })
})
