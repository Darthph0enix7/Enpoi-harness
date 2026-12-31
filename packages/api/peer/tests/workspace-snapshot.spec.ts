/**
 * Receiver-side peer workspace enforcement (create + existing-session
 * operations), the structured `peer/forbidden {reason:'workspace'}` refusal,
 * and the redacted safe device snapshot. Includes a two-host loopback HTTP
 * exchange: a caller host drives a target host through the real `PeerClient`
 * protocol while the target enforces its pairing's allowed workspaces.
 */
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { PeerClient } from '../src/client.ts'
import { PeerService, withPeerAuth } from '../src/host.ts'
import {
  expandPeerWorkspaceRoot,
  pairingWorkspaceAllows,
  parsePairingsDocument,
  resolvePairingAllowedWorkspaces,
} from '../src/pairings.ts'
import {
  readSafeDeviceSnapshot,
  redactHomeAlias,
  remoteDeviceSnapshot,
} from '../src/remote-exec/sysinfo.ts'
import type { PeerDeviceIdentitySnapshot } from '../src/types.ts'

const roots: string[] = []
const contexts: Context[] = []
const servers: Server[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  }
  for (const ctx of contexts.splice(0)) void ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const IDENTITY: PeerDeviceIdentitySnapshot = {
  role: 'worker',
  workerHost: 'worker-host',
  targetAlias: 'self',
  targetDevice: 'worker-host',
  targetIsSelf: true,
  source: 'local',
  hubOwner: 'hub',
  operatorOwner: 'hub',
}

describe('pairing allowed workspaces', () => {
  const document = (extra: string[]): string => [
    'version: 1',
    'device: host-b',
    'pairings:',
    '  - alias: caller',
    '    peer: host-a',
    '    exposure: debug',
    '    insecure: true',
    '    sessionId: s1',
    ...extra,
  ].join('\n')

  it('parses explicit allowedWorkspaces and rejects relative entries', () => {
    const parsed = parsePairingsDocument(document([
      '    allowedWorkspaces:',
      '      - "~"',
      '      - ~/work',
      '      - /srv/projects',
      '      - "*"',
    ]), 'pairings.yaml')
    expect(parsed.pairings[0]?.allowedWorkspaces).toEqual(['~', '~/work', '/srv/projects', '*'])
    expect(() => parsePairingsDocument(document([
      '    allowedWorkspaces:',
      '      - relative/path',
    ]), 'pairings.yaml')).toThrow(/allowedWorkspaces/)
  })

  it('resolves explicit lists, then create/exec roots, then the legacy unrestricted default', () => {
    const home = '/home/operator'
    const [explicit] = parsePairingsDocument(document([
      '    allowedWorkspaces:',
      '      - ~/work',
      '      - /srv/data',
      '    create:',
      '      cwd: /ignored/create',
      '    exec:',
      '      workspaceRoots: [/ignored/exec]',
    ]), 'pairings.yaml').pairings
    expect(resolvePairingAllowedWorkspaces(explicit!, home)).toEqual(['/home/operator/work', '/srv/data'])
    const [fallback] = parsePairingsDocument(document([
      '    create:',
      '      cwd: /srv/create',
      '    exec:',
      '      workspaceRoots: [/srv/exec]',
    ]), 'pairings.yaml').pairings
    expect(resolvePairingAllowedWorkspaces(fallback!, home)).toEqual(['/srv/create', '/srv/exec'])
    // Upgrade safety (lane w120): a pairing with no workspace grant keeps its
    // pre-w118 scope so existing sessions keep working after an upgrade.
    const [defaulted] = parsePairingsDocument(document(['    create:', '      agentPreset: orchestrator']), 'pairings.yaml').pairings
    expect(resolvePairingAllowedWorkspaces(defaulted!, home)).toEqual(['*'])
    expect(expandPeerWorkspaceRoot('~/x', home)).toBe('/home/operator/x')
    expect(expandPeerWorkspaceRoot('*', home)).toBe('*')
  })

  it('fails closed for an unknown cwd only when the pairing has a restricted scope', () => {
    const home = '/home/operator'
    const [restricted] = parsePairingsDocument(document([
      '    allowedWorkspaces:',
      '      - /srv/allowed',
    ]), 'pairings.yaml').pairings
    const [unrestricted] = parsePairingsDocument(document([]), 'pairings.yaml').pairings
    expect(pairingWorkspaceAllows(restricted!, undefined, home)).toBe(false)
    expect(pairingWorkspaceAllows(restricted!, '', home)).toBe(false)
    expect(pairingWorkspaceAllows(restricted!, '/srv/allowed/work', home)).toBe(true)
    expect(pairingWorkspaceAllows(restricted!, '/srv/outside', home)).toBe(false)
    expect(pairingWorkspaceAllows(unrestricted!, undefined, home)).toBe(true)
  })
})

