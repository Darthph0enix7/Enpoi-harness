/** Worker entry for the context-store integrity check. */

import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'

interface IntegrityRequest {
  readonly path: string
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
  return { path: (value as { path: string }).path }
}

if (parentPort === null) throw new Error('integrity worker requires a parent port')
const port = parentPort
const request = parseRequest(workerData)

function run(): void {
  let db: DatabaseSync | undefined
  let response: IntegrityResponse
  try {
    db = new DatabaseSync(request.path, { readOnly: true, timeout: 5000 })
    const rows = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>
    const bad = rows.filter(row => row.integrity_check !== 'ok')
    response = bad.length > 0
      ? { ok: false, message: `integrity_check failed: ${bad.map(row => row.integrity_check).join('; ')}` }
      : { ok: true }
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
  port.postMessage(response)
  port.close()
}

run()
