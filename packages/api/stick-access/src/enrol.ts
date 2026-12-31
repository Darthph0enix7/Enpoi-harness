/**
 * Enrolment without cards: the owner writes `enrol.json` to a stick folder
 * with a one-time 32-byte secret, the relay stores only its hash, and the
 * stick proves its public card with an HMAC keyed from the secret.
 *
 * The HMAC is bound to the protocol version, the relay host, the owner device
 * id, and the stick's full public card, so a relay cannot swap keys. The
 * owner keeps the secret readable only until the first accepted claim, then
 * removes it and keeps only the accepted card for idempotent retries.
 *
 * @module @deepseek-ai/dsh-api-stick-access/enrol
 */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { isBase64Url, isDeviceId } from '@deepseek-ai/dsh-api-relay/protocol'
import { decodeStickCard, type DeviceCard, type OwnerCard } from './card.ts'
import { isLoopbackHost } from './card.ts'

/** File name written to the stick folder (outside the encrypted folder). */
export const ENROL_FILE_NAME = 'enrol.json'

/** Lifetime of one enrolment secret: seven days. */
export const ENROL_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** Domain prefix of the HMAC input. */
export const ENROL_HMAC_DOMAIN = 'enpoi-enrol:v1'

/** Domain of the token shown to the relay; never equal to a card HMAC input. */
export const ENROL_RELAY_DOMAIN = 'enpoi-enrol-relay:v1'

/** Maximum encoded `enrol.json` size in bytes. */
export const MAX_ENROL_BYTES = 8192

/** Enrolment written to the stick folder. */
export interface StickEnrolment {
  readonly version: 1
  readonly relayUrl: string
  readonly owner: OwnerCard
  readonly secret: string
  readonly expiresAt: number
}

/** Structured enrolment codec failure. */
export class EnrolError extends Error {
  /** Stable machine-readable failure code. */
  readonly code: 'malformed' | 'unknown-field' | 'missing-field' | 'too-large' | 'invalid-value' | 'expired' | 'used' | 'hmac-invalid' | 'unknown'

  /**
   * @param code - stable failure code.
   * @param message - human-readable detail.
   */
  constructor(code: EnrolError['code'], message: string) {
    super(message)
    this.name = 'EnrolError'
    this.code = code
  }
}

function fail(code: EnrolError['code'], message: string): never {
  throw new EnrolError(code, message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[], label: string): void {
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail('unknown-field', `${label} has unknown field ${key}`)
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) fail('missing-field', `${label} is missing field ${key}`)
  }
}

function relayUrlField(value: unknown, label: string): string {
  if (typeof value !== 'string') fail('malformed', `${label} must be a string`)
  let url: URL
  try {
    url = new URL(value)
  } catch {
    fail('invalid-value', `${label} is not a URL`)
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') fail('invalid-value', `${label} must be ws or wss`)
  if (url.protocol === 'ws:' && !isLoopbackHost(url.hostname)) {
    fail('invalid-value', `${label} may use plain ws only for loopback`)
  }
  return value
}

function secretField(value: unknown, label: string): string {
  if (!isBase64Url(value, 32)) fail('invalid-value', `${label} must be a 32-byte base64url secret`)
  return value
}

function timeField(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail('invalid-value', `${label} is out of range`)
  }
  return value
}

function ownerCardField(value: unknown, label: string): OwnerCard {
  if (!isRecord(value)) fail('malformed', `${label} must be an object`)
  exactKeys(value, ['version', 'deviceId', 'name', 'x25519', 'ed25519'], [], label)
  if (value.version !== 1) fail('invalid-value', `${label}.version must be 1`)
  if (!isDeviceId(value.deviceId)) fail('invalid-value', `${label}.deviceId is not a device id`)
  if (typeof value.name !== 'string' || value.name.length < 1 || value.name.length > 64) {
    fail('invalid-value', `${label}.name is out of range`)
  }
  if (!isBase64Url(value.x25519, 32)) fail('invalid-value', `${label}.x25519 must be a 32-byte base64url key`)
  if (!isBase64Url(value.ed25519, 32)) fail('invalid-value', `${label}.ed25519 must be a 32-byte base64url key`)
  return {
    version: 1,
    deviceId: value.deviceId,
    name: value.name,
    x25519: value.x25519,
    ed25519: value.ed25519,
  }
}

/**
 * Validate an enrolment document.
 * @param value - candidate object.
 * @returns the validated enrolment.
 */
