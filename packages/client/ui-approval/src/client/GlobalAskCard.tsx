/**
 * App-shell pending-ask notification stack. Every open window shows the same
 * compact list of asks waiting outside any Session pane (a remote device's
 * exec/fs-write ask, a forwarded peer ask, or a question raised in another
 * Session). Answering settles the shared waterfall, so the first card answered
 * wins and the rest withdraw on the cancellation frame.
 *
 * Question asks raised for another Session stay compact: the card shows the
 * source Session title and question summary, offers "Open session" (navigate to
 * the asking Session where the composer-docked question UI lives), "Answer
 * here" (expand the full question form inline) and "Dismiss" (hide locally —
 * the ask stays pending and answerable in its Session or from another device).
 */
import { useEffect, useState } from 'react'
import { Button, Checkbox, Input, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  GlobalAsk, GlobalQuestionAnswer, GlobalQuestionAsk,
} from './global-ask.ts'
import css from './GlobalAskCard.module.css'

/** Overlay-injected facts and the answer callbacks. */
export interface GlobalAskInjected {
  hooks: {
    /** Pending asks, oldest first. */
    asks: HostObservable<readonly GlobalAsk[]>
  }
  /** Settle one approval; `allowed` is allow-once. */
  decide: (id: string, allowed: boolean) => void
  /** Settle one question with its structured answer batch. */
  answerQuestion: (id: string, answer: GlobalQuestionAnswer) => void
  /** Hide one ask locally without answering or cancelling it. */
  dismiss: (id: string) => void
  /** Navigate to the Session that raised an ask. */
  openSession?: (sessionId: string) => void
}

type Copy = PropsLocale<'approval'>['t']

/** One question's live draft. */
interface Draft {
  selected: string[]
  custom: string
}

const answerable = (draft: Draft): boolean => draft.selected.length > 0 || draft.custom.trim() !== ''

/**
 * The compact question form held by the frame-wide card: every question of the
 * batch, its options and one free-text field, then a single Submit. It mirrors
 * the composer's answer encoding without its paging/countdown machinery.
 */
function GlobalQuestionForm({ ask, answer, t }: {
  ask: GlobalQuestionAsk
  answer: (value: GlobalQuestionAnswer) => void
  t: Copy
}) {
  const [drafts, setDrafts] = useState<Draft[]>(() => ask.questions.map(() => ({ selected: [], custom: '' })))
  const complete = ask.questions.every((_, index) => answerable(drafts[index] as Draft))
  const update = (index: number, next: (draft: Draft) => Draft): void => {
    setDrafts(current => current.map((draft, at) => at === index ? next(draft) : draft))
  }
  const choose = (index: number, label: string, multi: boolean, checked: boolean): void => {
    update(index, (draft) => {
      if (multi) {
        return {
          ...draft,
          selected: checked
            ? (draft.selected.includes(label) ? draft.selected : [...draft.selected, label])
            : draft.selected.filter(item => item !== label),
        }
      }
      return { ...draft, selected: checked ? [label] : [] }
    })
  }
  const submit = (): void => {
    if (!complete) return
    answer({
      answers: ask.questions.map((question, index) => {
        const draft = drafts[index] as Draft
        const custom = draft.custom.trim()
        return {
          id: question.id,
          selected: question.multiSelect === true || custom === '' ? draft.selected : [],
          ...(custom === '' ? {} : { custom }),
        }
      }),
    })
  }
  return (
    <>
      {ask.questions.map((question, index) => {
        const draft = drafts[index] as Draft
        const multi = question.multiSelect === true
        return (
          <div className={css.question} key={`${question.id}-${String(index)}`}>
            <div className={css.questionText}>
              {question.header !== undefined && <div className={css.eyebrow}>{question.header}</div>}
              {question.question}
            </div>
            {question.detail !== undefined && <p className={css.description}>{question.detail}</p>}
            {(question.options ?? []).map(option => (
              <Checkbox
                key={option.label}
                checked={draft.selected.includes(option.label)}
                onChange={(checked) => { choose(index, option.label, multi, checked) }}
                label={option.description === undefined ? option.label : `${option.label} — ${option.description}`}
              />
            ))}
            <Input
              value={draft.custom}
              placeholder={t('freeText')}
              aria-label={t('freeText')}
              onChange={(event) => {
                const value = event.target.value
                update(index, current => ({
                  ...current,
                  custom: value,
                  selected: multi ? current.selected : [],
                }))
              }}
            />
          </div>
        )
      })}
      <div className={css.actions}>
        <Button size="sm" variant="primary" disabled={!complete} onClick={submit}>{t('submit')}</Button>
      </div>
    </>
  )
}

