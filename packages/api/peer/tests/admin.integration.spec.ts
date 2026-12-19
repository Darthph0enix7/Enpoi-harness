/**
 * Two-host, real-HTTP integration for remote device administration.
 *
 * Boots two loopback harness hosts with their own pairing store, admin
 * service, and a fake update service standing in for the release catalog.
 * The caller uses the real `PeerClient` + `peer.admin` namespace over HTTP to
 * read device info, run an update `check`, and schedule a graceful restart.
 */
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { PeerClient } from '../src/client.ts'
import { PeerAdminService } from '../src/admin/service.ts'
import { PeerPairingsStore } from '../src/pairings.ts'
import type { PeerAdminInfoValue, PeerAdminRestartValue, PeerAdminUpdateValue } from '../src/admin/types.ts'

interface Host {
  readonly address: string
  readonly root: string
  readonly token: string
  readonly server: Server
  readonly ctx: Context
}

const hosts: Host[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) {
    await new Promise<void>((resolve) => { host.server.close(() => { resolve() }) })
    void host.ctx.fiber.dispose()
    rmSync(host.root, { recursive: true, force: true })
  }
})

async function bootHost(ip: string, token: string): Promise<Host> {
  const root = mkdtempSync(join(tmpdir(), 'w112-admin-host-'))
  mkdirSync(join(root, 'harness'), { recursive: true })
  writeFileSync(join(root, 'harness', 'install-state.json'), JSON.stringify({
    version: '0.2.3-enpoi.2.59', channel: 'stable', commit: 'abc1234', serviceUnit: 'dsh-test.service',
  }))
  const pairingsPath = join(root, 'pairings.yaml')
  writeFileSync(pairingsPath, [
    'version: 1',
    `device: ${ip}`,
    'pairings:',
    '  - alias: caller',
    '    peer: other-host',
    '    exposure: debug',
    `    inboundToken: ${token}`,
    '    create:',
    '      freshOnly: true',
  ].join('\n'))
  const pairings = new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'), { pairsDir: join(root, 'pairs') })
  const ctx = new Context()
  const calls: string[] = []
  const state = { state: 'available', current: { version: '0.2.3-enpoi.2.59', channel: 'stable' }, latest: { version: '0.2.3-enpoi.2.60', commit: 'def5678' } }
  const service = new PeerAdminService(ctx, {
    pairings,
    home: root,
    update: () => ({
      status: () => state,
      checkNow: async () => { calls.push('check'); return state },
      start: async () => { calls.push('prepare'); return { runId: 'r1', target: '0.2.3-enpoi.2.60', channel: 'stable', mode: 'prepare', phase: 'prepared', step: 7, steps: 9, staged: true, result: null } },
      apply: () => { calls.push('apply'); return { runId: 'r2', target: '0.2.3-enpoi.2.60', channel: 'stable', mode: 'apply', phase: 'applying', step: 8, steps: 9, staged: false, result: null } },
      run: () => null,
    }),
    sleepMode: () => 'awake',
    now: () => 1_700_000_000_000,
    uptimeSec: () => 60,
  })
  const server = createServer((request, response) => {
    void (async () => {
      const send = (status: number, body: unknown): void => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(body))
      }
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const match = /^\/api\/(peer|peer\.admin)\/([A-Za-z]+)$/u.exec(url.pathname)
      if (request.method !== 'POST' || match === null || match[2] === undefined) { send(404, {}); return }
      let raw = ''
      for await (const chunk of request) raw += chunk
      let envelope: { payload?: { args?: { request?: unknown } } }
      try { envelope = JSON.parse(raw) as typeof envelope } catch { send(400, {}); return }
      const namespace = match[1]
      const method = match[2]
      const args = envelope.payload?.args?.request ?? {}
      const authorization = request.headers.authorization
      try {
        if (namespace === 'peer' && method === 'handshake') {
          send(200, {
            result: {
              ok: true,
              value: {
                protocolVersion: 1, harnessVersion: '0.2.3-enpoi.2.59', schemaDigest: 's', methodsDigest: 'm',
                instanceId: 'inst-1', hostDevice: ip, capabilities: ['state-latch', 'device-admin'], pairings: [],
              },
            },
          })
          return
        }
        // The service reads the bearer from the async-local request context the
        // full host normally installs; this minimal carrier installs it directly.
        const { withPeerAuth } = await import('../src/host.ts')
        const target = service as unknown as Record<string, (input: unknown) => unknown>
        const value = await withPeerAuth(authorization, async () => target[method]?.(args))
        send(200, { result: { ok: true, value } })
      } catch (error) {
        send(200, { result: { ok: false, error: { code: (error as { code?: string }).code ?? 'gateway/internal', message: (error as Error).message, details: (error as { details?: unknown }).details ?? {} } } })
      }
    })()
  })
  await new Promise<void>((resolve) => { server.listen(0, ip, () => { resolve() }) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  const host: Host = { address: `http://${ip}:${String(address.port)}`, root, token, server, ctx }
  hosts.push(host)
  return host
}

describe('peer.admin two-host exchange', () => {
  it('reads info, runs an update check, and schedules a restart over real HTTP', async () => {
    const target = await bootHost('127.0.0.1', 'secret-token-1')
    const client = new PeerClient({
      endpoint: target.address,
      device: 'caller',
      outboundToken: 'secret-token-1',
    })
    const handshake = await client.handshake()
    expect(handshake.capabilities).toContain('device-admin')

    const info = await client.invokeNamespace<PeerAdminInfoValue>('peer.admin', 'info', { alias: 'caller' })
    expect(info.ok).toBe(true)
    expect(info.version).toBe('0.2.3-enpoi.2.59')
    expect(info.channel).toBe('stable')
    expect(info.commit).toBe('abc1234')
    expect(info.uptimeSec).toBe(60)
    expect(info.sleepMode).toBe('awake')
    expect(info.update.state).toBe('available')
    expect(info.update.latestVersion).toBe('0.2.3-enpoi.2.60')

    const check = await client.invokeNamespace<PeerAdminUpdateValue>('peer.admin', 'update', { alias: 'caller', action: 'check' })
    expect(check.ok).toBe(true)
    expect(check.accepted).toBe(true)
    expect(check.state.state).toBe('available')

    const restart = await client.invokeNamespace<PeerAdminRestartValue>('peer.admin', 'restart', { alias: 'caller', maxWaitSec: 30, reason: 'remote test' })
    expect(restart.ok).toBe(true)
    expect(restart.scheduled).toBe(true)
    const markerPath = join(target.root, 'state', 'restart-after-turn.json')
    expect(existsSync(markerPath)).toBe(true)
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as Record<string, unknown>
    expect(marker.waitAll).toBe(true)
    expect(marker.deadline).toBe(1_700_000_000_000 + 30_000)
  })
})
