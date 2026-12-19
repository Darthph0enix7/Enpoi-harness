/**
 * Peer session completion events → hub stream (PROVISIONAL, doc 120 C1).
 *
 * The peer bridge announces a peer-created Session's completion, wait, or
 * failure on the cordis event bus (`peer/session-changed`). This module maps
 * that payload to the bounded `session.changed` stream event and gates it
 * behind `protocolExtensions.sessionChanged` (default off: a strict hub
 * decoder rejects unknown event types).
 *
 * @module dsh-enpoi-jarvis/peer-events
 */
import type { PluginEventInput, SessionChangedEvent } from './protocol/types.ts'

/** Minimal event sink (WorkerCore.emit structurally). */
export interface PeerSessionEventSink {
  emit(event: PluginEventInput<SessionChangedEvent>): unknown
}

/**
 * Project one `peer/session-changed` payload into the bounded stream event.
 * @param raw - untrusted bridge payload.
 * @returns the event input (without seq), or undefined when the payload is malformed.
 */
export function peerSessionChangedEvent(raw: unknown): PluginEventInput<SessionChangedEvent> | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const change = raw as {
    readonly alias?: unknown; readonly sessionId?: unknown; readonly requestId?: unknown; readonly created?: unknown
    readonly status?: unknown; readonly settlement?: unknown; readonly answer?: unknown
    readonly error?: { readonly code?: unknown; readonly message?: unknown }; readonly at?: unknown
  }
  if (typeof change.alias !== 'string' || change.alias === '') return undefined
  if (typeof change.status !== 'string' || change.status === '') return undefined
  if (typeof change.settlement !== 'string' || change.settlement === '') return undefined
  const error = change.error !== null && typeof change.error === 'object' && typeof change.error.code === 'string'
    ? { code: change.error.code.slice(0, 64), message: String(change.error.message ?? '').slice(0, 1000) || 'peer session failed' }
    : undefined
  return {
    type: 'session.changed',
    alias: change.alias.slice(0, 128),
    ...(typeof change.sessionId === 'string' && change.sessionId !== '' ? { sessionId: change.sessionId.slice(0, 128) } : {}),
    ...(typeof change.requestId === 'string' && change.requestId !== '' ? { requestId: change.requestId.slice(0, 264) } : {}),
    ...(change.created === true ? { created: true } : {}),
    status: change.status.slice(0, 64),
    settlement: change.settlement.slice(0, 64),
    ...(typeof change.answer === 'string' && change.answer !== '' ? { answer: change.answer.slice(0, 4000) } : {}),
    ...(error === undefined ? {} : { error }),
    at: typeof change.at === 'string' && change.at !== '' ? change.at : new Date().toISOString(),
  }
}

/**
 * Forward one peer session change to the hub stream when the extension is on.
 * @param sink - plugin event sink (WorkerCore), when the plugin is live.
 * @param enabled - `protocolExtensions.sessionChanged` (default off).
 * @param raw - bridge payload.
 * @returns whether an event was emitted.
 */
export function forwardPeerSessionChanged(sink: PeerSessionEventSink | undefined, enabled: boolean, raw: unknown): boolean {
  if (enabled !== true || sink === undefined) return false
  const event = peerSessionChangedEvent(raw)
  if (event === undefined) return false
  sink.emit(event)
  return true
}
