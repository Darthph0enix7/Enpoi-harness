// @vitest-environment jsdom
/** Peer approval overlay and controller: pushed refresh, first answer wins, old hosts. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import {
  HttpPeerApprovalsApi,
  PeerApprovalsController,
  type PeerApprovalItem,
  type PeerApprovalsApi,
} from '../src/client/peer-approvals-controller.ts'
import { PeerApprovalsOverlay } from '../src/client/PeerApprovalsOverlay.tsx'
import { en, zh } from '../src/client/stick-access-locales.ts'

afterEach(cleanup)

function ok<T>(value: T): Promise<RemoteResult<T>> {
  return Promise.resolve({ ok: true, value })
}

function fail<T>(code: string, message: string): Promise<RemoteResult<T>> {
  return Promise.resolve({ ok: false, error: Object.assign(new Error(message), { isDSHRemoteError: true, code, details: {} }) as never })
}

function localeFor(ctx: Context): LocaleRuntime {
  const locale = new LocaleRuntime(ctx)
  locale.register('stickAccess', { en, zh })
  locale.setLocale('en')
  return locale
}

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

function api(overrides: Partial<PeerApprovalsApi> = {}): PeerApprovalsApi {
  return {
    list: vi.fn(async () => ok({ approvals: [] })),
    answer: vi.fn(async (request: { askId: string }) => ok({ accepted: true, askId: request.askId })),
    ...overrides,
  }
}

async function overlayView(
  remote: PeerApprovalsApi,
  stickPresent: SnapshotStore<boolean> = createSnapshotStore(false),
  currentSessionId: SnapshotStore<string | undefined> = createSnapshotStore<string | undefined>(undefined),
) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const locale = localeFor(ctx)
  const controller = new PeerApprovalsController(remote)
  await controller.load()
  const { hooks, ...actions } = controller.inject()
  const props = {
    ...actions,
    usePeerApprovals: bindSnapshotSelector(hooks.peerApprovals),
    useStickOverlayPresent: bindSnapshotSelector(stickPresent),
    useCurrentSessionId: bindSnapshotSelector(currentSessionId),
    t: locale.bind('stickAccess'),
  } as ComponentProps<typeof PeerApprovalsOverlay>
  render(<PeerApprovalsOverlay {...props} />)
  return { api: remote, controller, props, locale }
}

describe('peer approvals controller', () => {
  it('loads on start, refreshes on the pushed event, and clears immediately on zero', async () => {
    let current: readonly PeerApprovalItem[] = []
    const list = vi.fn(async (): Promise<RemoteResult<{ approvals: readonly PeerApprovalItem[] }>> => ok({ approvals: current }))
    const controller = new PeerApprovalsController(api({ list }))
    await controller.load()
    expect(list).toHaveBeenCalledTimes(1)
    expect(controller.store.getSnapshot().phase).toBe('ready')

    current = [approval()]
    controller.consumeChanged(1)
    await waitFor(() => { expect(controller.store.getSnapshot().approvals).toEqual([approval()]) })
    expect(list).toHaveBeenCalledTimes(2)

    controller.consumeChanged(0)
    expect(controller.store.getSnapshot().approvals).toEqual([])
    await waitFor(() => { expect(list).toHaveBeenCalledTimes(3) })
  })

  it('treats an older host without the namespace as absent', async () => {
    const controller = new PeerApprovalsController(api({
      list: vi.fn(async (): Promise<RemoteResult<{ approvals: readonly PeerApprovalItem[] }>> => fail('gateway/service-unavailable', 'not here')),
    }))
    await controller.load()
    expect(controller.store.getSnapshot().phase).toBe('absent')
    expect(controller.store.getSnapshot().approvals).toEqual([])
  })

  it('keeps a pushed list when an older read finishes later', async () => {
    const slow = Promise.withResolvers<RemoteResult<{ approvals: readonly PeerApprovalItem[] }>>()
    const list = vi.fn()
      .mockImplementationOnce(() => slow.promise)
      .mockImplementationOnce(async () => ok({ approvals: [approval()] }))
    const controller = new PeerApprovalsController(api({ list }))
    const reading = controller.load()
    controller.consumeChanged(1)
    await waitFor(() => { expect(controller.store.getSnapshot().approvals).toEqual([approval()]) })
    slow.resolve(ok({ approvals: [] }))
    await reading
    // The pushed refresh started a newer read; the older answer is ignored.
    expect(controller.store.getSnapshot().approvals).toEqual([approval()])
  })

  it('removes the card and shows a short note when someone else answered first', async () => {
    const answer = vi.fn(async (request: { askId: string }) => ok({ accepted: false, askId: request.askId }))
    let current: readonly PeerApprovalItem[] = [approval()]
    const list = vi.fn(async () => ok({ approvals: current }))
    const controller = new PeerApprovalsController(api({ list, answer }))
    await controller.load()
    current = []
    controller.inject().answerPeerApproval('ask-1', 'allowed-once')
    await waitFor(() => { expect(controller.store.getSnapshot().notice).toEqual({ kind: 'already-settled' }) })
    expect(answer).toHaveBeenCalledWith({ askId: 'ask-1', outcome: 'allowed-once' })
    expect(controller.store.getSnapshot().approvals).toEqual([])
    // Answering refreshes the list.
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('ignores a list read that began before an answer', async () => {
    const slow = Promise.withResolvers<RemoteResult<{ approvals: readonly PeerApprovalItem[] }>>()
    const list = vi.fn()
      .mockImplementationOnce(async () => ok({ approvals: [approval()] }))
      .mockImplementationOnce(() => slow.promise)
      .mockImplementationOnce(async () => ok({ approvals: [] }))
    const answer = vi.fn(async (request: { askId: string }) => ok({ accepted: true, askId: request.askId }))
    const controller = new PeerApprovalsController(api({ list, answer }))
    await controller.load()
    expect(controller.store.getSnapshot().approvals).toEqual([approval()])
    const stale = controller.load()
    controller.inject().answerPeerApproval('ask-1', 'allowed-once')
    await waitFor(() => { expect(controller.store.getSnapshot().approvals).toEqual([]) })
    slow.resolve(ok({ approvals: [approval()] }))
    await stale
    expect(controller.store.getSnapshot().approvals).toEqual([])
  })

  it('clears cards and shows a notice when the list read fails after cards were shown', async () => {
    const list = vi.fn()
      .mockImplementationOnce(async () => ok({ approvals: [approval()] }))
      .mockImplementationOnce(async () => fail('gateway/internal', 'boom'))
    const controller = new PeerApprovalsController(api({ list }))
    await controller.load()
    expect(controller.store.getSnapshot().approvals).toEqual([approval()])
    await controller.load()
    expect(controller.store.getSnapshot().approvals).toEqual([])
    expect(controller.store.getSnapshot().notice).toEqual({ kind: 'failed', detail: 'boom' })
  })

  it('keeps the card and reports a failure when answering fails', async () => {
    const answer = vi.fn(async () => fail<{ accepted: boolean; askId: string }>('gateway/internal', 'boom'))
    const controller = new PeerApprovalsController(api({
      list: vi.fn(async () => ok({ approvals: [approval()] })),
      answer,
    }))
    await controller.load()
    controller.inject().answerPeerApproval('ask-1', 'rejected')
    await waitFor(() => { expect(controller.store.getSnapshot().notice).toEqual({ kind: 'failed', detail: 'boom' }) })
    expect(controller.store.getSnapshot().approvals).toEqual([approval()])
  })

  it('keeps the card and shows an unreachable note when the device cannot be reached', async () => {
    const answer = vi.fn(async (request: { askId: string }) => ok({ accepted: false, askId: request.askId, reason: 'unreachable' as const }))
    const controller = new PeerApprovalsController(api({
      list: vi.fn(async () => ok({ approvals: [approval()] })),
      answer,
    }))
    await controller.load()
    controller.inject().answerPeerApproval('ask-1', 'allowed-once')
    await waitFor(() => { expect(controller.store.getSnapshot().notice).toEqual({ kind: 'unreachable' }) })
    expect(controller.store.getSnapshot().approvals).toEqual([approval()])
  })

  it('keeps the card and shows a refused note when the device refuses the answer', async () => {
    const answer = vi.fn(async (request: { askId: string }) => ok({ accepted: false, askId: request.askId, reason: 'refused' as const }))
    const controller = new PeerApprovalsController(api({
      list: vi.fn(async () => ok({ approvals: [approval()] })),
      answer,
    }))
    await controller.load()
    controller.inject().answerPeerApproval('ask-1', 'allowed-once')
    await waitFor(() => { expect(controller.store.getSnapshot().notice).toEqual({ kind: 'refused' }) })
    expect(controller.store.getSnapshot().approvals).toEqual([approval()])
  })
})

describe('HTTP peer approvals API', () => {
  it('posts the generated envelope and returns the list', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ result: { ok: true, value: { approvals: [approval()] } } }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const api = new HttpPeerApprovalsApi(fetch as never)
    const result = await api.list()
    expect(result).toEqual({ ok: true, value: { approvals: [approval()] } })
    const [url, init] = fetch.mock.calls[0]!
    expect(String(url)).toContain('/api/peerApprovals/list')
    expect(init?.method).toBe('POST')
    const body = JSON.parse(String(init?.body))
    expect(body).toMatchObject({ type: 'client-request', method: 'peerApprovals/list', payload: { args: {} } })
  })

  it('binds the page fetch so native fetch does not throw Illegal invocation', async () => {
    const fetch = vi.fn(function (this: unknown, _input: RequestInfo | URL, _init?: RequestInit) {
      expect(this).toBe(globalThis)
      return Promise.resolve(new Response(JSON.stringify({ result: { ok: true, value: { approvals: [] } } }), { status: 200, headers: { 'content-type': 'application/json' } }))
    })
    const api = new HttpPeerApprovalsApi(fetch as never)
    const result = await api.list()
    expect(result).toEqual({ ok: true, value: { approvals: [] } })
  })

  it('maps a 404 to an absent host', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('not found', { status: 404 }))
    const api = new HttpPeerApprovalsApi(fetch as never)
    const result = await api.list()
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('gateway/service-unavailable')
  })

  it('sends the answer request and surfaces a host error', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ result: { ok: false, error: { code: 'peer/forbidden', message: 'no' } } }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const api = new HttpPeerApprovalsApi(fetch as never)
    const result = await api.answer({ askId: 'ask-1', outcome: 'rejected' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('peer/forbidden')
      expect(result.error.message).toBe('no')
    }
    const body = JSON.parse(String(fetch.mock.calls[0]![1]?.body))
    expect(body.payload).toEqual({ args: { request: { askId: 'ask-1', outcome: 'rejected' } } })
  })
})

describe('peer approvals overlay', () => {
  it('shows caller, full multi-line command, cwd, and answers without a modal', async () => {
    const command = 'echo "<img onerror=alert(1)>"\n  second line\nthird line'
    const answer = vi.fn(async (request: { askId: string }) => ok({ accepted: true, askId: request.askId }))
    let current: readonly PeerApprovalItem[] = [approval({ command })]
    await overlayView(api({
      list: vi.fn(async () => ok({ approvals: current })),
      answer,
    }))
    const card = await screen.findByRole('article', { name: 'Command: Laptop' })
    expect(within(card).getByText(en.stickApprovalFrom.replace('{caller}', 'Laptop'))).toBeTruthy()
    const pre = within(card).getByLabelText(en.stickApprovalCommand)
    expect(pre.textContent).toBe(command)
    expect(pre.querySelector('img')).toBeNull()
    expect(pre.innerHTML).toContain('&lt;img')
    expect(within(card).getByText('/home/adam')).toBeTruthy()
    expect(within(card).getByText(en.stickApprovalLines.replace('{lines}', '3'))).toBeTruthy()
    const allow = within(card).getByRole('button', { name: en.stickApprovalAllowOnce })
    expect(allow.hasAttribute('autofocus')).toBe(false)
    expect(document.activeElement).not.toBe(allow)
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => { expect(allow.hasAttribute('disabled')).toBe(false) }, { timeout: 2000 })
    current = []
    fireEvent.click(allow)
    await waitFor(() => { expect(answer).toHaveBeenCalledWith({ askId: 'ask-1', outcome: 'allowed-once' }) })
    await waitFor(() => { expect(screen.queryByRole('article')).toBeNull() })
  })

  it('uses the singular line count for a single-line command', async () => {
    await overlayView(api({
      list: vi.fn(async () => ok({ approvals: [approval({ command: 'printf hi' })] })),
    }))
    const card = await screen.findByRole('article', { name: 'Command: Laptop' })
    expect(within(card).getByText('1 line')).toBeTruthy()
    expect(within(card).queryByText('1 lines')).toBeNull()
  })

  it('hides the peer overlay while the stick overlay is present', async () => {
    const stick = createSnapshotStore(true)
    await overlayView(api({
      list: vi.fn(async () => ok({ approvals: [approval()] })),
    }), stick)
    expect(screen.queryByRole('article')).toBeNull()
    act(() => { stick.set(false) })
    expect(await screen.findByRole('article')).toBeTruthy()
  })

  it('shows two pending requests and answers the displayed one', async () => {
    const first = approval({ askId: 'ask-1', command: 'first command', createdAt: 1 })
    const second: PeerApprovalItem = { askId: 'ask-2', kind: 'write', caller: 'Laptop', path: '/tmp/second', cwd: '/home/adam', createdAt: 2 }
    const answer = vi.fn(async (request: { askId: string }) => ok({ accepted: true, askId: request.askId }))
    await overlayView(api({
      list: vi.fn(async () => ok({ approvals: [second, first] })),
      answer,
    }))
    const cards = await screen.findAllByRole('article')
    expect(cards.map(card => card.textContent)).toEqual([
      expect.stringContaining('first command'),
      expect.stringContaining('/tmp/second'),
    ])
    const allow = within(cards[0]!).getByRole('button', { name: en.stickApprovalAllowOnce })
    await waitFor(() => { expect(allow.hasAttribute('disabled')).toBe(false) }, { timeout: 2000 })
    fireEvent.click(allow)
    await waitFor(() => { expect(answer).toHaveBeenCalledWith({ askId: 'ask-1', outcome: 'allowed-once' }) })
  })

  it('removes the card with a short note when someone else answered first', async () => {
    const answer = vi.fn(async (request: { askId: string }) => ok({ accepted: false, askId: request.askId }))
    let current: readonly PeerApprovalItem[] = [approval()]
    await overlayView(api({
      list: vi.fn(async () => ok({ approvals: current })),
      answer,
    }))
    const allow = await screen.findByRole('button', { name: en.stickApprovalAllowOnce })
    await waitFor(() => { expect(allow.hasAttribute('disabled')).toBe(false) }, { timeout: 2000 })
    current = []
    fireEvent.click(allow)
    await waitFor(() => { expect(screen.queryByRole('article')).toBeNull() })
    expect(await screen.findByText(en.stickApprovalAlreadySettled)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows the unreachable note and keeps the card when the device cannot be reached', async () => {
    const answer = vi.fn(async (request: { askId: string }) => ok({ accepted: false, askId: request.askId, reason: 'unreachable' as const }))
    await overlayView(api({
      list: vi.fn(async () => ok({ approvals: [approval()] })),
      answer,
    }))
    const allow = await screen.findByRole('button', { name: en.stickApprovalAllowOnce })
    await waitFor(() => { expect(allow.hasAttribute('disabled')).toBe(false) }, { timeout: 2000 })
    fireEvent.click(allow)
    expect(await screen.findByText(en.stickApprovalUnreachable)).toBeTruthy()
    expect(screen.getByRole('article')).toBeTruthy()
  })

  it('shows the refused note and keeps the card when the device refuses the answer', async () => {
    const answer = vi.fn(async (request: { askId: string }) => ok({ accepted: false, askId: request.askId, reason: 'refused' as const }))
    await overlayView(api({
      list: vi.fn(async () => ok({ approvals: [approval()] })),
      answer,
    }))
    const allow = await screen.findByRole('button', { name: en.stickApprovalAllowOnce })
    await waitFor(() => { expect(allow.hasAttribute('disabled')).toBe(false) }, { timeout: 2000 })
    fireEvent.click(allow)
    expect(await screen.findByText(en.stickApprovalRefused)).toBeTruthy()
    expect(screen.getByRole('article')).toBeTruthy()
  })

  it('shows nothing on an older host without the namespace', async () => {
    const { container } = render(<div data-testid="host" />)
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const locale = localeFor(ctx)
    const controller = new PeerApprovalsController(api({
      list: vi.fn(async (): Promise<RemoteResult<{ approvals: readonly PeerApprovalItem[] }>> => fail('gateway/service-unavailable', 'not here')),
    }))
    await controller.load()
    const { hooks, ...actions } = controller.inject()
    const props = {
      ...actions,
      usePeerApprovals: bindSnapshotSelector(hooks.peerApprovals),
      useStickOverlayPresent: bindSnapshotSelector(createSnapshotStore(false)),
      useCurrentSessionId: bindSnapshotSelector(createSnapshotStore<string | undefined>(undefined)),
      t: locale.bind('stickAccess'),
    } as ComponentProps<typeof PeerApprovalsOverlay>
    const { container: overlay } = render(<PeerApprovalsOverlay {...props} />)
    expect(overlay.innerHTML).toBe('')
    expect(container.innerHTML).toBe('<div data-testid="host"></div>')
  })

  it('blocks Allow, but not Refuse, right after the list moved', async () => {
    const asks = ['ask-1', 'ask-2'].map((askId, index) => approval({
      askId, command: `command ${askId}`, createdAt: index,
    }))
    const answer = vi.fn(async (request: { askId: string }) => ok({ accepted: true, askId: request.askId }))
    let current: readonly PeerApprovalItem[] = asks
    const { controller } = await overlayView(api({
      list: vi.fn(async () => ok({ approvals: current })),
      answer,
    }))
    await screen.findByText('command ask-2')
    const allowOf = () => screen.getAllByRole('button', { name: en.stickApprovalAllowOnce }).at(-1)!
    await waitFor(() => { expect(allowOf().hasAttribute('disabled')).toBe(false) }, { timeout: 2000 })
    current = [asks[1]!]
    act(() => { controller.consumeChanged(1) })
    await waitFor(() => { expect(screen.queryByText('command ask-1')).toBeNull() })
    fireEvent.click(allowOf())
    expect(answer).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: en.stickApprovalRefuse }).hasAttribute('disabled')).toBe(false)
  })

  it('removes a withdrawn request when the pushed count reaches zero', async () => {
    const { controller } = await overlayView(api({
      list: vi.fn(async () => ok({ approvals: [approval()] })),
    }))
    expect(await screen.findByRole('article')).toBeTruthy()
    act(() => { controller.consumeChanged(0) })
    await waitFor(() => { expect(screen.queryByRole('article')).toBeNull() })
  })

  it('shows a session permission ask with needsUser, requester, tool, and reason', async () => {
    const answer = vi.fn(async (request: { askId: string }) => ok({ accepted: true, askId: request.askId }))
    const sessionAsk: PeerApprovalItem = {
      askId: 'chat-ask-1',
      kind: 'approval',
      caller: 'beta',
      createdAt: 1,
      sessionId: 'chat-1',
      device: 'beta',
      requester: { kind: 'agent', device: 'laptop', sessionId: 'caller-1' },
      needsUser: true,
      needsUserReason: 'destructive command: deletion',
      toolName: 'bash',
      reason: 'bash needs approval',
      source: 'local',
    }
    await overlayView(api({
      list: vi.fn(async () => ok({ approvals: [sessionAsk] })),
      answer,
    }))
    const card = await screen.findByRole('article', { name: 'Permission: beta' })
    expect(within(card).getByText(en.stickApprovalNeedsUser)).toBeTruthy()
    expect(within(card).getByText('destructive command: deletion')).toBeTruthy()
    expect(within(card).getByText(en.stickApprovalRequesterAgent.replace('{device}', 'laptop'))).toBeTruthy()
    expect(within(card).getByText('bash')).toBeTruthy()
    expect(within(card).getByText('bash needs approval')).toBeTruthy()
    const allow = within(card).getByRole('button', { name: en.stickApprovalAllowOnce })
    await waitFor(() => { expect(allow.hasAttribute('disabled')).toBe(false) }, { timeout: 2000 })
    fireEvent.click(allow)
    await waitFor(() => { expect(answer).toHaveBeenCalledWith({ askId: 'chat-ask-1', outcome: 'allowed-once' }) })
  })

  it('shows a session question and answers a single-select option', async () => {
    const answer = vi.fn(async (request: { askId: string }) => ok({ accepted: true, askId: request.askId }))
    const questionAsk: PeerApprovalItem = {
      askId: 'chat-q-1',
      kind: 'question',
      caller: 'beta',
      createdAt: 1,
      sessionId: 'chat-1',
      requester: { kind: 'user' },
      needsUser: false,
      questions: [{
        id: 'colour',
        question: 'Which colour?',
        options: [{ label: 'red' }, { label: 'blue' }],
      }],
      source: 'local',
    }
    await overlayView(api({
      list: vi.fn(async () => ok({ approvals: [questionAsk] })),
      answer,
    }))
    const card = await screen.findByRole('article', { name: 'Question: beta' })
    expect(within(card).getByText('Which colour?')).toBeTruthy()
    expect(within(card).getByText(en.stickApprovalRequesterUser.replace('{device}', 'beta'))).toBeTruthy()
    fireEvent.click(within(card).getByRole('button', { name: 'blue' }))
    await waitFor(() => {
      expect(answer).toHaveBeenCalledWith({ askId: 'chat-q-1', answers: { answers: [{ id: 'colour', selected: ['blue'] }] } })
    })
  })

  it('sends the stable option id when an option label was redacted', async () => {
    const answer = vi.fn(async (request: { askId: string }) => ok({ accepted: true, askId: request.askId }))
    const questionAsk: PeerApprovalItem = {
      askId: 'chat-q-redacted',
      kind: 'question',
      caller: 'beta',
      createdAt: 1,
      sessionId: 'chat-1',
      requester: { kind: 'user' },
      needsUser: false,
      questions: [{
        id: 'colour',
        question: 'Which secret?',
        options: [
          { label: 'Use password=[redacted]', optionId: 'option-0' },
          { label: 'Other', optionId: 'option-1' },
        ],
      }],
      source: 'local',
    }
    await overlayView(api({
      list: vi.fn(async () => ok({ approvals: [questionAsk] })),
      answer,
    }))
    const card = await screen.findByRole('article', { name: 'Question: beta' })
    fireEvent.click(within(card).getByRole('button', { name: 'Use password=[redacted]' }))
    await waitFor(() => {
      expect(answer).toHaveBeenCalledWith({
        askId: 'chat-q-redacted',
        answers: { answers: [{ id: 'colour', selected: ['option-0'] }] },
      })
    })
  })

  it('collects a multi-select question answer before submitting', async () => {
    const answer = vi.fn(async (request: { askId: string }) => ok({ accepted: true, askId: request.askId }))
    const questionAsk: PeerApprovalItem = {
      askId: 'chat-q-2',
      kind: 'question',
      caller: 'beta',
      createdAt: 1,
      sessionId: 'chat-1',
      questions: [{
        id: 'scope',
        question: 'Which scopes?',
        multiSelect: true,
        options: [{ label: 'one' }, { label: 'all' }],
      }],
      source: 'local',
    }
    await overlayView(api({
      list: vi.fn(async () => ok({ approvals: [questionAsk] })),
      answer,
    }))
    const card = await screen.findByRole('article', { name: 'Question: beta' })
    fireEvent.click(within(card).getByRole('button', { name: 'one' }))
    fireEvent.click(within(card).getByRole('button', { name: 'all' }))
    fireEvent.click(within(card).getByRole('button', { name: en.stickApprovalAnswer }))
    await waitFor(() => {
      expect(answer).toHaveBeenCalledWith({ askId: 'chat-q-2', answers: { answers: [{ id: 'scope', selected: ['one', 'all'] }] } })
    })
  })
})


describe('peer approvals overlay duplicate hiding', () => {
  it('hides a local ask for the open chat but keeps other chats and devices visible', async () => {
    const currentSessionId = createSnapshotStore<string | undefined>('chat-open')
    const localOpen = approval({ askId: 'local-open', kind: 'approval', sessionId: 'chat-open', source: 'local', command: 'rm -rf /tmp/x' })
    const localOther = approval({ askId: 'local-other', kind: 'approval', sessionId: 'chat-other', source: 'local', command: 'rm -rf /tmp/y' })
    const remote = approval({ askId: 'remote-1', kind: 'approval', sessionId: 'chat-open', source: 'remote', host: 'beta', command: 'rm -rf /tmp/z' })
    const controller = new PeerApprovalsController(api({ list: vi.fn(async () => ok({ approvals: [localOpen, localOther, remote] })) }))
    await controller.load()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const locale = localeFor(ctx)
    const { hooks, ...actions } = controller.inject()
    const props = {
      ...actions,
      usePeerApprovals: bindSnapshotSelector(hooks.peerApprovals),
      useStickOverlayPresent: bindSnapshotSelector(createSnapshotStore(false)),
      useCurrentSessionId: bindSnapshotSelector(currentSessionId),
      t: locale.bind('stickAccess'),
    } as ComponentProps<typeof PeerApprovalsOverlay>
    render(<PeerApprovalsOverlay {...props} />)
    expect(screen.queryByText('rm -rf /tmp/x')).toBeNull()
    expect(screen.getByText('rm -rf /tmp/y')).toBeTruthy()
    expect(screen.getByText('rm -rf /tmp/z')).toBeTruthy()
  })
})
