/**
 * btw 线程 store：sideQuery 的问答线程只是 UI 状态——按 session id 隔离、
 * 只在内存里、进程重启即清空，不写会话记录（DSH SessionEvent / Claude
 * JSONL 都不碰）。每个 session 持有多个本地线程（按 thread id 索引），
 * 每个线程有自己的 turns / draft / 选中轮 / abort controller / seen 标尺；
 * session 级只放模型选择、聚焦请求与宿主线程列表。
 *
 * sideQuery 仍是一次无工具的单答调用：submit 只经调用方传入的 ask
 * （= channel.sideQuestion）调用一次，上下文由 sideThreadQuestion 拼进
 * question。本模块不 import 后端，也没有任何写主会话的入口。
 *
 * 并发：每个线程最多一轮在途（忙则拒绝，不隐式取消）；全局最多 2 轮
 * （切换 session 后旧线程仍可流完）。submit 捕获发起时的线程 id，流式
 * 增量与落定都按 id 写回那个线程——用户之后切走/新话题都不丢答案。
 * 每次写回前核对这一轮的 phase，中止之后迟到的 onText/result 都丢弃。
 */
import { sideThreadQuestion, type SideThreadPriorTurn } from '../../../channel/side-prompts.js'
import { t } from '../../../i18n.js'

export type BtwTurnPhase = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export interface BtwTurn {
  readonly turnId: string
  /** 全局单调序（unread 的 seen-through 标尺）。 */
  readonly seq: number
  readonly question: string
  readonly answer: string
  readonly phase: BtwTurnPhase
  readonly error?: string
  readonly errorCode?: string
  readonly provider?: string
  readonly model?: string
  readonly truncated?: boolean
  readonly startedAt?: number
  readonly finishedAt?: number
  /** 本次 ask 实际携带的上下文轮次（最近 N 且在预算内）。 */
  readonly includedContextTurnIds: readonly string[]
  /** 超出 N/字符预算被裁掉的更早完成轮数（UI 显示 omitted count）。 */
  readonly omittedOlderCount: number
}

export interface BtwThreadSummary {
  readonly threadId: string
  readonly question: string
  readonly running: boolean
}

/** 宿主线程列表里的一轮（与 SideChatTurnView 结构兼容）。 */
export interface BtwHostThreadTurn {
  readonly question: string
  readonly answer?: string
  readonly provider?: string
  readonly model?: string
  readonly truncated: boolean
  readonly error?: string
  readonly errorCode?: string
  readonly time: number
  readonly running: boolean
}

/** 宿主线程列表项；refreshThreads 可带完整 turns 以合并运行中的轮。 */
export interface BtwHostThread extends BtwThreadSummary {
  readonly turns?: readonly BtwHostThreadTurn[]
}

/** 最近一次被拒绝的提交（本地忙/拥塞或宿主 side-chat/busy）。 */
export interface BtwRefusal {
  readonly reason: 'busy' | 'congested'
  readonly question: string
  readonly at: number
}

export interface BtwThreadSnapshot {
  readonly sessionId: string
  readonly threadId: string
  readonly hostThreadId?: string
  readonly threads: readonly BtwThreadSummary[]
  /** Local threads in this session (including ones the host does not list yet). */
  readonly localThreads: readonly BtwThreadSummary[]
  readonly composerFocusRequest: number
  readonly model?: { readonly provider: string; readonly model: string; readonly effort?: string }
  readonly createdAt: number
  readonly generation: number
  readonly turns: readonly BtwTurn[]
  readonly activeTurnId: string | null
  readonly draft: string
  /** 列表选中的轮（`s` 送聊天 / `c` 复制的对象）；null = 跟最后一条。
   *  与 draft 同理放在 store 里：面板与全屏场景共用同一份选中态。 */
  readonly selectedTurnId: string | null
  /** seen-through 标尺之后的完成/失败轮（cancelled 不计：用户自己中止，
   *  不是没看到的新答案）。跨线程汇总：未显示的线程全部计入，当前显示的
   *  线程在面板隐藏时也计入（面板可见时由 markSeen 清掉）。 */
  readonly unread: { readonly count: number; readonly error: boolean }
  /** 当前显示的线程里有本终端没发起的运行轮（宿主侧还在跑）——轮询提示。 */
  readonly needsRefresh: boolean
  /** 最近一次被拒绝的提交；下一次提交或编辑草稿时清掉。 */
  readonly refusal?: BtwRefusal
  readonly version: number
}

