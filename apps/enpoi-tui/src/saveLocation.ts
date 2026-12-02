/**
 * One user-confirmed save location for every client-side write.
 *
 * Nothing the TUI writes to THIS device (session exports, Files downloads,
 * debug reports, future artifacts) may pick a silent default path. Writers
 * hand the content to {@link requestSave}; the shared SaveLocationDialog asks
 * where it goes and only the dialog writes.
 *
 * This module owns the state store plus the pure path/OS helpers: expansion
 * (`~`, `$VAR`, `%VAR%`), per-OS Downloads/Desktop/Documents detection,
 * suggestion de-duplication, and the durable last-path/MRU file
 * (`~/.dsh-tui/save-location.json`).
 *
 * @module saveLocation
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { useSyncExternalStore } from 'react'
import { DATA_DIR } from './utils/paths.js'

/** Text or bytes a save request wants on disk. */
export type SaveContent = string | Uint8Array

/** One pending save. The dialog writes and then calls `onSaved`. */
export interface SaveRequest {
  /** Dialog instance identity (assigned by {@link requestSave}). */
  readonly id?: number
  /** Short kind label (`export`, `download`, `debug report`, …). */
  readonly kind: string
  /** Name offered when no previous save path exists. */
  readonly suggestedName: string
  readonly content: SaveContent
  /** Session workspace, offered only when the Host is on this machine. */
  readonly workspacePath?: string
  onSaved?(path: string): void
  onCancel?(): void
}

/** Durable save-location memory shared by every save kind. */
export interface SaveLocationState {
  readonly lastPath?: string
  /** Kind of the last save, so another kind reuses its folder but not its name. */
  readonly lastKind?: string
  readonly recentDirs: readonly string[]
}

/** Filesystem/platform hooks, injectable for unit tests. */
export interface SavePathOptions {
  readonly home: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly platform: NodeJS.Platform | 'linux' | 'darwin' | 'win32'
  readonly readText?: (path: string) => string | undefined
  readonly exists?: (path: string) => boolean
}

const MAX_RECENT_DIRS = 8

/** Default options from the running process. */
export function processSavePathOptions(): SavePathOptions {
  return {
    home: homedir() || process.env['USERPROFILE'] || process.env['HOME'] || '',
    env: process.env,
    platform: process.platform,
    readText: path => {
      try { return readFileSync(path, 'utf8') } catch { return undefined }
    },
    exists: existsSync,
  }
}

function isWindows(options: SavePathOptions): boolean {
  return options.platform === 'win32'
}

function platformPath(options: SavePathOptions) {
  return isWindows(options) ? win32 : posix
}

/** Expand `$VAR`, `${VAR}` and (on Windows) `%VAR%` against the env. */
function expandVariables(text: string, options: SavePathOptions): string {
  const env = options.env
  let out = text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/gu, (_match, braced: string | undefined, bare: string | undefined) => {
    const key = braced ?? bare ?? ''
    return env[key] ?? env[key.toUpperCase()] ?? env[key.toLowerCase()] ?? ''
  })
  if (isWindows(options)) {
    out = out.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/gu, (_match, key: string) => env[key] ?? env[key.toUpperCase()] ?? '')
  }
  return out
}

/**
 * Expand one user-typed path to an absolute path.
 *
 * `~`/`~/`/`~\` use the home directory; environment variables are expanded;
 * relative input resolves against HOME, never the process cwd. Windows input
 * accepts drive letters, UNC paths and either separator; POSIX input accepts
 * backslashes as separators too.
 */
export function expandUserPath(input: string, options: SavePathOptions = processSavePathOptions()): string {
  const path = platformPath(options)
  let text = expandVariables(input.trim(), options)
  if (text === '') return options.home
  if (text === '~') text = options.home
  else if (text.startsWith('~/') || text.startsWith('~\\')) text = path.join(options.home, text.slice(2))
  if (isWindows(options)) {
    text = text.replaceAll('/', '\\')
    if (path.isAbsolute(text)) return path.normalize(text)
    return path.resolve(options.home, text)
  }
  text = text.replaceAll('\\', '/')
  if (text.startsWith('/')) return path.normalize(text)
  return path.resolve(options.home, text)
}

/** Join a directory and a filename with the platform's separator. */
export function joinSavePath(dir: string, name: string, options: SavePathOptions = processSavePathOptions()): string {
  return platformPath(options).join(dir, name)
}

/** Directory part of one save path. */
export function saveDirname(file: string, options: SavePathOptions = processSavePathOptions()): string {
  return platformPath(options).dirname(file)
}

/** Filename part of one save path. */
export function saveBasename(file: string, options: SavePathOptions = processSavePathOptions()): string {
  return platformPath(options).basename(file)
}

