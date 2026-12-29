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
import { installProcessTracker, terminateTrackedProcesses } from './process-tracker.ts'
import { StickWatcher } from './stick-watch.ts'
import { useOwnTempFolder } from './temp-folder.ts'
import { runTerminal } from './terminal.ts'
import { changeVaultPassword, PromptCancelledError, unlockVault, VaultKeyError, WrongPasswordError } from './vault/index.ts'

const PROFILE = 'usb'
const BUNDLE = '@deepseek-ai/dsh-usb-app'
const INSTALL_ANCHOR = fileURLToPath(new URL('../package.json', import.meta.url))

/** How long an open page may poll the in-memory removal status before exit. */
const REMOVAL_EXIT_GRACE_MS = 1500

/** Inline page script: polls the in-memory status route and shows a banner. */
const REMOVAL_STATUS_SCRIPT = `(() => {
  window.__enpoiStick = window.__enpoiStick || {}
  if (typeof window.__enpoiStick.clearBrowserData !== 'function') {
    window.__enpoiStick.clearBrowserData = async () => {}
  }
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
  const poll = async () => {
    try {
      const response = await fetch('/__enpoi-stick-status', { cache: 'no-store' })
      if (response.ok) {
        const status = await response.json()
        if (status.removed === true) { show('The USB stick was removed. This page can be closed.'); return }
        if (status.finished === true) { show('The stick can be removed. This page can be closed.'); return }
        misses = 0
      } else {
        misses += 1
      }
    } catch {
      misses += 1
    }
    if (misses >= 3) { show('The program ended. This page can be closed.'); return }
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
  status: () => { removed: boolean; finished: boolean },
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
  let removed = false
  let finished = false
  const removal: { cleanup: (() => void) | undefined } = { cleanup: undefined }
  const onRemoved = (reason: string): void => {
    if (removed) return
    removed = true
    process.stderr.write(`Enpoi stick: the USB stick was removed (${reason}). Stopping.\n`)
    try { removal.cleanup?.() } catch { /* best effort; the process is ending */ }
    // Close the vault before zeroing the key: every later read and write below
    // home must fail, including through open handles and derived keys.
    try { vault.close() } catch { /* best effort; the process is ending */ }
    try { vault.zeroKey() } catch { /* key is already gone */ }
    // Keep the in-memory status route alive briefly so an open page can say
    // the stick was removed without reading anything from the stick.
    setTimeout(() => { process.exit(1) }, REMOVAL_EXIT_GRACE_MS)
  }
  const watcher = new StickWatcher({ dataDir: resolve(values.data), onRemoved })
  await watcher.start()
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

  const finishState: { impl?: (code: number) => Promise<void> } = {}
  let pendingFinish: number | undefined
  const requestFinish = (code: number): void => {
    if (finishState.impl !== undefined) {
      void finishState.impl(code)
      return
    }
    pendingFinish ??= code
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
    try { process.on(signal, () => { requestFinish(0) }) } catch { /* signal not supported on this platform */ }
  }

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
    onHostContext: (hostCtx) => { installStickRoutes(hostCtx, () => ({ removed, finished }), routes) },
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
  const finish = async (code: number, response?: unknown): Promise<void> => {
    if (finished) return
    finished = true
    watcher.stop()
    // Stop commands and their children, and close the owner link.
    try { removal.cleanup?.() } catch { /* best effort */ }
    // Flush chats before closing the stick's files.
    try {
      const persistence = get('sessionPersistence') as { flush?: () => Promise<void> } | undefined
      await persistence?.flush?.()
      const sessions = get('sessions') as { list?: () => unknown[]; flush?: (session: unknown) => Promise<boolean> } | undefined
      for (const session of sessions?.list?.() ?? []) {
        try { await sessions?.flush?.(session) } catch { /* one session must not stop the rest */ }
      }
    } catch (error) {
      process.stderr.write(`Enpoi stick: could not flush chats: ${error instanceof Error ? error.message : String(error)}\n`)
    }
    // For a signal or terminal exit, dispose the app tree before closing the
    // vault. For the page action, keep the server alive until the response is
    // sent, then exit directly.
    if (response === undefined) {
      try { await shutdown.shutdown(code) } catch { /* best effort */ }
    }
    try { releaseProcessLocksSync() } catch { /* best effort */ }
    try { removeOwnWebState(home) } catch { /* best effort */ }
    // Close every file on the stick, then zero the key.
    try { vault.close() } catch { /* best effort */ }
    try { vault.zeroKey() } catch { /* key is already gone */ }
    try { rmSync(tempFolder, { recursive: true, force: true, maxRetries: 3 }) } catch { /* best effort */ }
    if (response !== undefined) {
      const res = response as {
        writeHead: (status: number, headers: Record<string, string>) => void
        end: (body: string) => void
        once?: (event: string, callback: () => void) => void
      }
      const done = new Promise<void>((resolveDone) => {
        let settled = false
        const finishResponse = (): void => {
          if (settled) return
          settled = true
          resolveDone()
        }
        res.once?.('finish', finishResponse)
        res.once?.('close', finishResponse)
        setTimeout(finishResponse, 1000).unref()
      })
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: true, message: 'The stick can be removed.' }))
      await done
    }
    process.exit(code)
  }
  finishState.impl = code => finish(code)
  routes.finish = (_request, response) => { void finish(0, response) }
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
