/**
 * verify-cold-start-input-pty — the first keystroke of a REAL cold launch.
 *
 * Adam's repro: start `try-it/merged-up.sh` (a real Enpoi Host through the
 * launcher, mock model is fine) in a 120x40 terminal, poll every ~150 ms for
 * the composer, and the instant it appears send Alt+M. On the broken build the
 * launchpad is still bound to the pre-adoption placeholder channel: the chip
 * reads `… · Max`, the picker says "No usable providers", and a toast reads
 * "Not supported by this kernel: model". A few seconds later the session is
 * adopted and the same keys work.
 *
 * This gate is deliberately NOT a fixture: it drives the same launcher a user
 * does, through tmux, and asserts the first interactive frame already belongs
 * to the Enpoi session:
 *   1. when "Say something" first appears, the frame must not carry the
 *      placeholder chip (`· Max`) nor any "Not supported by this kernel" row;
 *   2. Alt+M at that instant must paint real model rows within 1.5 s — never
 *      "No usable providers" and never the capability toast.
 *
 * If tmux, the launcher, or the Host tree is missing the gate FAILS (a
 * skipped gate cannot prove the regression). Environment overrides:
 *   ENPOI_TRYIT_LAUNCHER   launcher path       (default: <repo>/try-it/merged-up.sh)
 *   ENPOI_TRYIT_PORT       Host port           (default: 3197)
 *   ENPOI_TRYIT_HTTPS_PORT Host HTTPS port     (default: 8449)
 *
 * Run after `npm run compile:src`:
 *   node --import tsx/esm scripts/verify-cold-start-input-pty.tsx
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const launcher = resolve(process.env.ENPOI_TRYIT_LAUNCHER ?? join(repoRoot, 'try-it', 'merged-up.sh'))
const port = process.env.ENPOI_TRYIT_PORT ?? '3197'
const httpsPort = process.env.ENPOI_TRYIT_HTTPS_PORT ?? '8449'
const socket = `enpoi-cold-${process.pid}`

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
  return tmux(['capture-pane', '-p', '-t', 'gate']).text
}

/** A single "Say something" frame marker: Ink can paint the placeholder in runs. */
function hasComposer(text: string): boolean {
  const flat = text.replace(/\s+/gu, ' ')
  return flat.includes('Say something')
}

function finish(): void {
  // Stop the launcher (its HUP trap stops the setsid Host + socat), then make
  // sure nothing from this runtime survived: PID reads only, never names.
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
  console.error('FAIL: tmux is required for the real-launcher cold-start gate')
  process.exit(1)
}
if (!existsSync(launcher)) {
  console.error(`FAIL: try-it launcher not found at ${launcher}`)
  console.error('Set ENPOI_TRYIT_LAUNCHER to the real launcher (try-it/merged-up.sh).')
  process.exit(1)
}

const tmp = mkdtempSync(join(tmpdir(), 'enpoi-cold-start-'))
const rt = join(tmp, 'rt')
const bin = join(tmp, 'bin')
mkdirSync(bin, { recursive: true })

// A tailscale stand-in: the Host script only needs a DNS name and a no-op
// `serve` here. Real tailscale must not be touched by a gate.
const fakeTailscale = join(bin, 'tailscale')
writeFileSync(fakeTailscale, `#!/bin/sh
case "$1" in
  status) echo '{"Self":{"DNSName":"cold-start.invalid"}}' ;;
  ip) echo "" ;;
  serve) exit 0 ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 })
chmodSync(fakeTailscale, 0o755)

const env = {
  ...process.env,
  HOME: tmp,
  PATH: `${bin}:${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`,
  ENPOI_TRYIT_RT: rt,
  ENPOI_TUI_WT: repoRoot,
  ENPOI_TRYIT_PORT: port,
  ENPOI_TRYIT_HTTPS_PORT: httpsPort,
  // A second loopback keeps socat off the Host's own 127.0.0.1 listener
  // without asking tailscale for an address.
  ENPOI_TRYIT_TAILNET_IP: '127.0.0.2',
  ENPOI_TRYIT_TAILNET_HOST: 'cold-start.invalid',
  DSH_TUI_LANG: 'en',
  DSH_TUI_BOOT_TRACE: join(tmp, 'boot.jsonl'),
  TERM: 'xterm-256color',
  FORCE_COLOR: '0',
  NO_COLOR: '1',
}
delete env.DSH_HOME
delete env.TMUX

const started = spawnSync('tmux', [
  '-L', socket, '-f', '/dev/null', 'new-session', '-d', '-s', 'gate',
  '-x', '120', '-y', '40', `bash ${JSON.stringify(launcher)}`,
], { env })
if (started.status !== 0) {
  console.error(`FAIL: could not start tmux launcher (${started.stderr ?? ''})`)
  rmSync(tmp, { recursive: true, force: true })
  process.exit(1)
}

// 1) Wait for the composer, then take the frame it first appears in.
let firstFrame = ''
const deadline = Date.now() + 180_000
for (;;) {
  const text = capture()
  if (hasComposer(text)) { firstFrame = text; break }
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

check('composer painted', true)
check('first interactive frame has no placeholder chip (`· Max`)', !/·\s*Max\b/u.test(firstFrame), firstFrame.split('\n').slice(-6).join(' | '))
check('first interactive frame has no "Not supported by this kernel" row', !firstFrame.includes('Not supported by this kernel'))

// 2) The exact repro: Alt+M at that instant, then require real rows fast.
const sentAt = Date.now()
tmux(['send-keys', '-t', 'gate', '-l', '\u001bm'])
let after = ''
let elapsed = 0
for (;;) {
  after = capture()
  elapsed = Date.now() - sentAt
  if (/Lane Mock|mock-1/u.test(after)) break
  if (elapsed >= 1500) break
  await sleep(50)
}

check('Alt+M at the first frame paints a real model row within 1.5s', /Lane Mock|mock-1/u.test(after), `${elapsed}ms`)
check('the picker is not the empty cold-start picker', !after.includes('No usable providers'), after.split('\n').slice(-14).join(' | '))
check('no "Not supported by this kernel: model" toast', !after.includes('Not supported by this kernel: model'))
check('the chip settled on the Enpoi model, not the placeholder', !/·\s*Max\b/u.test(after))

finish()
