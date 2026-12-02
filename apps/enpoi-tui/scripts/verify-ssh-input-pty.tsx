/**
 * verify-ssh-input-pty — keystrokes survive an SSH-shaped launch.
 *
 * Regression gate for the wave-11b early-input handoff: capture switches
 * stdin to flowing mode, then used to call `stdin.pause()` before Ink added
 * its `readable` listener. Over SSH the optional terminal queries are gated
 * off, so no query reply arrives to complete that stopped read; the TUI sat
 * in ep_poll with raw mode on while every keystroke stayed in the tty buffer.
 * The composer never filled and Alt+M never opened the picker.
 *
 * This gate drives the real launcher through tmux with SSH_TTY/SSH_CONNECTION
 * set (as the user's shell would have them) and asserts the two symptoms:
 *   1. typing text paints it in the composer;
 *   2. Alt+M opens the model picker.
 * It FAILS (never skips) when tmux or the launcher is missing.
 *
 * Environment overrides:
 *   ENPOI_TRYIT_LAUNCHER   launcher path       (default: <repo>/try-it/real-up.sh)
 *   ENPOI_TRYIT_PORT       Host port           (default: 3198)
 *   ENPOI_TRYIT_HTTPS_PORT Host HTTPS port     (default: 8450)
 *
 * Run after `npm run compile:src`:
 *   node --import tsx/esm scripts/verify-ssh-input-pty.tsx
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const launcher = resolve(process.env.ENPOI_TRYIT_LAUNCHER ?? join(repoRoot, 'try-it', 'real-up.sh'))
const port = process.env.ENPOI_TRYIT_PORT ?? '3198'
const httpsPort = process.env.ENPOI_TRYIT_HTTPS_PORT ?? '8450'
const socket = `enpoi-ssh-${process.pid}`
const session = 'sshgate'
const typed = 'sshinput'

let failed = 0
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${detail === '' ? '' : `  (${detail})`}`)
  if (!ok) failed += 1
}
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

function tmux(args: readonly string[]): { status: number | null; text: string } {
  const result = spawnSync('tmux', ['-L', socket, '-f', '/dev/null', ...args], { encoding: 'utf8' })
  return { status: result.status, text: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}
function capture(): string {
  return tmux(['capture-pane', '-p', '-t', session]).text
}
function hasComposer(text: string): boolean {
  return text.replace(/\s+/gu, ' ').includes('Say something')
}

function finish(): void {
  tmux(['kill-server'])
  const record = join(rt, 'dsh-home', 'state', 'web-url.json')
  try {
    const pid = JSON.parse(readFileSync(record, 'utf8'))?.pid
    if (typeof pid === 'number' && pid > 1) {
      try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
    }
  } catch { /* no record: the launcher never wrote one */ }
  try { rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  process.exit(failed === 0 ? 0 : 1)
}

const tmuxProbe = spawnSync('tmux', ['-V'], { encoding: 'utf8' })
if (tmuxProbe.status !== 0) {
  console.error('FAIL: tmux is required for the SSH input gate')
  process.exit(1)
}
if (!existsSync(launcher)) {
  console.error(`FAIL: try-it launcher not found at ${launcher}`)
  console.error('Set ENPOI_TRYIT_LAUNCHER to the real launcher.')
  process.exit(1)
}

const tmp = mkdtempSync(join(tmpdir(), 'enpoi-ssh-input-'))
const rt = join(tmp, 'rt')
const bin = join(tmp, 'bin')
mkdirSync(bin, { recursive: true })

// A tailscale stand-in: the Host script only needs a DNS name and a no-op
// `serve` here. Real tailscale must not be touched by a gate.
const fakeTailscale = join(bin, 'tailscale')
writeFileSync(fakeTailscale, `#!/bin/sh
case "$1" in
  status) echo '{"Self":{"DNSName":"ssh-input.invalid"}}' ;;
  ip) echo "" ;;
  serve) exit 0 ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 })
chmodSync(fakeTailscale, 0o755)

const env: NodeJS.ProcessEnv = {
  ...process.env,
  HOME: tmp,
  PATH: `${bin}:${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`,
  ENPOI_TRYIT_RT: rt,
  ENPOI_TUI_WT: repoRoot,
  ENPOI_TRYIT_PORT: port,
  ENPOI_TRYIT_HTTPS_PORT: httpsPort,
  ENPOI_TRYIT_TAILNET_IP: '127.0.0.2',
  ENPOI_TRYIT_TAILNET_HOST: 'ssh-input.invalid',
  DSH_TUI_LANG: 'en',
  TERM: 'xterm-256color',
  FORCE_COLOR: '0',
  NO_COLOR: '1',
  // The exact shape of Adam's repro: a remote shell without a known
  // TERM_PROGRAM, which gates every optional terminal query off.
  SSH_TTY: '/dev/pts/9',
  SSH_CONNECTION: '100.1.1.1 5 100.122.163.25 22',
}
delete env.DSH_HOME
delete env.TMUX
delete env.TERM_PROGRAM

const started = spawnSync('tmux', [
  '-L', socket, '-f', '/dev/null', 'new-session', '-d', '-s', session,
  '-x', '134', '-y', '42', `bash ${JSON.stringify(launcher)}`,
], { env })
if (started.status !== 0) {
  console.error(`FAIL: could not start tmux launcher (${started.stderr ?? ''})`)
  rmSync(tmp, { recursive: true, force: true })
  process.exit(1)
}

// 1) Wait for the composer before typing.
const deadline = Date.now() + 180_000
for (;;) {
  const text = capture()
  if (hasComposer(text)) break
  if (/refusing to start|Host failed to start|Host did not write|EXIT=/.test(text)) {
    check('launcher brought up a Host and the TUI painted a composer', false, text.split('\n').slice(-8).join(' | '))
    finish()
  }
  if (Date.now() > deadline) {
    check('launcher brought up a Host and the TUI painted a composer', false, 'timed out after 180s')
    finish()
  }
  await sleep(150)
}
check('launcher brought up a Host and the TUI painted a composer', true)

// 2) Plain typing must reach the composer (the dead-session symptom).
tmux(['send-keys', '-t', session, '-l', typed])
let typedSeen = false
const typedDeadline = Date.now() + 3_000
while (Date.now() < typedDeadline) {
  if (capture().includes(typed)) { typedSeen = true; break }
  await sleep(50)
}
check(`typed text "${typed}" reaches the composer`, typedSeen, typedSeen ? '' : capture().split('\n').slice(-8).join(' | '))

// 3) Alt+M must open the model picker, not sit inert.
const sentAt = Date.now()
tmux(['send-keys', '-t', session, '-l', '\u001bm'])
let picker = ''
let elapsed = 0
for (;;) {
  picker = capture()
  elapsed = Date.now() - sentAt
  if (/Reasoning effort|models · group/u.test(picker)) break
  if (elapsed >= 3_000) break
  await sleep(50)
}
check('Alt+M opens the model picker', /Reasoning effort|models · group/u.test(picker), `${elapsed}ms`)
check('the picker is not the empty cold-start picker', !picker.includes('No usable providers'), picker.split('\n').slice(-14).join(' | '))

finish()
