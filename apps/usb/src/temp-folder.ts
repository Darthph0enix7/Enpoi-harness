/**
 * One private temporary folder on the PC for this run, deleted at exit. All
 * temporary files of the harness and of programs it starts go there.
 * @module @deepseek-ai/dsh-usb/temp-folder
 */

import { chmodSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { defaultTempBase, ownedByCurrentUser } from './attach-protocol.ts'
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
 * Environment variables that point temporary writes at one folder.
 * @param folder - absolute path of this run's private temporary folder.
 * @returns the variables to set on the process environment.
 */
export function stickTempEnvironment(folder: string): Record<string, string> {
  return { TMPDIR: folder, TEMP: folder, TMP: folder }
}

/** Options for {@link useOwnTempFolder}; tests inject the base and env. */
export interface TempFolderOptions {
  /** Parent folder; defaults to the OS temporary directory. */
  base?: string
  /** Environment object to update; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Start the crash-safe guard shell; defaults to true. */
  guard?: boolean
  /** Key file on the stick; lets the guard end a harness frozen by a missing stick. */
  keyFile?: string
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
  const base = options.base ?? defaultTempBase()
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
    if (pid === undefined) continue
    const path = join(base, name)
    if (!ownedByCurrentUser(path)) continue
    if (!running(Number(pid))) remove(path)
  }
  const own = mkdtempSync(join(base, `enpoi-stick-${String(process.pid)}-`))
  try { chmodSync(own, 0o700) } catch { /* Windows has no POSIX mode */ }
  for (const [name, value] of Object.entries(stickTempEnvironment(own))) env[name] = value
  if (options.onExit !== undefined) options.onExit(() => { remove(own) })
  else process.once('exit', () => { remove(own) })
  if (options.guard !== false) guardTempFolder(own, options.keyFile)
  return own
}