describe('safe device snapshot', () => {
  it('builds a stable+dynamic redacted local snapshot with freshness and explicit unknowns', () => {
    const observedAt = 1_700_000_000_000
    const snapshot = readSafeDeviceSnapshot({
      identity: IDENTITY,
      userHome: '/home/alice',
      home: '/tmp/does-not-exist-dsh',
      observedAt,
      now: () => observedAt + 25,
      capabilities: ['state-latch', 'transcript-tail'],
      workspaces: ['/home/alice/work', '/srv/shared'],
      activeSessions: 2,
      gpuProbe: () => ({ name: 'NVIDIA Tesla P40', vramBytes: 24 * 1024 * 1024 * 1024, freeVramBytes: 20 * 1024 * 1024 * 1024, driver: '570.1' }),
      powerProbe: () => ({ state: 'ac' }),
      loadAverage: () => [0.5, 0.25, 0.1],
      freeMemory: () => 8 * 1024 * 1024 * 1024,
      statfs: () => ({ totalBytes: 1000, freeBytes: 120 }),
      readProfile: () => ({ hostKind: 'server', cpu: 'Xeon E5', memory: '64 GiB', gpu: 'Tesla P40', disk: 'NVMe' }),
      harnessVersion: '0.2.3-enpoi.2.60',
      harnessChannel: 'stable',
      harnessCommit: 'abcdef1234567',
      cpuModel: 'Intel Xeon E5-2680 v4',
      cpuCount: 28,
      memoryBytes: 64 * 1024 * 1024 * 1024,
      uptimeSec: () => 3600,
    })
    expect(snapshot).toMatchObject({
      identity: IDENTITY,
      stable: {
        cpuModel: 'Intel Xeon E5-2680 v4',
        cpuCount: 28,
        memoryBytes: 64 * 1024 * 1024 * 1024,
        gpu: { availability: 'present', name: 'NVIDIA Tesla P40', vramBytes: 24 * 1024 * 1024 * 1024, driver: '570.1' },
        storage: { path: '~', totalBytes: 1000, freeBytes: 120 },
        harnessVersion: '0.2.3-enpoi.2.60',
        capabilities: ['state-latch', 'transcript-tail'],
        workspaces: ['~/work', '/srv/shared'],
      },
      dynamic: {
        online: true,
        loadAverage: [0.5, 0.25, 0.1],
        freeMemoryBytes: 8 * 1024 * 1024 * 1024,
        freeVramBytes: 20 * 1024 * 1024 * 1024,
        storagePressure: 'tight',
        power: { state: 'ac' },
        activeSessions: 2,
      },
      freshness: { observedAt: new Date(observedAt).toISOString(), ageMs: 25, stale: false, unknown: [] },
      redaction: { homeAlias: '~', secretsIncluded: false, envIncluded: false },
    })
    const text = JSON.stringify(snapshot)
    expect(text).not.toContain('/home/alice')
    expect(text).not.toContain('alice')
    expect(text).not.toContain(process.env.PATH ?? '\u0000')
    expect(text).not.toContain('user')
    expect(text).not.toContain('/usr/bin')
    expect(text).not.toContain('PATH')
  })

  it('reports unknown/denied remote facts explicitly instead of inventing them', () => {
    const identity: PeerDeviceIdentitySnapshot = {
      role: 'worker',
      workerHost: 'caller-host',
      targetAlias: 'pc',
      targetDevice: 'pc-host',
      targetIsSelf: false,
      source: 'peer.admin',
      hubOwner: 'hub',
      operatorOwner: 'hub',
    }
    const unknown = remoteDeviceSnapshot({
      identity,
      online: true,
      observedAt: 1_700_000_000_000,
      admin: { version: '0.2.3-enpoi.2.60', channel: 'stable', os: { platform: 'darwin', type: 'macOS', arch: 'arm64' }, uptimeSec: 120, sleepMode: 'awake' },
      capabilities: ['state-latch'],
      userHome: '/Users/alice',
    })
    expect(unknown.stable).toMatchObject({ os: 'macOS', platform: 'darwin', arch: 'arm64', harnessVersion: '0.2.3-enpoi.2.60' })
    expect(unknown.stable.gpu).toMatchObject({ availability: 'unknown' })
    expect(unknown.dynamic).toMatchObject({ online: true, uptimeSec: 120, sleepMode: 'awake', storagePressure: 'unknown', power: { state: 'unknown' } })
    expect(unknown.freshness.unknown).toEqual(expect.arrayContaining(['sysinfo', 'gpu', 'storage', 'power', 'activeSessions', 'workspaces']))
    expect(unknown.freshness.source).toEqual(expect.arrayContaining(['peer.handshake', 'peer.admin.info']))
    expect(JSON.stringify(unknown)).not.toContain('alice')

    const denied = remoteDeviceSnapshot({
      identity,
      online: true,
      sysinfoUnavailable: 'denied',
      sysinfo: { platform: 'linux', arch: 'x64', cpus: 8, memoryBytes: 1024, harnessVersion: '0.2.3-enpoi.2.60', nodeVersion: 'v24.22.3', packageManagers: { pnpm: '/usr/bin/pnpm', npm: false } },
      userHome: '/home/bob',
    })
    expect(denied.stable.gpu).toMatchObject({ availability: 'denied', source: 'peer.exec.sysinfo:denied' })
    expect(denied.stable.runtimes).toEqual(['node v24.22.3', 'harness 0.2.3-enpoi.2.60', 'pnpm'])
    expect(JSON.stringify(denied)).not.toContain('/usr/bin')
    expect(redactHomeAlias('/home/bob/work', '/home/bob')).toBe('~/work')
    expect(redactHomeAlias('/srv/work', '/home/bob')).toBe('/srv/work')
  })
})

