/**
 * Host attach recovery: stale/missing record resolution, automatic channel
 * startup retry when a Host appears later, and honest startup failure state.
 * Run: node --import tsx/esm scripts/verify-host-recovery.ts
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveAttach } from '../src/agent/enpoi-client.js'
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
const record = (pid: number, port = 3080): Record<string, unknown> => ({
  url: `http://127.0.0.1:${String(port)}/?token=t0k`,
  host: '127.0.0.1',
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
const waitFor = async (predicate: () => boolean, timeoutMs = 4_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => { setTimeout(resolve, 25) })
  }
}
let passed = 0
const check = (label: string, ok: boolean): void => {
  if (!ok) throw new Error(`FAIL ${label}`)
  passed += 1
  console.log(`PASS ${label}`)
}

try {
  // Missing / stale records never address a Host.
  check('missing attach record resolves to undefined', resolveAttach({ DSH_HOME: homeWithRecord() }) === undefined)
  check('dead-pid record resolves to undefined', resolveAttach({ DSH_HOME: homeWithRecord(record(999999)) }) === undefined)

  // A live record is used; a later disappearance keeps the running session's attach.
  const home = homeWithRecord(record(process.pid))
  const live = resolveAttach({ DSH_HOME: home })
  check('live record resolves with its token', live?.baseUrl === 'http://127.0.0.1:3080/' && live.token === 't0k')
  rmSync(join(home, 'state', 'web-url.json'))
  check('missing record mid-session keeps the last live attach', resolveAttach({ DSH_HOME: home })?.baseUrl === 'http://127.0.0.1:3080/')
  writeFileSync(join(home, 'state', 'web-url.json'), JSON.stringify(record(process.pid, 4000)))
  check('a fresh record on a new port wins', resolveAttach({ DSH_HOME: home })?.baseUrl === 'http://127.0.0.1:4000/')

  // Startup failure is honest, and a Host appearing later is adopted without a restart.
  {
    const later = fakeSession('later-session')
    let retries = 0
    const retry = (): Promise<{ readonly session: AgentSession; readonly history: readonly never[] }> => {
      retries += 1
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
      await waitFor(() => channel.ready)
      check('a Host appearing later is adopted without restarting the TUI', channel.agentId === 'later-session' && channel.startupFailure === undefined)
      check('the startup failure notices clear on adoption', !channel.rows.some(row => row.kind === 'notice' && row.text.includes('no running Enpoi Host found')))
    } finally {
      channel.releaseContributions()
    }
  }

  // Releasing the channel stops the retry timer.
  {
    const retry = (): Promise<{ readonly session: AgentSession; readonly history: readonly never[] }> => {
      retries += 1
      return Promise.resolve({ session: fakeSession('late'), history: [] })
    }
    let retries = 0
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
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
}
