/**
 * Host attach recovery: stale/missing record resolution, wildcard loopback
 * attaches, typed retry classification, automatic channel startup retry when a
 * Host appears later, honest/updated startup failure notices.
 * Run: node --import tsx/esm scripts/verify-host-recovery.ts
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  EnpoiAuthError,
  EnpoiRpcError,
  EnpoiTransportError,
  forgetAttachCache,
  isRetryableEnpoiError,
  resolveAttach,
} from '../src/agent/enpoi-client.js'
import { createChannel } from '../src/dsh-adapter/channel.js'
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
