/**
 * Fail-closed guard for `node:sqlite` on the main thread.
 *
 * `node:sqlite` opens databases through native bindings and bypasses the
 * `node:fs` layer, so a database below the vault folder would be written in
 * plaintext. This module replaces the `node:sqlite` exports before the harness
 * loads them: `DatabaseSync` refuses paths below the folder, and `exec`,
 * `prepare` and `backup` refuse `ATTACH`, `VACUUM INTO` and backup targets
 * below the folder. `:memory:` and paths outside the folder keep working.
 * @module @deepseek-ai/dsh-usb/vault/sqlite
 */

import { createRequire, registerHooks } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { classify } from './fslayer-path.ts'
import { unsupported } from './errors.ts'

interface SqliteDatabase {
  open(): void
  exec(sql: string): void
  prepare(sql: string): unknown
  location(): string | null
  close(): void
}

interface SqliteModule {
  DatabaseSync: new (path: unknown, options?: unknown) => SqliteDatabase
  backup: (source: unknown, path: unknown, options?: unknown) => Promise<unknown>
  [key: string]: unknown
}

type SqlToken = { type: 'word' | 'ident' | 'string' | 'param' | 'punct'; value: string }

let originalDatabaseSync: SqliteModule['DatabaseSync'] | undefined
let originalBackup: SqliteModule['backup'] | undefined
let originalExec: ((this: SqliteDatabase, sql: string) => void) | undefined
let originalPrepare: ((this: SqliteDatabase, sql: string) => unknown) | undefined
let originalOpen: ((this: SqliteDatabase) => void) | undefined
let originalEnableLoadExtension: ((this: SqliteDatabase, allow: boolean) => void) | undefined
let originalLoadExtension: ((this: SqliteDatabase, path: string) => void) | undefined
let sqliteModule: SqliteModule | undefined
let esmHook: { deregister(): void } | undefined
let guardGeneration = 0

function checkPath(path: string): void {
  if (path.includes('\0')) throw unsupported('node:sqlite path with NUL', path)
  const classification = classify(path, true)
  if (classification.kind !== 'outside') {
    throw unsupported('node:sqlite', classification.logical)
  }
}

function sqliteUriPath(value: string): string | undefined {
  const rest = value.slice(5)
  const withoutQuery = (rest.split('?')[0] ?? '').split('#')[0] ?? ''
  if (withoutQuery.startsWith('//')) {
    try {
      return fileURLToPath(new URL(value))
    } catch {
      return undefined
    }
  }
  if (withoutQuery.startsWith('/')) return withoutQuery
  return resolve(withoutQuery)
}

function isMemoryUri(value: string): boolean {
  return value.includes(':memory:') || /[?&]mode=memory\b/i.test(value)
}

function checkSqlitePath(value: unknown, allowMemory: boolean): { path: unknown; resolved: string | undefined } {
  if (typeof value === 'string') {
    if (value.includes('\0')) throw unsupported('node:sqlite path with NUL', value)
    if (allowMemory && (value === ':memory:' || value === '')) return { path: value, resolved: undefined }
    if (value.startsWith('file:')) {
      if (allowMemory && isMemoryUri(value)) return { path: value, resolved: undefined }
      const path = sqliteUriPath(value)
      if (path === undefined) throw unsupported('node:sqlite URI', value)
      checkPath(path)
      // Keep the original URI so query options such as mode=ro survive.
      return { path: value, resolved: path }
    }
    const path = resolve(value)
    checkPath(path)
    return { path, resolved: path }
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const bytes = Buffer.from(value)
    const text = bytes.toString('utf8')
    if (!Buffer.from(text, 'utf8').equals(bytes)) throw unsupported('node:sqlite non-UTF-8 path', text)
    return checkSqlitePath(text, allowMemory)
  }
  if (value instanceof URL) {
    if (value.protocol !== 'file:') return { path: value, resolved: undefined }
    if (allowMemory && isMemoryUri(value.href)) return { path: value, resolved: undefined }
    const path = fileURLToPath(value)
    checkPath(path)
    return { path: value, resolved: path }
  }
  return { path: value, resolved: undefined }
}

