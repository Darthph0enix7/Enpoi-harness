/**
 * Signed access grants and their owner-side store.
 *
 * A grant binds one stick and one machine id to an owner device, a scope, the
 * verified devices the stick may accept, and an optional expiry. The owner
 * signs a canonical, domain-separated encoding that covers every field. The
 * store persists grants atomically with mode 0600; grants without a machine id
 * stay in memory so a PC that cannot report one is asked every time.
 *
 * @module @deepseek-ai/dsh-api-stick-access/grant
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { isBase64Url, isDeviceId } from '@deepseek-ai/dsh-api-relay/protocol'
import { signWithIdentity, verifyWithIdentity, type DeviceKeys } from '@deepseek-ai/dsh-api-peer'

/** Domain prefix of the canonical grant encoding. */
export const GRANT_DOMAIN = 'enpoi-stick-grant:v1:'

/** Maximum number of devices or models named in one grant. */
export const MAX_GRANT_LIST = 64

/** Maximum length of a grant id or machine id. */
export const MAX_GRANT_ID_LENGTH = 128

/** Scope of an access grant; model sharing is reserved for a later grant. */
export type GrantScope = 'access'

/** Fields covered by the owner signature. */
export interface GrantFields {
  readonly version: 1
  readonly grantId: string
  readonly stickId: string
  readonly machineId: string | null
  readonly ownerDeviceId: string
  readonly scope: GrantScope
  readonly devices: readonly string[]
  readonly models: readonly string[]
  readonly issuedAt: number
  readonly expiresAt: number | null
}

/** A grant with its owner signature. */
export interface SignedGrant extends GrantFields {
  readonly signature: string
}

/** Structured grant failure. */
export class GrantError extends Error {
  /** Stable machine-readable failure code. */
  readonly code: 'malformed' | 'unknown-field' | 'missing-field' | 'invalid-value' | 'bad-signature' | 'expired'

  /**
   * @param code - stable failure code.
   * @param message - human-readable detail.
   */
  constructor(code: GrantError['code'], message: string) {
    super(message)
    this.name = 'GrantError'
    this.code = code
  }
}

function fail(code: GrantError['code'], message: string): never {
  throw new GrantError(code, message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], label: string): void {
  const allowed = new Set(required)
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail('unknown-field', `${label} has unknown field ${key}`)
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) fail('missing-field', `${label} is missing field ${key}`)
  }
}

function idField(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_GRANT_ID_LENGTH) {
    fail('invalid-value', `${label} is out of range`)
  }
  if (!/^[A-Za-z0-9._-]+$/u.test(value)) fail('invalid-value', `${label} has forbidden characters`)
  return value
}

function deviceIdField(value: unknown, label: string): string {
  if (!isDeviceId(value)) fail('invalid-value', `${label} is not a device id`)
  return value
}

function stringListField(value: unknown, label: string, min: number): readonly string[] {
  if (!Array.isArray(value) || value.length < min || value.length > MAX_GRANT_LIST) {
    fail('invalid-value', `${label} is out of range`)
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length < 1 || item.length > MAX_GRANT_ID_LENGTH) {
      fail('invalid-value', `${label} contains an invalid entry`)
    }
    if (/[\u0000-\u001f\u007f]/u.test(item)) fail('invalid-value', `${label} contains control characters`)
    out.push(item)
  }
  return out
}

function timeField(value: unknown, label: string, nullable: boolean): number | null {
  if (value === null && nullable) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail('invalid-value', `${label} is out of range`)
  }
  return value
}

/**
 * Canonical, domain-separated text signed by the owner.
 * @param grant - grant fields without the signature.
 * @returns the exact text covered by the Ed25519 signature.
 */
export function canonicalGrant(grant: GrantFields): string {
  const devices = [...grant.devices].sort()
  const models = [...grant.models].sort()
  return `${GRANT_DOMAIN}${JSON.stringify([
    grant.version,
    grant.grantId,
    grant.stickId,
    grant.machineId,
    grant.ownerDeviceId,
    grant.scope,
    devices,
    models,
    grant.issuedAt,
    grant.expiresAt,
  ])}`
}

/**
 * Validate grant fields without checking the signature.
 * @param value - candidate grant fields.
 * @returns the validated fields.
 */
