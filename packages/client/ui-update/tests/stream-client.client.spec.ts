/** The Gateway mux consumer: open frame, item delivery, unavailability, reconnect. */
import { describe, expect, it, vi } from 'vitest'
import { openUpdateProgressStream, type UpdateSocket } from '../src/client/stream-client.ts'

function fakeSocket() {
  const listeners = new Map<string, Set<(event: { data?: unknown }) => void>>()
  const sent: string[] = []
  const socket: UpdateSocket & { emit: (event: string, data?: unknown) => void } = {
    readyState: 1,
    send: (data) => { sent.push(data) },
    close: () => {},
    addEventListener: (event, listener) => {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
    },
    removeEventListener: (event, listener) => { listeners.get(event)?.delete(listener) },
    emit: (event, data) => { for (const listener of [...listeners.get(event) ?? []]) listener({ data }) },
  }
  return { socket, sent }
}

const frame = {
  kind: 'snapshot',
  at: '2026-10-13T12:00:00Z',
  status: { state: 'available', current: { version: '1', commit: 'a', channel: 'stable' } },
  run: null,
  progress: { runId: null, stage: 'check', stageIndex: 0, stageCount: 7, step: 0, steps: 9, percent: 0, log: [], active: false },
}

describe('openUpdateProgressStream', () => {
  it('opens updateCheck/follow over the mux and delivers items', () => {
    const { socket, sent } = fakeSocket()
    const onFrame = vi.fn()
    const onAvailable = vi.fn()
    const onUnavailable = vi.fn()
    const stream = openUpdateProgressStream({
      openSocket: () => socket,
      onFrame, onAvailable, onUnavailable,
      setTimer: () => 0 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })
    socket.emit('open')
    expect(JSON.parse(sent[0]!)).toMatchObject({
      type: 'open', endpoint: 'updateCheck/follow', payload: { args: {} },
    })
    const open = JSON.parse(sent[0]!) as { streamId: string }
    socket.emit('message', JSON.stringify({ type: 'item', streamId: open.streamId, value: frame }))
    expect(onAvailable).toHaveBeenCalledOnce()
    expect(onFrame).toHaveBeenCalledWith(frame)
    stream.close()
  })

  it('reports unavailable and retries after a socket failure or stream end', () => {
    const { socket } = fakeSocket()
    const intervals: (() => void)[] = []
    const onUnavailable = vi.fn()
    const stream = openUpdateProgressStream({
      openSocket: () => socket,
      onFrame: () => {}, onAvailable: () => {}, onUnavailable,
      retryMs: 10,
      setTimer: (handler) => { intervals.push(handler); return 0 as unknown as ReturnType<typeof setTimeout> },
      clearTimer: () => {},
    })
    socket.emit('error')
    expect(onUnavailable).toHaveBeenCalledOnce()
    expect(intervals).toHaveLength(1)
    stream.close()
  })

  it('falls back when the socket opener throws', () => {
    const onUnavailable = vi.fn()
    const stream = openUpdateProgressStream({
      openSocket: () => { throw new Error('no socket') },
      onFrame: () => {}, onAvailable: () => {}, onUnavailable,
      setTimer: () => 0 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })
    expect(onUnavailable).toHaveBeenCalledOnce()
    stream.close()
  })
})
