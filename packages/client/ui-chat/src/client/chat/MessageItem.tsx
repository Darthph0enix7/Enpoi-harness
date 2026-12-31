import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { PendingSubmission, SessionIterationVariant } from '@deepseek-ai/dsh-api-session-controller/client'
import type { InjectFace, PropsRenderFactories, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import type { UserTextFacts } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { IconBranchOutlineRegular, JsonBlock, StateDot, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ChatNodeOwnerProps, ChatNodeViewProps, ChatViewSlotProps, UserContentAttachment, UserContentData, UserContentInput,
} from '../contract/slots.ts'
import type { ChainSwitchNode, ModelRetryNode, TurnErrorNode, UserMessageNode } from '../contract/snapshot.ts'
import { CommandStatusRow } from './CommandStatusRow.tsx'
import { CompactionItem, type CompactionRowInjected } from './CompactionItem.tsx'
import { ContextInjectionRow } from './ContextInjectionRow.tsx'
import { MessageIconActions } from './MessageIconActions.tsx'
import { SwipeReveal } from './SwipeReveal.tsx'
import css from './MessageItem.module.css'

const EMPTY_TEXT_FACTS: Readonly<Partial<UserTextFacts>> = {}

type UserImage = Extract<UserMessageNode['content'][number], { type: 'image' }>
type UserFile = Extract<UserMessageNode['content'][number], { type: 'file' }>
function contentParts(content: readonly unknown[]): {
  text: string
  attachments: UserContentAttachment[]
  rest: unknown[]
} {
  const texts: string[] = []
  const attachments: UserContentAttachment[] = []
  const rest: unknown[] = []
  for (const block of content) {
    const b = block as { type?: string; text?: string; attachment?: unknown }
    if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
    else if (b.type === 'image' && b.attachment !== undefined) {
      attachments.push({ type: 'image', image: { attachment: (b as UserImage).attachment } })
    }
    else if (b.type === 'file' && b.attachment !== undefined) {
      attachments.push({ type: 'file', file: (b as UserFile).attachment })
    }
    else rest.push(block)
  }
  return { text: texts.join(''), attachments, rest }
}

function retrySeconds(milliseconds: number): number {
  return Math.max(1, Math.ceil(milliseconds / 1_000))
}

interface RetryCountdown {
  deadline: number
  seconds: number
}

function failureMessage(
  message: string,
  code: unknown,
  t: ChatViewSlotProps['t'],
): string {
  if (code === 'ACCOUNT_SIGNED_OUT') return t('message.failure.accountSignedOut')
  if (code === 'INTERRUPTED') return t('message.failure.interrupted')
  if (code === 'ACCOUNT_SIGN_IN_REQUIRED') return t('message.failure.accountSignInRequired')
  if (code === 'QUOTA' || code === 'ACCOUNT_QUOTA') return t('message.failure.quota')
  if (code === 'AUTH') {
    // The localized headline, then the provider's own detail (usually its
    // machine code and message, e.g. `PAID_MODEL_AUTH_REQUIRED: You need to
    // sign in to use this model.`). The detail is what makes a paid-model
    // sign-in wall distinguishable from a genuinely bad stored key.
    const headline = t('message.failure.auth')
    return message.length === 0 || message === headline ? headline : `${headline}: ${message}`
  }
  return message
}

function ModelRetryItem({ node, active, t }: {
  node: ModelRetryNode
  active: boolean
  t: ChatViewSlotProps['t']
}) {
  // Anchor the host-scheduled delay to this browser's first render of the
  // retry node. Host event time and Date.now() may belong to different clocks.
  const deadline = useMemo(() => Date.now() + node.delayMs, [node.delayMs, node.seq])
  const scheduledSeconds = retrySeconds(node.delayMs)
  const maximum = node.mode === 'normal' ? node.maxRetries : '∞'
  const [countdown, setCountdown] = useState<RetryCountdown>(() => ({
    deadline,
    seconds: retrySeconds(deadline - Date.now()),
  }))
  const remainingSeconds = countdown.deadline === deadline
    ? countdown.seconds
    : retrySeconds(deadline - Date.now())

  useEffect(() => {
    if (!active) return
    const updateCountdown = (): number => {
      const next = retrySeconds(deadline - Date.now())
      setCountdown(current => (
        current.deadline === deadline && current.seconds === next
          ? current
          : { deadline, seconds: next }
      ))
      return next
    }
    if (updateCountdown() === 1) return
    const timer = window.setInterval(() => {
      if (updateCountdown() === 1) window.clearInterval(timer)
    }, 250)
    return () => { window.clearInterval(timer) }
  }, [active, deadline])

  const label = active
    ? t('message.retry.active')
    : node.retryState === 'cancelled'
      ? t('message.retry.cancelled')
      : node.retryState === 'started'
        ? t('message.retry.started')
        : t('message.retry.scheduled')
  const seconds = active ? remainingSeconds : scheduledSeconds

  return (
    <details className={css.retryRow} data-active={active || undefined}>
      <summary className={css.retrySummary}>
        <span className={css.retryText} role="status">
          <TextShimmer active={active}>
            {t('message.retry.status', { label, retry: node.retry, maximum, seconds })}
          </TextShimmer>
        </span>
      </summary>
      <div className={css.retryDetails}>
        <div>
          <span className={css.retryDetailLabel}>{t('message.retry.delay')}</span>
          {t('duration.milliseconds', { milliseconds: Math.round(node.delayMs) })}
        </div>
        <div>
          <span className={css.retryDetailLabel}>{t('message.retry.failure')}</span>
          {failureMessage(node.failure.message, node.failure.code, t)}
        </div>
      </div>
    </details>
  )
}

/** Failure copy longer than this collapses to three lines behind a toggle. */
const TURN_ERROR_CLAMP_CHARS = 240

/** Persistent, turn-positioned feedback for a terminal failure. */
/** Browser event asking the mounted composer model picker to open. */
const MODEL_PICKER_OPEN_EVENT = 'dsh:model-picker-open'

function TurnErrorItem({ node, t }: {
  node: TurnErrorNode
  t: ChatViewSlotProps['t']
}) {
  const [expanded, setExpanded] = useState(false)
  // A session whose provider was removed fails at the adapter boundary with
  // NO_ADAPTER. Name the recorded route and turn the dead end into a recovery:
  // the composer restores the text and this row opens the model picker.
  const modelUnavailable = node.code === 'NO_ADAPTER'
  const rateLimitRefused = node.code === 'RATE_LIMIT_REFUSED'
  // Codes the owner device answers with once a shared model is no longer offered.
  const sharedModelEnded = node.code === 'MODEL_NOT_PERMITTED' || node.code === 'LEASE_ENDED'
  const pickModel = modelUnavailable || rateLimitRefused || sharedModelEnded
  const route = [node.provider, node.model].filter(part => part !== undefined && part !== '').join('/')
  const message = modelUnavailable
    ? t('message.turnError.modelUnavailable', { model: route === '' ? '?' : route })
    : rateLimitRefused
      ? t('message.turnError.rateLimitRefused', { model: route === '' ? '?' : route })
      : sharedModelEnded
        ? t('message.turnError.sharedModelEnded', { model: node.model ?? '?' })
        : failureMessage(node.message, node.code, t)
  // Server failures can be multi-kilobyte JSON or HTML dumps; keep the row
  // three lines tall and let the operator open the full text on demand.
  const clamped = !pickModel && message.length > TURN_ERROR_CLAMP_CHARS
  return (
    <div className={css.turnErrorRow} role="status">
      <StateDot state="error" className={css.turnErrorDot} />
      <div className={css.turnErrorCopy}>
        <span className={css.turnErrorTitle}>{node.code === 'ACCOUNT_SIGNED_OUT' || node.code === 'INTERRUPTED' ? t('message.taskStopped') : t('message.turnError')}</span>
        <span className={css.turnErrorMessage} data-clamped={clamped && !expanded ? '' : undefined}>{message}</span>
        {clamped && (
          <button
            type="button"
            className={css.turnErrorToggle}
            aria-expanded={expanded}
            onClick={() => { setExpanded(open => !open) }}
          >
            {expanded ? t('message.turnError.less') : t('message.turnError.more')}
          </button>
        )}
        {pickModel && (
          <button
            type="button"
            className={css.turnErrorToggle}
            onClick={() => { window.dispatchEvent(new CustomEvent(MODEL_PICKER_OPEN_EVENT)) }}
          >
            {t('message.turnError.pickModel')}
          </button>
        )}
      </div>
      {node.code !== undefined && node.code !== 'INTERRUPTED' && node.code !== 'NO_ADAPTER' && <code className={css.turnErrorCode}>{node.code}</code>}
    </div>
  )
}

/** Persistent, turn-positioned notice for a turn ended at the output-token cap. */
function TurnMaxTokensItem({ t }: {
  t: ChatViewSlotProps['t']
}) {
  return (
    <div className={css.turnErrorRow} role="status">
      <StateDot state="warning" className={css.turnErrorDot} />
      <div className={css.turnErrorCopy}>
        <span className={css.maxTokensTitle}>{t('message.maxTokens')}</span>
        <span className={css.turnErrorMessage}>{t('message.maxTokens.hint')}</span>
      </div>
    </div>
  )
}

/**
 * A row the message-source seat decorates. A durable Chat node satisfies it;
 * pending and local-echo rows pass a source-less stand-in.
 */
interface DecoratedRow {
  readonly kind: 'user' | 'steering'
  readonly data: { readonly source: unknown }
}

/** Pending and local-echo rows carry no durable source for the seat to elect. */
const UNDECORATED_ROW: DecoratedRow = { kind: 'user', data: { source: null } }

/** Occupant used by rows that do not own the message-source seat. */
const NO_MESSAGE_SOURCE: PropsRenderSlots<'conversation.chat.user.before'>['renderSlotChain'] = () => null

/** Right-aligned bubble shared by user and steering rows. */
function UserStyleBubble({
  node, renderSlotChain, content, loadImage, renderFactorySlot, actions,
  pending = false, echo = false, batchStart = false, preview = false, swipeRevert, t,
  referenceLabels, skillNames, previewAttachments, facts: inputFacts = EMPTY_TEXT_FACTS, interactive = false,
}: {
  content: readonly unknown[]
  renderFactorySlot: PropsRenderFactories['renderFactorySlot']
  /** Optional IconActions (or similar) below the bubble; receives the joined text. */
  actions?: (text: string) => ReactNode
  /** Row whose durable source the message-source seat elects above this bubble. */
  node: DecoratedRow
  /** Seat renderer; rows that do not own the seat pass {@link NO_MESSAGE_SOURCE}. */
  renderSlotChain: PropsRenderSlots<'conversation.chat.user.before'>['renderSlotChain']
  /** Whether this is the Host-authoritative pre-admission steering projection. */
  pending?: boolean
  /** Whether this is a local submission echo (invisible marker; the echo renders exactly like its durable replacement). */
  echo?: boolean
  /** Whether the bubble shows a non-active iteration preview instead of the durable content. */
  preview?: boolean
  /** Whether this admitted steering row starts its claim's batch and keeps the Turn tail slot above it. */
  batchStart?: boolean
  /** Exact session mention labels associated by the adjacent recall node. */
  referenceLabels?: readonly string[]
  /** Skill names the step's `skill-invocation` injections loaded for this message. */
  skillNames?: readonly string[]
  /** Local submission-echo attachments replacing the content-derived attachment sequence. */
  /** Touch-only swipe-reveal destructive action; omitted when the row has none. */
  swipeRevert?: (() => void) | undefined
  t: ChatViewSlotProps['t']
  previewAttachments?: readonly UserContentAttachment[]
  /** Inputs used by text transforms, separate from row and rendering props. */
  facts?: Readonly<Partial<UserTextFacts>>
} & Pick<ChatNodeOwnerProps, 'loadImage'> & Pick<UserContentInput, 'interactive'>): ReactNode {
  const parts = useMemo(() => contentParts(content), [content])
  const prepared = useMemo<UserContentData>(() => ({
    text: parts.text,
    attachments: previewAttachments ?? parts.attachments,
    extraBlocks: parts.rest,
    ...(referenceLabels === undefined ? {} : { referenceLabels }),
  }), [parts, previewAttachments, referenceLabels])
  const facts = useMemo<Readonly<Partial<UserTextFacts>>>(() => ({
    ...inputFacts,
    ...(referenceLabels === undefined ? {} : { sessionLabels: referenceLabels }),
    ...(skillNames === undefined ? {} : { skillNames }),
  }), [inputFacts, referenceLabels, skillNames])
  const row = (
    <div
      className={css.userRow}
      data-pending-steering={pending || undefined}
      data-submission-echo={echo || undefined}
      data-iteration-preview={preview || undefined}
      data-chat-steering-batch={batchStart ? 'start' : undefined}
    >
      {renderSlotChain('conversation.chat.user.before', { source: node.data.source, kind: node.kind }, { fallback: null })}
      {renderFactorySlot('conversation.chat.user.content', {
        content: prepared,
        loadImage,
        facts,
        interactive,
      })}
      {actions?.(prepared.text)}
    </div>
  )
  return swipeRevert === undefined ? row : (
    <SwipeReveal
      actionLabel={t('message.revertFromHere')}
      confirmLabel={t('message.revertConfirm')}
      cancelLabel={t('message.revertCancel')}
      onConfirm={swipeRevert}
    >
      {row}
    </SwipeReveal>
  )
}

/**
 * Render one Host-authoritative pending steering item with the same visual
 * language as its eventual durable transcript node.
 * @param props - pending content, authorized image loader, and Factory/locale seats.
 * @returns the pending steering bubble.
 */
export function PendingSteeringBubble({ content, loadImage, renderFactorySlot, t }: {
  content: readonly unknown[]
  renderFactorySlot: PropsRenderFactories['renderFactorySlot']
  t: ChatViewSlotProps['t']
} & Pick<ChatNodeOwnerProps, 'loadImage'>): ReactNode {
  return (
    <UserStyleBubble
      node={UNDECORATED_ROW}
      renderSlotChain={NO_MESSAGE_SOURCE}
      content={content}
      renderFactorySlot={renderFactorySlot}
      loadImage={loadImage}
      t={t}
      pending
      actions={text => (
        <MessageIconActions
          text={text}
          clock="start"
          className={css.actions}
          t={t}
        />
      )}
    />
  )
}

/**
 * Render one local transcript or steering submission echo with the same
 * visual language and surface marker as the Host occurrence that replaces
 * it: draft text plus object-URL previews, visible from the submit click
 * until the durable `user/message` or steering occurrence renders.
 * @param props - the pending submission, authorized image loader, and render seats.
 * @returns the echoed user bubble.
 */
export function PendingSubmissionBubble({ submission, loadImage, renderFactorySlot, t }: {
  submission: PendingSubmission
  renderFactorySlot: PropsRenderFactories['renderFactorySlot']
  t: ChatViewSlotProps['t']
} & Pick<ChatNodeOwnerProps, 'loadImage'>): ReactNode {
  const content = useMemo(
    () => (submission.text === '' ? [] : [{ type: 'text', text: submission.text }]),
    [submission.text],
  )
  const previewAttachments = useMemo<readonly UserContentAttachment[]>(
    () => submission.attachments.map(attachment => attachment.type === 'image'
      ? {
        type: 'image',
        image: {
          preview: {
            url: attachment.value.previewUrl,
            ...(attachment.value.name === undefined ? {} : { name: attachment.value.name }),
            ...(attachment.value.width === undefined ? {} : { width: attachment.value.width }),
            ...(attachment.value.height === undefined ? {} : { height: attachment.value.height }),
          },
        },
      }
      : { type: 'file', file: attachment.value }),
    [submission.attachments],
  )
  return (
    <UserStyleBubble
      node={UNDECORATED_ROW}
      renderSlotChain={NO_MESSAGE_SOURCE}
      content={content}
      previewAttachments={previewAttachments}
      renderFactorySlot={renderFactorySlot}
      loadImage={loadImage}
      t={t}
      pending={submission.placement === 'steering'}
      echo
      actions={text => (
        <MessageIconActions
          text={text}
          time={submission.time}
          clock="start"
          className={css.actions}
          t={t}
        />
      )}
    />
  )
}

/**
 * Official user and admitted-steering keyed Chat renderer.
 *
 * Renders the durable-message chain seat directly above the bubble. The seat is
 * declared by the `user` registration alone, so a steering row renders the same
 * bubble without asking for it.
 * Iteration arrows preview locally; only Restore writes through the Host.
 */
export const UserMessageNodeView = memo(function UserMessageNodeView({
  node, renderFactorySlot, loadImage, renderSlotChain, t, revertAt,
  iterationGroups, loadIterationPreviews, restoreIteration,
}: ChatNodeViewProps<'user' | 'steering'> & {
  /** Bound by the `user` keyed registration, the only entry that declares the seat. */
  renderSlotChain: PropsRenderSlots<'conversation.chat.user.before'>['renderSlotChain']
}) {
  const data = node.data
  const group = node.kind === 'user' ? iterationGroups?.get(node.anchorSeq) : undefined
  const groupAnchor = group?.anchorSeq
  const variants = group?.variants ?? []
  const activeVariantSeq = group?.activeVariantSeq ?? null
  const activeIndex = variants.findIndex(variant => variant.seq === activeVariantSeq)
  const [previewSeq, setPreviewSeq] = useState<number | null>(null)
  const [previews, setPreviews] = useState<ReadonlyMap<number, SessionIterationVariant> | null>(null)
  const [previewFailed, setPreviewFailed] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [restoreFailed, setRestoreFailed] = useState(false)

  // A restore (this client's or another client's commit) moves the active
  // variant: the preview must fall back to the durable content.
  useEffect(() => {
    setPreviewSeq(null)
    setPreviewFailed(false)
    setRestoreFailed(false)
  }, [activeVariantSeq, groupAnchor])

  const previewIndex = previewSeq === null ? activeIndex : variants.findIndex(variant => variant.seq === previewSeq)
  const selectedIndex = previewIndex < 0 ? Math.max(0, activeIndex) : previewIndex
  const selectedVariant = previewSeq === null ? undefined : previews?.get(previewSeq)

  // Bounded previews are fetched once per group, on first navigation only.
  useEffect(() => {
    if (previewSeq === null || previews !== null || groupAnchor === undefined || loadIterationPreviews === undefined) return
    let cancelled = false
    void loadIterationPreviews(groupAnchor).then((groups) => {
      if (cancelled) return
      const found = groups.find(candidate => candidate.anchorSeq === groupAnchor)
      setPreviews(new Map((found?.variants ?? []).map(variant => [variant.seq, variant])))
    }, () => {
      if (cancelled) return
      setPreviews(new Map())
      setPreviewFailed(true)
    })
    return () => { cancelled = true }
  }, [previewSeq, previews, groupAnchor, loadIterationPreviews])

  const move = useCallback((delta: number) => {
    if (variants.length === 0) return
    const next = Math.min(variants.length - 1, Math.max(0, selectedIndex + delta))
    const nextSeq = variants[next]?.seq
    if (nextSeq === undefined) return
    setPreviewSeq(nextSeq === activeVariantSeq ? null : nextSeq)
  }, [variants, selectedIndex, activeVariantSeq])

  const restore = useCallback(() => {
    if (previewSeq === null || restoreIteration === undefined || restoring) return
    setRestoring(true)
    setRestoreFailed(false)
    void restoreIteration(previewSeq).then(
      () => { setRestoring(false) },
      () => { setRestoring(false); setRestoreFailed(true) },
    )
  }, [previewSeq, restoreIteration, restoring])

  const previewing = previewSeq !== null
  const content = previewing
    ? [{ type: 'text', text: selectedVariant?.text ?? (previewFailed ? t('message.iteration.loadFailed') : t('message.iteration.loading')) }]
    : data.content
  return (
    <UserStyleBubble
      node={node}
      renderSlotChain={renderSlotChain}
      content={content}
      preview={previewing}
      interactive={!previewing}
      renderFactorySlot={renderFactorySlot}
      loadImage={loadImage}
      t={t}
      {...node.kind === 'user' && revertAt !== undefined
        ? { swipeRevert: () => { revertAt(node.anchorSeq) } }
        : {}}
      batchStart={node.kind === 'steering' && node.data.batchStart === true}
      {...data.referenceLabels === undefined ? {} : { referenceLabels: data.referenceLabels }}
      {...data.skillNames === undefined ? {} : { skillNames: data.skillNames }}
      actions={text => (
        <div className={css.iterationActions}>
          <MessageIconActions
            text={text}
            time={data.time}
            clock="start"
            className={css.actions}
            onRevert={node.kind === 'user' && revertAt !== undefined ? () => { revertAt(node.anchorSeq) } : undefined}
            t={t}
          />
          {group !== undefined && variants.length > 1 && (
            <div className={css.iterationNav} data-iteration-preview={previewing || undefined}>
              <button
                type="button"
                className={css.iterationButton}
                aria-label={t('message.iteration.previous')}
                disabled={selectedIndex <= 0}
                onClick={() => { move(-1) }}
              >
                ◀
              </button>
              <span className={css.iterationPosition} aria-live="polite">
                {t('message.iteration.position', { index: selectedIndex + 1, total: variants.length })}
              </span>
              <button
                type="button"
                className={css.iterationButton}
                aria-label={t('message.iteration.next')}
                disabled={selectedIndex >= variants.length - 1}
                onClick={() => { move(1) }}
              >
                ▶
              </button>
              {previewing && (
                <button
                  type="button"
                  className={css.iterationRestore}
                  disabled={restoring || restoreIteration === undefined}
                  onClick={restore}
                >
                  {t('message.iteration.restore')}
                </button>
              )}
              {restoreFailed && (
                <span className={css.iterationError} role="alert">
                  {t('message.iteration.restoreFailed')}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    />
  )
})

/** Injected-context keyed Chat renderer. */
export const ContextMessageNodeView = memo(function ContextMessageNodeView({ node, t }: ChatNodeViewProps<'context'>) {
  const data = node.data
  return (
    <ContextInjectionRow
      content={data.content}
      source={data.source}
      producer={data.producer}
      form={data.form}
      t={t}
    />
  )
})

/** Automatic compaction keyed Chat renderer. */
export const CompactionNodeView = memo(function CompactionNodeView({
  node, openCompaction, readCompactionBody, useCompactionPreview, t,
}: ChatNodeViewProps<'compaction'> & InjectFace<CompactionRowInjected>) {
  const available = useCompactionPreview(value => value)
  const data = node.data
  if (data.kind === 'compaction-progress') {
    const title = t('message.compaction.commandTitle')
    if (data.status === 'running') return <CommandStatusRow title={title} state="running" summary={t('message.compaction.running')} body={null} t={t} />
    const error = data.status === 'interrupted' ? t('message.taskStopped') : data.error
    return <CommandStatusRow title={title} state={error === undefined ? 'ok' : 'error'} summary={error ?? t('command.done')}
      body={error?.includes('\n') ? error : null} t={t} />
  }
  return <CompactionItem node={data} openCompaction={available ? openCompaction : undefined} readBody={readCompactionBody} t={t} />
})

/** Divider between a forked Session's inherited history and its own messages. */
export const InheritedHistoryNodeView = memo(function InheritedHistoryNodeView({ t }: ChatNodeViewProps<'inherited-history'>) {
  return (
    <div className={css.inheritedHistoryRow} role="separator" aria-label={t('message.inheritedHistory')}>
      <span className={css.inheritedHistoryLine} aria-hidden />
      <span className={css.inheritedHistoryCaption} aria-hidden>
        <IconBranchOutlineRegular className={css.inheritedHistoryIcon} />
        <span className={css.inheritedHistoryLabel}>{t('message.inheritedHistory')}</span>
      </span>
      <span className={css.inheritedHistoryLine} aria-hidden />
    </div>
  )
})

/** Correlated retry-chain keyed Chat renderer. */
export const RetryNodeView = memo(function RetryNodeView({ node, t }: ChatNodeViewProps<'model-retry'>) {
  const data = node.data
  return <ModelRetryItem node={data.current} active={data.current.retryState === 'scheduled'} t={t} />
})

/** Injected cancel action for a live quota-reset park card. */
export interface QuotaParkInjected {
  /** Abort the parked turn; the Host records the cancelled wait. */
  cancel: () => void
}

/** Provider/model route label, omitting absent or legacy-unknown parts. */
export function quotaRouteLabel(provider?: string, model?: string): string | undefined {
  const clean = (value?: string): string | undefined => {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    if (trimmed === '' || trimmed.toLowerCase() === 'unknown') return undefined
    return trimmed
  }
  const p = clean(provider)
  const m = clean(model)
  if (p !== undefined && m !== undefined) return `${p}/${m}`
  return p ?? m
}

/** Local clock HH:MM with the viewer's zone abbreviation for a quota reset instant. */
export function quotaClockTime(epoch: number): string {
  const date = new Date(epoch)
  const clock = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  try {
    const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' })
      .formatToParts(date)
      .find(part => part.type === 'timeZoneName')?.value
    return zone === undefined || zone === '' ? clock : `${clock} ${zone}`
  } catch (_intlUnavailable) {
    return clock
  }
}

/** Human-readable remaining wait: `2 h 13 min`, `13 min`, or `45 s`. */
export function quotaRemainingLabel(milliseconds: number, t: ChatViewSlotProps['t']): string {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1_000))
  if (seconds >= 3_600) {
    return t('quota.remaining.hm', {
      hours: Math.floor(seconds / 3_600),
      minutes: Math.floor((seconds % 3_600) / 60),
    })
  }
  if (seconds >= 60) return t('quota.remaining.m', { minutes: Math.ceil(seconds / 60) })
  return t('quota.remaining.s', { seconds })
}

/** Quota window length: whole hours when exact, otherwise minutes. */
export function quotaWindowLabel(minutes: number, t: ChatViewSlotProps['t']): string {
  if (minutes % 60 === 0) return t('quota.window.hours', { hours: minutes / 60 })
  if (minutes > 60) return t('quota.window.hm', { hours: Math.floor(minutes / 60), minutes: minutes % 60 })
  return t('quota.window.minutes', { minutes })
}

/** Compact quota-reset park/resume status card keyed Chat renderer. */
export const QuotaParkNodeView = memo(function QuotaParkNodeView({ node, cancel, t }: ChatNodeViewProps<'quota-park'> & InjectFace<QuotaParkInjected>) {
  const data = node.data
  const parked = data.phase === 'parked'
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!parked) return undefined
    const timer = setInterval(() => { setNow(Date.now()) }, 1_000)
    return () => { clearInterval(timer) }
  }, [parked])
  const route = quotaRouteLabel(data.provider, data.model)
  let text: string
  if (parked) {
    const hasTime = Number.isFinite(data.resetAt) && data.resetAt > 0
    const remaining = hasTime ? data.resetAt - now : 0
    const counting = hasTime && remaining > 0
    const time = hasTime ? quotaClockTime(data.resetAt) : ''
    const remainingText = counting ? quotaRemainingLabel(remaining, t) : ''
    if (route !== undefined) {
      text = hasTime
        ? counting
          ? t('quota.waiting.model.countdown', { model: route, time, remaining: remainingText })
          : t('quota.waiting.model', { model: route, time })
        : t('quota.waiting.model.notime', { model: route })
    } else {
      text = hasTime
        ? counting
          ? t('quota.waiting.countdown', { time, remaining: remainingText })
          : t('quota.waiting', { time })
        : t('quota.waiting.notime')
    }
    if (typeof data.windowMinutes === 'number' && Number.isFinite(data.windowMinutes) && data.windowMinutes > 0) {
      text = `${text} · ${t('quota.window', { window: quotaWindowLabel(data.windowMinutes, t) })}`
    }
  } else if (data.outcome === 'cancelled') {
    text = t('quota.cancelled')
  } else if (data.resumedAt !== undefined && Number.isFinite(data.resumedAt) && data.resumedAt > 0) {
    const time = quotaClockTime(data.resumedAt)
    text = route === undefined
      ? t('quota.resumedAt', { time })
      : t('quota.resumedAt.model', { time, model: route })
  } else {
    text = route === undefined ? t('quota.resumed.generic') : t('quota.resumed', { model: route })
  }
  return (
    <div className={css.retryRow} role="status" data-active={parked || undefined}>
      <span className={css.retrySummary}>
        <span className={css.retryText}>{text}</span>
      </span>
      {parked && (
        <>
          <button type="button" onClick={cancel}>{t('quota.cancel')}</button>
          <button
            type="button"
            onClick={() => { window.dispatchEvent(new CustomEvent(MODEL_PICKER_OPEN_EVENT)) }}
          >
            {t('quota.continueWithAnother')}
          </button>
        </>
      )}
    </div>
  )
})

/** Terminal turn-error keyed Chat renderer. */
export const TurnErrorNodeView = memo(function TurnErrorNodeView({ node, t }: ChatNodeViewProps<'turn-error'>) {
  return <TurnErrorItem node={node.data} t={t} />
})

/** Visible notice that a stalled stream was retried on another group member. */
function ChainSwitchItem({ node }: { node: ChainSwitchNode }) {
  return (
    <div className={css.continuationRow} role="status">
      <span className={css.continuationText}>{node.message}</span>
    </div>
  )
}

/** Model-group stall-switch notice keyed Chat renderer. */
export const ChainSwitchNodeView = memo(function ChainSwitchNodeView({ node }: ChatNodeViewProps<'chain-switch'>) {
  return <ChainSwitchItem node={node.data} />
})

/** Quiet inline note for the seed of an automatic max-tokens continuation. */
function MaxTokensContinuationItem({ t }: {
  t: ChatViewSlotProps['t']
}) {
  return (
    <div className={css.continuationRow} role="status">
      <span className={css.continuationText}>{t('message.maxTokens.continued')}</span>
    </div>
  )
}

/** Max-tokens turn-end notice keyed Chat renderer. */
export const TurnMaxTokensNodeView = memo(function TurnMaxTokensNodeView({ t }: ChatNodeViewProps<'turn-max-tokens'>) {
  return <TurnMaxTokensItem t={t} />
})

/** Automatic continuation seed keyed Chat renderer. */
export const MaxTokensContinuationNodeView = memo(function MaxTokensContinuationNodeView({
  t,
}: ChatNodeViewProps<'max-tokens-continuation'>) {
  return <MaxTokensContinuationItem t={t} />
})

/** Explicit unknown-surface keyed Chat renderer. */
export const UnknownNodeView = memo(function UnknownNodeView({ node, t }: ChatNodeViewProps<'unknown'>) {
  const data = node.data
  return (
    <div className={css.contextRow}>
      <JsonBlock
        label={t('message.unknownSurface', { type: data.type })}
        payload={data.data}
        truncatedLabel={total => t('json.truncated', { total })}
      />
    </div>
  )
})
