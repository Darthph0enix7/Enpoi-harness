/**
 * End-to-end USB stick remote use with real parts: real RelayServer, real
 * owner and stick services, real gateway and web server on the stick, real
 * PeerService with a scripted model adapter, and the real bridge tools.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { apply as applyConnection, inject as connectionInject } from '@deepseek-ai/dsh-client-connection'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { PairStore, PeerService, applyConnections } from '@deepseek-ai/dsh-api-peer'
import { StickAccessStickService } from '@deepseek-ai/dsh-api-stick-access'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import { resolveSessionResource } from '@deepseek-ai/dsh-api-session-controller/src/session-resource.ts'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { LlmAdapter, ToolCallId, type GenerateOptions, type LlmModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { TestScope, waitFor, waitForAsync, withTimeout } from '../../../../../packages/api/stick-access/tests/helpers.ts'
import { makeOwnerHost, ownerContext, readOwnerIdentity } from '../../../../../packages/api/stick-access/tests/host-helpers.ts'
import { registerTools } from '../src/index.ts'
import { withLosslessOutput } from './lossless-output.ts'

const scopes: TestScope[] = []
const contexts: Context[] = []
const roots: string[] = []
let previousDshHome: string | undefined

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const scope of scopes.splice(0)) await scope.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  previousDshHome = undefined
}, 60_000)

function scope(): TestScope {
  const created = new TestScope()
  scopes.push(created)
  return created
}

function provideEmptyWorkspaceRegistry(ctx: Context): void {
  const archivedSessionIds: string[] = []
  ctx.provide('workspaceRegistry', {
    get: () => undefined,
    list: () => [],
    create: async () => { throw new Error('workspace registration is not configured in this test') },
    archiveSession: async (sessionId: string) => { archivedSessionIds.push(sessionId) },
    unarchiveSession: async (sessionId: string) => {
      const index = archivedSessionIds.indexOf(sessionId)
      if (index >= 0) archivedSessionIds.splice(index, 1)
    },
    archivedSessionIds,
  } as never)
}

class TestSessionQuery extends SessionQueryEngine {
  initialize(): Promise<void> {
    return this[Service.init]()
  }
  override searchSessions(): Promise<never> {
    return Promise.reject(new Error('session search is not configured in this test'))
  }
  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('event search is not configured in this test'))
  }
}

class ScriptedAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  private hold = false
  private readonly toolCallCalls = new Set<number>()
  private releaseStream: (() => undefined) | undefined
  private started: (() => undefined) | undefined

  callToolOnce(): void {
    this.toolCallCalls.add(this.calls.length + 1)
  }

  holdNext(): { started: Promise<undefined>; release: () => undefined } {
    this.hold = true
    const started = Promise.withResolvers<undefined>()
    this.started = () => { started.resolve(undefined) }
    return {
      started: started.promise,
      release: () => {
        this.hold = false
        this.releaseStream?.()
      },
    }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{ provider, id: 'mock', name: 'mock' }])
  }

  override resolveModel(provider: string, model: string) {
    return Promise.resolve({
      provider, id: model, name: model,
      reasoning: {
        efforts: [{ id: 'low' as never, name: 'Low' }, { id: 'high' as never, name: 'High' }],
        defaultEffort: 'low' as never,
      },
    })
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    if (this.hold) {
      const released = Promise.withResolvers<undefined>()
      this.releaseStream = () => { released.resolve(undefined) }
      this.started?.()
      const timer = setTimeout(() => { released.resolve(undefined) }, 5_000)
      await released.promise
      clearTimeout(timer)
      this.releaseStream = undefined
      this.started = undefined
    }
    if (this.toolCallCalls.delete(this.calls.length)) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: ToolCallId('probe-1'), name: 'peer_probe', argumentsDelta: '{}' }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: ToolCallId('probe-1'), name: 'peer_probe', arguments: '{}' },
      }
      yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = `reply-${String(this.calls.length)}`
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function makeStickSide(root: string, remote = false) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(TypertGatewayService)
  await ctx.plugin({ inject: [...connectionInject], apply: applyConnection })
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await mountAgentLoopTestDependencies(ctx)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'scripted', model: 'mock' }),
    saveSelection: async () => {},
  } as never)
  const settingsDocs = new Map<string, { value: unknown; revision: number }>([
    ['agent-default-model', { value: { provider: 'scripted', model: 'mock' }, revision: 1 }],
    ['enpoi-orchestration', { value: { personas: {}, uiPreferences: {} }, revision: 1 }],
  ])
  ctx.provide('settings', {
    describeNamespace: (ns: string) => settingsDocs.get(ns),
    mutate: async (ns: string, ops: readonly { op: 'set' | 'unset'; path: readonly string[]; value?: unknown }[]) => {
      const current = settingsDocs.get(ns) ?? { value: {}, revision: 0 }
      const value = structuredClone(current.value) as Record<string, unknown>
      for (const op of ops) {
        let cursor: Record<string, unknown> = value
        for (const key of op.path.slice(0, -1)) {
          const next = cursor[key]
          if (typeof next !== 'object' || next === null || Array.isArray(next)) cursor[key] = {}
          cursor = cursor[key] as Record<string, unknown>
        }
        const last = op.path.at(-1)
        if (last !== undefined) {
          if (op.op === 'set') cursor[last] = op.value
          else delete cursor[last]
        }
      }
      const revision = current.revision + 1
      settingsDocs.set(ns, { value, revision })
      return { revision }
    },
  } as never)
  ctx.provide('attachments', {
    imageLimits: {
      maxImageBytes: 5 * 1024 * 1024,
      maxImagesPerMessage: 20,
      maxMessageImageBytes: 100 * 1024 * 1024,
      maxImagePixels: 40_000_000,
      maxImageDimension: 2000,
      mediaTypes: ['image/png'],
    },
    admitPromptContent: async (content: readonly unknown[]) => content,
  } as never)
  ctx.provide('fileUploads', {
    registerAgentResolver: () => () => {},
    resolve: () => undefined,
    bindPrompt: () => ({ commit: () => {}, [Symbol.dispose]: () => {} }),
    retirePrompt: () => {},
  } as never)
  provideEmptyWorkspaceRegistry(ctx)
  await new TestSessionQuery(ctx).initialize()
  new SessionController(ctx, { listPageSize: 50 }, { wireLogRoot: join(root, 'wire') })
  // The mounted services register these kinds; without them every call would
  // count as global and the relay's access rule would not be tested.
  ctx.typert.resources.register('session', { resolve: resolveSessionResource })
  ctx.typert.resources.register('workspace', { field: 'workspaceId' })
  await ctx.plugin(ApprovalService)
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(TokenMeter)
  ctx.provide('connections', { isRemoteEnabled: () => remote } as never)
  // The stick mounts model routing; without it the host offers no model list.
  ctx.provide('peerRouting', {
    discover: async () => ({
      chains: [],
      models: [{
        provider: 'scripted', model: 'mock', tools: true, vision: false, zeroPrice: true,
        gated: false, trainsOnData: 'no', reasoningEfforts: ['low', 'high'],
      }],
    }),
    evaluate: async (_policy: unknown, selection: { provider: string; model: string }) =>
      selection.provider === 'scripted' && selection.model === 'mock'
        ? { allowed: true, selection }
        : { allowed: false, reason: 'model-not-allowed', denied: `${selection.provider}/${selection.model}` },
  } as never)
  const connectionsDir = join(root, 'connections')
  const identityPath = join(connectionsDir, 'identity.json')
  const pairsDir = join(connectionsDir, 'pairs')
  applyConnections(ctx, { connectionsDir, identityPath, pairsDir })
  const pairingsPath = join(root, 'pairings.yaml')
  writeFileSync(pairingsPath, 'version: 1\ndevice: stick\npairings: []\n')
  const peer = new PeerService(ctx, {
    pairingsPath,
    bindingsPath: join(root, 'peer-state.json'),
    receiptsPath: join(root, 'peer-receipts.json'),
    watchdogMs: 60_000,
    userPriorityMs: 0,
  })
  const adapter = new ScriptedAdapter()
  ctx.llm.registerAdapter(['scripted'], adapter)
  ctx.tools.register(defineContentToolFixture({
    name: 'peer_probe',
    description: 'Ask the human for approval',
    parameters: {},
    async execute(_args, exec) {
      if (exec.agent === undefined) return [{ type: 'text', text: 'no agent' }]
      const outcome = await ctx.approval.request({ agent: exec.agent, toolName: 'peer_probe', reason: 'e2e ask' })
      return [{ type: 'text', text: `approval:${outcome}` }]
    },
  }))
  // Park the local approval card so the owner's peer_answer wins.
  ctx.on('approval/request', () => new Promise(() => {}))
  const stick = new StickAccessStickService(ctx, {
    storeDir: join(root, 'stick-access'),
    dataDir: join(root, 'data'),
    machineId: async () => ({ ok: true, machineId: 'machine-e2e' }),
    pcInfo: { pcName: 'Stick PC', system: 'Linux', user: 'tester', softwareVersion: '1.0' },
  })
  for (let i = 0; i < 100; i += 1) {
    if (ctx.get('connection') !== undefined && ctx.get('connection.authentication') !== undefined
      && ctx.get('remoteAccess') !== undefined && ctx.get('webServer') !== undefined) break
    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
  await new Promise((resolve) => { setTimeout(resolve, 20) })
  const stickOwner = ownerContext(ctx, 'stickAccessStick', 'state')
  return { ctx, peer, adapter, stick, stickOwner, root }
}

async function makeOwnerSide(ownerScope: TestScope) {
  const owner = await makeOwnerHost(ownerScope)
  await withTimeout(owner.service.owner.whenRelayReady(), 3000, 'owner relay ready')
  const ownerName = readOwnerIdentity(owner.identityPath)?.name ?? ''
  const pairingsPath = join(ownerScope.dir, 'bridge-pairings.yaml')
  writeFileSync(pairingsPath, `version: 1\ndevice: ${ownerName}\npairings: []\n`)
  const tools = new Map<string, { execute: (args: unknown, exec?: unknown) => Promise<Record<string, unknown>> }>()
  owner.ctx.provide('tools', {
    register: (definition: { name: string; execute: (args: unknown, exec?: unknown) => Promise<Record<string, unknown>> }) => {
      tools.set(definition.name, withLosslessOutput(definition))
      return () => {}
    },
  } as never)
  const notices: string[] = []
  const agent = {
    session: { id: 'caller-session', snapshotEvents: () => [] },
    status: 'idle',
    followup: (message: unknown) => { notices.push(JSON.stringify(message)) },
    steer: (message: unknown) => { notices.push(JSON.stringify(message)) },
  }
  owner.ctx.provide('agents', { get: (id: string) => id === 'caller-session' ? agent : undefined } as never)
  const loadBridge = () => owner.ctx.plugin({
    name: 'bridge-under-test',
    apply: (ctx: Context) => { registerTools(ctx, { pairingsPath, device: ownerName }, {}) },
  })
  const bridge = loadBridge()
  await bridge
  return { owner, tools, ownerName, pairingsPath, agent, notices, bridge, loadBridge }
}

/** Connect and approve a stick, then hold its model in the middle of a dispatched task. */
async function dispatchToStick(waitMs: number) {
  const root = mkdtempSync(join(tmpdir(), 'stick-e2e-'))
  roots.push(root)
  previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'dsh-home')
  mkdirSync(join(root, 'dsh-home'), { recursive: true })
  const side = await makeOwnerSide(scope())
  const stick = await makeStickSide(root)
  const page = stick.stickOwner.stickAccessStick
  const access = side.owner.service.owner
  const registered = await side.owner.owner.stickAccess.registerStick({ card: page.card(), mode: 'ticket' })
  await page.importInvite(registered.invite ?? '')
  const pending = await waitFor(() => access.listPending()[0], 5000, 'pending request')
  await access.approve(pending.stickId, { linkId: pending.linkId })
  const online = () => waitFor(() => access.listCallTargets().find(entry => entry.online), 8000, 'online target')
  const { name: device } = await online()
  const hold = stick.adapter.holdNext()
  const dispatched = await side.tools.get('peer_dispatch')!.execute(
    { device, task: 'dispatch task', cwd: root, waitMs }, { agent: side.agent, signal: new AbortController().signal },
  )
  expect(dispatched).toMatchObject({ ok: true })
  await hold.started
  const result = () => side.tools.get('peer_result')!.execute({ handle: String(dispatched.handle) }, {})
  const offline = () => waitFor(() => access.listCallTargets().every(entry => !entry.online), 5000, 'offline target')
  return { side, stick, page, access, hold, result, online, offline, notices: side.notices }
}

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) })

