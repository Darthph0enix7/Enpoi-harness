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
  it('redirects temporary and Windows app-data roots into the folder', () => {
    expect(stickTempEnvironment('/stick/tmp', 'linux')).toEqual({
      TMPDIR: '/stick/tmp', TEMP: '/stick/tmp', TMP: '/stick/tmp',
    })
    expect(stickTempEnvironment('/stick/tmp', 'win32')).toEqual({
      TMPDIR: '/stick/tmp',
      TEMP: '/stick/tmp',
      TMP: '/stick/tmp',
      LOCALAPPDATA: '/stick/tmp/local-app-data',
      APPDATA: '/stick/tmp/app-data',
    })
  })

  it('sets the environment for children and removes the folder on exit', () => {
    const base = scratch()
    const env: NodeJS.ProcessEnv = {}
    let remove: (() => void) | undefined
    const folder = useOwnTempFolder({
      base,
      platform: 'win32',
      env,
      guard: false,
      onExit: (cleanup) => { remove = cleanup },
    })
    expect(folder.startsWith(base)).toBe(true)
    expect(env.TMPDIR).toBe(folder)
    expect(env.TEMP).toBe(folder)
    expect(env.TMP).toBe(folder)
    expect(env.LOCALAPPDATA).toBe(join(folder, 'local-app-data'))
    expect(env.APPDATA).toBe(join(folder, 'app-data'))
    expect(existsSync(env.LOCALAPPDATA!)).toBe(true)
    expect(existsSync(env.APPDATA!)).toBe(true)

    // A child started with this environment sees the redirected roots, so a
    // PowerShell startup-profile cache lands inside the folder removed at exit.
    const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(process.env.LOCALAPPDATA ?? "")'], {
      env: { ...process.env, ...env },
      encoding: 'utf8',
    })
    expect(child.status).toBe(0)
    expect(child.stdout).toBe(env.LOCALAPPDATA)

    remove?.()
    expect(existsSync(folder)).toBe(false)
  })

  it('removes a folder left by a dead earlier run', () => {
    const base = scratch()
    const stale = join(base, 'enpoi-stick-999999999-abc')
    mkdirSync(stale)
    const env: NodeJS.ProcessEnv = {}
    const folder = useOwnTempFolder({ base, platform: 'linux', env, guard: false, onExit: () => {} })
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(folder)).toBe(true)
  })
})
