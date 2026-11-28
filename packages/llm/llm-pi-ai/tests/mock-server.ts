import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { zstdDecompressSync } from 'node:zlib'

export interface MockServer {
  url: string
  paths: string[]
  requests: unknown[]
  headers: IncomingMessage['headers'][]
  readonly closedResponses: number
  requestReceived: Promise<void>
  responseClosed: Promise<void>
}

/**
 * One Anthropic Messages SSE frame, named by its own `type`.
 * @param data - the frame payload.
 * @returns the frame as a named SSE event.
 */
export function anthropicFrame(data: Record<string, unknown>): { event: string; data: string } {
  return { event: String(data['type']), data: JSON.stringify(data) }
}

/** The opening frame of every scripted Anthropic Messages response. */
export const anthropicMessageStart = anthropicFrame({
  type: 'message_start',
  message: {
    id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 1 },
  },
})

/** The same minimal text generation in Anthropic Messages frames. */
export const anthropicTextEvents = [
  anthropicMessageStart,
  anthropicFrame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  anthropicFrame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } }),
  anthropicFrame({ type: 'content_block_stop', index: 0 }),
  anthropicFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
  anthropicFrame({ type: 'message_stop' }),
]

const servers: Server[] = []

/** Close every listener and connection opened since the last call; run from each spec's afterEach. */
export async function closeMockServers(): Promise<void> {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.close(() => { resolve() })
    server.closeAllConnections()
  })))
}

/** A minimal complete text generation in pi-ai's chat-completions shape. */
export const textEvents = [
  '{"choices":[{"delta":{"role":"assistant","content":""},"index":0,"finish_reason":null}]}',
  '{"choices":[{"delta":{"content":"hello"},"index":0,"finish_reason":null}]}',
  '{"choices":[{"delta":{},"index":0,"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}',
  '[DONE]',
]

/** Local provider stand-in: replays scripted behaviors per request. */
export async function mockServer(script: {
  status?: number
  /** SSE frames: a string is sent as `data:` alone; a pair also names the frame's `event:`. */
  events?: (string | { event: string; data: string })[]
  /**
   * Raw SSE frames written verbatim (each line already carries its blank
   * line). Anthropic's parser dispatches on the `event:` field, which the
   * `events` shorthand does not emit.
   */
  rawEvents?: string[]
  body?: string
  delayMs?: number
  /** Keep the SSE response open after its scripted events until the client disconnects. */
  holdOpen?: boolean
  /** Delay before the response head; the accepted request stays silent until then. */
  headersDelayMs?: number
  /** Delay before the first SSE frame, after the response head was written. */
  firstEventDelayMs?: number
  /** Interval between SSE comment frames that carry no event data. */
  keepAliveMs?: number
  /** Comment frame written at each keepalive interval; `: keepalive` when omitted. */
  keepAlive?: string
  /**
   * Raw byte fragments written one per `delayMs` before the event script. The
   * sequence need not form a complete SSE frame: it proves liveness from
   * transport bytes the SDK cannot yet dispatch.
   */
  fragments?: string[]
  headers?: Record<string, string>
}[]): Promise<MockServer> {
  const paths: string[] = []
  const requests: unknown[] = []
  const headers: IncomingMessage['headers'][] = []
  let closedResponses = 0
  const requestReceived = Promise.withResolvers<undefined>()
  const responseClosed = Promise.withResolvers<undefined>()
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    response.on('close', () => {
      closedResponses += 1
      responseClosed.resolve(undefined)
    })
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      // Codex SSE requests use zstd compression when the host supports it.
      const bytes = Buffer.concat(chunks)
      const body = (request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(bytes) : bytes).toString('utf8')
      paths.push(request.url ?? '')
      requests.push(body.length === 0 ? undefined : JSON.parse(body))
      headers.push(request.headers)
      requestReceived.resolve(undefined)
      const behavior = script.shift() ?? { status: 500, body: 'script exhausted' }
      const start = (): void => {
        // A caller that timed out before the delayed head arrived is gone; no
        // script bytes were promised to it.
        if (response.destroyed) return
        const status = behavior.status
        if (status !== undefined && status !== 200) {
          // A delayed rejection keeps two concurrent callers in flight together.
          const reject = (): void => {
            response.writeHead(status, { 'content-type': 'application/json', ...behavior.headers })
            response.end(behavior.body ?? '{}')
          }
          if (behavior.delayMs === undefined) reject()
          else setTimeout(reject, behavior.delayMs)
          return
        }
        if (behavior.body !== undefined) {
          response.writeHead(200, { 'content-type': 'application/json', ...behavior.headers })
          response.end(behavior.body)
          return
        }
        response.writeHead(200, { 'content-type': 'text/event-stream', ...behavior.headers })
        if (behavior.rawEvents !== undefined) {
          for (const raw of behavior.rawEvents) response.write(raw)
          response.end()
          return
        }
        // A keepalive is a complete SSE comment frame: transport bytes that
        // carry no event data, matching gateways that ping an otherwise idle
        // stream.
        let keepAlive: ReturnType<typeof setInterval> | undefined
        const stopKeepAlive = (): void => {
          if (keepAlive === undefined) return
          clearInterval(keepAlive)
          keepAlive = undefined
        }
        if (behavior.keepAliveMs !== undefined) {
          keepAlive = setInterval(() => {
            if (!response.destroyed) response.write(`${behavior.keepAlive ?? ': keepalive'}\n\n`)
          }, behavior.keepAliveMs)
          response.on('close', stopKeepAlive)
        }
        const writeEvents = (): void => {
          let index = 0
          const writeNext = (): void => {
            if (response.destroyed) { stopKeepAlive(); return }
            const event = behavior.events?.[index++]
            if (event === undefined) {
              if (!behavior.holdOpen) { stopKeepAlive(); response.end() }
              return
            }
            response.write(typeof event === 'string' ? `data: ${event}\n\n` : `event: ${event.event}\ndata: ${event.data}\n\n`)
            if (behavior.delayMs === undefined) writeNext()
            else setTimeout(writeNext, behavior.delayMs)
          }
          if (behavior.firstEventDelayMs === undefined) writeNext()
          else setTimeout(writeNext, behavior.firstEventDelayMs)
        }
        if (behavior.fragments !== undefined) {
          let fragmentIndex = 0
          const writeFragment = (): void => {
            if (response.destroyed) return
            const fragment = behavior.fragments?.[fragmentIndex++]
            if (fragment === undefined) { writeEvents(); return }
            response.write(fragment)
            setTimeout(writeFragment, behavior.delayMs ?? 0)
          }
          writeFragment()
          return
        }
        writeEvents()
      }
      if (behavior.headersDelayMs === undefined) start()
      else setTimeout(start, behavior.headersDelayMs)
    })
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return {
    url: `http://127.0.0.1:${address.port}`,
    paths,
    requests,
    headers,
    requestReceived: requestReceived.promise,
    responseClosed: responseClosed.promise,
    get closedResponses() { return closedResponses },
  }
}
