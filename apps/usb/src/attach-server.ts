/**
 * Local attach channel of a running stick. It listens on a unix socket (0600
 * inside the 0700 run folder) or a Windows named pipe, writes a secret-free
 * record beside it, and hands the host URL to a client that proves the stick
 * password with an HMAC over a random challenge. Several terminals may attach
 * at once; closing the channel ends all of them.
 * @module @deepseek-ai/dsh-usb/attach-server
 */

import { chmodSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join, resolve } from 'node:path'
import {
  ATTACH_RECORD,
  ATTACH_SOCKET,
  ATTACH_VERSION,
  LOCKOUT_MS,
  MAX_WRONG_ATTEMPTS,
  WRONG_ATTEMPT_WINDOW_MS,
  newNonce,
  pipeNameFor,
  verifyAttachProof,
  type AttachEndpoint,
  type AttachRecord,
} from './attach-protocol.ts'

/** Options for {@link StickAttachServer}. */
export interface AttachServerOptions {
  /** The run's private temporary folder. */
  readonly tempFolder: string
  /** The stick's data folder (used to match the client's stick). */
  readonly dataDir: string
  /** Workspace the host was started in. */
  readonly workspace: string
  /** The vault data key, kept in memory only. */
  readonly dataKey: Buffer
  /** Read the host's authenticated URL once the web server is ready. */
  readonly getHostUrl: () => string | undefined
  /** Clock seam for tests. */
  readonly now?: () => number
  /** Diagnostic sink. */
  readonly log?: (line: string) => void
}

interface PendingAuth {
  readonly nonce: string
  buffer: string
  authenticated: boolean
}

/** One running attach channel. */
export class StickAttachServer {
  private readonly options: AttachServerOptions
  private readonly sockets = new Set<Socket>()
  private readonly wrongAttempts: number[] = []
  private server: Server | undefined
  private endpoint: AttachEndpoint | undefined
  private recordPath: string | undefined
  private lockedUntil = 0
  private stopped = false

