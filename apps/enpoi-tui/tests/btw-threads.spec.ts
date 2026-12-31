/** btw thread store: per-thread state, parallel answers, host merge, busy/draft. */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  btwThreads,
  BTW_MAX_LOCAL_THREADS,
  type BtwAskFacade,
  type BtwHostThreadTurn,
} from '../src/components/sidePanel/btw/threads.js'

interface FakeCall {
  readonly question: string
  readonly options: NonNullable<Parameters<BtwAskFacade>[1]>
  readonly resolve: (result: Awaited<ReturnType<BtwAskFacade>>) => void
  readonly reject: (error: unknown) => void
}

function fakeAsk(): { readonly calls: FakeCall[]; readonly ask: BtwAskFacade } {
  const calls: FakeCall[] = []
  const ask: BtwAskFacade = (question, options) => new Promise((resolve, reject) => {
    calls.push({ question, options: options ?? {}, resolve, reject })
  })
  return { calls, ask }
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

function hostTurn(
  question: string,
  answer: string | undefined,
  running: boolean,
  extra: Partial<BtwHostThreadTurn> = {},
): BtwHostThreadTurn {
  return {
    question,
    ...answer === undefined ? {} : { answer },
    truncated: false,
    time: 1,
    running,
    ...extra,
  }
}

const submit = (sessionId: string, question: string, ask: BtwAskFacade) =>
  btwThreads.submit(sessionId, question, ask, { hostThreads: true })

beforeEach(() => {
  btwThreads.resetForTest()
})

describe('btw thread store', () => {
  it('keeps per-thread turns, draft, selection and seen marker; session-level model/focus/host list', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-1'
    const r1 = submit(s, 'q1', ask)
    expect(r1.ok).toBe(true)
    const firstId = btwThreads.get(s)!.threadId
    calls[0].resolve({ answer: 'a1', threadId: firstId })
    await flush()
    btwThreads.setDraft(s, 'draft-1')
    btwThreads.setModel(s, 'prov', 'model-x', 'high')
    btwThreads.requestComposerFocus(s)
    btwThreads.refreshThreads(s, [{ threadId: firstId, question: 'q1', running: false }])
    const firstTurnId = btwThreads.get(s)!.turns[0].turnId
    btwThreads.select(s, firstTurnId)
    btwThreads.newTopic(s)
    const secondId = btwThreads.get(s)!.threadId
    expect(secondId).not.toBe(firstId)
    expect(btwThreads.get(s)!.turns).toHaveLength(0)
    expect(btwThreads.get(s)!.draft).toBe('')
    expect(btwThreads.get(s)!.selectedTurnId).toBeNull()
    expect(btwThreads.get(s)!.model).toEqual({ provider: 'prov', model: 'model-x', effort: 'high' })
    expect(btwThreads.get(s)!.composerFocusRequest).toBe(1)
    expect(btwThreads.get(s)!.threads).toEqual([{ threadId: firstId, question: 'q1', running: false }])
    btwThreads.setDraft(s, 'draft-2')
    btwThreads.switchThread(s, {
      threadId: firstId,
      question: 'q1',
      running: false,
      turns: [hostTurn('q1', 'a1', false)],
    })
    expect(btwThreads.get(s)!.threadId).toBe(firstId)
    expect(btwThreads.get(s)!.draft).toBe('draft-1')
    expect(btwThreads.get(s)!.selectedTurnId).toBe(firstTurnId)
    expect(btwThreads.get(s)!.turns[0].answer).toBe('a1')
    btwThreads.switchThread(s, { threadId: secondId, question: '', running: false, turns: [] })
    expect(btwThreads.get(s)!.draft).toBe('draft-2')
  })

  it('writes submit text and result to the thread it started in, even after newTopic; first ask newThreadId, later threadId', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-2'
    submit(s, 'q1', ask)
    const firstId = btwThreads.get(s)!.threadId
    expect(calls[0].options.newThreadId).toBe(firstId)
    expect(calls[0].options.threadId).toBeUndefined()
    calls[0].resolve({ answer: 'a1', threadId: firstId })
    await flush()
    expect(btwThreads.get(s)!.hostThreadId).toBe(firstId)
    submit(s, 'q2', ask)
    expect(calls[1].options.threadId).toBe(firstId)
    expect(calls[1].options.newThreadId).toBeUndefined()
    btwThreads.newTopic(s)
    const secondId = btwThreads.get(s)!.threadId
    expect(secondId).not.toBe(firstId)
    calls[1].options.onText?.('partial ')
    calls[1].resolve({ answer: 'a2', threadId: firstId })
    await flush()
    expect(btwThreads.get(s)!.turns).toHaveLength(0)
    btwThreads.switchThread(s, {
      threadId: firstId,
      question: 'q1',
      running: false,
      turns: [hostTurn('q1', 'a1', false)],
    })
    const turns = btwThreads.get(s)!.turns
    expect(turns.map(turn => turn.question)).toEqual(['q1', 'q2'])
    expect(turns[1].answer).toBe('a2')
    expect(turns[1].phase).toBe('completed')
  })

  it('newTopic shows a fresh empty thread, keeps the old one running, and reuses an empty shown thread', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-3'
    submit(s, 'q1', ask)
    const firstId = btwThreads.get(s)!.threadId
    btwThreads.newTopic(s)
    const secondId = btwThreads.get(s)!.threadId
    expect(secondId).not.toBe(firstId)
    expect(btwThreads.get(s)!.turns).toHaveLength(0)
    calls[0].resolve({ answer: 'a1', threadId: firstId })
    await flush()
    expect(btwThreads.get(s)!.unread.count).toBe(1)
    btwThreads.setDraft(s, 'scratch')
    btwThreads.newTopic(s)
    expect(btwThreads.get(s)!.threadId).toBe(secondId)
    expect(btwThreads.get(s)!.draft).toBe('')
    btwThreads.switchThread(s, {
      threadId: firstId,
      question: 'q1',
      running: false,
      turns: [hostTurn('q1', 'a1', false)],
    })
    expect(btwThreads.get(s)!.turns[0].answer).toBe('a1')
  })

  it('switchThread merges host turns by id and never overwrites a locally running turn', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-4'
    submit(s, 'q1', ask)
    const ourId = btwThreads.get(s)!.threadId
    const localTurnId = btwThreads.get(s)!.turns[0].turnId
    btwThreads.switchThread(s, {
      threadId: ourId,
      question: 'q1',
      running: true,
      turns: [hostTurn('q1', 'host partial', true)],
    })
    expect(btwThreads.get(s)!.turns).toHaveLength(1)
    expect(btwThreads.get(s)!.turns[0].turnId).toBe(localTurnId)
    expect(btwThreads.get(s)!.turns[0].phase).toBe('running')
    expect(btwThreads.get(s)!.turns[0].answer).toBe('')
    expect(btwThreads.get(s)!.activeTurnId).toBe(localTurnId)
    calls[0].resolve({ answer: 'local final', threadId: ourId })
    await flush()
    expect(btwThreads.get(s)!.turns[0].answer).toBe('local final')
    expect(btwThreads.get(s)!.turns[0].phase).toBe('completed')
    btwThreads.switchThread(s, {
      threadId: 'host-2',
      question: 'hq',
      running: false,
      turns: [hostTurn('hq', 'ha', false)],
    })
    expect(btwThreads.get(s)!.threadId).toBe('host-2')
    expect(btwThreads.get(s)!.hostThreadId).toBe('host-2')
    expect(btwThreads.get(s)!.turns.map(turn => turn.question)).toEqual(['hq'])
    expect(btwThreads.get(s)!.turns[0].answer).toBe('ha')
    btwThreads.switchThread(s, {
      threadId: ourId,
      question: 'q1',
      running: false,
      turns: [hostTurn('q1', 'local final', false)],
    })
    expect(btwThreads.get(s)!.turns).toHaveLength(1)
    expect(btwThreads.get(s)!.turns[0].answer).toBe('local final')
  })

  it('closeThread aborts and closes only the shown thread, using our own id before the first answer', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-5'
    submit(s, 'q1', ask)
    const firstId = btwThreads.get(s)!.threadId
    const closed: string[] = []
    expect(btwThreads.closeThread(s, (id) => { closed.push(id) })).toBe(true)
    expect(closed).toEqual([firstId])
    expect(calls[0].options.signal?.aborted).toBe(true)
    expect(btwThreads.get(s)!.turns).toHaveLength(0)
    expect(btwThreads.get(s)!.threadId).not.toBe(firstId)
    calls[0].resolve({ answer: 'late', threadId: firstId })
    await flush()
    expect(btwThreads.get(s)!.turns).toHaveLength(0)
    submit(s, 'q2', ask)
    const secondId = btwThreads.get(s)!.threadId
    calls[1].resolve({ answer: 'a2', threadId: secondId })
    await flush()
    btwThreads.newTopic(s)
    const thirdId = btwThreads.get(s)!.threadId
    submit(s, 'q3', ask)
    const closed2: string[] = []
    btwThreads.closeThread(s, (id) => { closed2.push(id) })
    expect(closed2).toEqual([thirdId])
    expect(calls[2].options.signal?.aborted).toBe(true)
    expect(btwThreads.get(s)!.threadId).toBe(secondId)
    expect(btwThreads.get(s)!.turns[0].answer).toBe('a2')
    btwThreads.newTopic(s)
    submit(s, 'q4', ask)
    const fourthId = btwThreads.get(s)!.threadId
    calls[3].resolve({ answer: 'a4', threadId: 'host-4' })
    await flush()
    const closed3: string[] = []
    btwThreads.closeThread(s, (id) => { closed3.push(id) })
    expect(closed3).toEqual(['host-4'])
    expect(fourthId).not.toBe('host-4')
  })

  it('abortActive stops only the shown thread and ignores its late result', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-6'
    submit(s, 'q1', ask)
    const firstId = btwThreads.get(s)!.threadId
    btwThreads.newTopic(s)
    submit(s, 'q2', ask)
    const secondId = btwThreads.get(s)!.threadId
    expect(btwThreads.abortActive(s)).toBe(true)
    expect(btwThreads.get(s)!.turns[0].phase).toBe('cancelled')
    expect(calls[1].options.signal?.aborted).toBe(true)
    expect(calls[0].options.signal?.aborted).toBe(false)
    calls[1].resolve({ answer: 'late', threadId: secondId })
    await flush()
    expect(btwThreads.get(s)!.turns[0].phase).toBe('cancelled')
    expect(btwThreads.get(s)!.turns[0].answer).toBe('')
    calls[0].resolve({ answer: 'a1', threadId: firstId })
    await flush()
    expect(btwThreads.get(s)!.unread.count).toBe(1)
    btwThreads.switchThread(s, {
      threadId: firstId,
      question: 'q1',
      running: false,
      turns: [hostTurn('q1', 'a1', false)],
    })
    expect(btwThreads.get(s)!.turns[0].phase).toBe('completed')
    expect(btwThreads.get(s)!.turns[0].answer).toBe('a1')
  })

  it('reports busy for same-thread and host side-chat/busy, keeps draft, and leaves no phantom turn', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-7'
    submit(s, 'q1', ask)
    btwThreads.setDraft(s, 'keep me')
    const busy = submit(s, 'q2', ask)
    expect(busy).toEqual({ ok: false, reason: 'busy' })
    expect(btwThreads.get(s)!.draft).toBe('keep me')
    expect(btwThreads.get(s)!.turns).toHaveLength(1)
    expect(btwThreads.get(s)!.refusal?.reason).toBe('busy')
    const s2 = 'sess-7b'
    btwThreads.setDraft(s2, 'ask me')
    const r = submit(s2, 'ask me', ask)
    expect(r.ok).toBe(true)
    const threadId = btwThreads.get(s2)!.threadId
    btwThreads.setDraft(s2, '')
    calls[1].resolve({ answer: null, error: 'That thread is already running.', errorCode: 'side-chat/busy' })
    await flush()
    expect(btwThreads.get(s2)!.turns).toHaveLength(0)
    expect(btwThreads.get(s2)!.draft).toBe('ask me')
    expect(btwThreads.get(s2)!.activeTurnId).toBeNull()
    expect(btwThreads.get(s2)!.refusal?.reason).toBe('busy')
    const retry = submit(s2, 'ask me', ask)
    expect(retry.ok).toBe(true)
    expect(calls[2].options.newThreadId).toBe(threadId)
    expect(calls[2].options.threadId).toBeUndefined()
    calls[2].resolve({ answer: 'a1', threadId })
    await flush()
    submit(s2, 'q2', ask)
    btwThreads.setDraft(s2, '')
    calls[3].resolve({ answer: null, error: 'busy', errorCode: 'side-chat/busy' })
    await flush()
    expect(btwThreads.get(s2)!.turns).toHaveLength(1)
    expect(btwThreads.get(s2)!.turns[0].answer).toBe('a1')
    expect(btwThreads.get(s2)!.draft).toBe('q2')
  })

  it('a failed ask does not block the next ask; newThreadId is reused until the host creates the thread', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-8'
    submit(s, 'q1', ask)
    const threadId = btwThreads.get(s)!.threadId
    calls[0].resolve({ answer: null, error: 'No response received' })
    await flush()
    expect(btwThreads.get(s)!.turns[0].phase).toBe('failed')
    expect(btwThreads.get(s)!.hostThreadId).toBeUndefined()
    const r2 = submit(s, 'q2', ask)
    expect(r2.ok).toBe(true)
    expect(calls[1].options.newThreadId).toBe(threadId)
    expect(calls[1].options.threadId).toBeUndefined()
    calls[1].resolve({ answer: 'a2', threadId })
    await flush()
    expect(btwThreads.get(s)!.hostThreadId).toBe(threadId)
    submit(s, 'q3', ask)
    expect(calls[2].options.threadId).toBe(threadId)
    expect(calls[2].options.newThreadId).toBeUndefined()
    const s2 = 'sess-8b'
    submit(s2, 'f1', ask)
    const id2 = btwThreads.get(s2)!.threadId
    calls[3].resolve({ answer: null, error: 'boom', threadId: id2 })
    await flush()
    expect(btwThreads.get(s2)!.hostThreadId).toBe(id2)
    submit(s2, 'f2', ask)
    expect(calls[4].options.threadId).toBe(id2)
  })

  it('unread counts finished/failed turns in non-shown threads and the shown thread while hidden', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-9'
    submit(s, 'q1', ask)
    const firstId = btwThreads.get(s)!.threadId
    calls[0].resolve({ answer: 'a1', threadId: firstId })
    await flush()
    expect(btwThreads.get(s)!.unread).toEqual({ count: 1, error: false })
    btwThreads.markSeen(s)
    expect(btwThreads.get(s)!.unread.count).toBe(0)
    btwThreads.newTopic(s)
    const secondId = btwThreads.get(s)!.threadId
    submit(s, 'q2', ask)
    btwThreads.switchThread(s, {
      threadId: firstId,
      question: 'q1',
      running: false,
      turns: [hostTurn('q1', 'a1', false)],
    })
    calls[1].resolve({ answer: 'a2', threadId: secondId })
    await flush()
    expect(btwThreads.get(s)!.unread).toEqual({ count: 1, error: false })
    btwThreads.switchThread(s, {
      threadId: secondId,
      question: 'q2',
      running: false,
      turns: [hostTurn('q2', 'a2', false)],
    })
    submit(s, 'q3', ask)
    btwThreads.switchThread(s, {
      threadId: firstId,
      question: 'q1',
      running: false,
      turns: [hostTurn('q1', 'a1', false)],
    })
    calls[2].resolve({ answer: null, error: 'boom' })
    await flush()
    expect(btwThreads.get(s)!.unread).toEqual({ count: 2, error: true })
    btwThreads.switchThread(s, {
      threadId: secondId,
      question: 'q2',
      running: false,
      turns: [hostTurn('q2', 'a2', false), hostTurn('q3', undefined, false, { error: 'boom' })],
    })
    btwThreads.markSeen(s)
    expect(btwThreads.get(s)!.unread.count).toBe(0)
    submit(s, 'q4', ask)
    calls[3].resolve({ answer: 'a4', threadId: secondId })
    await flush()
    expect(btwThreads.get(s)!.unread).toEqual({ count: 1, error: false })
  })

  it('bounds local threads to 8, dropping the oldest finished thread and never a running one', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-10'
    submit(s, 'q0', ask)
    const runningId = btwThreads.get(s)!.threadId
    const ids: string[] = [runningId]
    for (let index = 1; index < BTW_MAX_LOCAL_THREADS; index += 1) {
      btwThreads.newTopic(s)
      const id = btwThreads.get(s)!.threadId
      ids.push(id)
      btwThreads.setDraft(s, `draft-${index}`)
      submit(s, `q${index}`, ask)
      calls[index].resolve({ answer: `a${index}`, threadId: id })
      await flush()
    }
    expect(ids).toHaveLength(BTW_MAX_LOCAL_THREADS)
    btwThreads.newTopic(s)
    const ninthId = btwThreads.get(s)!.threadId
    expect(ninthId).not.toBe(ids[0])
    btwThreads.switchThread(s, {
      threadId: runningId,
      question: 'q0',
      running: true,
      turns: [hostTurn('q0', undefined, true)],
    })
    expect(btwThreads.get(s)!.turns).toHaveLength(1)
    expect(btwThreads.get(s)!.turns[0].phase).toBe('running')
    btwThreads.switchThread(s, { threadId: ids[1], question: 'q1', running: false, turns: [] })
    expect(btwThreads.get(s)!.draft).toBe('')
  })

  it('refreshThreads updates merged threads and exposes needsRefresh for host-running turns', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-11'
    btwThreads.switchThread(s, {
      threadId: 'host-1',
      question: 'hq',
      running: true,
      turns: [hostTurn('hq', undefined, true)],
    })
    expect(btwThreads.get(s)!.needsRefresh).toBe(true)
    expect(btwThreads.get(s)!.turns[0].phase).toBe('running')
    btwThreads.refreshThreads(s, [{
      threadId: 'host-1',
      question: 'hq',
      running: false,
      turns: [hostTurn('hq', 'done', false)],
    }])
    expect(btwThreads.get(s)!.needsRefresh).toBe(false)
    expect(btwThreads.get(s)!.turns[0].phase).toBe('completed')
    expect(btwThreads.get(s)!.turns[0].answer).toBe('done')
    expect(btwThreads.get(s)!.threads).toEqual([{ threadId: 'host-1', question: 'hq', running: false }])
    btwThreads.switchThread(s, {
      threadId: 'host-2',
      question: 'hq2',
      running: true,
      turns: [hostTurn('hq2', undefined, true)],
    })
    expect(btwThreads.get(s)!.needsRefresh).toBe(true)
    btwThreads.refreshThreads(s, [{ threadId: 'host-2', question: 'hq2', running: false }])
    expect(btwThreads.get(s)!.needsRefresh).toBe(false)
    expect(btwThreads.get(s)!.turns[0].phase).toBe('completed')
    btwThreads.newTopic(s)
    submit(s, 'local q', ask)
    const localId = btwThreads.get(s)!.threadId
    btwThreads.refreshThreads(s, [{
      threadId: localId,
      question: 'local q',
      running: false,
      turns: [hostTurn('local q', 'host answer', false)],
    }])
    expect(btwThreads.get(s)!.turns[0].phase).toBe('running')
    expect(btwThreads.get(s)!.turns[0].answer).toBe('')
    expect(btwThreads.get(s)!.needsRefresh).toBe(false)
    calls[0].resolve({ answer: 'local answer', threadId: localId })
    await flush()
    expect(btwThreads.get(s)!.turns[0].answer).toBe('local answer')
  })

  it('runs two threads in parallel and finishes them in reverse order', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-12'
    submit(s, 'q1', ask)
    const firstId = btwThreads.get(s)!.threadId
    btwThreads.newTopic(s)
    submit(s, 'q2', ask)
    const secondId = btwThreads.get(s)!.threadId
    expect(calls).toHaveLength(2)
    expect(calls[0].options.newThreadId).toBe(firstId)
    expect(calls[1].options.newThreadId).toBe(secondId)
    expect(btwThreads.get(s)!.activeTurnId).not.toBeNull()
    calls[1].resolve({ answer: 'a2', threadId: secondId })
    await flush()
    expect(btwThreads.get(s)!.turns[0].phase).toBe('completed')
    expect(btwThreads.get(s)!.turns[0].answer).toBe('a2')
    btwThreads.markSeen(s)
    expect(btwThreads.get(s)!.unread.count).toBe(0)
    calls[0].resolve({ answer: 'a1', threadId: firstId })
    await flush()
    expect(btwThreads.get(s)!.unread.count).toBe(1)
    btwThreads.switchThread(s, {
      threadId: firstId,
      question: 'q1',
      running: false,
      turns: [hostTurn('q1', 'a1', false)],
    })
    expect(btwThreads.get(s)!.turns[0].phase).toBe('completed')
    expect(btwThreads.get(s)!.turns[0].answer).toBe('a1')
  })

  it('exposes local threads for the cycle and shows a local-only thread', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-14'
    submit(s, 'q1', ask)
    const firstId = btwThreads.get(s)!.threadId
    calls[0].resolve({ answer: 'a1', threadId: firstId })
    await flush()
    btwThreads.newTopic(s)
    submit(s, 'q2', ask)
    const secondId = btwThreads.get(s)!.threadId
    const local = btwThreads.get(s)!.localThreads
    expect(local.map(thread => thread.threadId)).toEqual([firstId, secondId])
    expect(local.find(thread => thread.threadId === secondId)?.running).toBe(true)
    expect(btwThreads.showThread(s, firstId)).toBe(true)
    expect(btwThreads.get(s)!.threadId).toBe(firstId)
    expect(btwThreads.showThread(s, 'missing')).toBe(false)
  })

  it('keeps a closed thread out of older host list responses and switchThread', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-15'
    submit(s, 'q1', ask)
    const firstId = btwThreads.get(s)!.threadId
    calls[0].resolve({ answer: 'a1', threadId: firstId })
    await flush()
    btwThreads.refreshThreads(s, [{ threadId: firstId, question: 'q1', running: false }])
    expect(btwThreads.get(s)!.threads.map(thread => thread.threadId)).toEqual([firstId])
    btwThreads.closeThread(s, () => {})
    expect(btwThreads.get(s)!.threads).toEqual([])
    // An older list response that was already in flight must not resurrect it.
    btwThreads.refreshThreads(s, [{ threadId: firstId, question: 'q1', running: false }])
    expect(btwThreads.get(s)!.threads).toEqual([])
    btwThreads.switchThread(s, {
      threadId: firstId,
      question: 'q1',
      running: false,
      turns: [hostTurn('q1', 'a1', false)],
    })
    expect(btwThreads.get(s)!.threadId).not.toBe(firstId)
    expect(btwThreads.get(s)!.turns).toHaveLength(0)
  })

  it('pruneThreads keeps a finished thread with an unsent draft when another finished thread has none', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-16'
    submit(s, 'q0', ask)
    const draftId = btwThreads.get(s)!.threadId
    calls[0].resolve({ answer: 'a0', threadId: draftId })
    await flush()
    btwThreads.setDraft(s, 'keep-draft')
    const ids: string[] = [draftId]
    for (let index = 1; index < BTW_MAX_LOCAL_THREADS; index += 1) {
      btwThreads.newTopic(s)
      const id = btwThreads.get(s)!.threadId
      ids.push(id)
      submit(s, `q${index}`, ask)
      calls[index].resolve({ answer: `a${index}`, threadId: id })
      await flush()
    }
    btwThreads.newTopic(s)
    // The oldest finished thread without a draft (thread 1) is dropped, not the draft thread.
    btwThreads.switchThread(s, { threadId: draftId, question: 'q0', running: false, turns: [] })
    expect(btwThreads.get(s)!.draft).toBe('keep-draft')
    btwThreads.switchThread(s, { threadId: ids[1], question: 'q1', running: false, turns: [] })
    expect(btwThreads.get(s)!.draft).toBe('')
  })

  it('after a stop, an immediate ask refused with side-chat/busy keeps the draft and reports busy', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-17'
    submit(s, 'q1', ask)
    const threadId = btwThreads.get(s)!.threadId
    expect(btwThreads.abortActive(s)).toBe(true)
    expect(btwThreads.get(s)!.turns[0].phase).toBe('cancelled')
    btwThreads.setDraft(s, '')
    const retry = submit(s, 'q1 again', ask)
    expect(retry.ok).toBe(true)
    btwThreads.setDraft(s, '')
    calls[1].resolve({ answer: null, error: 'That thread is already running.', errorCode: 'side-chat/busy' })
    await flush()
    expect(btwThreads.get(s)!.turns).toHaveLength(1)
    expect(btwThreads.get(s)!.turns[0].phase).toBe('cancelled')
    expect(btwThreads.get(s)!.draft).toBe('q1 again')
    expect(btwThreads.get(s)!.refusal?.reason).toBe('busy')
    expect(calls[1].options.threadId).toBe(threadId)
  })

  it('retries once with newThreadId when a stopped first ask hits side-chat/thread-not-found', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-18'
    submit(s, 'q1', ask)
    const threadId = btwThreads.get(s)!.threadId
    expect(btwThreads.abortActive(s)).toBe(true)
    const retry = submit(s, 'q2', ask)
    expect(retry.ok).toBe(true)
    expect(calls[1].options.threadId).toBe(threadId)
    calls[1].resolve({ answer: null, error: 'Thread not found', errorCode: 'side-chat/thread-not-found', threadId })
    await flush()
    expect(calls).toHaveLength(3)
    expect(calls[2].options.newThreadId).toBe(threadId)
    expect(calls[2].options.threadId).toBeUndefined()
    calls[2].resolve({ answer: 'a2', threadId })
    await flush()
    const turns = btwThreads.get(s)!.turns
    expect(turns).toHaveLength(2)
    expect(turns[1].phase).toBe('completed')
    expect(turns[1].answer).toBe('a2')
    expect(btwThreads.get(s)!.hostThreadId).toBe(threadId)
  })

  it('does not retry more than once when the host still says thread-not-found', async () => {
    const { calls, ask } = fakeAsk()
    const s = 'sess-19'
    submit(s, 'q1', ask)
    const threadId = btwThreads.get(s)!.threadId
    expect(btwThreads.abortActive(s)).toBe(true)
    submit(s, 'q2', ask)
    calls[1].resolve({ answer: null, error: 'Thread not found', errorCode: 'side-chat/thread-not-found', threadId })
    await flush()
    expect(calls).toHaveLength(3)
    calls[2].resolve({ answer: null, error: 'Thread not found', errorCode: 'side-chat/thread-not-found', threadId })
    await flush()
    expect(calls).toHaveLength(3)
    expect(btwThreads.get(s)!.turns[1].phase).toBe('failed')
    expect(btwThreads.get(s)!.hostThreadId).toBeUndefined()
    submit(s, 'q3', ask)
    expect(calls[3].options.newThreadId).toBe(threadId)
  })

  it('keeps the snapshot fields and method names the components use', () => {
    const s = 'sess-13'
    btwThreads.setDraft(s, 'x')
    const snap = btwThreads.get(s)!
    expect(snap).toMatchObject({
      sessionId: s,
      threads: [],
      composerFocusRequest: 0,
      generation: 0,
      turns: [],
      activeTurnId: null,
      draft: 'x',
      selectedTurnId: null,
      unread: { count: 0, error: false },
      needsRefresh: false,
    })
    expect(typeof snap.threadId).toBe('string')
    expect(typeof snap.createdAt).toBe('number')
    expect(typeof snap.version).toBe('number')
    expect(typeof btwThreads.subscribe).toBe('function')
    expect(typeof btwThreads.get).toBe('function')
    expect(typeof btwThreads.submit).toBe('function')
    expect(typeof btwThreads.abortActive).toBe('function')
    expect(typeof btwThreads.newTopic).toBe('function')
    expect(typeof btwThreads.requestComposerFocus).toBe('function')
    expect(typeof btwThreads.setModel).toBe('function')
    expect(typeof btwThreads.refreshThreads).toBe('function')
    expect(typeof btwThreads.switchThread).toBe('function')
    expect(typeof btwThreads.closeThread).toBe('function')
    expect(typeof btwThreads.setDraft).toBe('function')
    expect(typeof btwThreads.select).toBe('function')
    expect(typeof btwThreads.selectedTurn).toBe('function')
    expect(typeof btwThreads.moveSelection).toBe('function')
    expect(typeof btwThreads.markSeen).toBe('function')
    expect(typeof btwThreads.resetForTest).toBe('function')
  })
})
