/** Loader-mounted harness packages are projected into a bare profile checkout. */
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'profile-release-links.mjs')
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function packageAt(harness: string, group: string, name: string, pkgName: string): string {
  const dir = join(harness, 'packages', group, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: pkgName }))
  return realpathSync(dir)
}

it('projects a profile workspace dependency for declaration producers', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-profile-links-'))
  roots.push(root)
  const harness = join(root, 'harness')
  mkdirSync(join(harness, 'packages'), { recursive: true })
  const profile = join(root, 'profile', 'web')
  const contracts = join(profile, 'packages', 'enpoi-contracts')
  mkdirSync(contracts, { recursive: true })
  writeFileSync(join(contracts, 'package.json'), JSON.stringify({ name: 'dsh-enpoi-contracts' }))
  const producer = join(profile, 'packages', 'enpoi-whiteboard')
  mkdirSync(join(producer, 'src'), { recursive: true })
  writeFileSync(join(producer, 'package.json'), JSON.stringify({
    name: 'dsh-enpoi-whiteboard',
    dependencies: { 'dsh-enpoi-contracts': 'workspace:*' },
  }))
  writeFileSync(join(producer, 'src', 'index.ts'), "import 'dsh-enpoi-contracts'\n")

  execFileSync(process.execPath, [SCRIPT, profile, harness], { stdio: 'pipe' })

  const link = join(profile, 'node_modules', 'dsh-enpoi-contracts')
  expect(lstatSync(link).isSymbolicLink()).toBe(true)
  expect(realpathSync(link)).toBe(realpathSync(contracts))
})

it('projects a harness package mounted by name in the loader patch', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-profile-links-'))
  roots.push(root)
  const harness = join(root, 'harness')
  const packageDir = packageAt(harness, 'context', 'recall', '@deepseek-ai/dsh-context-recall')
  const profile = join(root, 'profile', 'web')
  mkdirSync(join(profile, 'packages'), { recursive: true })
  writeFileSync(join(profile, 'cordis.patch.yml'), [
    '- id: context.recall',
    "  name: '@deepseek-ai/dsh-context-recall'",
    '  config:',
    '    enabled: true',
    '',
  ].join('\n'))

  execFileSync(process.execPath, [SCRIPT, profile, harness], { stdio: 'pipe' })

  const link = join(profile, 'node_modules', '@deepseek-ai', 'dsh-context-recall')
  expect(lstatSync(link).isSymbolicLink()).toBe(true)
  expect(realpathSync(link)).toBe(packageDir)
})
