import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { terminalStartCommand } from '../src/start-command.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

it('starts the launcher from a path with spaces and passes arguments unchanged', () => {
  const root = mkdtempSync(join(tmpdir(), 'stick start '))
  dirs.push(root)
  mkdirSync(join(root, 'app', 'lib'), { recursive: true })
  writeFileSync(join(root, 'app', 'lib', 'main.js'), 'console.log(JSON.stringify(process.argv.slice(2)))')
  const args = ['--resume', 'a b', '$HOME & more']
  const start = terminalStartCommand({ node: process.execPath, stickRoot: root, dataDir: join(root, 'data'), args })
  const result = spawnSync(start.command, [...start.args], { encoding: 'utf8' })
  expect(JSON.parse(result.stdout)).toEqual(['--data', join(root, 'data'), '--terminal', '--', ...args])
})
