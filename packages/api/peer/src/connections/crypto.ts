/**
 * Cryptographic primitives for symmetric device pairing.
 *
 * Identity keys are X25519 (key agreement) and Ed25519 (request proof). A
 * pairing secret is derived from the X25519 shared secret with HKDF-SHA256 and
 * the invite nonce as salt; the two per-direction bearer tokens and the
 * transport sealing key are then derived with HKDF labels. LAN request bodies
 * are sealed with AES-256-GCM, a fresh per-message nonce, and an associated
 * data string binding the HTTP method, path, and pair id.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/crypto
 */

import type { ConnectionEndpoint } from '../types.ts'
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
  type KeyObject,
} from 'node:crypto'

/** Version byte carried by sealed envelopes; a future change rotates it. */
export const SEAL_VERSION = 1

/** Invite token prefix, complete with the separator before base64url payload. */
export const INVITE_PREFIX = 'enpoi-pair:v1:'

/** Replay window for sealed requests; older messages are refused. */
export const REPLAY_WINDOW_MS = 5 * 60 * 1000

/** One device identity keypair in raw base64url form. */
export interface DeviceKeys {
  /** X25519 public key, base64url (32 bytes). */
  readonly x25519Public: string
  /** X25519 private key, base64url (32 bytes); never leaves the host. */
  readonly x25519Private: string
  /** Ed25519 public key, base64url (32 bytes). */
  readonly ed25519Public: string
  /** Ed25519 private key, base64url (32 bytes); never leaves the host. */
  readonly ed25519Private: string
}

/** Public half of another device identity. */
export interface PublicKeys {
  readonly x25519: string
  readonly ed25519: string
}

/** Per-pair secrets derived on both sides. */
export interface PairSecrets {
  /** Secret used to seal LAN transport bodies (base64url 32 bytes). */
  readonly sealKey: string
  /** Bearer this device sends to the peer. */
  readonly outboundToken: string
  /** Bearer the peer sends to this device. */
  readonly inboundToken: string
}

const BASE64URL = /^[A-Za-z0-9_-]+$/u

function decodeKey(value: string, label: string, bytes = 32): Buffer {
  if (typeof value !== 'string' || !BASE64URL.test(value)) throw new Error(`${label} must be base64url`)
  const buffer = Buffer.from(value, 'base64url')
  if (buffer.byteLength !== bytes) throw new Error(`${label} must decode to ${String(bytes)} bytes`)
  if (buffer.toString('base64url') !== value) throw new Error(`${label} is not canonical base64url`)
  return buffer
}

/** Generate a fresh X25519/Ed25519 identity keypair. */
export function generateDeviceKeys(): DeviceKeys {
  const x = generateKeyPairSync('x25519')
  const e = generateKeyPairSync('ed25519')
  const xPub = x.publicKey.export({ format: 'jwk' })
  const xPriv = x.privateKey.export({ format: 'jwk' })
  const ePub = e.publicKey.export({ format: 'jwk' })
  const ePriv = e.privateKey.export({ format: 'jwk' })
  if (typeof xPub.x !== 'string' || typeof xPriv.d !== 'string'
    || typeof ePub.x !== 'string' || typeof ePriv.d !== 'string') {
    throw new Error('generated keypair is missing raw key material')
  }
  return {
    x25519Public: xPub.x,
    x25519Private: xPriv.d,
    ed25519Public: ePub.x,
    ed25519Private: ePriv.d,
  }
}

function x25519PublicKey(raw: string): KeyObject {
  return createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: raw }, format: 'jwk' })
}

function x25519PrivateKey(raw: string, publicKey: string): KeyObject {
  return createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', d: raw, x: publicKey }, format: 'jwk' })
}

function ed25519PublicKey(raw: string): KeyObject {
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw }, format: 'jwk' })
}

function ed25519PrivateKey(keys: DeviceKeys): KeyObject {
  return createPrivateKey({
    key: { kty: 'OKP', crv: 'Ed25519', d: keys.ed25519Private, x: keys.ed25519Public },
    format: 'jwk',
  })
}

/**
 * Derive the shared pairing secrets on both sides.
 * @param local - this device's identity.
 * @param peer - the other device's public keys.
 * @param nonce - single-use invite nonce; the only pairing salt.
 * @param localDeviceId - this device's stable id (direction naming).
 * @param peerDeviceId - the other device's stable id (direction naming).
 * @returns the sealing key and the two directional bearer tokens.
 */
