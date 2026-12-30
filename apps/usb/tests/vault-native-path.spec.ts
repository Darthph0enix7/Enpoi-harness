import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { origFs } from '../src/vault/originals.ts'
import { installVault, uninstallVault } from '../src/vault/fslayer.ts'
import { isWindowsPipe, stripNamespace } from '../src/vault/fslayer-path.ts'

const nativePath = (): ((path: string) => string) | undefined =>
  (globalThis as Record<symbol, unknown>)[Symbol.for('dsh.vault.nativePath')] as ((path: string) => string) | undefined

describe('direct Windows system calls and the encrypted folder', () => {
  let root: string
  beforeEach(() => {
    root = origFs.realpathSync(origFs.mkdtempSync(join(tmpdir(), 'vault-native-')))
    installVault({ dataKey: randomBytes(32), homeRoot: root, caseInsensitive: false })
  })
  afterEach(() => {
    uninstallVault()
    origFs.rmSync(root, { recursive: true, force: true })
  })

  it('treats the long spelling of a Windows path as the same path', () => {
    expect(stripNamespace('\\\\?\\U:\\data\\home', true)).toBe('U:\\data\\home')
    expect(stripNamespace('\\\\?\\UNC\\pc\\share\\x', true)).toBe('\\\\pc\\share\\x')
    expect(stripNamespace('U:\\data', true)).toBe('U:\\data')
    expect(stripNamespace('\\\\?\\U:\\data', false)).toBe('\\\\?\\U:\\data')
  })

  it('finds a chat again after a move that bypassed the encrypted layer', async () => {
    const dir = join(root, 'sessions', '--secret-project--', 'session-1')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'log.tmp'), 'hello chat')
    const map = nativePath()!
    origFs.renameSync(map(join(dir, 'log.tmp')), map(join(dir, 'log')))
    expect(await readFile(join(dir, 'log'), 'utf8')).toBe('hello chat')
    const names = origFs.readdirSync(join(root, 'sessions'))
    expect(names).toHaveLength(1)
    expect(names[0]).toMatch(/^[0-9a-f]{64}$/)
  })

  it('leaves other paths alone and ends with the layer', () => {
    const outside = join(tmpdir(), 'elsewhere.txt')
    expect(nativePath()!(outside)).toBe(outside)
    uninstallVault()
    expect(nativePath()).toBeUndefined()
  })
})

describe('Windows pipes', () => {
  it('recognizes pipe names without touching them, and nothing else', () => {
    expect(isWindowsPipe('\\\\.\\pipe\\conpty-1-in', true)).toBe(true)
    expect(isWindowsPipe('\\\\?\\pipe\\conpty-1-in', true)).toBe(true)
    expect(isWindowsPipe('\\\\.\\pipe\\..\\U:\\data\\home', true)).toBe(false)
    expect(isWindowsPipe('\\\\.\\U:\\data\\home', true)).toBe(false)
    expect(isWindowsPipe('U:\\data\\pipe\\x', true)).toBe(false)
    expect(isWindowsPipe('\\\\.\\pipe\\conpty-1-in', false)).toBe(false)
  })
})