function expandShellValue(value: string, options: SavePathOptions): string {
  return expandUserPath(value.replace(/\$\{HOME\}|\$HOME/gu, options.home), options)
}

/** Parse `~/.config/user-dirs.dirs` into XDG folder values. */
function xdgUserDirs(options: SavePathOptions): Readonly<Record<string, string>> {
  const file = joinSavePath(options.env['XDG_CONFIG_HOME'] ?? joinSavePath(options.home, '.config', options), 'user-dirs.dirs', options)
  const text = options.readText?.(file)
  if (text === undefined) return {}
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const match = /^\s*(XDG_[A-Z]+_DIR)\s*=\s*"([^"]*)"/u.exec(line)
    if (match?.[1] !== undefined && match[2] !== undefined) out[match[1]] = expandShellValue(match[2], options)
  }
  return out
}

/** The detected Downloads directory for this OS (undefined when Linux has none). */
export function detectDownloads(options: SavePathOptions = processSavePathOptions()): string | undefined {
  if (options.platform === 'linux') {
    const dirs = xdgUserDirs(options)
    if (dirs['XDG_DOWNLOAD_DIR'] !== undefined) return dirs['XDG_DOWNLOAD_DIR']
    const fallback = joinSavePath(options.home, 'Downloads', options)
    return options.exists?.(fallback) === true ? fallback : undefined
  }
  const base = options.platform === 'win32'
    ? (options.env['USERPROFILE'] ?? options.home)
    : options.home
  return joinSavePath(base, 'Downloads', options)
}

/** The Desktop directory for this OS. */
export function detectDesktop(options: SavePathOptions = processSavePathOptions()): string {
  if (options.platform === 'linux') {
    const dirs = xdgUserDirs(options)
    if (dirs['XDG_DESKTOP_DIR'] !== undefined) return dirs['XDG_DESKTOP_DIR']
  }
  return joinSavePath(options.platform === 'win32' ? (options.env['USERPROFILE'] ?? options.home) : options.home, 'Desktop', options)
}

/** The Documents directory for this OS. */
export function detectDocuments(options: SavePathOptions = processSavePathOptions()): string {
  if (options.platform === 'linux') {
    const dirs = xdgUserDirs(options)
    if (dirs['XDG_DOCUMENTS_DIR'] !== undefined) return dirs['XDG_DOCUMENTS_DIR']
  }
  return joinSavePath(options.platform === 'win32' ? (options.env['USERPROFILE'] ?? options.home) : options.home, 'Documents', options)
}

