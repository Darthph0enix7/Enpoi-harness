import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { Context } from '@deepseek-ai/cordis'
import type { StickAccessClient } from '@deepseek-ai/dsh-api-stick-access'
import type { ToolCallId, StreamChunk, RequestMessage } from '@deepseek-ai/dsh-llm'
import {
  MAX_MODEL_REQUEST_BYTES,
  MODEL_STREAM_KIND,
  parseModelWireMessage,
  sharedProviderId,
  WireLineReader,
  MAX_MODEL_MESSAGE_BYTES,
} from '../src/protocol.ts'
import {
  collectChunks,
  finishOf,
  makeBroker,
  makeIdentity,
  makeLlmContext,
  makeOwner,
  makeStick,
  makeStickProvider,
  ScriptedLlm,
  sleep,
  startRelay,
  stickCardOf,
  TestScope,
  textOf,
  waitFor,
  waitForRelayReady,
  waitForStickState,
  wrapStream,
  type BrokerHarness,
  type OwnerHarness,
  type StickHarness,
  type ScriptedModel,
  type StickProviderHarness,
  type TestRelay,
} from './helpers.ts'

const scopes: TestScope[] = []
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.close()
})

function scope(): TestScope {
  const created = new TestScope()
  scopes.push(created)
  return created
}

interface SetupOptions {
  readonly now?: () => number
  readonly permissionsContent?: (stickId: string) => string
  readonly setPermission?: boolean
  readonly beforeStickProvider?: (stick: StickAccessClient) => void
  readonly models?: readonly ScriptedModel[]
}

interface Setup {
  readonly scope: TestScope
  readonly relay: TestRelay
  readonly owner: OwnerHarness
  readonly stick: StickHarness
  readonly ownerCtx: Context
  readonly stickCtx: Context
  readonly scripted: ScriptedLlm
  readonly broker: BrokerHarness
  readonly stickProvider: StickProviderHarness
  readonly stickId: string
  readonly providerId: string
  readonly grantId: string
  readonly permissionId: string | undefined
  readonly storePath: string
}

async function setup(options: SetupOptions = {}): Promise<Setup> {
  const s = scope()
  const relay = await startRelay(join(s.dir, 'relay.json'))
  s.onCleanup(() => relay.close())
  const ownerCtx = await makeLlmContext(s)
  const scripted = new ScriptedLlm(ownerCtx, 'scripted', options.models ?? [
    { id: 'model-a', name: 'Model A', contextWindow: 128000, maxOutputTokens: 4096, images: true, tools: true },
    { id: 'model-b', name: 'Model B', contextWindow: 64000, maxOutputTokens: 2048, images: false, tools: true },
  ])
  const owner = makeOwner(s, relay.url, {
    emit: (event) => { ownerCtx.emit('stick-access/changed', event) },
  })
  const ownerIdentity = owner.pairStore.identity()
  relay.server.addOwner({
    deviceId: ownerIdentity.deviceId,
    name: ownerIdentity.name,
    ed25519Public: ownerIdentity.keys.ed25519Public,
  })
  owner.owner.start()
  await waitForRelayReady(owner.owner)
  const stickIdentity = makeIdentity('stick')
  const registered = await owner.owner.registerStick(stickCardOf(stickIdentity))
  if (registered.invite === undefined) throw new Error('registration did not return an invite')
  const storePath = join(s.dir, 'model-permissions.json')
  if (options.permissionsContent !== undefined) {
    writeFileSync(storePath, options.permissionsContent(stickIdentity.deviceId), { mode: 0o600 })
  }
  const broker = makeBroker(ownerCtx, owner.owner, storePath, {
    ...options.now === undefined ? {} : { now: options.now },
  })
  const stick = makeStick(s, stickIdentity, registered.invite)
  stick.stick.start()
  await waitForStickState(stick.stick, 'waiting')
  const pending = await waitFor(() => owner.owner.listPending().find(request => request.stickId === stickIdentity.deviceId), 5000, 'pending request')
  const grant = await owner.owner.approve(stickIdentity.deviceId, { linkId: pending.linkId })
  await waitForStickState(stick.stick, 'approved')
  options.beforeStickProvider?.(stick.stick)
  const stickCtx = await makeLlmContext(s)
  const stickProvider = makeStickProvider(stickCtx, stick.stick)
  const providerId = sharedProviderId(ownerIdentity.deviceId)
  let permissionId: string | undefined
  if (options.setPermission !== false) {
    const permission = await broker.broker.setPermission({
      stickId: stickIdentity.deviceId,
      machineId: 'machine-hash-1',
      provider: 'scripted',
      model: 'model-a',
    })
    permissionId = permission.id
  }
  await waitFor(() => stickProvider.provider.provider === providerId, 5000, 'stick provider registered')
  if (options.setPermission !== false) {
    await waitFor(() => stickProvider.provider.currentModels.some(model => model.id === 'model-a'), 5000, 'stick model list')
  }
  return {
    scope: s,
    relay,
    owner,
    stick,
    ownerCtx,
    stickCtx,
    scripted,
    broker,
    stickProvider,
    stickId: stickIdentity.deviceId,
    providerId,
    grantId: grant.grantId,
    permissionId,
    storePath,
  }
}

