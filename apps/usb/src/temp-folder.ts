/**
 * One private temporary folder on the PC for this run, deleted at exit. All
 * temporary files of the harness and of programs it starts go there, and on
 * Windows the local/roaming app-data roots are redirected there too so a
 * program that writes a cache (PowerShell's startup-profile cache, for one)
 * cannot leave it in the PC user's folders.
 * @module @deepseek-ai/dsh-usb/temp-folder
 */

import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guardTempFolder } from './temp-guard.ts'

/** Folder name prefix; the number is the harness process id that owns it. */
export const TEMP_FOLDER = /^enpoi-stick-(\d+)-/

/** Whether a process id is still in use; a foreign process counts as running. */
export function running(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/**
 * Environment variables that point temporary and app-data writes at one folder.
 * @param folder - absolute path of this run's private temporary folder.
 * @param platform - target platform; Windows also redirects LOCALAPPDATA and APPDATA.
 * @returns the variables to set on the process environment.
 */
export function stickTempEnvironment(folder: string, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const env: Record<string, string> = { TMPDIR: folder, TEMP: folder, TMP: folder }
  if (platform === 'win32') {
    env.LOCALAPPDATA = join(folder, 'local-app-data')
    env.APPDATA = join(folder, 'app-data')
  }
  return env
}

/** Options for {@link useOwnTempFolder}; tests inject the base, platform, and env. */
export interface TempFolderOptions {
  /** Parent folder; defaults to the OS temporary directory. */
  base?: string
  /** Platform whose environment variables are set; defaults to the running platform. */
  platform?: NodeJS.Platform
  /** Environment object to update; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Start the crash-safe guard shell; defaults to true. */
  guard?: boolean
  /** Register the cleanup callback instead of `process.once('exit')`; tests use this. */
  onExit?: (remove: () => void) => void
}

/**
 * Send all temporary files of this run into one private folder on the PC and
 * delete it when the run ends, also after a crash or a pulled stick. Folders an
 * earlier run left behind go first.
 * @param options - test seams; production uses the defaults.
 * @returns the absolute path of this run's temporary folder.
 */
export function useOwnTempFolder(options: TempFolderOptions = {}): string {
  const base = options.base ?? tmpdir()
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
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
  for (const [name, value] of Object.entries(stickTempEnvironment(own, platform))) {
    if (name === 'LOCALAPPDATA' || name === 'APPDATA') mkdirSync(value, { recursive: true })
    env[name] = value
  }
  if (options.onExit !== undefined) options.onExit(() => { remove(own) })
  else process.once('exit', () => { remove(own) })
  if (options.guard !== false) guardTempFolder(own)
  return own
}
