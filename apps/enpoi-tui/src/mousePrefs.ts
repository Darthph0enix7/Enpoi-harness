/**
 * Persisted mouse-capture preference (`~/.dsh-tui/mouse.json`).
 *
 * The app captures SGR mouse reports in fullscreen (wheel scroll, clicks,
 * hover). That disables the terminal's native drag-select unless the terminal
 * uses Option/⌥ (Fn in Terminal.app)+drag, which is why the first launch shows a one-time hint and the
 * help menu documents it. Capture is ON by default everywhere, including SSH;
 * `/mouse off` releases it and persists the choice.
 * @module mousePrefs
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './utils/paths.js'

const FILE = join(DATA_DIR, 'mouse.json')

/** Whether capture defaults on for this environment (always on, SSH included). */
export function defaultMouseEnabled(_environment: NodeJS.ProcessEnv = process.env): boolean {
  return true
}

/** Read the persisted preference, falling back to the environment default. */
export function readMousePref(environment: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const parsed = JSON.parse(readFileSync(FILE, 'utf8')) as { enabled?: unknown }
    if (typeof parsed.enabled === 'boolean') return parsed.enabled
  } catch {
    /* absent or unreadable: use the default */
  }
  return defaultMouseEnabled(environment)
}

interface MousePrefFile {
  enabled?: unknown
  /** Whether the one-time "Option/⌥ (Fn in Terminal.app)+drag" hint has been shown. */
  hintShown?: unknown
}

function readFile(): MousePrefFile {
  try {
    return JSON.parse(readFileSync(FILE, 'utf8')) as MousePrefFile
  } catch {
    return {}
  }
}

function writeFile(value: MousePrefFile): void {
  try {
    writeFileSync(FILE, JSON.stringify(value), { mode: 0o600 })
  } catch {
    /* best effort */
  }
}

const preferenceListeners = new Set<() => void>()

/** Subscribe to preference writes (the alt-screen wrapper re-asserts 1007). */
export function subscribeMousePref(listener: () => void): () => void {
  preferenceListeners.add(listener)
  return () => { preferenceListeners.delete(listener) }
}

/** Persist the preference (best effort; a read-only home keeps memory state). */
export function writeMousePref(enabled: boolean): void {
  writeFile({ ...readFile(), enabled })
  for (const listener of [...preferenceListeners]) {
    try { listener() } catch { /* one listener must not break the others */ }
  }
}

/** Whether the one-time Option/⌥ (Fn in Terminal.app)+drag hint has already been shown. */
export function readMouseHintShown(): boolean {
  return readFile().hintShown === true
}

/** Mark the one-time Option/⌥ (Fn in Terminal.app)+drag hint as shown (persisted). */
export function markMouseHintShown(): void {
  writeFile({ ...readFile(), hintShown: true })
}
