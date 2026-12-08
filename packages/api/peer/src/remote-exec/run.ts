/**
 * Streamed, cancellable child-process execution for `peer.exec.run`.
 *
 * Spawns through a POSIX command shell (`bash -c`, falling back to `sh -c`) or
 * the Windows command processor, with the user's login-shell PATH merged in,
 * streams stdout/stderr as they arrive, enforces a byte cap with a
 * truncation flag, and settles on exit, timeout, or caller cancellation. The
 * service owns policy, paths, approvals, and audit; this module owns only the
 * process lifecycle so it is unit-testable without a Host.
 *
 * @module @deepseek-ai/dsh-api-peer/remote-exec/run
 */

import { spawn, spawnSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { delimiter } from 'node:path'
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

/** Login PATH captured per login-shell identity; the environment is stable for a process run. */
const loginPathCache = new Map<string, string>()

/** Whether a POSIX executable exists and is runnable. */
function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The shell that executes a one-shot command. POSIX never uses the user's
 * interactive shell (`$SHELL` is fish on many hosts, where agents' POSIX
 * command text breaks): it prefers `/bin/bash -c` and falls back to
 * `/bin/sh -c`. Windows keeps the platform command processor.
 * @returns executable plus argv prefix.
 */
export function execShell(): { readonly file: string; readonly args: readonly string[] } {
  if (process.platform === 'win32') {
    return { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c'] }
  }
  const bash = ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash'].find(executable)
  return bash === undefined ? { file: '/bin/sh', args: ['-c'] } : { file: bash, args: ['-c'] }
}

/** Deduplicate and join PATH entries, preserving first-seen order. */
function mergePath(primary: string | undefined, secondary: string | undefined): string {
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of [...(primary ?? '').split(delimiter), ...(secondary ?? '').split(delimiter)]) {
    if (part === '' || seen.has(part)) continue
    seen.add(part)
    out.push(part)
  }
  return out.join(delimiter)
}

/**
 * PATH from the user's login shell, captured once per shell identity. A
 * service/daemon Host inherits a minimal PATH, so `nvm`/`brew`/`cargo` shims a
 * login session adds would otherwise be invisible to `peer.exec`.
 * @param loginShell - the user's login shell executable.
 * @param fallback - PATH to keep when the login shell cannot be probed.
 * @returns the merged PATH (login entries first).
 */
export function loginPath(loginShell: string, fallback: string | undefined = process.env.PATH): string {
  const key = `${loginShell}\u0000${fallback ?? ''}`
  const cached = loginPathCache.get(key)
  if (cached !== undefined) return cached
  let captured = ''
  if (executable(loginShell)) {
    try {
      const result = spawnSync(loginShell, ['-lc', 'printf %s "$PATH"'], {
        encoding: 'utf8',
        timeout: 3_000,
        env: process.env,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      if (result.status === 0 && typeof result.stdout === 'string') captured = result.stdout.trim()
    } catch {
      // A missing or slow login shell just means the inherited PATH stands.
    }
  }
  const merged = mergePath(captured, fallback)
  loginPathCache.set(key, merged)
  return merged
}

/** The PATH an executed command sees, with the login shell's entries merged in. */
export function execPath(): string {
  if (process.platform === 'win32') return process.env.PATH ?? ''
  const loginShell = process.env.SHELL ?? 'sh'
  return loginPath(loginShell)
}

/** Reset the login-PATH cache (tests that swap the login shell). */
export function resetExecShellCacheForTests(): void {
  loginPathCache.clear()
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
  const shell = execShell()
  const path = options.env.PATH ?? execPath()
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
      env: { ...process.env, ...options.env, PATH: path } as NodeJS.ProcessEnv,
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

  push({ type: 'started', pid: child.pid ?? -1, cwd: options.cwd, command, shell: shell.file })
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