/** Boot one target PeerService on loopback HTTP with minimal session seams. */
async function bootTarget(input: {
  readonly host: string
  readonly sessionCwd: string
  readonly allowedWorkspaces: readonly string[]
  readonly createCwd?: string
  readonly localPairId?: string
  readonly agent?: Agent
}): Promise<{
  readonly address: string
  readonly ctx: Context
  readonly promptCalls: { count: number }
  readonly peer: PeerService
}> {
  const root = mkdtempSync(join(tmpdir(), 'peer-ws-target-'))
  roots.push(root)
  const lines = [
    'version: 1',
    'device: host-b',
    'pairings:',
    '  - alias: caller-alias',
    '    peer: host-a',
    '    exposure: debug',
    '    debug: true',
    '    insecure: true',
    '    sessionId: existing-session',
    ...input.localPairId === undefined ? [] : [`    localPairId: ${input.localPairId}`],
    ...input.allowedWorkspaces.length === 0 ? [] : [
      '    allowedWorkspaces:',
      ...input.allowedWorkspaces.map(entry => `      - ${entry}`),
    ],
    ...input.createCwd === undefined ? [] : ['    create:', `      cwd: ${input.createCwd}`],
  ]
  const pairingsPath = join(root, 'pairings.yaml')
  const { writeFileSync } = await import('node:fs')
  writeFileSync(pairingsPath, lines.join('\n'))
  const ctx = new Context()
  contexts.push(ctx)
  const promptCalls = { count: 0 }
  ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) } as never)
  ctx.provide('agents', {
    list: () => [],
    get: (id: string) => input.agent?.id === id ? input.agent : undefined,
  } as never)
  ctx.provide('sessions', {
    get: (id: string) => id === 'existing-session' ? { header: { id, cwd: input.sessionCwd } } : undefined,
  } as never)
  ctx.provide('sessionQuery', {
    observeSession: async (id: string) => {
      if (input.agent?.id === id) {
        return {
          header: (input.agent.session as unknown as { header: object }).header,
          cursor: 0,
          events: [],
          projections: undefined,
          [Symbol.dispose]: () => {},
        }
      }
      if (id !== 'existing-session') throw new Error('session not found')
      return {
        header: { id, cwd: input.sessionCwd },
        cursor: 0,
        events: [],
        projections: undefined,
        [Symbol.dispose]: () => {},
      }
    },
    listSessions: async () => [],
  } as never)
  ctx.provide('sessionController', {
    executionState: () => undefined,
    prompt: async () => { promptCalls.count += 1; return {} },
    create: async () => ({ sessionId: 'never-created' }),
  } as never)
  ctx.provide('peerRouting', { async evaluate() { throw new Error('not used') } } as never)
  const peer = new PeerService(ctx, {
    pairingsPath,
    bindingsPath: join(root, 'peer-state.json'),
    receiptsPath: join(root, 'receipts.json'),
    inputReceiptsPath: join(root, 'input-receipts.json'),
    watchdogMs: 60_000,
  })

  const server = createServer((request, response) => {
    void (async () => {
      const send = (status: number, body: unknown): void => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(body))
      }
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const match = /^\/api\/peer\/([A-Za-z]+)$/u.exec(url.pathname)
      if (request.method !== 'POST' || match === null || match[1] === undefined) { send(404, {}); return }
      let raw = ''
      for await (const chunk of request) raw += String(chunk)
      let envelope: { payload?: { args?: { request?: unknown } } }
      try { envelope = JSON.parse(raw) as typeof envelope } catch { send(400, {}); return }
      const method = match[1]
      const args = envelope.payload?.args?.request
      const authorization = request.headers.authorization
      try {
        const value = await withPeerAuth(authorization, async () => {
          const target = peer as unknown as Record<string, (input: unknown, signal?: AbortSignal) => unknown>
          return await Promise.resolve(target[method]?.(args, new AbortController().signal))
        })
        send(200, { result: { ok: true, value } })
      } catch (error) {
        send(200, {
          result: {
            ok: false,
            error: {
              code: (error as { code?: string }).code ?? 'gateway/internal',
              message: error instanceof Error ? error.message : String(error),
              details: (error as { details?: unknown }).details ?? {},
            },
          },
        })
      }
    })()
  })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, input.host, () => { resolve() }) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  return { address: `http://${input.host}:${String(address.port)}`, ctx, promptCalls, peer }
}

