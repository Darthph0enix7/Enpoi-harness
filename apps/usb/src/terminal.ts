/**
 * Terminal UI launch for the stick. The TUI is a separate client process that
 * attaches to the running host over HTTP. It receives the host's authenticated
 * URL through `ENPOI_HOST_URL`; the vault password and data key never appear in
 * its arguments, environment, files or logs. Its home and app-data roots point
 * into the stick's temporary folder, so preferences and caches are removed at
 * exit instead of staying in the PC user's folders.
 * @module @deepseek-ai/dsh-usb/terminal
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Spawn seam used by tests. */
export type TerminalSpawn = (
  command: string,
  args: readonly string[],
  options: { stdio: 'inherit'; env: NodeJS.ProcessEnv },
) => ChildProcess

/** Options for {@link runTerminal}. */
export interface TerminalOptions {
  /** Stick app root: the folder holding `lib/main.js` and `tui/`. */
  appRoot: string
  /** Host home (the encrypted folder) where `state/web-url.json` is written. */
  home: string
  /** Stick temporary folder for the TUI's own home and app-data roots. */
  tempFolder: string
  /** Workspace the host was started in. */
  workspace: string
  /** Extra arguments passed to the TUI after `--`. */
  args?: readonly string[]
  /** Environment to start from; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Spawn seam for tests. */
  spawn?: TerminalSpawn
  /** Poll interval for the host URL; defaults to 100 ms. */
  pollMs?: number
  /** Maximum wait for the host URL; defaults to 120 s. */
  timeoutMs?: number
}

/**
 * Locate the TUI launcher in a stick layout or a source checkout.
 * @param appRoot - folder holding the stick's `lib/main.js`.
 * @returns the launcher path, or undefined when the TUI is absent.
 */
export function resolveTuiBin(appRoot: string): string | undefined {
  const candidates = [
    join(appRoot, 'tui', 'bin', 'dsh-tui.js'),
    join(appRoot, '..', 'enpoi-tui', 'bin', 'dsh-tui.js'),
  ]
  return candidates.find(path => existsSync(path))
}

/**
 * Read the host's authenticated URL from the attach record. The caller runs
 * inside the vault layer, so this reads the encrypted file transparently.
 * @param home - host home folder.
 * @returns the URL with its launch token, or undefined when not written yet.
 */
export function readHostUrl(home: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(home, 'state', 'web-url.json'), 'utf8')) as { url?: unknown }
    return typeof parsed.url === 'string' && parsed.url !== '' ? parsed.url : undefined
  } catch {
    return undefined
  }
}

/**
 * Environment for the TUI child: the host URL is its only access, and every
 * writable home/app-data root points into the stick's temporary folder.
 * @param options - base environment, host URL, temporary folder, and workspace.
 * @returns the child environment.
 */
export function tuiEnvironment(options: {
  base: NodeJS.ProcessEnv
  hostUrl: string
  tempFolder: string
  workspace: string
}): NodeJS.ProcessEnv {
  const home = join(options.tempFolder, 'tui-home')
  const env: NodeJS.ProcessEnv = {
    ...options.base,
    ENPOI_HOST_URL: options.hostUrl,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    DSH_HOME: join(home, '.dsh'),
    DSH_TUI_WORKSPACE_TARGET: options.workspace,
  }
  // The TUI attaches through ENPOI_HOST_URL; it must not see the stick's data
  // folder path, its PC identity, or any harness variable that could steer it
  // elsewhere.
  delete env.DSH_STICK_DATA_DIR
  delete env.DSH_STICK_PC_IDENTITY
  delete env.DSH_USB_TEST_HARNESS
  delete env.DSH_STICK_TEST_MACHINE_ID
  return env
}

/**
 * Create the TUI's writable roots inside the stick's temporary folder and mark
 * the first-run guide as done there. The stick profile has no setup wizard, so
 * the guide must not appear even when the host marker read is slow.
 * @param env - environment returned by {@link tuiEnvironment}.
 */
export function prepareTuiHome(env: NodeJS.ProcessEnv): void {
  for (const dir of [
    env.HOME, env.APPDATA, env.LOCALAPPDATA, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.DSH_HOME,
  ]) {
    if (dir !== undefined) mkdirSync(dir, { recursive: true })
  }
  if (env.HOME !== undefined) {
    const dataDir = join(env.HOME, '.dsh-tui')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(dataDir, 'onboarding.json'), `${JSON.stringify({ completed: true, version: 1 })}\n`)
  }
}

/**
 * Wait until the host has written its attach record.
 * @param home - host home folder.
 * @param options - poll interval, timeout, and optional abort signal.
 * @returns the authenticated host URL.
 */
export async function waitForHostUrl(
  home: string,
  options: { pollMs?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const pollMs = options.pollMs ?? 100
  const timeoutMs = options.timeoutMs ?? 120_000
  const started = Date.now()
  for (;;) {
    const url = readHostUrl(home)
    if (url !== undefined) return url
    if (options.signal?.aborted === true) throw new Error('terminal UI cancelled before the host was ready')
    if (Date.now() - started > timeoutMs) throw new Error('the host did not become ready for the terminal UI')
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }
}

/**
 * Start the TUI against the running host and wait for it to exit.
 * @param options - paths, arguments, and test seams.
 * @returns the TUI's exit code.
 */
export async function runTerminal(options: TerminalOptions): Promise<number> {
  const bin = resolveTuiBin(options.appRoot)
  if (bin === undefined) throw new Error('the terminal UI is missing from this stick; copy it again')
  const waitOptions: { pollMs?: number; timeoutMs?: number } = {}
  if (options.pollMs !== undefined) waitOptions.pollMs = options.pollMs
  if (options.timeoutMs !== undefined) waitOptions.timeoutMs = options.timeoutMs
  const hostUrl = await waitForHostUrl(options.home, waitOptions)
  const env = tuiEnvironment({
    base: options.env ?? process.env,
    hostUrl,
    tempFolder: options.tempFolder,
    workspace: options.workspace,
  })
  prepareTuiHome(env)
  const spawnFn = options.spawn ?? spawn
  const child = spawnFn(process.execPath, [bin, ...(options.args ?? [])], { stdio: 'inherit', env })
  const killOnExit = (): void => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
  process.once('exit', killOnExit)
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code) => { resolve(code ?? 1) })
    })
  } finally {
    process.removeListener('exit', killOnExit)
  }
}
