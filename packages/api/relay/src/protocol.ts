/**
 * Wire frames, strict codecs, and fixed limits for the USB relay and the
 * encrypted device link.
 *
 * Every decoder rejects unknown fields, wrong types, non-canonical base64url,
 * and values outside the named limits. The relay and link layers treat any
 * decode failure as a protocol violation and close the connection or link.
 *
 * @module @deepseek-ai/dsh-api-relay/protocol
 */

/** Relay protocol version carried by the sign-in transcript. */
export const RELAY_PROTOCOL_VERSION = 1

/** Relay protocol version negotiated by clients that support enrolment. */
export const RELAY_PROTOCOL_V2 = 2

/** Query parameter a v2 client adds to the relay URL. */
export const RELAY_PROTOCOL_QUERY = 'protocol'

/** Lifetime of one enrolment secret, in milliseconds (seven days). */
export const ENROL_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** Maximum pending enrolment records kept in the state file. */
export const MAX_PENDING_ENROLMENTS = 1024

/** Maximum used enrolment records kept for reuse reporting. */
export const MAX_USED_ENROLMENTS = 4096

/** Maximum encoded stick card length carried in a sign-in frame. */
export const MAX_ENROL_CARD_BYTES = 4096

/** Time the relay waits for the owner to confirm one enrolment claim. */
export const ENROL_CONFIRM_TIMEOUT_MS = 10 * 1000

/** Maximum size of one relay WebSocket message (JSON text), in bytes. */
export const MAX_FRAME_BYTES = 1024 * 1024

/** Maximum bytes queued for one device that is not reading, in bytes. */
export const MAX_PENDING_BYTES_PER_DEVICE = 8 * 1024 * 1024

/** Maximum concurrent streams on one encrypted link. */
export const MAX_STREAMS_PER_LINK = 64

/** Maximum failed sign-ins per client address within one minute. */
export const MAX_FAILED_SIGNINS_PER_MINUTE = 5

/** Window for the failed sign-in counter, in milliseconds. */
export const FAILED_SIGNIN_WINDOW_MS = 60 * 1000

/** Time a new connection has to complete sign-in, in milliseconds. */
export const SIGNIN_TIMEOUT_MS = 10 * 1000

/** Relay heartbeat interval, in milliseconds. */
export const HEARTBEAT_INTERVAL_MS = 20 * 1000

/** Relay idle timeout without any frame, in milliseconds. */
export const IDLE_TIMEOUT_MS = 60 * 1000

/** Lifetime of a one-time first-contact ticket, in milliseconds. */
export const TICKET_TTL_MS = 10 * 60 * 1000

/** Maximum device display name length. */
export const MAX_DEVICE_NAME_LENGTH = 64

/** Maximum reason string length. */
export const MAX_REASON_LENGTH = 256

/** Maximum stream kind length. */
export const MAX_KIND_LENGTH = 64

/** Maximum serialized stream header size, in bytes. */
export const MAX_HEADER_BYTES = 64 * 1024

/** Maximum bytes a stream may buffer before the consumer reads them. */
export const STREAM_WINDOW_BYTES = 256 * 1024

/** Maximum payload bytes in one link data message. */
export const MAX_CHUNK_BYTES = 64 * 1024

/** Maximum size of one encrypted link frame, in bytes. */
export const MAX_LINK_FRAME_BYTES = MAX_FRAME_BYTES

/** Time a link handshake may take, in milliseconds. */
export const HANDSHAKE_TIMEOUT_MS = 10 * 1000

/** Initial reconnect delay, in milliseconds. */
export const RECONNECT_INITIAL_MS = 250

/** Maximum reconnect delay, in milliseconds. */
export const RECONNECT_MAX_MS = 30 * 1000

/** Maximum number of devices returned by a device list. */
export const MAX_DEVICE_LIST = 1024

/** Maximum number of pending tickets kept in the state file. */
export const MAX_PENDING_TICKETS = 1024

/** Maximum number of devices kept in the state file. */
export const MAX_DEVICES = 4096

/** Maximum connections that have not signed in yet. */
export const MAX_PENDING_CONNECTIONS = 64

/** Maximum unsigned-in connections per client address. */
export const MAX_PENDING_PER_ADDRESS = 8

/** Maximum failed sign-in addresses kept in memory. */
export const MAX_FAILED_SIGNIN_ADDRESSES = 1024

