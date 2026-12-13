// An enclosing `[data-conversation-scroll]` owns scrolling when present;
// otherwise this view owns it. Each row subscribes to one stable node key.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer, type VirtualItem } from '@tanstack/react-virtual'
import type {
  GroupKey, NodeKey, NodeReference, RenderEntry,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import { shallowEqual } from '@deepseek-ai/dsh-client-store'
import {
  Button, FenceCodeBlock, IconChevronDownOutlineRegular, IconWarningOutlineRegular, MarkdownDelegateProvider, Modal, Toast,
  type MarkdownDelegateFenceInfo, type MarkdownMenuTarget,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { isAtOrOutside } from '../contract/group-tree.ts'
import type { ChatFlowHookContext, ChatViewSlotProps, OpenFileOptions } from '../contract/slots.ts'
import type { ChatSnapshot } from '../contract/snapshot.ts'
import { ChatFlowFrame, VirtualGap } from './ChatNodeSeat.tsx'
import {
  isMountedAtTranscriptTail, maskChatEntries, sameChatEntries, type ChatRenderEntry,
} from './render-entry.ts'
import {
  buildChatVirtualItems, chatVirtualItemKey, CHAT_VIRTUALIZATION_THRESHOLD,
  CHAT_VIRTUAL_INITIAL_VIEWPORT_HEIGHT, CHAT_VIRTUAL_OVERSCAN,
  estimateChatVirtualHeight, type ChatVirtualItem,
} from './chat-virtual-items.ts'
import { markdownLabels } from '../markdown-labels.ts'
import { TurnNavigator } from './TurnNavigator.tsx'
import { ChatAside } from './ChatAside.tsx'
import { mergeTurnRailItems } from './turn-rail-items.ts'
import { useTextInteraction } from './text-interaction.ts'
import { useChatScroll } from './use-chat-scroll.ts'
import type { ChatVirtualWindow } from './use-chat-viewport.ts'
import { fileMediaUrl, resolveWorkspacePath, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { selectSessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import css from './ChatView.module.css'

/** Resolved failure text for a user-facing dialog or banner; empty messages keep the locale fallback. */
function failureMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error)
  return message === '' ? fallback : message
}

/**
 * Durable input identities suppress matching echoes in the same render.
 * The last input's Turn also distinguishes an empty opening control from
 * one whose human input or trigger notice is already present.
 */
function observedInputs(
  order: readonly string[],
  nodes: ChatSnapshot['nodes'],
): { readonly rpcIds: ReadonlySet<string>; readonly lastInputTurn: number | undefined } {
  const observed = new Set<string>()
  let lastInputTurn: number | undefined
  for (const key of order) {
    const node = nodes.get(key)
    if (node === undefined || !isAtOrOutside(node, 'input')) continue
    if (node.location.kind === 'turn' || node.location.kind === 'step') lastInputTurn = node.location.turn.turn
    const data: unknown = node.data
    const source = typeof data === 'object' && data !== null && 'source' in data ? data.source : undefined
    if (typeof source === 'object' && source !== null && 'kind' in source && source.kind === 'user'
      && 'rpcId' in source && typeof source.rpcId === 'string') observed.add(source.rpcId)
  }
  return { rpcIds: observed, lastInputTurn }
}

type PendingInput = PendingSubmission | InboxState['next-step'][number]

/** Stable empty list for snapshots that predate the iteration block. */
const EMPTY_ITERATION_EDGES: readonly never[] = []

/**
 * Measured height of one virtual row, including its leading CSS margin.
 * The flow gap lives in `margin-top`; folding it into the measured size keeps
 * the virtualizer's offsets aligned with the rendered flow for both the 16px
 * rhythm and the compact-answer 8px rhythm.
 */
function measureChatRow(element: Element): number {
  const height = element.getBoundingClientRect().height
  const margin = Number.parseFloat(window.getComputedStyle(element).marginTop)
  return height + (Number.isFinite(margin) ? margin : 0)
}

/** The `data-chat-anchor-key` one render entry publishes. */
function chatAnchorKey(entry: RenderEntry): string {
  if (entry.kind === 'group') return `group:${entry.key}`
  return entry.groupPart === undefined || entry.groupPart === 'response'
    ? entry.key
    : JSON.stringify([entry.key, entry.groupPart])
}

/** The loaded Turn one virtual item belongs to, when it has one. */
function itemTurn(item: ChatVirtualItem | undefined, nodes: ChatSnapshot['nodes']): number | null {
  if (item?.kind !== 'entry' || item.entry.kind !== 'node') return null
  const location = nodes.get(item.entry.key)?.location
  return location?.kind === 'turn' || location?.kind === 'step' ? location.turn.turn : null
}

/** Stable empty member-override map for unmasked renders. */
const EMPTY_OVERRIDES: ReadonlyMap<GroupKey, readonly NodeReference[] | undefined> = new Map()
/** Stable empty window for snapshots that render the plain list. */
const EMPTY_VIRTUAL_ITEMS: readonly VirtualItem[] = []
/** Echoes when the mounted window is away from the true transcript tail. */
const NO_PENDING_INPUTS: readonly never[] = []
/** How long fold transitions stay enabled after a Turn stops running. */
const MOTION_TAIL_MS = 800

/**
 * The chat view slot entry: pure component over the composed props; each
 * ordered business Node crosses the keyed renderer seat.
 */
export function ChatView({
  useSession, useChat, useConversation, useSessions, renderSlot,
  sessionId, openFile, openExternalLink, resolveFilePath, useContextMenu,
  loadOlder, consumeOlder, loadThrough, loadImage, inspectCall, chatScroll, forkAt, revertAt,
  loadIterationPreviews, restoreIteration,
  usePresentation, useProjection, useInteractionIds, dispatchInteraction, t, fileDrag,
}: ChatViewSlotProps) {
  const { getTriggerProps } = useContextMenu()
  const getMarkdownTriggerProps = useCallback((target: MarkdownMenuTarget) => getTriggerProps(() => {
    switch (target.kind) {
      case 'file': return { kind: 'file', value: { sessionId, path: resolveFilePath(target.path),
        ...(target.line === undefined ? {} : { line: target.line }) } }
      case 'url': return { kind: 'url', value: { sessionId, url: target.url } }
      case 'image': return { kind: 'image', value: { sessionId, url: target.url,
        ...(target.name === undefined ? {} : { name: target.name }),
        ...(target.mediaType === undefined ? {} : { mediaType: target.mediaType }),
        ...(target.path === undefined ? {} : { path: resolveFilePath(target.path) }) } }
    }
  }), [getTriggerProps, resolveFilePath, sessionId])
  const order = useChat(s => s.order)
  const nodeStore = useChat(s => s.nodes)
  const revertFromSeq = useSession(s => s.revertFromSeq)
  const revertShadowRanges = useSession(s => s.revertShadowRanges)
  // Older fixtures and legacy transports may omit the iteration block.
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- wire compatibility
  const iterationEdges = useSession(s => s.revertIterations ?? EMPTY_ITERATION_EDGES)
  // Every variant seq resolves to its group, so the visible node of a group
  // finds the navigator data without a second lookup channel.
  const iterationGroups = useMemo(() => {
    const groups = new Map<number, (typeof iterationEdges)[number]>()
    for (const edge of iterationEdges) {
      for (const variant of edge.variants) groups.set(variant.seq, edge)
    }
    return groups
  }, [iterationEdges])
  // Revert boundary: hide nodes after the reverted-from message from the
  // transcript (the RevertTray reads them from the store directly), plus the
  // spans shadowed by landed revert-commits (stay hidden after commit).
  // The same predicate filters the rail, so a hidden turn never keeps a mark.
  const revertHidden = useCallback((anchorSeq: number): boolean => {
    // The boundary message itself is reverted (its text went into the input
    // card), so it hides with everything at or after the boundary.
    if (revertFromSeq !== null && anchorSeq >= revertFromSeq) return true
    return revertShadowRanges.some(range => anchorSeq >= range.start && anchorSeq < range.end)
  }, [revertFromSeq, revertShadowRanges])
  const masking = revertFromSeq !== null || revertShadowRanges.length > 0
  const selectVisibleOrder = useCallback((snapshot: ChatSnapshot) => {
    if (!masking) return snapshot.order
    return snapshot.order.filter((key) => {
      const node = snapshot.nodes.get(key)
      return node !== undefined && !revertHidden(node.anchorSeq)
    })
  }, [masking, revertHidden])
  const visibleOrder = useChat(selectVisibleOrder, masking ? shallowEqual : undefined)
  const isCropped = visibleOrder.length !== order.length
  const visibleKeys = useMemo(() => isCropped ? new Set(visibleOrder) : undefined, [isCropped, visibleOrder])
  // Membership can change without changing the root entries. Read the root
  // list through an inline selector: `useSyncExternalStoreWithSelector` caches
  // the selection per snapshot, so a stable selector would hide a root row that
  // a group publication appended while the Conversation snapshot stayed put.
  const groupedEntries = useConversation((snapshot) => {
    const grouped = snapshot.views.grouped('chat')
    return grouped === undefined || visibleKeys === undefined ? grouped?.entries : maskChatEntries(grouped, visibleKeys)
  }, isCropped ? sameChatEntries : undefined)
  const entries = useMemo<readonly ChatRenderEntry[]>(() => groupedEntries
    ?? visibleOrder.map(key => ({ kind: 'node', key: key as NodeKey })), [groupedEntries, visibleOrder])
  const deferCompletedTurns = usePresentation(policy => policy.collapseTiming === 'next-input')
  const transcriptView = usePresentation(policy => policy.mode)
  // The rail's items are accumulated in the Chat snapshot, so this selector is
  // both the data and its change signal: the array identity moves only when a
  // Turn enters, leaves, or changes its preview.
  const turnNavigationItems = useChat(s => s.navigation.items())
  // Host-computed whole-log outline; the merge is view-layer only (the
  // conversation snapshot never carries projection values).
  const turnOutline = useProjection('turnOutline')
  // A turn hidden by revert state has no transcript row, so it must not become
  // a rail mark (the outline names every durable turn, including hidden ones).
  const railItems = useMemo(() => mergeTurnRailItems(
    turnNavigationItems,
    turnOutline,
    masking ? { anchorSeqOf: key => nodeStore.get(key)?.anchorSeq, isHidden: revertHidden } : undefined,
  ), [turnNavigationItems, turnOutline, masking, nodeStore, revertHidden])
  const inbox = useProjection('inbox') as InboxState | undefined
  // Workspace root off the session list row: path summaries display relative to it.
  const cwd = useSessions(s => s.byId[sessionId]?.cwd)
  // The directory the Session works in now: a relative image target resolves from it, as a relative link does.
  const directory = useSessions(s => selectSessionDirectory(s, sessionId))
  const fileImages = useMemo(() => ({
    fileDrag,
    resolve: (path: string) => fileMediaUrl(document.baseURI, resolveWorkspacePath(directory, path)),
    resourceAddress: (path: string) => sessionFileAddress(sessionId, resolveWorkspacePath(directory, path)),
    labels: {
      open: t('image.open'), loading: t('image.loading'), failed: t('image.failed'),
      dialog: t('image.dialog'), close: t('image.close'),
    },
  }), [directory, t, fileDrag, sessionId])
  const codeLabels = useMemo(() => markdownLabels(t).code, [t])
  // Every fence in the flow dispatches by language; the content is the plain
  // code block, so a language without a layer renders as code without diff rows.
  const renderCode = useCallback((fence: MarkdownDelegateFenceInfo) => renderSlot('conversation.chat.markdown.fence', fence, {
    entryKey: fence.lang,
    children: (
      <FenceCodeBlock lang={fence.lang} code={fence.code} streaming={fence.streaming} labels={codeLabels} diff={false} />
    ),
  }), [renderSlot, codeLabels])
  const running = useSession(s => s.running)
  // Fold transitions run while a Turn is live, while an input is pending, and briefly after settling.
  const [motionTail, setMotionTail] = useState(false)
  useEffect(() => {
    if (!deferCompletedTurns) {
      setMotionTail(false)
      return
    }
    if (running) {
      setMotionTail(true)
      return
    }
    const timer = setTimeout(() => { setMotionTail(false) }, MOTION_TAIL_MS)
    return () => { clearTimeout(timer) }
  }, [running, deferCompletedTurns])
  const openState = useSession(s => s.openState)
  const openError = useSession(s => s.openError)
  const hasMore = useSession(s => s.hasMore)
  const loadingOlder = useSession(s => s.loadingOlder)
  const historyLoadStatus = useSession(s => s.historyLoadStatus)
  const repairNotice = useSession(s => s.repairNotice)
  const historyWasPartial = useSession(s => s.historyWasPartial)
  const [fileOpenError, setFileOpenError] = useState<{ path: string; message: string } | null>(null)
  const [fileOpenBusy, setFileOpenBusy] = useState(false)
  // One transient take-back notice owned by this view: an RPC failure or an
  // older host's no-op receipt must never leave the gesture silent.
  const [revertNotice, setRevertNotice] = useState<{ seq: number; text: string } | null>(null)
  const revertNoticeSeq = useRef(0)
  const requestRevert = useCallback((seq: number) => {
    void revertAt(seq).then(
      (receipt) => {
        if (!receipt.noop) return
        revertNoticeSeq.current += 1
        setRevertNotice({ seq: revertNoticeSeq.current, text: receipt.notice ?? t('revert.noop') })
      },
      (error: unknown) => {
        revertNoticeSeq.current += 1
        setRevertNotice({ seq: revertNoticeSeq.current, text: failureMessage(error, t('revert.failed')) })
      },
    )
  }, [revertAt, t])
  const dismissRevertNotice = useCallback(() => { setRevertNotice(null) }, [])
  // Close/retry must ignore a settlement that started before the latest
  // gesture; otherwise a cancelled in-flight refusal reopens the dialog.
  const fileOpenRequest = useRef(0)

  const requestOpenFile = useCallback((path: string, options?: OpenFileOptions) => {
    const id = ++fileOpenRequest.current
    setFileOpenBusy(true)
    void (options === undefined ? openFile(path) : openFile(path, options)).then(
      () => {
        if (id !== fileOpenRequest.current) return
        setFileOpenError(null)
        setFileOpenBusy(false)
      },
      (error: unknown) => {
        if (id !== fileOpenRequest.current) return
        setFileOpenError({
          path,
          message: failureMessage(
            error,
            t('fileOpen.unknown'),
          ),
        })
        setFileOpenBusy(false)
      },
    )
  }, [openFile, t])

  const closeFileOpenError = useCallback(() => {
    fileOpenRequest.current += 1
    setFileOpenError(null)
    setFileOpenBusy(false)
  }, [])

  const inboxSteering = useMemo(
    () => inbox?.['next-step'].filter(message => message.source.kind === 'user') ?? [],
    [inbox],
  )
  const pendingSubmissions = useSession(s => s.pendingSubmissions)
  // Submission echoes still awaiting their durable counterpart. `order` is the
  // recompute trigger: durable user material always arrives as an append, and
  // every append replaces the order array.
  const [visibleSubmissions, lastInputTurn] = useMemo(() => {
    if (pendingSubmissions.length === 0) return [pendingSubmissions, undefined] as const
    const observed = observedInputs(order, nodeStore)
    return [pendingSubmissions.filter(submission => (
      submission.placement !== 'queued' && !observed.rpcIds.has(submission.requestId)
    )), observed.lastInputTurn] as const
  }, [pendingSubmissions, order, nodeStore])
  const pendingInputs = useMemo(() => {
    const local = new Map(visibleSubmissions.map(submission => [submission.requestId, submission]))
    // Admitted local identities outlive their bubbles until the Inbox claim watermark.
    const localIds = new Set(pendingSubmissions.filter(submission => submission.placement !== 'queued')
      .map(submission => submission.requestId))
    const pending = inboxSteering.flatMap<PendingInput>((item) => {
      const source = item.source
      if (source.kind !== 'user' || !('rpcId' in source)) return [item]
      const submission = local.get(source.rpcId)
      if (submission === undefined) return localIds.has(source.rpcId) ? [] : [item]
      local.delete(source.rpcId)
      return [submission]
    })
    return [...pending, ...local.values()]
  }, [inboxSteering, pendingSubmissions, visibleSubmissions])
  const deferCollapse = deferCompletedTurns
    && !pendingInputs.some(item => 'requestId' in item && item.placement === 'transcript')

  const firstKey = visibleOrder[0]
  const firstSeq = firstKey === undefined ? null : nodeStore.get(firstKey)?.anchorSeq ?? null
  const lastKey = visibleOrder.at(-1) ?? null
  const latestSteering = pendingInputs.findLast(item => 'source' in item)
  const steeringId = latestSteering?.source.kind === 'user' && 'rpcId' in latestSteering.source
    ? latestSteering.source.rpcId : latestSteering?.id ?? null
  const scroll = useChatScroll({
    isOpen: openState === 'open',
    order: visibleOrder, firstSeq, lastKey, running, loadingOlder, historyLoadStatus, hasMore, chatScroll,
    loadOlder, consumeOlder, loadThrough, deferCompletedTurns,
    lastIsUser: lastKey !== null && nodeStore.get(lastKey)?.kind === 'user',
    steeringId,
    submissionId: visibleSubmissions.at(-1)?.requestId ?? null,
    submissionSteers: visibleSubmissions.at(-1)?.placement === 'steering',
    loadedTurns: turnNavigationItems,
    transcriptView,
  })
  const interactionSurfaceRef = useRef<HTMLDivElement>(null)
  const interactionIds = useInteractionIds(ids => ids)
  const textInteraction = useTextInteraction(scroll.columnRef, interactionSurfaceRef, dispatchInteraction, interactionIds)
  const flowContext = useMemo<ChatFlowHookContext>(() => ({ motion: scroll.motion }), [scroll.motion])

  const items = useMemo(
    () => buildChatVirtualItems(entries, [], false),
    [entries],
  )
  const getVirtualScrollElement = useCallback(() => {
    const list = scroll.listRef.current
    return list === null ? null : list.closest<HTMLElement>('[data-conversation-scroll]') ?? list
  }, [scroll.listRef])
  const virtualize = items.length > CHAT_VIRTUALIZATION_THRESHOLD
  const [virtualScrollMargin, setVirtualScrollMargin] = useState(0)
  const virtualPrefixRef = useRef<HTMLDivElement | null>(null)
  // The scrollport keeps its reader position when the list first virtualizes
  // or re-enables; programmatic writes alone never deliver a scroll event.
  const getInitialScrollOffset = useCallback(() => getVirtualScrollElement()?.scrollTop ?? 0,
    [getVirtualScrollElement])
  const virtualizer = useVirtualizer<HTMLElement, HTMLElement>({
    count: virtualize ? items.length : 0,
    enabled: virtualize,
    getScrollElement: getVirtualScrollElement,
    initialOffset: getInitialScrollOffset,
    estimateSize: useCallback((index: number) => estimateChatVirtualHeight(items[index]), [items]),
    getItemKey: useCallback((index: number) => {
      const item = items[index]
      return item === undefined ? `missing:${String(index)}` : chatVirtualItemKey(item)
    }, [items]),
    overscan: CHAT_VIRTUAL_OVERSCAN,
    anchorTo: 'end',
    followOnAppend: scroll.followingTail ? 'auto' : false,
    initialRect: { width: 0, height: CHAT_VIRTUAL_INITIAL_VIEWPORT_HEIGHT },
    scrollMargin: virtualScrollMargin,
    measureElement: measureChatRow,
  })
  // The virtual rows begin after the history controls; their offset within the
  // scroll element is the virtualizer's coordinate origin.
  useLayoutEffect(() => {
    if (!virtualize) return
    const prefix = virtualPrefixRef.current
    const scroller = getVirtualScrollElement()
    if (prefix === null || scroller === null) return
    const measure = (): void => {
      const offset = prefix.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
      const next = Math.max(0, offset + prefix.offsetHeight)
      setVirtualScrollMargin(previous => Math.abs(previous - next) < 0.5 ? previous : next)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(prefix)
    observer.observe(scroller)
    return () => { observer.disconnect() }
  }, [virtualize, getVirtualScrollElement])
  // Unmounted rows answer navigation and restore by absolute offset instead of
  // DOM measurement; the delegate is released when the plain list returns.
  const virtualWindow = useMemo<ChatVirtualWindow>(() => {
    let indexByKey: Map<string, number> | undefined
    const getIndexByKey = (): Map<string, number> => {
      if (indexByKey !== undefined) return indexByKey
      indexByKey = new Map<string, number>()
      for (const [index, item] of items.entries()) {
        indexByKey.set(chatVirtualItemKey(item), index)
        if (item.kind === 'entry') indexByKey.set(chatAnchorKey(item.entry), index)
      }
      return indexByKey
    }
    return {
      landingForAnchor(key) {
        const index = getIndexByKey().get(key)
        const item = index === undefined ? undefined : items[index]
        if (index === undefined || item === undefined) return null
        const offset = virtualizer.getOffsetForIndex(index)?.[0]
        if (offset === undefined) return null
        return { key, offset, turn: itemTurn(item, nodeStore) }
      },
      landingAtOrAfterTurn(turn) {
        for (const [index, item] of items.entries()) {
          const candidate = itemTurn(item, nodeStore)
          if (candidate === null || candidate < turn) continue
          const offset = virtualizer.getOffsetForIndex(index)?.[0]
          if (offset === undefined) return null
          return { key: item.kind === 'entry' ? chatAnchorKey(item.entry) : item.key, offset, turn: candidate }
        }
        return null
      },
    }
  }, [items, virtualizer, nodeStore])
  // Read inside ChatView so the virtualizer's own re-render reaches the list;
  // the memoized window keeps the list from re-rendering on unrelated updates.
  const virtualItems = virtualize ? virtualizer.getVirtualItems() : EMPTY_VIRTUAL_ITEMS
  // A virtualizer with no measured scrollport (a hidden pane, or a non-layout
  // DOM) resolves no range; rendering that empty window would blank the
  // transcript. Fall back to the plain list until the window has rows, so the
  // content is always visible and the first measurement switches to it.
  const renderVirtual = virtualize && virtualItems.length > 0
  useLayoutEffect(() => {
    scroll.viewport.setVirtualWindow(renderVirtual ? virtualWindow : null)
    return () => { scroll.viewport.setVirtualWindow(null) }
  }, [scroll.viewport, renderVirtual, virtualWindow])

  const virtualTotalSize = virtualize ? virtualizer.getTotalSize() : 0
  const firstVirtual = virtualItems[0]
  const lastVirtual = virtualItems.at(-1)
  const topGap = firstVirtual === undefined ? 0 : Math.max(0, firstVirtual.start - virtualScrollMargin)
  const trailingHeight = lastVirtual === undefined ? 0 : Math.max(0, virtualTotalSize + virtualScrollMargin - lastVirtual.end)
  const mountedEntries = useMemo(() => renderVirtual
    ? virtualItems.flatMap(({ index }) => entries[index] === undefined ? [] : [entries[index]])
    : entries, [entries, virtualItems, renderVirtual])
  const window = useMemo(() => renderVirtual
    ? new Map(virtualItems.flatMap(({ index }) => {
      const entry = entries[index]
      return entry === undefined ? [] : [[chatAnchorKey(entry), index] as const]
    })) : undefined, [entries, virtualItems, renderVirtual])
  const overrides = useMemo(() => {
    const masked = new Map<GroupKey, readonly NodeReference[] | undefined>(entries.flatMap(entry =>
      entry.kind === 'group' && entry.visibleMembers !== undefined ? [[entry.key, entry.visibleMembers] as const] : []))
    // Keep the frame identity stable across content-only renders so a memoized
    // seat is not re-rendered just because the root list identity moved.
    return masked.size === 0 ? EMPTY_OVERRIDES : masked
  }, [entries])
  const revert = useMemo(() => ({ revertAt: requestRevert, iterationGroups, loadIterationPreviews, restoreIteration }),
    [requestRevert, iterationGroups, loadIterationPreviews, restoreIteration])
  // Pending echoes anchor to the true transcript tail: a virtualized window
  // scrolled away from it must not grow an echo-shaped row at its bottom.
  const flowPendingInputs = isMountedAtTranscriptTail(entries, mountedEntries)
    ? pendingInputs
    : NO_PENDING_INPUTS
  const lastMounted = mountedEntries.at(-1)
  // The trailing spacer only exists under virtualization; a plain list must
  // keep the frame identity stable so a content-only update does not re-render
  // every memoized seat through the context.
  const trailingKey = renderVirtual && lastMounted !== undefined ? chatAnchorKey(lastMounted) : undefined
  const measure = virtualizer.measureElement
  const frame = useMemo(() => ({ overrides, window, measure, trailingKey, trailingHeight, revert }),
    [overrides, window, measure, trailingKey, trailingHeight, revert])

  const historyPrefix = (
    <>
      {openState === 'loading' && <div className={css.hint}>{t('chat.loadingHistory')}</div>}
      {openState === 'error' && openError !== null && (
        <div className={css.openError}>
          {t('chat.loadError', { message: openError.message, code: openError.code })}
        </div>
      )}
      {(hasMore || historyWasPartial) && (
        <div className={css.older} ref={scroll.historyEdgeRef} data-chat-history={historyLoadStatus}>
          <button type="button" disabled={!hasMore}
            onClick={scroll.loadEarlier}>
            {([
              ['more', t('chat.loadOlder')],
              ['loading', t('chat.loadingOlder')],
              ['processing', t('chat.processingOlder')],
              ['error', t('chat.retryOlder')],
              ['start', t('chat.historyStart')],
            ] as const).map(([state, label]) => {
              const current = !hasMore ? 'start' : loadingOlder ? 'loading'
                : historyLoadStatus === 'error' ? 'error'
                  : scroll.historyInputHeld ? 'more'
                    : scroll.historyProcessing ? 'processing' : 'more'
              return <span key={state} aria-hidden={state !== current}
                className={state === current ? undefined : css.historyHidden}>{label}</span>
            })}
          </button>
        </div>
      )}
    </>
  )

  return (
    <div className={css.frame}>
      {repairNotice !== undefined && (
        <div className={css.repairBanner} role="status" data-testid="session-repair-notice">
          {repairNotice.truncatedAt === undefined
            ? t('session.repairNotice', { backup: repairNotice.backupPath })
            : t('session.repairReadOnly', {
              seq: repairNotice.truncatedAt.seq,
              backup: repairNotice.backupPath,
            })}
        </div>
      )}
      {scroll.initialized && (
        <TurnNavigator items={railItems} activeTurn={scroll.activeTurn} busyTurn={scroll.busyTurn}
          onNavigate={scroll.navigateToTurn} t={t} />
      )}
      <ChatAside renderSlot={renderSlot} />
      <div className={css.root} data-chat-following-tail={scroll.followingTail ? '' : undefined}>
        <div ref={scroll.listRef} className={css.scroll}>
          <div ref={scroll.columnRef} className={css.column} data-chat-flow=""
            data-chat-virtual={renderVirtual ? '' : undefined}
            data-chat-motion={deferCompletedTurns && scroll.initialized
              && (running || motionTail || pendingInputs.length > 0) ? '' : undefined}>
            {renderVirtual ? <div ref={virtualPrefixRef} className={css.virtualPrefix}>{historyPrefix}</div> : historyPrefix}
            <VirtualGap side="top" height={topGap} />
            <MarkdownDelegateProvider
              getTriggerProps={getMarkdownTriggerProps}
              openFile={requestOpenFile}
              openExternalLink={openExternalLink}
              fileImages={fileImages}
              renderCode={renderCode}
            >
              <ChatFlowFrame.Provider value={frame}>{renderSlot('conversation.chat.flow', {
                entries: mountedEntries, pendingInputs: flowPendingInputs, lastInputTurn, deferCollapse,
                cwd, openFile: requestOpenFile, inspectCall, forkAt, loadImage,
              }, { hookContext: flowContext })}</ChatFlowFrame.Provider>
            </MarkdownDelegateProvider>
            <div ref={interactionSurfaceRef} className={css.textInteraction} data-text-interaction-surface=""
              aria-hidden={textInteraction.active === null}>
              {textInteraction.active !== null && renderSlot('conversation.chat.text-interaction', {
                trigger: textInteraction.active.trigger, readText: textInteraction.readText,
                dismiss: textInteraction.dismiss, clearSelection: textInteraction.clearSelection,
              }, { entryKey: textInteraction.active.id })}
            </div>
            {/* No pending placeholders: questions (ui-user-questions) and approvals
                (ApprovalPanel) both take over the composer, so a flow card would
                double-render the same wait. */}
          </div>
          {/* Fold room is reclaimed by viewport scroll, content-growth, and display-mode policies. */}
          <div className={css.turnSpacer} data-chat-turn-spacer aria-hidden="true" />
        </div>
      </div>
      {!scroll.followingTail && (
        <div className={css.toBottomSlot}>
          <button
            type="button"
            className={css.toBottom}
            aria-label={t('chat.toBottom')}
            onClick={scroll.returnToBottom}
          >
            <IconChevronDownOutlineRegular size={16} />
          </button>
        </div>
      )}
      {fileOpenError !== null && (
        <FileOpenErrorDialog
          message={fileOpenError.message}
          busy={fileOpenBusy}
          onClose={closeFileOpenError}
          onRetry={() => { requestOpenFile(fileOpenError.path) }}
          t={t}
        />
      )}
      {revertNotice !== null && (
        <Toast
          key={revertNotice.seq}
          text={revertNotice.text}
          icon={<IconWarningOutlineRegular />}
          onDone={dismissRevertNotice}
        />
      )}
    </div>
  )
}

/** In-page Host open-path refusal: the wire reason plus a retry of the same path. */
function FileOpenErrorDialog({
  message, busy, onClose, onRetry, t,
}: {
  message: string
  busy: boolean
  onClose: () => void
  onRetry: () => void
  t: ChatViewSlotProps['t']
}) {
  return (
    <Modal
      open
      onClose={onClose}
      closeLabel={t('close')}
      title={t('fileOpen.title')}
      description={message}
      footer={(
        <>
          <Button variant="outline" className={css.modalAction} onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" className={css.modalAction} disabled={busy} onClick={onRetry}>{t('retry')}</Button>
        </>
      )}
    />
  )
}
