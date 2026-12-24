/**
 * The Watchtower: full-canvas session cockpit (`conversation.view` @30).
 * Minimal Liquid-Glass surface — icon+label micro headers, muted palette,
 * every value projected live (zero hardcoded copy): the Living Brief renders
 * only what the keeper actually wrote. Session observability ONLY — global
 * persona model routing lives in the Fleet Routing rail tab.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
// Type-only: the framework's standard session-status hook face.
import type { UseSessionStatus } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import { MicroIcon } from './MicroIcon.tsx'
import type { BrandT } from './locales.ts'
import { WhiteboardCard, type WhiteboardPhase } from './WhiteboardCard.tsx'
import { DebugCard, type AnswerableInteraction, type DebugState } from './DebugCard.tsx'
import {
  fetchWatchtowerProjections, type KeeperBlockView, type LivingBriefProjectionView,
} from './keeper-view.ts'
import { requestSessionHalt } from './session-halt.ts'
import {
  buildDebugReportMarkdown,
  debugError,
  readDiagnosticsIncidents,
  readRequestSnapshot,
  readSessionDigest,
  type DebugDigest,
  type DebugIncidentList,
  type DebugSnapshot,
} from './debug-view.ts'
import {
  fetchBoardRead,
  fetchBoardSurface,
  resolveBoardText,
  saveBoardText,
  splitWhiteboard,
  type BoardStoreView,
  type BoardTextView,
  type WhiteboardBoardSplit,
  type WhiteboardScopeFacts,
  type WhiteboardStoreView,
} from './whiteboard-view.ts'
import css from './WatchtowerView.module.css'

/** Structural subset of the session snapshot the view reads. */
interface SessionLike {
  readonly id?: string
  readonly sessionId?: string
  readonly displayTitle?: string
  readonly title?: string
  readonly cwd?: string
  /** Live turn state; drives the debug card's event refresh. */
  readonly running?: boolean
  /** Durable subagent address; carries the direct-parent session id. */
  readonly subagent?: { readonly address?: { readonly parentSessionId?: string } | null } | null
}


interface WorkspaceLike {
  readonly activeWorkspace?: { readonly path?: string } | null
  /** Registry rows, used to map a cwd to its project id (the board key). */
  readonly items?: readonly { readonly workspaceId?: string; readonly path?: string }[]
}

/** Structural subset of the living-brief projection the view renders. */
interface BriefLike {
  readonly goal?: string
  readonly freshness?: 'live' | 'cooling' | 'stale'
  readonly asOfSeq?: number
  readonly prose?: { readonly text?: string } | null
  readonly decisions?: readonly { readonly text: string }[]
  readonly blockers?: readonly { readonly text: string }[]
  readonly filesTouched?: readonly string[]
}

interface OracleLike { readonly status?: string }
interface CouncilLike { readonly status?: string }
interface MemoryLedgerLike { readonly committedCount?: number }

export interface WatchtowerViewProps {
  useSession?: <S>(selector: (s: SessionLike) => S) => S
  useSessions?: <S>(selector: (s: { byId?: Record<string, { parentId?: string; parentSessionId?: string }> }) => S) => S
  sessionId?: string
  useProjection?: <T>(key: string, selector?: (v: unknown) => T) => T
  useWorkspaces?: <S>(selector: (w: WorkspaceLike) => S) => S
  /** Unified session UI status; supplies the live answer path for pending asks. */
  useSessionStatus?: UseSessionStatus
  /** Package copy translate (the standard seat of the `conversation.view` entry). */
  t: BrandT
}

/** Parsed sections of the keeper's structured prose brief (no invented data). */
interface BriefSections {
  goal?: string[]
  docs?: string[]
  invariants?: string[]
  rejected?: string[]
  blockers?: string[]
}

