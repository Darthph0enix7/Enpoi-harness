/**
 * Lane B session control: no-device listings, stick identity, finding filters,
 * live read details, side-chat peek, rename, and ask/dispatch modes.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { registerTools } from '../src/index.ts'
import type { PeerFollowFrame } from '../src/peer-client.ts'
import { rpcResponse } from './helpers.ts'
import { withLosslessOutput } from './lossless-output.ts'
import { exerciseToolOutput, outputViolations } from '../../../tests/tool-output-schema.ts'

interface RegisteredTool {
  name: string
  description: string
  annotations?: Record<string, unknown>
  execute: (args: unknown, exec?: unknown) => Promise<Record<string, unknown>>
  output: { schema: any; render: (args: unknown, value: unknown) => { text?: string }[] }
}

async function runTool(tool: RegisteredTool, args: unknown, exec?: unknown, label?: string): Promise<Record<string, unknown>> {
  return await exerciseToolOutput(tool as never, args, exec, label) as Record<string, unknown>
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

interface LocalOptions {
  readonly pairingsDoc?: string | null
  readonly sessions?: readonly Record<string, unknown>[]
  readonly transcript?: Record<string, unknown>
  readonly digest?: Record<string, unknown>
  readonly sideChat?: Record<string, unknown>
  readonly archived?: readonly string[]
  readonly searchIds?: readonly string[]
  readonly pageRecords?: readonly Record<string, unknown>[]
  readonly allRecords?: readonly Record<string, unknown>[]
  readonly rename?: (request: unknown) => unknown
  readonly selectPreset?: (agent: unknown, preset: string) => unknown
  readonly capabilities?: readonly string[]
  readonly stateLatch?: string
  readonly activeDescendants?: number
  readonly idleAfterCancel?: boolean
  readonly idleAfterPolls?: number
  readonly receiptFound?: boolean
  readonly withSessionQuery?: boolean
  readonly searchSessions?: (request: { readonly cursor?: string }) => Promise<unknown>
  readonly stateError?: { readonly code: string; readonly message: string }
  readonly stateErrorAfterCancel?: { readonly code: string; readonly message: string }
  readonly queuedMessages?: number
  readonly turnEndsAfterCancel?: boolean
  readonly lastTurnEndTurn?: number
  readonly lastTurnEndAt?: number
  readonly since?: number
  readonly omitLastTurnEnd?: boolean
  readonly onCancel?: () => void
}

function localHarness(options: LocalOptions = {}) {
  const dir = tempDir('peer-sessions-control-')
  const pairingsPath = join(dir, 'pairings.yaml')
  if (options.pairingsDoc !== null) {
    writeFileSync(pairingsPath, options.pairingsDoc ?? 'version: 1\ndevice: serverlocal\npairings: []\n')
  }
  const calls: Array<{ method: string; args: unknown[] }> = []
  let promptRequestId = ''
  let cancelled = false
  let pollsAfterCancel = 0
  const sessions = options.sessions ?? [{
    sessionId: 'sess-1', title: 'Work chat', agentPreset: 'orchestrator', cwd: '/work',
    workspaceTitle: 'Work', running: false, lastActivity: 1_700_000_000_000,
    shared: false, bound: true, participants: [],
  }]
  const transcript = options.transcript ?? {
    target: { device: 'serverlocal', sessionId: 'sess-1', exposure: 'debug', alias: 'self' },
    status: 'running', latch: 'running', lastAssistantText: 'working on it',
    messages: [
      { role: 'user', text: 'do it', turn: 1 },
      { role: 'assistant', text: 'working on it', turn: 1 },
    ],
    hasMore: false,
  }
  const service = {
    pairings: { device: () => 'serverlocal' },
    handshake: (request: unknown) => {
      calls.push({ method: 'handshake', args: [request] })
      return {
        protocolVersion: 1, harnessVersion: 'test', schemaDigest: 'd', hostDevice: 'serverlocal', instanceId: 'boot',
        capabilities: options.capabilities ?? ['state-latch', 'session-discovery', 'transcript-tail', 'session-archive', 'session-attach', 'bounded-follow', 'prompt-steer', 'model-switch', 'debug-surface', 'input-disposition'],
        pairings: [],
      }
    },
    state: (request: unknown) => {
      calls.push({ method: 'state', args: [request] })
      if (options.stateError !== undefined) {
        throw Object.assign(new Error(options.stateError.message), { code: options.stateError.code })
      }
      if (cancelled && options.stateErrorAfterCancel !== undefined) {
        throw Object.assign(new Error(options.stateErrorAfterCancel.message), { code: options.stateErrorAfterCancel.code })
      }
      if (cancelled) pollsAfterCancel += 1
      const idle = options.idleAfterCancel === true && cancelled && pollsAfterCancel >= (options.idleAfterPolls ?? 1)
      const baseTurn = options.lastTurnEndTurn ?? 0
      const turnEnded = cancelled && options.turnEndsAfterCancel !== false
      const lastTurnEnd = options.omitLastTurnEnd === true && !turnEnded
        ? undefined
        : { turn: turnEnded ? baseTurn + 1 : baseTurn, reason: 'completed', at: options.lastTurnEndAt ?? 0 }
      return {
        target: { device: 'serverlocal', sessionId: 'sess-1', exposure: 'debug', alias: 'self' },
        state: {
          latch: idle ? 'idle' : (options.stateLatch ?? 'running'),
          since: options.since ?? 1, source: 'host-latch',
          activeDescendants: idle ? 0 : (options.activeDescendants ?? 0),
          descendantsExact: true, pendingAsks: [],
          ...(lastTurnEnd === undefined ? {} : { lastTurnEnd }),
          queuedMessages: options.queuedMessages ?? 0,
        },
        cursor: options.allRecords === undefined
          ? 4
          : Math.max(0, ...options.allRecords.map(record => typeof record.seq === 'number' ? record.seq : 0)),
      }
    },
    sessions: (request: unknown) => {
      calls.push({ method: 'sessions', args: [request] })
      const record = request as { cursor?: unknown; limit?: unknown }
      const offset = typeof record.cursor === 'string' && /^\d+$/u.test(record.cursor) ? Number(record.cursor) : 0
      const limit = typeof record.limit === 'number' && record.limit > 0 ? record.limit : 25
      const slice = sessions.slice(offset, offset + limit)
      return {
        device: 'serverlocal',
        access: 'all',
        sessions: slice,
        ...(offset + slice.length < sessions.length ? { nextCursor: String(offset + slice.length) } : {}),
      }
    },
    transcript: (request: unknown) => {
      calls.push({ method: 'transcript', args: [request] })
      const record = request as { target?: { kind?: string; sessionId?: string } }
      const requested = record.target?.kind === 'session' && typeof record.target.sessionId === 'string'
        ? record.target.sessionId
        : undefined
      if (requested === undefined) return transcript
      return { ...transcript, target: { ...(transcript.target as Record<string, unknown>), sessionId: requested } }
    },
    page: (request: unknown) => {
      calls.push({ method: 'page', args: [request] })
      const source = options.allRecords ?? options.pageRecords
      if (source !== undefined) {
        const record = request as { throughSeq?: unknown; maxMessages?: unknown }
        const through = typeof record.throughSeq === 'number' ? record.throughSeq : Number.POSITIVE_INFINITY
        const max = typeof record.maxMessages === 'number' ? record.maxMessages : 50
        const eligible = source.filter(entry => typeof entry.seq === 'number' && entry.seq <= through)
        const slice = eligible.slice(-max)
        return { records: slice, hasMore: eligible.length > slice.length }
      }
      return { records: [], hasMore: false }
    },
    prompt: (request: unknown, signal: AbortSignal) => {
      signal.throwIfAborted()
      calls.push({ method: 'prompt', args: [request] })
      const record = request as { requestId?: unknown }
      promptRequestId = typeof record.requestId === 'string' ? record.requestId : ''
      return { accepted: true, queued: true, mode: 'queue', hopCount: 1, replayed: false, payloadHash: 'p', instanceId: 'boot', disposition: 'queued' }
    },
    cancel: (request: unknown) => {
      calls.push({ method: 'cancel', args: [request] })
      cancelled = true
      options.onCancel?.()
      return { accepted: true, cancelled: true }
    },
    selectModel: (request: unknown) => {
      calls.push({ method: 'selectModel', args: [request] })
      return { accepted: true, selected: { provider: 'p', model: 'm' }, replayed: false }
    },
    attach: (request: unknown) => {
      calls.push({ method: 'attach', args: [request] })
      return { target: { device: 'serverlocal', sessionId: 'sess-1', exposure: 'debug', alias: 'self' }, session: { sessionId: 'sess-1', running: false, lastActivity: 1, shared: false, bound: true, participants: [] } }
    },
    receipt: () => ({ found: options.receiptFound === true, replayedAcrossRestart: false, disposition: options.receiptFound === true ? 'queued' : 'unknown' }),
    follow: (_request: unknown, signal: AbortSignal): AsyncIterable<PeerFollowFrame> => {
      calls.push({ method: 'follow', args: [_request, signal] })
      return (async function* () {
        yield {
          type: 'snapshot',
          target: { device: 'serverlocal', sessionId: 'sess-1', exposure: 'debug', alias: 'self' },
          header: { id: 'sess-1' as never, version: 1, createdAt: 0 },
          cursor: 4 as never,
          state: { latch: 'idle', since: 2, source: 'host-latch', activeDescendants: 0, descendantsExact: true, pendingAsks: [] },
          records: [
            { seq: 1 as never, time: 1, type: 'turn/start', data: { turn: 1 } },
            { seq: 2 as never, time: 2, type: 'user/message', data: { source: { kind: 'user', rpcId: promptRequestId }, content: [{ type: 'text', text: 'do it' }] } },
            { seq: 3 as never, time: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'done' }] } } },
            { seq: 4 as never, time: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
          ],
          hasMore: false,
        }
        yield { type: 'end', reason: 'closed' }
      })()
    },
  }
  const tools = new Map<string, RegisteredTool>()
  const ctx = {
    tools: { register: (definition: RegisteredTool) => { tools.set(definition.name, withLosslessOutput(definition)); return () => {} } },
    get: (name: string) => {
      if (name === 'peerService') return service
      if (name === 'sessionController') return { digest: async () => options.digest ?? { state: { latch: 'running' }, recentToolCalls: [], subagentTree: [] }, rename: options.rename }
      if (name === 'sessionQuery') return options.withSessionQuery === false ? undefined : { searchSessions: options.searchSessions ?? (async () => ({ items: (options.searchIds ?? []).map(id => ({ header: { id } })) })) }
      if (name === 'workspaceRegistry') return { archivedSessionIds: options.archived ?? [] }
      if (name === 'sideChat') return options.sideChat
      if (name === 'agents') return { get: () => ({ id: 'sess-1' }) }
      if (name === 'agentPresets') return { select: options.selectPreset ?? (() => 'orchestrator') }
      if (name === 'sessions') return { get: () => ({ snapshotEvents: () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'child latest' }] } } }] }) }
      return undefined
    },
    logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
  } as unknown as Context
  registerTools(ctx, { pairingsPath, settleMs: 10, probeIntervalMs: 0 }, { fetch: async () => { throw new Error('econnrefused') } })
  const exec = { signal: new AbortController().signal, agent: {} }
  return { tools, calls, exec, pairingsPath, dir }
}

describe('session control lane B', () => {
  it('lists this host with no pairings.yaml and no paired device', async () => {
    const h = localHarness({ pairingsDoc: null })
    const result = await runTool(h.tools.get('peer_sessions')!, {}, h.exec, 'no-device listing')
    expect(result).toMatchObject({ ok: true, device: 'serverlocal' })
    const rows = result.sessions as Record<string, unknown>[]
    expect(rows.some(row => row.alias === 'self' && row.sessionId === 'sess-1')).toBe(true)
    const found = await runTool(h.tools.get('peer_find')!, { query: 'work' }, h.exec, 'no-device find')
    expect(found.ok).toBe(true)
    expect((found.sessions as Record<string, unknown>[]).some(row => row.alias === 'self')).toBe(true)
  })

  it('reports a stick target by its real name and a truthful endpoint description', async () => {
    const dir = tempDir('peer-stick-listing-')
    const pairingsPath = join(dir, 'pairings.yaml')
    // No pairings.yaml at all: a stick target must still list with its own name.
    const carrierFetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/peer/handshake')) {
        return rpcResponse({ protocolVersion: 1, harnessVersion: 'test', schemaDigest: 'd', hostDevice: 'stick', instanceId: 'boot', capabilities: ['session-discovery'], pairings: [] })
      }
      if (url.endsWith('/api/peer/sessions')) {
        return rpcResponse({ device: 'stick', access: 'all', sessions: [{ sessionId: 's1', title: 'Stick chat', running: false, lastActivity: 1, shared: false, bound: false, participants: [] }] })
      }
      return rpcResponse({})
    }) as typeof fetch
    const target = {
      name: 'usb-stick', deviceId: 'stick-device', stickName: 'USB stick', ownerName: 'owner-device',
      online: true, alias: 'owner-alias', endpoint: 'https://relay.invalid', credential: 'tok',
      fetch: carrierFetch, webSocket: () => { throw new Error('not used') },
    }
    const stickService = {
      resolveCallTarget: (name: string) => name === target.name || name === target.stickName ? target : undefined,
      listCallTargets: () => [target],
    }
    const tools = new Map<string, RegisteredTool>()
    const ctx = {
      tools: { register: (definition: RegisteredTool) => { tools.set(definition.name, withLosslessOutput(definition)); return () => {} } },
      get: (key: string) => key === 'stickAccess' ? stickService : undefined,
      logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
    } as unknown as Context
    registerTools(ctx, { pairingsPath }, { fetch: async () => { throw new Error('econnrefused') } })
    const result = await runTool(tools.get('peer_sessions')!, { device: 'usb-stick' }, {}, 'stick listing')
    expect(result).toMatchObject({ ok: true, device: 'USB stick' })
    const row = (result.sessions as Record<string, unknown>[])[0]!
    expect(row).toMatchObject({ alias: 'usb-stick', peer: 'USB stick', endpoint: 'usb-stick relay' })
    expect(JSON.stringify(result)).not.toContain('relay.invalid')
    expect(JSON.stringify(result)).not.toContain('owner-device')
  })

  it('filters by title, workspace, preset, archived state and message content, and reports ambiguous names', async () => {
    const sessions = [
      { sessionId: 's1', title: 'Alpha work', agentPreset: 'orchestrator', cwd: '/work/a', workspaceTitle: 'Work', running: false, lastActivity: 1, shared: false, bound: false, participants: [] },
      { sessionId: 's2', title: 'Beta work', agentPreset: 'sysadmin', cwd: '/work/b', workspaceTitle: 'Work', running: true, lastActivity: 2, shared: false, bound: false, participants: [] },
      { sessionId: 's3', title: 'Old chat', agentPreset: 'orchestrator', cwd: '/old', workspaceTitle: 'Old', running: false, lastActivity: 3, shared: false, bound: false, participants: [] },
    ]
    const h = localHarness({ sessions, archived: ['s3'], searchIds: ['s2'] })
    const defaultList = await runTool(h.tools.get('peer_find')!, {}, h.exec, 'find default')
    expect((defaultList.sessions as Record<string, unknown>[]).map(row => row.sessionId)).toEqual(['s1', 's2'])
    const withArchived = await runTool(h.tools.get('peer_find')!, { archived: true }, h.exec, 'find archived')
    expect((withArchived.sessions as Record<string, unknown>[]).map(row => row.sessionId)).toEqual(['s1', 's2', 's3'])
    const byTitle = await runTool(h.tools.get('peer_find')!, { title: 'beta' }, h.exec, 'find title')
    expect((byTitle.sessions as Record<string, unknown>[]).map(row => row.sessionId)).toEqual(['s2'])
    const byWorkspace = await runTool(h.tools.get('peer_find')!, { workspace: '/work/b' }, h.exec, 'find workspace')
    expect((byWorkspace.sessions as Record<string, unknown>[]).map(row => row.sessionId)).toEqual(['s2'])
    const byPreset = await runTool(h.tools.get('peer_find')!, { preset: 'sysadmin' }, h.exec, 'find preset')
    expect((byPreset.sessions as Record<string, unknown>[]).map(row => row.sessionId)).toEqual(['s2'])
    const byContent = await runTool(h.tools.get('peer_find')!, { content: 'needle' }, h.exec, 'find content')
    expect((byContent.sessions as Record<string, unknown>[]).map(row => row.sessionId)).toEqual(['s2'])
    const ambiguous = await h.tools.get('peer_read')!.execute({ alias: 'self', session: 'work' }, h.exec)
    expect(ambiguous.ok).toBe(false)
    expect(String((ambiguous.error as Record<string, unknown>).message)).toContain('ambiguous')
    expect(String((ambiguous.error as Record<string, unknown>).message)).toContain('s1')
    expect(String((ambiguous.error as Record<string, unknown>).message)).toContain('s2')
  })

  it('pages through the host list for peer_find, peer_sessions and session-name resolution', async () => {
    const many = Array.from({ length: 150 }, (_, index) => ({
      sessionId: `s-${String(index)}`,
      title: index === 140 ? 'Needle chat' : `Chat ${String(index)}`,
      agentPreset: 'orchestrator', cwd: '/work', workspaceTitle: 'Work',
      running: false, lastActivity: index, shared: false, bound: false, participants: [],
    }))
    const h = localHarness({ sessions: many })
    const found = await runTool(h.tools.get('peer_find')!, { title: 'Needle' }, h.exec, 'find older page')
    expect((found.sessions as Record<string, unknown>[]).map(row => row.sessionId)).toEqual(['s-140'])
    const read = await runTool(h.tools.get('peer_read')!, { alias: 'self', session: 'Needle chat' }, h.exec, 'resolve older name')
    expect(read.ok).toBe(true)
    expect(read.sessionId).toBe('s-140')

    const archivedFirst = [
      { sessionId: 'a-1', title: 'Archived 1', running: false, lastActivity: 1, shared: false, bound: false, participants: [] },
      { sessionId: 'a-2', title: 'Archived 2', running: false, lastActivity: 2, shared: false, bound: false, participants: [] },
      { sessionId: 'v-1', title: 'Visible 1', running: false, lastActivity: 3, shared: false, bound: false, participants: [] },
      { sessionId: 'v-2', title: 'Visible 2', running: false, lastActivity: 4, shared: false, bound: false, participants: [] },
    ]
    const archived = localHarness({ sessions: archivedFirst, archived: ['a-1', 'a-2'] })
    const listed = await runTool(archived.tools.get('peer_sessions')!, { limit: 2 }, archived.exec, 'sessions archived page')
    expect((listed.sessions as Record<string, unknown>[]).map(row => row.sessionId)).toEqual(['v-1', 'v-2'])
  })

  it('reports when a search was cut short and refuses content search when unavailable', async () => {
    const endless = Array.from({ length: 2100 }, (_, index) => ({
      sessionId: `s-${String(index)}`, title: `Chat ${String(index)}`, running: false,
      lastActivity: index, shared: false, bound: false, participants: [],
    }))
    const h = localHarness({ sessions: endless })
    const cut = await runTool(h.tools.get('peer_find')!, { title: 'no-such-title' }, h.exec, 'find cut short')
    expect(cut.ok).toBe(true)
    expect(String(cut.note)).toContain('stopped')
    expect(String(cut.note)).toContain('pages')

    const noSearch = localHarness({ withSessionQuery: false })
    const refused = await runTool(noSearch.tools.get('peer_find')!, { content: 'needle' }, noSearch.exec, 'content unavailable')
    expect(refused.ok).toBe(true)
    const rows = refused.sessions as Record<string, unknown>[]
    expect(rows).toHaveLength(1)
    expect(rows[0]?.error).toMatchObject({ code: 'peer/capability-missing' })
    expect(String((rows[0]?.error as Record<string, unknown>).message)).toContain('content search not available')
  })

  it('restarts a content search whose cursor went stale and reports the real failure otherwise', async () => {
    const sessions = ['s-1', 's-2'].map((sessionId, index) => ({
      sessionId, title: sessionId, running: false, lastActivity: index, shared: false, bound: false, participants: [],
    }))
    const cursors: (string | undefined)[] = []
    const moving = localHarness({
      sessions,
      searchSessions: async ({ cursor }) => {
        cursors.push(cursor)
        if (cursors.length === 1) return { items: [{ header: { id: 's-1' } }], nextCursor: 'old' }
        if (cursor === 'old') throw Object.assign(new Error('cursor is stale'), { code: 'SESSION_QUERY_STALE_CURSOR' })
        return { items: [{ header: { id: 's-2' } }] }
      },
    })
    const found = await runTool(moving.tools.get('peer_find')!, { content: 'needle' }, moving.exec, 'stale cursor')
    expect(cursors).toEqual([undefined, 'old', undefined])
    expect((found.sessions as Record<string, unknown>[]).map(row => row.sessionId)).toEqual(['s-2'])

    const building = localHarness({ sessions, searchSessions: async () => { throw new Error('index is building; retry shortly') } })
    const failed = await runTool(building.tools.get('peer_find')!, { content: 'needle' }, building.exec, 'index building')
    const error = (failed.sessions as Record<string, unknown>[])[0]?.error as Record<string, unknown>
    expect(error.code).toBe('peer/unavailable')
    expect(String(error.message)).toContain('index is building; retry shortly')
  })

  it('omits archived when the host does not report it', async () => {
    const dir = tempDir('peer-archived-unknown-')
    const pairingsPath = join(dir, 'pairings.yaml')
    writeFileSync(pairingsPath, 'version: 1\ndevice: serverlocal\npairings:\n  - alias: pc\n    peer: pc\n    exposure: debug\n    endpoint: https://pc.example:8443\n')
    const tools = new Map<string, RegisteredTool>()
    const ctx = {
      tools: { register: (definition: RegisteredTool) => { tools.set(definition.name, withLosslessOutput(definition)); return () => {} } },
      get: () => undefined,
      logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
    } as unknown as Context
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/peer/handshake')) {
        return rpcResponse({ protocolVersion: 1, harnessVersion: 'test', schemaDigest: 'd', hostDevice: 'pc', instanceId: 'boot', capabilities: ['state-latch', 'session-discovery'], pairings: [] })
      }
      if (url.endsWith('/api/peer/sessions')) {
        return rpcResponse({ device: 'pc', access: 'all', sessions: [{ sessionId: 's1', title: 'Remote chat', running: false, lastActivity: 1, shared: false, bound: false, participants: [] }] })
      }
      return rpcResponse({})
    }) as typeof fetch
    registerTools(ctx, { pairingsPath }, { fetch: fetchImpl })
    const found = await runTool(tools.get('peer_find')!, { device: 'pc' }, {}, 'remote archived unknown')
    const row = (found.sessions as Record<string, unknown>[])[0]!
    expect(row.sessionId).toBe('s1')
    expect('archived' in row).toBe(false)
  })

  it('reads live step, running tools, sub-agents, results and history pages without writing', async () => {
    const h = localHarness({
      digest: {
        state: { latch: 'running' },
        recentToolCalls: [
          { tool: 'bash', status: 'running', argumentPreview: 'npm test' },
          { tool: 'read', status: 'ok' },
        ],
        subagentTree: [{ childSessionId: 'child-1', status: 'running', preset: 'fixer', queryPreview: 'fix it' }],
      },
      pageRecords: [
        { seq: 8, time: 8, type: 'user/message', data: { content: [{ type: 'text', text: 'older question' }] } },
        { seq: 9, time: 9, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'older answer' }] } } },
      ],
    })
    const read = await runTool(h.tools.get('peer_read')!, { alias: 'self' }, h.exec, 'live read')
    expect(read).toMatchObject({ ok: true, liveDetails: true, currentStep: 'running bash' })
    expect(read.runningTools).toEqual([{ name: 'bash', status: 'running', argumentPreview: 'npm test' }])
    expect(read.subagents).toEqual([{ sessionId: 'child-1', label: 'fixer', state: 'running', latestOutput: 'child latest' }])
    expect(read.results).toEqual(['working on it'])
    const paged = await runTool(h.tools.get('peer_read')!, { alias: 'self', before: 10, limit: 5 }, h.exec, 'history page')
    expect(paged.ok).toBe(true)
    expect((paged.messages as Record<string, unknown>[]).map(message => message.text)).toEqual(['older question', 'older answer'])
    expect(h.calls.some(call => call.method === 'prompt' || call.method === 'cancel')).toBe(false)
  })

  it('pages through a long chat without losing or repeating messages, including tool-only pages', async () => {
    const records: Record<string, unknown>[] = []
    const addMessage = (seq: number, role: 'user' | 'assistant', text: string) => {
      records.push(role === 'user'
        ? { seq, time: seq, type: 'user/message', data: { content: [{ type: 'text', text }] } }
        : { seq, time: seq, type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
    }
    for (let seq = 1; seq <= 10; seq += 1) addMessage(seq, seq % 2 === 1 ? 'user' : 'assistant', `early-${String(seq)}`)
    for (let seq = 11; seq <= 35; seq += 1) records.push({ seq, time: seq, type: 'tool/call', data: { name: 'bash' } })
    for (let seq = 36; seq <= 45; seq += 1) addMessage(seq, seq % 2 === 0 ? 'user' : 'assistant', `late-${String(seq)}`)
    const h = localHarness({ allRecords: records })
    const seen: string[] = []
    let cursor: string | undefined
    let pages = 0
    for (;;) {
      const page = await runTool(h.tools.get('peer_read')!, {
        alias: 'self', limit: 5, ...(cursor === undefined ? {} : { before: Number(cursor) }),
      }, h.exec, `page ${String(pages)}`)
      expect(page.ok).toBe(true)
      for (const message of page.messages as Record<string, unknown>[]) seen.push(String(message.text))
      pages += 1
      if (typeof page.nextCursor !== 'string') break
      cursor = page.nextCursor
      expect(pages).toBeLessThan(20)
    }
    expect(pages).toBeGreaterThan(1)
    const expected = [...Array.from({ length: 10 }, (_, i) => `early-${String(i + 1)}`), ...Array.from({ length: 10 }, (_, i) => `late-${String(i + 36)}`)]
    expect(seen.sort()).toEqual(expected.sort())
    expect(new Set(seen).size).toBe(seen.length)
  })

  it('peeks through sideChat.ask and falls back to the bounded transcript without touching the chat', async () => {
    const h = localHarness({
      sideChat: {
        ask: async (request: unknown) => {
          h.calls.push({ method: 'sideChat.ask', args: [request] })
          return { threadId: 't1', answer: 'It is about the build.', provider: 'free', model: 'm', asOfSeq: 7, asOf: '2026-12-31T00:00:00Z', running: true }
        },
      },
    })
    const peek = await runTool(h.tools.get('peer_peek')!, { alias: 'self', question: 'What is this chat about?' }, h.exec, 'peek success')
    expect(peek).toMatchObject({ ok: true, sideChat: true, threadId: 't1', answer: 'It is about the build.', provider: 'free', model: 'm', asOfSeq: 7, running: true })
    expect(h.calls.some(call => call.method === 'sideChat.ask')).toBe(true)
    expect(h.calls.some(call => call.method === 'prompt' || call.method === 'cancel')).toBe(false)

    const fallback = localHarness()
    const peekFallback = await runTool(fallback.tools.get('peer_peek')!, { alias: 'self', question: 'What is this chat about?' }, fallback.exec, 'peek fallback')
    expect(peekFallback).toMatchObject({ ok: true, sideChat: false, status: 'running' })
    expect(String(peekFallback.note)).toContain('no side chat')
    expect((peekFallback.messages as unknown[]).length).toBe(2)
    expect(fallback.calls.some(call => call.method === 'prompt' || call.method === 'cancel')).toBe(false)
  })

  it('peeks a remote target through peer.peek and falls back when the device does not offer it', async () => {
    const dir = tempDir('peer-peek-remote-')
    const pairingsPath = join(dir, 'pairings.yaml')
    writeFileSync(pairingsPath, 'version: 1\ndevice: serverlocal\npairings:\n  - alias: pc\n    peer: pc\n    exposure: debug\n    endpoint: https://pc.example:8443\n')
    const make = (sideChatAvailable: boolean) => {
      const tools = new Map<string, RegisteredTool>()
      const ctx = {
        tools: { register: (definition: RegisteredTool) => { tools.set(definition.name, withLosslessOutput(definition)); return () => {} } },
        get: () => undefined,
        logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
      } as unknown as Context
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/api/peer/handshake')) {
          return rpcResponse({ protocolVersion: 1, harnessVersion: 'test', schemaDigest: 'd', hostDevice: 'pc', instanceId: 'boot', capabilities: ['state-latch', 'transcript-tail', 'debug-surface', ...(sideChatAvailable ? ['session-peek'] : [])], pairings: [] })
        }
        if (url.endsWith('/api/peer/state')) {
          return rpcResponse({ target: { device: 'pc', sessionId: 's1', exposure: 'debug', alias: 'pc' }, state: { latch: 'running', since: 0, source: 'host-latch', activeDescendants: 0, descendantsExact: true, pendingAsks: [] }, cursor: 0 })
        }
        // A paired device may not call the owner-only side-chat namespace.
        if (url.includes('/api/sideChat/')) throw new Error('the owner-only side-chat namespace was called')
        if (url.endsWith('/api/peer/peek')) {
          if (!sideChatAvailable) throw new Error('peek was sent to a device that does not offer it')
          return rpcResponse({ threadId: 't1', answer: 'remote side answer', provider: 'free', model: 'm', asOfSeq: 3, asOf: 'now', running: false })
        }
        if (url.endsWith('/api/peer/transcript')) {
          return rpcResponse({ target: { device: 'pc', sessionId: 's1', exposure: 'debug', alias: 'pc' }, status: 'running', latch: 'running', lastAssistantText: 'tail', messages: [{ role: 'assistant', text: 'tail' }], hasMore: false })
        }
        if (url.endsWith('/api/peer/debugDigest')) {
          return rpcResponse({ target: { device: 'pc', sessionId: 's1', exposure: 'debug', alias: 'pc' }, digest: { state: { latch: 'running' }, recentToolCalls: [{ tool: 'bash', status: 'running', argumentPreview: 'npm test' }], subagentTree: [{ childSessionId: 'c1', status: 'running', preset: 'fixer' }] } })
        }
        return rpcResponse({})
      }) as typeof fetch
      registerTools(ctx, { pairingsPath }, { fetch: fetchImpl })
      return tools
    }
    const okTools = make(true)
    const peek = await runTool(okTools.get('peer_peek')!, { alias: 'pc', question: 'what is it doing?' }, {}, 'remote peek')
    expect(peek).toMatchObject({ ok: true, sideChat: true, answer: 'remote side answer', asOfSeq: 3 })
    const fallbackTools = make(false)
    const fallback = await runTool(fallbackTools.get('peer_peek')!, { alias: 'pc', question: 'what is it doing?' }, {}, 'remote peek fallback')
    expect(fallback).toMatchObject({ ok: true, sideChat: false, status: 'running' })
    expect(String(fallback.note)).toContain('no side chat')
    const read = await runTool(fallbackTools.get('peer_read')!, { alias: 'pc' }, {}, 'remote live read')
    expect(read).toMatchObject({ ok: true, liveDetails: true, currentStep: 'running bash' })
    expect(read.runningTools).toEqual([{ name: 'bash', status: 'running', argumentPreview: 'npm test' }])
    expect(read.subagents).toEqual([{ sessionId: 'c1', label: 'fixer', state: 'running' }])
  })

  it('reports side-chat thread state separately from the main chat state', async () => {
    const h = localHarness({
      stateLatch: 'idle',
      sideChat: { ask: async () => ({ threadId: 't1', answer: 'answer', provider: 'free', model: 'm', asOfSeq: 1, asOf: 'now', running: true }) },
    })
    const peek = await runTool(h.tools.get('peer_peek')!, { alias: 'self', question: 'q' }, h.exec, 'peek thread running')
    expect(peek).toMatchObject({ ok: true, sideChat: true, running: true, mainChatRunning: false, mainChatStatus: 'idle' })
    const rendered = h.tools.get('peer_peek')!.output.render({}, peek)[0]!.text ?? ''
    expect(rendered).toContain('side-chat thread still running')
    expect(rendered).not.toContain('main chat is still running')

    const mainRunning = localHarness({
      stateLatch: 'running',
      sideChat: { ask: async () => ({ threadId: 't1', answer: 'answer', provider: 'free', model: 'm', asOfSeq: 1, asOf: 'now', running: false }) },
    })
    const peekMain = await runTool(mainRunning.tools.get('peer_peek')!, { alias: 'self', question: 'q' }, mainRunning.exec, 'peek main running')
    expect(peekMain).toMatchObject({ ok: true, sideChat: true, running: false, mainChatRunning: true, mainChatStatus: 'running' })
    expect(mainRunning.tools.get('peer_peek')!.output.render({}, peekMain)[0]!.text ?? '').toContain('main chat is running')
  })

  it('matches side-chat unavailability by code only and passes side-chat errors through with hints', async () => {
    const fallback = localHarness({
      sideChat: { ask: async () => { throw Object.assign(new Error('sideChat namespace missing'), { code: 'gateway/lookup-not-found' }) } },
    })
    const peek = await runTool(fallback.tools.get('peer_peek')!, { alias: 'self', question: 'q' }, fallback.exec, 'peek code fallback')
    expect(peek).toMatchObject({ ok: true, sideChat: false })
    expect(String(peek.note)).toContain('NOT answered')

    const codes = ['side-chat/no-free-model', 'side-chat/busy', 'side-chat/timeout', 'side-chat/session-not-found', 'side-chat/thread-not-found', 'side-chat/stopped', 'side-chat/limit', 'side-chat/invalid-route', 'side-chat/failed']
    for (const code of codes) {
      const h = localHarness({
        sideChat: { ask: async () => { throw Object.assign(new Error(`sideChat ${code}`), { code }) } },
      })
      const result = await runTool(h.tools.get('peer_peek')!, { alias: 'self', question: 'q' }, h.exec, `peek ${code}`)
      expect(result.ok, code).toBe(false)
      expect((result.error as Record<string, unknown>).code, code).toBe(code)
      expect(typeof (result.error as Record<string, unknown>).hint, code).toBe('string')
      expect(String((result.error as Record<string, unknown>).hint).length, code).toBeGreaterThan(10)
    }
  })

  it('notes when debugDigest is advertised but refused', async () => {
    const dir = tempDir('peer-debug-refused-')
    const pairingsPath = join(dir, 'pairings.yaml')
    writeFileSync(pairingsPath, 'version: 1\ndevice: serverlocal\npairings:\n  - alias: pc\n    peer: pc\n    exposure: debug\n    endpoint: https://pc.example:8443\n')
    const tools = new Map<string, RegisteredTool>()
    const ctx = {
      tools: { register: (definition: RegisteredTool) => { tools.set(definition.name, withLosslessOutput(definition)); return () => {} } },
      get: () => undefined,
      logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
    } as unknown as Context
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/peer/handshake')) {
        return rpcResponse({ protocolVersion: 1, harnessVersion: 'test', schemaDigest: 'd', hostDevice: 'pc', instanceId: 'boot', capabilities: ['state-latch', 'transcript-tail', 'debug-surface'], pairings: [] })
      }
      if (url.endsWith('/api/peer/state')) {
        return rpcResponse({ target: { device: 'pc', sessionId: 's1', exposure: 'debug', alias: 'pc' }, state: { latch: 'idle', since: 0, source: 'host-latch', activeDescendants: 0, descendantsExact: true, pendingAsks: [] }, cursor: 0 })
      }
      if (url.endsWith('/api/peer/transcript')) {
        return rpcResponse({ target: { device: 'pc', sessionId: 's1', exposure: 'debug', alias: 'pc' }, status: 'idle', latch: 'idle', lastAssistantText: 'tail', messages: [{ role: 'assistant', text: 'tail' }], hasMore: false })
      }
      if (url.endsWith('/api/peer/debugDigest')) {
        return rpcResponse({ code: 'peer/forbidden', message: 'debug is off' }, false)
      }
      return rpcResponse({})
    }) as typeof fetch
    registerTools(ctx, { pairingsPath }, { fetch: fetchImpl })
    const read = await runTool(tools.get('peer_read')!, { alias: 'pc' }, {}, 'debug refused read')
    expect(read).toMatchObject({ ok: true, liveDetails: false })
    expect(String(read.note)).toContain('debug access is off')
  })

  it('distinguishes unreachable, not-found and refused existing chats in peer_dispatch', async () => {
    const cases = [
      { code: 'peer/target-unreachable', message: 'offline', expected: 'could not be reached', resultCode: 'device_offline' },
      { code: 'peer/not-found', message: 'missing', expected: 'was not found' },
      { code: 'peer/forbidden', message: 'session not shared', expected: 'was refused' },
    ]
    for (const item of cases) {
      const h = localHarness({ stateError: { code: item.code, message: item.message } })
      const result = await runTool(h.tools.get('peer_dispatch')!, { device: 'self', sessionId: 'sess-1', task: 'x' }, h.exec, `dispatch ${item.code}`)
      expect(result.ok).toBe(false)
      expect((result.error as Record<string, unknown>).code).toBe(item.resultCode ?? item.code)
      expect(String((result.error as Record<string, unknown>).message)).toContain(item.expected)
      expect(String((result.error as Record<string, unknown>).message)).toContain('sess-1')
    }
  })

  it('keeps one cut-short note per device in peer_find and peer_sessions', async () => {
    const dir = tempDir('peer-notes-')
    const pairingsPath = join(dir, 'pairings.yaml')
    writeFileSync(pairingsPath, [
      'version: 1',
      'device: serverlocal',
      'pairings:',
      '  - alias: pc1',
      '    peer: pc1',
      '    exposure: debug',
      '    endpoint: https://pc1.example:8443',
      '  - alias: pc2',
      '    peer: pc2',
      '    exposure: debug',
      '    endpoint: https://pc2.example:8443',
    ].join('\n'))
    const tools = new Map<string, RegisteredTool>()
    const ctx = {
      tools: { register: (definition: RegisteredTool) => { tools.set(definition.name, withLosslessOutput(definition)); return () => {} } },
      get: () => undefined,
      logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
    } as unknown as Context
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/peer/handshake')) {
        return rpcResponse({ protocolVersion: 1, harnessVersion: 'test', schemaDigest: 'd', hostDevice: 'pc', instanceId: 'boot', capabilities: ['state-latch', 'session-discovery'], pairings: [] })
      }
      if (url.endsWith('/api/peer/sessions')) {
        return rpcResponse({ device: 'pc', access: 'all', sessions: [], nextCursor: 'next' })
      }
      return rpcResponse({})
    }) as typeof fetch
    registerTools(ctx, { pairingsPath }, { fetch: fetchImpl })
    const found = await runTool(tools.get('peer_find')!, {}, {}, 'find per-device notes')
    expect(found.ok).toBe(true)
    const findNotes = found.notes as string[]
    expect(findNotes).toHaveLength(2)
    expect(findNotes.some(note => note.startsWith('pc1:'))).toBe(true)
    expect(findNotes.some(note => note.startsWith('pc2:'))).toBe(true)
    const listed = await runTool(tools.get('peer_sessions')!, {}, {}, 'sessions per-device notes')
    expect(listed.ok).toBe(true)
    const listNotes = listed.notes as string[]
    expect(listNotes).toHaveLength(2)
    expect(listNotes.some(note => note.startsWith('pc1:'))).toBe(true)
    expect(listNotes.some(note => note.startsWith('pc2:'))).toBe(true)
  })

  it('renames and changes the agent preset on self, and reports unsupported targets clearly', async () => {
    const renamed: unknown[] = []
    const selected: unknown[] = []
    const h = localHarness({
      rename: (request: unknown) => { renamed.push(request); return { sessionId: 'sess-1', title: 'New title' } },
      selectPreset: (agent: unknown, preset: string) => { selected.push({ agent, preset }); return preset },
    })
    const result = await runTool(h.tools.get('peer_rename')!, { alias: 'self', sessionId: 'sess-1', title: 'New title', preset: 'sysadmin' }, h.exec, 'rename self')
    expect(result).toMatchObject({ ok: true, renamed: true, title: 'New title', agentPreset: 'sysadmin' })
    expect(renamed).toEqual([{ sessionId: 'sess-1', title: 'New title' }])
    expect(selected).toHaveLength(1)

    const dir = tempDir('peer-rename-remote-')
    const pairingsPath = join(dir, 'pairings.yaml')
    writeFileSync(pairingsPath, 'version: 1\ndevice: serverlocal\npairings:\n  - alias: pc\n    peer: pc\n    exposure: debug\n    endpoint: https://pc.example:8443\n')
    const tools = new Map<string, RegisteredTool>()
    const ctx = {
      tools: { register: (definition: RegisteredTool) => { tools.set(definition.name, withLosslessOutput(definition)); return () => {} } },
      get: () => undefined,
      logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
    } as unknown as Context
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/peer/handshake')) {
        return rpcResponse({ protocolVersion: 1, harnessVersion: 'test', schemaDigest: 'd', hostDevice: 'pc', instanceId: 'boot', capabilities: ['state-latch'], pairings: [] })
      }
      if (url.endsWith('/api/peer/state')) {
        return rpcResponse({ target: { device: 'pc', sessionId: 's1', exposure: 'debug', alias: 'pc' }, state: { latch: 'idle', since: 0, source: 'host-latch', activeDescendants: 0, descendantsExact: true, pendingAsks: [] }, cursor: 0 })
      }
      return rpcResponse({})
    }) as typeof fetch
    registerTools(ctx, { pairingsPath }, { fetch: fetchImpl })
    const unsupported = await runTool(tools.get('peer_rename')!, { alias: 'pc', sessionId: 's1', title: 'New' }, {}, 'rename unsupported')
    expect(unsupported).toMatchObject({ ok: false, error: { code: 'peer/capability-missing' } })
    expect(String((unsupported.error as Record<string, unknown>).message)).toContain('does not support renaming')
  })

  it('queues, steers, replaces and selects a route for an existing session', async () => {
    const h = localHarness({ idleAfterCancel: true })
    const steer = await runTool(h.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'steer it', mode: 'steer' }, h.exec, 'ask steer')
    expect(steer.ok).toBe(true)
    const steerPrompt = h.calls.filter(call => call.method === 'prompt').at(-1)!.args[0] as Record<string, unknown>
    expect(steerPrompt.mode).toBe('steer')

    const replace = await runTool(h.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'replace it', mode: 'replace' }, h.exec, 'ask replace')
    expect(replace.ok).toBe(true)
    expect(h.calls.some(call => call.method === 'cancel')).toBe(true)

    const routed = await runTool(h.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'route it', provider: 'p', model: 'm', reasoningEffort: 'high' }, h.exec, 'ask route')
    expect(routed.ok).toBe(true)
    const select = h.calls.filter(call => call.method === 'selectModel').at(-1)!.args[0] as Record<string, unknown>
    expect(select).toMatchObject({ provider: 'p', model: 'm', reasoningEffort: 'high' })
  })

  it('replace waits for idle, preserves user queued messages, and reports timeout without sending', async () => {
    const ok = localHarness({ idleAfterCancel: true, stateLatch: 'running' })
    const replaced = await runTool(ok.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'new task', mode: 'replace' }, ok.exec, 'replace waits idle')
    expect(replaced.ok).toBe(true)
    const cancel = ok.calls.find(call => call.method === 'cancel')!.args[0] as Record<string, unknown>
    expect(cancel.dropQueued).toBe(false)
    const cancelIndex = ok.calls.findIndex(call => call.method === 'cancel')
    const promptIndex = ok.calls.findIndex(call => call.method === 'prompt')
    expect(cancelIndex).toBeGreaterThanOrEqual(0)
    expect(promptIndex).toBeGreaterThan(cancelIndex)
    expect(ok.calls.slice(cancelIndex + 1, promptIndex).some(call => call.method === 'state')).toBe(true)

    const timeout = localHarness({ idleAfterCancel: false, stateLatch: 'running', turnEndsAfterCancel: false })
    const timedOut = await runTool(timeout.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'new task', mode: 'replace', waitMs: 150 }, timeout.exec, 'replace timeout')
    expect(timedOut.ok).toBe(false)
    expect(String((timedOut.error as Record<string, unknown>).message)).toContain('NOT sent')
    expect(String((timedOut.error as Record<string, unknown>).message)).toContain('asked to stop')
    expect(timeout.calls.some(call => call.method === 'cancel')).toBe(true)
    expect(timeout.calls.some(call => call.method === 'prompt')).toBe(false)

    const descendants = localHarness({ stateLatch: 'idle', activeDescendants: 1, idleAfterCancel: true })
    const withDescendants = await runTool(descendants.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'new task', mode: 'replace' }, descendants.exec, 'replace descendants')
    expect(withDescendants.ok).toBe(true)
    expect(descendants.calls.some(call => call.method === 'cancel')).toBe(true)
  })

  it('replace never drops queued messages and reports how many run first, or prepends when supported', async () => {
    const h = localHarness({ queuedMessages: 2, idleAfterCancel: true })
    const result = await runTool(h.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'new', mode: 'replace' }, h.exec, 'replace queued')
    expect(result.ok).toBe(true)
    expect(result.queuedBefore).toBe(2)
    expect(String(result.replaceNote)).toContain('2 queued message(s) run before')
    const cancel = h.calls.find(call => call.method === 'cancel')!.args[0] as Record<string, unknown>
    expect(cancel.dropQueued).toBe(false)
    const prompt = h.calls.find(call => call.method === 'prompt')!.args[0] as Record<string, unknown>
    expect(prompt.prepend).toBeUndefined()

    const prepend = localHarness({ queuedMessages: 2, idleAfterCancel: true, capabilities: ['state-latch', 'session-discovery', 'transcript-tail', 'session-attach', 'bounded-follow', 'prompt-steer', 'model-switch', 'debug-surface', 'input-disposition', 'prompt-prepend'] })
    const prepended = await runTool(prepend.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'new', mode: 'replace' }, prepend.exec, 'replace prepend')
    expect(prepended.ok).toBe(true)
    expect(prepended.prepend).toBe(true)
    expect(String(prepended.replaceNote)).toContain('placed ahead of 2 queued message(s)')
    const prependPrompt = prepend.calls.find(call => call.method === 'prompt')!.args[0] as Record<string, unknown>
    expect(prependPrompt.prepend).toBe(true)
  })

  it('refuses a replace route change before cancelling when queued messages would run next', async () => {
    const h = localHarness({ queuedMessages: 2, idleAfterCancel: true })
    const result = await runTool(h.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'new', mode: 'replace', provider: 'p', model: 'm' }, h.exec, 'replace route queued')
    expect(result.ok).toBe(false)
    expect(String((result.error as Record<string, unknown>).message)).toContain('2 queued message(s)')
    expect(h.calls.some(call => call.method === 'cancel')).toBe(false)
    expect(h.calls.some(call => call.method === 'selectModel')).toBe(false)
    expect(h.calls.some(call => call.method === 'prompt')).toBe(false)
  })

  it('reports an abort after cancel as old task stopped and new message not sent', async () => {
    const controller = new AbortController()
    const h = localHarness({ idleAfterCancel: true, onCancel: () => { controller.abort() } })
    const result = await runTool(h.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'new', mode: 'replace' }, { ...h.exec, signal: controller.signal }, 'replace abort')
    expect(result.ok).toBe(false)
    expect((result.error as Record<string, unknown>).code).toBe('peer/aborted')
    expect(String((result.error as Record<string, unknown>).message)).toContain('old task was stopped')
    expect(String((result.error as Record<string, unknown>).message)).toContain('NOT sent')
    expect(h.calls.some(call => call.method === 'prompt')).toBe(false)
  })

  it('surfaces auth and not-found read errors during replace instead of retrying', async () => {
    const h = localHarness({ idleAfterCancel: true, stateErrorAfterCancel: { code: 'peer/forbidden', message: 'not allowed' } })
    const result = await runTool(h.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'new', mode: 'replace' }, h.exec, 'replace fatal read')
    expect(result.ok).toBe(false)
    expect((result.error as Record<string, unknown>).code).toBe('peer/forbidden')
    expect(h.calls.some(call => call.method === 'prompt')).toBe(false)
  })

  it('replace handles waiting_subagents and waiting_approval without waiting for a turn that never comes', async () => {
    // waiting_subagents with the lead turn still open: wait for its turn end.
    const open = localHarness({ stateLatch: 'waiting_subagents', activeDescendants: 1, idleAfterCancel: true, lastTurnEndTurn: 0, lastTurnEndAt: 0, since: 10 })
    const openResult = await runTool(open.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'new', mode: 'replace' }, open.exec, 'replace waiting_subagents open')
    expect(openResult.ok).toBe(true)
    expect(open.calls.some(call => call.method === 'prompt')).toBe(true)

    // waiting_subagents where the lead turn already ended: do not wait for a new turn number.
    const ended = localHarness({ stateLatch: 'waiting_subagents', activeDescendants: 1, idleAfterCancel: true, lastTurnEndTurn: 1, lastTurnEndAt: 20, since: 10, turnEndsAfterCancel: false })
    const endedResult = await runTool(ended.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'new', mode: 'replace' }, ended.exec, 'replace waiting_subagents ended')
    expect(endedResult.ok).toBe(true)
    expect(ended.calls.some(call => call.method === 'prompt')).toBe(true)

    // waiting_approval with the lead turn already ended (parked ask).
    const approval = localHarness({ stateLatch: 'waiting_approval', activeDescendants: 0, idleAfterCancel: true, lastTurnEndTurn: 1, lastTurnEndAt: 20, since: 10, turnEndsAfterCancel: false })
    const approvalResult = await runTool(approval.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'new', mode: 'replace' }, approval.exec, 'replace waiting_approval ended')
    expect(approvalResult.ok).toBe(true)
    expect(approval.calls.some(call => call.method === 'prompt')).toBe(true)

    // waiting_approval with the lead turn still open.
    const approvalOpen = localHarness({ stateLatch: 'waiting_approval', activeDescendants: 0, idleAfterCancel: true, lastTurnEndTurn: 0, lastTurnEndAt: 0, since: 10 })
    const approvalOpenResult = await runTool(approvalOpen.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'new', mode: 'replace' }, approvalOpen.exec, 'replace waiting_approval open')
    expect(approvalOpenResult.ok).toBe(true)
    expect(approvalOpen.calls.some(call => call.method === 'prompt')).toBe(true)
  })

  it('replace detects the end of the very first turn when no turn has ended yet', async () => {
    const h = localHarness({ stateLatch: 'running', idleAfterCancel: true, omitLastTurnEnd: true })
    const result = await runTool(h.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'new', mode: 'replace' }, h.exec, 'replace first turn')
    expect(result.ok).toBe(true)
    expect(h.calls.some(call => call.method === 'prompt')).toBe(true)
  })

  it('replace refuses before cancelling when a capability or route is invalid', async () => {
    const noSwitch = localHarness({ capabilities: ['state-latch', 'session-discovery', 'transcript-tail', 'session-attach', 'bounded-follow', 'prompt-steer'] })
    const refused = await runTool(noSwitch.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'x', mode: 'replace', provider: 'p', model: 'm' }, noSwitch.exec, 'replace no model-switch')
    expect(refused).toMatchObject({ ok: false, error: { code: 'peer/capability-missing' } })
    expect(noSwitch.calls.some(call => call.method === 'cancel')).toBe(false)
    expect(noSwitch.calls.some(call => call.method === 'prompt')).toBe(false)

    const badRoute = localHarness()
    const invalid = await runTool(badRoute.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'x', mode: 'replace', provider: 'p' }, badRoute.exec, 'replace invalid route')
    expect(invalid.ok).toBe(false)
    expect(badRoute.calls.some(call => call.method === 'cancel')).toBe(false)

    const noSteer = localHarness({ capabilities: ['state-latch', 'session-discovery', 'transcript-tail', 'session-attach', 'bounded-follow'] })
    const steer = await runTool(noSteer.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'x', mode: 'steer' }, noSteer.exec, 'steer unsupported')
    expect(steer).toMatchObject({ ok: false, error: { code: 'peer/capability-missing' } })
    expect(noSteer.calls.some(call => call.method === 'cancel')).toBe(false)
    expect(noSteer.calls.some(call => call.method === 'prompt')).toBe(false)
  })

  it('replace retry with the same requestId does not cancel the task it started', async () => {
    const h = localHarness({ receiptFound: true, stateLatch: 'running' })
    const retried = await runTool(h.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'x', mode: 'replace', requestId: 'req-1' }, h.exec, 'replace retry')
    expect(retried.ok).toBe(true)
    expect(h.calls.some(call => call.method === 'cancel')).toBe(false)
    const prompt = h.calls.find(call => call.method === 'prompt')!.args[0] as Record<string, unknown>
    expect(prompt.requestId).toBe('req-1')
  })

  it('refuses a route on a busy chat before sending, and supports chain-only routes', async () => {
    const busy = localHarness({ stateLatch: 'running' })
    const refused = await runTool(busy.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'x', provider: 'p', model: 'm' }, busy.exec, 'route busy')
    expect(refused.ok).toBe(false)
    expect(String((refused.error as Record<string, unknown>).message)).toContain('idle')
    expect(busy.calls.some(call => call.method === 'selectModel')).toBe(false)
    expect(busy.calls.some(call => call.method === 'prompt')).toBe(false)

    const chain = localHarness({ stateLatch: 'idle' })
    const chained = await runTool(chain.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'x', chain: 'free' }, chain.exec, 'chain-only route')
    expect(chained.ok).toBe(true)
    const select = chain.calls.find(call => call.method === 'selectModel')!.args[0] as Record<string, unknown>
    expect(select).toMatchObject({ provider: '', model: '', chain: 'free' })
    expect(chain.calls.some(call => call.method === 'prompt')).toBe(true)

    const effortOnly = localHarness({ stateLatch: 'idle' })
    const effort = await runTool(effortOnly.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'x', reasoningEffort: 'high' }, effortOnly.exec, 'effort-only route')
    expect(effort.ok).toBe(false)
    expect(effortOnly.calls.some(call => call.method === 'selectModel')).toBe(false)
    expect(effortOnly.calls.some(call => call.method === 'prompt')).toBe(false)
  })

  it('replace with a route waits for idle, then switches the model, then prompts', async () => {
    const h = localHarness({ idleAfterCancel: true, stateLatch: 'running' })
    const result = await runTool(h.tools.get('peer_ask')!, { alias: 'self', sessionId: 'sess-1', message: 'x', mode: 'replace', provider: 'p', model: 'm' }, h.exec, 'replace route')
    expect(result.ok).toBe(true)
    const cancelIndex = h.calls.findIndex(call => call.method === 'cancel')
    const selectIndex = h.calls.findIndex(call => call.method === 'selectModel')
    const promptIndex = h.calls.findIndex(call => call.method === 'prompt')
    expect(cancelIndex).toBeGreaterThanOrEqual(0)
    expect(selectIndex).toBeGreaterThan(cancelIndex)
    expect(promptIndex).toBeGreaterThan(selectIndex)
  })

  it('dispatches to an existing session with a mode and route, and checks it exists first', async () => {
    const h = localHarness({ stateLatch: 'idle' })
    const dispatched = await runTool(h.tools.get('peer_dispatch')!, {
      device: 'self', sessionId: 'sess-1', task: 'continue', mode: 'steer', provider: 'p', model: 'm', reasoningEffort: 'high',
    }, h.exec, 'dispatch existing')
    expect(dispatched).toMatchObject({ ok: true, sessionId: 'sess-1' })
    for (let i = 0; i < 100 && !h.calls.some(call => call.method === 'prompt'); i += 1) await new Promise(resolve => setTimeout(resolve, 5))
    const prompt = h.calls.filter(call => call.method === 'prompt').at(-1)?.args[0] as Record<string, unknown>
    expect(prompt.mode).toBe('steer')
    const select = h.calls.filter(call => call.method === 'selectModel').at(-1)?.args[0] as Record<string, unknown>
    expect(select).toMatchObject({ provider: 'p', model: 'm', reasoningEffort: 'high' })
    expect(h.calls.some(call => call.method === 'create')).toBe(false)
  })
})
