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

let child
try {
  child = spawn(command, args, {
    detached: true,
    stdio: fd === undefined ? ['ignore', 'ignore', 'ignore'] : ['ignore', fd, fd],
    windowsHide: true,
    env: process.env,
  })
} catch (error) {
  if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* best effort */ } }
  process.stderr.write(`launch-detached: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
}
if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* best effort */ } }
if (typeof child.pid === 'number' && typeof pidFile === 'string' && pidFile !== '') {
  try {
    fs.mkdirSync(path.dirname(pidFile), { recursive: true })
    fs.writeFileSync(pidFile, `${String(child.pid)}\n`)
  } catch { /* the run marker is the fallback liveness anchor */ }
}
child.unref()
process.exit(0)
