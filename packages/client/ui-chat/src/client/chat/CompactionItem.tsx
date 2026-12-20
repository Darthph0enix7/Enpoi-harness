// The marker stays at the checkpoint position and opens the associated summary.

import { memo, useEffect, useRef, useState } from 'react'
import {
  IconApiOutlineRegular,
  IconChevronRightOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import type { CompactionDetails, CompactionSummaryNode } from '../contract/snapshot.ts'
import a11yCss from './accessibility.module.css'
import css from './MessageItem.module.css'

/** Session-bound checkpoint navigation for manual and automatic compaction rows. */
export interface CompactionRowInjected {
  hooks: { compactionPreview: ObservableSnapshot<boolean> }
  openCompaction: (seq: number, signal: AbortSignal) => Promise<string | null>
  /** Lazily read the readable compartment + Keeper block for one summary event. */
  readCompactionBody?: (seq: number, signal: AbortSignal) => Promise<string | undefined>
}

interface CompactionItemProps {
  openCompaction: CompactionRowInjected['openCompaction'] | undefined
  readBody?: CompactionRowInjected['readCompactionBody']
  node: CompactionSummaryNode
  /** Optional command title for a manual compaction folded into this marker. */
  title?: string
  /** Command settlement text used when structured compaction counts are unavailable. */
  fallbackSummary?: string | null
  /** The owning view's locale seat. */
  t: ChatViewSlotProps['t']
}

type CardT = ChatViewSlotProps['t']

/** Trigger copy key per trigger class. */
function triggerLabel(trigger: CompactionDetails['trigger'], t: CardT): string {
  switch (trigger) {
    case 'soft':
    case 'pressure': return t('message.card.triggerSoft')
    case 'hard': return t('message.card.triggerHard')
    case 'overflow': return t('message.card.triggerOverflow')
    case 'modelSwitch': return t('message.card.triggerModelSwitch')
    case 'manual': return t('message.card.triggerManual')
  }
}

/** `HH:MM` clock for the card's timestamp. */
function clock(time: number): string {
  const date = new Date(time)
  return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`
}

/** Compact token count (`12.4k`, `1.1M`). */
function tokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1).replace(/\.0$/u, '')}k`
  return String(value)
}

/**
 * Renders the model-history compaction marker: the durable trigger, the token
 * movement, the folded span and route, and an inline expansion carrying the
 * readable compartment + Keeper block. Purely derived from the transaction
 * events; opening the sidebar remains available for the full preview.
 */
export const CompactionItem = memo(function CompactionItem({
  node,
  openCompaction,
  readBody,
  title,
  fallbackSummary,
  t,
}: CompactionItemProps) {
  const summarySeq = node.summaryEventSeq
  const available = openCompaction !== undefined && summarySeq !== null
  const pending = useRef<AbortController | null>(null)
  const [opening, setOpening] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [body, setBody] = useState<string | null>(null)
  const [bodyLoading, setBodyLoading] = useState(false)
  const [bodyFailure, setBodyFailure] = useState<string | null>(null)
  useEffect(() => {
    pending.current = null
    setOpening(false)
    setFailure(null)
    setBody(null)
    setBodyLoading(false)
    setBodyFailure(null)
    return () => { pending.current?.abort() }
  }, [node.seq, summarySeq, openCompaction, readBody])
  const open = async (): Promise<void> => {
    if (!available || pending.current !== null) return
    const controller = new AbortController()
    pending.current = controller
    setOpening(true)
    setFailure(null)
    try {
      const result = await openCompaction(summarySeq, controller.signal)
      if (!controller.signal.aborted) setFailure(result)
    } catch (error) {
      if (!controller.signal.aborted) setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      if (pending.current === controller) pending.current = null
      if (!controller.signal.aborted) setOpening(false)
    }
  }
  const details = node.details
  const lateUpgrade = details?.keeperStatus === 'late-upgrade'
  const summary = lateUpgrade
    ? clock(node.time)
    : node.fold !== undefined
      ? t('message.fold.completed', {
        from: node.fold.fromTurn,
        to: node.fold.toTurn,
        compartments: node.fold.compartments,
        tier: node.fold.tier,
        seconds: node.fold.seconds.toFixed(1),
      })
      : node.shadowedItemCount !== null && node.shadowedTokenCount !== null
        ? t('message.compaction.completed', {
          items: node.shadowedItemCount,
          tokens: node.shadowedTokenCount,
        })
        : fallbackSummary ?? t('message.compaction.landed')
  const action = t('message.compaction.open')
  const keeper = details === undefined
    ? node.fold === undefined ? undefined : node.fold.tier
    : details.keeper ? 'Keeper' : 'deterministic'
  const route = details?.model === undefined ? undefined : `${details.provider ?? ''}/${details.model}`
  const tokenLine = !lateUpgrade && details?.tokensBefore !== undefined && details.tokensAfter !== undefined
    ? t('message.card.tokens', { before: tokens(details.tokensBefore), after: tokens(details.tokensAfter) })
    : undefined
  const duration = details?.durationMs !== undefined
    ? `${(details.durationMs / 1000).toFixed(1)}s`
    : node.fold === undefined ? undefined : `${node.fold.seconds.toFixed(1)}s`
  const unreachable = details?.targetReached === false && details.configuredTargetTokens !== undefined
    ? details.targetUnreachableReason === 'fixed-layers'
      ? t('message.card.targetUnreachable', {
        target: tokens(details.configuredTargetTokens),
        fixed: tokens(details.fixedTokens ?? 0),
      })
      : details.targetUnreachableReason === 'protected-tail'
        ? t('message.card.targetUnreachableProtected', { target: tokens(details.configuredTargetTokens) })
        : details.targetUnreachableReason === 'barrier'
          ? t('message.card.targetUnreachableBarrier', { target: tokens(details.configuredTargetTokens) })
          : details.targetUnreachableReason === 'history'
            ? t('message.card.targetUnreachableHistory', { target: tokens(details.configuredTargetTokens) })
            : t('message.card.targetUnreachable', {
              target: tokens(details.configuredTargetTokens),
              fixed: tokens(details.fixedTokens ?? 0),
            })
    : undefined
  const keeperFallback = details?.keeperRoute?.source === 'summarizer'
    ? t('message.card.keeperFallbackSummarizer')
    : details?.keeperRoute?.source === 'session'
      ? t('message.card.keeperFallbackSession')
      : undefined
  const keeperModel = details?.keeperFailure === undefined
    ? (route ?? 'unknown')
    : details.keeperFailure.provider === undefined && details.keeperFailure.model === undefined
      ? (route ?? 'unknown')
      : `${details.keeperFailure.provider ?? ''}/${details.keeperFailure.model ?? ''}`
  const keeperFailure = details?.keeperFailure === undefined
    ? undefined
    : t(details.keeperStatus === 'timed-out' ? 'message.card.keeperTimedOut' : 'message.card.keeperFailed', {
      model: keeperModel,
      reason: details.keeperFailure.reason,
    })
  return (
    <div className={css.compactionRow}>
      <Tooltip label={action} side="top" portal delayMs={200} disabled={!available}>
        <button
          type="button"
          className={css.compactionButton}
          disabled={!available || opening}
          aria-busy={opening}
          data-compaction-seq={node.seq}
          onClick={() => { void open() }}
        >
          <span className={css.compactionLeading} aria-hidden>
            <span className={css.compactionContextIcon} data-compaction-icon="context">
              <IconApiOutlineRegular />
            </span>
            <span className={css.compactionOpenIcon} data-compaction-icon="open">
              <IconChevronRightOutlineRegular />
            </span>
          </span>
          <span className={css.compactionTitle}>{title ?? (lateUpgrade ? t('message.fold.lateUpgrade') : node.fold === undefined ? t('message.compaction') : t('message.fold'))}</span>
          <span className={css.compactionSep} aria-hidden />
          <span className={css.compactionSummary}>{lateUpgrade ? summary : `${clock(node.time)} · ${summary}`}</span>
          {available && <span className={a11yCss.visuallyHidden}>{action}</span>}
        </button>
      </Tooltip>
      {details !== undefined && !lateUpgrade && (
        <div className={css.compactionDetailLine} data-testid="context-card-details">
          <span>{t('message.card.trigger', { trigger: triggerLabel(details.trigger, t) })}</span>
          {tokenLine !== undefined && <span>{tokenLine}</span>}
          {details.contextWindow !== undefined && (
            <span data-testid="context-card-window">
              {t('message.card.window', { window: tokens(details.contextWindow) })}
            </span>
          )}
          {keeper === 'Keeper'
            ? (
              <span data-testid="context-card-keeper-run">
                {t('message.card.keeperRun', { model: route ?? '', seconds: duration ?? '' })}
              </span>
            )
            : keeper !== undefined ? <span>{t('message.card.deterministicFold')}</span> : null}
          {keeper !== 'Keeper' && route !== undefined && <span>{t('message.card.model', { model: route })}</span>}
          {keeper !== 'Keeper' && duration !== undefined && <span>{duration}</span>}
          {unreachable !== undefined && (
            <span data-testid="context-card-target-unreachable">{unreachable}</span>
          )}
          {keeperFallback !== undefined && (
            <span data-testid="context-card-keeper-fallback">{keeperFallback}</span>
          )}
          {keeperFailure !== undefined && (
            <span data-testid={details?.keeperStatus === 'timed-out' ? 'context-card-keeper-timeout' : 'context-card-keeper-failure'}>
              {keeperFailure}
            </span>
          )}
          {details.modelSwitch !== undefined && (
            <span>{t('message.card.modelSwitch', { model: `${details.modelSwitch.provider}/${details.modelSwitch.model}` })}</span>
          )}
        </div>
      )}
      {node.bodyAvailable === true && (
        <>
          <button
            type="button"
            className={css.compactionExpand}
            aria-expanded={expanded}
            onClick={() => {
              const next = !expanded
              setExpanded(next)
              // Lazy load: fetch the compartment body only when first opened.
              if (next && body === null && !bodyLoading && readBody !== undefined) {
                if (summarySeq === null) return
                setBodyLoading(true)
                setBodyFailure(null)
                void readBody(summarySeq, new AbortController().signal).then((text) => {
                  setBodyLoading(false)
                  if (text === undefined) setBodyFailure(t('message.compaction.notFound'))
                  else setBody(text)
                }).catch(() => {
                  setBodyLoading(false)
                  setBodyFailure(t('message.compaction.readFailed'))
                })
              }
            }}
          >
            {expanded ? t('message.card.collapse') : t('message.card.expand')}
          </button>
          {expanded && body !== null && <pre className={css.compactionBody} data-testid="context-card-body">{body}</pre>}
          {expanded && bodyLoading && <p>{t('message.compaction.loading')}</p>}
          {expanded && bodyFailure !== null && <p role="alert">{bodyFailure}</p>}
        </>
      )}
      {failure !== null && <p role="alert">{failure}</p>}
    </div>
  )
})
