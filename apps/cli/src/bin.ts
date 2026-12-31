#!/usr/bin/env node
/**
 * Command-line entry for dsh.
 * @module @deepseek-ai/dsh/bin
 */

/* v8 ignore file -- built-bin acceptance exercises this self-executing dispatch. */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDshRuntimeVersion, loadLayeredEnv, StartupError } from '@deepseek-ai/dsh-app-boot'
import { resolveCliHome } from './version-identity.ts'
import { parseDshArgs, printLauncherHelp } from './args.ts'
import { reportStartupFailure } from './startup-diagnostics.ts'
import { resolveDshVersionLine } from './version-identity.ts'
import type { RunProfileOptions } from './profile-boot.ts'

/** Installation-owned dependencies supplied by a packaged CLI launcher. */
export type RunCliOptions = Pick<RunProfileOptions, 'packageManager'> & {
  /** Permit plugin commands for Desktop's existing profile; reserved for its installed carrier. */
  manageDesktopProfile?: boolean
}

/**
 * Run the standalone `scripts/doctor.mjs` diagnostic with this process's Node
 * binary and exit with its status.
 * @param args - raw `dsh doctor` arguments, forwarded verbatim (for example `--json`).
 * @returns never resolves; the process exits with the doctor's status.
 */
async function runDoctor(args: readonly string[]): Promise<never> {
  const script = fileURLToPath(new URL('../../../scripts/doctor.mjs', import.meta.url))
  const child = spawn(process.execPath, [script, ...args], { stdio: 'inherit' })
  const code = await new Promise<number | null>((resolveExit, rejectExit) => {
    child.once('error', rejectExit)
    child.once('close', (exitCode) => {
      resolveExit(exitCode)
    })
  })
  process.exit(code ?? 1)
}

/** Windows lifecycle commands routed to the Node lifecycle engine. */
export const WIN32_LIFECYCLE_COMMANDS: ReadonlySet<string> = new Set(['update', 'repair', 'uninstall', 'clean'])

/** Whether `command` must be delegated to `scripts/lifecycle/cli.mjs` on this platform. */
export function shouldDelegateLifecycle(command: string | undefined, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && command !== undefined && WIN32_LIFECYCLE_COMMANDS.has(command)
}

/** Canonicalize a path for containment comparison (case-insensitive on win32). */
function comparablePath(value: string, platform: NodeJS.Platform = process.platform): string {
  const canonical = value.replaceAll('\\', '/').replace(/\/+$/, '')
  return platform === 'win32' ? canonical.toLowerCase() : canonical
}

/**
 * Whether one directory contains `file` (case-insensitive on win32, separator
 * agnostic so a `C:\...` vs `C:/...` spelling still matches).
 */
function isWithinHarness(file: string, harnessRoot: string, platform: NodeJS.Platform = process.platform): boolean {
  const root = comparablePath(harnessRoot, platform)
  const candidate = comparablePath(file, platform)
  return candidate === root || candidate.startsWith(`${root}/`)
}

/** Run `scripts/lifecycle/cli.mjs <command> ...args` and exit with its status. */
async function runLifecycle(command: string, args: readonly string[]): Promise<never> {
  const script = fileURLToPath(new URL('../../../scripts/lifecycle/cli.mjs', import.meta.url))
  const child = spawn(process.execPath, [script, command, ...args], { stdio: 'inherit' })
  const code = await new Promise<number | null>((resolveExit, rejectExit) => {
    child.once('error', rejectExit)
    child.once('close', (exitCode) => { resolveExit(exitCode) })
  })
  process.exit(code ?? 1)
}

/**
 * Refuse to let a source/scratch build silently adopt this machine's managed
 * `$HOME/.dsh` when `DSH_HOME` was not exported.
 *
 * A worktree build booted without `DSH_HOME` (a lane probe, a fold/fast-path
 * harness, a test that forgot the variable) resolves the default home, which on
 * a workstation is the *live* home: it then writes settings, sessions and
 * diagnostics the operator never asked for. The managed release runs from
 * `$HOME/.dsh/harness/...`, so that location stays allowed; anything else must
 * name its own scratch home. The live home is detected through
 * `harness/active.json` (the authoritative pointer) OR the legacy
 * `harness/current` link. `DSH_ALLOW_LIVE_HOME=1` is the explicit override.
 * @param moduleUrl - running CLI module URL (tests may point it elsewhere).
 * @throws StartupError when a non-installed build would use the live home.
 */
