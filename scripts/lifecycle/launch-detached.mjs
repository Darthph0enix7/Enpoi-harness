#!/usr/bin/env node
/**
 * Windows detached updater bootstrap: spawn the real updater detached,
 * record its pid, and exit immediately. The updater's parent becomes this
 * dead bootstrap rather than the web child, so a supervisor drain or
 * `taskkill /T /F` of the web/supervisor tree cannot kill the updater while
 * it switches the active tree and restarts the service.
 *
 * argv: <pidFile> <logPath> <command> [...args]
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const [pidFile, logPath, command, ...args] = process.argv.slice(2)
if (typeof command !== 'string' || command === '') {
  process.stderr.write('launch-detached: missing command\n')
  process.exit(2)
}

let fd
try {
  if (typeof logPath === 'string' && logPath !== '') {
    fs.mkdirSync(path.dirname(logPath), { recursive: true })
    fd = fs.openSync(logPath, 'a')
  }
} catch { fd = undefined }

function note(line) {
  try { if (typeof logPath === 'string' && logPath !== '') fs.appendFileSync(logPath, `[launch-detached] ${line}\n`) } catch { /* best effort */ }
}
let child
try {
  note(`spawning ${command} ${args.join(' ')}`)
  child = spawn(command, args, {
    detached: true,
    stdio: fd === undefined ? ['ignore', 'ignore', 'ignore'] : ['ignore', fd, fd],
    windowsHide: true,
    env: process.env,
  })
} catch (error) {
  if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* best effort */ } }
  note(`spawn threw: ${error instanceof Error ? error.message : String(error)}`)
  process.stderr.write(`launch-detached: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
}
const spawned = await new Promise((resolve) => {
  let settled = false
  const done = (value) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    resolve(value)
  }
  const timer = setTimeout(() => done(false), 10_000)
  child.once('spawn', () => done(true))
  child.once('error', (error) => {
    note(`spawn error: ${error instanceof Error ? error.message : String(error)}`)
    done(false)
  })
})
if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* best effort */ } }
if (!spawned || typeof child.pid !== 'number') {
  note('child did not spawn')
  process.exit(1)
}
if (typeof pidFile === 'string' && pidFile !== '') {
  try {
    fs.mkdirSync(path.dirname(pidFile), { recursive: true })
    fs.writeFileSync(pidFile, `${String(child.pid)}\n`)
  } catch (error) {
    note(`pid file write failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}
note(`child pid=${String(child.pid)}`)
child.unref()
process.exit(0)