describe('USB stick task across a lost connection', () => {
  it('waits for the PC and reports the real outcome in one notice', async () => {
    const t = await dispatchToStick(30_000)
    t.page.stop()
    await t.offline()
    await pause(2500)
    expect(await t.result()).toMatchObject({ status: 'running', note: expect.stringContaining('not connected') })
    expect(t.notices).toEqual([])
    t.hold.release()
    t.page.askAgain()
    await t.online()
    await waitFor(() => t.notices.length > 0, 15_000, 'outcome notice')
    expect(t.notices[0]).toContain('reply-1')
    expect(await t.result()).toMatchObject({ status: 'settled', settlement: 'completed', answer: 'reply-1' })
    await pause(1500)
    expect(t.notices).toHaveLength(1)
    expect(t.stick.adapter.calls).toHaveLength(1)
  }, 60_000)

  it('reports an unknown outcome, never a failure, when access ends while the PC is away', async () => {
    const t = await dispatchToStick(30_000)
    t.page.stop()
    await t.offline()
    await t.access.revoke(t.access.listGrants()[0]!.grantId)
    await waitFor(() => t.notices.length > 0, 5000, 'unknown notice')
    expect(t.notices).toHaveLength(1)
    expect(t.notices[0]).toContain('outcome unknown')
    expect(t.notices[0]).not.toContain('failed')
    expect(await t.result()).toMatchObject({ status: 'unknown', error: { code: 'peer/result-unknown' } })
  }, 60_000)

  it('lets peer_result fetch the outcome when the PC returns after the deadline', async () => {
    const t = await dispatchToStick(2500)
    t.page.stop()
    await waitFor(() => t.notices.length > 0, 8000, 'unknown notice')
    expect(t.notices[0]).toContain('outcome unknown')
    t.hold.release()
    t.page.askAgain()
    await t.online()
    await waitForAsync(async () => (await t.result()).status === 'settled', 10_000, 'fetched outcome')
    expect(await t.result()).toMatchObject({ settlement: 'completed', answer: 'reply-1' })
    expect(t.stick.adapter.calls).toHaveLength(1)
  }, 60_000)

  it('keeps waiting after the owner bridge restarts while the PC is away', async () => {
    const t = await dispatchToStick(30_000)
    t.page.stop()
    await t.offline()
    await t.side.bridge.dispose()
    await t.side.loadBridge()
    await pause(1500)
    expect(await t.result()).toMatchObject({ status: 'running' })
    expect(t.notices).toEqual([])
    t.hold.release()
    t.page.askAgain()
    await waitFor(() => t.notices.length > 0, 20_000, 'outcome notice')
    expect(t.notices).toHaveLength(1)
    expect(t.notices[0]).toContain('reply-1')
    expect(t.stick.adapter.calls).toHaveLength(1)
  }, 60_000)

  it('keeps an agent task running when commands are turned off, and accepts a new one', async () => {
    const t = await dispatchToStick(30_000)
    t.page.setMode('off')
    await pause(1000)
    expect(t.notices).toEqual([])
    t.hold.release()
    await waitFor(() => t.notices.length > 0, 10_000, 'first outcome')
    expect(t.notices[0]).toContain('reply-1')
    const device = t.access.listCallTargets()[0]!.name
    const second = await t.side.tools.get('peer_dispatch')!.execute(
      { device, task: 'second task', cwd: t.stick.root, waitMs: 20_000 },
      { agent: t.side.agent, signal: new AbortController().signal },
    )
    expect(second).toMatchObject({ ok: true })
    await waitFor(() => t.notices.length > 1, 10_000, 'second outcome')
    expect(t.notices[1]).toContain('reply-2')
    expect(await t.side.tools.get('peer_exec')!.execute({ device, command: 'printf no' }, {})).toMatchObject({ ok: false })
  }, 60_000)

  it('lists the models of the stick under its task target name', async () => {
    const t = await dispatchToStick(30_000)
    t.hold.release()
    const alias = t.access.listCallTargets()[0]!.name
    const listed = await t.side.tools.get('peer_models')!.execute({ alias }, {})
    expect(listed).not.toMatchObject({ error: { code: 'peer/forbidden' } })
    expect(listed).toMatchObject({ ok: true, alias })
  }, 60_000)
})

