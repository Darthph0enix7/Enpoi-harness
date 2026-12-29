/**
 * Start the harness from a USB stick. Everything it stores goes into the
 * stick's data folder; the PC's own harness, its environment settings, and
 * project `.env` files are ignored.
 * @module @deepseek-ai/dsh-usb
 */

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { loadLayeredEnv, loadProfileDirectory, reportSkippedBundles } from '@deepseek-ai/dsh-app-boot'
import { releaseProcessLocksSync } from '@deepseek-ai/dsh-atomic-write'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import { readPcIdentity, STICK_PC_IDENTITY_ENV } from './pc-identity.ts'
import { runRemoval } from './removal.ts'
import { installProcessTracker, terminateTrackedProcesses } from './process-tracker.ts'
import { StickWatcher } from './stick-watch.ts'
import { useOwnTempFolder } from './temp-folder.ts'
import { runTerminal } from './terminal.ts'
import { changeVaultPassword, PromptCancelledError, unlockVault, VaultKeyError, WrongPasswordError } from './vault/index.ts'
import { origFsp } from './vault/originals.ts'

const PROFILE = 'usb'
const BUNDLE = '@deepseek-ai/dsh-usb-app'
const INSTALL_ANCHOR = fileURLToPath(new URL('../package.json', import.meta.url))

/** How long an open page may poll the in-memory removal status before exit. */
const REMOVAL_EXIT_GRACE_MS = 1500

/** Limit for one asynchronous finish step. */
const FINISH_STEP_LIMIT_MS = 2000

/** Total finish budget; Windows gives a closed console only a few seconds. */
const FINISH_TOTAL_LIMIT_MS = process.platform === 'win32' ? 4000 : 8000

/** Time the server stays alive after the finish response so the page can clear browser data. */
const FINISH_RESPONSE_GRACE_MS = 1500

/** Inline page script: polls the in-memory status route and shows a banner. */
const REMOVAL_STATUS_SCRIPT = `(() => {
  window.__enpoiStick = window.__enpoiStick || {}
  if (typeof window.__enpoiStick.clearBrowserData !== 'function') {
    window.__enpoiStick.clearBrowserData = async () => {}
  }
  const texts = {"en": {"removed": "The USB stick was removed. This page can be closed.", "canRemove": "The stick can be removed. This page can be closed.", "ended": "The program ended. This page can be closed.", "endedUnsaved": "The program ended. Some chats could not be saved. This page can be closed."}, "zh": {"removed": "USB 棒已被移除。可以关闭此页面。", "canRemove": "现在可以移除 USB 棒。可以关闭此页面。", "ended": "程序已结束。可以关闭此页面。", "endedUnsaved": "程序已结束。部分聊天未能保存。可以关闭此页面。"}, "ja": {"removed": "USB スティックが取り外されました。このページは閉じられます。", "canRemove": "スティックを取り外せます。このページは閉じられます。", "ended": "プログラムは終了しました。このページは閉じられます。", "endedUnsaved": "プログラムは終了しました。一部のチャットを保存できませんでした。このページは閉じられます。"}, "es": {"removed": "Se quitó la memoria USB. Esta página se puede cerrar.", "canRemove": "Ya se puede quitar la memoria. Esta página se puede cerrar.", "ended": "El programa terminó. Esta página se puede cerrar.", "endedUnsaved": "El programa terminó. Algunos chats no se pudieron guardar. Esta página se puede cerrar."}, "fr": {"removed": "La clé USB a été retirée. Cette page peut être fermée.", "canRemove": "La clé peut être retirée. Cette page peut être fermée.", "ended": "Le programme s’est terminé. Cette page peut être fermée.", "endedUnsaved": "Le programme s’est terminé. Certaines discussions n’ont pas pu être enregistrées. Cette page peut être fermée."}, "de": {"removed": "Der USB-Stick wurde entfernt. Diese Seite kann geschlossen werden.", "canRemove": "Der Stick kann entfernt werden. Diese Seite kann geschlossen werden.", "ended": "Das Programm wurde beendet. Diese Seite kann geschlossen werden.", "endedUnsaved": "Das Programm wurde beendet. Einige Chats konnten nicht gespeichert werden. Diese Seite kann geschlossen werden."}, "ru": {"removed": "USB-накопитель извлечён. Эту страницу можно закрыть.", "canRemove": "Накопитель можно извлечь. Эту страницу можно закрыть.", "ended": "Программа завершена. Эту страницу можно закрыть.", "endedUnsaved": "Программа завершена. Некоторые чаты не удалось сохранить. Эту страницу можно закрыть."}, "pt": {"removed": "O pendrive USB foi removido. Esta página pode ser fechada.", "canRemove": "O pendrive pode ser removido. Esta página pode ser fechada.", "ended": "O programa terminou. Esta página pode ser fechada.", "endedUnsaved": "O programa terminou. Alguns chats não puderam ser salvos. Esta página pode ser fechada."}}
  const language = String(navigator.language || 'en').toLowerCase().split('-')[0]
  const copy = texts[language] || texts.en
  const show = (text) => {
    if (document.getElementById('enpoi-stick-removed')) return
    const box = document.createElement('div')
    box.id = 'enpoi-stick-removed'
    box.setAttribute('role', 'alert')
    box.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.72);color:#fff;font:16px system-ui,sans-serif;padding:24px;text-align:center'
    box.textContent = text
    document.body.appendChild(box)
  }
  let misses = 0
  let sawFinish = false
  let saved
  const poll = async () => {
    try {
      const response = await fetch('/__enpoi-stick-status', { cache: 'no-store' })
      if (response.ok) {
        const status = await response.json()
        if (status.removed === true) { show(copy.removed); return }
        if (status.finishing === true || status.finished === true) {
          sawFinish = true
          if (typeof status.saved === 'boolean') saved = status.saved
        }
        misses = 0
      } else {
        misses += 1
      }
    } catch {
      misses += 1
    }
    if (misses >= 3) {
      if (sawFinish) show(saved === false ? copy.endedUnsaved : copy.canRemove)
      else show(copy.ended)
      return
    }
    setTimeout(poll, 500)
  }
  setTimeout(poll, 500)
})()`

