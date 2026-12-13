/**
 * Watchtower Project briefing card.
 *
 * The project briefing is ONE free-form Markdown board per project (D3 §6),
 * shared by the root session and its subagents. This card renders that text —
 * the rendered view, a compact textarea editor, the version, the token budget
 * and the conflict state — as the primary and only briefing surface. Legacy
 * per-scope entries are migration input only; when they are still present they
 * appear under a collapsed, read-only disclosure marked as migrated, never as
 * the card's own content.
 */
import { useEffect, useState } from 'react'
import { MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import { MicroIcon } from './MicroIcon.tsx'
import type { BrandT } from './locales.ts'
import {
  type BoardSaveResult,
  type BoardTextView,
  type ResolvedWhiteboardEntryView,
  type WhiteboardBoardSplit,
  type WhiteboardEntryKind,
} from './whiteboard-view.ts'
import css from './WatchtowerView.module.css'

/** Settings-read phase of the card. */
export type WhiteboardPhase = 'loading' | 'ready' | 'error'

export interface WhiteboardCardProps {
  /** The legacy session/shared split; used only for the migrated-entries disclosure. */
  board: WhiteboardBoardSplit | null
  /** The project board text read through the host; undefined when no read answered. */
  boardText?: BoardTextView | null | undefined
  /** Save the operator's text edit (version-checked). */
  onSaveText?: ((text: string, baseVersion: number) => Promise<BoardSaveResult>) | undefined
  /** Whether the settings read is still in flight, settled, or failed. */
  phase: WhiteboardPhase
  /** Package copy translate. */
  t: BrandT
}

/** One micro glyph per entry kind (path, rule, fact, task). */
const KIND_ICONS: Record<WhiteboardEntryKind, string> = {
  path: 'M3 3h4l1 2h5v8H3z',
  rule: 'M8 2l5 2v5c0 2.8-2.1 4.4-5 5.5C5.1 13.4 3 11.8 3 9V4z',
  fact: 'M8 2.5a5.5 5.5 0 100 11 5.5 5.5 0 000-11zM8 7.5v3.5M8 5v.01',
  task: 'M3 8.5L6.5 12 13 4.5',
}

/** Local wall-clock label for a board's last write, when it has one. */
function updatedLabel(updatedAt: number): string | undefined {
  return updatedAt > 0 ? new Date(updatedAt).toLocaleTimeString() : undefined
}

/** One read-only legacy entry row under the migrated disclosure. */
function EntryRow({ entry, t }: { entry: ResolvedWhiteboardEntryView; t: BrandT }) {
  return (
    <div className={css.wbEntry} data-stale={entry.stale === true ? 'true' : undefined}>
      <span className={css.wbKind} title={entry.kind}>
        <MicroIcon d={KIND_ICONS[entry.kind]} />
      </span>
      {entry.pinned && (
        <span className={css.wbPin} title={t('wbPinnedTitle')}>
          <MicroIcon d="M9 2l5 5-2.5 1L10 13 8 11l-4.5 3.5L2 13l3.5-4.5L3.5 6.5 8.5 5z" />
        </span>
      )}
      <span className={css.wbText}>{entry.text}</span>
      <span className={css.wbEntryMeta}>
        <span className={css.wbScope} data-scope={entry.scope} title={t('wbAuthoredBy', { scope: entry.scope })}>
          {entry.scope}
        </span>
        {t('wbVersion', { version: entry.version })}
        {entry.stale === true && <span className={css.wbStale} title={t('wbStaleTitle')}>{t('wbStale')}</span>}
      </span>
    </div>
  )
}

/** Minimal Markdown chrome for the board preview. */
const MARKDOWN_LABELS = {
  code: { copyLabel: 'copy', copiedLabel: 'copied' },
  footnotes: 'footnotes',
} as const

/**
 * The project briefing card: the free-form Markdown board (D3 §6) as the only
 * briefing surface, with a compact editor, its version and budget, and the
 * migrated legacy entries behind one collapsed read-only disclosure.
 */
export function WhiteboardCard({ board, boardText, onSaveText, phase, t }: WhiteboardCardProps) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(boardText?.text ?? '')
  const [status, setStatus] = useState<'idle' | BoardSaveResult>('idle')
  useEffect(() => {
    if (!editing) setDraft(boardText?.text ?? '')
  }, [boardText?.text, editing])

  const text = boardText?.text ?? ''
  const updated = boardText === undefined || boardText === null ? undefined : updatedLabel(boardText.updatedAt)
  const legacyEntries = board?.agent.entries ?? []

  const save = async (): Promise<void> => {
    if (onSaveText === undefined || boardText === undefined || boardText === null) return
    const result = await onSaveText(draft, boardText.version)
    setStatus(result)
    if (result === 'ok') setEditing(false)
  }

  return (
    <section className={css.card}>
      <div className={css.cardHead}>
        <MicroIcon d="M3 4h10M3 8h10M3 12h6" />
        <span>{t('wbTitle')}</span>
      </div>
      <div className={css.wbMetaRow}>
        {boardText !== undefined && boardText !== null && <span className={css.wbChip}>{t('wbVersion', { version: boardText.version })}</span>}
        {boardText?.tokens !== undefined && boardText.budget !== undefined && (
          <span className={css.wbMeta} title={t('wbTokensTitle', { used: boardText.tokens, total: boardText.budget })}>
            {t('wbTokens', { used: boardText.tokens, total: boardText.budget })}
          </span>
        )}
        {boardText?.overBudget === true && <span className={css.wbStale} title={t('wbOverBudgetTitle')}>{t('wbOverBudget')}</span>}
        {boardText?.migrated === true && <span className={css.wbChip}>{t('wbMigrated')}</span>}
        {updated !== undefined && <span className={css.wbMeta}>{t('wbUpdated', { time: updated })}</span>}
        {boardText?.author !== undefined && <span className={css.wbMeta}>{boardText.author}</span>}
      </div>
      {editing ? (
        <textarea
          className={css.wbTextarea}
          value={draft}
          onChange={(event) => { setDraft(event.target.value); setStatus('idle') }}
          rows={10}
          spellCheck={false}
        />
      ) : text.trim().length > 0 ? (
        <div className={css.wbMarkdown}>
          <MarkdownText text={text} labels={MARKDOWN_LABELS} variant="compact" />
        </div>
      ) : (
        <div className={css.empty}>
          <span>{phase === 'loading' ? t('wbLoading') : phase === 'error' ? t('wbUnavailable') : t('wbEmpty')}</span>
          <span className={css.emptyHint}>
            {phase === 'error' ? t('wbUnavailableHint') : t('wbBoardEmptyHint')}
          </span>
        </div>
      )}
      <div className={css.wbActions}>
        {editing ? (
          <>
            <button type="button" className={css.wbCopyBtn} onClick={() => { void save() }}>{t('wbSave')}</button>
            <button type="button" className={css.wbCopyBtn} onClick={() => { setEditing(false); setDraft(text); setStatus('idle') }}>{t('wbCancel')}</button>
          </>
        ) : (
          <button type="button" className={css.wbCopyBtn} onClick={() => { setEditing(true); setStatus('idle') }} disabled={onSaveText === undefined}>
            {t('wbEdit')}
          </button>
        )}
        {status === 'ok' && <span className={css.wbMeta}>{t('wbSaved')}</span>}
        {status === 'conflict' && <span className={css.wbMeta}>{t('wbConflict')}</span>}
        {status === 'error' && <span className={css.wbMeta}>{t('wbUnavailable')}</span>}
      </div>
      {legacyEntries.length > 0 && (
        <details className={css.wbShared}>
          <summary className={css.wbSharedSummary}>
            <MicroIcon d="M3 3h4l1 2h5v8H3z" size={9} />
            {t('wbLegacyTitle', { count: legacyEntries.length })}
          </summary>
          <div className={css.wbSharedNote}>{t('wbLegacyNote')}</div>
          {legacyEntries.map(entry => <EntryRow entry={entry} t={t} key={entry.id} />)}
        </details>
      )}
    </section>
  )
}
