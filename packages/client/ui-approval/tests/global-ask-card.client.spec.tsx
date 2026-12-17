// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GlobalAskCard } from '../src/client/GlobalAskCard.tsx'
import {
  createGlobalAskStore,
  type GlobalQuestionAsk, type GlobalQuestionAnswer,
} from '../src/client/global-ask.ts'
import { en } from '../src/client/locales.ts'

const t = makeTranslate(en)
const cssText = readFileSync(
  resolve(import.meta.dirname, '../src/client/GlobalAskCard.module.css'),
  'utf8',
)

/** Declarations of the first top-level rule for one exact selector. */
function ruleBody(selector: string): string {
  const match = new RegExp(`\\${selector}\\s*\\{([^}]*)\\}`, 'u').exec(cssText)
  if (match === null) throw new Error(`missing CSS rule ${selector}`)
  return match[1]!
}

function questionAsk(id: string, overrides: Partial<GlobalQuestionAsk> = {}): GlobalQuestionAsk {
  return {
    kind: 'question',
    id,
    title: 'Which deploy target?',
    sourceSessionId: 's-worker',
    sourceTitle: 'Jarvis worker',
    questions: [{
      id: 'target',
      question: 'Which deploy target?',
      options: [{ label: 'staging' }, { label: 'prod' }],
    }],
    ...overrides,
  }
}

afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('global ask store', () => {
  it('dismiss removes the card locally without answering or cancelling the ask', () => {
    const store = createGlobalAskStore()
    const answer = vi.fn()
    const remove = store.addQuestion(questionAsk('q1'), answer)

    expect(store.getSnapshot()).toHaveLength(1)
    store.dismiss('q1')

    expect(store.getSnapshot()).toEqual([])
    expect(answer).not.toHaveBeenCalled()
    // A stale answer after dismissal is a no-op, and later withdrawal stays quiet.
    store.answerQuestion('q1', { answers: [{ id: 'target', selected: ['prod'] }] })
    expect(answer).not.toHaveBeenCalled()
    remove()
    expect(answer).not.toHaveBeenCalled()
  })

  it('closed-elsewhere removes a pending card from the live snapshot', () => {
    const store = createGlobalAskStore()
    const answer = vi.fn()
    const remove = store.addQuestion(questionAsk('q1'), answer)
    const listener = vi.fn()
    store.subscribe(listener)

    remove()

    expect(store.getSnapshot()).toEqual([])
    expect(listener).toHaveBeenCalled()
  })
})

