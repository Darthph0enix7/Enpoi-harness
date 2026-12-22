import { describe, expect, it } from 'vitest'
import { configureJournalMode, isWalFallbackError } from '../src/store.ts'

describe('diagnostics SQLite WAL journal fallback', () => {
  it('falls back to DELETE on filesystem WAL errors', () => {
    const statements: string[] = []
    const db = {
      exec(sql: string) {
        statements.push(sql)
        if (sql.includes('WAL')) throw Object.assign(new Error('SQLITE_PROTOCOL'), { code: 'SQLITE_PROTOCOL' })
      },
    }
    expect(configureJournalMode(db)).toBe('DELETE')
    expect(statements).toEqual(['PRAGMA journal_mode=WAL;', 'PRAGMA journal_mode=DELETE;'])
    expect(isWalFallbackError({ errstr: 'SQLITE_IOERR' })).toBe(true)
    expect(isWalFallbackError({ code: 'ERR_OTHER' })).toBe(false)
  })
})
