/** `dsh connections` pairing readers ignore a stale attach record. */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decodeInvite } from '@deepseek-ai/dsh-api-peer'
import { liveEndpoints, runConnections } from '../src/connections.ts'

const dirs: string[] = []
const previousHome = process.env.DSH_HOME

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  vi.restoreAllMocks()
})

function scratchHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'dsh-connections-cli-'))
  dirs.push(home)
  process.env.DSH_HOME = home
  mkdirSync(join(home, 'state'), { recursive: true })
  return home
}

function writeRecord(home: string, record: Record<string, unknown>): void {
  writeFileSync(join(home, 'state', 'web-url.json'), JSON.stringify(record))
}

async function withServer<T>(run: (port: number) => Promise<T>): Promise<T> {
  const server = createServer((_request, response) => { response.writeHead(303); response.end() })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  try {
    return await run(port)
  } finally {
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  }
}

describe('dsh connections pairing endpoints', () => {
  it('ignores a dead-pid record and refuses an invite with a clear message', async () => {
    const home = scratchHome()
    writeRecord(home, { url: 'http://127.0.0.2:4444/?token=stale', host: '127.0.0.2', port: 4444, pid: 999999, startedAt: 'x' })
    expect(await liveEndpoints()).toEqual([])
    let out = ''
    let err = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { out += String(chunk); return true })
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { err += String(chunk); return true })
    expect(await runConnections(['invite'])).toBe(1)
    expect(err).toContain('no live Enpoi Host record')
    expect(out).toBe('')
  })

  it('ignores a live pid that belongs to another program', async () => {
    const home = scratchHome()
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    try {
      await new Promise<void>((resolve) => { child.once('spawn', () => { resolve() }) })
      await withServer(async (port) => {
        writeRecord(home, { url: `http://127.0.0.1:${String(port)}/?token=other`, host: '127.0.0.1', port, pid: child.pid, startedAt: 'x' })
        expect(await liveEndpoints()).toEqual([])
      })
    } finally {
      child.kill('SIGKILL')
    }
  })

  it('advertises and invites the live record, rewriting wildcard binds to loopback', async () => {
    const home = scratchHome()
    await withServer(async (port) => {
      writeRecord(home, { url: `http://0.0.0.0:${String(port)}/?token=live`, host: '0.0.0.0', port, pid: process.pid, startedAt: 'x' })
      const endpoints = await liveEndpoints()
      expect(endpoints.some(endpoint => endpoint.url.includes(`:${String(port)}`))).toBe(true)
      expect(endpoints).toContainEqual({ url: `http://127.0.0.1:${String(port)}`, kind: 'loopback' })
      let captured = ''
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { captured += String(chunk); return true })
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      expect(await runConnections(['invite'])).toBe(0)
      const token = captured.split('\n')[0]?.trim() ?? ''
      const payload = decodeInvite(token) as { endpoints?: readonly { url?: unknown }[] }
      const urls = (payload.endpoints ?? []).flatMap(endpoint => typeof endpoint.url === 'string' ? [endpoint.url] : [])
      expect(urls).toContain(`http://127.0.0.1:${String(port)}`)
      expect(urls.some(url => url.includes('0.0.0.0'))).toBe(false)
    })
  })

  it('keeps endpoints and invites a live Harness even when it is slow or not answering the probe', async () => {
    const home = scratchHome()
    writeRecord(home, { url: 'http://127.0.0.1:9/?token=live', host: '127.0.0.1', port: 9, pid: process.pid, startedAt: 'x' })
    const endpoints = await liveEndpoints()
    expect(endpoints).toContainEqual({ url: 'http://127.0.0.1:9', kind: 'loopback' })
    let captured = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { captured += String(chunk); return true })
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(await runConnections(['invite'])).toBe(0)
    expect(captured.trim()).not.toBe('')
  })
})
