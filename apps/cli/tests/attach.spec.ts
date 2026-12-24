/**
 * `dsh web` pre-boot attach (fork): argument parsing, the endpoint decision
 * matrix, and the attach/occupied/serve outcomes against an injected state
 * file, liveness check, and probe.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ensureHostForTui, hasFlag, optionValue, resolveAttachEndpoint, runAttach } from '../src/attach.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A temp dir for one state file. */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-attach-'))
  dirs.push(dir)
  return dir
}

/** Capture one sink as a string. */
function sink(): { write: (chunk: string) => boolean; text: () => string } {
  let text = ''
  return { write: (chunk: string) => { text += chunk; return true }, text: () => text }
}

/** The production-shaped attach record. */
function stateFile(url: string, port = 3080, pid = 4242, host = '127.0.0.1'): string {
  const path = join(tempDir(), 'web-url.json')
  writeFileSync(path, `${JSON.stringify({ url, host, port, pid, startedAt: new Date(0).toISOString() })}\n`)
  return path
}

describe('attach argument parsing', () => {
  it('reads both --flag value and --flag=value forms', () => {
    expect(optionValue(['--port', '8080'], '--port')).toBe('8080')
    expect(optionValue(['--port=8080'], '--port')).toBe('8080')
    expect(optionValue(['--port', '--no-open'], '--port')).toBeUndefined()
    expect(optionValue([], '--port')).toBeUndefined()
  })

  it('detects boolean flags verbatim', () => {
    expect(hasFlag(['--no-open'], '--no-open')).toBe(true)
    expect(hasFlag([], '--foreground')).toBe(false)
  })

  it('refuses attach for forced serve, help, and the OS-assigned port', () => {
    expect(resolveAttachEndpoint(['--foreground'])).toBe('serve')
    expect(resolveAttachEndpoint(['-h'])).toBe('serve')
    expect(resolveAttachEndpoint(['--help'])).toBe('serve')
    expect(resolveAttachEndpoint(['--port', '0'])).toBe('serve')
    expect(resolveAttachEndpoint(['--port=0'])).toBe('serve')
    expect(resolveAttachEndpoint(['--port', 'abc'])).toBe('serve')
    // The launcher supplies the recorded managed port when the caller names none.
    expect(resolveAttachEndpoint([], 3189)).toEqual({ host: '127.0.0.1', port: 3189 })
    expect(resolveAttachEndpoint(['--port', '4000'], 3189)).toEqual({ host: '127.0.0.1', port: 4000 })
  })

  it('refuses attach for an option left without its value', () => {
    expect(resolveAttachEndpoint(['--port'])).toBe('serve')
    expect(resolveAttachEndpoint(['--port', '--no-open'])).toBe('serve')
    expect(resolveAttachEndpoint(['--host'])).toBe('serve')
  })

  it('resolves the default and explicit endpoints', () => {
    expect(resolveAttachEndpoint([])).toEqual({ host: '127.0.0.1', port: 3080 })
    expect(resolveAttachEndpoint(['--port', '8080'])).toEqual({ host: '127.0.0.1', port: 8080 })
    expect(resolveAttachEndpoint(['--host', 'localhost'])).toEqual({ host: 'localhost', port: 3080 })
  })
})

