/**
 * enpoi: fork-only host half of the browser terminal surfaces. It registers
 * the fenced JSON API (open/close/list) and the one WebSocket upgrade that
 * streams PTY output and accepts input, resize, and kill frames. Admission is
 * the WebServer route policy (`auth: 'required'`): the same Host/Origin fence
 * and credential verification every other browser-facing route uses, so the
 * routes are reachable only from a trusted operator page.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import { WebSocketServer } from 'ws'
import {
  DEFAULT_DISCONNECT_GRACE_MS,
  DEFAULT_MAX_PER_SESSION,
  DEFAULT_TRANSCRIPT_LIMIT_BYTES,
  TerminalHostError,
  TerminalRegistry,
  defaultShell,
  ensureSpawnHelper,
} from './pty.ts'
import {
  ENPOI_TERMINAL_API_PATH,
  ENPOI_TERMINAL_WS_PATH,
  TERMINAL_WS_UNKNOWN_KEY,
} from './shared.ts'
import type {
  TerminalApiMethod,
  TerminalApiResponse,
  TerminalClientFrame,
  TerminalClosePayload,
  TerminalListValue,
  TerminalOpenPayload,
  TerminalOpenValue,
} from './shared.ts'

/** Cordis function-plugin name. */
export const name = 'enpoi-terminal'

/** Required host service: the route carrier (its route policy fences admission). */
export const inject = ['webServer']

/**
 * Plugin configuration: the deployment-varying terminal tunables. Wire
 * constants stay frozen and are deliberately not configurable:
 * `MAX_BODY_BYTES` bounds every API request body and
 * `TERMINAL_WS_UNKNOWN_KEY` (4404) is the socket close code the browser
 * branches on, so both are protocol surface.
 */
export interface Config {
  /** Concurrent terminals allowed per conversation (default 8). */
  maxPerSession: number
  /** How long a process outlives its last attached socket (default 90,000 ms). */
  disconnectGraceMs: number
  /** Replay transcript bound per terminal in bytes (default 512 KiB; the head is dropped). */
  transcriptLimitBytes: number
  /** Login shell; defaults to `$SHELL`, then `/bin/bash` (`powershell.exe` on Windows). */
  shell: string
}

/** Validated terminal host configuration. */
export const Config: z<Partial<Config>, Config> = z.object({
  maxPerSession: z.number().step(1).min(1).default(DEFAULT_MAX_PER_SESSION),
  disconnectGraceMs: z.natural().default(DEFAULT_DISCONNECT_GRACE_MS),
  transcriptLimitBytes: z.number().step(1).min(1).default(DEFAULT_TRANSCRIPT_LIMIT_BYTES),
  shell: z.string().default(defaultShell()),
})

/** API request bodies are tiny JSON objects; anything larger is hostile. Protocol constant: never configurable. */
const MAX_BODY_BYTES = 64 * 1024

/** JSON response (no-store: terminal facts are live). */
function sendJson(res: ServerResponse, status: number, payload: TerminalApiResponse<unknown>): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/** Collect a bounded request body as UTF-8 text; null past the ceiling (stream drained). */
async function readBoundedBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

/** Refuse an upgrade before the handshake, so the browser sees the status. */
function rejectUpgrade(socket: Duplex, status: 401 | 403): void {
  const reason = status === 401 ? 'Unauthorized' : 'Forbidden'
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  socket.destroy()
}

/** Narrow one socket message into a client frame; malformed frames are dropped. */
function parseClientFrame(raw: unknown): TerminalClientFrame | undefined {
  let value: unknown
  try {
    value = JSON.parse(typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw))
  } catch {
    // A non-JSON frame is a client defect, not a server error: drop it.
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const frame = value as Record<string, unknown>
  if (frame['t'] === 'input' && typeof frame['data'] === 'string') return { t: 'input', data: frame['data'] }
  if (frame['t'] === 'resize' && typeof frame['cols'] === 'number' && typeof frame['rows'] === 'number') {
    return { t: 'resize', cols: frame['cols'], rows: frame['rows'] }
  }
  if (frame['t'] === 'kill') return { t: 'kill' }
  if (frame['t'] === 'ping') return { t: 'ping' }
  return undefined
}

/** One string field of an unvalidated payload. */
function stringField(payload: Record<string, unknown>, field: string, max = 512): string | undefined {
  const value = payload[field]
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined
}

