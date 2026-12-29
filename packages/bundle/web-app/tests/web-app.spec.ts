/** Web runtime dist ownership, advertised addresses, exposure warnings, and shell context. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import { bindUrlHost, type WebServer } from '@deepseek-ai/dsh-host-webserver'
import { apply, Config, internals } from '../src/index.ts'
import { webStatePath } from '../src/state.ts'

let dist: string | undefined
const originalResolve = internals.resolveDistIndex
const originalReconcileMs = internals.attachStateReconcileMs
const originalManagedEnv = process.env.DSH_WEB_MANAGED
const originalExecPid = process.env.SYSTEMD_EXEC_PID
const originalDshHome = process.env.DSH_HOME
let home: string | undefined

afterEach(() => {
  vi.restoreAllMocks()
  internals.resolveDistIndex = originalResolve
  internals.attachStateReconcileMs = originalReconcileMs
  if (originalManagedEnv === undefined) delete process.env.DSH_WEB_MANAGED
  else process.env.DSH_WEB_MANAGED = originalManagedEnv
  if (originalExecPid === undefined) delete process.env.SYSTEMD_EXEC_PID
  else process.env.SYSTEMD_EXEC_PID = originalExecPid
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
  if (home !== undefined) rmSync(home, { recursive: true, force: true })
  home = undefined
  if (dist !== undefined) {
    if (!isAbsolute(dist) || dirname(dist) !== resolve(tmpdir()) || !basename(dist).startsWith('dsh-web-app-')) {
      throw new Error(`refusing unexpected fixture cleanup path: ${dist}`)
    }
    rmSync(dist, { recursive: true, force: true })
  }
  dist = undefined
})

/** Supply a distribution owned by this test without invoking a frontend build. */
function stageDist(): void {
  dist = mkdtempSync(join(tmpdir(), 'dsh-web-app-'))
  mkdirSync(join(dist, 'dist'))
  const index = join(dist, 'dist', 'index.html')
  writeFileSync(index, '<head></head><body>shell</body>')
  internals.resolveDistIndex = () => index
}

/** Web carrier without a network listener; address formatting follows production. */
function fakeHttpServer(host = '127.0.0.1', protocol: 'http:' | 'https:' = 'http:', port: number | null = 4567): WebServer {
  const server: Pick<WebServer, 'host' | 'port' | 'protocol' | 'getOrigin' | 'registerFallback' | 'renderIndex'> = {
    host, port: port === null ? undefined : port, protocol,
    getOrigin() { return `${protocol}//${bindUrlHost(host) ?? ''}:${String(this.port)}` },
    registerFallback: () => () => {},
    renderIndex: (html: string) => html,
  }
  return server as WebServer
}

interface BashContribution {
  name: string
  variables: Record<string, { description: string }>
  resolve: () => Record<string, string>
}

function context(host = '127.0.0.1', protocol: 'http:' | 'https:' = 'http:', port: number | null = 4567): Context {
  stageDist()
  if (home === undefined) {
    home = mkdtempSync(join(tmpdir(), 'dsh-web-app-home-'))
    process.env.DSH_HOME = home
  }
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('webServer', fakeHttpServer(host, protocol, port))
  return ctx
}

function shellContributions(ctx: Context): BashContribution[] {
  const contributions: BashContribution[] = []
  ctx.provide('shellEnv', {
    register(contribution: BashContribution) {
      contributions.push(contribution)
      return () => { contributions.splice(contributions.indexOf(contribution), 1) }
    },
  } as never)
  return contributions
}

