/**
 * End-to-end: real local RelayServer, owner Host service, and stick Host
 * service. Register, request, approve through the Remote method, reach the
 * stick's local receiver through the carrier, then revoke and cut access.
 */
import { createServer, type Server } from 'node:http'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRelayCarrier } from '@deepseek-ai/dsh-api-relay/carrier'
import { TestScope, waitForAsync, withTimeout } from './helpers.ts'
import { makeOwnerHost, makeStickHost } from './host-helpers.ts'

const scopes: TestScope[] = []
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.close(() => { resolve() }) })))
  for (const scope of scopes.splice(0)) await scope.close()
})

function scope(): TestScope {
  const created = new TestScope()
  scopes.push(created)
  return created
}

describe('USB stick access end to end', () => {
  it('registers, approves through Remote, reaches the stick receiver, and revokes', async () => {
    const s = scope()
    const seen: string[] = []
    const server = createServer((request, response) => {
      seen.push(request.url ?? '')
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('ok')
    })
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const receiverBaseUrl = `http://127.0.0.1:${String(port)}`

    const owner = await makeOwnerHost(s)
    await withTimeout(owner.service.owner.whenRelayReady(), 3000, 'owner relay ready')
    const stick = makeStickHost(s, {
      receiverBaseUrl,
      machineId: async () => ({ ok: true, machineId: 'machine-e2e' }),
      pcInfo: { pcName: 'E2E PC', system: 'Linux', user: 'tester', softwareVersion: '1.0' },
    })
    const card = await stick.owner.stickAccessStick.card()
    const registered = await owner.owner.stickAccess.registerStick({ card, mode: 'ticket' })
    const imported = await stick.owner.stickAccessStick.importInvite(registered.invite ?? '')
    expect(imported.hasInvite).toBe(true)
    const pending = await waitForAsync(async () => (await owner.owner.stickAccess.listPending())[0], 3000, 'pending')
    expect(pending.pcName).toBe('E2E PC')
    expect(pending.machineId).toBe('machine-e2e')
    const grant = await owner.owner.stickAccess.approve({ stickId: pending.stickId, linkId: pending.linkId })
    await waitForAsync(async () => (await stick.owner.stickAccessStick.state()).state === 'approved', 3000, 'stick approved')
    const carrier = createRelayCarrier({ link: () => owner.service.owner.linkToStick(pending.stickId) })
    const response = await carrier.fetch('https://relay.invalid/api/peer/test')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('ok')
    expect(seen).toContain('/api/peer/test')
    expect(await owner.owner.stickAccess.revoke(grant.grantId)).toBe(true)
    await waitForAsync(async () => (await stick.owner.stickAccessStick.state()).state === 'revoked', 3000, 'stick revoked')
    await expect(carrier.fetch('https://relay.invalid/api/peer/test')).rejects.toThrow()
    const files = readdirSync(stick.storeDir)
    expect(files).not.toContain('grants.json')
    for (const file of files) {
      expect(readFileSync(join(stick.storeDir, file), 'utf8')).not.toContain(grant.grantId)
    }
  })
})
