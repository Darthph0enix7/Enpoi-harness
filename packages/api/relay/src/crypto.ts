/**
 * Device identity primitives for the relay and encrypted link.
 *
 * These are the same X25519/Ed25519 JWK helpers used by the peer package's
 * connection crypto, kept local so the relay process has no harness package
 * dependency at runtime.
 *
 * @module @deepseek-ai/dsh-api-relay/crypto
 */

/* jscpd:ignore-start */
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  timingSafeEqual,
  verify,
  type KeyObject,
} from 'node:crypto'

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
 * Generate a fresh X25519/Ed25519 identity keypair.
 * @returns the generated keypair.
 */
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

/**
 * Sign arbitrary bytes with the identity Ed25519 key.
 * @param keys - signing device keys.
 * @param data - UTF-8 text to sign.
 * @returns base64url signature.
 */
export function signWithIdentity(keys: DeviceKeys, data: string): string {
  return sign(null, Buffer.from(data, 'utf8'), ed25519PrivateKey(keys)).toString('base64url')
}

/**
 * Verify a signature made by another device's Ed25519 identity key.
 * @param publicKey - signer Ed25519 public key, base64url.
 * @param data - UTF-8 text that was signed.
 * @param signature - base64url signature.
 * @returns true when the signature verifies.
 */
export function verifyWithIdentity(publicKey: string, data: string, signature: string): boolean {
  try {
    const sig = Buffer.from(signature, 'base64url')
    if (sig.byteLength !== 64) return false
    return verify(null, Buffer.from(data, 'utf8'), ed25519PublicKey(publicKey), sig)
  } catch {
    return false
  }
}

/**
 * Constant-time string comparison for bearer and key checks.
 * @param left - first string.
 * @param right - second string.
 * @returns true when both strings are byte-identical.
 */
export function safeEqualToken(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}
/* jscpd:ignore-end */