describe('runAttach outcomes', () => {
  it('serves unchanged without an interactive terminal', async () => {
    const outcome = await runAttach([], { tty: false, statePath: stateFile('http://127.0.0.1:3080/?token=x') })
    expect(outcome).toBe('serve')
  })

  it('serves when no instance answers', async () => {
    const err = sink()
    const outcome = await runAttach([], {
      tty: true,
      statePath: join(tempDir(), 'absent.json'),
      probe: async () => false,
      managedService: () => ({ kind: 'none' }),
      stderr: err,
    })
    expect(outcome).toBe('serve')
    expect(err.text()).toContain('this server is unsupervised')
  })

  it('attaches on a live recorded instance, printing the URL and opening the browser', async () => {
    const out = sink()
    let opened = ''
    const probed: Array<[string, number]> = []
    const outcome = await runAttach([], {
      tty: true,
      statePath: stateFile('http://127.0.0.1:3080/?token=abc'),
      pidAlive: () => true,
      probe: async (host, port) => { probed.push([host, port]); return true },
      openBrowser: (url) => { opened = url },
      stdout: out,
    })
    expect(outcome).toBe('attached')
    expect(out.text()).toContain('dsh web: http://127.0.0.1:3080/?token=abc')
    expect(out.text()).toContain('opening the default browser')
    expect(opened).toBe('http://127.0.0.1:3080/?token=abc')
    expect(probed).toEqual([['127.0.0.1', 3080]])
  })

  it('honors --no-open and suppresses the handoff over SSH', async () => {
    let opened = ''
    const noOpen = await runAttach(['--no-open'], {
      tty: true,
      statePath: stateFile('http://127.0.0.1:3080/?token=abc'),
      pidAlive: () => true,
      probe: async () => true,
      openBrowser: (url) => { opened = url },
      stdout: sink(),
    })
    expect(noOpen).toBe('attached')
    expect(opened).toBe('')
    const viaSsh = await runAttach([], {
      tty: true,
      env: { SSH_CONNECTION: '10.0.0.1 50000 10.0.0.2 22' },
      statePath: stateFile('http://127.0.0.1:3080/?token=abc'),
      pidAlive: () => true,
      probe: async () => true,
      openBrowser: (url) => { opened = url },
      stdout: sink(),
    })
    expect(viaSsh).toBe('attached')
    expect(opened).toBe('')
  })

  it('reports occupied when the endpoint answers without a valid record', async () => {
    const err = sink()
    const outcome = await runAttach([], {
      tty: true,
      statePath: join(tempDir(), 'absent.json'),
      probe: async () => true,
      stderr: err,
    })
    expect(outcome).toBe('occupied')
    expect(err.text()).toContain('already answers but has no attach state')
  })

  it('ignores a dead recorded process', async () => {
    const err = sink()
    const outcome = await runAttach([], {
      tty: true,
      statePath: stateFile('http://127.0.0.1:3080/?token=abc'),
      pidAlive: () => false,
      probe: async (host, port) => host === '127.0.0.1' && port === 3080,
      stderr: err,
    })
    expect(outcome).toBe('occupied')
  })

  it('never attaches a different explicit port to the default instance state', async () => {
    const probed: Array<[string, number]> = []
    const outcome = await runAttach(['--port', '9999'], {
      tty: true,
      statePath: stateFile('http://127.0.0.1:3080/?token=abc'),
      pidAlive: () => true,
      probe: async (host, port) => { probed.push([host, port]); return false },
      stdout: sink(),
      stderr: sink(),
    })
    expect(outcome).toBe('serve')
    expect(probed).toEqual([['127.0.0.1', 9999]])
  })


  it('names the live recorded instance when another port answers without its own record', async () => {
    const err = sink()
    const outcome = await runAttach(['--port', '9999'], {
      tty: true,
      statePath: stateFile('http://127.0.0.1:3080/?token=owner', 3080, 4242, '127.0.0.1'),
      pidAlive: () => true,
      probe: async () => true,
      stdout: sink(),
      stderr: err,
    })
    expect(outcome).toBe('occupied')
    expect(err.text()).toContain('live instance at 127.0.0.1:3080 (pid 4242)')
    expect(err.text()).not.toContain('another program')
  })
  it('treats a malformed record as absent', async () => {
    const dir = tempDir()
    const path = join(dir, 'web-url.json')
    writeFileSync(path, 'not json')
    const outcome = await runAttach([], {
      tty: true,
      statePath: path,
      probe: async () => false,
      managedService: () => ({ kind: 'none' }),
      stderr: sink(),
    })
    expect(outcome).toBe('serve')
  })

  it('matches a loopback alias between invocation and record', async () => {
    const outcome = await runAttach(['--host', 'localhost'], {
      tty: true,
      statePath: stateFile('http://127.0.0.1:3080/?token=abc', 3080, 4242, '127.0.0.1'),
      pidAlive: () => true,
      probe: async () => true,
      stdout: sink(),
      openBrowser: () => {},
    })
    expect(outcome).toBe('attached')
  })
})

