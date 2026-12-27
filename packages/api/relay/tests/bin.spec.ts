import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { LinkManager, type SecureLink } from '../src/link.ts'
import { connectClient, makeIdentity, peerOf, waitForState, withTimeout } from './helpers.ts'

const packageDir = resolve(import.meta.dirname, '..')
const repoRoot = resolve(import.meta.dirname, '../../../..')
const binPath = join(packageDir, 'lib', 'bin.js')

beforeAll(() => {
  const tsc = join(repoRoot, 'node_modules', '.bin', 'tsc')
  const tsdown = join(repoRoot, 'node_modules', '.bin', 'tsdown')
  execFileSync(tsc, ['-b', 'packages/api/relay'], { cwd: repoRoot, stdio: 'pipe' })
  execFileSync(tsdown, [], { cwd: packageDir, stdio: 'pipe' })
  if (!existsSync(binPath)) throw new Error(`built bin missing at ${binPath}`)
}, 120_000)

interface ServeProcess {
  readonly child: ChildProcess
  readonly port: number
  readonly url: string
  stop(): Promise<void>
}

async function startServe(statePath: string, port: number): Promise<ServeProcess> {
  const child = spawn(process.execPath, [
    binPath,
    'serve',
    '--state',
    statePath,
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  const lines = createInterface({ input: child.stdout })
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  const ready = await withTimeout(new Promise<{ port: number }>((resolveReady, rejectReady) => {
    lines.on('line', (line) => {
      try {
        const parsed = JSON.parse(line) as { event?: string; port?: number }
        if (parsed.event === 'ready' && typeof parsed.port === 'number') resolveReady({ port: parsed.port })
      } catch {
        // Non-JSON output is ignored.
      }
    })
    child.once('exit', (code) => { rejectReady(new Error(`serve exited early with ${String(code)}: ${stderr}`)) })
  }), 10_000, 'serve ready')
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill('SIGTERM')
    await withTimeout(new Promise<void>((resolveExit) => { child.once('exit', () => { resolveExit() }) }), 5000, 'serve exit')
  }
  return { child, port: ready.port, url: `ws://127.0.0.1:${String(ready.port)}`, stop }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup() } catch { /* cleanup is best effort */ }
  }
})

describe('built relay CLI', () => {
  it('serves two real clients, stops on SIGTERM, and restarts on the same port', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-relay-bin-'))
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }) })
    const statePath = join(dir, 'state.json')
    const owner = makeIdentity('owner')
    const node = makeIdentity('stick')
    execFileSync(process.execPath, [
      binPath,
      'add-owner',
      '--state',
      statePath,
      '--device-id',
      owner.deviceId,
      '--name',
      owner.name,
      '--public-key',
      owner.keys.ed25519Public,
    ], { stdio: 'pipe' })
    const first = await startServe(statePath, 0)
    cleanups.push(() => first.stop())
    const ownerClient = await connectClient(owner, first.url)
    cleanups.push(() => { ownerClient.stop() })
    await ownerClient.addDevice({ deviceId: node.deviceId, name: node.name, ed25519Public: node.keys.ed25519Public })
    const nodeClient = await connectClient(node, first.url)
    cleanups.push(() => { nodeClient.stop() })
    const ownerManager = new LinkManager({
      client: ownerClient,
      local: owner,
      peer: id => id === node.deviceId ? peerOf(node) : undefined,
    })
    cleanups.push(() => { ownerManager.close() })
    const nodeManager = new LinkManager({
      client: nodeClient,
      local: node,
      peer: id => id === owner.deviceId ? peerOf(owner) : undefined,
    })
    cleanups.push(() => { nodeManager.close() })
    const nodeLinkPromise = new Promise<SecureLink>((resolveLink) => { nodeManager.onLink(resolveLink) })
    const ownerLink = await ownerManager.linkTo(node.deviceId)
    const nodeLink = await withTimeout(nodeLinkPromise, 2000, 'node link')
    const received = new Promise<Uint8Array>((resolveData) => {
      nodeLink.onStream('probe', async (stream) => {
        for await (const chunk of stream) {
          resolveData(chunk)
          break
        }
      })
    })
    const stream = ownerLink.open('probe', {})
    await stream.send(new Uint8Array([1, 2, 3]))
    stream.end()
    expect(await withTimeout(received, 2000, 'first data')).toEqual(new Uint8Array([1, 2, 3]))

    await first.stop()
    await waitForState(ownerClient, 'reconnecting', 2000)
    await waitForState(nodeClient, 'reconnecting', 2000)
    const second = await startServe(statePath, first.port)
    cleanups.push(() => second.stop())
    await waitForState(ownerClient, 'ready', 3000)
    await waitForState(nodeClient, 'ready', 3000)
    const nodeLink2Promise = new Promise<SecureLink>((resolveLink) => { nodeManager.onLink(resolveLink) })
    const ownerLink2 = await ownerManager.linkTo(node.deviceId)
    const nodeLink2 = await withTimeout(nodeLink2Promise, 2000, 'node link 2')
    const received2 = new Promise<Uint8Array>((resolveData) => {
      nodeLink2.onStream('probe', async (incoming) => {
        for await (const chunk of incoming) {
          resolveData(chunk)
          break
        }
      })
    })
    const stream2 = ownerLink2.open('probe', {})
    await stream2.send(new Uint8Array([4, 5, 6]))
    stream2.end()
    expect(await withTimeout(received2, 2000, 'second data')).toEqual(new Uint8Array([4, 5, 6]))
  }, 30_000)
})
