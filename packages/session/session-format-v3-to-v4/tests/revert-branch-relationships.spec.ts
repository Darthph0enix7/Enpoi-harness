import { describe, expect, it } from 'vitest'
import { INITIAL_SESSION_RELATIONSHIP_STATE, Session, SessionId, SessionLogOffset, advanceRelationshipState, type SessionEvent } from '@deepseek-ai/dsh-session'
import { SurfaceManager } from '@deepseek-ai/dsh-session/surface'
import { v4Catalog as sessionFormatCatalog, currentSessionHeader } from './catalog.ts'
import type { SessionFormatEvent } from '@deepseek-ai/dsh-session-format'

type Row = { type: string; data: Record<string, unknown>; surfaceOp?: unknown; sourceEventSeqs?: number[]; ignorable?: true }
const row = (type: string, data: Record<string, unknown>): Row => ({ type, data })
const user = (id: string) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: id }] })
const input = (id: string): Row => ({ ...row('user/message', user(id)), surfaceOp: 'append' })
const step = { turn: 1, step: 1 }

/** Exercise physical JSON, catalog relationship admission, Session adoption, and derivation together. */
function reopen(rows: readonly Row[]) {
  const restore = sessionFormatCatalog.createRestore({ type: 'session', version: 4, id: 'revert-branch-relations', createdAt: 1, delegationDepth: 0, isSeeded: false }, { recovery: 'strict', validation: 'current' })
  for (const [seq, candidate] of rows.entries()) {
    const event = { ...candidate, seq, time: seq + 1 } as unknown as SessionFormatEvent
    restore.decodeRow(JSON.parse(JSON.stringify(sessionFormatCatalog.encodeCurrentEvent(event))))
  }
  const artifact = restore.finish()
  const session = Session.fromRestore(SessionId(artifact.header.id), artifact.events as SessionEvent[], currentSessionHeader(artifact.header), SessionLogOffset(0), 'detached')
  return { artifact, messages: session.deriveMessages() }
}

/** Replay the same rows through the live surface fold and the write-time guard. */
function replayGuard(rows: readonly Row[]): void {
  const log: SessionEvent[] = []
  const surface = new SurfaceManager(log)
  let state = INITIAL_SESSION_RELATIONSHIP_STATE
  for (const [seq, candidate] of rows.entries()) {
    const event = { ...candidate, seq, time: seq + 1 } as unknown as SessionEvent
    state = advanceRelationshipState(state, event, surface.nodes)
    surface.validateNext(event, false)
    log.push(event)
  }
}

describe('revert/branch surface tracking in the loader', () => {
  it('accepts a compaction span over the surface restored by revert/branch', () => {
    const rows: Row[] = [
      row('turn/start', { turn: 1 }),
      row('step/start', step),
      input('one'),
      input('two'),
      {
        ...row('user/message', user('replacement')),
        surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 },
        sourceEventSeqs: [2, 3],
      },
      {
        ...row('revert/branch', {
          startSeq: 4,
          endSeq: 4,
          shadowedSeqs: [4],
          restoredSeqs: [2, 3],
        }),
      },
      row('compaction/start', { compactionId: 'c', turn: 1 }),
      row('compaction/summary', {
        compactionId: 'c',
        summary: [{ type: 'text', text: 'summary' }],
        shadowedRange: { start: 2, end: 3 },
        shadowedSeqs: [2, 3],
        shadowedTokenCount: 2,
        provider: 'mock',
        model: 'mock',
      }),
      row('compaction/end', { compactionId: 'c', turn: 1 }),
      row('step/end', step),
      row('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]
    expect(() => reopen(rows)).not.toThrow()
    expect(() => replayGuard(rows)).not.toThrow()
  })
})