describe('managed service delegation', () => {
  it('starts a stopped managed service and attaches to it', async () => {
    const out = sink()
    const err = sink()
    const path = join(tempDir(), 'web-url.json')
    let started = 0
    let live = false
    const outcome = await runAttach(['--no-open'], {
      tty: true,
      statePath: path,
      managedService: () => ({ kind: 'stopped', unit: 'dsh-web.service' }),
      startService: () => {
        started += 1
        live = true
        writeFileSync(path, JSON.stringify({ url: 'http://127.0.0.1:3080/?token=svc', host: '127.0.0.1', port: 3080, pid: 99 }))
        return 0
      },
      pidAlive: () => true,
      probe: async () => live,
      stdout: out,
      stderr: err,
    })
    expect(outcome).toBe('attached')
    expect(started).toBe(1)
    expect(out.text()).toContain('started the background service; attaching')
    expect(out.text()).toContain('dsh web: http://127.0.0.1:3080/?token=svc')
    expect(err.text()).toBe('')
  })

  it('names the start remedy and serves when the managed service fails to start', async () => {
    const err = sink()
    const outcome = await runAttach([], {
      tty: true,
      statePath: join(tempDir(), 'absent.json'),
      managedService: () => ({ kind: 'stopped', unit: 'dsh-web.service' }),
      startService: () => 1,
      probe: async () => false,
      stderr: err,
    })
    expect(outcome).toBe('serve')
    expect(err.text()).toContain('could not start the background service')
    expect(err.text()).toContain('`dsh service start`')
    expect(err.text()).toContain('this server is unsupervised')
  })

  it('names the install remedy and serves when the managed unit is missing', async () => {
    const err = sink()
    const outcome = await runAttach([], {
      tty: true,
      statePath: join(tempDir(), 'absent.json'),
      managedService: () => ({ kind: 'missing', unit: 'dsh-web.service' }),
      probe: async () => false,
      stderr: err,
    })
    expect(outcome).toBe('serve')
    expect(err.text()).toContain('`dsh service install`')
    expect(err.text()).toContain('this server is unsupervised')
  })

  it('serves a dev checkout with the unsupervised warning when no managed install exists', async () => {
    const err = sink()
    const outcome = await runAttach([], {
      tty: true,
      statePath: join(tempDir(), 'absent.json'),
      managedService: () => ({ kind: 'none' }),
      probe: async () => false,
      stderr: err,
    })
    expect(outcome).toBe('serve')
    expect(err.text()).toContain('this server is unsupervised')
  })

  it('waits out an active managed service and attaches to it', async () => {
    const out = sink()
    let probes = 0
    const outcome = await runAttach(['--no-open'], {
      tty: true,
      statePath: stateFile('http://127.0.0.1:3080/?token=svc'),
      managedService: () => ({ kind: 'active', unit: 'dsh-web.service' }),
      pidAlive: () => true,
      probe: async () => { probes += 1; return probes > 2 },
      stdout: out,
      stderr: sink(),
    })
    expect(outcome).toBe('attached')
    expect(out.text()).toContain('waiting for the background service; attaching')
    expect(out.text()).toContain('http://127.0.0.1:3080/?token=svc')
  })

  it('never boots a second server when a delegated managed service stays silent', async () => {
    const err = sink()
    const stopped = await runAttach([], {
      tty: true,
      statePath: join(tempDir(), 'absent.json'),
      managedService: () => ({ kind: 'stopped', unit: 'u' }),
      startService: () => 0,
      probe: async () => false,
      managedReadyTimeoutMs: 0,
      stdout: sink(),
      stderr: err,
    })
    expect(stopped).toBe('occupied')
    expect(err.text()).toContain('did not answer in time')
    const active = await runAttach([], {
      tty: true,
      statePath: join(tempDir(), 'absent.json'),
      managedService: () => ({ kind: 'active', unit: 'u' }),
      probe: async () => false,
      managedReadyTimeoutMs: 0,
      stdout: sink(),
      stderr: err,
    })
    expect(active).toBe('occupied')
    expect(err.text()).toContain('active but did not answer')
  })

  it('fails soft when the managed service state cannot be determined', async () => {
    const err = sink()
    const outcome = await runAttach([], {
      tty: true,
      statePath: join(tempDir(), 'absent.json'),
      managedService: () => ({ kind: 'unknown' }),
      probe: async () => false,
      stderr: err,
    })
    expect(outcome).toBe('serve')
    expect(err.text()).toContain('could not determine the background service state')
    expect(err.text()).toContain('this server is unsupervised')
  })

  it('does not inspect the managed service for --foreground or a non-managed endpoint', async () => {
    let inspected = 0
    const managedService = (): { kind: 'stopped'; unit: string } => {
      inspected += 1
      return { kind: 'stopped', unit: 'u' }
    }
    expect(await runAttach(['--foreground'], { tty: true, managedService })).toBe('serve')
    expect(await runAttach(['--port', '9999'], {
      tty: true,
      statePath: join(tempDir(), 'absent.json'),
      probe: async () => false,
      managedService,
      stderr: sink(),
    })).toBe('serve')
    expect(inspected).toBe(0)
  })
})

