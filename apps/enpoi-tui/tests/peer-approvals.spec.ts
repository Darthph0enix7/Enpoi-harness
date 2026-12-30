/** Peer approval store: pushed refresh, first answer wins, old hosts. */
import { describe, expect, it, vi } from 'vitest'
import { PeerApprovalsStore, type PeerApprovalItem } from '../src/adapter/peer-approvals.js'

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