/** Interval for pruning expired failed sign-in addresses, in milliseconds. */
export const FAILURE_PRUNE_INTERVAL_MS = 60 * 1000

/** Minimum reconnect delay after a rate-limited sign-in, in milliseconds. */
export const RATE_LIMIT_RETRY_MS = FAILED_SIGNIN_WINDOW_MS

/** Time allowed for TCP, TLS, and WebSocket upgrade before reconnecting, in milliseconds. */
export const CONNECT_TIMEOUT_MS = SIGNIN_TIMEOUT_MS

/** Maximum hello replacements per peer within the replacement window. */
export const MAX_HELLO_REPLACEMENTS = 5

/** Window for counting hello replacements per peer, in milliseconds. */
export const HELLO_REPLACEMENT_WINDOW_MS = 1000

/** Maximum encrypted frames buffered while a handshake is pending. */
export const MAX_PENDING_ENCRYPTED_FRAMES = 256

/** Maximum encrypted bytes buffered while a handshake is pending. */
export const MAX_PENDING_ENCRYPTED_BYTES = 4 * 1024 * 1024

/** Local WebSocket send backlog that triggers pause, in bytes. */
export const WS_BACKPRESSURE_BYTES = 1024 * 1024

/** Device id accepted in filenames and wire fields. */
const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/u

/** Stream kind accepted on the link. */
const STREAM_KIND = /^[a-z0-9][a-z0-9._-]{0,63}$/u

/** Error code accepted from the relay. */
const ERROR_CODE = /^[a-z0-9][a-z0-9-]{0,63}$/u

/** Request id accepted on owner request frames. */
const REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/u

/** Base64url alphabet. */
const BASE64URL = /^[A-Za-z0-9_-]*$/u

/** JSON value accepted in stream headers. */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue }

/** JSON object accepted in stream headers. */
export type JsonObject = { readonly [key: string]: JsonValue }

/** One structured log record; never carries payloads, tickets, or signatures. */
export interface RelayLogEntry {
  readonly at: number
  readonly event: string
  readonly deviceId?: string
  readonly peerId?: string
  readonly bytes?: number
  readonly code?: string
}

/** Device role in the relay device list. */
export type RelayRole = 'owner' | 'node'

/** One device as reported by the relay. */
export interface RelayDeviceSummary {
  readonly deviceId: string
  readonly name: string
  readonly role: RelayRole
  readonly inviter?: string
}

/** Frames a device sends to the relay. */
export type RelayClientFrame =
  | {
    readonly type: 'signin'
    readonly deviceId: string
    readonly name: string
    readonly ed25519Public: string
    readonly signature: string
    readonly ticket?: string
    /** One-time enrolment token (v2 only). */
    readonly enrol?: string
    /** Encoded stick card covered by `hmac` (v2 only). */
    readonly card?: string
    /** HMAC over the card for the owner; the relay does not know its key (v2 only). */
    readonly hmac?: string
  }
  | { readonly type: 'send'; readonly to: string; readonly payload: string }
  | { readonly type: 'ping' }
  | { readonly type: 'pong' }
  | { readonly type: 'ticket.create'; readonly requestId: string; readonly deviceId: string; readonly name: string; readonly ed25519Public: string }
  | { readonly type: 'device.add'; readonly requestId: string; readonly deviceId: string; readonly name: string; readonly ed25519Public: string }
  | { readonly type: 'device.remove'; readonly requestId: string; readonly deviceId: string }
  | { readonly type: 'device.list'; readonly requestId: string }
  | { readonly type: 'enrol.create'; readonly requestId: string; readonly hash: string; readonly expiresAt: number }
  | { readonly type: 'enrol.confirm'; readonly requestId: string; readonly accept: boolean; readonly code?: string }

/** Frames the relay sends to a device. */
export type RelayServerFrame =
  | { readonly type: 'challenge'; readonly challenge: string; readonly protocol?: number }
  | { readonly type: 'welcome'; readonly deviceId: string; readonly role: RelayRole }
  | { readonly type: 'recv'; readonly from: string; readonly payload: string }
  | { readonly type: 'ping' }
  | { readonly type: 'pong' }
  | { readonly type: 'error'; readonly code: string; readonly message: string; readonly to?: string; readonly requestId?: string }
  | { readonly type: 'ticket'; readonly requestId: string; readonly ticket: string; readonly expiresAt: number }
  | { readonly type: 'device-added'; readonly requestId: string; readonly deviceId: string }
  | { readonly type: 'device-removed'; readonly requestId: string; readonly deviceId: string }
  | { readonly type: 'devices'; readonly requestId: string; readonly devices: readonly RelayDeviceSummary[] }
  | { readonly type: 'enrol-created'; readonly requestId: string }
  | {
    readonly type: 'enrol.claim'
    readonly requestId: string
    readonly hash: string
    readonly deviceId: string
    readonly name: string
    readonly ed25519Public: string
    readonly card: string
    readonly hmac: string
  }