describe('ensureHostForTui', () => {
  const record = (path: string): void => {
    writeFileSync(path, JSON.stringify({ url: 'http://127.0.0.1:3080/?token=svc', host: '127.0.0.1', port: 3080, pid: 99 }))
  }

  it('waits for a service that is still booting', async () => {
    const path = join(tempDir(), 'web-url.json')
    const err = sink()
    let probes = 0
    const ready = await ensureHostForTui({
      env: {}, statePath: path, installStatePath: join(tempDir(), 'absent.json'),
      managedService: () => { setTimeout(() => { record(path) }, 20); return { kind: 'active', unit: 'u' } },
      pidAlive: () => true, probe: async () => { probes += 1; return true }, stderr: err,
    })
    expect(ready).toBe(true)
    expect(probes).toBe(1)
    expect(err.text()).toContain('waiting for the background service')
    expect(err.text()).not.toContain('token')
  })

  it('starts a stopped service', async () => {
    const path = join(tempDir(), 'web-url.json')
    let started = 0
    const ready = await ensureHostForTui({
      env: {}, statePath: path, installStatePath: join(tempDir(), 'absent.json'),
      managedService: () => ({ kind: 'stopped', unit: 'u' }),
      startService: () => { started += 1; record(path); return 0 },
      pidAlive: () => true, probe: async () => true, stderr: sink(),
    })
    expect(ready).toBe(true)
    expect(started).toBe(1)
  })


  it('does not trust a stale record with a dead pid', async () => {
    const path = join(tempDir(), 'web-url.json')
    writeFileSync(path, JSON.stringify({ url: 'http://127.0.0.1:3080/?token=stale', host: '127.0.0.1', port: 3080, pid: 999999, startedAt: 'x' }))
    const ready = await ensureHostForTui({
      env: {}, statePath: path, installStatePath: join(tempDir(), 'absent.json'),
      pidAlive: () => false, probe: async () => true, managedService: () => ({ kind: 'none' }), stderr: sink(),
    })
    expect(ready).toBe(false)
  })
  it('stays silent for a live Host, an explicit Host, and a checkout without a service', async () => {
    const live = join(tempDir(), 'web-url.json')
    record(live)
    const err = sink()
    const base = { installStatePath: join(tempDir(), 'absent.json'), pidAlive: () => true, stderr: err }
    const never = (): never => { throw new Error('must not inspect the service') }
    expect(await ensureHostForTui({ ...base, env: {}, statePath: live, probe: async () => true, managedService: never })).toBe(true)
    expect(await ensureHostForTui({ ...base, env: { ENPOI_HOST_URL: 'http://h/' }, statePath: live, probe: async () => false, managedService: never })).toBe(true)
    expect(await ensureHostForTui({ ...base, env: {}, statePath: join(tempDir(), 'none.json'), probe: async () => false, managedService: () => ({ kind: 'none' }) })).toBe(false)
    expect(err.text()).toBe('')
  })

  it('leaves another home\'s service alone and names the remedy when the wait runs out', async () => {
    const installStatePath = join(tempDir(), 'install-state.json')
    writeFileSync(installStatePath, JSON.stringify({ dshHome: join(tempDir(), 'other-home') }))
    const never = (): never => { throw new Error('must not inspect the service') }
    const missing = join(tempDir(), 'none.json')
    expect(await ensureHostForTui({ env: {}, statePath: missing, installStatePath, managedService: never, stderr: sink() })).toBe(false)
    const err = sink()
    expect(await ensureHostForTui({
      env: {}, statePath: missing, installStatePath: join(tempDir(), 'absent.json'), managedReadyTimeoutMs: 0,
      managedService: () => ({ kind: 'active', unit: 'u' }), probe: async () => false, stderr: err,
    })).toBe(false)
    expect(err.text()).toContain('`dsh service status`')
  })

  it('attaches to a wildcard-bound record by probing loopback', async () => {
    const server = createServer((_request, response) => { response.writeHead(303); response.end() })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    try {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      const path = join(tempDir(), 'web-url.json')
      writeFileSync(path, JSON.stringify({
        url: `http://0.0.0.0:${String(port)}/?token=wild`, host: '0.0.0.0', port, pid: process.pid, startedAt: 'x',
      }))
      const out = sink()
      const outcome = await runAttach(['--port', String(port)], {
        tty: true,
        env: {},
        statePath: path,
        stdout: out,
        openBrowser: () => {},
        stderr: sink(),
      })
      expect(outcome).toBe('attached')
      expect(out.text()).toContain(`dsh web: http://127.0.0.1:${String(port)}/?token=wild`)
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })
})
