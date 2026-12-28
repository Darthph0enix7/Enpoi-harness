/**
 * The whole path of a shared model with the real parts on both sides: the
 * agent loop, retry plugin, and model group resolver on the stick, the
 * encrypted link in between, and the provider adapter on the owner device
 * talking HTTP to a scripted provider.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage, type ModelChainResolver } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import * as retry from '@deepseek-ai/dsh-llm-retry'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { resolveProfiles } from '../../llm-pi-ai/src/config.ts'
import { memoryAuth } from '../../llm-pi-ai/tests/auth-double.ts'
import { closeMockServers, mockServer, type MockServer } from '../../llm-pi-ai/tests/mock-server.ts'
import { sharedProviderId } from '../src/protocol.ts'
import { toEventView } from '../../../api/stick-access/src/remote-view.ts'
import {
  makeBroker,
  makeIdentity,
  makeLlmContext,
  makeOwner,
  makeStick,
  makeStickProvider,
  ScriptedLlm,
  startRelay,
  stickCardOf,
  TestScope,
  waitFor,
  waitForRelayReady,
  waitForStickState,
  wrapStream,
  type StickHarness,
} from './helpers.ts'

// The profile's packages have their own type check and test config, so they are
// loaded by path here and stay out of this project's file list.
const profile = vi.hoisted(() => ({
  contracts: '../../../../profile/web/packages/enpoi-contracts/src/index.ts',
  groups: '../../../../profile/web/packages/enpoi-model-chains/src/index.ts',
}))
vi.mock('dsh-enpoi-contracts', () => import(profile.contracts))

interface GroupPlugin {
  readonly ModelChainsResolver: new (readRaw: () => Record<string, unknown>) => ModelChainResolver
}

const KEY = 'sk-owner-secret-key-1234567890'
const MODEL = 'model-a'

type Script = Parameters<typeof mockServer>[0]

const scopes: TestScope[] = []

afterEach(async () => {
  await Promise.all(scopes.splice(0).map(scope => scope.close()))
  await closeMockServers()
  vi.restoreAllMocks()
})

function textAnswer(text: string): Script[number] {
  return {
    events: [
      JSON.stringify({ choices: [{ delta: { role: 'assistant', content: '' }, index: 0, finish_reason: null }] }),
      JSON.stringify({ choices: [{ delta: { content: text }, index: 0, finish_reason: null }] }),
      JSON.stringify({ choices: [{ delta: {}, index: 0, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } }),
      '[DONE]',
    ],
  }
}

function toolAnswer(name: string, args: string): Script[number] {
  return {
    events: [
      JSON.stringify({
        choices: [{
          delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: args } }] },
          index: 0,
          finish_reason: null,
        }],
      }),
      JSON.stringify({ choices: [{ delta: {}, index: 0, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3, completion_tokens: 1 } }),
      '[DONE]',
    ],
  }
}

interface FullPath {
  readonly scope: TestScope
  readonly http: MockServer
  readonly stick: StickHarness
  readonly stickCtx: Context
  readonly providerId: string
  readonly received: Uint8Array[]
  /** Every byte the stick sent on model streams, before encryption. */
  readonly sent: Uint8Array[]
  readonly toolInputs: unknown[]
  /** Everything both sides and the relay logged or emitted for the stick. */
  stickLogs(): string
  ask(sessionId: string, options?: { readonly chain?: string }): Promise<Agent>
}