/** Any relay frame. */
export type RelayFrame = RelayClientFrame | RelayServerFrame

/** Unencrypted link handshake frames exchanged through the relay. */
export type LinkHandshakeFrame =
  | { readonly t: 'hello'; readonly deviceId: string; readonly eph: string }
  | { readonly t: 'hello-ack'; readonly deviceId: string; readonly eph: string; readonly sig: string }
  | { readonly t: 'confirm'; readonly sig: string }

/** Encrypted link messages carried inside one link frame. */
export type LinkMessage =
  | { readonly t: 'open'; readonly id: number; readonly kind: string; readonly header: JsonObject }
  | { readonly t: 'data'; readonly id: number; readonly data: string }
  | { readonly t: 'end'; readonly id: number }
  | { readonly t: 'cancel'; readonly id: number; readonly reason: string }
  | { readonly t: 'credit'; readonly id: number; readonly n: number }
  | { readonly t: 'close'; readonly reason: string }

/** First byte of an unencrypted link handshake frame. */
export const LINK_FRAME_HANDSHAKE = 0x01

/** First byte of an encrypted link frame. */
export const LINK_FRAME_ENCRYPTED = 0x02

/** Structured protocol failure with a stable code. */
export class RelayProtocolError extends Error {
  /** Stable machine-readable failure code. */
  readonly code: string

  /**
   * @param code - stable failure code.
   * @param message - human-readable detail.
   */
  constructor(code: string, message: string) {
    super(message)
    this.name = 'RelayProtocolError'
    this.code = code
  }
}

function fail(code: string, message: string): never {
  throw new RelayProtocolError(code, message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) fail('malformed', `${label} must be an object`)
  return value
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

function stringField(value: unknown, label: string, min: number, max: number): string {
  if (typeof value !== 'string') fail('malformed', `${label} must be a string`)
  if (value.length < min || value.length > max) fail('malformed', `${label} length is out of range`)
  if (/[\u0000-\u001f\u007f]/u.test(value)) fail('malformed', `${label} contains control characters`)
  return value
}

function deviceIdField(value: unknown, label: string): string {
  if (typeof value !== 'string' || !DEVICE_ID.test(value)) fail('malformed', `${label} is not a device id`)
  return value
}

function requestIdField(value: unknown, label: string): string {
  if (typeof value !== 'string' || !REQUEST_ID.test(value)) fail('malformed', `${label} is not a request id`)
  return value
}

function roleField(value: unknown, label: string): RelayRole {
  if (value !== 'owner' && value !== 'node') fail('malformed', `${label} must be owner or node`)
  return value
}

function safeIntegerField(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail('malformed', `${label} is out of range`)
  }
  return value
}

/**
 * Whether a value is canonical base64url text.
 * @param value - candidate value.
 * @param bytes - required decoded length when given.
 * @returns true when the value is canonical base64url of the required length.
 */
export function isBase64Url(value: unknown, bytes?: number): value is string {
  if (typeof value !== 'string' || !BASE64URL.test(value)) return false
  const decoded = Buffer.from(value, 'base64url')
  if (decoded.toString('base64url') !== value) return false
  return bytes === undefined || decoded.byteLength === bytes
}

function base64UrlField(value: unknown, label: string, bytes?: number, maxBytes?: number): string {
  if (!isBase64Url(value, bytes)) fail('malformed', `${label} must be canonical base64url`)
  if (maxBytes !== undefined && Buffer.from(value, 'base64url').byteLength > maxBytes) {
    fail('too-large', `${label} exceeds ${String(maxBytes)} bytes`)
  }
  return value
}

/**
 * Decode canonical base64url text.
 * @param value - canonical base64url text.
 * @param label - field name for diagnostics.
 * @param maxBytes - optional decoded size cap.
 * @returns the decoded bytes.
 */