describe('GlobalAskCard', () => {
  it('shows the source Session title and question summary with compact actions', () => {
    const store = createGlobalAskStore()
    store.addQuestion(questionAsk('q1'), vi.fn())
    const openSession = vi.fn()
    const view = render(
      <GlobalAskCard
        useAsks={bindSnapshotSelector(store)}
        decide={vi.fn()}
        answerQuestion={vi.fn()}
        dismiss={store.dismiss}
        openSession={openSession}
        t={t}
      />,
    )

    expect(view.container.textContent).toContain('Jarvis worker')
    expect(view.container.textContent).toContain('Which deploy target?')
    expect(view.container.querySelector('[data-global-ask-answer]')).toBeNull()
    fireEvent.click(view.getByRole('button', { name: 'Open session' }))
    expect(openSession).toHaveBeenCalledWith('s-worker')
  })

  it('expands the full question UI inline and answers through the shared ask', () => {
    const store = createGlobalAskStore()
    const answer = vi.fn()
    store.addQuestion(questionAsk('q1'), answer)
    const answerQuestion = vi.fn((id: string, value: GlobalQuestionAnswer) => { store.answerQuestion(id, value) })
    const view = render(
      <GlobalAskCard
        useAsks={bindSnapshotSelector(store)}
        decide={vi.fn()}
        answerQuestion={answerQuestion}
        dismiss={store.dismiss}
        openSession={vi.fn()}
        t={t}
      />,
    )

    fireEvent.click(view.getByRole('button', { name: 'Answer here' }))
    const answerPanel = view.container.querySelector('[data-global-ask-answer]')
    expect(answerPanel).not.toBeNull()
    const submit = view.getByRole('button', { name: 'Submit' })
    expect((submit as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(view.getByLabelText('staging'))
    fireEvent.click(submit)

    expect(answerQuestion).toHaveBeenCalledWith('q1', { answers: [{ id: 'target', selected: ['staging'] }] })
    expect(answer).toHaveBeenCalledWith({ answers: [{ id: 'target', selected: ['staging'] }] })
    expect(store.getSnapshot()).toEqual([])
  })

  it('dismisses the card locally without invoking the answer path', () => {
    const store = createGlobalAskStore()
    const answer = vi.fn()
    store.addQuestion(questionAsk('q1'), answer)
    const answerQuestion = vi.fn()
    const view = render(
      <GlobalAskCard
        useAsks={bindSnapshotSelector(store)}
        decide={vi.fn()}
        answerQuestion={answerQuestion}
        dismiss={store.dismiss}
        openSession={vi.fn()}
        t={t}
      />,
    )

    fireEvent.click(view.getByRole('button', { name: 'Dismiss' }))

    expect(store.getSnapshot()).toEqual([])
    expect(view.container.querySelector('[data-ask-id="q1"]')).toBeNull()
    expect(answerQuestion).not.toHaveBeenCalled()
    expect(answer).not.toHaveBeenCalled()
  })

  it('tracks multiple asks with a count and dismisses the newest on Escape', () => {
    const store = createGlobalAskStore()
    store.addQuestion(questionAsk('q1', { title: 'First question?', sourceTitle: 'Worker A' }), vi.fn())
    store.addQuestion(questionAsk('q2', { title: 'Second question?', sourceTitle: 'Worker B' }), vi.fn())
    const answer = vi.fn()
    store.addQuestion(questionAsk('q3', { title: 'Third question?', sourceTitle: 'Worker C' }), answer)
    const view = render(
      <GlobalAskCard
        useAsks={bindSnapshotSelector(store)}
        decide={vi.fn()}
        answerQuestion={vi.fn()}
        dismiss={store.dismiss}
        openSession={vi.fn()}
        t={t}
      />,
    )

    expect(view.container.querySelector('[data-global-ask-count]')?.textContent).toBe('3 pending asks')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(store.getSnapshot().map(ask => ask.id)).toEqual(['q1', 'q2'])
    expect(answer).not.toHaveBeenCalled()
  })

  it('keeps approval asks on their allow/reject actions', () => {
    const store = createGlobalAskStore()
    const decide = vi.fn()
    store.add({
      kind: 'approval',
      id: 'a1',
      toolName: 'peer.exec.run',
      title: 'Remote device wants to run git status',
    }, decide)
    const view = render(
      <GlobalAskCard
        useAsks={bindSnapshotSelector(store)}
        decide={decide}
        answerQuestion={vi.fn()}
        dismiss={store.dismiss}
        openSession={vi.fn()}
        t={t}
      />,
    )

    fireEvent.click(view.getByRole('button', { name: 'Allow once' }))
    expect(decide).toHaveBeenCalledWith('a1', true)
  })

  it('pins the notification stack inside the viewport with opaque surfaces and scroll', () => {
    const stack = ruleBody('.stack')
    expect(stack).toMatch(/position:\s*fixed/u)
    expect(stack).toMatch(/right:\s*16px/u)
    expect(stack).toMatch(/bottom:\s*16px/u)
    expect(stack).toMatch(/max-height:\s*calc\(100dvh - 32px\)/u)
    expect(stack).toMatch(/overflow-y:\s*auto/u)
    expect(stack).toMatch(/max-width:\s*calc\(100vw - 32px\)/u)

    const card = ruleBody('.card')
    expect(card).toMatch(/background:\s*var\(--dsw-alias-bg-layer-2\)/u)
    expect(card).not.toMatch(/transparent|rgba?\(/u)
    expect(card).toMatch(/--dsh-scrollbar-thumb-hover:\s*var\(--dsw-alias-scrollbar-hover-l2\)/u)

    const answer = ruleBody('.answer')
    expect(answer).toMatch(/max-height:/u)
    expect(answer).toMatch(/overflow-y:\s*auto/u)
  })
})
