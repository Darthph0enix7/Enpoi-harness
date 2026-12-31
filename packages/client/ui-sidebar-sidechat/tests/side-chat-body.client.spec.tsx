// @vitest-environment jsdom
/** The side chat panel over a scripted Remote face and the shared model picker. */
import { StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SideChatAnswer, SideChatThreadView, SideChatTurnView } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SideChatFace, SideChatModelDirectory } from '../src/client/face.ts'
import { FREE_ROUTE } from '../src/client/face.ts'
import { SIDE_CHAT_POLL_MS, SideChatBody, type SideChatBodyProps } from '../src/client/SideChatBody.tsx'
import { SIDE_CHAT_ERROR_KEYS, sideChatErrorKey } from '../src/client/errors.ts'
import { en } from '../src/client/locales.ts'

const SESSION = 'side-chat-session' as SessionId
const t = makeTranslate(en)

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function answer(overrides: Partial<SideChatAnswer> = {}): SideChatAnswer {
  return {
    threadId: 'thread-1',
    answer: 'the answer',
    provider: 'free-provider',
    model: 'free-model',
    asOfSeq: 3,
    asOf: 1_700_000_000_000,
    running: false,
    truncated: false,
    ...overrides,
  }
}

function turn(overrides: Omit<Partial<SideChatTurnView>, 'answer'> & { answer?: string | undefined } = {}): SideChatTurnView {
  const base: SideChatTurnView = {
    question: 'first question',
    answer: 'first answer',
    provider: 'free-provider',
    model: 'free-model',
    asOfSeq: 3,
    asOf: 1_700_000_000_000,
    truncated: false,
    time: 1_700_000_000_000,
    running: false,
  }
  const merged = { ...base, ...overrides } as SideChatTurnView
  if ('answer' in overrides && overrides.answer === undefined) {
    const { answer: _answer, ...rest } = merged
    return rest
  }
  return merged
}

function thread(overrides: Omit<Partial<SideChatThreadView>, 'answer'> & { answer?: string | undefined } = {}): SideChatThreadView {
  const base: SideChatThreadView = {
    threadId: 'thread-1',
    sessionId: SESSION,
    question: 'first question',
    answer: 'first answer',
    provider: 'free-provider',
    model: 'free-model',
    asOfSeq: 3,
    asOf: 1_700_000_000_000,
    running: false,
    truncated: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    turns: [turn()],
  }
  const merged = { ...base, ...overrides } as SideChatThreadView
  if ('answer' in overrides && overrides.answer === undefined) {
    const { answer: _answer, ...rest } = merged
    return rest
  }
  return merged
}

function fakeDirectory(): SideChatModelDirectory & { load: ReturnType<typeof vi.fn> } {
  const store = createSnapshotStore({
    current: null,
    routable: null,
    groups: [],
    failures: [],
    status: 'ready' as const,
    pending: null,
    error: null,
  })
  return { store, load: vi.fn(async () => undefined) }
}

function mount(options: {
  readonly face?: Partial<SideChatFace>
  readonly threads?: readonly SideChatThreadView[]
  readonly directory?: SideChatModelDirectory
  readonly allowed?: boolean
  readonly sessionId?: SessionId
} = {}) {
  const ask = vi.fn(async () => ({ ok: true as const, value: answer() }))
  const threads = vi.fn(async () => ({ ok: true as const, value: options.threads ?? [] }))
  const stop = vi.fn(async () => ({ ok: true as const, value: true }))
  const close = vi.fn(async () => ({ ok: true as const, value: true }))
  const face: SideChatFace = {
    ask,
    threads,
    stop,
    close,
    ...options.face,
  }
  const mocks = { ask, threads, stop, close }
  const props = {
    sessionId: options.sessionId ?? SESSION,
    t,
    face,
    modelDirectoryFor: () => options.directory,
    modelT: (key: string) => key,
    useAccess: () => options.allowed ?? true,
  } as unknown as SideChatBodyProps
  const view = render(<SideChatBody {...props} />)
  return { view, face, props, mocks }
}