export function decodeBase64Url(value: string, label: string, maxBytes?: number): Uint8Array {
  if (!isBase64Url(value)) fail('malformed', `${label} must be canonical base64url`)
  const decoded = Buffer.from(value, 'base64url')
  if (maxBytes !== undefined && decoded.byteLength > maxBytes) {
    fail('too-large', `${label} exceeds ${String(maxBytes)} bytes`)
  }
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength)
}

/**
 * Encode bytes as canonical base64url text.
 * @param bytes - bytes to encode.
 * @returns base64url text without padding.
 */
export function encodeBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url')
}

function jsonValue(value: unknown, depth: number, label: string): JsonValue {
  if (depth > 16) fail('malformed', `${label} is nested too deeply`)
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('malformed', `${label} contains a non-finite number`)
    return value
  }
  if (Array.isArray(value)) return value.map(item => jsonValue(item, depth + 1, label))
  if (isRecord(value)) {
    const result: Record<string, JsonValue> = {}
    for (const [key, item] of Object.entries(value)) {
      if (key.length > 256) fail('malformed', `${label} has an oversized key`)
      result[key] = jsonValue(item, depth + 1, label)
    }
    return result
  }
  fail('malformed', `${label} is not JSON`)
}

/**
 * Validate a stream header object.
 * @param value - candidate header.
 * @param label - field name for diagnostics.
 * @returns the validated header.
 */
export function parseJsonObject(value: unknown, label = 'header'): JsonObject {
  if (!isRecord(value)) fail('malformed', `${label} must be an object`)
  const parsed = jsonValue(value, 0, label)
  if (!isRecord(parsed)) fail('malformed', `${label} must be an object`)
  const size = Buffer.byteLength(JSON.stringify(parsed), 'utf8')
  if (size > MAX_HEADER_BYTES) fail('too-large', `${label} exceeds ${String(MAX_HEADER_BYTES)} bytes`)
  return parsed
}

function parseDeviceSummary(value: unknown): RelayDeviceSummary {
  const raw = record(value, 'device')
  exactKeys(raw, ['deviceId', 'name', 'role'], ['inviter'], 'device')
  const deviceId = deviceIdField(raw.deviceId, 'device.deviceId')
  const name = stringField(raw.name, 'device.name', 1, MAX_DEVICE_NAME_LENGTH)
  const role = roleField(raw.role, 'device.role')
  if (raw.inviter === undefined) return { deviceId, name, role }
  return { deviceId, name, role, inviter: deviceIdField(raw.inviter, 'device.inviter') }
}

