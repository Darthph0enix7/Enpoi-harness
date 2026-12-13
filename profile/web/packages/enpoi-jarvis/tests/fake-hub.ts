/**
 * Fake Jarvis hub: the Go client's protocol behaviour in TypeScript. It drives
 * the real loopback endpoint over HTTP and a WebSocket, keeps a resume cursor,
 * acknowledges events, and exposes helpers the acceptance specs assert on.
 */
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { PluginEvent } from '../src/protocol/types.ts'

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
    const response = await fetch(`${this.base}/v1/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ protocolVersion: '1', ...request }),
    })
    return await response.json() as Record<string, unknown>
  }

  nextId(prefix = 'req'): string {
    this.counter += 1
    return `${prefix}-${String(this.counter)}`
  }

  submit(jobId: string, fence: number, goal: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.rpc({ type: 'job.submit', requestId: this.nextId('submit'), jobId, fence, goal, ...extra })
  }

  steer(jobId: string, fence: number, text: string): Promise<Record<string, unknown>> {
    return this.rpc({ type: 'job.steer', requestId: this.nextId('steer'), jobId, fence, text })
  }

  cancel(jobId: string, fence: number, reason = 'test cancel'): Promise<Record<string, unknown>> {
    return this.rpc({ type: 'job.cancel', requestId: this.nextId('cancel'), jobId, fence, reason })
  }

  answer(askId: string, jobId: string, fence: number, answer: unknown, answeredBy = 'fast-agent'): Promise<Record<string, unknown>> {
    return this.rpc({ type: 'ask.answer', requestId: this.nextId('answer'), askId, jobId, fence, answer, answeredBy })
  }

  memoryAdd(fact: string, category?: string): Promise<Record<string, unknown>> {
    return this.rpc({ type: 'memory.add', requestId: this.nextId('mem'), fact, ...category === undefined ? {} : { category } })
  }

  status(): Promise<Record<string, unknown>> {
    return this.rpc({ type: 'status.get', requestId: this.nextId('status') })
  }

  /** Connect the event stream, resume from the hub cursor and ack every event. */
  async connect(options: { resume?: boolean; ack?: boolean } = {}): Promise<void> {
    const socket = new wsModule.WebSocket(`${this.base.replace('http', 'ws')}/v1/events`, {
      headers: { authorization: `Bearer ${this.bearer}` },
    })
    this.socket = socket
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => { resolve() })
      socket.once('error', () => { reject(new Error('stream did not open')) })
    })
    socket.send(JSON.stringify({ type: 'stream.hello', protocolVersion: '1', cursor: options.resume === false ? 0 : this.cursor }))
    socket.on('message', data => {
      const frame = JSON.parse(data.toString()) as Record<string, unknown>
      this.frames.push(frame)
      if (frame.type === 'stream.event') {
        const event = frame.event as PluginEvent
        this.events.push(event)
        this.cursor = Math.max(this.cursor, event.seq)
        if (options.ack !== false) this.ack(this.cursor)
      }
    })
  }

  ack(seq: number): void {
    this.socket?.send(JSON.stringify({ type: 'stream.ack', protocolVersion: '1', ackSeq: seq }))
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
