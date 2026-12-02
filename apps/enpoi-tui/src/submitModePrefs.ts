/**
 * Persisted composer placement preference (`~/.dsh-tui/submit-mode.json`).
 *
 * `steer` injects a message at the next step boundary while a turn runs;
 * `queue` waits for the turn to end. The choice is a user preference, not a
 * session field, so it survives restarts and every new session.
 * @module submitModePrefs
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './utils/paths.js'

const FILE = join(DATA_DIR, 'submit-mode.json')

export type SubmitMode = 'steer' | 'queue'

/** Read the persisted placement, defaulting to steer (the pre-existing behaviour). */
export function readSubmitMode(): SubmitMode {
  try {
    const parsed = JSON.parse(readFileSync(FILE, 'utf8')) as { mode?: unknown }
    return parsed.mode === 'queue' ? 'queue' : 'steer'
  } catch {
    return 'steer'
  }
}

/** Persist the placement (best effort; a read-only home keeps memory state). */
export function writeSubmitMode(mode: SubmitMode): void {
  try {
    writeFileSync(FILE, JSON.stringify({ mode }), { mode: 0o600 })
  } catch {
    /* best effort */
  }
}
