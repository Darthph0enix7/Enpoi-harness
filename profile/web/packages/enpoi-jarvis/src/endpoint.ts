/**
 * Loopback protocol endpoint for canonical Jarvis worker protocol v1:
 * unary `POST /v1/protocol/request`, one resumable `GET /v1/protocol/stream`
 * WebSocket, and a bounded `GET /v1/protocol/health`. The older `/v1/rpc` and
 * `/v1/events` paths are kept as aliases. Bearer auth, bounded bodies,
 * loopback-only.
 *
 * `ws` is CommonJS; it is resolved at runtime so this bundle stays ESM and a
 * clean checkout needs no `ws` types. The release profile already ships `ws`.
 */
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { createRequire } from 'node:module'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Ack } from './protocol/types.ts'
import type { WorkerCore } from './core.ts'
import { parseClientFrame, parseRequest, ProtocolError } from './protocol/validate.ts'

interface WsSocket {
  readonly readyState: number
  readonly bufferedAmount: number
  send(data: string): void
  terminate(): void
  close(code?: number, reason?: string): void
  on(event: 'error', listener: () => void): void
  on(event: 'message', listener: (data: { toString(): string }, isBinary: boolean) => void): void
  once(event: 'close', listener: () => void): void
}

interface WsServer {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, accept: (ws: WsSocket) => void): void
  close(done: () => void): void
}

interface WsModule {
  readonly WebSocket: { readonly OPEN: number }
  readonly WebSocketServer: new (options: { noServer: true; maxPayload: number; perMessageDeflate: false }) => WsServer
}

/**
 * Resolve `ws` from the plugin, the installed profile, or (in a source
 * checkout) a sibling harness package that declares it. The harness keeps `ws`
 * as a profile dependency, so a release install resolves it normally.
 */
function loadWs(): WsModule {
  const candidates = [
    import.meta.url,
    ...(process.env.DSH_ROOT === undefined ? [] : [`${process.env.DSH_ROOT}/packages/api/gateway/package.json`]),
    `${process.cwd()}/packages/api/gateway/package.json`,
    `${process.cwd()}/../api/gateway/package.json`,
  ]
  for (const anchor of candidates) {
    try {
      return createRequire(anchor)('ws') as WsModule
    } catch {
      // Try the next anchor.
    }
  }
  throw new Error('the "ws" package is not resolvable; install the profile or set DSH_ROOT to the harness checkout')
}

const { WebSocket, WebSocketServer } = loadWs()

const MAX_BODY = 512 * 1024
const MAX_STREAM_BUFFER = 2 * 1024 * 1024

const REQUEST_PATHS = new Set(['/v1/protocol/request', '/v1/rpc'])
const STREAM_PATHS = new Set(['/v1/protocol/stream', '/v1/events'])
const HEALTH_PATHS = new Set(['/v1/protocol/health', '/health'])

