/**
 * Enrolment document, HMAC binding, and owner-side store: the secret is kept
 * readable only until the first accepted claim, stored with mode 0600, and
 * removed after use or expiry. A retry by the same stick key succeeds; a
 * different key is refused.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeStickCard } from '../src/card.ts'
import {
  ENROL_FILE_NAME,
  ENROL_HMAC_DOMAIN,
  ENROL_TTL_MS,
  EnrolError,
  EnrolmentStore,
  computeEnrolHmac,
  decodeEnrolment,
  encodeEnrolment,
  enrolHmacInput,
  enrolRelayToken,
  hashEnrolSecret,
  newEnrolSecret,
  newEnrolmentId,
  parseEnrolment,
  relayHostOf,
  safeEqualBase64Url,
  verifyEnrolHmac,
  type AcceptedEnrolmentStick,
  type EnrolmentRecord,
  type StickEnrolment,
} from '../src/enrol.ts'
import { makeIdentity, stickCardOf } from './helpers.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-enrol-'))
  dirs.push(dir)
  return dir
}

function ownerCard() {
  const identity = makeIdentity('owner')
  return {
    version: 1 as const,
    deviceId: identity.deviceId,
    name: identity.name,
    x25519: identity.keys.x25519Public,
    ed25519: identity.keys.ed25519Public,
  }
}

function enrolment(overrides: Partial<StickEnrolment> = {}): StickEnrolment {
  return {
    version: 1,
    relayUrl: 'wss://relay.example',
    owner: ownerCard(),
    secret: newEnrolSecret(),
    expiresAt: 1_800_000_000_000,
    ...overrides,
  }
}

function acceptedFor(identity: ReturnType<typeof makeIdentity>, now = 1000): AcceptedEnrolmentStick {
  return {
    deviceId: identity.deviceId,
    name: identity.name,
    x25519: identity.keys.x25519Public,
    ed25519: identity.keys.ed25519Public,
    fingerprint: 'fingerprint',
    acceptedAt: now,
  }
}

describe('enrolment document', () => {
  it('round-trips and rejects unknown fields, bad secrets, and non-loopback ws', () => {
    const value = enrolment()
    const text = encodeEnrolment(value)
    expect(text.endsWith('\n')).toBe(true)
    expect(decodeEnrolment(text)).toEqual(value)
    expect(() => parseEnrolment({ ...value, extra: true })).toThrow(EnrolError)
    expect(() => parseEnrolment({ ...value, secret: 'short' })).toThrow(EnrolError)
    expect(() => parseEnrolment({ ...value, relayUrl: 'ws://relay.example' })).toThrow(EnrolError)
    expect(() => parseEnrolment({ ...value, relayUrl: 'http://relay.example' })).toThrow(EnrolError)
    expect(() => parseEnrolment({ ...value, relayUrl: 'ws://127.0.0.1:9000' })).not.toThrow()
    expect(() => decodeEnrolment('{')).toThrow(EnrolError)
    expect(() => decodeEnrolment('x'.repeat(9000))).toThrow(EnrolError)
  })

  it('hashes the secret exactly as the relay does and keeps the file name stable', () => {
    const secret = newEnrolSecret()
    expect(hashEnrolSecret(secret)).toBe(createHash('sha256').update(Buffer.from(enrolRelayToken(secret), 'base64url')).digest('base64url'))
    expect(enrolRelayToken(secret)).not.toBe(secret)
    expect(ENROL_FILE_NAME).toBe('enrol.json')
    expect(ENROL_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000)
  })
})

describe('enrolment HMAC', () => {
  it('binds protocol version, relay host, owner device id, and the full stick card', () => {
    const secret = newEnrolSecret()
    const owner = ownerCard()
    const stick = makeIdentity('stick')
    const card = stickCardOf(stick)
    const input = enrolHmacInput(relayHostOf('wss://relay.example:8443/path'), owner.deviceId, card)
    expect(input).toBe(`${ENROL_HMAC_DOMAIN}:relay.example:8443:${owner.deviceId}:${card}`)
    const hmac = computeEnrolHmac(secret, input)
    expect(verifyEnrolHmac(secret, input, hmac)).toBe(true)
    expect(verifyEnrolHmac(newEnrolSecret(), input, hmac)).toBe(false)
    expect(verifyEnrolHmac(secret, enrolHmacInput('other.example', owner.deviceId, card), hmac)).toBe(false)
    expect(verifyEnrolHmac(secret, enrolHmacInput('relay.example:8443', makeIdentity('other').deviceId, card), hmac)).toBe(false)
    const otherCard = encodeStickCard({
      version: 1,
      deviceId: stick.deviceId,
      name: stick.name,
      x25519: makeIdentity('x').keys.x25519Public,
      ed25519: stick.keys.ed25519Public,
    })
    expect(verifyEnrolHmac(secret, enrolHmacInput('relay.example:8443', owner.deviceId, otherCard), hmac)).toBe(false)
    expect(verifyEnrolHmac(secret, input, 'not-base64url')).toBe(false)
    expect(safeEqualBase64Url(hmac, hmac)).toBe(true)
    expect(safeEqualBase64Url(hmac, `${hmac}x`)).toBe(false)
  })
})

describe('owner enrolment store', () => {
  function record(secret = newEnrolSecret(), now = 1000): EnrolmentRecord {
    return {
      id: newEnrolmentId(),
      hash: hashEnrolSecret(secret),
      relayUrl: 'wss://relay.example',
      ownerDeviceId: makeIdentity('owner').deviceId,
      createdAt: now,
      expiresAt: now + ENROL_TTL_MS,
      secret,
    }
  }

  it('stores the secret with mode 0600 and removes it after the first accepted claim', async () => {
    const dir = scratch()
    const path = join(dir, 'enrolments.json')
    const store = new EnrolmentStore({ path, now: () => 1000 })
    const entry = record()
    await store.add(entry)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { enrolments: Array<{ secret?: string }> }
    expect(raw.enrolments[0]?.secret).toBe(entry.secret)
    const stick = makeIdentity('stick')
    const accepted = acceptedFor(stick)
    const next = await store.accept(entry.id, accepted, 2000)
    expect(next.secret).toBeUndefined()
    expect(next.accepted).toEqual(accepted)
    expect(next.usedAt).toBe(2000)
    const after = JSON.parse(readFileSync(path, 'utf8')) as { enrolments: Array<{ secret?: string; accepted?: unknown }> }
    expect(after.enrolments[0]?.secret).toBeUndefined()
    expect(after.enrolments[0]?.accepted).toEqual(accepted)
    // A retry by the same stick key succeeds without a secret.
    const retry = await store.accept(entry.id, accepted, 3000)
    expect(retry.accepted).toEqual(accepted)
    // A different key is refused.
    const other = makeIdentity('other')
    await expect(store.accept(entry.id, acceptedFor(other), 3000)).rejects.toMatchObject({ code: 'used' })
  })

  it('reloads from disk and removes expired records with their secrets', async () => {
    const dir = scratch()
    const path = join(dir, 'enrolments.json')
    const store = new EnrolmentStore({ path, now: () => 1000 })
    const live = record(newEnrolSecret(), 1000)
    const old = record(newEnrolSecret(), 1000)
    await store.add(live)
    await store.add({ ...old, expiresAt: 1500 })
    const reloaded = new EnrolmentStore({ path, now: () => 2000 })
    expect(reloaded.list()).toHaveLength(2)
    const removed = await reloaded.pruneExpired(2000)
    expect(removed.map(entry => entry.id)).toEqual([old.id])
    expect(reloaded.list().map(entry => entry.id)).toEqual([live.id])
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { enrolments: Array<{ secret?: string }> }
    expect(raw.enrolments).toHaveLength(1)
    expect(raw.enrolments[0]?.secret).toBe(live.secret)
  })

  it('rejects a stored secret that does not match its hash', () => {
    const dir = scratch()
    const path = join(dir, 'enrolments.json')
    const entry = record()
    writeFileSync(path, JSON.stringify({
      version: 1,
      enrolments: [{ ...entry, secret: newEnrolSecret() }],
    }))
    const store = new EnrolmentStore({ path })
    expect(() => store.list()).toThrow(EnrolError)
  })

  it('finds an accepted record by its stick card', async () => {
    const dir = scratch()
    const path = join(dir, 'enrolments.json')
    const store = new EnrolmentStore({ path })
    const entry = record()
    await store.add(entry)
    const stick = makeIdentity('stick')
    await store.accept(entry.id, acceptedFor(stick))
    const card = {
      version: 1 as const,
      deviceId: stick.deviceId,
      name: stick.name,
      x25519: stick.keys.x25519Public,
      ed25519: stick.keys.ed25519Public,
    }
    expect(store.findAcceptedByCard(card)?.id).toBe(entry.id)
    expect(store.findAcceptedByCard({ ...card, x25519: makeIdentity('x').keys.x25519Public })).toBeUndefined()
  })
})