function checkSqlPathLiteral(literal: string, allowMemory: boolean): void {
  if (literal.includes('\0')) throw unsupported('node:sqlite path with NUL', literal)
  if (allowMemory && (literal === ':memory:' || literal === '')) return
  if (literal.startsWith('file:')) {
    if (allowMemory && isMemoryUri(literal)) return
    checkPath(resolve(literal))
    const uriPath = sqliteUriPath(literal)
    if (uriPath === undefined) throw unsupported('node:sqlite URI', literal)
    checkPath(uriPath)
    return
  }
  checkPath(resolve(literal))
}

function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = []
  let i = 0
  while (i < sql.length) {
    const ch = sql.charAt(i)
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2
      while (i < sql.length && sql[i] !== '\n') i++
      continue
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === "'") {
      let value = ''
      i++
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            value += "'"
            i += 2
            continue
          }
          i++
          break
        }
        value += sql.charAt(i)
        i++
      }
      tokens.push({ type: 'string', value })
      continue
    }
    if (ch === '"' || ch === '`') {
      const quote = ch
      let value = ''
      i++
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            value += quote
            i += 2
            continue
          }
          i++
          break
        }
        value += sql.charAt(i)
        i++
      }
      tokens.push({ type: 'ident', value })
      continue
    }
    if (ch === '[') {
      let value = ''
      i++
      while (i < sql.length && sql[i] !== ']') {
        value += sql.charAt(i)
        i++
      }
      i++
      tokens.push({ type: 'ident', value })
      continue
    }
    if (ch === '?') {
      let value = '?'
      i++
      while (i < sql.length && /[0-9]/.test(sql.charAt(i))) {
        value += sql.charAt(i)
        i++
      }
      tokens.push({ type: 'param', value })
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      let value = ''
      while (i < sql.length && /[A-Za-z0-9_$]/.test(sql.charAt(i))) {
        value += sql.charAt(i)
        i++
      }
      tokens.push({ type: 'word', value })
      continue
    }
    tokens.push({ type: 'punct', value: ch })
    i++
  }
  return tokens
}

function isStatementStart(tokens: readonly SqlToken[], index: number): boolean {
  const previous = tokens[index - 1]
  if (previous === undefined) return true
  if (previous.type === 'punct' && previous.value === ';') return true
  if (previous.type !== 'word') return false
  const word = previous.value.toUpperCase()
  return word === 'BEGIN' || word === 'THEN' || word === 'ELSE' || word === 'END'
}

function checkDatabaseLocation(db: SqliteDatabase): void {
  let location: string | null
  try {
    location = db.location()
  } catch {
    return
  }
  if (typeof location === 'string' && location !== '') checkSqlitePath(location, true)
}