describe('SideChatBody', () => {
  it('shows the current thread turns with model, as-of point, and truncated/failed/stopped states', async () => {
    const threads = [thread({
      turns: [
        turn({ truncated: true }),
        turn({ question: 'failed question', answer: undefined, error: 'boom', errorCode: 'side-chat/failed', asOfSeq: 4 }),
        turn({ question: 'stopped question', answer: undefined, error: 'Side chat was stopped.', errorCode: 'side-chat/stopped', asOfSeq: 5 }),
      ],
    })]
    const { view } = mount({ threads })
    await waitFor(() => { expect(view.container.querySelectorAll('[data-side-chat-turn]')).toHaveLength(3) })
    expect(view.container.querySelector('[data-side-chat-switcher-button]')?.textContent).toContain('first question')
    expect(view.container.textContent).not.toContain('Current thread')
    const turns = [...view.container.querySelectorAll('[data-side-chat-turn]')]
    expect(turns[0]?.textContent).toContain('first answer')
    expect(turns[0]?.textContent).toContain('Model: free-provider/free-model')
    expect(turns[0]?.querySelector('[data-side-chat-asof]')?.getAttribute('title')).toContain('event 3')
    expect(turns[0]?.querySelector('[data-side-chat-asof]')?.textContent).not.toContain('event 3')
    expect(turns[0]?.querySelector('[data-side-chat-badge="truncated"]')?.textContent).toBe(en['turn.truncated'])
    expect(turns[1]?.querySelector('[data-side-chat-badge="failed"]')?.textContent).toBe(en['turn.failed'])
    expect(turns[1]?.textContent).toContain('The side chat failed: boom')
    expect(turns[2]?.querySelector('[data-side-chat-badge="stopped"]')?.textContent).toBe(en['turn.stopped'])
    expect(turns[2]?.textContent).toContain('The answer was stopped.')
  })

  it('ignores an ask that settles after the panel switched sessions', async () => {
    const pending = deferred<{ ok: true; value: SideChatAnswer }>()
    const ask = vi.fn(() => pending.promise)
    const threads = vi.fn(async (sessionId: SessionId) => ({
      ok: true as const,
      value: sessionId === SESSION
        ? [thread()]
        : [thread({ threadId: 'thread-b', sessionId: 'session-b', question: 'B question', turns: [turn({ question: 'B question', answer: 'B answer' })] })],
    }))
    const { view, props } = mount({ face: { ask, threads } })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-turn]')).not.toBeNull() })
    const input = view.container.querySelector<HTMLTextAreaElement>('[data-side-chat-input]')!
    fireEvent.change(input, { target: { value: 'question A' } })
    fireEvent.click(view.container.querySelector('[data-side-chat-send]')!)
    await waitFor(() => { expect(ask).toHaveBeenCalledTimes(1) })
    const propsB = { ...props, sessionId: 'session-b' as SessionId } as SideChatBodyProps
    view.rerender(<SideChatBody {...propsB} />)
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-question]')?.textContent).toBe('B question') })
    const inputB = view.container.querySelector<HTMLTextAreaElement>('[data-side-chat-input]')!
    fireEvent.change(inputB, { target: { value: 'draft B' } })
    await act(async () => { pending.resolve({ ok: true, value: answer({ threadId: 'thread-1' }) }) })
    await waitFor(() => { expect(inputB.value).toBe('draft B') })
    expect(view.container.querySelector('[data-side-chat-error]')).toBeNull()
    expect(view.container.querySelector('[data-side-chat-question]')?.textContent).toBe('B question')
  })

  it('keeps the user on a new thread when the previous ask settles', async () => {
    const pending = deferred<{ ok: true; value: SideChatAnswer }>()
    const ask = vi.fn(() => pending.promise)
    const threads = vi.fn(async () => ({
      ok: true as const,
      value: [thread({ threadId: 'thread-1', turns: [turn({ question: 'old question', answer: 'old answer' })] })],
    }))
    const { view } = mount({ face: { ask, threads } })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-turn]')).not.toBeNull() })
    const input = view.container.querySelector<HTMLTextAreaElement>('[data-side-chat-input]')!
    fireEvent.change(input, { target: { value: 'running question' } })
    fireEvent.click(view.container.querySelector('[data-side-chat-send]')!)
    await waitFor(() => { expect(ask).toHaveBeenCalledTimes(1) })
    fireEvent.click(view.container.querySelector('[data-side-chat-new]')!)
    expect(view.container.querySelector('[data-side-chat-empty]')).not.toBeNull()
    await act(async () => { pending.resolve({ ok: true, value: answer({ threadId: 'thread-1' }) }) })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-empty]')).not.toBeNull() })
    expect(view.container.querySelector('[data-side-chat-question]')).toBeNull()
  })

  it('keeps the user on a closed thread when the previous ask settles', async () => {
    const pending = deferred<{ ok: true; value: SideChatAnswer }>()
    const ask = vi.fn(() => pending.promise)
    const threads = vi.fn(async () => ({
      ok: true as const,
      value: [thread({ threadId: 'thread-1', turns: [turn({ question: 'old question', answer: 'old answer' })] })],
    }))
    const { view } = mount({ face: { ask, threads } })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-turn]')).not.toBeNull() })
    const input = view.container.querySelector<HTMLTextAreaElement>('[data-side-chat-input]')!
    fireEvent.change(input, { target: { value: 'running question' } })
    fireEvent.click(view.container.querySelector('[data-side-chat-send]')!)
    await waitFor(() => { expect(ask).toHaveBeenCalledTimes(1) })
    fireEvent.click(view.container.querySelector('[data-side-chat-close]')!)
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-empty]')).not.toBeNull() })
    await act(async () => { pending.resolve({ ok: true, value: answer({ threadId: 'thread-1' }) }) })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-empty]')).not.toBeNull() })
    expect(view.container.querySelector('[data-side-chat-question]')).toBeNull()
  })

  it('clears the draft on send, keeps text typed while waiting, and restores only on failure when empty', async () => {
    const pending = deferred<{ ok: true; value: SideChatAnswer }>()
    const ask = vi.fn(() => pending.promise)
    const { view } = mount({ face: { ask, threads: vi.fn(async () => ({ ok: true as const, value: [thread()] })) } })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-turn]')).not.toBeNull() })
    const input = view.container.querySelector<HTMLTextAreaElement>('[data-side-chat-input]')!
    fireEvent.change(input, { target: { value: 'first question' } })
    fireEvent.click(view.container.querySelector('[data-side-chat-send]')!)
    await waitFor(() => { expect(ask).toHaveBeenCalledTimes(1) })
    expect(input.value).toBe('')
    fireEvent.change(input, { target: { value: 'typed while waiting' } })
    await act(async () => { pending.resolve({ ok: true, value: answer() }) })
    await waitFor(() => { expect(input.value).toBe('typed while waiting') })

    const failed = deferred<{ ok: false; error: { code: string; message: string } }>()
    const askFail = vi.fn(() => failed.promise)
    const second = mount({ face: { ask: askFail as unknown as SideChatFace['ask'], threads: vi.fn(async () => ({ ok: true as const, value: [thread()] })) } })
    await waitFor(() => { expect(second.view.container.querySelector('[data-side-chat-turn]')).not.toBeNull() })
    const input2 = second.view.container.querySelector<HTMLTextAreaElement>('[data-side-chat-input]')!
    fireEvent.change(input2, { target: { value: 'failed question' } })
    fireEvent.click(second.view.container.querySelector('[data-side-chat-send]')!)
    await waitFor(() => { expect(askFail).toHaveBeenCalledTimes(1) })
    expect(input2.value).toBe('')
    await act(async () => { failed.resolve({ ok: false, error: { code: 'side-chat/failed', message: 'boom' } }) })
    await waitFor(() => { expect(input2.value).toBe('failed question') })
  })

  it('survives React StrictMode double effects', async () => {
    const threads = vi.fn(async () => ({ ok: true as const, value: [thread()] }))
    const props = {
      sessionId: SESSION,
      t,
      face: { ask: vi.fn(), threads, stop: vi.fn(), close: vi.fn() },
      modelDirectoryFor: () => undefined,
      modelT: (key: string) => key,
      useAccess: () => true,
    } as unknown as SideChatBodyProps
    const view = render(<StrictMode><SideChatBody {...props} /></StrictMode>)
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-turn]')).not.toBeNull() })
    expect(threads).toHaveBeenCalled()
  })

  it('polls a running thread that has no local pending ask and stops when finished or hidden', async () => {
    vi.useFakeTimers()
    try {
      const runningThread = thread({
        running: true,
        answer: undefined,
        turns: [turn({ running: true, answer: undefined })],
      })
      const finishedThread = thread({ running: false, turns: [turn({ answer: 'finished answer' })] })
      const threads = vi.fn()
        .mockResolvedValueOnce({ ok: true as const, value: [runningThread] })
        .mockResolvedValueOnce({ ok: true as const, value: [finishedThread] })
      const { view } = mount({ face: { threads } })
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      expect(threads).toHaveBeenCalledTimes(1)
      expect(view.container.querySelector('[data-side-chat-turn]')?.getAttribute('data-state')).toBe('running')
      await act(async () => { await vi.advanceTimersByTimeAsync(SIDE_CHAT_POLL_MS) })
      expect(threads).toHaveBeenCalledTimes(2)
      expect(view.container.querySelector('[data-side-chat-answer]')?.textContent).toContain('finished answer')
      await act(async () => { await vi.advanceTimersByTimeAsync(SIDE_CHAT_POLL_MS * 3) })
      expect(threads).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not poll while the document is hidden', async () => {
    vi.useFakeTimers()
    const original = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    try {
      const threads = vi.fn(async () => ({
        ok: true as const,
        value: [thread({ running: true, answer: undefined, turns: [turn({ running: true, answer: undefined })] })],
      }))
      const { view } = mount({ face: { threads } })
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      expect(threads).toHaveBeenCalledTimes(1)
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
      await act(async () => { await vi.advanceTimersByTimeAsync(SIDE_CHAT_POLL_MS * 3) })
      expect(threads).toHaveBeenCalledTimes(1)
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
      await act(async () => { await vi.advanceTimersByTimeAsync(SIDE_CHAT_POLL_MS) })
      expect(threads).toHaveBeenCalledTimes(2)
      view.unmount()
      await act(async () => { await vi.advanceTimersByTimeAsync(SIDE_CHAT_POLL_MS * 3) })
      expect(threads).toHaveBeenCalledTimes(2)
    } finally {
      if (original === undefined) delete (document as { visibilityState?: string }).visibilityState
      else Object.defineProperty(document, 'visibilityState', original)
      vi.useRealTimers()
    }
  })

  it('switches between the threads the host keeps for the session', async () => {
    const threads = [
      thread({ threadId: 'thread-1', question: 'first thread', turns: [turn({ question: 'first thread', answer: 'first answer' })] }),
      thread({ threadId: 'thread-2', question: 'second thread', turns: [turn({ question: 'second thread', answer: 'second answer' })] }),
    ]
    const { view } = mount({ threads })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-question]')?.textContent).toBe('second thread') })
    fireEvent.click(view.container.querySelector('[data-side-chat-switcher-button]')!)
    await waitFor(() => { expect(document.querySelectorAll('[role="menuitem"]').length).toBeGreaterThanOrEqual(2) })
    const first = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('first thread'))
    expect(first).toBeDefined()
    fireEvent.click(first!)
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-question]')?.textContent).toBe('first thread') })
    expect(view.container.querySelector('[data-side-chat-answer]')?.textContent).toContain('first answer')
  })

  it('keeps the question and creates no thread when the route is unavailable', async () => {
    localStorage.setItem(`dsh_side_chat_route_v1:${SESSION}`, JSON.stringify({ provider: '', model: '', chain: 'missing-group' }))
    const ask = vi.fn(async () => ({ ok: true as const, value: answer() }))
    const { view } = mount({ face: { ask, threads: vi.fn(async () => ({ ok: true as const, value: [] })) } })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-empty]')).not.toBeNull() })
    const input = view.container.querySelector<HTMLTextAreaElement>('[data-side-chat-input]')!
    fireEvent.change(input, { target: { value: 'typed question' } })
    fireEvent.click(view.container.querySelector('[data-side-chat-send]')!)
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-error]')).not.toBeNull() })
    expect(input.value).toBe('typed question')
    expect(localStorage.getItem(`dsh_side_chat_thread_v1:${SESSION}`)).toBeNull()
    expect(ask).not.toHaveBeenCalled()
  })

  it('does not let a poll steal the selection after New thread', async () => {
    vi.useFakeTimers()
    try {
      const threads = vi.fn(async () => ({
        ok: true as const,
        value: [thread({ running: true, answer: undefined, turns: [turn({ running: true, answer: undefined })] })],
      }))
      const { view } = mount({ face: { threads } })
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      expect(view.container.querySelector('[data-side-chat-switcher-button]')?.textContent).toContain('first question')
      fireEvent.click(view.container.querySelector('[data-side-chat-new]')!)
      expect(view.container.querySelector('[data-side-chat-empty]')).not.toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(SIDE_CHAT_POLL_MS) })
      expect(threads).toHaveBeenCalledTimes(2)
      expect(view.container.querySelector('[data-side-chat-empty]')).not.toBeNull()
      expect(view.container.querySelector('[data-side-chat-question]')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not restore the draft after Stop because the host recorded the stopped turn', async () => {
    const pending = deferred<{ ok: false; error: { code: string; message: string } }>()
    let stopped = false
    const ask = vi.fn(() => pending.promise)
    const stop = vi.fn(async () => {
      stopped = true
      return { ok: true as const, value: true }
    })
    const threads = vi.fn(async () => ({
      ok: true as const,
      value: [thread({
        turns: stopped
          ? [turn({ question: 'stopped question', answer: undefined, error: 'Side chat was stopped.', errorCode: 'side-chat/stopped' })]
          : [turn()],
      })],
    }))
    const { view } = mount({ face: { ask: ask as unknown as SideChatFace['ask'], stop, threads } })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-turn]')).not.toBeNull() })
    const input = view.container.querySelector<HTMLTextAreaElement>('[data-side-chat-input]')!
    fireEvent.change(input, { target: { value: 'stopped question' } })
    fireEvent.click(view.container.querySelector('[data-side-chat-send]')!)
    await waitFor(() => { expect(ask).toHaveBeenCalledTimes(1) })
    fireEvent.click(view.container.querySelector('[data-side-chat-stop]')!)
    await waitFor(() => { expect(stop).toHaveBeenCalledTimes(1) })
    await act(async () => { pending.resolve({ ok: false, error: { code: 'side-chat/stopped', message: 'Side chat was stopped.' } }) })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-badge="stopped"]')).not.toBeNull() })
    expect(input.value).toBe('')
  })

  it('shows a clear error instead of silently using free when the saved group is gone', async () => {
    localStorage.setItem(`dsh_side_chat_route_v1:${SESSION}`, JSON.stringify({ provider: '', model: '', chain: 'missing-group' }))
    const ask = vi.fn(async () => ({ ok: true as const, value: answer() }))
    const { view } = mount({ face: { ask, threads: vi.fn(async () => ({ ok: true as const, value: [thread()] })) } })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-turn]')).not.toBeNull() })
    expect(view.container.querySelector('[data-side-chat-route-hint]')?.textContent).toContain('missing-group')
    const input = view.container.querySelector<HTMLTextAreaElement>('[data-side-chat-input]')!
    fireEvent.change(input, { target: { value: 'question' } })
    fireEvent.click(view.container.querySelector('[data-side-chat-send]')!)
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-error]')).not.toBeNull() })
    expect(view.container.querySelector('[data-side-chat-error]')?.textContent).toBe(en['error.route-unavailable'])
    expect(ask).not.toHaveBeenCalled()
  })

  it('uses the typed error code rather than the error text to decide stopped', async () => {
    const threads = [thread({
      turns: [
        turn({ question: 'unrelated', answer: undefined, error: 'The worker stopped unexpectedly', errorCode: 'side-chat/failed' }),
        turn({ question: 'stopped', answer: undefined, error: 'Side chat was stopped.', errorCode: 'side-chat/stopped' }),
      ],
    })]
    const { view } = mount({ threads })
    await waitFor(() => { expect(view.container.querySelectorAll('[data-side-chat-turn]')).toHaveLength(2) })
    const turns = [...view.container.querySelectorAll('[data-side-chat-turn]')]
    expect(turns[0]?.querySelector('[data-side-chat-badge="failed"]')).not.toBeNull()
    expect(turns[0]?.querySelector('[data-side-chat-badge="stopped"]')).toBeNull()
    expect(turns[0]?.textContent).toContain('The side chat failed: The worker stopped unexpectedly')
    expect(turns[1]?.querySelector('[data-side-chat-badge="stopped"]')).not.toBeNull()
  })

  it('renders answers as Markdown while keeping questions plain text', async () => {
    const markdown = '- first item\n- second item\n\n```ts\nconst answer = 42\n```'
    const { view } = mount({ threads: [thread({ turns: [turn({ answer: markdown })] })] })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-answer]')).not.toBeNull() })
    const answer = view.container.querySelector('[data-side-chat-answer]')!
    expect(answer.querySelectorAll('ul li')).toHaveLength(2)
    expect(answer.querySelector('pre, code')?.textContent).toContain('const answer = 42')
    expect(view.container.querySelector('[data-side-chat-question]')?.textContent).toBe('first question')
  })

  it('sends a follow-up on the current thread, defaults to the free group, and keeps the draft across remounts', async () => {
    const { view, mocks, props } = mount({ threads: [thread()] })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-turn]')).not.toBeNull() })
    const input = view.container.querySelector<HTMLTextAreaElement>('[data-side-chat-input]')!
    fireEvent.change(input, { target: { value: 'follow-up question' } })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(mocks.ask).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => { expect(mocks.ask).toHaveBeenCalledTimes(1) })
    expect(mocks.ask).toHaveBeenCalledWith({
      sessionId: SESSION,
      question: 'follow-up question',
      threadId: 'thread-1',
      group: 'free',
    })
    await waitFor(() => { expect(input.value).toBe('') })

    fireEvent.change(input, { target: { value: 'draft kept' } })
    view.unmount()
    const back = render(<SideChatBody {...props} />)
    await waitFor(() => {
      expect(back.container.querySelector<HTMLTextAreaElement>('[data-side-chat-input]')?.value).toBe('draft kept')
    })
  })

  it('starts a new thread with a caller-supplied id, stops a running ask, and closes the thread', async () => {
    const pending = deferred<{ ok: true; value: SideChatAnswer }>()
    let createdThreadId: string | undefined
    const ask = vi.fn((request: { newThreadId?: string }) => {
      createdThreadId = request.newThreadId
      return pending.promise
    })
    const threads = vi.fn(async () => ({
      ok: true as const,
      value: createdThreadId === undefined ? [] : [thread({
        threadId: createdThreadId,
        question: 'new thread question',
        turns: [turn({ question: 'new thread question', answer: 'the answer' })],
      })],
    }))
    const { view, mocks } = mount({ face: { ask, threads } })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-empty]')).not.toBeNull() })
    const input = view.container.querySelector<HTMLTextAreaElement>('[data-side-chat-input]')!
    fireEvent.change(input, { target: { value: 'new thread question' } })
    fireEvent.click(view.container.querySelector('[data-side-chat-send]')!)
    await waitFor(() => { expect(ask).toHaveBeenCalledTimes(1) })
    const request = ask.mock.calls[0]?.[0] as { newThreadId?: string; threadId?: string }
    expect(request.threadId).toBeUndefined()
    expect(typeof request.newThreadId).toBe('string')
    expect(request.newThreadId).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u)
    expect(view.container.querySelector('[data-side-chat-turn]')?.getAttribute('data-state')).toBe('running')
    const stop = view.container.querySelector<HTMLButtonElement>('[data-side-chat-stop]')!
    expect(stop.disabled).toBe(false)
    fireEvent.click(stop)
    await waitFor(() => { expect(mocks.stop).toHaveBeenCalledWith(request.newThreadId) })
    await act(async () => {
      pending.resolve({ ok: true, value: answer({ threadId: request.newThreadId ?? 'thread-1' }) })
    })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-turn]')?.getAttribute('data-state')).toBe('answered') })
    const close = view.container.querySelector<HTMLButtonElement>('[data-side-chat-close]')!
    expect(close.disabled).toBe(false)
    fireEvent.click(close)
    await waitFor(() => { expect(mocks.close).toHaveBeenCalledWith(request.newThreadId) })
  })

  it('renders the shared model picker and keeps the free group as the default route', async () => {
    const directory = fakeDirectory()
    const { view } = mount({ threads: [thread()], directory })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-picker] [data-model-trigger]')).not.toBeNull() })
    expect(directory.load).toHaveBeenCalled()
    expect(FREE_ROUTE).toEqual({ provider: '', model: '', chain: 'free' })
  })

  it('shows the localized line for every typed side-chat error', async () => {
    for (const code of Object.keys(SIDE_CHAT_ERROR_KEYS)) {
      const { view } = mount({
        face: {
          ask: vi.fn(async () => ({ ok: false as const, error: { code, message: 'boom' } })) as unknown as SideChatFace['ask'],
        },
      })
      await waitFor(() => { expect(view.container.querySelector('[data-side-chat-empty]')).not.toBeNull() })
      const input = view.container.querySelector<HTMLTextAreaElement>('[data-side-chat-input]')!
      fireEvent.change(input, { target: { value: 'question' } })
      fireEvent.click(view.container.querySelector('[data-side-chat-send]')!)
      await waitFor(() => { expect(view.container.querySelector('[data-side-chat-error]')).not.toBeNull() })
      expect(view.container.querySelector('[data-side-chat-error]')?.textContent)
        .toBe(t(sideChatErrorKey(code), { message: 'boom' }))
      view.unmount()
    }
  })

  it('disables the composer when the client may not call sideChat', async () => {
    const { view } = mount({ threads: [thread()], allowed: false })
    await waitFor(() => { expect(view.container.querySelector('[data-side-chat-input]')).not.toBeNull() })
    expect(view.container.querySelector<HTMLTextAreaElement>('[data-side-chat-input]')?.disabled).toBe(true)
    expect(view.container.querySelector<HTMLButtonElement>('[data-side-chat-send]')?.disabled).toBe(true)
  })
})
