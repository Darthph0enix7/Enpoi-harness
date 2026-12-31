/**
 * Standalone relay process: device directory, one-time tickets, sign-in,
 * forwarding, limits, and heartbeat.
 *
 * The relay is a plain class with `listen`/`close`; it imports no Cordis or
 * harness service. It sees device ids, connection times, and encrypted frame
 * sizes only. Logs carry ids, times, sizes, and event codes, never payloads,
 * tickets, or signatures.
 *
 * @module @deepseek-ai/dsh-api-relay/server
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { dirname, basename } from 'node:path'
import { isIP } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { safeEqualToken, verifyWithIdentity } from './crypto.ts'
import {
  decodeBase64Url,
  encodeRelayFrame,
  ENROL_CONFIRM_TIMEOUT_MS,
  ENROL_TTL_MS,
  FAILED_SIGNIN_WINDOW_MS,
  FAILURE_PRUNE_INTERVAL_MS,
  HEARTBEAT_INTERVAL_MS,
  IDLE_TIMEOUT_MS,
  isBase64Url,
  isDeviceId,
  MAX_DEVICE_LIST,
  MAX_DEVICE_NAME_LENGTH,
  MAX_DEVICES,
  MAX_PENDING_ENROLMENTS,
  MAX_USED_ENROLMENTS,
  MAX_FAILED_SIGNIN_ADDRESSES,
  MAX_FAILED_SIGNINS_PER_MINUTE,
  MAX_FRAME_BYTES,
  MAX_PENDING_BYTES_PER_DEVICE,
  MAX_PENDING_CONNECTIONS,
  MAX_PENDING_PER_ADDRESS,
  MAX_PENDING_TICKETS,
  parseClientFrame,
  RELAY_PROTOCOL_QUERY,
  RELAY_PROTOCOL_V2,
  RelayProtocolError,
  SIGNIN_TIMEOUT_MS,
  TICKET_TTL_MS,
  type RelayClientFrame,
  type RelayDeviceSummary,
  type RelayLogEntry,
  type RelayRole,
  type RelayServerFrame,
} from './protocol.ts'

/** One device in the relay state file. */
export interface RelayDeviceRecord {
  readonly deviceId: string
  readonly name: string
  readonly role: RelayRole
  readonly ed25519Public: string
  readonly inviter?: string
  readonly addedAt: number
}

/** One pending first-contact ticket; only the hash is stored. */
export interface RelayTicketRecord {
  readonly hash: string
  readonly deviceId: string
  readonly name: string
  readonly ed25519Public: string
  readonly inviter: string
  readonly expiresAt: number
}

/** One pending enrolment; only the secret hash is stored. */
export interface RelayEnrolmentRecord {
  readonly hash: string
  readonly inviter: string
  readonly expiresAt: number
}

/** One consumed enrolment kept to report a second use. */
export interface RelayUsedEnrolmentRecord {
  readonly hash: string
  readonly inviter: string
  readonly deviceId: string
  readonly name: string
  readonly ed25519Public: string
  readonly usedAt: number
  readonly expiresAt: number
}

/** Complete relay state persisted in one JSON file. */
export interface RelayState {
  readonly version: 1
  readonly devices: readonly RelayDeviceRecord[]
  readonly tickets: readonly RelayTicketRecord[]
  readonly enrolments: readonly RelayEnrolmentRecord[]
  readonly usedEnrolments: readonly RelayUsedEnrolmentRecord[]
}

/** Input for adding an owner locally. */
export interface AddOwnerInput {
  readonly deviceId: string
  readonly name: string
  readonly ed25519Public: string
}

/** Timing and limit overrides; defaults are the protocol constants. */
export interface RelayServerTiming {
  readonly heartbeatIntervalMs?: number
  readonly idleTimeoutMs?: number
  readonly signinTimeoutMs?: number
  readonly ticketTtlMs?: number
  readonly failedSigninWindowMs?: number
  readonly maxFailedSignins?: number
  readonly maxPendingBytes?: number
  readonly maxFrameBytes?: number
  readonly maxPendingConnections?: number
  readonly maxPendingPerAddress?: number
  readonly maxFailedSigninAddresses?: number
  readonly failurePruneIntervalMs?: number
}

/** Relay server options. */
export type { RelayLogEntry }

/** Relay server options. */
export interface RelayServerOptions extends RelayServerTiming {
  /** Path of the single JSON state file. */
  readonly statePath: string
  /** Bind host; default `127.0.0.1`. */
  readonly host?: string
  /** Bind port; default `0` (ephemeral). */
  readonly port?: number
  /** Public host used in the sign-in transcript; defaults to the bound address. */
  readonly relayHost?: string
  /** Trust `CF-Connecting-IP` for the client address; default false. */
  readonly trustProxy?: boolean
  /** Structured log sink; default discards records. */
  readonly log?: (entry: RelayLogEntry) => void
  /** Clock; default `Date.now`. */
  readonly now?: () => number
  /** Watch the state file for local CLI changes; default true. */
  readonly watchState?: boolean
}

/** Bound address of a listening relay. */
export interface RelayAddress {
  readonly host: string
  readonly port: number
  readonly relayHost: string
}

interface PendingEnrolment {
  readonly requestId: string
  readonly hash: string
  readonly deviceId: string
  readonly name: string
  readonly ed25519Public: string
  readonly card: string
  readonly hmac: string
  readonly inviter: string
  timer?: NodeJS.Timeout | undefined
}

interface Connection {
  readonly id: number
  readonly ws: WebSocket
  readonly address: string
  readonly challenge: string
  readonly protocol: number
  signedIn: boolean
  pending: boolean
  readonly peers: Set<string>
  deviceId?: string | undefined
  role?: RelayRole | undefined
  inviter?: string | undefined
  ed25519Public?: string | undefined
  lastActivity: number
  pendingBytes: number
  signinTimer?: NodeJS.Timeout | undefined
  heartbeatTimer?: NodeJS.Timeout | undefined
  enrolPending?: PendingEnrolment | undefined
  closed: boolean
  finalized: boolean
}

const EMPTY_STATE: RelayState = { version: 1, devices: [], tickets: [], enrolments: [], usedEnrolments: [] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stateError(path: string, detail: string): Error {
  return new Error(`relay state ${path}: ${detail}`)
}

function parseDeviceRecord(value: unknown, path: string): RelayDeviceRecord {
  if (!isRecord(value)) throw stateError(path, 'device must be an object')
  const allowed = new Set(['deviceId', 'name', 'role', 'ed25519Public', 'inviter', 'addedAt'])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw stateError(path, `device has unknown field ${key}`)
  }
  if (!isDeviceId(value.deviceId)) throw stateError(path, 'device has an invalid deviceId')
  if (typeof value.name !== 'string' || value.name.length === 0 || value.name.length > MAX_DEVICE_NAME_LENGTH) {
    throw stateError(path, 'device has an invalid name')
  }
  if (value.role !== 'owner' && value.role !== 'node') throw stateError(path, 'device has an invalid role')
  if (!isBase64Url(value.ed25519Public, 32)) throw stateError(path, 'device has an invalid ed25519Public')
  if (typeof value.addedAt !== 'number' || !Number.isSafeInteger(value.addedAt)) {
    throw stateError(path, 'device has an invalid addedAt')
  }
  if (value.inviter !== undefined && !isDeviceId(value.inviter)) throw stateError(path, 'device has an invalid inviter')
  if (value.role === 'node' && value.inviter === undefined) throw stateError(path, 'node device is missing inviter')
  if (value.role === 'owner' && value.inviter !== undefined) throw stateError(path, 'owner device must not have inviter')
  return value.inviter === undefined
    ? { deviceId: value.deviceId, name: value.name, role: value.role, ed25519Public: value.ed25519Public, addedAt: value.addedAt }
    : {
      deviceId: value.deviceId,
      name: value.name,
      role: value.role,
      ed25519Public: value.ed25519Public,
      inviter: value.inviter,
      addedAt: value.addedAt,
    }
}