function checkSqliteSql(sql: string): void {
  const tokens = tokenizeSql(sql)
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token === undefined) continue
    if (token.type !== 'word' || !isStatementStart(tokens, i)) continue
    const word = token.value.toUpperCase()
    if (word === 'ATTACH') {
      let j = i + 1
      const database = tokens[j]
      if (database?.type === 'word' && database.value.toUpperCase() === 'DATABASE') j++
      const target = tokens[j]
      if (target?.type !== 'string') throw unsupported('node:sqlite ATTACH without a literal path', 'sqlite')
      const after = tokens[j + 1]
      if (after !== undefined && !(after.type === 'word' && after.value.toUpperCase() === 'AS') && !(after.type === 'punct' && after.value === ';')) {
        throw unsupported('node:sqlite ATTACH with a path expression', 'sqlite')
      }
      checkSqlPathLiteral(target.value, true)
    } else if (word === 'VACUUM') {
      const into = tokens[i + 1]
      if (into?.type === 'word' && into.value.toUpperCase() === 'INTO') {
        const target = tokens[i + 2]
        if (target?.type !== 'string') throw unsupported('node:sqlite VACUUM INTO without a literal path', 'sqlite')
        const after = tokens[i + 3]
        if (after !== undefined && !(after.type === 'punct' && after.value === ';')) {
          throw unsupported('node:sqlite VACUUM INTO with a path expression', 'sqlite')
        }
        checkSqlPathLiteral(target.value, false)
      }
    } else if (word === 'PRAGMA') {
      const pragma = tokens[i + 1]
      if (pragma?.type === 'word') {
        const name = pragma.value.toLowerCase()
        if (name === 'temp_store_directory' || name === 'data_store_directory') {
          throw unsupported(`node:sqlite PRAGMA ${name}`, 'sqlite')
        }
      }
    }
  }
}

/**
 * Install the `node:sqlite` guard. Safe to call when `node:sqlite` is absent.
 * @returns an uninstall function.
 */
export function installSqliteGuard(): () => void {
  if (sqliteModule !== undefined) return () => { uninstallSqliteGuard() }
  let loaded: SqliteModule
  try {
    const require = createRequire(import.meta.url)
    loaded = require('node:sqlite') as SqliteModule
  } catch {
    return () => {}
  }
  sqliteModule = loaded
  originalDatabaseSync = loaded.DatabaseSync
  originalBackup = loaded.backup
  const proto = originalDatabaseSync.prototype as SqliteDatabase
  // oxlint-disable-next-line typescript/unbound-method -- Saved and called with the database receiver below.
  const exec = proto.exec
  // oxlint-disable-next-line typescript/unbound-method -- Saved and called with the database receiver below.
  const prepare = proto.prepare
  // oxlint-disable-next-line typescript/unbound-method -- Saved and called with the database receiver below.
  const open = proto.open
  const extensionProto = proto as unknown as {
    enableLoadExtension?: (this: SqliteDatabase, allow: boolean) => void
    loadExtension?: (this: SqliteDatabase, path: string) => void
  }
  const enableLoadExtension = extensionProto.enableLoadExtension
  const loadExtension = extensionProto.loadExtension
  originalExec = exec
  originalPrepare = prepare
  originalOpen = open
  originalEnableLoadExtension = enableLoadExtension
  originalLoadExtension = loadExtension
  proto.exec = function (sql: string): void {
    checkDatabaseLocation(this)
    checkSqliteSql(sql)
    exec.call(this, sql)
  }
  proto.prepare = function (sql: string): unknown {
    checkDatabaseLocation(this)
    checkSqliteSql(sql)
    return prepare.call(this, sql)
  }
  proto.open = function (): void {
    const vaultPath = (this as { vaultPath?: unknown }).vaultPath
    if (vaultPath !== undefined) checkSqlitePath(vaultPath, true)
    open.call(this)
    try {
      checkDatabaseLocation(this)
    } catch (error) {
      try { this.close() } catch { /* ignore */ }
      throw error
    }
  }
  if (enableLoadExtension !== undefined) {
    extensionProto.enableLoadExtension = function (this: SqliteDatabase, allow: boolean): void {
      if (allow) throw unsupported('node:sqlite extension loading', 'sqlite')
      enableLoadExtension.call(this, false)
    }
  }
  if (loadExtension !== undefined) {
    extensionProto.loadExtension = function (this: SqliteDatabase, path: string): void {
      throw unsupported('node:sqlite extension loading', path)
    }
  }
  const Original = originalDatabaseSync

  class VaultDatabaseSync extends Original {
    private readonly vaultPath: unknown

    constructor(path: unknown, options?: unknown) {
      if (options !== null && typeof options === 'object' && (options as { allowExtension?: unknown }).allowExtension === true) {
        throw unsupported('node:sqlite extension loading', 'sqlite')
      }
      const checked = checkSqlitePath(path, true)
      if (options === undefined) super(checked.path)
      else super(checked.path, options)
      this.vaultPath = checked.path
      try {
        checkDatabaseLocation(this)
      } catch (error) {
        try { this.close() } catch { /* ignore */ }
        throw error
      }
    }

    override open(): void {
      checkSqlitePath(this.vaultPath, true)
      super.open()
    }

    override exec(sql: string): void {
      checkSqliteSql(sql)
      super.exec(sql)
    }

    override prepare(sql: string): unknown {
      checkSqliteSql(sql)
      return super.prepare(sql)
    }
  }

  const backup = originalBackup
  const vaultBackup = async (sourceDb: unknown, destination: unknown, options?: unknown): Promise<unknown> => {
    if (sourceDb !== null && typeof sourceDb === 'object' && 'location' in sourceDb) {
      const location = (sourceDb as { location?: unknown }).location
      if (typeof location === 'function') {
        try {
          const value = (location as () => string | null).call(sourceDb)
          if (typeof value === 'string' && value !== '') checkSqlitePath(value, true)
        } catch {
          // location() throws when the database is not open; backup reports that.
        }
      }
    }
    const checked = checkSqlitePath(destination, false)
    if (options === undefined) return backup.call(loaded, sourceDb, checked.path)
    return backup.call(loaded, sourceDb, checked.path, options)
  }

  loaded.DatabaseSync = VaultDatabaseSync
  loaded.backup = vaultBackup
  // `syncBuiltinESMExports` does not refresh `node:sqlite`'s ESM namespace, so
  // redirect future ESM imports to a wrapper that re-exports the guarded CJS
  // module. Packages loaded after installVault therefore get the guard too.
  const guardUrl = `vault-sqlite:guard:${++guardGeneration}`
  const wrapperSource = [
    "const sqlite = process.getBuiltinModule('node:sqlite');",
    'export const DatabaseSync = sqlite.DatabaseSync;',
    'export const StatementSync = sqlite.StatementSync;',
    'export const Session = sqlite.Session;',
    'export const constants = sqlite.constants;',
    'export const backup = sqlite.backup;',
    'export default sqlite;',
  ].join('\n')
  esmHook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'node:sqlite') return { url: guardUrl, shortCircuit: true }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === guardUrl) return { format: 'module', source: wrapperSource, shortCircuit: true }
      return nextLoad(url, context)
    },
  })
  return () => { uninstallSqliteGuard() }
}

