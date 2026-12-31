import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { apply } from '../src/index.ts'

const policySource = readFileSync(new URL('../../enpoi-capabilities/src/policy.ts', import.meta.url), 'utf8')

function shippedPolicy(name: string): string | undefined {
  return new RegExp(`\\b${name}: '([^']+)'`, 'u').exec(policySource)?.[1]
}

interface FakeTool { name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }

function harness(overrides: Record<string, unknown> = {}): {
  tools: Map<string, FakeTool>
  calls: Array<{ method: string; input: unknown }>
  approvals: string[]
} {
  const tools = new Map<string, FakeTool>()
  const calls: Array<{ method: string; input: unknown }> = []
  const approvals: string[] = []
  const pending = [{ requestId: 'r1', deviceName: 'Laptop', fingerprint: 'ab12-cd34' }]
  const service = {
    list() { return { deviceId: 'd1', deviceName: 'Host', fingerprint: 'ff', pairs: [] } },
    pending() { return pending },
    async invite() { return { token: 'enpoi-pair:v1:x', expiresAt: 1 } },
    async join(input: unknown) { calls.push({ method: 'join', input }); return { requestId: 'r1' } },
    async accept(input: unknown) { calls.push({ method: 'accept', input }); return { pair: { deviceId: 'd2' } } },
    async deny(input: unknown) { calls.push({ method: 'deny', input }); return { ok: true } },
    async remove(input: unknown) { calls.push({ method: 'remove', input }); return { removed: true } },
    async rename(input: unknown) { calls.push({ method: 'rename', input }); return { pair: {} } },
  }
  const remote = {
    async status() { return { remote: { enabled: false } } },
    async setRemote(enabled: boolean) { calls.push({ method: 'setRemote', input: enabled }); return { remote: { enabled } } },
    syncStatus() { return { pairs: [], pins: [], log: [] } },
    async syncSetMode(input: unknown) { calls.push({ method: 'syncSetMode', input }); return { pairs: [], pins: [], log: [] } },
    async syncSetKeys(input: unknown) { calls.push({ method: 'syncSetKeys', input }); return { pairs: [], pins: [], log: [] } },
    async syncSetGrants(input: unknown) { calls.push({ method: 'syncSetGrants', input }); return { pairs: [], pins: [], log: [] } },
    async syncNow(input: unknown) { calls.push({ method: 'syncNow', input }); return { pairs: [], pins: [], log: [] } },
    async syncResolve(input: unknown) { calls.push({ method: 'syncResolve', input }); return { pairs: [], pins: [], log: [] } },
  }
  const approval = {
    async request(input: { reason: string }) {
      approvals.push(input.reason)
      return 'allowed-once'
    },
  }
  const services = new Map<string, unknown>([
    ['connectionsService', service], ['connections', remote], ['approval', approval], ...Object.entries(overrides),
  ])
  const ctx = {
    get(key: string) { return services.get(key) },
    tools: { register(tool: FakeTool) { tools.set(tool.name, tool) } },
  }
  apply(ctx as never)
  return { tools, calls, approvals }
}

describe('connections creator tools', () => {
  it('registers every tool and keeps mutating defaults on ask', () => {
    const { tools } = harness()
    const names = [
      'connections_status', 'connections_invite', 'connections_join', 'connections_pending',
      'connections_accept', 'connections_deny', 'connections_remove', 'connections_rename',
      'connections_sync_status', 'connections_sync_set', 'connections_sync_now',
      'connections_sync_resolve', 'connections_remote_set',
    ]
    expect([...tools.keys()].sort()).toEqual([...names].sort())
    expect(shippedPolicy('connections_status')).toBe('allow')
    expect(shippedPolicy('connections_pending')).toBe('allow')
    expect(shippedPolicy('connections_sync_status')).toBe('allow')
    for (const name of names.filter(entry => !['connections_status', 'connections_pending', 'connections_sync_status'].includes(entry))) {
      expect(shippedPolicy(name)).toBe('ask')
    }
  })

  it('reads status and asks the human before accepting a pair, naming device and fingerprint', async () => {
    const { tools, calls, approvals } = harness()
    const status = await tools.get('connections_status')!.execute({})
    expect(status).toMatchObject({ ok: true, device: { deviceId: 'd1' } })

    const accepted = await tools.get('connections_accept')!.execute(
      { requestId: 'r1' }, { agent: {}, signal: new AbortController().signal },
    )
    expect(accepted).toMatchObject({ ok: true })
    expect(approvals[0]).toContain('Laptop')
    expect(approvals[0]).toContain('ab12-cd34')
    expect(calls).toEqual([{ method: 'accept', input: { requestId: 'r1' } }])
  })

  it('sets a sync category and the optional key/grant toggles', async () => {
    const { tools, calls } = harness()
    await tools.get('connections_sync_set')!.execute({
      deviceId: 'd2', category: 'skills', mode: 'both', withKeys: true, withGrants: true,
    })
    expect(calls).toEqual([
      { method: 'syncSetMode', input: { deviceId: 'd2', category: 'skills', mode: 'both' } },
      { method: 'syncSetKeys', input: { deviceId: 'd2', enabled: true } },
      { method: 'syncSetGrants', input: { deviceId: 'd2', enabled: true } },
    ])
  })
  it('removes a pair through connectionsService and runs sync now through connections', async () => {
    const { tools, calls } = harness()
    const removed = await tools.get('connections_remove')!.execute({ deviceId: 'd2' })
    expect(removed).toMatchObject({ ok: true, result: { removed: true } })
    const synced = await tools.get('connections_sync_now')!.execute({ deviceId: 'd2' })
    expect(synced).toMatchObject({ ok: true })
    expect(calls).toEqual([
      { method: 'remove', input: { deviceId: 'd2' } },
      { method: 'syncNow', input: { deviceId: 'd2' } },
    ])
  })

})
