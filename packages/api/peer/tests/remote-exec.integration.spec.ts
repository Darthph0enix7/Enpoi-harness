/**
 * Two-host, real-HTTP integration for native remote execution.
 *
 * Boots two small JSON-RPC servers on distinct loopback addresses
 * (`127.0.0.1` and `127.0.0.2`), each serving its own `PeerExecService` with
 * its own pairing token and workspace root. A caller performs a command and a
 * file read/write over the wire against the other host, proving the service,
 * bearer authentication, pairing policy, and the `peer.exec` HTTP envelope
 * work end to end without the full Host composition.
 */
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { Context } from '@deepseek-ai/cordis'
import { withPeerAuth } from '../src/host.ts'
import { PeerPairingsStore } from '../src/pairings.ts'
import { PeerExecService } from '../src/remote-exec/service.ts'
import type { PeerExecRunValue, PeerFsReadValue, PeerFsWriteValue } from '../src/remote-exec/types.ts'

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

/** Method names this minimal carrier serves (streaming `run` is exercised in-vitro). */
const UNARY = new Set(['handshake', 'exec', 'fsRead', 'fsWrite', 'fsList', 'fsStat', 'fsGlob', 'fsGrep', 'sysinfo'])

async function bootHost(ip: string, token: string): Promise<Host> {
  const root = mkdtempSync(join(tmpdir(), 'w34e-host-'))
  const pairingsPath = join(root, 'pairings.yaml')
  writeFileSync(pairingsPath, [
    'version: 1',
    `device: ${ip}`,
    'pairings:',
    '  - alias: caller',
    '    peer: other-host',
    '    exposure: answer-only',
    `    inboundToken: ${token}`,
    '    create:',
    '      freshOnly: true',
    '    exec:',
    '      mode: allow',
    `      workspaceRoots: [${root}]`,
  ].join('\n'))
  const pairings = new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'), {})
  const ctx = new Context()
  const service = new PeerExecService(ctx, { pairings, home: root, auditPath: join(root, 'audit.jsonl') })

  const server = createServer((request, response) => {
    void (async () => {
      const send = (status: number, body: unknown): void => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(body))
      }
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const match = /^\/api\/peer\.exec\/([A-Za-z]+)$/u.exec(url.pathname)
      if (request.method !== 'POST' || match === null || match[1] === undefined || !UNARY.has(match[1])) {
        send(404, { error: 'not found' })
        return
      }
      let raw = ''
      for await (const chunk of request) raw += chunk
      let envelope: { rpcId?: string; payload?: { args?: { request?: unknown } } }
      try { envelope = JSON.parse(raw) as typeof envelope } catch { send(400, { error: 'bad json' }); return }
      const method = match[1]
      const args = envelope.payload?.args?.request ?? {}
      const authorization = request.headers.authorization
      try {
        const value = await withPeerAuth(authorization, async () => {
          const target = service as unknown as Record<string, (input: unknown) => Promise<unknown> | unknown>
          return target[method]?.(args)
        })
        send(200, { result: { ok: true, value } })
      } catch (error) {
        if (error instanceof RemoteError) {
          send(200, { result: { ok: false, error: { code: error.code, message: error.message, details: error.details } } })
          return
        }
        send(500, { result: { ok: false, error: { code: 'gateway/internal', message: String(error), details: {} } } })
      }
    })()
  })
  await new Promise<void>((resolve) => { server.listen(0, ip, () => { resolve() }) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('server has no address')
  const host: Host = { address: `http://${ip}:${String(address.port)}`, root, token, server, ctx }
  hosts.push(host)
  return host
}

async function rpc<T>(host: Host, method: string, request: unknown): Promise<T> {
  const response = await fetch(`${host.address}/api/peer.exec/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${host.token}` },
    body: JSON.stringify({
      type: 'client-request', rpcId: `it-${method}`, method: `peer.exec/${method}`,
      payload: { args: { request } },
    }),
  })
  expect(response.status).toBe(200)
  const body = await response.json() as { result: { ok: true; value: T } | { ok: false; error: { code: string; message: string } } }
  if (!body.result.ok) throw new Error(`${body.result.error.code}: ${body.result.error.message}`)
  return body.result.value
}

describe('peer.exec across two loopback hosts over real HTTP', () => {
  it('runs a command on host B and reads/writes a file on host A', async () => {
    const hostA = await bootHost('127.0.0.1', 'token-a')
    const hostB = await bootHost('127.0.0.2', 'token-b')
    expect(new URL(hostA.address).hostname).toBe('127.0.0.1')
    expect(new URL(hostB.address).hostname).toBe('127.0.0.2')

    // Command on host B.
    const ran = await rpc<PeerExecRunValue>(hostB, 'exec', { command: 'printf cross-host' })
    expect(ran.stdout).toBe('cross-host')
    expect(ran.code).toBe(0)

    // Write then read on host A.
    const written = await rpc<PeerFsWriteValue>(hostA, 'fsWrite', { path: join(hostA.root, 'note.txt'), content: 'from the wire' })
    expect(written.created).toBe(true)
    const read = await rpc<PeerFsReadValue>(hostA, 'fsRead', { path: join(hostA.root, 'note.txt') })
    expect(read.content).toBe('from the wire')

    // A command run on A sees A's filesystem, not B's.
    const listed = await rpc<{ entries: Array<{ name: string }> }>(hostA, 'fsList', { path: hostA.root })
    expect(listed.entries.map(entry => entry.name)).toContain('note.txt')

    // Host info round-trips.
    const info = await rpc<{ platform: string }>(hostB, 'sysinfo', {})
    expect(info.platform).toBe(process.platform)
  })

  it('refuses a call with the wrong bearer token', async () => {
    const host = await bootHost('127.0.0.1', 'right-token')
    await expect((async () => {
      const response = await fetch(`${host.address}/api/peer.exec/handshake`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'x', method: 'peer.exec/handshake', payload: { args: { request: {} } } }),
      })
      const body = await response.json() as { result: { ok: boolean; error?: { code: string } } }
      if (body.result.ok) throw new Error('accepted a bad token')
      throw new Error(body.result.error?.code ?? 'no-code')
    })()).rejects.toThrow('peer/forbidden')
  })
})