/** 最近 N 组问答：默认 4，可配范围 1–8（normalize 钳制）。 */
export const BTW_RECENT_TURNS_DEFAULT = 4
export const BTW_RECENT_TURNS_MIN = 1
export const BTW_RECENT_TURNS_MAX = 8
/** 线程上下文总字符预算（问题+裁剪后答案）。 */
export const BTW_CONTEXT_CHAR_BUDGET = 24_000
/** 单条答案进入上下文时的裁剪上限。 */
export const BTW_ANSWER_CHAR_BUDGET = 8_000
/** 跨线程并发上限：超过显示忙，不隐式取消。 */
export const BTW_MAX_CONCURRENT_ASKS = 2
/** 每个 session 保留的本地线程上限：超出时丢最旧的已完成线程，绝不丢运行中的。 */
export const BTW_MAX_LOCAL_THREADS = 8

/** submit 的 ask 门面 = channel.sideQuestion（一次无工具单答案旁路）。 */
export type BtwAskFacade = (
  question: string,
  options?: {
    readonly signal?: AbortSignal
    readonly onText?: (delta: string) => void
    readonly threadId?: string
    readonly newThreadId?: string
    readonly provider?: string
    readonly model?: string
    readonly effort?: string
  },
) => Promise<{
  readonly answer: string | null
  readonly error?: string
  readonly threadId?: string
  readonly provider?: string
  readonly model?: string
  readonly truncated?: boolean
  readonly errorCode?: string
  readonly asOfSeq?: number
  readonly asOf?: number
}>

export type BtwSubmitResult =
  | { readonly ok: true; readonly turnId: string }
  | { readonly ok: false; readonly reason: 'empty' | 'busy' | 'congested' }

/**
 * 有效选中轮：钉住的 id 还在就继续用它，否则跟最后一条（新轮到达自动跟尾、
 * 轮被清掉/换话题自动落回）。面板与全屏场景共用这一条解析，保证两个形态
 * 的选中语义逐字一致。
 */
export function effectiveSelectedTurnId(
  turns: readonly BtwTurn[],
  pinned: string | null,
): string | null {
  if (pinned !== null && turns.some(turn => turn.turnId === pinned)) return pinned
  return turns.length === 0 ? null : turns[turns.length - 1].turnId
}

/** 钳到 1–8；非有限值取默认 4。 */
export function normalizeRecentTurnsLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return BTW_RECENT_TURNS_DEFAULT
  return Math.min(BTW_RECENT_TURNS_MAX, Math.max(BTW_RECENT_TURNS_MIN, Math.round(value)))
}

/** 按字符预算从尾部裁（不撕裂代理对；与 sideQuestion.ts 的 clip 同语义）。 */
function clip(text: string, limit: number): string {
  if (text.length <= limit) return text
  const code = text.charCodeAt(limit - 1)
  const end = code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit
  return `${text.slice(0, end)}…`
}

export interface BtwContextSelection {
  /** 参与下一次 ask 的完成轮（旧→新）。 */
  readonly included: readonly BtwTurn[]
  readonly omittedOlderCount: number
}

/**
 * 选出下一次 ask 携带的上下文：先取最近 N 组**完成**轮，再按字符预算
 * （单答案 8k 裁剪后计入、总计 24k）从最旧开始整轮丢弃；被丢的轮数
 * （窗口外 + 超预算）汇成 omittedOlderCount。纯函数。
 */
export function selectContextTurns(
  turns: readonly BtwTurn[],
  limit: number = BTW_RECENT_TURNS_DEFAULT,
  budgets: { readonly total?: number; readonly perAnswer?: number } = {},
): BtwContextSelection {
  const window = normalizeRecentTurnsLimit(limit)
  const total = budgets.total ?? BTW_CONTEXT_CHAR_BUDGET
  // 单答预算内部派生（设置裁定：用户心智一个总量键就够）：默认 8k，
  // 但永远不超过总量的一半——一个收紧的总量不该被单答上限架空。
  const perAnswer = budgets.perAnswer ?? Math.min(BTW_ANSWER_CHAR_BUDGET, Math.floor(total / 2))
  const completed = turns.filter(turn => turn.phase === 'completed')
  if (completed.length === 0) return { included: [], omittedOlderCount: 0 }
  const recent = completed.slice(-window)
  const accepted: BtwTurn[] = []
  let used = 0
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const turn = recent[index]
    const clippedAnswer = clip(turn.answer, perAnswer)
    const size = turn.question.length + clippedAnswer.length
    if (accepted.length > 0 && used + size > total) break
    accepted.unshift({ ...turn, answer: clippedAnswer })
    used += size
  }
  return { included: accepted, omittedOlderCount: completed.length - accepted.length }
}

/** DSH 空答案的字面错误映射成本地化文案（Claude 侧已有 i18n 键）。 */
function presentableError(error: string): string {
  return error === 'No response received' ? t('btw-output-unavailable') : error
}

