/**
 * Keep the PC awake while the stick runs without changing any power setting.
 * Each system has a per-process or per-assertion API: macOS `caffeinate -w`,
 * Linux `systemd-inhibit` holding a pipe open, Windows
 * `SetThreadExecutionState`. Every one ends with this process, also after a
 * hard kill, and none writes a setting.
 * @module @deepseek-ai/dsh-usb/sleep-inhibit
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'

/** Stop function returned by {@link startSleepInhibit}. */
export type StopSleepInhibit = () => void

const ES_CONTINUOUS = 0x80000000
const ES_SYSTEM_REQUIRED = 0x00000001

function startWindows(): StopSleepInhibit {
  try {
    const require = createRequire(import.meta.url)
    const koffi = require('koffi') as {
      load: (name: string) => { func: (signature: string) => (flags: number) => number }
    }
    const kernel32 = koffi.load('kernel32.dll')
    const setState = kernel32.func('uint32 __stdcall SetThreadExecutionState(uint32)')
    setState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
    return () => {
      try { setState(ES_CONTINUOUS) } catch { /* process is ending */ }
    }
  } catch {
    return () => {}
  }
}

function startPosix(): StopSleepInhibit {
  let child: ChildProcess | undefined
  if (process.platform === 'darwin') {
    try {
      child = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore', windowsHide: true })
      child.on('error', () => { child = undefined })
      child.unref()
    } catch {
      child = undefined
    }
  } else {
    try {
      // The shell exits when the harness ends and closes the pipe, so the
      // inhibitor never outlives a hard kill.
      child = spawn('systemd-inhibit', [
        '--what=idle:sleep', '--who=Enpoi', '--why=USB stick is running', '--mode=block',
        '/bin/sh', '-c', 'read -r _',
      ], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
      child.on('error', () => { child = undefined })
      child.stdin?.on('error', () => { /* the inhibitor ended early */ })
      child.unref()
      ;(child.stdin as unknown as { unref?: () => void } | null)?.unref?.()
    } catch {
      child = undefined
    }
  }
  return () => {
    const running = child
    child = undefined
    if (running === undefined) return
    try { running.stdin?.end() } catch { /* already closed */ }
    try { running.kill() } catch { /* already gone */ }
  }
}

/**
 * Start the sleep inhibitor for this run.
 * @returns a stop function; safe to call more than once.
 */
export function startSleepInhibit(): StopSleepInhibit {
  if (process.platform === 'win32') return startWindows()
  return startPosix()
}