export function parseGrantFields(value: unknown): GrantFields {
  if (!isRecord(value)) fail('malformed', 'grant must be an object')
  exactKeys(value, [
    'version', 'grantId', 'stickId', 'machineId', 'ownerDeviceId',
    'scope', 'devices', 'models', 'issuedAt', 'expiresAt',
  ], 'grant')
  if (value.version !== 1) fail('invalid-value', 'grant.version must be 1')
  if (value.scope !== 'access') fail('invalid-value', 'grant.scope must be access')
  const machineId = value.machineId === null ? null : idField(value.machineId, 'grant.machineId')
  return {
    version: 1,
    grantId: idField(value.grantId, 'grant.grantId'),
    stickId: deviceIdField(value.stickId, 'grant.stickId'),
    machineId,
    ownerDeviceId: deviceIdField(value.ownerDeviceId, 'grant.ownerDeviceId'),
    scope: 'access',
    devices: stringListField(value.devices, 'grant.devices', 1),
    models: stringListField(value.models, 'grant.models', 0),
    issuedAt: timeField(value.issuedAt, 'grant.issuedAt', false) as number,
    expiresAt: timeField(value.expiresAt, 'grant.expiresAt', true),
  }
}

/**
 * Parse and validate a signed grant.
 * @param value - candidate signed grant.
 * @returns the validated signed grant.
 */
export function parseSignedGrant(value: unknown): SignedGrant {
  if (!isRecord(value)) fail('malformed', 'signed grant must be an object')
  const { signature, ...fields } = value
  if (!isBase64Url(signature, 64)) fail('invalid-value', 'grant.signature must be a 64-byte base64url signature')
  return { ...parseGrantFields(fields), signature }
}

/**
 * Sign grant fields with the owner Ed25519 key.
 * @param fields - grant fields.
 * @param ownerKeys - owner device keys.
 * @returns the signed grant.
 */
export function signGrant(fields: GrantFields, ownerKeys: DeviceKeys): SignedGrant {
  const parsed = parseGrantFields(fields)
  return { ...parsed, signature: signWithIdentity(ownerKeys, canonicalGrant(parsed)) }
}

/**
 * Verify a grant's signature and binding.
 * @param grant - signed grant.
 * @param ownerEd25519Public - known owner Ed25519 public key.
 * @param expected - expected stick, machine, and owner ids.
 * @param now - current time in epoch milliseconds.
 * @returns the validated grant.
 * @throws GrantError when the signature, binding, or expiry fails.
 */
export function verifyGrant(
  grant: SignedGrant,
  ownerEd25519Public: string,
  expected: { readonly stickId: string; readonly machineId: string | null; readonly ownerDeviceId: string },
  now: number,
): SignedGrant {
  const parsed = parseSignedGrant(grant)
  if (!verifyWithIdentity(ownerEd25519Public, canonicalGrant(parsed), parsed.signature)) {
    fail('bad-signature', 'grant signature does not verify')
  }
  if (parsed.stickId !== expected.stickId) fail('invalid-value', 'grant is for another stick')
  if (parsed.machineId !== expected.machineId) fail('invalid-value', 'grant is for another machine')
  if (parsed.ownerDeviceId !== expected.ownerDeviceId) fail('invalid-value', 'grant is from another owner')
  if (parsed.expiresAt !== null && parsed.expiresAt <= now) fail('expired', 'grant has expired')
  return parsed
}

/**
 * Whether a grant has expired at the given time.
 * @param grant - signed grant.
 * @param now - current time in epoch milliseconds.
 * @returns true when the grant carries an expiry at or before now.
 */
export function grantExpired(grant: Pick<GrantFields, 'expiresAt'>, now: number): boolean {
  return grant.expiresAt !== null && grant.expiresAt <= now
}

/** Owner identity used to verify stored grants. */
export interface GrantStoreOwner {
  readonly deviceId: string
  readonly keys: DeviceKeys
}

/** Options for {@link GrantStore}. */
export interface GrantStoreOptions {
  /** Path of the grants JSON file. */
  readonly path: string
  /** Owner identity that signs and verifies grants. */
  readonly owner: GrantStoreOwner
  /** Clock; default `Date.now`. */
  readonly now?: () => number
}