interface LocalThread {
  readonly threadId: string
  hostThreadId?: string
  createdAt: number
  turns: BtwTurn[]
  draft: string
  selectedTurnId: string | null
  seenThroughSeq: number
  refusal?: BtwRefusal
}

interface SessionRecord {
  readonly sessionId: string
  threads: Map<string, LocalThread>
  shownThreadId: string
  hostThreads: readonly BtwThreadSummary[]
  closedThreadIds: Set<string>
  composerFocusRequest: number
  model?: { readonly provider: string; readonly model: string; readonly effort?: string }
  generation: number
  version: number
  snapshot: BtwThreadSnapshot
}

function placeholderSnapshot(sessionId: string): BtwThreadSnapshot {
  return Object.freeze({
    sessionId,
    threadId: '',
    threads: Object.freeze([]),
    localThreads: Object.freeze([]),
    composerFocusRequest: 0,
    createdAt: 0,
    generation: 0,
    turns: Object.freeze([]),
    activeTurnId: null,
    draft: '',
    selectedTurnId: null,
    unread: Object.freeze({ count: 0, error: false }),
    needsRefresh: false,
    version: 0,
  })
}

class BtwThreadStore {
  private sessions = new Map<string, SessionRecord>()
  private controllers = new Map<string, AbortController>()
  private listeners = new Set<() => void>()
  private turnSeq = 0
  private threadSeq = 0

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** 当前 session 的线程快照（缺失 = 无线程；快照在两次更新间恒等）。 */
  get(sessionId: string): BtwThreadSnapshot | undefined {
    return this.sessions.get(sessionId)?.snapshot
  }

