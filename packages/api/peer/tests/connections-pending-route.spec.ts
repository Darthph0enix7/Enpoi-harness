/**
 * The real gateway route shape for the pairing-request list.
 *
 * The Web posts a `client-request` envelope to `/api/connections.pairs/pending`
 * and reads `result.value`. That value must be a JSON array, and an empty list
 * must be `[]` (never `undefined`/omitted). The envelope is exercised through
 * the shared `/api` Fetch handler used by the Host, not a mocked fetch.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ConnectionAuthentication, HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { ConnectionsService } from '../src/connections/service.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('connections.pairs/pending gateway route', () => {
  it('returns [] for an empty list in both wire shapes (args {} and args {request:{}})', async () => {
    const ctx = new Context()
    const root = mkdtempSync(join(tmpdir(), 'dsh-pending-route-'))
    roots.push(root)
    try {
      await ctx.plugin((owner: Context) => {
        new ConnectionAuthentication(owner)
        new HostConnectionService(owner, [])
      })
      const connection = ctx.get('connection') as HostConnectionService
      const service = new ConnectionsService(ctx, {
        connectionsDir: join(root, 'connections'),
        identityPath: join(root, 'connections', 'identity.json'),
        pairsDir: join(root, 'connections', 'pairs'),
      })
      connection.rpc.intercept(
        '/api',
        endpoint => endpoint === 'connections.pairs/pending',
        async (_endpoint, payload) => {
          const args = (payload as { args?: { request?: { deviceId?: string } } }).args ?? {}
          return { ok: true, value: service.pending(args.request) }
        },
      )
      const handler = connection.createSharedFetchHandler('/api')
      const peer = connection.createPeer({ principal: { kind: 'owner' } })
      for (const args of [{}, { request: {} }]) {
        const response = await handler.fetch(new Request('http://dsh.local/api/connections.pairs/pending', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'client-request',
            rpcId: 'route-shape-1',
            method: 'connections.pairs/pending',
            payload: { args },
          }),
        }), peer)
        expect(response.status).toBe(200)
        const body = await response.json() as { result?: unknown }
        expect(body.result).toEqual({ ok: true, value: [] })
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
