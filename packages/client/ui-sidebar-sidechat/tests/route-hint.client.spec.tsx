// @vitest-environment jsdom
/** The picker says when a non-free group is reduced to its first model. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

const SESSION = 'route-hint-session' as SessionId

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.resetModules()
})

describe('route hint', () => {
  it('shows the first model a non-free group will send', async () => {
    localStorage.setItem('dsh_model_groups_v1', JSON.stringify([{
      id: 'stable', label: 'Stable', members: [{ provider: 'first-provider', model: 'first-model' }], selectors: [], disabled: false,
    }]))
    localStorage.setItem(`dsh_side_chat_route_v1:${SESSION}`, JSON.stringify({ provider: '', model: '', chain: 'stable' }))
    vi.resetModules()
    const { SideChatBody } = await import('../src/client/SideChatBody.tsx')
    const { en } = await import('../src/client/locales.ts')
    const props = {
      sessionId: SESSION,
      t: makeTranslate(en),
      face: {
        ask: vi.fn(),
        threads: vi.fn(async () => ({ ok: true as const, value: [] })),
        stop: vi.fn(),
        close: vi.fn(),
      },
      modelDirectoryFor: () => undefined,
      modelT: (key: string) => key,
      useAccess: () => true,
    } as unknown as Parameters<typeof SideChatBody>[0]
    const view = render(<SideChatBody {...props} />)
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-route-hint]')).not.toBeNull() })
    expect(view.container.querySelector('[data-side-chat-route-hint]')?.textContent)
      .toBe('Group Stable uses only its first model: first-provider/first-model')
  })
})
