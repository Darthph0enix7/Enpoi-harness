import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { MANIFEST_NAME, listStickFiles, verifyManifest, writeManifest } from './manifest.mjs'

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function write(root: string, path: string, body: string): void {
  const full = join(root, path)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, body)
}

function stick(): string {
  const root = mkdtempSync(join(tmpdir(), 'usb-manifest-'))
  roots.push(root)
  write(root, 'app/lib/main.js', 'console.log("hi")\n')
  write(root, 'node/linux-x64/node', 'binary')
  write(root, 'start-linux.sh', '#!/bin/sh\n')
  write(root, 'data/chat.json', '{"user":true}\n')
  return root
}

describe('USB stick manifest', () => {
  it('lists every shipped file and leaves data out', () => {
    const root = stick()
    expect(listStickFiles(root)).toEqual(['app/lib/main.js', 'node/linux-x64/node', 'start-linux.sh'])
  })

  it('writes and verifies a manifest', () => {
    const root = stick()
    const manifest = writeManifest(root)
    expect(Object.keys(manifest.files)).toEqual(['app/lib/main.js', 'node/linux-x64/node', 'start-linux.sh'])
    expect(manifest.files['app/lib/main.js']?.size).toBe(18)
    const result = verifyManifest(root)
    expect(result.ok, result.errors.join('\n')).toBe(true)
    expect(result.checked).toBe(3)
  })

  it('detects a changed, missing, or extra file', () => {
    const root = stick()
    writeManifest(root)
    write(root, 'app/lib/main.js', 'console.log("ho")\n')
    expect(verifyManifest(root).errors).toContain('content differs: app/lib/main.js')
    write(root, 'app/lib/main.js', 'console.log("changed")\n')
    expect(verifyManifest(root).errors).toContain('size differs: app/lib/main.js (expected 18, found 23)')
    rmSync(join(root, 'start-linux.sh'))
    expect(verifyManifest(root).errors).toContain('missing: start-linux.sh')
    write(root, 'extra.txt', 'x')
    expect(verifyManifest(root).errors).toContain('unexpected file: extra.txt')
  })

  it('rejects metadata files and symlinks', () => {
    const root = stick()
    writeManifest(root)
    write(root, '.DS_Store', 'x')
    write(root, 'app/._main.js', 'x')
    expect(verifyManifest(root).errors).toEqual(expect.arrayContaining(['metadata file: .DS_Store', 'metadata file: app/._main.js']))
    const linked = stick()
    symlinkSync('start-linux.sh', join(linked, 'link.sh'), 'file')
    expect(() => writeManifest(linked)).toThrow(/symlink/)
  })

  it('ignores user data and filesystem system folders', () => {
    const root = stick()
    writeManifest(root)
    write(root, 'data/new-chat.json', '{}')
    write(root, 'System Volume Information/tracking.log', 'x')
    expect(verifyManifest(root).ok).toBe(true)
  })

  it('ignores macOS system folders at the root only', () => {
    const root = stick()
    writeManifest(root)
    write(root, '.fseventsd/0000000000000001', 'x')
    write(root, '.Spotlight-V100/Store-V2/index', 'x')
    expect(verifyManifest(root).ok).toBe(true)
    write(root, 'app/.fseventsd/0000000000000001', 'x')
    write(root, 'app/.Spotlight-V100/Store-V2/index', 'x')
    const result = verifyManifest(root)
    expect(result.ok).toBe(false)
    expect(result.errors).toEqual(expect.arrayContaining([
      'metadata file: app/.fseventsd/0000000000000001',
      'metadata file: app/.Spotlight-V100/Store-V2/index',
    ]))
  })

  it('runs from the command line', () => {
    const root = stick()
    const script = join(import.meta.dirname, 'manifest.mjs')
    const writeResult = spawnSync(process.execPath, [script, 'write', root], { encoding: 'utf8' })
    expect(writeResult.status, writeResult.stderr).toBe(0)
    const parsed = JSON.parse(readFileSync(join(root, MANIFEST_NAME), 'utf8')) as { formatVersion: number }
    expect(parsed.formatVersion).toBe(1)
    const verifyResult = spawnSync(process.execPath, [script, 'verify', root], { encoding: 'utf8' })
    expect(verifyResult.status, verifyResult.stderr).toBe(0)
    expect(verifyResult.stdout).toContain('verified 3 files')
    write(root, 'app/lib/main.js', 'tampered')
    const failed = spawnSync(process.execPath, [script, 'verify', root], { encoding: 'utf8' })
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain('size differs: app/lib/main.js')
  })
})