describe('USB stick end-to-end', () => {
  it('runs peer_exec, peer_ask with an answer, session follow, and peer_dispatch across a reconnect', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stick-e2e-'))
    roots.push(root)
    previousDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = join(root, 'dsh-home')
    mkdirSync(join(root, 'dsh-home'), { recursive: true })
    const ownerScope = scope()
    const ownerSide = await makeOwnerSide(ownerScope)
    const stickSide = await makeStickSide(root)
    const card = stickSide.stickOwner.stickAccessStick.card()
    const registered = await ownerSide.owner.owner.stickAccess.registerStick({ card, mode: 'ticket' })
    await stickSide.stickOwner.stickAccessStick.importInvite(registered.invite ?? '')
    const pending = await waitFor(() => ownerSide.owner.service.owner.listPending()[0], 5000, 'pending request')
    await ownerSide.owner.service.owner.approve(pending.stickId, { linkId: pending.linkId })
    await waitFor(() => stickSide.stickOwner.stickAccessStick.state().state === 'approved', 5000, 'stick approved')
    const target = await waitFor(() => ownerSide.owner.service.owner.listCallTargets().find(entry => entry.online), 5000, 'online target')
    const device = target.name
    const exec = ownerSide.tools.get('peer_exec')!
    const ask = ownerSide.tools.get('peer_ask')!
    const answer = ownerSide.tools.get('peer_answer')!
    const dispatch = ownerSide.tools.get('peer_dispatch')!
    const result = ownerSide.tools.get('peer_result')!

    // peer_exec
    const execResult = await exec.execute({ device, command: 'printf e2e-exec' }, {})
    expect(execResult).toMatchObject({ ok: true, stdout: 'e2e-exec' })

    // peer_ask with an approval answer, then resume to the terminal answer.
    stickSide.adapter.callToolOnce()
    const asked = await ask.execute({ alias: device, message: 'please ask', cwd: root, waitMs: 5000 }, { signal: new AbortController().signal })
    expect(asked).toMatchObject({ status: 'waiting_approval', pending: true })
    const pendingAsks = asked.pendingAsks as Array<{ askId: string }>
    expect(pendingAsks).toHaveLength(1)
    const answered = await answer.execute({ alias: device, askId: pendingAsks[0]!.askId, outcome: 'allowed-once' }, {})
    expect(answered).toMatchObject({ ok: true, settled: true })
    const resumed = await ask.execute({ alias: device, resume: asked.requestId, waitMs: 5000 }, { signal: new AbortController().signal })
    expect(resumed).toMatchObject({ ok: true })
    expect(String(resumed.answer)).toContain('reply-2')

    // peer_dispatch -> cut link -> reconnect with a new token -> peer_result.
    const hold = stickSide.adapter.holdNext()
    const dispatched = await dispatch.execute({ device, task: 'dispatch task', cwd: root, waitMs: 10000 }, { signal: new AbortController().signal })
    expect(dispatched).toMatchObject({ ok: true })
    const handle = String(dispatched.handle)
    await hold.started
    const client = (stickSide.stick as unknown as { client?: { link?: { close(reason: string): void } } }).client
    client?.link?.close('test-cut')
    const nextTarget = await waitFor(() => {
      const current = ownerSide.owner.service.owner.listCallTargets().find(entry => entry.online)
      return current !== undefined && current.credential !== target.credential ? current : undefined
    }, 5000, 'new token after reconnect')
    expect(nextTarget.credential).not.toBe(target.credential)
    hold.release()
    const fetched = await waitForAsync(async () => {
      const value = await result.execute({ handle }, {})
      return value.status === 'settled' ? value : undefined
    }, 8000, 'dispatch result after reconnect')
    expect(fetched).toMatchObject({ ok: true, status: 'settled' })
    expect(String(fetched.answer)).toContain('reply-')
  }, 60_000)
})

