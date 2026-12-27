import { afterEach, expect, it } from 'vitest'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { installVault } from '../src/vault/fslayer.ts'
import { clearCache } from '../src/vault/record.ts'

let off: (() => void) | undefined
afterEach(() => { off?.(); off = undefined })
function setup(): string {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'vault-review-')))
  const home = join(root, 'home'); fs.mkdirSync(home)
  off = installVault({ dataKey: randomBytes(32), homeRoot: home, caseInsensitive: false })
  return home
}
it('two append handles stay consistent after the index cache was emptied', async () => {
  const f = join(setup(), 'log')
  const a = await fsp.open(f, 'a'); await a.appendFile('one\n')
  clearCache()
  const b = await fsp.open(f, 'a'); await b.appendFile('two\n')
  await a.appendFile('three\n')
  await a.close(); await b.close()
  expect(fs.readFileSync(f, 'utf8')).toBe('one\ntwo\nthree\n')
})
it('a reader sees growth after the index cache was emptied', async () => {
  const f = join(setup(), 'log')
  fs.writeFileSync(f, 'one\n')
  const r = await fsp.open(f, 'r'); await r.read(Buffer.alloc(4), 0, 4, 0)
  clearCache(); fs.appendFileSync(f, 'two\n')
  const b = Buffer.alloc(8); const { bytesRead } = await r.read(b, 0, 8, 0); await r.close()
  expect(b.subarray(0, bytesRead).toString()).toBe('one\ntwo\n')
})
it('a stream from an open handle ends', async () => {
  const f = join(setup(), 'x'); fs.writeFileSync(f, 'hello')
  const h = await fsp.open(f, 'r'); let out = ''
  await Promise.race([(async () => { for await (const c of h.createReadStream()) out += String(c) })(), new Promise((_, no) => setTimeout(() => no(new Error('hangs')), 1500))])
  await h.close().catch(() => {})
  expect(out).toBe('hello')
})
it('a database below home is refused', () => {
  const f = join(setup(), 'x.sqlite')
  expect(() => { const d = new DatabaseSync(f); d.exec("create table t(a); insert into t values ('SECRET')"); d.close() }).toThrow()
})
it('a project folder with a damaged name file is not listed under an empty name', () => {
  const home = setup(); fs.mkdirSync(join(home, 'sessions', '--p--', 's1'), { recursive: true })
  fs.writeFileSync(join(home, 'sessions', '--p--', 's1', 'log'), 'x')
  off!(); off = undefined
  const dir = join(home, 'sessions', fs.readdirSync(join(home, 'sessions'))[0]!)
  fs.truncateSync(join(dir, '.name'), 0)
  off = installVault({ dataKey: randomBytes(32), homeRoot: home, caseInsensitive: false })
  const names = fs.readdirSync(join(home, 'sessions'))
  expect(names).toHaveLength(1); expect(names[0]).not.toBe('')
  expect(fs.existsSync(join(home, 'sessions', names[0]!, 's1'))).toBe(true)
})