export function assertSafeHome(moduleUrl: string | URL = import.meta.url): void {
  if ((process.env.DSH_HOME ?? '').trim() !== '') return
  if (process.env.DSH_ALLOW_LIVE_HOME === '1') return
  const home = join(homedir(), '.dsh')
  const harnessRoot = join(home, 'harness')
  const hasPointer = existsSync(join(harnessRoot, 'active.json')) || existsSync(join(harnessRoot, 'current'))
  // Only an *existing* managed install is the live home; a fresh dev tree is fine.
  if (!hasPointer || !existsSync(join(home, 'profiles', 'web'))) return
  let moduleFile: string
  try {
    // `realpathSync.native` resolves Windows 8.3 short paths and junctions.
    moduleFile = process.platform === 'win32' ? realpathSync.native(fileURLToPath(moduleUrl)) : realpathSync(fileURLToPath(moduleUrl))
  } catch {
    moduleFile = fileURLToPath(moduleUrl)
  }
  let canonicalRoot = harnessRoot
  try {
    canonicalRoot = process.platform === 'win32' ? realpathSync.native(harnessRoot) : realpathSync(harnessRoot)
  } catch { /* a missing harness root compares by spelling */ }
  if (isWithinHarness(moduleFile, canonicalRoot) || isWithinHarness(moduleFile, harnessRoot)) return
  throw new StartupError(
    'DSH_HOME is not set and this is not the installed harness, so it would use the live home '
    + `(${home}). Export DSH_HOME=/tmp/<scratch-home> for a probe or test build, `
    + 'or set DSH_ALLOW_LIVE_HOME=1 if you really mean to run this checkout against the live home.',
    [],
  )
}

/**
 * Run the public dsh command-line interface.
 * @param options - Package runtime and Desktop profile access supplied by the installation.
 * @returns a promise that settles when the selected command mode finishes.
 */
