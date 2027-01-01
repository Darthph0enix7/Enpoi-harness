/** Peer approval store: pushed refresh, first answer wins, old hosts. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PeerApprovalsStore, PeerApprovalsView, visiblePeerApprovals, type PeerApprovalItem } from '../src/adapter/peer-approvals.js'
import { resetTerminalFocusState, setTerminalFocused } from '../src/ink/terminal-focus-state.js'
import { actionMatches, effectiveComboDisplay } from '../src/utils/keymap.js'

function approval(overrides: Partial<PeerApprovalItem> = {}): PeerApprovalItem {
  return {
    askId: 'ask-1',
    kind: 'exec',
    caller: 'Laptop',
    command: 'printf hi',
    cwd: '/home/adam',
    createdAt: 1,
    ...overrides,
  }
}

function client(rpc: (endpoint: string, payload: unknown) => Promise<unknown>) {
  return { rpc } as never
}

afterEach(() => {
  vi.useRealTimers()
  resetTerminalFocusState()
})

describe('peer approvals store', () => {
  it('loads on bind, refreshes on the pushed event, and clears on zero', async () => {
    let current: readonly PeerApprovalItem[] = []
    const rpc = vi.fn(async (endpoint: string) => {
      if (endpoint === 'peerApprovals/list') return { approvals: current }
      throw new Error(`unexpected ${endpoint}`)
    })
    const store = new PeerApprovalsStore()
    store.bindClient(client(rpc))
    await vi.waitFor(() => { expect(store.getSnapshot().phase).toBe('ready') })
    expect(rpc).toHaveBeenCalledWith('peerApprovals/list', {})

    current = [approval()]
    store.consumeChanged(1)
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toEqual([approval()]) })

    store.consumeChanged(0)
    expect(store.getSnapshot().approvals).toEqual([])
  })

  it('treats an older host without the namespace as absent', async () => {
    const rpc = vi.fn(async () => {
      throw Object.assign(new Error('not here'), { code: 'gateway/service-unavailable' })
    })
    const store = new PeerApprovalsStore()
    store.bindClient(client(rpc))
    await vi.waitFor(() => { expect(store.getSnapshot().phase).toBe('absent') })
    expect(store.getSnapshot().approvals).toEqual([])
  })

  it('removes the card and shows a short note when someone else answered first', async () => {
    let current: readonly PeerApprovalItem[] = [approval()]
    const rpc = vi.fn(async (endpoint: string, payload: unknown) => {
      if (endpoint === 'peerApprovals/list') return { approvals: current }
      if (endpoint === 'peerApprovals/answer') {
        expect(payload).toEqual({ request: { askId: 'ask-1', outcome: 'allowed-once' } })
        current = []
        return { accepted: false, askId: 'ask-1' }
      }
      throw new Error(`unexpected ${endpoint}`)
    })
    const store = new PeerApprovalsStore()
    store.bindClient(client(rpc))
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toEqual([approval()]) })
    await store.answer('ask-1', 'allowed-once')
    expect(store.getSnapshot().approvals).toEqual([])
    expect(store.getSnapshot().notice).toEqual({ kind: 'already-settled' })
  })

  it('keeps the card and reports a failure when answering fails', async () => {
    const rpc = vi.fn(async (endpoint: string) => {
      if (endpoint === 'peerApprovals/list') return { approvals: [approval()] }
      if (endpoint === 'peerApprovals/answer') throw new Error('boom')
      throw new Error(`unexpected ${endpoint}`)
    })
    const store = new PeerApprovalsStore()
    store.bindClient(client(rpc))
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toEqual([approval()]) })
    await store.answer('ask-1', 'rejected')
    expect(store.getSnapshot().approvals).toEqual([approval()])
    expect(store.getSnapshot().notice).toEqual({ kind: 'failed', detail: 'boom' })
  })

  it('keeps the card and shows an unreachable note when the device cannot be reached', async () => {
    const rpc = vi.fn(async (endpoint: string) => {
      if (endpoint === 'peerApprovals/list') return { approvals: [approval()] }
      if (endpoint === 'peerApprovals/answer') return { accepted: false, askId: 'ask-1', reason: 'unreachable' }
      throw new Error(`unexpected ${endpoint}`)
    })
    const store = new PeerApprovalsStore()
    store.bindClient(client(rpc))
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toEqual([approval()]) })
    await store.answer('ask-1', 'allowed-once')
    expect(store.getSnapshot().approvals).toEqual([approval()])
    expect(store.getSnapshot().notice).toEqual({ kind: 'unreachable' })
  })

  it('keeps the card and shows a refused note when the device refuses the answer', async () => {
    const rpc = vi.fn(async (endpoint: string) => {
      if (endpoint === 'peerApprovals/list') return { approvals: [approval()] }
      if (endpoint === 'peerApprovals/answer') return { accepted: false, askId: 'ask-1', reason: 'refused' }
      throw new Error(`unexpected ${endpoint}`)
    })
    const store = new PeerApprovalsStore()
    store.bindClient(client(rpc))
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toEqual([approval()]) })
    await store.answer('ask-1', 'allowed-once')
    expect(store.getSnapshot().approvals).toEqual([approval()])
    expect(store.getSnapshot().notice).toEqual({ kind: 'refused' })
  })

  it('keeps a pushed list when an older read finishes later', async () => {
    const slow = Promise.withResolvers<{ approvals: readonly PeerApprovalItem[] }>()
    const rpc = vi.fn()
      .mockImplementationOnce(() => slow.promise)
      .mockImplementationOnce(async () => ({ approvals: [approval()] }))
    const store = new PeerApprovalsStore()
    store.bindClient(client(rpc))
    store.consumeChanged(1)
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toEqual([approval()]) })
    slow.resolve({ approvals: [] })
    await Promise.resolve()
    expect(store.getSnapshot().approvals).toEqual([approval()])
  })

  it('keeps a live client when the most recently bound one disposes', async () => {
    const a = approval({ askId: 'ask-a', command: 'from a' })
    const b = approval({ askId: 'ask-b', command: 'from b' })
    const rpcA = vi.fn(async () => ({ approvals: [a] }))
    const rpcB = vi.fn(async () => ({ approvals: [b] }))
    const store = new PeerApprovalsStore()
    const clientA = client(rpcA)
    const clientB = client(rpcB)
    store.bindClient(clientA)
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toEqual([a]) })
    store.bindClient(clientB)
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toEqual([b]) })
    store.unbindClient(clientB)
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toEqual([a]) })
    store.unbindClient(clientA)
    expect(store.getSnapshot().approvals).toEqual([])
    expect(store.getSnapshot().phase).toBe('idle')
  })

  it('ignores a late answer from an old client', async () => {
    const a = approval({ askId: 'ask-a', command: 'from a' })
    const b = approval({ askId: 'ask-b', command: 'from b' })
    const answerDeferred = Promise.withResolvers<{ accepted: boolean; askId: string }>()
    const rpcA = vi.fn(async (endpoint: string) => {
      if (endpoint === 'peerApprovals/list') return { approvals: [a] }
      if (endpoint === 'peerApprovals/answer') return await answerDeferred.promise
      throw new Error(`unexpected ${endpoint}`)
    })
    const rpcB = vi.fn(async () => ({ approvals: [b] }))
    const store = new PeerApprovalsStore()
    const clientA = client(rpcA)
    const clientB = client(rpcB)
    store.bindClient(clientA)
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toEqual([a]) })
    const answering = store.answer('ask-a', 'allowed-once')
    store.bindClient(clientB)
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toEqual([b]) })
    answerDeferred.resolve({ accepted: false, askId: 'ask-a' })
    await answering
    expect(store.getSnapshot().approvals).toEqual([b])
    expect(store.getSnapshot().notice).toBeNull()
    expect(store.getSnapshot().answering).toBeNull()
  })

  it('stops polling when absent and restarts after a reconnect', async () => {
    vi.useFakeTimers()
    let available = false
    const rpc = vi.fn(async () => {
      if (!available) throw Object.assign(new Error('not here'), { code: 'gateway/service-unavailable' })
      return { approvals: [approval()] }
    })
    const store = new PeerApprovalsStore()
    store.bindClient(client(rpc))
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getSnapshot().phase).toBe('absent')
    const stop = store.startPolling(30_000)
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
    available = true
    await store.refresh()
    expect(store.getSnapshot().phase).toBe('ready')
    expect(vi.getTimerCount()).toBe(1)
    const calls = rpc.mock.calls.length
    await vi.advanceTimersByTimeAsync(30_000)
    expect(rpc.mock.calls.length).toBe(calls + 1)
    stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('skips the fallback poll while the terminal is blurred and refreshes on focus', async () => {
    vi.useFakeTimers()
    const rpc = vi.fn(async () => ({ approvals: [approval()] }))
    const store = new PeerApprovalsStore()
    store.bindClient(client(rpc))
    await vi.advanceTimersByTimeAsync(0)
    const stop = store.startPolling(30_000)
    await vi.advanceTimersByTimeAsync(0)
    const calls = rpc.mock.calls.length
    setTerminalFocused(false)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(rpc.mock.calls.length).toBe(calls)
    setTerminalFocused(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(rpc.mock.calls.length).toBe(calls + 1)
    stop()
  })

  it('clears cards and shows a notice when the list read fails after cards were shown', async () => {
    let fail = false
    const rpc = vi.fn(async () => {
      if (fail) throw new Error('boom')
      return { approvals: [approval()] }
    })
    const store = new PeerApprovalsStore()
    store.bindClient(client(rpc))
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toEqual([approval()]) })
    fail = true
    await store.refresh()
    expect(store.getSnapshot().approvals).toEqual([])
    expect(store.getSnapshot().notice).toEqual({ kind: 'failed', detail: 'boom' })
  })

  it('ignores a list read that began before an answer', async () => {
    const slow = Promise.withResolvers<{ approvals: readonly PeerApprovalItem[] }>()
    let listCall = 0
    const rpc = vi.fn(async (endpoint: string) => {
      if (endpoint === 'peerApprovals/answer') return { accepted: true, askId: 'ask-1' }
      listCall += 1
      if (listCall === 1) return { approvals: [approval()] }
      if (listCall === 2) return await slow.promise
      return { approvals: [] }
    })
    const store = new PeerApprovalsStore()
    store.bindClient(client(rpc))
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toEqual([approval()]) })
    const stale = store.refresh()
    const answering = store.answer('ask-1', 'allowed-once')
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toEqual([]) })
    slow.resolve({ approvals: [approval()] })
    await stale
    await answering
    expect(store.getSnapshot().approvals).toEqual([])
  })

  it('blocks Allow for 700 ms after the displayed card changes, but Refuse hits the displayed card', async () => {
    const answer = vi.fn(async (request: { askId: string }) => ({ accepted: true, askId: request.askId }))
    const rpc = vi.fn(async (endpoint: string, payload: unknown) => {
      if (endpoint === 'peerApprovals/list') {
        return { approvals: [approval({ askId: 'ask-1' }), approval({ askId: 'ask-2', createdAt: 2 })] }
      }
      if (endpoint === 'peerApprovals/answer') {
        const request = (payload as { request: { askId: string } }).request
        return await answer(request)
      }
      throw new Error(`unexpected ${endpoint}`)
    })
    const store = new PeerApprovalsStore()
    store.bindClient(client(rpc))
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toHaveLength(2) })
    const view = new PeerApprovalsView(store)
    view.setDisplayed('ask-1', 1000)
    expect(view.answerDisplayed('allowed-once', 1500)).toBe('blocked')
    expect(view.answerDisplayed('rejected', 1500)).toBe('answered')
    await vi.waitFor(() => { expect(answer).toHaveBeenCalledWith({ askId: 'ask-1', outcome: 'rejected' }) })
    await vi.waitFor(() => { expect(store.getSnapshot().answering).toBeNull() })
    view.setDisplayed('ask-2', 2000)
    expect(view.answerDisplayed('allowed-once', 2500)).toBe('blocked')
    expect(view.answerDisplayed('allowed-once', 2700)).toBe('answered')
    await vi.waitFor(() => { expect(answer).toHaveBeenCalledWith({ askId: 'ask-2', outcome: 'allowed-once' }) })
  })

  it('does not answer a different card when the displayed card is gone', async () => {
    const answer = vi.fn(async () => ({ accepted: true, askId: 'ask-2' }))
    const rpc = vi.fn(async (endpoint: string) => {
      if (endpoint === 'peerApprovals/list') return { approvals: [approval({ askId: 'ask-2' })] }
      if (endpoint === 'peerApprovals/answer') return await answer()
      throw new Error(`unexpected ${endpoint}`)
    })
    const store = new PeerApprovalsStore()
    store.bindClient(client(rpc))
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toEqual([approval({ askId: 'ask-2' })]) })
    const view = new PeerApprovalsView(store)
    view.setDisplayed('ask-1', 1000)
    expect(view.answerDisplayed('rejected', 2000)).toBe('blocked')
    expect(answer).not.toHaveBeenCalled()
  })

  it('ignores second presses while an answer is in flight', async () => {
    const deferred = Promise.withResolvers<{ accepted: boolean; askId: string }>()
    const rpc = vi.fn(async (endpoint: string) => {
      if (endpoint === 'peerApprovals/list') return { approvals: [approval({ askId: 'ask-1' })] }
      if (endpoint === 'peerApprovals/answer') return await deferred.promise
      throw new Error(`unexpected ${endpoint}`)
    })
    const store = new PeerApprovalsStore()
    store.bindClient(client(rpc))
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toEqual([approval({ askId: 'ask-1' })]) })
    const view = new PeerApprovalsView(store)
    view.setDisplayed('ask-1', 1000)
    expect(view.answerDisplayed('rejected', 2000)).toBe('answered')
    expect(view.answerDisplayed('rejected', 2100)).toBe('blocked')
    deferred.resolve({ accepted: true, askId: 'ask-1' })
    await vi.waitFor(() => { expect(store.getSnapshot().answering).toBeNull() })
  })

  it('uses single-ctrl peer approval shortcuts that work in common terminals', () => {
    expect(effectiveComboDisplay('peerApprovalAllow')).toBe('Ctrl+Y')
    expect(effectiveComboDisplay('peerApprovalReject')).toBe('Ctrl+X')
    expect(actionMatches('peerApprovalAllow', 'y', { ctrl: true }, false)).toBe(true)
    expect(actionMatches('peerApprovalAllow', 'y', { ctrl: true, meta: true }, false)).toBe(false)
    expect(actionMatches('peerApprovalReject', 'x', { ctrl: true }, false)).toBe(true)
  })

  it('ignores key repeats within the cooldown', () => {
    const view = new PeerApprovalsView(new PeerApprovalsStore())
    expect(view.canHandleKey(1000)).toBe(true)
    view.markKeyHandled(1000)
    expect(view.canHandleKey(1200)).toBe(false)
    expect(view.canHandleKey(1300)).toBe(true)
  })

  it('toggles the full text only when a card is displayed', () => {
    const view = new PeerApprovalsView(new PeerApprovalsStore())
    expect(view.toggleExpanded()).toBe(false)
    view.setDisplayed('ask-1', 1000)
    expect(view.toggleExpanded()).toBe(true)
    expect(view.getExpanded()).toBe(true)
    expect(view.toggleExpanded()).toBe(true)
    expect(view.getExpanded()).toBe(false)
    view.setDisplayed(undefined, 2000)
    expect(view.getExpanded()).toBe(false)
  })

  it('answers a question ask with structured selections', async () => {
    let answered = false
    const rpc = vi.fn(async (endpoint: string, payload: unknown) => {
      if (endpoint === 'peerApprovals/list') {
        return {
          approvals: answered ? [] : [{
            askId: 'q-1',
            kind: 'question',
            caller: 'beta',
            createdAt: 1,
            sessionId: 'chat-1',
            questions: [{ id: 'colour', question: 'Which colour?', options: [{ label: 'red' }, { label: 'blue' }] }],
          }],
        }
      }
      if (endpoint === 'peerApprovals/answer') {
        expect(payload).toEqual({ request: { askId: 'q-1', answers: { answers: [{ id: 'colour', selected: ['blue'] }] } } })
        answered = true
        return { accepted: true, askId: 'q-1' }
      }
      throw new Error(`unexpected ${endpoint}`)
    })
    const store = new PeerApprovalsStore()
    store.bindClient(client(rpc))
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toHaveLength(1) })
    await store.answerQuestion('q-1', { answers: [{ id: 'colour', selected: ['blue'] }] })
    expect(store.getSnapshot().approvals).toEqual([])
  })

  it('sorts two pending requests and keeps a very long multi-line command intact', async () => {
    const long = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join('\n')
    const second = approval({ askId: 'ask-2', kind: 'write', path: '/tmp/second', command: undefined, createdAt: 2 })
    const first = approval({ askId: 'ask-1', command: long, createdAt: 1 })
    const rpc = vi.fn(async () => ({ approvals: [second, first] }))
    const store = new PeerApprovalsStore()
    store.bindClient(client(rpc))
    await vi.waitFor(() => { expect(store.getSnapshot().approvals).toHaveLength(2) })
    expect(store.getSnapshot().approvals.map(item => item.askId)).toEqual(['ask-1', 'ask-2'])
    expect(store.getSnapshot().approvals[0]?.command).toBe(long)
  })
})


describe('peer approvals duplicate hiding', () => {
  it('hides a local ask for the open chat but keeps other chats and devices visible', () => {
    const localOpen = approval({ askId: 'local-open', kind: 'approval', sessionId: 'chat-open', source: 'local' })
    const localOther = approval({ askId: 'local-other', kind: 'approval', sessionId: 'chat-other', source: 'local' })
    const remote = approval({ askId: 'remote-1', kind: 'approval', sessionId: 'chat-open', source: 'remote', host: 'beta' })
    const noSession = approval({ askId: 'exec-1', kind: 'exec' })
    expect(visiblePeerApprovals([localOpen, localOther, remote, noSession], 'chat-open').map(item => item.askId))
      .toEqual(['local-other', 'remote-1', 'exec-1'])
    expect(visiblePeerApprovals([localOpen, localOther], undefined).map(item => item.askId))
      .toEqual(['local-open', 'local-other'])
  })
})
