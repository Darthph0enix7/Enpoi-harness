/**
 * Track every child process started through `node:child_process.spawn` and
 * end them, including grandchildren, when the stick is removed or finished.
 * Most harness processes go through subprocess-local, but MCP stdio servers,
 * peer remote commands and a few host helpers spawn directly; this catches
 * them all without changing each package.
 * @module @deepseek-ai/dsh-usb/process-tracker
 */

import childProcess from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

const tracked = new Set<number>()
let installed = false

/** Stop tracking one child (for example the temporary-folder guard shell). */
export function untrackProcess(child: { readonly pid?: number | undefined }): void {
  if (typeof child.pid === 'number') tracked.delete(child.pid)
}

/** Install the spawn wrapper once. */
export function installProcessTracker(): void {
  if (installed) return
  installed = true
  const target = childProcess as unknown as {
    spawn: (...args: unknown[]) => childProcess.ChildProcess
    fork: (...args: unknown[]) => childProcess.ChildProcess
    execFile: (...args: unknown[]) => childProcess.ChildProcess
  }
  const track = (child: childProcess.ChildProcess): childProcess.ChildProcess => {
    const pid = child.pid
    if (typeof pid === 'number' && pid > 0) {
      tracked.add(pid)
      const forget = (): void => { tracked.delete(pid) }
      child.once('exit', forget)
      child.once('error', forget)
    }
    return child
  }
  const originalSpawn = target.spawn
  target.spawn = function patchedSpawn(this: unknown, ...args: unknown[]): childProcess.ChildProcess {
    return track(originalSpawn.apply(this, args))
  }
  const originalFork = target.fork
  target.fork = function patchedFork(this: unknown, ...args: unknown[]): childProcess.ChildProcess {
    return track(originalFork.apply(this, args))
  }
  const originalExecFile = target.execFile
  target.execFile = function patchedExecFile(this: unknown, ...args: unknown[]): childProcess.ChildProcess {
    return track(originalExecFile.apply(this, args))
  }
  // User-facing programs (an editor, the browser) must never be ended by the
  // stick's cleanup. Spawners that hand a program to the user call this hook
  // right after spawn; it is absent in the normal harness.
  ;(globalThis as Record<symbol, unknown>)[Symbol.for('dsh.processTracker.untrack')] = untrackProcess
  syncBuiltinESMExports()
}

interface ProcessRow {
  readonly pid: number
  readonly ppid: number
}

function listProcesses(): ProcessRow[] {
  if (process.platform === 'linux') {
    const rows: ProcessRow[] = []
    let names: string[] = []
    try { names = readdirSync('/proc') } catch { return rows }
    for (const name of names) {
      if (!/^\d+$/u.test(name)) continue
      try {
        const stat = readFileSync(`/proc/${name}/stat`, 'utf8')
        const close = stat.lastIndexOf(')')
        if (close < 0) continue
        const fields = stat.slice(close + 2).split(' ')
        const ppid = Number(fields[1])
        if (Number.isInteger(ppid)) rows.push({ pid: Number(name), ppid })
      } catch {
        // The process exited while scanning.
      }
    }
    return rows
  }
  if (process.platform === 'darwin') {
    const result = childProcess.spawnSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 5_000 })
    if (result.status !== 0) return []
    return result.stdout.split('\n').flatMap((line) => {
      const [pidText, ppidText] = line.trim().split(/\s+/u)
      const pid = Number(pidText)
      const ppid = Number(ppidText)
      return Number.isInteger(pid) && Number.isInteger(ppid) ? [{ pid, ppid }] : []
    })
  }
  return []
}

function descendantsOf(roots: readonly number[], rows: readonly ProcessRow[]): number[] {
  const children = new Map<number, number[]>()
  for (const row of rows) {
    const list = children.get(row.ppid)
    if (list === undefined) children.set(row.ppid, [row.pid])
    else list.push(row.pid)
  }
  const seen = new Set<number>()
  const order: number[] = []
  const visit = (pid: number): void => {
    if (seen.has(pid)) return
    seen.add(pid)
    for (const child of children.get(pid) ?? []) visit(child)
    order.push(pid)
  }
  for (const root of roots) visit(root)
  return order
}

function killPid(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(pid, signal) } catch { /* already gone */ }
}

function killTree(pid: number, signal: NodeJS.Signals, rows: readonly ProcessRow[]): void {
  if (process.platform === 'win32') {
    try {
      childProcess.spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5_000,
      })
    } catch {
      killPid(pid, signal)
    }
    return
  }
  // A detached child is its own process-group leader; signal the group first
  // so grandchildren that already left the parent tree are reached too.
  try { process.kill(-pid, signal) } catch { /* not a group leader */ }
  for (const target of descendantsOf([pid], rows)) killPid(target, signal)
}

/**
 * End every tracked child and its descendants. Synchronous so the removal
 * handler can call it before the process exits.
 * @param signal - signal for POSIX targets; Windows always uses taskkill /T /F.
 */
export function terminateTrackedProcesses(signal: NodeJS.Signals = 'SIGKILL'): void {
  const pids = [...tracked]
  tracked.clear()
  if (pids.length === 0) return
  const rows = process.platform === 'win32' ? [] : listProcesses()
  for (const pid of pids) killTree(pid, signal, rows)
}