describe('USB stick direct tools right after approval', () => {
  it('runs peer_exec, peer_fs_*, peer_sysinfo and finds the stick as a target, including a command longer than 60 s', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stick-direct-'))
    roots.push(root)
    previousDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = join(root, 'dsh-home')
    mkdirSync(join(root, 'dsh-home'), { recursive: true })
    const ownerSide = await makeOwnerSide(scope())
    const stickSide = await makeStickSide(root)
    const card = stickSide.stickOwner.stickAccessStick.card()
    const registered = await ownerSide.owner.owner.stickAccess.registerStick({ card, mode: 'ticket' })
    await stickSide.stickOwner.stickAccessStick.importInvite(registered.invite ?? '')
    const pending = await waitFor(() => ownerSide.owner.service.owner.listPending()[0], 5000, 'pending request')
    await ownerSide.owner.service.owner.approve(pending.stickId, { linkId: pending.linkId })
    await waitFor(() => stickSide.stickOwner.stickAccessStick.state().state === 'approved', 5000, 'stick approved')
    const target = await waitFor(() => ownerSide.owner.service.owner.listCallTargets().find(entry => entry.online), 5000, 'online target')
    const device = target.name
    const tools = ownerSide.tools

    // An agent finds the stick as a target without knowing its name.
    const listed = await tools.get('peer_status')!.execute({}, {})
    const devices = (listed as { devices?: Array<{ alias?: string; online?: boolean }> }).devices ?? []
    expect(devices.some(entry => entry.alias === device && entry.online === true)).toBe(true)

    const info = await tools.get('peer_sysinfo')!.execute({ device }, {})
    expect(info).toMatchObject({ ok: true, device })
    expect(typeof info.os).toBe('string')
    expect(typeof info.arch).toBe('string')

    const dir = join(root, 'fs')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'note.txt')
    const written = await tools.get('peer_fs_write')!.execute({ device, path: file, content: 'hello stick\nsecond line\n', createParents: true }, {})
    expect(written).toMatchObject({ ok: true, path: file })
    const read = await tools.get('peer_fs_read')!.execute({ device, path: file }, {})
    expect(read).toMatchObject({ ok: true, content: 'hello stick\nsecond line\n' })
    const list = await tools.get('peer_fs_list')!.execute({ device, path: dir }, {})
    expect((list.entries as Array<{ name: string }>).some(entry => entry.name === 'note.txt')).toBe(true)
    const stat = await tools.get('peer_fs_stat')!.execute({ device, path: file }, {})
    expect(stat).toMatchObject({ ok: true, exists: true })
    const grep = await tools.get('peer_fs_grep')!.execute({ device, pattern: 'second', cwd: dir }, {})
    expect((grep.matches as Array<{ text: string }>).some(match => match.text.includes('second line'))).toBe(true)

    const long = await tools.get('peer_exec')!.execute({
      device,
      command: 'node -e "setTimeout(() => process.stdout.write(\'long-ok\'), 65000)"',
      timeoutMs: 90_000,
    }, {})
    expect(long).toMatchObject({ ok: true, exitCode: 0, stdout: 'long-ok' })
  }, 120_000)
})

