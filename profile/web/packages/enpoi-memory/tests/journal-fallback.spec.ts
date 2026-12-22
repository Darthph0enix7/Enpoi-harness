import { describe, expect, it } from 'vitest'
import { configureJournalMode, isWalFallbackError } from '../src/db.ts'

describe('SQLite WAL journal fallback', () => {
  it('falls back to DELETE on SQLITE_IOERR / SQLITE_PROTOCOL only', () => {
    const statements: string[] = []
    const db = {
      exec(sql: string) {
        statements.push(sql)
        if (sql.includes('journal_mode=WAL')) {
          throw Object.assign(new Error('disk I/O error'), { errcode: 10 })
        }
      },
    }
    expect(configureJournalMode(db)).toBe('DELETE')
    expect(statements).toEqual(['PRAGMA journal_mode=WAL;', 'PRAGMA journal_mode=DELETE;'])
    expect(isWalFallbackError({ errcode: 15 })).toBe(true)
    expect(isWalFallbackError({ message: 'locking protocol' })).toBe(true)
    expect(isWalFallbackError(new Error('syntax error'))).toBe(false)
    expect(() => configureJournalMode({
      exec() { throw new Error('syntax error') },
    })).toThrow('syntax error')
  })
})
