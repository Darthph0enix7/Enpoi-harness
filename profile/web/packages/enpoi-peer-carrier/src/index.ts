/**
 * `dsh-enpoi-peer-carrier` — an independently mountable, authenticated,
 * peer-only loopback HTTP/WebSocket carrier. It serves only the generated
 * `peer.*` unary methods and `peer/follow` over the remote mux, requires the
 * job/alias bearer on every request, and refuses non-loopback Host headers,
 * browser Origin headers, unknown paths, and non-peer namespaces.
 *
 * The carrier deliberately provides no `peerRouting` service and registers no
 * `llm/stream` listener: a full worker composition keeps its normal routing,
 * chains, and provider catalogue instead of inheriting the restricted
 * `jarvis-worker` pinned-route veto.
 *
 * @module dsh-enpoi-peer-carrier
 */

import { createRequire } from 'node:module'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Readable, type Duplex } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway'
import { REMOTE_STREAM_MUX_PATH } from '@deepseek-ai/dsh-api-gateway/stream-protocol'
import { PEER_WIRE_DESCRIPTORS, withPeerAuth } from '@deepseek-ai/dsh-api-peer'
import { Peer } from '@deepseek-ai/dsh-client-connection'
import { remoteErrorOf, type PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import Schema from '@deepseek-ai/schemastery'

/** The `ws` socket members this carrier uses. */
interface WsSocket {
  readonly readyState: number
  readonly bufferedAmount: number
  send(data: string): void
  terminate(): void
  close(): void
  on(event: 'error', listener: () => void): void
  on(event: 'message', listener: (data: { toString(): string }, isBinary: boolean) => void): void
  once(event: 'close', listener: () => void): void
}

/** The `ws` server members this carrier uses. */
interface WsServer {
  readonly clients: Iterable<WsSocket>
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, accept: (ws: WsSocket) => void): void
  close(done: () => void): void
}

// `ws` is CommonJS. Bundling it into this ES module breaks its `require('events')`
// calls at load, so it resolves at runtime through the profile's dependency link.
const { WebSocket, WebSocketServer } = createRequire(import.meta.url)('ws') as {
  WebSocket: { readonly OPEN: number }
  WebSocketServer: new (options: { noServer: true; maxPayload: number; perMessageDeflate: false }) => WsServer
}

/** Request bodies are bounded independently of deployment configuration. */
const maxBody = 256 * 1024
/** One stream frame plus buffered bytes is bounded independently of configuration. */
const maxStreamBuffer = 1024 * 1024
/** Generated peer methods the carrier forwards. */
const unary = new Set(PEER_WIRE_DESCRIPTORS.filter(row => row.mode === 'unary').map(row => row.method.slice('peer.'.length)))

/** Stable Cordis plugin name. */
export const name = 'enpoi-peer-carrier'

/** Services required before admitting HTTP. */
export const inject = ['typertGateway', 'peerService']

/** Loopback bind port and deployment bounds. */
export interface Config {
  /** Loopback port; `0` asks the OS for one and publishes the result as `peerCarrierPort`. */
  port: number
  /** Concurrent `peer/follow` upgrades, default 4. */
  maxFollowers?: number
  /** Maximum lifetime of one `peer/follow` stream, default 180000 ms. */
  followBudgetMs?: number
}

/** Validated carrier configuration. */
export const Config: Schema<Config> = Schema.object({
  port: Schema.natural().min(0).max(65535).required(),
  maxFollowers: Schema.natural().min(1).max(64).default(4),
  followBudgetMs: Schema.natural().min(1000).max(86_400_000).default(180_000),
})

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function respond(res: ServerResponse, status: number, value: object): void {
  if (res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(value))
}

/** Only a loopback Host with no browser Origin is accepted. */
function allowedIngress(req: IncomingMessage): boolean {
  return /^127\.0\.0\.1(?::\d+)?$/u.test(req.headers.host ?? '') && req.headers.origin === undefined
}

