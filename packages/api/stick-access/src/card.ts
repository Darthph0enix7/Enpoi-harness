/**
 * Stick, owner, and invite cards for the USB stick access flow.
 *
 * A stick card is `enpoi-stick:v1:<base64url JSON>` carrying the stick device
 * id, display name, and public X25519/Ed25519 keys. An owner card uses the
 * `enpoi-stick-owner:v1:` prefix with the same payload. An invite carries the
 * relay address, one-time ticket, expiry, and the owner's public card. Every
 * decoder rejects unknown fields, wrong types, non-canonical base64url, and
 * values outside the named limits.
 *
 * @module @deepseek-ai/dsh-api-stick-access/card
 */

import { fingerprint } from '@deepseek-ai/dsh-api-peer'
import { isBase64Url, isDeviceId } from '@deepseek-ai/dsh-api-relay/protocol'
import { sanitizeDisplayText } from './text.ts'

/** Prefix of an encoded stick card. */
export const STICK_CARD_PREFIX = 'enpoi-stick:v1:'

/** Prefix of an encoded owner card. */
export const OWNER_CARD_PREFIX = 'enpoi-stick-owner:v1:'

/** Prefix of an encoded owner invite. */
export const INVITE_PREFIX = 'enpoi-stick-invite:v1:'

/** Maximum encoded card length in bytes. */
export const MAX_CARD_BYTES = 4096

/** Maximum encoded invite length in bytes. */
export const MAX_INVITE_BYTES = 8192

/** Maximum display name length. */
export const MAX_NAME_LENGTH = 64

/** Maximum ticket length in bytes. */
export const MAX_TICKET_LENGTH = 256

/** Public identity of a stick or owner device. */
export interface DeviceCard {
  readonly version: 1
  readonly deviceId: string
  readonly name: string
  readonly x25519: string
  readonly ed25519: string
}

/** Public identity of a stick. */
export type StickCard = DeviceCard

/** Public identity of an owner device. */
export type OwnerCard = DeviceCard

/** Owner invite pasted on the stick. `ticket` and `expiresAt` are absent when the stick was added directly. */
export interface StickInvite {
  readonly version: 1
  readonly relayUrl: string
  readonly ticket?: string
  readonly expiresAt?: number
  readonly owner: OwnerCard
}

/** Structured card or invite failure. */
export class CardError extends Error {
  /** Stable machine-readable failure code. */
  readonly code: 'malformed' | 'unknown-field' | 'missing-field' | 'too-large' | 'invalid-value'

  /**
   * @param code - stable failure code.
   * @param message - human-readable detail.
   */
  constructor(code: CardError['code'], message: string) {
    super(message)
    this.name = 'CardError'
    this.code = code
  }
}

function fail(code: CardError['code'], message: string): never {
  throw new CardError(code, message)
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

function nameField(value: unknown, label: string): string {
  if (typeof value !== 'string') fail('malformed', `${label} must be a string`)
  const cleaned = sanitizeDisplayText(value, MAX_NAME_LENGTH)
  if (cleaned.length < 1) fail('invalid-value', `${label} must not be empty`)
  return cleaned
}

function keyField(value: unknown, label: string): string {
  if (!isBase64Url(value, 32)) fail('invalid-value', `${label} must be a 32-byte base64url key`)
  return value
}

function parseCardObject(value: unknown, label: string): DeviceCard {
  if (!isRecord(value)) fail('malformed', `${label} must be an object`)
  exactKeys(value, ['version', 'deviceId', 'name', 'x25519', 'ed25519'], [], label)
  if (value.version !== 1) fail('invalid-value', `${label}.version must be 1`)
  if (!isDeviceId(value.deviceId)) fail('invalid-value', `${label}.deviceId is not a device id`)
  return {
    version: 1,
    deviceId: value.deviceId,
    name: nameField(value.name, `${label}.name`),
    x25519: keyField(value.x25519, `${label}.x25519`),
    ed25519: keyField(value.ed25519, `${label}.ed25519`),
  }
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'localhost' || host === '::1' || host === '[::1]' || /^127\./u.test(host)
}

function decodePrefixed(text: string, prefix: string, maxBytes: number, label: string): Record<string, unknown> {
  if (typeof text !== 'string') fail('malformed', `${label} must be text`)
  const trimmed = text.trim()
  if (Buffer.byteLength(trimmed, 'utf8') > maxBytes) fail('too-large', `${label} exceeds ${String(maxBytes)} bytes`)
  if (!trimmed.startsWith(prefix)) fail('malformed', `${label} must start with ${prefix}`)
  const raw = trimmed.slice(prefix.length)
  if (!isBase64Url(raw)) fail('malformed', `${label} payload is not canonical base64url`)
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    fail('malformed', `${label} payload is not JSON`)
  }
  if (!isRecord(parsed)) fail('malformed', `${label} payload must be an object`)
  return parsed
}

