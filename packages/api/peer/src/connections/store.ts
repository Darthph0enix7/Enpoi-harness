/**
 * Symmetric pair store: identity, single-use invites, pending join requests,
 * and one user-owned entry per paired device.
 *
 * Pair entries live in `$DSH_HOME/connections/pairs/<deviceId>.yaml` as a
 * one-entry pairing document in the v1 shape the peer host already validates;
 * `PeerPairingsStore` merges them over any operator-owned `pairings.yaml`.
 * Invites and pending joins are persisted in `connections/invites.json` so a
 * Host restart does not silently extend or resurrect a code.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/store
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import {
  INVITE_TTL_MS,
  decodeInvite,
  derivePairSecrets,
  encodeInvite,
  fingerprint,
  rankEndpoints,
  signWithIdentity,
  verifyWithIdentity,
  type PairSecrets,
  type PublicKeys,
} from './crypto.ts'
import type { ConnectionEndpoint, ConnectionTransport, PendingJoin as PendingJoinView, PeerExposure, PeerSessionAccess } from '../types.ts'
import { endpointKindOf, filterEndpoints, isLoopbackUrl } from '@deepseek-ai/dsh-connections-contract'
import {
  isDeviceId,
  defaultConnectionsDir,
  defaultIdentityPath,
  ensureIdentity,
  sanitizeName,
  uniqueAlias,
  type DeviceIdentity,
} from './identity.ts'
import { hashPairingToken, parsePairingsDocument, verifyPairingToken } from '../pairings.ts'
import { effectiveExecMode } from '../remote-exec/policy.ts'
import type { PeerExecMode } from '../remote-exec/types.ts'
import { DeviceTransport } from './device-transport.ts'
import type { SyncCompatDescriptor } from './sync/formats.ts'

/** Persistent invite lifetime cannot exceed ten minutes. */
export const MAX_INVITE_TTL_MS = INVITE_TTL_MS
/**
 * How long both sides keep accepting the pre-re-key secret set. A re-key is
 * two-phase but a lost acknowledgement must not strand a pair; inside this
 * window the old inbound bearer and seal key still open requests.
 */
export const REKEY_GRACE_MS = 24 * 60 * 60 * 1000
/**
 * Historical pending-join cap. Pending joins now expire with their invite
 * ({@link InvitePayload.expiresAt}), which is the only TTL an operator sees;
 * the constant stays exported so existing callers keep compiling.
 */
export const JOIN_TTL_MS = 2 * 60 * 1000

/**
 * Writer-lock wait for the connections document. Pair metadata is written on
 * every verified contact, so under a busy sync several writers genuinely queue;
 * the package default (2 s) failed those contenders and bubbled a lock timeout
 * into a sync or setup run. A longer wait lets them serialize.
 */
const CONNECTIONS_LOCK_WAIT_MS = 10_000
const execFileAsync = promisify(execFile)
/**
 * Windows can take over 5 s to answer the first process query. The queries use
 * [wmisearcher]: cmdlets like Get-CimInstance load modules, 18-37 s on Windows ARM.
 */
const PROCESS_PROBE_TIMEOUT_MS = 20_000

/**
 * Per-pair metadata (lastSeen, health, active transport) is coalesced in memory
 * and flushed at most once per this interval, so a 15-category setup plus the
 * 30 s probes cannot turn into one lock acquisition per call.
 */
const META_FLUSH_DELAY_MS = 2_000
/** Ceiling for exponential retry after repeated non-lock flush failures (5 min). */
const META_FLUSH_BACKOFF_MAX_MS = 5 * 60_000
/** Fixed maximum age of a removal note before it is dropped. */
export const REMOVAL_NOTE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** What a removal note keeps to send one sealed revoke; never authenticates inbound calls. */
export interface RemovalNote {
  readonly name?: string
  readonly at: number
  readonly expiresAt: number
  readonly sealKey: string
  readonly endpoints: readonly ConnectionEndpoint[]
}

/** One coalesced metadata patch; an explicit `undefined` removes the field. */
type MetaPatch = { [K in keyof PairMeta]?: PairMeta[K] | undefined }

/** Whether a recorded serving pid still exists (`EPERM` proves existence). */
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    /* v8 ignore next -- EPERM still proves existence on restricted hosts */
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function readProcessCommandLine(pid: number): Promise<string | undefined> {
  /* v8 ignore start -- Windows command-line probe runs on Windows */
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `([wmisearcher]'SELECT CommandLine FROM Win32_Process WHERE ProcessId=${String(pid)}').Get() | ForEach-Object { $_.CommandLine }`,
      ], { encoding: 'utf8', timeout: PROCESS_PROBE_TIMEOUT_MS, windowsHide: true })
      const line = stdout.trim()
      return line === '' ? undefined : line
    } catch {
      return undefined
    }
  }
  /* v8 ignore stop */
  try {
    const line = (await readFile(`/proc/${String(pid)}/cmdline`, 'utf8')).replaceAll('\0', ' ').trim()
    /* v8 ignore next -- a kernel/zombie process has an empty command line */
    if (line !== '') return line
  } catch { /* macOS has no procfs */ }
  /* v8 ignore start -- macOS ps probe runs on macOS */
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: PROCESS_PROBE_TIMEOUT_MS })
      const line = stdout.trim()
      return line === '' ? undefined : line
    } catch {
      return undefined
    }
  }
  /* v8 ignore stop */
  return undefined
}