function parseEnrolmentRecord(value: unknown, path: string): RelayEnrolmentRecord {
  if (!isRecord(value)) throw stateError(path, 'enrolment must be an object')
  const allowed = new Set(['hash', 'inviter', 'expiresAt'])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw stateError(path, `enrolment has unknown field ${key}`)
  }
  if (!isBase64Url(value.hash, 32)) throw stateError(path, 'enrolment has an invalid hash')
  if (!isDeviceId(value.inviter)) throw stateError(path, 'enrolment has an invalid inviter')
  if (typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt)) {
    throw stateError(path, 'enrolment has an invalid expiresAt')
  }
  return { hash: value.hash, inviter: value.inviter, expiresAt: value.expiresAt }
}

function parseUsedEnrolmentRecord(value: unknown, path: string): RelayUsedEnrolmentRecord {
  if (!isRecord(value)) throw stateError(path, 'used enrolment must be an object')
  const allowed = new Set(['hash', 'inviter', 'deviceId', 'name', 'ed25519Public', 'usedAt', 'expiresAt'])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw stateError(path, `used enrolment has unknown field ${key}`)
  }
  if (!isBase64Url(value.hash, 32)) throw stateError(path, 'used enrolment has an invalid hash')
  if (!isDeviceId(value.inviter)) throw stateError(path, 'used enrolment has an invalid inviter')
  if (!isDeviceId(value.deviceId)) throw stateError(path, 'used enrolment has an invalid deviceId')
  if (typeof value.name !== 'string' || value.name.length === 0 || value.name.length > MAX_DEVICE_NAME_LENGTH) {
    throw stateError(path, 'used enrolment has an invalid name')
  }
  if (!isBase64Url(value.ed25519Public, 32)) throw stateError(path, 'used enrolment has an invalid ed25519Public')
  if (typeof value.usedAt !== 'number' || !Number.isSafeInteger(value.usedAt)) {
    throw stateError(path, 'used enrolment has an invalid usedAt')
  }
  if (typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt)) {
    throw stateError(path, 'used enrolment has an invalid expiresAt')
  }
  return {
    hash: value.hash,
    inviter: value.inviter,
    deviceId: value.deviceId,
    name: value.name,
    ed25519Public: value.ed25519Public,
    usedAt: value.usedAt,
    expiresAt: value.expiresAt,
  }
}

function parseTicketRecord(value: unknown, path: string): RelayTicketRecord {
  if (!isRecord(value)) throw stateError(path, 'ticket must be an object')
  const allowed = new Set(['hash', 'deviceId', 'name', 'ed25519Public', 'inviter', 'expiresAt'])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw stateError(path, `ticket has unknown field ${key}`)
  }
  if (!isBase64Url(value.hash, 32)) throw stateError(path, 'ticket has an invalid hash')
  if (!isDeviceId(value.deviceId)) throw stateError(path, 'ticket has an invalid deviceId')
  if (typeof value.name !== 'string' || value.name.length === 0 || value.name.length > MAX_DEVICE_NAME_LENGTH) {
    throw stateError(path, 'ticket has an invalid name')
  }
  if (!isBase64Url(value.ed25519Public, 32)) throw stateError(path, 'ticket has an invalid ed25519Public')
  if (!isDeviceId(value.inviter)) throw stateError(path, 'ticket has an invalid inviter')
  if (typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt)) {
    throw stateError(path, 'ticket has an invalid expiresAt')
  }
  return {
    hash: value.hash,
    deviceId: value.deviceId,
    name: value.name,
    ed25519Public: value.ed25519Public,
    inviter: value.inviter,
    expiresAt: value.expiresAt,
  }
}

/**
 * Read and validate the relay state file.
 * @param path - state JSON path.
 * @returns the validated state, or an empty state when the file is absent.
 * @throws when the file exists but is malformed.
 */
export function readRelayState(path: string): RelayState {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_STATE
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw stateError(path, 'is not valid JSON')
  }
  if (!isRecord(parsed) || parsed.version !== 1) throw stateError(path, 'must declare version: 1')
  if (!Array.isArray(parsed.devices) || parsed.devices.length > MAX_DEVICES) throw stateError(path, 'devices is invalid')
  if (!Array.isArray(parsed.tickets) || parsed.tickets.length > MAX_PENDING_TICKETS) throw stateError(path, 'tickets is invalid')
  const rawEnrolments = parsed.enrolments ?? []
  if (!Array.isArray(rawEnrolments) || rawEnrolments.length > MAX_PENDING_ENROLMENTS) throw stateError(path, 'enrolments is invalid')
  const rawUsed = parsed.usedEnrolments ?? []
  if (!Array.isArray(rawUsed) || rawUsed.length > MAX_USED_ENROLMENTS) throw stateError(path, 'usedEnrolments is invalid')
  const devices = parsed.devices.map(device => parseDeviceRecord(device, path))
  const tickets = parsed.tickets.map(ticket => parseTicketRecord(ticket, path))
  const enrolments = rawEnrolments.map(entry => parseEnrolmentRecord(entry, path))
  const usedEnrolments = rawUsed.map(entry => parseUsedEnrolmentRecord(entry, path))
  const ids = new Set<string>()
  for (const device of devices) {
    if (ids.has(device.deviceId)) throw stateError(path, `duplicate device ${device.deviceId}`)
    ids.add(device.deviceId)
  }
  return { version: 1, devices, tickets, enrolments, usedEnrolments }
}

/**
 * Write the relay state atomically with owner-only permissions.
 * @param path - state JSON path.
 * @param state - complete next state.
 */
