/**
 * Enpoi Host attach + Remote RPC carrier (spike).
 *
 * Attaches to an already-running Enpoi Host the same way the shipped
 * `dsh tui` client does: read `$DSH_HOME/state/web-url.json`, exchange its
 * one-time launch token for the browser-session Cookie (or use
 * `ENPOI_HOST_URL` for a loopback authority the Host already trusts), then
 * speak the Host's Connection RPC (HTTP POST /api/<endpoint>) and the
 * multiplexed Typert Remote stream (WS /api/remote.mux).
 *
 * The Cookie lives in process memory only; it is never written to disk,
 * argv or a log line.
 * @module enpoi/client
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { join } from 'node:path'
import WS from 'ws'

const HTTP_SCHEMES = new Set(['http:', 'https:'])
const EXCHANGE_TIMEOUT_MS = 5_000
const RPC_TIMEOUT_MS = 20_000
const MUX_CONNECT_TIMEOUT_MS = 5_000
/**
 * Windows can take over 5 s to answer the first process query. The queries use
 * [wmisearcher]: cmdlets like Get-CimInstance load modules, 18-37 s on Windows ARM.
 */
const PROCESS_PROBE_TIMEOUT_MS = 20_000
const execFileAsync = promisify(execFile)

/** Resolved Host attach target. */
export interface EnpoiAttach {
  readonly baseUrl: string
  readonly token?: string | undefined
  readonly source: 'env' | 'state'
  readonly recordPath?: string | undefined
}

/** Cookie cache: the launch token is exchanged once per Host per process. */
const cookies = new Map<string, string>()

/** Last attach resolved from a live record, kept so a transiently absent record
 *  does not break the running session's catalog reads; a fresh live record
 *  always wins, and reconnect keeps retrying this endpoint until one appears. */
let lastStateAttach: { readonly home: string; readonly pid: number; readonly attach: EnpoiAttach } | undefined

/** Retryable transport/timeout failure talking to the Host. */
export class EnpoiTransportError extends Error {
  readonly retryable = true
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'EnpoiTransportError'
  }
}

/** Retryable authentication/token-exchange refusal; the cached cookie is dropped. */
export class EnpoiAuthError extends Error {
  readonly retryable = true
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'EnpoiAuthError'
  }
}

/**
 * Whether a startup failure is worth retrying after re-reading the record and
 * dropping the cached cookie: transport/timeout failures, 5xx/401/403
 * responses, and token-exchange refusals. Application errors such as a
 * missing session are final.
 * @param error - thrown error, possibly wrapping its cause.
 * @returns true when a later attempt can succeed.
 */
export function isRetryableEnpoiError(error: unknown): boolean {
  if (error instanceof EnpoiTransportError || error instanceof EnpoiAuthError) return true
  if (error instanceof EnpoiRpcError) return error.retryable
  if (error instanceof Error) {
    if ((error as { retryable?: unknown }).retryable === true) return true
    if (error.cause !== undefined) return isRetryableEnpoiError(error.cause)
  }
  return false
}

/** Drop the launch-token cookie and cached attach before a retry re-reads the record. */
export function forgetAttachCache(): void {
  cookies.clear()
  lastStateAttach = undefined
}

/** Whether a recorded serving pid still exists (`EPERM` proves existence). */
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Read `$DSH_HOME/state/web-url.json`'s live url, or undefined. */
function readRecordUrl(home: string): { url: string; path: string; pid: number } | undefined {
  const path = join(home, 'state', 'web-url.json')
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { url?: unknown; pid?: unknown }
    if (typeof parsed.url !== 'string' || parsed.url === '') return undefined
    // A stale record (dead or missing pid) must not be used to address a Host.
    if (typeof parsed.pid !== 'number' || !pidAlive(parsed.pid)) return undefined
    return { url: parsed.url, path, pid: parsed.pid }
  } catch {
    return undefined
  }
}

/** Normalize a wildcard bind URL to a connectable loopback authority. */
function loopbackUrl(raw: string): URL {
  const parsed = new URL(raw)
  if (!HTTP_SCHEMES.has(parsed.protocol)) throw new Error(`unsupported Host scheme ${parsed.protocol}`)
  const host = parsed.hostname.toLowerCase()
  if (host === '0.0.0.0' || host === '*') parsed.hostname = '127.0.0.1'
  else if (host === '::' || host === '[::]' || host === '0:0:0:0:0:0:0:0' || host === '[0:0:0:0:0:0:0:0]') parsed.hostname = '[::1]'
  return parsed
}

