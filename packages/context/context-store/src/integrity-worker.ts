/** Worker entry for the context-store integrity check. */

import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'

interface IntegrityRequest {
  readonly path: string
  readonly postCheckSql?: readonly string[]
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
    ...(postCheckSql === undefined ? {} : { postCheckSql: postCheckSql as readonly string[] }),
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
      for (const sql of request.postCheckSql) writer.exec(sql)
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

run()