/** First word of a line after markdown/emoji decoration, uppercased. */
function headerWord(line: string): string {
  const stripped = line
    .replace(/^[\s>#*\-•\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]+/u, '')
    .trim()
  return stripped.split(/\s+/)[0]?.toUpperCase() ?? ''
}

export function parseBriefSections(text: string): BriefSections {
  const sections: BriefSections = {}
  let currentSection = ''
  const currentLines: Record<string, string[]> = {}

  for (const line of text.split('\n')) {
    const t = line.trim()
    if (t.length === 0) continue
    // A section header is judged by the line's FIRST word (after decoration);
    // matching keywords mid-sentence used to re-file ordinary prose.
    const head = headerWord(t)
    if (head.startsWith('GOAL') || t.startsWith('🎯')) currentSection = 'goal'
    else if (head.startsWith('DOCUMENTATION') || head.startsWith('SPECIFICATION') || t.startsWith('📚')) currentSection = 'docs'
    else if (head.startsWith('INVARIANT') || head.startsWith('DECISION') || t.startsWith('🏛')) currentSection = 'invariants'
    else if (head.startsWith('REJECTED') || head.startsWith('EDGE') || t.startsWith('🚫')) currentSection = 'rejected'
    else if (head.startsWith('BLOCKER') || head.startsWith('OPEN') || t.startsWith('⚡')) currentSection = 'blockers'
    else if (currentSection !== '') {
      const bucket = currentLines[currentSection] ?? []
      bucket.push(t.replace(/^[-•]\s*/, ''))
      currentLines[currentSection] = bucket
    }
  }

  if (currentLines.goal !== undefined) sections.goal = currentLines.goal
  if (currentLines.docs !== undefined) sections.docs = currentLines.docs
  if (currentLines.invariants !== undefined) sections.invariants = currentLines.invariants
  if (currentLines.rejected !== undefined) sections.rejected = currentLines.rejected
  if (currentLines.blockers !== undefined) sections.blockers = currentLines.blockers
  return sections
}

/** Live whiteboard read state; the card owns the degradation copy. */
interface WhiteboardRead {
  phase: WhiteboardPhase
  store: WhiteboardStoreView | null
  boardStore: BoardStoreView | null
  hostBoard: BoardTextView | null
  engine?: 'v2' | 'legacy'
}

/** Whiteboard re-read cadence while the Watchtower is mounted. */
const WHITEBOARD_REFRESH_MS = 10_000

/** Debug re-read cadence; live events trigger earlier refreshes. */
const DEBUG_REFRESH_MS = 10_000

const EMPTY_DEBUG: DebugState = { phase: 'idle', digest: null, snapshot: null, incidents: null }

function SectionBlock({ icon, label, lines }: { icon: string; label: string; lines: string[] }) {
  if (lines.length === 0) return null
  return (
    <div className={css.section}>
      <div className={css.sectionHead}>
        <MicroIcon d={icon} />
        <span>{label}</span>
      </div>
      <div className={css.sectionBody}>
        {lines.map((line, i) => <div key={i}>{line}</div>)}
      </div>
    </div>
  )
}

/** Minimal Markdown chrome for the Keeper block preview. */
const KEEPER_MARKDOWN_LABELS = {
  code: { copyLabel: 'copy', copiedLabel: 'copied' },
  footnotes: 'footnotes',
} as const

/** Local wall-clock label for a Keeper block or compartment. */
function clockLabel(at: number): string | undefined {
  return at > 0 ? new Date(at).toLocaleTimeString() : undefined
}

/**
 * The v2 Context Keeper card: the current rendered Keeper block with its
 * version, producer source, route and time, plus the compartments behind a
 * per-row disclosure. No legacy prose is mixed in here.
 */
function KeeperCard({ keeper, t }: { keeper: KeeperBlockView | undefined; t: BrandT }) {
  const block = keeper?.block ?? null
  const updated = block === null ? undefined : clockLabel(block.createdAt)
  const route = keeper?.route
  const compartments = keeper?.compartments ?? []
  return (
    <section className={css.card}>
      <div className={css.cardHead}>
        <MicroIcon d="M3 2h8l2 2v10H3zM6 6h4M6 9h4" />
        <span>{t('watchBrief')}</span>
        <span className={css.wbChip}>{t('watchKeeperV2')}</span>
      </div>
      {block !== null ? (
        <>
          <div className={css.wbMetaRow}>
            <span className={css.wbChip}>{t('wbVersion', { version: block.version })}</span>
            <span className={css.wbChip} title={t('watchKeeperSourceTitle')}>{t('watchKeeperSource', { source: block.source })}</span>
            {route !== undefined && route.length > 0 && <span className={css.wbMeta}>{t('watchKeeperRoute', { route })}</span>}
            {updated !== undefined && <span className={css.wbMeta}>{t('watchKeeperUpdated', { time: updated })}</span>}
          </div>
          <div className={css.wbMarkdown}>
            <MarkdownText text={block.text} labels={KEEPER_MARKDOWN_LABELS} variant="compact" />
          </div>
          <div className={css.wbEntries}>
            <div className={css.sectionHead}>
              <MicroIcon d="M3 4h10M3 8h10M3 12h6" />
              <span>{t('watchKeeperCompartments', { count: compartments.length })}</span>
            </div>
            {compartments.length === 0
              ? <div className={css.wbMeta}>{t('watchKeeperCompartmentsEmpty')}</div>
              : compartments.map(compartment => (
                <details className={css.wbShared} key={compartment.id}>
                  <summary className={css.wbSharedSummary}>
                    <MicroIcon d="M3 3h4l1 2h5v8H3z" size={9} />
                    {compartment.title} · {compartment.tier} · seq {compartment.seqFrom}–{compartment.seqTo}
                  </summary>
                  <div className={css.wbSharedNote}>
                    {compartment.route !== undefined && compartment.route.length > 0
                      ? t('watchKeeperRoute', { route: compartment.route })
                      : compartment.deterministic ? t('watchKeeperSource', { source: 'deterministic' }) : ''}
                    {clockLabel(compartment.createdAt) !== undefined && ` · ${t('watchKeeperUpdated', { time: clockLabel(compartment.createdAt) ?? '' })}`}
                  </div>
                  {compartment.body.trim().length > 0 && <pre className={css.wbBlock}>{compartment.body}</pre>}
                </details>
              ))}
          </div>
        </>
      ) : (
        <div className={css.empty}>
          <span>{t('watchKeeperEmpty')}</span>
          <span className={css.emptyHint}>{t('watchKeeperEmptyHint')}</span>
        </div>
      )}
    </section>
  )
}

/** The pre-v2 Living Brief card, labelled so it can never pass as the v2 Keeper. */
function LegacyBriefCard({ livingBrief, sections, hasBrief, t }: {
  livingBrief: BriefLike | undefined
  sections: BriefSections | null
  hasBrief: boolean
  t: BrandT
}) {
  return (
    <section className={css.card}>
      <div className={css.cardHead}>
        <MicroIcon d="M3 2h8l2 2v10H3zM6 6h4M6 9h4" />
        <span>{t('watchBrief')}</span>
        <span className={css.wbChip}>{t('watchKeeperLegacy')}</span>
      </div>
      <div className={css.wbMeta}>{t('watchKeeperLegacyHint')}</div>
      {hasBrief ? (
        <>
          <SectionBlock icon="M8 2l1.5 4.5H14l-3.5 2.8L11.8 14 8 11.2 4.2 14l1.3-4.7L2 6.5h4.5z" label={t('watchGoal')}
            lines={sections?.goal ?? (livingBrief?.goal !== undefined ? [livingBrief.goal] : [])} />
          <SectionBlock icon="M3 3h2v2H3zM3 7h2v2H3zM3 11h2v2H3zM7 4h6M7 8h6M7 12h6" label={t('watchDocs')}
            lines={sections?.docs ?? []} />
          <SectionBlock icon="M3 13V8m3 5V5m3 8V3m3 10V7" label={t('watchDecisions')}
            lines={sections?.invariants ?? (livingBrief?.decisions ?? []).map(d => d.text)} />
          <SectionBlock icon="M3 3l10 10M13 3L3 13" label={t('watchRejected')}
            lines={sections?.rejected ?? []} />
          <SectionBlock icon="M9 2L3 9h4l-1 5 6-7H8z" label={t('watchBlockers')}
            lines={sections?.blockers ?? (livingBrief?.blockers ?? []).map(b => b.text)} />
          {livingBrief?.filesTouched !== undefined && livingBrief.filesTouched.length > 0 && (
            <div className={css.section}>
              <div className={css.sectionHead}>
                <MicroIcon d="M3 3h4l1 2h5v8H3z" />
                <span>{t('watchFiles', { count: livingBrief.filesTouched.length })}</span>
              </div>
              <div className={css.chipRow}>
                {livingBrief.filesTouched.slice(0, 12).map((f, i) => (
                  <span key={i} className={css.pathChip} title={f}>{f}</span>
                ))}
              </div>
            </div>
          )}
        </>
      ) : (
        <div className={css.empty}>
          <span>{t('watchBriefEmpty')}</span>
          <span className={css.emptyHint}>{t('watchBriefEmptyHint')}</span>
        </div>
      )}
    </section>
  )
}

export function WatchtowerView({
  useSession, useSessions, sessionId, useProjection, useWorkspaces, useSessionStatus, t,
}: WatchtowerViewProps) {
  const session = typeof useSession === 'function' ? useSession(s => s) : undefined
  const workspaces = typeof useWorkspaces === 'function' ? useWorkspaces(w => w) : undefined
  const boardSessionId = sessionId ?? session?.sessionId ?? session?.id

  const hasProjection = typeof useProjection === 'function'
  const livingBrief = hasProjection ? useProjection<BriefLike>('livingBrief') : undefined
  const oracle = hasProjection ? useProjection<OracleLike>('oracleScorecard') : undefined
  const council = hasProjection ? useProjection<CouncilLike>('councilState') : undefined
  const memory = hasProjection ? useProjection<MemoryLedgerLike>('memoryLedger') : undefined
  const contextPressure = hasProjection ? useProjection<{ pressureTokens?: number }>('contextPressure') : undefined
  const keeperBlock = hasProjection ? useProjection<KeeperBlockView>('keeperBlock') : undefined
  // A persisted Session can start from a projection checkpoint without these
  // whole-session documents; read the same host-computed values directly so
  // the Keeper card and Living Brief header still render.
  const [projectionFallback, setProjectionFallback] = useState<{
    keeperBlock?: KeeperBlockView
    livingBrief?: LivingBriefProjectionView
  }>({})

  // Live Debug (doc 69 §9.1): digest + request summary + incident tail, read
  // through the same Remote RPCs `dsh-debug` calls. Refresh rides the session's
  // live facts — turn running state, the per-step context pressure projection,
  // and the pending-interaction identity — plus one interval as a safety net
  // (the whiteboard card's polling pattern). No new global store.
  const debugTarget = sessionId ?? session?.sessionId ?? session?.id
  const pendingInteraction = typeof useSessionStatus === 'function'
    ? useSessionStatus(
      statuses => (debugTarget === undefined ? undefined : statuses.get(debugTarget as SessionId)?.pendingInteraction),
    ) as AnswerableInteraction | undefined
    : undefined
  const debugRefreshKey = [
    session?.running === true ? 'running' : 'idle',
    contextPressure?.pressureTokens ?? '',
    pendingInteraction?.key ?? '',
  ].join('|')

  const [debug, setDebug] = useState<DebugState>(EMPTY_DEBUG)
  const debugGeneration = useRef(0)
  const readDebug = useCallback(async (target: string): Promise<void> => {
    const generation = debugGeneration.current + 1
    debugGeneration.current = generation
    setDebug(previous => ({ ...previous, phase: 'loading' }))
    const [digest, snapshot, incidents] = await Promise.allSettled([
      readSessionDigest(target),
      readRequestSnapshot(target),
      readDiagnosticsIncidents(10),
    ])
    if (generation !== debugGeneration.current) return
    setDebug({
      phase: 'ready',
      digest: digest.status === 'fulfilled'
        ? { phase: 'ready', value: digest.value }
        : { phase: 'error', ...debugError(digest.reason) },
      snapshot: snapshot.status === 'fulfilled'
        ? { phase: 'ready', value: snapshot.value }
        : { phase: 'error', ...debugError(snapshot.reason) },
      incidents: incidents.status === 'fulfilled'
        ? { phase: 'ready', value: incidents.value }
        : { phase: 'error', ...debugError(incidents.reason) },
    })
  }, [])

  useEffect(() => {
    if (debugTarget === undefined) {
      debugGeneration.current += 1
      setDebug(EMPTY_DEBUG)
      return
    }
    void readDebug(debugTarget)
    const timer = window.setInterval(() => { void readDebug(debugTarget) }, DEBUG_REFRESH_MS)
    return () => {
      window.clearInterval(timer)
      // Invalidate an in-flight read so a late answer cannot land after unmount.
      debugGeneration.current += 1
    }
  }, [debugTarget, debugRefreshKey, readDebug])

  /** Copy the exact markdown `dsh-debug report` writes, from a fresh read. */
  const copyDebugReport = useCallback(async (): Promise<'copied' | 'failed'> => {
    if (debugTarget === undefined) return 'failed'
    try {
      const [digest, snapshot, incidents] = await Promise.allSettled([
        readSessionDigest(debugTarget),
        readRequestSnapshot(debugTarget),
        readDiagnosticsIncidents(15),
      ])
      const errors: string[] = []
      if (digest.status === 'rejected') {
        const detail = debugError(digest.reason)
        errors.push(`session/digest failed: ${detail.code}: ${detail.message}`)
      }
      if (snapshot.status === 'rejected') {
        const detail = debugError(snapshot.reason)
        errors.push(`session/requestSnapshot failed: ${detail.code}: ${detail.message}`)
      }
      if (incidents.status === 'rejected') {
        const detail = debugError(incidents.reason)
        errors.push(`diagnostics/list failed: ${detail.code}: ${detail.message}`)
      }
      const markdown = buildDebugReportMarkdown({
        sessionId: debugTarget,
        generatedAt: Date.now(),
        digest: digest.status === 'fulfilled' ? digest.value as DebugDigest : null,
        snapshot: snapshot.status === 'fulfilled' ? snapshot.value as DebugSnapshot : null,
        incidents: incidents.status === 'fulfilled' ? incidents.value as DebugIncidentList : null,
        errors,
      })
      await navigator.clipboard.writeText(markdown)
      return 'copied'
    } catch {
      return 'failed'
    }
  }, [debugTarget])

  const resolvedLivingBrief = livingBrief ?? projectionFallback.livingBrief
  const resolvedKeeperBlock = keeperBlock ?? projectionFallback.keeperBlock
  const sections = useMemo(
    () => (resolvedLivingBrief?.prose?.text !== undefined ? parseBriefSections(resolvedLivingBrief.prose.text) : null),
    [resolvedLivingBrief?.prose?.text],
  )

  // Whiteboard: the operator-authored store is settings-backed, so the card
  // re-reads settings.describe while mounted (the capabilities panel's polling
  // pattern) and splits the plugin's per-session resolution into this session's
  // own board (primary surface) and the shared project/global rest (collapsed
  // disclosure). The agent's injected view is the union of the two.
  const [whiteboard, setWhiteboard] = useState<WhiteboardRead>({
    phase: 'loading', store: null, boardStore: null, hostBoard: null,
  })
  /** Bumped after a successful save so the next read shows the committed version. */
  const [boardEpoch, setBoardEpoch] = useState(0)
  useEffect(() => {
    let cancelled = false
    const read = async (): Promise<void> => {
      const [surface, host] = await Promise.all([
        fetchBoardSurface(),
        boardSessionId === undefined ? Promise.resolve(undefined) : fetchBoardRead(boardSessionId),
      ])
      if (!cancelled) {
        setWhiteboard({
          phase: surface.whiteboard === null && surface.board === null && host === undefined ? 'error' : 'ready',
          store: surface.whiteboard,
          boardStore: surface.board,
          hostBoard: host ?? null,
          ...(surface.engine === undefined ? {} : { engine: surface.engine }),
        })
      }
    }
    void read()
    const timer = window.setInterval(() => { void read() }, WHITEBOARD_REFRESH_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [boardSessionId, boardEpoch])

  useEffect(() => {
    const needKeeper = keeperBlock === undefined && whiteboard.engine === 'v2'
    const needBrief = livingBrief === undefined
    if ((!needKeeper && !needBrief) || boardSessionId === undefined) {
      setProjectionFallback({})
      return
    }
    let cancelled = false
    const read = async (): Promise<void> => {
      const value = await fetchWatchtowerProjections(boardSessionId)
      if (!cancelled) {
        setProjectionFallback({
          ...(value.keeperBlock === undefined ? {} : { keeperBlock: value.keeperBlock }),
          ...(value.livingBrief === undefined ? {} : { livingBrief: value.livingBrief }),
        })
      }
    }
    void read()
    const timer = window.setInterval(() => { void read() }, WHITEBOARD_REFRESH_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [keeperBlock, livingBrief, whiteboard.engine, boardSessionId])

  const projectPath = session?.cwd ?? workspaces?.activeWorkspace?.path
  // The board store is keyed by the context-store project id (workspace id, else
  // `session-<root>`); the legacy entry store is keyed by cwd, so both travel.
  const workspaceId = projectPath === undefined
    ? undefined
    : workspaces?.items?.find(item => item.path === projectPath)?.workspaceId
  const sessionGraph = typeof useSessions === 'function' ? useSessions(s => s?.byId) : undefined
  const ancestorSessionIds = useMemo(() => {
    if (sessionGraph === undefined || boardSessionId === undefined) return undefined
    const chain: string[] = [boardSessionId]
    let node = sessionGraph[boardSessionId]
    for (let depth = 0; depth < 32 && node !== undefined; depth += 1) {
      const parent = node.parentId ?? node.parentSessionId
      if (parent === undefined || parent.length === 0 || chain.includes(parent)) break
      chain.push(parent)
      node = sessionGraph[parent]
    }
    return chain
  }, [sessionGraph, boardSessionId])
  const summaryParentId = ancestorSessionIds?.[1]
  const sessionParentId = (session as { parentSessionId?: string; parentId?: string } | undefined)?.parentSessionId
    ?? (session as { parentSessionId?: string; parentId?: string } | undefined)?.parentId
  const parentSessionId = session?.subagent?.address?.parentSessionId ?? sessionParentId ?? summaryParentId
  const boardFacts: WhiteboardScopeFacts = {
    ...(boardSessionId === undefined ? {} : { sessionId: boardSessionId }),
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    ...(projectPath === undefined ? {} : { projectId: projectPath }),
  }
  const resolvedBoard: WhiteboardBoardSplit | null = whiteboard.store === null
    ? null
    : splitWhiteboard(whiteboard.store, boardFacts)
  const resolvedText = whiteboard.boardStore === null
    ? undefined
    : resolveBoardText(whiteboard.boardStore, {
      ...(boardSessionId === undefined ? {} : { sessionId: boardSessionId }),
      ...(parentSessionId === undefined ? {} : { parentSessionId }),
      ...(ancestorSessionIds === undefined ? {} : { ancestorSessionIds }),
      ...(workspaceId === undefined ? {} : { projectId: workspaceId }),
      ...(projectPath === undefined ? {} : { projectPath }),
    })
  // The host read is authoritative (it resolves the project key and persists a
  // first-read migration); the settings mirror is the fallback when the Remote
  // did not answer.
  const boardText: BoardTextView | undefined = whiteboard.hostBoard ?? resolvedText?.board

  const saveBoard = async (text: string, baseVersion: number): Promise<'ok' | 'conflict' | 'error'> => {
    const target = boardSessionId ?? resolvedText?.rootSessionId
    if (target === undefined) return 'error'
    const result = await saveBoardText(target, text, baseVersion)
    if (result === 'ok') setBoardEpoch(epoch => epoch + 1)
    return result
  }

  const handleHalt = () => {
    const target = sessionId ?? session?.sessionId ?? session?.id
    if (target === undefined) return
    void requestSessionHalt(target)
  }

  const freshness = resolvedLivingBrief?.freshness
  const hasBrief = sections !== null
    && (sections.goal !== undefined || sections.docs !== undefined || sections.invariants !== undefined
      || sections.rejected !== undefined || sections.blockers !== undefined)
      || (resolvedLivingBrief?.decisions !== undefined && resolvedLivingBrief.decisions.length > 0)
      || (resolvedLivingBrief?.blockers !== undefined && resolvedLivingBrief.blockers.length > 0)

  const title = session?.displayTitle ?? session?.title
  const cwd = session?.cwd ?? workspaces?.activeWorkspace?.path
  const keeperState = freshness === 'live'
    ? t('watchKeeperLive')
    : freshness === 'cooling' ? t('watchKeeperReady') : freshness === 'stale' ? t('watchKeeperStale') : t('watchKeeperIdle')
  const keeperShort = freshness === 'live'
    ? t('watchKeeperShortLive')
    : freshness === 'cooling' ? t('watchKeeperShortReady') : freshness === 'stale' ? t('watchKeeperStale') : t('watchKeeperIdle')
  const keeperTitle = t('watchKeeperTitle', { state: keeperState, seq: resolvedLivingBrief?.asOfSeq ?? 0 })

  return (
    <div className={css.container}>
      <header className={css.head}>
        <div className={css.headLeft}>
          <div
            className={css.freshnessBadge}
            data-state={freshness ?? 'none'}
            title={keeperTitle}
          >
            <span className={css.freshnessDot} data-state={freshness ?? 'none'} />
            <span className={css.freshnessText}>
              {t('watchKeeperText', { state: keeperShort })}
            </span>
          </div>
          <span className={css.headTitle}>{title ?? t('watchTitle')}</span>
          {cwd !== undefined && <span className={css.headPath}>{cwd}</span>}
          {resolvedLivingBrief?.asOfSeq !== undefined && <span className={css.headSeq}>{t('watchSeq', { seq: resolvedLivingBrief.asOfSeq })}</span>}
        </div>
        <div className={css.headRight}>
          {memory?.committedCount !== undefined && (
            <span className={css.microStat} title={t('watchMemoryTitle')}>
              <MicroIcon d="M3 3h2v2H3zM3 7h2v2H3zM3 11h2v2H3zM7 4h6M7 8h6M7 12h6" />
              {memory.committedCount}
            </span>
          )}
          {oracle?.status !== undefined && (
            <span className={css.microStat} title={t('watchOracleTitle', { status: oracle.status })}>
              <MicroIcon d="M8 3a5 5 0 100 10A5 5 0 008 3z" />
              {oracle.status}
            </span>
          )}
          {council?.status !== undefined && (
            <span className={css.microStat} title={t('watchCouncilTitle', { status: council.status })}>
              <MicroIcon d="M3 13V8m3 5V5m3 8V3m3 10V7" />
              {council.status}
            </span>
          )}
          <button type="button" className={css.haltBtn} onClick={handleHalt} title={t('watchHaltTitle')}>
            <MicroIcon d="M4 4h8v8H4z" size={9} />
          </button>
        </div>
      </header>

      <div className={css.grid}>
        {/* Context Keeper — v2 block only under v2, legacy Living Brief otherwise */}
        {whiteboard.engine === 'v2'
          ? <KeeperCard keeper={resolvedKeeperBlock} t={t} />
          : <LegacyBriefCard livingBrief={resolvedLivingBrief} sections={sections} hasBrief={hasBrief} t={t} />}
        {/* Whiteboard — this session's own board; shared entries behind a disclosure */}
        <WhiteboardCard
          board={resolvedBoard}
          boardText={boardText}
          phase={whiteboard.phase}
          t={t}
          onSaveText={boardSessionId === undefined && resolvedText === undefined
            ? undefined
            : saveBoard}
        />
        {/* Live Debug — latch, asks, tools, injections, subagents, request/incidents */}
        <DebugCard
          state={debug}
          sessionId={debugTarget}
          pendingInteraction={pendingInteraction}
          onCopyReport={copyDebugReport}
          t={t}
        />
      </div>
    </div>
  )
}