/** Whether a request came from the local page, not a relay-forwarded device. */
function isLocalRequest(request: unknown): boolean {
  const req = request as { socket?: { remoteAddress?: string }; headers?: Record<string, unknown> } | undefined
  const address = req?.socket?.remoteAddress
  if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') return false
  if (req?.headers?.['x-enpoi-relay-proof'] !== undefined) return false
  return true
}

/** Whether a request carries an Origin that matches its Host. */
function isSameOrigin(request: unknown): boolean {
  const req = request as { headers?: Record<string, unknown> } | undefined
  const origin = req?.headers?.origin
  const host = req?.headers?.host
  if (typeof origin !== 'string' || typeof host !== 'string') return false
  try {
    const url = new URL(origin)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.host === host
  } catch {
    return false
  }
}

/** Write one JSON response. */
function sendJson(response: unknown, status: number, body: unknown): void {
  const res = response as { writeHead: (status: number, headers: Record<string, string>) => void; end: (body: string) => void }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** Resolve once the response has been sent or the connection closed. */
function waitForResponse(response: unknown): Promise<void> {
  const res = response as { once?: (event: string, callback: () => void) => void }
  return new Promise((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      resolve()
    }
    res.once?.('finish', done)
    res.once?.('close', done)
    setTimeout(done, 1000).unref()
  })
}

/** Read a small JSON request body; an empty or malformed body is an empty object. */
function readJsonBody(request: unknown): Promise<Record<string, unknown>> {
  const req = request as { on?: (event: string, callback: (...args: unknown[]) => void) => void } | undefined
  return new Promise((resolve) => {
    let body = ''
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      try {
        const parsed = body.trim() === '' ? {} : JSON.parse(body) as unknown
        resolve(typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {})
      } catch {
        resolve({})
      }
    }
    const timer = setTimeout(done, 1000)
    timer.unref()
    req?.on?.('data', (chunk: unknown) => {
      body += String(chunk)
      if (body.length > 4096) done()
    })
    req?.on?.('end', done)
    req?.on?.('error', done)
  })
}

/** Run one asynchronous step with a time limit; a timeout or failure is reported, never thrown. */
async function runStep<T>(
  label: string,
  ms: number,
  run: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  if (ms <= 0) return { ok: false, error: `${label} skipped: time limit reached` }
  let timer: NodeJS.Timeout | undefined
  try {
    const value = await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { reject(new Error(`${label} timed out after ${ms} ms`)) }, ms)
        timer.unref()
      }),
    ])
    return { ok: true, value }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Routes the launcher registers before the page can be served. */
interface StickRoutes {
  finish?: (request: unknown, response: unknown) => void
}