describe('receiver-side workspace scope (two-host loopback HTTP)', () => {
  it('refuses existing-session operations outside the pairing allowed workspaces before content or side effects', async () => {
    const root = mkdtempSync(join(tmpdir(), 'peer-ws-outside-'))
    roots.push(root)
    const allowed = join(root, 'allowed')
    const outside = join(root, 'outside')
    const target = await bootTarget({
      host: '127.0.0.2',
      sessionCwd: outside,
      allowedWorkspaces: [allowed],
      createCwd: root,
    })
    const caller = new PeerClient({
      endpoint: target.address,
      device: 'host-a',
    })
    const participant = { kind: 'peer', name: 'laptop' } as const
    const targetRef = { kind: 'alias' as const, alias: 'caller-alias' as never }

    await expect(caller.state(targetRef)).rejects.toMatchObject({
      code: 'peer/forbidden',
      details: { reason: 'workspace', denied: 'existing-session' },
    })
    await expect(caller.transcript({ target: targetRef })).rejects.toMatchObject({
      code: 'peer/forbidden',
      details: { reason: 'workspace', denied: 'existing-session' },
    })
    await expect(caller.prompt({
      target: targetRef,
      participant,
      requestId: 'ws-denied-prompt' as never,
      content: [{ type: 'text', text: 'should not reach the session' }],
    })).rejects.toMatchObject({
      code: 'peer/forbidden',
      details: { reason: 'workspace', denied: 'existing-session' },
    })
    await expect(caller.archive({ target: targetRef, participant })).rejects.toMatchObject({
      code: 'peer/forbidden',
      details: { reason: 'workspace', denied: 'existing-session' },
    })
    await expect(caller.answer({
      target: targetRef,
      participant,
      askId: 'ask-1' as never,
      requestId: 'ws-denied-answer' as never,
      answer: { kind: 'approval', outcome: 'rejected' },
    })).rejects.toMatchObject({
      code: 'peer/forbidden',
      details: { reason: 'workspace', denied: 'existing-session' },
    })
    expect(target.promptCalls.count).toBe(0)

    // Create follows the same pairing workspace grant even when create.cwd is wider.
    await expect(caller.create({
      alias: 'caller-alias' as never,
      participant,
      requestId: 'ws-denied-create' as never,
      cwd: join(root, 'outside-create'),
    })).rejects.toMatchObject({
      code: 'peer/forbidden',
      details: { reason: 'workspace' },
    })
  })

  it('hides asks with an unknown cwd from a restricted full-access pairing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'peer-ws-approvals-'))
    roots.push(root)
    const allowed = join(root, 'allowed')
    const agent = {
      id: 'unknown-cwd-session',
      session: {
        id: 'unknown-cwd-session',
        header: {},
        ownEvents: () => [{
          type: 'user/message',
          data: { source: { kind: 'user', participant: { kind: 'peer', name: 'jarvis', device: 'laptop' } } },
        }],
      },
    } as unknown as Agent
    const target = await bootTarget({
      host: '127.0.0.2',
      sessionCwd: allowed,
      allowedWorkspaces: [allowed],
      localPairId: 'local-device',
      agent,
    })
    const pending = target.ctx.waterfall(
      scopeTarget(agent, agent),
      'approval/request',
      { agent, toolName: 'bash', reason: 'bash needs approval' } as never,
      () => new Promise<never>(() => { /* local chain parks */ }),
    )
    await Promise.resolve()
    await Promise.resolve()
    const caller = new PeerClient({ endpoint: target.address, device: 'host-a' })
    const listed = await caller.invokeNamespace<{ readonly approvals: readonly unknown[] }>(
      'peer', 'approvals', { alias: 'caller-alias' },
    )
    expect(listed.approvals).toEqual([])
    void pending.catch(() => undefined)
  })

  it('allows an existing session whose canonical workspace is inside the grant, including via symlink resolution', async () => {
    const root = mkdtempSync(join(tmpdir(), 'peer-ws-inside-'))
    roots.push(root)
    const allowed = join(root, 'allowed')
    const inside = join(allowed, 'work')
    const { mkdirSync, symlinkSync } = await import('node:fs')
    mkdirSync(inside, { recursive: true })
    const link = join(allowed, 'link-to-work')
    symlinkSync(inside, link, 'dir')
    const target = await bootTarget({
      host: '127.0.0.2',
      sessionCwd: link,
      allowedWorkspaces: [allowed],
    })
    const caller = new PeerClient({ endpoint: target.address, device: 'host-a' })
    const state = await caller.state({ kind: 'alias', alias: 'caller-alias' as never })
    expect(state.target).toMatchObject({ sessionId: 'existing-session', alias: 'caller-alias' })
  })
})