export interface EndpointOptions {
  readonly port: number
  readonly host?: string
  readonly core: WorkerCore
  readonly bearer: () => Promise<string | undefined>
  readonly log?: (message: string) => void
  /** PROVISIONAL (doc 113): embedding endpoint on the same authenticated port. */
  readonly embed?: {
    embed(input: unknown): Promise<{ status: number; body: unknown }>
    status(warm: boolean): Promise<{ status: number; body: unknown }>
  }
  /** Live `job.submit.goal` ceiling (settings `limits.goalMaxChars`; doc 120 A2). */
  readonly goalMaxChars?: () => number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function loopbackHost(req: IncomingMessage): boolean {
  const host = req.headers.host ?? ''
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/u.test(host)
}

function bearerOf(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined
  const token = header.slice('Bearer '.length).trim()
  return token.length === 0 ? undefined : token
}

function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function respond(res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** A running loopback endpoint. */
export class ProtocolEndpoint {
  private server: Server | undefined
  private wss: WsServer | undefined
  private socket: WsSocket | undefined
  private unsubscribe: (() => void) | undefined

  constructor(private readonly options: EndpointOptions) {}

  /** Bind the listener; resolves with the actual port (`0` asks the OS). */
  async listen(): Promise<number> {
    const server = createServer((req, res) => { void this.http(req, res) })
    this.server = server
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY, perMessageDeflate: false })
    this.wss = wss
    server.on('upgrade', (req, socket, head) => { void this.upgrade(req, socket, head) })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.options.port, this.options.host ?? '127.0.0.1', () => { resolve() })
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('protocol endpoint has no TCP address')
    this.options.log?.(`[enpoi-jarvis] protocol endpoint on 127.0.0.1:${String(address.port)}`)
    return address.port
  }

  /** Close the socket, stream and listener. */
  async close(): Promise<void> {
    this.unsubscribe?.()
    this.unsubscribe = undefined
    this.socket?.close()
    this.socket = undefined
    const server = this.server
    const wss = this.wss
    this.server = undefined
    this.wss = undefined
    await Promise.all([
      server === undefined ? Promise.resolve() : new Promise<void>(resolve => {
        server.close(() => { resolve() })
        server.closeAllConnections?.()
      }),
      wss === undefined ? Promise.resolve() : new Promise<void>(resolve => { wss.close(() => { resolve() }) }),
    ])
  }

  private async authorized(req: IncomingMessage): Promise<boolean> {
    if (!loopbackHost(req) || req.headers.origin !== undefined) return false
    const token = bearerOf(req)
    if (token === undefined) return false
    const expected = await this.options.bearer()
    return expected !== undefined && expected.length > 0 && sameToken(token, expected)
  }

  /** Read a bounded JSON body; returns the decoded value or an error response status/body. */
  private async readJson(req: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; status: number; body: unknown }> {
    const chunks: Buffer[] = []
    let bytes = 0
    try {
      for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        bytes += buffer.length
        if (bytes > MAX_BODY) return { ok: false, status: 413, body: { ok: false, error: { code: 'protocol/body-too-large', message: 'request body is too large' } } }
        chunks.push(buffer)
      }
    } catch {
      return { ok: false, status: 400, body: { ok: false, error: { code: 'protocol/invalid', message: 'request body could not be read' } } }
    }
    try {
      return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
    } catch {
      return { ok: false, status: 400, body: { ok: false, error: { code: 'protocol/invalid', message: 'request body is not JSON' } } }
    }
  }

  private async http(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    if (path === '/v1/embed' || path === '/v1/embed/status') {
      const embed = this.options.embed
      if (embed === undefined) {
        respond(res, 503, { ok: false, error: { code: 'embed/unavailable', message: 'the embedding endpoint is not mounted' } })
        return
      }
      if (!(await this.authorized(req))) { respond(res, 401, { ok: false, error: { code: 'auth/refused', message: 'missing or invalid bearer' } }); return }
      if (path === '/v1/embed/status') {
        if (req.method !== 'GET') { respond(res, 405, { ok: false, error: { code: 'http/method', message: 'GET required' } }); return }
        try {
          const warm = url.searchParams.get('warm') === '1' || url.searchParams.get('warm') === 'true'
          const answer = await embed.status(warm)
          respond(res, answer.status, answer.body)
        } catch (error) {
          respond(res, 500, { ok: false, error: { code: 'embed/internal', message: error instanceof Error ? error.message : String(error) } })
        }
        return
      }
      if (req.method !== 'POST') { respond(res, 405, { ok: false, error: { code: 'http/method', message: 'POST required' } }); return }
      const parsed = await this.readJson(req)
      if (!parsed.ok) { respond(res, parsed.status, parsed.body); return }
      try {
        const answer = await embed.embed(parsed.value)
        respond(res, answer.status, answer.body)
      } catch (error) {
        respond(res, 500, { ok: false, error: { code: 'embed/internal', message: error instanceof Error ? error.message : String(error) } })
      }
      return
    }
    // Doc 113 §2 / doc 115 §3: the hub client's direct tool surface aliases.
    // `POST /v1/tool.call` accepts the hub's HarnessRequest body (no `type`,
    // `runId` may be a number) and answers a tool.result; `POST /v1/tools.list`
    // accepts `{requestId}`. Same bearer, loopback and body cap as the protocol.
    if (path === '/v1/tool.call' || path === '/v1/tools.list') {
      const allowGet = path === '/v1/tools.list' && req.method === 'GET'
      if (!allowGet && req.method !== 'POST') {
        respond(res, 405, { ok: false, error: { code: 'http/method', message: path === '/v1/tools.list' ? 'GET or POST required' : 'POST required' } })
        return
      }
      if (!(await this.authorized(req))) { respond(res, 401, { ok: false, error: { code: 'auth/refused', message: 'missing or invalid bearer' } }); return }
      if (allowGet) {
        const requested = url.searchParams.get('requestId')
        const requestId = requested !== null && /^req_[0-9A-Za-z]{8,64}$/u.test(requested)
          ? requested
          : `req_get${randomUUID().replaceAll('-', '').slice(0, 24)}`
        try {
          const request = parseRequest({ type: 'tools.list', requestId })
          respond(res, 200, await this.options.core.handle(request))
        } catch (error) {
          if (error instanceof ProtocolError) {
            respond(res, 400, { ok: false, error: { code: error.code, message: error.message } })
            return
          }
          const message = error instanceof Error ? error.message : String(error)
          this.options.log?.(`[enpoi-jarvis] ${path} failed: ${message}`)
          respond(res, 500, { ok: false, error: { code: 'tool/internal', message } })
        }
        return
      }
      const parsed = await this.readJson(req)
      if (!parsed.ok) { respond(res, parsed.status, parsed.body); return }
      const body = isRecord(parsed.value) ? parsed.value : {}
      const requestIdRaw = typeof body.requestId === 'string' ? body.requestId : undefined
      const adapted = path === '/v1/tools.list'
        ? { type: 'tools.list', requestId: body.requestId }
        : {
            ...body,
            type: 'tool.call',
            ...body.arguments === undefined ? { arguments: {} } : typeof body.arguments === 'string'
              ? (() => { try { return { arguments: JSON.parse(body.arguments as string) as unknown } } catch { return { arguments: body.arguments } } })()
              : {},
            ...typeof body.runId === 'number' || typeof body.runId === 'bigint' ? { runId: String(body.runId) } : {},
          }
      try {
        const request = parseRequest(adapted, { ...this.options.goalMaxChars === undefined ? {} : { goalMaxChars: this.options.goalMaxChars() } })
        const result = await this.options.core.handle(request)
        if (path === '/v1/tool.call') {
          const reply = result as Record<string, unknown>
          // Hub HarnessResult shape: omit protocol-only `type`/`originalBytes`.
          const { type: _type, originalBytes: _originalBytes, ...hubReply } = reply
          respond(res, 200, hubReply)
        } else {
          respond(res, 200, result)
        }
      } catch (error) {
        if (error instanceof ProtocolError) {
          if (path === '/v1/tool.call' && requestIdRaw !== undefined) {
            const message = bounded(error.message)
            respond(res, 200, {
              requestId: requestIdRaw, ok: false, isError: true,
              content: [{ type: 'text', text: message }],
              truncated: false, originalBytes: 0, durationMs: 0,
              error: { code: error.code, message },
            })
            return
          }
          respond(res, 400, { ok: false, error: { code: error.code, message: error.message }, ...requestIdRaw === undefined ? {} : { requestId: requestIdRaw } })
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        this.options.log?.(`[enpoi-jarvis] ${path} failed: ${message}`)
        respond(res, 500, { ok: false, error: { code: 'tool/internal', message } })
      }
      return
    }
    if (HEALTH_PATHS.has(path)) {
      if (req.method !== 'GET') { respond(res, 405, { ok: false, error: { code: 'http/method', message: 'GET required' } }); return }
      if (!(await this.authorized(req))) { respond(res, 401, { ok: false, error: { code: 'auth/refused', message: 'missing or invalid bearer' } }); return }
      respond(res, 200, { ok: true, protocolVersion: '1' })
      return
    }
    if (!REQUEST_PATHS.has(path) || req.method !== 'POST') {
      respond(res, 404, { ok: false, error: { code: 'http/not-found', message: 'unknown endpoint' } })
      return
    }
    if (!(await this.authorized(req))) { respond(res, 401, { ok: false, error: { code: 'auth/refused', message: 'missing or invalid bearer' } }); return }
    const chunks: Buffer[] = []
    let bytes = 0
    try {
      for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        bytes += buffer.length
        if (bytes > MAX_BODY) { respond(res, 413, { ok: false, error: { code: 'protocol/body-too-large', message: 'request body is too large' } }); return }
        chunks.push(buffer)
      }
    } catch {
      respond(res, 400, { ok: false, error: { code: 'protocol/invalid', message: 'request body could not be read' } })
      return
    }
    let decoded: unknown
    try {
      decoded = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      respond(res, 400, { ok: false, error: { code: 'protocol/invalid', message: 'request body is not JSON' } })
      return
    }
    try {
      const request = parseRequest(decoded, { ...this.options.goalMaxChars === undefined ? {} : { goalMaxChars: this.options.goalMaxChars() } })
      const result = await this.options.core.handle(request)
      // A status.get reply is the raw snapshot; every other request answers ack.
      respond(res, 200, result)
    } catch (error) {
      if (error instanceof ProtocolError) {
        // Structured validation refusals (doc 120 A2): HTTP 400 with the
        // machine-readable field/reason/limit body the hub surfaces.
        if (error.code === 'invalid_request' && error.details?.field !== undefined) {
          respond(res, 400, {
            ok: false,
            code: error.code,
            field: error.details.field,
            ...error.details.reason === undefined ? {} : { reason: error.details.reason },
            ...error.details.limit === undefined ? {} : { limit: error.details.limit },
            error: { code: error.code, message: error.message },
          })
          return
        }
        const requestId = isRecord(decoded) && typeof decoded.requestId === 'string' ? decoded.requestId : undefined
        if (requestId === undefined) {
          respond(res, 400, { ok: false, error: { code: error.code, message: error.message } })
          return
        }
        const ack: Ack = { type: 'ack', requestId, status: 'rejected', reason: bounded(error.message) }
        respond(res, 200, ack)
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      this.options.log?.(`[enpoi-jarvis] protocol request failed: ${message}`)
      const requestId = isRecord(decoded) && typeof decoded.requestId === 'string' ? decoded.requestId : undefined
      if (requestId === undefined) { respond(res, 500, { ok: false, error: { code: 'worker/internal', message } }); return }
      respond(res, 200, { type: 'ack', requestId, status: 'rejected', reason: bounded(message) } satisfies Ack)
    }
  }

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method !== 'GET' || !STREAM_PATHS.has(url.pathname) || !(await this.authorized(req))) {
      socket.write('HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    if (this.socket !== undefined && this.socket.readyState === WebSocket.OPEN) {
      socket.write('HTTP/1.1 409 Conflict\r\ncontent-length: 0\r\nconnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const wss = this.wss
    if (wss === undefined) { socket.destroy(); return }
    const cursor = Math.max(0, Number(url.searchParams.get('cursor') ?? this.options.core.acknowledged) || 0)
    wss.handleUpgrade(req, socket, head, ws => { this.connected(ws, cursor) })
  }

  private connected(ws: WsSocket, cursor: number): void {
    this.socket = ws
    const send = (event: object): boolean => {
      if (ws.readyState !== WebSocket.OPEN) return false
      const text = JSON.stringify(event)
      if (Buffer.byteLength(text) + ws.bufferedAmount > MAX_STREAM_BUFFER) { ws.terminate(); return false }
      ws.send(text)
      return true
    }
    // The hub resumes from the cursor it passes on the query string; replay
    // everything above it before live subscription so nothing is lost between
    // the replay read and the subscribe.
    for (const event of this.options.core.replay(cursor)) send(event)
    this.unsubscribe = this.options.core.subscribe(event => { send(event) })
    // A reconnecting hub may have restarted with no in-memory ask state for a
    // job the plugin kept alive; re-announce still-open asks under the same id.
    this.options.core.reannounceOpenAsks()
    ws.on('error', () => { ws.terminate() })
    ws.on('message', (data, isBinary) => {
      if (isBinary) { ws.terminate(); return }
      let frame: unknown
      try { frame = JSON.parse(data.toString()) } catch { ws.terminate(); return }
      try {
        const parsed = parseClientFrame(frame)
        if (parsed.type === 'stream.ack') this.options.core.acknowledge(parsed.seq)
      } catch {
        ws.terminate()
      }
    })
    ws.once('close', () => {
      if (this.socket !== ws) return
      this.socket = undefined
      this.unsubscribe?.()
      this.unsubscribe = undefined
    })
  }
}

function bounded(reason: string): string {
  const clean = reason.replaceAll('\n', ' ').replaceAll('\r', ' ').trim()
  return clean.length > 400 ? clean.slice(0, 400) : clean.length === 0 ? 'rejected' : clean
}
