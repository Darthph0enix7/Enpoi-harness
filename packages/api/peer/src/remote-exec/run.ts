/**
 * Streamed, cancellable child-process execution for `peer.exec.run`.
 *
 * Spawns through the platform shell (`$SHELL -c` on POSIX, `cmd /d /s /c` on
 * Windows), streams stdout/stderr as they arrive, enforces a byte cap with a
 * truncation flag, and settles on exit, timeout, or caller cancellation. The
 * service owns policy, paths, approvals, and audit; this module owns only the
 * process lifecycle so it is unit-testable without a Host.
 *
 * @module @deepseek-ai/dsh-api-peer/remote-exec/run
 */

import { spawn } from 'node:child_process'
import type { PeerExecStreamItem } from './types.ts'

/** Concrete limits resolved by the service for one run. */
export interface RunOptions {
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly timeoutMs: number
  readonly maxOutputBytes: number
  readonly stdin?: string
}

/** Factual settlement of one run (also mirrored in the `exit` frame). */
export interface RunSummary {
  readonly code: number | null
  readonly signal: string | null
  readonly durationMs: number
  readonly stdoutBytes: number
  readonly stderrBytes: number
  readonly truncated: boolean
  readonly cancelled: boolean
  readonly timedOut: boolean
}

/** Truncation marker appended once the byte budget is exhausted. */
function truncationMarker(limit: number): string {
  return `\n[peer.exec: output truncated at ${String(limit)} bytes]\n`
}

/** Choose the platform shell for a one-shot command. */
function shellFor(): { readonly file: string; readonly args: readonly string[] } {
  if (process.platform === 'win32') {
    return { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c'] }
  }
  return { file: process.env.SHELL ?? '/bin/sh', args: ['-c'] }
}

/**
 * Run one command and stream its output.
 *
 * The generator yields `started`, zero or more `stdout`/`stderr` frames, and
 * exactly one final `exit` frame. Caller cancellation is the abort signal; it
 * sends SIGTERM, then SIGKILL after a short grace period.
 * @param command - shell command text.
 * @param options - cwd, env, timeout, byte cap, and optional stdin.
 * @param signal - caller cancellation.
 * @returns the frame stream; the `exit` frame carries the settled facts.
 */
export async function* runCommand(
  command: string,
  options: RunOptions,
  signal: AbortSignal,
): AsyncGenerator<PeerExecStreamItem, void> {
  const shell = shellFor()
  const startedAt = Date.now()
  const queue: PeerExecStreamItem[] = []
  let wake: (() => void) | undefined
  let closed = false
  let timedOut = false
  let cancelled = false
  let stdoutBytes = 0
  let stderrBytes = 0
  let truncated = false
  let settled: RunSummary | undefined

  const notify = (): void => {
    wake?.()
    wake = undefined
  }
  const push = (frame: PeerExecStreamItem): void => {
    queue.push(frame)
    notify()
  }

  let child: ReturnType<typeof spawn>
  try {
    child = spawn(shell.file, [...shell.args, command], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env } as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      // POSIX: own process group so a timeout/cancel reaches grandchildren
      // (`sh -c "sleep 30"` would otherwise keep the pipes open).
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
  } catch (error) {
    yield {
      type: 'exit', code: null, signal: null, durationMs: Date.now() - startedAt,
      stdoutBytes: 0, stderrBytes: 0, truncated: false, cancelled: false, timedOut: false,
    }
    void error
    return
  }

  const totalBudget = options.maxOutputBytes
  const onData = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
    const used = stream === 'stdout' ? stdoutBytes : stderrBytes
    const remaining = Math.max(0, totalBudget - stdoutBytes - stderrBytes)
    if (chunk.length > remaining) {
      truncated = true
      if (remaining > 0) {
        const slice = chunk.subarray(0, remaining)
        if (stream === 'stdout') stdoutBytes += slice.length
        else stderrBytes += slice.length
        push({ type: stream, data: slice.toString('utf8') + truncationMarker(totalBudget) })
      } else if (used === 0) {
        push({ type: stream, data: truncationMarker(totalBudget) })
      }
      return
    }
    if (stream === 'stdout') stdoutBytes += chunk.length
    else stderrBytes += chunk.length
    if (chunk.length > 0) push({ type: stream, data: chunk.toString('utf8') })
  }
  child.stdout?.on('data', (chunk: Buffer) => { onData('stdout', chunk) })
  child.stderr?.on('data', (chunk: Buffer) => { onData('stderr', chunk) })

  const terminate = (reason: 'timeout' | 'cancel'): void => {
    if (reason === 'timeout') timedOut = true
    else cancelled = true
    const pid = child.pid
    const signalGroup = (sig: NodeJS.Signals): void => {
      try {
        if (process.platform !== 'win32' && pid !== undefined) process.kill(-pid, sig)
        else child.kill(sig)
      } catch {
        try { child.kill(sig) } catch { /* already gone */ }
      }
    }
    signalGroup('SIGTERM')
    const force = setTimeout(() => { signalGroup('SIGKILL') }, 2_000)
    force.unref?.()
  }
  const timer = setTimeout(() => { terminate('timeout') }, options.timeoutMs)
  timer.unref?.()
  const onAbort = (): void => { terminate('cancel') }
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })

  child.on('error', (error: Error) => {
    push({ type: 'stderr', data: `${error.message}\n` })
  })
  child.on('close', (code: number | null, closeSignal: NodeJS.Signals | null) => {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
    settled = {
      code, signal: closeSignal ?? null, durationMs: Date.now() - startedAt,
      stdoutBytes, stderrBytes, truncated, cancelled, timedOut,
    }
    push({ type: 'exit', ...settled })
    closed = true
    notify()
  })

  try {
    if (options.stdin !== undefined && options.stdin.length > 0) child.stdin?.write(options.stdin)
    child.stdin?.end()
  } catch {
    // A command that closes stdin early is not an execution failure.
  }

  push({ type: 'started', pid: child.pid ?? -1, cwd: options.cwd, command })
  while (true) {
    const frame = queue.shift()
    if (frame !== undefined) {
      yield frame
      continue
    }
    if (closed) break
    await new Promise<void>((resolve) => { wake = resolve })
  }
  void settled
}
