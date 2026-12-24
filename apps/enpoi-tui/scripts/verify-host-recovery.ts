/**
 * Host attach recovery: stale/missing record resolution, wildcard loopback
 * attaches, typed retry classification, automatic channel startup retry when a
 * Host appears later, honest/updated startup failure notices.
 * Run: node --import tsx/esm scripts/verify-host-recovery.ts
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer as createHttpsServer } from 'node:https'
import {
  EnpoiAuthError,
  EnpoiClient,
  EnpoiRpcError,
  EnpoiTransportError,
  forgetAttachCache,
  isRetryableEnpoiError,
  resolveAttach,
} from '../src/agent/enpoi-client.js'
import { createChannel } from '../src/dsh-adapter/channel.js'
import { enpoiBackend } from '../src/backends/enpoi/backend.js'
import { StartupOpenError } from '../src/dsh-adapter/channel/state.js'
import { createStartingSession } from '../src/agent/starting-session.js'
import type { AgentSession } from '../src/agent/session.js'
import type { ChannelLaunchOptions } from '../src/dsh-adapter/channel.js'

const roots: string[] = []
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'enpoi-host-recovery-'))
  roots.push(dir)
  return dir
}
const record = (pid: number, port = 3080, host = '127.0.0.1'): Record<string, unknown> => ({
  url: `http://${host}:${String(port)}/?token=t0k`,
  host,
  port,
  pid,
  startedAt: 'x',
})
const homeWithRecord = (value?: Record<string, unknown>): string => {
  const home = scratch()
  if (value !== undefined) {
    mkdirSync(join(home, 'state'), { recursive: true })
    writeFileSync(join(home, 'state', 'web-url.json'), JSON.stringify(value))
  }
  return home
}
const fakeSession = (sessionId: string): AgentSession => ({
  ref: { backendId: 'enpoi', sessionId },
  cwd: '/tmp',
  status: 'idle',
  capabilities: { native: {} },
  history: () => Promise.resolve([]),
  subscribe: () => () => undefined,
  submit: () => Promise.resolve({ accepted: true }),
  cancel: () => Promise.resolve({ stillQueued: [], outcome: 'confirmed' as const }),
  dispose: () => Promise.resolve(),
} as unknown as AgentSession)
const ctx = {
  on: () => () => undefined,
  get: () => undefined,
  logger: { warn: () => undefined, info: () => undefined, debug: () => undefined },
} as never
const launch = (
  startup: Promise<{ readonly session: AgentSession; readonly history: readonly never[] }>,
  retryStartup?: () => Promise<{ readonly session: AgentSession; readonly history: readonly never[] }>,
): ChannelLaunchOptions => ({
  model: 'Enpoi', provider: 'enpoi', cwd: '/tmp', activity: false, backendLabel: 'Enpoi', startup,
  ...(retryStartup === undefined ? {} : { retryStartup }),
})
const waitFor = async (predicate: () => boolean, timeoutMs = 8_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => { setTimeout(resolve, 25) })
  }
}
const startServer = async (): Promise<{ port: number; close: () => Promise<void> }> => {
  const server = createServer((_request, response) => { response.writeHead(303); response.end() })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    port,
    close: async () => { await new Promise<void>((resolve) => { server.close(() => { resolve() }) }) },
  }
}
let passed = 0
const check = (label: string, ok: boolean): void => {
  if (!ok) throw new Error(`FAIL ${label}`)
  passed += 1
  console.log(`PASS ${label}`)
}

const servers: { close: () => Promise<void> }[] = []
try {
  // Missing / stale records never address a Host.
  check('missing attach record resolves to undefined', await resolveAttach({ DSH_HOME: homeWithRecord() }) === undefined)
  check('dead-pid record resolves to undefined', await resolveAttach({ DSH_HOME: homeWithRecord(record(999999)) }) === undefined)

  // A live Harness process whose event loop is busy is still usable; the real
  // connection decides, not a single short probe.
  const busy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'apps/cli/lib/bin.js'], { stdio: 'ignore' })
  try {
    await new Promise<void>((resolveBusy) => { busy.once('spawn', () => { resolveBusy() }) })
    const busyPort = await (async () => {
      const probe = createServer((_request, response) => { response.writeHead(303); response.end() })
      await new Promise<void>((resolveProbe) => { probe.listen(0, '127.0.0.1', () => { resolveProbe() }) })
      const address = probe.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      await new Promise<void>((resolveClose) => { probe.close(() => { resolveClose() }) })
      return port
    })()
    const busyHome = homeWithRecord(record(busy.pid as number, busyPort))
    forgetAttachCache()
    const busyAttach = await resolveAttach({ DSH_HOME: busyHome })
    check('a live Harness pid that is slow stays usable', busyAttach?.baseUrl === `http://127.0.0.1:${String(busyPort)}/`)
  } finally {
    busy.kill('SIGKILL')
  }

  // A self-signed HTTPS listener is still this home's Harness for liveness.
  const httpsServer = createHttpsServer({
    cert: readFileSync(resolve(import.meta.dirname, '../../../packages/api/peer/tests/fixtures/tls/cert.pem')),
    key: readFileSync(resolve(import.meta.dirname, '../../../packages/api/peer/tests/fixtures/tls/key.pem')),
  }, (_request, response) => { response.writeHead(303); response.end() })
  await new Promise<void>((resolveHttps) => { httpsServer.listen(0, '127.0.0.1', () => { resolveHttps() }) })
  servers.push({ close: async () => { await new Promise<void>((resolveClose) => { httpsServer.close(() => { resolveClose() }) }) } })
  {
    const address = httpsServer.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const httpsHome = homeWithRecord({
      url: `https://127.0.0.1:${String(port)}/?token=tls`, host: '127.0.0.1', port, pid: process.pid, startedAt: 'x',
    })
    forgetAttachCache()
    const httpsAttach = await resolveAttach({ DSH_HOME: httpsHome })
    check('self-signed HTTPS record resolves through loopback', httpsAttach?.baseUrl === `https://127.0.0.1:${String(port)}/`)
    let realRequestError: unknown
    try { await EnpoiClient.connect(httpsAttach!) } catch (error) { realRequestError = error }
    const causeChain = (() => {
      const parts: string[] = []
      let current: unknown = realRequestError
      for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
        parts.push(current.message)
        current = current.cause
      }
      return parts.join(' | ')
    })()
    check('real token exchange keeps certificate validation', /self-signed|self signed|DEPTH_ZERO_SELF_SIGNED_CERT|certificate/iu.test(causeChain))
  }

  // Missing record: catalog reads surface a retryable server-not-reachable error.
  const noHost = homeWithRecord()
  const previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = noHost
  forgetAttachCache()
  for (const [label, read] of [
    ['list', async () => await enpoiBackend.catalog?.list({})],
    ['info', async () => await enpoiBackend.catalog?.info?.('missing')],
    ['preview', async () => await enpoiBackend.catalog?.preview?.('missing')],
  ] as const) {
    let failure: unknown
    try { await read() } catch (error) { failure = error }
    check(`catalog ${label} surfaces a retryable server-not-reachable reason`, isRetryableEnpoiError(failure) && /server not reachable|not reachable/iu.test(failure instanceof Error ? failure.message : String(failure)))
  }
  const detection = await (enpoiBackend.detect as unknown as (host: unknown) => Promise<{ installed: boolean; hint?: string }>)({})
  check('detect does not report not-installed when the server is unreachable', detection.installed === true && /not reachable/iu.test(detection.hint ?? ''))
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  forgetAttachCache()

  const s1 = await startServer()
  servers.push(s1)
  const home = homeWithRecord(record(process.pid, s1.port))
  forgetAttachCache()
  const live = await resolveAttach({ DSH_HOME: home })
  check('live record resolves with its token', live?.baseUrl === `http://127.0.0.1:${String(s1.port)}/` && live.token === 't0k')
  rmSync(join(home, 'state', 'web-url.json'))
  check('missing record mid-session keeps the last live attach', (await resolveAttach({ DSH_HOME: home }))?.baseUrl === `http://127.0.0.1:${String(s1.port)}/`)
  const s2 = await startServer()
  servers.push(s2)
  writeFileSync(join(home, 'state', 'web-url.json'), JSON.stringify(record(process.pid, s2.port)))
  check('a fresh record on a new port wins', (await resolveAttach({ DSH_HOME: home }))?.baseUrl === `http://127.0.0.1:${String(s2.port)}/`)

  // Wildcard binds are reached through loopback.
  const wildcardHome = homeWithRecord({
    url: `http://0.0.0.0:${String(s1.port)}/?token=wild`, host: '0.0.0.0', port: s1.port, pid: process.pid, startedAt: 'x',
  })
  forgetAttachCache()
  check('wildcard record resolves through loopback', (await resolveAttach({ DSH_HOME: wildcardHome }))?.baseUrl === `http://127.0.0.1:${String(s1.port)}/`)

  // A live pid that belongs to another program is stale even when the URL answers.
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  try {
    await new Promise<void>((resolve) => { other.once('spawn', () => { resolve() }) })
    const otherHome = homeWithRecord(record(other.pid as number, s1.port))
    forgetAttachCache()
    check('a live non-harness pid is not trusted', await resolveAttach({ DSH_HOME: otherHome }) === undefined)
  } finally {
    other.kill('SIGKILL')
  }

  // Typed retry classification instead of message matching.
  check('transport errors are retryable', isRetryableEnpoiError(new EnpoiTransportError('fetch failed')))
  check('auth/token refusals are retryable', isRetryableEnpoiError(new EnpoiAuthError('token exchange refused')))
  check('HTTP 5xx and auth failures are retryable', isRetryableEnpoiError(new EnpoiRpcError('x', 'http/503', 'busy')) && isRetryableEnpoiError(new EnpoiRpcError('x', 'http/401', 'auth')))
  check('application and 4xx failures are final', !isRetryableEnpoiError(new EnpoiRpcError('x', 'session/not-found', 'missing')) && !isRetryableEnpoiError(new EnpoiRpcError('x', 'http/404', 'missing')))
  check('wrapped retryable causes stay retryable', isRetryableEnpoiError(new Error('wrapped', { cause: new EnpoiTransportError('deadline') })))
  check('plain errors are final', !isRetryableEnpoiError(new Error('session is corrupt')))

  // Startup failure is honest, the notice updates as the reason changes, and a
  // Host appearing later is adopted without restarting the TUI.
  {
    const later = fakeSession('later-session')
    let retries = 0
    let retryCalls = 0
    const retry = (): Promise<{ readonly session: AgentSession; readonly history: readonly never[] }> => {
      retries += 1
      if (retryCalls === 0) {
        retryCalls += 1
        return Promise.reject(new StartupOpenError('exchange deadline', 'start the Host: `dsh service start` · /quit to exit', { retryable: true }))
      }
      return Promise.resolve({ session: later, history: [] })
    }
    const initial = Promise.reject(new StartupOpenError(
      'no running Enpoi Host found — start it with `dsh service start` (or set ENPOI_HOST_URL)',
      'start the Host: `dsh service start` · /quit to exit',
      { retryable: true },
    ))
    initial.catch(() => undefined)
    const channel = createChannel(ctx, createStartingSession('enpoi', '/tmp'), launch(initial, retry))
    try {
      await waitFor(() => channel.startupFailure !== undefined)
      check('failed startup records a failure instead of claiming starting', channel.ready === false && channel.startupFailure?.includes('dsh service start') === true)
      const notices = channel.rows.filter(row => row.kind === 'notice').map(row => row.text)
      check('failure notice names what is wrong and the fixing command', notices.some(text => text.includes('no running Enpoi Host found')) && notices.some(text => text.includes('`dsh service start`')))
      await waitFor(() => retries > 0)
      await waitFor(() => channel.startupFailure === 'exchange deadline')
      const updated = channel.rows.filter(row => row.kind === 'notice').map(row => row.text)
      check('failure notice updates when the reason changes between retries', updated.some(text => text.includes('exchange deadline')) && !updated.some(text => text.includes('no running Enpoi Host found')))
      await waitFor(() => channel.ready)
      check('a Host appearing later is adopted without restarting the TUI', channel.agentId === 'later-session' && channel.startupFailure === undefined)
      check('the startup failure notices clear on adoption', !channel.rows.some(row => row.kind === 'notice' && (row.text.includes('exchange deadline') || row.text.includes('no running Enpoi Host found'))))
    } finally {
      channel.releaseContributions()
    }
  }

  // Releasing the channel stops the retry timer.
  {
    let retries = 0
    const retry = (): Promise<{ readonly session: AgentSession; readonly history: readonly never[] }> => {
      retries += 1
      return Promise.resolve({ session: fakeSession('late'), history: [] })
    }
    const initial = Promise.reject(new StartupOpenError('no running Enpoi Host found', 'start the Host: `dsh service start` · /quit to exit', { retryable: true }))
    initial.catch(() => undefined)
    const channel = createChannel(ctx, createStartingSession('enpoi', '/tmp'), launch(initial, retry))
    await waitFor(() => channel.startupFailure !== undefined)
    channel.releaseContributions()
    await new Promise((resolve) => { setTimeout(resolve, 1_300) })
    check('released channel never retries startup', retries === 0)
  }

  // A non-retryable startup failure (for example a broken resume target) is not retried.
  {
    let retries = 0
    const retry = (): Promise<{ readonly session: AgentSession; readonly history: readonly never[] }> => {
      retries += 1
      return Promise.resolve({ session: fakeSession('never'), history: [] })
    }
    const initial = Promise.reject(new StartupOpenError('session not found', '/new to retry'))
    initial.catch(() => undefined)
    const channel = createChannel(ctx, createStartingSession('enpoi', '/tmp'), launch(initial, retry))
    try {
      await waitFor(() => channel.startupFailure !== undefined)
      await new Promise((resolve) => { setTimeout(resolve, 1_300) })
      check('non-retryable startup failure is not retried', retries === 0)
    } finally {
      channel.releaseContributions()
    }
  }

  console.log(`ALL PASS host recovery (${passed} checks)`)
} finally {
  for (const server of servers) await server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
}