function parseClientFrameObject(raw: Record<string, unknown>): RelayClientFrame {
  const type = raw.type
  if (typeof type !== 'string') fail('malformed', 'frame type must be a string')
  switch (type) {
    case 'signin': {
      exactKeys(raw, ['type', 'deviceId', 'name', 'ed25519Public', 'signature'], ['ticket', 'enrol', 'card', 'hmac'], 'signin')
      const deviceId = deviceIdField(raw.deviceId, 'signin.deviceId')
      const name = stringField(raw.name, 'signin.name', 1, MAX_DEVICE_NAME_LENGTH)
      const ed25519Public = base64UrlField(raw.ed25519Public, 'signin.ed25519Public', 32)
      const signature = base64UrlField(raw.signature, 'signin.signature', 64)
      const ticket = raw.ticket === undefined ? undefined : base64UrlField(raw.ticket, 'signin.ticket', undefined, 256)
      if (ticket !== undefined && ticket.length === 0) fail('malformed', 'signin.ticket must not be empty')
      const hasEnrol = raw.enrol !== undefined || raw.card !== undefined || raw.hmac !== undefined
      if (!hasEnrol) {
        return {
          type,
          deviceId,
          name,
          ed25519Public,
          signature,
          ...(ticket === undefined ? {} : { ticket }),
        }
      }
      if (ticket !== undefined) fail('malformed', 'signin cannot carry both ticket and enrol')
      const enrol = base64UrlField(raw.enrol, 'signin.enrol', 32)
      const hmac = base64UrlField(raw.hmac, 'signin.hmac', 32)
      if (typeof raw.card !== 'string' || raw.card.length === 0 || raw.card.length > MAX_ENROL_CARD_BYTES) {
        fail('malformed', 'signin.card is out of range')
      }
      if (/[\u0000-\u001f\u007f]/u.test(raw.card)) fail('malformed', 'signin.card contains control characters')
      return { type, deviceId, name, ed25519Public, signature, enrol, card: raw.card, hmac }
    }
    case 'send': {
      exactKeys(raw, ['type', 'to', 'payload'], [], 'send')
      const to = deviceIdField(raw.to, 'send.to')
      const payload = base64UrlField(raw.payload, 'send.payload', undefined, MAX_FRAME_BYTES)
      if (payload.length === 0) fail('malformed', 'send.payload must not be empty')
      return { type, to, payload }
    }
    case 'ping':
    case 'pong': {
      exactKeys(raw, ['type'], [], type)
      return { type }
    }
    case 'device.list': {
      exactKeys(raw, ['type', 'requestId'], [], type)
      return { type, requestId: requestIdField(raw.requestId, 'device.list.requestId') }
    }
    case 'ticket.create':
    case 'device.add': {
      exactKeys(raw, ['type', 'requestId', 'deviceId', 'name', 'ed25519Public'], [], type)
      return {
        type,
        requestId: requestIdField(raw.requestId, `${type}.requestId`),
        deviceId: deviceIdField(raw.deviceId, `${type}.deviceId`),
        name: stringField(raw.name, `${type}.name`, 1, MAX_DEVICE_NAME_LENGTH),
        ed25519Public: base64UrlField(raw.ed25519Public, `${type}.ed25519Public`, 32),
      }
    }
    case 'device.remove': {
      exactKeys(raw, ['type', 'requestId', 'deviceId'], [], type)
      return {
        type,
        requestId: requestIdField(raw.requestId, 'device.remove.requestId'),
        deviceId: deviceIdField(raw.deviceId, 'device.remove.deviceId'),
      }
    }
    case 'enrol.create': {
      exactKeys(raw, ['type', 'requestId', 'hash', 'expiresAt'], [], type)
      return {
        type,
        requestId: requestIdField(raw.requestId, 'enrol.create.requestId'),
        hash: base64UrlField(raw.hash, 'enrol.create.hash', 32),
        expiresAt: safeIntegerField(raw.expiresAt, 'enrol.create.expiresAt', 0, Number.MAX_SAFE_INTEGER),
      }
    }
    case 'enrol.confirm': {
      exactKeys(raw, ['type', 'requestId', 'accept'], ['code'], type)
      if (typeof raw.accept !== 'boolean') fail('malformed', 'enrol.confirm.accept must be a boolean')
      const code = raw.code === undefined ? undefined : stringField(raw.code, 'enrol.confirm.code', 1, 64)
      if (code !== undefined && !ERROR_CODE.test(code)) fail('malformed', 'enrol.confirm.code is invalid')
      return {
        type,
        requestId: requestIdField(raw.requestId, 'enrol.confirm.requestId'),
        accept: raw.accept,
        ...(code === undefined ? {} : { code }),
      }
    }
    default:
      fail('unknown-type', `unknown client frame type ${type}`)
  }
}