describe('upgrade safety for pre-w118 pairings (lane w120)', () => {
  it('serves an existing session outside home when the pairing declares no workspace grant', async () => {
    const root = mkdtempSync(join(tmpdir(), 'peer-ws-legacy-'))
    roots.push(root)
    const outside = join(root, 'legacy-work')
    const target = await bootTarget({
      host: '127.0.0.2',
      sessionCwd: outside,
      allowedWorkspaces: [],
    })
    const caller = new PeerClient({ endpoint: target.address, device: 'host-a' })
    const state = await caller.state({ kind: 'alias', alias: 'caller-alias' as never })
    expect(state.target).toMatchObject({ sessionId: 'existing-session', alias: 'caller-alias' })
  })
})

describe('Windows tilde workspace entries', () => {
  it('accepts ~\\ paths in allowedWorkspaces and expands them', () => {
    const [pairing] = parsePairingsDocument([
      'version: 1',
      'device: win-host',
      'pairings:',
      '  - alias: win-caller',
      '    peer: serverlocal',
      '    exposure: answer-only',
      '    endpoint: https://serverlocal:8443',
      '    allowedWorkspaces:',
      "      - '~\\work'",
      "      - '~\\projects\\app'",
    ].join('\n'), 'win.yaml').pairings
    const home = '/home/operator'
    expect(expandPeerWorkspaceRoot('~\\x', home)).toBe('/home/operator/x')
    expect(resolvePairingAllowedWorkspaces(pairing!, home)).toEqual(['/home/operator/work', '/home/operator/projects/app'])
    expect(() => parsePairingsDocument([
      'version: 1',
      'device: win-host',
      'pairings:',
      '  - alias: win-caller',
      '    peer: serverlocal',
      '    exposure: answer-only',
      '    endpoint: https://serverlocal:8443',
      '    allowedWorkspaces:',
      '      - relative-ish',
    ].join('\n'), 'win.yaml')).toThrow(/allowedWorkspaces/)
  })
})
