/**
 * Shared pieces of the stick's local attach channel: the record written into
 * the run's temporary folder, the socket/pipe endpoint, and the password proof.
 *
 * The record carries no secret: only the process id, the stick data folder,
 * the workspace, and the endpoint. The host URL token never appears on disk.
 * The client proves the stick password by deriving the vault data key from
 * `key.json` and answering a random challenge with an HMAC; the password itself
 * never crosses the socket.
 * @module @deepseek-ai/dsh-usb/attach-protocol
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** Record file name inside the run's temporary folder. */
export const ATTACH_RECORD = 'attach.json'
/** Unix socket file name inside the run's temporary folder. */
export const ATTACH_SOCKET = 'attach.sock'
/** Record format version. */
export const ATTACH_VERSION = 1
/** Domain prefix of the challenge proof. */
export const ATTACH_PROOF_PREFIX = 'enpoi-attach:v1:'
/** Wrong proofs allowed inside one window before the channel locks. */
export const MAX_WRONG_ATTEMPTS = 5
/** Window for counting wrong proofs. */
export const WRONG_ATTEMPT_WINDOW_MS = 60_000
/** How long the channel refuses proofs after too many wrong ones. */
export const LOCKOUT_MS = 60_000

/** Endpoint the client connects to. */
export type AttachEndpoint =
  | { readonly kind: 'unix'; readonly path: string }
  | { readonly kind: 'pipe'; readonly name: string }

/** Record written into the run's temporary folder. No secrets. */
export interface AttachRecord {
  readonly version: typeof ATTACH_VERSION
  readonly pid: number
  readonly dataDir: string
  readonly workspace: string
  readonly endpoint: AttachEndpoint
  readonly uid?: number
  readonly startedAt: number
}

/** One discovered record and where it lives. */
export interface FoundAttachRecord {
  readonly record: AttachRecord
  readonly recordPath: string
  readonly tempFolder: string
}

/** Whether a process id is still in use; a foreign process counts as running. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/** Whether a path belongs to the current OS user (always true on Windows). */
export function ownedByCurrentUser(path: string): boolean {
  if (process.platform === 'win32') return true
  try {
    const uid = process.getuid?.()
    return uid === undefined || statSync(path).uid === uid
  } catch {
    return false
  }
}

/** Stable base for the run's temporary folder: short on macOS, TMPDIR elsewhere. */
export function defaultTempBase(): string {
  if (process.platform === 'darwin') {
    try {
      accessSync('/tmp', constants.W_OK)
      return '/tmp'
    } catch {
      // Fall through to the OS temporary directory.
    }
  }
  return tmpdir()
}

/** Every base a running instance may have used, so discovery survives a different TMPDIR. */
export function tempBases(): string[] {
  const bases = new Set<string>()
  const add = (path: string | undefined): void => {
    if (path === undefined || path === '') return
    try {
      if (existsSync(path)) bases.add(resolve(path))
    } catch {
      // Ignore an unreadable candidate.
    }
  }
  add(tmpdir())
  if (process.platform !== 'win32') add('/tmp')
  if (process.platform === 'darwin') {
    try {
      add(execFileSync('getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8', timeout: 2_000 }).trim())
    } catch {
      // getconf is optional.
    }
  }
  return [...bases]
}

/** HMAC proof of the data key over one challenge. */
export function attachProof(dataKey: Buffer, nonce: string): string {
  return createHmac('sha256', dataKey).update(`${ATTACH_PROOF_PREFIX}${nonce}`).digest('hex')
}

/** Constant-time check of a client proof. */
export function verifyAttachProof(dataKey: Buffer, nonce: string, proof: string): boolean {
  if (!/^[0-9a-f]{64}$/u.test(proof)) return false
  const expected = Buffer.from(attachProof(dataKey, nonce), 'hex')
  const actual = Buffer.from(proof, 'hex')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/** Fresh random challenge. */
export function newNonce(): string {
  return randomBytes(32).toString('hex')
}

/** Named pipe for one run on Windows. */
export function pipeNameFor(dataDir: string, pid: number): string {
  const hash = createHash('sha256').update(`${dataDir}\0${String(pid)}`).digest('hex').slice(0, 24)
  return `\\\\.\\pipe\\enpoi-stick-${hash}`
}

/** Whether a parsed value is a valid record. */
export function parseAttachRecord(value: unknown): AttachRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (raw.version !== ATTACH_VERSION) return undefined
  if (typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) return undefined
  if (typeof raw.dataDir !== 'string' || raw.dataDir === '') return undefined
  if (typeof raw.workspace !== 'string' || raw.workspace === '') return undefined
  if (typeof raw.startedAt !== 'number' || !Number.isFinite(raw.startedAt)) return undefined
  const endpoint = raw.endpoint
  if (typeof endpoint !== 'object' || endpoint === null || Array.isArray(endpoint)) return undefined
  const ep = endpoint as Record<string, unknown>
  if (ep.kind === 'unix' && typeof ep.path === 'string' && ep.path !== '') {
    return {
      version: ATTACH_VERSION,
      pid: raw.pid,
      dataDir: raw.dataDir,
      workspace: raw.workspace,
      endpoint: { kind: 'unix', path: ep.path },
      ...typeof raw.uid === 'number' ? { uid: raw.uid } : {},
      startedAt: raw.startedAt,
    }
  }
  if (ep.kind === 'pipe' && typeof ep.name === 'string' && ep.name !== '') {
    return {
      version: ATTACH_VERSION,
      pid: raw.pid,
      dataDir: raw.dataDir,
      workspace: raw.workspace,
      endpoint: { kind: 'pipe', name: ep.name },
      ...typeof raw.uid === 'number' ? { uid: raw.uid } : {},
      startedAt: raw.startedAt,
    }
  }
  return undefined
}

/** Whether the endpoint still exists. */
export function endpointExists(endpoint: AttachEndpoint): boolean {
  if (endpoint.kind === 'pipe') return process.platform === 'win32'
  try {
    return existsSync(endpoint.path)
  } catch {
    return false
  }
}

/** Read one record file, ignoring a missing or malformed one. */
export function readAttachRecord(recordPath: string): AttachRecord | undefined {
  try {
    return parseAttachRecord(JSON.parse(readFileSync(recordPath, 'utf8')))
  } catch {
    return undefined
  }
}

/** Find every live attach record in the candidate temporary bases. */
export function findAttachRecords(bases: readonly string[] = tempBases()): FoundAttachRecord[] {
  const found: FoundAttachRecord[] = []
  for (const base of bases) {
    let names: string[]
    try {
      names = readdirSync(base)
    } catch {
      continue
    }
    for (const name of names) {
      if (!/^enpoi-stick-\d+-/u.test(name)) continue
      const tempFolder = join(base, name)
      if (!ownedByCurrentUser(tempFolder)) continue
      const recordPath = join(tempFolder, ATTACH_RECORD)
      const record = readAttachRecord(recordPath)
      if (record === undefined) continue
      if (!pidAlive(record.pid)) continue
      if (!endpointExists(record.endpoint)) continue
      found.push({ record, recordPath, tempFolder })
    }
  }
  return found.sort((left, right) => right.record.startedAt - left.record.startedAt)
}

/** Find the live record for one stick data folder. */
export function findAttachRecord(dataDir: string, bases: readonly string[] = tempBases()): FoundAttachRecord | undefined {
  const wanted = resolve(dataDir)
  return findAttachRecords(bases).find(({ record }) => resolve(record.dataDir) === wanted)
}
