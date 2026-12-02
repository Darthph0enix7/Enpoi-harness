/**
 * Wave 7A PTY gate: prove the native-select release byte stream and that the
 * selectable surface starts at column 0 with no border/gutter.
 *
 * Runs pty-wave7a-target.tsx under a real pty (`script`), then:
 *  1. checks the exact full-release sequence
 *       ?1015l ?1006l ?1003l ?1002l ?1000l ?1007l
 *     appears AFTER the capture enable, and
 *  2. replays the bytes into xterm-headless and asserts the message's first
 *     line begins at column 0.
 *
 * Run: node scripts/verify-wave7a-pty.mjs
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { Terminal } = require('@xterm/headless')

const COLS = 80
const ROWS = 24
const LOG = '/tmp/wave7a-native-select.typescript'
const nodeBin = process.execPath
const env = {
  ...process.env,
  FORCE_COLOR: '3',
  DSH_TUI_THEME: 'dark',
  DSH_TUI_LANG: 'en',
}

const run = spawnSync('script', [
  '-q', '-e', '-c',
  `${nodeBin} --import tsx/esm scripts/pty-wave7a-target.tsx`,
  LOG,
], { env, cwd: process.cwd(), encoding: 'utf8', timeout: 30_000 })

if (run.error) {
  console.error('FAIL: could not run the PTY target:', run.error.message)
  process.exit(1)
}

let raw = ''
try { raw = readFileSync(LOG, 'utf8') } catch (error) {
  console.error('FAIL: no PTY capture at', LOG, String(error))
  process.exit(1)
}

let failed = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failed += 1
}

// 1) The exact release sequence, in order, after mouse capture was enabled.
const RELEASE = '\x1b[?1015l\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?1007l'
const enableAt = raw.indexOf('\x1b[?1000h')
const releaseAt = raw.indexOf(RELEASE)
check('PTY enabled mouse capture first (1000h present)', enableAt >= 0)
check('PTY writes the full release ?1015l ?1006l ?1003l ?1002l ?1000l ?1007l', releaseAt >= 0)
check('release arrives AFTER the enable', releaseAt > enableAt, `${String(enableAt)} -> ${String(releaseAt)}`)
check('no re-enable after the release (SIG/idle reassert suppressed)',
  releaseAt >= 0 && raw.indexOf('\x1b[?1000h', releaseAt) === -1)
check('release includes 1015 (urxvt) and 1007 (alternate scroll)',
  RELEASE.includes('\x1b[?1015l') && RELEASE.includes('\x1b[?1007l'))

// 2) Rebuild the screen: the message must start at column 0, no border/gutter.
// Replay only the alternate-screen portion: the target unmounts at the end and
// its 1049l restores a blank main screen, which would erase the frame.
const exitAltAt = raw.indexOf('\x1b[?1049l', enableAt >= 0 ? enableAt : 0)
const altPortion = exitAltAt >= 0 ? raw.slice(0, exitAltAt) : raw
const term = new Terminal({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
term.write(altPortion)
await new Promise(resolve => setTimeout(resolve, 300))
const buf = term.buffer.active
const lines = Array.from({ length: ROWS }, (_, y) => buf.getLine(y)?.translateToString(true) ?? '')
const first = lines.findIndex(line => line.includes('The quick brown fox'))
check('PTY screen shows the message', first >= 0)
if (first >= 0) {
  const line = lines[first]
  check('message starts at column 0 (no leading gutter/indent)', line.startsWith('The quick brown fox'), JSON.stringify(line))
  const frame = lines.slice(0, 12).join('\n')
  check('no box-drawing border around the selectable surface', !/[│┌┐└┘─╭╮╰╯]/u.test(frame), frame)
}
term.dispose()

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
