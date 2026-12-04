/**
 * Stable device identity for symmetric pairing.
 *
 * The identity document lives at `$DSH_HOME/connections/identity.json` with
 * mode 0600. It is created on first use; the device id survives reinstall of
 * the pairing state and never changes for a home. Display name defaults to the
 * OS hostname and can be renamed without changing the id.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/identity
 */

import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { generateDeviceKeys, type DeviceKeys, type PublicKeys } from './crypto.ts'

/** Default connections state directory. */
export function defaultConnectionsDir(): string {
  return dshHomePath('connections')
}

/** Default identity document path. */
export function defaultIdentityPath(): string {
  return dshHomePath('connections', 'identity.json')
}

/** One device's persisted identity. */
export interface DeviceIdentity {
  readonly version: 1
  readonly deviceId: string
  readonly name: string
  readonly keys: DeviceKeys
  readonly createdAt: number
}

/** Device id accepted in filenames and wire fields. */
const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/u

/** Reject an id that cannot safely name a pair file. */
export function isDeviceId(value: unknown): value is string {
  return typeof value === 'string' && DEVICE_ID.test(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readKeys(value: unknown): DeviceKeys | undefined {
  if (!isRecord(value)) return undefined
  const fields = ['x25519Public', 'x25519Private', 'ed25519Public', 'ed25519Private'] as const
  for (const field of fields) {
    if (typeof value[field] !== 'string' || value[field].length === 0) return undefined
  }
  return {
    x25519Public: value.x25519Public as string,
    x25519Private: value.x25519Private as string,
    ed25519Public: value.ed25519Public as string,
    ed25519Private: value.ed25519Private as string,
  }
}

/**
 * Read one identity document.
 * @param path - identity JSON path.
 * @returns the validated identity, or undefined when the file is absent.
 * @throws when the document exists but does not parse or validate.
 */
export function readIdentity(path: string = defaultIdentityPath()): DeviceIdentity | undefined {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`connections identity ${path} is not valid JSON`)
  }
  if (!isRecord(parsed) || parsed.version !== 1) throw new Error(`connections identity ${path} must declare version: 1`)
  if (!isDeviceId(parsed.deviceId)) throw new Error(`connections identity ${path} has an invalid deviceId`)
  if (typeof parsed.name !== 'string' || parsed.name.length === 0) throw new Error(`connections identity ${path} has an invalid name`)
  const keys = readKeys(parsed.keys)
  if (keys === undefined) throw new Error(`connections identity ${path} has invalid keys`)
  if (typeof parsed.createdAt !== 'number' || !Number.isSafeInteger(parsed.createdAt)) {
    throw new Error(`connections identity ${path} has an invalid createdAt`)
  }
  return { version: 1, deviceId: parsed.deviceId, name: parsed.name, keys, createdAt: parsed.createdAt }
}

/** Persist one identity document atomically with mode 0600. */
export function writeIdentity(identity: DeviceIdentity, path: string = defaultIdentityPath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, `${JSON.stringify(identity, undefined, 2)}\n`, { mode: 0o600 })
  try { chmodSync(path, 0o600) } catch { /* best effort on platforms without POSIX modes */ }
}

/**
 * Load the identity, creating it on first use.
 * @param path - identity JSON path.
 * @param name - display name to use on creation; defaults to the hostname.
 * @returns the stable identity.
 */
export function ensureIdentity(path: string = defaultIdentityPath(), name?: string): DeviceIdentity {
  const existing = readIdentity(path)
  if (existing !== undefined) return existing
  const identity: DeviceIdentity = {
    version: 1,
    deviceId: randomUUID(),
    name: sanitizeName(name ?? hostname()) || 'this-device',
    keys: generateDeviceKeys(),
    createdAt: Date.now(),
  }
  writeIdentity(identity, path)
  return identity
}

/** Public half of one identity. */
export function identityPublicKeys(identity: DeviceIdentity): PublicKeys {
  return { x25519: identity.keys.x25519Public, ed25519: identity.keys.ed25519Public }
}

/**
 * Normalise a display name or alias.
 * @param name - raw device name.
 * @returns lowercase `[a-z0-9._-]` text; empty when nothing usable remains.
 */
export function sanitizeName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^[-._]+|[-._]+$/gu, '')
    .slice(0, 48)
}

/**
 * Pick a unique alias for a new pair without changing the local list.
 * @param desired - sanitized display name.
 * @param taken - aliases already in use.
 * @param deviceId - fallback discriminator.
 * @returns a unique alias.
 */
export function uniqueAlias(desired: string, taken: ReadonlySet<string>, deviceId: string): string {
  const base = sanitizeName(desired) || `device-${deviceId.slice(0, 8)}`
  if (!taken.has(base)) return base
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base}-${String(index)}`
    if (!taken.has(candidate)) return candidate
  }
  return `${base}-${deviceId.slice(0, 8)}`
}

/** Ensure the parent directory exists for a path (0600 files need 0700 parents). */
export function ensureDirFor(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
}