  /**
   * 在当前显示的线程里发起一轮追问：拼好该线程上下文作为 question 整段
   * 交给 ask（一次 sideQuery 调用），流式增量与落定都按线程 id 写回。
   * 同线程在途时 busy 拒绝；全局并发超上限 congested 拒绝（都不隐式取消）。
   */
  submit(
    sessionId: string,
    question: string,
    ask: BtwAskFacade,
    opts?: {
      readonly recentTurnsLimit?: number
      readonly contextBudget?: number
      readonly hostThreads?: boolean
      readonly provider?: string
      readonly model?: string
      readonly effort?: string
    },
  ): BtwSubmitResult {
    const trimmed = question.trim()
    if (trimmed === '') return { ok: false, reason: 'empty' }
    const session = this.recordOf(sessionId)
    const thread = this.shownThread(session)
    if (this.isThreadRunning(thread)) {
      thread.refusal = { reason: 'busy', question: trimmed, at: Date.now() }
      this.bump(session)
      return { ok: false, reason: 'busy' }
    }
    let runningElsewhere = 0
    for (const otherSession of this.sessions.values()) {
      for (const otherThread of otherSession.threads.values()) {
        if (otherThread === thread) continue
        if (this.isThreadRunning(otherThread)) runningElsewhere += 1
      }
    }
    if (runningElsewhere >= BTW_MAX_CONCURRENT_ASKS) {
      thread.refusal = { reason: 'congested', question: trimmed, at: Date.now() }
      this.bump(session)
      return { ok: false, reason: 'congested' }
    }

    const selection = selectContextTurns(thread.turns, opts?.recentTurnsLimit, {
      ...(opts?.contextBudget === undefined ? {} : { total: opts.contextBudget }),
    })
    const seq = ++this.turnSeq
    const turn: BtwTurn = {
      turnId: `btw-${seq}`,
      seq,
      question: trimmed,
      answer: '',
      phase: 'running',
      startedAt: Date.now(),
      includedContextTurnIds: selection.included.map(prior => prior.turnId),
      omittedOlderCount: selection.omittedOlderCount,
    }
    thread.turns.push(turn)
    // 新轮到达回到跟尾：选中态跟的是「最后一条」，上一轮的钉位不再有意义。
    thread.selectedTurnId = null
    thread.refusal = undefined
    const controller = new AbortController()
    this.controllers.set(turn.turnId, controller)
    this.bump(session)

    const threadId = thread.threadId
    const hostThreads = opts?.hostThreads === true
    const provider = opts?.provider ?? session.model?.provider
    const model = opts?.model ?? session.model?.model
    const effort = opts?.effort ?? session.model?.effort
    const prompt = hostThreads
      ? trimmed
      : sideThreadQuestion(
        trimmed,
        selection.included.map((prior): SideThreadPriorTurn => ({ question: prior.question, answer: prior.answer })),
        selection.omittedOlderCount,
      )
    const settle = (write: (existing: BtwTurn) => BtwTurn): void => {
      const currentSession = this.sessions.get(sessionId)
      if (currentSession === undefined) return
      const currentThread = currentSession.threads.get(threadId)
      if (currentThread === undefined) return
      const index = currentThread.turns.findIndex(candidate => candidate.turnId === turn.turnId)
      if (index < 0) return
      const existing = currentThread.turns[index]
      if (existing.phase !== 'running') return
      currentThread.turns[index] = write({ ...existing, finishedAt: Date.now() })
      this.pruneThreads(currentSession)
      this.bump(currentSession)
    }
    let retried = false
    const startAsk = (forceNewThread: boolean): void => {
      const useNewThread = forceNewThread || thread.hostThreadId === undefined
      ask(prompt, {
        signal: controller.signal,
        ...hostThreads
          ? {
            ...useNewThread ? { newThreadId: thread.threadId } : { threadId: thread.hostThreadId ?? thread.threadId },
            ...provider === undefined ? {} : { provider },
            ...model === undefined ? {} : { model },
            ...effort === undefined ? {} : { effort },
          }
          : {},
        onText: (delta) => {
          if (controller.signal.aborted) return
          const currentSession = this.sessions.get(sessionId)
          if (currentSession === undefined) return
          const currentThread = currentSession.threads.get(threadId)
          if (currentThread === undefined) return
          const index = currentThread.turns.findIndex(candidate => candidate.turnId === turn.turnId)
          if (index < 0) return
          const existing = currentThread.turns[index]
          if (existing.phase !== 'running') return
          currentThread.turns[index] = { ...existing, answer: existing.answer + delta }
          this.bump(currentSession)
        },
      }).then((result) => {
        const currentSession = this.sessions.get(sessionId)
        if (currentSession === undefined) {
          this.controllers.delete(turn.turnId)
          return
        }
        const currentThread = currentSession.threads.get(threadId)
        if (currentThread === undefined) {
          this.controllers.delete(turn.turnId)
          return
        }
        const index = currentThread.turns.findIndex(candidate => candidate.turnId === turn.turnId)
        const existing = index < 0 ? undefined : currentThread.turns[index]
        if (existing === undefined || existing.phase !== 'running') {
          this.controllers.delete(turn.turnId)
          return
        }
        if (result.errorCode === 'side-chat/thread-not-found' && !retried && !forceNewThread) {
          // The host never created the thread (e.g. a first ask stopped before
          // it registered): retry once with our own id as newThreadId.
          retried = true
          currentThread.hostThreadId = undefined
          startAsk(true)
          return
        }
        this.controllers.delete(turn.turnId)
        if (result.errorCode === 'side-chat/thread-not-found') currentThread.hostThreadId = undefined
        else if (result.threadId !== undefined) currentThread.hostThreadId = result.threadId
        if (result.errorCode === 'side-chat/busy') {
          // 宿主拒绝的提问没有落成轮：撤掉乐观轮，把原文还给草稿。
          currentThread.turns.splice(index, 1)
          if (currentThread.draft === '') currentThread.draft = trimmed
          currentThread.refusal = { reason: 'busy', question: trimmed, at: Date.now() }
          this.pruneThreads(currentSession)
          this.bump(currentSession)
          return
        }
        settle((existingTurn) => {
          const meta = {
            ...result.provider === undefined ? {} : { provider: result.provider },
            ...result.model === undefined ? {} : { model: result.model },
            ...result.truncated === undefined ? {} : { truncated: result.truncated },
            ...result.errorCode === undefined ? {} : { errorCode: result.errorCode },
          }
          if (controller.signal.aborted) return { ...existingTurn, ...meta, phase: 'cancelled' }
          if (result.answer !== null) return { ...existingTurn, ...meta, answer: result.answer, phase: 'completed' }
          if (result.errorCode === 'side-chat/stopped') return { ...existingTurn, ...meta, phase: 'cancelled' }
          if (result.error !== undefined) return { ...existingTurn, ...meta, error: presentableError(result.error), phase: 'failed' }
          return { ...existingTurn, ...meta, phase: 'cancelled' }
        })
      }, (error: unknown) => {
        this.controllers.delete(turn.turnId)
        settle(existingTurn => ({
          ...existingTurn,
          error: presentableError(error instanceof Error ? error.message : String(error)),
          phase: 'failed',
        }))
      })
    }
    startAsk(false)
    return { ok: true, turnId: turn.turnId }
  }

  /** 中止当前显示线程的在途追问（相位立即转 cancelled；迟到的流/结果被守卫丢弃）。 */
  abortActive(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return false
    const thread = this.shownThread(session)
    const active = thread.turns.find(turn => turn.phase === 'queued' || turn.phase === 'running')
    if (active === undefined) return false
    const index = thread.turns.indexOf(active)
    thread.turns[index] = { ...active, phase: 'cancelled', finishedAt: Date.now() }
    // The host registers a new thread with our caller-supplied id before any
    // await, so a stopped first ask still has a host thread to continue/stop.
    if (thread.hostThreadId === undefined) thread.hostThreadId = thread.threadId
    this.bump(session)
    this.controllers.get(active.turnId)?.abort()
    this.controllers.delete(active.turnId)
    return true
  }

