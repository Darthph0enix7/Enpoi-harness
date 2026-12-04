/**
 * Guard: every Connections Remote namespace has exactly one Host provider.
 *
 * The 2.4 candidate shipped two services that both bound `connections`:
 * `dsh-host-connections` served `status`/`setRemote` and the peer plugin served
 * `pairs.*`. The gateway merged endpoints, so the collision was invisible until
 * a Host-side registry assumed one owner. The peer service now binds the
 * `connections.pairs` sub-namespace; this test fails if that split regresses.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ConnectionsHost from '../../../host/connections/src/index.ts'
import { apply as applyConnectionsPeer } from '../../peer/src/connections/service.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-connections-namespace-'))
  roots.push(root)
  return root
}

/** Namespace → the Host service keys that claim it. */
function providers(ctx: Context): Map<string, string[]> {
  const found = new Map<string, string[]>()
  for (const [serviceKey, definition] of Object.entries(ctx.reflect.props)) {
    if (definition.type !== 'service') continue
    const service: unknown = ctx.get(serviceKey)
    if (service === null || typeof service !== 'object') continue
    const binding: unknown = Reflect.get(service, 'typertRemote')
    if (binding === null || typeof binding !== 'object') continue
    const namespace: unknown = Reflect.get(binding, 'namespace')
    if (typeof namespace !== 'string') continue
    const keys = found.get(namespace) ?? []
    keys.push(serviceKey)
    found.set(namespace, keys)
  }
  return found
}

describe('Connections Host namespace ownership', () => {
  it('binds each Remote namespace to exactly one Host service', async () => {
    const root = scratch()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(ConnectionsHost, { remote: { enabled: false } })
    await ctx.plugin({ name: 'enpoi-connections', inject: [], apply: applyConnectionsPeer }, {
      connectionsDir: join(root, 'connections'),
      identityPath: join(root, 'connections', 'identity.json'),
      pairsDir: join(root, 'connections', 'pairs'),
    })

    const owners = providers(ctx)
    expect([...owners.keys()].sort()).toEqual(['connections', 'connections.pairs'])
    expect(owners.get('connections')).toEqual(['connections'])
    expect(owners.get('connections.pairs')).toEqual(['connectionsService'])
    for (const [namespace, services] of owners) {
      expect(services.length, `${namespace} must have one Host provider`).toBe(1)
    }
  })
})