function parseServerFrameObject(raw: Record<string, unknown>): RelayServerFrame {
  const type = raw.type
  if (typeof type !== 'string') fail('malformed', 'frame type must be a string')
  switch (type) {
    case 'challenge': {
      exactKeys(raw, ['type', 'challenge'], ['protocol'], 'challenge')
      const protocol = raw.protocol === undefined ? undefined : safeIntegerField(raw.protocol, 'challenge.protocol', 1, 100)
      return {
        type,
        challenge: base64UrlField(raw.challenge, 'challenge.challenge', 32),
        ...(protocol === undefined ? {} : { protocol }),
      }
    }
    case 'welcome': {
      exactKeys(raw, ['type', 'deviceId', 'role'], [], 'welcome')
      return {
        type,
        deviceId: deviceIdField(raw.deviceId, 'welcome.deviceId'),
        role: roleField(raw.role, 'welcome.role'),
      }
    }
    case 'recv': {
      exactKeys(raw, ['type', 'from', 'payload'], [], 'recv')
      const from = deviceIdField(raw.from, 'recv.from')
      const payload = base64UrlField(raw.payload, 'recv.payload', undefined, MAX_FRAME_BYTES)
      if (payload.length === 0) fail('malformed', 'recv.payload must not be empty')
      return { type, from, payload }
    }
    case 'ping':
    case 'pong': {
      exactKeys(raw, ['type'], [], type)
      return { type }
    }
    case 'error': {
      exactKeys(raw, ['type', 'code', 'message'], ['to', 'requestId'], 'error')
      if (typeof raw.code !== 'string' || !ERROR_CODE.test(raw.code)) fail('malformed', 'error.code is invalid')
      const message = stringField(raw.message, 'error.message', 0, MAX_REASON_LENGTH)
      const to = raw.to === undefined ? undefined : deviceIdField(raw.to, 'error.to')
      const requestId = raw.requestId === undefined ? undefined : requestIdField(raw.requestId, 'error.requestId')
      return {
        type,
        code: raw.code,
        message,
        ...(to === undefined ? {} : { to }),
        ...(requestId === undefined ? {} : { requestId }),
      }
    }
    case 'ticket': {
      exactKeys(raw, ['type', 'requestId', 'ticket', 'expiresAt'], [], 'ticket')
      const ticket = base64UrlField(raw.ticket, 'ticket.ticket', undefined, 256)
      if (ticket.length === 0) fail('malformed', 'ticket.ticket must not be empty')
      return {
        type,
        requestId: requestIdField(raw.requestId, 'ticket.requestId'),
        ticket,
        expiresAt: safeIntegerField(raw.expiresAt, 'ticket.expiresAt', 0, Number.MAX_SAFE_INTEGER),
      }
    }
    case 'device-added':
    case 'device-removed': {
      exactKeys(raw, ['type', 'requestId', 'deviceId'], [], type)
      return {
        type,
        requestId: requestIdField(raw.requestId, `${type}.requestId`),
        deviceId: deviceIdField(raw.deviceId, `${type}.deviceId`),
      }
    }
    case 'devices': {
      exactKeys(raw, ['type', 'requestId', 'devices'], [], 'devices')
      if (!Array.isArray(raw.devices) || raw.devices.length > MAX_DEVICE_LIST) fail('malformed', 'devices.devices is invalid')
      return {
        type,
        requestId: requestIdField(raw.requestId, 'devices.requestId'),
        devices: raw.devices.map(parseDeviceSummary),
      }
    }
    case 'enrol-created': {
      exactKeys(raw, ['type', 'requestId'], [], 'enrol-created')
      return { type, requestId: requestIdField(raw.requestId, 'enrol-created.requestId') }
    }
    case 'enrol.claim': {
      exactKeys(raw, ['type', 'requestId', 'hash', 'deviceId', 'name', 'ed25519Public', 'card', 'hmac'], [], 'enrol.claim')
      if (typeof raw.card !== 'string' || raw.card.length === 0 || raw.card.length > MAX_ENROL_CARD_BYTES) {
        fail('malformed', 'enrol.claim.card is out of range')
      }
      if (/[\u0000-\u001f\u007f]/u.test(raw.card)) fail('malformed', 'enrol.claim.card contains control characters')
      return {
        type,
        requestId: requestIdField(raw.requestId, 'enrol.claim.requestId'),
        hash: base64UrlField(raw.hash, 'enrol.claim.hash', 32),
        deviceId: deviceIdField(raw.deviceId, 'enrol.claim.deviceId'),
        name: stringField(raw.name, 'enrol.claim.name', 1, MAX_DEVICE_NAME_LENGTH),
        ed25519Public: base64UrlField(raw.ed25519Public, 'enrol.claim.ed25519Public', 32),
        card: raw.card,
        hmac: base64UrlField(raw.hmac, 'enrol.claim.hmac', 32),
      }
    }
    default:
      fail('unknown-type', `unknown server frame type ${type}`)
  }
}

function parseJsonText(raw: string, label: string): Record<string, unknown> {
  if (typeof raw !== 'string') fail('malformed', `${label} must be text`)
  if (Buffer.byteLength(raw, 'utf8') > MAX_FRAME_BYTES) fail('too-large', `${label} exceeds ${String(MAX_FRAME_BYTES)} bytes`)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    fail('malformed', `${label} is not JSON`)
  }
  return record(parsed, label)
}

/**
 * Parse one client-to-relay frame.
 * @param raw - JSON text received from a device.
 * @returns the validated frame.
 * @throws RelayProtocolError on malformed, unknown, or oversized input.
 */
export function parseClientFrame(raw: string): RelayClientFrame {
  return parseClientFrameObject(parseJsonText(raw, 'client frame'))
}