  /**
   * 新话题：显示一个全新的空线程；旧线程继续跑、答案保留。当前显示的
   * 线程本来就是空的（没有轮、没有宿主线程）时复用它，不再复制一个。
   */
  newTopic(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return false
    const shown = this.shownThread(session)
    if (shown.turns.length === 0 && shown.hostThreadId === undefined) {
      shown.draft = ''
      shown.selectedTurnId = null
      shown.refusal = undefined
      shown.seenThroughSeq = this.turnSeq
      this.bump(session)
      return true
    }
    const created = this.createLocalThread(session)
    session.shownThreadId = created.threadId
    session.generation += 1
    this.pruneThreads(session)
    this.bump(session)
    return true
  }

  /** Ask the panel to focus its composer on the next visible frame. */
  requestComposerFocus(sessionId: string): void {
    const session = this.recordOf(sessionId)
    session.composerFocusRequest += 1
    this.bump(session)
  }

  /** Choose the model for new side-chat asks (does not touch the main chat). */
  setModel(sessionId: string, provider: string, model: string, effort?: string): void {
    const session = this.recordOf(sessionId)
    session.model = { provider, model, ...effort === undefined ? {} : { effort } }
    this.bump(session)
  }

  /**
   * Replace the host thread list shown by the switcher and merge any host
   * turns into local threads that already exist (so a turn running elsewhere
   * becomes finished after a refresh). Never overwrites a locally running turn.
   */
  refreshThreads(sessionId: string, threads: readonly BtwHostThread[]): void {
    const session = this.recordOf(sessionId)
    const visibleThreads = threads.filter(thread => !session.closedThreadIds.has(thread.threadId))
    session.hostThreads = visibleThreads.map(thread => ({
      threadId: thread.threadId,
      question: thread.question,
      running: thread.running,
    }))
    for (const hostThread of visibleThreads) {
      const local = this.findThread(session, hostThread.threadId)
      if (local === undefined) continue
      local.hostThreadId = hostThread.threadId
      if (hostThread.turns !== undefined) {
        this.mergeHostTurns(local, hostThread.turns, hostThread.threadId)
      } else if (!hostThread.running) {
        // Summary-only refresh: a host-sourced running turn is no longer running.
        for (let index = 0; index < local.turns.length; index += 1) {
          const turn = local.turns[index]
          if ((turn.phase === 'running' || turn.phase === 'queued') && !this.controllers.has(turn.turnId)) {
            local.turns[index] = { ...turn, phase: 'completed', finishedAt: Date.now() }
          }
        }
      }
    }
    this.pruneThreads(session)
    this.bump(session)
  }

  /** Switch to one host thread and show its turns (merged into the local thread by id). */
  switchThread(sessionId: string, thread: BtwHostThread & {
    readonly turns: readonly BtwHostThreadTurn[]
  }): void {
    const session = this.recordOf(sessionId)
    if (session.closedThreadIds.has(thread.threadId)) return
    let local = this.findThread(session, thread.threadId)
    if (local === undefined) {
      local = this.createLocalThread(session, thread.threadId)
    }
    local.hostThreadId = thread.threadId
    this.mergeHostTurns(local, thread.turns, thread.threadId)
    local.selectedTurnId = null
    session.shownThreadId = local.threadId
    session.generation += 1
    this.pruneThreads(session)
    this.bump(session)
  }

  /** Show an existing local thread without merging host turns (local-only cycle). */
  showThread(sessionId: string, threadId: string): boolean {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return false
    const local = this.findThread(session, threadId)
    if (local === undefined) return false
    local.selectedTurnId = null
    session.shownThreadId = local.threadId
    session.generation += 1
    this.bump(session)
    return true
  }