function sameFolder(left: string, right: string, options: SavePathOptions): boolean {
  const path = platformPath(options)
  const a = path.normalize(left)
  const b = path.normalize(right)
  return isWindows(options) ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** Suggestions in order: last used, recents, workspace (local Host only), OS folders. */
export function buildSaveSuggestions(
  options: SavePathOptions,
  state: SaveLocationState,
  workspacePath?: string,
  hostLocal = false,
): readonly string[] {
  const out: string[] = []
  const push = (value: string | undefined): void => {
    if (value === undefined || value.trim() === '') return
    if (out.some(existing => sameFolder(existing, value, options))) return
    out.push(value)
  }
  if (state.lastPath !== undefined) push(saveDirname(state.lastPath, options))
  for (const dir of state.recentDirs) push(dir)
  if (hostLocal) push(workspacePath)
  push(detectDownloads(options))
  push(detectDesktop(options))
  push(detectDocuments(options))
  push(options.home)
  return out
}

/** Directory entries matching a typed directory path (dirs only). */
export function autocompleteDirectories(input: string, options: SavePathOptions = processSavePathOptions()): readonly string[] {
  if (input.trim() === '') return []
  const path = platformPath(options)
  const expanded = expandUserPath(input, options)
  const trailing = /[\\/]$/u.test(input)
  const base = trailing ? expanded : path.dirname(expanded)
  const fragment = trailing ? '' : path.basename(expanded)
  try {
    if (!statSync(base).isDirectory()) return []
  } catch {
    return []
  }
  try {
    const entries = readdirSync(base, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
    const needle = isWindows(options) ? fragment.toLowerCase() : fragment
    return entries
      .filter(name => (isWindows(options) ? name.toLowerCase() : name).startsWith(needle))
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 30)
      .map(name => path.join(base, name))
  } catch {
    return []
  }
}

/** Normalize a target path for display and persistence. */
export function displaySavePath(dir: string, name: string, options: SavePathOptions = processSavePathOptions()): string {
  return joinSavePath(expandUserPath(dir, options), name, options)
}

/** Starting folder/name for a dialog: reuse the last kind's exact path, or
 *  another kind's folder with this request's suggested name. */
export function initialSaveLocation(
  state: SaveLocationState,
  suggestedName: string,
  kind: string,
  options: SavePathOptions = processSavePathOptions(),
): { readonly dir?: string; readonly name: string } {
  if (state.lastPath === undefined) return { name: suggestedName }
  const sameKind = state.lastKind === undefined || state.lastKind === kind
  return {
    dir: saveDirname(state.lastPath, options),
    name: sameKind ? saveBasename(state.lastPath, options) : suggestedName,
  }
}

/** Whether a directory can receive a file (exists or the nearest parent is writable). */
export function validateSaveTarget(
  dir: string,
  name: string,
  options: SavePathOptions = processSavePathOptions(),
): { readonly ok: true; readonly target: string; readonly missingDir: boolean } | { readonly ok: false; readonly error: string } {
  const targetDir = expandUserPath(dir, options)
  if (name.trim() === '') return { ok: false, error: 'filename is empty' }
  if (name === '.' || name === '..' || /[\\/]/u.test(name)) return { ok: false, error: 'filename cannot contain a path separator' }
  if (isWindows(options) && /[<>:"|?*]/u.test(name)) return { ok: false, error: 'filename contains a Windows-invalid character' }
  let missingDir = false
  try {
    const stat = statSync(targetDir)
    if (!stat.isDirectory()) return { ok: false, error: 'target is a file, not a folder' }
  } catch {
    missingDir = true
  }
  if (!missingDir) {
    try {
      accessSync(targetDir, constants.W_OK)
    } catch {
      return { ok: false, error: 'folder is not writable' }
    }
  } else {
    // Find the nearest existing ancestor and require it writable; the dialog
    // offers to create the missing chain before writing.
    let probe = targetDir
    const path = platformPath(options)
    for (;;) {
      const parent = path.dirname(probe)
      if (parent === probe) break
      probe = parent
      try {
        if (statSync(probe).isDirectory()) {
          accessSync(probe, constants.W_OK)
          break
        }
      } catch { /* keep walking up */ }
    }
  }
  return { ok: true, target: joinSavePath(targetDir, name, options), missingDir }
}

// ── persisted memory ─────────────────────────────────────────────────────

const SAVE_LOCATION_FILE = 'save-location.json'

/** Read the shared last path + recent folders. Corrupt data reads as empty. */
export function readSaveLocation(dir: string = DATA_DIR): SaveLocationState {
  try {
    const parsed = JSON.parse(readFileSync(joinSavePath(dir, SAVE_LOCATION_FILE), 'utf8')) as Record<string, unknown>
    const lastPath = typeof parsed['lastPath'] === 'string' && parsed['lastPath'].trim() !== '' ? parsed['lastPath'] : undefined
    const lastKind = typeof parsed['lastKind'] === 'string' && parsed['lastKind'].trim() !== '' ? parsed['lastKind'] : undefined
    const recentDirs = Array.isArray(parsed['recentDirs'])
      ? parsed['recentDirs'].filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '').slice(0, MAX_RECENT_DIRS)
      : []
    return { ...(lastPath === undefined ? {} : { lastPath }), ...(lastKind === undefined ? {} : { lastKind }), recentDirs }
  } catch {
    return { recentDirs: [] }
  }
}

/** Record one confirmed full path and move its folder to the MRU head. */
export function recordSaveLocation(path: string, options: SavePathOptions = processSavePathOptions(), dir: string = DATA_DIR, kind?: string): SaveLocationState {
  const previous = readSaveLocation(dir)
  const folder = saveDirname(path, options)
  const recentDirs = [folder, ...previous.recentDirs.filter(entry => !sameFolder(entry, folder, options))].slice(0, MAX_RECENT_DIRS)
  const next: SaveLocationState = { lastPath: path, ...(kind === undefined ? {} : { lastKind: kind }), recentDirs }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const target = joinSavePath(dir, SAVE_LOCATION_FILE)
    const temporary = `${target}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, target)
  } catch {
    // Memory is still updated; a read-only prefs dir must not break saving.
  }
  return next
}

// ── request store ────────────────────────────────────────────────────────

let current: SaveRequest | undefined
let saveSequence = 0
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

/** Open the shared save dialog for one write. */
export function requestSave(request: SaveRequest): void {
  current = { ...request, id: ++saveSequence }
  emit()
}

/** Close the dialog; `saved` distinguishes a write from a cancel. */
export function finishSave(saved: boolean, path?: string): void {
  const request = current
  current = undefined
  emit()
  if (request === undefined) return
  if (saved && path !== undefined) request.onSaved?.(path)
  else request.onCancel?.()
}

/** Cancel the active request without writing. */
export function cancelSave(): void {
  finishSave(false)
}

/** React subscription for the active save request. */
export function useSaveRequest(): SaveRequest | undefined {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    () => current,
    () => undefined,
  )
}

/** Test seam: drop the active request and listeners. */
export function resetSaveStore(): void {
  current = undefined
  listeners.clear()
}
