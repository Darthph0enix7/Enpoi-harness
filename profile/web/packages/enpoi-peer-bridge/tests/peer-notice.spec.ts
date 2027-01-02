/** Remote-work notices reach the calling Agent like other background results. */
import { describe, expect, it, vi } from 'vitest'
import { placePeerNotice } from '../src/index.ts'

describe('placePeerNotice', () => {
  it.each([
    ['running', 'steer'],
    ['idle', 'followup'],
  ] as const)('hands a %s Agent the notice through %s, never as typed input', (status, method) => {
    const agent = { status, steer: vi.fn(), followup: vi.fn(), send: vi.fn() }
    placePeerNotice(agent as never, 'remote turn completed\nthe answer')
    expect(agent[method]).toHaveBeenCalledOnce()
    expect(agent[method === 'steer' ? 'followup' : 'steer']).not.toHaveBeenCalled()
    expect(agent.send).not.toHaveBeenCalled()
    expect(agent[method].mock.calls[0]![0]).toMatchObject({
      content: [{ type: 'text', text: 'remote turn completed\nthe answer' }],
      source: { kind: 'enpoi-peer-notice', form: 'notice', summary: 'remote turn completed' },
    })
  })
})