describe('web-app runtime glue', () => {
  it.each([
    { mode: 'omitted', enabled: true },
    { mode: 'disabled', enabled: false },
  ])('publishes and opens entries with $mode startup flags', async ({ enabled }) => {
    const ctx = context()
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{ source: 'process', values: {} }]))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const open = vi.spyOn(internals, 'openBrowser').mockResolvedValue(undefined)
    ctx.on('webserver/entry-url', (baseUrl, entries) => {
      entries.push({ label: 'dsh web', url: `${baseUrl}/?token=fixture`, open: true })
    })
    const config = enabled ? new Config() : new Config({ surfaceContext: false, printUrl: false, openBrowser: false })
    expect(config).toMatchObject({ printUrl: enabled, openBrowser: enabled })
    apply(ctx, config)
    // Readiness is published after the attach-state write settles.
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledTimes(enabled ? 2 : 0)
      expect(open).toHaveBeenCalledTimes(enabled ? 1 : 0)
    })
    if (enabled) {
      expect(log).toHaveBeenCalledWith('dsh web: http://127.0.0.1:4567/?token=fixture')
      expect(open).toHaveBeenCalledWith('http://127.0.0.1:4567/?token=fixture', expect.any(AbortSignal))
      await open.mock.results[0]!.value
    }
  })

  it.each([
    { bind: '127.0.0.1', advertised: '127.0.0.1' },
    { bind: '::1', advertised: '[::1]' },
    { bind: '::ffff:127.0.0.1', advertised: '127.0.0.1' },
    { bind: '::ffff:7f00:1', advertised: '127.0.0.1' },
    { bind: '0:0:0:0:0:ffff:7f08:a', advertised: '127.8.0.10' },
    { bind: '::ffff:127.0.0.1%lo', advertised: '127.0.0.1' },
    { bind: '::0.0.0.1', advertised: '[::1]' },
    { bind: '::0.0.0.1%lo', advertised: '[::1]' },
    { bind: '::1%lo', advertised: '[::1]' },
  ])('advertises $bind and publishes the same clean address to shell context', async ({ bind, advertised }) => {
    const ctx = context(bind)
    const contributions = shellContributions(ctx)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    apply(ctx, new Config({ printUrl: false, openBrowser: false, surfaceContext: true }))
    const url = `http://${advertised}:4567`
    expect(ctx.webApp.getAdvertisedUrl()).toBe(url)
    await vi.waitFor(() => {
      expect(contributions.find(item => item.name === 'web-runtime')?.resolve()).toEqual({ DSH_WEB_URL: url })
    })
    expect(warn).not.toHaveBeenCalled()
  })

  it('records the authenticated listener URL before printing when publicUrl is set', async () => {
    // A proxy URL is what the operator visits, but attach state must name the
    // loopback listener with its token: a later local `dsh web` probes that
    // endpoint. The record lands before the readiness line so a launcher that
    // reacts to the line cannot read the previous boot's token.
    const ctx = context()
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{ source: 'process', values: {} }]))
    const statePath = webStatePath(home)
    let recordedBeforePrint = false
    const log = vi.spyOn(console, 'log').mockImplementation(() => {
      if (existsSync(statePath)) recordedBeforePrint = true
    })
    ctx.on('webserver/entry-url', (baseUrl, entries) => {
      entries.push({ label: 'dsh web', url: `${new URL('?token=fixture-token', baseUrl).href}`, open: true })
    })
    apply(ctx, new Config({
      printUrl: true, openBrowser: false, surfaceContext: false, publicUrl: 'https://proxy.example:8443/web/',
    }))
    await vi.waitFor(() => {
      expect(recordedBeforePrint).toBe(true)
      expect(log).toHaveBeenCalledWith('dsh web: https://proxy.example:8443/web/?token=fixture-token')
      const state = JSON.parse(readFileSync(statePath, 'utf8')) as { url: string; host: string; port: number; pid: number }
      expect(state).toMatchObject({
        url: 'http://127.0.0.1:4567/?token=fixture-token',
        host: '127.0.0.1',
        port: 4567,
        pid: process.pid,
      })
    })
  })

  it('advertises the configured public root behind a prefix-stripping proxy', async () => {
    const ctx = context()
    const contributions = shellContributions(ctx)
    apply(ctx, new Config({ printUrl: false, openBrowser: false, surfaceContext: true, publicUrl: 'https://proxy.example:8443/web' }))
    expect(ctx.webApp.getAdvertisedUrl()).toBe('https://proxy.example:8443/web/')
    await vi.waitFor(() => {
      expect(contributions.find(item => item.name === 'web-runtime')?.resolve()).toEqual({
        DSH_WEB_URL: 'https://proxy.example:8443/web/',
      })
    })
  })

  it('skips shell context registration when surface context is disabled', async () => {
    const ctx = context()
    const contributions = shellContributions(ctx)
    apply(ctx, new Config({ printUrl: false, openBrowser: false, surfaceContext: false }))
    const available = Promise.withResolvers<undefined>()
    ctx.inject(['shellEnv'], () => { available.resolve(undefined) })
    await available.promise
    expect(contributions).toEqual([])
    expect(ctx.webApp.getAdvertisedUrl()).toBe('http://127.0.0.1:4567')
  })

  it.each([
    { bind: '10.1.2.3', advertised: '10.1.2.3' },
    { bind: '::127.0.0.1', advertised: '[::127.0.0.1]' },
  ])('warns about plaintext exposure and advertises the $bind bind address', ({ bind, advertised }) => {
    const ctx = context(bind)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    apply(ctx, new Config({ printUrl: false, openBrowser: false, surfaceContext: false }))
    expect(ctx.webApp.getAdvertisedUrl()).toBe(`http://${advertised}:4567`)
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      `dsh web: listening on ${bind} over plain HTTP; restrict this port to a trusted proxy or network`,
    )
  })

  it('keeps the plaintext warning when an HTTPS public URL fronts an HTTP listener', () => {
    const ctx = context('10.1.2.3')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    apply(ctx, new Config({ printUrl: false, openBrowser: false, surfaceContext: false, publicUrl: 'https://proxy.example/ui/' }))
    expect(warn).toHaveBeenCalledOnce()
    expect(ctx.webApp.getAdvertisedUrl()).toBe('https://proxy.example/ui/')
  })

  it('advertises listener TLS without a plaintext warning', () => {
    const ctx = context('10.1.2.3', 'https:')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    apply(ctx, new Config({ printUrl: false, openBrowser: false, surfaceContext: false }))
    expect(ctx.webApp.getAdvertisedUrl()).toBe('https://10.1.2.3:4567')
    expect(warn).not.toHaveBeenCalled()
  })

  it.each(['fe80::1%lo', '::127.0.0.1%lo'])('requires publicUrl when %s cannot form an advertised URL', (bind) => {
    const ctx = context(bind)
    expect(() => { apply(ctx, new Config({ printUrl: false, openBrowser: false, surfaceContext: false })) })
      .toThrow(/carries an interface zone id, which no URL can express; pass --public-url/u)
    const declared = new Context()
    onTestFinished(() => declared.fiber.dispose())
    declared.provide('webServer', fakeHttpServer(bind))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    apply(declared, new Config({ printUrl: false, openBrowser: false, surfaceContext: false, publicUrl: 'https://app.example/ui/' }))
    expect(declared.webApp.getAdvertisedUrl()).toBe('https://app.example/ui/')
  })

  it('uses the bind address when publicUrl is explicitly null', () => {
    const ctx = context()
    apply(ctx, new Config({ printUrl: false, openBrowser: false, surfaceContext: false, publicUrl: null as never }))
    expect(ctx.webApp.getAdvertisedUrl()).toBe('http://127.0.0.1:4567')
  })

  it('anchors the dist index on the frontend package manifest without requiring a built dist', () => {
    expect(originalResolve()).toMatch(/dist[/\\]index\.html$/)
  })

  it('rewrites a missing, corrupt, or dead-pid attach record while serving', async () => {
    internals.attachStateReconcileMs = 20
    const ctx = context()
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{ source: 'process', values: {} }]))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    ctx.on('webserver/entry-url', (baseUrl, entries) => {
      entries.push({ label: 'dsh web', url: `${baseUrl}/?token=heal`, open: true })
    })
    apply(ctx, new Config({ printUrl: true, openBrowser: false, surfaceContext: false }))
    const statePath = webStatePath(home)
    await vi.waitFor(() => {
      expect(existsSync(statePath)).toBe(true)
      expect(log).toHaveBeenCalled()
    })

    rmSync(statePath)
    await vi.waitFor(() => {
      expect(existsSync(statePath)).toBe(true)
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({ pid: process.pid, port: 4567 })
    })

    writeFileSync(statePath, 'not json')
    await vi.waitFor(() => {
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({ pid: process.pid })
    })

    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
    const deadPid = dead.pid
    expect(typeof deadPid).toBe('number')
    writeFileSync(statePath, JSON.stringify({
      url: 'http://127.0.0.1:9999/?token=old', host: '127.0.0.1', port: 9999, pid: deadPid, startedAt: new Date(0).toISOString(),
    }))
    await vi.waitFor(() => {
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({ pid: process.pid, port: 4567 })
    })

    // Disposal stops the timer: removing the record afterwards is not undone.
    void ctx.fiber.dispose()
    rmSync(statePath)
    await new Promise((resolve) => { setTimeout(resolve, 80) })
    expect(existsSync(statePath)).toBe(false)
  })

  it.skipIf(process.platform !== 'linux')('records the managed marker from the service environment', async () => {
    process.env.SYSTEMD_EXEC_PID = String(process.pid)
    const ctx = context()
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{ source: 'process', values: {} }]))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    ctx.on('webserver/entry-url', (baseUrl, entries) => {
      entries.push({ label: 'dsh web', url: `${baseUrl}/?token=managed`, open: true })
    })
    apply(ctx, new Config({ printUrl: true, openBrowser: false, surfaceContext: false }))
    const statePath = webStatePath(home)
    await vi.waitFor(() => {
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({ pid: process.pid, managed: true })
    })
  })

  it('still serves when the attach state cannot be written', async () => {
    home = mkdtempSync(join(tmpdir(), 'dsh-web-app-home-'))
    writeFileSync(join(home, 'state'), 'not a directory')
    const ctx = context()
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{ source: 'process', values: {} }]))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    ctx.on('webserver/entry-url', (baseUrl, entries) => {
      entries.push({ label: 'dsh web', url: `${baseUrl}/?token=blocked`, open: true })
    })
    apply(ctx, new Config({ printUrl: true, openBrowser: false, surfaceContext: false }))
    await vi.waitFor(() => { expect(log).toHaveBeenCalledWith('dsh web: http://127.0.0.1:4567/?token=blocked') })
  })

  it('skips the attach record when the server has no bound port yet', async () => {
    const ctx = context('127.0.0.1', 'http:', null)
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{ source: 'process', values: {} }]))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    ctx.on('webserver/entry-url', (_baseUrl, entries) => {
      entries.push({ label: 'dsh web', url: 'http://127.0.0.1:0/?token=unbound', open: true })
    })
    apply(ctx, new Config({ printUrl: true, openBrowser: false, surfaceContext: false }))
    await vi.waitFor(() => { expect(log).toHaveBeenCalledWith('dsh web: http://127.0.0.1:0/?token=unbound') })
    expect(existsSync(webStatePath(home))).toBe(false)
  })

  it('exit cleanup stops the timer and removes its own record', async () => {
    internals.attachStateReconcileMs = 20
    const ctx = context()
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{ source: 'process', values: {} }]))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    ctx.on('webserver/entry-url', (baseUrl, entries) => {
      entries.push({ label: 'dsh web', url: `${baseUrl}/?token=exit`, open: true })
    })
    apply(ctx, new Config({ printUrl: true, openBrowser: false, surfaceContext: false }))
    const statePath = webStatePath(home)
    await vi.waitFor(() => {
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({ pid: process.pid })
    })
    internals.cleanupAttachStateOnExit()
    expect(existsSync(statePath)).toBe(false)
    await new Promise((resolve) => { setTimeout(resolve, 80) })
    expect(existsSync(statePath)).toBe(false)
  })

  it('leaves the state directory untouched on an idle reconcile tick', async () => {
    internals.attachStateReconcileMs = 20
    const ctx = context()
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{ source: 'process', values: {} }]))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    ctx.on('webserver/entry-url', (baseUrl, entries) => {
      entries.push({ label: 'dsh web', url: `${baseUrl}/?token=idle`, open: true })
    })
    apply(ctx, new Config({ printUrl: true, openBrowser: false, surfaceContext: false }))
    if (home === undefined) throw new Error('home not initialised')
    const stateDir = join(home, 'state')
    const statePath = webStatePath(home)
    await vi.waitFor(() => {
      expect(existsSync(statePath)).toBe(true)
    })
    await new Promise((resolve) => { setTimeout(resolve, 60) })
    const beforeEntries = readdirSync(stateDir).sort()
    const beforeMtime = statSync(stateDir).mtimeMs
    await new Promise((resolve) => { setTimeout(resolve, 120) })
    expect(readdirSync(stateDir).sort()).toEqual(beforeEntries)
    expect(existsSync(`${statePath}.lock`)).toBe(false)
    expect(statSync(stateDir).mtimeMs).toBe(beforeMtime)
  })
})


describe('ephemeral browser storage injection', () => {
  it('adds the early head script only when configured', () => {
    const enabled = context()
    apply(enabled, new Config({ printUrl: false, openBrowser: false, surfaceContext: false, ephemeralBrowserStorage: true }))
    const rows: unknown[] = []
    enabled.emit('webserver/index-inject', rows as never, {} as never)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'script', placement: 'head' })
    expect((rows[0] as { text: string }).text).toContain('__DSH_EPHEMERAL_BROWSER__')

    const disabled = context()
    apply(disabled, new Config({ printUrl: false, openBrowser: false, surfaceContext: false }))
    const none: unknown[] = []
    disabled.emit('webserver/index-inject', none as never, {} as never)
    expect(none).toEqual([])
  })
})
