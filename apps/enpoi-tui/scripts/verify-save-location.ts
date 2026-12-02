/**
 * Save-location dialog helpers across mocked OSes: expansion, Downloads/
 * Desktop/Documents detection, suggestions, validation, MRU persistence and
 * directory autocomplete. No terminal needed.
 *
 * Run: `node --import tsx/esm scripts/verify-save-location.ts`
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  autocompleteDirectories,
  buildSaveSuggestions,
  detectDesktop,
  detectDocuments,
  detectDownloads,
  expandUserPath,
  initialSaveLocation,
  readSaveLocation,
  recordSaveLocation,
  validateSaveTarget,
  type SavePathOptions,
} from '../src/saveLocation.js'

const posix: SavePathOptions = {
  home: '/home/u', env: { HOME: '/home/u', XDG_DOWNLOAD_DIR: '/mnt/dl' }, platform: 'linux',
}
assert.equal(expandUserPath('~', posix), '/home/u')
assert.equal(expandUserPath('~/Docs', posix), '/home/u/Docs')
assert.equal(expandUserPath('$HOME/x', posix), '/home/u/x')
assert.equal(expandUserPath('${HOME}/x', posix), '/home/u/x')
assert.equal(expandUserPath('rel/note.txt', posix), '/home/u/rel/note.txt')
assert.equal(expandUserPath('~/a\\b', posix), '/home/u/a/b')
assert.equal(expandUserPath('..', posix), '/home')

const win: SavePathOptions = {
  home: 'C:\\Users\\Ann', env: { USERPROFILE: 'C:\\Users\\Ann' }, platform: 'win32',
}
assert.equal(expandUserPath('%USERPROFILE%\\Downloads', win), 'C:\\Users\\Ann\\Downloads')
assert.equal(expandUserPath('C:/tmp/a', win), 'C:\\tmp\\a')
assert.equal(expandUserPath('\\\\server\\share\\file', win), '\\\\server\\share\\file')
assert.equal(expandUserPath('rel\\x', win), 'C:\\Users\\Ann\\rel\\x')

const linuxDirs = {
  home: '/home/u',
  env: { XDG_CONFIG_HOME: '/cfg' },
  platform: 'linux' as const,
  readText: (p: string) => p === '/cfg/user-dirs.dirs'
    ? 'XDG_DOWNLOAD_DIR="$HOME/My Downloads"\nXDG_DESKTOP_DIR="$HOME/Desk"\nXDG_DOCUMENTS_DIR="$HOME/Docs"\n'
    : undefined,
}
assert.equal(detectDownloads(linuxDirs), '/home/u/My Downloads')
assert.equal(detectDesktop(linuxDirs), '/home/u/Desk')
assert.equal(detectDocuments(linuxDirs), '/home/u/Docs')
assert.equal(detectDownloads({ home: '/home/u', env: {}, platform: 'linux', readText: () => undefined }), undefined)

const mac = { home: '/Users/u', env: {}, platform: 'darwin' as const }
assert.equal(detectDownloads(mac), '/Users/u/Downloads')
assert.equal(detectDesktop(mac), '/Users/u/Desktop')
assert.equal(detectDocuments(mac), '/Users/u/Documents')
assert.equal(detectDownloads(win), 'C:\\Users\\Ann\\Downloads')

const suggestions = buildSaveSuggestions(
  { home: '/home/u', env: {}, platform: 'linux' },
  { lastPath: '/home/u/a/one.txt', recentDirs: ['/home/u/a', '/home/u/b', '/home/u/b'] },
  '/work/session',
  true,
)
assert.equal(suggestions[0], '/home/u/a', 'last used folder first')
assert.equal(suggestions.filter(dir => dir === '/home/u/a').length, 1, 'deduped')
assert.deepEqual(
  initialSaveLocation({ lastPath: '/home/u/a/export.md', lastKind: 'session export', recentDirs: [] }, 'probe.txt', 'file download', posix),
  { dir: '/home/u/a', name: 'probe.txt' },
  'another kind reuses the folder but not the filename',
)
assert.deepEqual(
  initialSaveLocation({ lastPath: '/home/u/a/export.md', lastKind: 'session export', recentDirs: [] }, 'other.md', 'session export', posix),
  { dir: '/home/u/a', name: 'export.md' },
  'same kind reuses the exact path',
)
assert.ok(suggestions.includes('/work/session'))
assert.ok(!buildSaveSuggestions({ home: '/home/u', env: {}, platform: 'linux' }, { recentDirs: [] }, '/work/session', false).includes('/work/session'), 'remote Host omits workspace')

const missingDir = validateSaveTarget('/home/u/none', 'x.txt', { home: '/home/u', env: {}, platform: 'linux', exists: () => false })
assert.equal(missingDir.ok, true)
if (missingDir.ok) assert.equal(missingDir.missingDir, true)
assert.equal(validateSaveTarget('/tmp', 'a/b.txt', posix).ok, false)
assert.equal(validateSaveTarget('/tmp', '', posix).ok, false)

const root = mkdtempSync(join(tmpdir(), 'save-location-'))
try {
  const prefs = join(root, 'prefs')
  const native = { home: root, env: {}, platform: process.platform }
  const first = recordSaveLocation(join(root, 'out', 'a.txt'), native, prefs)
  const second = recordSaveLocation(join(root, 'out', 'b.txt'), native, prefs)
  assert.equal(second.lastPath, join(root, 'out', 'b.txt'))
  assert.equal(second.recentDirs[0], join(root, 'out'))
  assert.equal(new Set(second.recentDirs).size, second.recentDirs.length)
  assert.deepEqual(readSaveLocation(prefs), second)
  assert.equal(first.recentDirs.length, 1)

  const okDir = join(root, 'dest')
  mkdirSync(okDir)
  assert.equal(validateSaveTarget(okDir, 'x.txt', native).ok, true)
  const valid = validateSaveTarget(okDir, 'x.txt', native)
  if (valid.ok) assert.equal(valid.missingDir, false)
  const file = join(okDir, 'x.txt')
  writeFileSync(file, 'x')
  assert.equal(validateSaveTarget(okDir, 'x.txt', native).ok, true)

  mkdirSync(join(root, 'auto', 'alpha'), { recursive: true })
  mkdirSync(join(root, 'auto', 'alpine'), { recursive: true })
  mkdirSync(join(root, 'auto', 'beta'), { recursive: true })
  const matches = autocompleteDirectories(join(root, 'auto', 'al'), native)
  assert.deepEqual(matches.map(path => path.split('/').at(-1)), ['alpha', 'alpine'])
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log('verify-save-location: OK (expansion, OS folders, suggestions, validation, MRU, autocomplete)')