describe('two paired devices', () => {
  // The pair files store each device under its id, while documents carry display names.
  it('signs in with the paired device id for reads, tasks and answers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pair-e2e-'))
    roots.push(root)
    previousDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = join(root, 'host')
    mkdirSync(join(root, 'host'), { recursive: true })
    const host = await makeStickSide(join(root, 'host'), true)
    // The shipped profile trusts loopback, which is how the follow stream is admitted here.
    host.ctx.inject(['connection', 'connection.authentication'], (inner) => {
      const local = inner.connection.createPeer({ principal: { kind: 'owner' } })
      inner['connection.authentication'].register({ authenticate: () => local })
    })
    const port = (host.ctx.get('webServer') as unknown as { port: number }).port
    const storeAt = (name: string) => new PairStore({
      connectionsDir: join(root, name, 'connections'),
      identityPath: join(root, name, 'connections', 'identity.json'),
      pairsDir: join(root, name, 'connections', 'pairs'),
    })
    const hostStore = storeAt('host')
    const callerStore = storeAt('caller')
    const nonce = Buffer.alloc(32, 7).toString('base64url')
    const publicKeys = (store: PairStore) => {
      const { keys } = store.identity()
      return { x25519: keys.x25519Public, ed25519: keys.ed25519Public }
    }
    const atHost = await hostStore.commitPair({
      deviceId: callerStore.identity().deviceId, name: 'laptop', peerPublicKeys: publicKeys(callerStore),
      nonce, endpoints: [], fingerprint: 'f',
    })
    await callerStore.commitPair({
      deviceId: hostStore.identity().deviceId, name: 'desk', peerPublicKeys: publicKeys(hostStore),
      nonce, endpoints: [{ url: `http://127.0.0.1:${String(port)}`, kind: 'lan' }], fingerprint: 'f', remoteAlias: atHost.alias,
    })
    const pairingsPath = join(root, 'caller', 'pairings.yaml')
    writeFileSync(pairingsPath, 'version: 1\ndevice: laptop\npairings: []\n')
    const ctx = new Context()
    contexts.push(ctx)
    const tools = new Map<string, { execute: (args: unknown, exec?: unknown) => Promise<Record<string, unknown>> }>()
    ctx.provide('tools', {
      register: (definition: { name: string; execute: (args: unknown, exec?: unknown) => Promise<Record<string, unknown>> }) => {
        tools.set(definition.name, withLosslessOutput(definition))
        return () => {}
      },
    } as never)
    await ctx.plugin({ name: 'paired-bridge', apply: (inner: Context) => { registerTools(inner, { pairingsPath }, {}) } })
    const run = (name: string, args: Record<string, unknown>) =>
      tools.get(name)!.execute({ alias: 'desk', ...args }, { signal: new AbortController().signal })

    expect(await run('peer_status', {})).toMatchObject({ ok: true })
    expect(await tools.get('peer_sessions')!.execute({ device: 'desk' }, {})).toMatchObject({ ok: true })
    host.adapter.callToolOnce()
    const asked = await run('peer_ask', { message: 'please ask', cwd: root, waitMs: 5000 })
    expect(asked).toMatchObject({ status: 'waiting_approval' })
    const askId = (asked.pendingAsks as Array<{ askId: string }>)[0]!.askId
    expect(await run('peer_answer', { askId, outcome: 'allowed-once' })).toMatchObject({ ok: true, settled: true })
    expect(String((await run('peer_ask', { resume: asked.requestId, waitMs: 5000 })).answer)).toContain('reply-2')
  }, 60_000)
})