function userMessage(text: string): RequestMessage {
  return { role: 'user', content: [{ type: 'text', text }] }
}

function request(t: Setup, text = 'hello', extra: Record<string, unknown> = {}) {
  return t.stickCtx.llm.stream({
    provider: t.providerId,
    model: 'model-a',
    messages: [userMessage(text)],
    ...extra,
  })
}

function slowAfterFirstChunk(options: { readonly signal?: AbortSignal | undefined }): AsyncIterable<StreamChunk> {
  return (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'first' }
    await new Promise<void>((_resolve, reject) => {
      const signal = options.signal
      if (signal?.aborted === true) {
        reject(new Error('aborted'))
        return
      }
      signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
    })
  })()
}

function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((_resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error('aborted'))
      return
    }
    signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
  })
}

async function* waitForever(signal: AbortSignal | undefined): AsyncIterable<StreamChunk> {
  await waitForAbort(signal)
}

function allFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...allFiles(path))
    else if (entry.isFile()) files.push(path)
  }
  return files
}

describe('shared models over the encrypted link', () => {
  it('streams a normal answer with tool calls and keeps text byte for byte', async () => {
    const t = await setup()
    const callId = brandString<ToolCallId>('call-1')
    const script: StreamChunk[] = [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'Hello ' },
      { type: 'text-delta', index: 0, text: 'wörld 🌍' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello wörld 🌍' } },
      { type: 'block-start', index: 1, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 1, id: callId, name: 'lookup', argumentsDelta: '{"q":' },
      { type: 'tool-call-delta', index: 1, id: callId, argumentsDelta: '"x"}' },
      { type: 'block-end', index: 1, block: { type: 'tool-call', id: callId, name: 'lookup', arguments: '{"q":"x"}' } },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]
    t.scripted.setHandler(async function* () { yield* script })
    const chunks = await collectChunks(request(t))
    expect(textOf(chunks)).toBe('Hello wörld 🌍')
    expect(chunks).toEqual(script)
    expect(finishOf(chunks)?.reason.kind).toBe('tool-calls')
    expect(chunks.find(chunk => chunk.type === 'usage')).toEqual({ type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } })
  })

  it('carries a 3 MiB message with an image block', async () => {
    const t = await setup()
    const big = 'x'.repeat(3 * 1024 * 1024)
    const image = {
      type: 'image' as const,
      attachment: {
        attachmentId: brandString<AttachmentId>('att-1'),
        mediaType: 'image/png' as const,
        bytes: 1234,
        width: 10,
        height: 10,
      },
    }
    t.scripted.setHandler(async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const chunks = await collectChunks(t.stickCtx.llm.stream({
      provider: t.providerId,
      model: 'model-a',
      messages: [{ role: 'user', content: [{ type: 'text', text: big }, image] }],
    }))
    expect(textOf(chunks)).toBe('ok')
    expect(t.scripted.calls).toHaveLength(1)
    const received = t.scripted.calls[0]?.messages[0]
    expect(received?.content[0]).toEqual({ type: 'text', text: big })
    expect(received?.content[1]).toEqual(image)
  })

  it('refuses a request over the maximum size before calling the provider', async () => {
    const t = await setup()
    const big = 'x'.repeat(MAX_MODEL_REQUEST_BYTES + 1024)
    const chunks = await collectChunks(request(t, big))
    const finish = finishOf(chunks)
    expect(finish?.reason.kind).toBe('error')
    if (finish?.reason.kind === 'error') expect(finish.reason.failure.code).toBe('REQUEST_TOO_LARGE')
    expect(t.scripted.calls).toHaveLength(0)
  })

  it('refuses a model without permission', async () => {
    const t = await setup()
    const chunks = await collectChunks(t.stickCtx.llm.stream({
      provider: t.providerId,
      model: 'model-b',
      messages: [userMessage('hello')],
    }))
    const finish = finishOf(chunks)
    expect(finish?.reason.kind).toBe('error')
    if (finish?.reason.kind === 'error') expect(finish.reason.failure.code).toBe('MODEL_NOT_PERMITTED')
    expect(t.scripted.calls).toHaveLength(0)
  })

  it('stops a running request when its permission is removed', async () => {
    const t = await setup()
    let providerSignal: AbortSignal | undefined
    t.scripted.setHandler((options) => {
      providerSignal = options.signal
      return slowAfterFirstChunk({ signal: options.signal })
    })
    const collecting = collectChunks(request(t))
    await waitFor(() => t.scripted.calls.length === 1, 5000, 'provider called')
    await sleep(50)
    await t.broker.broker.removePermission(t.permissionId ?? '')
    const chunks = await collecting
    const finish = finishOf(chunks)
    expect(finish?.reason.kind).toBe('error')
    if (finish?.reason.kind === 'error') expect(finish.reason.failure.code).toBe('MODEL_NOT_PERMITTED')
    expect(providerSignal?.aborted).toBe(true)
    await waitFor(() => t.stickProvider.provider.currentModels.length === 0, 5000, 'models removed')
  })

  it('stops a running request when access is revoked', async () => {
    const t = await setup()
    let providerSignal: AbortSignal | undefined
    t.scripted.setHandler((options) => {
      providerSignal = options.signal
      return slowAfterFirstChunk({ signal: options.signal })
    })
    const collecting = collectChunks(request(t))
    await waitFor(() => t.scripted.calls.length === 1, 5000, 'provider called')
    await sleep(50)
    await t.owner.owner.revoke(t.grantId)
    const chunks = await collecting
    const finish = finishOf(chunks)
    expect(finish?.reason.kind).toBe('error')
    if (finish?.reason.kind === 'error') expect(finish.reason.failure.code).toBe('STREAM_CLOSED')
    expect(providerSignal?.aborted).toBe(true)
    await waitFor(() => t.broker.broker.listPermissions().length === 0, 5000, 'permission removed with access')
  })

  it('stops the provider call when the stick cancels', async () => {
    const t = await setup()
    let providerSignal: AbortSignal | undefined
    t.scripted.setHandler((options) => {
      providerSignal = options.signal
      return slowAfterFirstChunk({ signal: options.signal })
    })
    const controller = new AbortController()
    const collecting = collectChunks(request(t, 'hello', { signal: controller.signal }))
    await waitFor(() => t.scripted.calls.length === 1, 5000, 'provider called')
    await sleep(50)
    controller.abort()
    const chunks = await collecting
    const finish = finishOf(chunks)
    expect(finish?.reason.kind).toBe('aborted')
    await waitFor(() => providerSignal?.aborted === true, 2000, 'provider aborted')
  })

  it('lets a model group move to its next member when the link is cut before the first chunk', async () => {
    const t = await setup()
    t.scripted.setHandler(options => waitForever(options.signal))
    const local = new ScriptedLlm(t.stickCtx, 'local', [{ id: 'model-b', name: 'Local B' }])
    local.setHandler(async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'local answer' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'local answer' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    t.stickCtx.provide('modelChains', {
      resolve: (id: string) => id === 'group'
        ? {
          id: 'group',
          links: [
            { provider: t.providerId, model: 'model-a' },
            { provider: 'local', model: 'model-b' },
          ],
        }
        : undefined,
    })
    const collecting = collectChunks(t.stickCtx.llm.stream({
      provider: t.providerId,
      model: 'model-a',
      chain: 'group',
      messages: [userMessage('hello')],
    }))
    await waitFor(() => t.scripted.calls.length === 1, 5000, 'shared provider called')
    t.stick.stick.link?.close('cut')
    const chunks = await collecting
    expect(textOf(chunks)).toBe('local answer')
    expect(finishOf(chunks)?.reason.kind).toBe('stop')
  })

  it('reports a link cut in the middle as failed, never complete', async () => {
    const t = await setup()
    let providerSignal: AbortSignal | undefined
    t.scripted.setHandler((options) => {
      providerSignal = options.signal
      return slowAfterFirstChunk({ signal: options.signal })
    })
    const collecting = collectChunks(request(t))
    await waitFor(() => t.scripted.calls.length === 1, 5000, 'provider called')
    await sleep(50)
    t.stick.stick.link?.close('cut')
    const chunks = await collecting
    const finish = finishOf(chunks)
    expect(finish?.reason.kind).toBe('error')
    if (finish?.reason.kind === 'error') expect(finish.reason.failure.code).toBe('STREAM_CLOSED')
    await waitFor(() => providerSignal?.aborted === true, 2000, 'provider aborted')
  })

  it('stops the provider call when the owner service stops', async () => {
    const t = await setup()
    let providerSignal: AbortSignal | undefined
    t.scripted.setHandler((options) => {
      providerSignal = options.signal
      return slowAfterFirstChunk({ signal: options.signal })
    })
    const collecting = collectChunks(request(t))
    await waitFor(() => t.scripted.calls.length === 1, 5000, 'provider called')
    await sleep(50)
    t.owner.owner.stop()
    const chunks = await collecting
    const finish = finishOf(chunks)
    expect(finish?.reason.kind).toBe('error')
    if (finish?.reason.kind === 'error') expect(finish.reason.failure.code).toBe('STREAM_CLOSED')
    expect(providerSignal?.aborted).toBe(true)
  })

  it('does not grow the owner buffer when the stick reads slowly', async () => {
    const t = await setup()
    let yielded = 0
    const chunkText = 'x'.repeat(64 * 1024)
    t.scripted.setHandler(async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      for (let index = 0; index < 200; index += 1) {
        yielded += 1
        yield { type: 'text-delta', index: 0, text: chunkText }
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const iterator = request(t)[Symbol.asyncIterator]()
    const first = await iterator.next()
    expect(first.done).toBe(false)
    await sleep(300)
    expect(yielded).toBeLessThan(20)
    let text = ''
    for (;;) {
      const next = await iterator.next()
      if (next.done === true) break
      if (next.value.type === 'text-delta') text += next.value.text
    }
    expect(text.length).toBe(200 * chunkText.length)
  })

  it('serves 20 requests at once', async () => {
    const t = await setup()
    t.scripted.setHandler(async function* (options) {
      const last = options.messages[options.messages.length - 1]
      const text = last?.content.find(block => block.type === 'text')?.text ?? ''
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const results = await Promise.all(Array.from({ length: 20 }, (_, index) => collectChunks(request(t, `req-${String(index)}`))))
    for (const [index, chunks] of results.entries()) {
      expect(textOf(chunks)).toBe(`req-${String(index)}`)
      expect(finishOf(chunks)?.reason.kind).toBe('stop')
    }
    expect(t.scripted.calls).toHaveLength(20)
  })

  it('refuses unknown fields and provider settings on a raw model stream', async () => {
    const t = await setup()
    const extras: Record<string, unknown>[] = [
      { unknown: true },
      { provider: 'other' },
      { baseURL: 'https://api.provider.example/v1' },
      { apiKey: 'sk-test-secret-1234567890' },
      { headers: { authorization: 'Bearer secret' } },
    ]
    for (const [index, extra] of extras.entries()) {
      const stream = t.stick.stick.openApproved(MODEL_STREAM_KIND, {
        v: 1,
        requestId: `raw-${String(index)}`,
        op: 'request',
      })
      const line = `${JSON.stringify({
        type: 'request',
        request: { model: 'model-a', messages: [], ...extra },
      })}\n`
      await stream.send(new Uint8Array(Buffer.from(line, 'utf8')))
      stream.end()
      const reader = new WireLineReader(stream, MAX_MODEL_MESSAGE_BYTES)
      const answer = await reader.nextLine()
      expect(answer).toBeDefined()
      const message = parseModelWireMessage(answer ?? '')
      expect(message.type).toBe('error')
      if (message.type === 'error') {
        expect(message.failure.code).toBe('INVALID_REQUEST')
        expect(message.failure.message).toContain('unknown field')
      }
      stream.cancel('done')
    }
    expect(t.scripted.calls).toHaveLength(0)
  })

  it('keeps error codes and retry-after times through the whole path', async () => {
    const t = await setup()
    const cases = [
      { code: 'QUOTA', status: 429, retryAfterMs: 60_000 },
      { code: 'RATE_LIMIT', status: 429, retryAfterMs: 5_000 },
      { code: 'AUTH', status: 401, retryAfterMs: undefined },
      { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, retryAfterMs: undefined },
      { code: 'MODEL_UNSUPPORTED', status: 404, retryAfterMs: undefined },
    ]
    for (const entry of cases) {
      t.scripted.setHandler(async function* () {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              message: 'provider failed at https://api.provider.example/v1 with key sk-test-secret-1234567890',
              code: entry.code,
              status: entry.status,
              ...entry.retryAfterMs === undefined ? {} : { providerRetryAfterMs: entry.retryAfterMs, providerRetryAfterSource: 'retry-after' },
            },
          },
        }
      })
      const chunks = await collectChunks(request(t))
      const finish = finishOf(chunks)
      expect(finish?.reason.kind).toBe('error')
      if (finish?.reason.kind !== 'error') continue
      expect(finish.reason.failure.code).toBe(entry.code)
      expect(finish.reason.failure.status).toBe(entry.status)
      expect(finish.reason.failure.providerRetryAfterMs).toBe(entry.retryAfterMs)
      expect(finish.reason.failure.message).not.toContain('api.provider.example')
      expect(finish.reason.failure.message).not.toContain('sk-test-secret')
    }
  })

  it('enforces the daily token limit and resets at the day change', async () => {
    let now = Date.UTC(2026, 11, 27, 12, 0, 0)
    const t = await setup({ now: () => now })
    const permission = await t.broker.broker.setPermission({
      stickId: t.stickId,
      machineId: 'machine-hash-1',
      provider: 'scripted',
      model: 'model-a',
      dailyTokenLimit: 100,
    })
    t.scripted.setHandler(async function* () {
      yield { type: 'usage', usage: { inputTokens: 30, outputTokens: 30, totalTokens: 60 } }
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'failed after usage', code: 'SERVER' } } }
    })
    const first = await collectChunks(request(t))
    expect(finishOf(first)?.reason.kind).toBe('error')
    await sleep(50)
    t.scripted.setHandler(async function* () {
      yield { type: 'usage', usage: { inputTokens: 30, outputTokens: 30, totalTokens: 60 } }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const second = await collectChunks(request(t))
    expect(textOf(second)).toBe('ok')
    await sleep(50)
    const third = await collectChunks(request(t))
    const quota = finishOf(third)
    expect(quota?.reason.kind).toBe('error')
    if (quota?.reason.kind === 'error') {
      expect(quota.reason.failure.code).toBe('QUOTA')
      expect(quota.reason.failure.providerRetryAfterMs).toBeGreaterThan(0)
      expect(quota.reason.failure.message).toContain('resets at')
    }
    expect(t.scripted.calls).toHaveLength(2)
    now += 24 * 60 * 60 * 1000
    const fourth = await collectChunks(request(t))
    expect(textOf(fourth)).toBe('ok')
    expect(t.scripted.calls).toHaveLength(3)
    expect(permission.dailyTokenLimit).toBe(100)
  })

  it('counts usage from a cancelled request for the daily limit', async () => {
    const t = await setup()
    await t.broker.broker.setPermission({
      stickId: t.stickId,
      machineId: 'machine-hash-1',
      provider: 'scripted',
      model: 'model-a',
      dailyTokenLimit: 50,
    })
    t.scripted.setHandler(async function* (options) {
      yield { type: 'usage', usage: { inputTokens: 25, outputTokens: 25, totalTokens: 50 } }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'first' }
      await waitForAbort(options.signal)
    })
    const controller = new AbortController()
    const collecting = collectChunks(request(t, 'hello', { signal: controller.signal }))
    await waitFor(() => t.scripted.calls.length === 1, 5000, 'provider called')
    await sleep(100)
    controller.abort()
    await collecting
    await sleep(100)
    const next = await collectChunks(request(t))
    const finish = finishOf(next)
    expect(finish?.reason.kind).toBe('error')
    if (finish?.reason.kind === 'error') expect(finish.reason.failure.code).toBe('QUOTA')
  })

  it('fails closed on a damaged permission file and never overwrites it', async () => {
    const damaged = '{"version":1,"permissions":[{"id":"x","unknown":true}]}\n'
    const t = await setup({
      setPermission: false,
      permissionsContent: () => damaged,
    })
    expect(() => t.broker.broker.listPermissions()).toThrow()
    await expect(t.broker.broker.setPermission({
      stickId: t.stickId,
      machineId: 'machine-hash-1',
      provider: 'scripted',
      model: 'model-a',
    })).rejects.toThrow()
    await expect(t.broker.broker.removePermission('x')).rejects.toThrow()
    expect(readFileSync(t.storePath, 'utf8')).toBe(damaged)
    expect(t.stickProvider.provider.currentModels).toEqual([])
    const chunks = await collectChunks(request(t))
    const finish = finishOf(chunks)
    expect(finish?.reason.kind).toBe('error')
    if (finish?.reason.kind === 'error') expect(finish.reason.failure.code).toBe('MODEL_NOT_PERMITTED')
    expect(t.scripted.calls).toHaveLength(0)
  })

  it('never offers or serves a model received from another device', async () => {
    const t = await setup({ setPermission: false })
    new ScriptedLlm(t.ownerCtx, 'shared-other', [{ id: 'model-x', name: 'Model X' }])
    const offerable = await t.broker.broker.listOfferableModels()
    expect(offerable.some(model => model.provider === 'shared-other')).toBe(false)
    expect(offerable.some(model => model.provider === 'scripted' && model.model === 'model-a')).toBe(true)
    await expect(t.broker.broker.setPermission({
      stickId: t.stickId,
      machineId: 'machine-hash-1',
      provider: 'shared-other',
      model: 'model-x',
    })).rejects.toThrow()
  })

  it('never serves a shared provider even when a permission file names it', async () => {
    const t = await setup({
      setPermission: false,
      permissionsContent: stickId => `${JSON.stringify({
        version: 1,
        permissions: [{
          id: 'p1',
          stickId,
          machineId: 'machine-hash-1',
          provider: 'shared-other',
          model: 'model-x',
          createdAt: 1,
        }],
      })}\n`,
    })
    new ScriptedLlm(t.ownerCtx, 'shared-other', [{ id: 'model-x', name: 'Model X' }])
    await waitFor(() => t.stickProvider.provider.provider !== undefined, 5000, 'stick provider registered')
    await sleep(100)
    expect(t.stickProvider.provider.currentModels).toEqual([])
    const chunks = await collectChunks(t.stickCtx.llm.stream({
      provider: t.providerId,
      model: 'model-x',
      messages: [userMessage('hello')],
    }))
    const finish = finishOf(chunks)
    expect(finish?.reason.kind).toBe('error')
    if (finish?.reason.kind === 'error') expect(finish.reason.failure.code).toBe('MODEL_NOT_PERMITTED')
  })

  it('never sends the provider key or address to the stick, its folder, or any log', async () => {
    const key = 'sk-test-secret-key-1234567890'
    const address = 'https://api.provider.example/v1'
    const host = 'api.provider.example'
    const received: Uint8Array[] = []
    const t = await setup({
      beforeStickProvider: (stick) => {
        const original = stick.openApproved.bind(stick)
        stick.openApproved = (kind, header, signal) => wrapStream(original(kind, header, signal), received)
      },
    })
    t.scripted.setHandler(async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'hello' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } }
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: `provider failed at ${address} with key ${key}`,
            code: 'AUTH',
            provider: 'secret-provider',
            model: 'secret-model',
          },
        },
        replayState: { response: { url: address, key } },
        answeringLink: { provider: 'secret-provider', model: 'secret-model' },
      }
    })
    const chunks = await collectChunks(request(t))
    const receivedText = Buffer.concat(received.map(chunk => Buffer.from(chunk))).toString('utf8')
    const chunkText = JSON.stringify(chunks)
    const files = allFiles(t.scope.dir).map(path => readFileSync(path, 'utf8')).join('\n')
    const logs = JSON.stringify({
      relay: t.relay.logs,
      owner: t.owner.logs,
      stick: t.stick.logs,
      ownerEvents: t.owner.events,
      stickEvents: t.stick.events,
      brokerEvents: t.broker.events,
      stickProviderEvents: t.stickProvider.events,
    })
    for (const haystack of [receivedText, chunkText, files, logs]) {
      expect(haystack).not.toContain(key)
      expect(haystack).not.toContain(address)
      expect(haystack).not.toContain(host)
    }
    expect(receivedText).toContain('hello')
  })
})
