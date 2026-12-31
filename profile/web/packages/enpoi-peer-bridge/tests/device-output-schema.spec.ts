/**
 * Output-schema conformance for the device tools using REAL results from the
 * real host services (`PeerExecService`, `PeerAdminService`), not hand-written
 * fakes. A newer device may send extra fields; the tools must project results
 * onto their shipped closed schemas so an older caller never rejects them.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { withPeerAuth } from '../../../../../packages/api/peer/src/host.ts'
import { PeerPairingsStore } from '../../../../../packages/api/peer/src/pairings.ts'
import { PeerExecService } from '../../../../../packages/api/peer/src/remote-exec/service.ts'
import { PeerAdminService } from '../../../../../packages/api/peer/src/admin/service.ts'
import { ExecAuditLog } from '../../../../../packages/api/peer/src/remote-exec/audit.ts'
import { conformToSchema, registerRemoteExecTools } from '../src/remote-exec-tools.ts'
import { registerPeerAdminTools } from '../src/admin-tools.ts'
import { rpcResponse } from './helpers.ts'
import { exerciseToolOutput, type OutputContractTool } from '../../../tests/tool-output-schema.ts'

async function check(tool: OutputContractTool, args: unknown, label: string): Promise<void> {
  const value = await exerciseToolOutput(tool, args, {}, label)
  expect(value, label).toMatchObject({ ok: true })
}

const roots: string[] = []
const contexts: Context[] = []

afterEach(() => {
  for (const ctx of contexts.splice(0)) void ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface RegisteredTool extends OutputContractTool {
  readonly name: string
  execute(args: unknown, exec?: unknown): Promise<unknown>
}

async function realHost() {
  const root = mkdtempSync(join(tmpdir(), 'w170-device-schema-'))
  roots.push(root)
  const pairingsPath = join(root, 'pairings.yaml')
  writeFileSync(pairingsPath, [
    'version: 1',
    'device: host-b',
    'pairings:',
    '  - alias: caller',
    '    peer: host-a',
    '    endpoint: https://127.0.0.1:9',
    '    outboundToken: tok',
    '    exposure: debug',
    '    insecure: true',
    '    create:',
    '      freshOnly: true',
    '    exec:',
    '      mode: allow',
    `      workspaceRoots: [${JSON.stringify(root)}]`,
    '',
  ].join('\n'))
  const pairings = new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'), { pairsDir: join(root, 'pairs') })
  const ctx = new Context()
  contexts.push(ctx)
  const auditPath = join(root, 'audit.jsonl')
  const exec = new PeerExecService(ctx, { pairings, home: root, auditPath })
  const updateStatus = {
    state: 'available',
    current: { version: '0.2.3-enpoi.2.84', commit: 'abc', channel: 'stable' },
    latest: { version: '0.2.3-enpoi.2.85', commit: 'def', releasedAt: '', notes: [] },
  }
  const updateService = {
    status: () => updateStatus,
    run: () => null,
    checkNow: async () => updateStatus,
    start: async () => null,
    apply: () => null,
  }
  const admin = new PeerAdminService(ctx, {
    pairings,
    home: root,
    audit: new ExecAuditLog(auditPath, 64 * 1024),
    now: () => 1_700_000_000_000,
    uptimeSec: () => 125,
    sleepMode: () => 'awake',
    update: () => updateService,
  })
  const sample = join(root, 'sample.txt')
  writeFileSync(sample, 'hello world\nsecond line\n')
  const real = await withPeerAuth(undefined, async () => {
    const write = await exec.fsWrite({ path: sample, content: 'hello world\nsecond line\n', mode: 0o644 })
    const read = await exec.fsRead({ path: sample, encoding: 'base64' })
    const list = await exec.fsList({ path: root })
    const stat = await exec.fsStat({ path: sample })
    const grep = await exec.fsGrep({ pattern: 'hello', cwd: root })
    const sysinfo = exec.sysinfo()
    const run = await exec.exec({ command: 'printf hi' })
    const info = admin.info({})
    const update = await admin.update({ action: 'check' })
    const restart = admin.restart({ maxWaitSec: 60, reason: 'schema test' })
    return { write, read, list, stat, grep, sysinfo, run, info, update, restart }
  })
  return { root, pairingsPath, sample, real }
}

function bridgeTools(pairingsPath: string, handler: (path: string, body: unknown) => Response): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>()
  const ctx = {
    tools: { register: (definition: RegisteredTool) => { tools.set(definition.name, definition); return () => {} } },
    logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
    get: () => undefined,
  } as unknown as Context
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined
    return handler(new URL(url).pathname, body)
  }) as typeof fetch
  registerRemoteExecTools(ctx, { pairingsPath }, { fetch: fetchImpl })
  registerPeerAdminTools(ctx, { pairingsPath }, { fetch: fetchImpl, home: dirname(pairingsPath) })
  return tools
}

describe('device tool output schemas with real host results', () => {
  it('validates every remote-exec tool result from the real PeerExecService', async () => {
    const { pairingsPath, sample, real } = await realHost()
    const handshake = { mode: 'allow', forwardAsk: false, workspaceRoots: [], maxOutputBytes: 1_048_576, maxTimeoutMs: 120_000 }
    const tools = bridgeTools(pairingsPath, (path) => {
      if (path.endsWith('/exec')) return rpcResponse(real.run)
      if (path.endsWith('/fsRead')) return rpcResponse(real.read)
      if (path.endsWith('/fsWrite')) return rpcResponse(real.write)
      if (path.endsWith('/fsList')) return rpcResponse(real.list)
      if (path.endsWith('/fsStat')) return rpcResponse(real.stat)
      if (path.endsWith('/fsGrep')) return rpcResponse(real.grep)
      if (path.endsWith('/sysinfo')) return rpcResponse(real.sysinfo)
      if (path.endsWith('/handshake')) return rpcResponse(handshake)
      if (path.endsWith('/pending')) return rpcResponse({ asks: [] })
      return rpcResponse({})
    })
    await check(tools.get('peer_exec')!, { device: 'caller', command: 'printf hi' }, 'peer_exec')
    await check(tools.get('peer_fs_read')!, { device: 'caller', path: sample }, 'peer_fs_read')
    await check(tools.get('peer_fs_write')!, { device: 'caller', path: sample, content: 'x' }, 'peer_fs_write')
    await check(tools.get('peer_fs_list')!, { device: 'caller', path: join(sample, '..') }, 'peer_fs_list')
    await check(tools.get('peer_fs_stat')!, { device: 'caller', path: sample }, 'peer_fs_stat')
    await check(tools.get('peer_fs_grep')!, { device: 'caller', pattern: 'hello' }, 'peer_fs_grep')
    await check(tools.get('peer_sysinfo')!, { device: 'caller' }, 'peer_sysinfo')
    await check(tools.get('peer_fs_edit')!, { device: 'caller', path: sample, oldString: 'hello', newString: 'hi' }, 'peer_fs_edit')
  })

  it('drops extra fields a newer device may send without breaking the closed schema', async () => {
    const { pairingsPath, sample, real } = await realHost()
    const handshake = { mode: 'allow', forwardAsk: false, workspaceRoots: [], maxOutputBytes: 1_048_576, maxTimeoutMs: 120_000 }
    const withExtras = (value: object) => ({ ...value, futureField: 'from-a-newer-device', atimeMs: 1, ctimeMs: 2, pattern: 'p', cwd: '/c' })
    const tools = bridgeTools(pairingsPath, (path) => {
      if (path.endsWith('/exec')) return rpcResponse(withExtras(real.run))
      if (path.endsWith('/fsRead')) return rpcResponse(withExtras(real.read))
      if (path.endsWith('/fsWrite')) return rpcResponse(withExtras(real.write))
      if (path.endsWith('/fsList')) return rpcResponse({ ...real.list, entries: real.list.entries.map(entry => withExtras(entry)) })
      if (path.endsWith('/fsStat')) return rpcResponse(withExtras(real.stat))
      if (path.endsWith('/fsGrep')) return rpcResponse({ ...real.grep, matches: real.grep.matches.map(match => withExtras(match)) })
      if (path.endsWith('/sysinfo')) return rpcResponse(withExtras(real.sysinfo))
      if (path.endsWith('/handshake')) return rpcResponse(handshake)
      if (path.endsWith('/pending')) return rpcResponse({ asks: [] })
      return rpcResponse({})
    })
    await check(tools.get('peer_exec')!, { device: 'caller', command: 'printf hi' }, 'peer_exec extras')
    await check(tools.get('peer_fs_read')!, { device: 'caller', path: sample }, 'peer_fs_read extras')
    await check(tools.get('peer_fs_write')!, { device: 'caller', path: sample, content: 'x' }, 'peer_fs_write extras')
    await check(tools.get('peer_fs_list')!, { device: 'caller', path: join(sample, '..') }, 'peer_fs_list extras')
    await check(tools.get('peer_fs_stat')!, { device: 'caller', path: sample }, 'peer_fs_stat extras')
    await check(tools.get('peer_fs_grep')!, { device: 'caller', pattern: 'hello' }, 'peer_fs_grep extras')
    await check(tools.get('peer_sysinfo')!, { device: 'caller' }, 'peer_sysinfo extras')
  })

  it('validates admin tool results from the real PeerAdminService', async () => {
    const { pairingsPath, real } = await realHost()
    const handshake = {
      protocolVersion: 1, harnessVersion: '0.2.3-enpoi.2.85', schemaDigest: 'd', methodsDigest: 'm',
      instanceId: 'i', hostDevice: 'hostb', capabilities: ['device-admin'], pairings: [],
    }
    const tools = bridgeTools(pairingsPath, (path) => {
      if (path.endsWith('/api/peer/handshake')) return rpcResponse(handshake)
      if (path.endsWith('/api/peer.admin/info')) return rpcResponse(real.info)
      if (path.endsWith('/api/peer.admin/update')) return rpcResponse(real.update)
      if (path.endsWith('/api/peer.admin/restart')) return rpcResponse(real.restart)
      if (path.endsWith('/api/peer.exec/sysinfo')) return rpcResponse(real.sysinfo)
      if (path.endsWith('/api/peer.exec/handshake')) return rpcResponse({ mode: 'allow', forwardAsk: false, workspaceRoots: [] })
      return rpcResponse({})
    })
    await check(tools.get('peer_device_info')!, { device: 'caller' }, 'peer_device_info')
    await check(tools.get('peer_update')!, { device: 'caller', action: 'check' }, 'peer_update')
    await check(tools.get('peer_restart')!, { device: 'caller', maxWaitSec: 60 }, 'peer_restart')
  })
})


describe('conformToSchema', () => {
  it('chooses the oneOf branch that matches the value', () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        value: {
          oneOf: [
            { type: 'object', additionalProperties: false, properties: { a: { type: 'string' } }, required: ['a'] },
            { type: 'object', additionalProperties: false, properties: { b: { type: 'number' } }, required: ['b'] },
          ],
        },
      },
    }
    expect(conformToSchema(schema, { value: { b: 2, extra: 'x' } })).toEqual({ value: { b: 2 } })
    expect(conformToSchema(schema, { value: { a: 'one', extra: 'x' } })).toEqual({ value: { a: 'one' } })
  })

  it('keeps extra fields on an object schema without additionalProperties and drops them when closed', () => {
    const open = { type: 'object', properties: { known: { type: 'string' } } }
    expect(conformToSchema(open, { known: 'x', extra: 1 })).toEqual({ known: 'x', extra: 1 })
    const closed = { type: 'object', additionalProperties: false, properties: { known: { type: 'string' } } }
    expect(conformToSchema(closed, { known: 'x', extra: 1 })).toEqual({ known: 'x' })
  })
})

describe('userConfirmed on destructive peer tools', () => {
  it('declares userConfirmed on peer_exec, peer_update and peer_restart', () => {
    const tools = bridgeTools('/tmp/nonexistent-pairings.yaml', () => rpcResponse({}))
    for (const name of ['peer_exec', 'peer_update', 'peer_restart']) {
      const tool = tools.get(name) as unknown as { parameters?: { properties?: Record<string, unknown> } }
      expect(tool.parameters?.properties?.userConfirmed, name).toMatchObject({ type: 'boolean' })
    }
  })

  it('sends userConfirmed only when the host advertises support', async () => {
    const { pairingsPath, real } = await realHost()
    const bodies: Array<{ path: string; body: unknown }> = []
    let execCapabilities = ['run', 'exec']
    let adminCapabilities = ['device-admin']
    const tools = bridgeTools(pairingsPath, (path, body) => {
      bodies.push({ path, body })
      if (path.endsWith('/api/peer/handshake')) {
        return rpcResponse({
          protocolVersion: 1, harnessVersion: '0.2.3-enpoi.2.85', schemaDigest: 'd', methodsDigest: 'm',
          instanceId: 'i', hostDevice: 'hostb', capabilities: adminCapabilities, pairings: [],
        })
      }
      if (path.endsWith('/exec')) return rpcResponse(real.run)
      if (path.endsWith('/handshake')) return rpcResponse({ mode: 'allow', forwardAsk: false, workspaceRoots: [], capabilities: execCapabilities })
      if (path.endsWith('/pending')) return rpcResponse({ asks: [] })
      if (path.endsWith('/api/peer.admin/info')) return rpcResponse(real.info)
      if (path.endsWith('/api/peer.admin/update')) return rpcResponse(real.update)
      return rpcResponse({})
    })
    const requestOf = (suffix: string) => bodies.filter(entry => entry.path.endsWith(suffix)).at(-1)?.body as { payload?: { args?: { request?: Record<string, unknown> } } } | undefined
    await tools.get('peer_exec')!.execute({ device: 'caller', command: 'printf hi', userConfirmed: true }, {})
    expect(requestOf('/exec')?.payload?.args?.request?.userConfirmed).toBeUndefined()
    await tools.get('peer_update')!.execute({ device: 'caller', action: 'check', userConfirmed: true }, {})
    expect(requestOf('/api/peer.admin/update')?.payload?.args?.request?.userConfirmed).toBeUndefined()

    execCapabilities = ['run', 'exec', 'exec.user-confirmed']
    adminCapabilities = ['device-admin', 'user-confirmed']
    await tools.get('peer_exec')!.execute({ device: 'caller', command: 'printf hi', userConfirmed: true }, {})
    expect(requestOf('/exec')?.payload?.args?.request?.userConfirmed).toBe(true)
    await tools.get('peer_update')!.execute({ device: 'caller', action: 'check', userConfirmed: true }, {})
    expect(requestOf('/api/peer.admin/update')?.payload?.args?.request?.userConfirmed).toBe(true)
  })
})