const MAX_DETAIL_MESSAGE = 240
const SECRET_LIKE = /(?:bearer\s+[^\s]+|basic\s+[^\s]+|(?:api[_-]?key|token|secret|password)\s*[=:]\s*\S+|[A-Fa-f0-9]{32,}|[A-Za-z0-9_-]{40,})/iu

/** Redact credential-shaped substrings from a non-RemoteError message. */
function safeDetailMessage(message: string): string {
  const redacted = message.replace(SECRET_LIKE, '[redacted]')
  return redacted.length > MAX_DETAIL_MESSAGE ? `${redacted.slice(0, MAX_DETAIL_MESSAGE)}…` : redacted
}

/** Bounded, non-secret cause facts for a non-RemoteError failure. */
function failureCause(error: unknown): Record<string, unknown> {
  if (error === null || typeof error !== 'object') {
    return { code: 'non-error', message: safeDetailMessage(String(error)) }
  }
  const record = error as { readonly code?: unknown, readonly name?: unknown, readonly message?: unknown }
  const code = typeof record.code === 'string' && record.code !== ''
    ? record.code
    : typeof record.name === 'string' && record.name !== '' ? record.name : 'error'
  const message = typeof record.message === 'string' ? record.message : ''
  return {
    code: code.length > 64 ? code.slice(0, 64) : code,
    ...(message === '' ? {} : { message: safeDetailMessage(message) }),
  }
}

function failure(error: unknown) {
  const remote = remoteErrorOf(error)
  if (remote !== undefined) {
    return { code: remote.code, message: 'Worker peer request refused', details: remote.details ?? {} }
  }
  // Non-RemoteError causes (I/O, module load, a plain throw) still get a
  // bounded code/message so an operator is not left with an empty
  // `gateway/internal` box. No request values, stack, or cause chain escape.
  return {
    code: 'gateway/internal',
    message: 'Worker peer request failed',
    details: failureCause(error),
  }
}

/**
 * Peer the carrier's in-process gateway calls speak for.
 *
 * The caller is NOT identified by this Peer — the job-bound bearer still gates
 * the call through `withPeerAuth`, which `PeerService` verifies from the
 * request. This keeps the narrowest in-process owner scope without granting
 * ambient authority.
 */
const callerPeers = new WeakMap<Context, PeerScope>()
function callerPeer(ctx: Context): PeerScope {
  let peer = callerPeers.get(ctx)
  if (peer === undefined) {
    peer = new Peer(ctx, { principal: { kind: 'owner' } })
    callerPeers.set(ctx, peer)
  }
  return peer
}

async function request(ctx: Context, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = /^\/api\/peer\/([A-Za-z]+)$/u.exec(req.url ?? '')?.[1]
  if (req.method !== 'POST' || method === undefined || !unary.has(method)) { respond(res, 404, {}); return }
  if (typeof req.headers.authorization !== 'string') { respond(res, 401, {}); return }
  if (!allowedIngress(req)) { respond(res, 403, {}); return }
  const lifetime = new AbortController()
  res.once('close', () => lifetime.abort())
  const buf: Buffer[] = []
  let bytes = 0
  let rpcId: unknown = 'invalid'
  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      bytes += buffer.length
      if (bytes > maxBody) { respond(res, 413, {}); return }
      buf.push(buffer)
    }
    const envelope = record(JSON.parse(Buffer.concat(buf).toString('utf8')))
    const args = record(record(envelope?.payload)?.args)
    if (envelope?.type !== 'client-request' || envelope.method !== `peer/${method}` || args === undefined
      || typeof envelope.rpcId !== 'string' || envelope.rpcId.length > 256) {
      respond(res, 400, {}); return
    }
    rpcId = envelope.rpcId
    const value = await withPeerAuth(req.headers.authorization, () => ctx.typertGateway.invoke({
      namespace: 'peer', method, args, signal: lifetime.signal, peer: callerPeer(ctx),
    }))
    respond(res, 200, { type: 'server-response', rpcId, result: { ok: true, value } })
  } catch (error) {
    // Never echo transport/request values, causes, stack traces, or tool errors.
    respond(res, 200, { type: 'server-response', rpcId, result: { ok: false, error: failure(error) } })
  }
}

