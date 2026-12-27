import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { installVault, uninstallVault } from '../src/vault/fslayer.ts'

type Sqlite = typeof import('node:sqlite')

describe('vault node:sqlite guard', () => {
  let root: string
  let home: string
  let outside: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vault-sqlite-'))
    home = join(root, 'home')
    outside = join(root, 'outside')
    mkdirSync(home)
    mkdirSync(outside)
    installVault({ dataKey: randomBytes(32), homeRoot: home, caseInsensitive: false })
  })

  afterEach(() => {
    uninstallVault()
    rmSync(root, { recursive: true, force: true })
  })

  async function sqlite(): Promise<Sqlite> {
    return import('node:sqlite')
  }

  it('refuses a database below home and does not create it', async () => {
    const { DatabaseSync } = await sqlite()
    const path = join(home, 'x.sqlite')
    expect(() => {
      const db = new DatabaseSync(path)
      db.exec("create table t(a); insert into t values ('SECRET')")
      db.close()
    }).toThrow(/ENOTSUP/)
    expect(fs.existsSync(path)).toBe(false)
  })

  it('refuses URL, Buffer, NUL and non-UTF-8 paths below home', async () => {
    const { DatabaseSync } = await sqlite()
    const path = join(home, 'url.sqlite')
    expect(() => new DatabaseSync(pathToFileURL(path))).toThrow(/ENOTSUP/)
    expect(() => new DatabaseSync(Buffer.from(path))).toThrow(/ENOTSUP/)
    expect(() => new DatabaseSync(`${path}\0/../../outside`)).toThrow(/ENOTSUP/)
    expect(() => new DatabaseSync(Buffer.from([0x2f, 0xff, 0xfe]))).toThrow(/ENOTSUP/)
    expect(fs.existsSync(path)).toBe(false)
  })

  it('refuses extension loading', async () => {
    const { DatabaseSync } = await sqlite()
    expect(() => new DatabaseSync(':memory:', { allowExtension: true })).toThrow(/ENOTSUP/)
    const db = new DatabaseSync(':memory:')
    try {
      expect(() => { db.enableLoadExtension(true) }).toThrow(/ENOTSUP/)
      expect(() => { db.loadExtension('/tmp/anything') }).toThrow(/ENOTSUP/)
    } finally {
      db.close()
    }
  })

  it('keeps :memory: and databases outside home working', async () => {
    const { DatabaseSync } = await sqlite()
    const memory = new DatabaseSync(':memory:')
    try {
      memory.exec('create table t(a); insert into t values (1)')
      expect((memory.prepare('select count(*) as n from t').get() as { n: number }).n).toBe(1)
    } finally {
      memory.close()
    }
    const path = join(outside, 'ok.sqlite')
    const db = new DatabaseSync(path)
    try {
      db.exec('create table t(a); insert into t values (2)')
      expect((db.prepare('select count(*) as n from t').get() as { n: number }).n).toBe(1)
    } finally {
      db.close()
    }
    expect(fs.existsSync(path)).toBe(true)
  })

  it('refuses ATTACH below home through exec and prepare', async () => {
    const { DatabaseSync } = await sqlite()
    const db = new DatabaseSync(':memory:')
    try {
      const target = join(home, 'attached.sqlite')
      expect(() => { db.exec(`ATTACH '${target}' AS x`) }).toThrow(/ENOTSUP/)
      expect(() => db.prepare(`ATTACH '${target}' AS x`)).toThrow(/ENOTSUP/)
      expect(() => { db.exec(`ATTACH '${pathToFileURL(target).href}' AS x`) }).toThrow(/ENOTSUP/)
      expect(() => { db.exec(`ATTACH '${target}' || '' AS x`) }).toThrow(/ENOTSUP/)
      expect(fs.existsSync(target)).toBe(false)
      expect(() => { db.exec("ATTACH ':memory:' AS mem") }).not.toThrow()
    } finally {
      db.close()
    }
  })

  it('refuses VACUUM INTO below home', async () => {
    const { DatabaseSync } = await sqlite()
    const db = new DatabaseSync(':memory:')
    try {
      db.exec('create table t(a)')
      const target = join(home, 'vacuum.sqlite')
      expect(() => { db.exec(`VACUUM INTO '${target}'`) }).toThrow(/ENOTSUP/)
      expect(() => { db.exec(`VACUUM INTO '${pathToFileURL(target).href}'`) }).toThrow(/ENOTSUP/)
      expect(fs.existsSync(target)).toBe(false)
    } finally {
      db.close()
    }
  })

  it('refuses backup destinations below home', async () => {
    const { DatabaseSync, backup } = await sqlite()
    const source = new DatabaseSync(':memory:')
    try {
      source.exec('create table t(a)')
      const target = join(home, 'backup.sqlite')
      await expect(backup(source, target)).rejects.toThrow(/ENOTSUP/)
      await expect(backup(source, pathToFileURL(target))).rejects.toThrow(/ENOTSUP/)
      expect(fs.existsSync(target)).toBe(false)
      const ok = join(outside, 'backup.sqlite')
      await backup(source, ok)
      expect(fs.existsSync(ok)).toBe(true)
    } finally {
      source.close()
    }
  })

  it('refuses PRAGMA temp_store_directory and data_store_directory', async () => {
    const { DatabaseSync } = await sqlite()
    const db = new DatabaseSync(':memory:')
    try {
      expect(() => { db.exec(`PRAGMA temp_store_directory = '${home}'`) }).toThrow(/ENOTSUP/)
      expect(() => { db.exec(`PRAGMA data_store_directory = '${home}'`) }).toThrow(/ENOTSUP/)
    } finally {
      db.close()
    }
  })

  it('checks the path before opening a deferred database', async () => {
    const { DatabaseSync } = await sqlite()
    const path = join(home, 'deferred.sqlite')
    expect(() => new DatabaseSync(path, { open: false })).toThrow(/ENOTSUP/)
    expect(fs.existsSync(path)).toBe(false)
    const ok = join(outside, 'deferred.sqlite')
    const db = new DatabaseSync(ok, { open: false })
    try {
      db.open()
      db.exec('create table t(a)')
    } finally {
      db.close()
    }
    expect(fs.existsSync(ok)).toBe(true)
  })
})
