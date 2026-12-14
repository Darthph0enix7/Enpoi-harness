/**
 * Fake Jarvis hub speaking canonical protocol v1: HTTP `POST
 * /v1/protocol/request`, one raw-event WebSocket at `/v1/protocol/stream`
 * resumed by cursor, and `GET /v1/protocol/health`. Mirrors `hub/jworker`.
 */
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { PluginEvent } from '../src/protocol/types.ts'
import { rid } from './ids.ts'

interface WsLike {
  readonly readyState: number
  send(data: string): void
  close(): void
  on(event: 'message', listener: (data: { toString(): string }) => void): void
  on(event: 'open' | 'close' | 'error', listener: (...args: unknown[]) => void): void
  once(event: 'open' | 'close' | 'error', listener: (...args: unknown[]) => void): void
}

const wsModule = createRequire(join(process.cwd(), 'packages/api/gateway/package.json'))('ws') as {
  WebSocket: new (url: string, options?: { headers?: Record<string, string> }) => WsLike
  readonly OPEN: number
}

export interface RpcFailure {
  readonly ok: false
  readonly error: { readonly code: string; readonly message: string }
}

const OPEN = 1

export class FakeHub {
  readonly events: PluginEvent[] = []
  readonly frames: unknown[] = []
  cursor = 0
  private socket: WsLike | undefined
  private counter = 0

  constructor(readonly base: string, readonly bearer: string) {}

  async rpc(request: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await fetch(`${this.base}/v1/protocol/request`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify(request),
    })
    return await response.json() as Record<string, unknown>
  }

  async health(): Promise<number> {
    const response = await fetch(`${this.base}/v1/protocol/health`, {
      headers: { authorization: `Bearer ${this.bearer}` },
    })
    return response.status
  }

  nextId(): string {
    this.counter += 1
    return rid(this.counter)
  }

  submit(jobId: string, fence: number, goal: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.rpc({ type: 'job.submit', requestId: this.nextId(), jobId, fence, goal, context: { conversationTail: [] }, ...extra })
  }

  steer(jobId: string, fence: number, text: string): Promise<Record<string, unknown>> {
    return this.rpc({ type: 'job.steer', requestId: this.nextId(), jobId, fence, text })
  }

  cancel(jobId: string, fence: number, reason = 'test cancel'): Promise<Record<string, unknown>> {
    return this.rpc({ type: 'job.cancel', requestId: this.nextId(), jobId, fence, reason })
  }

  answer(askId: string, jobId: string, fence: number, answer: unknown, answeredBy = 'fast-agent'): Promise<Record<string, unknown>> {
    return this.rpc({ type: 'ask.answer', requestId: this.nextId(), askId, jobId, fence, answer, answeredBy })
  }

  memoryAdd(fact: string, reason = 'test fact'): Promise<Record<string, unknown>> {
    return this.rpc({ type: 'memory.add', requestId: this.nextId(), fact: { text: fact }, reason })
  }

  status(): Promise<Record<string, unknown>> {
    return this.rpc({ type: 'status.get', requestId: this.nextId() })
  }

  /** Connect the event stream, resume from the hub cursor and ack every event. */
  async connect(options: { resume?: boolean; ack?: boolean } = {}): Promise<void> {
    const cursor = options.resume === false ? 0 : this.cursor
    const socket = new wsModule.WebSocket(`${this.base.replace('http', 'ws')}/v1/protocol/stream?cursor=${String(cursor)}`, {
      headers: { authorization: `Bearer ${this.bearer}`, 'x-jarvis-protocol': '1' },
    })
    this.socket = socket
    socket.on('message', data => {
      const event = JSON.parse(data.toString()) as PluginEvent
      this.frames.push(event)
      this.events.push(event)
      if ('seq' in event && typeof event.seq === 'number') {
        this.cursor = Math.max(this.cursor, event.seq)
        if (options.ack !== false) this.ack(this.cursor)
      }
    })
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => { resolve() })
      socket.once('error', () => { reject(new Error('stream did not open')) })
    })
  }

  ack(seq: number): void {
    this.socket?.send(JSON.stringify({ type: 'stream.ack', seq }))
  }

  /** Wait for one event matching the predicate, across already-buffered events. */
  async waitFor<T extends PluginEvent>(predicate: (event: PluginEvent) => event is T, timeoutMs?: number): Promise<T>
  async waitFor(predicate: (event: PluginEvent) => boolean, timeoutMs?: number): Promise<PluginEvent>
  async waitFor(predicate: (event: PluginEvent) => boolean, timeoutMs = 3000): Promise<PluginEvent> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const found = this.events.find(predicate)
      if (found !== undefined) return found
      if (Date.now() > deadline) throw new Error(`timed out waiting for an event; saw ${this.events.map(event => event.type).join(',')}`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  close(): void {
    this.socket?.close()
    this.socket = undefined
  }
}

export { OPEN }
