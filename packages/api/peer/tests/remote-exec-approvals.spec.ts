/**
 * Shared ask, host-wide approvals page, pending/result, and mode-off behavior
 * for native remote execution.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { withPeerAuth } from '../src/host.ts'
import { PeerPairingsStore } from '../src/pairings.ts'
import { PeerApprovalsService } from '../src/remote-exec/approvals.ts'
import { installExecApprovalSeam } from '../src/remote-exec/approval.ts'
import { PeerExecService, type PeerExecServiceDeps } from '../src/remote-exec/service.ts'
import type {
  PeerExecApprovalDecision, PeerExecApprovalPage, PeerExecApprovalRequest, PeerExecStreamItem,
} from '../src/remote-exec/types.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'peer-exec-approvals-'))
  roots.push(root)
  return root
}

function writePairing(root: string, options: {
  readonly mode?: 'allow' | 'ask' | 'off'
  readonly forwardAsk?: boolean
  readonly localPairId?: string
  readonly exposure?: 'debug' | 'answer-only'
  readonly execBlock?: boolean
  readonly maxOutputBytes?: number
} = {}): PeerPairingsStore {
  const pairingsPath = join(root, 'pairings.yaml')
  const lines = [
    'version: 1',
    'device: host-b',
    'pairings:',
    '  - alias: caller',
    '    peer: host-a',
    `    exposure: ${options.exposure ?? 'answer-only'}`,
    '    insecure: true',
    ...(options.localPairId === undefined ? [] : [`    localPairId: ${options.localPairId}`]),
    '    create:',
    '      freshOnly: true',
  ]
  if (options.execBlock !== false) {
    lines.push('    exec:')
    lines.push(`      mode: ${options.mode ?? 'ask'}`)
    lines.push(`      workspaceRoots: [${root}]`)
    if (options.forwardAsk === true) lines.push('      forwardAsk: true')
    if (options.maxOutputBytes !== undefined) lines.push(`      maxOutputBytes: ${options.maxOutputBytes}`)
  }
  writeFileSync(pairingsPath, lines.join('\n'))
  return new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'), {})
}

function mount(
  root: string,
  options: Parameters<typeof writePairing>[1] = {},
  page?: PeerExecApprovalPage,
  approvalTimeoutMs?: number,
  deps: Partial<PeerExecServiceDeps> = {},
) {
  const pairings = writePairing(root, options)
  const ctx = new Context()
  contexts.push(ctx)
  if (page !== undefined) {
    ctx.provide('peerExecApprovalPage', page)
    installExecApprovalSeam(ctx)
  }
  const service = new PeerExecService(ctx, {
    pairings, home: root, auditPath: join(root, 'audit.jsonl'),
    ...(approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs }),
    ...deps,
  })
  return { ctx, pairings, service }
}

async function collect(service: PeerExecService, request: { command: string; cwd?: string }): Promise<PeerExecStreamItem[]> {
  return withPeerAuth(undefined, async () => {
    const frames: PeerExecStreamItem[] = []
    for await (const frame of service.run(request, new AbortController().signal)) frames.push(frame)
    return frames
  })
}

function deferredPage(): {
  page: PeerExecApprovalPage
  requests: Array<{ request: PeerExecApprovalRequest; resolve: (d: PeerExecApprovalDecision) => void; signal: AbortSignal }>
} {
  const requests: Array<{ request: PeerExecApprovalRequest; resolve: (d: PeerExecApprovalDecision) => void; signal: AbortSignal }> = []
  const page: PeerExecApprovalPage = {
    request: (request, signal) => new Promise<PeerExecApprovalDecision>((resolve) => {
      requests.push({ request, resolve, signal })
    }),
  }
  return { page, requests }
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 3000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = fn()
    if (value !== undefined) return value
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('shared ask across target page and calling device', () => {
  it('defaults a user-owned debug pair with no exec block to allow and forwarded asks', async () => {
    const root = tempRoot()
    const { service } = mount(root, { localPairId: 'local-id', exposure: 'debug', execBlock: false })
    const handshake = withPeerAuth(undefined, () => service.handshake({}))
    expect(handshake.mode).toBe('allow')
    expect(handshake.forwardAsk).toBe(true)
    const frames = await collect(service, { command: 'printf own-default' })
    expect(frames.some(frame => frame.type === 'stdout' && frame.data.includes('own-default'))).toBe(true)
  })

  it('offers one ask to the target page and the caller; the target page answer wins', async () => {
    const root = tempRoot()
    const { page, requests } = deferredPage()
    const { service } = mount(root, { mode: 'ask', forwardAsk: true }, page)
    const run = collect(service, { command: 'printf target-wins' })
    const request = await waitFor(() => requests[0])
    expect(request.request.askId).toBeDefined()
    const pending = withPeerAuth(undefined, () => service.pending({}))
    expect(pending.asks.map(ask => ask.askId)).toContain(request.request.askId)
    request.resolve('allowed-once')
    const frames = await run
    expect(frames.some(frame => frame.type === 'stdout' && frame.data.includes('target-wins'))).toBe(true)
    expect(withPeerAuth(undefined, () => service.pending({})).asks).toHaveLength(0)
  })

  it('lets the calling device answer and withdraws the target page', async () => {
    const root = tempRoot()
    const { page, requests } = deferredPage()
    const { service } = mount(root, { mode: 'ask', forwardAsk: true }, page)
    const run = collect(service, { command: 'printf caller-wins' })
    const request = await waitFor(() => requests[0])
    const askId = request.request.askId!
    const answer = withPeerAuth(undefined, () => service.answer({ askId, outcome: 'allowed-once' }))
    expect(answer).toEqual({ accepted: true, askId })
    const frames = await run
    expect(frames.some(frame => frame.type === 'stdout' && frame.data.includes('caller-wins'))).toBe(true)
    expect(request.signal.aborted).toBe(true)
    // A late answer is refused and the command never runs twice.
    expect(() => withPeerAuth(undefined, () => service.answer({ askId, outcome: 'rejected' })))
      .toThrow(expect.objectContaining({ code: 'peer/not-found' }) as Error)
  })

  it('keeps the ask alive when the target page is unavailable while the caller can answer', async () => {
    const root = tempRoot()
    const page: PeerExecApprovalPage = { request: async () => 'unavailable' }
    const { service } = mount(root, { mode: 'ask', forwardAsk: true }, page)
    const run = collect(service, { command: 'printf caller-after-unavailable' })
    const ask = await waitFor(() => withPeerAuth(undefined, () => service.pending({})).asks[0])
    expect(withPeerAuth(undefined, () => service.answer({ askId: ask.askId, outcome: 'allowed-once' })).accepted).toBe(true)
    const frames = await run
    expect(frames.some(frame => frame.type === 'stdout' && frame.data.includes('caller-after-unavailable'))).toBe(true)
  })

  it('ends the ask on timeout', async () => {
    const root = tempRoot()
    const { page } = deferredPage()
    const { service } = mount(root, { mode: 'ask', forwardAsk: true }, page, 50)
    const run = collect(service, { command: 'printf timeout' })
    await waitFor(() => withPeerAuth(undefined, () => service.pending({})).asks[0])
    await expect(run).rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'approval-unavailable' } })
    expect(withPeerAuth(undefined, () => service.pending({})).asks).toHaveLength(0)
  })

  it('ends the ask and refuses new calls when the mode turns off while waiting', async () => {
    const root = tempRoot()
    const { page, requests } = deferredPage()
    const { ctx, service } = mount(root, { mode: 'ask', forwardAsk: true }, page)
    const run = collect(service, { command: 'printf turned-off' })
    await waitFor(() => requests[0])
    const pairingsPath = join(root, 'pairings.yaml')
    writeFileSync(pairingsPath, readFileSync(pairingsPath, 'utf8').replace('mode: ask', 'mode: off'))
    ctx.emit('connections/pair-exec-mode', { deviceId: 'host-a', mode: 'off' })
    await expect(run).rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'exec-off' } })
    expect(withPeerAuth(undefined, () => service.pending({})).asks).toHaveLength(0)
    await expect(collect(service, { command: 'printf nope' })).rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'exec-off' } })
  })

  it('aborts a running command when the mode turns off', async () => {
    const root = tempRoot()
    const { ctx, service } = mount(root, { mode: 'allow' })
    const frames: PeerExecStreamItem[] = []
    const run = withPeerAuth(undefined, async () => {
      for await (const frame of service.run({ command: 'sleep 30' }, new AbortController().signal)) frames.push(frame)
    })
    await waitFor(() => frames.some(frame => frame.type === 'started') ? true : undefined)
    ctx.emit('connections/pair-exec-mode', { deviceId: 'host-a', mode: 'off' })
    await run
    const exit = frames.at(-1) as Extract<PeerExecStreamItem, { type: 'exit' }>
    expect(exit.cancelled).toBe(true)
  }, 15_000)

  it('keeps unary exec and fsWrite results bounded to the caller and fetchable by askId', async () => {
    const root = tempRoot()
    const { page, requests } = deferredPage()
    const { service } = mount(root, { mode: 'ask', forwardAsk: true }, page)
    const execRun = withPeerAuth(undefined, () => service.exec({ command: 'printf unary-ok' }))
    const execAsk = await waitFor(() => requests[0])
    const execAskId = execAsk.request.askId!
    expect(withPeerAuth(undefined, () => service.result({ askId: execAskId }))).toEqual({ status: 'pending' })
    expect(withPeerAuth(undefined, () => service.answer({ askId: execAskId, outcome: 'allowed-once' })).accepted).toBe(true)
    const execValue = await execRun
    expect(execValue.stdout).toBe('unary-ok')
    const stored = withPeerAuth(undefined, () => service.result({ askId: execAskId }))
    expect(stored).toMatchObject({ status: 'done', kind: 'exec', value: { stdout: 'unary-ok' } })

    const writeRun = withPeerAuth(undefined, () => service.fsWrite({ path: join(root, 'written.txt'), content: 'hello' }))
    const writeAsk = await waitFor(() => requests[1])
    const writeAskId = writeAsk.request.askId!
    expect(withPeerAuth(undefined, () => service.answer({ askId: writeAskId, outcome: 'allowed-once' })).accepted).toBe(true)
    const writeValue = await writeRun
    expect(writeValue.bytesWritten).toBe(5)
    expect(readFileSync(join(root, 'written.txt'), 'utf8')).toBe('hello')
    expect(withPeerAuth(undefined, () => service.result({ askId: writeAskId })))
      .toMatchObject({ status: 'done', kind: 'write', value: { bytesWritten: 5 } })
  })

  it('refuses another pair reading or answering an ask', async () => {
    const root = tempRoot()
    const { page, requests } = deferredPage()
    const { service } = mount(root, { mode: 'ask', forwardAsk: true }, page)
    const run = collect(service, { command: 'printf mine' })
    const request = await waitFor(() => requests[0])
    const askId = request.request.askId!
    // A second insecure pairing with a different alias.
    const pairingsPath = join(root, 'pairings.yaml')
    writeFileSync(pairingsPath, readFileSync(pairingsPath, 'utf8').replace(
      '  - alias: caller',
      '  - alias: other\n    peer: host-c\n    exposure: answer-only\n    insecure: true\n    create:\n      freshOnly: true\n    exec:\n      mode: ask\n      forwardAsk: true\n      workspaceRoots: [' + root + ']\n  - alias: caller',
    ))
    const other = withPeerAuth(undefined, () => service.pending({ alias: 'other' }))
    expect(other.asks).toHaveLength(0)
    expect(() => withPeerAuth(undefined, () => service.answer({ alias: 'other', askId, outcome: 'allowed-once' })))
      .toThrow(expect.objectContaining({ code: 'peer/forbidden' }) as Error)
    expect(() => withPeerAuth(undefined, () => service.result({ alias: 'other', askId })))
      .toThrow(expect.objectContaining({ code: 'peer/not-found' }) as Error)
    request.resolve('allowed-once')
    await run
  })
})

describe('host-wide approvals page', () => {
  it('lists, answers, sanitizes, refuses too-large, and emits pending counts', async () => {
    const root = tempRoot()
    const ctx = new Context()
    contexts.push(ctx)
    Object.defineProperty(ctx, 'invocation', {
      configurable: true,
      value: { peer: { principal: { kind: 'owner' } } },
    })
    const events: number[] = []
    ctx.on('peer-approvals/changed', (event: { pending: number }) => { events.push(event.pending) })
    const approvals = new PeerApprovalsService(ctx)
    const page = ctx.get('peerExecApprovalPage') as PeerExecApprovalPage
    expect(page).toBe(approvals.page)
    const controller = new AbortController()
    const pending = page.request({
      kind: 'exec',
      caller: { alias: 'caller', device: 'host-a', name: 'caller' },
      command: 'printf \u0007full-command',
      cwd: root,
      reason: 'peer.exec.run: printf full-command',
      askId: 'ask-1',
      createdAt: 123,
    }, controller.signal)
    expect(approvals.list()).toEqual({
      approvals: [{
        askId: 'ask-1', kind: 'exec', caller: 'caller',
        command: 'printf \\x07full-command', cwd: root, createdAt: 123,
        needsUser: false, reason: 'peer.exec.run: printf full-command', source: 'local',
      }],
    })
    expect(events.at(-1)).toBe(1)
    expect(approvals.answer({ askId: 'ask-1', outcome: 'allowed-once' })).toEqual({ accepted: true, askId: 'ask-1' })
    expect(await pending).toBe('allowed-once')
    expect(approvals.answer({ askId: 'ask-1', outcome: 'rejected' })).toEqual({ accepted: false, askId: 'ask-1' })
    expect(events.at(-1)).toBe(0)
    // Too-large is refused, never truncated.
    const tooLarge = await page.request({
      kind: 'exec',
      caller: { alias: 'caller', device: 'host-a', name: 'caller' },
      command: 'x'.repeat(64 * 1024 + 1),
      reason: 'too large',
    }, new AbortController().signal)
    expect(tooLarge).toBe('too-large')
    // A paired device cannot list or answer.
    Object.defineProperty(ctx, 'invocation', {
      configurable: true,
      value: { peer: { principal: { kind: 'peer-sealed', deviceId: 'host-a' } } },
    })
    expect(() => approvals.list()).toThrow(expect.objectContaining({ code: 'peer/forbidden' }) as Error)
    expect(() => approvals.answer({ askId: 'ask-1', outcome: 'allowed-once' }))
      .toThrow(expect.objectContaining({ code: 'peer/forbidden' }) as Error)
  })
})

describe('review fixes: one call per ask, requestId, result lifecycle, memory', () => {
  it('gives two different writes to one path separate asks and runs both', async () => {
    const root = tempRoot()
    const { page, requests } = deferredPage()
    const { service } = mount(root, { mode: 'ask', forwardAsk: true }, page)
    const path = join(root, 'same.txt')
    const first = withPeerAuth(undefined, () => service.fsWrite({ path, content: 'one' }))
    const second = withPeerAuth(undefined, () => service.fsWrite({ path, content: 'two' }))
    await waitFor(() => requests.length === 2 ? true : undefined)
    expect(requests[0]!.request.askId).not.toBe(requests[1]!.request.askId)
    requests[0]!.resolve('allowed-once')
    requests[1]!.resolve('allowed-once')
    await Promise.all([first, second])
    expect(['one', 'two']).toContain(readFileSync(path, 'utf8'))
  })

  it('does not let one caller abort reject another identical call', async () => {
    const root = tempRoot()
    const { page, requests } = deferredPage()
    const { service } = mount(root, { mode: 'ask', forwardAsk: true }, page)
    const firstController = new AbortController()
    const first = withPeerAuth(undefined, async () => {
      const frames: PeerExecStreamItem[] = []
      for await (const frame of service.run({ command: 'printf shared' }, firstController.signal)) frames.push(frame)
      return frames
    })
    await waitFor(() => requests[0])
    const second = collect(service, { command: 'printf shared' })
    await waitFor(() => requests[1])
    firstController.abort()
    await expect(first).rejects.toMatchObject({ code: 'peer/forbidden' })
    requests[1]!.resolve('allowed-once')
    const frames = await second
    expect(frames.some(frame => frame.type === 'stdout' && frame.data.includes('shared'))).toBe(true)
  })

  it('echoes requestId in pending, binds it to the caller, and validates it', async () => {
    const root = tempRoot()
    const { page, requests } = deferredPage()
    const { service } = mount(root, { mode: 'ask', forwardAsk: true }, page)
    const run = withPeerAuth(undefined, () => service.exec({ command: 'printf req', requestId: 'req-1' }))
    const request = await waitFor(() => requests[0])
    expect(withPeerAuth(undefined, () => service.pending({})).asks[0]).toMatchObject({ requestId: 'req-1' })
    await expect(withPeerAuth(undefined, () => service.exec({ command: 'printf bad', requestId: 'bad id!' })))
      .rejects.toMatchObject({ code: 'gateway/bad-request' })
    const pairingsPath = join(root, 'pairings.yaml')
    writeFileSync(pairingsPath, readFileSync(pairingsPath, 'utf8').replace(
      '  - alias: caller',
      '  - alias: other\n    peer: host-c\n    exposure: answer-only\n    insecure: true\n    create:\n      freshOnly: true\n    exec:\n      mode: ask\n      forwardAsk: true\n      workspaceRoots: [' + root + ']\n  - alias: caller',
    ))
    expect(withPeerAuth(undefined, () => service.pending({ alias: 'other' })).asks).toHaveLength(0)
    expect(() => withPeerAuth(undefined, () => service.answer({ alias: 'other', askId: request.request.askId!, outcome: 'allowed-once' })))
      .toThrow(expect.objectContaining({ code: 'peer/forbidden' }) as Error)
    expect(() => withPeerAuth(undefined, () => service.result({ alias: 'other', requestId: 'req-1' })))
      .toThrow(expect.objectContaining({ code: 'peer/not-found' }) as Error)
    request.resolve('allowed-once')
    await run
  })

  it('reports running after approval, done after completion, and expires with a clear message', async () => {
    const root = tempRoot()
    const { page, requests } = deferredPage()
    const { service } = mount(root, { mode: 'ask', forwardAsk: true }, page, undefined, { resultTtlMs: 50, resultSweepMs: 20 })
    const run = withPeerAuth(undefined, () => service.exec({ command: 'sleep 0.2; printf done', requestId: 'req-run' }))
    const request = await waitFor(() => requests[0])
    request.resolve('allowed-once')
    await waitFor(() => {
      const result = withPeerAuth(undefined, () => service.result({ requestId: 'req-run' }))
      return result.status === 'running' ? true : undefined
    })
    expect((await run).stdout).toBe('done')
    expect(withPeerAuth(undefined, () => service.result({ requestId: 'req-run' }))).toMatchObject({ status: 'done', kind: 'exec' })
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(() => withPeerAuth(undefined, () => service.result({ requestId: 'req-run' })))
      .toThrow(expect.objectContaining({ code: 'peer/not-found', details: expect.objectContaining({ reason: 'result-expired' }) }) as Error)
  })

  it('evicts old results when the total byte budget is exceeded', async () => {
    const root = tempRoot()
    const { service } = mount(root, { mode: 'allow' }, undefined, undefined, { maxResultBytes: 2048, maxResults: 10 })
    const first = await withPeerAuth(undefined, () => service.exec({ command: `printf ${'a'.repeat(1500)}`, requestId: 'req-a' }))
    expect(first.stdout.length).toBe(1500)
    const second = await withPeerAuth(undefined, () => service.exec({ command: `printf ${'b'.repeat(1500)}`, requestId: 'req-b' }))
    expect(second.stdout.length).toBe(1500)
    expect(() => withPeerAuth(undefined, () => service.result({ requestId: 'req-a' })))
      .toThrow(expect.objectContaining({ code: 'peer/not-found' }) as Error)
    expect(withPeerAuth(undefined, () => service.result({ requestId: 'req-b' }))).toMatchObject({ status: 'done' })
  })

  it('clears off when the pair file is edited directly', async () => {
    const root = tempRoot()
    const { ctx, service } = mount(root, { mode: 'ask', forwardAsk: true })
    const pairingsPath = join(root, 'pairings.yaml')
    writeFileSync(pairingsPath, readFileSync(pairingsPath, 'utf8').replace('mode: ask', 'mode: off'))
    ctx.emit('connections/pair-exec-mode', { deviceId: 'host-a', mode: 'off' })
    await expect(collect(service, { command: 'printf off' })).rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'exec-off' } })
    writeFileSync(pairingsPath, readFileSync(pairingsPath, 'utf8').replace('mode: off', 'mode: allow'))
    const frames = await collect(service, { command: 'printf back' })
    expect(frames.some(frame => frame.type === 'stdout' && frame.data.includes('back'))).toBe(true)
  })
})

describe('review fixes: target-side seam ownership and sanitization', () => {
  it('uses only the host-wide page on a normal host (no duplicate Agent cards)', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    let pageCalls = 0
    let waterfallCalls = 0
    const page: PeerExecApprovalPage = { request: async () => { pageCalls += 1; return 'rejected' } }
    ctx.provide('peerExecApprovalPage', page)
    ctx.provide('agents', { list: () => [{ id: 'a', session: { id: 's' } }] } as never)
    ;(ctx as unknown as { waterfall: (...args: unknown[]) => Promise<unknown> }).waterfall = async () => {
      waterfallCalls += 1
      return 'allowed-once'
    }
    installExecApprovalSeam(ctx)
    const seam = ctx.get('peerExecApproval') as { request: (r: PeerExecApprovalRequest, s: AbortSignal) => Promise<string> }
    const decision = await seam.request({
      kind: 'exec', caller: { alias: 'caller', device: 'host-a', name: 'caller' }, command: 'ls', reason: 'ls',
    }, new AbortController().signal)
    expect(decision).toBe('rejected')
    expect(pageCalls).toBe(1)
    expect(waterfallCalls).toBe(0)
  })

  it('keeps stick Agent cards, marks the request, and sanitizes/refuses too-large text', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    let pageCalls = 0
    let waterfallCalls = 0
    let seenReason = ''
    let seenPeerExec: unknown
    const page: PeerExecApprovalPage = { stickPage: true, request: async () => { pageCalls += 1; return 'unavailable' } }
    ctx.provide('peerExecApprovalPage', page)
    ctx.provide('agents', { list: () => [{ id: 'a', session: { id: 's' } }] } as never)
    ;(ctx as unknown as { waterfall: (...args: unknown[]) => Promise<unknown> }).waterfall = async (...args: unknown[]) => {
      waterfallCalls += 1
      const request = args[2] as { reason?: string; peerExec?: boolean }
      seenReason = request.reason ?? ''
      seenPeerExec = request.peerExec
      return 'allowed-once'
    }
    installExecApprovalSeam(ctx)
    const seam = ctx.get('peerExecApproval') as { request: (r: PeerExecApprovalRequest, s: AbortSignal) => Promise<string> }
    const decision = await seam.request({
      kind: 'exec', caller: { alias: 'caller', device: 'host-a', name: 'caller' }, command: 'printf \u0007x', reason: 'r',
    }, new AbortController().signal)
    expect(decision).toBe('allowed-once')
    expect(pageCalls).toBe(1)
    expect(waterfallCalls).toBe(1)
    expect(seenReason).toContain('\\x07')
    expect(seenPeerExec).toBe(true)
    const tooLarge = await seam.request({
      kind: 'exec', caller: { alias: 'caller', device: 'host-a', name: 'caller' },
      command: 'x'.repeat(64 * 1024 + 1), reason: 'r',
    }, new AbortController().signal)
    expect(tooLarge).toBe('too-large')
  })
})

describe('review fixes: caller card lifetime with the real approval service', () => {
  it('cannot raise a session card after the turn ends, while peerApprovals stays answerable', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(ApprovalService)
    const session = ctx.sessions.create()
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'seed' }] }), { surfaceOp: 'append' })
    const agent = { session } as Agent
    let held: (() => void) | undefined
    ctx.on('approval/request', (async () => await new Promise<string>((resolve) => { held = () => resolve('allowed-once') })) as never)
    const pending = ctx.approval.request({ agent, toolName: 'peer.exec', reason: 'remote' })
    await Promise.resolve()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await expect(ctx.approval.request({ agent, toolName: 'peer.exec', reason: 'after' })).rejects.toThrow(/outside an open turn/)
    held?.()
    await expect(pending).resolves.toBe('allowed-once')
    Object.defineProperty(ctx, 'invocation', {
      configurable: true,
      value: { peer: { principal: { kind: 'owner' } } },
    })
    const approvals = new PeerApprovalsService(ctx)
    const controller = new AbortController()
    const local = approvals.registerLocalAsk({
      kind: 'exec',
      caller: { alias: 'target', device: 'target', name: 'target' },
      command: 'printf hi',
      reason: 'remote',
      askId: 'local-1',
      createdAt: 1,
    }, controller.signal)
    expect(approvals.list()).toEqual({
      approvals: [{ askId: 'local-1', kind: 'exec', caller: 'target', command: 'printf hi', createdAt: 1, needsUser: false, reason: 'remote', source: 'local' }],
    })
    expect(approvals.answer({ askId: 'local-1', outcome: 'allowed-once' })).toEqual({ accepted: true, askId: 'local-1' })
    await expect(local).resolves.toBe('allowed-once')
  })
})

describe('review fixes: requestId fingerprint, reservation, and result bound', () => {
  it('refuses a reused requestId with different exec input and returns the stored result for the same input', async () => {
    const root = tempRoot()
    const { service } = mount(root, { mode: 'allow' })
    const first = await withPeerAuth(undefined, () => service.exec({ command: 'printf first', requestId: 'req-fp' }))
    expect(first.stdout).toBe('first')
    await expect(withPeerAuth(undefined, () => service.exec({ command: 'printf second', requestId: 'req-fp' })))
      .rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'request-id-mismatch' } })
    const again = await withPeerAuth(undefined, () => service.exec({ command: 'printf first', requestId: 'req-fp' }))
    expect(again.stdout).toBe('first')
  })

  it('refuses a reused requestId with different fsWrite input and returns the stored result for the same input', async () => {
    const root = tempRoot()
    const { service } = mount(root, { mode: 'allow' })
    const path = join(root, 'fingerprint.txt')
    const first = await withPeerAuth(undefined, () => service.fsWrite({ path, content: 'one', requestId: 'req-wfp' }))
    expect(first.bytesWritten).toBe(3)
    await expect(withPeerAuth(undefined, () => service.fsWrite({ path, content: 'two', requestId: 'req-wfp' })))
      .rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'request-id-mismatch' } })
    const again = await withPeerAuth(undefined, () => service.fsWrite({ path, content: 'one', requestId: 'req-wfp' }))
    expect(again.bytesWritten).toBe(3)
    expect(readFileSync(path, 'utf8')).toBe('one')
  })

  it('reserves a concurrent fsWrite requestId so only one input wins', async () => {
    const root = tempRoot()
    const { service } = mount(root, { mode: 'allow' })
    const path = join(root, 'race.txt')
    const results = await Promise.allSettled([
      withPeerAuth(undefined, () => service.fsWrite({ path, content: 'one', requestId: 'req-race' })),
      withPeerAuth(undefined, () => service.fsWrite({ path, content: 'two', requestId: 'req-race' })),
    ])
    const fulfilled = results.filter(result => result.status === 'fulfilled')
    const rejected = results.filter(result => result.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: 'peer/forbidden', details: { reason: 'request-id-mismatch' },
    })
    expect(['one', 'two']).toContain(readFileSync(path, 'utf8'))
  })

  it('reserves a concurrent exec requestId so only one input wins', async () => {
    const root = tempRoot()
    const { service } = mount(root, { mode: 'allow' })
    const results = await Promise.allSettled([
      withPeerAuth(undefined, () => service.exec({ command: 'printf one', requestId: 'req-exec-race' })),
      withPeerAuth(undefined, () => service.exec({ command: 'printf two', requestId: 'req-exec-race' })),
    ])
    const fulfilled = results.filter(result => result.status === 'fulfilled')
    const rejected = results.filter(result => result.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: 'peer/forbidden', details: { reason: 'request-id-mismatch' },
    })
  })

  it('keeps a single result larger than maxResultBytes but bounded by the host output cap', async () => {
    const root = tempRoot()
    const { service } = mount(root, { mode: 'allow', maxOutputBytes: 2048 }, undefined, undefined, { maxResultBytes: 1024 })
    const value = await withPeerAuth(undefined, () => service.exec({ command: `printf ${'x'.repeat(5000)}`, requestId: 'req-big' }))
    expect(value.stdout.length).toBeLessThanOrEqual(2048 + 100)
    expect(value.stdout.length).toBeLessThan(5000)
    const stored = withPeerAuth(undefined, () => service.result({ requestId: 'req-big' }))
    expect(stored).toMatchObject({ status: 'done', kind: 'exec' })
  })
})
