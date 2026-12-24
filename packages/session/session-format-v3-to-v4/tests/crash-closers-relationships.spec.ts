import { describe, expect, it } from 'vitest'
import { Session, SessionId, SessionLogOffset, SessionSeq, buildForkSeed, interruptedTurnClosers, type SessionEvent } from '@deepseek-ai/dsh-session'
import { v4Catalog as sessionFormatCatalog, currentSessionHeader } from './catalog.ts'
import type { SessionFormatEvent } from '@deepseek-ai/dsh-session-format'

type Row = { type: string; data: Record<string, unknown>; surfaceOp?: unknown; sourceEventSeqs?: number[]; ignorable?: true }
const row = (type: string, data: Record<string, unknown>): Row => ({ type, data })
const user = (id: string) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: id }] })
const input = (id: string): Row => ({ ...row('user/message', user(id)), surfaceOp: 'append' })
const step = { turn: 1, step: 1 }

function reopen(rows: readonly Row[], inherited = 0, seeded = false) {
  const restore = sessionFormatCatalog.createRestore({
    type: 'session', version: 4, id: 'crash-closers-relations', createdAt: 1, delegationDepth: 0,
    isSeeded: seeded, ...(seeded ? { parentSession: 'parent' } : {}),
  }, { recovery: 'strict', validation: 'current' })
  for (const [seq, candidate] of rows.entries()) {
    const event = { ...candidate, seq, time: seq + 1 } as unknown as SessionFormatEvent
    restore.decodeRow(JSON.parse(JSON.stringify(sessionFormatCatalog.encodeCurrentEvent(event))))
  }
  const artifact = restore.finish()
  expect(artifact.inheritedEventCount).toBe(inherited)
  const session = Session.fromRestore(SessionId(artifact.header.id), artifact.events as SessionEvent[], currentSessionHeader(artifact.header), SessionLogOffset(inherited), 'detached')
  return { artifact, messages: session.deriveMessages() }
}

function eventsOf(rows: readonly Row[]): SessionEvent[] {
  return rows.map((candidate, seq) => ({ ...candidate, seq: SessionSeq(seq), time: seq + 1 }) as unknown as SessionEvent)
}

function rowsOf(events: readonly SessionEvent[]): Row[] {
  return events.map(event => ({
    type: event.type,
    data: event.data as unknown as Record<string, unknown>,
    ...(event.surfaceOp === undefined ? {} : { surfaceOp: event.surfaceOp }),
    ...(event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: [...event.sourceEventSeqs] }),
  }))
}

const openCompactionRows: Row[] = [
  row('turn/start', { turn: 1 }),
  row('step/start', step),
  input('one'),
  row('compaction/start', { compactionId: 'c', sourceCommandId: 'cmd', turn: 1 }),
]

describe('crash closers through the real loader', () => {
  it('closes an open compaction before the interrupted turn/end', () => {
    const events = eventsOf(openCompactionRows)
    const closers = interruptedTurnClosers(events)
    expect(closers.map(event => event.type)).toEqual(['step/end', 'compaction/end', 'turn/end'])
    expect(closers[1]?.data).toMatchObject({
      compactionId: 'c', sourceCommandId: 'cmd', turn: 1, error: expect.any(String),
    })
    expect(() => reopen([...openCompactionRows, ...rowsOf(closers)])).not.toThrow()
  })

  it('accepts a turn boundary crossing a compaction orphaned by a later end-seed', () => {
    const rows: Row[] = [
      row('turn/start', { turn: 1 }),
      input('one'),
      row('compaction/start', { compactionId: 'c', turn: 1 }),
      row('turn/end', { turn: 1, reason: { kind: 'completed' } }),
      row('session/end-seed', { inherited: true }),
    ]
    expect(() => reopen(rows, 4, true)).not.toThrow()
  })

  it('closes a between-turn compaction so the next turn starts and the log reopens', () => {
    const rows: Row[] = [
      row('turn/start', { turn: 1 }),
      row('step/start', step),
      input('one'),
      row('step/end', step),
      row('turn/end', { turn: 1, reason: { kind: 'completed' } }),
      row('compaction/start', { compactionId: 'c', sourceCommandId: 'cmd', turn: null }),
    ]
    const events = eventsOf(rows)
    const closers = interruptedTurnClosers(events)
    expect(closers.map(event => event.type)).toEqual(['compaction/end'])
    expect(closers[0]?.data).toMatchObject({
      compactionId: 'c', sourceCommandId: 'cmd', turn: null, error: expect.any(String),
    })
    const nextTurn: Row[] = [
      row('turn/start', { turn: 2 }),
      row('step/start', { turn: 2, step: 1 }),
      input('two'),
      row('step/end', { turn: 2, step: 1 }),
      row('turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ]
    expect(() => reopen([...rows, ...rowsOf(closers), ...nextTurn])).not.toThrow()
  })

  it('keeps a forked seed valid when the source cut inside an open compaction', () => {
    const events = eventsOf(openCompactionRows)
    const seed = buildForkSeed(events, SessionSeq(events.length - 1))
    expect(seed.map(event => event.type)).toEqual([
      'turn/start', 'step/start', 'user/message', 'compaction/start',
      'session/end-seed', 'step/end', 'turn/end',
    ])
    expect(() => reopen(rowsOf(seed), events.length, true)).not.toThrow()
  })
})