  /** @param options - paths, data key, and host URL reader. */
  constructor(options: AttachServerOptions) {
    this.options = options
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  /** Start listening and write the record. Also restarts after a failed finish. */
  async start(): Promise<void> {
    if (this.server !== undefined) return
    this.stopped = false
    this.recordPath = undefined
    this.endpoint = undefined
    const endpoint: AttachEndpoint = process.platform === 'win32'
      ? { kind: 'pipe', name: pipeNameFor(resolve(this.options.dataDir), process.pid) }
      : { kind: 'unix', path: join(this.options.tempFolder, ATTACH_SOCKET) }
    this.endpoint = endpoint
    const server = createServer((socket) => { this.handle(socket) })
    this.server = server
    await new Promise<void>((resolveListen, reject) => {
      const onError = (error: Error): void => { reject(error) }
      server.once('error', onError)
      server.listen(endpoint.kind === 'unix' ? endpoint.path : endpoint.name, () => {
        server.off('error', onError)
        resolveListen()
      })
    })
    if (endpoint.kind === 'unix') {
      try { chmodSync(endpoint.path, 0o600) } catch { /* best effort */ }
    }
    const recordPath = join(this.options.tempFolder, ATTACH_RECORD)
    this.recordPath = recordPath
    const uid = process.platform === 'win32' ? undefined : process.getuid?.()
    const record: AttachRecord = {
      version: ATTACH_VERSION,
      pid: process.pid,
      dataDir: resolve(this.options.dataDir),
      workspace: this.options.workspace,
      endpoint,
      ...uid === undefined ? {} : { uid },
      startedAt: this.now(),
    }
    writeFileSync(recordPath, `${JSON.stringify(record)}\n`, { mode: 0o600 })
  }

  /** Whether the channel is listening. */
  get listening(): boolean {
    return this.server !== undefined && !this.stopped
  }

  /** Number of attached clients. */
  get clientCount(): number {
    return this.sockets.size
  }

  private handle(socket: Socket): void {
    if (this.stopped) {
      socket.destroy()
      return
    }
    this.sockets.add(socket)
    const state: PendingAuth = { nonce: newNonce(), buffer: '', authenticated: false }
    const send = (value: unknown): void => {
      if (socket.destroyed) return
      try { socket.write(`${JSON.stringify(value)}\n`) } catch { /* peer gone */ }
    }
    socket.setEncoding('utf8')
    socket.on('close', () => { this.sockets.delete(socket) })
    socket.on('error', () => { this.sockets.delete(socket) })
    socket.on('data', (chunk: string) => {
      if (state.authenticated) {
        // After authentication the client only says goodbye; ignore anything else.
        if (chunk.includes('"bye"')) socket.end()
        return
      }
      state.buffer += chunk
      const newline = state.buffer.indexOf('\n')
      if (newline < 0) {
        if (state.buffer.length > 4096) socket.destroy()
        return
      }
      const line = state.buffer.slice(0, newline).trim()
      state.buffer = ''
      this.authenticate(socket, state, line, send)
    })
    send({ t: 'challenge', nonce: state.nonce })
  }

  private authenticate(socket: Socket, state: PendingAuth, line: string, send: (value: unknown) => void): void {
    const now = this.now()
    if (now < this.lockedUntil) {
      send({ t: 'locked', retryAfterMs: this.lockedUntil - now })
      socket.end()
      return
    }
    let proof: string | undefined
    try {
      const parsed = JSON.parse(line) as { t?: unknown; proof?: unknown }
      if (parsed.t === 'auth' && typeof parsed.proof === 'string') proof = parsed.proof
    } catch {
      // Malformed line counts as a wrong attempt.
    }
    if (proof === undefined || !verifyAttachProof(this.options.dataKey, state.nonce, proof)) {
      this.wrongAttempts.push(now)
      while (this.wrongAttempts.length > 0 && now - (this.wrongAttempts[0] ?? 0) > WRONG_ATTEMPT_WINDOW_MS) this.wrongAttempts.shift()
      if (this.wrongAttempts.length >= MAX_WRONG_ATTEMPTS) this.lockedUntil = now + LOCKOUT_MS
      send({ t: 'denied' })
      socket.end()
      return
    }
    this.wrongAttempts.length = 0
    state.authenticated = true
    void this.sendHostUrl(socket, send)
  }

  private async sendHostUrl(socket: Socket, send: (value: unknown) => void): Promise<void> {
    const deadline = Date.now() + 5_000
    for (;;) {
      const url = this.options.getHostUrl()
      if (url !== undefined && url !== '') {
        send({ t: 'ok', url, workspace: this.options.workspace })
        return
      }
      if (this.stopped || socket.destroyed) return
      if (Date.now() >= deadline) {
        send({ t: 'error', error: 'the host is not ready yet' })
        socket.end()
        return
      }
      await new Promise<void>((resolveWait) => { setTimeout(resolveWait, 100).unref() })
    }
  }

  /**
   * Stop listening, remove the socket and record, and end every attached
   * terminal. Safe to call more than once.
   * @param reason - short reason sent to attached clients.
   */
  closeAll(reason: string): void {
    if (this.stopped) return
    this.stopped = true
    for (const socket of this.sockets) {
      try { socket.write(`${JSON.stringify({ t: 'close', reason })}\n`) } catch { /* peer gone */ }
      try { socket.end() } catch { /* peer gone */ }
    }
    const sockets = [...this.sockets]
    this.sockets.clear()
    const timer = setTimeout(() => {
      for (const socket of sockets) {
        try { socket.destroy() } catch { /* peer gone */ }
      }
    }, 300)
    timer.unref()
    const server = this.server
    this.server = undefined
    if (server !== undefined) {
      try { server.close() } catch { /* already closed */ }
    }
    if (this.endpoint?.kind === 'unix') {
      try { rmSync(this.endpoint.path, { force: true }) } catch { /* best effort */ }
    }
    if (this.recordPath !== undefined) {
      try { rmSync(this.recordPath, { force: true }) } catch { /* best effort */ }
    }
  }
}
