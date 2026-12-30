import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { gateFatalHandlers, type FatalGateProcess } from '../src/fatal-gate.ts'

function setup(present: () => Promise<boolean>) {
  const proc = new EventEmitter()
  const fatal = vi.fn()
  const log = vi.fn()
  proc.on('unhandledRejection', fatal)
  proc.on('uncaughtException', fatal)
  gateFatalHandlers(present, log, proc as unknown as FatalGateProcess)
  return { proc, fatal, log }
}

describe('gateFatalHandlers', () => {
  it.each(['unhandledRejection', 'uncaughtException'])('holds back %s while the stick is missing', async (event) => {
    const { proc, fatal, log } = setup(() => Promise.resolve(false))
    // The app wraps the file error, so there is no error code to look at.
    const error = new Error('failed to read profile manifest: Error: ENOENT')
    proc.emit(event, error)
    await vi.waitFor(() => { expect(log).toHaveBeenCalledWith(error) })
    expect(fatal).not.toHaveBeenCalled()
  })

  it.each(['unhandledRejection', 'uncaughtException'])('passes %s on while the stick is there', async (event) => {
    const { proc, fatal, log } = setup(() => Promise.resolve(true))
    const error = new Error('bug')
    proc.emit(event, error)
    await vi.waitFor(() => { expect(fatal).toHaveBeenCalledWith(error) })
    expect(log).not.toHaveBeenCalled()
  })

  it('treats a failing check as a missing stick', async () => {
    const { proc, fatal, log } = setup(() => Promise.reject(new Error('EIO')))
    proc.emit('unhandledRejection', new Error('x'))
    await vi.waitFor(() => { expect(log).toHaveBeenCalledOnce() })
    expect(fatal).not.toHaveBeenCalled()
  })

  it('leaves Node in charge when no handler is installed', () => {
    const proc = new EventEmitter()
    gateFatalHandlers(() => Promise.resolve(true), vi.fn(), proc as unknown as FatalGateProcess)
    expect(proc.listenerCount('unhandledRejection')).toBe(0)
  })
})
