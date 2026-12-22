/**
 * Windows lifecycle wiring: `assertSafeHome` accepts the `active.json`
 * pointer (primary on Windows, no `harness/current` symlink required) and the
 * lifecycle verb delegation gate routes Windows update/repair/uninstall/clean
 * to `scripts/lifecycle/cli.mjs` while POSIX keeps `update.sh`.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { assertSafeHome, shouldDelegateLifecycle, WIN32_LIFECYCLE_COMMANDS } from '../src/bin.ts'

const dirs: string[] = []
const saved = new Map<string, string | undefined>()

function setEnv(name: string, value: string | undefined): void {
  if (!saved.has(name)) saved.set(name, process.env[name])
  if (value === undefined) Reflect.deleteProperty(process.env, name)
  else process.env[name] = value
}

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) Reflect.deleteProperty(process.env, name)
    else process.env[name] = value
  }
  saved.clear()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-safe-home-'))
  dirs.push(dir)
  return dir
}

function liveHome(): string {
  const root = scratch()
  // Realpath on macOS (/var -> /private/var) so comparisons use one spelling.
  const home = realpathSync(root)
  mkdirSync(join(home, '.dsh', 'harness', '1.0.0', 'apps', 'cli', 'lib'), { recursive: true })
  mkdirSync(join(home, '.dsh', 'profiles', 'web'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'harness', 'active.json'), JSON.stringify({ schema: 1, version: '1.0.0', dir: '1.0.0' }))
  const moduleFile = join(home, '.dsh', 'harness', '1.0.0', 'apps', 'cli', 'lib', 'bin.js')
  writeFileSync(moduleFile, '')
  setEnv('HOME', home)
  setEnv('USERPROFILE', home)
  setEnv('DSH_HOME', '')
  setEnv('DSH_ALLOW_LIVE_HOME', undefined)
  return home
}

describe('assertSafeHome', () => {
  it('allows the managed harness detected via harness/active.json without a current symlink', () => {
    const home = liveHome()
    const inside = join(home, '.dsh', 'harness', '1.0.0', 'apps', 'cli', 'lib', 'bin.js')
    expect(() => assertSafeHome(pathToFileURL(inside))).not.toThrow()
  })

  it('refuses a source checkout when only active.json marks the live home', () => {
    const root = scratch()
    const outside = join(root, 'checkout', 'apps', 'cli', 'src', 'bin.ts')
    mkdirSync(join(root, 'checkout', 'apps', 'cli', 'src'), { recursive: true })
    writeFileSync(outside, '')
    liveHome()
    expect(() => assertSafeHome(pathToFileURL(outside))).toThrow(/not the installed harness/)
  })

  it('honours DSH_HOME and DSH_ALLOW_LIVE_HOME overrides', () => {
    const root = scratch()
    const outside = join(root, 'checkout', 'bin.js')
    mkdirSync(join(root, 'checkout'), { recursive: true })
    writeFileSync(outside, '')
    liveHome()
    setEnv('DSH_ALLOW_LIVE_HOME', '1')
    expect(() => assertSafeHome(pathToFileURL(outside))).not.toThrow()
    setEnv('DSH_ALLOW_LIVE_HOME', undefined)
    setEnv('DSH_HOME', join(root, 'scratch-home'))
    expect(() => assertSafeHome(pathToFileURL(outside))).not.toThrow()
  })

  it('is a no-op when no managed install exists', () => {
    const root = scratch()
    const home = realpathSync(root)
    setEnv('HOME', home)
    setEnv('USERPROFILE', home)
    setEnv('DSH_HOME', '')
    const outside = join(root, 'checkout', 'bin.js')
    mkdirSync(join(root, 'checkout'), { recursive: true })
    writeFileSync(outside, '')
    expect(() => assertSafeHome(pathToFileURL(outside))).not.toThrow()
  })
})

describe('lifecycle delegation gate', () => {
  it('delegates update/repair/uninstall/clean only on win32', () => {
    expect([...WIN32_LIFECYCLE_COMMANDS].sort()).toEqual(['clean', 'repair', 'uninstall', 'update'])
    for (const command of ['update', 'repair', 'uninstall', 'clean']) {
      expect(shouldDelegateLifecycle(command, 'win32')).toBe(true)
      expect(shouldDelegateLifecycle(command, 'linux')).toBe(false)
      expect(shouldDelegateLifecycle(command, 'darwin')).toBe(false)
    }
    for (const command of ['service', 'worker', 'doctor', 'web', 'tui', undefined]) {
      expect(shouldDelegateLifecycle(command, 'win32')).toBe(false)
    }
  })
})
