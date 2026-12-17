/**
 * Browser consumer for the host's `updateCheck/follow` progress stream over
 * the Gateway WebSocket mux (`/api/remote.mux`).
 *
 * The profile plugin family has no generated Client Remote, so this speaks
 * the small public mux framing directly: `open` → `item`/`error`/`end`.
 * Any transport failure marks the stream unavailable (the controller then
 * falls back to 1 s polling) and retries with a bounded delay; the first
 * delivered item marks it available again.
 *
 * @module @deepseek-ai/dsh-client-ui-update/client/stream-client
 */
import type { UpdateProgressFrameWire } from './rpc.ts'

/** Minimal WebSocket face the mux needs (browser WebSocket satisfies it). */
export interface UpdateSocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(event: string, listener: (event: { readonly data?: unknown }) => void, options?: { readonly once?: boolean }): void
  removeEventListener(event: string, listener: (event: { readonly data?: unknown }) => void): void
}

/** Socket opener (the Connection handle's `openWebSocket`). */
export type OpenUpdateSocket = (path: string) => UpdateSocket

/** Callbacks the controller supplies. */
export interface UpdateProgressStreamHandlers {
  /** One decoded progress frame. */
  onFrame: (frame: UpdateProgressFrameWire) => void
  /** The stream is unusable right now: polling fallback may start. */
  onUnavailable: () => void
  /** The stream delivered a frame: polling fallback may stop. */
  onAvailable: () => void
}

/** Options for {@link openUpdateProgressStream}. */
export interface UpdateProgressStreamOptions extends UpdateProgressStreamHandlers {
  readonly openSocket: OpenUpdateSocket
  /** Retry delay after loss (default 5 s). */
  readonly retryMs?: number
  /** Timer seam (tests). */
  readonly setTimer?: (handler: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  readonly clearTimer?: (handle: ReturnType<typeof setTimeout>) => void
}

/** The Gateway's public stream mux path. */
export const REMOTE_STREAM_MUX_PATH = '/api/remote.mux'

/** The stream method endpoint. */
export const UPDATE_FOLLOW_ENDPOINT = 'updateCheck/follow'

/** Default reconnect delay after a stream loss. */
export const STREAM_RETRY_MS = 5_000

let sequence = 0

function nextStreamId(): string {
  sequence += 1
  return `update-progress-${String(sequence)}`
}

/** Active stream handle: `close` is idempotent. */
export interface UpdateProgressStream {
  close(): void
}

/**
 * Open the live progress stream and keep it reconnecting until closed.
 * @param options - socket opener, handlers, and timer seams.
 * @returns the stream handle.
 */
export function openUpdateProgressStream(options: UpdateProgressStreamOptions): UpdateProgressStream {
  const setTimer = options.setTimer ?? ((handler, delayMs) => setTimeout(handler, delayMs))
  const clearTimer = options.clearTimer ?? ((handle) => { clearTimeout(handle) })
  const retryMs = options.retryMs ?? STREAM_RETRY_MS
  let closed = false
  let socket: UpdateSocket | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let streamId = nextStreamId()

  const cleanupSocket = (): void => {
    if (socket !== undefined) {
      try { socket.close() } catch { /* already closed */ }
      socket = undefined
    }
  }

  const scheduleRetry = (): void => {
    if (closed || retry !== undefined) return
    options.onUnavailable()
    retry = setTimer(() => {
      retry = undefined
      if (!closed) connect()
    }, retryMs)
    ;(retry as { unref?: () => void }).unref?.()
  }

  const fail = (): void => {
    cleanupSocket()
    scheduleRetry()
  }

  const connect = (): void => {
    if (closed) return
    let next: UpdateSocket
    try {
      next = options.openSocket(REMOTE_STREAM_MUX_PATH)
    } catch {
      scheduleRetry()
      return
    }
    socket = next
    streamId = nextStreamId()
    let failed = false
    const onOpen = (): void => {
      if (closed || socket !== next) return
      try {
        next.send(JSON.stringify({
          type: 'open',
          streamId,
          endpoint: UPDATE_FOLLOW_ENDPOINT,
          payload: { args: {} },
        }))
      } catch {
        if (!failed) { failed = true; fail() }
      }
    }
    const onMessage = (event: { readonly data?: unknown }): void => {
      if (closed || socket !== next || typeof event.data !== 'string') return
      let message: unknown
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      if (typeof message !== 'object' || message === null) return
      const frame = message as { type?: unknown; streamId?: unknown; value?: unknown }
      if (frame.type === 'heartbeat') return
      if (frame.streamId !== streamId) return
      if (frame.type === 'item') {
        options.onAvailable()
        const value = frame.value as UpdateProgressFrameWire | undefined
        if (value !== undefined && value !== null && value.kind === 'snapshot') options.onFrame(value)
        return
      }
      if (frame.type === 'error' || frame.type === 'end') {
        if (failed) return
        failed = true
        cleanupSocket()
        scheduleRetry()
      }
    }
    const onClose = (): void => {
      if (failed || closed || socket !== next) return
      failed = true
      fail()
    }
    next.addEventListener('open', onOpen)
    next.addEventListener('message', onMessage)
    next.addEventListener('close', onClose)
    next.addEventListener('error', onClose)
  }

  connect()
  return {
    close(): void {
      if (closed) return
      closed = true
      if (retry !== undefined) {
        clearTimer(retry)
        retry = undefined
      }
      cleanupSocket()
    },
  }
}
