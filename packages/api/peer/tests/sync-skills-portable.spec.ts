import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isPortableWindowsName, writeSkillTree } from '../src/connections/sync/skills.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sync-skills-portable-'))
  roots.push(dir)
  return dir
}
const tree = (name: string, files: string[], flat = false) => ({
  name,
  flat,
  files: files.map(path => ({ path, encoding: 'utf8' as const, data: 'x', hash: '0', size: 1 })),
})

describe('portable skill sync names', () => {
  it('rejects Windows reserved names, ADS colons, trailing dots/spaces and backslashes', () => {
    for (const bad of ['', '.', '..', 'CON', 'con.txt', 'NUL', 'COM1', 'LPT9.log', 'a:b', 'name.', 'name ', 'a\\b', 'a/b', 'bad<name']) {
      expect(isPortableWindowsName(bad), JSON.stringify(bad)).toBe(false)
    }
    for (const good of ['CONx', 'name', 'a-b_c.md', 'COM10']) expect(isPortableWindowsName(good), good).toBe(true)
  })

  it('sanitizes reserved skill names and rejects non-portable tree paths', () => {
    const dir = root()
    writeSkillTree(dir, tree('CON', ['SKILL.md']))
    expect(() => writeSkillTree(dir, tree('other', ['a:b.md']))).toThrow('invalid skill path')
    expect(() => writeSkillTree(dir, tree('other', ['file.']))).toThrow('invalid skill path')
    expect(() => writeSkillTree(dir, tree('other', ['nested/NUL/SKILL.md']))).toThrow('invalid skill path')
  })

  it('refuses case-insensitive file and skill-name collisions', () => {
    const dir = root()
    expect(() => writeSkillTree(dir, tree('dup', ['A.md', 'a.md']))).toThrow('collides case-insensitively')
    expect(() => writeSkillTree(dir, tree('dup2', ['Dir/file.md', 'dir']))).toThrow('collides')
    writeSkillTree(dir, tree('SkillOne', ['SKILL.md']))
    expect(() => writeSkillTree(dir, tree('skillone', ['SKILL.md']))).toThrow('collides case-insensitively')
  })
})
