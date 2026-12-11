/**
 * Unit coverage for the context-bench corpus loader and cache simulator.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import {
  buildCorpus,
  loadCorpusManifest,
  readSessionLogSync,
} from '../tools/context-bench/src/corpus.ts'
import {
  attributeBreak,
  attributionFacts,
  commonPrefixTokens,
  simulateCache,
} from '../tools/context-bench/src/cache.ts'
import type { ReplayRequest } from '../tools/context-bench/src/types.ts'
import { replayRequests } from '../tools/context-bench/src/replay.ts'
import { replayDigest } from '../tools/context-bench/src/digest-replay.ts'
import { SessionId } from '@deepseek-ai/dsh-session'

function sessionFile(id: string, events: object[]): string {
  return [
    JSON.stringify({ type: 'session', version: 5, id, createdAt: 1, isSeeded: false, delegationDepth: 0 }),
    ...events.map(event => JSON.stringify(event)),
  ].join('\n') + '\n'
}

function partKind(key: string): 'system' | 'tools' | 'message' {
  if (key === 'system' || key === 'checkpoint') return 'system'
  if (key.startsWith('tools')) return 'tools'
  return 'message'
}

function request(index: number, keys: string[], tokens = keys.map(() => 10)): ReplayRequest {
  return {
    index,
    answeredAtSeq: index + 1,
    answeredAtEventIndex: index,
    tokens: tokens.reduce((total, value) => total + value, 0),
    sincePrevious: [],
    parts: keys.map((key, part) => ({ kind: partKind(key), key, tokens: tokens[part] ?? 0 })),
  }
}

describe('context bench corpus loader', () => {
  it('decodes a plain JSONL session and counts turns, settlements and tool errors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-bench-log-'))
    try {
      const path = join(dir, 'session.v5.jsonl')
      writeFileSync(path, sessionFile('s-1', [
        { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 1, time: 2, surfaceOp: 'append', data: createUserMessage({ content: [{ type: 'text', text: 'child done' }], source: { kind: 'subagent-settled', form: 'notice', summary: 'child done', senderSessionId: SessionId('child') } }) },
        { type: 'turn/end', seq: 2, time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
        { type: 'tool/result', seq: 3, time: 4, surfaceOp: 'append', data: { turn: 1, step: 1, message: createToolResultMessage({ callId: ToolCallId('call-1'), content: [{ type: 'text', text: 'boom' }], isError: true }), error: 'boom' } },
        { type: 'compaction/start', seq: 4, time: 5, data: { compactionId: 'c', turn: null } },
      ]))
      const log = readSessionLogSync(path)
      expect(log.header.id).toBe('s-1')
      expect(log.events).toHaveLength(5)
      expect(log.turns).toBe(1)
      expect(log.subagentSettlements).toBe(1)
      expect(log.toolErrors).toBe(1)
      expect(log.compactionEvents).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('selects the longest session, copies it read-only and writes a manifest', () => {
    const root = mkdtempSync(join(tmpdir(), 'ctx-bench-sessions-'))
    const corpus = mkdtempSync(join(tmpdir(), 'ctx-bench-corpus-'))
    try {
      const small = join(root, 'small')
      const large = join(root, 'large')
      mkdirSync(small)
      mkdirSync(large)
      writeFileSync(join(small, 'session.v5.jsonl'), sessionFile('small', [
        { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      ]))
      writeFileSync(join(large, 'session.v5.jsonl'), sessionFile('large', [
        { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
        { type: 'turn/start', seq: 1, time: 2, data: { turn: 2 } },
        { type: 'turn/start', seq: 2, time: 3, data: { turn: 3 } },
      ]))
      const manifest = buildCorpus({
        sessionsRoot: root,
        corpusDir: corpus,
        longest: 1,
        subagents: 0,
        errors: 0,
      })
      expect(manifest.entries).toHaveLength(1)
      expect(manifest.entries[0]!.events).toBe(3)
      expect(manifest.entries[0]!.reason).toEqual(['longest'])
      expect(loadCorpusManifest(corpus).entries[0]!.file).toBe(manifest.entries[0]!.file)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(corpus, { recursive: true, force: true })
    }
  })
})

describe('context bench cache simulator', () => {
  it('prices the longest common prefix in tokens', () => {
    expect(commonPrefixTokens(
      request(0, ['a', 'b']).parts,
      request(1, ['a', 'b', 'c']).parts,
    )).toEqual({ tokens: 20, divergedAt: undefined })
    expect(commonPrefixTokens(
      request(0, ['a', 'b']).parts,
      request(1, ['a', 'x', 'c']).parts,
    )).toEqual({ tokens: 10, divergedAt: 1 })
  })

  it('reports share and attributes compaction, tool-schema and other breaks', () => {
    const requests = [
      request(0, ['system', 'tools', 'm1']),
      request(1, ['system', 'tools', 'm1', 'm2']),
      request(2, ['system', 'tools', 'm1', 'm2', 'm3']),
      request(3, ['checkpoint', 'tools', 'm3']),
    ]
    requests[3]!.sincePrevious = [{ type: 'compaction/summary' }]
    const cache = simulateCache(requests)
    expect(cache.pairedRequests).toBe(3)
    expect(cache.share).toBeCloseTo((30 + 40 + 0) / (40 + 50 + 30), 5)
    expect(cache.breaks.compaction).toBe(1)
    expect(cache.breakDetails[0]!.cause).toBe('compaction')
  })

  it('attributes a tool schema change when no compaction is between requests', () => {
    const previous = request(0, ['system', 'tools-a', 'm1'])
    const current = request(1, ['system', 'tools-b', 'm1'])
    const facts = attributionFacts(previous, current, [{ type: 'tool/result' }])
    expect(attributeBreak(facts)).toBe('tool schema change')
  })
})

describe('context bench v2 replay', () => {
  function evt(type: string, seq: number, data: unknown, surfaceOp?: unknown): object {
    return {
      type,
      seq,
      time: seq,
      ...surfaceOp === undefined ? {} : { surfaceOp },
      data,
    }
  }

  function checkpoint(seq: number, start: number, end: number, text: string): object {
    return evt('user/message', seq, createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'enpoi-keeper' },
    }), { op: 'replace', startSeq: start, endSeq: end })
  }

  /**
   * A finished turn that is later compacted (Keeper checkpoint) and digested,
   * then a second checkpoint rewrites the K node. The old simulator spliced the
   * whole turn — including the live K node — and the next replace crashed.
   */
  it('keeps a live keeper node so a later checkpoint replace resolves after a digest', () => {
    const big = 'x'.repeat(4_000)
    const events: object[] = [
      evt('turn/start', 1, { turn: 1 }),
      evt('user/message', 2, createUserMessage({ content: [{ type: 'text', text: 'start' }], source: { kind: 'user' } }), 'append'),
    ]
    let seq = 3
    for (let index = 0; index < 12; index += 1) {
      events.push(evt('tool/result', seq, {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: ToolCallId(`call-${String(index)}`),
          content: [{ type: 'text', text: `${String(index)}:${big}` }],
          isError: false,
        }),
      }, 'append'))
      seq += 1
    }
    events.push(checkpoint(seq, 2, 2, 'first checkpoint'))
    const keeperSeq = seq
    seq += 1
    events.push(evt('turn/end', seq, { turn: 1, reason: { kind: 'completed' } }))
    seq += 1
    events.push(evt('turn/start', seq, { turn: 2 }))
    seq += 1
    events.push(evt('user/message', seq, createUserMessage({ content: [{ type: 'text', text: 'next' }], source: { kind: 'user' } }), 'append'))
    seq += 1
    events.push(evt('assistant/message', seq, {
      turn: 2,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: { provider: 'p', model: 'm' } }),
    }, 'append'))
    seq += 1
    events.push(evt('turn/end', seq, { turn: 2, reason: { kind: 'completed' } }))
    seq += 1
    events.push(evt('turn/start', seq, { turn: 3 }))
    seq += 1
    events.push(checkpoint(seq, keeperSeq, keeperSeq, 'second checkpoint'))
    seq += 1
    events.push(evt('assistant/message', seq, {
      turn: 3,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'after' }], source: { provider: 'p', model: 'm' } }),
    }, 'append'))
    seq += 1
    events.push(evt('turn/end', seq, { turn: 3, reason: { kind: 'completed' } }))

    const replay = replayDigest(events as never, { window: 32_768 })
    expect(replay.requests).toHaveLength(2)
    expect(replay.digestedTurns).toBeGreaterThan(0)
    const last = replay.requests.at(-1)!
    const rendered = last.parts.map(part => part.key).join('\n')
    expect(rendered).toContain('second checkpoint')
    expect(rendered).not.toContain('first checkpoint')
  })

  it('legacy replay applies revert/branch restoration', () => {
    const a = createUserMessage({ content: [{ type: 'text', text: 'a' }], source: { kind: 'user' } })
    const b = createUserMessage({ content: [{ type: 'text', text: 'b' }], source: { kind: 'user' } })
    const events: object[] = [
      evt('user/message', 1, a, 'append'),
      evt('user/message', 2, b, { op: 'replace', startSeq: 1, endSeq: 1 }),
      evt('revert/branch', 3, { startSeq: 2, endSeq: 2, shadowedSeqs: [2], restoredSeqs: [1] }),
      evt('assistant/message', 4, {
        turn: 1,
        step: 1,
        message: createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: { provider: 'p', model: 'm' } }),
      }, 'append'),
    ]
    const requests = replayRequests(events as never)
    const keys = requests[0]!.parts.map(part => part.key).join('\n')
    expect(keys).toContain(JSON.stringify(a.content))
    expect(keys).not.toContain(JSON.stringify(b.content))
  })
})
