/**
 * Pairing-file loading, strict validation, and created-session bindings.
 *
 * The pairing file (`~/.dsh/pairings.yaml`) is optional and operator-owned;
 * the built-in fleet list is gone, so `dsh update` never creates or restores
 * it (a legacy `# dsh-managed: true` file is moved to
 * `connections/pairs-backup/`). A malformed document fails loud at the first
 * load instead of degrading to an empty table. Created-session bindings live in a separate machine-written
 * document (`~/.dsh/peer-state.json`, 0600, atomic replacement).
 *
 * @module @deepseek-ai/dsh-api-peer/pairings
 */

import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { filesystemKeepsPrivateModes, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { brandString } from '@deepseek-ai/dsh-brand'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { SessionId as sessionIdOf } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { isLocalPeerCall, LOCAL_PEER_ALIAS } from './local-peer.ts'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { readIdentity } from './connections/identity.ts'
import type {
  PeerAlias,
  PeerBinding,
  PeerBindingsFile,
  PeerCreateDefaults,
  PeerDeviceName,
  PeerExposure,
  PeerJobLimits,
  PeerPairing,
  PeerPairingsFile,
  PeerRoutingPolicy,
  PeerSessionAccess,
  PeerTarget,
  PeerTargetResolved,
  PeerWorkerPolicy,
  PeerExecPolicy,
  RetiredPeerBinding,
} from './types.ts'
import { isRoutingPattern } from './routing-policy.ts'

/** Default watchdog before an orphaned peer turn is aborted (doc 69 §8). */
export const DEFAULT_WATCHDOG_MS = 15 * 60 * 1000

/** Default human-edited pairing document. */
export const DEFAULT_PAIRINGS_PATH = dshHomePath('pairings.yaml')

/** Default machine-written created-session binding document. */
export const DEFAULT_BINDINGS_PATH = dshHomePath('peer-state.json')

const EXPOSURES: readonly PeerExposure[] = ['answer-only', 'debug']
const SESSION_ACCESS: readonly PeerSessionAccess[] = ['none', 'shared', 'all']
const ALIAS_PATTERN = /^[A-Za-z0-9._-]+$/
const PRIVATE_MODE = 0o600
/** Distinct rejected-reload diagnostics one store reports before staying silent. */
const MAX_RELOAD_WARNINGS = 16
/** Longest rejection line a warning carries; parser detail stops at the first newline. */
const MAX_REJECTION_LINE = 300
const SCRYPT_N = 16_384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEY_BYTES = 32
const SCRYPT_SALT_BYTES = 16
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i
const DUMMY_SCRYPT_SALT = Buffer.from('dsh-peer-dummy-salt-0000', 'utf8')
const PROCESS_VERIFIED_CACHE_KEY = randomBytes(32)
const VERIFIED_CACHE_LIMIT = 256
const verifiedTokenCache = new Map<string, true>()

/**
 * Hash a plaintext pairing bearer token with scrypt and a random 16-byte salt.
 * @param token - plaintext bearer secret; never retained or logged.
 * @returns encoded credential hash in `scrypt$<salt>$<hash>` form.
 * @throws {@link PeerConfigError} when `token` is empty.
 */
export function hashPairingToken(token: string): string {
  if (typeof token !== 'string' || token.length === 0) {
    throw new PeerConfigError('pairing token must be a non-empty string')
  }
  const salt = randomBytes(SCRYPT_SALT_BYTES)
  const derived = scryptSync(token, salt, SCRYPT_KEY_BYTES, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  return `scrypt$${salt.toString('base64url')}$${derived.toString('base64url')}`
}

/**
 * Verify a presented bearer token against a stored `scrypt$...` or
 * `sha256$...` credential hash using constant-time comparison.
 * @param token - candidate bearer token from the request.
 * @param tokenHash - stored credential hash from the pairing entry.
 * @returns true only when `token` matches `tokenHash`.
 */
export function verifyPairingToken(token: string, tokenHash: string): boolean {
  if (typeof token !== 'string' || token.length === 0) return false
  if (tokenHash.startsWith('sha256$')) {
    const hex = tokenHash.slice('sha256$'.length)
    if (!SHA256_HEX_PATTERN.test(hex)) return false
    const expected = Buffer.from(hex, 'hex')
    const actual = createHash('sha256').update(token, 'utf8').digest()
    return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected)
  }
  const parsed = parseScryptHash(tokenHash)
  if (parsed === undefined) return false
  const cacheKey = `${tokenHash}\u0000${createHmac('sha256', PROCESS_VERIFIED_CACHE_KEY).update(token, 'utf8').digest('hex')}`
  if (verifiedTokenCache.has(cacheKey)) return true
  const actual = scryptSync(token, parsed.salt, SCRYPT_KEY_BYTES, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  if (actual.byteLength !== parsed.hash.byteLength || !timingSafeEqual(actual, parsed.hash)) return false
  verifiedTokenCache.set(cacheKey, true)
  if (verifiedTokenCache.size > VERIFIED_CACHE_LIMIT) {
    const oldest = verifiedTokenCache.keys().next().value
    if (oldest !== undefined) verifiedTokenCache.delete(oldest)
  }
  return true
}

/**
 * Compare a presented relay proof header with the expected per-attachment value
 * in constant time.
 * @param expected - proof value registered for the ephemeral pairing.
 * @param actual - proof header value from the request.
 * @returns true only when both are non-empty and equal.
 */
export function verifyRelayProof(expected: string | undefined, actual: string | undefined): boolean {
  if (expected === undefined || actual === undefined || expected.length === 0 || actual.length === 0) return false
  const left = Buffer.from(expected, 'utf8')
  const right = Buffer.from(actual, 'utf8')
  return left.byteLength === right.byteLength && timingSafeEqual(left, right)
}

/**
 * Perform dummy scrypt work so missing-alias probes do not leak alias existence
 * through response timing.
 * @param token - candidate bearer token from the request.
 */
export function dummyVerifyToken(token: string): void {
  const actual = scryptSync(token, DUMMY_SCRYPT_SALT, SCRYPT_KEY_BYTES, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  timingSafeEqual(actual, actual)
}

/**
 * Extract the bearer secret from an HTTP `Authorization` header value.
 * @param header - raw `Authorization` header string.
 * @returns the non-empty bearer token, or `undefined` when absent or malformed.
 */
export function parseBearerAuthorization(header: string | undefined): string | undefined {
  if (typeof header !== 'string') return undefined
  const match = /^Bearer[ \t]+([^\s]+)[ \t]*$/i.exec(header)
  return match?.[1]
}

function parseScryptHash(value: string): { readonly salt: Buffer; readonly hash: Buffer } | undefined {
  const parts = value.split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt') return undefined
  const saltPart = parts[1]
  const hashPart = parts[2]
  if (saltPart === undefined || hashPart === undefined
    || !BASE64URL_PATTERN.test(saltPart) || !BASE64URL_PATTERN.test(hashPart)) {
    return undefined
  }
  const salt = Buffer.from(saltPart, 'base64url')
  const hash = Buffer.from(hashPart, 'base64url')
  if (salt.toString('base64url') !== saltPart || hash.toString('base64url') !== hashPart) return undefined
  if (salt.byteLength < SCRYPT_SALT_BYTES || hash.byteLength !== SCRYPT_KEY_BYTES) return undefined
  return { salt, hash }
}

function isValidTokenHash(value: string): boolean {
  if (value.startsWith('sha256$')) return SHA256_HEX_PATTERN.test(value.slice('sha256$'.length))
  return parseScryptHash(value) !== undefined
}

/** A pairing document that cannot be trusted to describe this host's exposure. */
export class PeerConfigError extends Error {
  /** @param message - correction-oriented diagnostic naming the offending field. */
  constructor(message: string) {
    super(message)
    this.name = 'PeerConfigError'
  }
}

/** One resolved pairing plus the session it binds on this host. */
export interface ResolvedPeerPairing {
  readonly pairing: PeerPairing
  readonly sessionId: SessionId
  /** Control scope (`debug` = full control, kept for wire compatibility). */
  readonly exposure: PeerExposure
  /** Transparency opt-in, default false. Gates the debug read surface. */
  readonly debug: boolean
  readonly device: PeerDeviceName
}

/** Optional host wiring for {@link PeerPairingsStore}. */
export interface PeerPairingsStoreOptions {
  /**
   * Sink for one bounded warning per distinct rejected reload; the host passes
   * `ctx.logger.warn`. A rejected reload keeps the previous valid snapshot, so
   * without a sink the failure is silent. The message stops at the first
   * newline and is length-capped, so a YAML parser's code frame never reaches
   * the log.
   */
  readonly onConfigError?: (message: string) => void
  /**
   * Sink for one-time security warnings at load, such as a pairing declaring
   * `insecure: true`.
   */
  readonly onWarning?: (message: string) => void
  /**
   * Directory of user-owned symmetric pair entries; each `*.yaml` validates as
   * a one-entry pairing document and is merged over the fleet-rendered file.
   * Defaults to `$DSH_HOME/connections/pairs`.
   */
  readonly pairsDir?: string
}

/**
 * Add the synthetic in-process `self` pairing when handling a local peer call.
 * It carries full control (debug exposure, `all` session discovery, an
 * unrestricted create block) with transparency debug surfaces still off, and
 * it exists only for the duration of a {@link withLocalPeer} call.
 * @param loaded - the on-disk pairing snapshot.
 * @returns the snapshot, plus the local pairing inside a local peer call.
 */
function withLocalPairing(loaded: LoadedPeerPairings): LoadedPeerPairings {
  if (!isLocalPeerCall()) return loaded
  if (loaded.pairings.some(pairing => pairing.alias === LOCAL_PEER_ALIAS)) return loaded
  const local: PeerPairing = {
    alias: brandString<PeerAlias>(LOCAL_PEER_ALIAS),
    peer: loaded.device,
    exposure: 'debug',
    debug: false,
    sessionAccess: 'all',
    create: {},
    settings: 'allowed',
    // In-process operator self: the caller's own Jarvis policy still bounds
    // paths, while a remote wire caller can never assert the local marker.
    allowedWorkspaces: ['*'],
  }
  return { ...loaded, pairings: [...loaded.pairings, local] }
}

/** Options for an in-memory pairing that exists only while its owner keeps it. */
export interface EphemeralPairingOptions {
  /** Per-attachment relay proof header value required for this pairing. */
  readonly relayProof?: string
}

interface EphemeralPairingEntry {
  pairing: PeerPairing
  readonly relayProof?: string
  /** Ends every call of this pairing; aborted only when the pairing is removed. */
  readonly accessAbort: AbortController
  execAbort: AbortController
}

/** Loaded pairing document plus its created-session bindings. */
export interface LoadedPeerPairings {
  readonly device: PeerDeviceName
  readonly watchdogMs: number
  readonly pairings: readonly PeerPairing[]
  readonly bindings: Readonly<Record<string, PeerBinding>>
}

/**
 * Read, validate, and cache the pairing and binding documents behind one host.
 * Validation runs on every reload; a change that breaks the schema throws and
 * keeps the previous valid snapshot in place until the file is corrected.
 */
export class PeerPairingsStore {
  /** Absolute pairing-file path; optional and operator-owned (the built-in fleet list is gone). */
  readonly pairingsPath: string
  /** Absolute created-session binding path owned exclusively by this module. */
  readonly bindingsPath: string
  /** User-owned symmetric pair directory merged over the fleet document. */
  readonly pairsDir: string

  private snapshot: LoadedPeerPairings | undefined
  private pairingStamp: { mtimeMs: number; size: number } | undefined
  private pairsStamp: number | undefined
  /** Fleet rows already copied to the backup file; avoids re-reading it on every reload. */
  private readonly backedUpFleetRows = new Set<string>()
  private writeChain: Promise<void> = Promise.resolve()
  private readonly rejected = new Set<string>()
  private readonly warnedInsecure = new Set<string>()
  private readonly warnedUnauthedLegacy = new Set<string>()
  private warnedWorldReadable = false
  private readonly ephemeral = new Map<string, EphemeralPairingEntry>()
  private readonly ephemeralRemovedListeners = new Set<(alias: string, pairing: PeerPairing) => void>()

  /**
   * @param pairingsPath - pairing document path; defaults to `~/.dsh/pairings.yaml`.
   * @param bindingsPath - binding document path; defaults to `~/.dsh/peer-state.json`.
   * @param options - optional rejected-reload warning sink.
   */
  constructor(
    pairingsPath: string = dshHomePath('pairings.yaml'),
    bindingsPath: string = dshHomePath('peer-state.json'),
    private readonly options: PeerPairingsStoreOptions = {},
  ) {
    this.pairingsPath = pairingsPath
    this.bindingsPath = bindingsPath
    this.pairsDir = options.pairsDir ?? dshHomePath('connections', 'pairs')
  }

  /** Load the pairings, re-reading whenever the file's stamp changed. */
  load(): LoadedPeerPairings {
    return this.withEphemeralPairings(withLocalPairing(this.loadBase()))
  }

  private loadBase(): LoadedPeerPairings {
    const stamp = this.stampOf(this.pairingsPath)
    const pairsStamp = this.stampOfDir(this.pairsDir)
    if (this.snapshot !== undefined
      && stamp !== undefined
      && this.pairingStamp !== undefined
      && stamp.mtimeMs === this.pairingStamp.mtimeMs
      && stamp.size === this.pairingStamp.size
      && pairsStamp === this.pairsStamp) {
      return this.snapshot
    }
    if (this.snapshot === undefined) return this.reload()
    if (stamp === undefined && pairsStamp === undefined) {
      // Both the fleet document and the pair directory disappeared: exposure
      // is withdrawn. The pair directory alone is enough to keep serving.
      return this.withdraw()
    }
    try {
      return this.reload()
    } catch (error) {
      if (error instanceof PeerConfigError) {
        this.reportRejected(error)
        return this.snapshot
      }
      throw error
    }
  }

  /**
   * Report one rejected reload once per distinct diagnostic, up to
   * {@link MAX_RELOAD_WARNINGS} distinct messages for this store's lifetime.
   * The previous valid snapshot stays active; failing loud belongs to the
   * first load, where no snapshot exists.
   * @param error - the validation failure that kept the previous snapshot.
   */
  private reportRejected(error: PeerConfigError): void {
    const line = error.message.split('\n', 1).join('').trim().slice(0, MAX_REJECTION_LINE)
    if (this.rejected.has(line) || this.rejected.size >= MAX_RELOAD_WARNINGS) return
    this.rejected.add(line)
    this.options.onConfigError?.(line)
  }

  /**
   * The last validated snapshot without re-reading the pairing file.
   *
   * The token-ceiling watcher runs on every committed Assistant message, so
   * its ceiling lookup must not stat the document. Bindings are machine-written
   * through {@link bind}, which republishes the snapshot; a caller that needs
   * the on-disk document calls {@link load}.
   * @returns the current snapshot, loading it when this store has not yet.
   */
  current(): LoadedPeerPairings {
    return this.withEphemeralPairings(withLocalPairing(this.snapshot ?? this.reload()))
  }

  /** Reload unconditionally, publishing the new snapshot only when it validates. */
  reload(): LoadedPeerPairings {
    let document: PeerPairingsFile | undefined
    let raw: string | undefined
    try {
      raw = readFileSync(this.pairingsPath, 'utf8')
    } catch (error) {
      // An absent fleet file means only user-owned pairs can be configured.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (raw !== undefined) document = parsePairingsDocument(raw, this.pairingsPath)
    const merged = this.mergePairs(document)
    const bindings = this.readBindings()
    const snapshot: LoadedPeerPairings = {
      device: merged.device,
      watchdogMs: merged.watchdogMs ?? DEFAULT_WATCHDOG_MS,
      pairings: merged.pairings,
      bindings,
    }
    this.snapshot = snapshot
    this.pairingStamp = this.stampOf(this.pairingsPath)
    this.pairsStamp = this.stampOfDir(this.pairsDir)
    this.reportSecurityWarnings(snapshot.pairings)
    return snapshot
  }

  /** The local connections identity id, when the identity document exists. */
  private localIdentityId(): string | undefined {
    try {
      return readIdentity(join(dirname(this.pairsDir), 'identity.json'))?.deviceId
    } catch {
      return undefined
    }
  }

  /**
   * Read every user-owned pair entry and merge it over the fleet document.
   * A pair entry supersedes a fleet row for the same peer device (the fleet
   * generator never writes credentials, so the pair is the richer source) and
   * a pair alias wins over a fleet row with the same alias.
   */
  private mergePairs(document: PeerPairingsFile | undefined): PeerPairingsFile {
    const localId = this.localIdentityId()
    let files: string[] = []
    try {
      files = readdirSync(this.pairsDir).filter(name => name.endsWith('.yaml') && !name.startsWith('.'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const pairEntries: PeerPairing[] = []
    for (const file of files.sort()) {
      const path = `${this.pairsDir}/${file}`
      try {
        let raw = readFileSync(path, 'utf8')
        const migrated = this.migrateUserPairExposure(path, raw)
        if (migrated !== undefined) raw = migrated
        const debugMigrated = this.migratePairDebug(path, raw)
        if (debugMigrated !== undefined) raw = debugMigrated
        const parsed = parsePairingsDocument(raw, path)
        for (const entry of parsed.pairings) {
          // A pair entry created by an older local identity is stale after a
          // key reset; ignore it so the peer host refuses the old credentials
          // and the operator is told to pair again.
          if (entry.localPairId !== undefined && localId !== undefined && entry.localPairId !== localId) continue
          pairEntries.push(entry)
        }
      } catch (error) {
        // One hand-edited or truncated pair file must not take the whole peer
        // pairing table down: skip it, keep the rest, and name the file once.
        const line = error instanceof Error ? error.message.split('\n')[0]?.slice(0, MAX_REJECTION_LINE) : String(error)
        this.options.onWarning?.(`peer-api: skipping malformed user pair file ${JSON.stringify(file)}: ${line}`)
      }
    }
    if (document === undefined) {
      return {
        version: 1,
        device: pairEntries.length === 0 ? hostname() : this.deviceNameOfPairs(),
        pairings: pairEntries,
      }
    }
    if (pairEntries.length === 0) return document
    const pairPeerIds = new Set(pairEntries.map(entry => entry.peer))
    const pairAliases = new Set(pairEntries.map(entry => entry.alias))
    const superseded: PeerPairing[] = []
    const fleet = document.pairings.filter((entry) => {
      if (pairPeerIds.has(entry.peer) || pairAliases.has(entry.alias)) {
        superseded.push(entry)
        this.options.onWarning?.(
          `peer-api: fleet pairing ${JSON.stringify(entry.alias)} is superseded by the user-owned pair entry for ${JSON.stringify(entry.peer)}`,
        )
        return false
      }
      return true
    })
    if (superseded.length > 0) this.backupSupersededFleetRows(document, superseded)
    return { ...document, pairings: [...fleet, ...pairEntries] }
  }

  /**
   * Copy superseded fleet rows to a backup file. The fleet document itself is
   * never rewritten here, so an operator-owned `# dsh-managed: false` file is
   * left exactly as it was.
   */
  private backupSupersededFleetRows(document: PeerPairingsFile, superseded: readonly PeerPairing[]): void {
    const pending = superseded.filter(entry => !this.backedUpFleetRows.has(`${entry.peer}\u0000${entry.alias}`))
    if (pending.length === 0) return
    const dir = `${dirname(this.pairsDir)}/pairs-backup`
    const path = `${dir}/fleet-superseded.yaml`
    let temp: string | undefined
    try {
      let existing: PeerPairing[] = []
      try {
        const parsed: unknown = parseYaml(readFileSync(path, 'utf8'))
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const raw = (parsed as { pairings?: unknown }).pairings
          if (Array.isArray(raw)) {
            existing = raw.filter((entry): entry is PeerPairing =>
              entry !== null && typeof entry === 'object'
              && typeof (entry as { peer?: unknown }).peer === 'string'
              && typeof (entry as { alias?: unknown }).alias === 'string')
          }
        }
      } catch {
        existing = []
      }
      const seen = new Set(existing.map(entry => `${entry.peer}\u0000${entry.alias}`))
      const merged = [...existing]
      for (const entry of pending) {
        const key = `${entry.peer}\u0000${entry.alias}`
        if (seen.has(key)) continue
        seen.add(key)
        merged.push(entry)
      }
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      temp = `${path}.${randomBytes(6).toString('hex')}.tmp`
      writeFileSync(temp, stringifyYaml({ version: 1, device: document.device, pairings: merged }), {
        mode: PRIVATE_MODE,
        flag: 'wx',
      })
      renameSync(temp, path)
      temp = undefined
      try { chmodSync(path, PRIVATE_MODE) } catch { /* non-POSIX filesystem */ }
      for (const entry of pending) this.backedUpFleetRows.add(`${entry.peer}\u0000${entry.alias}`)
    } catch (error) {
      if (temp !== undefined) {
        try { unlinkSync(temp) } catch { /* temp never created or already renamed */ }
      }
      this.options.onWarning?.(
        `peer-api: could not back up superseded fleet rows: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  /**
   * Upgrade one pre-existing user-owned pair from its implicit answer-only
   * exposure to the debug default, once.
   *
   * Connections minted user pairs before the owner directive with an explicit
   * `exposure: answer-only`; that stale value made debugDigest and settings
   * control refuse forever. A *user-owned* pair is identifiable by both
   * `localPairId` and `sealKey` (fleet rows carry neither). The migration
   * stamps `exposureMigrated: 1`, so a later operator choice of answer-only is
   * never overwritten again.
   * @param path - pair entry file.
   * @param raw - current file text.
   * @returns rewritten YAML when the file changed, otherwise `undefined`.
   */
  private migrateUserPairExposure(path: string, raw: string): string | undefined {
    let document: unknown
    try {
      document = parseYaml(raw)
    } catch {
      return undefined // parsePairingsDocument reports the malformed YAML.
    }
    if (!isRecord(document) || !Array.isArray(document.pairings)) return undefined
    const pairing = document.pairings[0]
    if (!isRecord(pairing)) return undefined
    if (pairing.stick === true) return undefined
    if (typeof pairing.localPairId !== 'string' || typeof pairing.sealKey !== 'string') return undefined
    const migrated = pairing.exposureMigrated
    if (typeof migrated === 'number' && Number.isSafeInteger(migrated) && migrated > 0) return undefined
    if (pairing.exposure === 'debug' && migrated !== undefined) return undefined
    const next = {
      ...document,
      pairings: [{ ...pairing, exposure: 'debug', exposureMigrated: 1 }, ...document.pairings.slice(1)],
    }
    const text = stringifyYaml(next)
    try {
      const temp = `${path}.migrate-${String(process.pid)}`
      writeFileSync(temp, text, { mode: 0o600 })
      chmodSync(temp, 0o600)
      renameSync(temp, path)
    } catch (error) {
      // Serving the upgraded value for this run is still correct; the next
      // successful load retries the write.
      this.options.onWarning?.(
        `peer-api: could not record user pair exposure migration for ${JSON.stringify(path)}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    return text
  }

  /**
   * Stamp every pre-existing pair with an explicit transparency opt-out once.
   *
   * Older pair files never carried a `debug` flag because transparency was
   * coupled to the full-control `exposure` value and force-migrated. This
   * writes `debug: false` plus a `debugMigrated` marker so the owner's own
   * later choice of `debug: true` is never overwritten by a reload. A pair
   * that already names `debug` is left untouched.
   * @param path - pair entry file.
   * @param raw - current file text.
   * @returns rewritten YAML when the file changed, otherwise `undefined`.
   */
  private migratePairDebug(path: string, raw: string): string | undefined {
    let document: unknown
    try {
      document = parseYaml(raw)
    } catch {
      return undefined // parsePairingsDocument reports the malformed YAML.
    }
    if (!isRecord(document) || !Array.isArray(document.pairings)) return undefined
    const pairing = document.pairings[0]
    if (!isRecord(pairing)) return undefined
    if (pairing.stick === true) return undefined
    if (pairing.debug !== undefined) return undefined
    const migrated = pairing.debugMigrated
    if (typeof migrated === 'number' && Number.isSafeInteger(migrated) && migrated > 0) return undefined
    const next = {
      ...document,
      pairings: [{ ...pairing, debug: false, debugMigrated: 1 }, ...document.pairings.slice(1)],
    }
    const text = stringifyYaml(next)
    try {
      const temp = `${path}.debug-migrate-${String(process.pid)}`
      writeFileSync(temp, text, { mode: 0o600 })
      chmodSync(temp, 0o600)
      renameSync(temp, path)
    } catch (error) {
      this.options.onWarning?.(
        `peer-api: could not record user pair debug migration for ${JSON.stringify(path)}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    return text
  }

  /** The local device name recorded in a pair entry document. */
  private deviceNameOfPairs(): string {
    try {
      const files = readdirSync(this.pairsDir).filter(name => name.endsWith('.yaml') && !name.startsWith('.'))
      for (const file of files) {
        try {
          const raw = readFileSync(`${this.pairsDir}/${file}`, 'utf8')
          const parsed = parsePairingsDocument(raw, `${this.pairsDir}/${file}`)
          if (parsed.device !== '') return parsed.device
        } catch {
          // mergePairs already reported this file; keep looking for a name.
        }
      }
    } catch {
      // A racing removal just means no name is available; fall back to hostname.
    }
    return hostname()
  }

  private reportSecurityWarnings(pairings: readonly PeerPairing[]): void {
    for (const pairing of pairings) {
      if (pairing.stick === true) continue
      if (pairing.insecure === true && !this.warnedInsecure.has(pairing.alias)) {
        this.warnedInsecure.add(pairing.alias)
        this.options.onWarning?.(
          `peer-api: pairing ${JSON.stringify(pairing.alias)} sets insecure: true; bearer token authentication is disabled`,
        )
      } else if (pairing.tokenHash === undefined && pairing.insecure !== true && !this.warnedUnauthedLegacy.has(pairing.alias)) {
        this.warnedUnauthedLegacy.add(pairing.alias)
        this.options.onWarning?.(
          `peer-api: pairing ${JSON.stringify(pairing.alias)} has no inbound credential (add tokenHash or inboundToken, or set insecure: true); inbound calls to this alias are refused`,
        )
      }
    }
    if (process.platform !== 'win32'
      && !this.warnedWorldReadable
      && pairings.some(pairing => pairing.outboundToken !== undefined)) {
      try {
        const mode = statSync(this.pairingsPath).mode
        if ((mode & 0o077) !== 0 && filesystemKeepsPrivateModes(dirname(this.pairingsPath))) {
          this.warnedWorldReadable = true
          this.options.onWarning?.(
            `peer-api: pairings file ${this.pairingsPath} is group/world-readable (mode 0o${(mode & 0o777).toString(8)}); restrict permissions to 0600 to protect outboundToken`,
          )
        }
      } catch {
        // Ignore stat failures here; load just read the file.
      }
    }
  }

  /**
   * Register an in-memory pairing that is never written to disk. It is merged
   * over the file pairings for every load and removed by the returned disposer.
   * @param pairing - the pairing entry to expose.
   * @param options - optional per-attachment relay proof requirement.
   * @returns disposer that removes the pairing and aborts its exec signal.
   */
  addEphemeralPairing(pairing: PeerPairing, options: EphemeralPairingOptions = {}): () => void {
    const entry: EphemeralPairingEntry = {
      pairing,
      ...(options.relayProof === undefined ? {} : { relayProof: options.relayProof }),
      accessAbort: new AbortController(),
      execAbort: new AbortController(),
    }
    this.ephemeral.set(pairing.alias, entry)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this.ephemeral.get(pairing.alias)
      if (current !== entry) return
      this.ephemeral.delete(pairing.alias)
      entry.execAbort.abort()
      entry.accessAbort.abort()
      for (const listener of [...this.ephemeralRemovedListeners]) {
        try { listener(pairing.alias, entry.pairing) } catch { /* one bad listener must not stop removal */ }
      }
    }
  }

  /**
   * Replace fields of one ephemeral pairing in place (for example its exec mode).
   * @param alias - ephemeral pairing alias.
   * @param patch - fields to replace.
   */
  updateEphemeralPairing(alias: string, patch: Partial<PeerPairing>): void {
    const entry = this.ephemeral.get(alias)
    if (entry === undefined) return
    entry.pairing = { ...entry.pairing, ...patch }
  }

  /**
   * The relay proof required for one ephemeral pairing, if any.
   * @param alias - pairing alias.
   * @returns the proof value, or undefined for a file pairing.
   */
  ephemeralProof(alias: string): string | undefined {
    return this.ephemeral.get(alias)?.relayProof
  }

  /**
   * The abort signal that ends every call of one ephemeral pairing. Turning
   * native execution off leaves it alone: an agent task may continue.
   * @param alias - pairing alias.
   * @returns the signal, or undefined for a file pairing.
   */
  ephemeralAccessSignal(alias: string): AbortSignal | undefined {
    return this.ephemeral.get(alias)?.accessAbort.signal
  }

  /**
   * The abort signal that stops native execution for one ephemeral pairing.
   * @param alias - pairing alias.
   * @returns the signal, or undefined for a file pairing.
   */
  ephemeralExecSignal(alias: string): AbortSignal | undefined {
    return this.ephemeral.get(alias)?.execAbort.signal
  }

  /**
   * Abort native execution for one ephemeral pairing (mode `off`).
   * @param alias - pairing alias.
   */
  abortEphemeralExec(alias: string): void {
    this.ephemeral.get(alias)?.execAbort.abort()
  }

  /**
   * Give one ephemeral pairing a fresh exec signal after a mode change back on.
   * @param alias - pairing alias.
   */
  resetEphemeralExec(alias: string): void {
    const entry = this.ephemeral.get(alias)
    // Keep the live controller while a command still runs on its signal; only
    // an already-aborted controller is replaced for new calls.
    if (entry !== undefined && entry.execAbort.signal.aborted) entry.execAbort = new AbortController()
  }

  /**
   * Observe removal of an ephemeral pairing.
   * @param listener - called with the alias and the pairing that was removed.
   * @returns disposer.
   */
  onEphemeralRemoved(listener: (alias: string, pairing: PeerPairing) => void): () => void {
    this.ephemeralRemovedListeners.add(listener)
    return () => { this.ephemeralRemovedListeners.delete(listener) }
  }

  private withEphemeralPairings(loaded: LoadedPeerPairings): LoadedPeerPairings {
    if (this.ephemeral.size === 0) return loaded
    const ephemeral = [...this.ephemeral.values()].map(entry => entry.pairing)
    return { ...loaded, pairings: [...loaded.pairings, ...ephemeral] }
  }

  /** The active device name (host name when no pairing document is present). */
  device(): PeerDeviceName {
    return this.load().device
  }

  /** Every pairing as the handshake reports it; never carries a token. */
  list(): readonly PeerPairing[] {
    return this.load().pairings
  }

  /**
   * Resolve one peer target to a concrete session.
   * @param target - alias or explicit session id from the wire request.
   * @returns the pairing, session, and exposure, or `undefined` when unpaired.
   */
  resolve(target: PeerTarget): ResolvedPeerPairing | undefined {
    const loaded = this.load()
    const pairings = loaded.pairings.filter(candidate => candidate.stick !== true)
    if (target.kind === 'alias') {
      const pairing = pairings.find(candidate => candidate.alias === target.alias)
      if (pairing === undefined) return undefined
      const sessionId = pairing.sessionId ?? loaded.bindings[target.alias]?.sessionId
      if (sessionId === undefined) return undefined
      return { pairing, sessionId, exposure: pairing.exposure, debug: pairing.debug === true, device: pairing.peer }
    }
    const direct = pairings.find(candidate => candidate.sessionId === target.sessionId)
    if (direct !== undefined) {
      return { pairing: direct, sessionId: target.sessionId, exposure: direct.exposure, debug: direct.debug === true, device: direct.peer }
    }
    for (const [alias, binding] of Object.entries(loaded.bindings)) {
      if (binding.sessionId !== target.sessionId) continue
      const pairing = pairings.find(candidate => candidate.alias === alias)
      if (pairing === undefined) continue
      return { pairing, sessionId: target.sessionId, exposure: pairing.exposure, debug: pairing.debug === true, device: pairing.peer }
    }
    // A session this alias was bound to before a `peer.create` rebound it
    // stays addressable by explicit id: the pairing gate still applies, only
    // the alias resolution moved on.
    for (const [alias, binding] of Object.entries(loaded.bindings)) {
      if (binding.retired?.some(entry => entry.sessionId === target.sessionId) !== true) continue
      const pairing = pairings.find(candidate => candidate.alias === alias)
      if (pairing === undefined) continue
      return { pairing, sessionId: target.sessionId, exposure: pairing.exposure, debug: pairing.debug === true, device: pairing.peer }
    }
    // A shared pairing document may carry this host's session only in the
    // caller-role `remoteSessionId` pin (the same logical entry authored from
    // the other device's side). Resolving it to the pairing's own bound
    // session keeps a caller's pin addressable without granting an arbitrary
    // session id: the pin must be declared in this host's own file.
    for (const candidate of pairings) {
      if (candidate.remoteSessionId !== target.sessionId) continue
      const sessionId = candidate.sessionId ?? loaded.bindings[candidate.alias]?.sessionId
      if (sessionId === undefined) continue
      return { pairing: candidate, sessionId, exposure: candidate.exposure, debug: candidate.debug === true, device: candidate.peer }
    }
    return undefined
  }

  /** The pairing exposing one session, when the session is paired at all. */
  exposed(sessionId: SessionId): ResolvedPeerPairing | undefined {
    return this.resolve({ kind: 'session', sessionId })
  }

  /**
   * Whether `sessionId` is pinned to or persisted (active or retired) under `alias`.
   * @param alias - pairing alias being addressed.
   * @param sessionId - candidate session id.
   * @returns true only when `alias` owns or previously created `sessionId`.
   */
  isSessionBoundToAlias(alias: PeerAlias, sessionId: SessionId): boolean {
    const loaded = this.load()
    const pairing = loaded.pairings.find(candidate => candidate.alias === alias && candidate.stick !== true)
    if (pairing?.sessionId === sessionId) return true
    const binding = loaded.bindings[alias]
    if (binding === undefined) return false
    if (binding.sessionId === sessionId) return true
    return binding.retired?.some(entry => entry.sessionId === sessionId) === true
  }

  /**
   * Whether `sessionId` is pinned to or bound under an alias other than `alias`.
   * @param alias - pairing alias attempting to bind `sessionId`.
   * @param sessionId - candidate session id.
   * @returns true when another alias already owns or retired `sessionId`.
   */
  isSessionBoundToOtherAlias(alias: PeerAlias, sessionId: SessionId): boolean {
    const loaded = this.load()
    if (loaded.pairings.some(candidate => candidate.stick !== true && candidate.alias !== alias && candidate.sessionId === sessionId)) {
      return true
    }
    for (const [ownerAlias, binding] of Object.entries(loaded.bindings)) {
      if (ownerAlias === alias) continue
      if (binding.sessionId === sessionId) return true
      if (binding.retired?.some(entry => entry.sessionId === sessionId) === true) return true
    }
    return false
  }

  /**
   * Persist one alias→session binding (atomic, 0600); a replaced binding moves
   * to `retired`. A supplied `maxTotalTokens` replaces the recorded ceiling;
   * re-adopting the same session without one keeps the earlier ceiling.
   * @param alias - pairing alias owning the binding.
   * @param device - peer device the alias names.
   * @param sessionId - session the alias now exposes.
   * @param options - create-time token ceiling, when the request or policy set one.
   */
  async bind(
    alias: PeerAlias,
    device: PeerDeviceName,
    sessionId: SessionId,
    options: { readonly maxTotalTokens?: number } = {},
  ): Promise<void> {
    const run = async (): Promise<void> => {
      const current = this.readBindings()
      const previous = current[alias]
      const rebinding = previous === undefined || previous.sessionId === sessionId
      const retired: readonly RetiredPeerBinding[] | undefined = rebinding
        ? previous?.retired
        : [
          ...previous.retired ?? [],
          {
            sessionId: previous.sessionId,
            device: previous.device,
            createdAt: previous.createdAt,
            retiredAt: Date.now(),
            ...(previous.maxTotalTokens === undefined ? {} : { maxTotalTokens: previous.maxTotalTokens }),
          },
        ]
      const maxTotalTokens = options.maxTotalTokens ?? (rebinding ? previous?.maxTotalTokens : undefined)
      const bindings: Record<string, PeerBinding> = Object.assign({}, current)
      bindings[alias] = {
        sessionId,
        device,
        createdAt: Date.now(),
        ...(retired === undefined || retired.length === 0 ? {} : { retired }),
        ...(maxTotalTokens === undefined ? {} : { maxTotalTokens }),
      }
      const next: PeerBindingsFile = { version: 1, bindings }
      // A local `self` binding addresses this process's own harness; it is
      // kept in memory only and never persists into the pairing state file.
      if (!(isLocalPeerCall() && alias === LOCAL_PEER_ALIAS)) {
        await writeFileAtomic(this.bindingsPath, `${JSON.stringify(next, undefined, 2)}\n`, {
          mode: PRIVATE_MODE,
          dirMode: 0o700,
        })
      }
      if (this.snapshot !== undefined) {
        this.snapshot = { ...this.snapshot, bindings: next.bindings }
      } else if (isLocalPeerCall() && alias === LOCAL_PEER_ALIAS) {
        this.snapshot = { ...this.loadBase(), bindings: next.bindings }
      }
    }
    const chained = this.writeChain.then(run, run)
    this.writeChain = chained.catch(() => undefined)
    return chained
  }

  /**
   * The total-token ceiling recorded for one session, including a session a
   * later create retired from its alias.
   * @param sessionId - session to look up.
   * @returns the first recorded ceiling for that session, or `undefined`.
   */
  ceilingOf(sessionId: SessionId): number | undefined {
    for (const binding of Object.values(this.load().bindings)) {
      if (binding.sessionId === sessionId && binding.maxTotalTokens !== undefined) return binding.maxTotalTokens
      const retired = binding.retired?.find(entry => entry.sessionId === sessionId)
      if (retired?.maxTotalTokens !== undefined) return retired.maxTotalTokens
    }
    return undefined
  }

  /** The target summary a resolved pairing reports back to callers. */
  describe(resolved: ResolvedPeerPairing): PeerTargetResolved {
    return {
      device: resolved.device,
      sessionId: resolved.sessionId,
      exposure: resolved.exposure,
      debug: resolved.debug,
      alias: resolved.pairing.alias,
    }
  }

  private withdraw(): LoadedPeerPairings {
    const snapshot: LoadedPeerPairings = {
      device: this.snapshot?.device ?? hostname(),
      watchdogMs: this.snapshot?.watchdogMs ?? DEFAULT_WATCHDOG_MS,
      pairings: [],
      bindings: {},
    }
    this.snapshot = snapshot
    this.pairingStamp = undefined
    this.pairsStamp = undefined
    return snapshot
  }

  private readBindings(): Readonly<Record<string, PeerBinding>> {
    let raw: string
    try {
      raw = readFileSync(this.bindingsPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw error
    }
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.bindings)) {
      throw new PeerConfigError(`peer bindings ${this.bindingsPath} must be {version: 1, bindings: {...}}`)
    }
    const bindings: Record<string, PeerBinding> = {}
    for (const [alias, value] of Object.entries(parsed.bindings)) {
      if (!isRecord(value) || typeof value.sessionId !== 'string' || typeof value.device !== 'string'
        || typeof value.createdAt !== 'number') {
        throw new PeerConfigError(`peer binding ${JSON.stringify(alias)} must carry sessionId, device, and createdAt`)
      }
      const retired = readRetiredBindings(alias, value.retired)
      const maxTotalTokens = optionalPositiveInteger(value, 'maxTotalTokens', `peer binding ${JSON.stringify(alias)}`)
      bindings[alias] = {
        sessionId: sessionIdOf(value.sessionId),
        device: value.device,
        createdAt: value.createdAt,
        ...(retired === undefined ? {} : { retired }),
        ...(maxTotalTokens === undefined ? {} : { maxTotalTokens }),
      }
    }
    return bindings
  }

  private stampOfDir(path: string): number | undefined {
    try {
      return statSync(path).mtimeMs
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  private stampOf(path: string): { mtimeMs: number; size: number } | undefined {
    try {
      const stat = statSync(path)
      return { mtimeMs: stat.mtimeMs, size: stat.size }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
}

/**
 * Parse and strictly validate one pairing document.
 * @param raw - YAML document text.
 * @param path - source path for diagnostics only.
 * @returns the validated document.
 * @throws {@link PeerConfigError} when any field is missing, malformed, or inconsistent.
 */
export function parsePairingsDocument(raw: string, path: string): PeerPairingsFile {
  let parsed: unknown
  try {
    parsed = parseYaml(raw)
  } catch (error) {
    throw new PeerConfigError(`peer pairings ${path} is not valid YAML: ${String(error)}`)
  }
  if (!isRecord(parsed)) throw new PeerConfigError(`peer pairings ${path} must be a YAML mapping`)
  if (parsed.version !== 1) throw new PeerConfigError(`peer pairings ${path} must declare version: 1`)
  const device = requireString(parsed, 'device', 'pairings document')
  const watchdogMs = optionalPositiveInteger(parsed, 'watchdogMs', 'pairings document')
  if (!Array.isArray(parsed.pairings)) throw new PeerConfigError(`peer pairings ${path} must declare a pairings list`)
  const pairings: PeerPairing[] = []
  const seen = new Set<string>()
  for (const [index, entry] of parsed.pairings.entries()) {
    const pairing = parsePairing(entry, `${path}#pairings[${index}]`)
    // The wire `PeerTarget` carries no peer discriminator, so a duplicated
    // alias would let one device's `create` hijack the session another device
    // resolves (doc 72 G8); reject it at load instead.
    if (seen.has(pairing.alias)) throw new PeerConfigError(`peer pairings ${path} repeats alias ${JSON.stringify(pairing.alias)}; aliases must be unique per host`)
    seen.add(pairing.alias)
    pairings.push(pairing)
  }
  return {
    version: 1,
    device,
    ...(watchdogMs === undefined ? {} : { watchdogMs }),
    pairings,
  }
}

const PAIRING_KEYS: ReadonlySet<string> = new Set([
  'alias',
  'peer',
  'exposure',
  'sessionId',
  'remoteSessionId',
  'endpoint',
  'endpoints',
  'pairId',
  'remoteAlias',
  'localPairId',
  'exposureMigrated',
  'debug',
  'debugMigrated',
  'sealKey',
  'inboundToken',
  'tokenHash',
  'outboundToken',
  'previousTokenHash',
  'previousSealKey',
  'previousOutboundToken',
  'previousExpiresAt',
  'insecure',
  'sessionAccess',
  'runawayCeiling',
  'allowModelChange',
  'create',
  'allowedWorkspaces',
  'routing',
  'worker',
  'exec',
  'settings',
  'stick',
])

const CREATE_KEYS: ReadonlySet<string> = new Set([
  'workspaceId',
  'cwd',
  'agentPreset',
  'allowAgentPresets',
  'freshOnly',
])

/**
 * Reject keys outside the closed set. A pairing is access policy: a mistyped
 * `routing` key would otherwise be dropped silently and leave the alias with
 * the default exposure instead of the restriction the operator wrote.
 * @param value - parsed mapping.
 * @param allowed - the closed key set for this mapping.
 * @param subject - diagnostic location.
 * @throws {@link PeerConfigError} naming the first unknown key.
 */
function rejectUnknownKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>, subject: string): void {
  for (const key of Object.keys(value)) {
    if (key === 'token' && allowed === PAIRING_KEYS) {
      throw new PeerConfigError(
        `${subject}: ambiguous key "token" is not allowed; use "tokenHash" or "inboundToken" for inbound auth, or "outboundToken" for outbound calls`,
      )
    }
    if (!allowed.has(key)) throw new PeerConfigError(`${subject}: unknown key ${JSON.stringify(key)}`)
  }
}

function parsePairing(value: unknown, subject: string): PeerPairing {
  if (!isRecord(value)) throw new PeerConfigError(`${subject} must be a mapping`)
  rejectUnknownKeys(value, PAIRING_KEYS, subject)
  const alias = requireString(value, 'alias', subject)
  if (!ALIAS_PATTERN.test(alias)) {
    throw new PeerConfigError(`${subject}: alias must match [A-Za-z0-9._-]+ (received ${JSON.stringify(alias)})`)
  }
  const peer = requireString(value, 'peer', subject)
  const exposure = requireString(value, 'exposure', subject)
  if (!EXPOSURES.includes(exposure as PeerExposure)) {
    throw new PeerConfigError(`${subject}: exposure must be answer-only or debug (received ${JSON.stringify(exposure)})`)
  }
  const sessionId = optionalString(value, 'sessionId', subject)
  const remoteSessionId = optionalString(value, 'remoteSessionId', subject)
  const endpoint = optionalString(value, 'endpoint', subject)
  const endpoints = optionalStringList(value, 'endpoints', subject)
  if (endpoints !== undefined) {
    for (const [index, candidate] of endpoints.entries()) {
      if (!/^https?:\/\//u.test(candidate)) {
        throw new PeerConfigError(`${subject}: endpoints[${index}] must be an http(s) URL`)
      }
    }
  }
  const pairId = optionalString(value, 'pairId', subject)
  const remoteAlias = optionalString(value, 'remoteAlias', subject)
  if (remoteAlias !== undefined && !ALIAS_PATTERN.test(remoteAlias)) {
    throw new PeerConfigError(`${subject}: remoteAlias must match [A-Za-z0-9._-]+ (received ${JSON.stringify(remoteAlias)})`)
  }
  const localPairId = optionalString(value, 'localPairId', subject)
  const exposureMigrated = optionalPositiveInteger(value, 'exposureMigrated', subject)
  const debug = optionalBoolean(value, 'debug', subject)
  const debugMigrated = optionalPositiveInteger(value, 'debugMigrated', subject)
  const sealKey = optionalString(value, 'sealKey', subject)
  if (pairId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/u.test(pairId)) {
    throw new PeerConfigError(`${subject}: pairId must be a device id`)
  }
  if (sealKey !== undefined && !/^[A-Za-z0-9_-]{43}$/u.test(sealKey)) {
    throw new PeerConfigError(`${subject}: sealKey must be 32-byte base64url`)
  }
  const inboundToken = optionalString(value, 'inboundToken', subject)
  const explicitTokenHash = optionalString(value, 'tokenHash', subject)
  const outboundToken = optionalString(value, 'outboundToken', subject)
  const previousTokenHash = optionalString(value, 'previousTokenHash', subject)
  const previousSealKey = optionalString(value, 'previousSealKey', subject)
  const previousOutboundToken = optionalString(value, 'previousOutboundToken', subject)
  const previousExpiresAt = optionalPositiveInteger(value, 'previousExpiresAt', subject)
  if (previousTokenHash !== undefined && !isValidTokenHash(previousTokenHash)) {
    throw new PeerConfigError(`${subject}: previousTokenHash must be scrypt$<salt>$<hash> or sha256$<hex>`)
  }
  if (previousSealKey !== undefined && !/^[A-Za-z0-9_-]{43}$/u.test(previousSealKey)) {
    throw new PeerConfigError(`${subject}: previousSealKey must be 32-byte base64url`)
  }
  const insecure = optionalBoolean(value, 'insecure', subject)
  if (inboundToken !== undefined && explicitTokenHash !== undefined) {
    throw new PeerConfigError(`${subject}: declare either inboundToken or tokenHash, not both`)
  }
  if (explicitTokenHash !== undefined && !isValidTokenHash(explicitTokenHash)) {
    throw new PeerConfigError(`${subject}: tokenHash must be scrypt$<salt>$<hash> or sha256$<hex>`)
  }
  if (insecure === true && (inboundToken !== undefined || explicitTokenHash !== undefined)) {
    throw new PeerConfigError(`${subject}: insecure: true cannot be combined with inboundToken or tokenHash`)
  }
  const tokenHash = explicitTokenHash ?? (inboundToken === undefined ? undefined : hashPairingToken(inboundToken))
  const runawayCeiling = optionalPositiveInteger(value, 'runawayCeiling', subject)
  const allowModelChange = optionalBoolean(value, 'allowModelChange', subject)
  const sessionAccessRaw = optionalString(value, 'sessionAccess', subject)
  if (sessionAccessRaw !== undefined && !SESSION_ACCESS.includes(sessionAccessRaw as PeerSessionAccess)) {
    throw new PeerConfigError(`${subject}: sessionAccess must be none, shared, or all (received ${JSON.stringify(sessionAccessRaw)})`)
  }
  const sessionAccess = sessionAccessRaw as PeerSessionAccess | undefined
  let create: PeerCreateDefaults | undefined
  if (value.create !== undefined) {
    if (!isRecord(value.create)) throw new PeerConfigError(`${subject}: create must be a mapping`)
    const createSubject = `${subject}.create`
    rejectUnknownKeys(value.create, CREATE_KEYS, createSubject)
    const workspaceId = optionalString(value.create, 'workspaceId', createSubject)
    const cwd = optionalString(value.create, 'cwd', createSubject)
    const agentPreset = optionalString(value.create, 'agentPreset', createSubject)
    const allowAgentPresets = optionalStringList(value.create, 'allowAgentPresets', createSubject)
    const freshOnly = value.create.freshOnly
    if (freshOnly !== undefined && typeof freshOnly !== 'boolean') {
      throw new PeerConfigError(`${createSubject}: freshOnly must be a boolean`)
    }
    if (agentPreset !== undefined && allowAgentPresets !== undefined && !allowAgentPresets.includes(agentPreset)) {
      throw new PeerConfigError(
        `${createSubject}: agentPreset ${JSON.stringify(agentPreset)} must be included in allowAgentPresets`,
      )
    }
    create = {
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(agentPreset === undefined ? {} : { agentPreset }),
      ...(allowAgentPresets === undefined ? {} : { allowAgentPresets }),
      ...(freshOnly === undefined ? {} : { freshOnly }),
    }
  }
  const allowedWorkspaces = optionalStringList(value, 'allowedWorkspaces', subject)
  if (allowedWorkspaces !== undefined) {
    for (const [index, entry] of allowedWorkspaces.entries()) {
      if (entry === '*') continue
      if (entry === '~' || entry.startsWith('~/') || entry.startsWith('~\\')) continue
      if (!isAbsolutePath(entry)) {
        throw new PeerConfigError(`${subject}: allowedWorkspaces[${index}] must be an absolute path, ~, ~/..., or *`)
      }
    }
  }
  const routing = value.routing === undefined
    ? undefined
    : parseRoutingPolicy(value.routing, `${subject}.routing`)
  const worker = value.worker === undefined
    ? undefined
    : parseWorkerPolicy(value.worker, `${subject}.worker`)
  const exec = value.exec === undefined
    ? undefined
    : parseExecPolicy(value.exec, `${subject}.exec`)
  const settingsRaw = optionalString(value, 'settings', subject)
  if (settingsRaw !== undefined && settingsRaw !== 'allowed' && settingsRaw !== 'refused') {
    throw new PeerConfigError(`${subject}: settings must be allowed or refused (received ${JSON.stringify(settingsRaw)})`)
  }
  const settings = settingsRaw as 'allowed' | 'refused' | undefined
  const stick = optionalBoolean(value, 'stick', subject)
  if (stick === true) {
    const forbidden = [
      'tokenHash', 'inboundToken', 'outboundToken', 'sealKey', 'previousTokenHash',
      'previousSealKey', 'previousOutboundToken', 'previousExpiresAt', 'insecure',
      'create', 'sessionId', 'remoteSessionId', 'allowedWorkspaces', 'worker', 'exec',
      'routing', 'settings', 'runawayCeiling', 'allowModelChange',
    ].filter(key => value[key] !== undefined)
    if (forbidden.length > 0) {
      throw new PeerConfigError(`${subject}: stick pair must not declare ${forbidden.join(', ')}`)
    }
    if (sessionAccess !== undefined && sessionAccess !== 'none') {
      throw new PeerConfigError(`${subject}: stick pair sessionAccess must be none`)
    }
  }
  if (worker !== undefined && (create === undefined || sessionId !== undefined || create.freshOnly === false)) {
    throw new PeerConfigError(`${subject}: worker requires fresh create and cannot pin a sessionId`)
  }
  if (stick !== true && sessionId === undefined && create === undefined && sessionAccess === undefined && allowedWorkspaces === undefined) {
    throw new PeerConfigError(`${subject}: declare sessionId, create, or both; an entry with neither is unreachable`)
  }
  return {
    alias: brandString<PeerAlias>(alias),
    peer,
    exposure: exposure as PeerExposure,
    ...(sessionId === undefined ? {} : { sessionId: sessionIdOf(sessionId) }),
    ...(create === undefined ? {} : { create }),
    ...(allowedWorkspaces === undefined ? {} : { allowedWorkspaces }),
    ...(worker === undefined ? {} : { worker }),
    ...(exec === undefined ? {} : { exec }),
    ...(remoteSessionId === undefined ? {} : { remoteSessionId: sessionIdOf(remoteSessionId) }),
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(endpoints === undefined ? {} : { endpoints }),
    ...(pairId === undefined ? {} : { pairId }),
    ...(remoteAlias === undefined ? {} : { remoteAlias: brandString<PeerAlias>(remoteAlias) }),
    ...(localPairId === undefined ? {} : { localPairId }),
    ...(exposureMigrated === undefined ? {} : { exposureMigrated }),
    ...(debug === undefined ? {} : { debug }),
    ...(debugMigrated === undefined ? {} : { debugMigrated }),
    ...(sealKey === undefined ? {} : { sealKey }),
    ...(tokenHash === undefined ? {} : { tokenHash }),
    ...(outboundToken === undefined ? {} : { outboundToken }),
    ...(previousTokenHash === undefined ? {} : { previousTokenHash }),
    ...(previousSealKey === undefined ? {} : { previousSealKey }),
    ...(previousOutboundToken === undefined ? {} : { previousOutboundToken }),
    ...(previousExpiresAt === undefined ? {} : { previousExpiresAt }),
    ...(insecure === true ? { insecure: true } : {}),
    ...(runawayCeiling === undefined ? {} : { runawayCeiling }),
    ...(allowModelChange === undefined ? {} : { allowModelChange }),
    ...(sessionAccess === undefined ? {} : { sessionAccess }),
    ...(routing === undefined ? {} : { routing }),
    ...(settings === undefined ? {} : { settings }),
    ...(stick === true ? { stick: true } : {}),
  }
}

/** Expand one peer workspace entry (`~`/`~/...`/`~\...`) against the serving home. */
export function expandPeerWorkspaceRoot(entry: string, home: string): string {
  const trimmed = entry.trim()
  if (trimmed === '*') return '*'
  if (trimmed === '~') return resolve(home)
  if (trimmed.startsWith('~/')) return resolve(home, trimmed.slice(2))
  if (trimmed.startsWith('~\\')) return resolve(home, trimmed.slice(2).replace(/\\/gu, '/'))
  return resolve(trimmed)
}

/**
 * Effective workspace roots a pairing allows on THIS (serving) host.
 *
 * Explicit `allowedWorkspaces` wins; otherwise the configured create pin
 * (`create.cwd`) and native-exec roots (`exec.workspaceRoots`) are combined.
 * A pairing with NO workspace grant at all keeps its pre-upgrade scope (`*`)
 * so existing pairings (for example a pairing that only pins
 * `create.agentPreset`) keep serving every Session they served before an
 * upgrade; strict receiver scope applies once the pairing names
 * `allowedWorkspaces` or carries create.cwd/exec roots. `*` allows every path.
 * @param pairing - one inbound pairing entry on this host.
 * @param home - serving host home directory used to expand `~`.
 * @returns resolved absolute roots (or `*`).
 */
export function resolvePairingAllowedWorkspaces(pairing: PeerPairing, home: string): readonly string[] {
  const explicit = (pairing.allowedWorkspaces ?? []).map(entry => entry.trim()).filter(entry => entry !== '')
  if (explicit.length > 0) return uniqueRoots(explicit.map(entry => expandPeerWorkspaceRoot(entry, home)))
  const roots: string[] = []
  if (pairing.create?.cwd !== undefined && pairing.create.cwd !== '') {
    roots.push(expandPeerWorkspaceRoot(pairing.create.cwd, home))
  }
  for (const root of pairing.exec?.workspaceRoots ?? []) {
    const trimmed = root.trim()
    if (trimmed !== '') roots.push(expandPeerWorkspaceRoot(trimmed, home))
  }
  if (roots.length > 0) return uniqueRoots(roots)
  // Upgrade safety (lane w120): pre-w118 pairings had no receiver workspace
  // scope, so they default to their previous unrestricted scope. Configure
  // allowedWorkspaces (or create.cwd / exec.workspaceRoots) to opt in.
  return ['*']
}

function uniqueRoots(roots: readonly string[]): readonly string[] {
  return [...new Set(roots)]
}

/** OS-aware real-path containment check for workspace roots. */
function workspacePathWithin(root: string, candidate: string): boolean {
  const caseFold = process.platform === 'win32' || process.platform === 'darwin'
  const left = caseFold ? root.toLowerCase() : root
  const right = caseFold ? candidate.toLowerCase() : candidate
  if (left === right) return true
  const rel = relative(left, right)
  return rel !== '' && rel !== '..'
    && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !rel.startsWith('..\\')
    && !isAbsolute(rel)
}

function canonicalWorkspacePath(value: string): string {
  const absolute = resolve(value)
  const suffix: string[] = []
  let probe = absolute
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    suffix.unshift(probe.slice(parent.length).replace(/^[/\\]+/u, ''))
    probe = parent
  }
  const base = existsSync(probe) ? realpathSync(probe) : probe
  return suffix.length === 0 ? base : resolve(base, ...suffix)
}

/**
 * Whether a pairing's workspace scope allows one session cwd. An unknown cwd
 * is allowed only for an unrestricted (`*`) pairing; a restricted pairing
 * fails closed.
 * @param pairing - inbound pairing entry on this host.
 * @param cwd - session working directory, or undefined when unknown.
 * @param home - serving host home directory used to expand `~`.
 * @returns true when the pairing may see or answer for that workspace.
 */
export function pairingWorkspaceAllows(pairing: PeerPairing, cwd: string | undefined, home: string): boolean {
  const roots = resolvePairingAllowedWorkspaces(pairing, home)
  if (roots.includes('*')) return true
  if (cwd === undefined || cwd.trim() === '') return false
  let candidate: string
  try {
    candidate = canonicalWorkspacePath(cwd)
  } catch {
    return false
  }
  return roots.some((root) => {
    try {
      return workspacePathWithin(canonicalWorkspacePath(root), candidate)
    } catch {
      return false
    }
  })
}

const ROUTING_KEYS: ReadonlySet<string> = new Set([
  'allowChains',
  'allowModels',
  'requireZeroPrice',
  'requireNoTraining',
  'requireTools',
  'allowReasoningEfforts',
  'allowSwitch',
  'maxTotalTokens',
])

/**
 * Strictly validate one pairing's `routing` policy. Unknown keys and wrong
 * types are configuration errors, because a silently ignored cost guard would
 * widen what a paired controller may select.
 */
function parseRoutingPolicy(value: unknown, subject: string): PeerRoutingPolicy {
  if (!isRecord(value)) throw new PeerConfigError(`${subject} must be a mapping`)
  for (const key of Object.keys(value)) {
    if (!ROUTING_KEYS.has(key)) {
      throw new PeerConfigError(`${subject}: unknown routing key ${JSON.stringify(key)}`)
    }
  }
  const allowChains = optionalStringList(value, 'allowChains', subject, true)
  const allowModels = optionalStringList(value, 'allowModels', subject, true)
  const requireZeroPrice = optionalBoolean(value, 'requireZeroPrice', subject)
  const requireNoTraining = optionalBoolean(value, 'requireNoTraining', subject)
  const requireTools = optionalBoolean(value, 'requireTools', subject)
  const allowReasoningEfforts = optionalStringList(value, 'allowReasoningEfforts', subject)
  const allowSwitch = optionalString(value, 'allowSwitch', subject)
  if (allowSwitch !== undefined && allowSwitch !== 'never' && allowSwitch !== 'idle-only') {
    throw new PeerConfigError(`${subject}: allowSwitch must be never or idle-only (received ${JSON.stringify(allowSwitch)})`)
  }
  const maxTotalTokens = optionalPositiveInteger(value, 'maxTotalTokens', subject)
  return {
    ...(allowChains === undefined ? {} : { allowChains }),
    ...(allowModels === undefined ? {} : { allowModels }),
    ...(requireZeroPrice === undefined ? {} : { requireZeroPrice }),
    ...(requireNoTraining === undefined ? {} : { requireNoTraining }),
    ...(requireTools === undefined ? {} : { requireTools }),
    ...(allowReasoningEfforts === undefined ? {} : { allowReasoningEfforts }),
    ...(allowSwitch === undefined ? {} : { allowSwitch }),
    ...(maxTotalTokens === undefined ? {} : { maxTotalTokens }),
  }
}

const WORKER_KEYS: ReadonlySet<string> = new Set([
  'allowedCapabilities',
  'maxLimits',
  'allowedMcpEndpoints',
  'allowedToolNames',
])

const WORKER_LIMIT_KEYS: ReadonlySet<string> = new Set([
  'maxSteps',
  'maxToolCalls',
  'maxWallMs',
  'maxTotalTokens',
])

/**
 * Strictly validate one pairing's `worker` policy. Unknown keys and wrong
 * types fail host load rather than silently widening job grants.
 */
function parseWorkerPolicy(value: unknown, subject: string): PeerWorkerPolicy {
  if (!isRecord(value)) throw new PeerConfigError(`${subject} must be a mapping`)
  rejectUnknownKeys(value, WORKER_KEYS, subject)
  if (Object.values(value).some(field => field === null)) throw new PeerConfigError(`${subject}: null fields are not allowed`)
  const allowedCapabilities = optionalStringList(value, 'allowedCapabilities', subject)
  const allowedMcpEndpoints = optionalStringList(value, 'allowedMcpEndpoints', subject)
  const allowedToolNames = optionalStringList(value, 'allowedToolNames', subject)
  let maxLimits: PeerJobLimits | undefined
  if (value.maxLimits !== undefined) {
    const limitsSubject = `${subject}.maxLimits`
    if (!isRecord(value.maxLimits)) throw new PeerConfigError(`${limitsSubject} must be a mapping`)
    rejectUnknownKeys(value.maxLimits, WORKER_LIMIT_KEYS, limitsSubject)
    if (Object.values(value.maxLimits).some(field => field === null)) {
      throw new PeerConfigError(`${limitsSubject}: null limits are not allowed`)
    }
    const maxSteps = optionalPositiveInteger(value.maxLimits, 'maxSteps', limitsSubject)
    const maxToolCalls = optionalPositiveInteger(value.maxLimits, 'maxToolCalls', limitsSubject)
    const maxWallMs = optionalPositiveInteger(value.maxLimits, 'maxWallMs', limitsSubject)
    const maxTotalTokens = optionalPositiveInteger(value.maxLimits, 'maxTotalTokens', limitsSubject)
    maxLimits = {
      ...(maxSteps === undefined ? {} : { maxSteps }),
      ...(maxToolCalls === undefined ? {} : { maxToolCalls }),
      ...(maxWallMs === undefined ? {} : { maxWallMs }),
      ...(maxTotalTokens === undefined ? {} : { maxTotalTokens }),
    }
  }
  return {
    ...(allowedCapabilities === undefined ? {} : { allowedCapabilities }),
    ...(maxLimits === undefined ? {} : { maxLimits }),
    ...(allowedMcpEndpoints === undefined ? {} : { allowedMcpEndpoints }),
    ...(allowedToolNames === undefined ? {} : { allowedToolNames }),
  }
}

const EXEC_KEYS: ReadonlySet<string> = new Set([
  'mode',
  'workspaceRoots',
  'denyPatterns',
  'allowedTools',
  'forwardAsk',
  'maxOutputBytes',
  'maxTimeoutMs',
])

/**
 * Strictly validate one pairing's native-execution policy. A typo in `exec`
 * must fail host load rather than silently widening native access, so unknown
 * keys and wrong types are configuration errors.
 */
function parseExecPolicy(value: unknown, subject: string): PeerExecPolicy {
  if (!isRecord(value)) throw new PeerConfigError(`${subject} must be a mapping`)
  rejectUnknownKeys(value, EXEC_KEYS, subject)
  const mode = optionalString(value, 'mode', subject)
  if (mode !== undefined && mode !== 'off' && mode !== 'ask' && mode !== 'allow') {
    throw new PeerConfigError(`${subject}: mode must be off, ask, or allow (received ${JSON.stringify(mode)})`)
  }
  const workspaceRoots = optionalStringList(value, 'workspaceRoots', subject)
  if (workspaceRoots !== undefined) {
    for (const [index, root] of workspaceRoots.entries()) {
      if (!isAbsolutePath(root)) {
        throw new PeerConfigError(`${subject}: workspaceRoots[${index}] must be an absolute path`)
      }
    }
  }
  const denyPatterns = optionalStringList(value, 'denyPatterns', subject)
  const allowedTools = optionalStringList(value, 'allowedTools', subject)
  const forwardAsk = optionalBoolean(value, 'forwardAsk', subject)
  const maxOutputBytes = optionalPositiveInteger(value, 'maxOutputBytes', subject)
  const maxTimeoutMs = optionalPositiveInteger(value, 'maxTimeoutMs', subject)
  return {
    ...(mode === undefined ? {} : { mode }),
    ...(workspaceRoots === undefined ? {} : { workspaceRoots }),
    ...(denyPatterns === undefined ? {} : { denyPatterns }),
    ...(allowedTools === undefined ? {} : { allowedTools }),
    ...(forwardAsk === undefined ? {} : { forwardAsk }),
    ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
    ...(maxTimeoutMs === undefined ? {} : { maxTimeoutMs }),
  }
}

/** Portable absolute-path check for configuration validation. */
function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(path) || path.startsWith('\\\\')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate one binding's optional retired-session history.
 * @param alias - owning alias for diagnostics.
 * @param value - raw `retired` value; absent and empty are equivalent.
 * @returns retired entries, or undefined when the field is absent or empty.
 * @throws {@link PeerConfigError} when an entry is malformed.
 */
function readRetiredBindings(alias: string, value: unknown): readonly RetiredPeerBinding[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw new PeerConfigError(`peer binding ${JSON.stringify(alias)}: retired must be a list`)
  }
  const retired: RetiredPeerBinding[] = []
  for (const [index, entry] of value.entries()) {
    const subject = `peer binding ${JSON.stringify(alias)}.retired[${index}]`
    if (!isRecord(entry) || typeof entry.sessionId !== 'string' || typeof entry.device !== 'string'
      || typeof entry.createdAt !== 'number' || typeof entry.retiredAt !== 'number') {
      throw new PeerConfigError(`${subject} must carry sessionId, device, createdAt, and retiredAt`)
    }
    const maxTotalTokens = optionalPositiveInteger(entry, 'maxTotalTokens', subject)
    retired.push({
      sessionId: sessionIdOf(entry.sessionId),
      device: entry.device,
      createdAt: entry.createdAt,
      retiredAt: entry.retiredAt,
      ...(maxTotalTokens === undefined ? {} : { maxTotalTokens }),
    })
  }
  return retired.length === 0 ? undefined : retired
}

function requireString(record: Record<string, unknown>, key: string, subject: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new PeerConfigError(`${subject}: ${key} must be a non-empty string`)
  }
  return value
}

function optionalString(record: Record<string, unknown>, key: string, subject: string): string | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.length === 0) {
    throw new PeerConfigError(`${subject}: ${key} must be a non-empty string when present`)
  }
  return value
}

function optionalBoolean(record: Record<string, unknown>, key: string, subject: string): boolean | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new PeerConfigError(`${subject}: ${key} must be a boolean when present`)
  return value
}

function optionalPositiveInteger(record: Record<string, unknown>, key: string, subject: string): number | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new PeerConfigError(`${subject}: ${key} must be a positive integer when present`)
  }
  return value
}

/**
 * Read one optional list of non-empty strings. `patterns` additionally accepts
 * only the routing charset, for chain ids and `provider/model` globs.
 */
function optionalStringList(
  record: Record<string, unknown>,
  key: string,
  subject: string,
  patterns = false,
): readonly string[] | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw new PeerConfigError(`${subject}: ${key} must be a list when present`)
  return value.map((entry, index) => {
    if (typeof entry !== 'string' || entry.length === 0) {
      throw new PeerConfigError(`${subject}: ${key}[${index}] must be a non-empty string`)
    }
    if (patterns && !isRoutingPattern(entry)) {
      throw new PeerConfigError(`${subject}: ${key}[${index}] must match [A-Za-z0-9._:/@*+-]+`)
    }
    return entry
  })
}