export function parseEnrolment(value: unknown): StickEnrolment {
  if (!isRecord(value)) fail('malformed', 'enrolment must be an object')
  exactKeys(value, ['version', 'relayUrl', 'owner', 'secret', 'expiresAt'], [], 'enrolment')
  if (value.version !== 1) fail('invalid-value', 'enrolment.version must be 1')
  return {
    version: 1,
    relayUrl: relayUrlField(value.relayUrl, 'enrolment.relayUrl'),
    owner: ownerCardField(value.owner, 'enrolment.owner'),
    secret: secretField(value.secret, 'enrolment.secret'),
    expiresAt: timeField(value.expiresAt, 'enrolment.expiresAt'),
  }
}

/**
 * Encode an enrolment document as JSON text.
 * @param enrolment - validated enrolment.
 * @returns JSON text ending in a newline.
 */
export function encodeEnrolment(enrolment: StickEnrolment): string {
  const parsed = parseEnrolment(enrolment)
  const text = `${JSON.stringify(parsed, undefined, 2)}\n`
  if (Buffer.byteLength(text, 'utf8') > MAX_ENROL_BYTES) fail('too-large', 'enrolment exceeds the size limit')
  return text
}

/**
 * Decode an enrolment document from JSON text.
 * @param text - file content.
 * @returns the validated enrolment.
 */
export function decodeEnrolment(text: string): StickEnrolment {
  if (typeof text !== 'string') fail('malformed', 'enrolment must be text')
  if (Buffer.byteLength(text, 'utf8') > MAX_ENROL_BYTES) fail('too-large', 'enrolment exceeds the size limit')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    fail('malformed', 'enrolment is not valid JSON')
  }
  return parseEnrolment(parsed)
}

/**
 * Generate a fresh 32-byte enrolment secret.
 * @returns base64url text.
 */
export function newEnrolSecret(): string {
  return randomBytes(32).toString('base64url')
}

/**
 * One-time token the stick shows the relay. It is derived one-way from the
 * secret, so the relay never learns the key of the card HMAC and cannot
 * replace the stick's keys.
 * @param secret - base64url 32-byte secret.
 * @returns base64url 32-byte token.
 */
export function enrolRelayToken(secret: string): string {
  return computeEnrolHmac(secret, ENROL_RELAY_DOMAIN)
}

/**
 * Hash the relay token of an enrolment secret. The relay stores only this value.
 * @param secret - base64url 32-byte secret.
 * @returns base64url SHA-256 hash of the relay token.
 */
export function hashEnrolSecret(secret: string): string {
  return createHash('sha256').update(Buffer.from(enrolRelayToken(secret), 'base64url')).digest('base64url')
}

/**
 * The relay host bound into the HMAC: the URL host, including a non-default port.
 * @param relayUrl - relay WebSocket URL.
 * @returns the host string.
 */
export function relayHostOf(relayUrl: string): string {
  return new URL(relayUrl).host
}

/**
 * Exact HMAC input: protocol version, relay host, owner device id, and the
 * stick's full public card text.
 * @param relayHost - relay host from the relay URL.
 * @param ownerDeviceId - owner device id.
 * @param cardText - canonical `enpoi-stick:v1:` card text.
 * @returns the text covered by the HMAC.
 */
export function enrolHmacInput(relayHost: string, ownerDeviceId: string, cardText: string): string {
  return `${ENROL_HMAC_DOMAIN}:${relayHost}:${ownerDeviceId}:${cardText}`
}

/**
 * Compute the card HMAC keyed from the enrolment secret.
 * @param secret - base64url 32-byte secret.
 * @param input - exact HMAC input.
 * @returns base64url HMAC-SHA256.
 */
export function computeEnrolHmac(secret: string, input: string): string {
  if (!isBase64Url(secret, 32)) fail('invalid-value', 'enrolment secret must be 32 bytes')
  return createHmac('sha256', Buffer.from(secret, 'base64url')).update(input, 'utf8').digest('base64url')
}

/**
 * Compare two base64url values in constant time.
 * @param left - first value.
 * @param right - second value.
 * @returns true when both decode to the same bytes.
 */
export function safeEqualBase64Url(left: string, right: string): boolean {
  if (!isBase64Url(left) || !isBase64Url(right)) return false
  const a = Buffer.from(left, 'base64url')
  const b = Buffer.from(right, 'base64url')
  if (a.byteLength !== b.byteLength) return false
  return timingSafeEqual(a, b)
}

/**
 * Verify a card HMAC in constant time.
 * @param secret - base64url 32-byte secret.
 * @param input - exact HMAC input.
 * @param hmac - claimed base64url HMAC.
 * @returns true when the HMAC matches.
 */
export function verifyEnrolHmac(secret: string, input: string, hmac: string): boolean {
  if (!isBase64Url(hmac, 32)) return false
  return safeEqualBase64Url(computeEnrolHmac(secret, input), hmac)
}