/** Restore the original `node:sqlite` exports. */
export function uninstallSqliteGuard(): void {
  if (esmHook !== undefined) {
    esmHook.deregister()
    esmHook = undefined
  }
  if (sqliteModule === undefined) return
  if (originalDatabaseSync !== undefined) {
    const proto = originalDatabaseSync.prototype as SqliteDatabase
    if (originalExec !== undefined) proto.exec = originalExec
    if (originalPrepare !== undefined) proto.prepare = originalPrepare
    if (originalOpen !== undefined) proto.open = originalOpen
    if (originalEnableLoadExtension !== undefined) {
      ;(proto as unknown as { enableLoadExtension: (allow: boolean) => void }).enableLoadExtension = originalEnableLoadExtension
    }
    if (originalLoadExtension !== undefined) {
      ;(proto as unknown as { loadExtension: (path: string) => void }).loadExtension = originalLoadExtension
    }
    sqliteModule.DatabaseSync = originalDatabaseSync
  }
  if (originalBackup !== undefined) sqliteModule.backup = originalBackup
  sqliteModule = undefined
  originalDatabaseSync = undefined
  originalBackup = undefined
  originalExec = undefined
  originalPrepare = undefined
  originalOpen = undefined
  originalEnableLoadExtension = undefined
  originalLoadExtension = undefined
}
