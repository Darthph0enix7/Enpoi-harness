import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PeerPairingsStore } from '../src/pairings.ts'
import type { NeedsUserPolicy } from '../src/approval-policy.ts'
import { PeerAskRegistry } from '../src/registry.ts'
import { PeerApprovalsService } from '../src/remote-exec/approvals.ts'
import type { PeerApprovalHostResult } from '../src/remote-exec/types.ts'

const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface FakeSession {
  readonly id: SessionId
  readonly header: { readonly parentSession?: SessionId; readonly cwd?: string }
  readonly ownEvents: () => readonly { readonly type?: string; readonly data?: unknown }[]
}

function fakeAgent(id: string, options: {
  readonly cwd?: string
  readonly requester?: 'user' | 'agent'
  readonly device?: string
  readonly callerSessionId?: string
} = {}): Agent {
  const events = options.requester === 'agent'
    ? [{
      type: 'user/message',
      data: {
        source: {
          kind: 'user',
          participant: {
            kind: 'peer',
            name: 'jarvis',
            device: options.device ?? 'laptop',
            label: options.device ?? 'laptop',
            ...(options.callerSessionId === undefined ? {} : { sessionId: options.callerSessionId }),
          },
        },
      },
    }]
    : [{ type: 'user/message', data: { source: { kind: 'user' } } }]
  const session: FakeSession = {
    id: id as SessionId,
    header: options.cwd === undefined ? {} : { cwd: options.cwd },
    ownEvents: () => events,
  }
  return { id: id as SessionId, session } as unknown as Agent
}

function harness(options: {
  readonly pairings?: string
  readonly needsUserPolicy?: NeedsUserPolicy
  readonly parkTimeoutMs?: number
  readonly maxCount?: number
  readonly maxBytes?: number
  readonly maxRecordBytes?: number
} = {}): {
  ctx: Context
  registry: PeerAskRegistry
  store: PeerPairingsStore
  agents: Map<SessionId, Agent>
  approvals: PeerApprovalsService
  root: string
} {
  const root = mkdtempSync(join(tmpdir(), 'peer-session-approvals-'))
  roots.push(root)
  const pairingsPath = join(root, 'pairings.yaml')
  writeFileSync(pairingsPath, options.pairings ?? [
    'version: 1',
    'device: serverlocal',
    'pairings: []',
  ].join('\n'))
  const ctx = new Context()
  contexts.push(ctx)
  const agents = new Map<SessionId, Agent>()
  ctx.provide('agents', {
    get: (id: SessionId) => agents.get(id),
    isOwnedBy: () => false,
  } as never)
  ctx.provide('sessionQuery', {
    observeSession: async (id: SessionId) => {
      const agent = agents.get(id)
      if (agent === undefined) throw new Error(`no session ${String(id)}`)
      return {
        header: (agent.session as unknown as { header: object }).header,
        cursor: -1,
        events: [],
        [Symbol.dispose]: () => {},
      }
    },
  } as never)
  const store = new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'))
  const registry = new PeerAskRegistry(ctx, store, {
    path: join(root, 'peer-asks.json'), instanceId: 'test',
    maxCount: options.maxCount ?? 16,
    maxBytes: options.maxBytes ?? 16384,
    maxRecordBytes: options.maxRecordBytes ?? 8192,
    maxRequestIdLength: 256,
    ...(options.parkTimeoutMs === undefined ? {} : { parkTimeoutMs: options.parkTimeoutMs }),
    ...(options.needsUserPolicy === undefined ? {} : { needsUserPolicy: options.needsUserPolicy }),
  })
  registry.install()
  Object.defineProperty(ctx, 'invocation', {
    configurable: true,
    value: { peer: { principal: { kind: 'owner' } } },
  })
  const approvals = new PeerApprovalsService(ctx, {
    sessionAsks: registry,
    deviceName: () => 'serverlocal',
  })
  return { ctx, registry, store, agents, approvals, root }
}

function approvalRequest(
  agent: Agent,
  extra: Record<string, unknown> = {},
): ApprovalRequestEvent {
  return { agent, toolName: 'bash', ...extra }
}

function resolvedFor(store: PeerPairingsStore, alias: string, sessionId: string) {
  const pairing = store.list().find(candidate => candidate.alias === alias)!
  return { pairing, sessionId: sessionId as SessionId, exposure: pairing.exposure, debug: pairing.debug === true, device: pairing.peer }
}

const FULL_ACCESS = [
  'version: 1',
  'device: serverlocal',
  'pairings:',
  '  - alias: laptop',
  '    peer: laptop-device',
  '    exposure: debug',
  '    localPairId: local-device',
  '    sessionAccess: all',
  '    create: {}',
  '    insecure: true',
  '  - alias: phone',
  '    peer: phone-device',
  '    exposure: answer-only',
  '    localPairId: local-device',
  '    create: {}',
  '    insecure: true',
].join('\n')