export function derivePairSecrets(
  local: Pick<DeviceKeys, 'x25519Private' | 'x25519Public'>,
  peer: PublicKeys,
  nonce: string,
  localDeviceId: string,
  peerDeviceId: string,
): PairSecrets {
  const peerKey = x25519PublicKey(peer.x25519)
  const secret = diffieHellman({
    privateKey: x25519PrivateKey(local.x25519Private, local.x25519Public),
    publicKey: peerKey,
  })
  const salt = createHash('sha256').update(`enpoi-pair:${nonce}`, 'utf8').digest()
  const root = Buffer.from(hkdfSync('sha256', secret, salt, Buffer.from('enpoi-pair-v1', 'utf8'), 32))
  const sealKey = Buffer.from(hkdfSync('sha256', root, salt, Buffer.from('seal', 'utf8'), 32))
  const outbound = Buffer.from(hkdfSync(
    'sha256', root, salt, Buffer.from(`bearer:${localDeviceId}->${peerDeviceId}`, 'utf8'), 32,
  ))
  const inbound = Buffer.from(hkdfSync(
    'sha256', root, salt, Buffer.from(`bearer:${peerDeviceId}->${localDeviceId}`, 'utf8'), 32,
  ))
  return {
    sealKey: sealKey.toString('base64url'),
    outboundToken: outbound.toString('base64url'),
    inboundToken: inbound.toString('base64url'),
  }
}

/** Sign arbitrary bytes with the identity Ed25519 key. */
export function signWithIdentity(keys: DeviceKeys, data: string): string {
  return sign(null, Buffer.from(data, 'utf8'), ed25519PrivateKey(keys)).toString('base64url')
}

/** Verify a signature made by another device's Ed25519 identity key. */
export function verifyWithIdentity(publicKey: string, data: string, signature: string): boolean {
  try {
    const sig = Buffer.from(signature, 'base64url')
    if (sig.byteLength !== 64) return false
    return verify(null, Buffer.from(data, 'utf8'), ed25519PublicKey(publicKey), sig)
  } catch {
    return false
  }
}

/** Constant-time string comparison for bearer checks. */
export function safeEqualToken(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

/** Short human fingerprint shown on both confirmation screens. */
export function fingerprint(publicKeys: PublicKeys): string {
  const digest = createHash('sha256')
    .update(publicKeys.x25519, 'utf8')
    .update('\u0000', 'utf8')
    .update(publicKeys.ed25519, 'utf8')
    .digest('hex')
    .slice(0, 16)
  return `${digest.slice(0, 4)}-${digest.slice(4, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}`
}

/** One sealed envelope travelling over plain HTTP. */
export interface SealedEnvelope {
  readonly v: number
  readonly nonce: string
  readonly ts: number
  readonly ciphertext: string
}

/** Associated data for a request seal. */
export function requestAad(method: string, path: string, pairId: string): string {
  return `${method.toUpperCase()} ${path} ${pairId}`
}

/** Associated data for a response seal. */
export function responseAad(method: string, path: string, pairId: string): string {
  return `${method.toUpperCase()} ${path} ${pairId} res`
}

/**
 * Associated data binding one sealed `peer/follow` frame to its pair, mux
 * stream, and position. Binding the stream id prevents a frame from being
 * replayed into another generation, and the sequence number prevents reorder,
 * duplication, and cross-frame substitution even before the replay window sees
 * the nonce.
 * @param pairId - the calling device's pair id (the receiver looks it up).
 * @param streamId - the mux stream this frame belongs to.
 * @param seq - 1-based position within the stream.
 */
export function followAad(pairId: string, streamId: string, seq: number): string {
  return `FOLLOW ${pairId} ${streamId} ${String(seq)}`
}

/**
 * Seal one UTF-8 payload.
 * @param key - base64url 32-byte AES key.
 * @param plaintext - bytes to protect.
 * @param aad - associated data bound to method/path/pair.
 * @param now - message timestamp for the replay window.
 * @returns a JSON-safe envelope.
 */
export function seal(key: string, plaintext: Buffer | string, aad: string, now = Date.now()): SealedEnvelope {
  const keyBytes = decodeKey(key, 'seal key')
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', keyBytes, nonce)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const body = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext
  const ciphertext = Buffer.concat([cipher.update(body), cipher.final(), cipher.getAuthTag()])
  return { v: SEAL_VERSION, nonce: nonce.toString('base64url'), ts: now, ciphertext: ciphertext.toString('base64url') }
}

/**
 * Open one sealed envelope.
 * @param key - base64url 32-byte AES key.
 * @param envelope - parsed envelope from the wire.
 * @param aad - associated data the sender bound.
 * @returns the plaintext bytes.
 * @throws when the version, nonce, tag, or AAD do not verify.
 */
export function open(key: string, envelope: SealedEnvelope, aad: string): Buffer {
  if (envelope.v !== SEAL_VERSION) {
    throw new Error('unsupported sealed envelope')
  }
  const keyBytes = decodeKey(key, 'seal key')
  const nonce = decodeKey(envelope.nonce, 'sealed nonce', 12)
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64url')
  if (ciphertext.byteLength < 16) throw new Error('sealed envelope is truncated')
  const body = ciphertext.subarray(0, ciphertext.byteLength - 16)
  const tag = ciphertext.subarray(ciphertext.byteLength - 16)
  const decipher = createDecipheriv('aes-256-gcm', keyBytes, nonce)
  decipher.setAAD(Buffer.from(aad, 'utf8'))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(body), decipher.final()])
}