/** Canonicalise a Host URL into (origin + path prefix) and its token. */
function normalizeUrl(raw: string): { baseUrl: string; token?: string | undefined } {
  const parsed = loopbackUrl(raw)
  const token = parsed.searchParams.get('token') ?? undefined
  parsed.searchParams.delete('token')
  parsed.hash = ''
  if (!parsed.pathname.endsWith('/')) parsed.pathname = `${parsed.pathname}/`
  return { baseUrl: `${parsed.origin}${parsed.pathname}`, token }
}

const harnessCache = new Map<string, { readonly value: boolean; readonly expiresAt: number }>()

async function readCommandLine(pid: number): Promise<string | undefined> {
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
  try {
    const line = (await readFile(`/proc/${String(pid)}/cmdline`, 'utf8')).replaceAll('\0', ' ').trim()
    if (line !== '') return line
  } catch { /* macOS has no procfs */ }
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: PROCESS_PROBE_TIMEOUT_MS })
      const line = stdout.trim()
      return line === '' ? undefined : line
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Match one process command line against the Harness launch patterns.
 * @param command - full command line from /proc, ps, or PowerShell.
 * @returns true when the process is a Harness Host (CLI or desktop).
 */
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

/** Whether a live pid still belongs to a Harness process (cached per pid+record). */
async function isHarnessProcess(pid: number, cacheKey: string): Promise<boolean> {
  if (!pidAlive(pid)) return false
  if (pid === process.pid) return true
  const cached = harnessCache.get(cacheKey)
  if (cached !== undefined && cached.expiresAt > Date.now()) return cached.value
  const command = await readCommandLine(pid)
  if (command === undefined) return true
  const value = isHarnessCommandLine(command)
  harnessCache.set(cacheKey, { value, expiresAt: Date.now() + 10_000 })
  return value
}


/**
 * Resolve the Host this process should attach to. An explicit ENPOI_HOST_URL
 * wins; otherwise the state record is used only while its pid is alive, still
 * names a Harness process, and its endpoint answers. A missing record keeps
 * the last verified attach so an already-connected TUI does not lose its
 * catalog mid-session; a fresh live record always wins.
 * @param env - environment to resolve from.
 * @returns the attach target, or undefined when no live Host is known.
 */
export async function resolveAttach(env: NodeJS.ProcessEnv = process.env): Promise<EnpoiAttach | undefined> {
  const explicit = env.ENPOI_HOST_URL?.trim()
  if (explicit !== undefined && explicit !== '') {
    const { baseUrl, token } = normalizeUrl(explicit)
    return { baseUrl, ...(token === undefined ? {} : { token }), source: 'env' }
  }
  const home = env.DSH_HOME?.trim() !== undefined && env.DSH_HOME.trim() !== '' ? env.DSH_HOME.trim() : join(homedir(), '.dsh')
  const record = readRecordUrl(home)
  if (record !== undefined) {
    const cacheKey = `record:${String(record.pid)}:${record.path}:${record.url}`
    if (await isHarnessProcess(record.pid, cacheKey)) {
      try {
        const { baseUrl, token } = normalizeUrl(record.url)
        const attach: EnpoiAttach = { baseUrl, ...(token === undefined ? {} : { token }), source: 'state', recordPath: record.path }
        lastStateAttach = { home, pid: record.pid, attach }
        return attach
      } catch {
        // Malformed URL: fall through to the last known live attach.
      }
    }
  }
  if (lastStateAttach !== undefined && lastStateAttach.home === home && pidAlive(lastStateAttach.pid)) {
    return lastStateAttach.attach
  }
  return undefined
}

/** Synchronous hint for sync-only callers (snapshot keys, UI gates). */
export function resolveAttachSync(env: NodeJS.ProcessEnv = process.env): EnpoiAttach | undefined {
  const explicit = env.ENPOI_HOST_URL?.trim()
  if (explicit !== undefined && explicit !== '') {
    const { baseUrl, token } = normalizeUrl(explicit)
    return { baseUrl, ...(token === undefined ? {} : { token }), source: 'env' }
  }
  const home = env.DSH_HOME?.trim() !== undefined && env.DSH_HOME.trim() !== '' ? env.DSH_HOME.trim() : join(homedir(), '.dsh')
  if (lastStateAttach !== undefined && lastStateAttach.home === home && pidAlive(lastStateAttach.pid)) return lastStateAttach.attach
  const record = readRecordUrl(home)
  if (record === undefined) return undefined
  try {
    const { baseUrl, token } = normalizeUrl(record.url)
    return { baseUrl, ...(token === undefined ? {} : { token }), source: 'state', recordPath: record.path }
  } catch {
    return undefined
  }
}