describe('stick device tools', () => {
  it('supports info, settings, providers, models, effort and switch, and refuses update/restart clearly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stick-device-tools-'))
    roots.push(root)
    previousDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = join(root, 'dsh-home')
    mkdirSync(join(root, 'dsh-home'), { recursive: true })
    const side = await makeOwnerSide(scope())
    const stick = await makeStickSide(root)
    const page = stick.stickOwner.stickAccessStick
    const access = side.owner.service.owner
    const registered = await side.owner.owner.stickAccess.registerStick({ card: page.card(), mode: 'ticket' })
    await page.importInvite(registered.invite ?? '')
    const pending = await waitFor(() => access.listPending()[0], 5000, 'pending request')
    await access.approve(pending.stickId, { linkId: pending.linkId })
    const target = await waitFor(() => access.listCallTargets().find(entry => entry.online), 8000, 'online target')
    const device = target.name
    const tools = side.tools

    const info = await tools.get('peer_device_info')!.execute({ device }, {})
    expect(info).toMatchObject({ ok: true, device })
    const settings = await tools.get('peer_settings_get')!.execute({ alias: device }, {})
    expect(settings).toMatchObject({ ok: true, alias: device })
    const providers = await tools.get('peer_providers')!.execute({ alias: device }, {})
    expect(providers).toMatchObject({ ok: true, alias: device })
    const models = await tools.get('peer_models')!.execute({ alias: device }, {})
    expect(models).toMatchObject({ ok: true, alias: device })
    expect((models.models as Array<{ provider: string; model: string }>).some(model => model.provider === 'scripted' && model.model === 'mock')).toBe(true)

    const asked = await tools.get('peer_ask')!.execute(
      { alias: device, message: 'hello stick', cwd: root, waitMs: 5000 },
      { signal: new AbortController().signal },
    )
    expect(asked).toMatchObject({ ok: true })
    const switched = await tools.get('peer_switch_model')!.execute(
      { alias: device, provider: 'scripted', model: 'mock', reasoningEffort: 'high' },
      {},
    )
    expect(switched).toMatchObject({ ok: true, selection: { provider: 'scripted', model: 'mock', reasoningEffort: 'high' } })

    const set = await tools.get('peer_settings_set')!.execute(
      { alias: device, changes: [{ kind: 'default-model', provider: 'scripted', model: 'mock' }] },
      {},
    )
    expect(set).toMatchObject({ ok: true, alias: device })

    // Settings changes are allowed only while the stick's own mode is Allow.
    page.setMode('ask')
    await pause(200)
    const setAsk = await tools.get('peer_settings_set')!.execute(
      { alias: device, changes: [{ kind: 'default-model', provider: 'scripted', model: 'mock' }] },
      {},
    )
    expect(setAsk).toMatchObject({ ok: false, error: { code: 'peer/forbidden' } })
    expect(String((setAsk.error as { message?: string }).message)).toMatch(/on Ask/i)
    expect(String((setAsk.error as { message?: string }).message)).toMatch(/Allow/i)
    const getAsk = await tools.get('peer_settings_get')!.execute({ alias: device }, {})
    expect(getAsk).toMatchObject({ ok: true, alias: device })
    page.setMode('allow')
    await pause(200)
    const setAllow = await tools.get('peer_settings_set')!.execute(
      { alias: device, changes: [{ kind: 'default-model', provider: 'scripted', model: 'mock' }] },
      {},
    )
    expect(setAllow).toMatchObject({ ok: true, alias: device })

    const update = await tools.get('peer_update')!.execute({ device, action: 'check' }, {})
    expect(update).toMatchObject({ ok: false, error: { code: 'peer/unsupported' } })
    expect(String((update.error as { message?: string }).message)).toContain('stick')
    const restart = await tools.get('peer_restart')!.execute({ device, maxWaitSec: 60 }, {})
    expect(restart).toMatchObject({ ok: false, error: { code: 'peer/unsupported' } })
    expect(String((restart.error as { message?: string }).message)).toContain('stick')
  }, 60_000)
})