/** The stick card accepted for one enrolment; kept after the secret is removed. */
export interface AcceptedEnrolmentStick {
  readonly deviceId: string
  readonly name: string
  readonly x25519: string
  readonly ed25519: string
  readonly fingerprint: string
  readonly acceptedAt: number
}

/** One owner-side enrolment record. */
export interface EnrolmentRecord {
  readonly id: string
  readonly hash: string
  readonly relayUrl: string
  readonly ownerDeviceId: string
  readonly createdAt: number
  readonly expiresAt: number
  /** Present only until the first accepted claim; removed after use. */
  readonly secret?: string
  /** Present after the first accepted claim; allows a retry by the same stick key. */
  readonly accepted?: AcceptedEnrolmentStick
  readonly usedAt?: number
}

interface EnrolmentDocument {
  readonly version: 1
  readonly enrolments: readonly EnrolmentRecord[]
}

function parseAccepted(value: unknown, label: string): AcceptedEnrolmentStick {
  if (!isRecord(value)) fail('malformed', `${label} must be an object`)
  exactKeys(value, ['deviceId', 'name', 'x25519', 'ed25519', 'fingerprint', 'acceptedAt'], [], label)
  if (!isDeviceId(value.deviceId)) fail('invalid-value', `${label}.deviceId is not a device id`)
  if (typeof value.name !== 'string' || value.name.length < 1 || value.name.length > 64) {
    fail('invalid-value', `${label}.name is out of range`)
  }
  if (!isBase64Url(value.x25519, 32)) fail('invalid-value', `${label}.x25519 must be a 32-byte base64url key`)
  if (!isBase64Url(value.ed25519, 32)) fail('invalid-value', `${label}.ed25519 must be a 32-byte base64url key`)
  if (typeof value.fingerprint !== 'string' || value.fingerprint.length === 0) {
    fail('invalid-value', `${label}.fingerprint is invalid`)
  }
  return {
    deviceId: value.deviceId,
    name: value.name,
    x25519: value.x25519,
    ed25519: value.ed25519,
    fingerprint: value.fingerprint,
    acceptedAt: timeField(value.acceptedAt, `${label}.acceptedAt`),
  }
}

function parseRecord(value: unknown): EnrolmentRecord {
  if (!isRecord(value)) fail('malformed', 'enrolment record must be an object')
  exactKeys(value, ['id', 'hash', 'relayUrl', 'ownerDeviceId', 'createdAt', 'expiresAt'], ['secret', 'accepted', 'usedAt'], 'enrolment record')
  if (typeof value.id !== 'string' || value.id.length < 1 || value.id.length > 128) fail('invalid-value', 'enrolment record.id is invalid')
  if (!isBase64Url(value.hash, 32)) fail('invalid-value', 'enrolment record.hash must be a 32-byte base64url hash')
  const relayUrl = relayUrlField(value.relayUrl, 'enrolment record.relayUrl')
  if (!isDeviceId(value.ownerDeviceId)) fail('invalid-value', 'enrolment record.ownerDeviceId is not a device id')
  const createdAt = timeField(value.createdAt, 'enrolment record.createdAt')
  const expiresAt = timeField(value.expiresAt, 'enrolment record.expiresAt')
  const secret = value.secret === undefined ? undefined : secretField(value.secret, 'enrolment record.secret')
  if (secret !== undefined && !safeEqualBase64Url(hashEnrolSecret(secret), value.hash)) {
    fail('invalid-value', 'enrolment record secret does not match its hash')
  }
  const accepted = value.accepted === undefined ? undefined : parseAccepted(value.accepted, 'enrolment record.accepted')
  const usedAt = value.usedAt === undefined ? undefined : timeField(value.usedAt, 'enrolment record.usedAt')
  if (secret !== undefined && accepted !== undefined) fail('invalid-value', 'enrolment record has both a secret and an accepted stick')
  return {
    id: value.id,
    hash: value.hash,
    relayUrl,
    ownerDeviceId: value.ownerDeviceId,
    createdAt,
    expiresAt,
    ...(secret === undefined ? {} : { secret }),
    ...(accepted === undefined ? {} : { accepted }),
    ...(usedAt === undefined ? {} : { usedAt }),
  }
}

/** Options for {@link EnrolmentStore}. */
export interface EnrolmentStoreOptions {
  /** Path of the enrolments JSON file. */
  readonly path: string
  /** Clock; default `Date.now`. */
  readonly now?: () => number
}

/**
 * Owner-side enrolment store. The secret is written with mode 0600 and
 * removed from memory and disk on the first accepted claim; the accepted card
 * stays until expiry so a retry by the same stick key can finish.
 */
export class EnrolmentStore {
  private readonly path: string
  private readonly now: () => number
  private records: EnrolmentRecord[] = []
  private writeChain: Promise<void> = Promise.resolve()
  private loaded = false
  private loadError: Error | undefined