/**
 * Register the in-memory status and finish routes and the page script that
 * polls the status. Neither reads from the stick, so both work after it was
 * pulled. Called before any config-tree entry mounts, so the first page
 * already carries the script and the routes exist before the server answers.
 */
function installStickRoutes(
  ctx: unknown,
  status: () => { removed: boolean; finishing: boolean; finished: boolean; error?: string; saved?: boolean },
  routes: StickRoutes,
): void {
  const host = ctx as {
    inject?: (deps: string[], callback: (scope: { webServer?: { register?: (route: unknown) => () => void } }) => void) => void
    on?: (event: string, handler: (...args: unknown[]) => void) => () => void
  }
  host.on?.('webserver/index-inject', (rows: unknown) => {
    if (Array.isArray(rows)) rows.push({ kind: 'script', placement: 'body', text: REMOVAL_STATUS_SCRIPT })
  })
  host.inject?.(['webServer'], (scope) => {
    const webServer = scope.webServer
    if (webServer?.register === undefined) return
    webServer.register({
      kind: 'exact',
      path: '/__enpoi-stick-status',
      auth: 'required',
      handler: (
        _request: unknown,
        response: { writeHead: (status: number, headers: Record<string, string>) => void; end: (body: string) => void },
      ) => {
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify(status()))
      },
    })
    webServer.register({
      kind: 'exact',
      path: '/__enpoi-stick-finish',
      auth: 'required',
      handler: (request: unknown, response: unknown) => {
        const req = request as { method?: string }
        const res = response as { writeHead: (status: number, headers: Record<string, string>) => void; end: (body: string) => void }
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
          return
        }
        if (!isLocalRequest(request)) {
          res.writeHead(403, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'only the local page may finish the stick' }))
          return
        }
        if (!isSameOrigin(request)) {
          res.writeHead(403, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'origin mismatch' }))
          return
        }
        if (routes.finish === undefined) {
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'the stick is still starting' }))
          return
        }
        routes.finish(request, response)
      },
    })
  })
}

/** Harness variables a PC may already carry; none of them may steer the stick. */
const FOREIGN_VARIABLE = /^(?:DSH|ENPOI)_/i

/**
 * Write the profile manifest when it is missing or names another bundle list.
 * @param dir - absolute profile directory on the stick.
 */
function ensureProfile(dir: string): void {
  mkdirSync(dir, { recursive: true })
  const manifest = join(dir, 'package.json')
  const body = `${JSON.stringify({ name: `dsh-profile-${PROFILE}`, private: true, dsh: { profile: { bundles: [BUNDLE] } } }, null, 2)}\n`
  if (!existsSync(manifest) || readFileSync(manifest, 'utf8') !== body) writeFileSync(manifest, body)
}

/** Remove this process's attach record before the vault closes. */
function removeOwnWebState(home: string): void {
  const path = join(home, 'state', 'web-url.json')
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown }
    if (parsed.pid === process.pid) rmSync(path, { force: true })
  } catch {
    // Absent or unreadable: nothing to remove.
  }
}

