/** Worker entry for the context-store integrity check. */

import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'

interface IntegrityRequest {
  readonly path: string
  readonly postCheckSql?: readonly string[]
  /** Only copy the WAL into the database, without checking it. */
  readonly checkpoint?: boolean
}

interface IntegrityResponse {
  readonly ok: boolean
  readonly message?: string
  readonly code?: number
}

function parseRequest(value: unknown): IntegrityRequest {
  if (typeof value !== 'object' || value === null || typeof (value as { path?: unknown }).path !== 'string') {
    throw new Error('integrity worker request must be an object with a path')
  }
  const postCheckSql = (value as { postCheckSql?: unknown }).postCheckSql
  if (postCheckSql !== undefined
    && (!Array.isArray(postCheckSql) || !postCheckSql.every(item => typeof item === 'string'))) {
    throw new Error('integrity worker postCheckSql must be an array of strings')
  }
  return {
    path: (value as { path: string }).path,
    checkpoint: (value as { checkpoint?: unknown }).checkpoint === true,
    ...(postCheckSql === undefined ? {} : { postCheckSql }),
  }
}

if (parentPort === null) throw new Error('integrity worker requires a parent port')
const port = parentPort
const request = parseRequest(workerData)

function run(): void {
  let db: DatabaseSync | undefined
  let response: IntegrityResponse = { ok: false, message: 'integrity worker did not run' }
  let healthy = false
  try {
    db = new DatabaseSync(request.path, { readOnly: true, timeout: 5000 })
    const rows = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>
    const bad = rows.filter(row => row.integrity_check !== 'ok')
    if (bad.length > 0) {
      response = { ok: false, message: `integrity_check failed: ${bad.map(row => row.integrity_check).join('; ')}` }
    } else {
      healthy = true
      response = { ok: true }
    }
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    const code = (error as { code?: unknown } | null)?.code
    response = {
      ok: false,
      message: failure.message,
      ...(typeof code === 'number' ? { code } : {}),
    }
  } finally {
    try {
      db?.close()
    } catch {
      // The handle is already unusable; the main thread owns the repair.
    }
  }
  if (healthy && request.postCheckSql !== undefined && request.postCheckSql.length > 0) {
    let writer: DatabaseSync | undefined
    try {
      writer = new DatabaseSync(request.path, { timeout: 5000 })
      for (const sql of request.postCheckSql) {
        try {
          writer.exec(sql)
        } catch {
          // An existing column fails its own step only; later steps still run.
        }
      }
    } catch {
      // The main thread retries the schema step; a failed post-check must not
      // turn a healthy database into a corruption verdict.
    } finally {
      try {
        writer?.close()
      } catch {
        // The main thread owns the connection lifecycle.
      }
    }
  }
  port.postMessage(response)
  port.close()
}

function checkpoint(): void {
  let db: DatabaseSync | undefined
  let response: IntegrityResponse = { ok: true }
  try {
    db = new DatabaseSync(request.path, { timeout: 5000 })
    db.exec('PRAGMA wal_checkpoint(PASSIVE)')
  } catch (error) {
    response = { ok: false, message: error instanceof Error ? error.message : String(error) }
  } finally {
    try {
      db?.close()
    } catch {
      // The main thread owns the database; this handle is already unusable.
    }
  }
  port.postMessage(response)
  port.close()
}

if (request.checkpoint === true) checkpoint()
else run()