/** What an approved PC reported about itself; shown to the owner, never used for a decision. */
export interface GrantPc {
  readonly pcName: string
  readonly system: string
  readonly user: string
}

interface GrantDocument {
  readonly version: 1
  readonly grants: readonly SignedGrant[]
  /** Display details by grant id; outside the signature. */
  readonly pcs?: Readonly<Record<string, GrantPc>>
}

/** Read display details; a damaged entry is dropped, because it must not cost an approval. */
function parsePcs(value: unknown): Map<string, GrantPc> {
  const pcs = new Map<string, GrantPc>()
  if (!isRecord(value)) return pcs
  for (const [grantId, pc] of Object.entries(value)) {
    if (!isRecord(pc)) continue
    const { pcName, system, user } = pc
    if (typeof pcName !== 'string' || typeof system !== 'string' || typeof user !== 'string') continue
    pcs.set(grantId, { pcName, system, user })
  }
  return pcs
}

/**
 * Owner-side grant store. Persisted grants are written atomically with mode
 * 0600; grants without a machine id stay in memory only.
 */
export class GrantStore {
  private readonly path: string
  private readonly owner: GrantStoreOwner
  private readonly now: () => number
  private persisted: SignedGrant[] = []
  private readonly ephemeral = new Map<string, SignedGrant>()
  private pcs = new Map<string, GrantPc>()
  private writeChain: Promise<void> = Promise.resolve()
  private loaded = false
  private loadError: Error | undefined

  /**
   * @param options - file path, owner identity, and clock.
   */
  constructor(options: GrantStoreOptions) {
    this.path = options.path
    this.owner = options.owner
    this.now = options.now ?? Date.now
  }