  /**
   * Close the shown thread only: abort its in-flight answer, close the host
   * thread (using our own id before the first answer), then show another
   * remaining thread or a fresh empty one.
   */
  closeThread(sessionId: string, close: (threadId: string) => void): boolean {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return false
    const shown = this.shownThread(session)
    const active = shown.turns.find(turn => turn.phase === 'queued' || turn.phase === 'running')
    if (active !== undefined) {
      const index = shown.turns.indexOf(active)
      shown.turns[index] = { ...active, phase: 'cancelled', finishedAt: Date.now() }
      this.controllers.get(active.turnId)?.abort()
    }
    for (const turn of shown.turns) this.controllers.delete(turn.turnId)
    if (shown.hostThreadId !== undefined || shown.turns.length > 0) {
      close(shown.hostThreadId ?? shown.threadId)
    }
    session.closedThreadIds.add(shown.threadId)
    if (shown.hostThreadId !== undefined) session.closedThreadIds.add(shown.hostThreadId)
    session.hostThreads = session.hostThreads.filter(thread =>
      thread.threadId !== shown.threadId && thread.threadId !== shown.hostThreadId)
    session.threads.delete(shown.threadId)
    const remaining = [...session.threads.values()]
    if (remaining.length === 0) {
      const created = this.createLocalThread(session)
      session.shownThreadId = created.threadId
    } else {
      const next = remaining.reduce((latest, candidate) => candidate.createdAt >= latest.createdAt ? candidate : latest)
      session.shownThreadId = next.threadId
    }
    session.generation += 1
    this.bump(session)
    return true
  }

  setDraft(sessionId: string, text: string): void {
    const session = this.recordOf(sessionId)
    const thread = this.shownThread(session)
    if (thread.draft === text && thread.refusal === undefined) return
    thread.draft = text
    thread.refusal = undefined
    this.bump(session)
  }

  /** 指定选中某一轮（点标题行；null = 回到跟最后一条）。 */
  select(sessionId: string, turnId: string | null): void {
    const session = this.recordOf(sessionId)
    const thread = this.shownThread(session)
    if (thread.selectedTurnId === turnId) return
    thread.selectedTurnId = turnId
    this.bump(session)
  }

  /** 当前选中轮（实时解析，不依赖渲染期快照）。 */
  selectedTurn(sessionId: string): BtwTurn | undefined {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return undefined
    const thread = this.shownThread(session)
    const id = effectiveSelectedTurnId(thread.turns, thread.selectedTurnId)
    return id === null ? undefined : thread.turns.find(turn => turn.turnId === id)
  }

  /**
   * ↑/↓ 移动选中：从当前有效选中出发、夹在两端（delta = ±1）。落点即钉住，
   * 所以移动之后不再跟尾；返回新选中轮（线程为空 = undefined）。
   */
  moveSelection(sessionId: string, delta: number): BtwTurn | undefined {
    const session = this.recordOf(sessionId)
    const thread = this.shownThread(session)
    if (thread.turns.length === 0) return undefined
    const current = effectiveSelectedTurnId(thread.turns, thread.selectedTurnId)
    const at = thread.turns.findIndex(turn => turn.turnId === current)
    const from = at === -1 ? thread.turns.length - 1 : at
    const next = Math.min(thread.turns.length - 1, Math.max(0, from + delta))
    const turnId = thread.turns[next].turnId
    if (thread.selectedTurnId !== turnId) {
      thread.selectedTurnId = turnId
      this.bump(session)
    }
    return thread.turns[next]
  }

  /** 看到最新线程：把当前显示线程的已落定轮全部记为已读。 */
  markSeen(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return
    const thread = this.shownThread(session)
    const newestSettled = thread.turns.reduce(
      (max, turn) => turn.phase === 'completed' || turn.phase === 'failed' ? Math.max(max, turn.seq) : max,
      thread.seenThroughSeq,
    )
    if (newestSettled === thread.seenThroughSeq) return
    thread.seenThroughSeq = newestSettled
    this.bump(session)
  }

  /** 测试/多夹具隔离用：清空全部线程状态。 */
  resetForTest(): void {
    for (const controller of this.controllers.values()) controller.abort()
    this.controllers.clear()
    this.sessions.clear()
    this.emit()
  }

  private recordOf(sessionId: string): SessionRecord {
    let session = this.sessions.get(sessionId)
    if (session === undefined) {
      session = {
        sessionId,
        threads: new Map(),
        shownThreadId: '',
        hostThreads: [],
        closedThreadIds: new Set(),
        composerFocusRequest: 0,
        generation: 0,
        version: 0,
        snapshot: placeholderSnapshot(sessionId),
      }
      const created = this.createLocalThread(session)
      session.shownThreadId = created.threadId
      session.snapshot = this.buildSnapshot(session)
      this.sessions.set(sessionId, session)
    }
    return session
  }

  private createLocalThread(session: SessionRecord, threadId?: string): LocalThread {
    const id = threadId ?? `btw-thread-${++this.threadSeq}-${Date.now().toString(36)}`
    const thread: LocalThread = {
      threadId: id,
      createdAt: Date.now(),
      turns: [],
      draft: '',
      selectedTurnId: null,
      seenThroughSeq: this.turnSeq,
    }
    session.threads.set(id, thread)
    return thread
  }