  /**
   * @param options - file path and clock.
   */
  constructor(options: EnrolmentStoreOptions) {
    this.path = options.path
    this.now = options.now ?? Date.now
  }

  /** Load the store; idempotent. A failed load stays failed. */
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
        fail('malformed', `enrolment store ${this.path} is not valid JSON`)
      }
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.enrolments)) {
        fail('malformed', `enrolment store ${this.path} must be {version: 1, enrolments: [...]}`)
      }
      this.records = parsed.enrolments.map(parseRecord)
      this.loaded = true
    } catch (error) {
      this.loadError = error instanceof Error ? error : new Error(String(error))
      throw this.loadError
    }
  }

  /** Every record, including accepted and expired ones. */
  list(): readonly EnrolmentRecord[] {
    this.load()
    return [...this.records]
  }

  /**
   * Find one record by id.
   * @param id - enrolment id.
   * @returns the record, or undefined.
   */
  get(id: string): EnrolmentRecord | undefined {
    this.load()
    return this.records.find(record => record.id === id)
  }

  /**
   * Find an active record by its secret hash.
   * @param hash - base64url SHA-256 of the secret.
   * @returns the record, or undefined.
   */
  findByHash(hash: string): EnrolmentRecord | undefined {
    this.load()
    return this.records.find(record => safeEqualBase64Url(record.hash, hash))
  }

  /**
   * Find an accepted record whose stick card matches exactly.
   * @param card - stick card.
   * @returns the record, or undefined.
   */
  findAcceptedByCard(card: DeviceCard): EnrolmentRecord | undefined {
    this.load()
    return this.records.find(record => record.accepted !== undefined
      && record.accepted.deviceId === card.deviceId
      && record.accepted.ed25519 === card.ed25519
      && record.accepted.x25519 === card.x25519)
  }

  /**
   * Add one record and persist it.
   * @param record - validated record.
   */
  async add(record: EnrolmentRecord): Promise<void> {
    this.load()
    const parsed = parseRecord(record)
    this.records = [...this.records.filter(entry => entry.id !== parsed.id), parsed]
    await this.persist()
  }

  /**
   * Remove one record and persist the change.
   * @param id - enrolment id.
   * @returns the removed record, or undefined.
   */
  async remove(id: string): Promise<EnrolmentRecord | undefined> {
    this.load()
    const existing = this.records.find(record => record.id === id)
    if (existing === undefined) return undefined
    this.records = this.records.filter(record => record.id !== id)
    await this.persist()
    return existing
  }

  /**
   * Remove every expired record (and its secret) and persist the change.
   * @param now - current time in epoch milliseconds.
   * @returns the removed records.
   */
  async pruneExpired(now: number = this.now()): Promise<readonly EnrolmentRecord[]> {
    this.load()
    const expired = this.records.filter(record => record.expiresAt <= now)
    if (expired.length === 0) return []
    this.records = this.records.filter(record => record.expiresAt > now)
    await this.persist()
    return expired
  }

  /**
   * Mark one record accepted: remove the secret, store the accepted card, and
   * persist. This is the single-use step; callers serialize it.
   * @param id - enrolment id.
   * @param stick - accepted stick card details.
   * @param now - current time in epoch milliseconds.
   * @returns the updated record.
   */
  async accept(id: string, stick: AcceptedEnrolmentStick, now: number = this.now()): Promise<EnrolmentRecord> {
    this.load()
    const existing = this.records.find(record => record.id === id)
    if (existing === undefined) fail('unknown', 'enrolment record is missing')
    if (existing.accepted !== undefined) {
      if (existing.accepted.deviceId === stick.deviceId
        && existing.accepted.ed25519 === stick.ed25519
        && existing.accepted.x25519 === stick.x25519) return existing
      fail('used', 'enrolment was already used by another stick key')
    }
    const next: EnrolmentRecord = {
      id: existing.id,
      hash: existing.hash,
      relayUrl: existing.relayUrl,
      ownerDeviceId: existing.ownerDeviceId,
      createdAt: existing.createdAt,
      expiresAt: existing.expiresAt,
      accepted: stick,
      usedAt: now,
    }
    this.records = this.records.map(record => record.id === id ? next : record)
    await this.persist()
    return next
  }

  private persist(): Promise<void> {
    const document: EnrolmentDocument = { version: 1, enrolments: this.records }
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
 * Create a fresh enrolment id.
 * @returns a random UUID.
 */
export function newEnrolmentId(): string {
  return randomUUID()
}

/**
 * Decode a stick card from text and return it, or throw.
 * @param cardText - `enpoi-stick:v1:` card text.
 * @returns the validated card.
 */
export function decodeEnrolCard(cardText: string): DeviceCard {
  return decodeStickCard(cardText)
}
