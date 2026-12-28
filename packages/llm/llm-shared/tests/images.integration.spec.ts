import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import {
  MAX_MODEL_MESSAGE_BYTES,
  MODEL_STREAM_KIND,
  parseModelWireMessage,
  sharedProviderId,
  WireLineReader,
} from '../src/protocol.ts'
import { toEventView } from '../../../api/stick-access/src/remote-view.ts'
import {
  collectChunks,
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
  textOf,
  waitFor,
  waitForRelayReady,
  waitForStickState,
  type OwnerHarness,
  type StickHarness,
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

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

interface ImageSetup {
  readonly scope: TestScope
  readonly relay: TestRelay
  readonly owner: OwnerHarness
  readonly stick: StickHarness
  readonly ownerCtx: Context
  readonly stickCtx: Context
  readonly scripted: ScriptedLlm
  readonly ownerAttachments: LocalAttachmentStore
  readonly stickAttachments: LocalAttachmentStore
  readonly providerId: string
  readonly grantId: string
  readonly stickId: string
  readonly imageUploads: number[]
  readonly receivedImages: Array<{ readonly ref: ImageAttachmentRef; readonly bytes: Uint8Array }>
}

async function setup(): Promise<ImageSetup> {
  const s = scope()
  const relay = await startRelay(join(s.dir, 'relay.json'))
  s.onCleanup(() => relay.close())
  const ownerCtx = await makeLlmContext(s)
  const ownerAttachments = new LocalAttachmentStore(ownerCtx, { dshHome: join(s.dir, 'owner-home') })
  const scripted = new ScriptedLlm(ownerCtx, 'scripted', [
    { id: 'model-a', name: 'Model A', contextWindow: 128000, maxOutputTokens: 4096, images: true, tools: true },
  ])
  const receivedImages: Array<{ readonly ref: ImageAttachmentRef; readonly bytes: Uint8Array }> = []
  scripted.setHandler(async function* (options) {
    for (const message of options.messages) {
      for (const block of message.content) {
        if (block.type !== 'image') continue
        const stored = await ownerAttachments.readImage(block.attachment)
        receivedImages.push({ ref: block.attachment, bytes: stored.data })
      }
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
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
  const stickIdentity = makeIdentity('stick')
  const registered = await owner.owner.registerStick(stickCardOf(stickIdentity))
  if (registered.invite === undefined) throw new Error('registration did not return an invite')
  const stick = makeStick(s, stickIdentity, registered.invite)
  stick.stick.start()
  await waitForStickState(stick.stick, 'waiting')
  const pending = await waitFor(() => owner.owner.listPending().find(request => request.stickId === stickIdentity.deviceId), 5000, 'pending request')
  const grant = await owner.owner.approve(stickIdentity.deviceId, { linkId: pending.linkId })
  await waitForStickState(stick.stick, 'approved')
  const broker = makeBroker(ownerCtx, owner.owner, join(s.dir, 'model-permissions.json'))
  const imageUploads: number[] = []
  const originalOpen = stick.stick.openApproved.bind(stick.stick)
  stick.stick.openApproved = (kind, header, signal) => {
    if (header.op === 'image') imageUploads.push(Date.now())
    return originalOpen(kind, header, signal)
  }
  const stickCtx = await makeLlmContext(s)
  const stickAttachments = new LocalAttachmentStore(stickCtx, { dshHome: join(s.dir, 'stick-home') })
  const stickProvider = makeStickProvider(stickCtx, stick.stick)
  const providerId = sharedProviderId(ownerIdentity.deviceId)
  await broker.broker.setPermission({
    grantId: grant.grantId,
    stickId: stickIdentity.deviceId,
    machineId: grant.machineId,
    provider: 'scripted',
    model: 'model-a',
  })
  await waitFor(() => stickProvider.provider.provider === providerId, 5000, 'provider registered')
  await waitFor(() => stickProvider.provider.currentModels.some(model => model.id === 'model-a'), 5000, 'model list')
  return {
    scope: s,
    relay,
    owner,
    stick,
    ownerCtx,
    stickCtx,
    scripted,
    ownerAttachments,
    stickAttachments,
    providerId,
    grantId: grant.grantId,
    stickId: stickIdentity.deviceId,
    imageUploads,
    receivedImages,
  }
}

function imageMessage(ref: ImageAttachmentRef): RequestMessage {
  return {
    role: 'user',
    content: [
      { type: 'text', text: 'look' },
      { type: 'image', attachment: ref },
    ],
  }
}

describe('shared model images', () => {
  it('uploads image bytes once per link, stores them on the owner, and the owner adapter reads them', async () => {
    const t = await setup()
    const ref = await t.stickAttachments.saveImage({ data: new Uint8Array(PNG), mediaType: 'image/png', name: 'pic.png' })
    const first = await collectChunks(t.stickCtx.llm.stream({
      provider: t.providerId,
      model: 'model-a',
      messages: [imageMessage(ref)],
    }))
    expect(textOf(first)).toBe('ok')
    expect(t.imageUploads).toHaveLength(1)
    expect(t.receivedImages).toHaveLength(1)
    const received = t.receivedImages[0]!
    expect(received.bytes.byteLength).toBeGreaterThan(0)
    expect(['image/png', 'image/webp', 'image/jpeg']).toContain(received.ref.mediaType)
    expect(await t.ownerAttachments.imageExists(received.ref)).toBe(true)

    const second = await collectChunks(t.stickCtx.llm.stream({
      provider: t.providerId,
      model: 'model-a',
      messages: [imageMessage(ref)],
    }))
    expect(textOf(second)).toBe('ok')
    expect(t.imageUploads).toHaveLength(1)
    expect(t.receivedImages).toHaveLength(2)
  })

  it('requires a new upload after the link is replaced', async () => {
    const t = await setup()
    const ref = await t.stickAttachments.saveImage({ data: new Uint8Array(PNG), mediaType: 'image/png', name: 'pic.png' })
    const first = await collectChunks(t.stickCtx.llm.stream({
      provider: t.providerId,
      model: 'model-a',
      messages: [imageMessage(ref)],
    }))
    expect(textOf(first)).toBe('ok')
    expect(t.imageUploads).toHaveLength(1)
    t.stick.stick.link?.close('cut')
    await waitFor(() => t.stick.stick.status().state === 'disconnected', 5000, 'disconnected')
    await waitFor(() => t.stick.stick.status().state === 'approved', 5000, 'approved again')
    const second = await collectChunks(t.stickCtx.llm.stream({
      provider: t.providerId,
      model: 'model-a',
      messages: [imageMessage(ref)],
    }))
    expect(textOf(second)).toBe('ok')
    expect(t.imageUploads).toHaveLength(2)
  })

  it('refuses a request that references an image not uploaded over the same link', async () => {
    const t = await setup()
    const stream = t.stick.stick.openApproved(MODEL_STREAM_KIND, { v: 1, requestId: 'raw-image', op: 'request' })
    const line = `${JSON.stringify({
      type: 'request',
      request: {
        model: 'model-a',
        messages: [{
          role: 'user',
          content: [{
            type: 'image',
            attachment: {
              attachmentId: 'not-uploaded',
              mediaType: 'image/png',
              bytes: 1,
              width: 1,
              height: 1,
            },
          }],
        }],
      },
    })}\n`
    await stream.send(new Uint8Array(Buffer.from(line, 'utf8')))
    stream.end()
    const reader = new WireLineReader(stream, MAX_MODEL_MESSAGE_BYTES)
    const answer = parseModelWireMessage((await reader.nextLine()) ?? '')
    expect(answer.type).toBe('error')
    if (answer.type === 'error') expect(answer.failure.code).toBe('INVALID_REQUEST')
    stream.cancel('done')
    expect(t.scripted.calls).toHaveLength(0)
  })
})
