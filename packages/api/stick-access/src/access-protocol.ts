/**
 * Strict codec for the `access` link stream.
 *
 * The stick opens one `access` stream whose header reports the PC. The owner
 * answers with newline-delimited JSON messages: `waiting`, `approved` with the
 * signed grant, `refused`, or `revoked`. The comparison code is never sent.
 * Unknown fields, wrong types, control characters, and oversized payloads are
 * refused.
 *
 * @module @deepseek-ai/dsh-api-stick-access/access-protocol
 */

import { isBase64Url, type JsonObject } from '@deepseek-ai/dsh-api-relay/protocol'
import type { LinkStream } from '@deepseek-ai/dsh-api-relay/link'
import { parseSignedGrant, type SignedGrant } from './grant.ts'
import { sanitizeDisplayText } from './text.ts'

/** Stream kind used for the access request and its answers. */
export const ACCESS_STREAM_KIND = 'access'

/** Maximum serialized access header size in bytes. */
export const MAX_ACCESS_HEADER_BYTES = 8 * 1024

/** Maximum size of one access message line in bytes. */
export const MAX_ACCESS_MESSAGE_BYTES = 16 * 1024

/** Maximum PC name length. */
export const MAX_PC_NAME_LENGTH = 128

/** Maximum system name length. */
export const MAX_SYSTEM_LENGTH = 64

/** Maximum user name length. */
export const MAX_USER_LENGTH = 128

/** Maximum machine id length. */
export const MAX_MACHINE_ID_LENGTH = 128

/** Maximum software version length. */
export const MAX_SOFTWARE_VERSION_LENGTH = 64

/** Maximum machine id error length. */
export const MAX_MACHINE_ID_ERROR_LENGTH = 256

/** Maximum revoke reason length. */
export const MAX_REVOKE_REASON_LENGTH = 64

/** PC facts reported by the stick in the access stream header. */
export interface AccessRequestHeader {
  readonly pcName: string
  readonly system: string
  readonly user: string
  readonly machineId: string | null
  readonly machineIdError?: string
  readonly softwareVersion: string
}

/** Owner answer sent on the access stream. */
export type AccessMessage =
  | { readonly type: 'waiting' }
  | { readonly type: 'approved'; readonly grant: SignedGrant }
  | { readonly type: 'refused' }
  | { readonly type: 'revoked'; readonly reason?: string }

/** Stick message sent on the access stream after the grant is verified. */
export type StickAccessMessage = { readonly type: 'credential'; readonly token: string }

/** Structured access protocol failure. */
export class AccessProtocolError extends Error {
  /** Stable machine-readable failure code. */
  readonly code: 'malformed' | 'unknown-field' | 'missing-field' | 'too-large' | 'invalid-value'

  /**
   * @param code - stable failure code.
   * @param message - human-readable detail.
   */
  constructor(code: AccessProtocolError['code'], message: string) {
    super(message)
    this.name = 'AccessProtocolError'
    this.code = code
  }
}