export function writeRelayState(path: string, state: RelayState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(state, undefined, 2)}\n`, { mode: 0o600, flag: 'wx' })
    renameSync(temp, path)
    try { chmodSync(path, 0o600) } catch { /* best effort on platforms without POSIX modes */ }
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* temp cleanup is best effort */ }
    throw error
  }
}

function validateOwnerInput(input: AddOwnerInput): void {
  if (!isDeviceId(input.deviceId)) throw new Error('owner deviceId is invalid')
  if (input.name.length === 0 || input.name.length > MAX_DEVICE_NAME_LENGTH) throw new Error('owner name is invalid')
  if (!isBase64Url(input.ed25519Public, 32)) throw new Error('owner ed25519Public is invalid')
}

/**
 * Add or update an owner in the state file. This is the only owner-addition path.
 * @param path - state JSON path.
 * @param input - owner device id, name, and Ed25519 public key.
 * @returns the stored owner record.
 */
export function addOwner(path: string, input: AddOwnerInput): RelayDeviceRecord {
  validateOwnerInput(input)
  const state = readRelayState(path)
  const existing = state.devices.find(device => device.deviceId === input.deviceId)
  if (existing !== undefined) {
    if (existing.role !== 'owner') throw new Error(`device ${input.deviceId} is not an owner`)
    if (!safeEqualToken(existing.ed25519Public, input.ed25519Public)) {
      throw new Error(`owner ${input.deviceId} already exists with a different key`)
    }
    const updated: RelayDeviceRecord = { ...existing, name: input.name }
    writeRelayState(path, {
      ...state,
      devices: state.devices.map(device => device.deviceId === input.deviceId ? updated : device),
    })
    return updated
  }
  if (state.devices.length >= MAX_DEVICES) throw new Error('device list is full')
  const record: RelayDeviceRecord = {
    deviceId: input.deviceId,
    name: input.name,
    role: 'owner',
    ed25519Public: input.ed25519Public,
    addedAt: Date.now(),
  }
  writeRelayState(path, { ...state, devices: [...state.devices, record] })
  return record
}

/**
 * Remove a device and its dependent nodes and tickets from the state file.
 * @param path - state JSON path.
 * @param deviceId - device to remove.
 * @returns ids removed, including cascaded nodes.
 */
export function removeDeviceFromState(path: string, deviceId: string): readonly string[] {
  if (!isDeviceId(deviceId)) throw new Error('deviceId is invalid')
  const state = readRelayState(path)
  const target = state.devices.find(device => device.deviceId === deviceId)
  if (target === undefined) return []
  const devices = state.devices.filter(device => device.deviceId !== deviceId)
  const tickets = state.tickets.filter(ticket => ticket.deviceId !== deviceId && ticket.inviter !== deviceId)
  writeRelayState(path, { ...state, devices, tickets })
  return [deviceId]
}

/**
 * List devices from the state file.
 * @param path - state JSON path.
 * @returns stored device records.
 */
export function listDevices(path: string): readonly RelayDeviceRecord[] {
  return readRelayState(path).devices
}

function ticketHash(ticket: string): string {
  return createHash('sha256').update(ticket, 'utf8').digest('base64url')
}

function mayContact(sender: RelayDeviceRecord, target: RelayDeviceRecord): boolean {
  if (sender.role === 'owner') return true
  return target.role === 'owner'
}

function summaryOf(device: RelayDeviceRecord): RelayDeviceSummary {
  return device.inviter === undefined
    ? { deviceId: device.deviceId, name: device.name, role: device.role }
    : { deviceId: device.deviceId, name: device.name, role: device.role, inviter: device.inviter }
}

function firstHeader(value: string | readonly string[] | undefined): string | undefined {
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) {
    const first: unknown = value[0]
    return typeof first === 'string' ? first.trim() : undefined
  }
  return undefined
}

function isLoopbackAddress(address: string): boolean {
  if (address === '::1') return true
  if (address.startsWith('::ffff:')) return isLoopbackAddress(address.slice(7))
  const parts = address.split('.')
  return parts.length === 4 && parts[0] === '127'
    && parts.every(part => /^\d{1,3}$/u.test(part) && Number(part) <= 255)
}

/**
 * Resolve the client address used for rate limiting.
 * @param trustProxy - whether `CF-Connecting-IP` may be used.
 * @param socketAddress - peer address of the accepted socket.
 * @param header - raw `CF-Connecting-IP` header value.
 * @returns the forwarded IP only for a valid IP from a loopback socket; otherwise the socket address.
 */
export function resolveClientAddress(trustProxy: boolean, socketAddress: string, header: string | undefined): string {
  if (!trustProxy || !isLoopbackAddress(socketAddress) || header === undefined) return socketAddress
  const trimmed = header.trim()
  return isIP(trimmed) !== 0 ? trimmed : socketAddress
}

/**
 * The relay server. Construct, call `listen`, and call `close` to stop.
 */
export class RelayServer {
  private readonly options: RelayServerOptions
  private readonly statePath: string
  private readonly log: (entry: RelayLogEntry) => void
  private readonly now: () => number
  private readonly heartbeatIntervalMs: number
  private readonly idleTimeoutMs: number
  private readonly signinTimeoutMs: number
  private readonly ticketTtlMs: number
  private readonly failedSigninWindowMs: number
  private readonly maxFailedSignins: number
  private readonly maxPendingBytes: number
  private readonly maxFrameBytes: number
  private readonly maxPendingConnections: number
  private readonly maxPendingPerAddress: number
  private readonly maxFailedSigninAddresses: number
  private readonly failurePruneIntervalMs: number
  private pendingTotal = 0
  private readonly pendingByAddress = new Map<string, number>()
  private failurePruneTimer: NodeJS.Timeout | undefined
  private state: RelayState
  private wss: WebSocketServer | undefined
  private watcher: FSWatcher | undefined
  private readonly connections = new Map<string, Connection>()
  private readonly allConnections = new Set<Connection>()
  private readonly failures = new Map<string, number[]>()
  private nextConnectionId = 1
  private bound: RelayAddress | undefined
  private closing = false

  /**
   * @param options - state path, bind address, relay host, and timing overrides.
   */
  constructor(options: RelayServerOptions) {
    this.options = options
    this.statePath = options.statePath
    this.log = options.log ?? (() => { /* logging is opt-in */ })
    this.now = options.now ?? Date.now
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS
    this.idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS
    this.signinTimeoutMs = options.signinTimeoutMs ?? SIGNIN_TIMEOUT_MS
    this.ticketTtlMs = options.ticketTtlMs ?? TICKET_TTL_MS
    this.failedSigninWindowMs = options.failedSigninWindowMs ?? FAILED_SIGNIN_WINDOW_MS
    this.maxFailedSignins = options.maxFailedSignins ?? MAX_FAILED_SIGNINS_PER_MINUTE
    this.maxPendingBytes = options.maxPendingBytes ?? MAX_PENDING_BYTES_PER_DEVICE
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES
    this.maxPendingConnections = options.maxPendingConnections ?? MAX_PENDING_CONNECTIONS
    this.maxPendingPerAddress = options.maxPendingPerAddress ?? MAX_PENDING_PER_ADDRESS
    this.maxFailedSigninAddresses = options.maxFailedSigninAddresses ?? MAX_FAILED_SIGNIN_ADDRESSES
    this.failurePruneIntervalMs = options.failurePruneIntervalMs ?? FAILURE_PRUNE_INTERVAL_MS
    this.state = readRelayState(this.statePath)
  }

  /** Bound address after `listen`; undefined before listening or after close. */
  get address(): RelayAddress | undefined {
    return this.bound
  }

  /**
   * Current device records.
   * @returns the stored device records.
   */
  devices(): readonly RelayDeviceRecord[] {
    return this.state.devices
  }

  /**
   * Add an owner locally and persist the state file.
   * @param input - owner device id, name, and Ed25519 public key.
   * @returns the stored owner record.
   */
  addOwner(input: AddOwnerInput): RelayDeviceRecord {
    const record = addOwner(this.statePath, input)
    this.reloadState()
    return record
  }

  /**
   * Remove a device locally, persist the state file, and drop its connection at once.
   * @param deviceId - device to remove.
   * @returns ids removed, including cascaded nodes.
   */
  removeDevice(deviceId: string): readonly string[] {
    const removed = removeDeviceFromState(this.statePath, deviceId)
    this.reloadState()
    return removed
  }

  /**
   * Start listening for device WebSocket connections.
   * @returns the bound address and public relay host.
   */
  async listen(): Promise<RelayAddress> {
    if (this.wss !== undefined) throw new Error('relay server is already listening')
    const host = this.options.host ?? '127.0.0.1'
    const port = this.options.port ?? 0
    const wss = new WebSocketServer({
      host,
      port,
      maxPayload: this.maxFrameBytes,
      perMessageDeflate: false,
      clientTracking: false,
    })
    this.wss = wss
    wss.on('connection', (ws, request) => { this.onConnection(ws, request) })
    wss.on('error', (error) => {
      this.log({ at: this.now(), event: 'server-error', code: error.name })
    })
    wss.on('wsClientError', (error, socket) => {
      this.log({ at: this.now(), event: 'upgrade-failed', code: error.name })
      try { socket.destroy() } catch { /* socket already closed */ }
    })
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        wss.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        wss.off('error', onError)
        resolve()
      }
      wss.once('error', onError)
      wss.once('listening', onListening)
    })
    const raw = wss.address()
    if (raw === null || typeof raw === 'string') throw new Error('relay server has no TCP address')
    const boundHost = raw.address === '::' || raw.address === '0.0.0.0' ? '127.0.0.1' : raw.address
    const hostForUrl = boundHost.includes(':') ? `[${boundHost}]` : boundHost
    const relayHost = this.options.relayHost ?? `${hostForUrl}:${String(raw.port)}`
    this.bound = { host: raw.address, port: raw.port, relayHost }
    if (this.options.watchState !== false) this.watchState()
    this.failurePruneTimer = setInterval(() => { this.pruneFailures() }, this.failurePruneIntervalMs)
    this.failurePruneTimer.unref()
    this.log({ at: this.now(), event: 'listening' })
    return this.bound
  }

  /** Stop listening, close every connection, and release timers and watchers. */
  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    this.watcher?.close()
    this.watcher = undefined
    if (this.failurePruneTimer !== undefined) {
      clearInterval(this.failurePruneTimer)
      this.failurePruneTimer = undefined
    }
    for (const conn of [...this.allConnections]) {
      this.finalizeConnection(conn, 'server-close')
      try { conn.ws.terminate() } catch { /* socket already closed */ }
    }
    const wss = this.wss
    this.wss = undefined
    this.bound = undefined
    if (wss !== undefined) {
      await new Promise<void>((resolve) => { wss.close(() => { resolve() }) })
    }
  }

  private watchState(): void {
    try {
      const dir = dirname(this.statePath)
      const name = basename(this.statePath)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      this.watcher = watch(dir, (_event, filename) => {
        if (filename !== null && filename !== name) return
        try {
          this.reloadState()
        } catch (error) {
          this.log({ at: this.now(), event: 'state-reload-failed', code: error instanceof Error ? error.name : 'error' })
        }
      })
      this.watcher.on('error', () => { /* watcher errors are non-fatal; sign-in reloads state */ })
    } catch {
      // Watching is best effort; sign-in still reloads the state file.
    }
  }

  private reloadState(): void {
    const next = readRelayState(this.statePath)
    this.state = next
    const byId = new Map(next.devices.map(device => [device.deviceId, device]))
    for (const conn of [...this.allConnections]) {
      if (!conn.signedIn || conn.deviceId === undefined) continue
      const device = byId.get(conn.deviceId)
      if (device === undefined || device.role !== conn.role || device.inviter !== conn.inviter
        || conn.ed25519Public === undefined || !safeEqualToken(device.ed25519Public, conn.ed25519Public)) {
        this.dropConnection(conn, 'removed')
      }
    }
  }

  private onConnection(
    ws: WebSocket,
    request: {
      readonly url?: string | undefined
      readonly socket: { readonly remoteAddress?: string | undefined }
      readonly headers: Record<string, string | string[] | undefined>
    },
  ): void {
    if (this.closing) {
      ws.terminate()
      return
    }
    const socketAddress = request.socket.remoteAddress ?? 'unknown'
    const forwarded = this.options.trustProxy === true ? firstHeader(request.headers['cf-connecting-ip']) : undefined
    const address = resolveClientAddress(this.options.trustProxy === true, socketAddress, forwarded)
    if (this.pendingTotal >= this.maxPendingConnections
      || (this.pendingByAddress.get(address) ?? 0) >= this.maxPendingPerAddress) {
      this.log({ at: this.now(), event: 'rejected', code: 'busy' })
      ws.terminate()
      return
    }
    const challenge = randomBytes(32).toString('base64url')
    let protocol = 1
    try {
      const url = new URL(request.url ?? '/', 'http://relay.invalid')
      if (url.searchParams.get(RELAY_PROTOCOL_QUERY) === String(RELAY_PROTOCOL_V2)) protocol = RELAY_PROTOCOL_V2
    } catch {
      // A malformed request URL keeps the v1 challenge.
    }
    const conn: Connection = {
      id: this.nextConnectionId,
      ws,
      address,
      challenge,
      protocol,
      signedIn: false,
      pending: true,
      peers: new Set(),
      lastActivity: this.now(),
      pendingBytes: 0,
      closed: false,
      finalized: false,
    }
    this.nextConnectionId += 1
    this.pendingTotal += 1
    this.pendingByAddress.set(address, (this.pendingByAddress.get(address) ?? 0) + 1)
    this.allConnections.add(conn)
    conn.signinTimer = setTimeout(() => {
      this.dropConnection(conn, 'signin-timeout')
    }, this.signinTimeoutMs)
    conn.signinTimer.unref()
    ws.on('message', (data, isBinary) => { this.onMessage(conn, data, isBinary) })
    ws.on('close', () => { this.finalizeConnection(conn, 'closed') })
    ws.on('error', () => { this.finalizeConnection(conn, 'socket-error') })
    this.send(conn, protocol === RELAY_PROTOCOL_V2
      ? { type: 'challenge', challenge, protocol: RELAY_PROTOCOL_V2 }
      : { type: 'challenge', challenge })
  }

  private onMessage(conn: Connection, data: WebSocket.RawData, isBinary: boolean): void {
    if (conn.closed) return
    if (isBinary) {
      this.dropConnection(conn, 'protocol-error')
      return
    }
    const text = typeof data === 'string'
      ? data
      : Array.isArray(data)
        ? Buffer.concat(data).toString('utf8')
        : data instanceof ArrayBuffer
          ? Buffer.from(data).toString('utf8')
          : data.toString('utf8')
    if (Buffer.byteLength(text, 'utf8') > this.maxFrameBytes) {
      this.dropConnection(conn, 'frame-too-large')
      return
    }
    let frame: RelayClientFrame
    try {
      frame = parseClientFrame(text)
    } catch (error) {
      if (!conn.signedIn) this.recordFailure(conn.address)
      this.dropConnection(conn, error instanceof RelayProtocolError ? error.code : 'protocol-error')
      return
    }
    conn.lastActivity = this.now()
    if (!conn.signedIn) {
      if (frame.type !== 'signin') {
        this.dropConnection(conn, 'not-signed-in')
        return
      }
      this.handleSignin(conn, frame)
      return
    }
    this.handleSignedIn(conn, frame)
  }

  private handleSignin(conn: Connection, frame: Extract<RelayClientFrame, { type: 'signin' }>): void {
    if (this.isRateLimited(conn.address)) {
      this.sendError(conn, 'rate-limited', 'too many failed sign-ins')
      this.dropConnection(conn, 'rate-limited')
      return
    }
    try {
      this.reloadState()
    } catch {
      this.sendError(conn, 'unavailable', 'relay state is unavailable')
      this.dropConnection(conn, 'state-error')
      return
    }
    const relayHost = this.bound?.relayHost ?? this.options.relayHost ?? ''
    const transcript = `enpoi-relay:v1:${relayHost}:${conn.challenge}:${frame.deviceId}`
    if (!verifyWithIdentity(frame.ed25519Public, transcript, frame.signature)) {
      this.failSignin(conn, frame.deviceId, 'unauthorized')
      return
    }
    let device = this.state.devices.find(entry => entry.deviceId === frame.deviceId)
    if (device !== undefined) {
      if (!safeEqualToken(device.ed25519Public, frame.ed25519Public)) {
        this.failSignin(conn, frame.deviceId, 'unauthorized')
        return
      }
      // A known stick that was prepared again needs the new owner's answer first.
      if (device.role === 'node' && this.hasOpenEnrolment(frame.enrol)) {
        this.handleEnrolSignin(conn, frame)
        return
      }
    } else if (frame.enrol !== undefined) {
      this.handleEnrolSignin(conn, frame)
      return
    } else {
      const redeemed = this.redeemTicket(frame)
      if (redeemed === undefined) {
        this.failSignin(conn, frame.deviceId, 'ticket-invalid')
        return
      }
      device = redeemed
    }
    this.completeSignin(conn, device)
  }

  private completeSignin(conn: Connection, device: RelayDeviceRecord): void {
    const previous = this.connections.get(device.deviceId)
    if (previous !== undefined && previous !== conn) {
      this.sendError(previous, 'replaced', 'another connection signed in with this device key')
      this.dropConnection(previous, 'replaced')
    }
    conn.signedIn = true
    this.releasePending(conn)
    conn.deviceId = device.deviceId
    conn.role = device.role
    conn.inviter = device.inviter
    conn.ed25519Public = device.ed25519Public
    if (conn.signinTimer !== undefined) {
      clearTimeout(conn.signinTimer)
      conn.signinTimer = undefined
    }
    this.connections.set(device.deviceId, conn)
    this.send(conn, { type: 'welcome', deviceId: device.deviceId, role: device.role })
    this.log({ at: this.now(), event: 'signin', deviceId: device.deviceId })
    conn.heartbeatTimer = setInterval(() => { this.heartbeat(conn) }, this.heartbeatIntervalMs)
    conn.heartbeatTimer.unref()
  }

  private hasOpenEnrolment(token: string | undefined): boolean {
    if (token === undefined) return false
    const hash = createHash('sha256').update(Buffer.from(token, 'base64url')).digest('base64url')
    return this.state.enrolments.some(entry => safeEqualToken(entry.hash, hash))
  }

  private handleEnrolSignin(conn: Connection, frame: Extract<RelayClientFrame, { type: 'signin' }>): void {
    if (conn.protocol < RELAY_PROTOCOL_V2) {
      this.failSignin(conn, frame.deviceId, 'update-required')
      return
    }
    if (frame.enrol === undefined || frame.card === undefined || frame.hmac === undefined) {
      this.failSignin(conn, frame.deviceId, 'enrol-invalid')
      return
    }
    const now = this.now()
    const hash = createHash('sha256').update(Buffer.from(frame.enrol, 'base64url')).digest('base64url')
    const record = this.state.enrolments.find(entry => safeEqualToken(entry.hash, hash))
    if (record === undefined) {
      const used = this.state.usedEnrolments.find(entry => safeEqualToken(entry.hash, hash))
      if (used !== undefined) {
        const inviter = this.connections.get(used.inviter)
        if (inviter !== undefined && inviter.signedIn) {
          this.sendError(inviter, 'enrol-reused', `second use refused for ${used.deviceId}`)
        }
        this.log({ at: now, event: 'enrol-reused', deviceId: frame.deviceId, peerId: used.inviter })
        this.failSignin(conn, frame.deviceId, 'enrol-used')
        return
      }
      this.failSignin(conn, frame.deviceId, 'enrol-invalid')
      return
    }
    if (now > record.expiresAt) {
      const next: RelayState = {
        ...this.state,
        enrolments: this.state.enrolments.filter(entry => entry !== record),
      }
      writeRelayState(this.statePath, next)
      this.state = next
      this.log({ at: now, event: 'enrol-expired', deviceId: frame.deviceId, peerId: record.inviter })
      this.failSignin(conn, frame.deviceId, 'enrol-expired')
      return
    }
    const pending = [...this.allConnections].find(entry => entry.enrolPending !== undefined
      && safeEqualToken(entry.enrolPending.hash, hash)
      && !entry.closed)
    if (pending !== undefined && pending.enrolPending !== undefined) {
      const sameKey = pending.enrolPending.deviceId === frame.deviceId
        && safeEqualToken(pending.enrolPending.ed25519Public, frame.ed25519Public)
      if (!sameKey) {
        this.failSignin(conn, frame.deviceId, 'enrol-in-use', false)
        return
      }
      this.clearEnrolPending(pending)
      this.dropConnection(pending, 'replaced')
    }
    const inviter = this.connections.get(record.inviter)
    if (inviter === undefined || !inviter.signedIn) {
      this.failSignin(conn, frame.deviceId, 'enrol-unconfirmed', false)
      return
    }
    const requestId = randomUUID()
    const claim: PendingEnrolment = {
      requestId,
      hash,
      deviceId: frame.deviceId,
      name: frame.name,
      ed25519Public: frame.ed25519Public,
      card: frame.card,
      hmac: frame.hmac,
      inviter: record.inviter,
    }
    conn.enrolPending = claim
    if (conn.signinTimer !== undefined) {
      clearTimeout(conn.signinTimer)
      conn.signinTimer = undefined
    }
    claim.timer = setTimeout(() => {
      if (conn.enrolPending !== claim) return
      this.clearEnrolPending(conn)
      this.failSignin(conn, frame.deviceId, 'enrol-timeout', false)
    }, ENROL_CONFIRM_TIMEOUT_MS)
    claim.timer.unref()
    this.send(inviter, {
      type: 'enrol.claim',
      requestId,
      hash,
      deviceId: frame.deviceId,
      name: frame.name,
      ed25519Public: frame.ed25519Public,
      card: frame.card,
      hmac: frame.hmac,
    })
    this.log({ at: now, event: 'enrol-claim', deviceId: frame.deviceId, peerId: record.inviter })
  }

  private clearEnrolPending(conn: Connection): void {
    const pending = conn.enrolPending
    if (pending === undefined) return
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer)
      pending.timer = undefined
    }
    conn.enrolPending = undefined
  }

  private redeemTicket(frame: Extract<RelayClientFrame, { type: 'signin' }>): RelayDeviceRecord | undefined {
    if (frame.ticket === undefined) return undefined
    const hash = ticketHash(frame.ticket)
    const now = this.now()
    const ticket = this.state.tickets.find(entry => safeEqualToken(entry.hash, hash))
    if (ticket === undefined) return undefined
    if (now > ticket.expiresAt) return undefined
    if (ticket.deviceId !== frame.deviceId) return undefined
    if (!safeEqualToken(ticket.ed25519Public, frame.ed25519Public)) return undefined
    const inviter = this.state.devices.find(device => device.deviceId === ticket.inviter)
    if (inviter === undefined || inviter.role !== 'owner') return undefined
    if (this.state.devices.some(device => device.deviceId === frame.deviceId)) return undefined
    if (this.state.devices.length >= MAX_DEVICES) return undefined
    const record: RelayDeviceRecord = {
      deviceId: frame.deviceId,
      name: frame.name,
      role: 'node',
      ed25519Public: frame.ed25519Public,
      inviter: inviter.deviceId,
      addedAt: now,
    }
    const next: RelayState = {
      version: 1,
      devices: [...this.state.devices, record],
      tickets: this.state.tickets.filter(entry => entry !== ticket),
      enrolments: this.state.enrolments,
      usedEnrolments: this.state.usedEnrolments,
    }
    writeRelayState(this.statePath, next)
    this.state = next
    this.log({ at: now, event: 'device-added', deviceId: record.deviceId, peerId: inviter.deviceId })
    return record
  }

  private failSignin(conn: Connection, deviceId: string, code: string, countFailure = true): void {
    if (countFailure) this.recordFailure(conn.address)
    this.log({ at: this.now(), event: 'signin-failed', deviceId, code })
    this.sendError(conn, code, 'sign-in refused')
    this.dropConnection(conn, code)
  }

  private isRateLimited(address: string): boolean {
    this.pruneFailures()
    const now = this.now()
    const recent = (this.failures.get(address) ?? []).filter(at => now - at < this.failedSigninWindowMs)
    if (recent.length === 0) this.failures.delete(address)
    else this.failures.set(address, recent)
    return recent.length >= this.maxFailedSignins
  }

  private recordFailure(address: string): void {
    this.pruneFailures()
    const now = this.now()
    const recent = (this.failures.get(address) ?? []).filter(at => now - at < this.failedSigninWindowMs)
    recent.push(now)
    this.failures.set(address, recent)
    const removed = this.enforceFailureCap()
    if (removed > 0) this.log({ at: now, event: 'prune', bytes: removed })
  }

  private pruneFailures(): void {
    const now = this.now()
    let removed = 0
    for (const [address, times] of [...this.failures]) {
      const recent = times.filter(at => now - at < this.failedSigninWindowMs)
      if (recent.length === 0) {
        this.failures.delete(address)
        removed += 1
      } else {
        this.failures.set(address, recent)
      }
    }
    removed += this.enforceFailureCap()
    if (removed > 0) this.log({ at: now, event: 'prune', bytes: removed })
  }

  private enforceFailureCap(): number {
    let removed = 0
    while (this.failures.size > this.maxFailedSigninAddresses) {
      let oldestAddress: string | undefined
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [address, times] of this.failures) {
        const last = times[times.length - 1] ?? 0
        if (last < oldestAt) {
          oldestAt = last
          oldestAddress = address
        }
      }
      if (oldestAddress === undefined) break
      this.failures.delete(oldestAddress)
      removed += 1
    }
    return removed
  }

  private handleSignedIn(conn: Connection, frame: RelayClientFrame): void {
    if (conn.deviceId === undefined || conn.role === undefined) {
      this.dropConnection(conn, 'protocol-error')
      return
    }
    const sender = this.state.devices.find(device => device.deviceId === conn.deviceId)
    if (sender === undefined) {
      this.dropConnection(conn, 'removed')
      return
    }
    switch (frame.type) {
      case 'send': {
        const target = this.state.devices.find(device => device.deviceId === frame.to)
        if (target === undefined) {
          this.sendError(conn, 'unknown-device', 'target device is not registered', frame.to)
          return
        }
        if (!mayContact(sender, target)) {
          this.log({ at: this.now(), event: 'forbidden', deviceId: sender.deviceId, peerId: target.deviceId })
          this.sendError(conn, 'forbidden', 'devices may not contact each other', frame.to)
          return
        }
        const destination = this.connections.get(target.deviceId)
        if (destination === undefined || !destination.signedIn) {
          this.sendError(conn, 'peer-offline', 'target device is not connected', frame.to)
          return
        }
        const bytes = decodeBase64Url(frame.payload, 'send.payload', this.maxFrameBytes).byteLength
        conn.peers.add(target.deviceId)
        destination.peers.add(sender.deviceId)
        this.send(destination, { type: 'recv', from: sender.deviceId, payload: frame.payload })
        this.log({ at: this.now(), event: 'forward', deviceId: sender.deviceId, peerId: target.deviceId, bytes })
        return
      }
      case 'ping':
        this.send(conn, { type: 'pong' })
        return
      case 'pong':
        return
      case 'ticket.create': {
        if (sender.role !== 'owner') {
          this.sendError(conn, 'forbidden', 'only an owner may create a ticket', undefined, frame.requestId)
          return
        }
        if (this.state.devices.some(device => device.deviceId === frame.deviceId)) {
          this.sendError(conn, 'already-exists', 'device is already registered', undefined, frame.requestId)
          return
        }
        const now = this.now()
        const ticket = randomBytes(32).toString('base64url')
        const record: RelayTicketRecord = {
          hash: ticketHash(ticket),
          deviceId: frame.deviceId,
          name: frame.name,
          ed25519Public: frame.ed25519Public,
          inviter: sender.deviceId,
          expiresAt: now + this.ticketTtlMs,
        }
        const tickets = [...this.state.tickets.filter(entry => entry.expiresAt > now), record]
        if (tickets.length > MAX_PENDING_TICKETS) {
          this.sendError(conn, 'unavailable', 'too many pending tickets', undefined, frame.requestId)
          return
        }
        const next: RelayState = {
          version: 1,
          devices: this.state.devices,
          tickets,
          enrolments: this.state.enrolments,
          usedEnrolments: this.state.usedEnrolments,
        }
        writeRelayState(this.statePath, next)
        this.state = next
        this.send(conn, { type: 'ticket', ticket, expiresAt: record.expiresAt, requestId: frame.requestId })
        this.log({ at: now, event: 'ticket-created', deviceId: frame.deviceId, peerId: sender.deviceId })
        return
      }
      case 'device.add': {
        if (sender.role !== 'owner') {
          this.sendError(conn, 'forbidden', 'only an owner may add a node', undefined, frame.requestId)
          return
        }
        if (this.state.devices.some(device => device.deviceId === frame.deviceId)) {
          this.sendError(conn, 'already-exists', 'device is already registered', undefined, frame.requestId)
          return
        }
        if (this.state.devices.length >= MAX_DEVICES) {
          this.sendError(conn, 'unavailable', 'device list is full', undefined, frame.requestId)
          return
        }
        const record: RelayDeviceRecord = {
          deviceId: frame.deviceId,
          name: frame.name,
          role: 'node',
          ed25519Public: frame.ed25519Public,
          inviter: sender.deviceId,
          addedAt: this.now(),
        }
        const next: RelayState = {
          version: 1,
          devices: [...this.state.devices, record],
          tickets: this.state.tickets,
          enrolments: this.state.enrolments,
          usedEnrolments: this.state.usedEnrolments,
        }
        writeRelayState(this.statePath, next)
        this.state = next
        this.send(conn, { type: 'device-added', deviceId: record.deviceId, requestId: frame.requestId })
        this.log({ at: this.now(), event: 'device-added', deviceId: record.deviceId, peerId: sender.deviceId })
        return
      }
      case 'device.remove': {
        if (sender.role !== 'owner') {
          this.sendError(conn, 'forbidden', 'only an owner may remove a node', undefined, frame.requestId)
          return
        }
        const target = this.state.devices.find(device => device.deviceId === frame.deviceId)
        if (target === undefined) {
          this.sendError(conn, 'unknown-device', 'target device is not registered', undefined, frame.requestId)
          return
        }
        if (target.role !== 'node') {
          this.sendError(conn, 'forbidden', 'an owner may remove only nodes', undefined, frame.requestId)
          return
        }
        const next: RelayState = {
          version: 1,
          devices: this.state.devices.filter(device => device.deviceId !== target.deviceId),
          tickets: this.state.tickets.filter(ticket => ticket.deviceId !== target.deviceId),
          enrolments: this.state.enrolments.filter(entry => entry.inviter !== target.deviceId),
          usedEnrolments: this.state.usedEnrolments,
        }
        writeRelayState(this.statePath, next)
        this.state = next
        const destination = this.connections.get(target.deviceId)
        if (destination !== undefined) {
          this.sendError(destination, 'removed', 'device was removed')
          this.dropConnection(destination, 'removed')
        }
        this.send(conn, { type: 'device-removed', deviceId: target.deviceId, requestId: frame.requestId })
        this.log({ at: this.now(), event: 'device-removed', deviceId: target.deviceId, peerId: sender.deviceId })
        return
      }
      case 'device.list': {
        if (sender.role !== 'owner') {
          this.sendError(conn, 'forbidden', 'only an owner may list devices', undefined, frame.requestId)
          return
        }
        const devices = this.state.devices.slice(0, MAX_DEVICE_LIST).map(summaryOf)
        this.send(conn, { type: 'devices', devices, requestId: frame.requestId })
        return
      }
      case 'enrol.create': {
        if (sender.role !== 'owner') {
          this.sendError(conn, 'forbidden', 'only an owner may create an enrolment', undefined, frame.requestId)
          return
        }
        if (conn.protocol < RELAY_PROTOCOL_V2) {
          this.sendError(conn, 'update-required', 'update the relay to support enrolment', undefined, frame.requestId)
          return
        }
        const now = this.now()
        if (frame.expiresAt <= now || frame.expiresAt > now + ENROL_TTL_MS + 60_000) {
          this.sendError(conn, 'bad-request', 'enrolment expiry is out of range', undefined, frame.requestId)
          return
        }
        const existing = this.state.enrolments.find(entry => safeEqualToken(entry.hash, frame.hash))
        if (existing !== undefined && existing.inviter !== sender.deviceId) {
          this.sendError(conn, 'forbidden', 'enrolment belongs to another owner', undefined, frame.requestId)
          return
        }
        const enrolments = [
          ...this.state.enrolments.filter(entry => entry.expiresAt > now && !safeEqualToken(entry.hash, frame.hash)),
          { hash: frame.hash, inviter: sender.deviceId, expiresAt: frame.expiresAt },
        ]
        if (enrolments.length > MAX_PENDING_ENROLMENTS) {
          this.sendError(conn, 'unavailable', 'too many pending enrolments', undefined, frame.requestId)
          return
        }
        const next: RelayState = { ...this.state, enrolments }
        writeRelayState(this.statePath, next)
        this.state = next
        this.send(conn, { type: 'enrol-created', requestId: frame.requestId })
        this.log({ at: now, event: 'enrol-created', peerId: sender.deviceId })
        return
      }
      case 'enrol.confirm': {
        if (sender.role !== 'owner') {
          this.sendError(conn, 'forbidden', 'only an owner may confirm an enrolment', undefined, frame.requestId)
          return
        }
        if (conn.protocol < RELAY_PROTOCOL_V2) {
          this.sendError(conn, 'update-required', 'update the relay to support enrolment', undefined, frame.requestId)
          return
        }
        const stickConn = [...this.allConnections].find(entry => entry.enrolPending?.requestId === frame.requestId)
        const pending = stickConn?.enrolPending
        if (stickConn === undefined || pending === undefined) {
          this.sendError(conn, 'unknown-request', 'enrolment claim is no longer pending', undefined, frame.requestId)
          return
        }
        if (pending.inviter !== sender.deviceId) {
          this.sendError(conn, 'forbidden', 'enrolment claim belongs to another owner', undefined, frame.requestId)
          return
        }
        const now = this.now()
        this.clearEnrolPending(stickConn)
        if (!frame.accept) {
          const code = frame.code ?? 'enrol-refused'
          if (code === 'expired' || code === 'used' || code === 'blocked') {
            const record = this.state.enrolments.find(entry => safeEqualToken(entry.hash, pending.hash))
            const used: RelayUsedEnrolmentRecord = {
              hash: pending.hash,
              inviter: pending.inviter,
              deviceId: pending.deviceId,
              name: pending.name,
              ed25519Public: pending.ed25519Public,
              usedAt: now,
              expiresAt: record?.expiresAt ?? now + ENROL_TTL_MS,
            }
            const usedEnrolments = [
              ...this.state.usedEnrolments.filter(entry => entry.expiresAt > now && !safeEqualToken(entry.hash, pending.hash)),
              used,
            ].slice(-MAX_USED_ENROLMENTS)
            const next: RelayState = {
              ...this.state,
              enrolments: this.state.enrolments.filter(entry => !safeEqualToken(entry.hash, pending.hash)),
              usedEnrolments,
            }
            writeRelayState(this.statePath, next)
            this.state = next
            if (code === 'used' || code === 'blocked') this.log({ at: now, event: 'enrol-reused', deviceId: pending.deviceId, peerId: pending.inviter })
          }
          this.log({ at: now, event: 'enrol-refused', deviceId: pending.deviceId, peerId: pending.inviter, code })
          this.sendError(stickConn, code, 'enrolment refused')
          this.dropConnection(stickConn, code)
          return
        }
        const record = this.state.enrolments.find(entry => safeEqualToken(entry.hash, pending.hash))
        if (record === undefined) {
          this.sendError(conn, 'enrol-invalid', 'enrolment is no longer valid', undefined, frame.requestId)
          this.sendError(stickConn, 'enrol-invalid', 'enrolment is no longer valid')
          this.dropConnection(stickConn, 'enrol-invalid')
          return
        }
        if (now > record.expiresAt) {
          const next: RelayState = {
            ...this.state,
            enrolments: this.state.enrolments.filter(entry => entry !== record),
          }
          writeRelayState(this.statePath, next)
          this.state = next
          this.sendError(conn, 'enrol-expired', 'enrolment has expired', undefined, frame.requestId)
          this.sendError(stickConn, 'enrol-expired', 'enrolment has expired')
          this.dropConnection(stickConn, 'enrol-expired')
          return
        }
        const known = this.state.devices.find(entry => entry.deviceId === pending.deviceId)
        if (known !== undefined && (known.role !== 'node' || !safeEqualToken(known.ed25519Public, pending.ed25519Public))) {
          this.sendError(conn, 'already-exists', 'device is already registered', undefined, frame.requestId)
          this.sendError(stickConn, 'already-exists', 'device is already registered')
          this.dropConnection(stickConn, 'already-exists')
          return
        }
        if (known === undefined && this.state.devices.length >= MAX_DEVICES) {
          this.sendError(conn, 'unavailable', 'device list is full', undefined, frame.requestId)
          this.sendError(stickConn, 'unavailable', 'device list is full')
          this.dropConnection(stickConn, 'unavailable')
          return
        }
        const device: RelayDeviceRecord = {
          deviceId: pending.deviceId,
          name: pending.name,
          role: 'node',
          ed25519Public: pending.ed25519Public,
          inviter: pending.inviter,
          addedAt: now,
        }
        const used: RelayUsedEnrolmentRecord = {
          hash: pending.hash,
          inviter: pending.inviter,
          deviceId: pending.deviceId,
          name: pending.name,
          ed25519Public: pending.ed25519Public,
          usedAt: now,
          expiresAt: record.expiresAt,
        }
        const usedEnrolments = [
          ...this.state.usedEnrolments.filter(entry => entry.expiresAt > now && !safeEqualToken(entry.hash, pending.hash)),
          used,
        ].slice(-MAX_USED_ENROLMENTS)
        const next: RelayState = {
          version: 1,
          devices: [...this.state.devices.filter(entry => entry !== known), device],
          tickets: this.state.tickets,
          enrolments: this.state.enrolments.filter(entry => entry !== record),
          usedEnrolments,
        }
        writeRelayState(this.statePath, next)
        this.state = next
        this.completeSignin(stickConn, device)
        this.log({ at: now, event: 'enrol-confirmed', deviceId: device.deviceId, peerId: pending.inviter })
        return
      }
      case 'signin':
        this.dropConnection(conn, 'protocol-error')
        return
    }
  }

  private heartbeat(conn: Connection): void {
    if (conn.closed) return
    if (this.now() - conn.lastActivity > this.idleTimeoutMs) {
      this.dropConnection(conn, 'idle-timeout')
      return
    }
    this.send(conn, { type: 'ping' })
  }

  private send(conn: Connection, frame: RelayServerFrame): void {
    if (conn.closed || conn.ws.readyState !== WebSocket.OPEN) return
    const text = encodeRelayFrame(frame)
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > this.maxFrameBytes) {
      this.dropConnection(conn, 'frame-too-large')
      return
    }
    if (conn.pendingBytes + bytes > this.maxPendingBytes) {
      this.dropConnection(conn, 'buffer-limit')
      return
    }
    conn.pendingBytes += bytes
    try {
      conn.ws.send(text, (error: Error | null | undefined) => {
        conn.pendingBytes = Math.max(0, conn.pendingBytes - bytes)
        if (error !== undefined && error !== null) this.dropConnection(conn, 'send-failed')
      })
    } catch {
      conn.pendingBytes = Math.max(0, conn.pendingBytes - bytes)
      this.dropConnection(conn, 'send-failed')
    }
  }

  private sendError(conn: Connection, code: string, message: string, to?: string, requestId?: string): void {
    this.send(conn, {
      type: 'error',
      code,
      message,
      ...(to === undefined ? {} : { to }),
      ...(requestId === undefined ? {} : { requestId }),
    })
  }

  private dropConnection(conn: Connection, reason: string): void {
    if (conn.closed) return
    this.finalizeConnection(conn, reason)
    try { conn.ws.close(4001, reason.slice(0, 120)) } catch { /* socket already closed */ }
    const timer = setTimeout(() => {
      try { conn.ws.terminate() } catch { /* socket already closed */ }
    }, 250)
    timer.unref()
  }

  private releasePending(conn: Connection): void {
    if (!conn.pending) return
    conn.pending = false
    this.pendingTotal = Math.max(0, this.pendingTotal - 1)
    const count = this.pendingByAddress.get(conn.address) ?? 0
    if (count <= 1) this.pendingByAddress.delete(conn.address)
    else this.pendingByAddress.set(conn.address, count - 1)
  }

  private finalizeConnection(conn: Connection, reason: string): void {
    if (conn.finalized) return
    conn.finalized = true
    conn.closed = true
    this.releasePending(conn)
    this.clearEnrolPending(conn)
    if (conn.deviceId !== undefined) {
      for (const other of [...this.allConnections]) {
        if (other === conn || other.enrolPending === undefined) continue
        if (other.enrolPending.inviter !== conn.deviceId) continue
        const pending = other.enrolPending
        this.clearEnrolPending(other)
        this.sendError(other, 'enrol-unconfirmed', 'the owner device disconnected')
        this.dropConnection(other, 'enrol-unconfirmed')
        this.log({ at: this.now(), event: 'enrol-refused', deviceId: pending.deviceId, peerId: pending.inviter, code: 'enrol-unconfirmed' })
      }
    }
    if (conn.deviceId !== undefined) {
      for (const peerId of conn.peers) {
        const peerConn = this.connections.get(peerId)
        if (peerConn !== undefined && peerConn !== conn && !peerConn.closed) {
          this.send(peerConn, { type: 'error', code: 'peer-offline', message: 'peer disconnected', to: conn.deviceId })
        }
      }
    }
    if (conn.signinTimer !== undefined) {
      clearTimeout(conn.signinTimer)
      conn.signinTimer = undefined
    }
    if (conn.heartbeatTimer !== undefined) {
      clearInterval(conn.heartbeatTimer)
      conn.heartbeatTimer = undefined
    }
    this.allConnections.delete(conn)
    if (conn.deviceId !== undefined && this.connections.get(conn.deviceId) === conn) {
      this.connections.delete(conn.deviceId)
    }
    this.log({ at: this.now(), event: 'disconnect', ...(conn.deviceId === undefined ? {} : { deviceId: conn.deviceId }), code: reason })
  }
}

/**
 * Create a relay server.
 * @param options - state path, bind address, relay host, and timing overrides.
 * @returns a server ready for `listen`.
 */
export function createRelayServer(options: RelayServerOptions): RelayServer {
  return new RelayServer(options)
}
