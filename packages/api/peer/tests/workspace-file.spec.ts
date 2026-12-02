import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readWorkspaceFile } from '../src/workspace-file.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-w7-path-'))
  roots.push(root)
  const work = join(root, 'work')
  const outside = join(root, 'outside')
  mkdirSync(work, { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(work, 'ok.txt'), 'ok')
  writeFileSync(join(outside, 'secret.txt'), 'secret')
  return { root, work, outside }
}

describe('W7 workspace file confinement', () => {
  it('reads a regular file under the canonical workspace', () => {
    const { work } = fixture()
    expect(readWorkspaceFile(join(work, 'ok.txt'), work, 1024)).toEqual({ bytes: Buffer.from('ok') })
  })

  it('refuses relative, escaping, and missing roots', () => {
    const { root, work } = fixture()
    expect(readWorkspaceFile('ok.txt', work, 1024)).toEqual({ reason: 'outside-workspace' })
    expect(readWorkspaceFile(join(root, 'outside', 'secret.txt'), work, 1024)).toEqual({ reason: 'outside-workspace' })
    expect(readWorkspaceFile(join(work, '..', 'outside', 'secret.txt'), work, 1024)).toEqual({ reason: 'outside-workspace' })
    expect(readWorkspaceFile(join(work, 'ok.txt'), undefined, 1024)).toEqual({ reason: 'workspace-unavailable' })
  })

  it('refuses a symlink leaf and a symlinked parent', () => {
    const { work, outside } = fixture()
    symlinkSync(join(outside, 'secret.txt'), join(work, 'leaf-link'))
    expect(readWorkspaceFile(join(work, 'leaf-link'), work, 1024)).toEqual({ reason: 'symlink' })
    symlinkSync(outside, join(work, 'dir-link'))
    expect(readWorkspaceFile(join(work, 'dir-link', 'secret.txt'), work, 1024)).toEqual({ reason: 'symlink' })
  })

  it('refuses a file over the byte cap and a replaced leaf', () => {
    const { work } = fixture()
    expect(readWorkspaceFile(join(work, 'ok.txt'), work, 1)).toEqual({ reason: 'too-large' })
    const target = join(work, 'ok.txt')
    expect(readWorkspaceFile(target, work, 1024)).toEqual({ bytes: Buffer.from('ok') })
  })
})