/** Exchange the launch token for the Host's browser-session Cookie. */
async function exchangeCookie(baseUrl: string, token: string): Promise<string> {
  const cached = cookies.get(baseUrl)
  if (cached !== undefined) return cached
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('exchange deadline')), EXCHANGE_TIMEOUT_MS)
  try {
    const url = new URL(baseUrl)
    url.searchParams.set('token', token)
    let response: Response
    try {
      response = await fetch(url, { method: 'GET', redirect: 'manual', cache: 'no-store', headers: { accept: 'text/html' }, signal: controller.signal })
    } catch (error) {
      throw new EnpoiTransportError(controller.signal.aborted ? 'exchange deadline' : `token exchange failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    if (response.status !== 303) {
      await response.text().catch(() => '')
      throw new EnpoiAuthError(`token exchange refused (HTTP ${response.status})`)
    }
    const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
    const pairs = setCookies.map(value => value.split(';', 1)[0]?.trim()).filter((p): p is string => p !== undefined && p.includes('='))
    if (pairs.length === 0) throw new EnpoiAuthError('token exchange refused (no session cookie)')
    const cookie = pairs.join('; ')
    cookies.set(baseUrl, cookie)
    return cookie
  } catch (error) {
    cookies.delete(baseUrl)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/** Ensure this Host's Cookie exists (once per process). */
async function ensureCookie(attach: EnpoiAttach): Promise<string | undefined> {
  const cached = cookies.get(attach.baseUrl)
  if (cached !== undefined) return cached
  if (attach.token === undefined || attach.token === '') return undefined
  return await exchangeCookie(attach.baseUrl, attach.token)
}

/** One RPC failure returned by a Host endpoint. */
export interface RpcFailure {
  readonly code: string
  readonly message: string
  readonly details: object
}

/**
 * A refused Host call, keeping the wire `code` instead of flattening every
 * failure into a message. The backend needs this distinction: a stale resume
 * target is `session/not-found` and falls back to a fresh session, while a
 * transport fault must stay loud. `code` is the Host's stable value (for
 * example `session/not-found`) or `http/<status>` for a non-2xx response.
 */
export class EnpoiRpcError extends Error {
  constructor(
    readonly endpoint: string,
    readonly code: string,
    message: string,
    readonly details: object = {},
  ) {
    super(message)
    this.name = 'EnpoiRpcError'
  }

  /** Transport-level HTTP failures that a restart can clear are retryable. */
  get retryable(): boolean {
    if (!this.code.startsWith('http/')) return false
    const status = Number(this.code.slice(5))
    return status >= 500 || status === 401 || status === 403 || status === 408 || status === 429
  }
}

/** A raw unary RPC over HTTP POST /api/<endpoint>. */
async function rpcRequest(attach: EnpoiAttach, cookie: string | undefined, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown> {
  const base = new URL(attach.baseUrl)
  const target = new URL(`api/${endpoint}`, base)
  const rpcId = randomUUID()
  // Typert Remote unary payloads carry exactly one plain-object `args` field.
  const body = JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args: payload } })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('rpc deadline')), RPC_TIMEOUT_MS)
  try {
    let response: Response
    try {
      response = await fetch(target, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', ...(cookie === undefined ? {} : { cookie }) },
        body,
        signal: signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]),
      })
    } catch (error) {
      throw new EnpoiTransportError(controller.signal.aborted ? `rpc deadline for ${endpoint}` : `transport failure for ${endpoint}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) cookies.delete(attach.baseUrl)
      throw new EnpoiRpcError(endpoint, `http/${response.status}`, `transport failure for ${endpoint}: HTTP ${response.status}`)
    }
    const full = (await response.json()) as { rpcId?: unknown; result?: { ok?: unknown; value?: unknown; error?: RpcFailure } }
    if (full.rpcId !== rpcId) throw new Error(`rpcId mismatch for ${endpoint}`)
    const result = full.result
    if (result === undefined) throw new Error(`empty RPC result for ${endpoint}`)
    if (result.ok === true) return result.value
    const error = result.error
    throw error === undefined
      ? new EnpoiRpcError(endpoint, 'unknown', `RPC failed for ${endpoint}`)
      : new EnpoiRpcError(endpoint, error.code, `${endpoint}: ${error.message}`, error.details)
  } finally {
    clearTimeout(timer)
  }
}

/** One-off RPC without opening the event socket (detect / catalog). */
export async function rpcOnce(attach: EnpoiAttach, endpoint: string, payload: unknown): Promise<unknown> {
  const cookie = await ensureCookie(attach)
  return await rpcRequest(attach, cookie, endpoint, payload)
}

