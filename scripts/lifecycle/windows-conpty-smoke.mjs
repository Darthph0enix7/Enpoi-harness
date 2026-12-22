#!/usr/bin/env node
/**
 * ConPTY terminal smoke for the Windows release (run as a child process by
 * scripts/lifecycle/windows-smoke.mjs).
 *
 * Loads the extracted release's `node-pty`, spawns powershell.exe (or pwsh.exe)
 * through a real pseudo-terminal, writes `Write-Output 'PTY_OK'; exit 0`, and
 * asserts the data stream contains PTY_OK and the exit code is 0 (30s bound).
 *
 * It runs in its own process because node-pty's Windows backend owns a
 * worker_threads.Worker for the ConPTY output pipe that is not always disposed
 * on a natural child exit; an explicit process.exit() here guarantees the
 * worker cannot keep the smoke process alive.
 *
 * Usage: node scripts/lifecycle/windows-conpty-smoke.mjs --tree <tree> [--arch x64|arm64]
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--tree' || token === '--arch') {
      options[token.slice(2)] = argv[index + 1]
      index += 1
    }
  }
  return options
}

function locatePackage(tree, name) {
  const segments = name.split('/')
  const bases = [path.join(tree, 'node_modules'), path.join(tree, 'profile', 'web', 'node_modules')]
  for (const base of bases) {
    const direct = path.join(base, ...segments)
    if (fs.existsSync(path.join(direct, 'package.json'))) return direct
    const pnpmDir = path.join(base, '.pnpm')
    let entries = []
    try { entries = fs.readdirSync(pnpmDir) } catch { entries = [] }
    const escaped = name.replace('/', '+')
    for (const entry of entries) {
      if (!entry.startsWith(`${escaped}@`) && !entry.startsWith(`${segments.at(-1)}@`)) continue
      const candidate = path.join(pnpmDir, entry, 'node_modules', ...segments)
      if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate
    }
  }
  return undefined
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.tree) {
    process.stderr.write('usage: windows-conpty-smoke.mjs --tree <tree> [--arch x64|arm64]\n')
    return 2
  }
  const tree = path.resolve(args.tree)
  const arch = args.arch ?? process.arch
  const ptyDir = locatePackage(tree, 'node-pty')
  if (ptyDir === undefined) throw new Error('conpty: node-pty not found in release tree')
  const prebuilds = path.join(ptyDir, 'prebuilds', `win32-${arch}`)
  if (!fs.existsSync(path.join(prebuilds, 'conpty.node'))) {
    throw new Error(`conpty: missing ${path.join(prebuilds, 'conpty.node')}`)
  }
  const require = createRequire(path.join(ptyDir, 'package.json'))
  const pty = require(ptyDir)
  if (typeof pty.spawn !== 'function') throw new Error('conpty: node-pty did not export spawn()')
  const sysRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const powershell = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const shell = fs.existsSync(powershell) ? powershell : 'pwsh.exe'
  const result = await new Promise((resolve) => {
    let output = ''
    let settled = false
    let timer
    let child
    const finish = (value) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve(value)
    }
    try {
      child = pty.spawn(shell, ['-NoProfile', '-Command', "Write-Output 'PTY_OK'; exit 0"], {
        name: 'xterm-256color',
        cols: 100,
        rows: 30,
        cwd: tree,
        env: { ...process.env },
      })
    } catch (error) {
      resolve({ error: error instanceof Error ? error.message : String(error) })
      return
    }
    timer = setTimeout(() => {
      try { child.kill() } catch { /* gone */ }
      finish({ timedOut: true, output })
    }, 30_000)
    child.onData(chunk => { output += chunk })
    child.onExit(({ exitCode }) => finish({ exitCode, output }))
  })
  if (result.error !== undefined) throw new Error(`conpty: node-pty spawn failed: ${result.error}`)
  if (result.timedOut === true) {
    throw new Error(`conpty: no exit within 30000ms (shell ${shell}); output: ${JSON.stringify(result.output.slice(-2000))}`)
  }
  if (result.exitCode !== 0 || !result.output.includes('PTY_OK')) {
    throw new Error(`conpty: expected PTY_OK and exit 0, got exit ${String(result.exitCode)}; output: ${JSON.stringify(result.output.slice(-2000))}`)
  }
  console.log(`windows-conpty-smoke: node-pty ConPTY (${path.basename(shell)}, win32-${arch}) returned PTY_OK`)
  return 0
}

main().then(code => {
  // Explicit exit: never let a leftover node-pty worker thread hold the process open.
  process.exit(code)
}, (error) => {
  process.stderr.write(`windows-conpty-smoke: FAIL: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