function encodePrefixed(prefix: string, payload: object, maxBytes: number, label: string): string {
  const text = `${prefix}${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`
  if (Buffer.byteLength(text, 'utf8') > maxBytes) fail('too-large', `${label} exceeds ${String(maxBytes)} bytes`)
  return text
}

/**
 * Encode a stick card.
 * @param card - stick public identity.
 * @returns `enpoi-stick:v1:<base64url JSON>`.
 */
export function encodeStickCard(card: DeviceCard): string {
  return encodePrefixed(STICK_CARD_PREFIX, parseCardObject(card, 'stick card'), MAX_CARD_BYTES, 'stick card')
}

/**
 * Decode and validate a stick card.
 * @param text - pasted stick card.
 * @returns the validated card.
 */
export function decodeStickCard(text: string): StickCard {
  return parseCardObject(decodePrefixed(text, STICK_CARD_PREFIX, MAX_CARD_BYTES, 'stick card'), 'stick card')
}

/**
 * Encode an owner card.
 * @param card - owner public identity.
 * @returns `enpoi-stick-owner:v1:<base64url JSON>`.
 */
export function encodeOwnerCard(card: DeviceCard): string {
  return encodePrefixed(OWNER_CARD_PREFIX, parseCardObject(card, 'owner card'), MAX_CARD_BYTES, 'owner card')
}

/**
 * Decode and validate an owner card.
 * @param text - pasted owner card.
 * @returns the validated card.
 */
export function decodeOwnerCard(text: string): OwnerCard {
  return parseCardObject(decodePrefixed(text, OWNER_CARD_PREFIX, MAX_CARD_BYTES, 'owner card'), 'owner card')
}

/**
 * Short human fingerprint of a card's public keys.
 * @param card - stick or owner card.
 * @returns the existing pairing fingerprint format.
 */
export function cardFingerprint(card: Pick<DeviceCard, 'x25519' | 'ed25519'>): string {
  return fingerprint({ x25519: card.x25519, ed25519: card.ed25519 })
}

/**
 * Encode an owner invite.
 * @param invite - relay address, ticket, expiry, and owner card.
 * @returns `enpoi-stick-invite:v1:<base64url JSON>`.
 */
export function encodeInvite(invite: StickInvite): string {
  const owner = parseCardObject(invite.owner, 'invite.owner')
  const payload = {
    version: 1,
    relayUrl: invite.relayUrl,
    ...(invite.ticket === undefined ? {} : { ticket: invite.ticket }),
    ...(invite.expiresAt === undefined ? {} : { expiresAt: invite.expiresAt }),
    owner,
  }
  const text = encodePrefixed(INVITE_PREFIX, payload, MAX_INVITE_BYTES, 'invite')
  decodeInvite(text)
  return text
}

/**
 * Decode and validate an owner invite.
 * @param text - pasted invite.
 * @returns the validated invite.
 */
export function decodeInvite(text: string): StickInvite {
  const raw = decodePrefixed(text, INVITE_PREFIX, MAX_INVITE_BYTES, 'invite')
  exactKeys(raw, ['version', 'relayUrl', 'owner'], ['ticket', 'expiresAt'], 'invite')
  if (raw.version !== 1) fail('invalid-value', 'invite.version must be 1')
  if (typeof raw.relayUrl !== 'string') fail('malformed', 'invite.relayUrl must be a string')
  let url: URL
  try {
    url = new URL(raw.relayUrl)
  } catch {
    fail('invalid-value', 'invite.relayUrl is not a URL')
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') fail('invalid-value', 'invite.relayUrl must be ws or wss')
  if (url.protocol === 'ws:' && !isLoopbackHost(url.hostname)) {
    fail('invalid-value', 'invite.relayUrl may use plain ws only for loopback')
  }
  if (raw.ticket !== undefined && (!isBase64Url(raw.ticket) || raw.ticket.length === 0 || raw.ticket.length > MAX_TICKET_LENGTH)) {
    fail('invalid-value', 'invite.ticket must be base64url text')
  }
  if (raw.expiresAt !== undefined
    && (typeof raw.expiresAt !== 'number' || !Number.isSafeInteger(raw.expiresAt) || raw.expiresAt < 0)) {
    fail('invalid-value', 'invite.expiresAt is out of range')
  }
  return {
    version: 1,
    relayUrl: raw.relayUrl,
    ...(raw.ticket === undefined ? {} : { ticket: raw.ticket }),
    ...(raw.expiresAt === undefined ? {} : { expiresAt: raw.expiresAt }),
    owner: parseCardObject(raw.owner, 'invite.owner'),
  }
}