/** Match one process command line against the Harness launch patterns. */
export function isHarnessCommandLine(command: string): boolean {
  const normalized = command.toLowerCase().replaceAll('\\', '/')
  const isNode = /(?:^|[\/\s"'])(?:node|node\.exe|electron|electron\.exe)(?:\s|$)/u.test(normalized)
  return /(?:^|[\/\s"'])apps\/cli\//u.test(normalized)
    || /(?:^|[\/\s"'])dsh-desktop-host\//u.test(normalized)
    || /(?:^|[\/\s"'])(?:apps\/)?desktop-host\/lib\/(?:index|cli)\.js(?:\s|$)/u.test(normalized)
    || (isNode && /(?:^|[\/\s"'])bin\.js(?:\s|$)/u.test(normalized))
    || /(?:^|\s)--profile\s+web(?:\s|$)/u.test(normalized)
    || /(?:^|[\/\s"'])dsh(?:\.m?js|\.cmd)?(?:\s|$)/u.test(normalized)
}

function loopbackUrl(raw: string): URL {
  const url = new URL(raw)
  const host = url.hostname.toLowerCase()
  if (host === '0.0.0.0' || host === '*') url.hostname = '127.0.0.1'
  else if (host === '::' || host === '[::]' || host === '0:0:0:0:0:0:0:0' || host === '[0:0:0:0:0:0:0:0]') url.hostname = '[::1]'
  return url
}


async function liveRecordUrl(statePath: string): Promise<string | undefined> {
  let state: { url?: unknown; pid?: unknown }
  try {
    state = JSON.parse(await readFile(statePath, 'utf8')) as { url?: unknown; pid?: unknown }
  } catch {
    return undefined
  }
  if (typeof state.pid !== 'number' || !processAlive(state.pid)) return undefined
  if (typeof state.url !== 'string' || state.url === '') return undefined
  if (state.pid !== process.pid) {
    const command = await readProcessCommandLine(state.pid)
    if (command !== undefined && !isHarnessCommandLine(command)) return undefined
  }
  try {
    const url = loopbackUrl(state.url)
    url.search = ''
    return `${url.origin}${url.pathname.replace(/\/$/u, '')}`
  } catch {
    return undefined
  }
}

/** Compare one metadata field so an unchanged write is skipped. */
function sameMetaValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false
  try {
    return JSON.stringify(left) === JSON.stringify(right)
  } catch {
    return false
  }
}

/** One invite token payload. */
export interface InvitePayload {
  readonly v: 1
  readonly deviceId: string
  readonly deviceName: string
  readonly fingerprint: string
  readonly publicKeys: PublicKeys
  readonly endpoints: readonly ConnectionEndpoint[]
  readonly nonce: string
  readonly createdAt: number
  readonly expiresAt: number
}

/** A join request waiting for local confirmation. */
export type PendingJoin = PendingJoinView

/** One pair as shown to Web, TUI, and CLI (never carries a token). */
export interface PairView {
  readonly deviceId: string
  readonly name: string
  readonly alias: string
  /**
   * The alias the peer assigned to this device: the caller identity every
   * outbound `peer.*` call must present. `alias` is this device's name for the
   * peer and is never valid for outbound auth on a symmetric pair.
   */
  readonly remoteAlias?: string
  readonly fingerprint: string
  readonly endpoints: readonly ConnectionEndpoint[]
  /** Epoch ms of the last verified (sealed/auth) contact with this exact peer. */
  readonly lastSeen?: number
  /** True only when the last verified contact is < 90 s old and the last probe succeeded. */
  readonly online?: boolean
  /** Why the last verified probe failed. */
  readonly lastError?: string
  /** True when the peer answered that its Remote connection is switched off. */
  readonly remoteOff?: boolean
  readonly reachability?: Readonly<Record<string, boolean>>
  /** Transport the last outbound call succeeded on. */
  readonly activeTransport?: ConnectionTransport
  readonly createdAt: number
  readonly rekeyedAt?: number
  /** Opaque generation stamped when this pair entry was created. */
  readonly generation?: string
  /** The peer's last compatibility descriptor (display/negotiation input). */
  readonly peerCompat?: SyncCompatDescriptor
  /**
   * Control scope this pair exposes to the peer's agents (`debug` = full
   * control; kept for wire compatibility).
   */
  readonly exposure?: PeerExposure
  /** Transparency opt-in for this pair's debug read surface; default false. */
  readonly debug?: boolean
  /** True for a USB stick entry: no inbound credential, no session or create scope. */
  readonly stick?: true
  /** Which of this host's Sessions the pairing may discover and attach. */
  readonly sessionAccess?: PeerSessionAccess
  /** True when the pairing carries a worker policy (never a full-access owner device). */
  readonly worker?: true
  /** Effective native-execution mode: explicit `exec.mode`, else the ownership/exposure default. */
  readonly execMode?: PeerExecMode
}

/** Per-pair metadata that is not part of the peer pairing schema. */
interface PairMeta {
  deviceId: string
  name: string
  fingerprint: string
  endpoints: ConnectionEndpoint[]
  createdAt: number
  lastSeen?: number
  online?: boolean
  lastError?: string
  /** The peer answered that its Remote connection is switched off. */
  remoteOff?: boolean
  /** Consecutive failed verified probes; two mark the pair offline. */
  probeFailures?: number
  reachability?: Record<string, boolean>
  activeTransport?: ConnectionTransport
  rekeyedAt?: number
  /** Opaque generation stamped at pair creation; a re-pair gets a new one. */
  generation?: string
  /** The peer's last compatibility descriptor. */
  peerCompat?: SyncCompatDescriptor
  /**
   * Re-key payload to re-send (in this side's point of view) if a half-applied
   * re-key left the peer on the old secrets. Cleared once the new set is used.
   */
  pendingRekey?: { readonly sealKey: string; readonly outboundToken: string; readonly inboundToken: string }
  /** Candidate addresses learned from a sealed request; promoted only after a sealed check. */
  candidates?: ConnectionEndpoint[]
  /** Last addresses that carried a verified call, newest first, capped. */
  lastKnown?: ConnectionEndpoint[]
  /** An endpoint announcement that has not been delivered yet. */
  pendingAnnounce?: { readonly endpoints: ConnectionEndpoint[]; readonly remoteAlias?: string; readonly at: number }
}

interface StoreDocument {
  version: 1
  invites: Array<InvitePayload & { usedAt?: number }>
  pending: PendingJoin[]
  meta: Record<string, PairMeta>
  /** Small notes for removed devices until the peer has been told. */
  removed?: Record<string, RemovalNote>
}

/** One joiner-side in-flight request, persisted so a restart can finish polling. */
interface JoinRecord {
  readonly requestId: string
  readonly pollToken: string
  readonly endpoint: string
  readonly invite: InvitePayload
  readonly createdAt: number
}

interface JoinDocument {
  version: 1
  joins: Record<string, JoinRecord>
}

/** Result of accepting one pending join. */
export interface AcceptedJoin {
  readonly deviceId: string
  readonly name: string
  readonly alias: string
  readonly view: PairView
}

/** Callbacks the Host supplies for events and endpoint discovery. */
export interface PairStoreOptions {
  readonly connectionsDir?: string
  readonly identityPath?: string
  readonly pairsDir?: string
  readonly fetch?: typeof fetch
  /** Current advertised endpoints, from the Phase 1 status seam. */
  readonly endpoints?: () => readonly ConnectionEndpoint[] | Promise<readonly ConnectionEndpoint[]>
  /** Real port of the web server's plain HTTP listener, when known. */
  readonly port?: () => number | undefined | Promise<number | undefined>
  /** Event sink for Web/TUI/CLI observers. */
  readonly emit?: (event: {
    readonly type: string
    readonly deviceId?: string
    readonly requestId?: string
    readonly generation?: string
  }) => void
  readonly now?: () => number
  /** Diagnostics sink for repeated metadata flush failures (never gates progress). */
  readonly log?: (message: string) => void
}

/** Filesystem-backed symmetric pair state. */
export class PairStore {
  readonly connectionsDir: string
  readonly identityPath: string
  readonly pairsDir: string
  private readonly invitesPath: string
  private readonly joinsPath: string
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly options: PairStoreOptions
  /** Coalesced metadata changes not yet committed to invites.json. */
  private readonly pendingMeta = new Map<string, MetaPatch>()
  /** Additional in-process event listeners (e.g. stick access reacting to pair removal). */
  private readonly eventHandlers = new Set<(event: {
    readonly type: string
    readonly deviceId?: string
    readonly requestId?: string
    readonly generation?: string
  }) => void>()
  private metaFlushTimer: ReturnType<typeof setTimeout> | undefined
  private metaFlushInFlight = false
  /** Consecutive non-lock failures of the same kind (drives the retry backoff). */
  private metaFailureKind: string | undefined
  private metaFailureCount = 0
  /** Failure kinds already reported, so a persistent error logs once. */
  private readonly metaFailureLogged = new Set<string>()

  /**
   * @param options - paths, endpoint provider, fetch seam, and event sink.
   */
  constructor(options: PairStoreOptions = {}) {
    this.options = options
    this.connectionsDir = options.connectionsDir ?? defaultConnectionsDir()
    this.identityPath = options.identityPath ?? defaultIdentityPath()
    this.pairsDir = options.pairsDir ?? join(this.connectionsDir, 'pairs')
    this.invitesPath = join(this.connectionsDir, 'invites.json')
    this.joinsPath = join(this.connectionsDir, 'joins.json')
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.now = options.now ?? Date.now
  }

  /**
   * Subscribe to pair-store events in addition to the constructor sink.
   * @param handler - called for every emitted event.
   * @returns disposer.
   */
  onEvent(handler: (event: {
    readonly type: string
    readonly deviceId?: string
    readonly requestId?: string
    readonly generation?: string
  }) => void): () => void {
    this.eventHandlers.add(handler)
    return () => { this.eventHandlers.delete(handler) }
  }

  private emitEvent(event: {
    readonly type: string
    readonly deviceId?: string
    readonly requestId?: string
    readonly generation?: string
  }): void {
    this.options.emit?.(event)
    for (const handler of [...this.eventHandlers]) {
      try { handler(event) } catch { /* one bad observer must not stop the rest */ }
    }
  }

  /** This device's stable identity, created on first use. */
  identity(): DeviceIdentity {
    return ensureIdentity(this.identityPath)
  }

  /** Real port of the plain HTTP listener, or undefined when unknown. */
  async localPort(): Promise<number | undefined> {
    const port = await this.options.port?.()
    return typeof port === 'number' && Number.isSafeInteger(port) && port > 0 ? port : undefined
  }

  /** Advertised endpoints, with a loopback fallback from the Host state file. */
  async currentEndpoints(): Promise<readonly ConnectionEndpoint[]> {
    const provided = await this.options.endpoints?.()
    if (provided !== undefined && provided.length > 0) return provided
    const env = process.env.DSH_CONNECTIONS_ENDPOINTS?.split(',').map(value => value.trim()).filter(Boolean) ?? []
    if (env.length > 0) return env.map(url => ({ url, kind: endpointKindOf(url) }))
    const url = await liveRecordUrl(join(this.connectionsDir, '..', 'state', 'web-url.json'))
    if (url !== undefined) return [{ url, kind: 'loopback' }]
    return []
  }

  /**
   * Create a single-use invite.
   * @param endpoints - ranked endpoints; omitted reads the current status.
   * @returns the QR-able token and its absolute expiry.
   */
  async createInvite(endpoints?: readonly ConnectionEndpoint[]): Promise<{ token: string; expiresAt: number; nonce: string }> {
    const identity = this.identity()
    const createdAt = this.now()
    const expiresAt = createdAt + MAX_INVITE_TTL_MS
    const nonce = randomBytes(24).toString('base64url')
    const advertised = endpoints ?? await this.currentEndpoints()
    const payload: InvitePayload = {
      v: 1,
      deviceId: identity.deviceId,
      deviceName: identity.name,
      fingerprint: fingerprint({ x25519: identity.keys.x25519Public, ed25519: identity.keys.ed25519Public }),
      publicKeys: { x25519: identity.keys.x25519Public, ed25519: identity.keys.ed25519Public },
      endpoints: advertised,
      nonce,
      createdAt,
      expiresAt,
    }
    await this.mutate((document) => { document.invites.push({ ...payload }) })
    this.emitEvent({ type: 'invite-created' })
    return { token: encodeInvite(payload), expiresAt, nonce }
  }

  /**
   * Decode and validate an invite without consuming it.
   * @param token - pasted invite token.
   * @returns the payload.
   * @throws when the token is malformed, expired, or for this same device.
   */
  inspectInvite(token: string): InvitePayload {
    const raw = decodeInvite(token)
    const payload = parseInvitePayload(raw)
    if (payload.expiresAt <= this.now()) throw new Error('pairing invite has expired')
    if (payload.deviceId === this.identity().deviceId) throw new Error('cannot pair a device with itself')
    return payload
  }

  /**
   * Ask the invite's host to admit this device.
   * @param token - pasted invite token.
   * @param endpoints - this device's advertised endpoints.
   * @returns the pending request id and poll token.
   */
  async join(token: string, endpoints?: readonly ConnectionEndpoint[]): Promise<{
    requestId: string
    pollToken: string
    expiresAt: number
    hostName: string
    hostFingerprint: string
    /** Base URL that actually accepted the join (for the poll loop). */
    endpoint: string
  }> {
    const invite = this.inspectInvite(token)
    // Retrying the same code before the pending request settles must be a
    // no-op on this side: reuse the recorded request instead of minting a
    // second one (the inviter treats the code as single-use once presented).
    const existing = Object.values(this.loadJoinDocument().joins).find(record => record.invite.nonce === invite.nonce)
    if (existing !== undefined) {
      return {
        requestId: existing.requestId,
        pollToken: existing.pollToken,
        expiresAt: existing.invite.expiresAt,
        hostName: invite.deviceName,
        hostFingerprint: invite.fingerprint,
        endpoint: existing.endpoint,
      }
    }
    const identity = this.identity()
    const advertised = endpoints ?? await this.currentEndpoints()
    const requestId = randomUUID()
    const pollToken = randomBytes(24).toString('base64url')
    const proofNonce = randomBytes(24).toString('base64url')
    const proofData = joinProofData(invite.nonce, identity.deviceId, requestId, proofNonce)
    // The alias this device will use for the inviter is the name the inviter
    // must present when it calls back. Compute it now so the inviter can store
    // it at accept time instead of waiting for the post-accept announce.
    const taken = new Set(this.listPairs().map(pair => pair.alias))
    const localAlias = uniqueAlias(invite.deviceName, taken, invite.deviceId)
    const bodyFor = (allowLoopback: boolean): Record<string, unknown> => ({
      requestId,
      pollToken,
      inviteNonce: invite.nonce,
      deviceId: identity.deviceId,
      deviceName: identity.name,
      alias: localAlias,
      fingerprint: fingerprint({ x25519: identity.keys.x25519Public, ed25519: identity.keys.ed25519Public }),
      publicKeys: { x25519: identity.keys.x25519Public, ed25519: identity.keys.ed25519Public },
      endpoints: filterEndpoints(advertised, { allowLoopback }),
      proof: { nonce: proofNonce, signature: signWithIdentity(identity.keys, proofData) },
    })
    const candidates = rankEndpoints(invite.endpoints)
    if (candidates.length === 0) throw new Error('pairing invite carries no endpoint')
    // Try every advertised transport in rank order. Loopback is last: on a
    // device that is not the inviter it can be this machine's own Host, which
    // would answer "unknown invite" — that refusal means "wrong host", not
    // "code used", so it never stops the other candidates from being tried.
    const attempted: string[] = []
    for (const endpoint of candidates) {
      attempted.push(endpoint.url)
      let response: Response
      try {
        response = await this.fetchImpl(`${endpoint.url.replace(/\/$/u, '')}/api/connections/pair/request`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(bodyFor(endpoint.kind === 'loopback')),
        })
      } catch {
        continue
      }
      const parsed = await responseJson(response)
      if (response.status !== 200 || parsed.ok !== true) {
        const message = typeof parsed.error === 'string' ? parsed.error : `pairing request refused (HTTP ${String(response.status)})`
        if (endpoint.kind === 'loopback') continue
        throw new Error(message)
      }
      const value = parsed.value as { requestId?: unknown; pollToken?: unknown; expiresAt?: unknown }
      if (typeof value.requestId !== 'string' || typeof value.pollToken !== 'string' || typeof value.expiresAt !== 'number') {
        throw new Error('pairing response is malformed')
      }
      this.rememberInvite(value.requestId, invite)
      await this.persistJoin({
        requestId: value.requestId,
        pollToken: value.pollToken,
        endpoint: endpoint.url,
        invite,
        createdAt: this.now(),
      })
      return {
        requestId: value.requestId,
        pollToken: value.pollToken,
        expiresAt: value.expiresAt,
        hostName: invite.deviceName,
        hostFingerprint: invite.fingerprint,
        endpoint: endpoint.url,
      }
    }
    throw new Error(`could not reach ${invite.deviceName} at any advertised address (tried ${attempted.join(', ')})`)
  }

  /**
   * Poll one outstanding join until it is accepted, denied, or expires.
   * @param endpointUrl - host base URL the join was posted to.
   * @param requestId - request id returned by {@link join}.
   * @param pollToken - poll token returned by {@link join}.
   * @returns the settled status and, when accepted, the written pair view.
   */
  async pollJoin(endpointUrl: string, requestId: string, pollToken: string): Promise<{
    status: 'pending' | 'accepted' | 'denied' | 'expired'
    view?: PairView
  }> {
    const url = new URL('/api/connections/pair/poll', endpointUrl)
    url.searchParams.set('requestId', requestId)
    url.searchParams.set('token', pollToken)
    const response = await this.fetchImpl(url, { method: 'GET' })
    const parsed = await responseJson(response)
    if (response.status !== 200 || parsed.ok !== true) {
      throw new Error(typeof parsed.error === 'string' ? parsed.error : `pairing poll refused (HTTP ${String(response.status)})`)
    }
    const value = parsed.value as {
      status?: unknown
      accepted?: {
        deviceId?: unknown
        deviceName?: unknown
        endpoints?: unknown
        nonce?: unknown
        alias?: unknown
        publicKeys?: { x25519?: unknown; ed25519?: unknown }
        fingerprint?: unknown
      }
    }
    const status = value.status
    if (status !== 'pending' && status !== 'accepted' && status !== 'denied' && status !== 'expired') {
      throw new Error('pairing poll returned an unknown status')
    }
    if (status !== 'accepted' || value.accepted === undefined) return { status }
    const accepted = value.accepted
    if (typeof accepted.deviceId !== 'string' || typeof accepted.deviceName !== 'string' || typeof accepted.nonce !== 'string'
      || !Array.isArray(accepted.endpoints)) {
      throw new Error('pairing accept response is malformed')
    }
    const hostEndpoints = filterEndpoints(accepted.endpoints.filter(isEndpoint), { allowLoopback: isLoopbackUrl(endpointUrl) })
    // An invite join knows the host public keys from the invite; a tailnet
    // join had no invite, so only then the accept response supplies them. Keys
    // from an invite are never replaced by what a plain HTTP reply says.
    const invite = this.inspectInviteTokenCache.get(requestId) ?? (await this.readJoin(requestId))?.invite
    if (invite === undefined) throw new Error('pairing invite is no longer available; run join again')
    if (invite.deviceId !== '' && accepted.deviceId !== invite.deviceId) {
      throw new Error('pairing was answered by a different device')
    }
    const acceptedKeys = invite.publicKeys.ed25519 === '' && accepted.publicKeys !== undefined
      && typeof accepted.publicKeys.x25519 === 'string' && accepted.publicKeys.x25519 !== ''
      && typeof accepted.publicKeys.ed25519 === 'string' && accepted.publicKeys.ed25519 !== ''
      ? { x25519: accepted.publicKeys.x25519, ed25519: accepted.publicKeys.ed25519 }
      : invite.publicKeys
    if (acceptedKeys.x25519 === '' || acceptedKeys.ed25519 === '') throw new Error('pairing accept response has no device keys')
    const acceptedFingerprint = fingerprint(acceptedKeys)
    // Replace the pair's endpoint list with the inviter's *current* advertised
    // list from the accept, never the snapshot the invite carried. Older Hosts
    // that omit the list fall back to the invite's endpoints rather than
    // writing an empty (unreachable) pair.
    const endpoints = hostEndpoints.length > 0 ? hostEndpoints : invite.endpoints
    const view = await this.commitPair({
      deviceId: accepted.deviceId,
      name: accepted.deviceName,
      peerPublicKeys: acceptedKeys,
      nonce: accepted.nonce,
      endpoints,
      fingerprint: acceptedFingerprint,
      ...(typeof accepted.alias === 'string' && accepted.alias !== '' ? { remoteAlias: accepted.alias } : {}),
    })
    this.inspectInviteTokenCache.delete(requestId)
    await this.forgetJoin(requestId)
    return { status, view }
  }

  private readonly inspectInviteTokenCache = new Map<string, InvitePayload>()

  /**
   * Validate and queue one inbound join request.
   * @param body - parsed HTTP request body.
   * @returns the poll facts returned to the joiner.
   * @throws when the invite is unknown, used, expired, or the proof fails.
   */
  async handleJoin(
    body: unknown,
    context: { readonly allowLoopback?: boolean } = {},
  ): Promise<{ requestId: string; pollToken: string; expiresAt: number }> {
    const request = parseJoinRequest(body)
    const endpoints = filterEndpoints(request.endpoints, { allowLoopback: context.allowLoopback === true })
    const result = await this.mutate((document) => {
      const invite = document.invites.find(candidate => candidate.nonce === request.inviteNonce)
      if (invite === undefined) throw new Error('pairing invite is unknown or already used')
      if (invite.expiresAt <= this.now()) throw new Error('pairing invite has expired')
      if (request.deviceId === invite.deviceId) throw new Error('cannot pair a device with itself')
      const proofData = joinProofData(invite.nonce, request.deviceId, request.requestId, request.proof.nonce)
      if (!verifyWithIdentity(request.publicKeys.ed25519, proofData, request.proof.signature)) {
        throw new Error('pairing proof does not verify')
      }
      // Idempotent until the request settles: a retry with the same code from
      // the same device returns the existing pending (or accepted) request
      // instead of failing with "already used".
      const existing = document.pending.find(entry => entry.inviteNonce === invite.nonce
        && entry.deviceId === request.deviceId
        && (entry.status === 'pending' || entry.status === 'accepted'))
      if (existing !== undefined) {
        return { requestId: existing.requestId, pollToken: existing.pollToken, expiresAt: existing.expiresAt }
      }
      if (invite.usedAt !== undefined) throw new Error('pairing invite is already used')
      // A different device presenting a code that already has a live request
      // is refused; the code is single-use from the moment it is presented.
      if (document.pending.some(entry => entry.inviteNonce === invite.nonce && entry.status === 'pending')) {
        throw new Error('pairing invite already has a pending request')
      }
      // A pending join lives exactly as long as the single-use invite that
      // admitted it: the invite expiry is the one TTL the operator already
      // sees, and a joined request must not outlive (or expire before) it.
      const expiresAt = invite.expiresAt
      const pending: PendingJoin = {
        requestId: request.requestId,
        inviteNonce: invite.nonce,
        deviceId: request.deviceId,
        deviceName: request.deviceName,
        fingerprint: request.fingerprint,
        publicKeys: request.publicKeys,
        endpoints,
        ...(request.alias === undefined ? {} : { remoteAlias: request.alias }),
        pollToken: request.pollToken,
        createdAt: this.now(),
        expiresAt,
        status: 'pending',
      }
      invite.usedAt = this.now()
      document.pending.push(pending)
      return { requestId: pending.requestId, pollToken: pending.pollToken, expiresAt }
    })
    this.emitEvent({ type: 'pair-request', requestId: result.requestId, deviceId: request.deviceId })
    return result
  }

  /**
   * Handle a tailnet pairing request. The caller has no invite code; the
   * accepting device decides whether the caller's tailnet identity is proven
   * (`verified`). A verified caller is paired immediately; otherwise the
   * request becomes a normal pending join the operator must approve.
   * @param body - parsed HTTP request body.
   * @param context - loopback allowance and the Tailscale verification verdict.
   * @returns accepted facts or the pending poll facts.
   */
  async handleTailnetJoin(
    body: unknown,
    context: { readonly allowLoopback?: boolean; readonly verified?: boolean } = {},
  ): Promise<
    | { readonly status: 'accepted'; readonly accepted: NonNullable<PendingJoin['accepted']> }
    | { readonly status: 'pending'; readonly requestId: string; readonly pollToken: string; readonly expiresAt: number }
  > {
    const request = parseTailnetJoinRequest(body)
    const identity = this.identity()
    if (request.deviceId === identity.deviceId) throw new Error('cannot pair a device with itself')
    const proofData = tailnetProofData(request.deviceId, request.requestId, request.proof.nonce)
    if (!verifyWithIdentity(request.publicKeys.ed25519, proofData, request.proof.signature)) {
      throw new Error('pairing proof does not verify')
    }
    const endpoints = filterEndpoints(request.endpoints, { allowLoopback: context.allowLoopback === true })
    const ownEndpoints = await this.currentEndpoints()
    const callerRemote = endpoints.some(endpoint => endpointKindOf(endpoint.url) !== 'loopback')
    const acceptedFor = (nonce: string, alias: string): NonNullable<PendingJoin['accepted']> => ({
      deviceId: identity.deviceId,
      deviceName: identity.name,
      endpoints: filterEndpoints(ownEndpoints, { allowLoopback: !callerRemote }),
      nonce,
      alias,
      publicKeys: { x25519: identity.keys.x25519Public, ed25519: identity.keys.ed25519Public },
      fingerprint: fingerprint({ x25519: identity.keys.x25519Public, ed25519: identity.keys.ed25519Public }),
    })
    const known = this.listPairs().find(pair => pair.deviceId === request.deviceId)
    if (known?.stick === true) throw new Error('this device is registered as a USB stick')
    // Other keys for a device that is already paired always need the operator.
    const sameKeys = known === undefined || known.fingerprint === request.fingerprint
    if (context.verified === true && sameKeys) {
      const nonce = randomBytes(24).toString('base64url')
      const planned = this.planPairEntry({
        deviceId: request.deviceId,
        name: request.deviceName,
        peerPublicKeys: request.publicKeys,
        nonce,
        endpoints: endpoints.length > 0 ? endpoints : ownEndpoints,
        fingerprint: request.fingerprint,
        ...(request.alias === undefined ? {} : { remoteAlias: request.alias }),
      })
      await writeFileAtomic(planned.path, stringifyYaml(planned.doc), { mode: 0o600, dirMode: 0o700 })
      await this.mutate((document) => {
        document.meta[request.deviceId] = planned.meta
        dropRemovalNote(document, request.deviceId)
      })
      this.emitEvent({ type: 'pair-created', deviceId: request.deviceId, ...planned.meta.generation === undefined ? {} : { generation: planned.meta.generation } })
      this.emitEvent({ type: 'pair-accepted', requestId: request.requestId, deviceId: request.deviceId })
      return { status: 'accepted', accepted: acceptedFor(nonce, planned.alias) }
    }
    const result = await this.mutate((document) => {
      const waiting = document.pending.filter(entry => entry.status === 'pending' && entry.expiresAt > this.now())
      // Only the holder of the same keys may continue a waiting request.
      const existing = waiting.find(entry => entry.deviceId === request.deviceId
        && entry.publicKeys.ed25519 === request.publicKeys.ed25519
        && entry.publicKeys.x25519 === request.publicKeys.x25519)
      if (existing !== undefined) {
        return { status: 'pending' as const, requestId: existing.requestId, pollToken: existing.pollToken, expiresAt: existing.expiresAt }
      }
      if (document.pending.some(entry => entry.requestId === request.requestId)) throw new Error('pair request id is already used')
      if (waiting.length >= MAX_WAITING_TAILNET_JOINS) throw new Error('too many pairing requests are waiting')
      const expiresAt = this.now() + MAX_INVITE_TTL_MS
      const pending: PendingJoin = {
        requestId: request.requestId,
        inviteNonce: randomBytes(24).toString('base64url'),
        deviceId: request.deviceId,
        deviceName: request.deviceName,
        fingerprint: request.fingerprint,
        publicKeys: request.publicKeys,
        endpoints,
        ...(request.alias === undefined ? {} : { remoteAlias: request.alias }),
        pollToken: request.pollToken,
        createdAt: this.now(),
        expiresAt,
        status: 'pending',
      }
      document.pending.push(pending)
      return { status: 'pending' as const, requestId: pending.requestId, pollToken: pending.pollToken, expiresAt }
    })
    if (result.status === 'pending') this.emitEvent({ type: 'pair-request', requestId: result.requestId, deviceId: request.deviceId })
    return result
  }

  /**
   * Ask a tailnet peer to pair with this device. The peer verifies this
   * device through Tailscale and either accepts immediately or queues a normal
   * pending request for its operator.
   * @param endpoint - peer base URL on the tailnet.
   * @param name - peer display name for the local alias.
   * @returns accepted pair view or pending poll facts.
   */
  async approveTailnet(endpoint: string, name?: string): Promise<{
    readonly status: 'accepted' | 'pending'
    readonly view?: PairView
    readonly requestId?: string
    readonly pollToken?: string
    readonly expiresAt?: number
    readonly endpoint: string
    readonly hostName: string
    readonly fingerprint: string
  }> {
    const identity = this.identity()
    const advertised = await this.currentEndpoints()
    const requestId = randomUUID()
    const pollToken = randomBytes(24).toString('base64url')
    const proofNonce = randomBytes(24).toString('base64url')
    const proofData = tailnetProofData(identity.deviceId, requestId, proofNonce)
    const taken = new Set(this.listPairs().map(pair => pair.alias))
    const hostName = name !== undefined && name !== '' ? name : new URL(endpoint).hostname
    const localAlias = uniqueAlias(hostName, taken, endpoint)
    const body = {
      requestId,
      pollToken,
      deviceId: identity.deviceId,
      deviceName: identity.name,
      alias: localAlias,
      fingerprint: fingerprint({ x25519: identity.keys.x25519Public, ed25519: identity.keys.ed25519Public }),
      publicKeys: { x25519: identity.keys.x25519Public, ed25519: identity.keys.ed25519Public },
      endpoints: filterEndpoints(advertised, { allowLoopback: false }),
      proof: { nonce: proofNonce, signature: signWithIdentity(identity.keys, proofData) },
    }
    const response = await this.fetchImpl(`${endpoint.replace(/\/$/u, '')}/api/connections/pair/tailnet`, {
      method: 'POST',
      signal: AbortSignal.timeout(TAILNET_JOIN_TIMEOUT_MS),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const parsed = await responseJson(response)
    if (response.status === 404) {
      throw new Error('This device needs an update to pair over Tailscale.')
    }
    if (response.status !== 200 || parsed.ok !== true) {
      throw new Error(typeof parsed.error === 'string' ? parsed.error : `tailnet pairing refused (HTTP ${String(response.status)})`)
    }
    const value = parsed.value as {
      status?: unknown
      accepted?: {
        deviceId?: unknown
        deviceName?: unknown
        endpoints?: unknown
        nonce?: unknown
        alias?: unknown
        publicKeys?: { x25519?: unknown; ed25519?: unknown }
        fingerprint?: unknown
      }
      requestId?: unknown
      pollToken?: unknown
      expiresAt?: unknown
    }
    if (value.status === 'accepted' && value.accepted !== undefined) {
      const accepted = value.accepted
      const keys = accepted.publicKeys
      if (typeof accepted.deviceId !== 'string' || typeof accepted.deviceName !== 'string' || typeof accepted.nonce !== 'string'
        || !Array.isArray(accepted.endpoints) || keys === undefined
        || typeof keys.x25519 !== 'string' || typeof keys.ed25519 !== 'string') {
        throw new Error('tailnet pairing accept response is malformed')
      }
      const hostEndpoints = filterEndpoints(accepted.endpoints.filter(isEndpoint), { allowLoopback: isLoopbackUrl(endpoint) })
      const view = await this.commitPair({
        deviceId: accepted.deviceId,
        name: accepted.deviceName,
        peerPublicKeys: { x25519: keys.x25519, ed25519: keys.ed25519 },
        nonce: accepted.nonce,
        endpoints: hostEndpoints.length > 0 ? hostEndpoints : [{ url: endpoint, kind: endpointKindOf(endpoint) }],
        fingerprint: fingerprint({ x25519: keys.x25519, ed25519: keys.ed25519 }),
        ...(typeof accepted.alias === 'string' && accepted.alias !== '' ? { remoteAlias: accepted.alias } : {}),
      })
      return {
        status: 'accepted',
        view,
        endpoint,
        hostName: accepted.deviceName,
        fingerprint: view.fingerprint,
      }
    }
    if (value.status === 'pending' && typeof value.requestId === 'string' && typeof value.pollToken === 'string' && typeof value.expiresAt === 'number') {
      const syntheticInvite: InvitePayload = {
        v: 1,
        deviceId: '',
        deviceName: hostName,
        fingerprint: '',
        publicKeys: { x25519: '', ed25519: '' },
        endpoints: [{ url: endpoint, kind: endpointKindOf(endpoint) }],
        nonce: requestId,
        createdAt: this.now(),
        expiresAt: value.expiresAt,
      }
      this.rememberInvite(value.requestId, syntheticInvite)
      await this.persistJoin({
        requestId: value.requestId,
        pollToken: value.pollToken,
        endpoint,
        invite: syntheticInvite,
        createdAt: this.now(),
      })
      return {
        status: 'pending',
        requestId: value.requestId,
        pollToken: value.pollToken,
        expiresAt: value.expiresAt,
        endpoint,
        hostName,
        fingerprint: '',
      }
    }
    throw new Error('tailnet pairing response is malformed')
  }

  /** Pending joins shown in Web, TUI, and CLI. */
  listPending(): readonly PendingJoin[] {
    const document = this.loadDocument()
    this.prune(document)
    return document.pending.filter(entry => entry.status === 'pending')
  }

  /**
   * Answer one pending join.
   * @param requestId - request to settle.
   * @param accept - true writes the pair; false denies it.
   * @returns the written pair view when accepted.
   */
  async answerJoin(requestId: string, accept: boolean): Promise<AcceptedJoin | undefined> {
    const identity = this.identity()
    const ownEndpoints = await this.currentEndpoints()
    if (!accept) {
      await this.mutate((document) => {
        const pending = document.pending.find(entry => entry.requestId === requestId)
        if (pending === undefined || pending.status !== 'pending') throw new Error('pair request is not pending')
        pending.status = 'denied'
      })
      this.emitEvent({ type: 'pair-denied', requestId })
      return undefined
    }
    // Phase 1: validate the pending request and read what the pair needs. No
    // file write runs inside the invites lock.
    const source = await this.mutate((document) => {
      const pending = document.pending.find(entry => entry.requestId === requestId)
      if (pending === undefined || pending.status !== 'pending') throw new Error('pair request is not pending')
      return {
        deviceId: pending.deviceId,
        name: pending.deviceName,
        publicKeys: pending.publicKeys,
        nonce: pending.inviteNonce,
        endpoints: pending.endpoints.length > 0 ? pending.endpoints : ownEndpoints,
        fingerprint: pending.fingerprint,
        ...(pending.remoteAlias === undefined ? {} : { remoteAlias: pending.remoteAlias }),
      }
    })
    // Phase 2: write the pair entry (a different file) outside the lock.
    const planned = this.planPairEntry({ ...source, peerPublicKeys: source.publicKeys })
    await writeFileAtomic(planned.path, stringifyYaml(planned.doc), { mode: 0o600, dirMode: 0o700 })
    // Phase 3: commit metadata and settle the request. Re-check under the lock:
    // a concurrent denial/accept must not be overwritten.
    const result = await this.mutate((document) => {
      const pending = document.pending.find(entry => entry.requestId === requestId)
      if (pending === undefined || pending.status !== 'pending') throw new Error('pair request is not pending')
      document.meta[source.deviceId] = planned.meta
      dropRemovalNote(document, source.deviceId)
      pending.status = 'accepted'
      const joinerRemote = pending.endpoints.some(endpoint => endpointKindOf(endpoint.url) !== 'loopback')
      pending.accepted = {
        deviceId: identity.deviceId,
        deviceName: identity.name,
        endpoints: filterEndpoints(ownEndpoints, { allowLoopback: !joinerRemote }),
        nonce: pending.inviteNonce,
        // The alias this host assigned to the joiner: the joiner must present
        // exactly this name when it calls back.
        alias: planned.alias,
        // A tailnet join had no invite, so the accept carries the host keys.
        publicKeys: { x25519: identity.keys.x25519Public, ed25519: identity.keys.ed25519Public },
        fingerprint: fingerprint({ x25519: identity.keys.x25519Public, ed25519: identity.keys.ed25519Public }),
      }
      return { deviceId: source.deviceId, name: source.name, alias: planned.meta.name, meta: planned.meta }
    })
    this.emitEvent({ type: 'pair-created', deviceId: result.deviceId, ...planned.meta.generation === undefined ? {} : { generation: planned.meta.generation } })
    this.emitEvent({ type: 'pair-accepted', requestId, deviceId: result.deviceId })
    const view = this.readPairFile(planned.path, this.listPairsDocument())
    if (view === undefined) throw new Error('pair entry did not validate after write')
    return { deviceId: result.deviceId, name: result.name, alias: result.alias, view }
  }

  /**
   * Read one poll. Expiry settles a still-pending request as expired.
   * @param requestId - request id.
   * @param pollToken - token from the join response.
   * @returns public status and, on acceptance, the accept facts.
   */
  async pollJoinRequest(requestId: string, pollToken: string): Promise<{
    status: 'pending' | 'accepted' | 'denied' | 'expired'
    accepted?: PendingJoin['accepted']
  }> {
    return await this.mutate((document) => {
      const pending = document.pending.find(entry => entry.requestId === requestId)
      if (pending === undefined || pending.pollToken !== pollToken) throw new Error('pair request is unknown')
      if (pending.status === 'pending' && pending.expiresAt <= this.now()) pending.status = 'expired'
      return { status: pending.status, ...(pending.accepted === undefined ? {} : { accepted: pending.accepted }) }
    })
  }

  /** Every paired device, newest last. */
  listPairs(): readonly PairView[] {
    const document = this.loadDocument()
    // Reflect not-yet-flushed metadata immediately so a probe's fresh last-seen
    // and transport show without waiting for the debounced flush.
    if (this.pendingMeta.size > 0) this.applyMetaBatch(document, this.pendingMeta)
    const views: PairView[] = []
    let files: string[] = []
    try {
      files = readdirSync(this.pairsDir).filter(name => name.endsWith('.yaml') && !name.startsWith('.'))
    } catch {
      return views
    }
    for (const file of files.sort()) {
      const view = this.readPairFile(join(this.pairsDir, file), document)
      if (view !== undefined) views.push(view)
    }
    return views
  }

  /** Read one pair entry's full secrets for transport use. */
  secretFor(deviceId: string): { sealKey: string; outboundToken: string; tokenHash: string; alias: string } | undefined {
    const entry = this.readEntryFile(deviceId)
    if (entry === undefined || entry.stick === true
      || entry.sealKey === undefined || entry.outboundToken === undefined || entry.tokenHash === undefined) {
      return undefined
    }
    return { sealKey: entry.sealKey, outboundToken: entry.outboundToken, tokenHash: entry.tokenHash, alias: entry.alias }
  }

  /**
   * Whether one pair entry is a USB stick entry.
   * @param deviceId - paired device id.
   * @returns true when the entry carries the stick marker.
   */
  isStickPair(deviceId: string): boolean {
    return this.readEntryFile(deviceId)?.stick === true
  }

  /**
   * Write a USB stick pair entry: marked as a stick, with no inbound token
   * hash, no sealing key, no outbound bearer, and no session or create scope.
   * The entry exists so the stick is refused on every non-relay transport and
   * so sync, announce, probe, and re-key skip it.
   * @param input - stick device id, display name, and fingerprint.
   * @returns the written pair view.
   */
  async writeStickPair(input: {
    readonly deviceId: string
    readonly name: string
    readonly fingerprint: string
  }): Promise<PairView> {
    const identity = this.identity()
    mkdirSync(this.pairsDir, { recursive: true, mode: 0o700 })
    const taken = new Set(this.listPairs().filter(view => view.deviceId !== input.deviceId).map(view => view.alias))
    const alias = uniqueAlias(input.name, taken, input.deviceId)
    const pairing = {
      alias,
      peer: input.deviceId,
      exposure: 'answer-only' as const,
      sessionAccess: 'none' as const,
      pairId: input.deviceId,
      stick: true,
    }
    const path = join(this.pairsDir, `${input.deviceId}.yaml`)
    await writeFileAtomic(path, stringifyYaml({ version: 1, device: identity.name, pairings: [pairing] }), { mode: 0o600, dirMode: 0o700 })
    const generation = randomUUID()
    const meta: PairMeta = {
      deviceId: input.deviceId,
      name: sanitizeName(input.name) || alias,
      fingerprint: input.fingerprint,
      endpoints: [],
      createdAt: this.now(),
      generation,
    }
    await this.mutate((document) => {
      document.meta[input.deviceId] = meta
      dropRemovalNote(document, input.deviceId)
    })
    this.emitEvent({ type: 'pair-created', deviceId: input.deviceId, generation })
    const view = this.readPairFile(path, this.listPairsDocument())
    if (view === undefined) throw new Error('stick pair entry did not validate after write')
    return view
  }

  /** The local alias this device assigned to a peer, i.e. what the peer must present when calling in. */
  aliasFor(deviceId: string): string | undefined {
    return this.readEntryFile(deviceId)?.alias
  }

  /**
   * Candidate aliases to present as the caller when dialing one pair, most
   * trusted first. A symmetric pair stores different aliases on each side, so
   * the peer's own name for us (`remoteAlias`) is the only reliable identity;
   * legacy entries without it fall back to this device's connections identity
   * name, which is what the peer sanitized and stored at pairing time. A
   * collision suffix can make the fallback wrong, which is why the first
   * successful exchange (or a `peer/not-paired` refusal) persists the winner.
   * @param deviceId - the paired peer.
   * @returns one or more alias candidates; empty when the pair is unknown.
   */
  remoteAliasCandidates(deviceId: string): readonly string[] {
    const entry = this.readEntryFile(deviceId)
    if (entry === undefined) return []
    const candidates: string[] = []
    if (entry.remoteAlias !== undefined) candidates.push(entry.remoteAlias)
    const identityName = this.identity().name
    const fallback = sanitizeName(identityName)
    if (fallback !== '' && !candidates.includes(fallback)) candidates.push(fallback)
    // The raw identity name is already sanitized at creation, but a fleet-
    // written identity could differ; only offer it when it is alias-safe.
    if (identityName !== '' && /^[A-Za-z0-9._-]+$/u.test(identityName) && !candidates.includes(identityName)) {
      candidates.push(identityName)
    }
    return candidates
  }

  /**
   * Persist the alias the peer assigned to this device. Written to the pair
   * entry (not the metadata document) so the caller bridge, which reads pair
   * files directly, sees it without a Host restart. Idempotent.
   * @param deviceId - the paired peer.
   * @param alias - the alias to store; empty values are ignored.
   */
  async recordRemoteAlias(deviceId: string, alias: string | undefined): Promise<void> {
    if (alias === undefined || alias === '') return
    const entry = this.readEntryFile(deviceId)
    if (entry === undefined || entry.stick === true || entry.remoteAlias === alias) return
    const raw = this.readPairDocument(deviceId)
    const pairing = raw.pairings[0]
    if (pairing === undefined) return
    raw.pairings = [{ ...pairing, remoteAlias: alias }]
    await this.writePairDocument(deviceId, raw)
    this.emitEvent({ type: 'pair-remote-alias', deviceId })
  }

  /**
   * Backfill a legacy pair's `remoteAlias` before an outbound call. The sealed
   * `/verify` exchange answers with the alias this device is known by on the
   * peer, so no extra protocol is needed. Best effort: an offline peer leaves
   * the fallback candidates in place.
   * @param deviceId - the paired peer.
   * @param signal - optional caller deadline for the sealed verify exchange.
   * @returns the learned alias, or undefined when it could not be read.
   */
  async ensureRemoteAlias(deviceId: string, signal?: AbortSignal): Promise<string | undefined> {
    const entry = this.readEntryFile(deviceId)
    if (entry === undefined) return undefined
    if (entry.remoteAlias !== undefined) return entry.remoteAlias
    const view = this.listPairs().find(pair => pair.deviceId === deviceId)
    const secret = this.secretFor(deviceId)
    if (view === undefined || secret === undefined) return undefined
    const identity = this.identity()
    const result = await new DeviceTransport({ store: this, fetch: this.fetchImpl, now: this.now })
      .probe(view, identity.deviceId, secret.sealKey, signal)
    if (result.ok && result.remoteAlias !== undefined) {
      await this.recordRemoteAlias(deviceId, result.remoteAlias)
      return result.remoteAlias
    }
    return undefined
  }

  /**
   * Inbound credential hashes this device should accept: the current one plus
   * any unexpired `previous` hash retained for the re-key grace window.
   * @param deviceId - the paired peer.
   * @returns one or two hashes, current first.
   */
  inboundTokenHashes(deviceId: string): readonly string[] {
    const entry = this.readEntryFile(deviceId)
    if (entry === undefined || entry.stick === true || entry.tokenHash === undefined) return []
    const hashes = [entry.tokenHash]
    const previous = this.previousOf(entry)
    if (previous !== undefined) hashes.push(previous.tokenHash)
    return hashes
  }

  /** Seal keys that may open an inbound request (current, then grace). */
  sealKeysForOpening(deviceId: string): readonly string[] {
    const entry = this.readEntryFile(deviceId)
    if (entry === undefined || entry.stick === true || entry.sealKey === undefined) return []
    const keys = [entry.sealKey]
    const previous = this.previousOf(entry)
    if (previous !== undefined && previous.sealKey !== entry.sealKey) keys.push(previous.sealKey)
    return keys
  }

  /** Outbound credentials to try: current first, then an unexpired previous. */
  outboundCredentials(deviceId: string): readonly {
    readonly sealKey: string
    readonly outboundToken: string
    readonly current: boolean
  }[] {
    const entry = this.readEntryFile(deviceId)
    if (entry === undefined || entry.stick === true || entry.sealKey === undefined || entry.outboundToken === undefined) return []
    const credentials = [{ sealKey: entry.sealKey, outboundToken: entry.outboundToken, current: true }]
    const previous = this.previousOf(entry)
    if (previous !== undefined && previous.outboundToken !== entry.outboundToken) {
      credentials.push({ sealKey: previous.sealKey, outboundToken: previous.outboundToken, current: false })
    }
    return credentials
  }

  /** The unexpired previous secret set retained after a re-key, if any. */
  private previousOf(entry: {
    previousSealKey?: string
    previousTokenHash?: string
    previousOutboundToken?: string
    previousExpiresAt?: number
  }): { sealKey: string; tokenHash: string; outboundToken: string } | undefined {
    if (entry.previousSealKey === undefined || entry.previousTokenHash === undefined
      || entry.previousOutboundToken === undefined || entry.previousExpiresAt === undefined) return undefined
    if (entry.previousExpiresAt <= this.now()) return undefined
    return {
      sealKey: entry.previousSealKey,
      tokenHash: entry.previousTokenHash,
      outboundToken: entry.previousOutboundToken,
    }
  }

  /**
   * Drop the grace secret set once a call has succeeded with the new keys (or
   * the window expired). Idempotent and cheap when no previous set exists.
   * @param deviceId - the paired peer.
   */
  async clearPreviousRekey(deviceId: string, options: { readonly force?: boolean } = {}): Promise<void> {
    const entry = this.readEntryFile(deviceId)
    if (entry === undefined || entry.previousSealKey === undefined) return
    if (options.force !== true && entry.previousExpiresAt !== undefined && entry.previousExpiresAt > this.now()) return
    await this.dropPrevious(deviceId)
  }

  private async dropPrevious(deviceId: string): Promise<void> {
    const raw = this.readPairDocument(deviceId)
    const pairing = raw.pairings[0]
    if (pairing !== undefined) {
      Reflect.deleteProperty(pairing, 'previousSealKey')
      Reflect.deleteProperty(pairing, 'previousTokenHash')
      Reflect.deleteProperty(pairing, 'previousOutboundToken')
      Reflect.deleteProperty(pairing, 'previousExpiresAt')
      await this.writePairDocument(deviceId, raw)
    }
    await this.mutate((document) => {
      const meta = document.meta[deviceId]
      if (meta !== undefined) Reflect.deleteProperty(meta, 'pendingRekey')
    })
  }

  /**
   * Apply an incoming re-key from the peer. The payload is written from the
   * sender's point of view (its outbound is our inbound), so the bearer fields
   * are swapped. The old secret set is retained as `previous` for the grace
   * window; repeating the same payload is a no-op.
   * @param deviceId - the paired peer that sent the re-key.
   * @param payload - the sender's new secret set.
   * @param at - decision time; defaults to now.
   * @returns whether the new set is stored.
   */
  async applyIncomingRekey(
    deviceId: string,
    payload: { readonly sealKey: string; readonly outboundToken: string; readonly inboundToken: string },
    at: number = this.now(),
  ): Promise<{ readonly ack: boolean }> {
    if (typeof payload.sealKey !== 'string' || typeof payload.outboundToken !== 'string' || typeof payload.inboundToken !== 'string') {
      return { ack: false }
    }
    const next = { sealKey: payload.sealKey, outboundToken: payload.inboundToken }
    const entry = this.readEntryFile(deviceId)
    if (entry?.stick === true) return { ack: false }
    // Same secrets twice is fine: compare the seal/outbound material and verify
    // the inbound bearer against the stored hash (a hash is salted, so equality
    // of two hashes would never hold for the same plaintext).
    if (entry !== undefined && entry.sealKey === next.sealKey && entry.outboundToken === next.outboundToken
      && entry.tokenHash !== undefined && verifyPairingToken(payload.outboundToken, entry.tokenHash)) {
      return { ack: true }
    }
    await this.rewriteSecrets(deviceId, {
      sealKey: next.sealKey,
      outboundToken: next.outboundToken,
      inboundToken: payload.outboundToken,
    }, { keepPrevious: true, at })
    // Remember how to re-send the decision to a peer whose acknowledgement was
    // lost: this side's point of view swaps the sender's bearer fields back.
    await this.mutate((document) => {
      const meta = document.meta[deviceId]
      if (meta === undefined) return
      meta.pendingRekey = {
        sealKey: payload.sealKey,
        outboundToken: payload.inboundToken,
        inboundToken: payload.outboundToken,
      }
    })
    return { ack: true }
  }

  /**
   * Re-send a half-applied re-key while the grace window is open, so both
   * sides converge on the new secrets without a manual re-pair.
   * @param deviceId - the paired peer that may still use the old set.
   * @returns true when the peer acknowledged the stored secrets.
   */
  async retryPendingRekey(deviceId: string): Promise<boolean> {
    const entry = this.readEntryFile(deviceId)
    if (entry?.stick === true) return false
    const previous = entry === undefined ? undefined : this.previousOf(entry)
    if (previous === undefined) return false
    const pending = this.loadDocument().meta[deviceId]?.pendingRekey
    if (pending === undefined) return false
    const view = this.listPairs().find(pair => pair.deviceId === deviceId)
    if (view === undefined) return false
    const ok = await this.postSealed(view, '/api/connections/pair/rekey', this.identity().deviceId, previous.sealKey, pending)
    if (ok) {
      await this.mutate((document) => {
        const meta = document.meta[deviceId]
        if (meta === undefined) return
        Reflect.deleteProperty(meta, 'pendingRekey')
      })
    }
    return ok
  }

  /**
   * Remove a pair locally immediately and notify the peer best effort.
   * @param deviceId - device to remove.
   * @returns whether a local entry existed.
   */
  async removePair(deviceId: string): Promise<boolean> {
    const view = this.listPairs().find(pair => pair.deviceId === deviceId)
    const secret = this.secretFor(deviceId)
    const file = join(this.pairsDir, `${deviceId}.yaml`)
    let existed = true
    try {
      unlinkSync(file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') existed = false
      else throw error
    }
    const now = this.now()
    await this.mutate((document) => {
      Reflect.deleteProperty(document.meta, deviceId)
      if (secret !== undefined && view !== undefined && view.stick !== true) {
        document.removed = {
          ...(document.removed ?? {}),
          [deviceId]: {
            name: view.name,
            at: now,
            expiresAt: now + REMOVAL_NOTE_MAX_AGE_MS,
            sealKey: secret.sealKey,
            endpoints: view.endpoints.map(endpoint => ({ ...endpoint })),
          },
        }
      }
    })
    this.emitEvent({ type: 'pair-removed', deviceId })
    return existed
  }

  /** Small notes for removed devices whose peer has not been told yet. */
  pendingRemovalNotes(): Readonly<Record<string, RemovalNote>> {
    return this.loadDocument().removed ?? {}
  }

  /**
   * Retry the one sealed revoke a removal note exists for. The note's seal key
   * is used only here and never authenticates an incoming call.
   * @param deviceId - removed device id.
   * @returns true when the peer acknowledged the revoke.
   */
  async retryRemovalNote(deviceId: string): Promise<boolean> {
    const note = this.loadDocument().removed?.[deviceId]
    if (note === undefined || note.expiresAt <= this.now()) return false
    const view: PairView = {
      deviceId,
      name: note.name ?? deviceId,
      alias: note.name ?? deviceId,
      fingerprint: '',
      endpoints: note.endpoints,
      createdAt: note.at,
      exposure: 'answer-only',
    }
    const ok = await this.postSealed(
      view,
      '/api/connections/pair/revoke',
      this.identity().deviceId,
      note.sealKey,
      {},
      { timeoutMs: 2_000, record: false },
    )
    if (ok) await this.clearRemovalNote(deviceId)
    return ok
  }

  /** Drop the removal note once the peer has been told. */
  async clearRemovalNote(deviceId: string): Promise<void> {
    await this.mutate((document) => {
      if (document.removed === undefined) return
      Reflect.deleteProperty(document.removed, deviceId)
      if (Object.keys(document.removed).length === 0) Reflect.deleteProperty(document, 'removed')
    })
  }

  /**
   * Rename a pair's local alias.
   * @param deviceId - device to rename.
   * @param name - new display name.
   * @returns the updated view.
   */
  async renamePair(deviceId: string, name: string): Promise<PairView> {
    const entry = this.readEntryFile(deviceId)
    if (entry === undefined) throw new Error('device is not paired')
    const view = await this.mutate(async (document) => {
      const taken = new Set(this.listPairs().filter(view => view.deviceId !== deviceId).map(view => view.alias))
      const alias = uniqueAlias(sanitizeName(name) || entry.alias, taken, deviceId)
      const raw = this.readPairDocument(deviceId)
      const pairing = raw.pairings[0]
      if (pairing === undefined) throw new Error('pair entry is empty')
      raw.pairings = [{ ...pairing, alias }]
      await this.writePairDocument(deviceId, raw)
      const meta = document.meta[deviceId] ?? {
        deviceId,
        name,
        fingerprint: '',
        endpoints: (entry.endpoints ?? []).map(url => ({ url, kind: endpointKind(url) })),
        createdAt: this.now(),
      }
      document.meta[deviceId] = { ...meta, name: sanitizeName(name) || meta.name }
      const next = this.readPairFile(join(this.pairsDir, `${deviceId}.yaml`), document)
      if (next === undefined) throw new Error('pair entry disappeared after rename')
      return next
    })
    this.emitEvent({ type: 'pair-renamed', deviceId })
    return view
  }

  /**
   * Change one pair's exposure (agent access) and record it as a deliberate
   * operator choice. The `exposureMigrated` marker is preserved so the
   * one-time upgrade never undoes this value.
   * @param deviceId - device to change.
   * @param exposure - `debug` for full access, `answer-only` to narrow.
   * @returns the updated view.
   */
  async setPairExposure(deviceId: string, exposure: PeerExposure): Promise<PairView> {
    const entry = this.readEntryFile(deviceId)
    if (entry === undefined) throw new Error('device is not paired')
    if (entry.stick === true) throw new Error('stick pair exposure is fixed')
    const raw = this.readPairDocument(deviceId)
    const pairing = raw.pairings[0]
    if (pairing === undefined) throw new Error('pair entry is empty')
    const migrated = typeof pairing.exposureMigrated === 'number' ? pairing.exposureMigrated : 1
    raw.pairings = [{ ...pairing, exposure, exposureMigrated: migrated }]
    await this.writePairDocument(deviceId, raw)
    const view = await this.mutate((document) => {
      const next = this.readPairFile(join(this.pairsDir, `${deviceId}.yaml`), document)
      if (next === undefined) throw new Error('pair entry disappeared after exposure change')
      return next
    })
    this.emitEvent({ type: 'pair-exposure', deviceId })
    return view
  }

  /**
   * Enable or disable the transparency read surface for one pair.
   *
   * This is independent of `exposure` control: a full-control pair still runs
   * settings, models, sessions, follow, asks, exec, and sync with this off; only
   * `peer.debug*`, captured request bodies, and assistant-stream extras require
   * it. The `debugMigrated` marker is preserved so the one-time opt-out never
   * overwrites an owner's later choice.
   * @param deviceId - device to change.
   * @param enabled - whether debug access is on.
   * @returns the updated view.
   */
  async setPairDebug(deviceId: string, enabled: boolean): Promise<PairView> {
    const entry = this.readEntryFile(deviceId)
    if (entry === undefined) throw new Error('device is not paired')
    if (entry.stick === true) throw new Error('stick pair debug access is fixed')
    const raw = this.readPairDocument(deviceId)
    const pairing = raw.pairings[0]
    if (pairing === undefined) throw new Error('pair entry is empty')
    const migrated = typeof pairing.debugMigrated === 'number' ? pairing.debugMigrated : 1
    raw.pairings = [{ ...pairing, debug: enabled, debugMigrated: migrated }]
    await this.writePairDocument(deviceId, raw)
    const view = await this.mutate((document) => {
      const next = this.readPairFile(join(this.pairsDir, `${deviceId}.yaml`), document)
      if (next === undefined) throw new Error('pair entry disappeared after debug change')
      return next
    })
    this.emitEvent({ type: 'pair-debug', deviceId })
    return view
  }

  /**
   * Change one pair's native-execution mode, preserving every other key in the
   * pair's `exec` block. The write is atomic and survives restart; re-pairing
   * the same device carries the block forward.
   * @param deviceId - device to change.
   * @param mode - `allow`, `ask`, or `off`.
   * @returns the updated view.
   */
  async setPairExecMode(deviceId: string, mode: PeerExecMode): Promise<PairView> {
    const entry = this.readEntryFile(deviceId)
    if (entry === undefined) throw new Error('device is not paired')
    if (entry.stick === true) throw new Error('stick pair exec mode is fixed')
    const raw = this.readPairDocument(deviceId)
    const pairing = raw.pairings[0]
    if (pairing === undefined) throw new Error('pair entry is empty')
    const existing = typeof pairing.exec === 'object' && pairing.exec !== null && !Array.isArray(pairing.exec)
      ? pairing.exec as Record<string, unknown>
      : {}
    raw.pairings = [{ ...pairing, exec: { ...existing, mode } }]
    await this.writePairDocument(deviceId, raw)
    const view = await this.mutate((document) => {
      const next = this.readPairFile(join(this.pairsDir, `${deviceId}.yaml`), document)
      if (next === undefined) throw new Error('pair entry disappeared after exec mode change')
      return next
    })
    this.emitEvent({ type: 'pair-exec-mode', deviceId })
    return view
  }

  /**
   * Record one *verified* contact: a sealed or authenticated response from the
   * exact paired peer. This is the only path that advances `lastSeen`; local
   * activity, the Host's own heartbeat, and an unauthenticated same-host ping
   * must never make a dead device look online.
   * @param deviceId - the peer that answered.
   * @param at - contact time; defaults to now.
   */
  async recordVerifiedContact(deviceId: string, at: number = this.now()): Promise<void> {
    this.enqueueMeta(deviceId, { lastSeen: at, online: true, probeFailures: 0, lastError: undefined, remoteOff: undefined })
  }

  /**
   * Record one failed verified probe. One failure keeps the previous online
   * flag (transient blips); two consecutive failures mark the pair offline.
   * @param deviceId - the peer that failed.
   * @param error - short reason for the device row.
   * @param options - `remoteOff` marks the peer as reachable but switched off.
   */
  async recordProbeFailure(deviceId: string, error: string, options: { readonly remoteOff?: boolean } = {}): Promise<void> {
    const meta = this.pendingMeta.get(deviceId)
      ?? this.loadDocument().meta[deviceId]
    const failures = (meta?.probeFailures ?? 0) + 1
    this.enqueueMeta(deviceId, {
      probeFailures: failures,
      lastError: error,
      ...options.remoteOff === true ? { remoteOff: true } : { remoteOff: undefined },
      ...failures >= 2 ? { online: false } : {},
    })
  }

  /**
   * Update per-endpoint reachability without touching `lastSeen`. Kept for
   * transport diagnostics; reachability alone is not proof the peer is alive.
   * @param deviceId - the paired peer.
   * @param reachability - per-URL result of the last verified probe.
   */
  async recordSeen(deviceId: string, reachability?: Readonly<Record<string, boolean>>): Promise<void> {
    if (reachability !== undefined) this.enqueueMeta(deviceId, { reachability: { ...reachability } })
  }

  /**
   * Persist the endpoint that just carried a device-to-device call, so every
   * surface can show the transport actually in use instead of a guess.
   * @param deviceId - the paired peer.
   * @param transport - the endpoint that answered.
   */
  async recordActiveTransport(deviceId: string, transport: ConnectionTransport): Promise<void> {
    const kind = endpointKindOf(transport.url)
    const existing = this.pendingMeta.get(deviceId)?.lastKnown ?? this.loadDocument().meta[deviceId]?.lastKnown ?? []
    const lastKnown = [{ url: transport.url, kind }, ...existing.filter(endpoint => endpoint.url !== transport.url)].slice(0, 4)
    this.enqueueMeta(deviceId, {
      activeTransport: { url: transport.url, kind: transport.kind, at: transport.at },
      lastKnown,
    })
    this.emitEvent({ type: 'pair-transport', deviceId })
  }

  /**
   * Persist the last compatibility descriptor a peer sent, so Web/TUI can show
   * its release and the sync engine can negotiate after a restart.
   * @param deviceId - the paired peer.
   * @param compat - the peer's descriptor.
   */
  async recordPeerCompat(deviceId: string, compat: SyncCompatDescriptor): Promise<void> {
    this.enqueueMeta(deviceId, { peerCompat: compat })
    this.emitEvent({ type: 'pair-compat', deviceId })
  }

  /**
   * Coalesce one metadata patch. Metadata is best-effort state (a fresh probe
   * refreshes it), so it never takes the writer lock on the caller's path and
   * never surfaces a lock timeout to a sync or setup run.
   */
  private enqueueMeta(deviceId: string, patch: MetaPatch): void {
    const current = this.pendingMeta.get(deviceId) ?? {}
    this.pendingMeta.set(deviceId, { ...current, ...patch })
    this.scheduleMetaFlush()
  }

  private scheduleMetaFlush(delayMs: number = META_FLUSH_DELAY_MS): void {
    if (this.metaFlushTimer !== undefined) return
    this.metaFlushTimer = setTimeout(() => {
      this.metaFlushTimer = undefined
      void this.flushMeta()
    }, Math.max(1, delayMs))
    // Never keep a CLI process alive just to persist best-effort metadata.
    ;(this.metaFlushTimer as { unref?: () => void }).unref?.()
  }

  /** Classify a flush failure: lock contention is expected and never backed off. */
  private metaFailureOf(error: unknown): { readonly kind: string; readonly retryableBackoff: boolean } {
    const code = (error as { readonly code?: unknown } | null | undefined)?.code
    if (code === 'FILE_LOCK_TIMEOUT') return { kind: 'lock', retryableBackoff: false }
    const name = error instanceof Error ? error.name : typeof error
    return { kind: `non-lock:${typeof code === 'string' ? code : name}`, retryableBackoff: true }
  }

  /** Exponential retry delay for repeated non-lock failures, capped. */
  private metaBackoffDelay(): number {
    const exponent = Math.min(8, Math.max(0, this.metaFailureCount - 1))
    return Math.min(META_FLUSH_BACKOFF_MAX_MS, META_FLUSH_DELAY_MS * 2 ** exponent)
  }

  /**
   * Commit every coalesced metadata patch in one locked write. A contended or
   * failed lock keeps the batch queued for the next attempt instead of failing
   * the caller (a probe or sync that already succeeded).
   */
  private async flushMeta(): Promise<void> {
    if (this.metaFlushInFlight) return
    if (this.pendingMeta.size === 0) return
    this.metaFlushInFlight = true
    const batch = new Map(this.pendingMeta)
    this.pendingMeta.clear()
    try {
      await withFileLock(this.invitesPath, async () => {
        const document = this.loadDocument()
        if (this.applyMetaBatch(document, batch)) this.saveDocument(document)
      }, { waitMs: CONNECTIONS_LOCK_WAIT_MS })
      // A clean commit ends any failure streak; the next new failure kind is
      // reported again.
      this.metaFailureKind = undefined
      this.metaFailureCount = 0
    } catch (error) {
      // Re-queue; a later flush retries. Never rethrow: metadata is not worth
      // aborting a sync run or setup over.
      for (const [deviceId, patch] of batch) {
        this.pendingMeta.set(deviceId, { ...(this.pendingMeta.get(deviceId) ?? {}), ...patch })
      }
      const failure = this.metaFailureOf(error)
      if (failure.kind === this.metaFailureKind) this.metaFailureCount += 1
      else {
        this.metaFailureKind = failure.kind
        this.metaFailureCount = 1
      }
      // Report each failure kind once so a persistent filesystem problem does
      // not flood the log on every retry, and only non-lock failures back off.
      if (failure.retryableBackoff && !this.metaFailureLogged.has(failure.kind)) {
        this.metaFailureLogged.add(failure.kind)
        const detail = error instanceof Error ? error.message : String(error)
        this.options.log?.(`connections: metadata flush failed (${failure.kind}): ${detail}`)
      }
      if (failure.retryableBackoff && this.pendingMeta.size > 0) {
        this.scheduleMetaFlush(this.metaBackoffDelay())
      }
    } finally {
      this.metaFlushInFlight = false
      if (this.pendingMeta.size > 0 && this.metaFlushTimer === undefined) this.scheduleMetaFlush()
    }
  }

  /** Merge a metadata batch into one document; true when anything changed. */
  private applyMetaBatch(document: StoreDocument, batch: ReadonlyMap<string, MetaPatch>): boolean {
    let changed = false
    for (const [deviceId, patch] of batch) {
      const meta = document.meta[deviceId]
      if (meta === undefined) continue
      for (const [key, value] of Object.entries(patch)) {
        const record = meta as unknown as Record<string, unknown>
        if (value === undefined) {
          if (Object.hasOwn(record, key)) { Reflect.deleteProperty(record, key); changed = true }
          continue
        }
        if (sameMetaValue(record[key], value)) continue
        record[key] = value
        changed = true
      }
    }
    return changed
  }

  /**
   * Flush coalesced metadata now and stop the timer. Called on Host shutdown so
   * a last-seen or transport update is not lost; safe to call repeatedly.
   */
  async flushMetaNow(): Promise<void> {
    if (this.metaFlushTimer !== undefined) {
      clearTimeout(this.metaFlushTimer)
      this.metaFlushTimer = undefined
    }
    while (this.metaFlushInFlight) await new Promise(resolve => setTimeout(resolve, 10))
    await this.flushMeta()
  }

  /** Cancel the pending flush timer; the Host calls {@link flushMetaNow} first. */
  dispose(): void {
    if (this.metaFlushTimer !== undefined) {
      clearTimeout(this.metaFlushTimer)
      this.metaFlushTimer = undefined
    }
  }

  /**
   * Push this device's current advertised endpoints to one paired peer over
   * its sealed control channel. A joiner calls this after the inviter accepts
   * so both sides hold the other's *current* list instead of the snapshot
   * carried by the invite/join. Best effort; false when the peer is
   * unreachable on every known transport.
   * @param deviceId - the paired peer to notify.
   * @param endpoints - explicit list; omits to read the live provider.
   * @returns true when one transport accepted the sealed update.
   */
  async announceEndpoints(
    deviceId: string,
    endpoints?: readonly ConnectionEndpoint[],
  ): Promise<boolean> {
    const secret = this.secretFor(deviceId)
    if (secret === undefined) return false
    const view = this.listPairs().find(pair => pair.deviceId === deviceId)
    if (view === undefined || view.stick === true) return false
    const identity = this.identity()
    const advertised = endpoints ?? await this.currentEndpoints()
    const peerRemote = view.endpoints.some(endpoint => endpointKindOf(endpoint.url) !== 'loopback')
    const usable = filterEndpoints(advertised, { allowLoopback: !peerRemote })
    if (usable.length === 0) return false
    // Keep the announcement pending until the peer acknowledges it, so a
    // transient failure is retried instead of silently dropping the new list.
    this.enqueueMeta(deviceId, {
      pendingAnnounce: { endpoints: usable, remoteAlias: view.alias, at: this.now() },
    })
    const ok = await this.postSealed(view, '/api/connections/pair/update', identity.deviceId, secret.sealKey, {
      endpoints: usable,
      // Tell the peer the alias it must use for this device. A rename on this
      // side changes the peer's `remoteAlias`; without this the peer keeps
      // dialing the old name and every call fails `peer/not-paired`.
      remoteAlias: view.alias,
    })
    if (ok) this.enqueueMeta(deviceId, { pendingAnnounce: undefined })
    return ok
  }

  /**
   * Retry a pending endpoint announcement. Returns true when it was delivered
   * or there was nothing pending.
   * @param deviceId - the paired peer.
   */
  async retryPendingAnnounce(deviceId: string): Promise<boolean> {
    const pending = this.pendingMeta.get(deviceId)?.pendingAnnounce
      ?? this.loadDocument().meta[deviceId]?.pendingAnnounce
    if (pending === undefined) return true
    const secret = this.secretFor(deviceId)
    const view = this.listPairs().find(pair => pair.deviceId === deviceId)
    if (secret === undefined || view === undefined || view.stick === true) return false
    const ok = await this.postSealed(view, '/api/connections/pair/update', this.identity().deviceId, secret.sealKey, {
      endpoints: pending.endpoints,
      ...(pending.remoteAlias === undefined ? {} : { remoteAlias: pending.remoteAlias }),
    })
    if (ok) this.enqueueMeta(deviceId, { pendingAnnounce: undefined })
    return ok
  }

  /** Candidate addresses learned from a sealed request, not yet confirmed. */
  candidatesFor(deviceId: string): readonly ConnectionEndpoint[] {
    const meta = this.pendingMeta.get(deviceId)?.candidates ?? this.loadDocument().meta[deviceId]?.candidates
    return meta ?? []
  }

  /**
   * Record a candidate address learned from a sealed request that arrived
   * directly from a local-network address. It is used only after a sealed
   * check confirms the device id.
   */
  recordCandidate(deviceId: string, url: string): Promise<void> {
    const kind = endpointKindOf(url)
    if (kind === 'last-known' || kind === 'loopback') return Promise.resolve()
    const existing = this.candidatesFor(deviceId).filter(endpoint => endpoint.url !== url)
    const next = [{ url, kind }, ...existing].slice(0, 8)
    this.enqueueMeta(deviceId, { candidates: next })
    return Promise.resolve()
  }

  /** Promote a confirmed candidate into the peer's endpoint list. */
  async promoteCandidate(deviceId: string, url: string): Promise<void> {
    const kind = endpointKindOf(url)
    if (kind === 'last-known' || kind === 'loopback') return
    const view = this.listPairs().find(pair => pair.deviceId === deviceId)
    if (view === undefined || view.stick === true) return
    const endpoints = [{ url, kind }, ...view.endpoints.filter(endpoint => endpoint.url !== url)]
    await this.updateEndpoints(deviceId, endpoints, undefined, { allowLoopback: false })
    const remaining = this.candidatesFor(deviceId).filter(endpoint => endpoint.url !== url)
    this.enqueueMeta(deviceId, { candidates: remaining })
  }

  /**
   * POST one sealed control message to a peer, trying every endpoint in rank
   * order (reachable first). Shared by endpoint announcements and re-key.
   * @param view - the peer's pair view.
   * @param path - pairing control route (`/api/connections/pair/...`).
   * @param identityId - this device's id (the peer resolves the sender by it).
   * @param sealKey - the shared sealing key.
   * @param payload - JSON payload to seal.
   * @returns true when one transport answered OK.
   */
  async postSealed(
    view: PairView | undefined,
    path: string,
    identityId: string,
    sealKey: string,
    payload: unknown,
    options: { readonly timeoutMs?: number; readonly record?: boolean } = {},
  ): Promise<boolean> {
    return (await this.postSealedResult(view, path, identityId, sealKey, payload, options)).ok
  }

  /**
   * POST one sealed control message and return the peer's JSON reply as well
   * as success. Setup uses the reply to exchange the two sides' setup
   * decisions and converge on one deterministic winner.
   */
  async postSealedResult(
    view: PairView | undefined,
    path: string,
    identityId: string,
    sealKey: string,
    payload: unknown,
    options: { readonly timeoutMs?: number; readonly record?: boolean } = {},
  ): Promise<{ ok: boolean; data?: unknown; status?: number; code?: string }> {
    if (view === undefined) return { ok: false }
    const result = await new DeviceTransport({ store: this, fetch: this.fetchImpl, now: this.now })
      .postSealed(view, path, identityId, sealKey, payload, options)
    return {
      ok: result.ok,
      ...result.data === undefined ? {} : { data: result.data },
      ...result.status === undefined ? {} : { status: result.status },
      ...result.code === undefined ? {} : { code: result.code },
    }
  }

  /**
   * Merge an endpoint update received from the peer. Loopback is accepted only
   * when the update arrived directly on a loopback socket; an update that
   * leaves no usable address never replaces a list that has some. Addresses
   * live only in the state file, never in the pair file.
   */
  async updateEndpoints(
    deviceId: string,
    endpoints: readonly ConnectionEndpoint[],
    remoteAlias?: string,
    options: { readonly allowLoopback?: boolean } = {},
  ): Promise<void> {
    const raw = this.readPairDocument(deviceId)
    const pairing = raw.pairings[0]
    if (pairing?.stick === true) return
    const existing = this.listPairs().find(pair => pair.deviceId === deviceId)?.endpoints ?? []
    const usable = filterEndpoints(endpoints, { allowLoopback: options.allowLoopback === true })
    const next = usable.length > 0 ? usable : existing
    if (pairing !== undefined) {
      const hadAddresses = pairing.endpoints !== undefined || pairing.endpoint !== undefined
      if (hadAddresses) await this.backupPairFile(deviceId)
      const { endpoints: _endpoints, endpoint: _endpoint, ...rest } = pairing
      raw.pairings = [{
        ...rest,
        // The sender's alias for this device is the name it expects us to
        // present; store it so the next outbound call addresses the sender by
        // the name it actually recognizes.
        ...(typeof remoteAlias === 'string' && remoteAlias !== '' ? { remoteAlias } : {}),
      }]
      if (hadAddresses || (typeof remoteAlias === 'string' && remoteAlias !== '')) {
        await this.writePairDocument(deviceId, raw)
      }
    }
    // A recorded transport that the peer no longer advertises is stale; drop it
    // so the UI falls back to the new ranked list.
    const current = this.pendingMeta.get(deviceId)?.activeTransport
      ?? this.loadDocument().meta[deviceId]?.activeTransport
    const staleTransport = current !== undefined
      && !next.some(endpoint => endpoint.url === current.url)
    this.enqueueMeta(deviceId, {
      endpoints: next.map(endpoint => ({ ...endpoint })),
      ...staleTransport ? { activeTransport: undefined } : {},
    })
    this.emitEvent({ type: 'pair-endpoints', deviceId })
  }

  /**
   * Write one pair document, backing up an old row that still carries
   * addresses and stripping addresses so they live only in the state file.
   */
  private async writePairDocument(
    deviceId: string,
    raw: { version: 1; device: string; pairings: Array<Record<string, unknown>> },
  ): Promise<void> {
    const hadAddresses = raw.pairings.some(pairing => pairing.endpoints !== undefined || pairing.endpoint !== undefined)
    if (hadAddresses) await this.backupPairFile(deviceId)
    raw.pairings = raw.pairings.map((pairing) => {
      const { endpoints: _endpoints, endpoint: _endpoint, ...rest } = pairing
      return rest
    })
    await writeFileAtomic(join(this.pairsDir, `${deviceId}.yaml`), stringifyYaml(raw), { mode: 0o600, dirMode: 0o700 })
  }

  /** Copy an old pair file that still carries addresses to a backup before rewriting it. */
  private async backupPairFile(deviceId: string): Promise<void> {
    const source = join(this.pairsDir, `${deviceId}.yaml`)
    const dir = join(this.connectionsDir, 'pairs-backup')
    const target = join(dir, `${deviceId}.yaml`)
    try {
      if (existsSync(target)) return
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      await writeFileAtomic(target, readFileSync(source, 'utf8'), { mode: 0o600, dirMode: 0o700 })
    } catch {
      // A backup failure must not block the migration write.
    }
  }

  /**
   * Write one symmetric pair entry from a shared secret.
   * @param input - peer identity, shared nonce, and endpoints.
   * @returns the new view.
   */
  async commitPair(input: {
    readonly deviceId: string
    readonly name: string
    readonly peerPublicKeys: PublicKeys
    readonly nonce: string
    readonly endpoints: readonly ConnectionEndpoint[]
    readonly fingerprint: string
    /** Alias the peer assigned to this device, from the accept response. */
    readonly remoteAlias?: string
  }): Promise<PairView> {
    const planned = this.planPairEntry(input)
    // The pair entry file is independent of invites.json; write it outside the
    // writer lock so a slow filesystem replace never blocks metadata writers.
    await writeFileAtomic(planned.path, stringifyYaml(planned.doc), { mode: 0o600, dirMode: 0o700 })
    await this.mutate((document) => {
      document.meta[input.deviceId] = planned.meta
      dropRemovalNote(document, input.deviceId)
    })
    this.emitEvent({ type: 'pair-created', deviceId: input.deviceId, ...planned.meta.generation === undefined ? {} : { generation: planned.meta.generation } })
    const view = this.readPairFile(planned.path, this.listPairsDocument())
    if (view === undefined) throw new Error('pair entry did not validate after write')
    return view
  }

  /** Build one pair entry document and its metadata without touching the disk. */
  private planPairEntry(input: {
    readonly deviceId: string
    readonly name: string
    readonly peerPublicKeys: PublicKeys
    readonly nonce: string
    readonly endpoints: readonly ConnectionEndpoint[]
    readonly fingerprint: string
    readonly remoteAlias?: string
  }): { path: string; doc: Record<string, unknown>; meta: PairMeta; alias: string } {
    // The id becomes a file name, so it must never contain a path.
    if (!isDeviceId(input.deviceId)) throw new Error('pairing has an invalid device id')
    const identity = this.identity()
    const secrets = derivePairSecrets(
      identity.keys,
      input.peerPublicKeys,
      input.nonce,
      identity.deviceId,
      input.deviceId,
    )
    mkdirSync(this.pairsDir, { recursive: true, mode: 0o700 })
    const taken = new Set(this.listPairs().filter(view => view.deviceId !== input.deviceId).map(view => view.alias))
    const alias = uniqueAlias(input.name, taken, input.deviceId)
    const existingExec = this.existingExecBlock(input.deviceId)
    const pairing = {
      alias,
      ...(input.remoteAlias === undefined || input.remoteAlias === '' ? {} : { remoteAlias: input.remoteAlias }),
      peer: input.deviceId,
      // Owner directive: a device the operator paired themselves is fully
      // transparent to their own agents by default. The per-pair `exposure`
      // knob can still narrow this to `answer-only`.
      exposure: 'debug' as const,
      exposureMigrated: 1,
      // Control is full by default; transparency is a separate, explicit
      // opt-in the owner enables per device. The marker makes the one-time
      // migration idempotent and preserves a later owner choice.
      debug: false,
      debugMigrated: 1,
      pairId: input.deviceId,
      localPairId: identity.deviceId,
      sealKey: secrets.sealKey,
      tokenHash: hashPairingToken(secrets.inboundToken),
      outboundToken: secrets.outboundToken,
      create: { freshOnly: true },
      ...(existingExec === undefined ? {} : { exec: existingExec }),
    }
    return {
      path: join(this.pairsDir, `${input.deviceId}.yaml`),
      alias,
      doc: { version: 1, device: identity.name, pairings: [pairing] },
      meta: {
        deviceId: input.deviceId,
        name: sanitizeName(input.name) || alias,
        fingerprint: input.fingerprint,
        endpoints: normalizeStoredEndpoints(input.endpoints),
        createdAt: this.now(),
        generation: randomUUID(),
      },
    }
  }

  /** Current document with coalesced metadata included, for read-only views. */
  private listPairsDocument(): StoreDocument {
    const document = this.loadDocument()
    if (this.pendingMeta.size > 0) this.applyMetaBatch(document, this.pendingMeta)
    return document
  }

  /**
   * Replace one pair's key material from an explicit secret set. Used by
   * re-key after both sides agreed on the new nonce. With `keepPrevious`, the
   * old set is retained for the grace window so a half-applied re-key still
   * authenticates.
   */
  async rewriteSecrets(
    deviceId: string,
    secret: PairSecrets,
    options: { readonly keepPrevious?: boolean; readonly at?: number } = {},
  ): Promise<void> {
    // The pair entry lives in its own file; replace it outside the invites lock
    // so a slow rename cannot contend with a concurrent metadata write.
    const raw = this.readPairDocument(deviceId)
    const pairing = raw.pairings[0]
    if (pairing === undefined) throw new Error('device is not paired')
    if (pairing.stick === true) throw new Error('stick pair has no credentials to re-key')
    const nextSealKey = secret.sealKey
    const nextTokenHash = hashPairingToken(secret.inboundToken)
    const nextOutbound = secret.outboundToken
    const old = {
      sealKey: typeof pairing.sealKey === 'string' ? pairing.sealKey : undefined,
      tokenHash: typeof pairing.tokenHash === 'string' ? pairing.tokenHash : undefined,
      outboundToken: typeof pairing.outboundToken === 'string' ? pairing.outboundToken : undefined,
    }
    const changed = old.sealKey !== nextSealKey || old.tokenHash !== nextTokenHash || old.outboundToken !== nextOutbound
    const previous = options.keepPrevious === true && changed
      && old.sealKey !== undefined && old.tokenHash !== undefined && old.outboundToken !== undefined
      ? {
        previousSealKey: old.sealKey,
        previousTokenHash: old.tokenHash,
        previousOutboundToken: old.outboundToken,
        previousExpiresAt: (options.at ?? this.now()) + REKEY_GRACE_MS,
      }
      : {}
    if (options.keepPrevious !== true) {
      Reflect.deleteProperty(pairing, 'previousSealKey')
      Reflect.deleteProperty(pairing, 'previousTokenHash')
      Reflect.deleteProperty(pairing, 'previousOutboundToken')
      Reflect.deleteProperty(pairing, 'previousExpiresAt')
    }
    raw.pairings = [{
      ...pairing,
      sealKey: nextSealKey,
      tokenHash: nextTokenHash,
      outboundToken: nextOutbound,
      ...previous,
    }]
    await this.writePairDocument(deviceId, raw)
    await this.mutate((document) => {
      const meta = document.meta[deviceId]
      if (meta !== undefined) meta.rekeyedAt = this.now()
    })
    // Drop the grace set once it has expired; a successful call with the new
    // keys clears it earlier through `clearPreviousRekey`.
    await this.clearPreviousRekey(deviceId)
    this.emitEvent({ type: 'pair-rekeyed', deviceId })
  }

  /** Persist one in-flight join so a restart between join and accept recovers. */
  private async persistJoin(record: JoinRecord): Promise<void> {
    mkdirSync(this.connectionsDir, { recursive: true, mode: 0o700 })
    await withFileLock(this.joinsPath, async () => {
      const document = this.loadJoinDocument()
      document.joins[record.requestId] = record
      await writeFileAtomic(this.joinsPath, `${JSON.stringify(document, undefined, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
    })
  }

  private async readJoin(requestId: string): Promise<JoinRecord | undefined> {
    try {
      return this.loadJoinDocument().joins[requestId]
    } catch {
      return undefined
    }
  }

  private async forgetJoin(requestId: string): Promise<void> {
    try {
      await withFileLock(this.joinsPath, async () => {
        const document = this.loadJoinDocument()
        if (document.joins[requestId] === undefined) return
        Reflect.deleteProperty(document.joins, requestId)
        await writeFileAtomic(this.joinsPath, `${JSON.stringify(document, undefined, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      })
    } catch {
      // A join record left behind is harmless; expiry drops it on the next read.
    }
  }

  private loadJoinDocument(): JoinDocument {
    try {
      const parsed = JSON.parse(readFileSync(this.joinsPath, 'utf8')) as Partial<JoinDocument>
      if (parsed.version === 1 && parsed.joins !== null && typeof parsed.joins === 'object') {
        const now = this.now()
        const joins: Record<string, JoinRecord> = {}
        for (const [id, record] of Object.entries(parsed.joins)) {
          if (record !== null && typeof record === 'object' && record.invite.expiresAt > now) joins[id] = record
        }
        return { version: 1, joins }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return { version: 1, joins: {} }
  }

  /** Remember the parsed invite for the poll that follows a successful join. */
  rememberInvite(requestId: string, invite: InvitePayload): void {
    this.inspectInviteTokenCache.set(requestId, invite)
  }

  /** The invite decoded during {@link join}, keyed by request id. */
  cachedInvite(requestId: string): InvitePayload | undefined {
    return this.inspectInviteTokenCache.get(requestId)
  }

  /** The existing pair's `exec` block, carried across a re-pair of the same device. */
  private existingExecBlock(deviceId: string): Record<string, unknown> | undefined {
    try {
      const raw = readFileSync(join(this.pairsDir, `${deviceId}.yaml`), 'utf8')
      const parsed: unknown = parseYaml(raw)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
      const pairings = (parsed as { pairings?: unknown }).pairings
      if (!Array.isArray(pairings) || pairings.length === 0) return undefined
      const first = pairings[0]
      if (first === null || typeof first !== 'object' || Array.isArray(first)) return undefined
      const exec = (first as { exec?: unknown }).exec
      return exec !== null && typeof exec === 'object' && !Array.isArray(exec)
        ? { ...(exec as Record<string, unknown>) }
        : undefined
    } catch {
      return undefined
    }
  }

  private readPairFile(path: string, document: StoreDocument): PairView | undefined {
    let parsed
    try {
      parsed = parsePairingsDocument(readFileSync(path, 'utf8'), path)
    } catch {
      return undefined
    }
    const pairing = parsed.pairings[0]
    if (pairing === undefined) return undefined
    // A pair entry is bound to the local identity that created it. Resetting
    // the identity keys (a new deviceId) invalidates every old pair entry:
    // the shared secrets belong to the old device, so the pairing must be
    // re-established instead of silently continuing with stale credentials.
    if (pairing.localPairId !== undefined && pairing.localPairId !== this.identity().deviceId) return undefined
    const deviceId = pairing.pairId ?? pairing.peer
    const meta = document.meta[deviceId]
    const stored = meta?.endpoints ?? (pairing.endpoints ?? (pairing.endpoint === undefined ? [] : [pairing.endpoint]))
      .map(url => ({ url, kind: endpointKindOf(url) }))
    const endpoints = normalizeStoredEndpoints(stored, meta?.lastKnown)
    return {
      deviceId,
      name: meta?.name ?? pairing.alias,
      alias: pairing.alias,
      ...(typeof pairing.remoteAlias === 'string' && pairing.remoteAlias !== ''
        ? { remoteAlias: pairing.remoteAlias }
        : {}),
      fingerprint: meta?.fingerprint ?? '',
      endpoints,
      createdAt: meta?.createdAt ?? 0,
      ...(meta?.generation === undefined ? {} : { generation: meta.generation }),
      ...(meta?.peerCompat === undefined ? {} : { peerCompat: meta.peerCompat }),
      ...(meta?.lastSeen === undefined ? {} : { lastSeen: meta.lastSeen }),
      ...(meta?.lastError === undefined ? {} : { lastError: meta.lastError }),
      ...(meta?.remoteOff === true ? { remoteOff: true } : {}),
      // Online is derived, never persisted as a bare claim: the last verified
      // contact must be fresh *and* the last probe must have succeeded.
      ...(this.isOnline(meta) ? { online: true } : { online: false }),
      ...(meta?.reachability === undefined ? {} : { reachability: meta.reachability }),
      ...(meta?.activeTransport === undefined ? {} : { activeTransport: meta.activeTransport }),
      ...(meta?.rekeyedAt === undefined ? {} : { rekeyedAt: meta.rekeyedAt }),
      exposure: pairing.exposure,
      debug: pairing.debug === true,
      ...(pairing.sessionAccess === undefined ? {} : { sessionAccess: pairing.sessionAccess }),
      ...(pairing.worker === undefined ? {} : { worker: true as const }),
      ...(pairing.stick === true ? { stick: true as const } : { execMode: effectiveExecMode(pairing.exec, pairing) }),
    }
  }

  /** Freshness window for the green dot; a verified contact older than this is stale. */
  private static readonly ONLINE_TTL_MS = 90_000

  private isOnline(meta: PairMeta | undefined): boolean {
    if (meta === undefined || meta.online !== true || meta.lastSeen === undefined) return false
    return this.now() - meta.lastSeen < PairStore.ONLINE_TTL_MS
  }

  private readEntryFile(deviceId: string): {
    alias: string
    remoteAlias?: string
    endpoints?: readonly string[]
    sealKey?: string
    outboundToken?: string
    tokenHash?: string
    previousSealKey?: string
    previousTokenHash?: string
    previousOutboundToken?: string
    previousExpiresAt?: number
    stick?: true
  } | undefined {
    const path = join(this.pairsDir, `${deviceId}.yaml`)
    let parsed
    try {
      parsed = parsePairingsDocument(readFileSync(path, 'utf8'), path)
    } catch {
      return undefined
    }
    const pairing = parsed.pairings[0]
    if (pairing === undefined || pairing.pairId !== deviceId) return undefined
    if (pairing.localPairId !== undefined && pairing.localPairId !== this.identity().deviceId) return undefined
    return {
      alias: pairing.alias,
      ...(typeof pairing.remoteAlias === 'string' && pairing.remoteAlias !== '' ? { remoteAlias: pairing.remoteAlias } : {}),
      ...(pairing.endpoints === undefined ? {} : { endpoints: pairing.endpoints }),
      ...(pairing.sealKey === undefined ? {} : { sealKey: pairing.sealKey }),
      ...(pairing.outboundToken === undefined ? {} : { outboundToken: pairing.outboundToken }),
      ...(pairing.tokenHash === undefined ? {} : { tokenHash: pairing.tokenHash }),
      ...(typeof pairing.previousSealKey === 'string' ? { previousSealKey: pairing.previousSealKey } : {}),
      ...(typeof pairing.previousTokenHash === 'string' ? { previousTokenHash: pairing.previousTokenHash } : {}),
      ...(typeof pairing.previousOutboundToken === 'string' ? { previousOutboundToken: pairing.previousOutboundToken } : {}),
      ...(typeof pairing.previousExpiresAt === 'number' ? { previousExpiresAt: pairing.previousExpiresAt } : {}),
      ...(pairing.stick === true ? { stick: true as const } : {}),
    }
  }

  private readPairDocument(deviceId: string): {
    version: 1
    device: string
    pairings: Array<Record<string, unknown>>
  } {
    const path = join(this.pairsDir, `${deviceId}.yaml`)
    const raw = readFileSync(path, 'utf8')
    const parsed: unknown = parseYaml(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('pair entry is not a mapping')
    const record = parsed as Record<string, unknown>
    if (!Array.isArray(record.pairings)) throw new Error('pair entry has no pairings list')
    return {
      version: 1,
      device: typeof record.device === 'string' ? record.device : this.identity().name,
      pairings: record.pairings as Array<Record<string, unknown>>,
    }
  }

  private loadDocument(): StoreDocument {
    try {
      const parsed = JSON.parse(readFileSync(this.invitesPath, 'utf8')) as Partial<StoreDocument>
      if (parsed.version === 1 && Array.isArray(parsed.invites) && Array.isArray(parsed.pending)) {
        const document: StoreDocument = {
          version: 1,
          invites: parsed.invites,
          pending: parsed.pending,
          meta: parsed.meta ?? {},
          ...(parsed.removed === undefined ? {} : { removed: parsed.removed }),
        }
        this.prune(document)
        return document
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return { version: 1, invites: [], pending: [], meta: {} }
  }

  /**
   * Serialize one read-modify-write cycle across processes, then commit the
   * document atomically. Every mutator goes through here so the CLI and a
   * running Host cannot lose each other's invites, pending joins, or metadata.
   */
  private async mutate<T>(operation: (document: StoreDocument) => T | Promise<T>): Promise<T> {
    mkdirSync(this.connectionsDir, { recursive: true, mode: 0o700 })
    return await withFileLock(this.invitesPath, async () => {
      const document = this.loadDocument()
      // Carry any coalesced metadata into this write so the fast metadata path
      // and the invite/pair mutations never overwrite each other.
      const batch = new Map(this.pendingMeta)
      this.applyMetaBatch(document, batch)
      const result = await operation(document)
      this.saveDocument(document)
      this.settlePendingMeta(batch)
      return result
    }, { waitMs: CONNECTIONS_LOCK_WAIT_MS })
  }

  /** Drop a committed metadata batch, keeping any newer patch enqueued meanwhile. */
  private settlePendingMeta(batch: ReadonlyMap<string, MetaPatch>): void {
    for (const [deviceId, patch] of batch) {
      const current = this.pendingMeta.get(deviceId)
      if (current === undefined) continue
      const remaining: MetaPatch = { ...current }
      for (const [key, value] of Object.entries(patch)) {
        const record = remaining as Record<string, unknown>
        if (!Object.hasOwn(record, key)) continue
        if (sameMetaValue(record[key], value)) Reflect.deleteProperty(record, key)
      }
      if (Object.keys(remaining).length === 0) this.pendingMeta.delete(deviceId)
      else this.pendingMeta.set(deviceId, remaining)
    }
    if (this.pendingMeta.size > 0) this.scheduleMetaFlush()
  }

  private saveDocument(document: StoreDocument): void {
    mkdirSync(this.connectionsDir, { recursive: true, mode: 0o700 })
    const content = `${JSON.stringify(document, undefined, 2)}\n`
    const temp = `${this.invitesPath}.${randomBytes(6).toString('hex')}.tmp`
    try {
      writeFileSync(temp, content, { mode: 0o600, flag: 'wx' })
      renameSync(temp, this.invitesPath)
    } catch (error) {
      try { unlinkSync(temp) } catch { /* temp never created or already renamed */ }
      throw error
    }
    try { chmodSync(this.invitesPath, 0o600) } catch { /* non-POSIX filesystem */ }
  }

  private prune(document: StoreDocument): void {
    const now = this.now()
    if (document.removed !== undefined) {
      for (const [deviceId, note] of Object.entries(document.removed)) {
        if (typeof note.expiresAt !== 'number' || note.expiresAt <= now) Reflect.deleteProperty(document.removed, deviceId)
      }
      if (Object.keys(document.removed).length === 0) Reflect.deleteProperty(document, 'removed')
    }
    document.invites = document.invites.filter(invite => invite.expiresAt > now - 60_000)
    for (const pending of document.pending) {
      if (pending.status === 'pending' && pending.expiresAt <= now) pending.status = 'expired'
    }
    // Keep settled requests for a short window so the joiner can read the
    // final status, then drop them.
    document.pending = document.pending.filter(pending => pending.status === 'pending' || now - pending.expiresAt < 10 * 60_000)
  }
}

function dropRemovalNote(document: StoreDocument, deviceId: string): void {
  if (document.removed === undefined) return
  Reflect.deleteProperty(document.removed, deviceId)
  if (Object.keys(document.removed).length === 0) Reflect.deleteProperty(document, 'removed')
}

function isEndpoint(value: unknown): value is ConnectionEndpoint {
  return value !== null && typeof value === 'object'
    && typeof (value as ConnectionEndpoint).url === 'string'
    && typeof (value as ConnectionEndpoint).kind === 'string'
}

function endpointKind(url: string): ConnectionEndpoint['kind'] {
  return endpointKindOf(url)
}

/**
 * Normalize stored endpoints: derive kinds from addresses, ignore loopback
 * entries for a remote device (one that has a non-loopback address), and
 * append the last-known fallback list.
 */
function normalizeStoredEndpoints(
  stored: readonly ConnectionEndpoint[],
  lastKnown?: readonly ConnectionEndpoint[],
): ConnectionEndpoint[] {
  const derived = stored
    .filter(endpoint => typeof (endpoint as { url?: unknown }).url === 'string')
    .map(endpoint => ({ url: endpoint.url, kind: endpointKindOf(endpoint.url) }))
    .filter(endpoint => endpoint.kind !== 'last-known')
  const hasRemote = derived.some(endpoint => endpoint.kind !== 'loopback')
  const usable = hasRemote ? derived.filter(endpoint => endpoint.kind !== 'loopback') : derived
  const seen = new Set(usable.map(endpoint => endpoint.url))
  const fallback: ConnectionEndpoint[] = []
  for (const endpoint of lastKnown ?? []) {
    if (typeof (endpoint as { url?: unknown }).url !== 'string' || seen.has(endpoint.url)) continue
    const kind = endpointKindOf(endpoint.url)
    if (kind === 'last-known' || (kind === 'loopback' && hasRemote)) continue
    seen.add(endpoint.url)
    fallback.push({ url: endpoint.url, kind: 'last-known' })
  }
  return [...usable, ...fallback]
}

function parseInvitePayload(raw: Record<string, unknown>): InvitePayload {
  const publicKeys = raw.publicKeys
  if (publicKeys === null || typeof publicKeys !== 'object' || Array.isArray(publicKeys)) throw new Error('invite publicKeys are missing')
  const keys = publicKeys as Record<string, unknown>
  if (typeof keys.x25519 !== 'string' || typeof keys.ed25519 !== 'string') throw new Error('invite public keys are malformed')
  if (typeof raw.deviceId !== 'string' || typeof raw.deviceName !== 'string' || typeof raw.fingerprint !== 'string'
    || typeof raw.nonce !== 'string' || raw.nonce.length < 16
    || typeof raw.expiresAt !== 'number' || typeof raw.createdAt !== 'number'
    || !Array.isArray(raw.endpoints)) {
    throw new Error('invite payload is malformed')
  }
  const endpoints = raw.endpoints.filter(isEndpoint)
  return {
    v: 1,
    deviceId: raw.deviceId,
    deviceName: raw.deviceName,
    fingerprint: raw.fingerprint,
    publicKeys: { x25519: keys.x25519, ed25519: keys.ed25519 },
    endpoints,
    nonce: raw.nonce,
    createdAt: raw.createdAt,
    expiresAt: raw.expiresAt,
  }
}

function parseJoinRequest(body: unknown): {
  requestId: string
  pollToken: string
  inviteNonce: string
  deviceId: string
  deviceName: string
  fingerprint: string
  publicKeys: PublicKeys
  endpoints: readonly ConnectionEndpoint[]
  proof: { nonce: string; signature: string }
  alias?: string
} {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('pair request must be an object')
  const record = body as Record<string, unknown>
  const keys = record.publicKeys
  const proof = record.proof
  if (keys === null || typeof keys !== 'object' || Array.isArray(keys)
    || proof === null || typeof proof !== 'object' || Array.isArray(proof)) {
    throw new Error('pair request is missing keys or proof')
  }
  const keyRecord = keys as Record<string, unknown>
  const proofRecord = proof as Record<string, unknown>
  if (typeof record.requestId !== 'string' || record.requestId.length < 8 || record.requestId.length > 128
    || typeof record.pollToken !== 'string' || record.pollToken.length < 16
    || typeof record.inviteNonce !== 'string' || typeof record.deviceId !== 'string'
    || typeof record.deviceName !== 'string' || typeof record.fingerprint !== 'string'
    || typeof keyRecord.x25519 !== 'string' || typeof keyRecord.ed25519 !== 'string'
    || typeof proofRecord.nonce !== 'string' || typeof proofRecord.signature !== 'string'
    || !Array.isArray(record.endpoints)) {
    throw new Error('pair request is malformed')
  }
  return {
    requestId: record.requestId,
    pollToken: record.pollToken,
    inviteNonce: record.inviteNonce,
    deviceId: record.deviceId,
    deviceName: record.deviceName,
    fingerprint: record.fingerprint,
    publicKeys: { x25519: keyRecord.x25519, ed25519: keyRecord.ed25519 },
    endpoints: record.endpoints.filter(isEndpoint),
    proof: { nonce: proofRecord.nonce, signature: proofRecord.signature },
    ...(typeof record.alias === 'string' && /^[A-Za-z0-9._-]+$/u.test(record.alias) ? { alias: record.alias } : {}),
  }
}

/** Canonical bytes a joining device signs to prove key possession. */
export function joinProofData(inviteNonce: string, deviceId: string, requestId: string, proofNonce: string): string {
  return `enpoi-pair-request:v1:${inviteNonce}:${deviceId}:${requestId}:${proofNonce}`
}

/** Most unapproved requests that may wait at once before new tailnet requests are refused. */
const MAX_WAITING_TAILNET_JOINS = 20

/** How long the other device may take to answer a tailnet pairing request. */
const TAILNET_JOIN_TIMEOUT_MS = 15_000

/** Canonical bytes a tailnet pairing caller signs to prove key possession. */
export function tailnetProofData(deviceId: string, requestId: string, proofNonce: string): string {
  return `enpoi-tailnet-pair-request:v1:${deviceId}:${requestId}:${proofNonce}`
}

function parseTailnetJoinRequest(body: unknown): {
  requestId: string
  pollToken: string
  deviceId: string
  deviceName: string
  fingerprint: string
  publicKeys: PublicKeys
  endpoints: readonly ConnectionEndpoint[]
  proof: { nonce: string; signature: string }
  alias?: string
} {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('pair request must be an object')
  const record = body as Record<string, unknown>
  const keys = record.publicKeys
  const proof = record.proof
  if (keys === null || typeof keys !== 'object' || Array.isArray(keys)
    || proof === null || typeof proof !== 'object' || Array.isArray(proof)) {
    throw new Error('pair request is missing keys or proof')
  }
  const keyRecord = keys as Record<string, unknown>
  const proofRecord = proof as Record<string, unknown>
  if (typeof record.requestId !== 'string' || record.requestId.length < 8 || record.requestId.length > 128
    || typeof record.pollToken !== 'string' || record.pollToken.length < 16
    || !isDeviceId(record.deviceId)
    || typeof record.deviceName !== 'string' || typeof record.fingerprint !== 'string'
    || typeof keyRecord.x25519 !== 'string' || typeof keyRecord.ed25519 !== 'string'
    || typeof proofRecord.nonce !== 'string' || typeof proofRecord.signature !== 'string'
    || !Array.isArray(record.endpoints)) {
    throw new Error('pair request is malformed')
  }
  return {
    requestId: record.requestId,
    pollToken: record.pollToken,
    deviceId: record.deviceId,
    deviceName: record.deviceName,
    // Shown to the operator, so it comes from the keys and not from the caller.
    fingerprint: fingerprint({ x25519: keyRecord.x25519, ed25519: keyRecord.ed25519 }),
    publicKeys: { x25519: keyRecord.x25519, ed25519: keyRecord.ed25519 },
    endpoints: record.endpoints.filter(isEndpoint),
    proof: { nonce: proofRecord.nonce, signature: proofRecord.signature },
    ...(typeof record.alias === 'string' && /^[A-Za-z0-9._-]+$/u.test(record.alias) ? { alias: record.alias } : {}),
  }
}

async function responseJson(response: Response): Promise<Record<string, unknown>> {
  try {
    return await response.json() as Record<string, unknown>
  } catch {
    return {}
  }
}