async function setup(script: Script, chains: Record<string, unknown> = {}): Promise<FullPath> {
  const s = new TestScope()
  scopes.push(s)
  const http = await mockServer(script)
  const relay = await startRelay(join(s.dir, 'relay.json'))
  s.onCleanup(() => relay.close())

  const ownerCtx = await makeLlmContext(s)
  ownerCtx.llm.registerAdapter(['upstream'], new PiAiAdapter({
    profiles: () => resolveProfiles({
      upstream: {
        api: 'openai-completions',
        baseURL: http.url,
        models: [{ id: MODEL, contextWindow: 128_000, maxTokens: 4096 }],
      },
    }),
    resolveApiKey: () => Promise.resolve(KEY),
    log: () => { /* the adapter's own log stays on the owner device */ },
    auth: memoryAuth(),
  }))
  const owner = makeOwner(s, relay.url, {
    emit: (event) => { ownerCtx.emit('stick-access/changed', toEventView(event, id => id)) },
  })
  const ownerIdentity = owner.pairStore.identity()
  relay.server.addOwner({
    deviceId: ownerIdentity.deviceId,
    name: ownerIdentity.name,
    ed25519Public: ownerIdentity.keys.ed25519Public,
  })
  owner.owner.start()
  await waitForRelayReady(owner.owner)

  const identity = makeIdentity('stick')
  const registered = await owner.owner.registerStick(stickCardOf(identity))
  if (registered.invite === undefined) throw new Error('registration did not return an invite')
  const stick = makeStick(s, identity, registered.invite)
  const received: Uint8Array[] = []
  const sent: Uint8Array[] = []
  const open = stick.stick.openApproved.bind(stick.stick)
  stick.stick.openApproved = (kind, header, signal) => wrapStream(open(kind, header, signal), received, sent)
  stick.stick.start()
  await waitForStickState(stick.stick, 'waiting')
  const pending = await waitFor(
    () => owner.owner.listPending().find(request => request.stickId === identity.deviceId), 5000, 'pending request')
  const grant = await owner.owner.approve(identity.deviceId, { linkId: pending.linkId })
  await waitForStickState(stick.stick, 'approved')
  const broker = makeBroker(ownerCtx, owner.owner, join(s.dir, 'owner-models', 'model-permissions.json'))
  await broker.broker.setPermission({
    grantId: grant.grantId,
    stickId: identity.deviceId,
    machineId: grant.machineId,
    provider: 'upstream',
    model: MODEL,
  })

  const stickCtx = new Context()
  s.onCleanup(() => stickCtx.fiber.dispose())
  await stickCtx.plugin(LlmRuntime)
  await stickCtx.plugin(SessionStore)
  await stickCtx.plugin(SessionProjectionRegistry)
  await stickCtx.plugin(SystemPrompt)
  await stickCtx.plugin(ToolRuntime)
  await stickCtx.plugin(NativeToolExecutor)
  await stickCtx.plugin(AgentRegistry)
  await stickCtx.plugin(retry)
  await stickCtx.plugin(AgentLoop, { agents: [] })
  const providerId = sharedProviderId(ownerIdentity.deviceId)
  const rows = Object.fromEntries(Object.entries(chains).map(([id, row]) => [
    id,
    JSON.parse(JSON.stringify(row).replaceAll('$shared', providerId)) as unknown,
  ]))
  const { ModelChainsResolver } = await import(profile.groups) as GroupPlugin
  stickCtx.provide('modelChains', new ModelChainsResolver(() => rows))
  const toolInputs: unknown[] = []
  stickCtx.tools.register(defineContentToolFixture({
    name: 'lookup',
    description: 'Look something up',
    parameters: { word: { type: 'string' } },
    execute(input: unknown) {
      toolInputs.push(input)
      return Promise.resolve([{ type: 'text' as const, text: 'found it' }])
    },
  }))
  const provider = makeStickProvider(stickCtx, stick.stick)
  await waitFor(() => provider.provider.currentModels.some(model => model.id === MODEL), 5000, 'model list')

  return {
    scope: s,
    http,
    stick,
    stickCtx,
    providerId,
    received,
    sent,
    toolInputs,
    stickLogs: () => JSON.stringify([relay.logs, stick.logs, stick.events, provider.events]),
    ask: async (sessionId, options = {}) => {
      const agent = await stickCtx.agentLoop.create(SessionId(sessionId), {
        provider: providerId,
        model: MODEL,
        ...options.chain === undefined ? {} : { chain: options.chain },
      })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
      return agent
    },
  }
}

function endOf(agent: Agent): unknown {
  const ending = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
  return ending?.type === 'turn/end' ? ending.data.reason : undefined
}

function retriesOf(agent: Agent): number {
  return agent.session.snapshotEvents().filter(event => event.type === 'llm/retry').length
}

function lastText(agent: Agent): string {
  const message = agent.session.deriveMessages().at(-1)
  if (message?.role !== 'assistant') return ''
  return message.content.map(block => block.type === 'text' ? block.text : '').join('')
}

function filesBelow(dir: string): string {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map(name => join(dir, name))
    .filter(path => statSync(path).isFile())
    .map(path => readFileSync(path, 'utf8'))
    .join('\n')
}

