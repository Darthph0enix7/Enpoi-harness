/**
 * Finding C: a WebSocket stream admitted by the sealed proof carries no bearer.
 * peer.exec/run must authenticate from the sealed pair id, honour the pair's
 * exec policy, and never fall back to an insecure pairing.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { apply as applyConnection, inject as connectionInject } from '@deepseek-ai/dsh-client-connection'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { TYPERT } from '@deepseek-ai/dsh-api-peer/typert'
import { ConnectionsService } from '../src/connections/service.ts'
import { PairStore } from '../src/connections/store.ts'
import { PeerPairingsStore } from '../src/pairings.ts'
import { PeerExecService } from '../src/remote-exec/service.ts'
import { requestAad, seal } from '../src/connections/crypto.ts'

const roots: string[] = []
const contexts: Context[] = []
const sockets: WebSocket[] = []

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface Booted {
  readonly root: string
  readonly ctx: Context
  readonly store: PairStore
  readonly pairings: PeerPairingsStore
  readonly callerId: string
  readonly port: number
  readonly pairPath: string
}

async function boot(execMode: 'allow' | 'off' | 'ask', forwardAsk = false): Promise<Booted> {
  const root = mkdtempSync(join(tmpdir(), 'peer-stream-exec-'))
  roots.push(root)
  const connectionsDir = join(root, 'connections')
  const store = new PairStore({
    connectionsDir,
    identityPath: join(connectionsDir, 'identity.json'),
    pairsDir: join(connectionsDir, 'pairs'),
    endpoints: () => [{ url: 'http://127.0.0.1:3080', kind: 'loopback' }],
    port: () => 3080,
  })
  const callerStore = new PairStore({
    connectionsDir: join(root, 'caller', 'connections'),
    identityPath: join(root, 'caller', 'connections', 'identity.json'),
    pairsDir: join(root, 'caller', 'connections', 'pairs'),
  })
  const callerIdentity = callerStore.identity()
  await store.commitPair({
    deviceId: callerIdentity.deviceId,
    name: 'caller',
    peerPublicKeys: { x25519: callerIdentity.keys.x25519Public, ed25519: callerIdentity.keys.ed25519Public },
    nonce: 'nonce-stream-exec',
    endpoints: [{ url: 'http://127.0.0.1:3080', kind: 'loopback' }],
    fingerprint: 'aaaa-bbbb-cccc-dddd',
  })
  const pairPath = join(connectionsDir, 'pairs', `${callerIdentity.deviceId}.yaml`)
  const doc = parseYaml(readFileSync(pairPath, 'utf8')) as { pairings: Array<Record<string, unknown>> }
  doc.pairings[0]!.exec = {
    mode: execMode,
    workspaceRoots: [root],
    ...(forwardAsk ? { forwardAsk: true } : {}),
  }
  writeFileSync(pairPath, stringifyYaml(doc))
  // An insecure pairing with exec off: a fallback would pick this and fail.
  writeFileSync(join(connectionsDir, 'pairs', 'other-id.yaml'), stringifyYaml({
    version: 1,
    device: store.identity().name,
    pairings: [{
      alias: 'other',
      peer: 'other-id',
      exposure: 'debug',
      insecure: true,
      pairId: 'other-id',
      localPairId: store.identity().deviceId,
      create: { freshOnly: true },
      exec: { mode: 'off', workspaceRoots: [root] },
    }],
  }))
  const pairings = new PeerPairingsStore(join(root, 'pairings.yaml'), join(root, 'peer-state.json'), {
    pairsDir: join(connectionsDir, 'pairs'),
  })
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(TypertGatewayService)
  await ctx.plugin({ inject: [...connectionInject], apply: applyConnection })
  ctx.typert.register(TYPERT)
  const service = new ConnectionsService(ctx, {
    connectionsDir,
    identityPath: join(connectionsDir, 'identity.json'),
    pairsDir: join(connectionsDir, 'pairs'),
    endpoints: ['http://127.0.0.1:3080'],
  })
  service.mount(ctx)
  new PeerExecService(ctx, { pairings, home: root, auditPath: join(root, 'audit.jsonl') })
  await new Promise(resolve => setTimeout(resolve, 50))
  return { root, ctx, store, pairings, callerId: callerIdentity.deviceId, port: ctx.webServer.port, pairPath }
}

async function proofFor(booted: Booted): Promise<string> {
  const secret = booted.store.secretFor(booted.callerId)!
  const envelope = seal(
    secret.sealKey,
    JSON.stringify({ path: '/api/remote.mux' }),
    requestAad('POST', '/api/connections/pair/ws-proof', booted.callerId),
  )
  const response = await fetch(`http://127.0.0.1:${String(booted.port)}/api/connections/pair/ws-proof`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-enpoi-pair-id': booted.callerId,
      'x-enpoi-pair-sealed': '1',
    },
    body: JSON.stringify(envelope),
  })
  expect(response.status).toBe(200)
  const body = await response.json() as { proof?: string }
  expect(typeof body.proof).toBe('string')
  return body.proof!
}

async function openRun(booted: Booted, request: Record<string, unknown>): Promise<{
  readonly frames: Array<Record<string, unknown>>
  readonly socket: WebSocket
}> {
  const proof = await proofFor(booted)
  const socket = new WebSocket(`ws://127.0.0.1:${String(booted.port)}/api/remote.mux`, {
    headers: { 'x-enpoi-pair-id': booted.callerId, 'x-enpoi-pair-proof': proof },
  })
  sockets.push(socket)
  const frames: Array<Record<string, unknown>> = []
  socket.on('message', (data) => {
    const text = Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data as ArrayBuffer).toString('utf8')
    frames.push(JSON.parse(text) as Record<string, unknown>)
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => { resolve() })
    socket.once('error', reject)
  })
  socket.send(JSON.stringify({
    type: 'open',
    streamId: 's1',
    endpoint: 'peer.exec/run',
    payload: { args: { request } },
  }))
  return { frames, socket }
}

describe('finding C: peer.exec stream over a proof-admitted WebSocket', () => {
  it('runs a command for the right sealed pair and never falls back to an insecure pairing', async () => {
    const booted = await boot('allow')
    const { frames } = await openRun(booted, { command: 'printf ok', cwd: booted.root })
    await vi.waitFor(() => {
      expect(frames.some(frame => frame.type === 'item'
        && (frame.value as { type?: string } | undefined)?.type === 'exit')).toBe(true)
    }, { timeout: 10_000 })
    const items = frames.filter(frame => frame.type === 'item').map(frame => frame.value as { type?: string; data?: string; code?: number })
    expect(items.some(item => item.type === 'stdout' && item.data === 'ok')).toBe(true)
    expect(items.find(item => item.type === 'exit')?.code).toBe(0)
  })

  it('honours exec mode off', async () => {
    const booted = await boot('off')
    const { frames } = await openRun(booted, { command: 'printf nope', cwd: booted.root })
    await vi.waitFor(() => {
      expect(frames.some(frame => frame.type === 'error')).toBe(true)
    }, { timeout: 10_000 })
    const error = frames.find(frame => frame.type === 'error')?.error as { code?: string; details?: { reason?: string } }
    expect(error.code).toBe('peer/forbidden')
    expect(error.details?.reason).toBe('exec-off')
  })

  it('honours exec mode ask by emitting an ask frame', async () => {
    const booted = await boot('ask', true)
    const { frames } = await openRun(booted, { command: 'printf ask', cwd: booted.root })
    await vi.waitFor(() => {
      expect(frames.some(frame => frame.type === 'item'
        && (frame.value as { type?: string } | undefined)?.type === 'ask')).toBe(true)
    }, { timeout: 10_000 })
    const ask = frames.find(frame => frame.type === 'item'
      && (frame.value as { type?: string } | undefined)?.type === 'ask')?.value as { command?: string }
    expect(ask.command).toBe('printf ask')
  })
})
