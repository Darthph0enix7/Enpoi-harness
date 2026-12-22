import { describe, expect, it, vi } from 'vitest'
import {
  closeWithWindowsTreeKill,
  terminateWindowsTree,
  TreeKillStdioClientTransport,
} from '../src/transport.ts'

describe('Windows MCP stdio tree cleanup', () => {
  it('invokes taskkill /PID <pid> /T /F without a shell on win32', async () => {
    const exec = vi.fn(async () => ({ error: null }))
    await expect(terminateWindowsTree(4242, { platform: 'win32', exec })).resolves.toBe(true)
    expect(exec).toHaveBeenCalledExactlyOnceWith('taskkill', ['/PID', '4242', '/T', '/F'])
  })

  it('skips non-Windows platforms and swallowed taskkill failures', async () => {
    const exec = vi.fn(async () => ({}))
    await expect(terminateWindowsTree(42, { platform: 'linux', exec })).resolves.toBe(false)
    expect(exec).not.toHaveBeenCalled()
    await expect(terminateWindowsTree(42, {
      platform: 'win32',
      exec: async () => { throw new Error('missing taskkill') },
    })).resolves.toBe(false)
    await expect(terminateWindowsTree(0, { platform: 'win32', exec })).resolves.toBe(false)
  })

  it('runs close and tree kill together without letting a kill failure reject close', async () => {
    const events: string[] = []
    let releaseClose: (() => void) | undefined
    const closing = closeWithWindowsTreeKill(
      () => new Promise<void>((resolve) => { releaseClose = () => { events.push('close'); resolve() } }),
      77,
      {
        platform: 'win32',
        killTree: async (pid) => {
          events.push(`kill:${String(pid)}`)
          await Promise.resolve()
          return true
        },
      },
    )
    await Promise.resolve()
    expect(events).toContain('kill:77')
    releaseClose?.()
    await expect(closing).resolves.toBeUndefined()

    const failing = closeWithWindowsTreeKill(async () => { events.push('closed') }, 5, {
      platform: 'win32',
      killTree: async () => { throw new Error('boom') },
    })
    await expect(failing).resolves.toBeUndefined()
    expect(events).toContain('closed')
  })

  it('returns the tree-killing stdio transport subclass', () => {
    const transport = new TreeKillStdioClientTransport({ command: 'node', args: [] })
    expect(transport).toBeInstanceOf(TreeKillStdioClientTransport)
    expect(typeof transport.close).toBe('function')
  })
})
