/**
 * verify-copy-osc52-pty — the copy path Adam reported as dead.
 *
 * Paste worked, copy did not: the selection machinery and OSC 52 writer
 * already existed, so Wave 11 checks the bytes that actually leave the
 * process. This gate:
 *  1. asserts `setClipboard()` over SSH returns a well-formed OSC 52 sequence
 *     whose base64 payload decodes to the copied text (no native fallback —
 *     a remote pbcopy would write the wrong machine's clipboard);
 *  2. mounts a real alt-screen surface, drags a text selection with SGR mouse
 *     reports, asks the Ink instance to copy it, and asserts the PTY output
 *     contains the OSC 52 write as a contiguous write;
 *  3. prints the detected per-terminal setup hint (iTerm2/Terminal.app/other)
 *     so the documentation and the in-app hint cannot drift.
 *
 * Run: node --import tsx/esm scripts/verify-copy-osc52-pty.tsx
 */
process.env.SSH_CONNECTION = '10.0.0.1 5555 10.0.0.2 22'
delete process.env.TMUX
process.env.FORCE_COLOR = '3'

const [
  { PassThrough, Writable },
  { default: React },
  { Terminal },
  { render, AlternateScreen, Box, Text, useInput },
  { setClipboard, clipboardSetupHint },
] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('../src/ink/termio/osc.js'),
])
const { default: instances } = await import('../src/ink/instances.js')

let failed = 0
const check = (name: string, ok: boolean, extra = ''): void => {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${extra === '' ? '' : `  (${extra})`}`)
  if (!ok) failed += 1
}

const TEXT = 'COPY_ME_OSC52_MARKER'
const sequence = await setClipboard(TEXT)
check('SSH copy uses OSC 52, not a native write', sequence.startsWith('\x1b]52;c;'))
const payload = sequence.slice('\x1b]52;c;'.length).replace(/[\x07\x1b\\]+$/u, '')
check('OSC 52 base64 decodes to the copied text', Buffer.from(payload, 'base64').toString('utf8') === TEXT)

const term = new Terminal({ cols: 60, rows: 16, scrollback: 1000, allowProposedApi: true })
const chunks: string[] = []
class Output extends Writable {
  columns = 60
  rows = 16
  isTTY = true
  _write(chunk: unknown, _encoding: BufferEncoding, done: () => void) {
    const data = String(chunk)
    chunks.push(data)
    term.write(data, done)
  }
}
class Input extends PassThrough {
  isTTY = true
  setRawMode() { return this }
  ref() { return this }
  unref() { return this }
}
const stdout = new Output()
const stdin = new Input()
const stderr = new Writable({ write(_chunk, _encoding, done) { done() } })
const KeepAlive = (): null => { useInput(() => {}); return null }
const app = await render(
  <AlternateScreen>
    <Box flexDirection="column">
      <KeepAlive />
      <Text>{TEXT}</Text>
      <Text>second_copy_line</Text>
    </Box>
  </AlternateScreen>,
  { stdin, stdout, stderr, exitOnCtrlC: false, patchConsole: false },
)
await new Promise(resolve => setTimeout(resolve, 120))
const ink = instances.get(stdout)
// SGR: press at (1,1), drag to column 12, release.
stdin.write('\x1b[<0;1;1M')
await new Promise(resolve => setTimeout(resolve, 40))
stdin.write('\x1b[<32;12;1M')
await new Promise(resolve => setTimeout(resolve, 40))
stdin.write('\x1b[<0;12;1m')
await new Promise(resolve => setTimeout(resolve, 120))
const copied = ink?.copySelection() ?? ''
await new Promise(resolve => setTimeout(resolve, 120))
const escaped = JSON.stringify(chunks.join(''))
check('drag selection copied non-empty row text', copied.includes('COPY_ME'), JSON.stringify(copied))
check('PTY capture contains the OSC 52 write', chunks.some(chunk => chunk.includes('\x1b]52;c;')), escaped.slice(0, 200))
check('PTY OSC 52 payload carries the selected marker', chunks.some(chunk => {
  const at = chunk.indexOf('\x1b]52;c;')
  if (at < 0) return false
  const rest = chunk.slice(at + '\x1b]52;c;'.length)
  const b64 = rest.split(/[\x07\x1b]/u)[0] ?? ''
  return Buffer.from(b64, 'base64').toString('utf8').includes('COPY_ME')
}))
app.unmount()

for (const [env, label] of [
  [{ TERM_PROGRAM: 'iTerm.app', LC_TERMINAL: 'iTerm2' }, 'iterm2'],
  [{ TERM_PROGRAM: 'Apple_Terminal' }, 'apple-terminal'],
  [{ TERM_PROGRAM: 'WezTerm' }, 'wezterm'],
  [{}, 'unknown'],
] as const) {
  const hint = clipboardSetupHint(env as NodeJS.ProcessEnv)
  check(`terminal hint for ${label} is actionable`, hint.length > 20, hint)
}

console.log(failed === 0 ? 'PASS copy OSC52 PTY' : `FAIL ${failed} check(s)`)
if (failed > 0) process.exitCode = 1