export async function runCli(options: RunCliOptions = {}): Promise<void> {
  assertSafeHome()
  const [command, ...commandArgs] = process.argv.slice(2)
  if (command === 'doctor') await runDoctor(commandArgs)
  // Windows has no bash `dsh` shim: route the lifecycle verbs to the
  // cross-platform Node engine directly. POSIX keeps update.sh (the shim owns
  // that delegation) so existing Unix installs/tests behave identically.
  if (shouldDelegateLifecycle(command)) await runLifecycle(command as string, commandArgs)
  // A bare `dsh` opens the TUI on an interactive terminal; a pipe or
  // non-interactive context gets the command overview instead of hanging.
  if (command === undefined && !process.stdout.isTTY) {
    printLauncherHelp(process.stdout)
    return
  }
  const version = getDshRuntimeVersion()
  // Fork: the Host publishes this fingerprint on every client reconnect. The
  // page compares it with the one it booted from and offers a gentle reload
  // only when the installed launcher tree actually changed.
  if ((process.env.DSH_BUILD_FINGERPRINT ?? '') === '') {
    let moduleFile = fileURLToPath(import.meta.url)
    try { moduleFile = realpathSync(moduleFile) } catch { /* keep the lexical path */ }
    process.env.DSH_BUILD_FINGERPRINT = createHash('sha256').update(moduleFile).update('\0').update(version).digest('hex').slice(0, 16)
  }
  const { manageDesktopProfile, ...profileOptions } = options
  // The launcher flag prints the installed release identity; the package
  // version alone cannot distinguish rolling installs from a source checkout.
  const invocation = parseDshArgs(process.argv.slice(2), resolveDshVersionLine({ packageVersion: version }), manageDesktopProfile)

  switch (invocation.mode) {
    case 'profile': {
      // `dsh` and `dsh tui` open the vendored ENPOI Harness TUI, the only
      // terminal surface in this release.
      if (invocation.profile === 'tui' && invocation.patches.length === 0 && invocation.fromDefaultProfile === undefined) {
        const { runEnpoiTui } = await import('./enpoi-tui.ts')
        const informational = invocation.args.some(arg => ['-h', '--help', '-v', '--version'].includes(arg))
        if (!informational && process.stdout.isTTY === true) {
          const { ensureHostForTui } = await import('./attach.ts')
          await ensureHostForTui()
        }
        process.exit(await runEnpoiTui(invocation.args))
      }
      // Fork: `dsh web` attaches to an already-serving instance before any
      // profile mounts. A non-interactive invocation, `--foreground`, an
      // explicit `--port 0`, help, or a custom `--patch` layer keeps the
      // historical boot path.
      if (invocation.profile === 'web' && invocation.patches.length === 0) {
        const { runAttach } = await import('./attach.ts')
        const outcome = await runAttach(invocation.args)
        if (outcome === 'attached') process.exit(0)
        if (outcome === 'occupied') process.exit(1)
      }
      const { runProfile } = await import('./profile-boot.ts')
      try {
        await runProfile({
          environment: loadLayeredEnv('dsh'),
          profile: invocation.profile,
          fromDefaultProfile: invocation.fromDefaultProfile,
          patchFiles: invocation.patches,
          args: invocation.args,
          ...profileOptions,
        })
      } catch (error) {
        if (!(error instanceof StartupError)) throw error
        await reportStartupFailure(error, { home: resolveCliHome(), version, profile: invocation.profile })
        process.exit(1)
      }
      break
    }
    case 'plugin': {
      const { runPlugin } = await import('./plugin.ts')
      process.exit(await runPlugin(invocation.profile, invocation.args, options.packageManager))
      break
    }
    case 'restart': {
      const { runRestart } = await import('./restart-after-turn.ts')
      process.exit(runRestart(invocation.args))
      break
    }
    case 'service': {
      const { runService } = await import('./service.ts')
      process.exit(await runService(invocation.args))
      break
    }
    case 'context': {
      const { runContext } = await import('./context-models.ts')
      process.exit(await runContext(invocation.args))
      break
    }
    case 'worker': {
      const { runWorker } = await import('./worker.ts')
      process.exit(await runWorker(invocation.args))
      break
    }
    case 'tailscale': {
      const { runTailscale } = await import('./tailscale.ts')
      process.exit(await runTailscale(invocation.args))
      break
    }
    case 'remote': {
      const { runRemote } = await import('./remote.ts')
      process.exit(await runRemote(invocation.args))
      break
    }
    case 'connections': {
      const { runConnections } = await import('./connections.ts')
      process.exit(await runConnections(invocation.args))
      break
    }
    case 'stick': {
      const { runStick } = await import('./stick.ts')
      process.exit(await runStick(invocation.args))
      break
    }
    case 'dump-config': {
      const { runDumpConfig } = await import('./dump-config.ts')
      runDumpConfig(
        invocation.profile,
        invocation.defaultOnly,
        invocation.patches,
        invocation.fromDefaultProfile,
      )
      break
    }
    case 'dump-config-schema': {
      const { runDumpConfigSchema } = await import('./dump-config-schema.ts')
      await runDumpConfigSchema(invocation.profile, invocation.patches, invocation.fromDefaultProfile)
      break
    }
    default:
      invocation satisfies never
      throw new Error(`dsh: unhandled invocation mode ${JSON.stringify(invocation)}`)
  }
}

/**
 * The supported Node.js range, mirroring the workspace `engines.node`
 * (`^24.22.3 || >=26.13.1`). A runtime outside it is unsupported even when it
 * is newer (Node 25 is not LTS and not covered by CI).
 */
const SUPPORTED_NODE = '^24.22.3 || >=26.13.1'

/** Whether `process.versions.node` matches the supported engine range. */
function nodeSupported(version: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map(Number)
  if (major === 24) return minor > 22 || (minor === 22 && patch >= 3)
  if (major === 26) return minor > 13 || (minor === 13 && patch >= 1)
  return major > 26
}

/** Exit loudly when the running Node.js is outside the supported range. */
function assertSupportedNode(): void {
  if (nodeSupported(process.versions.node)) return
  process.stderr.write(
    `dsh: Node.js ${process.versions.node} is unsupported: dsh requires ${SUPPORTED_NODE}\n`,
  )
  process.exit(1)
}

assertSupportedNode()

if (import.meta.main) {
  await runCli()
}
