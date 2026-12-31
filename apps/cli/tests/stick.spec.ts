/** `dsh stick prepare` writes enrol.json through the running Host and prints no secret. */
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseDshArgs } from '../src/args.ts'
import { runStick } from '../src/stick.ts'

const dirs: string[] = []
const previousHome = process.env.DSH_HOME

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  vi.restoreAllMocks()
})

function scratchHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'dsh-stick-cli-'))
  dirs.push(home)
  process.env.DSH_HOME = home
  mkdirSync(join(home, 'state'), { recursive: true })
  return home
}

function capture(): { out: () => string; err: () => string } {
  let out = ''
  let err = ''
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { out += String(chunk); return true })
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { err += String(chunk); return true })
  return { out: () => out, err: () => err }
}

describe('dsh stick', () => {
  it('routes stick commands without booting a profile', () => {
    expect(parseDshArgs(['stick', 'prepare', '/tmp/stick'], '1.2.3', false))
      .toEqual({ mode: 'stick', args: ['prepare', '/tmp/stick'] })
  })

  it('prints help and refuses missing arguments', async () => {
    const io = capture()
    expect(await runStick([])).toBe(1)
    expect(io.out()).toContain('dsh stick prepare <folder>')
    expect(await runStick(['--help'])).toBe(0)
    expect(await runStick(['unknown'])).toBe(1)
    expect(io.err()).toContain('unknown command unknown')
    expect(await runStick(['prepare'])).toBe(1)
    expect(io.err()).toContain('a stick folder is required')
  })

  it('prepares a folder through the running Host and prints no secret', async () => {
    const home = scratchHome()
    const folder = join(home, 'stick-data')
    mkdirSync(folder)
    const requests: Array<{ method: string; body: Record<string, unknown> }> = []
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => { body += String(chunk) })
      request.on('end', () => {
        const parsed = JSON.parse(body) as { rpcId: string; method: string; payload: { args: { request: { folder: string } } } }
        requests.push({ method: parsed.method, body: parsed })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({
          rpcId: parsed.rpcId,
          result: { ok: true, value: { path: join(folder, 'enrol.json'), expiresAt: 1_800_000_000_000 } },
        }))
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    try {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      writeFileSync(join(home, 'state', 'web-url.json'), JSON.stringify({
        url: `http://127.0.0.1:${String(port)}/?token=live`,
        host: '127.0.0.1',
        port,
        pid: process.pid,
        startedAt: 'x',
      }))
      const io = capture()
      expect(await runStick(['prepare', folder])).toBe(0)
      expect(requests).toHaveLength(1)
      expect(requests[0]?.method).toBe('stickAccess/prepareStick')
      expect(requests[0]?.body).toMatchObject({ payload: { args: { request: { folder } } } })
      expect(io.out()).toContain(`Prepared ${join(folder, 'enrol.json')}`)
      expect(io.out()).toContain('2027-01-15T08:00:00.000Z')
      expect(io.out()).not.toMatch(/secret/i)
      expect(io.err()).toBe('')
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  it('reports a Host that is not running', async () => {
    scratchHome()
    const io = capture()
    expect(await runStick(['prepare', '/tmp/stick'])).toBe(1)
    expect(io.err()).toContain('the Host is not running')
  })
})
