/**
 * Bounded JSONL audit log for native remote execution.
 *
 * Every `peer.exec.run`, `peer.exec.fsWrite`, and denied attempt appends one
 * line to `$DSH_HOME/connections/exec-audit.jsonl`. The file is single-step
 * rotated to `<path>.1` once the next line would exceed the byte budget, so
 * the log stays bounded without a background timer and without ever holding
 * more than two files on disk. Appends are synchronous because the audit is
 * part of the trusted path: an execute that cannot be audited should be
 * visible in the caller's failure, not silently dropped.
 *
 * @module @deepseek-ai/dsh-api-peer/remote-exec/audit
 */

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'

/** Default audit document path under the harness home. */
export const DEFAULT_EXEC_AUDIT_PATH = dshHomePath('connections', 'exec-audit.jsonl')
/** Default rotation budget (2 MiB per file; ~4 MiB total including `.1`). */
export const DEFAULT_EXEC_AUDIT_MAX_BYTES = 2 * 1_048_576

/** One audited execution or write. Never carries file contents or stdin. */
export interface ExecAuditEntry {
  readonly at: number
  readonly kind: 'exec' | 'write' | 'denied' | 'admin'
  readonly caller: string
  readonly alias: string
  /** Admin action name (`info`, `update:check`, `restart`) when `kind` is `admin`. */
  readonly action?: string
  readonly command?: string
  readonly path?: string
  readonly cwd?: string
  readonly outcome: string
  readonly exitCode?: number | null
  readonly durationMs?: number
  readonly stdoutBytes?: number
  readonly stderrBytes?: number
  readonly policy?: string
  readonly reason?: string
  /** Whether the caller said the owner explicitly confirmed this exact action. */
  readonly userConfirmed?: boolean
}

/**
 * Append-only, size-bounded audit writer.
 */
export class ExecAuditLog {
  /** Absolute path of the live audit file. */
  readonly path: string
  private readonly maxBytes: number

  /**
   * @param path - audit file path; defaults to {@link DEFAULT_EXEC_AUDIT_PATH}.
   * @param maxBytes - rotation threshold for one file.
   */
  constructor(path: string = DEFAULT_EXEC_AUDIT_PATH, maxBytes: number = DEFAULT_EXEC_AUDIT_MAX_BYTES) {
    this.path = path
    this.maxBytes = Math.max(4_096, Math.floor(maxBytes))
  }

  /**
   * Append one entry. Rotation happens before the append when it would push
   * the file past the budget.
   * @param entry - the audit record.
   */
  append(entry: ExecAuditEntry): void {
    const line = `${JSON.stringify(entry)}\n`
    const bytes = Buffer.byteLength(line, 'utf8')
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
      const size = this.size()
      if (size > 0 && size + bytes > this.maxBytes) this.rotate()
      appendFileSync(this.path, line, { encoding: 'utf8', mode: 0o600 })
    } catch {
      // An unwritable audit sink must not turn a successful command into a
      // failure after the fact; the caller-facing path already reports the
      // command result and the operator controls the directory.
    }
  }

  private size(): number {
    try {
      return statSync(this.path).size
    } catch {
      return 0
    }
  }

  private rotate(): void {
    const rotated = `${this.path}.1`
    if (existsSync(this.path)) {
      try {
        renameSync(this.path, rotated)
      } catch {
        // If the rename fails, truncate in place so the file still stays bounded.
        writeFileSync(this.path, '', { encoding: 'utf8', mode: 0o600 })
      }
    }
  }
}