describe('stick device approval tools', () => {
  it('lists the pending stick request with its code, requires confirmation, approves, and lists the stick', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stick-device-approve-'))
    roots.push(root)
    previousDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = join(root, 'dsh-home')
    mkdirSync(join(root, 'dsh-home'), { recursive: true })
    const side = await makeOwnerSide(scope())
    const stick = await makeStickSide(root)
    const page = stick.stickOwner.stickAccessStick
    const access = side.owner.service.owner
    const registered = await side.owner.owner.stickAccess.registerStick({ card: page.card(), mode: 'ticket' })
    await page.importInvite(registered.invite ?? '')
    const pendingRequest = await waitFor(() => access.listPending()[0], 5000, 'pending request')
    const tools = side.tools

    const pending = await tools.get('device_pending')!.execute({}, {})
    expect(pending.pending).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'stick', code: pendingRequest.code, pcName: 'Stick PC', stickId: pendingRequest.stickId, linkId: pendingRequest.linkId }),
    ]))
    const unconfirmed = await tools.get('device_approve')!.execute({ stickId: pendingRequest.stickId, linkId: pendingRequest.linkId }, {})
    expect(unconfirmed).toMatchObject({ ok: false, status: 'confirmation_required', code: pendingRequest.code })
    expect(access.listGrants()).toHaveLength(0)
    const approved = await tools.get('device_approve')!.execute(
      { stickId: pendingRequest.stickId, linkId: pendingRequest.linkId, userConfirmed: true },
      { agent: side.agent },
    )
    expect(approved).toMatchObject({ ok: true, approved: true, kind: 'stick', code: pendingRequest.code })
    await waitFor(() => access.listCallTargets().find(entry => entry.online), 8000, 'online target')
    const list = await tools.get('device_list')!.execute({}, {})
    expect(list.sticks).toEqual(expect.arrayContaining([
      expect.objectContaining({ deviceId: pendingRequest.stickId, online: true, mode: 'allow' }),
    ]))
    expect(list.approvedComputers).toEqual(expect.arrayContaining([
      expect.objectContaining({ stickId: pendingRequest.stickId, pcName: 'Stick PC', online: true }),
    ]))
  }, 60_000)
})