  /** Load and verify the persisted grants; idempotent. A failed load stays failed. */
  load(): void {
    if (this.loadError !== undefined) throw this.loadError
    if (this.loaded) return
    try {
      let raw: string
      try {
        raw = readFileSync(this.path, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          this.loaded = true
          return
        }
        throw error
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        fail('malformed', `grant store ${this.path} is not valid JSON`)
      }
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.grants)) {
        fail('malformed', `grant store ${this.path} must be {version: 1, grants: [...]}`)
      }
      const grants: SignedGrant[] = []
      for (const entry of parsed.grants) {
        const grant = parseSignedGrant(entry)
        if (grant.ownerDeviceId !== this.owner.deviceId) fail('invalid-value', 'stored grant belongs to another owner')
        if (!verifyWithIdentity(this.owner.keys.ed25519Public, canonicalGrant(grant), grant.signature)) {
          fail('bad-signature', 'stored grant signature does not verify')
        }
        grants.push(grant)
      }
      this.persisted = grants
      this.pcs = parsePcs(parsed.pcs)
      this.loaded = true
    } catch (error) {
      this.loadError = error instanceof Error ? error : new Error(String(error))
      throw this.loadError
    }
  }

  /**
   * Every grant, persisted first then ephemeral.
   * @returns the current grants.
   */
  list(): readonly SignedGrant[] {
    this.load()
    return [...this.persisted, ...this.ephemeral.values()]
  }

  /**
   * Find one grant by id.
   * @param grantId - grant id.
   * @returns the grant, or undefined.
   */
  get(grantId: string): SignedGrant | undefined {
    this.load()
    return this.persisted.find(grant => grant.grantId === grantId) ?? this.ephemeral.get(grantId)
  }

  /**
   * What the approved PC reported about itself.
   * @param grantId - grant id.
   * @returns the display details, or undefined when none are stored.
   */
  pcOf(grantId: string): GrantPc | undefined {
    this.load()
    return this.pcs.get(grantId)
  }

  /**
   * Find a grant for one stick and machine id.
   * @param stickId - stick device id.
   * @param machineId - hashed machine id, or null.
   * @returns the newest matching grant, or undefined.
   */
  find(stickId: string, machineId: string | null): SignedGrant | undefined {
    this.load()
    const matches = this.list().filter(grant => grant.stickId === stickId && grant.machineId === machineId)
    return matches.sort((left, right) => right.issuedAt - left.issuedAt)[0]
  }

  /**
   * Add a signed grant to memory and return the persistence promise. Grants
   * with a machine id are persisted; grants without one stay in memory so the
   * PC is asked again after a restart.
   * @param grant - signed grant.
   * @param pc - what the PC reported about itself, for display.
   * @returns a promise that settles when the grant is persisted.
   */
  addInMemory(grant: SignedGrant, pc?: GrantPc): Promise<void> {
    this.load()
    const parsed = parseSignedGrant(grant)
    if (parsed.ownerDeviceId !== this.owner.deviceId) fail('invalid-value', 'grant belongs to another owner')
    if (!verifyWithIdentity(this.owner.keys.ed25519Public, canonicalGrant(parsed), parsed.signature)) {
      fail('bad-signature', 'grant signature does not verify')
    }
    if (pc !== undefined) this.pcs.set(parsed.grantId, { pcName: pc.pcName, system: pc.system, user: pc.user })
    if (parsed.machineId === null) {
      this.ephemeral.set(parsed.grantId, parsed)
      return Promise.resolve()
    }
    this.persisted = [...this.persisted.filter(entry => entry.grantId !== parsed.grantId), parsed]
    return this.persist()
  }

  /**
   * Add a signed grant. Grants with a machine id are persisted; grants without
   * one stay in memory so the PC is asked again after a restart.
   * @param grant - signed grant.
   */
  async add(grant: SignedGrant): Promise<void> {
    await this.addInMemory(grant)
  }

  /**
   * Remove one grant.
   * @param grantId - grant id.
   * @returns the removed grant, or undefined.
   */
  async remove(grantId: string): Promise<SignedGrant | undefined> {
    this.load()
    const ephemeral = this.ephemeral.get(grantId)
    if (ephemeral !== undefined) {
      this.ephemeral.delete(grantId)
      this.pcs.delete(grantId)
      return ephemeral
    }
    const existing = this.persisted.find(grant => grant.grantId === grantId)
    if (existing === undefined) return undefined
    this.persisted = this.persisted.filter(grant => grant.grantId !== grantId)
    await this.persist()
    return existing
  }

  /**
   * Remove every grant for one stick.
   * @param stickId - stick device id.
   * @returns the removed grants.
   */
  async removeForStick(stickId: string): Promise<readonly SignedGrant[]> {
    this.load()
    const removed = this.list().filter(grant => grant.stickId === stickId)
    for (const grant of removed) this.ephemeral.delete(grant.grantId)
    const next = this.persisted.filter(grant => grant.stickId !== stickId)
    if (next.length !== this.persisted.length) {
      this.persisted = next
      await this.persist()
    }
    return removed
  }

  /**
   * Remove every expired grant.
   * @param now - current time in epoch milliseconds.
   * @returns the removed grants.
   */
  async removeExpired(now: number = this.now()): Promise<readonly SignedGrant[]> {
    this.load()
    const expired = this.list().filter(grant => grantExpired(grant, now))
    if (expired.length === 0) return []
    for (const grant of expired) this.ephemeral.delete(grant.grantId)
    const next = this.persisted.filter(grant => !grantExpired(grant, now))
    if (next.length !== this.persisted.length) {
      this.persisted = next
      await this.persist()
    }
    return expired
  }

  private persist(): Promise<void> {
    const current = new Set(this.list().map(grant => grant.grantId))
    for (const grantId of this.pcs.keys()) if (!current.has(grantId)) this.pcs.delete(grantId)
    const pcs = Object.fromEntries(this.persisted.flatMap((grant) => {
      const pc = this.pcs.get(grant.grantId)
      return pc === undefined ? [] : [[grant.grantId, pc]]
    }))
    const document: GrantDocument = { version: 1, grants: this.persisted, pcs }
    const content = `${JSON.stringify(document, undefined, 2)}\n`
    const run = async (): Promise<void> => {
      await writeFileAtomic(this.path, content, { mode: 0o600, dirMode: 0o700 })
    }
    const chained = this.writeChain.then(run, run)
    this.writeChain = chained.catch(() => undefined)
    return chained
  }
}

/**
 * Create a fresh grant id.
 * @returns a random UUID.
 */
export function newGrantId(): string {
  return randomUUID()
}

/**
 * Directory helper for a grant store path.
 * @param path - grant store path.
 * @returns its parent directory.
 */
export function grantStoreDir(path: string): string {
  return dirname(path)
}