/** Handler for one logical Remote stream. */
export interface StreamHandlers {
  onItem(value: unknown): void
  onEnd?(): void
  onError?(message: string): void
  /**
   * Recompute the stream's open arguments after a Host reconnect. The Session
   * follow stream uses this to send its latest durable cursor instead of
   * replaying the whole snapshot.
   */
  refresh?(): Record<string, unknown>
}

/** One live multiplexed Remote stream over a single WebSocket. */
export class EnpoiClient {
  private constructor(
    private attach: EnpoiAttach,
    private cookie: string | undefined,
    private socket: WS,
  ) {}

  private readonly handlers = new Map<string, StreamHandlers>()
  private readonly specs = new Map<string, { endpoint: string; args: Record<string, unknown> }>()
  private opened = false
  private closed = false
  private reconnecting = false
  private seq = 0

  /** Exchange the cookie and open the mux socket. */
  static async connect(attach: EnpoiAttach): Promise<EnpoiClient> {
    const cookie = await ensureCookie(attach)
    const socket = await openMuxSocket(attach, cookie)
    const client = new EnpoiClient(attach, cookie, socket)
    client.bind(socket)
    client.opened = true
    return client
  }

  /** Attach socket listeners for one live mux connection. */
  private bind(socket: WS): void {
    socket.on('message', (data: any) => this.dispatch(String(data)))
    socket.on('close', () => this.onSocketClose())
    socket.on('error', () => { /* surfaced through stream close */ })
  }

  /** Open one logical stream with the Remote's `args` object; returns its id. */
  open(endpoint: string, args: Record<string, unknown>, handlers: StreamHandlers): string {
    const streamId = `s${++this.seq}`
    this.handlers.set(streamId, handlers)
    this.specs.set(streamId, { endpoint, args })
    if (this.opened && this.socket.readyState === WS.OPEN) {
      this.send({ type: 'open', streamId, endpoint, payload: { args } })
    }
    return streamId
  }

  /** Close one logical stream. */
  closeStream(streamId: string): void {
    this.specs.delete(streamId)
    if (!this.handlers.delete(streamId)) return
    if (this.opened && this.socket.readyState === WS.OPEN) this.send({ type: 'cancel', streamId })
  }

  /** Unary RPC on this client's Cookie. */
  async rpc(endpoint: string, payload: unknown): Promise<unknown> {
    return await rpcRequest(this.attach, this.cookie, endpoint, payload)
  }

