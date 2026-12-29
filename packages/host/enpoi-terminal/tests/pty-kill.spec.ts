/** Normal terminal closing keeps the old pty.kill behaviour; only the stick hook hard-kills the group. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TerminalRegistry, ensureSpawnHelper } from '../src/pty.ts'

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
})