function fail(code: AccessProtocolError['code'], message: string): never {
  throw new AccessProtocolError(code, message)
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

/**
 * Remove control characters, trim, and bound one text field.
 * @param value - raw text.
 * @param max - maximum length.
 * @returns sanitized text.
 */
export function sanitizeText(value: string, max: number): string {
  return sanitizeDisplayText(value, max)
}

function textField(value: unknown, label: string, max: number, allowEmpty: boolean): string {
  if (typeof value !== 'string') fail('malformed', `${label} must be a string`)
  const cleaned = sanitizeText(value, max)
  if (!allowEmpty && cleaned.length === 0) fail('invalid-value', `${label} must not be empty`)
  return cleaned
}

/**
 * Validate and sanitize an access request header.
 * @param value - candidate header object.
 * @returns the validated header.
 */
export function parseAccessHeader(value: unknown): AccessRequestHeader {
  if (!isRecord(value)) fail('malformed', 'access header must be an object')
  exactKeys(value, ['pcName', 'system', 'user', 'machineId', 'softwareVersion'], ['machineIdError'], 'access header')
  const size = Buffer.byteLength(JSON.stringify(value), 'utf8')
  if (size > MAX_ACCESS_HEADER_BYTES) fail('too-large', `access header exceeds ${String(MAX_ACCESS_HEADER_BYTES)} bytes`)
  let machineId: string | null
  if (value.machineId === null) machineId = null
  else machineId = textField(value.machineId, 'access header.machineId', MAX_MACHINE_ID_LENGTH, false)
  const machineIdError = value.machineIdError === undefined
    ? undefined
    : textField(value.machineIdError, 'access header.machineIdError', MAX_MACHINE_ID_ERROR_LENGTH, true)
  return {
    pcName: textField(value.pcName, 'access header.pcName', MAX_PC_NAME_LENGTH, false),
    system: textField(value.system, 'access header.system', MAX_SYSTEM_LENGTH, false),
    user: textField(value.user, 'access header.user', MAX_USER_LENGTH, false),
    machineId,
    ...(machineIdError === undefined ? {} : { machineIdError }),
    softwareVersion: textField(value.softwareVersion, 'access header.softwareVersion', MAX_SOFTWARE_VERSION_LENGTH, false),
  }
}

/**
 * Encode an access request header as a stream header object.
 * @param header - PC facts.
 * @returns the sanitized JSON object.
 */
export function encodeAccessHeader(header: AccessRequestHeader): JsonObject {
  const parsed = parseAccessHeader(header)
  return {
    pcName: parsed.pcName,
    system: parsed.system,
    user: parsed.user,
    machineId: parsed.machineId,
    ...(parsed.machineIdError === undefined ? {} : { machineIdError: parsed.machineIdError }),
    softwareVersion: parsed.softwareVersion,
  }
}

/**
 * Validate one owner answer message.
 * @param value - candidate message object.
 * @returns the validated message.
 */
export function parseAccessMessage(value: unknown): AccessMessage {
  if (!isRecord(value)) fail('malformed', 'access message must be an object')
  const type = value.type
  if (typeof type !== 'string') fail('malformed', 'access message type must be a string')
  switch (type) {
    case 'waiting':
      exactKeys(value, ['type'], [], 'waiting')
      return { type: 'waiting' }
    case 'refused':
      exactKeys(value, ['type'], [], 'refused')
      return { type: 'refused' }
    case 'approved':
      exactKeys(value, ['type', 'grant'], [], 'approved')
      return { type: 'approved', grant: parseSignedGrant(value.grant) }
    case 'revoked': {
      exactKeys(value, ['type'], ['reason'], 'revoked')
      if (value.reason === undefined) return { type: 'revoked' }
      if (typeof value.reason !== 'string') fail('malformed', 'revoked.reason must be a string')
      if (value.reason.length > MAX_REVOKE_REASON_LENGTH) fail('invalid-value', 'revoked.reason is too long')
      if (/[\u0000-\u001f\u007f]/u.test(value.reason)) fail('invalid-value', 'revoked.reason contains control characters')
      return { type: 'revoked', reason: value.reason }
    }
    default:
      fail('invalid-value', `unknown access message type ${type}`)
  }
}

/**
 * Encode one owner answer as a newline-terminated JSON line.
 * @param message - validated message.
 * @returns UTF-8 bytes.
 */
export function encodeAccessMessage(message: AccessMessage): Uint8Array {
  const parsed = parseAccessMessage(message)
  const text = `${JSON.stringify(parsed)}\n`
  if (Buffer.byteLength(text, 'utf8') > MAX_ACCESS_MESSAGE_BYTES) {
    fail('too-large', `access message exceeds ${String(MAX_ACCESS_MESSAGE_BYTES)} bytes`)
  }
  return new Uint8Array(Buffer.from(text, 'utf8'))
}

/**
 * Send one owner answer on an access stream.
 * @param stream - open access stream.
 * @param message - validated message.
 */
export async function sendAccessMessage(stream: LinkStream, message: AccessMessage): Promise<void> {
  await stream.send(encodeAccessMessage(message))
}

/**
 * Read newline-delimited owner answers from an access stream.
 * @param stream - open access stream.
 * @returns an async iterator of validated messages.
 */
export async function* readAccessMessages(stream: LinkStream): AsyncGenerator<AccessMessage> {
  let pending: Uint8Array = new Uint8Array(0)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const parseLine = (bytes: Uint8Array): AccessMessage | undefined => {
    if (bytes.byteLength > MAX_ACCESS_MESSAGE_BYTES) {
      fail('too-large', `access message exceeds ${String(MAX_ACCESS_MESSAGE_BYTES)} bytes`)
    }
    let line: string
    try {
      line = decoder.decode(bytes)
    } catch {
      fail('malformed', 'access message is not valid UTF-8')
    }
    if (line.trim().length === 0) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      fail('malformed', 'access message is not JSON')
    }
    return parseAccessMessage(parsed)
  }
  for await (const chunk of stream) {
    const combined = new Uint8Array(pending.byteLength + chunk.byteLength)
    combined.set(pending)
    combined.set(chunk, pending.byteLength)
    pending = combined
    let start = 0
    for (let index = 0; index < pending.byteLength; index += 1) {
      if (pending[index] !== 0x0a) continue
      const message = parseLine(pending.subarray(start, index))
      start = index + 1
      if (message !== undefined) yield message
    }
    if (start > 0) pending = pending.slice(start)
    if (pending.byteLength > MAX_ACCESS_MESSAGE_BYTES) {
      fail('too-large', `access message exceeds ${String(MAX_ACCESS_MESSAGE_BYTES)} bytes`)
    }
  }
  if (pending.byteLength > 0) {
    const message = parseLine(pending)
    if (message !== undefined) yield message
  }
}


