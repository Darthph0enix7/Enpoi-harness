/**
 * One-time clipboard/OSC 52 guidance (`~/.dsh-tui/copy-hint.json`).
 *
 * Copy-on-select writes the clipboard through OSC 52 over SSH; whether that
 * reaches the user's machine depends on the OUTER terminal (iTerm2 disables
 * OSC 52 by default, Terminal.app has none). The app cannot know if a silent
 * write worked, so it explains the requirement once — at startup, when the
 * terminal family is detected — instead of only after a failed paste. The
 * flag is per-install so the hint does not nag on every launch.
 * @module copyHintPrefs
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './utils/paths.js'

const FILE = join(DATA_DIR, 'copy-hint.json')

interface CopyHintFile {
  shown?: unknown
}

function readFile(): CopyHintFile {
  try {
    return JSON.parse(readFileSync(FILE, 'utf8')) as CopyHintFile
  } catch {
    return {}
  }
}

/** Whether the one-time OSC 52 / native-selection hint has been shown. */
export function readCopyHintShown(): boolean {
  return readFile().shown === true
}

/** Mark the one-time OSC 52 / native-selection hint as shown (persisted). */
export function markCopyHintShown(): void {
  try {
    writeFileSync(FILE, JSON.stringify({ shown: true }), { mode: 0o600 })
  } catch {
    /* best effort */
  }
}