async function main(): Promise<void> {
  installProcessTracker()
  const timings: string[] = []
  let at = performance.now()
  const mark = (phase: string): void => {
    const now = performance.now()
    timings.push(`${phase}=${Math.round(now - at)}`)
    at = now
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      data: { type: 'string' },
      workspace: { type: 'string' },
      port: { type: 'string', default: '0' },
      'no-open': { type: 'boolean', default: false },
      'change-password': { type: 'boolean', default: false },
      terminal: { type: 'boolean', default: false },
      'test-machine-id': { type: 'string' },
    },
  })
  mark('args')
  // Read before the foreign-variable scrub below removes every DSH_/ENPOI_ name.
  const testHarness = process.env.DSH_USB_TEST_HARNESS === '1'
  const testFailFlush = testHarness && process.env.DSH_USB_TEST_FAIL_FLUSH === '1'
  const testHangFlush = testHarness && process.env.DSH_USB_TEST_HANG_FLUSH === '1'
  const testStallMs = testHarness ? Number(process.env.DSH_USB_TEST_STALL_MS ?? '0') : 0
  if (values.data === undefined) throw new Error('--data <folder> is required; use the start script on the stick')
  const home = resolve(values.data, 'home')
  const workspace = resolve(values.workspace ?? homedir())
  if (!statSync(workspace).isDirectory()) throw new Error(`--workspace is not a folder: ${workspace}`)

  for (const name of Object.keys(process.env)) if (FOREIGN_VARIABLE.test(name)) Reflect.deleteProperty(process.env, name)
  if (values['test-machine-id'] !== undefined) {
    if (!testHarness) throw new Error('--test-machine-id is only for the smoke test harness')
    process.env.DSH_STICK_TEST_MACHINE_ID = values['test-machine-id']
  }
  if (values['change-password']) {
    await changeVaultPassword(values.data)
    endNow(0)
    return
  }
  const vault = await unlockVault(values.data)
  mark('unlock')
  const finishState: { impl?: (code: number) => Promise<void> } = {}
  let pendingFinish: number | undefined
  let signalCount = 0
  const requestFinish = (code: number): void => {
    signalCount += 1
    if (signalCount >= 2) {
      process.stderr.write('Enpoi stick: forced exit.\n')
      process.exit(130)
    }
    if (finishState.impl !== undefined) {
      void finishState.impl(code)
      return
    }
    pendingFinish ??= code
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
    try { process.on(signal, () => { requestFinish(0) }) } catch { /* signal not supported on this platform */ }
  }
  let removed = false
  let finishing = false
  let finished = false
  let finishError: string | undefined
  let finishSaved: boolean | undefined
  const removal: { cleanup: (() => void) | undefined } = { cleanup: undefined }
  const onRemoved = (reason: string): void => {
    if (removed) return
    removed = true
    process.stderr.write(`Enpoi stick: the USB stick was removed (${reason}). Stopping.\n`)
    // Close the vault first so no cleanup delay can let a write land, then run
    // every cleanup step in isolation.
    runRemoval(
      () => { vault.close(); vault.zeroKey() },
      [() => { removal.cleanup?.() }],
    )
    // Keep the in-memory status route alive briefly so an open page can say
    // the stick was removed without reading anything from the stick.
    setTimeout(() => { process.exit(1) }, REMOVAL_EXIT_GRACE_MS)
  }
  let stallOnce = false
  const watcher = new StickWatcher({
    dataDir: resolve(values.data),
    onRemoved,
    ...(testStallMs > 0
      ? {
        stat: async (path: string) => {
          if (stallOnce) {
            stallOnce = false
            await new Promise<void>((resolve) => { setTimeout(resolve, testStallMs) })
          }
          const info = await origFsp.stat(path, { bigint: true })
          return { dev: info.dev, ino: info.ino }
        },
      }
      : {}),
  })
  await watcher.start()
  if (testStallMs > 0) stallOnce = true
  process.env.DSH_HOME = home
  process.env.DSH_STICK_DATA_DIR = resolve(values.data)
  // Explicit per-PC identity for the stick's lock records; normal installs
  // never set it and keep their old lock behaviour.
  process.env[STICK_PC_IDENTITY_ENV] = await readPcIdentity()
  process.env.DSH_TELEMETRY_DISABLED = '1'
  // Load native parts from the stick instead of copying them into the PC user's folder.
  process.env.NARB_DISABLE_NATIVE_CACHE = '1'
  // The model catalogue otherwise goes into the PC user's own cache folder.
  process.env.DSH_MODELS_DEV_PATH = join(home, 'cache', 'models-dev.json')
  const tempFolder = useOwnTempFolder()
  mark('temp')
  process.chdir(workspace)

  const dir = join(home, 'profiles', PROFILE)
  ensureProfile(dir)
  const profile = loadProfileDirectory('dsh', dir, INSTALL_ANCHOR)
  reportSkippedBundles('dsh', profile)
  if (profile.skippedBundles.length > 0) throw new Error('the stick is incomplete; copy it again')
  mark('profile')
  const routes: StickRoutes = {}
  const { ctx, shutdown } = await runProfile({
    // The home itself is the project layer, so a `.env` lying on the PC is never read.
    environment: loadLayeredEnv('dsh', home),
    profile: PROFILE,
    resolvedProfile: { profile, installAnchor: INSTALL_ANCHOR },
    patchFiles: [],
    args: [
      '--foreground', '--host', '127.0.0.1', '--port', values.port,
      ...values['no-open'] || values.terminal ? ['--no-open'] : [],
    ],
    onHostContext: (hostCtx) => {
      installStickRoutes(hostCtx, () => ({
        removed,
        finishing,
        finished,
        ...(finishError === undefined ? {} : { error: finishError }),
        ...(finishSaved === undefined ? {} : { saved: finishSaved }),
      }), routes)
    },
    installSignalHandlers: false,
  })
  mark('boot')
  const get = (key: string): unknown => (ctx as unknown as { get?: (key: string) => unknown }).get?.(key)
  removal.cleanup = () => {
    const stick = get('stickAccessStick') as { shutdownForRemoval?: () => void } | undefined
    stick?.shutdownForRemoval?.()
    const subprocess = get('subprocess') as { terminateAllForRemoval?: () => void } | undefined
    subprocess?.terminateAllForRemoval?.()
    const terminalHook = (globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoiTerminal.terminateAll')]
    if (typeof terminalHook === 'function') {
      try { (terminalHook as () => void)() } catch { /* best effort */ }
    }
    terminateTrackedProcesses()
  }
  const busyReason = (): string | undefined => {
    const agents = get('agents') as {
      list?: () => Array<{
        status?: string
        inbox?: { nextTurn?: readonly unknown[]; nextStep?: readonly unknown[] }
      }>
    } | undefined
    for (const agent of agents?.list?.() ?? []) {
      if (agent.status === 'running'
        || (agent.inbox?.nextTurn?.length ?? 0) > 0
        || (agent.inbox?.nextStep?.length ?? 0) > 0) return 'agent'
    }
    const subprocess = get('subprocess') as { runningCount?: () => number } | undefined
    if ((subprocess?.runningCount?.() ?? 0) > 0) return 'command'
    const terminalCount = (globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoiTerminal.runningCount')]
    if (typeof terminalCount === 'function' && (terminalCount as () => number)() > 0) return 'terminal'
    const stick = get('stickAccessStick') as { busyCount?: () => number } | undefined
    if ((stick?.busyCount?.() ?? 0) > 0) return 'remote'
    return undefined
  }
  const cancelTurns = async (): Promise<void> => {
    const agents = get('agents') as {
      list?: () => Array<{
        status?: string
        inbox?: { clear?: () => void }
        cancel?: (cause: unknown, options?: unknown) => void
        whenIdle?: () => Promise<void>
      }>
    } | undefined
    const waits: Promise<void>[] = []
    for (const agent of agents?.list?.() ?? []) {
      try { agent.inbox?.clear?.() } catch { /* best effort */ }
      try { agent.cancel?.({ kind: 'user', intent: 'stop-all' }) } catch { /* best effort */ }
      if (typeof agent.whenIdle === 'function') waits.push(agent.whenIdle().catch(() => {}))
    }
    await Promise.all(waits)
  }
  const flushAll = async (): Promise<{ ok: boolean; error?: string }> => {
    if (testFailFlush) return { ok: false, error: 'injected flush failure' }
    const errors: string[] = []
    const persistence = get('sessionPersistence') as { flush?: () => Promise<void> } | undefined
    const flushChats = persistence?.flush
    if (testHangFlush) {
      const result = await runStep('flush chats', FINISH_STEP_LIMIT_MS, () => new Promise<void>(() => {}))
      if (!result.ok) errors.push(result.error)
    } else if (typeof flushChats === 'function') {
      const result = await runStep('flush chats', FINISH_STEP_LIMIT_MS, () => flushChats.call(persistence))
      if (!result.ok) errors.push(result.error)
    }
    const sessions = get('sessions') as { list?: () => unknown[]; flush?: (session: unknown) => Promise<boolean> } | undefined
    const live = sessions?.list?.() ?? []
    const flushSession = sessions?.flush
    if (typeof flushSession === 'function') {
      for (const session of live) {
        const result = await runStep('flush session', FINISH_STEP_LIMIT_MS, () => flushSession.call(sessions, session))
        if (!result.ok) errors.push(result.error)
      }
    }
    const projection = get('sessionProjectionCache') as { write?: (session: unknown) => Promise<void> } | undefined
    const writeProjection = projection?.write
    if (typeof writeProjection === 'function') {
      for (const session of live) {
        const result = await runStep('save projection', FINISH_STEP_LIMIT_MS, () => writeProjection.call(projection, session))
        if (!result.ok) errors.push(result.error)
      }
    }
    return errors.length === 0 ? { ok: true } : { ok: false, error: errors[0] ?? 'saving failed' }
  }
  const closeAndExit = (code: number): void => {
    watcher.stop()
    try { releaseProcessLocksSync() } catch { /* best effort */ }
    try { removeOwnWebState(home) } catch { /* best effort */ }
    // Close every file on the stick, then zero the key.
    try { vault.close() } catch { /* best effort */ }
    try { vault.zeroKey() } catch { /* key is already gone */ }
    try { rmSync(tempFolder, { recursive: true, force: true, maxRetries: 3 }) } catch { /* best effort */ }
    finished = true
    finishing = false
    ;(globalThis as Record<symbol, unknown>)[Symbol.for('dsh.stick.finishing')] = false
    process.exit(code)
  }
  const finish = async (code: number, response?: unknown, options: { force?: boolean } = {}): Promise<void> => {
    if (finishing || finished) return
    finishing = true
    finishError = undefined
    const deadline = Date.now() + FINISH_TOTAL_LIMIT_MS
    const remaining = (): number => Math.max(0, deadline - Date.now())
    // Refuse new work while the finish runs.
    ;(globalThis as Record<symbol, unknown>)[Symbol.for('dsh.stick.finishing')] = true
    // Cancel running turns and wait a bounded time until they settle.
    await runStep('cancel turns', Math.min(1500, remaining()), cancelTurns)
    // Stop commands and their children, and close the owner link.
    try { removal.cleanup?.() } catch { /* best effort */ }
    // Flush chats and other stores before closing the stick's files.
    const flushed = await flushAll()
    if (!flushed.ok && options.force !== true) {
      finishing = false
      finishError = flushed.error ?? 'saving failed'
      ;(globalThis as Record<symbol, unknown>)[Symbol.for('dsh.stick.finishing')] = false
      if (response !== undefined) {
        sendJson(response, 500, { ok: false, error: 'saving failed', detail: finishError, retry: true })
      }
      return
    }
    finishSaved = flushed.ok
    if (!flushed.ok) finishError = flushed.error
    if (response === undefined) {
      await runStep('dispose app', Math.min(FINISH_STEP_LIMIT_MS, remaining()), () => shutdown.shutdown(code))
      closeAndExit(code)
      return
    }
    // The page action: answer first so the page can clear browser data while
    // the server is still alive, then dispose the app tree, close the vault,
    // and exit. The page waits for the server to disappear before it says the
    // stick can be removed.
    sendJson(response, 200, {
      ok: true,
      saved: finishSaved,
      message: finishSaved ? 'The stick is finishing.' : 'The stick is finishing. Some chats could not be saved.',
    })
    await waitForResponse(response)
    await new Promise<void>((resolve) => { setTimeout(resolve, Math.min(FINISH_RESPONSE_GRACE_MS, remaining())) })
    await runStep('dispose app', Math.min(FINISH_STEP_LIMIT_MS, remaining()), () => shutdown.shutdown(code))
    closeAndExit(code)
  }
  finishState.impl = code => finish(code)
  routes.finish = (request, response) => {
    void (async () => {
      const body = await readJsonBody(request)
      const confirmed = body.confirmed === true
      const force = body.force === true
      if (finishing || finished) {
        sendJson(response, 409, { ok: false, error: 'already finishing' })
        return
      }
      const busy = busyReason()
      if (busy !== undefined && !confirmed) {
        sendJson(response, 409, { ok: false, busy: true, reason: busy })
        return
      }
      await finish(0, response, { force })
    })()
  }
  if (pendingFinish !== undefined) void finish(pendingFinish)
  process.stderr.write(`Enpoi stick: timings ${timings.join(' ')}\n`)
  if (values.terminal) {
    let code = 1
    try {
      code = await runTerminal({
        appRoot: dirname(INSTALL_ANCHOR),
        home,
        tempFolder,
        workspace,
        args: positionals,
      })
    } catch (error) {
      process.stderr.write(`Enpoi stick: terminal UI failed: ${error instanceof Error ? error.message : String(error)}\n`)
    }
    await finish(code)
  }
}

/**
 * End now. On Windows a pending read on a piped input cannot be cancelled and
 * would keep the program running after the password prompt gave up.
 */
function endNow(code: number, message = ''): void {
  process.exitCode = code
  process.stderr.write(message, () => { process.exit(code) })
}

try {
  await main()
} catch (error) {
  if (error instanceof PromptCancelledError) {
    if (error.reason === 'interrupt') {
      endNow(0)
    } else {
      endNow(1, 'Enpoi stick: no password given.\n')
    }
  } else if (error instanceof WrongPasswordError) {
    endNow(1, 'Enpoi stick: too many wrong attempts.\n')
  } else if (error instanceof VaultKeyError) {
    endNow(1, `Enpoi stick: ${error.message}\n`)
  } else {
    process.stderr.write(`Enpoi stick: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
