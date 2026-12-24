/** `dsh connections` pairing readers ignore a stale attach record. */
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
  writeFileSync(join(home, 'state', 'web-url.json'), JSON.stringify({
    url: 'http://127.0.0.2:4444/?token=stale',
    host: '127.0.0.2',
    port: 4444,
    pid: 999999,
    startedAt: 'x',
  }))
  return home
}

describe('dsh connections pairing endpoints', () => {
  it('ignores a stale attach record when advertising endpoints', async () => {
    scratchHome()
    const endpoints = await liveEndpoints()
    expect(endpoints.some(endpoint => endpoint.url.includes(':4444'))).toBe(false)
    expect(endpoints.some(endpoint => endpoint.url.includes('127.0.0.2'))).toBe(false)
    expect(endpoints).toContainEqual({ url: 'http://127.0.0.1:3080', kind: 'loopback' })
  })

  it('does not put a stale host or port into an invite', async () => {
    scratchHome()
    let captured = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      captured += String(chunk)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(await runConnections(['invite'])).toBe(0)
    const token = captured.split('\n')[0]?.trim() ?? ''
    const payload = decodeInvite(token) as { endpoints?: readonly { url?: unknown }[] }
    const urls = (payload.endpoints ?? []).flatMap(endpoint => typeof endpoint.url === 'string' ? [endpoint.url] : [])
    expect(urls.some(url => url.includes(':4444'))).toBe(false)
    expect(urls.some(url => url.includes('127.0.0.2'))).toBe(false)
    expect(urls).toContain('http://127.0.0.1:3080')
  })
})
