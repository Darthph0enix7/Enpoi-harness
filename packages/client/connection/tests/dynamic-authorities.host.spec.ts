/**
 * Rule 8: the Host/Origin fence follows the Connections service's current
 * authorities while the server is running, without a restart.
 */
import { request as httpRequest } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import * as Connection from '../src/index.ts'

const roots: Context[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await root.fiber.dispose()
})

async function mounted(trustedHosts: string[] = []) {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const connection = ctx.plugin(Connection, { trustedHosts })
  await connection.await()
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/public', auth: 'anonymous',
    handler: (_request, response) => { response.end('public') },
  }))
  return { ctx, connection }
}

function fakeConnections(authorities: () => string[]) {
  return { trustedAuthorities: () => authorities() }
}

function status(url: string, headers: Record<string, string> = {}): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { headers }, (response) => {
      response.resume()
      response.once('end', () => { resolve(response.statusCode) })
    })
    request.once('error', reject)
    request.end()
  })
}

describe('dynamic trusted authorities', () => {
  it('accepts an added authority, refuses it again after removal, and keeps foreign Hosts out', async () => {
    const { ctx } = await mounted()
    const port = ctx.webServer.port
    if (port === undefined) throw new Error('web server did not bind')
    await ctx.webServer.setExtraListeners(['127.0.0.2'])
    const url = `http://127.0.0.2:${String(port)}/public`
    const lan = { host: `lan.example:${String(port)}` }
    expect(await status(url, lan)).toBe(403)

    ctx.emit('connections/authorities-changed', {
      port,
      authorities: ['lan.example', `lan.example:${String(port)}`],
    })
    expect(await status(url, lan)).toBe(200)
    expect(ctx.connection.allowsRemoteAuthorities).toBe(true)
    expect(await status(url, { host: 'untrusted.example' })).toBe(403)

    ctx.emit('connections/authorities-changed', { port, authorities: [] })
    expect(await status(url, lan)).toBe(403)
    expect(ctx.connection.allowsRemoteAuthorities).toBe(false)
  })

  it('keeps configured trustedHosts valid and ignores invalid dynamic entries', async () => {
    const { ctx } = await mounted(['configured.example'])
    const port = ctx.webServer.port
    if (port === undefined) throw new Error('web server did not bind')
    await ctx.webServer.setExtraListeners(['127.0.0.2'])
    const url = `http://127.0.0.2:${String(port)}/public`
    ctx.emit('connections/authorities-changed', {
      port,
      authorities: ['http://bad.example', 'lan.example'],
    })
    expect(await status(url, { host: 'lan.example' })).toBe(200)
    expect(await status(url, { host: 'configured.example' })).toBe(200)
    expect(await status(url, { host: 'bad.example' })).toBe(403)
  })

  it('reads the current authorities when the connections service mounts later', async () => {
    const { ctx } = await mounted()
    const port = ctx.webServer.port
    if (port === undefined) throw new Error('web server did not bind')
    await ctx.webServer.setExtraListeners(['127.0.0.2'])
    const url = `http://127.0.0.2:${String(port)}/public`
    const lan = { host: 'lan.example' }
    expect(await status(url, lan)).toBe(403)
    ctx.provide('connections', fakeConnections(() => ['lan.example']) as never)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(await status(url, lan)).toBe(200)
  })
})