function follow(ctx: Context, req: IncomingMessage, ws: WsSocket, budgetMs: number): Promise<void> {
  const lifetime = new AbortController()
  const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(budgetMs)])
  let active: Promise<void> | undefined
  let streamId: string | undefined
  const acknowledgements = new Readable({ objectMode: true, highWaterMark: 16, read() {} })
  const opening = setTimeout(() => ws.terminate(), 5000).unref()
  function send(type: string, payload: object = {}): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false
    const frame = JSON.stringify({ type, streamId, ...payload })
    if (Buffer.byteLength(frame) + ws.bufferedAmount > maxStreamBuffer) { ws.terminate(); return false }
    ws.send(frame)
    return true
  }
  ws.on('error', () => ws.terminate())
  signal.addEventListener('abort', () => ws.terminate(), { once: true })
  ws.on('message', (data, isBinary) => {
    let message: Record<string, unknown> | undefined
    try { if (!isBinary) message = record(JSON.parse(data.toString())) } catch { ws.terminate(); return }
    if (message?.type === 'cancel' && streamId !== undefined && message.streamId === streamId) { ws.terminate(); return }
    if (message?.type === 'item' && streamId !== undefined && message.streamId === streamId) {
      const ack = record(message.value)
      if (ack?.type !== 'ack' || !Number.isSafeInteger(ack.frame) || !acknowledgements.push({ type: 'ack', frame: ack.frame })) ws.terminate()
      return
    }
    if (active !== undefined || message?.type !== 'open' || message.endpoint !== 'peer/follow'
      || typeof message.streamId !== 'string' || message.streamId.length > 256) { ws.terminate(); return }
    const args = record(record(message.payload)?.args)
    if (args === undefined) { ws.terminate(); return }
    clearTimeout(opening)
    streamId = message.streamId
    active = withPeerAuth(req.headers.authorization, async () => {
      try {
        const stream = await ctx.typertGateway.stream({ namespace: 'peer', method: 'follow', args, signal, uplink: acknowledgements, peer: callerPeer(ctx) })
        for await (const value of stream) if (!send('item', { value })) return
        send('end')
      } catch (error) { send('error', { error: failure(error) }) }
      finally { if (ws.readyState === WebSocket.OPEN) ws.close() }
    }).catch(() => { ws.terminate() })
  })
  return new Promise(resolve => {
    ws.once('close', () => {
      clearTimeout(opening)
      lifetime.abort()
      acknowledgements.push(null)
      if (active === undefined) resolve()
      else void active.then(resolve)
    })
  })
}

/** Bind only the peer namespace on loopback and publish the OS-selected port. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const maxFollowers = config.maxFollowers ?? 4
  const followBudgetMs = config.followBudgetMs ?? 180_000
  const requests = new Set<Promise<void>>()
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, (req, res) => {
    const pending = request(ctx, req, res).catch(() => { res.destroy() })
    requests.add(pending)
    void pending.then(() => { requests.delete(pending) })
  })
  server.maxConnections = 16
  server.setTimeout(10000, socket => socket.destroy())
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, perMessageDeflate: false })
  const followers = new Set<Promise<void>>()
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== REMOTE_STREAM_MUX_PATH || !allowedIngress(req) || typeof req.headers.authorization !== 'string' || followers.size >= maxFollowers) {
      socket.destroy(); return
    }
    sockets.handleUpgrade(req, socket, head, ws => {
      const done = follow(ctx, req, ws, followBudgetMs)
      followers.add(done)
      void done.then(() => { followers.delete(done) })
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (address !== null && typeof address === 'object') ctx.provide('peerCarrierPort', address.port)
  ctx.effect(() => async () => {
    const unlisten = new Promise<void>(resolve => {
      server.close(() => { resolve() })
      server.closeAllConnections()
    })
    for (const ws of sockets.clients) ws.terminate()
    await Promise.all([unlisten, new Promise<void>(resolve => { sockets.close(() => { resolve() }) }), ...followers, ...requests])
  }, 'enpoi peer carrier')
}
