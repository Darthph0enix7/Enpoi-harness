/**
 * Device tools against the REAL connections, stick-access and llm-shared
 * services. Every success and failure result is validated against the shipped
 * output schema, so a service view that omits a field (for example `online` on
 * a freshly accepted pair) cannot make the tool report invalid output.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ConnectionsService,
  generateDeviceKeys,
  joinProofData,
  signWithIdentity,
} from '@deepseek-ai/dsh-api-peer'
import { StickAccessService } from '@deepseek-ai/dsh-api-stick-access'
import { SharedModelBroker } from '../../../../../packages/llm/llm-shared/src/index.ts'
import { registerDeviceTools } from '../src/device-tools.ts'
import { exerciseToolOutput, type OutputContractTool } from '../../../tests/tool-output-schema.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface RegisteredTool extends OutputContractTool {
  name: string
  execute(args: unknown, exec?: unknown): Promise<unknown>
}

async function makeRealHarness() {
  const root = mkdtempSync(join(tmpdir(), 'w170-device-real-'))
  roots.push(root)
  const connectionsDir = join(root, 'connections')
  const identityPath = join(connectionsDir, 'identity.json')
  const pairsDir = join(connectionsDir, 'pairs')
  const ctx = new Context()
  contexts.push(ctx)
  let connectionsService: ConnectionsService | undefined
  const connections = {
    isRemoteEnabled: () => true,
    syncStatus: () => connectionsService!.sync.status(),
    syncSetMode: async (request: { deviceId: string; category: string; mode: string }) => {
      await connectionsService!.sync.setMode(request.deviceId, request.category as never, request.mode as never)
      return connectionsService!.sync.status()
    },
    syncSetKeys: async (request: { deviceId: string; enabled: boolean }) => {
      await connectionsService!.sync.setKeys(request.deviceId, request.enabled)
      return connectionsService!.sync.status()
    },
    syncSetGrants: async (request: { deviceId: string; enabled: boolean }) => {
      await connectionsService!.sync.setGrants(request.deviceId, request.enabled)
      return connectionsService!.sync.status()
    },
  }
  ctx.provide('connections', connections as never)
  ctx.provide('llm', {
    listProviders: () => [{ id: 'scripted' }],
    listModels: async (provider: string) => [{ provider, id: 'model-a', name: 'Model A' }],
    resolveModelInfo: async (provider: string, model: string) => ({
      provider, id: model, name: 'Model A', tools: true, inputModalities: ['text'],
    }),
  } as never)
  connectionsService = new ConnectionsService(ctx, {
    connectionsDir, identityPath, pairsDir,
    tailnet: {
      discover: async () => ({ available: false, devices: [] }),
      verifyCaller: async () => ({ verified: false }),
    } as never,
  })
  const stickAccess = new StickAccessService(ctx, {
    relayUrl: '',
    storeDir: join(root, 'stick-access'),
    connectionsDir,
    identityPath,
    pairsDir,
  })
  const llmShared = new SharedModelBroker(ctx, {
    storePath: join(root, 'llm-shared', 'model-permissions.json'),
    owner: stickAccess.owner,
  })
  const tools = new Map<string, RegisteredTool>()
  ctx.provide('tools', {
    register: (definition: RegisteredTool) => { tools.set(definition.name, definition); return () => {} },
  } as never)
  registerDeviceTools(ctx, { pairingsPath: join(root, 'pairings.yaml') }, {
    auditPath: join(root, 'connections', 'exec-audit.jsonl'),
    now: () => 1_000,
  })
  const exec = { agent: { session: { id: 'session-real' } } }
  const peerKeys = generateDeviceKeys()
  const peerId = randomUUID()
  await connectionsService.store.commitPair({
    deviceId: peerId,
    name: 'Laptop',
    peerPublicKeys: { x25519: peerKeys.x25519Public, ed25519: peerKeys.ed25519Public },
    nonce: 'nonce-real-1234567890',
    endpoints: [{ url: 'http://127.0.0.1:9', kind: 'loopback' }],
    fingerprint: 'fp-laptop',
  })
  const invite = await connectionsService.store.createInvite([{ url: 'http://127.0.0.1:9', kind: 'loopback' }])
  const joinerKeys = generateDeviceKeys()
  const joinerId = randomUUID()
  const requestId = 'request-real-12345678'
  const proofNonce = 'proof-real'
  await connectionsService.store.handleJoin({
    requestId,
    pollToken: 'poll-token-real-1234567890',
    inviteNonce: invite.nonce,
    deviceId: joinerId,
    deviceName: 'Phone',
    fingerprint: 'fp-phone',
    publicKeys: { x25519: joinerKeys.x25519Public, ed25519: joinerKeys.ed25519Public },
    endpoints: [{ url: 'http://127.0.0.1:9', kind: 'loopback' }],
    proof: { nonce: proofNonce, signature: signWithIdentity(joinerKeys, joinProofData(invite.nonce, joinerId, requestId, proofNonce)) },
  }, { allowLoopback: true })
  return { root, ctx, tools, exec, connectionsService, stickAccess, llmShared, peerId, requestId }
}

describe('device tools with real services', () => {
  it('validates success and failure results of every device tool against the shipped schemas', async () => {
    const h = await makeRealHarness()
    const call = async (name: string, args: unknown, label: string) => {
      const value = await exerciseToolOutput(h.tools.get(name)!, args, h.exec, label) as Record<string, unknown>
      return value
    }

    const list = await call('device_list', { includeStickMode: false }, 'device_list')
    expect(list).toMatchObject({ ok: true, warnings: [] })
    expect((list.paired as Array<Record<string, unknown>>).some(pair => pair.deviceId === h.peerId && pair.execModeDirection === 'inbound')).toBe(true)

    const pending = await call('device_pending', {}, 'device_pending')
    expect((pending.pending as Array<Record<string, unknown>>).some(entry => entry.requestId === h.requestId)).toBe(true)

    const approveUnconfirmed = await call('device_approve', { requestId: h.requestId }, 'device_approve unconfirmed')
    expect(approveUnconfirmed).toMatchObject({ ok: false, status: 'confirmation_required', fingerprint: 'fp-phone' })
    const approveFailure = await call('device_approve', { requestId: 'missing-request', userConfirmed: true }, 'device_approve failure')
    expect(approveFailure).toMatchObject({ ok: false })
    const approve = await call('device_approve', { requestId: h.requestId, userConfirmed: true }, 'device_approve')
    expect(approve).toMatchObject({ ok: true, approved: true, kind: 'pair' })
    expect((approve.pair as Record<string, unknown>).online).toBe(false)

    const refuseFailure = await call('device_refuse', { requestId: 'missing-request' }, 'device_refuse failure')
    expect(refuseFailure).toMatchObject({ ok: false })

    const modeOff = await call('device_mode_set', { device: h.peerId, mode: 'off' }, 'device_mode_set off')
    expect(modeOff).toMatchObject({ ok: true, mode: 'off' })
    const modeUnconfirmed = await call('device_mode_set', { device: h.peerId, mode: 'allow' }, 'device_mode_set unconfirmed')
    expect(modeUnconfirmed).toMatchObject({ ok: false, status: 'confirmation_required' })
    const modeAllow = await call('device_mode_set', { device: h.peerId, mode: 'allow', userConfirmed: true }, 'device_mode_set allow')
    expect(modeAllow).toMatchObject({ ok: true, mode: 'allow' })
    const modeFailure = await call('device_mode_set', { device: 'missing-device', mode: 'off' }, 'device_mode_set failure')
    expect(modeFailure).toMatchObject({ ok: false })

    const sharingGet = await call('device_sharing_get', {}, 'device_sharing_get')
    expect(sharingGet).toMatchObject({ ok: true, passwordSet: false })
    expect((sharingGet.pairedDevices as Array<Record<string, unknown>>).some(entry => entry.deviceId === h.peerId)).toBe(true)

    const setPermissionFailure = await call('device_sharing_set', { action: 'set-permission', grantId: 'missing-grant', provider: 'scripted', model: 'model-a', userConfirmed: true }, 'device_sharing_set failure')
    expect(setPermissionFailure).toMatchObject({ ok: false })
    const setModelsUnconfirmed = await call('device_sharing_set', { action: 'set-models', models: [{ provider: 'scripted', model: 'model-a' }] }, 'device_sharing_set models unconfirmed')
    expect(setModelsUnconfirmed).toMatchObject({ ok: false, status: 'confirmation_required' })
    const setModels = await call('device_sharing_set', { action: 'set-models', models: [{ provider: 'scripted', model: 'model-a' }], userConfirmed: true }, 'device_sharing_set models')
    expect(setModels).toMatchObject({ ok: true, applied: true })
    const setDefault = await call('device_sharing_set', { action: 'set-default', selector: { kind: 'none' } }, 'device_sharing_set default')
    expect(setDefault).toMatchObject({ ok: true, applied: true })
    const clear = await call('device_sharing_set', { action: 'clear-sharing' }, 'device_sharing_set clear')
    expect(clear).toMatchObject({ ok: true, applied: true })

    const pairedUnconfirmed = await call('device_sharing_set', { action: 'set-paired-providers', deviceId: h.peerId, mode: 'send', withKeys: true }, 'device_sharing_set paired unconfirmed')
    expect(pairedUnconfirmed).toMatchObject({ ok: false, status: 'confirmation_required' })
    const paired = await call('device_sharing_set', { action: 'set-paired-providers', deviceId: h.peerId, mode: 'send', withKeys: true, userConfirmed: true }, 'device_sharing_set paired')
    expect(paired).toMatchObject({ ok: true, applied: true, providerSharing: { providers: 'send', providerKeys: true } })

    const revokeUnconfirmed = await call('device_revoke', { deviceId: h.peerId }, 'device_revoke unconfirmed')
    expect(revokeUnconfirmed).toMatchObject({ ok: false, status: 'confirmation_required' })
    const revokeFailure = await call('device_revoke', { deviceId: 'missing-device', userConfirmed: true }, 'device_revoke failure')
    expect(revokeFailure).toMatchObject({ ok: false })
    const revoke = await call('device_revoke', { deviceId: h.peerId, userConfirmed: true }, 'device_revoke')
    expect(revoke).toMatchObject({ ok: true, revoked: true })
  })
})
