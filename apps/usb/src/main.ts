/**
 * Start the harness from a USB stick. Everything it stores goes into the
 * stick's data folder; the PC's own harness, its environment settings, and
 * project `.env` files are ignored.
 * @module @deepseek-ai/dsh-usb
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { loadLayeredEnv, loadProfileDirectory, reportSkippedBundles } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import { guardTempFolder } from './temp-guard.ts'
import { changeVaultPassword, PromptCancelledError, unlockVault, VaultKeyError, WrongPasswordError } from './vault/index.ts'

const PROFILE = 'usb'
const BUNDLE = '@deepseek-ai/dsh-usb-app'
const INSTALL_ANCHOR = fileURLToPath(new URL('../package.json', import.meta.url))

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

const TEMP_FOLDER = /^enpoi-stick-(\d+)-/

/** Whether a process id is still in use; a foreign process counts as running. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/**
 * Send all temporary files of this run into one private folder on the PC and
 * delete it when the run ends, also after a crash or a pulled stick. Folders an
 * earlier run left behind go first.
 */
function useOwnTempFolder(): void {
  const base = tmpdir()
  const remove = (path: string): void => {
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 3 })
    } catch (error) {
      process.stderr.write(`Enpoi stick: could not delete ${path}: ${String(error)}\n`)
    }
  }
  for (const name of readdirSync(base)) {
    const pid = TEMP_FOLDER.exec(name)?.[1]
    if (pid !== undefined && !running(Number(pid))) remove(join(base, name))
  }
  const own = mkdtempSync(join(base, `enpoi-stick-${String(process.pid)}-`))
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = own
  process.once('exit', () => { remove(own) })
  guardTempFolder(own)
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      data: { type: 'string' },
      workspace: { type: 'string' },
      port: { type: 'string', default: '0' },
      'no-open': { type: 'boolean', default: false },
      'change-password': { type: 'boolean', default: false },
    },
  })
  if (values.data === undefined) throw new Error('--data <folder> is required; use the start script on the stick')
  const home = resolve(values.data, 'home')
  const workspace = resolve(values.workspace ?? homedir())
  if (!statSync(workspace).isDirectory()) throw new Error(`--workspace is not a folder: ${workspace}`)

  for (const name of Object.keys(process.env)) if (FOREIGN_VARIABLE.test(name)) Reflect.deleteProperty(process.env, name)
  if (values['change-password']) {
    await changeVaultPassword(values.data)
    endNow(0)
    return
  }
  await unlockVault(values.data)
  process.env.DSH_HOME = home
  process.env.DSH_STICK_DATA_DIR = resolve(values.data)
  process.env.DSH_TELEMETRY_DISABLED = '1'
  // Load native parts from the stick instead of copying them into the PC user's folder.
  process.env.NARB_DISABLE_NATIVE_CACHE = '1'
  // The model catalogue otherwise goes into the PC user's own cache folder.
  process.env.DSH_MODELS_DEV_PATH = join(home, 'cache', 'models-dev.json')
  useOwnTempFolder()
  process.chdir(workspace)

  const dir = join(home, 'profiles', PROFILE)
  ensureProfile(dir)
  const profile = loadProfileDirectory('dsh', dir, INSTALL_ANCHOR)
  reportSkippedBundles('dsh', profile)
  if (profile.skippedBundles.length > 0) throw new Error('the stick is incomplete; copy it again')
  await runProfile({
    // The home itself is the project layer, so a `.env` lying on the PC is never read.
    environment: loadLayeredEnv('dsh', home),
    profile: PROFILE,
    resolvedProfile: { profile, installAnchor: INSTALL_ANCHOR },
    patchFiles: [],
    args: ['--foreground', '--host', '127.0.0.1', '--port', values.port, ...values['no-open'] ? ['--no-open'] : []],
  })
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
