#!/usr/bin/env node
/**
 * Real interactive ENPOI TUI ConPTY boot smoke for Windows CI.
 *
 * Launches the shipped `apps/enpoi-tui/bin/dsh-tui.js` inside a real
 * `node-pty` ConPTY session and asserts it boots cleanly and renders the
 * ENPOI TUI frame (no SyntaxError / stale @deepseek-ai shadowing crash).
 *
 * Usage: node scripts/lifecycle/windows-tui-smoke.mjs --tree <tree> --home <dsh-home>
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

function parseArgs(argv) {
  const options = {}
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i]
    if (t === '--tree' || t === '--home') {
      options[t.slice(2)] = argv[i + 1]
      i += 1
    }
  }
  return options
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.tree) {
    process.stderr.write('usage: windows-tui-smoke.mjs --tree <tree> [--home <dsh-home>]\n')
    return 2
  }
  const tree = path.resolve(args.tree)
  const home = args.home ? path.resolve(args.home) : path.join(os.tmpdir(), `dsh-tui-smoke-${process.pid}`)
  fs.mkdirSync(home, { recursive: true })
  const tuiBin = path.join(tree, 'apps', 'enpoi-tui', 'bin', 'dsh-tui.js')
  if (!fs.existsSync(tuiBin)) throw new Error(`tui-smoke: missing ${tuiBin}`)
  const req = createRequire(path.join(tree, 'package.json'))
  const pty = req('node-pty')
  const result = await new Promise((resolve) => {
    let raw = ''
    let settled = false
    const proc = pty.spawn(process.execPath, [tuiBin], {
      name: 'xterm-256color',
      cols: 100,
      rows: 30,
      cwd: home,
      env: { ...process.env, DSH_HOME: home, NO_COLOR: '1' },
    })
    const finish = (why) => {
      if (settled) return
      settled = true
      clearTimeout(aliveTimer)
      clearTimeout(hardTimer)
      try { proc.kill() } catch { /* gone */ }
      const worker = proc._agent?._conoutSocketWorker
      if (worker && typeof worker.dispose === 'function') {
        try { worker.dispose() } catch { /* best effort */ }
      }
      const clean = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
      resolve({ why, len: raw.length, clean, raw })
    }
    const aliveTimer = setTimeout(() => finish('alive'), 6_000)
    const hardTimer = setTimeout(() => finish('timeout'), 30_000)
    proc.onData((chunk) => {
      raw += chunk
      if (/ENPOI Harness|dsh-tui/.test(raw) && raw.length > 500) {
        setTimeout(() => finish('rendered'), 500)
      }
    })
    proc.onExit(({ exitCode, signal }) => finish(`exit:${String(exitCode)}:${String(signal ?? '')}`))
  })
  const crashed = result.why.startsWith('exit:')
    || /SyntaxError|ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING|does not provide an export/i.test(result.clean)
  if (crashed || !/ENPOI|dsh-tui/i.test(result.raw)) {
    throw new Error(`tui-smoke: failed (${result.why}, bytes=${String(result.len)}): ${result.clean.slice(0, 1200)}`)
  }
  console.log(`windows-tui-smoke: OK (${result.why}, bytes=${String(result.len)})`)
  return 0
}

main().then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  },
)