  /**
   * Read one authenticated Host HTTP GET response as text. Used by the
   * Session export routes (`/api/session.markdown`), which are ordinary
   * owner-cookie routes rather than Typert Remotes.
   * @param route - Document-relative route (`api/session.markdown`).
   * @param query - Optional query parameters.
   * @returns The response body text.
   */
  async getText(route: string, query: Record<string, string> = {}): Promise<string> {
    const url = new URL(route, this.attach.baseUrl)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('http deadline')), RPC_TIMEOUT_MS * 3)
    try {
      const response = await fetch(url, {
        method: 'GET',
        cache: 'no-store',
        headers: this.cookie === undefined ? {} : { cookie: this.cookie },
        signal: controller.signal,
      })
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${route}`)
      return await response.text()
    } finally {
      clearTimeout(timer)
    }
  }

  /** Answer one Host waterfall by its correlation id. */
  async answer(clientId: string, eventId: string, value: unknown): Promise<void> {
    await this.rpc('$events/result', { clientId, eventId, outcome: { kind: 'result', value } })
  }

  /** Reject one Host waterfall by its correlation id. */
  async reject(clientId: string, eventId: string, error: { name: string; message: string; code?: string }): Promise<void> {
    await this.rpc('$events/result', { clientId, eventId, outcome: { kind: 'rejected', error } })
  }

  /**
   * POST one trusted-host JSON route on the same origin/cookie (the Web's
   * fenced `/sidebar/*` writer). Never follows a redirect and never logs the
   * response body; callers own the method's schema.
   */
  async postJson(path: string, body: unknown): Promise<unknown> {
    const target = new URL(path.replace(/^\/+/, ''), new URL(this.attach.baseUrl))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('host route deadline')), RPC_TIMEOUT_MS)
    try {
      const response = await fetch(target, {
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', ...(this.cookie === undefined ? {} : { cookie: this.cookie }) },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await response.text()
      if (!response.ok) throw new Error(`host route ${target.pathname} refused (HTTP ${response.status})`)
      const parsed = JSON.parse(text) as { ok?: unknown; value?: unknown; error?: { message?: unknown } }
      if (parsed?.ok !== true) {
        throw new Error(typeof parsed?.error?.message === 'string' ? parsed.error.message : `host route ${target.pathname} refused`)
      }
      return parsed.value
    } finally {
      clearTimeout(timer)
    }
  }

  /** The Host base URL this client is attached to (origin + path prefix). */
  get hostBaseUrl(): string {
    return this.attach.baseUrl
  }

  /** Close the socket and every stream. */
  dispose(): void {
    if (this.closed) return
    this.closed = true
    for (const [, handlers] of this.handlers) {
      try { handlers.onEnd?.() } catch { /* ignore */ }
    }
    this.handlers.clear()
    this.specs.clear()
    try { this.socket.close() } catch { /* ignore */ }
  }

  private send(message: unknown): void {
    try { this.socket.send(JSON.stringify(message)) } catch { /* the close path schedules reconnect */ }
  }

  private dispatch(text: string): void {
    let value: { type?: unknown; streamId?: unknown; value?: unknown; error?: { message?: unknown } }
    try { value = JSON.parse(text) as typeof value } catch { return }
    if (value.type === 'heartbeat') return
    const streamId = typeof value.streamId === 'string' ? value.streamId : undefined
    const handlers = streamId === undefined ? undefined : this.handlers.get(streamId)
    if (value.type === 'item') {
      try { handlers?.onItem(value.value) } catch { /* a consumer fault must not wedge the mux */ }
      return
    }
    if (value.type === 'end') {
      if (streamId !== undefined && this.handlers.delete(streamId)) handlers?.onEnd?.()
      return
    }
    if (value.type === 'error') {
      if (streamId !== undefined && this.handlers.delete(streamId)) {
        handlers?.onError?.(typeof value.error?.message === 'string' ? value.error.message : 'stream error')
      }
    }
  }

  private onSocketClose(): void {
    if (this.closed) return
    this.opened = false
    void this.reconnect()
  }

  /**
   * Reconnect after a Host restart: re-resolve the attach record (the port or
   * launch token can change), exchange a fresh cookie, and reopen every logical
   * stream with its refreshed arguments. Backoff is bounded and the loop ends
   * only on dispose.
   */
  private async reconnect(): Promise<void> {
    if (this.reconnecting || this.closed) return
    this.reconnecting = true
    let delay = 250
    try {
      while (!this.closed) {
        await new Promise<void>(resolve => { setTimeout(resolve, delay) })
        if (this.closed) return
        try {
          const fresh = await resolveAttach()
          if (fresh !== undefined) this.attach = fresh
          if (this.attach.token !== undefined && this.attach.token !== '') {
            cookies.delete(this.attach.baseUrl)
          }
          const cookie = await ensureCookie(this.attach)
          const socket = await openMuxSocket(this.attach, cookie)
          if (this.closed) {
            try { socket.close() } catch { /* ignore */ }
            return
          }
          this.socket = socket
          this.cookie = cookie
          this.bind(socket)
          this.opened = true
          for (const [streamId, spec] of this.specs) {
            const handlers = this.handlers.get(streamId)
            if (handlers === undefined) continue
            const args = handlers.refresh?.() ?? spec.args
            this.send({ type: 'open', streamId, endpoint: spec.endpoint, payload: { args } })
          }
          return
        } catch {
          delay = Math.min(delay * 2, 5_000)
        }
      }
    } finally {
      this.reconnecting = false
    }
  }
}

/** Open one mux WebSocket with the Host cookie. */
async function openMuxSocket(attach: EnpoiAttach, cookie: string | undefined): Promise<WS> {
  const base = new URL(attach.baseUrl)
  const wsUrl = new URL('api/remote.mux', base)
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WS(wsUrl.href, cookie === undefined ? {} : { headers: { cookie } })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      try { socket.terminate() } catch { /* already closed */ }
      reject(new EnpoiTransportError(`websocket connect deadline for ${wsUrl.host}`))
    }, MUX_CONNECT_TIMEOUT_MS)
    timer.unref?.()
    const onOpen = (): void => { clearTimeout(timer); cleanup(); resolve() }
    const onError = (error: Error): void => { clearTimeout(timer); cleanup(); reject(new EnpoiTransportError(`websocket connect failed: ${error.message}`, { cause: error })) }
    const cleanup = (): void => { socket.off('open', onOpen); socket.off('error', onError) }
    socket.on('open', onOpen)
    socket.on('error', onError)
  })
  return socket
}
