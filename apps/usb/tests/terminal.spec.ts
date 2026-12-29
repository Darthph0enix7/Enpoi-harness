import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readHostUrl, resolveTuiBin, runTerminal, tuiEnvironment, waitForHostUrl } from '../src/terminal.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stick-terminal-'))
  dirs.push(dir)
  return dir
}

function fakeChild(): EventEmitter & { exitCode: number | null; signalCode: NodeJS.Signals | null; kill: () => void } {
  const child = new EventEmitter() as EventEmitter & { exitCode: number | null; signalCode: NodeJS.Signals | null; kill: () => void }
  child.exitCode = null
  child.signalCode = null
  child.kill = () => { child.signalCode = 'SIGTERM' }
  return child
}

describe('stick terminal UI', () => {
  it('finds the TUI in the stick layout and in a source checkout', () => {
    const root = scratch()
    const stick = join(root, 'app')
    mkdirSync(join(stick, 'tui', 'bin'), { recursive: true })
    writeFileSync(join(stick, 'tui', 'bin', 'dsh-tui.js'), '')
    expect(resolveTuiBin(stick)).toBe(join(stick, 'tui', 'bin', 'dsh-tui.js'))

    const checkout = join(root, 'apps', 'usb')
    mkdirSync(join(root, 'apps', 'enpoi-tui', 'bin'), { recursive: true })
    writeFileSync(join(root, 'apps', 'enpoi-tui', 'bin', 'dsh-tui.js'), '')
    expect(resolveTuiBin(checkout)).toBe(join(root, 'apps', 'enpoi-tui', 'bin', 'dsh-tui.js'))
  })

  it('gives the TUI the host URL and keeps its writable roots in the stick temp folder', () => {
    const tempFolder = join(scratch(), 'enpoi-stick-1-abc')
    const env = tuiEnvironment({
      base: { PATH: '/bin', DSH_STICK_DATA_DIR: '/stick/data', DSH_STICK_PC_IDENTITY: 'pc-1', DSH_HOME: '/stick/data/home' },
      hostUrl: 'http://127.0.0.1:1234/?token=launch-token',
      tempFolder,
      workspace: '/work/project',
    })
    expect(env.ENPOI_HOST_URL).toBe('http://127.0.0.1:1234/?token=launch-token')
    expect(env.DSH_STICK_DATA_DIR).toBeUndefined()
    expect(env.DSH_STICK_PC_IDENTITY).toBeUndefined()
    expect(env.HOME).toBe(join(tempFolder, 'tui-home'))
    expect(env.USERPROFILE).toBe(join(tempFolder, 'tui-home'))
    expect(env.APPDATA).toBe(join(tempFolder, 'tui-home', 'AppData', 'Roaming'))
    expect(env.LOCALAPPDATA).toBe(join(tempFolder, 'tui-home', 'AppData', 'Local'))
    expect(env.DSH_HOME).toBe(join(tempFolder, 'tui-home', '.dsh'))
    expect(env.DSH_TUI_WORKSPACE_TARGET).toBe('/work/project')
    // The vault password and data key are never part of the child environment.
    expect(Object.keys(env).some(name => /PASSWORD|DATA_KEY|VAULT/i.test(name))).toBe(false)
  })

  it('reads the host URL from the attach record and waits for it', async () => {
    const home = scratch()
    expect(readHostUrl(home)).toBeUndefined()
    mkdirSync(join(home, 'state'), { recursive: true })
    writeFileSync(join(home, 'state', 'web-url.json'), JSON.stringify({ url: 'http://127.0.0.1:4321/?token=t' }))
    expect(readHostUrl(home)).toBe('http://127.0.0.1:4321/?token=t')
    expect(await waitForHostUrl(home, { pollMs: 1, timeoutMs: 100 })).toBe('http://127.0.0.1:4321/?token=t')
  })

  it('spawns the TUI with the host URL, redirected home, and forwarded arguments', async () => {
    const root = scratch()
    const appRoot = join(root, 'app')
    const home = join(appRoot, 'data', 'home')
    const tempFolder = join(root, 'temp', 'enpoi-stick-1-abc')
    mkdirSync(join(appRoot, 'tui', 'bin'), { recursive: true })
    mkdirSync(join(home, 'state'), { recursive: true })
    writeFileSync(join(appRoot, 'tui', 'bin', 'dsh-tui.js'), '')
    writeFileSync(join(home, 'state', 'web-url.json'), JSON.stringify({ url: 'http://127.0.0.1:5555/?token=abc' }))
    const calls: { command: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = []
    const child = fakeChild()
    const code = await runTerminal({
      appRoot,
      home,
      tempFolder,
      workspace: '/work/project',
      args: ['--resume', 'session-1'],
      env: { PATH: '/bin', DSH_STICK_DATA_DIR: '/stick/data' },
      spawn: (command, args, options) => {
        calls.push({ command, args, env: options.env })
        queueMicrotask(() => { child.exitCode = 0; child.emit('exit', 0, null) })
        return child as never
      },
    })
    expect(code).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe(process.execPath)
    expect(calls[0]!.args).toEqual([join(appRoot, 'tui', 'bin', 'dsh-tui.js'), '--resume', 'session-1'])
    expect(calls[0]!.env.ENPOI_HOST_URL).toBe('http://127.0.0.1:5555/?token=abc')
    expect(calls[0]!.env.HOME).toBe(join(tempFolder, 'tui-home'))
    expect(calls[0]!.env.DSH_STICK_DATA_DIR).toBeUndefined()
    expect(existsSync(join(tempFolder, 'tui-home', '.dsh'))).toBe(true)
  })
})