/** Tracks seen nonces per pair and rejects duplicates or stale envelopes. */
export class ReplayWindow {
  private readonly seen = new Map<string, number>()

  /** @param windowMs - how long a nonce blocks a replay. */
  constructor(private readonly windowMs: number = REPLAY_WINDOW_MS) {}

  /**
   * Accept one envelope nonce once.
   * @param pairId - pair whose stream the nonce belongs to.
   * @param nonce - nonce from the sealed envelope.
   * @param ts - sender timestamp.
   * @param now - receiver clock.
   * @returns false for a duplicate, stale, or future-dated envelope.
   */
  accept(pairId: string, nonce: string, ts: number, now = Date.now()): boolean {
    if (!Number.isSafeInteger(ts) || Math.abs(now - ts) > this.windowMs) return false
    this.prune(now)
    const key = `${pairId}\u0000${nonce}`
    if (this.seen.has(key)) return false
    this.seen.set(key, now)
    return true
  }

  private prune(now: number): void {
    for (const [key, at] of this.seen) {
      if (now - at > this.windowMs) this.seen.delete(key)
    }
  }
}

/** Endpoint kind used for failover ordering. */
export type ConnectionEndpointKind = 'tailnet' | 'lan' | 'loopback' | 'last-known'

const KIND_ORDER: Readonly<Record<ConnectionEndpointKind, number>> = {
  tailnet: 0,
  lan: 1,
  'last-known': 2,
  loopback: 3,
}

/**
 * Rank reachable endpoints tailnet → LAN → last known.
 * @param endpoints - advertised addresses.
 * @param reachable - optional reachability snapshot by URL.
 * @returns a stable new array; duplicate URLs keep their first rank.
 */
export function rankEndpoints(
  endpoints: readonly ConnectionEndpoint[],
  reachable: Readonly<Record<string, boolean>> = {},
): readonly ConnectionEndpoint[] {
  const seen = new Set<string>()
  return endpoints
    .filter(endpoint => /^https?:\/\//u.test(endpoint.url))
    .filter(endpoint => reachable[endpoint.url] !== false)
    .filter((endpoint) => {
      if (seen.has(endpoint.url)) return false
      seen.add(endpoint.url)
      return true
    })
    .sort((left, right) => KIND_ORDER[left.kind] - KIND_ORDER[right.kind])
}

/** Encode an invite token from its payload. */
export function encodeInvite(payload: object): string {
  return `${INVITE_PREFIX}${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`
}

/**
 * Decode an invite token without trusting any field.
 * @param token - `enpoi-pair:v1:<base64url>` text, whitespace tolerated.
 * @returns the parsed object.
 * @throws when the prefix or JSON shape is wrong.
 */
export function decodeInvite(token: string): Record<string, unknown> {
  const trimmed = token.trim()
  if (!trimmed.startsWith(INVITE_PREFIX)) throw new Error('invite must start with enpoi-pair:v1:')
  const raw = trimmed.slice(INVITE_PREFIX.length)
  if (!BASE64URL.test(raw)) throw new Error('invite payload is not base64url')
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw new Error('invite payload is not JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invite payload must be an object')
  return parsed as Record<string, unknown>
}

/** Default invite lifetime. */
export const INVITE_TTL_MS = 10 * 60 * 1000