/**
 * Render the frame-wide ask stack.
 * @param props - live asks, answer callbacks, and copy.
 * @returns compact notification cards, or nothing when no ask is pending.
 */
export function GlobalAskCard(props: InjectFace<GlobalAskInjected> & PropsLocale<'approval'>) {
  const { useAsks, decide, answerQuestion, dismiss, openSession, t } = props
  const asks = useAsks(value => value)
  const [expandedId, setExpandedId] = useState<string | undefined>(undefined)

  // Escape closes the newest question notification (hides it locally; the ask
  // keeps waiting). An expanded form collapses only after the card is dismissed.
  useEffect(() => {
    if (asks.length === 0) return
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const newest = [...asks].reverse().find(ask => ask.kind === 'question')
      if (newest === undefined) return
      event.preventDefault()
      if (expandedId === newest.id) setExpandedId(undefined)
      dismiss(newest.id)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [asks, dismiss, expandedId])

  useEffect(() => {
    if (expandedId !== undefined && !asks.some(ask => ask.id === expandedId)) setExpandedId(undefined)
  }, [asks, expandedId])

  if (asks.length === 0) return null
  return (
    <div className={css.stack} role="region" aria-label={t('detail.aria')} data-global-ask="" data-ask-count={asks.length}>
      {asks.length > 1 && (
        <div className={css.count} data-global-ask-count="">{t('pendingAsks', { count: asks.length })}</div>
      )}
      {asks.map(ask => ask.kind === 'approval'
        ? (
          <div className={css.card} key={ask.id} data-ask-id={ask.id} data-ask-kind="approval">
            <div className={css.strip}>
              <StateDot state="warning" />
              <span className={css.tool}>{ask.toolName}</span>
            </div>
            <div className={css.title}>{ask.title}</div>
            {ask.description !== undefined && ask.description !== ask.title
              && <p className={css.description}>{ask.description}</p>}
            <div className={css.actions}>
              <Button size="sm" variant="primary" onClick={() => { decide(ask.id, true) }}>{t('allowOnce')}</Button>
              <Button size="sm" variant="ghost" onClick={() => { decide(ask.id, false) }}>{t('reject')}</Button>
            </div>
          </div>
        )
        : (
          <div className={css.card} key={ask.id} data-ask-id={ask.id} data-ask-kind="question">
            <div className={css.strip}>
              <StateDot state="warning" />
              <span className={css.tool}>{t('question')}</span>
              {(ask.sourceTitle ?? ask.source) !== undefined && (
                <span className={css.source} title={ask.sourceTitle ?? ask.source}>{ask.sourceTitle ?? ask.source}</span>
              )}
              <button
                type="button"
                className={css.close}
                aria-label={t('close')}
                onClick={() => { dismiss(ask.id) }}
              >×</button>
            </div>
            <div className={css.title}>{ask.title}</div>
            {ask.questions.length > 1 && (
              <div className={css.summary}>{t('questionCount', { count: ask.questions.length })}</div>
            )}
            <div className={css.actions}>
              {ask.sourceSessionId !== undefined && openSession !== undefined && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => { openSession(ask.sourceSessionId as string) }}
                >{t('openSession')}</Button>
              )}
              <Button
                size="sm"
                variant="primary"
                aria-expanded={expandedId === ask.id}
                onClick={() => { setExpandedId(current => current === ask.id ? undefined : ask.id) }}
              >{t('answerHere')}</Button>
              <Button size="sm" variant="ghost" onClick={() => { dismiss(ask.id) }}>{t('dismiss')}</Button>
            </div>
            {expandedId === ask.id && (
              <div className={css.answer} data-global-ask-answer="">
                <GlobalQuestionForm ask={ask} answer={(value) => { answerQuestion(ask.id, value) }} t={t} />
              </div>
            )}
          </div>
        ))}
    </div>
  )
}
