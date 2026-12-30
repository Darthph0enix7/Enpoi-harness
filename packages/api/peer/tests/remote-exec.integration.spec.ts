/**
 * Two-host, real-HTTP integration for native remote execution.
 *
 * Boots small JSON-RPC servers on distinct loopback addresses (`127.0.0.1`
 * and `127.0.0.2`), each serving its own `PeerExecService` with its own
 * pairing document and workspace root. A caller performs commands and file
 * writes over the wire against the other host, proving the service, bearer
 * authentication, pairing policy, shared ask, host-wide approvals page,
 * pending/result, and the `peer.exec` HTTP envelope work end to end without
 * the full Host composition.
 */
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { Context } from '@deepseek-ai/cordis'
import { withPeerAuth } from '../src/host.ts'
import { PeerPairingsStore } from '../src/pairings.ts'
import { ConnectionsService } from '../src/connections/service.ts'
import { PeerApprovalsService } from '../src/remote-exec/approvals.ts'
import { installExecApprovalSeam } from '../src/remote-exec/approval.ts'
import { PeerExecService } from '../src/remote-exec/service.ts'
import type {
  PeerExecApprovalDecision, PeerExecApprovalPage, PeerExecApprovalRequest, PeerExecRunValue,
  PeerFsReadValue, PeerFsWriteValue,
} from '../src/remote-exec/types.ts'

interface Host {
  readonly address: string
  readonly root: string
  readonly token: string
  readonly server: Server
  readonly ctx: Context
  readonly service: PeerExecService
  readonly pairings: PeerPairingsStore
  readonly approvals?: PeerApprovalsService
  readonly connections?: ConnectionsService
}

interface BootOptions {
  readonly pairingsYaml?: string | ((root: string) => string)
  readonly page?: PeerExecApprovalPage
  readonly approvals?: boolean
  readonly connections?: boolean
  readonly approvalTimeoutMs?: number
  readonly pairsDir?: string
  readonly pairingsPath?: string
}

const hosts: Host[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) {
    await new Promise<void>((resolve) => { host.server.close(() => { resolve() }) })
    void host.ctx.fiber.dispose()
    rmSync(host.root, { recursive: true, force: true })
  }
})

/** Method names this minimal carrier serves (streaming `run` is exercised in-vitro). */
const UNARY = new Set([
  'handshake', 'exec', 'answer', 'pending', 'result', 'fsRead', 'fsWrite', 'fsList', 'fsStat', 'fsGlob', 'fsGrep', 'sysinfo',
])

function defaultPairingsYaml(token: string, root: string): string {
  return [
    'version: 1',
    'device: host-b',
    'pairings:',
    '  - alias: caller',
    '    peer: other-host',
    '    exposure: answer-only',
    `    inboundToken: ${token}`,
    '    create:',
    '      freshOnly: true',
    '    exec:',
    '      mode: allow',
    `      workspaceRoots: [${root}]`,
  ].join('\n')
}

async function withPrincipal<T>(ctx: Context, principal: string | undefined, fn: () => Promise<T> | T): Promise<T> {
  const previous = (ctx as unknown as { invocation?: unknown }).invocation
  if (principal === 'owner') {
    Object.defineProperty(ctx, 'invocation', { configurable: true, value: { peer: { principal: { kind: 'owner' } } } })
  } else if (principal === 'peer-sealed') {
    Object.defineProperty(ctx, 'invocation', { configurable: true, value: { peer: { principal: { kind: 'peer-sealed', deviceId: 'caller-device' } } } })
  }
  try {
    return await fn()
  } finally {
    if (previous === undefined) Reflect.deleteProperty(ctx, 'invocation')
    else Object.defineProperty(ctx, 'invocation', { configurable: true, value: previous })
  }
}

