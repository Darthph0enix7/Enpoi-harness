/**
 * Peer session completion events (doc 120 C1): bounded projection, strict
 * validation of the `session.changed` event, and the protocolExtensions flag
 * gate (default off for strict hubs).
 */
import { describe, expect, it } from 'vitest'
import { forwardPeerSessionChanged, peerSessionChangedEvent } from '../src/peer-events.ts'
import { validatePluginEvent } from '../src/protocol/validate.ts'
import type { PluginEventInput, SessionChangedEvent } from '../src/protocol/types.ts'

const RAW = {
  alias: 'self',
  sessionId: 'sess-1',
  requestId: 'req-1',
  status: 'waiting_for_user',
  settlement: 'waiting-approval',
  answer: 'which colour?',
  at: '2026-12-19T12:00:00.000Z',
}

describe('peer session.changed events', () => {
  it('projects a bridge payload into a bounded validated stream event', () => {
    const event = peerSessionChangedEvent(RAW)
    expect(event).toMatchObject({ type: 'session.changed', alias: 'self', sessionId: 'sess-1', status: 'waiting_for_user' })
    const validated = validatePluginEvent({ ...event, seq: 7 })
    expect(validated).toMatchObject({ type: 'session.changed', seq: 7, alias: 'self', status: 'waiting_for_user' })
  })

  it('truncates long text and keeps error details', () => {
    const event = peerSessionChangedEvent({ ...RAW, answer: 'x'.repeat(6000), error: { code: 'provider', message: 'm'.repeat(2000) } })
    expect(event?.answer?.length).toBe(4000)
    expect(event?.error?.message.length).toBe(1000)
    expect(event?.error?.code).toBe('provider')
  })

  it('ignores malformed payloads and rejects malformed wire events', () => {
    expect(peerSessionChangedEvent(null)).toBeUndefined()
    expect(peerSessionChangedEvent({ alias: 'self' })).toBeUndefined()
    expect(() => validatePluginEvent({ type: 'session.changed', seq: 1, alias: 'self', status: 'completed', settlement: 'completed', at: 'not-a-date' }))
      .toThrow()
    expect(() => validatePluginEvent({ type: 'session.changed', seq: -1, alias: 'self', status: 'completed', settlement: 'completed', at: RAW.at }))
      .toThrow()
  })

  it('forwards nothing when the extension flag is off, and emits once when on', () => {
    const emitted: PluginEventInput<SessionChangedEvent>[] = []
    const sink = { emit: (event: PluginEventInput<SessionChangedEvent>) => { emitted.push(event) } }
    expect(forwardPeerSessionChanged(sink, false, RAW)).toBe(false)
    expect(emitted).toHaveLength(0)
    expect(forwardPeerSessionChanged(undefined, true, RAW)).toBe(false)
    expect(forwardPeerSessionChanged(sink, true, RAW)).toBe(true)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({ type: 'session.changed', alias: 'self', status: 'waiting_for_user' })
    expect('seq' in emitted[0]!).toBe(false)
  })
})
