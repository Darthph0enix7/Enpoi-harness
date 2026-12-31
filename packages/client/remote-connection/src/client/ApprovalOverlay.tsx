/** Shared non-modal approval overlay for remote commands, file writes, and chat asks. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './ApprovalOverlay.module.css'

/** A card that just appeared or moved cannot be allowed for this long. */
const ALLOW_GUARD_MS = 700

/** One pending remote approval, normalized across the stick and peer sources. */
export interface ApprovalOverlayItem {
  readonly askId: string
  readonly kind: 'exec' | 'write' | 'approval' | 'question'
  readonly caller: string
  readonly command?: string
  readonly path?: string
  readonly cwd?: string
  readonly createdAt: number
  readonly reason?: string
  readonly sessionId?: string
  readonly device?: string
  readonly requester?: { readonly kind: 'user' | 'agent'; readonly sessionId?: string; readonly device?: string }
  readonly needsUser?: boolean
  readonly needsUserReason?: string
  readonly toolName?: string
  readonly summary?: string
  readonly questions?: readonly {
    readonly id: string
    readonly question: string
    readonly header?: string
    readonly detail?: string
    readonly multiSelect?: boolean
    readonly options?: readonly { readonly label: string; readonly description?: string; readonly optionId?: string }[]
  }[]
  readonly source?: 'local' | 'remote'
  readonly host?: string
  readonly deviceId?: string
  readonly offline?: boolean
}

/** One structured question answer item. */
export interface ApprovalOverlayAnswerItem {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

/** Brief outcome shown by the overlay. */
export type ApprovalOverlayNotice =
  | { readonly kind: 'already-settled' }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'failed'; readonly detail?: string }

/** Localized copy the overlay renders. */
export interface ApprovalOverlayLabels {
  readonly title: string
  readonly count: (count: number) => string
  readonly kindExec: string
  readonly kindWrite: string
  readonly kindApproval: string
  readonly kindQuestion: string
  readonly from: (caller: string) => string
  readonly command: string
  readonly path: string
  readonly folder: string
  readonly reason: string
  readonly summary: string
  readonly tool: string
  readonly question: string
  readonly needsUser: string
  readonly requesterAgent: (device: string) => string
  readonly requesterUser: (device: string) => string
  readonly answer: string
  readonly answerInChat: string
  readonly lines: (lines: number) => string
  readonly scrollHint: (lines: number) => string
  readonly refuse: string
  readonly allowOnce: string
  readonly alreadySettled: string
  readonly unreachable: string
  readonly refused: string
  readonly offline: string
  readonly failed: (error: string) => string
  readonly close: string
}

/** Props of the shared overlay. */
export interface ApprovalOverlayProps {
  readonly items: readonly ApprovalOverlayItem[]
  readonly notice: ApprovalOverlayNotice | null
  readonly answering: string | null
  readonly labels: ApprovalOverlayLabels
  readonly onAnswer: (askId: string, outcome: 'allowed-once' | 'rejected') => void
  readonly onAnswerQuestion?: (askId: string, answers: { readonly answers: readonly ApprovalOverlayAnswerItem[] }) => void
  readonly onDismissNotice: () => void
}

/** Build the shared overlay labels from the stick-access dictionary. */
export function approvalOverlayLabels(t: PropsLocale<'stickAccess'>['t']): ApprovalOverlayLabels {
  return {
    title: t('stickApprovalsTitle'),
    count: count => t('stickApprovalsCount', { count: String(count) }),
    kindExec: t('stickApprovalKindExec'),
    kindWrite: t('stickApprovalKindWrite'),
    kindApproval: t('stickApprovalKindApproval'),
    kindQuestion: t('stickApprovalKindQuestion'),
    from: caller => t('stickApprovalFrom', { caller }),
    command: t('stickApprovalCommand'),
    path: t('stickApprovalPath'),
    folder: t('stickApprovalFolder'),
    reason: t('stickApprovalReason'),
    summary: t('stickApprovalSummary'),
    tool: t('stickApprovalTool'),
    question: t('stickApprovalQuestion'),
    needsUser: t('stickApprovalNeedsUser'),
    requesterAgent: device => t('stickApprovalRequesterAgent', { device }),
    requesterUser: device => t('stickApprovalRequesterUser', { device }),
    answer: t('stickApprovalAnswer'),
    answerInChat: t('stickApprovalAnswerInChat'),
    lines: lines => lines === 1
      ? t('stickApprovalLine', { lines: String(lines) })
      : t('stickApprovalLines', { lines: String(lines) }),
    scrollHint: lines => lines === 1
      ? t('stickApprovalScrollHintOne')
      : t('stickApprovalScrollHint', { lines: String(lines) }),
    refuse: t('stickApprovalRefuse'),
    allowOnce: t('stickApprovalAllowOnce'),
    alreadySettled: t('stickApprovalAlreadySettled'),
    unreachable: t('stickApprovalUnreachable'),
    refused: t('stickApprovalRefused'),
    offline: t('stickApprovalOffline'),
    failed: error => t('stickApprovalFailed', { error }),
    close: t('close'),
  }
}