  private shownThread(session: SessionRecord): LocalThread {
    const shown = session.threads.get(session.shownThreadId)
    if (shown !== undefined) return shown
    const created = this.createLocalThread(session)
    session.shownThreadId = created.threadId
    return created
  }

  private findThread(session: SessionRecord, threadId: string): LocalThread | undefined {
    for (const thread of session.threads.values()) {
      if (thread.threadId === threadId || thread.hostThreadId === threadId) return thread
    }
    return undefined
  }

  private isThreadRunning(thread: LocalThread): boolean {
    return thread.turns.some(turn => turn.phase === 'queued' || turn.phase === 'running')
  }

  private pruneThreads(session: SessionRecord): void {
    while (session.threads.size > BTW_MAX_LOCAL_THREADS) {
      const finished = [...session.threads.values()]
        .filter(thread => !this.isThreadRunning(thread))
        // A freshly created empty shown thread is the new topic, not a prune victim.
        .filter(thread => !(thread.threadId === session.shownThreadId && thread.turns.length === 0))
      if (finished.length === 0) break
      const withoutDraft = finished.filter(thread => thread.draft === '')
      const pool = (withoutDraft.length > 0 ? withoutDraft : finished)
        .sort((left, right) => left.createdAt - right.createdAt)
      const victim = pool.find(thread => thread.threadId !== session.shownThreadId) ?? pool[0]
      if (victim.threadId === session.shownThreadId) {
        const replacement = [...session.threads.values()].find(thread => thread.threadId !== victim.threadId)
        if (replacement === undefined) break
        session.shownThreadId = replacement.threadId
      }
      for (const turn of victim.turns) this.controllers.delete(turn.turnId)
      session.threads.delete(victim.threadId)
    }
  }

  private shouldKeepLocalTurn(existing: BtwTurn, host: BtwHostThreadTurn): boolean {
    if (existing.phase === 'running' || existing.phase === 'queued') {
      return this.controllers.has(existing.turnId)
    }
    if (existing.phase === 'cancelled') return true
    if (existing.phase === 'completed' && host.running) return true
    return false
  }

  private applyHostTurn(existing: BtwTurn, host: BtwHostThreadTurn): BtwTurn {
    const phase: BtwTurnPhase = host.running
      ? 'running'
      : host.errorCode === 'side-chat/stopped'
        ? 'cancelled'
        : host.error !== undefined
          ? 'failed'
          : 'completed'
    const answer = host.answer ?? existing.answer
    const provider = host.provider ?? existing.provider
    const model = host.model ?? existing.model
    const error = host.error ?? (phase === 'failed' ? existing.error : undefined)
    const errorCode = host.errorCode ?? (phase === 'failed' ? existing.errorCode : undefined)
    return {
      turnId: existing.turnId,
      seq: existing.seq,
      question: host.question,
      answer,
      phase,
      ...error === undefined ? {} : { error },
      ...errorCode === undefined ? {} : { errorCode },
      ...provider === undefined ? {} : { provider },
      ...model === undefined ? {} : { model },
      truncated: host.truncated,
      ...existing.startedAt === undefined ? { startedAt: host.time } : { startedAt: existing.startedAt },
      ...host.running ? {} : { finishedAt: existing.finishedAt ?? host.time },
      includedContextTurnIds: existing.includedContextTurnIds,
      omittedOlderCount: existing.omittedOlderCount,
    }
  }

  private createTurnFromHost(
    local: LocalThread,
    host: BtwHostThreadTurn,
    hostThreadId: string,
    index: number,
  ): BtwTurn {
    const seq = ++this.turnSeq
    const baseId = `${hostThreadId}-${String(index)}`
    let turnId = baseId
    let suffix = 0
    while (local.turns.some(turn => turn.turnId === turnId)) {
      suffix += 1
      turnId = `${baseId}-${String(suffix)}`
    }
    const phase: BtwTurnPhase = host.running
      ? 'running'
      : host.errorCode === 'side-chat/stopped'
        ? 'cancelled'
        : host.error !== undefined
          ? 'failed'
          : 'completed'
    return {
      turnId,
      seq,
      question: host.question,
      answer: host.answer ?? '',
      phase,
      ...host.error === undefined ? {} : { error: host.error },
      ...host.errorCode === undefined ? {} : { errorCode: host.errorCode },
      ...host.provider === undefined ? {} : { provider: host.provider },
      ...host.model === undefined ? {} : { model: host.model },
      truncated: host.truncated,
      startedAt: host.time,
      ...host.running ? {} : { finishedAt: host.time },
      includedContextTurnIds: [],
      omittedOlderCount: 0,
    }
  }

