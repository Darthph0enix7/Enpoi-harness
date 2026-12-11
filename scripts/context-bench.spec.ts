/**
 * Unit coverage for the context-bench corpus loader and cache simulator.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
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
