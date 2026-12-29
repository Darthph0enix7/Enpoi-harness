/** Normal terminal closing keeps the old pty.kill behaviour; only the stick hook hard-kills the group. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TerminalRegistry, ensureSpawnHelper, terminalEnvironment } from '../src/pty.ts'

let registry: TerminalRegistry | undefined

afterEach(() => {
  vi.restoreAllMocks()
  registry?.dispose()
  registry = undefined
})

describe.skipIf(process.platform === 'win32')('terminal process termination', () => {
  it('does not signal the process group on a normal close', () => {
    ensureSpawnHelper()
    registry = new TerminalRegistry({ shell: '/bin/sh' })
    const opened = registry.open({ key: 'session:one', sessionId: 'session' })
    const kill = vi.spyOn(process, 'kill')
    registry.close('session:one', 'test')
    expect(kill).not.toHaveBeenCalledWith(-opened.pid, 'SIGKILL')
  })

  it('signals the process group only for the stick removal hook', () => {
    ensureSpawnHelper()
    registry = new TerminalRegistry({ shell: '/bin/sh' })
    const opened = registry.open({ key: 'session:one', sessionId: 'session' })
    const kill = vi.spyOn(process, 'kill')
    registry.dispose(true)
    expect(kill).toHaveBeenCalledWith(-opened.pid, 'SIGKILL')
  })

  it('removes harness identity variables from the terminal environment', () => {
    const env = terminalEnvironment({
      PATH: '/bin',
      HOME: '/home/user',
      DSH_HOME: '/stick/data/home',
      DSH_STICK_DATA_DIR: '/stick/data',
      DSH_STICK_PC_IDENTITY: 'pc-1',
      dsh_lower: 'x',
      TERM: 'dumb',
    })
    expect(env.PATH).toBe('/bin')
    expect(env.HOME).toBe('/home/user')
    expect(env.DSH_HOME).toBeUndefined()
    expect(env.DSH_STICK_DATA_DIR).toBeUndefined()
    expect(env.DSH_STICK_PC_IDENTITY).toBeUndefined()
    expect(env.dsh_lower).toBeUndefined()
    expect(env.TERM).toBe('xterm-256color')
    expect(env.COLORTERM).toBe('truecolor')
  })

  it('refuses a new terminal while the stick is finishing', () => {
    ensureSpawnHelper()
    registry = new TerminalRegistry({ shell: '/bin/sh' })
    const key = Symbol.for('dsh.stick.finishing')
    ;(globalThis as Record<symbol, unknown>)[key] = true
    try {
      expect(() => registry!.open({ key: 'session:one', sessionId: 'session' }))
        .toThrow(expect.objectContaining({ code: 'finishing' }) as Error)
    } finally {
      Reflect.deleteProperty(globalThis, key)
    }
  })
})