/**
 * Parse one relay-to-client frame.
 * @param raw - JSON text received from the relay.
 * @returns the validated frame.
 * @throws RelayProtocolError on malformed, unknown, or oversized input.
 */
export function parseServerFrame(raw: string): RelayServerFrame {
  return parseServerFrameObject(parseJsonText(raw, 'server frame'))
}

/**
 * Serialize one relay frame.
 * @param frame - validated frame.
 * @returns JSON text.
 */
export function encodeRelayFrame(frame: RelayFrame): string {
  return JSON.stringify(frame)
}

function parseHandshakeObject(raw: Record<string, unknown>): LinkHandshakeFrame {
  const t = raw.t
  if (typeof t !== 'string') fail('malformed', 'handshake frame type must be a string')
  switch (t) {
    case 'hello': {
      exactKeys(raw, ['t', 'deviceId', 'eph'], [], 'hello')
      return {
        t,
        deviceId: deviceIdField(raw.deviceId, 'hello.deviceId'),
        eph: base64UrlField(raw.eph, 'hello.eph', 32),
      }
    }
    case 'hello-ack': {
      exactKeys(raw, ['t', 'deviceId', 'eph', 'sig'], [], 'hello-ack')
      return {
        t,
        deviceId: deviceIdField(raw.deviceId, 'hello-ack.deviceId'),
        eph: base64UrlField(raw.eph, 'hello-ack.eph', 32),
        sig: base64UrlField(raw.sig, 'hello-ack.sig', 64),
      }
    }
    case 'confirm': {
      exactKeys(raw, ['t', 'sig'], [], 'confirm')
      return { t, sig: base64UrlField(raw.sig, 'confirm.sig', 64) }
    }
    default:
      fail('unknown-type', `unknown handshake frame type ${t}`)
  }
}

/**
 * Encode one link handshake frame.
 * @param frame - handshake frame.
 * @returns wire bytes with the handshake tag.
 */
export function encodeLinkHandshake(frame: LinkHandshakeFrame): Uint8Array {
  const body = Buffer.from(JSON.stringify(frame), 'utf8')
  const out = new Uint8Array(1 + body.byteLength)
  out[0] = LINK_FRAME_HANDSHAKE
  out.set(body, 1)
  return out
}

/**
 * Decode one link handshake frame.
 * @param bytes - wire bytes.
 * @returns the validated handshake frame.
 */
export function decodeLinkHandshake(bytes: Uint8Array): LinkHandshakeFrame {
  if (bytes.byteLength < 2 || bytes[0] !== LINK_FRAME_HANDSHAKE) fail('malformed', 'not a handshake frame')
  if (bytes.byteLength > MAX_LINK_FRAME_BYTES) fail('too-large', 'handshake frame is too large')
  const text = Buffer.from(bytes.buffer, bytes.byteOffset + 1, bytes.byteLength - 1).toString('utf8')
  return parseHandshakeObject(parseJsonText(text, 'handshake frame'))
}

/**
 * Encode the header of one encrypted link frame.
 * @param linkId - 8-byte link identifier.
 * @param counter - per-direction frame counter.
 * @param ciphertext - AES-256-GCM ciphertext including the tag.
 * @returns wire bytes with the encrypted tag, link id, and counter.
 */
export function encodeLinkEncrypted(linkId: Uint8Array, counter: bigint, ciphertext: Uint8Array): Uint8Array {
  if (linkId.byteLength !== 8) fail('malformed', 'link id must be 8 bytes')
  if (counter < 0n || counter > 0xffff_ffff_ffff_ffffn) fail('malformed', 'link counter is out of range')
  if (ciphertext.byteLength < 16) fail('malformed', 'link ciphertext is truncated')
  if (1 + 8 + 8 + ciphertext.byteLength > MAX_LINK_FRAME_BYTES) fail('too-large', 'link frame is too large')
  const out = new Uint8Array(1 + 8 + 8 + ciphertext.byteLength)
  out[0] = LINK_FRAME_ENCRYPTED
  out.set(linkId, 1)
  let value = counter
  for (let index = 16; index >= 9; index -= 1) {
    out[index] = Number(value & 0xffn)
    value >>= 8n
  }
  out.set(ciphertext, 17)
  return out
}

/**
 * Decode the header of one encrypted link frame.
 * @param bytes - wire bytes.
 * @returns the link id, counter, and ciphertext.
 */