describe('session asks for the owner and the requesting agent', () => {
  it('mints an ask for a same-host agent chat with no pairing, classifies needsUser, and lets the owner answer', async () => {
    const { ctx, registry, agents, approvals } = harness()
    const agent = fakeAgent('chat-1', { cwd: '/home/adam/project', requester: 'agent', device: 'self', callerSessionId: 'caller-1' })
    agents.set(agent.id, agent)
    const pending = ctx.waterfall(
      scopeTarget(agent, agent),
      'approval/request',
      approvalRequest(agent, { callId: 'call-1', reason: 'bash needs approval' }),
      () => new Promise<ApprovalOutcome>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    const asks = registry.pendingAll()
    expect(asks).toHaveLength(1)
    expect(asks[0]).toMatchObject({
      kind: 'approval',
      sessionId: 'chat-1',
      alias: 'self',
      requester: { kind: 'agent', device: 'self', sessionId: 'caller-1' },
      needsUser: false,
    })
    const listed = approvals.list().approvals
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      askId: asks[0]!.askId,
      kind: 'approval',
      caller: 'serverlocal',
      sessionId: 'chat-1',
      requester: { kind: 'agent', device: 'self', sessionId: 'caller-1' },
      needsUser: false,
      source: 'local',
    })
    expect(approvals.answer({ askId: asks[0]!.askId, outcome: 'allowed-once' })).toEqual({ accepted: true, askId: asks[0]!.askId })
    await expect(pending).resolves.toBe('allowed-once')
    expect(approvals.list().approvals).toHaveLength(0)
    // First answer wins: a second owner answer is refused.
    expect(approvals.answer({ askId: asks[0]!.askId, outcome: 'rejected' })).toEqual({ accepted: false, askId: asks[0]!.askId })
  })

  it('carries the full redacted command, path, and working folder on session asks', async () => {
    const { ctx, registry, agents, approvals } = harness()
    const agent = fakeAgent('chat-detail', { cwd: '/home/adam/project', requester: 'agent', device: 'self' })
    agents.set(agent.id, agent)
    ;(agent.session as unknown as { ownEvents: () => unknown[] }).ownEvents = () => [
      { type: 'user/message', data: { source: { kind: 'user', participant: { kind: 'peer', name: 'jarvis', device: 'self', label: 'self' } } } },
      { type: 'tool/call', data: { callId: 'call-bash', name: 'bash', arguments: '{"command":"rm -rf /tmp/example"}' } },
      { type: 'tool/call', data: { callId: 'call-write', name: 'write', arguments: '{"path":"/home/adam/project/out.txt"}' } },
    ]
    const bashPending = ctx.waterfall(
      scopeTarget(agent, agent),
      'approval/request',
      approvalRequest(agent, { callId: 'call-bash', reason: 'bash needs approval' }),
      () => new Promise<ApprovalOutcome>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    const bashAsk = approvals.list().approvals.find(item => item.toolName === 'bash')
    expect(bashAsk).toMatchObject({
      command: 'rm -rf /tmp/example',
      cwd: '/home/adam/project',
      summary: 'bash: rm -rf /tmp/example',
    })
    expect(registry.pendingAll()[0]).toMatchObject({
      command: 'rm -rf /tmp/example',
      cwd: '/home/adam/project',
    })
    approvals.answer({ askId: bashAsk!.askId, outcome: 'allowed-once' })
    await expect(bashPending).resolves.toBe('allowed-once')
    const writePending = ctx.waterfall(
      scopeTarget(agent, agent),
      'approval/request',
      approvalRequest(agent, { toolName: 'write', callId: 'call-write', reason: 'write needs approval' }),
      () => new Promise<ApprovalOutcome>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    const writeAsk = approvals.list().approvals.find(item => item.toolName === 'write')
    expect(writeAsk).toMatchObject({
      path: '/home/adam/project/out.txt',
      cwd: '/home/adam/project',
    })
    approvals.answer({ askId: writeAsk!.askId, outcome: 'allowed-once' })
    await expect(writePending).resolves.toBe('allowed-once')
  })

  it('refuses an agent answer to a needsUser request unless userConfirmed is true, and records it', async () => {
    const { ctx, registry, store, agents, root } = harness({ pairings: FULL_ACCESS })
    const agent = fakeAgent('chat-2', { cwd: '/home/adam/project', requester: 'agent', device: 'laptop' })
    agents.set(agent.id, agent)
    // Seed a destructive tool call so the classifier sees the command.
    ;(agent.session as unknown as { ownEvents: () => unknown[] }).ownEvents = () => [
      { type: 'user/message', data: { source: { kind: 'user', participant: { kind: 'peer', name: 'jarvis', device: 'laptop', label: 'laptop' } } } },
      { type: 'tool/call', data: { callId: 'call-rm', name: 'bash', arguments: '{"command":"rm -rf /"}' } },
    ]
    const pending = ctx.waterfall(
      scopeTarget(agent, agent),
      'approval/request',
      approvalRequest(agent, { callId: 'call-rm', reason: 'bash needs approval' }),
      () => new Promise<ApprovalOutcome>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    const ask = registry.pendingAll()[0]!
    expect(ask.needsUser).toBe(true)
    expect(ask.needsUserReason).toContain('destructive')
    const resolved = resolvedFor(store, 'laptop', 'chat-2')
    let refusal: unknown
    try {
      registry.answer(resolved, ask.askId, { kind: 'approval', outcome: 'allowed-once' }, 'req-1' as never, { kind: 'peer', name: 'jarvis', device: 'laptop-device' })
    } catch (error) { refusal = error }
    expect(refusal).toMatchObject({ code: 'peer/forbidden', details: { reason: 'needs-user' } })
    const accepted = registry.answer(
      resolved, ask.askId, { kind: 'approval', outcome: 'allowed-once' }, 'req-2' as never,
      { kind: 'peer', name: 'jarvis', device: 'laptop-device' }, { userConfirmed: true },
    )
    expect(accepted.accepted).toBe(true)
    await expect(pending).resolves.toBe('allowed-once')
    const journal = JSON.parse(readFileSync(join(root, 'peer-asks.json'), 'utf8')) as { asks: Array<{ askId: string; answeredBy?: { userConfirmed?: boolean; actor?: { name?: string } } }> }
    const stored = journal.asks.find(item => item.askId === ask.askId)
    expect(stored?.answeredBy?.userConfirmed).toBe(true)
    expect(stored?.answeredBy?.actor?.name).toBe('jarvis')
  })

  it('lets a full-access pairing list and answer another chat ask, and refuses a restricted pairing', async () => {
    const { ctx, registry, store, agents } = harness({ pairings: FULL_ACCESS })
    const agent = fakeAgent('chat-3', { cwd: '/home/adam/project', requester: 'user' })
    agents.set(agent.id, agent)
    const pending = ctx.waterfall(
      scopeTarget(agent, agent),
      'approval/request',
      approvalRequest(agent, { reason: 'bash needs approval' }),
      () => new Promise<ApprovalOutcome>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    const ask = registry.pendingAll()[0]!
    expect(ask.requester).toEqual({ kind: 'user' })
    // The full-access pairing resolves the session and may answer it.
    const full = resolvedFor(store, 'laptop', 'chat-3')
    expect(full.pairing.alias).toBe('laptop')
    const accepted = registry.answer(full, ask.askId, { kind: 'approval', outcome: 'rejected' }, 'req-full' as never, { kind: 'peer', name: 'owner', device: 'laptop-device' }, { userConfirmed: true })
    expect(accepted.accepted).toBe(true)
    await expect(pending).resolves.toBe('rejected')
  })

  it('refuses a restricted pairing answering an ask minted for another chat', async () => {
    const { ctx, registry, store, agents } = harness({ pairings: FULL_ACCESS })
    const agent = fakeAgent('chat-4', { cwd: '/home/adam/project', requester: 'agent', device: 'laptop' })
    agents.set(agent.id, agent)
    const pending = ctx.waterfall(
      scopeTarget(agent, agent),
      'approval/request',
      approvalRequest(agent, { reason: 'bash needs approval' }),
      () => new Promise<ApprovalOutcome>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    const ask = registry.pendingAll()[0]!
    // The restricted phone pairing resolves the session (sessionAccess all by
    // default) but is not full-access, so it cannot answer another chat's ask.
    const restricted = resolvedFor(store, 'phone', 'chat-4')
    expect(restricted.pairing.alias).toBe('phone')
    let refusal: unknown
    try {
      registry.answer(restricted, ask.askId, { kind: 'approval', outcome: 'allowed-once' }, 'req-phone' as never, { kind: 'peer', name: 'phone', device: 'phone-device' })
    } catch (error) { refusal = error }
    expect(refusal).toMatchObject({ code: 'peer/forbidden' })
    // The owner can still answer.
    expect(registry.answerByOwner(ask.askId, { kind: 'approval', outcome: 'allowed-once' }, { kind: 'human', name: 'owner' })).toBe(true)
    await expect(pending).resolves.toBe('allowed-once')
  })

  it('expires pending asks when their pairing is removed', async () => {
    const bound = [
      'version: 1',
      'device: serverlocal',
      'pairings:',
      '  - alias: laptop',
      '    peer: laptop-device',
      '    exposure: debug',
      '    localPairId: local-device',
      '    sessionAccess: all',
      '    sessionId: chat-5',
      '    insecure: true',
    ].join('\n')
    const { ctx, registry, agents } = harness({ pairings: bound })
    const agent = fakeAgent('chat-5', { cwd: '/home/adam/project', requester: 'agent', device: 'laptop' })
    agents.set(agent.id, agent)
    const pending = ctx.waterfall(
      scopeTarget(agent, agent),
      'approval/request',
      approvalRequest(agent, { reason: 'bash needs approval' }),
      () => new Promise<ApprovalOutcome>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(registry.pendingAll()).toHaveLength(1)
    ctx.emit('connections/pair-removed' as never, { deviceId: 'laptop-device' } as never)
    await expect(pending).resolves.toBe('unavailable')
    expect(registry.pendingAll()).toHaveLength(0)
  })

  it('aggregates remote owner asks, keeps the cached card while offline, and forwards the answer', async () => {
    const { ctx, approvals } = harness()
    const remoteAsk = {
      askId: 'remote-1',
      kind: 'approval' as const,
      caller: 'alpha',
      createdAt: 1,
      sessionId: 'chat-remote',
      device: 'alpha',
      requester: { kind: 'agent' as const, device: 'beta' },
      needsUser: true,
      needsUserReason: 'destructive command: deletion',
      toolName: 'bash',
      reason: 'bash needs approval',
      source: 'remote' as const,
      host: 'alpha',
      deviceId: 'alpha-device',
    }
    const listPeerApprovals = vi.fn()
      .mockResolvedValueOnce([{ deviceId: 'alpha-device', host: 'alpha', outcome: 'answered', approvals: [remoteAsk] }])
      .mockResolvedValueOnce([{ deviceId: 'alpha-device', host: 'alpha', outcome: 'offline' }])
      .mockResolvedValueOnce([{ deviceId: 'alpha-device', host: 'alpha', outcome: 'answered', approvals: [] }])
    const answerPeerApproval = vi.fn(async () => ({ accepted: true, askId: 'remote-1' }))
    ctx.provide('connectionsService', {
      hasFullAccessPairs: () => true,
      listPeerApprovals,
      answerPeerApproval,
    } as never)
    const first = await approvals.listAll()
    expect(first.approvals).toEqual([])
    await vi.waitFor(() => { expect(approvals.list().approvals).toEqual([remoteAsk]) })
    await new Promise(resolve => setTimeout(resolve, 0))
    // Offline: the cached card stays and is marked offline.
    const offline = await approvals.listAll()
    expect(offline.approvals).toEqual([remoteAsk])
    await vi.waitFor(() => { expect(approvals.list().approvals).toEqual([{ ...remoteAsk, offline: true }]) })
    await new Promise(resolve => setTimeout(resolve, 0))
    // The owner answers on this device; the answer is forwarded to the owning host.
    const answered = await approvals.answerAll({ askId: 'remote-1', outcome: 'allowed-once' })
    expect(answered).toEqual({ accepted: true, askId: 'remote-1' })
    expect(answerPeerApproval).toHaveBeenCalledWith({
      askId: 'remote-1', outcome: 'allowed-once', sessionId: 'chat-remote', deviceId: 'alpha-device', host: 'alpha',
    })
    // Back online with no pending ask: the card is gone.
    const after = await approvals.listAll()
    expect(after.approvals).toEqual([])
    await vi.waitFor(() => { expect(listPeerApprovals).toHaveBeenCalledTimes(3) })
  })

  it('drops a host cards on a refusal, an unsupported host, or a removed pair', async () => {
    const { ctx, approvals } = harness()
    const remoteAsk = {
      askId: 'remote-2',
      kind: 'approval' as const,
      caller: 'alpha',
      createdAt: 1,
      sessionId: 'chat-remote',
      device: 'alpha',
      source: 'remote' as const,
      host: 'alpha',
      deviceId: 'alpha-device',
    }
    const listPeerApprovals = vi.fn()
      .mockResolvedValueOnce([{ deviceId: 'alpha-device', host: 'alpha', outcome: 'answered', approvals: [remoteAsk] }])
      .mockResolvedValueOnce([{ deviceId: 'alpha-device', host: 'alpha', outcome: 'refused' }])
      .mockResolvedValueOnce([{ deviceId: 'alpha-device', host: 'alpha', outcome: 'answered', approvals: [remoteAsk] }])
      .mockResolvedValueOnce([{ deviceId: 'alpha-device', host: 'alpha', outcome: 'unsupported' }])
      .mockResolvedValueOnce([{ deviceId: 'alpha-device', host: 'alpha', outcome: 'answered', approvals: [remoteAsk] }])
      .mockResolvedValueOnce([])
    ctx.provide('connectionsService', {
      hasFullAccessPairs: () => true,
      listPeerApprovals,
      answerPeerApproval: vi.fn(),
    } as never)
    const refresh = async (calls: number, expected: readonly unknown[]): Promise<void> => {
      await approvals.listAll()
      await vi.waitFor(() => { expect(listPeerApprovals).toHaveBeenCalledTimes(calls) })
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(approvals.list().approvals).toEqual(expected)
    }
    await refresh(1, [remoteAsk])
    await refresh(2, [])
    await refresh(3, [remoteAsk])
    await refresh(4, [])
    await refresh(5, [remoteAsk])
    await refresh(6, [])
  })

  it('returns local and cached cards immediately while a slow remote refresh runs in the background', async () => {
    const { ctx, approvals } = harness()
    const deferred = Promise.withResolvers<readonly PeerApprovalHostResult[]>()
    const listPeerApprovals = vi.fn(() => deferred.promise)
    ctx.provide('connectionsService', {
      hasFullAccessPairs: () => true,
      listPeerApprovals,
      answerPeerApproval: vi.fn(),
    } as never)
    const changed = vi.fn()
    ctx.on('peer-approvals/changed', changed)
    const started = Date.now()
    const result = await approvals.listAll()
    expect(Date.now() - started).toBeLessThan(100)
    expect(result.approvals).toEqual([])
    expect(listPeerApprovals).toHaveBeenCalledTimes(1)
    const remoteAsk = {
      askId: 'remote-slow', kind: 'approval' as const, caller: 'alpha', createdAt: 1,
      sessionId: 'chat-remote', device: 'alpha', source: 'remote' as const,
      host: 'alpha', deviceId: 'alpha-device',
    }
    deferred.resolve([{ deviceId: 'alpha-device', host: 'alpha', outcome: 'answered', approvals: [remoteAsk] }])
    await vi.waitFor(() => { expect(approvals.list().approvals).toEqual([remoteAsk]) })
    expect(changed).toHaveBeenCalled()
  })

  it('stops the remote watch after 60 s without a list even when cards are cached, and resumes on the next list', async () => {
    vi.useFakeTimers()
    const { ctx, approvals } = harness()
    const remoteAsk = {
      askId: 'remote-watch', kind: 'approval' as const, caller: 'alpha', createdAt: 1,
      sessionId: 'chat-remote', device: 'alpha', source: 'remote' as const,
      host: 'alpha', deviceId: 'alpha-device',
    }
    const listPeerApprovals = vi.fn(async () => [
      { deviceId: 'alpha-device', host: 'alpha', outcome: 'answered' as const, approvals: [remoteAsk] },
    ])
    ctx.provide('connectionsService', {
      hasFullAccessPairs: () => true,
      listPeerApprovals,
      answerPeerApproval: vi.fn(),
    } as never)
    await approvals.listAll()
    await vi.advanceTimersByTimeAsync(0)
    expect(approvals.list().approvals).toEqual([remoteAsk])
    const afterList = listPeerApprovals.mock.calls.length
    await vi.advanceTimersByTimeAsync(1_000)
    expect(listPeerApprovals.mock.calls.length).toBeGreaterThan(afterList)
    await vi.advanceTimersByTimeAsync(60_000)
    const afterStop = listPeerApprovals.mock.calls.length
    await vi.advanceTimersByTimeAsync(30_000)
    expect(listPeerApprovals.mock.calls.length).toBe(afterStop)
    await approvals.listAll()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(listPeerApprovals.mock.calls.length).toBeGreaterThan(afterStop)
  })

  it('stops the remote watch after 60 s without a list when no cards are cached', async () => {
    vi.useFakeTimers()
    const { ctx, approvals } = harness()
    const listPeerApprovals = vi.fn(async () => [])
    ctx.provide('connectionsService', {
      hasFullAccessPairs: () => true,
      listPeerApprovals,
      answerPeerApproval: vi.fn(),
    } as never)
    await approvals.listAll()
    await vi.advanceTimersByTimeAsync(0)
    const afterList = listPeerApprovals.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    const afterStop = listPeerApprovals.mock.calls.length
    expect(afterStop).toBeGreaterThan(afterList)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(listPeerApprovals.mock.calls.length).toBe(afterStop)
  })

  it('drops only the mirrored card on park timeout for a human-started chat and keeps waiting locally', async () => {
    const { ctx, registry, agents } = harness({ pairings: FULL_ACCESS, parkTimeoutMs: 20 })
    const agent = fakeAgent('chat-human-park', { cwd: '/home/adam/project', requester: 'user' })
    agents.set(agent.id, agent)
    const local = Promise.withResolvers<ApprovalOutcome>()
    const pending = ctx.waterfall(
      scopeTarget(agent, agent),
      'approval/request',
      approvalRequest(agent, { reason: 'bash needs approval' }),
      () => local.promise,
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(registry.pendingAll()).toHaveLength(1)
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(registry.pendingAll()).toHaveLength(0)
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    local.resolve('allowed-once')
    await expect(pending).resolves.toBe('allowed-once')
  })

  it('keeps today expiry on park timeout for an agent-started chat', async () => {
    const { ctx, registry, agents } = harness({ pairings: FULL_ACCESS, parkTimeoutMs: 20 })
    const agent = fakeAgent('chat-agent-park', { cwd: '/home/adam/project', requester: 'agent', device: 'laptop' })
    agents.set(agent.id, agent)
    const pending = ctx.waterfall(
      scopeTarget(agent, agent),
      'approval/request',
      approvalRequest(agent, { reason: 'bash needs approval' }),
      () => new Promise<ApprovalOutcome>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(registry.pendingAll()).toHaveLength(1)
    await expect(pending).resolves.toBe('unavailable')
    expect(registry.pendingAll()).toHaveLength(0)
  })

  it('keeps a human-started card and keeps waiting locally when its pair is removed', async () => {
    const bound = [
      'version: 1',
      'device: serverlocal',
      'pairings:',
      '  - alias: laptop',
      '    peer: laptop-device',
      '    exposure: debug',
      '    localPairId: local-device',
      '    sessionAccess: all',
      '    sessionId: chat-human-remove',
      '    insecure: true',
    ].join('\n')
    const { ctx, registry, agents } = harness({ pairings: bound })
    const agent = fakeAgent('chat-human-remove', { cwd: '/home/adam/project', requester: 'user' })
    agents.set(agent.id, agent)
    const local = Promise.withResolvers<ApprovalOutcome>()
    const pending = ctx.waterfall(
      scopeTarget(agent, agent),
      'approval/request',
      approvalRequest(agent, { reason: 'bash needs approval' }),
      () => local.promise,
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(registry.pendingAll()).toHaveLength(1)
    ctx.emit('connections/pair-removed' as never, { deviceId: 'laptop-device' } as never)
    expect(registry.pendingAll()).toHaveLength(1)
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    local.resolve('allowed-once')
    await expect(pending).resolves.toBe('allowed-once')
  })

  it('keeps a human-started mirrored card for other owner devices when one pair is removed', async () => {
    const boundWithOther = [
      'version: 1',
      'device: serverlocal',
      'pairings:',
      '  - alias: laptop',
      '    peer: laptop-device',
      '    exposure: debug',
      '    localPairId: local-device',
      '    sessionAccess: all',
      '    sessionId: chat-human-remove',
      '    insecure: true',
      '  - alias: tablet',
      '    peer: tablet-device',
      '    exposure: debug',
      '    localPairId: local-device',
      '    sessionAccess: all',
      '    insecure: true',
    ].join('\n')
    const { ctx, registry, store, agents } = harness({ pairings: boundWithOther })
    const agent = fakeAgent('chat-human-remove', { cwd: '/home/adam/project', requester: 'user' })
    agents.set(agent.id, agent)
    const pending = ctx.waterfall(
      scopeTarget(agent, agent),
      'approval/request',
      approvalRequest(agent, { reason: 'bash needs approval' }),
      () => new Promise<ApprovalOutcome>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    const ask = registry.pendingAll()[0]!
    ctx.emit('connections/pair-removed' as never, { deviceId: 'laptop-device' } as never)
    expect(registry.pendingAll()).toHaveLength(1)
    const tablet = resolvedFor(store, 'tablet', 'chat-human-remove')
    const accepted = registry.answer(
      tablet, ask.askId, { kind: 'approval', outcome: 'allowed-once' }, 'req-tablet' as never,
      { kind: 'peer', name: 'owner', device: 'tablet-device' }, { userConfirmed: true },
    )
    expect(accepted.accepted).toBe(true)
    await expect(pending).resolves.toBe('allowed-once')
  })

  it('keeps waiting locally when the journal is full for a human-started chat', async () => {
    const { ctx, registry, agents } = harness({ pairings: FULL_ACCESS, maxCount: 1 })
    const filler = fakeAgent('chat-filler', { cwd: '/home/adam/project', requester: 'agent', device: 'laptop' })
    agents.set(filler.id, filler)
    const fillerPending = ctx.waterfall(
      scopeTarget(filler, filler),
      'approval/request',
      approvalRequest(filler, { reason: 'bash needs approval' }),
      () => new Promise<ApprovalOutcome>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(registry.pendingAll()).toHaveLength(1)
    const human = fakeAgent('chat-human-full', { cwd: '/home/adam/project', requester: 'user' })
    agents.set(human.id, human)
    const local = Promise.withResolvers<ApprovalOutcome>()
    const pending = ctx.waterfall(
      scopeTarget(human, human),
      'approval/request',
      approvalRequest(human, { reason: 'bash needs approval' }),
      () => local.promise,
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(registry.pendingAll()).toHaveLength(1)
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    local.resolve('allowed-once')
    await expect(pending).resolves.toBe('allowed-once')
    void fillerPending.catch(() => undefined)
  })

  it('keeps waiting locally when the journal is unavailable for a human-started chat', async () => {
    const { ctx, registry, agents } = harness({ pairings: FULL_ACCESS, maxBytes: 1 })
    const agent = fakeAgent('chat-human-unavailable', { cwd: '/home/adam/project', requester: 'user' })
    agents.set(agent.id, agent)
    const local = Promise.withResolvers<ApprovalOutcome>()
    const pending = ctx.waterfall(
      scopeTarget(agent, agent),
      'approval/request',
      approvalRequest(agent, { reason: 'bash needs approval' }),
      () => local.promise,
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(registry.pendingAll()).toHaveLength(0)
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    local.resolve('allowed-once')
    await expect(pending).resolves.toBe('allowed-once')
  })

  it('keeps waiting locally when a human-started question exceeds maxRecordBytes', async () => {
    const { ctx, registry, agents } = harness({ pairings: FULL_ACCESS, maxRecordBytes: 64 })
    const agent = fakeAgent('chat-human-question', { cwd: '/home/adam/project', requester: 'user' })
    agents.set(agent.id, agent)
    const local = Promise.withResolvers<AskUserQuestionAnswer>()
    const pending = ctx.waterfall(
      scopeTarget(agent, agent),
      'user-questions/request',
      {
        agent,
        questions: [{ id: 'q1', question: 'x'.repeat(200), options: [{ label: 'yes' }] }],
      } as never,
      () => local.promise,
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(registry.pendingAll()).toHaveLength(0)
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    local.resolve({ answers: [{ id: 'q1', selected: ['yes'] }] })
    await expect(pending).resolves.toEqual({ answers: [{ id: 'q1', selected: ['yes'] }] })
  })

  it('maps a redacted option label back to the original option for a local answer', async () => {
    const { ctx, registry, agents, approvals } = harness()
    const agent = fakeAgent('chat-redact-local', { cwd: '/home/adam/project', requester: 'agent', device: 'self' })
    agents.set(agent.id, agent)
    const pending = ctx.waterfall(
      scopeTarget(agent, agent),
      'user-questions/request',
      {
        agent,
        questions: [{
          id: 'q1',
          question: 'Which secret?',
          options: [{ label: 'Use password=hunter2' }, { label: 'Other' }],
        }],
      } as never,
      () => new Promise<never>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    const ask = registry.pendingAll()[0]!
    const view = approvals.list().approvals[0]!
    expect(view.questions?.[0]?.options?.[0]?.label).toBe('Use password=[redacted]')
    expect(view.questions?.[0]?.options?.[0]?.optionId).toBe('option-0')
    expect(approvals.answer({
      askId: ask.askId,
      answers: { answers: [{ id: 'q1', selected: ['option-0'] }] },
    })).toEqual({ accepted: true, askId: ask.askId })
    await expect(pending).resolves.toEqual({ answers: [{ id: 'q1', selected: ['Use password=hunter2'] }] })
  })

  it('maps a redacted option label back to the original option for another device and pendingFor', async () => {
    const { ctx, registry, store, agents } = harness({ pairings: FULL_ACCESS })
    const agent = fakeAgent('chat-redact-remote', { cwd: '/home/adam/project', requester: 'agent', device: 'laptop' })
    agents.set(agent.id, agent)
    const pending = ctx.waterfall(
      scopeTarget(agent, agent),
      'user-questions/request',
      {
        agent,
        questions: [{
          id: 'q1',
          question: 'Which secret?',
          options: [{ label: 'Use password=hunter2' }, { label: 'Other' }],
        }],
      } as never,
      () => new Promise<never>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    const ask = registry.pendingAll()[0]!
    const resolved = resolvedFor(store, 'laptop', 'chat-redact-remote')
    const pendingView = registry.pendingFor('chat-redact-remote' as SessionId)
    const pendingQuestion = pendingView[0]?.kind === 'question' ? pendingView[0].questions[0] : undefined
    expect(pendingQuestion?.options?.[0]?.label).toBe('Use password=[redacted]')
    expect(pendingQuestion?.options?.[0]?.optionId).toBe('option-0')
    const accepted = registry.answer(
      resolved, ask.askId,
      { kind: 'question', answer: { answers: [{ id: 'q1', selected: ['option-0'] }] } },
      'req-redact' as never,
      { kind: 'peer', name: 'owner', device: 'laptop-device' },
      { userConfirmed: true },
    )
    expect(accepted.accepted).toBe(true)
    await expect(pending).resolves.toEqual({ answers: [{ id: 'q1', selected: ['Use password=hunter2'] }] })
  })

  it('applies the pairing workspace scope when a full-access pairing answers another chat', async () => {
    const restricted = [
      'version: 1',
      'device: serverlocal',
      'pairings:',
      '  - alias: laptop',
      '    peer: laptop-device',
      '    exposure: debug',
      '    localPairId: local-device',
      '    sessionAccess: all',
      '    allowedWorkspaces:',
      '      - /home/adam/project',
      '    insecure: true',
    ].join('\n')
    const { ctx, registry, store, agents } = harness({ pairings: restricted })
    const inside = fakeAgent('chat-scope-inside', { cwd: '/home/adam/project', requester: 'agent', device: 'laptop' })
    agents.set(inside.id, inside)
    const insidePending = ctx.waterfall(
      scopeTarget(inside, inside),
      'approval/request',
      approvalRequest(inside, { reason: 'bash needs approval' }),
      () => new Promise<ApprovalOutcome>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    const insideAsk = registry.pendingAll()[0]!
    const resolved = resolvedFor(store, 'laptop', 'chat-scope-inside')
    expect(registry.answer(
      resolved, insideAsk.askId, { kind: 'approval', outcome: 'allowed-once' }, 'req-inside' as never,
      { kind: 'peer', name: 'owner', device: 'laptop-device' }, { userConfirmed: true },
    ).accepted).toBe(true)
    await expect(insidePending).resolves.toBe('allowed-once')

    for (const [id, cwd] of [['chat-scope-unknown', undefined], ['chat-scope-outside', '/home/adam/other']] as const) {
      const agent = fakeAgent(id, { ...(cwd === undefined ? {} : { cwd }), requester: 'agent', device: 'laptop' })
      agents.set(agent.id, agent)
      const pending = ctx.waterfall(
        scopeTarget(agent, agent),
        'approval/request',
        approvalRequest(agent, { reason: 'bash needs approval' }),
        () => new Promise<ApprovalOutcome>(() => { /* local chain parks */ }),
      )
      await Promise.resolve()
      await Promise.resolve()
      const ask = registry.pendingAll().find(candidate => candidate.sessionId === id)!
      const target = resolvedFor(store, 'laptop', id)
      expect(() => registry.answer(
        target, ask.askId, { kind: 'approval', outcome: 'allowed-once' }, `req-${id}` as never,
        { kind: 'peer', name: 'owner', device: 'laptop-device' }, { userConfirmed: true },
      )).toThrow(expect.objectContaining({ code: 'peer/forbidden', details: expect.objectContaining({ reason: 'workspace' }) }))
      void pending.catch(() => undefined)
    }
  })

  it('reports already-settled before needs-user for a late peer answer', async () => {
    const { ctx, registry, store, agents } = harness({ pairings: FULL_ACCESS })
    const agent = fakeAgent('chat-settled-needs', { cwd: '/home/adam/project', requester: 'agent', device: 'laptop' })
    agents.set(agent.id, agent)
    ;(agent.session as unknown as { ownEvents: () => unknown[] }).ownEvents = () => [
      { type: 'user/message', data: { source: { kind: 'user', participant: { kind: 'peer', name: 'jarvis', device: 'laptop', label: 'laptop' } } } },
      { type: 'tool/call', data: { callId: 'call-rm', name: 'bash', arguments: '{"command":"rm -rf /"}' } },
    ]
    const pending = ctx.waterfall(
      scopeTarget(agent, agent),
      'approval/request',
      approvalRequest(agent, { callId: 'call-rm', reason: 'bash needs approval' }),
      () => new Promise<ApprovalOutcome>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    const ask = registry.pendingAll()[0]!
    expect(ask.needsUser).toBe(true)
    expect(registry.answerByOwner(ask.askId, { kind: 'approval', outcome: 'allowed-once' }, { kind: 'human', name: 'owner' })).toBe(true)
    await expect(pending).resolves.toBe('allowed-once')
    const resolved = resolvedFor(store, 'laptop', 'chat-settled-needs')
    expect(() => registry.answer(
      resolved, ask.askId, { kind: 'approval', outcome: 'allowed-once' }, 'req-late' as never,
      { kind: 'peer', name: 'jarvis', device: 'laptop-device' },
    )).toThrow(expect.objectContaining({ code: 'peer/conflict', details: expect.objectContaining({ reason: 'answered-by-user' }) }))
  })

  it('reports expired before needs-user for a late peer answer', async () => {
    const { ctx, registry, store, agents } = harness({ pairings: FULL_ACCESS, parkTimeoutMs: 20 })
    const agent = fakeAgent('chat-expired-needs', { cwd: '/home/adam/project', requester: 'agent', device: 'laptop' })
    agents.set(agent.id, agent)
    ;(agent.session as unknown as { ownEvents: () => unknown[] }).ownEvents = () => [
      { type: 'user/message', data: { source: { kind: 'user', participant: { kind: 'peer', name: 'jarvis', device: 'laptop', label: 'laptop' } } } },
      { type: 'tool/call', data: { callId: 'call-rm', name: 'bash', arguments: '{"command":"rm -rf /"}' } },
    ]
    const pending = ctx.waterfall(
      scopeTarget(agent, agent),
      'approval/request',
      approvalRequest(agent, { callId: 'call-rm', reason: 'bash needs approval' }),
      () => new Promise<ApprovalOutcome>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    const ask = registry.pendingAll()[0]!
    expect(ask.needsUser).toBe(true)
    await expect(pending).resolves.toBe('unavailable')
    const resolved = resolvedFor(store, 'laptop', 'chat-expired-needs')
    expect(() => registry.answer(
      resolved, ask.askId, { kind: 'approval', outcome: 'allowed-once' }, 'req-expired' as never,
      { kind: 'peer', name: 'jarvis', device: 'laptop-device' },
    )).toThrow(expect.objectContaining({ code: 'peer/conflict', details: expect.objectContaining({ reason: 'ask-expired' }) }))
  })

  it('answers a needsUser question from the owner with structured answers', async () => {
    const { ctx, registry, agents, approvals } = harness()
    const agent = fakeAgent('chat-6', { cwd: '/home/adam/project', requester: 'agent', device: 'self' })
    agents.set(agent.id, agent)
    const pending = ctx.waterfall(
      scopeTarget(agent, agent),
      'user-questions/request',
      {
        agent,
        questions: [{ id: 'secret', question: 'What is the database password?', options: [{ label: 'one' }, { label: 'two' }] }],
      } as never,
      () => new Promise<never>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    const ask = registry.pendingAll()[0]!
    expect(ask.kind).toBe('question')
    expect(ask.needsUser).toBe(true)
    const listed = approvals.list().approvals
    expect(listed[0]).toMatchObject({ kind: 'question', needsUser: true, sessionId: 'chat-6' })
    expect(listed[0]?.questions?.[0]?.question).toContain('password')
    expect(approvals.answer({
      askId: ask.askId,
      answers: { answers: [{ id: 'secret', selected: ['two'] }] },
    })).toEqual({ accepted: true, askId: ask.askId })
    await expect(pending).resolves.toEqual({ answers: [{ id: 'secret', selected: ['two'] }] })
  })
})