async function bootHost(ip: string, token: string, options: BootOptions = {}): Promise<Host> {
  const root = mkdtempSync(join(tmpdir(), 'w34e-host-'))
  const pairingsPath = options.pairingsPath ?? join(root, 'pairings.yaml')
  const pairingsYaml = typeof options.pairingsYaml === 'function'
    ? options.pairingsYaml(root)
    : options.pairingsYaml ?? defaultPairingsYaml(token, root)
  writeFileSync(pairingsPath, pairingsYaml)
  const pairings = new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'), {
    ...(options.pairsDir === undefined ? {} : { pairsDir: options.pairsDir }),
  })
  const ctx = new Context()
  if (options.page !== undefined) ctx.provide('peerExecApprovalPage', options.page)
  installExecApprovalSeam(ctx)
  const service = new PeerExecService(ctx, {
    pairings, home: root, auditPath: join(root, 'audit.jsonl'),
    ...(options.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: options.approvalTimeoutMs }),
  })
  const approvals = options.approvals === true ? new PeerApprovalsService(ctx) : undefined
  const connections = options.connections === true
    ? new ConnectionsService(ctx, {
      connectionsDir: join(root, 'connections'),
      identityPath: join(root, 'connections', 'identity.json'),
      pairsDir: options.pairsDir ?? join(root, 'connections', 'pairs'),
    })
    : undefined

  const server = createServer((request, response) => {
    void (async () => {
      const send = (status: number, body: unknown): void => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(body))
      }
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const match = /^\/api\/(peer\.exec|peerApprovals|connections\.pairs)\/([A-Za-z]+)$/u.exec(url.pathname)
      if (request.method !== 'POST' || match === null || match[1] === undefined || match[2] === undefined) {
        send(404, { error: 'not found' })
        return
      }
      const namespace = match[1]
      const method = match[2]
      if (namespace === 'peer.exec' && !UNARY.has(method)) {
        send(404, { error: 'not found' })
        return
      }
      let raw = ''
      for await (const chunk of request) raw += chunk
      let envelope: { rpcId?: string; payload?: { args?: { request?: unknown } } }
      try { envelope = JSON.parse(raw) as typeof envelope } catch { send(400, { error: 'bad json' }); return }
      const args = envelope.payload?.args?.request ?? {}
      const authorization = request.headers.authorization
      const principal = typeof request.headers['x-test-principal'] === 'string' ? request.headers['x-test-principal'] : undefined
      try {
        const value = await withPrincipal(ctx, principal, async () => {
          if (namespace === 'peer.exec') {
            return await withPeerAuth(authorization, async () => {
              const target = service as unknown as Record<string, (input: unknown) => Promise<unknown> | unknown>
              return target[method]?.(args)
            })
          }
          if (namespace === 'peerApprovals') {
            if (approvals === undefined) throw new RemoteError('gateway/lookup-not-found', 'no peerApprovals service', { endpoint: 'peerApprovals' })
            const target = approvals as unknown as Record<string, (input: unknown) => unknown>
            return target[method]?.(args)
          }
          if (connections === undefined) throw new RemoteError('gateway/lookup-not-found', 'no connections service', { endpoint: 'connections.pairs' })
          const target = connections as unknown as Record<string, (input: unknown) => Promise<unknown> | unknown>
          return await target[method]?.(args)
        })
        send(200, { result: { ok: true, value } })
      } catch (error) {
        if (error instanceof RemoteError) {
          send(200, { result: { ok: false, error: { code: error.code, message: error.message, details: error.details } } })
          return
        }
        send(500, { result: { ok: false, error: { code: 'gateway/internal', message: String(error), details: {} } } })
      }
    })()
  })
  await new Promise<void>((resolve) => { server.listen(0, ip, () => { resolve() }) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('server has no address')
  const host: Host = {
    address: `http://${ip}:${String(address.port)}`, root, token, server, ctx, service, pairings,
    ...(approvals === undefined ? {} : { approvals }),
    ...(connections === undefined ? {} : { connections }),
  }
  hosts.push(host)
  return host
}

interface RpcOptions {
  readonly token?: string
  readonly namespace?: string
  readonly principal?: string
}

async function rpc<T>(host: Host, method: string, request: unknown, options: RpcOptions = {}): Promise<T> {
  const namespace = options.namespace ?? 'peer.exec'
  const token = options.token ?? host.token
  const response = await fetch(`${host.address}/api/${namespace}/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token === '' ? {} : { authorization: `Bearer ${token}` }),
      ...(options.principal === undefined ? {} : { 'x-test-principal': options.principal }),
    },
    body: JSON.stringify({
      type: 'client-request', rpcId: `it-${method}`, method: `${namespace}/${method}`,
      payload: { args: { request } },
    }),
  })
  expect(response.status).toBe(200)
  const body = await response.json() as {
    result: { ok: true; value: T } | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } }
  }
  if (!body.result.ok) {
    const error = new Error(`${body.result.error.code}: ${body.result.error.message}`) as Error & {
      code: string
      details?: Record<string, unknown>
    }
    error.code = body.result.error.code
    if (body.result.error.details !== undefined) error.details = body.result.error.details
    throw error
  }
  return body.result.value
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

function askPairingsYaml(
  root: string,
  options: { readonly forwardAsk?: boolean; readonly extra?: readonly { alias: string; token: string }[] } = {},
): string {
  const lines = [
    'version: 1',
    'device: host-b',
    'pairings:',
    '  - alias: caller',
    '    peer: caller-device',
    '    exposure: answer-only',
    '    inboundToken: token-a',
    '    create:',
    '      freshOnly: true',
    '    exec:',
    '      mode: ask',
    `      workspaceRoots: [${root}]`,
    ...(options.forwardAsk === true ? ['      forwardAsk: true'] : []),
  ]
  for (const extra of options.extra ?? []) {
    lines.push(
      `  - alias: ${extra.alias}`,
      `    peer: ${extra.alias}-device`,
      '    exposure: answer-only',
      `    inboundToken: ${extra.token}`,
      '    create:',
      '      freshOnly: true',
      '    exec:',
      '      mode: ask',
      `      workspaceRoots: [${root}]`,
      '      forwardAsk: true',
    )
  }
  return lines.join('\n')
}

describe('peer.exec across two loopback hosts over real HTTP', () => {
  it('runs a command on host B and reads/writes a file on host A', async () => {
    const hostA = await bootHost('127.0.0.1', 'token-a')
    const hostB = await bootHost('127.0.0.2', 'token-b')
    expect(new URL(hostA.address).hostname).toBe('127.0.0.1')
    expect(new URL(hostB.address).hostname).toBe('127.0.0.2')

    // Command on host B.
    const ran = await rpc<PeerExecRunValue>(hostB, 'exec', { command: 'printf cross-host' })
    expect(ran.stdout).toBe('cross-host')
    expect(ran.code).toBe(0)

    // Write then read on host A.
    const written = await rpc<PeerFsWriteValue>(hostA, 'fsWrite', { path: join(hostA.root, 'note.txt'), content: 'from the wire' })
    expect(written.created).toBe(true)
    const read = await rpc<PeerFsReadValue>(hostA, 'fsRead', { path: join(hostA.root, 'note.txt') })
    expect(read.content).toBe('from the wire')

    // A command run on A sees A's filesystem, not B's.
    const listed = await rpc<{ entries: Array<{ name: string }> }>(hostA, 'fsList', { path: hostA.root })
    expect(listed.entries.map(entry => entry.name)).toContain('note.txt')

    // Host info round-trips.
    const info = await rpc<{ platform: string }>(hostB, 'sysinfo', {})
    expect(info.platform).toBe(process.platform)
  })

  it('refuses a call with the wrong bearer token', async () => {
    const host = await bootHost('127.0.0.1', 'right-token')
    await expect((async () => {
      const response = await fetch(`${host.address}/api/peer.exec/handshake`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'x', method: 'peer.exec/handshake', payload: { args: { request: {} } } }),
      })
      const body = await response.json() as { result: { ok: boolean; error?: { code?: string } } }
      if (body.result.ok) throw new Error('accepted a bad token')
      throw new Error(body.result.error?.code ?? 'no-code')
    })()).rejects.toThrow('peer/forbidden')
  })

  it('defaults a user-owned debug pair with no exec block to allow', async () => {
    const root = mkdtempSync(join(tmpdir(), 'w34e-own-'))
    const host = await bootHost('127.0.0.1', '', {
      pairingsYaml: [
        'version: 1',
        'device: host-b',
        'pairings:',
        '  - alias: caller',
        '    peer: caller-device',
        '    exposure: debug',
        '    localPairId: local-id',
        '    insecure: true',
        '    create:',
        '      freshOnly: true',
      ].join('\n'),
    })
    rmSync(root, { recursive: true, force: true })
    const handshake = await rpc<{ mode: string; forwardAsk: boolean }>(host, 'handshake', {})
    expect(handshake.mode).toBe('allow')
    expect(handshake.forwardAsk).toBe(true)
    const ran = await rpc<PeerExecRunValue>(host, 'exec', { command: 'printf own-default' })
    expect(ran.stdout).toBe('own-default')
  })

  it('answers an ask on the target page', async () => {
    const { page, requests } = deferredPage()
    const host = await bootHost('127.0.0.1', 'token-a', {
      pairingsYaml: root => askPairingsYaml(root, { forwardAsk: true }),
      page,
    })
    // The workspace root in the YAML is /tmp; use a temp dir inside it.
    const run = rpc<PeerExecRunValue>(host, 'exec', { command: 'printf target-page', cwd: host.root })
    const request = await waitFor(() => requests[0])
    expect(request.request.command).toBe('printf target-page')
    request.resolve('allowed-once')
    expect((await run).stdout).toBe('target-page')
  })

  it('answers an ask from the calling device and withdraws the target page', async () => {
    const { page, requests } = deferredPage()
    const host = await bootHost('127.0.0.1', 'token-a', {
      pairingsYaml: root => askPairingsYaml(root, { forwardAsk: true }),
      page,
    })
    const run = rpc<PeerExecRunValue>(host, 'exec', { command: 'printf caller-answer', cwd: host.root })
    const request = await waitFor(() => requests[0])
    const askId = request.request.askId!
    const pending = await rpc<{ asks: Array<{ askId: string }> }>(host, 'pending', {})
    expect(pending.asks.map(ask => ask.askId)).toContain(askId)
    expect(await rpc<{ accepted: boolean }>(host, 'answer', { askId, outcome: 'allowed-once' })).toEqual({ accepted: true, askId })
    expect((await run).stdout).toBe('caller-answer')
    expect(request.signal.aborted).toBe(true)
    expect((await rpc<{ asks: unknown[] }>(host, 'pending', {})).asks).toHaveLength(0)
  })

  it('lets the calling agent reject an ask', async () => {
    const { page, requests } = deferredPage()
    const host = await bootHost('127.0.0.1', 'token-a', {
      pairingsYaml: root => askPairingsYaml(root, { forwardAsk: true }),
      page,
    })
    const run = rpc<PeerExecRunValue>(host, 'exec', { command: 'printf rejected', cwd: host.root })
    const request = await waitFor(() => requests[0])
    await rpc(host, 'answer', { askId: request.request.askId!, outcome: 'rejected' })
    await expect(run).rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'exec-denied' } })
  })

  it('first answer wins in a race and the command runs once', async () => {
    const { page, requests } = deferredPage()
    const host = await bootHost('127.0.0.1', 'token-a', {
      pairingsYaml: root => askPairingsYaml(root, { forwardAsk: true }),
      page,
    })
    const marker = join(host.root, 'race.txt')
    const run = rpc<PeerExecRunValue>(host, 'exec', { command: `printf x >> ${JSON.stringify(marker)}`, cwd: host.root })
    const request = await waitFor(() => requests[0])
    const askId = request.request.askId!
    const callerAnswer = rpc<{ accepted: boolean }>(host, 'answer', { askId, outcome: 'allowed-once' }).catch(error => error)
    request.resolve('allowed-once')
    const [answerResult] = await Promise.all([callerAnswer, run])
    // Exactly one surface won; the other was refused or ignored.
    expect(answerResult).toBeDefined()
    expect(readFileSync(marker, 'utf8')).toBe('x')
    // A late answer after the race is refused: the ask is gone.
    await expect(rpc(host, 'answer', { askId, outcome: 'rejected' }))
      .rejects.toMatchObject({ code: 'peer/not-found' })
  })

  it('times out an unanswered ask', async () => {
    const { page } = deferredPage()
    const host = await bootHost('127.0.0.1', 'token-a', {
      pairingsYaml: root => askPairingsYaml(root, { forwardAsk: true }),
      page,
      approvalTimeoutMs: 50,
    })
    const run = rpc<PeerExecRunValue>(host, 'exec', { command: 'printf timeout', cwd: host.root })
    await expect(run).rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'approval-unavailable' } })
    expect((await rpc<{ asks: unknown[] }>(host, 'pending', {})).asks).toHaveLength(0)
  })

  it('turns off a pair while an ask is waiting and refuses new calls', async () => {
    const { page, requests } = deferredPage()
    const root = mkdtempSync(join(tmpdir(), 'w34e-off-'))
    const pairsDir = join(root, 'connections', 'pairs')
    mkdirSync(pairsDir, { recursive: true })
    const host = await bootHost('127.0.0.1', '', {
      pairingsYaml: 'version: 1\ndevice: host-b\npairings: []\n',
      pairsDir,
      connections: true,
      page,
    })
    const localId = host.connections!.store.identity().deviceId
    writeFileSync(join(pairsDir, 'caller-device.yaml'), [
      'version: 1',
      'device: host-b',
      'pairings:',
      '  - alias: caller',
      '    peer: caller-device',
      '    exposure: debug',
      `    localPairId: ${localId}`,
      '    pairId: caller-device',
      '    insecure: true',
      '    create:',
      '      freshOnly: true',
      '    exec:',
      '      mode: ask',
      '      forwardAsk: true',
      `      workspaceRoots: [${root}]`,
    ].join('\n'))
    host.pairings.reload()
    const run = rpc<PeerExecRunValue>(host, 'exec', { command: 'printf off-wait', cwd: root })
    await waitFor(() => requests[0])
    const changed = await rpc<{ pair: { execMode: string } }>(host, 'setExecMode', { deviceId: 'caller-device', mode: 'off' }, {
      namespace: 'connections.pairs', principal: 'owner',
    })
    expect(changed.pair.execMode).toBe('off')
    await expect(run).rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'exec-off' } })
    await expect(rpc(host, 'exec', { command: 'printf nope', cwd: root }))
      .rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'exec-off' } })
    rmSync(root, { recursive: true, force: true })
  })

  it('keeps an ask private to its own pair', async () => {
    const { page, requests } = deferredPage()
    const host = await bootHost('127.0.0.1', 'token-a', {
      pairingsYaml: root => askPairingsYaml(root, { forwardAsk: true, extra: [{ alias: 'other', token: 'token-b' }] }),
      page,
    })
    const run = rpc<PeerExecRunValue>(host, 'exec', { command: 'printf private', cwd: host.root })
    const request = await waitFor(() => requests[0])
    const askId = request.request.askId!
    expect((await rpc<{ asks: unknown[] }>(host, 'pending', {}, { token: 'token-b' })).asks).toHaveLength(0)
    await expect(rpc(host, 'answer', { askId, outcome: 'allowed-once' }, { token: 'token-b' }))
      .rejects.toMatchObject({ code: 'peer/forbidden' })
    await expect(rpc(host, 'result', { askId }, { token: 'token-b' }))
      .rejects.toMatchObject({ code: 'peer/not-found' })
    request.resolve('allowed-once')
    expect((await run).stdout).toBe('private')
  })

  it('refuses setExecMode and peerApprovals for a paired device', async () => {
    const host = await bootHost('127.0.0.1', 'token-a', {
      pairingsYaml: root => askPairingsYaml(root, { forwardAsk: true }),
      approvals: true,
      connections: true,
    })
    await expect(rpc(host, 'setExecMode', { deviceId: 'caller-device', mode: 'off' }, {
      namespace: 'connections.pairs', principal: 'peer-sealed',
    })).rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'owner-only' } })
    await expect(rpc(host, 'list', {}, { namespace: 'peerApprovals', principal: 'peer-sealed' }))
      .rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'owner-only' } })
    await expect(rpc(host, 'answer', { askId: 'x', outcome: 'allowed-once' }, { namespace: 'peerApprovals', principal: 'peer-sealed' }))
      .rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'owner-only' } })
    // The owner can list (empty) approvals.
    expect(await rpc<{ approvals: unknown[] }>(host, 'list', {}, { namespace: 'peerApprovals', principal: 'owner' }))
      .toEqual({ approvals: [] })
  })

  it('keeps a long unary result by requestId after the connection is cut and never runs twice', async () => {
    const host = await bootHost('127.0.0.1', 'token-a')
    const marker = join(host.root, 'slow-marker.txt')
    const command = `sh -c 'echo x >> ${JSON.stringify(marker)}; sleep 0.2; printf slow-ok'`
    // Simulate Node fetch's headers timeout with a short client-side abort.
    await expect((async () => {
      const response = await fetch(`${host.address}/api/peer.exec/exec`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${host.token}` },
        body: JSON.stringify({
          type: 'client-request', rpcId: 'slow', method: 'peer.exec/exec',
          payload: { args: { request: { command, cwd: host.root, requestId: 'req-slow' } } },
        }),
        signal: AbortSignal.timeout(50),
      })
      return response
    })()).rejects.toThrow()
    let result: { status: string; kind?: string; value?: { stdout?: string } } | undefined
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && result === undefined) {
      try {
        const value = await rpc<{ status: string; kind?: string; value?: { stdout?: string } }>(host, 'result', { requestId: 'req-slow' })
        if (value.status === 'done') result = value
      } catch {
        // still running or not yet stored
      }
      if (result === undefined) await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(result).toMatchObject({ status: 'done', kind: 'exec', value: { stdout: 'slow-ok' } })
    expect(readFileSync(marker, 'utf8')).toBe('x\n')
  })

  it('returns the same result for a retried requestId and runs the command once', async () => {
    const host = await bootHost('127.0.0.1', 'token-a')
    const marker = join(host.root, 'once-marker.txt')
    const command = `sh -c 'echo y >> ${JSON.stringify(marker)}; sleep 0.2; printf once'`
    const [first, second] = await Promise.all([
      rpc<PeerExecRunValue>(host, 'exec', { command, cwd: host.root, requestId: 'req-once' }),
      rpc<PeerExecRunValue>(host, 'exec', { command, cwd: host.root, requestId: 'req-once' }),
    ])
    expect(first.stdout).toBe('once')
    expect(second.stdout).toBe('once')
    const third = await rpc<PeerExecRunValue>(host, 'exec', { command, cwd: host.root, requestId: 'req-once' })
    expect(third.stdout).toBe('once')
    expect(readFileSync(marker, 'utf8')).toBe('y\n')
  })

  it('answers a write ask and keeps the bounded result for resume', async () => {
    const { page, requests } = deferredPage()
    const host = await bootHost('127.0.0.1', 'token-a', {
      pairingsYaml: root => askPairingsYaml(root, { forwardAsk: true }),
      page,
    })
    const path = join(host.root, 'written.txt')
    const write = rpc<PeerFsWriteValue>(host, 'fsWrite', { path, content: 'from ask' })
    const request = await waitFor(() => requests[0])
    expect(request.request.kind).toBe('write')
    const askId = request.request.askId!
    expect(await rpc<{ status: string }>(host, 'result', { askId })).toEqual({ status: 'pending' })
    request.resolve('allowed-once')
    const written = await write
    expect(written.bytesWritten).toBe(8)
    expect(readFileSync(path, 'utf8')).toBe('from ask')
    expect(await rpc<{ status: string; kind: string; value: { bytesWritten: number } }>(host, 'result', { askId }))
      .toMatchObject({ status: 'done', kind: 'write', value: { bytesWritten: 8 } })
  })
})