describe('a shared model through the real agent, retry, group, and provider code', () => {
  it('answers a message carrying browser and instruction details, and keeps those on the stick', async () => {
    const t = await setup([textAnswer('first'), textAnswer('second'), textAnswer('third')])
    const agent = await t.ask('full-sources')
    await agent.whenIdle()
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'typed in the browser' }],
      source: {
        kind: 'user', authority: 'owner', rpcId: 'rpc-private-1', clientTimeZone: 'Europe/Private',
        participant: { kind: 'human', name: 'private-name' },
      } as never,
    }))
    await agent.whenIdle()
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'project rules' }],
      source: { kind: 'agent-instructions', form: 'instructions', path: '/private/AGENTS.md', versions: [{ digest: 'x' }] } as never,
    }))
    await agent.whenIdle()
    expect(lastText(agent)).toBe('third')
    const upstream = JSON.stringify(t.http.requests)
    expect(upstream).toContain('typed in the browser')
    expect(upstream).toContain('project rules')
    const wire = Buffer.concat(t.sent).toString('utf8')
    expect(wire).toContain('typed in the browser')
    for (const detail of ['rpc-private-1', 'Europe/Private', 'private-name', '/private/AGENTS.md']) {
      expect(wire).not.toContain(detail)
    }
  })

  it('runs a tool call and finishes in a second step', async () => {
    const t = await setup([toolAnswer('lookup', '{"word":"tree"}'), textAnswer('done')])
    const agent = await t.ask('full-tools')
    await agent.whenIdle()
    expect(t.toolInputs).toEqual([{ word: 'tree' }])
    expect(lastText(agent)).toBe('done')
    expect(t.http.requests).toHaveLength(2)
    expect(JSON.stringify(t.http.requests[1])).toContain('found it')
    expect(t.http.headers[0]?.authorization).toBe(`Bearer ${KEY}`)
  })

  it('waits for the time the provider asked for, then answers', async () => {
    const t = await setup([
      { status: 429, headers: { 'retry-after': '1' }, body: '{"error":{"message":"slow down","code":"rate_limit_exceeded"}}' },
      textAnswer('after the wait'),
    ])
    const started = Date.now()
    const agent = await t.ask('full-429')
    await agent.whenIdle()
    expect(lastText(agent)).toBe('after the wait')
    expect(retriesOf(agent)).toBe(1)
    expect(Date.now() - started).toBeGreaterThanOrEqual(950)
    expect(t.http.requests).toHaveLength(2)
  }, 20_000)

  it('moves a group to its next member when the link is lost before the first chunk', async () => {
    const t = await setup([{ ...textAnswer('too late'), headersDelayMs: 60_000 }], {
      group: { links: [{ provider: '$shared', model: MODEL }, { provider: 'local', model: 'model-b' }] },
    })
    const local = new ScriptedLlm(t.stickCtx, 'local', [{ id: 'model-b', name: 'Model B', contextWindow: 64_000, tools: true }])
    local.setHandler(async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'from the next member' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'from the next member' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const agent = await t.ask('full-group', { chain: 'group' })
    await t.http.requestReceived
    t.stick.stick.link?.close('cut')
    await agent.whenIdle()
    expect(lastText(agent)).toBe('from the next member')
    expect(local.calls).toHaveLength(1)
    await t.http.responseClosed
  }, 20_000)

  it('recovers a single model after the link was lost and restored', async () => {
    const t = await setup([{ ...textAnswer('too late'), headersDelayMs: 60_000 }, textAnswer('back again')])
    const agent = await t.ask('full-restore')
    await t.http.requestReceived
    t.stick.stick.link?.close('cut')
    await agent.whenIdle()
    expect(lastText(agent)).toBe('back again')
    expect(retriesOf(agent)).toBeGreaterThanOrEqual(1)
  }, 20_000)

  it('ends clearly, without retries, when the model is not permitted', async () => {
    const t = await setup([textAnswer('must not run')])
    const agent = await t.stickCtx.agentLoop.create(SessionId('full-denied'), { provider: t.providerId, model: 'model-z' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(endOf(agent)).toMatchObject({ kind: 'error', error: { code: 'MODEL_NOT_PERMITTED' } })
    expect(retriesOf(agent)).toBe(0)
    expect(t.http.requests).toHaveLength(0)
  }, 20_000)

  it('keeps the key and address away from the stick when the provider repeats them in an error', async () => {
    const script: Script = []
    const t = await setup(script)
    const address = new URL(t.http.url)
    script.push({
      status: 401,
      body: JSON.stringify({ error: { message: `bad key ${KEY} at ${t.http.url} (${address.host})`, code: 'invalid_api_key' } }),
    })
    const agent = await t.ask('full-secrets')
    await agent.whenIdle()
    expect(t.http.requests).toHaveLength(1)
    expect(endOf(agent)).toMatchObject({ kind: 'error', error: { code: 'AUTH' } })
    const seen = [
      Buffer.concat(t.received).toString('utf8'),
      JSON.stringify(agent.session.snapshotEvents()),
      t.stickLogs(),
      filesBelow(t.scope.dir),
    ]
    expect(seen[0]).toContain('AUTH')
    for (const text of seen) {
      expect(text).not.toContain(KEY)
      expect(text).not.toContain(address.host)
    }
  }, 20_000)
})
