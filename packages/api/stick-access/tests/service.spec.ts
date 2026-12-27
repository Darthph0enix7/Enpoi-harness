/**
 * The owner service's remote switch: missing or throwing connections means
 * off, and the relay starts when the real connections service appears.
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ConnectionsService } from '@deepseek-ai/dsh-host-connections'
import { readIdentity } from '@deepseek-ai/dsh-api-peer'
import { StickAccessService } from '../src/index.ts'
import { TestScope, startRelay, waitFor } from './helpers.ts'

const scopes: TestScope[] = []
const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const scope of scopes.splice(0)) await scope.close()
})

function scope(): TestScope {
  const created = new TestScope()
  scopes.push(created)
  return created
}

async function relayFor(s: TestScope) {
  const relay = await startRelay(join(s.dir, 'relay.json'))
  s.onCleanup(() => relay.close())
  return relay
}

describe('stick access service remote switch', () => {
  it('keeps the relay off when the connections service is missing', async () => {
    const s = scope()
    const relay = await relayFor(s)
    const ctx = new Context()
    contexts.push(ctx)
    const service = new StickAccessService(ctx, {
      relayUrl: relay.url,
      storeDir: join(s.dir, 'stick-access'),
      connectionsDir: join(s.dir, 'connections'),
      identityPath: join(s.dir, 'connections', 'identity.json'),
      pairsDir: join(s.dir, 'connections', 'pairs'),
    })
    expect(service.owner.relayActive).toBe(false)
  })

  it('keeps the relay off when the real connections service has remote disabled', async () => {
    const s = scope()
    const relay = await relayFor(s)
    const ctx = new Context()
    contexts.push(ctx)
    new ConnectionsService(ctx, { remote: { enabled: false } })
    const service = new StickAccessService(ctx, {
      relayUrl: relay.url,
      storeDir: join(s.dir, 'stick-access'),
      connectionsDir: join(s.dir, 'connections'),
      identityPath: join(s.dir, 'connections', 'identity.json'),
      pairsDir: join(s.dir, 'connections', 'pairs'),
    })
    expect(service.owner.relayActive).toBe(false)
  })

  it('starts the relay when the real connections service appears with remote enabled', async () => {
    const s = scope()
    const relay = await relayFor(s)
    const ctx = new Context()
    contexts.push(ctx)
    const identityPath = join(s.dir, 'connections', 'identity.json')
    const service = new StickAccessService(ctx, {
      relayUrl: relay.url,
      storeDir: join(s.dir, 'stick-access'),
      connectionsDir: join(s.dir, 'connections'),
      identityPath,
      pairsDir: join(s.dir, 'connections', 'pairs'),
    })
    expect(service.owner.relayActive).toBe(false)
    const identity = readIdentity(identityPath)
    expect(identity).toBeDefined()
    relay.server.addOwner({
      deviceId: identity!.deviceId,
      name: identity!.name,
      ed25519Public: identity!.keys.ed25519Public,
    })
    new ConnectionsService(ctx, { remote: { enabled: true } })
    await waitFor(() => service.owner.relayActive, 3000, 'relay active after connections appears')
    await service.owner.whenRelayReady()
  })
})
