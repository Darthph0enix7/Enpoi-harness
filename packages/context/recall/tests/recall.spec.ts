/** Recall index, vector namespace, ranking, FTS, expand and hint tests. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { LedgerEntry } from '@deepseek-ai/dsh-context-store'
import { openContextStore, type ContextStore } from '@deepseek-ai/dsh-context-store'
import type { Int8Vector } from '@deepseek-ai/dsh-embedder'
import { chunkText, chunkUserMessage, approxTokens } from '../src/chunk.ts'
import { redactSecrets, containsSecret } from '../src/redact.ts'
import { chunkForTrace, chunksForCompartment, chunksForKeeper, chunksForLedger, chunksForUserMessage } from '../src/documents.ts'
import { fingerprintHash, type IndexFingerprint } from '../src/manifest.ts'
import { RecallIndex, type EmbedderLike } from '../src/indexer.ts'
import { fuseCandidates, groupHits, renderSearch, searchRecall } from '../src/retrieval.ts'
import { expandContext } from '../src/expand.ts'
import { cleanGist, selectHints, stripMarkdown, preEditHint } from '../src/hints.ts'
import { GitStateCache } from '../src/git-state.ts'
import { queueSize } from '../src/queue-store.ts'
import { collectActiveModelDirs } from '../src/gc.ts'
import { scheduleStorePrune } from '../src/index.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await (cleanups.pop() as () => Promise<void>)()
})

async function makeStore(): Promise<{ store: ContextStore; projectId: string }> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-recall-'))
  const projectId = 'w47k-test'
  const store = await openContextStore({ dshHome: home, projectId })
  cleanups.push(async () => { await store.close(); await rm(home, { recursive: true, force: true }) })
  return { store, projectId }
}

function vectorFor(text: string, dims = 16): Int8Vector {
  const values = new Int8Array(dims)
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  for (let index = 0; index < dims; index += 1) {
    values[index] = ((hash >>> (index % 24)) % 31) - 15
  }
  return { values, scale: 1 / 127 }
}

function fakeEmbedder(options: { failAfter?: number; dims?: number } = {}): EmbedderLike & { calls: number; indexing: boolean[] } {
  const state = { calls: 0 }
  const indexing: boolean[] = []
  const embed = async (texts: readonly string[]): Promise<Int8Vector[]> => {
    state.calls += 1
    if (options.failAfter !== undefined && state.calls > options.failAfter) throw new Error('simulated kill')
    return texts.map(text => vectorFor(text, options.dims ?? 16))
  }
  return {
    get calls() { return state.calls },
    indexing,
    setIndexing: (active: boolean) => { indexing.push(active) },
    embed,
    embedOptional: async (texts: readonly string[]) => {
      try {
        return await embed(texts)
      } catch {
        return undefined
      }
    },
  }
}

function userEvent(seq: number, text: string): SessionEvent<'user/message'> {
  return {
    type: 'user/message',
    seq,
    time: Date.UTC(2026, 11, 1) + seq * 1000,
    data: {
      id: `m-${seq}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    },
  } as unknown as SessionEvent<'user/message'>
}

function ledger(id: string, kind: LedgerEntry['kind'], subject: string, createdAt: string, status: LedgerEntry['status'] = 'active', supersedes: string[] = [], supersededBy?: string): LedgerEntry {
  return {
    id,
    kind,
    projectId: 'w47k-test',
    sessionId: 'session-a',
    createdAt,
    seqs: [Number(id.replace(/\D/gu, '')) || 1],
    source: 'recorder',
    actor: 'agent',
    status,
    supersedes,
    subject,
    data: { what: subject },
    ...(supersededBy === undefined ? {} : { supersededBy }),
  } as LedgerEntry
}

function fingerprint(quant: string): IndexFingerprint {
  return {
    modelId: 'minilm-l6-v2',
    component: 'text',
    revision: 'rev-1',
    artifact: 'onnx/model_quantized.onnx',
    sha256: 'a'.repeat(64),
    quant,
    dims: 16,
    mrl: false,
    pooling: 'mean',
    normalize: true,
    promptTemplate: { query: '', doc: '' },
    maxTokens: 512,
    chunker: 'v1',
  }
}

describe('chunking and redaction', () => {
  it('splits large pastes into ~512-token chunks and keeps small text whole', () => {
    const small = chunkUserMessage('a short prompt')
    expect(small).toEqual(['a short prompt'])
    const large = 'word '.repeat(4000)
    const chunks = chunkUserMessage(large, 2000, 512)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(approxTokens(chunk)).toBeLessThanOrEqual(512)
    expect(chunkText('')).toEqual([])
  })

  it('redacts credential-shaped tokens before indexing', () => {
    expect(containsSecret('token sk-abcdefghijklmnop')).toBe(true)
    expect(redactSecrets('key sk-abcdefghijklmnop and ghp_abcdefghijklmnop')).not.toMatch(/sk-abcdefghijklmnop|ghp_abcdefghijklmnop/u)
    expect(redactSecrets('plain text')).toBe('plain text')
  })

  it('redacts private key blocks including a cut-off END line', () => {
    const block = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----'
    expect(redactSecrets(`before ${block} after`)).toBe('before [redacted] after')
    const cut = '-----BEGIN OPENSSH PRIVATE KEY-----\nMIIEow\n-----END OPENSSH PRIV'
    expect(redactSecrets(cut)).toBe('[redacted]')
    expect(containsSecret(block)).toBe(true)
  })
})

describe('indexing and FTS fallback', () => {
  it('indexes a user message into both tokenizers and returns keyword mode without a vector', async () => {
    const { store, projectId } = await makeStore()
    const index = new RecallIndex(store, undefined)
    await index.addChunks(chunksForUserMessage(projectId, 'session-a', userEvent(1, 'packages/session/session.ts holds the session store')))
    const result = await searchRecall(store, 'session.ts', undefined, undefined, { now: new Date() })
    expect(result.fallback).toBe(true)
    expect(result.mode).toBe('keyword')
    expect(result.hits.length).toBeGreaterThan(0)
    expect(renderSearch(result)).toContain('keyword-only')
  })

  it('indexes compartments and keeper blocks into FTS without an embedder', async () => {
    const { store, projectId } = await makeStore()
    const index = new RecallIndex(store, undefined)
    await index.addChunks(chunksForCompartment(projectId, {
      id: 'keeper-10-24',
      projectId,
      sessionId: 'session-a',
      seqFrom: 10 as never,
      seqTo: 24 as never,
      createdAt: '2026-12-12T00:00:00.000Z',
      epoch: 1,
      tier: 'keeper',
      deterministic: false,
      title: 'Alpha notes',
      body: 'Decision: use the heron cache layout. Rollout flag FEATURE_HERON.',
    }))
    await index.addChunks(chunksForKeeper(projectId, {
      id: 'keeper-block-1',
      projectId,
      sessionId: 'session-a',
      version: 1,
      createdAt: '2026-12-12T00:00:01.000Z',
      body: '## Recent decisions\n- heron cache layout',
      source: 'keeper',
    }))
    const result = await searchRecall(store, 'heron', undefined, undefined, { now: new Date('2026-12-12T01:00:00.000Z') })
    expect(result.mode).toBe('keyword')
    expect(result.hits.some(hit => hit.source === 'compartment')).toBe(true)
    expect(result.hits.some(hit => hit.source === 'keeper')).toBe(true)
  })

  it('keeps a folded raw span searchable in ctx_search and expandable through its compartment pointer (W92)', async () => {
    const { store, projectId } = await makeStore()
    const index = new RecallIndex(store, undefined)
    const original = userEvent(6, 'we decided the heron cache layout for background workers')
    const compartment = {
      id: 'keeper-5-8', projectId, sessionId: 'session-a',
      seqFrom: 5, seqTo: 8, createdAt: '2026-12-12T00:00:00.000Z', epoch: 1,
      tier: 'keeper' as const, deterministic: false,
      title: 'Cache layout', body: 'folded span summary: heron cache layout chosen for workers',
    }
    await index.addChunks(chunksForUserMessage(projectId, 'session-a', original))
    await index.addChunks(chunksForCompartment(projectId, compartment))
    const result = await searchRecall(store, 'heron cache layout', undefined, undefined, { now: new Date('2026-12-12T01:00:00.000Z') })
    expect(result.hits.some(hit => hit.source === 'user-message' && hit.sourceId === 'seq:6')).toBe(true)
    expect(result.hits.some(hit => hit.source === 'compartment' && hit.sourceId === 'keeper-5-8')).toBe(true)
    expect(renderSearch(result)).toContain('keeper-5-8')
    const compartmentEvent = {
      seq: 9, type: 'context/compartment', time: 0,
      data: { compartment: { ...compartment, seqFrom: 5, seqTo: 8 } },
    } as unknown as SessionEvent
    const expanded = await expandContext(store.db, async () => [original, compartmentEvent], {
      sessionId: 'session-a', compartment: 'keeper-5-8', maxTokens: 400,
    })
    expect(expanded.text).toContain('heron cache layout')
    expect(expanded.seqFrom).toBe(5)
    expect(expanded.seqTo).toBe(8)
  })

  it('folds Turkish and German diacritics for natural-language queries', async () => {
    const { store, projectId } = await makeStore()
    const index = new RecallIndex(store, undefined)
    await index.addChunks(chunksForUserMessage(projectId, 'session-a', userEvent(1, 'İstanbul ölçüm Ärger bei der Straße')))
    expect((await searchRecall(store, 'istanbul olcum arger', undefined, undefined)).hits.length).toBeGreaterThan(0)
  })
})

describe('vector namespace, re-embed and atomic swap', () => {
  it('re-embeds into a new namespace, swaps atomically, deletes old vectors and resumes after a kill', async () => {
    const { store, projectId } = await makeStore()
    const first = fakeEmbedder()
    const index = new RecallIndex(store, first, { batchSize: 1 })
    await index.addChunks(chunksForUserMessage(projectId, 'session-a', userEvent(1, 'alpha beta gamma')))
    await index.addChunks(chunksForUserMessage(projectId, 'session-a', userEvent(2, 'delta epsilon zeta')))

    const fp1 = fingerprint('int8')
    const p1 = await index.reembed(fp1)
    expect(p1.complete).toBe(true)
    expect(index.activeNamespace()).toBe(fingerprintHash(fp1))
    expect(index.activeVectorCount()).toBe(2)

    // A kill mid-re-embed leaves a partial namespace; the next pass resumes.
    const killed = fakeEmbedder({ failAfter: 1 })
    const killIndex = new RecallIndex(store, killed, { batchSize: 1 })
    const fp2 = fingerprint('q4')
    await expect(killIndex.reembed(fp2)).rejects.toThrow('simulated kill')
    expect(killIndex.activeNamespace()).toBe(fingerprintHash(fp1))

    const resumed = new RecallIndex(store, fakeEmbedder(), { batchSize: 1 })
    const p2 = await resumed.reembed(fp2)
    expect(p2.complete).toBe(true)
    expect(resumed.activeNamespace()).toBe(fingerprintHash(fp2))
    // Old namespace vectors are gone; only the new namespace remains.
    const remaining = store.db.prepare('SELECT model_key FROM embedding_vectors WHERE project_id = ?').all(projectId) as Array<{ model_key: string }>
    expect(new Set(remaining.map(row => row.model_key))).toEqual(new Set([fingerprintHash(fp2)]))
  })
})

describe('bulk embedding indexing signal', () => {
  it('marks setIndexing(true) around reembed and clears it afterwards', async () => {
    const { store, projectId } = await makeStore()
    const embedder = fakeEmbedder()
    const index = new RecallIndex(store, embedder, { batchSize: 1 })
    await index.addChunks(chunksForUserMessage(projectId, 'session-a', userEvent(1, 'alpha beta gamma')))
    await index.addChunks(chunksForUserMessage(projectId, 'session-a', userEvent(2, 'delta epsilon zeta')))
    const progress = await index.reembed(fingerprint('int8'))
    expect(progress.complete).toBe(true)
    expect(embedder.indexing).toEqual([true, false])
  })
})

describe('ranking (G7 current over superseded)', () => {
  it('returns the current decision first and marks superseded ones, including own-session marker', async () => {
    const { store, projectId } = await makeStore()
    await store.insertLedgerEntry(ledger('L-1', 'decision', 'sync conflict resolution on peer ack', '2026-09-01T00:00:00.000Z', 'superseded', [], 'L-2'))
    await store.insertLedgerEntry(ledger('L-2', 'decision', 'sync conflict resolution three-way merge', '2026-11-20T00:00:00.000Z', 'active', ['L-1']))
    await store.insertLedgerEntry(ledger('L-3', 'decision', 'sync conflict resolution vector tie-break', '2026-10-10T00:00:00.000Z', 'superseded', [], 'L-2'))
    const index = new RecallIndex(store, undefined)
    for (const entry of [ledger('L-1', 'decision', 'sync conflict resolution on peer ack', '2026-09-01T00:00:00.000Z', 'superseded', [], 'L-2'), ledger('L-2', 'decision', 'sync conflict resolution three-way merge', '2026-11-20T00:00:00.000Z', 'active', ['L-1']), ledger('L-3', 'decision', 'sync conflict resolution vector tie-break', '2026-10-10T00:00:00.000Z', 'superseded', [], 'L-2')]) {
      await index.addChunks(chunksForLedger(projectId, entry))
    }
    const result = await searchRecall(store, 'sync conflict resolution', undefined, undefined, { now: new Date('2026-12-11T00:00:00.000Z'), callerSessionId: 'session-a' })
    expect(result.hits[0]?.sourceId).toBe('L-2')
    expect(result.hits[0]?.status).toBe('active')
    const text = renderSearch(result, 'session-a')
    expect(text).toContain('CURRENT')
    expect(text).toContain('superseded')
    expect(text).toContain('by you (this session)')
    expect(text).toContain('ledger L-2')
    expect(groupHits(result.hits).length).toBeGreaterThanOrEqual(1)
  })

  it('applies the superseded penalty and recency decay in the pure fusion step', () => {
    const list = [{ source: 'ledger' as const, sourceId: 'old', rank: 0 }, { source: 'ledger' as const, sourceId: 'new', rank: 1 }]
    const metas = new Map([
      ['ledger:old', { status: 'superseded' as const, sessionId: 's', createdAt: '2024-01-01T00:00:00.000Z' }],
      ['ledger:new', { status: 'active' as const, sessionId: 's', createdAt: '2026-12-01T00:00:00.000Z' }],
    ])
    const fused = fuseCandidates([list], [], metas, { now: new Date('2026-12-11T00:00:00.000Z'), recencyHalfLifeDays: 30 })
    expect(fused[0]?.sourceId).toBe('new')
  })
})

describe('ctx_expand', () => {
  it('returns bounded original events with a continue pointer', async () => {
    const { store } = await makeStore()
    const events = Array.from({ length: 10 }, (_, index) => userEvent(index + 1, `event number ${index + 1} `.repeat(20)))
    const result = await expandContext(store.db, async () => events, { sessionId: 'session-a', seqFrom: 1, seqTo: 10, maxTokens: 200 })
    expect(result.includedEvents).toBeGreaterThan(0)
    expect(result.includedEvents).toBeLessThan(10)
    expect(result.continueSeq).toBeGreaterThan(2)
    expect(result.text).toContain(`continue from seq ${result.continueSeq}`)
  })
  it('resolves a live ledger event when the store row is not materialized', async () => {
    const { store } = await makeStore()
    const ledgerEvent = {
      seq: 10,
      type: 'context/ledger',
      time: 0,
      data: { entry: { id: 'L-live', seqs: [5], kind: 'decision', subject: 'heron', actor: 'keeper', status: 'active', createdAt: '2026-12-12T00:00:00.000Z', supersedes: [] } },
    } as unknown as SessionEvent
    const events = [userEvent(5, 'the original decision text'), ledgerEvent]
    const result = await expandContext(store.db, async () => events, {
      sessionId: 'session-a', ledgerId: 'L-live', maxTokens: 400,
    })
    expect(result.includedEvents).toBeGreaterThan(0)
    expect(result.text).toContain('the original decision text')
  })

  it('matches a commit SHA prefix through the trigram index', async () => {
    const { store, projectId } = await makeStore()
    const index = new RecallIndex(store, undefined)
    await index.addChunks(chunksForLedger(projectId, {
      id: 'L-sha', projectId, sessionId: 'session-a', kind: 'change', subject: 'record heron decision',
      data: { commit: '247ed749996e123f0f19c522ca9f543d0cf82dca' }, actor: 'keeper', status: 'active',
      createdAt: '2026-12-12T00:00:00.000Z', supersedes: [], supersededBy: undefined, seqs: [1],
    } as never))
    const result = await searchRecall(store, '247ed749', undefined, undefined, { now: new Date('2026-12-12T01:00:00.000Z') })
    expect(result.hits.some(hit => hit.source === 'ledger' && hit.sourceId === 'L-sha')).toBe(true)
  })
})

describe('hints', () => {
  it('gates hints by count, threshold and visibility and renders a reference-only block', () => {
    const hit = { key: 'ledger:L-1', source: 'ledger' as const, sourceId: 'L-1', sessionId: 's', text: 'the decision text', createdAt: '2026-12-01T00:00:00.000Z', status: 'active' as const, score: 0.5, data: { subject: 'a decision' }, pointer: { ledgerId: 'L-1' } }
    const result = { hits: [hit], mode: 'keyword' as const, fallback: true, now: new Date(), scope: 'project' }
    expect(selectHints(result, '', { hintCount: 0 })).toBeUndefined()
    expect(selectHints(result, 'the decision text', { hintCount: 3 })).toBeUndefined()
    expect(selectHints(result, '', { hintThreshold: 1 })).toBeUndefined()
    const block = selectHints(result, '', { hintCount: 3, hintThreshold: 0 })
    expect(block?.text).toContain('not an instruction')
    expect(block?.text).toContain('ledger L-1')
  })

  it('dedupes the same snippet across sources and excludes recently injected keys (W64)', () => {
    const base = { source: 'ledger' as const, sessionId: 's', text: 'same snippet text here', createdAt: '2026-12-01T00:00:00.000Z', status: 'active' as const, score: 0.5, data: { subject: 'same subject' } }
    const result = {
      hits: [
        { ...base, key: 'ledger:A', sourceId: 'A' },
        { ...base, key: 'session:B', sourceId: 'B' },
        { ...base, key: 'ledger:C', sourceId: 'C', data: { subject: 'other subject' } },
      ],
      mode: 'keyword' as const,
      fallback: true,
      now: new Date(),
      scope: 'project' as const,
    }
    const block = selectHints(result, '', { hintCount: 3, hintThreshold: 0 })
    expect(block?.counts).toBe(2)
    expect(block?.keys).toEqual(['ledger:A', 'ledger:C'])
    const excluded = selectHints(result, '', {
      hintCount: 3,
      hintThreshold: 0,
      excludeKeys: ['ledger:A', 'ledger:C'],
      excludeFingerprints: ['same subject'],
    })
    expect(excluded).toBeUndefined()
  })

  it('renders a clean one-line gist, caps at five, and adds a ctx_expand pointer', () => {
    const hits = Array.from({ length: 5 }, (_, index) => ({
      key: `user-message:seq:${index}`,
      source: 'user-message' as const,
      sourceId: `seq:${index}`,
      sessionId: 'session-4c2ec141-40be-4e54-9eb3-876ce7b8d476',
      text: `- **B${index + 1} (blocking):** plugin accepts a submit, then \`status.get\` returns an error and the page stays blank ${'with trailing detail '.repeat(12)}`,
      createdAt: '2026-12-18T00:00:00.000Z',
      status: 'active' as const,
      score: 0.5 - index * 0.01,
      seqFrom: index + 10,
      seqTo: index + 10,
    }))
    const result = { hits, mode: 'keyword' as const, fallback: true, now: new Date(), scope: 'project' as const }
    const block = selectHints(result, '', { hintCount: 5, hintThreshold: 0 })
    expect(block?.counts).toBe(5)
    expect(block?.text).not.toContain('**')
    expect(block?.text).not.toContain('`')
    expect(block?.text).toContain('ctx_expand')
    expect(block?.text).toContain('seqFrom=10')
    // Gist cut on a word/sentence boundary, never mid-word with an ellipsis.
    for (const line of block?.text.split('\n').slice(1) ?? []) {
      expect(line.length).toBeLessThan(500)
      expect(line).toMatch(/…|\[$/)
    }
  })

  it('drops weak hits below the default threshold and skips an item the user literally repeated', () => {
    const weak = { key: 'ledger:W', source: 'ledger' as const, sourceId: 'W', sessionId: 's', text: 'weak noise', createdAt: '2026-12-01T00:00:00.000Z', status: 'active' as const, score: 0.01, data: { subject: 'weak noise' } }
    const result = { hits: [weak], mode: 'keyword' as const, fallback: true, now: new Date(), scope: 'project' as const }
    expect(selectHints(result, '', { hintCount: 2 })).toBeUndefined()
    const quoted = {
      key: 'report:seq:82561', source: 'report' as const, sourceId: 'seq:82561', sessionId: 's',
      text: 'bash\n{"command":"auth-finish \'http://127.0.0.1:53682/?state=abc&code=long-oauth-code-value\'"}',
      createdAt: '2026-12-18T00:00:00.000Z', status: 'active' as const, score: 0.5, seqFrom: 82561, seqTo: 82561,
    }
    const quotedResult = { hits: [quoted], mode: 'keyword' as const, fallback: true, now: new Date(), scope: 'project' as const }
    const query = 'http://127.0.0.1:53682/?state=abc&code=long-oauth-code-value'
    expect(selectHints(quotedResult, query, { hintCount: 2, hintThreshold: 0, query })).toBeUndefined()
  })

  it('cleanGist strips markdown and cuts at a sentence or word boundary', () => {
    expect(stripMarkdown('- **B1 (blocking):** plugin `status.get` returns error')).toBe('B1 (blocking): plugin status.get returns error')
    const long = `${'word '.repeat(60)}end.`
    const gist = cleanGist(long, 100)
    expect(gist.length).toBeLessThanOrEqual(102)
    expect(gist.endsWith('…') || gist.endsWith('.')).toBe(true)
    expect(gist).not.toMatch(/\sw…$/)
  })

  it('builds a deterministic pre-edit hint from a ledger entry naming the file', async () => {
    const { store } = await makeStore()
    const entry = ledger('L-9', 'change', 'three-way merge', '2026-12-08T00:00:00.000Z')
    await store.insertLedgerEntry({ ...entry, data: { files: ['packages/session/session.ts'], commit: 'b55fdfcd40' } })
    const hint = preEditHint(store.db, 'packages/session/session.ts')
    expect(hint).toContain('ledger: packages/session/session.ts')
    expect(hint).toContain('b55fdfcd')
    expect(preEditHint(store.db, 'unknown/file.ts')).toBeUndefined()
  })
})


describe('git state on change hits (D3 §7.3)', () => {
  it('reconciles through the cache per repository HEAD and reruns only on a new HEAD', async () => {
    let head = 'head-1'
    const calls: string[][] = []
    const cache = new GitStateCache({
      head: async () => head,
      reconcile: async (_repo, shas) => {
        calls.push([...shas])
        return shas.map(sha => ({ sha, state: sha === 'dead' ? 'unknown' as const : 'reachable' as const }))
      },
    })
    const first = await cache.states('/repo', ['aaa', 'dead'])
    expect(first.get('aaa')).toBe('reachable')
    expect(first.get('dead')).toBe('unknown')
    await cache.states('/repo', ['aaa'])
    expect(calls).toEqual([['aaa', 'dead']])
    head = 'head-2'
    await cache.states('/repo', ['aaa'])
    expect(calls).toHaveLength(2)
  })

  it('renders in HEAD / reverted / unknown on a change pointer', () => {
    const base = { key: 'ledger:L-1', source: 'ledger' as const, sourceId: 'L-1', sessionId: 's', text: 'merge', createdAt: '2026-12-08T00:00:00.000Z', status: 'active' as const, score: 1, data: { kind: 'change', commit: 'b55fdfcd40abc' }, pointer: { ledgerId: 'L-1' } }
    const states = ['reachable', 'reverted', 'unknown'] as const
    for (const state of states) {
      const text = renderSearch({ hits: [{ ...base, gitState: state }], mode: 'keyword', fallback: true, now: new Date('2026-12-11T00:00:00.000Z'), scope: 'project' })
      expect(text).toContain(state === 'reachable' ? '(in HEAD ✓)' : `(${state})`)
    }
  })
})

describe('topic grouping (cosine with Jaccard fallback)', () => {
  it('uses embedding cosine when vectors exist and falls back to Jaccard otherwise', () => {
    const a = { key: 'ledger:A', source: 'ledger' as const, sourceId: 'A', sessionId: 's', text: 'alpha beta', createdAt: '2026-12-01T00:00:00.000Z', status: 'active' as const, score: 1 }
    const b = { key: 'ledger:B', source: 'ledger' as const, sourceId: 'B', sessionId: 's', text: 'completely different words', createdAt: '2026-12-02T00:00:00.000Z', status: 'active' as const, score: 0.9 }
    // Without vectors the text is unrelated -> two groups.
    expect(groupHits([a, b])).toHaveLength(2)
    // With identical unit vectors the same hits are one cosine topic.
    const unit = { values: new Int8Array([127, 0, 0, 0]), scale: 1 / 127 }
    const vectors = new Map([['ledger:A', unit], ['ledger:B', unit]])
    const grouped = groupHits([a, b], { vectors, threshold: 0.9 })
    expect(grouped).toHaveLength(1)
    expect(grouped[0]?.hits.map(hit => hit.sourceId)).toEqual(['A', 'B'])
  })
})

describe('durable ingest queue', () => {
  it('persists queued chunks and resumes them at boot', async () => {
    const { store, projectId } = await makeStore()
    const index = new RecallIndex(store, fakeEmbedder(), { batchSize: 8 })
    const fp = fingerprint('int8')
    const hash = fingerprintHash(fp)
    const namespace = index.registerFingerprint(fp)
    await index.swap(namespace)
    await index.addChunks(chunksForUserMessage(projectId, 'session-a', userEvent(1, 'crash before flush')))
    // batchSize 8 > 1 chunk, so it stays queued and durable.
    expect(queueSize(store.db, projectId)).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 0))
    // A new indexer (fresh process) restores the same row; an explicit flush drains it.
    const resumed = new RecallIndex(store, fakeEmbedder(), { batchSize: 8 })
    await resumed.flush()
    expect(queueSize(store.db, projectId)).toBe(0)
    expect(resumed.activeVectorCount()).toBeGreaterThanOrEqual(1)
    expect(hash).toBe(namespace)
  })
})

describe('own tool-trace exclusion', () => {
  function callEvent(seq: number, name: string, text: string): SessionEvent<'tool/call'> {
    return {
      type: 'tool/call',
      seq,
      time: Date.UTC(2026, 11, 1) + seq * 1000,
      data: { callId: `c-${seq}`, name, arguments: JSON.stringify({ query: text }), turn: 1 },
    } as unknown as SessionEvent<'tool/call'>
  }

  it('drops the caller session trace rows but keeps its user messages and other sessions', async () => {
    const { store, projectId } = await makeStore()
    const index = new RecallIndex(store, undefined)
    await index.addChunks(chunksForUserMessage(projectId, 'child-session', userEvent(1, 'heron cache layout decision')))
    await index.addChunks(chunkForTrace(projectId, 'child-session', callEvent(2, 'ctx_search', 'heron cache layout')))
    await index.addChunks(chunkForTrace(projectId, 'other-session', callEvent(3, 'ctx_search', 'heron cache layout')))
    const filtered = await searchRecall(store, 'heron', undefined, undefined, {
      now: new Date('2026-12-12T01:00:00.000Z'),
      callerSessionId: 'child-session',
    })
    expect(filtered.hits.some(hit => hit.source === 'user-message' && hit.sessionId === 'child-session')).toBe(true)
    expect(filtered.hits.some(hit => hit.source === 'trace' && hit.sessionId === 'child-session')).toBe(false)
    expect(filtered.hits.some(hit => hit.source === 'trace' && hit.sessionId === 'other-session')).toBe(true)

    const included = await searchRecall(store, 'heron', undefined, undefined, {
      now: new Date('2026-12-12T01:00:00.000Z'),
      callerSessionId: 'child-session',
      includeOwnTraces: true,
    })
    expect(included.hits.some(hit => hit.source === 'trace' && hit.sessionId === 'child-session')).toBe(true)
  })
})

describe('model GC references', () => {
  it('keeps a model directory named only by a project manifest (outside the catalog)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-recall-gc-'))
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }) })
    const store = await openContextStore({ dshHome: home, projectId: 'proj-gc' })
    try {
      store.db.prepare(
        "INSERT INTO index_manifest (id, project_id, kind, model_id, model_revision, dimensions, quantization, status, created_at, updated_at, data) VALUES ('x','proj-gc','embedding','custom/model','rev-9',8,'q4','building','now','now',?)",
      ).run(JSON.stringify({ modelId: 'custom/model', revision: 'rev-9', quant: 'q4' }))
      const keep = await collectActiveModelDirs(home, [])
      expect(keep.has('custom__model@rev-9-q4')).toBe(true)
    } finally {
      await store.close()
    }
  })
})

describe('store maintenance wiring', () => {
  it('schedules the storage-cap prune when a project store opens', async () => {
    let calls = 0
    scheduleStorePrune({
      pruneToCap: async () => {
        calls += 1
        return { bytesBefore: 0, bytesAfter: 0, deletedSearchRows: 0, prunedSessions: [] }
      },
    })
    await Promise.resolve()
    expect(calls).toBe(1)
  })
})