  private mergeHostTurns(
    local: LocalThread,
    hostTurns: readonly BtwHostThreadTurn[],
    hostThreadId: string,
  ): void {
    const localTurns = local.turns
    const hostToLocal: number[] = new Array<number>(hostTurns.length).fill(-1)
    const usedLocal = new Set<number>()
    // Pass 1: same index + same question.
    for (let index = 0; index < hostTurns.length; index += 1) {
      const host = hostTurns[index]
      const candidate = localTurns.at(index)
      if (candidate !== undefined && !usedLocal.has(index) && candidate.question === host.question) {
        hostToLocal[index] = index
        usedLocal.add(index)
      }
    }
    // Pass 2: same question, preferring a matching running state.
    for (let index = 0; index < hostTurns.length; index += 1) {
      if (hostToLocal[index] !== -1) continue
      const host = hostTurns[index]
      let fallback = -1
      for (let localIndex = 0; localIndex < localTurns.length; localIndex += 1) {
        if (usedLocal.has(localIndex)) continue
        const candidate = localTurns[localIndex]
        if (candidate.question !== host.question) continue
        const localRunning = candidate.phase === 'running' || candidate.phase === 'queued'
        if (localRunning === host.running) {
          hostToLocal[index] = localIndex
          usedLocal.add(localIndex)
          fallback = -2
          break
        }
        if (fallback === -1) fallback = localIndex
      }
      if (fallback >= 0) {
        hostToLocal[index] = fallback
        usedLocal.add(fallback)
      }
    }
    const merged: BtwTurn[] = []
    let localCursor = 0
    for (let index = 0; index < hostTurns.length; index += 1) {
      const host = hostTurns[index]
      const match = hostToLocal[index]
      if (match >= 0) {
        while (localCursor < match) {
          if (!usedLocal.has(localCursor)) merged.push(localTurns[localCursor])
          localCursor += 1
        }
        const existing = localTurns[match]
        merged.push(this.shouldKeepLocalTurn(existing, host) ? existing : this.applyHostTurn(existing, host))
        localCursor = match + 1
      } else {
        // Keep older local-only turns (e.g. ones the host already trimmed)
        // ahead of a newer host turn; a locally running optimistic turn has a
        // newer timestamp and stays after it.
        while (localCursor < localTurns.length) {
          if (usedLocal.has(localCursor)) break
          const candidate = localTurns[localCursor]
          if ((candidate.startedAt ?? 0) > host.time) break
          merged.push(candidate)
          localCursor += 1
        }
        merged.push(this.createTurnFromHost(local, host, hostThreadId, index))
      }
    }
    while (localCursor < localTurns.length) {
      if (!usedLocal.has(localCursor)) merged.push(localTurns[localCursor])
      localCursor += 1
    }
    local.turns = merged
  }

  private buildSnapshot(session: SessionRecord): BtwThreadSnapshot {
    const shown = this.shownThread(session)
    const active = shown.turns.find(turn => turn.phase === 'queued' || turn.phase === 'running') ?? null
    let unreadCount = 0
    let unreadError = false
    for (const thread of session.threads.values()) {
      for (const turn of thread.turns) {
        if (turn.seq <= thread.seenThroughSeq) continue
        if (turn.phase === 'completed') unreadCount += 1
        else if (turn.phase === 'failed') { unreadCount += 1; unreadError = true }
      }
    }
    const needsRefresh = shown.turns.some(
      turn => (turn.phase === 'running' || turn.phase === 'queued') && !this.controllers.has(turn.turnId),
    )
    return Object.freeze({
      sessionId: session.sessionId,
      threadId: shown.threadId,
      ...shown.hostThreadId === undefined ? {} : { hostThreadId: shown.hostThreadId },
      threads: Object.freeze([...session.hostThreads]),
      localThreads: Object.freeze([...session.threads.values()].map(thread => ({
        threadId: thread.hostThreadId ?? thread.threadId,
        question: thread.turns[0]?.question ?? '',
        running: this.isThreadRunning(thread),
      }))),
      composerFocusRequest: session.composerFocusRequest,
      ...session.model === undefined ? {} : { model: session.model },
      createdAt: shown.createdAt,
      generation: session.generation,
      turns: Object.freeze([...shown.turns]),
      activeTurnId: active === null ? null : active.turnId,
      draft: shown.draft,
      selectedTurnId: effectiveSelectedTurnId(shown.turns, shown.selectedTurnId),
      unread: Object.freeze({ count: unreadCount, error: unreadError }),
      needsRefresh,
      ...shown.refusal === undefined ? {} : { refusal: shown.refusal },
      version: session.version,
    })
  }

  private bump(session: SessionRecord): void {
    session.version += 1
    session.snapshot = this.buildSnapshot(session)
    this.emit()
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

/** 进程级单例（与 jobsFocusStore 同款挂法）。 */
export const btwThreads = new BtwThreadStore()
