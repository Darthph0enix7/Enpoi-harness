/**
 * Device control tools: one device list, pending approvals, approve/refuse/
 * revoke/block, model sharing per device/stick, and the per-device Allow/Ask/Off
 * mode. Mutations that grant access require userConfirmed and are audited.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { registerDeviceTools } from '../src/device-tools.ts'
import { exerciseToolOutput, type OutputContractTool } from '../../../tests/tool-output-schema.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface RegisteredTool extends OutputContractTool {
  name: string
  execute(args: unknown, exec?: unknown): Promise<unknown>
}

function makeHarness(options: {
  failApprove?: boolean
  failAccept?: boolean
  failSetPermission?: boolean
  failSyncSetKeys?: boolean
  failSyncSetGrants?: boolean
  failListSticks?: boolean
  failPending?: boolean
  pairWithoutOnline?: boolean
  discover?: () => Promise<{ available: boolean; devices: Array<Record<string, unknown>> }>
  discoverTimeoutMs?: number
  tailnetFingerprint?: string
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'w170-device-tools-'))
  roots.push(root)
  const auditPath = join(root, 'connections', 'exec-audit.jsonl')
  const calls: Array<{ service: string; method: string; args: unknown }> = []
  const events: Array<{ event: string; data: unknown }> = []
  const pairs = [{
    deviceId: 'dev-1', name: 'Laptop', alias: 'laptop', fingerprint: 'fp', endpoints: [],
    online: true, execMode: 'ask' as 'allow' | 'ask' | 'off', exposure: 'debug', peerRelease: '2.84',
  }]
  const pendingJoins = [{
    requestId: 'req-1', deviceId: 'dev-2', deviceName: 'Phone', fingerprint: 'fp-1', endpoints: [], createdAt: 1, expiresAt: 2,
  }]
  const sticks = [{ deviceId: 'stick-1', name: 'USB stick', fingerprint: 'sfp', addedAt: 1 }]
  const stickPending = [{
    stickId: 'stick-1', stickName: 'USB stick', pcName: 'Mac', system: 'macOS', user: 'adam',
    machineId: 'm1', softwareVersion: '1.0', code: 'ABC123', requestedAt: 1, linkId: 'link-1',
  }]
  const grants = [{
    grantId: 'grant-1', stickId: 'stick-1', machineId: 'm1', ownerDeviceId: 'owner', scope: 'access',
    devices: ['owner'], models: [], issuedAt: 1, expiresAt: null,
  }]
  const targets = [{
    name: 'usb-stick', deviceId: 'stick-1', stickName: 'USB stick', ownerName: 'owner', online: true, alias: 'owner-alias',
  }]
  let permissions: Array<{
    id: string; grantId: string; stickId: string; machineId: string | null; provider: string; model: string; createdAt: number
  }> = [{
    id: 'perm-1', grantId: 'grant-1', stickId: 'stick-1', machineId: 'm1', provider: 'deepseek', model: 'deepseek-chat', createdAt: 1,
  }]
  let sharedModels = [{ provider: 'deepseek', model: 'deepseek-chat' }]
  let defaultSelector: { kind: 'none' } | { kind: 'family'; family: string } | { kind: 'model'; provider: string; model: string } = { kind: 'family', family: 'deepseek' }
  let lockedSticks = [{ stickId: 'stick-1', tries: 5, locked: true }]
  const sharingStatus = () => ({
    passwordSet: true, passwordDamaged: false, configDamaged: false,
    defaultSelector, sharedModels,
    resolvedModels: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', provider: 'deepseek', model: 'deepseek-chat', secret: 'x' }],
    lockedSticks, leases: [],
  })
  const syncState = {
    pairs: [{
      deviceId: 'dev-1', name: 'Laptop',
      modes: { providers: 'off' } as Record<string, string>,
      effective: { providers: 'off', 'provider-keys': 'off' } as Record<string, string>,
      withKeys: false, withGrants: false,
    }],
  }
  const connectionsSync = {
    syncStatus: () => syncState,
    syncSetMode: async (request: { deviceId: string; category: string; mode: string }) => {
      calls.push({ service: 'connectionsSync', method: 'syncSetMode', args: request })
      const pair = syncState.pairs.find(entry => entry.deviceId === request.deviceId)
      if (pair !== undefined) pair.modes[request.category] = request.mode
      return syncState
    },
    syncSetKeys: async (request: { deviceId: string; enabled: boolean }) => {
      calls.push({ service: 'connectionsSync', method: 'syncSetKeys', args: request })
      if (options.failSyncSetKeys === true) throw new Error('syncSetKeys failed')
      const pair = syncState.pairs.find(entry => entry.deviceId === request.deviceId)
      if (pair !== undefined) pair.withKeys = request.enabled
      return syncState
    },
    syncSetGrants: async (request: { deviceId: string; enabled: boolean }) => {
      calls.push({ service: 'connectionsSync', method: 'syncSetGrants', args: request })
      if (options.failSyncSetGrants === true) throw new Error('syncSetGrants failed')
      const pair = syncState.pairs.find(entry => entry.deviceId === request.deviceId)
      if (pair !== undefined) pair.withGrants = request.enabled
      return syncState
    },
  }
  const connectionsService = {
    list: () => ({ deviceId: 'self', deviceName: 'Self', fingerprint: 'self-fp', endpoints: [], pairs }),
    pending: () => pendingJoins,
    accept: async (request: { requestId: string }) => {
      calls.push({ service: 'connections', method: 'accept', args: request })
      if (options.failAccept === true) throw new Error('accept failed')
      if (options.pairWithoutOnline === true) {
        const { online: _online, ...rest } = pairs[0]!
        return { pair: rest }
      }
      return { pair: pairs[0] }
    },
    deny: async (request: { requestId: string }) => { calls.push({ service: 'connections', method: 'deny', args: request }); return { ok: true as const } },
    remove: async (request: { deviceId: string }) => { calls.push({ service: 'connections', method: 'remove', args: request }); return { removed: true } },
    discover: options.discover ?? (async () => ({
      available: true,
      devices: [{
        name: 'Tail', address: '100.1.1.1', port: 3080, endpoint: 'http://100.1.1.1:3080',
        ...(options.tailnetFingerprint === undefined ? {} : { fingerprint: options.tailnetFingerprint }),
      }],
    })),
    approveTailnet: async (request: { endpoint: string; name?: string }) => { calls.push({ service: 'connections', method: 'approveTailnet', args: request }); return { status: 'accepted' as const, hostName: 'Tail', fingerprint: 'tfp' } },
    store: {
      setPairExecMode: async (deviceId: string, mode: 'allow' | 'ask' | 'off') => {
        calls.push({ service: 'connections', method: 'setPairExecMode', args: { deviceId, mode } })
        const pair = pairs.find(entry => entry.deviceId === deviceId)
        if (pair !== undefined) pair.execMode = mode
        return pair
      },
    },
  }
  const owner = {
    listSticks: () => { if (options.failListSticks === true) throw new Error('sticks failed'); return sticks },
    listPending: () => { if (options.failPending === true) throw new Error('pending failed'); return stickPending },
    listGrants: () => grants,
    listCallTargets: () => targets,
    grantPc: () => ({ pcName: 'Mac', system: 'macOS', user: 'adam' }),
    approve: async (stickId: string, approveOptions: { linkId: string }) => {
      calls.push({ service: 'stick', method: 'approve', args: { stickId, ...approveOptions } })
      if (options.failApprove === true) throw new Error('approve failed')
      return grants[0]
    },
    refuse: async (stickId: string, options: { linkId: string }) => { calls.push({ service: 'stick', method: 'refuse', args: { stickId, ...options } }) },
    revoke: async (grantId: string) => { calls.push({ service: 'stick', method: 'revoke', args: { grantId } }); return true },
    blockStick: async (stickId: string) => { calls.push({ service: 'stick', method: 'blockStick', args: { stickId } }) },
  }
  const llmShared = {
    listPermissions: () => permissions,
    setPermission: async (input: Record<string, unknown>) => {
      calls.push({ service: 'llmShared', method: 'setPermission', args: input })
      if (options.failSetPermission === true) throw new Error('setPermission failed')
      const permission = { id: 'perm-2', grantId: String(input.grantId), stickId: String(input.stickId), machineId: input.machineId as string | null, provider: String(input.provider), model: String(input.model), createdAt: 2 }
      permissions = [...permissions, permission]
      return permission
    },
    removePermission: async (id: string) => { calls.push({ service: 'llmShared', method: 'removePermission', args: { id } }); permissions = permissions.filter(permission => permission.id !== id); return true },
    listOfferableModels: async () => [{ provider: 'deepseek', model: 'deepseek-chat', name: 'DeepSeek Chat' }],
    sharingStatus: async () => sharingStatus(),
    setSharingDefault: async (selector: typeof defaultSelector) => { calls.push({ service: 'llmShared', method: 'setSharingDefault', args: selector }); defaultSelector = selector; return sharingStatus() },
    setSharedModels: async (models: typeof sharedModels) => { calls.push({ service: 'llmShared', method: 'setSharedModels', args: models }); sharedModels = models; return sharingStatus() },
    unlockStickSharing: async (stickId: string) => { calls.push({ service: 'llmShared', method: 'unlockStickSharing', args: { stickId } }); lockedSticks = []; return sharingStatus() },
  }
  const tools = new Map<string, RegisteredTool>()
  const ctx = {
    tools: { register: (definition: RegisteredTool) => { tools.set(definition.name, definition); return () => {} } },
    logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
    get: (key: string) => key === 'connectionsService' ? connectionsService : key === 'connections' ? connectionsSync : key === 'stickAccess' ? { owner } : key === 'llmShared' ? llmShared : undefined,
    emit: (event: string, data: unknown) => { events.push({ event, data }) },
  } as unknown as Context
  registerDeviceTools(ctx, { pairingsPath: join(root, 'pairings.yaml') }, {
    auditPath, now: () => 1_000,
    ...(options.discoverTimeoutMs === undefined ? {} : { discoverTimeoutMs: options.discoverTimeoutMs }),
  })
  const exec = { agent: { session: { id: 'session-42' } } }
  const audit = () => readFileSync(auditPath, 'utf8').trim().split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Record<string, unknown>)
  return { tools, calls, events, exec, audit, pairs, syncState, permissions: () => permissions }
}

describe('device tools', () => {
  it('lists paired devices, discovered devices, sticks, approved computers, and sharing', async () => {
    const h = makeHarness()
    const value = await exerciseToolOutput(h.tools.get('device_list')!, { includeStickMode: false }, h.exec) as Record<string, unknown>
    expect(value).toMatchObject({
      ok: true,
      paired: [{ deviceId: 'dev-1', name: 'Laptop', online: true, version: '2.84', execMode: 'ask', exposure: 'debug' }],
      discovered: [{ name: 'Tail', endpoint: 'http://100.1.1.1:3080' }],
      sticks: [{ deviceId: 'stick-1', name: 'USB stick', online: true, targetName: 'usb-stick', sharedModels: [{ provider: 'deepseek', model: 'deepseek-chat' }] }],
      approvedComputers: [{ grantId: 'grant-1', pcName: 'Mac', stickName: 'USB stick', online: true, targetName: 'usb-stick', sharedModels: [{ provider: 'deepseek', model: 'deepseek-chat' }] }],
      sharing: { passwordSet: true, defaultSelector: { kind: 'family', family: 'deepseek' } },
    })
    expect(JSON.stringify(value)).not.toContain('passwordHash')
  })

  it('lists pending stick requests with the short code and computer name, and pairing requests', async () => {
    const h = makeHarness()
    const value = await exerciseToolOutput(h.tools.get('device_pending')!, {}, h.exec) as { pending: Array<Record<string, unknown>> }
    expect(value.pending).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'stick', code: 'ABC123', pcName: 'Mac', stickName: 'USB stick', linkId: 'link-1' }),
      expect.objectContaining({ kind: 'pair', requestId: 'req-1', deviceName: 'Phone', fingerprint: 'fp-1' }),
    ]))
  })

  it('requires userConfirmed for approve, shows the code, and audits who approved', async () => {
    const h = makeHarness()
    const unconfirmed = await exerciseToolOutput(h.tools.get('device_approve')!, { stickId: 'stick-1', linkId: 'link-1' }, h.exec) as Record<string, unknown>
    expect(unconfirmed).toMatchObject({ ok: false, status: 'confirmation_required', confirmationRequired: true, code: 'ABC123', pcName: 'Mac' })
    expect(h.calls.filter(call => call.method === 'approve')).toHaveLength(0)
    const confirmed = await exerciseToolOutput(h.tools.get('device_approve')!, { stickId: 'stick-1', linkId: 'link-1', userConfirmed: true }, h.exec) as Record<string, unknown>
    expect(confirmed).toMatchObject({ ok: true, approved: true, kind: 'stick', code: 'ABC123' })
    expect(h.calls.find(call => call.method === 'approve')?.args).toMatchObject({ stickId: 'stick-1', linkId: 'link-1' })
    expect(h.audit().at(-1)).toMatchObject({ kind: 'admin', caller: 'session-42', action: 'device-approve:stick', outcome: 'ok', userConfirmed: true })
  })

  it('approves a pairing request and a discovered tailnet device only with userConfirmed', async () => {
    const h = makeHarness({ tailnetFingerprint: 'tfp' })
    const pairUnconfirmed = await exerciseToolOutput(h.tools.get('device_approve')!, { requestId: 'req-1' }, h.exec) as Record<string, unknown>
    expect(pairUnconfirmed).toMatchObject({ ok: false, status: 'confirmation_required', fingerprint: 'fp-1' })
    const pairConfirmed = await exerciseToolOutput(h.tools.get('device_approve')!, { requestId: 'req-1', userConfirmed: true }, h.exec) as Record<string, unknown>
    expect(pairConfirmed).toMatchObject({ ok: true, approved: true, kind: 'pair' })
    const tailnetUnconfirmed = await exerciseToolOutput(h.tools.get('device_approve')!, { endpoint: 'http://100.1.1.1:3080' }, h.exec) as Record<string, unknown>
    expect(tailnetUnconfirmed).toMatchObject({ ok: false, status: 'confirmation_required', device: 'Tail', fingerprint: 'tfp' })
    const tailnetMismatch = await exerciseToolOutput(h.tools.get('device_approve')!, { endpoint: 'http://100.1.1.1:3080', fingerprint: 'other', userConfirmed: true }, h.exec) as Record<string, unknown>
    expect(tailnetMismatch).toMatchObject({ ok: false, error: { code: 'peer/conflict' } })
    const tailnetConfirmed = await exerciseToolOutput(h.tools.get('device_approve')!, { endpoint: 'http://100.1.1.1:3080', fingerprint: 'tfp', userConfirmed: true }, h.exec) as Record<string, unknown>
    expect(tailnetConfirmed).toMatchObject({ ok: true, approved: true, kind: 'tailnet', fingerprint: 'tfp' })
  })

  it('refuses pending stick and pairing requests and audits them', async () => {
    const h = makeHarness()
    const stick = await exerciseToolOutput(h.tools.get('device_refuse')!, { stickId: 'stick-1', linkId: 'link-1' }, h.exec) as Record<string, unknown>
    expect(stick).toMatchObject({ ok: true, refused: true, kind: 'stick' })
    const pair = await exerciseToolOutput(h.tools.get('device_refuse')!, { requestId: 'req-1' }, h.exec) as Record<string, unknown>
    expect(pair).toMatchObject({ ok: true, refused: true, kind: 'pair' })
    expect(h.calls.map(call => call.method)).toEqual(expect.arrayContaining(['refuse', 'deny']))
    expect(h.audit().map(entry => entry.action)).toEqual(expect.arrayContaining(['device-refuse:stick', 'device-refuse:pair']))
  })

  it('requires userConfirmed to revoke a grant, remove a pair, or block a stick', async () => {
    const h = makeHarness()
    const unconfirmed = await exerciseToolOutput(h.tools.get('device_revoke')!, { grantId: 'grant-1' }, h.exec) as Record<string, unknown>
    expect(unconfirmed).toMatchObject({ ok: false, status: 'confirmation_required', kind: 'grant' })
    expect(h.calls.filter(call => call.method === 'revoke')).toHaveLength(0)
    const grant = await exerciseToolOutput(h.tools.get('device_revoke')!, { grantId: 'grant-1', userConfirmed: true }, h.exec) as Record<string, unknown>
    expect(grant).toMatchObject({ ok: true, revoked: true, kind: 'grant' })
    const pair = await exerciseToolOutput(h.tools.get('device_revoke')!, { deviceId: 'dev-1', userConfirmed: true }, h.exec) as Record<string, unknown>
    expect(pair).toMatchObject({ ok: true, revoked: true, kind: 'pair' })
    const stick = await exerciseToolOutput(h.tools.get('device_revoke')!, { stickId: 'stick-1', userConfirmed: true }, h.exec) as Record<string, unknown>
    expect(stick).toMatchObject({ ok: true, revoked: true, kind: 'stick' })
    expect(h.calls.map(call => call.method)).toEqual(expect.arrayContaining(['revoke', 'remove', 'blockStick']))
    expect(h.audit().filter(entry => entry.action?.toString().startsWith('device-revoke')).every(entry => entry.userConfirmed === true)).toBe(true)
  })

  it('reads sharing without exposing the password and lists per-grant permissions', async () => {
    const h = makeHarness()
    const value = await exerciseToolOutput(h.tools.get('device_sharing_get')!, { includeOfferable: true }, h.exec) as Record<string, unknown>
    expect(value).toMatchObject({
      ok: true,
      passwordSet: true,
      defaultSelector: { kind: 'family', family: 'deepseek' },
      permissions: [{ id: 'perm-1', grantId: 'grant-1', stickName: 'USB stick', pcName: 'Mac', provider: 'deepseek', model: 'deepseek-chat' }],
      offerableModels: [{ provider: 'deepseek', model: 'deepseek-chat', name: 'DeepSeek Chat' }],
    })
    expect(JSON.stringify(value)).not.toMatch(/passwordHash|resumeKey/)
  })

  it('requires userConfirmed to widen sharing and allows narrowing without it', async () => {
    const h = makeHarness()
    const setUnconfirmed = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'set-permission', grantId: 'grant-1', provider: 'deepseek', model: 'deepseek-reasoner' }, h.exec) as Record<string, unknown>
    expect(setUnconfirmed).toMatchObject({ ok: false, status: 'confirmation_required' })
    expect(h.calls.filter(call => call.method === 'setPermission')).toHaveLength(0)
    const setConfirmed = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'set-permission', grantId: 'grant-1', provider: 'deepseek', model: 'deepseek-reasoner', userConfirmed: true }, h.exec) as Record<string, unknown>
    expect(setConfirmed).toMatchObject({ ok: true, applied: true, permission: { provider: 'deepseek', model: 'deepseek-reasoner' } })
    expect(h.calls.find(call => call.method === 'setPermission')?.args).toMatchObject({ grantId: 'grant-1', stickId: 'stick-1', machineId: 'm1' })
    const remove = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'remove-permission', permissionId: 'perm-1' }, h.exec) as Record<string, unknown>
    expect(remove).toMatchObject({ ok: true, applied: true, removed: 1 })
    const addModelsUnconfirmed = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'set-models', models: [{ provider: 'deepseek', model: 'deepseek-chat' }, { provider: 'deepseek', model: 'deepseek-reasoner' }] }, h.exec) as Record<string, unknown>
    expect(addModelsUnconfirmed).toMatchObject({ ok: false, status: 'confirmation_required' })
    const removeModelsUnconfirmed = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'set-models', models: [] }, h.exec) as Record<string, unknown>
    expect(removeModelsUnconfirmed).toMatchObject({ ok: false, status: 'confirmation_required', selector: { kind: 'family', family: 'deepseek' } })
    const removeModels = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'set-models', models: [], userConfirmed: true }, h.exec) as Record<string, unknown>
    expect(removeModels).toMatchObject({ ok: true, applied: true })
    const defaultUnconfirmed = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'set-default', selector: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' } }, h.exec) as Record<string, unknown>
    expect(defaultUnconfirmed).toMatchObject({ ok: false, status: 'confirmation_required' })
    const defaultNone = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'set-default', selector: { kind: 'none' } }, h.exec) as Record<string, unknown>
    expect(defaultNone).toMatchObject({ ok: true, applied: true })
    const removeModelsNoDefault = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'set-models', models: [] }, h.exec) as Record<string, unknown>
    expect(removeModelsNoDefault).toMatchObject({ ok: true, applied: true })
    const unlockUnconfirmed = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'unlock', stickId: 'stick-1' }, h.exec) as Record<string, unknown>
    expect(unlockUnconfirmed).toMatchObject({ ok: false, status: 'confirmation_required' })
    const unlock = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'unlock', stickId: 'stick-1', userConfirmed: true }, h.exec) as Record<string, unknown>
    expect(unlock).toMatchObject({ ok: true, applied: true })
    const clear = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'clear-sharing' }, h.exec) as Record<string, unknown>
    expect(clear).toMatchObject({ ok: true, applied: true })
    expect(h.audit().some(entry => entry.action === 'device-sharing:set-permission' && entry.userConfirmed === true)).toBe(true)
  })

  it('changes a paired device mode, requires userConfirmed to widen, and refuses a stick mode change', async () => {
    const h = makeHarness()
    const widenUnconfirmed = await exerciseToolOutput(h.tools.get('device_mode_set')!, { device: 'dev-1', mode: 'allow' }, h.exec) as Record<string, unknown>
    expect(widenUnconfirmed).toMatchObject({ ok: false, status: 'confirmation_required', previousMode: 'ask' })
    expect(h.calls.filter(call => call.method === 'setPairExecMode')).toHaveLength(0)
    const widen = await exerciseToolOutput(h.tools.get('device_mode_set')!, { device: 'dev-1', mode: 'allow', userConfirmed: true }, h.exec) as Record<string, unknown>
    expect(widen).toMatchObject({ ok: true, mode: 'allow', previousMode: 'ask', changed: true })
    expect(h.events.some(event => event.event === 'connections/pair-exec-mode')).toBe(true)
    const narrow = await exerciseToolOutput(h.tools.get('device_mode_set')!, { device: 'dev-1', mode: 'off' }, h.exec) as Record<string, unknown>
    expect(narrow).toMatchObject({ ok: true, mode: 'off', previousMode: 'allow', changed: true })
    const stick = await exerciseToolOutput(h.tools.get('device_mode_set')!, { device: 'stick-1', mode: 'allow', userConfirmed: true }, h.exec) as Record<string, unknown>
    expect(stick).toMatchObject({ ok: false, error: { code: 'peer/unsupported' } })
    const missing = await exerciseToolOutput(h.tools.get('device_mode_set')!, { device: 'nope', mode: 'ask' }, h.exec) as Record<string, unknown>
    expect(missing).toMatchObject({ ok: false, error: { code: 'device/not-found' } })
  })
  it('lists paired provider sharing, projects resolved models, and reports warnings for failed reads', async () => {
    const h = makeHarness({ failListSticks: true, failPending: true })
    const value = await exerciseToolOutput(h.tools.get('device_list')!, { includeStickMode: false }, h.exec) as Record<string, unknown>
    expect(value).toMatchObject({
      ok: true,
      paired: [{ deviceId: 'dev-1', execModeDirection: 'inbound', providerSharing: { providers: 'off', providerKeys: false, grants: false } }],
      sharing: { resolvedModels: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] },
    })
    expect((value.paired as Array<Record<string, unknown>>)[0]).not.toHaveProperty('sharedModels')
    expect(JSON.stringify(value.sharing)).not.toContain('secret')
    expect(value.warnings).toEqual(expect.arrayContaining([expect.stringContaining('sticks')]))
    const pending = await exerciseToolOutput(h.tools.get('device_pending')!, {}, h.exec) as Record<string, unknown>
    expect(pending.warnings).toEqual(expect.arrayContaining([expect.stringContaining('stick pending requests')]))
  })

  it('times out tailnet discovery and reports a warning instead of hanging', async () => {
    const h = makeHarness({
      discover: () => new Promise(() => {}),
      discoverTimeoutMs: 20,
    })
    const value = await exerciseToolOutput(h.tools.get('device_list')!, { includeStickMode: false }, h.exec) as Record<string, unknown>
    expect(value).toMatchObject({ ok: true, discovered: [] })
    expect(value.warnings).toEqual(expect.arrayContaining([expect.stringContaining('tailnet discovery')]))
  })

  it('returns a structured failure and a failed audit entry when approve throws', async () => {
    const h = makeHarness({ failApprove: true })
    const result = await exerciseToolOutput(h.tools.get('device_approve')!, { stickId: 'stick-1', linkId: 'link-1', userConfirmed: true }, h.exec) as Record<string, unknown>
    expect(result).toMatchObject({ ok: false, error: { message: 'approve failed' } })
    expect(h.audit().at(-1)).toMatchObject({ action: 'device-approve:stick', outcome: 'failed', reason: 'approve failed', userConfirmed: true })
  })

  it('projects a pair view from accept even when the service omits online', async () => {
    const h = makeHarness({ pairWithoutOnline: true })
    const result = await exerciseToolOutput(h.tools.get('device_approve')!, { requestId: 'req-1', userConfirmed: true }, h.exec) as Record<string, unknown>
    expect(result).toMatchObject({ ok: true, approved: true, pair: { deviceId: 'dev-1', online: false, execModeDirection: 'inbound' } })
  })

  it('returns a structured failure and a failed audit entry when setPermission throws', async () => {
    const h = makeHarness({ failSetPermission: true })
    const result = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'set-permission', grantId: 'grant-1', provider: 'deepseek', model: 'deepseek-reasoner', userConfirmed: true }, h.exec) as Record<string, unknown>
    expect(result).toMatchObject({ ok: false, error: { message: 'setPermission failed' } })
    expect(h.audit().at(-1)).toMatchObject({ action: 'device-sharing:set-permission', outcome: 'failed', reason: 'setPermission failed', userConfirmed: true })
  })

  it('keeps confirmation details for sharing changes', async () => {
    const h = makeHarness()
    const setPermission = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'set-permission', grantId: 'grant-1', provider: 'deepseek', model: 'deepseek-reasoner' }, h.exec) as Record<string, unknown>
    expect(setPermission).toMatchObject({ ok: false, status: 'confirmation_required', grantId: 'grant-1', provider: 'deepseek', model: 'deepseek-reasoner' })
    const setModels = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'set-models', models: [{ provider: 'deepseek', model: 'deepseek-reasoner' }] }, h.exec) as Record<string, unknown>
    expect(setModels).toMatchObject({ ok: false, status: 'confirmation_required', models: [{ provider: 'deepseek', model: 'deepseek-reasoner' }] })
    const setDefault = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'set-default', selector: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' } }, h.exec) as Record<string, unknown>
    expect(setDefault).toMatchObject({ ok: false, status: 'confirmation_required', selector: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' } })
  })

  it('clear-sharing removes per-computer permissions and says leases ended', async () => {
    const h = makeHarness()
    const result = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'clear-sharing' }, h.exec) as Record<string, unknown>
    expect(result).toMatchObject({ ok: true, applied: true, removed: 1 })
    expect(String(result.summary)).toMatch(/permission/i)
    expect(String(result.summary)).toMatch(/leases/i)
    expect(h.permissions()).toEqual([])
  })

  it('exposes paired provider sharing and requires confirmation to widen it', async () => {
    const h = makeHarness()
    const get = await exerciseToolOutput(h.tools.get('device_sharing_get')!, {}, h.exec) as Record<string, unknown>
    expect(get).toMatchObject({ pairedDevices: [{ deviceId: 'dev-1', name: 'Laptop', providerSharing: { providers: 'off', providerKeys: false, grants: false } }] })
    const unconfirmed = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'set-paired-providers', deviceId: 'dev-1', mode: 'send', withKeys: true }, h.exec) as Record<string, unknown>
    expect(unconfirmed).toMatchObject({ ok: false, status: 'confirmation_required', deviceId: 'dev-1', mode: 'send', withKeys: true })
    const confirmed = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'set-paired-providers', deviceId: 'dev-1', mode: 'send', withKeys: true, userConfirmed: true }, h.exec) as Record<string, unknown>
    expect(confirmed).toMatchObject({ ok: true, applied: true, providerSharing: { providers: 'send', providerKeys: true } })
    const narrow = await exerciseToolOutput(h.tools.get('device_sharing_set')!, { action: 'set-paired-providers', deviceId: 'dev-1', mode: 'off', withKeys: false }, h.exec) as Record<string, unknown>
    expect(narrow).toMatchObject({ ok: true, applied: true, providerSharing: { providers: 'off', providerKeys: false } })
  })

  it('requires confirmation for an unknown previous mode except off and states the direction', async () => {
    const h = makeHarness()
    delete (h.pairs[0] as { execMode?: string }).execMode
    const ask = await exerciseToolOutput(h.tools.get('device_mode_set')!, { device: 'dev-1', mode: 'ask' }, h.exec) as Record<string, unknown>
    expect(ask).toMatchObject({ ok: false, status: 'confirmation_required' })
    expect(String(ask.summary)).toContain('may do on this host')
    const off = await exerciseToolOutput(h.tools.get('device_mode_set')!, { device: 'dev-1', mode: 'off' }, h.exec) as Record<string, unknown>
    expect(off).toMatchObject({ ok: true, mode: 'off' })
  })

  it('orders paired provider changes: narrowing off first, widening on last, and reports partial failure', async () => {
    const h = makeHarness()
    const pair = h.syncState.pairs[0]!
    pair.modes.providers = 'send'
    pair.withKeys = true
    pair.withGrants = true
    const narrowed = await exerciseToolOutput(h.tools.get('device_sharing_set')!, {
      action: 'set-paired-providers', deviceId: 'dev-1', mode: 'off', withKeys: false, withGrants: false, userConfirmed: true,
    }, h.exec) as Record<string, unknown>
    expect(narrowed).toMatchObject({ ok: true, appliedSteps: ['keys:off', 'grants:off', 'providers:off'] })
    expect(h.calls.filter(call => call.service === 'connectionsSync').map(call => call.method)).toEqual([
      'syncSetKeys', 'syncSetGrants', 'syncSetMode',
    ])

    const h2 = makeHarness()
    const widened = await exerciseToolOutput(h2.tools.get('device_sharing_set')!, {
      action: 'set-paired-providers', deviceId: 'dev-1', mode: 'send', withKeys: true, withGrants: true, userConfirmed: true,
    }, h2.exec) as Record<string, unknown>
    expect(widened).toMatchObject({ ok: true, appliedSteps: ['providers:send', 'keys:on', 'grants:on'] })
    expect(h2.calls.filter(call => call.service === 'connectionsSync').map(call => call.method)).toEqual([
      'syncSetMode', 'syncSetKeys', 'syncSetGrants',
    ])

    const h3 = makeHarness({ failSyncSetKeys: true })
    const partial = await exerciseToolOutput(h3.tools.get('device_sharing_set')!, {
      action: 'set-paired-providers', deviceId: 'dev-1', mode: 'send', withKeys: true, userConfirmed: true,
    }, h3.exec) as Record<string, unknown>
    expect(partial).toMatchObject({
      ok: false,
      appliedSteps: ['providers:send'],
      providerSharing: { providers: 'send', providerKeys: false },
      error: { message: 'syncSetKeys failed' },
    })
    expect(h3.audit().at(-1)).toMatchObject({ action: 'device-sharing:set-paired-providers', outcome: 'failed' })
  })

  it('states in the confirmation that withKeys copies real provider keys', async () => {
    const h = makeHarness()
    const result = await exerciseToolOutput(h.tools.get('device_sharing_set')!, {
      action: 'set-paired-providers', deviceId: 'dev-1', mode: 'send', withKeys: true,
    }, h.exec) as Record<string, unknown>
    expect(result).toMatchObject({ ok: false, status: 'confirmation_required' })
    expect(String(result.summary)).toMatch(/withKeys copies real provider keys/i)
  })

})
