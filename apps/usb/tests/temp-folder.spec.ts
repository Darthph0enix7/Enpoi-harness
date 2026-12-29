import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { stickTempEnvironment, useOwnTempFolder } from '../src/temp-folder.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stick-temp-folder-'))
  dirs.push(dir)
  return dir
}

describe('stick temporary folder', () => {
  it('redirects temporary roots into the folder', () => {
    expect(stickTempEnvironment('/stick/tmp')).toEqual({
      TMPDIR: '/stick/tmp', TEMP: '/stick/tmp', TMP: '/stick/tmp',
    })
  })

  it('sets the environment for children and removes the folder on exit', () => {
    const base = scratch()
    const env: NodeJS.ProcessEnv = {}
    let remove: (() => void) | undefined
    const folder = useOwnTempFolder({
      base,
      env,
      guard: false,
      onExit: (cleanup) => { remove = cleanup },
    })
    expect(folder.startsWith(base)).toBe(true)
    expect(env.TMPDIR).toBe(folder)
    expect(env.TEMP).toBe(folder)
    expect(env.TMP).toBe(folder)

    // A child started with this environment sees the redirected temporary root.
    const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(process.env.TEMP ?? "")'], {
      env: { ...process.env, ...env },
      encoding: 'utf8',
    })
    expect(child.status).toBe(0)
    expect(child.stdout).toBe(env.TEMP)

    remove?.()
    expect(existsSync(folder)).toBe(false)
  })

  it('removes a folder left by a dead earlier run', () => {
    const base = scratch()
    const stale = join(base, 'enpoi-stick-999999999-abc')
    mkdirSync(stale)
    const env: NodeJS.ProcessEnv = {}
    const folder = useOwnTempFolder({ base, env, guard: false, onExit: () => {} })
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(folder)).toBe(true)
  })
})