function ApprovalText({ labels, label, text }: {
  labels: ApprovalOverlayLabels
  label: string
  text: string
}) {
  const ref = useRef<HTMLPreElement>(null)
  const [overflow, setOverflow] = useState(false)
  const lines = text.split('\n').length

  useLayoutEffect(() => {
    const element = ref.current
    if (element === null) return undefined
    const measure = (): void => { setOverflow(element.scrollHeight > element.clientHeight + 1) }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => { window.removeEventListener('resize', measure) }
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [text])

  return <div className={css.approvalTextBlock}>
    <div className={css.approvalTextHead}>
      <span className={css.fieldLabel}>{label}</span>
      <span className={css.modelMeta}>{labels.lines(lines)}</span>
    </div>
    <pre ref={ref} className={css.approvalText} tabIndex={0} aria-label={label}>{text}</pre>
    {overflow && <span className={css.approvalScrollHint}>{labels.scrollHint(lines)}</span>}
  </div>
}

function RequesterLine({ labels, request }: { labels: ApprovalOverlayLabels; request: ApprovalOverlayItem }) {
  const requester = request.requester
  if (requester === undefined) return null
  const device = requester.device ?? request.device ?? request.caller
  return <div className={css.approvalField}>
    <span className={css.approvalReason}>
      {requester.kind === 'agent' ? labels.requesterAgent(device) : labels.requesterUser(device)}
    </span>
  </div>
}

function NeedsUserLine({ labels, request }: { labels: ApprovalOverlayLabels; request: ApprovalOverlayItem }) {
  if (request.needsUser !== true) return null
  const reason = request.needsUserReason ?? ''
  return <div className={css.approvalField}>
    <span className={css.fieldLabel}>{labels.needsUser}</span>
    <span className={css.approvalReason}>{reason === '' ? labels.needsUser : reason}</span>
  </div>
}

function OfflineLine({ labels, request }: { labels: ApprovalOverlayLabels; request: ApprovalOverlayItem }) {
  if (request.offline !== true) return null
  return <div className={css.approvalField}>
    <span className={css.approvalReason}>{labels.offline}</span>
  </div>
}

function QuestionCard({ labels, request, answering, onAnswerQuestion }: {
  labels: ApprovalOverlayLabels
  request: ApprovalOverlayItem
  answering: string | null
  onAnswerQuestion?: (askId: string, answers: { readonly answers: readonly ApprovalOverlayAnswerItem[] }) => void
}) {
  const busy = answering === request.askId
  const questions = request.questions ?? []
  const [selected, setSelected] = useState<Record<string, string[]>>({})
  const toggle = (questionId: string, label: string, multi: boolean): void => {
    setSelected((current) => {
      const existing = current[questionId] ?? []
      const next = multi
        ? existing.includes(label) ? existing.filter(item => item !== label) : [...existing, label]
        : [label]
      return { ...current, [questionId]: next }
    })
  }
  const submit = (): void => {
    if (onAnswerQuestion === undefined) return
    const answers = questions.map(question => ({
      id: question.id,
      selected: selected[question.id] ?? [],
    }))
    if (answers.some(answer => answer.selected.length === 0)) return
    onAnswerQuestion(request.askId, { answers })
  }
  const multi = questions.some(question => question.multiSelect === true)
  return <article className={css.approvalCard} aria-label={`${labels.kindQuestion}: ${request.caller}`}>
    <div className={css.approvalCardHead}>
      <span className={css.approvalKind}>{labels.kindQuestion}</span>
      <span className={css.approvalCaller}>{labels.from(request.caller)}</span>
    </div>
    <RequesterLine labels={labels} request={request} />
    <NeedsUserLine labels={labels} request={request} />
    <OfflineLine labels={labels} request={request} />
    {questions.map(question => <div key={question.id} className={css.approvalField}>
      <span className={css.fieldLabel}>{question.header ?? labels.question}</span>
      <span className={css.approvalReason}>{question.question}</span>
      {question.detail !== undefined && <span className={css.approvalReason}>{question.detail}</span>}
      {(question.options ?? []).length > 0
        ? <div className={css.actions}>
          {(question.options ?? []).map((option) => {
            const value = option.optionId ?? option.label
            const active = (selected[question.id] ?? []).includes(value)
            return <Button key={value} variant={active ? 'outline' : 'ghost'} size="sm" disabled={busy}
              onClick={() => {
                if (question.multiSelect === true) toggle(question.id, value, true)
                else if (onAnswerQuestion !== undefined) {
                  onAnswerQuestion(request.askId, { answers: [{ id: question.id, selected: [value] }] })
                }
              }}>{option.label}</Button>
          })}
        </div>
        : <span className={css.approvalReason}>{labels.answerInChat}</span>}
    </div>)}
    {multi && <div className={css.actions}>
      <Button variant="outline" size="sm" disabled={busy} onClick={submit}>{labels.answer}</Button>
    </div>}
    {!multi && questions.length === 0 && <div className={css.approvalField}>
      <span className={css.approvalReason}>{labels.answerInChat}</span>
    </div>}
  </article>
}

function ApprovalCard({ labels, request, answering, guarded, onAnswer }: {
  labels: ApprovalOverlayLabels
  request: ApprovalOverlayItem
  answering: string | null
  guarded: boolean
  onAnswer: (askId: string, outcome: 'allowed-once' | 'rejected') => void
}) {
  const busy = answering === request.askId
  const kind = request.kind === 'exec'
    ? labels.kindExec
    : request.kind === 'write' ? labels.kindWrite : labels.kindApproval
  const text = request.command ?? request.path ?? request.summary ?? request.reason ?? ''
  const textLabel = request.command !== undefined
    ? labels.command
    : request.path !== undefined
      ? labels.path
      : request.summary !== undefined
        ? labels.summary
        : labels.reason
  const reason = request.reason ?? ''
  return <article className={css.approvalCard} aria-label={`${kind}: ${request.caller}`}>
    <div className={css.approvalCardHead}>
      <span className={css.approvalKind}>{kind}</span>
      <span className={css.approvalCaller}>{labels.from(request.caller)}</span>
    </div>
    <RequesterLine labels={labels} request={request} />
    <NeedsUserLine labels={labels} request={request} />
    <OfflineLine labels={labels} request={request} />
    {request.toolName !== undefined && <div className={css.approvalField}>
      <span className={css.fieldLabel}>{labels.tool}</span>
      <span className={css.approvalReason}>{request.toolName}</span>
    </div>}
    {text !== '' && <ApprovalText labels={labels} label={textLabel} text={text} />}
    {request.cwd !== undefined && <div className={css.approvalField}>
      <span className={css.fieldLabel}>{labels.folder}</span>
      <span className={css.approvalFolder}>{request.cwd}</span>
    </div>}
    {reason !== '' && !(text !== '' && reason.includes(text)) && <div className={css.approvalField}>
      <span className={css.fieldLabel}>{labels.reason}</span>
      <span className={css.approvalReason}>{reason}</span>
    </div>}
    <div className={css.actions}>
      <Button variant="ghost" size="sm" disabled={busy}
        onClick={() => { onAnswer(request.askId, 'rejected') }}>{labels.refuse}</Button>
      <Button variant="outline" size="sm" disabled={busy || guarded}
        onClick={() => { onAnswer(request.askId, 'allowed-once') }}>{labels.allowOnce}</Button>
    </div>
  </article>
}

/**
 * Show pending remote-command approvals anywhere in the app. Nothing here is
 * modal or auto-focused; the caller owns the list and its refresh policy.
 * @param props - pending items, notice, labels, and answer actions.
 * @returns the floating approval panel, or nothing.
 */
export function ApprovalOverlay({
  items, notice, answering, labels, onAnswer, onAnswerQuestion, onDismissNotice,
}: ApprovalOverlayProps) {
  // When a request appears or disappears, another card can slide under the
  // pointer just before a click, so Allow waits until the list has settled.
  const order = items.map(request => request.askId).join('\n')
  const [settledOrder, setSettledOrder] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => { setSettledOrder(order) }, ALLOW_GUARD_MS)
    return () => { clearTimeout(timer) }
  }, [order])
  if (items.length === 0 && notice === null) return null
  // Rendered on the body: inside the overlay layer, Settings and other windows would cover it.
  return createPortal(<aside className={css.approvalOverlay} aria-label={labels.title}>
    <header className={css.approvalHeader}>
      <h3 className={css.approvalTitle}>{labels.title}</h3>
      {items.length > 0 && <span className={css.approvalCount}>{labels.count(items.length)}</span>}
    </header>
    {notice !== null && <p className={css.approvalNotice} role="status">
      <span className={css.noticeText}>{notice.kind === 'already-settled'
        ? labels.alreadySettled
        : notice.kind === 'unreachable'
          ? labels.unreachable
          : notice.kind === 'refused'
            ? labels.refused
            : labels.failed(notice.detail ?? '')}</span>
      <Button variant="ghost" size="sm" onClick={onDismissNotice}>{labels.close}</Button>
    </p>}
    {items.length > 0 && <div className={css.approvalList}>
      {items.map(request => request.kind === 'question'
        ? <QuestionCard
          key={request.askId}
          labels={labels}
          request={request}
          answering={answering}
          {...(onAnswerQuestion === undefined ? {} : { onAnswerQuestion })}
        />
        : <ApprovalCard
          key={request.askId}
          labels={labels}
          request={request}
          answering={answering}
          guarded={settledOrder !== order}
          onAnswer={onAnswer}
        />)}
    </div>}
  </aside>, document.body)
}
