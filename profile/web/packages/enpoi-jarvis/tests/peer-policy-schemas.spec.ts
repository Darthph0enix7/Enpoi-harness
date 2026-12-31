/**
 * The Jarvis peer policy and the real registered peer/device tool schemas must
 * agree on `userConfirmed`: a destructive call refused without it must be
 * accepted by the real schema and allowed by the policy when repeated with it.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { validateJsonSchemaValue, type JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it } from 'vitest'
import { registerTools } from '../../enpoi-peer-bridge/src/index.ts'
import { decidePeerTool, resolvePeerPolicy } from '../src/peer-policy.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

interface RegisteredTool {
  readonly name: string
  readonly parameters: JsonSchemaNode
  execute(args: unknown, exec?: unknown): Promise<unknown>
}

function registered(options: { missingPairings?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-peer-schemas-'))
  roots.push(root)
  const pairingsPath = join(root, 'pairings.yaml')
  if (options.missingPairings !== true) writeFileSync(pairingsPath, [
    'version: 1',
    'device: serverlocal',
    'pairings:',
    '  - alias: pc',
    '    peer: mainpc',
    '    endpoint: http://100.98.71.68:3080',
    '',
  ].join('\n'))
  const tools = new Map<string, RegisteredTool>()
  const owner = {
    listPending: () => [{
      stickId: 's1', linkId: 'l1', stickName: 'USB', pcName: 'Mac', system: 'macOS', user: 'adam',
      machineId: 'm', softwareVersion: '1', code: 'ABC123', requestedAt: 1,
    }],
    approve: async () => ({
      grantId: 'g1', stickId: 's1', machineId: 'm', ownerDeviceId: 'o', scope: 'access',
      devices: ['o'], models: [], issuedAt: 1, expiresAt: null,
    }),
    listCallTargets: () => [],
    grantPc: () => ({ pcName: 'Mac' }),
  }
  const ctx = {
    tools: { register: (definition: RegisteredTool) => { tools.set(definition.name, definition); return () => {} } },
    get: (name: string) => name === 'stickAccess' ? { owner } : undefined,
    logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
  } as unknown as Context
  registerTools(ctx, { pairingsPath, noticesPath: join(root, 'notices.json'), settleMs: 20 }, {})
  return { tools, pairingsPath, root }
}

describe('Jarvis peer policy and real tool schemas agree on userConfirmed', () => {
  it('accepts userConfirmed in the real schemas and lets a refused destructive call succeed when repeated', async () => {
    const { tools, pairingsPath } = registered()
    const home = '/home/operator'
    const policy = resolvePeerPolicy({}, { pairingsPath, home })
    const cases: Array<{ name: string; args: Record<string, unknown>; destructive: boolean }> = [
      { name: 'peer_exec', args: { device: 'pc', cwd: '/home/operator/work', command: 'rm -rf build' }, destructive: true },
      { name: 'peer_update', args: { device: 'pc', action: 'apply' }, destructive: true },
      { name: 'peer_restart', args: { device: 'pc' }, destructive: true },
      { name: 'peer_settings_set', args: { alias: 'pc', changes: [{ kind: 'provider-enabled', provider: 'p', enabled: true }] }, destructive: true },
      { name: 'device_approve', args: { stickId: 's1', linkId: 'l1' }, destructive: false },
      { name: 'device_revoke', args: { grantId: 'g1' }, destructive: false },
      { name: 'device_sharing_set', args: { action: 'set-permission', grantId: 'g1', provider: 'p', model: 'm' }, destructive: false },
      { name: 'device_mode_set', args: { device: 'pc', mode: 'allow' }, destructive: false },
    ]
    for (const entry of cases) {
      const tool = tools.get(entry.name)
      expect(tool, entry.name).toBeDefined()
      const schema = tool!.parameters
      expect(schema.properties?.userConfirmed, entry.name).toMatchObject({ type: 'boolean' })
      expect(validateJsonSchemaValue(schema, entry.args), `${entry.name} without userConfirmed`).toEqual([])
      expect(validateJsonSchemaValue(schema, { ...entry.args, userConfirmed: true }), `${entry.name} with userConfirmed`).toEqual([])
      if (entry.destructive) {
        expect(decidePeerTool(entry.name, entry.args, policy, home), entry.name).toMatchObject({ kind: 'ask' })
        expect(decidePeerTool(entry.name, { ...entry.args, userConfirmed: true }, policy, home), entry.name).toMatchObject({ kind: 'allow' })
      } else {
        // Device tools use their own userConfirmed gate; the policy adds no question.
        expect(decidePeerTool(entry.name, entry.args, policy, home), entry.name).toMatchObject({ kind: 'allow' })
        expect(decidePeerTool(entry.name, { ...entry.args, userConfirmed: true }, policy, home), entry.name).toMatchObject({ kind: 'allow' })
      }
    }
    const approve = tools.get('device_approve')!
    const refused = await approve.execute({ stickId: 's1', linkId: 'l1' }, { agent: { session: { id: 's' } } })
    expect(refused).toMatchObject({ ok: false, status: 'confirmation_required' })
    const allowed = await approve.execute({ stickId: 's1', linkId: 'l1', userConfirmed: true }, { agent: { session: { id: 's' } } })
    expect(allowed).toMatchObject({ ok: true, approved: true })
  })
  it('registers and lists devices when pairings.yaml is missing', async () => {
    const { tools } = registered({ missingPairings: true })
    const list = await tools.get('device_list')!.execute({ includeStickMode: false }, {})
    expect(list).toMatchObject({ ok: true, paired: [], sticks: [], approvedComputers: [] })
    const pending = await tools.get('device_pending')!.execute({}, {})
    expect(pending).toMatchObject({ ok: true })
    expect(Array.isArray((pending as { pending?: unknown }).pending)).toBe(true)
  })

})
