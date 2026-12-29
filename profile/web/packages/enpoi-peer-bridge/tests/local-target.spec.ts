/**
 * Local self target (doc 120 C1): the same peer tools address THIS host's
 * harness through the mounted peer service in-process (`alias: "self"` /
 * `"local"`), with no pairing entry and no network. Also covers the device
 * list in `peer_status`, the structured offline error with `lastSeen`, and the
 * `peer/session-changed` completion event the hub consumes without polling.
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { registerTools } from '../src/index.ts'
import type { PeerFollowFrame } from '../src/peer-client.ts'
import { withLosslessOutput } from './lossless-output.ts'

interface RegisteredTool {
  name: string
  description: string
  annotations?: Record<string, unknown>
  execute: (args: unknown, exec?: unknown) => Promise<Record<string, unknown>>
  output: { render: (args: unknown, value: unknown) => { text?: string }[] }
}

interface FakeServiceOptions {
  readonly offline?: boolean
}

function makeFakeService(options: FakeServiceOptions = {}) {
  const calls: { method: string; args: unknown[] }[] = []
  let currentSession = 'local-s1'
  let promptRequestId = ''
  let createdTitle: string | undefined
  let createdCwd: string | undefined
  const transcriptState = {
    status: 'idle',
    latch: 'idle',
    lastAssistantText: 'local reply',
    messages: [
      { role: 'user', text: 'local hello', turn: 1 },
      { role: 'assistant', text: 'local reply', turn: 1 },
    ],
  }
  const service = {
    pairings: { device: () => 'serverlocal' },
    handshake: (request: unknown) => {
      calls.push({ method: 'handshake', args: [request] })
      return {
        protocolVersion: 1,
        harnessVersion: 'test',
        schemaDigest: 'digest',
        methodsDigest: 'methods',
        hostDevice: 'serverlocal',
        instanceId: 'boot-local',
        capabilities: [
          'state-latch', 'session-create', 'session-discovery', 'bounded-follow', 'create-receipts',
          'transcript-tail', 'session-archive', 'stop-intent', 'session-attach', 'durable-asks',
          'ask-idempotent-answer', 'model-switch',
        ],
        pairings: [],
      }
    },
    state: (request: { target?: { kind?: string; sessionId?: string } }) => {
      calls.push({ method: 'state', args: [request] })
      if (options.offline === true) throw Object.assign(new Error('offline'), { code: 'peer/target-unreachable' })
      return {
        target: { device: 'serverlocal', sessionId: currentSession, exposure: 'debug', alias: 'self' },
        state: {
          latch: 'idle', since: 1, source: 'host-latch', activeDescendants: 0, descendantsExact: true,
          pendingAsks: [], lastTurnEnd: { turn: 1, reason: 'completed' },
        },
        cursor: 4,
      }
    },
    create: (request: Record<string, unknown>) => {
      calls.push({ method: 'create', args: [request] })
      createdTitle = typeof request.title === 'string' ? request.title : undefined
      createdCwd = typeof request.cwd === 'string' ? request.cwd : undefined
      return {
        target: { device: 'serverlocal', sessionId: currentSession, exposure: 'debug', alias: 'self' },
        created: true,
        replayed: false,
      }
    },
    attach: (request: unknown) => {
      calls.push({ method: 'attach', args: [request] })
      return {
        target: { device: 'serverlocal', sessionId: currentSession, exposure: 'debug', alias: 'self' },
        session: { sessionId: currentSession, running: false, lastActivity: 1 },
      }
    },
    prompt: (request: { requestId?: string }, signal: AbortSignal) => {
      // The real host dereferences the signal unconditionally (2.60 live P0:
      // "Cannot read properties of undefined (reading 'throwIfAborted')").
      signal.throwIfAborted()
      calls.push({ method: 'prompt', args: [request] })
      promptRequestId = typeof request.requestId === 'string' ? request.requestId : ''
      return { accepted: true, queued: true, mode: 'queue', hopCount: 1, replayed: false, payloadHash: 'p', instanceId: 'boot-local', disposition: 'queued' }
    },
    receipt: (request: unknown) => {
      calls.push({ method: 'receipt', args: [request] })
      return { found: false, replayedAcrossRestart: false, disposition: 'unknown' }
    },
    follow: (request: unknown, signal: AbortSignal): AsyncIterable<PeerFollowFrame> => {
      calls.push({ method: 'follow', args: [request, signal] })
      return (async function* () {
        yield {
          type: 'snapshot',
          target: { device: 'serverlocal', sessionId: currentSession, exposure: 'debug', alias: 'self' },
          header: { id: currentSession as never, version: 1, createdAt: 0 },
          cursor: 4 as never,
          state: {
            latch: 'idle', since: 2, source: 'host-latch', activeDescendants: 0,
            descendantsExact: true, pendingAsks: [],
          },
          records: [
            { seq: 1 as never, time: 1, type: 'turn/start', data: { turn: 1 } },
            { seq: 2 as never, time: 2, type: 'user/message', data: { source: { kind: 'user', rpcId: promptRequestId }, content: [{ type: 'text', text: 'local hello' }] } },
            { seq: 3 as never, time: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'local reply' }] } } },
            { seq: 4 as never, time: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
          ],
          hasMore: false,
        }
        yield { type: 'end', reason: 'closed' }
      })()
    },
    transcript: (request: unknown) => {
      calls.push({ method: 'transcript', args: [request] })
      return {
        target: { device: 'serverlocal', sessionId: currentSession, exposure: 'debug', alias: 'self' },
        status: transcriptState.status,
        latch: transcriptState.latch,
        lastAssistantText: transcriptState.lastAssistantText,
        messages: transcriptState.messages,
        hasMore: false,
      }
    },
    archive: (request: unknown) => {
      calls.push({ method: 'archive', args: [request] })
      return {
        target: { device: 'serverlocal', sessionId: currentSession, exposure: 'debug', alias: 'self' },
        archived: true,
      }
    },
    selectModel: (request: { provider?: string; model?: string }) => {
      calls.push({ method: 'selectModel', args: [request] })
      return { accepted: true, selected: { provider: request.provider, model: request.model }, replayed: false }
    },
    cancel: (request: unknown) => {
      calls.push({ method: 'cancel', args: [request] })
      return { accepted: true, cancelled: true }
    },
    asks: (request: unknown) => {
      calls.push({ method: 'asks', args: [request] })
      return { instanceId: 'boot-local', asks: [] }
    },
    sessions: (request: unknown) => {
      calls.push({ method: 'sessions', args: [request] })
      return {
        device: 'serverlocal',
        access: 'all',
        sessions: [{ sessionId: currentSession, workspaceTitle: 'Jarvis', running: false, lastActivity: 1, shared: false, bound: true, participants: [] }],
      }
    },
  }
  return { service, calls, transcriptState, info: () => ({ createdTitle, createdCwd }) }
}

function createLocalHarness(options: FakeServiceOptions & { readonly withService?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'peer-local-target-'))
  const pairingsPath = join(dir, 'pairings.yaml')
  writeFileSync(pairingsPath, [
    'version: 1',
    'device: serverlocal',
    'pairings:',
    '  - alias: offline',
    '    peer: deadbox',
    '    exposure: debug',
    '    endpoint: https://deadbox.example:8443',
    '',
  ].join('\n'))
  const fake = makeFakeService(options)
  const tools = new Map<string, RegisteredTool>()
  const events: { event: string; data: unknown }[] = []
  const approvalRequests: unknown[] = []
  const ctx = {
    tools: { register: (definition: RegisteredTool) => { tools.set(definition.name, withLosslessOutput(definition)); return () => {} } },
    get: (name: string) => {
      if (name === 'peerService' && options.withService !== false) return fake.service
      if (name === 'approval') return { request: async (request: unknown) => { approvalRequests.push(request); return 'allowed-once' } }
      return undefined
    },
    emit: (event: string, data: unknown) => { events.push({ event, data }) },
    logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
  } as unknown as Context
  registerTools(ctx, { pairingsPath, settleMs: 10, probeIntervalMs: 0 }, {
    fetch: async () => { throw new Error('econnrefused') },
  })
  const exec = { signal: new AbortController().signal, agent: {} }
  return { ...fake, tools, events, dir, pairingsPath, exec }
}

describe('peer local self target (doc 120 C1)', () => {
  it('creates with a title, prompts, reads status/transcript, and archives through alias self', async () => {
    const h = createLocalHarness()
    const create = await h.tools.get('peer_create')!.execute({ alias: 'self', cwd: '/tmp/work', title: 'Local work', preset: 'general' }, h.exec)
    expect(create).toMatchObject({ ok: true, sessionId: 'local-s1', created: true })
    expect(h.info().createdTitle).toBe('Local work')
    expect(h.info().createdCwd).toBe('/tmp/work')

    const ask = await h.tools.get('peer_ask')!.execute({ alias: 'self', message: 'local hello' }, h.exec)
    expect(ask).toMatchObject({ ok: true, sessionId: 'local-s1', terminal: 'completed', answer: 'local reply' })
    expect(h.calls.some(call => call.method === 'prompt')).toBe(true)

    const status = await h.tools.get('peer_status')!.execute({ alias: 'self' }, h.exec)
    expect(status).toMatchObject({ ok: true, alias: 'self', status: 'idle', lastAssistantText: 'local reply' })
    expect(status.bound).toBe(true)

    const read = await h.tools.get('peer_read')!.execute({ alias: 'self', limit: 5 }, h.exec)
    expect(read).toMatchObject({ ok: true, sessionId: 'local-s1', status: 'idle', lastAssistantText: 'local reply' })
    expect(read.messages).toHaveLength(2)

    const archive = await h.tools.get('peer_archive')!.execute({ alias: 'self' }, h.exec)
    expect(archive).toMatchObject({ ok: true, sessionId: 'local-s1', archived: true })

    // The completion event reaches the hub event stream (one per settled prompt).
    const changed = h.events.filter(event => event.event === 'peer/session-changed').map(event => event.data as Record<string, unknown>)
    expect(changed.length).toBeGreaterThanOrEqual(1)
    expect(changed.at(-1)).toMatchObject({ alias: 'self', sessionId: 'local-s1', status: 'completed', settlement: 'completed' })
  })

  it('addresses the named Session when switching, cancelling, and listing asks', async () => {
    const h = createLocalHarness()
    const target = { kind: 'session', sessionId: 'session-other' }
    const sent = (method: string) => h.calls.filter(call => call.method === method).at(-1)?.args[0]
    const switched = await h.tools.get('peer_switch_model')!.execute({ alias: 'self', sessionId: 'session-other', provider: 'vercel', model: 'm' }, h.exec)
    expect(switched).toMatchObject({ ok: true, selection: { provider: 'vercel', model: 'm' } })
    expect(sent('selectModel')).toMatchObject({ target })
    expect(await h.tools.get('peer_cancel')!.execute({ alias: 'self', sessionId: 'session-other' }, h.exec)).toMatchObject({ ok: true, cancelled: true })
    expect(sent('cancel')).toMatchObject({ target })
    expect(await h.tools.get('peer_asks')!.execute({ alias: 'self', sessionId: 'session-other' }, h.exec)).toMatchObject({ ok: true, sessionId: 'session-other' })
    expect(sent('asks')).toMatchObject({ sessionId: 'session-other' })
    expect(await h.tools.get('peer_switch_model')!.execute({ alias: 'self', provider: 'vercel', model: 'm' }, h.exec)).toMatchObject({ ok: true })
    expect(sent('selectModel')).toMatchObject({ target: { kind: 'alias', alias: 'self' } })
    expect(await h.tools.get('peer_switch_model')!.execute({ alias: 'self', sessionId: '', provider: 'vercel', model: 'm' }, h.exec)).toMatchObject({ ok: false })
  })

  it('reports waiting_for_user with the pending question through peer_read', async () => {
    const h = createLocalHarness()
    h.service.transcript = (request: unknown) => {
      h.calls.push({ method: 'transcript', args: [request] })
      return {
        target: { device: 'serverlocal', sessionId: 'local-s1', exposure: 'debug', alias: 'self' },
        status: 'waiting_for_user',
        latch: 'waiting_approval',
        lastAssistantText: 'which one?',
        pendingQuestion: { askId: 'ask-q1', questions: [{ id: 'colour', question: 'Pick a colour', options: ['red', 'blue'] }] },
        messages: [{ role: 'assistant', text: 'which one?', turn: 1 }],
        hasMore: false,
      }
    }
    const read = await h.tools.get('peer_read')!.execute({ alias: 'local' }, h.exec)
    expect(read).toMatchObject({ ok: true, status: 'waiting_for_user', latch: 'waiting_approval' })
    expect(read.pendingQuestion).toMatchObject({ askId: 'ask-q1' })
  })

  it('fails structured when the local peer service is not mounted', async () => {
    const h = createLocalHarness({ withService: false })
    const result = await h.tools.get('peer_status')!.execute({ alias: 'self' }, h.exec)
    expect(result.ok).toBe(false)
    expect((result.error as Record<string, unknown>).code).toBe('peer/unavailable')
  })

  it('lists devices with id/name/online/workspaces and a structured offline error with lastSeen', async () => {
    const h = createLocalHarness()
    const list = await h.tools.get('peer_status')!.execute({}, h.exec)
    expect(list.ok).toBe(true)
    const devices = list.devices as Record<string, unknown>[]
    expect(devices[0]).toMatchObject({ id: 'self', name: 'serverlocal', online: true, local: true })
    expect(devices[0]?.workspaces).toEqual(['Jarvis'])
    const offline = devices.find(device => device.id === 'offline')
    expect(offline).toMatchObject({ name: 'deadbox', online: false })
    expect((offline?.error as Record<string, unknown>).code).toBe('device_offline')

    const direct = await h.tools.get('peer_status')!.execute({ alias: 'offline' }, h.exec)
    expect(direct.ok).toBe(false)
    const error = direct.error as Record<string, unknown>
    expect(error.code).toBe('device_offline')
    expect(error.reason).toBe('peer/target-unreachable')
  })

  it('marks the read-only peer tools with the readOnlyHint annotation', () => {
    const h = createLocalHarness()
    for (const name of ['peer_status', 'peer_sessions', 'peer_find', 'peer_read', 'peer_asks', 'peer_result']) {
      expect(h.tools.get(name)?.annotations, name).toEqual({ readOnlyHint: true })
    }
  })
})
