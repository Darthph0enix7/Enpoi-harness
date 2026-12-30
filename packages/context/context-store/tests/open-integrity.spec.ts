/** Open-path integrity check runs off the main thread for large databases. */

import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CONTEXT_STORE_SCHEMA_VERSION,
  contextDatabasePath,
  openContextDatabase,
  openContextStore,
} from '../src/index.ts'

const homes: string[] = []

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-open-integrity-'))
  homes.push(home)
  return home
}

afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})

/** Fill a valid context store with enough pages that integrity_check is slow. */
async function largeStore(home: string, projectId: string, megabytes = 16): Promise<string> {
  const store = await openContextStore({ dshHome: home, projectId })
  const path = contextDatabasePath(home, projectId)
  try {
    store.db.exec('CREATE TABLE filler (id INTEGER PRIMARY KEY, data TEXT)')
    const insert = store.db.prepare('INSERT INTO filler (data) VALUES (?)')
    const chunk = 'alpha beta gamma delta epsilon zeta '.repeat(256)
    store.db.exec('BEGIN')
    for (let index = 0; index < megabytes * 128; index += 1) insert.run(chunk)
    store.db.exec('COMMIT')
  } finally {
    await store.close()
  }
  return path
}

class LoopProbe {
  private last = performance.now()
  private max = 0
  private readonly timer: ReturnType<typeof setInterval>
  constructor() {
    this.timer = setInterval(() => {
      const now = performance.now()
      const delay = now - this.last
      if (delay > this.max) this.max = delay
      this.last = now
    }, 10)
  }
  async start(): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 30))
    this.max = 0
    this.last = performance.now()
  }
  async stop(): Promise<number> {
    await new Promise(resolve => setTimeout(resolve, 30))
    const value = this.max
    clearInterval(this.timer)
    return value
  }
}

describe('open integrity check', () => {
  it('does not block the event loop while checking a large database', async () => {
    const home = await tempHome()
    const projectId = 'project-large'
    await largeStore(home, projectId)
    const path = contextDatabasePath(home, projectId)
    const probe = new LoopProbe()
    await probe.start()
    const opened = await openContextDatabase(path, projectId)
    const maxDelay = await probe.stop()
    try {
      expect(maxDelay).toBeLessThan(50)
      const row = opened.db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }
      expect(row.integrity_check).toBe('ok')
    } finally {
      opened.db.close()
    }
  }, 60_000)

  it('still renames a corrupt large database aside and signals a rebuild', async () => {
    const home = await tempHome()
    const projectId = 'project-corrupt-large'
    const path = await largeStore(home, projectId)
    // Corrupt a page in the middle of the file while keeping the header valid.
    const { open } = await import('node:fs/promises')
    const handle = await open(path, 'r+')
    try {
      const buffer = Buffer.alloc(4096, 0xff)
      await handle.write(buffer, 0, buffer.length, 4096 * 8)
    } finally {
      await handle.close()
    }
    let signalled = false
    const store = await openContextStore({
      dshHome: home,
      projectId,
      onRebuild: (signal) => {
        signalled = true
        expect(signal.backupPath).toContain('.corrupt-')
      },
    })
    try {
      expect(signalled).toBe(true)
      expect(store.rebuild).toBeDefined()
      const files = await readdir(join(home, 'context', 'projects', projectId))
      expect(files.some(file => file.includes('.corrupt-'))).toBe(true)
    } finally {
      await store.close()
    }
  }, 60_000)

  it('leaves a newer-schema large database untouched', async () => {
    const home = await tempHome()
    const projectId = 'project-newer-large'
    const path = await largeStore(home, projectId)
    const raw = new DatabaseSync(path)
    raw.exec(`PRAGMA user_version = ${CONTEXT_STORE_SCHEMA_VERSION + 1}`)
    raw.close()
    const store = await openContextStore({ dshHome: home, projectId })
    try {
      expect(store.incompatible?.foundVersion).toBe(CONTEXT_STORE_SCHEMA_VERSION + 1)
      const verify = new DatabaseSync(path)
      try {
        expect((verify.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
          .toBe(CONTEXT_STORE_SCHEMA_VERSION + 1)
      } finally {
        verify.close()
      }
    } finally {
      await store.close()
    }
  }, 60_000)

  it('does not rewrite journal_mode or application_id on an existing database', async () => {
    const home = await tempHome()
    const projectId = 'project-existing'
    const path = await largeStore(home, projectId, 1)
    const originalExec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, 'exec')?.value as
      (this: DatabaseSync, sql: string) => void
    const statements: string[] = []
    DatabaseSync.prototype.exec = function (sql: string): void {
      statements.push(sql)
      originalExec.call(this, sql)
    }
    try {
      const opened = await openContextDatabase(path, projectId)
      opened.db.close()
    } finally {
      DatabaseSync.prototype.exec = originalExec
    }
    expect(statements.some(sql => /PRAGMA application_id\s*=/u.test(sql))).toBe(false)
    expect(statements.some(sql => /PRAGMA journal_mode\s*=\s*WAL/iu.test(sql))).toBe(false)
  }, 60_000)
})