/**
 * Validate one stick message sent on the access stream.
 * @param value - candidate message object.
 * @returns the validated message.
 */
export function parseStickAccessMessage(value: unknown): StickAccessMessage {
  if (!isRecord(value)) fail('malformed', 'stick access message must be an object')
  const type = value.type
  if (typeof type !== 'string') fail('malformed', 'stick access message type must be a string')
  switch (type) {
    case 'credential':
      exactKeys(value, ['type', 'token'], [], 'credential')
      if (typeof value.token !== 'string' || !isBase64Url(value.token, 32)) {
        fail('invalid-value', 'credential.token must be a 32-byte base64url token')
      }
      return { type: 'credential', token: value.token }
    default:
      fail('invalid-value', `unknown stick access message type ${type}`)
  }
}

/**
 * Encode one stick message as a newline-terminated JSON line.
 * @param message - validated message.
 * @returns UTF-8 bytes.
 */
export function encodeStickAccessMessage(message: StickAccessMessage): Uint8Array {
  const parsed = parseStickAccessMessage(message)
  const text = `${JSON.stringify(parsed)}\n`
  if (Buffer.byteLength(text, 'utf8') > MAX_ACCESS_MESSAGE_BYTES) {
    fail('too-large', `stick access message exceeds ${String(MAX_ACCESS_MESSAGE_BYTES)} bytes`)
  }
  return new Uint8Array(Buffer.from(text, 'utf8'))
}

/**
 * Send one stick message on an access stream.
 * @param stream - open access stream.
 * @param message - validated message.
 */
export async function sendStickAccessMessage(stream: LinkStream, message: StickAccessMessage): Promise<void> {
  await stream.send(encodeStickAccessMessage(message))
}

/**
 * Read newline-delimited stick messages from an access stream.
 * @param stream - open access stream.
 * @returns an async iterator of validated messages.
 */
export async function* readStickAccessMessages(stream: LinkStream): AsyncGenerator<StickAccessMessage> {
  let pending: Uint8Array = new Uint8Array(0)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const parseLine = (bytes: Uint8Array): StickAccessMessage | undefined => {
    if (bytes.byteLength > MAX_ACCESS_MESSAGE_BYTES) {
      fail('too-large', `stick access message exceeds ${String(MAX_ACCESS_MESSAGE_BYTES)} bytes`)
    }
    let line: string
    try {
      line = decoder.decode(bytes)
    } catch {
      fail('malformed', 'stick access message is not valid UTF-8')
    }
    if (line.trim().length === 0) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      fail('malformed', 'stick access message is not JSON')
    }
    return parseStickAccessMessage(parsed)
  }
  for await (const chunk of stream) {
    const combined = new Uint8Array(pending.byteLength + chunk.byteLength)
    combined.set(pending)
    combined.set(chunk, pending.byteLength)
    pending = combined
    let start = 0
    for (let index = 0; index < pending.byteLength; index += 1) {
      if (pending[index] !== 0x0a) continue
      const message = parseLine(pending.subarray(start, index))
      start = index + 1
      if (message !== undefined) yield message
    }
    if (start > 0) pending = pending.slice(start)
    if (pending.byteLength > MAX_ACCESS_MESSAGE_BYTES) {
      fail('too-large', `stick access message exceeds ${String(MAX_ACCESS_MESSAGE_BYTES)} bytes`)
    }
  }
  if (pending.byteLength > 0) {
    const message = parseLine(pending)
    if (message !== undefined) yield message
  }
}