export function decodeLinkEncrypted(bytes: Uint8Array): {
  readonly linkId: Uint8Array
  readonly counter: bigint
  readonly ciphertext: Uint8Array
} {
  if (bytes.byteLength < 1 + 8 + 8 + 16 || bytes[0] !== LINK_FRAME_ENCRYPTED) fail('malformed', 'not an encrypted link frame')
  if (bytes.byteLength > MAX_LINK_FRAME_BYTES) fail('too-large', 'link frame is too large')
  const linkId = bytes.subarray(1, 9)
  let counter = 0n
  for (let index = 9; index <= 16; index += 1) {
    counter = (counter << 8n) | BigInt(bytes[index] ?? 0)
  }
  return { linkId, counter, ciphertext: bytes.subarray(17) }
}

/**
 * Read the link id from an encrypted frame without decrypting it.
 * @param bytes - wire bytes.
 * @returns the link id as lowercase hex, or undefined when the frame is not encrypted.
 */
export function readLinkId(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength < 1 + 8 + 8 + 16 || bytes[0] !== LINK_FRAME_ENCRYPTED) return undefined
  return Buffer.from(bytes.buffer, bytes.byteOffset + 1, 8).toString('hex')
}

function parseLinkMessageObject(raw: Record<string, unknown>): LinkMessage {
  const t = raw.t
  if (typeof t !== 'string') fail('malformed', 'link message type must be a string')
  switch (t) {
    case 'open': {
      exactKeys(raw, ['t', 'id', 'kind', 'header'], [], 'open')
      if (typeof raw.kind !== 'string' || !STREAM_KIND.test(raw.kind)) fail('malformed', 'open.kind is invalid')
      return {
        t,
        id: safeIntegerField(raw.id, 'open.id', 1, 0x7fff_ffff),
        kind: raw.kind,
        header: parseJsonObject(raw.header, 'open.header'),
      }
    }
    case 'data': {
      exactKeys(raw, ['t', 'id', 'data'], [], 'data')
      const data = base64UrlField(raw.data, 'data.data', undefined, MAX_CHUNK_BYTES)
      if (data.length === 0) fail('malformed', 'data.data must not be empty')
      return { t, id: safeIntegerField(raw.id, 'data.id', 1, 0x7fff_ffff), data }
    }
    case 'end': {
      exactKeys(raw, ['t', 'id'], [], 'end')
      return { t, id: safeIntegerField(raw.id, 'end.id', 1, 0x7fff_ffff) }
    }
    case 'cancel': {
      exactKeys(raw, ['t', 'id', 'reason'], [], 'cancel')
      return {
        t,
        id: safeIntegerField(raw.id, 'cancel.id', 1, 0x7fff_ffff),
        reason: stringField(raw.reason, 'cancel.reason', 0, MAX_REASON_LENGTH),
      }
    }
    case 'credit': {
      exactKeys(raw, ['t', 'id', 'n'], [], 'credit')
      return {
        t,
        id: safeIntegerField(raw.id, 'credit.id', 1, 0x7fff_ffff),
        n: safeIntegerField(raw.n, 'credit.n', 1, STREAM_WINDOW_BYTES),
      }
    }
    case 'close': {
      exactKeys(raw, ['t', 'reason'], [], 'close')
      return { t, reason: stringField(raw.reason, 'close.reason', 0, MAX_REASON_LENGTH) }
    }
    default:
      fail('unknown-type', `unknown link message type ${t}`)
  }
}

/**
 * Encode one link message as UTF-8 JSON.
 * @param message - validated link message.
 * @returns plaintext bytes.
 */
export function encodeLinkMessage(message: LinkMessage): Uint8Array {
  return new Uint8Array(Buffer.from(JSON.stringify(message), 'utf8'))
}

/**
 * Decode one link message from plaintext bytes.
 * @param bytes - decrypted plaintext.
 * @returns the validated link message.
 */
export function parseLinkMessage(bytes: Uint8Array): LinkMessage {
  if (bytes.byteLength > MAX_LINK_FRAME_BYTES) fail('too-large', 'link message is too large')
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')
  return parseLinkMessageObject(parseJsonText(text, 'link message'))
}

/**
 * Whether a device id is valid.
 * @param value - candidate id.
 * @returns true for a valid device id.
 */
export function isDeviceId(value: unknown): value is string {
  return typeof value === 'string' && DEVICE_ID.test(value)
}