/** One numeric field of an unvalidated payload. */
function numberField(payload: Record<string, unknown>, field: string): number | undefined {
  const value = payload[field]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Client plugin body: one PTY registry behind the fenced API and upgrade.
 * @param ctx - host root context carrying the route carrier and the trust fence.
 * @param config - validated terminal tunables; wire constants stay fixed.
 */
export function apply(ctx: Context, config: Config): void {
  ensureSpawnHelper()
  const registry = new TerminalRegistry({
    shell: config.shell,
    maxPerSession: config.maxPerSession,
    graceMs: config.disconnectGraceMs,
    transcriptLimitBytes: config.transcriptLimitBytes,
  })
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false })

  const dispatch = (method: string, payload: Record<string, unknown>): unknown => {
    switch (method as TerminalApiMethod) {
      case 'open': {
        const key = stringField(payload, 'key')
        const sessionId = stringField(payload, 'sessionId')
        if (key === undefined || sessionId === undefined) {
          throw new TerminalHostError('bad-request', 'key and sessionId are required')
        }
        const input: TerminalOpenPayload = {
          key,
          sessionId,
          ...stringField(payload, 'cwd') === undefined ? {} : { cwd: stringField(payload, 'cwd') as string },
          ...numberField(payload, 'cols') === undefined ? {} : { cols: numberField(payload, 'cols') as number },
          ...numberField(payload, 'rows') === undefined ? {} : { rows: numberField(payload, 'rows') as number },
        }
        return registry.open(input) satisfies TerminalOpenValue
      }
      case 'close': {
        const key = stringField(payload, 'key')
        if (key === undefined) throw new TerminalHostError('bad-request', 'key is required')
        registry.close(key, 'client-close')
        return { key } satisfies TerminalClosePayload
      }
      case 'list':
        return { keys: registry.list(stringField(payload, 'sessionId')) } satisfies TerminalListValue
      default:
        throw new TerminalHostError('unknown-method', `unknown terminal API method "${method}"`, 404)
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ENPOI_TERMINAL_API_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (peer?.principal.kind !== 'owner') {
        sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'owner access required' } })
        return
      }
      if (req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('allow', 'POST')
        res.end()
        return
      }
      const essence = String(req.headers['content-type']).split(';', 1)[0]?.trim().toLowerCase()
      if (essence !== 'application/json') {
        sendJson(res, 415, { ok: false, error: { code: 'unsupported-media-type', message: 'content-type must be application/json' } })
        return
      }
      const method = new URL(String(req.url), 'http://localhost').pathname
        .slice(ENPOI_TERMINAL_API_PATH.length).replace(/^\//, '')
      const body = await readBoundedBody(req)
      if (body === null) {
        sendJson(res, 413, { ok: false, error: { code: 'too-large', message: `body over ${MAX_BODY_BYTES} bytes` } })
        return
      }
      try {
        const payload = JSON.parse(body) as Record<string, unknown>
        sendJson(res, 200, { ok: true, value: dispatch(method, payload) })
      } catch (error) {
        if (error instanceof TerminalHostError) {
          sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
          return
        }
        sendJson(res, 500, { ok: false, error: { code: 'internal', message: error instanceof Error ? error.message : String(error) } })
      }
    },
  }), `enpoi-terminal: POST ${ENPOI_TERMINAL_API_PATH}/<method>`)

  ctx.effect(() => ctx.webServer.registerUpgrade({
    path: ENPOI_TERMINAL_WS_PATH,
    auth: 'required',
    handler: (req, socket, head, peer) => {
      if (peer?.principal.kind !== 'owner') {
        rejectUpgrade(socket, 403)
        return
      }
      const key = new URL(String(req.url), 'http://localhost').searchParams.get('key')
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (key === null || !registry.attach(key, ws)) {
          ws.send(JSON.stringify({ t: 'error', message: `unknown terminal key "${key ?? ''}"` }))
          ws.close(TERMINAL_WS_UNKNOWN_KEY, 'unknown terminal key')
          return
        }
        let open = true
        ws.on('message', (raw: unknown) => {
          const frame = parseClientFrame(raw)
          if (frame === undefined) return
          // The keepalive never reaches the PTY: answer it at the socket layer
          // so an idle terminal keeps intermediaries alive without input.
          if (frame.t === 'ping') {
            try { ws.send(JSON.stringify({ t: 'pong' })) } catch { /* a dead socket drops its frame */ }
            return
          }
          registry.frame(key, frame)
        })
        const detach = (): void => {
          if (!open) return
          open = false
          registry.detach(key, ws)
        }
        ws.on('close', detach)
        ws.on('error', detach)
      })
    },
  }), `enpoi-terminal: ${ENPOI_TERMINAL_WS_PATH} WebSocket`)

  // The USB launcher calls this synchronously when the stick is removed or
  // finished, before the plugin tree is disposed.
  const terminateAll = (): void => { registry.dispose(true) }
  ;(globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoiTerminal.terminateAll')] = terminateAll
  const runningCount = (): number => registry.runningCount()
  ;(globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoiTerminal.runningCount')] = runningCount
  // Teardown kills every shell, so no process outlives the plugin.
  ctx.effect(() => () => {
    wss.close()
    registry.dispose()
    if ((globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoiTerminal.terminateAll')] === terminateAll) {
      Reflect.deleteProperty(globalThis, Symbol.for('dsh.enpoiTerminal.terminateAll'))
    }
    if ((globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoiTerminal.runningCount')] === runningCount) {
      Reflect.deleteProperty(globalThis, Symbol.for('dsh.enpoiTerminal.runningCount'))
    }
  }, 'enpoi-terminal: process teardown')
}
