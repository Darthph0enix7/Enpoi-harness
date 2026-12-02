/**
 * The Enpoi terminal client: a keyboard-first, main-screen operator surface that
 * attaches to an already-running Enpoi Web Host.
 *
 * Rendering uses the terminal's real main buffer. Committed transcript content
 * is written once and becomes ordinary terminal scrollback; only a bounded live
 * region (status, streaming preview, composer, or one modal) is redrawn with a
 * saved-cursor anchor. The app never opens a session file, never writes a
 * session store, and never answers a Host ask on its own.
 * @module @deepseek-ai/dsh-client-tui
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/remote-events'
import type {} from '@deepseek-ai/dsh-api-settings-controller/types'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import type {} from '@deepseek-ai/dsh-typert-registry'
import type {
  ModelCatalog, ModelReasoningEffort, SessionAssistantStreamFrame, SessionFollowFrame,
  SessionHistoryRecord, SessionLatch, SessionPendingInput, SessionQueuedItem, SessionSearchItem,
  SessionSummary, SessionWireEvent, SessionWireHeader,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionEventView } from './events.ts'
import type { QueueAction, SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions'
import type { TypertClientEventListener, TypertClientRemote, TypertRemoteEvent } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionFollowRequest, SessionPromptRequest, SessionSelectModelRequest } from '@deepseek-ai/dsh-api-session-controller/types'
import { createStyles, padEnd, sanitizeTerminalText as clean, stripAnsi, truncate, visibleWidth, wrap } from './ansi.ts'
import {
  asNumber, asRecord, asString, contentBlocks, formatTime, messageOf, parseSessionEvent,
  reasoningOf, shortArgs, textOf,
} from './events.ts'
import {
  buildModelRows, findModel, labelForSelection, parseModelGroups,
  type ModelGroupRow, type ModelLink, type ModelRow, type Selection,
} from './models.ts'
import { createScope, scopeOf } from './scope.ts'
import type { ResolvedAttach } from './attach.ts'

const HINTS = '? help · ^L sessions · ^F search · ^N new · ^Y model · ^U queue · ^T pager · ^Q queue/steer · ^D quit'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteEventSelection extends Record<
    | 'api-session/added'
    | 'api-session/removed'
    | 'api-session/status'
    | 'api-session/activity'
    | 'api-session/error'
    | 'settings/document-updated'
    | 'approval/request'
    | 'user-questions/request',
    true
  > {}
}

interface Choice { key: string; label: string; value: string }

type TuiContext = Context & {
  readonly connection: ConnectionHandle
  readonly typert: TypertRegistry
}

interface ModalState { kind: 'sessions' | 'search' | 'model' | 'effort' | 'queue' | 'transcript' | 'ask' | 'help' | 'stop' }
type ApprovalAsk = Parameters<TypertClientEventListener<'approval/request'>>[0]
type QuestionAsk = Parameters<TypertClientEventListener<'user-questions/request'>>[0]
type AskRequest = ApprovalAsk | QuestionAsk

interface AskEntry {
  kind: 'approval' | 'question'
  sessionId: SessionId | undefined
  request: AskRequest
  next: () => unknown
  resolve: (value: unknown) => void
  settled: boolean
  removeAbort?: () => void
}
interface AskDisposition {
  delegate?: boolean
  aborted?: boolean
  value?: unknown
  answer?: { answers: Array<{ id: string; selected: string[] }> }
}
export class TuiApp {
  private readonly ctx: TuiContext
  private readonly attach: ResolvedAttach
  private readonly remote: TypertClientRemote
  private readonly s: ReturnType<typeof createStyles>
  private sessions: SessionSummary[] = []
  private sessionsLoading = false
  private nextCursor: string | undefined
  private selectedId: SessionId | undefined
  private title: string | undefined
  private header: SessionWireHeader | undefined
  private records: SessionWireEvent[] = []
  private lastSeq: number | undefined
  private hasOlder = false
  private firstSeq: number | undefined
  private followHandle: { dispose(): void | Promise<void> } | undefined
  private followEpoch = 0
  private streaming = ''
  private streamingReasoning = ''
  private readonly toolNames = new Map<string, string>()
  private connectionState = 'connecting'
  private connectionDetail: string | undefined
  private modelCatalog: ModelCatalog | undefined
  private modelGroups: ModelGroupRow[] = []
  private modelGroupsRev: number | undefined
  private selection: Selection | undefined
  private effortOptions: readonly ModelReasoningEffort[] | undefined
  private effortIndex = 0
  private effortBase: Selection | undefined
  private queue: readonly SessionQueuedItem[] = []
  private pendingInput: readonly SessionPendingInput[] = []
  private latch: SessionLatch | undefined
  private input = ''
  private cursor = 0
  private queueMode = true
  private modal: ModalState | undefined
  private asks: AskEntry[] = []
  private activeAsk: AskEntry | undefined
  private searchResults: SessionSearchItem[] = []
  private searchQuery = ''
  private searchError: string | undefined
  private sessionIndex = 0
  private modelRows: ModelRow[] = []
  private modelIndex = 0
  private queueIndex = 0
  private askIndex = 0
  private askSelection: string[][] = []
  private askCustom = ''
  private pagerIndex = 0
  private pagerLoading = false
  private statusNote: { text: string; tone: string } | undefined
  private statusNoteTimer: NodeJS.Timeout | undefined
  private liveSaved = false
  private rendering = false
  private renderQueued = false
  private stopped = false
  private pendingInputBuffer = ''
  private escapeTimer: NodeJS.Timeout | undefined
  private pollTimer: NodeJS.Timeout | undefined
  private pollPending = false
  private disposers: Array<() => void | Promise<void>> = []
  private scopes = new Map<SessionId, ReturnType<typeof createScope>>()
  private stdout: NodeJS.WriteStream
  private stdin: NodeJS.ReadStream
  private onData: ((chunk: string | Buffer) => void) | undefined
  private onResize: (() => void) | undefined
  private onExit: (() => void) | undefined
  private terminalClean = false
  private showReasoning = false

  constructor(ctx: Context, attach: ResolvedAttach) {
    // The profile injects these services before constructing the app; the
    // intersection is the static injection contract, not a data cast.
    this.ctx = ctx as TuiContext
    this.attach = attach
    this.remote = ctx.remote
    const color = attach.color !== false && process.stdout.isTTY && process.env.NO_COLOR === undefined
    this.s = createStyles(color)

    this.sessions = []
    this.sessionsLoading = false
    this.nextCursor = undefined
    this.selectedId = undefined
    this.title = undefined
    this.header = undefined
    this.records = []
    this.lastSeq = undefined
    this.hasOlder = false
    this.firstSeq = undefined
    this.followHandle = undefined
    this.followEpoch = 0

    this.streaming = ''
    this.streamingReasoning = ''
    this.toolNames.clear()

    this.connectionState = 'connecting'
    this.connectionDetail = undefined

    this.modelCatalog = undefined
    this.modelGroups = []
    this.modelGroupsRev = undefined
    this.selection = undefined
    this.effortOptions = undefined
    this.effortIndex = 0
    this.effortBase = undefined

    this.queue = []
    this.pendingInput = []
    this.latch = undefined

    this.input = ''
    this.cursor = 0
    this.queueMode = true

    this.modal = undefined
    this.asks = []
    this.activeAsk = undefined
    this.searchResults = []
    this.searchQuery = ''
    this.searchError = undefined
    this.sessionIndex = 0
    this.modelRows = []
    this.modelIndex = 0
    this.queueIndex = 0
    this.askIndex = 0
    this.askSelection = []
    this.askCustom = ''
    this.pagerIndex = 0
    this.pagerLoading = false
    this.statusNote = undefined
    this.statusNoteTimer = undefined

    this.liveSaved = false
    this.rendering = false
    this.renderQueued = false
    this.stopped = false
    this.pendingInputBuffer = ''
    this.escapeTimer = undefined
    this.pollTimer = undefined
    this.disposers = []
    this.stdout = process.stdout
    this.stdin = process.stdin
  }

  // ---------------------------------------------------------------- lifecycle

  start(): void {
    this.installAgentScopes()
    this.installEvents()
    this.installTerminal()

    this.writeBanner()
    this.setConnectionFromHandle()
    this.disposers.push(this.ctx.connection.state.subscribe(() =>{  this.onConnectionState() }))
    this.disposers.push(this.ctx.connection.generation.subscribe(() =>{  this.onGeneration() }))

    this.bootstrap()
    this.scheduleRender()
  }

  writeBanner() {
    process.stdout.write(`${this.s.bold(this.s.brightMagenta('Enpoi TUI'))} ${this.s.gray('attached terminal client')}\n`)
    process.stdout.write(`${this.s.gray(`host ${clean(this.attach.hostLabel)} (${clean(this.attach.source)}) · remote transport · no local session store`)}\n\n`)
  }

  installAgentScopes() {
    this.scopes = new Map()
    this.ctx.typert.contexts.registerClient('agent', {
      identity: (candidate: Context) => scopeOf(candidate),
      resolve: (sessionId: SessionId) => {
        let handle = this.scopes.get(sessionId)
        if (handle === undefined) {
          handle = createScope(this.ctx, sessionId)
          this.scopes.set(sessionId, handle)
        }
        return handle.ctx
      },
    })
  }

  installEvents() {
    const enqueueAsk = this.enqueueAsk.bind(this)
    const on = <E extends TypertRemoteEvent>(event: E, listener: TypertClientEventListener<E>): void => {
      try { this.disposers.push(this.remote.$on(event, listener)) } catch { /* assembly without the event */ }
    }
    on('api-session/added', (summary) => { this.upsertSession(summary) })
    on('api-session/removed', (id) => { this.removeSession(id) })
    on('api-session/status', (id, running) => { this.updateSession(id, { running }) })
    on('api-session/activity', (id, time) => { this.updateSession(id, { updatedAt: time }) })
    on('api-session/error', (id, message) => {
      if (id === this.selectedId) this.note(`session error: ${message}`, 'error')
    })
    on('settings/document-updated', () => { this.modelGroupsRev = undefined })
    on('approval/request', function (this: Context, request, next) {
      // `this` is the scoped Agent Context the Gateway resolved for the ask;
      // scopeOf reads the durable session id this client minted for it.
      return enqueueAsk('approval', scopeOf(this), request, next)
    })
    on('user-questions/request', function (this: Context, request, next) {
      return enqueueAsk('question', scopeOf(this), request, next)
    })
  }

  installTerminal() {
    this.stdout = process.stdout
    this.stdin = process.stdin
    if (!this.stdin.isTTY || ! this.stdout.isTTY) {
      throw new Error('dsh tui: requires an interactive terminal (stdin and stdout must be TTYs)')
    }
    this.stdout.write('\x1b[?25l\x1b[?2004h')
    this.stdin.setRawMode(true)
    this.stdin.setEncoding('utf8')
    this.stdin.resume()
    this.onData = (chunk) =>{  this.handleData(chunk) }
    this.stdin.on('data', this.onData)
    this.onResize = () =>{  this.scheduleRender() }
    this.stdout.on('resize', this.onResize)
    this.onExit = () =>{  this.cleanupTerminal() }
    process.on('exit', this.onExit)
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.on(signal, () =>{  this.quit(0) })
    }
  }

  cleanupTerminal() {
    if (this.terminalClean) return
    this.terminalClean = true
    try {
      if (this.liveSaved) this.stdout.write('\x1b8\x1b[0J')
      this.stdout.write('\x1b[?2004l\x1b[0m\x1b[?25h')
      if (this.stdin.isTTY) this.stdin.setRawMode(false)
      this.stdin.pause()
    } catch { /* terminal already gone */ }
  }

  quit(code = 0) {
    if (this.stopped) return
    this.stopped = true
    try { void this.followHandle?.dispose() } catch { /* already closed */ }
    for (const dispose of this.disposers.splice(0)) { try { void dispose() } catch { /* ignore */ } }
    if (this.pollTimer !== undefined) clearInterval(this.pollTimer)
    if (this.escapeTimer !== undefined) clearTimeout(this.escapeTimer)
    this.cleanupTerminal()
    process.exit(code)
  }

  dispose(): void {
    this.stopped = true
    try { void this.followHandle?.dispose() } catch { /* ignore */ }
    for (const dispose of this.disposers.splice(0)) { try { void dispose() } catch { /* ignore */ } }
    if (this.pollTimer !== undefined) clearInterval(this.pollTimer)
    this.cleanupTerminal()
  }

  // ------------------------------------------------------------------ connect

  setConnectionFromHandle() {
    const connection = this.ctx.connection
    this.connectionState = connection.state.getSnapshot() ?? 'connecting'
    this.connectionDetail = connection.state.getDiagnosis?.()
  }

  onConnectionState() {
    const state = this.ctx.connection.state.getSnapshot()
    this.connectionState = state ?? 'disconnected'
    this.connectionDetail = this.ctx.connection.state.getDiagnosis?.()
    if (state === 'connected') this.note('connected', 'ok')
    else if (state === 'connecting') this.note('connecting…')
    else if (state === 'disconnected') this.note(`disconnected${this.connectionDetail ? `: ${this.connectionDetail}` : ''}`, 'error')
    this.scheduleRender()
  }

  onGeneration() {
    const generation = this.ctx.connection.generation.getSnapshot()
    if (generation === undefined) return
    this.connectionState = 'connected'
    void this.refreshSessions(true)
    if (this.selectedId !== undefined) this.openFollow()
    this.scheduleRender()
  }

  bootstrap() {
    if (this.attach.session !== undefined) {
      // The session id is enough to open the follow stream; the list is not a
      // prerequisite and must not delay the first paint.
      this.selectSession(this.attach.session as SessionId)
      return
    }
    // Show the roster immediately in its loading state, then fill it when the
    // Host answers. Keystrokes stay live; the list is not a boot barrier.
    this.sessionsLoading = true
    this.modal = { kind: 'sessions' }
    this.scheduleRender()
    void this.loadInitialSessions()
  }

  async loadInitialSessions() {
    await this.refreshSessions(true)
    this.sessionsLoading = false
    if (this.sessions.length === 0) {
      this.note('no sessions yet — press Ctrl+N to start one')
    } else if (this.sessions.length === 1) {
      const only = this.sessions[0]
      if (only !== undefined && !only.running && only.blank) {
        this.selectSession(only.sessionId)
        return
      }
    }
    this.modal = this.modal?.kind === 'ask' ? this.modal : { kind: 'sessions' }
    this.scheduleRender()
  }

  async refreshSessions(initial = false) {
    try {
      const result = await this.remote.session.list({ limit: 50 })
      if (!result.ok) { this.note(`session list failed: ${result.error.message}`, 'error'); return }
      this.sessions = mergeRows(this.sessions, result.value.items)
      this.nextCursor = result.value.nextCursor
      if (initial && this.selectedId === undefined && this.sessions.length > 0) {
        this.sessionIndex = 0
      }
      this.scheduleRender()
    } catch (error) {
      this.note(`session list failed: ${messageOf(error)}`, 'error')
    }
  }

  async loadMoreSessions() {
    if (this.nextCursor === undefined) return
    try {
      const result = await this.remote.session.list({ cursor: this.nextCursor, limit: 50 })
      if (!result.ok) return
      this.sessions = mergeRows(this.sessions, result.value.items)
      this.nextCursor = result.value.nextCursor
      this.scheduleRender()
    } catch { /* list stays usable */ }
  }

  upsertSession(summary: SessionSummary): void {
    const index = this.sessions.findIndex(row => row.sessionId === summary.sessionId)
    if (index === -1) this.sessions = [summary, ...this.sessions]
    else this.sessions = this.sessions.map((row, at) => at === index ? { ...row, ...summary } : row)
    if (summary.sessionId === this.selectedId) {
      this.title = this.sessionTitleOf(summary.sessionId) ?? this.title
      void this.refreshState()
    }
    this.scheduleRender()
  }

  removeSession(id: SessionId): void {
    this.sessions = this.sessions.filter(row => row.sessionId !== id)
    if (id === this.selectedId) {
      this.closeFollow()
      this.selectedId = undefined
      this.modal = { kind: 'sessions' }
    }
    this.scheduleRender()
  }

  updateSession(id: SessionId, patch: Partial<SessionSummary>): void {
    const index = this.sessions.findIndex(row => row.sessionId === id)
    if (index === -1) return
    this.sessions = this.sessions.map((row, at) => at === index ? { ...row, ...patch } : row)
    this.scheduleRender()
  }

  // ----------------------------------------------------------------- sessions

  async createSession(): Promise<SessionId | undefined> {
    try {
      const result = await this.remote.session.create({})
      if (!result.ok) { this.note(`create failed: ${result.error.message}`, 'error'); return undefined }
      const id = result.value.sessionId
      await this.refreshSessions()
      this.selectSession(id)
      this.note('new session')
      return id
    } catch (error) {
      this.note(`create failed: ${messageOf(error)}`, 'error')
      return undefined
    }
  }

  selectSession(id: SessionId | undefined): void {
    if (id === undefined) return
    this.closeFollow()
    this.selectedId = id
    this.records = []
    this.lastSeq = undefined
    this.firstSeq = undefined
    this.hasOlder = false
    this.streaming = ''
    this.streamingReasoning = ''
    this.toolNames.clear()
    this.title = undefined
    this.modal = undefined
    this.pagerIndex = 0
    this.input = ''
    this.cursor = 0
    this.note(`opened ${id.slice(0, 10)}…`)
    this.openFollow()
    void this.refreshState()
    void this.refreshModelState()
    this.ensurePoll()
    this.scheduleRender()
  }

  closeFollow() {
    this.followEpoch += 1
    try { void this.followHandle?.dispose() } catch { /* already closed */ }
    this.followHandle = undefined
  }

  openFollow() {
    const sessionId = this.selectedId
    if (sessionId === undefined) return
    this.closeFollow()
    const epoch = this.followEpoch
    const base: SessionFollowRequest = {
      address: { kind: 'session', sessionId },
      maxMessages: Math.max(8, this.attach.history ?? 60),
      assistantStream: true,
    }
    const request = (this.lastSeq === undefined ? base : { ...base, afterSeq: this.lastSeq }) as SessionFollowRequest
    let handle
    try {
      handle = this.remote.session.follow(request)
    } catch (error) {
      this.note(`follow failed: ${messageOf(error)}`, 'error')
      return
    }
    this.followHandle = handle
    void (async () => {
      try {
        for await (const frame of handle) {
          if (epoch !== this.followEpoch || this.stopped) break
          this.handleFollowFrame(frame)
        }
      } catch (error) {
        if (epoch !== this.followEpoch || this.stopped) return
        this.followHandle = undefined
        this.note(`stream interrupted: ${messageOf(error)}; waiting for reconnect`, 'error')
        setTimeout(() => {
          if (epoch === this.followEpoch && !this.stopped && this.connectionState === 'connected' && this.followHandle === undefined) this.openFollow()
        }, 1500)
      }
    })()
  }

  handleFollowFrame(frame: SessionFollowFrame): void {
    if (frame.type === 'snapshot') {
      this.header = frame.header
      this.title = asString(frame.projections.values.title) ?? this.title
      this.hasOlder =  frame.hasMore
      const records = frame.records
      // A Host restart, or an afterSeq the Host cannot resume from, answers a
      // full replacement snapshot with no resumedFromSeq. Treat that as a
      // rebase instead of filtering the new window against a stale cursor.
      const resuming = this.lastSeq !== undefined && frame.resumedFromSeq !== undefined
      if (!resuming) {
        this.records = records.map(entry => entry.event)
        if (this.lastSeq !== undefined) {
          this.printPermanent(this.s.gray('── transcript rebased after reconnect ──'))
        }
        this.printHeader()
        this.printRecords(records)
        this.lastSeq = frame.cursor
        const firstRecord = records[0]
        this.firstSeq = firstRecord === undefined ? undefined : firstRecord.event.seq
      } else {
        // Resume: records are the inclusive (resumedFromSeq, cursor] range.
        const fresh = records.filter(entry => entry.event.seq > (this.lastSeq ?? -1))
        this.records.push(...fresh.map(entry => entry.event))
        this.printRecords(fresh)
        this.lastSeq = Math.max(this.lastSeq ?? 0, frame.cursor)
        if (fresh.length === 0) this.note('reconnected; transcript already current', 'ok')
      }
      this.scheduleRender()
      return
    }
    if (frame.type === 'assistant-stream') {
      this.handleStream(frame.frame)
      return
    }
    const event = frame.event
    if (this.lastSeq !== undefined && event.seq <= this.lastSeq) return
    this.records.push(event)
    this.lastSeq = event.seq
    if (this.firstSeq === undefined) this.firstSeq = event.seq
    this.printEvent(event)
    if (event.type === 'assistant/message' || event.type === 'assistant/attempt' || event.type === 'turn/end' || event.type === 'error' || event.type === 'turn/error') {
      this.streaming = ''
      this.streamingReasoning = ''
    }
    const title = asString(asRecord(event.data)?.title)
    if (event.type === 'session/title' && title !== undefined) this.title = title
    this.scheduleRender()
    this.schedulePoll()
  }

  handleStream(frame: SessionAssistantStreamFrame): void {
    if (frame.type === 'start') {
      this.streaming = ''
      this.streamingReasoning = ''
      this.scheduleRender()
      return
    }
    if (frame.type === 'chunk') {
      const chunk = asRecord(frame.chunk)
      const type = asString(chunk?.type)
      const text = asString(chunk?.text)
      if (type === 'text-delta' && text !== undefined) {
        this.streaming += text
        this.scheduleRender()
      } else if (type === 'reasoning-delta' && text !== undefined) {
        this.streamingReasoning += text
        this.scheduleRender()
      }
      return
    }
    this.scheduleRender()
  }

  // ------------------------------------------------------------------- state

  ensurePoll() {
    if (this.pollTimer !== undefined) return
    this.pollTimer = setInterval(() => { void this.refreshState() }, 2500)
  }

  schedulePoll() {
    if (this.pollPending) return
    this.pollPending = true
    setTimeout(() => { this.pollPending = false; void this.refreshState() }, 250)
  }

  async refreshState() {
    const sessionId = this.selectedId
    if (sessionId === undefined) return
    try {
      const state = await this.remote.session.state({ sessionId })
      if (state.ok && sessionId === this.selectedId) {
        this.queue = state.value.queue ?? []
        this.pendingInput = state.value.pendingInput
        this.scheduleRender()
      }
      const latch = await this.remote.session.executionState({ sessionId })
      if (latch.ok && sessionId === this.selectedId) {
        this.latch = latch.value.latch
        this.selection = latch.value.model ?? this.selection
        this.scheduleRender()
      }
    } catch { /* transient; next poll retries */ }
  }

  async refreshModelState() {
    const sessionId = this.selectedId
    if (sessionId === undefined) return
    try {
      const catalog = await this.remote.session.modelCatalog()
      if (catalog.ok) this.modelCatalog = catalog.value
      const groups = await this.remote.settings.describeArtifact('modelChains.resolved', this.modelGroupsRev)
      if (groups.ok) {
        const artifact = groups.value
        if (artifact !== undefined) {
          const revision = artifact.revision
          if (revision !== this.modelGroupsRev) {
            this.modelGroupsRev = revision
            this.modelGroups = parseModelGroups(artifact.value)
          }
        }
      }
      this.scheduleRender()
    } catch { /* settings artifact may be absent on a bare Host */ }
  }

  // ------------------------------------------------------------------ prompt

  async submitPrompt() {
    const text = this.input.trim()
    if (text === '') return
    let sessionId = this.selectedId
    if (sessionId === undefined) sessionId = await this.createSession()
    if (sessionId === undefined) return
    const mode = this.queueMode ? 'queue' : 'steer'
    const requestId = randomUUID() as SessionRequestId
    const request: SessionPromptRequest = {
      requestId,
      sessionId,
      mode,
      content: [{ type: 'text', text }],
      clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }
    this.input = ''
    this.cursor = 0
    this.note(`${mode === 'queue' ? 'queued' : 'steering'}…`)
    this.scheduleRender()
    try {
      const result = await this.remote.session.prompt(request)
      if (!result.ok) {
        this.note(`send failed: ${result.error.message}`, 'error')
        this.input = text
        this.cursor = text.length
      }
      this.schedulePoll()
    } catch (error) {
      this.note(`send failed: ${messageOf(error)}`, 'error')
      this.input = text
      this.cursor = text.length
    }
    this.scheduleRender()
  }

  async cancel(intent: 'stop-all' | 'detach'): Promise<void> {
    if (this.selectedId === undefined) return
    try {
      const result = await this.remote.session.cancel({ sessionId: this.selectedId, intent })
      this.note(result.ok ? `stop accepted (${intent})` : `stop failed: ${result.error.message}`,  result.ok ? 'ok' : 'error')
    } catch (error) {
      this.note(`stop failed: ${messageOf(error)}`, 'error')
    }
    this.modal = undefined
    this.schedulePoll()
    this.scheduleRender()
  }

  async updateQueue(kind: 'steer' | 'remove'): Promise<void> {
    const item = this.queue[this.queueIndex]
    if (item === undefined || this.selectedId === undefined) return
    try {
      const action: QueueAction = kind === 'steer' ? { kind: 'steer' } : { kind: 'remove' }
      const result = await this.remote.session.updateQueue({ sessionId: this.selectedId, itemId: item.id, action })
      this.note(result.ok ? `queue ${kind} accepted` : `queue ${kind} failed: ${result.error.message}`,  result.ok ? 'ok' : 'error')
    } catch (error) {
      this.note(`queue ${kind} failed: ${messageOf(error)}`, 'error')
    }
    await this.refreshState()
    this.scheduleRender()
  }

  // ------------------------------------------------------------------- model

  openModelPicker() {
    this.modelRows = buildModelRows(this.modelCatalog, this.modelGroups)
    const current = this.selection
    const index = this.modelRows.findIndex((row) => {
      if (current === undefined) return false
      if (row.kind === 'group') return current.chain === row.id
      return row.provider === current.provider && row.model === current.model
    })
    this.modelIndex = index >= 0 ? index : 0
    this.modal = { kind: 'model' }
    void this.refreshModelState()
    this.scheduleRender()
  }

  async chooseModelRow(row: ModelRow | undefined): Promise<void> {
    if (row === undefined || this.selectedId === undefined) return
    if (row.kind === 'group' && row.members.length === 0) {
      this.note(`group ${row.label} has no resolved members`, 'error')
      return
    }
    const link: ModelLink | undefined = row.kind === 'group' ? row.members[0] : { provider: row.provider, model: row.model }
    if (link === undefined) return
    const modelInfo = findModel(this.modelCatalog, link.provider, link.model)
    const efforts = modelInfo?.reasoning?.efforts ?? []
    if (efforts.length > 1) {
      this.effortOptions = efforts
      this.effortBase = {
        provider: link.provider,
        model: link.model,
        ...(link.reasoningEffort === undefined ? {} : { reasoningEffort: link.reasoningEffort }),
        ...(row.kind === 'group' ? { chain: row.id } : {}),
      }
      this.effortIndex = Math.max(0, efforts.findIndex(effort => effort.id === modelInfo?.reasoning?.defaultEffort))
      this.modal = { kind: 'effort' }
      this.scheduleRender()
      return
    }
    const selection: Selection = {
      provider: link.provider,
      model: link.model,
      ...(link.reasoningEffort === undefined ? {} : { reasoningEffort: link.reasoningEffort }),
      ...(row.kind === 'group' ? { chain: row.id } : {}),
      ...(modelInfo?.reasoning?.defaultEffort === undefined ? {} : { reasoningEffort: modelInfo.reasoning.defaultEffort }),
    }
    await this.applySelection(selection)
  }

  async applySelection(selection: Selection): Promise<void> {
    if (this.selectedId === undefined) return
    try {
      const request: SessionSelectModelRequest = {
        sessionId: this.selectedId,
        provider: selection.provider,
        model: selection.model,
        ...(selection.chain === undefined ? {} : { chain: selection.chain }),
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      }
      const result = await this.remote.session.selectModel(request)
      if (result.ok) {
        this.selection = result.value.selected
        this.note(`model ${labelForSelection(this.selection)}`, 'ok')
      } else {
        this.note(`model selection refused: ${result.error.message}`, 'error')
      }
    } catch (error) {
      this.note(`model selection failed: ${messageOf(error)}`, 'error')
    }
    this.modal = undefined
    this.effortOptions = undefined
    this.scheduleRender()
  }

  // ------------------------------------------------------------------ asks

  enqueueAsk(kind: 'approval', sessionId: SessionId | undefined, request: ApprovalAsk, next: () => unknown): Promise<import('@deepseek-ai/dsh-user-approval').ApprovalOutcome>
  enqueueAsk(kind: 'question', sessionId: SessionId | undefined, request: QuestionAsk, next: () => unknown): Promise<import('@deepseek-ai/dsh-user-questions').AskUserQuestionAnswer>
  enqueueAsk(
    kind: 'approval' | 'question',
    sessionId: SessionId | undefined,
    request: AskRequest,
    next: () => unknown,
  ): Promise<unknown> {
    return new Promise((resolve) => {
      const ask: AskEntry = { kind, sessionId, request, next, resolve, settled: false }
      const signal = request.signal
      if (signal !== undefined) {
        const onAbort = () =>{  this.settleAsk(ask, { delegate: true, aborted: true }) }
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
        ask.removeAbort = () =>{  signal.removeEventListener('abort', onAbort) }
      }
      this.asks.push(ask)
      if (this.activeAsk === undefined) this.activateNextAsk()
      this.scheduleRender()
    })
  }

  settleAsk(ask: AskEntry, disposition: AskDisposition): void {
    if (ask.settled) return
    ask.settled = true
    ask.removeAbort?.()
    this.asks = this.asks.filter(candidate => candidate !== ask)
    if (this.activeAsk === ask) {
      this.activeAsk = undefined
      this.askIndex = 0
      this.askSelection = []
      this.askCustom = ''
      this.activateNextAsk()
    }
    if (disposition.delegate === true) {
      Promise.resolve()
        .then(() => ask.next())
        .then((value) => { ask.resolve(value) }, (error: unknown) => { ask.resolve(Promise.reject(new Error(messageOf(error)))) })
      return
    }
    if (ask.kind === 'question' && disposition.answer !== undefined) {
      const wait = 'wait' in ask.request ? ask.request.wait : undefined
      const callId = wait?.callId
      if (callId !== undefined && ask.sessionId !== undefined) {
        // Timed questions settle through the durable answer endpoint in
        // addition to the in-flight waterfall; a blocking ask needs only the
        // returned value, which the listener resolves below.
        this.remote.userQuestions.answer(ask.sessionId, callId, disposition.answer).then((result) => {
          if (!result.ok) this.note(`question answer endpoint: ${result.error.message}`, 'error')
        }, (error: unknown) => { this.note(`question answer endpoint failed: ${messageOf(error)}`, 'error') })
      }
    }
    ask.resolve(disposition.value)
  }

  activateNextAsk() {
    const next = this.asks.find(ask => !ask.settled)
    this.activeAsk = next
    this.askIndex = 0
    this.askSelection = []
    this.askCustom = ''
    this.modal = next === undefined ? (this.selectedId === undefined ? { kind: 'sessions' } : undefined) : { kind: 'ask' }
    this.scheduleRender()
  }

  answerActiveAsk() {
    const ask = this.activeAsk
    if (ask === undefined) return
    if (ask.kind === 'approval') {
      if (!('toolName' in ask.request)) return
      const options = approvalOptions(ask.request)
      const choice = options[this.askIndex]
      if (choice === undefined) return
      if (choice.value === '__delegate__') this.settleAsk(ask, { delegate: true })
      else this.settleAsk(ask, { value: choice.value })
      return
    }
    // Questions: build one answer per question from the selected option.
    if (!('questions' in ask.request)) return
    const questions = ask.request.questions
    const answers = questions.map((question, index) => {
      const options = question.options ?? []
      const first = options[0]
      const selected = this.askSelection[index] ?? (first === undefined ? [] : [first.label])
      return { id: question.id, selected }
    })
    this.settleAsk(ask, { answer: { answers }, value: { answers } })
  }

  // --------------------------------------------------------------- rendering

  note(text: unknown, tone = 'info'): void {
    this.statusNote = { text: clean(text), tone: tone }
    if (this.statusNoteTimer !== undefined) clearTimeout(this.statusNoteTimer)
    this.statusNoteTimer = setTimeout(() => { this.statusNote = undefined; this.scheduleRender() }, 4000)
    this.scheduleRender()
  }

  scheduleRender() {
    if (this.stopped) return
    if (this.renderQueued) return
    this.renderQueued = true
    setTimeout(() => {
      this.renderQueued = false
      this.render()
    }, 16)
  }

  terminalSize() {
    const columns = this.stdout.columns
    const rows = this.stdout.rows
    return { columns: Math.max(20, columns), rows: Math.max(8, rows) }
  }

  render() {
    if (this.stopped || this.rendering) return
    this.rendering = true
    try {
      const { columns, rows } = this.terminalSize()
      const lines = this.liveLines(columns, rows)
      this.drawLive(lines.slice(0, Math.max(1, rows - 1)))
    } finally {
      this.rendering = false
    }
  }

  drawLive(lines: readonly string[]): void {
    const rendered = lines.map((line) => {
      const text = truncate(line, this.terminalSize().columns)
      return text.includes('\x1b') ? `${text}\x1b[0m` : text
    })
    const out = []
    if (this.liveSaved) out.push('\x1b8')
    else { out.push('\x1b7'); this.liveSaved = true }
    out.push('\x1b[0J')
    out.push(rendered.join('\n'))
    this.stdout.write(out.join(''))
  }

  printPermanent(text: string): void {
    if (text === '') return
    const out = []
    if (this.liveSaved) { out.push('\x1b8\x1b[0J'); this.liveSaved = false }
    const body = text.split('\n').map(line => line.includes('\x1b') ? `${line}\x1b[0m` : line).join('\n')
    out.push(body.endsWith('\n') ? body : `${body}\n`)
    this.stdout.write(out.join(''))
  }

  printHeader() {
    const { columns } = this.terminalSize()
    const title = clean(this.title ?? this.sessionTitleOf(this.selectedId) ?? this.selectedId ?? 'session')
    const cwd = clean(this.header?.cwd ?? this.sessions.find(row => row.sessionId === this.selectedId)?.cwd ?? '')
    const line = `${this.s.bold(title)}${cwd ? ` ${this.s.gray(`· ${cwd}`)}` : ''}`
    this.printPermanent(`${this.s.gray('─'.repeat(Math.min(columns, 60)))}\n${line}\n${this.s.gray(`session ${this.selectedId ?? ''}`)}`)
  }

  sessionTitleOf(sessionId: SessionId | undefined): string | undefined {
    const row = this.sessions.find(candidate => candidate.sessionId === sessionId)
    const value = row?.projections?.values.title
    if (typeof value === 'string' && value !== '') return clean(value)
    if (typeof row?.cwd === 'string' && row.cwd !== '') return clean(row.cwd.split('/').filter(Boolean).pop())
    return undefined
  }

  printRecords(records: readonly SessionHistoryRecord[]): void {
    for (const entry of records) this.printEvent(entry.event)
  }

  rememberToolName(event: SessionEventView): void {
    if (event.type === 'tool/call') {
      const callId = asString(event.data.callId)
      const name = asString(event.data.name)
      if (callId !== undefined && name !== undefined) this.toolNames.set(callId, clean(name))
    }
  }

  printEvent(event: SessionWireEvent): void {
    const view = parseSessionEvent(event)
    if (view === undefined) return
    this.rememberToolName(view)
    const block = this.formatEvent(view)
    if (block !== undefined && block !== '') this.printPermanent(block)
  }

  formatEvent(event: SessionEventView): string | undefined {
    const { columns } = this.terminalSize()
    const width = Math.max(20, columns - 2)
    const data = event.data
    const stamp = this.s.gray(formatTime(event.time))
    const emit = (head: string, body: unknown, style: (line: string) => string): string => {
      const prefix = `${stamp} ${head}`
      const safeBody = clean(body ?? '')
      if (safeBody === '') return prefix
      const lines = wrap(safeBody, width - visibleWidth('      '))
      if (lines.length === 0) return prefix
      return `${prefix}\n${lines.map(line => `      ${style(line)}`).join('\n')}`
    }
    switch (event.type) {
      case 'user/message': {
        const source = asString(asRecord(data.source)?.kind)
        const text = clean(textOf(data.content))
        // Job settlement notices are Host-owned facts the operator should see
        // even though they are model-visible context, not a typed prompt.
        if (source === 'tool-jobs') {
          return `${stamp} ${this.s.yellow('job')} ${truncate(text.replace(/\s+/gu, ' '), width - 8)}`
        }
        // Other context injections (time, skills, system reminders) are model
        // input, not operator-visible conversation.
        if (source !== 'user' && source !== 'user-rpc') return undefined
        return emit(this.s.green('you'), text, line => line)
      }
      case 'assistant/message': {
        const message = asRecord(data.message)
        const text = clean(textOf(message?.content))
        const reasoning = clean(reasoningOf(message?.content))
        const parts = []
        if (text.trim() !== '') parts.push(emit(this.s.brightCyan('assistant'), text, line => line))
        if (reasoning.trim() !== '' &&  this.showReasoning) parts.push(emit(this.s.gray('reasoning'), reasoning, line => this.s.gray(line)))
        // Tool calls arrive as their own `tool/call` events; the assistant
        // card renders only text/reasoning to avoid duplicate calls.
        return parts.join('\n')
      }
      case 'tool/call':
        return `${stamp} ${this.s.yellow(`→ ${clean(asString(data.name) ?? 'tool')}`)} ${this.s.gray(shortArgs(data.arguments))}`
      case 'tool/result': {
        const message = asRecord(data.message)
        const error = asRecord(data.error)
        const failed = message?.isError === true || error !== undefined
        const callId = asString(message?.toolCallId)
        const name = clean(callId === undefined ? 'tool' : this.toolNames.get(callId) ?? 'tool')
        const body = clean(textOf(message?.content))
        const errorReason = asString(error?.reason)
        const reason = errorReason === undefined ? '' : `: ${clean(errorReason)}`
        const head = failed ? this.s.red(`← ${name} failed${reason}`) : this.s.gray(`← ${name}`)
        return body.trim() === '' ? `${stamp} ${head}` : emit(head, trimBody(body), line => failed ? line : this.s.gray(line))
      }
      case 'turn/start':
        const turn = asNumber(data.turn) ?? asString(data.turn) ?? ''
        return this.s.gray(`${stamp} ── turn ${turn} ──`)
      case 'turn/end': {
        const reasonRecord = asRecord(data.reason)
        const reason = clean(asString(data.reason) ?? asString(reasonRecord?.kind) ?? 'completed')
        const reasonError = asRecord(reasonRecord?.error)
        const detail = asString(reasonRecord?.kind) === 'error'
          ? ` (${clean(asString(reasonError?.message) ?? asString(reasonError?.code) ?? 'error')})`
          : ''
        const turn = asNumber(data.turn) ?? asString(data.turn) ?? ''
        return this.s.gray(`${stamp} ── turn ${turn} ${reason}${detail} ──`)
      }
      case 'step/start':
        return undefined
      case 'session/title': {
        const title = asString(data.title)
        if (title !== undefined) return this.s.gray(`${stamp} title: ${clean(title)}`)
        return undefined
      }
      case 'job/registered':
        const label = asString(data.label)
        return this.s.yellow(`${stamp} ↻ job ${clean(asString(data.jobId) ?? '')} started${label === undefined ? '' : ` — ${clean(label)}`}`)
      case 'job/settled':
        const detail = asString(data.detail)
        return this.s.yellow(`${stamp} ↻ job ${clean(asString(data.jobId) ?? '')} ${clean(asString(data.status) ?? 'settled')}${detail === undefined ? '' : ` — ${clean(detail)}`}`)
      case 'approval/asked':
        const reason = asString(data.reason)
        return this.s.yellow(`${stamp} approval asked: ${clean(asString(data.toolName) ?? 'tool')}${reason === undefined ? '' : ` — ${clean(reason)}`}`)
      case 'approval/decided':
        return this.s.gray(`${stamp} approval ${clean(asString(data.outcome) ?? 'decided')}`)
      case 'error':
      case 'turn/error': {
        const message = data.message ?? data.reason ?? data.error ?? data
        return this.s.red(`${stamp} error: ${clean(typeof message === 'string' ? message : JSON.stringify(message))}`)
      }
      case 'assistant/attempt':
        return undefined
      default:
        return undefined
    }
  }

  liveLines(columns: number, rows: number): string[] {
    const width = Math.max(20, columns)
    const lines = []
    const modal = this.modal
    if (modal !== undefined) {
      lines.push(...this.modalLines(modal, width, rows - 2))
      lines.push(this.s.gray(truncate(modalHint(modal), width)))
      return lines
    }

    lines.push(this.statusLine(width))

    if (this.streamingReasoning.trim() !== '') {
      const preview = tailLines(clean(this.streamingReasoning), width - 3, 2)
      for (const line of preview) lines.push(this.s.gray(`  ${line}`))
    }
    if (this.streaming.trim() !== '') {
      const preview = tailLines(clean(this.streaming), width - 3, Math.min(8, Math.max(3, Math.floor(rows / 3))))
      const marker = this.s.brightCyan('▍')
      preview.forEach((line, index) => lines.push(`${index === 0 ? marker : ' '} ${line}`))
    }
    if (this.pendingInput.length > 0) {
      lines.push(this.s.yellow(`  input pending: ${this.pendingInput.join(', ')}`))
    }
    if (this.queue.length > 0) {
      const first = this.queue[0]
      if (first === undefined) return lines
      const preview = firstPreview(first)
      lines.push(this.s.yellow(`  queue ${this.queue.length}: ${truncate(preview, width - 14)}`))
    }

    lines.push(this.composerLine(width))
    lines.push(this.s.gray(truncate(this.queueMode ? `[queue] ${HINTS}` : `[steer] ${HINTS}`, width)))
    return lines
  }

  statusLine(width: number): string {
    const state = this.connectionState
    const tone = state === 'connected' ? this.s.green : state === 'connecting' ? this.s.yellow : this.s.red
    const title = clean(this.title ?? this.sessionTitleOf(this.selectedId)
      ?? (this.selectedId === undefined ? 'no session' : this.selectedId.slice(0, 10)))
    const latch = clean(this.latch ?? '')
    const model = this.selection === undefined ? '' : labelForSelection(this.selection)
    const pieces = [
      this.s.bold(this.s.brightMagenta('enpoi')),
      this.s.gray(clean(this.attach.hostLabel)),
      tone(clean(state)),
      this.s.bold(clean(title)),
    ]
    if (model !== '') pieces.push(this.s.cyan(model))
    if (latch !== '') pieces.push(this.s.yellow(latch))
    if (this.statusNote !== undefined) {
      const noteTone = this.statusNote.tone === 'error' ? this.s.red : this.statusNote.tone === 'ok' ? this.s.green : this.s.gray
      pieces.push(noteTone(this.statusNote.text))
    }
    const line = pieces.join(this.s.gray(' · '))
    return truncate(padEnd(line, width), width)
  }

  composerLine(width: number): string {
    const prompt = this.s.gray(this.queueMode ? 'q> ' : 's> ')
    const available = width - visibleWidth(prompt) - 1
    const input = clean(this.input)
    const cursor = Math.min(this.cursor, input.length)
    const before = input.slice(0, cursor)
    const after = input.slice(cursor)
    // Show a window around the cursor for long input.
    let visibleBefore = before
    while (visibleWidth(visibleBefore) > available - 1 && visibleBefore.length > 0) visibleBefore = visibleBefore.slice(1)
    let visibleAfter = after
    while (visibleWidth(visibleBefore) + visibleWidth(visibleAfter) > available - 1
      && visibleAfter.length > 0) visibleAfter = visibleAfter.slice(0, -1)
    return `${prompt}${visibleBefore}${this.s.inverse(' ')}${visibleAfter}`
  }

  modalLines(modal: ModalState, width: number, budget: number): string[] {
    const inner = Math.max(10, width - 2)
    switch (modal.kind) {
      case 'sessions': return this.sessionModal(inner, budget)
      case 'search': return this.searchModal(inner, budget)
      case 'model': return this.modelModal(inner, budget)
      case 'effort': return this.effortModal(inner, budget)
      case 'queue': return this.queueModal(inner, budget)
      case 'transcript': return this.transcriptModal(inner, budget)
      case 'ask': return this.askModal(inner, budget)
      case 'stop': return [
        this.s.bold(this.s.red('Stop the running turn?')),
        '',
        this.s.gray('  Y  stop-all (also parks live descendants)'),
        this.s.gray('  D  detach    (leaves continuable descendants running)'),
        this.s.gray('  Esc cancel'),
      ]
      case 'help': return this.helpModal(inner, budget)
      default: return [this.s.gray('...')]
    }
  }

  sessionModal(width: number, budget: number): string[] {
    const loading =  this.sessionsLoading && this.sessions.length === 0
    const lines = [this.s.bold(this.s.brightCyan('Sessions'))
      + this.s.gray(loading ? '  loading…' : `  ${this.sessions.length}${this.nextCursor ? '+' : ''}`)]
    if (loading) { lines.push('', this.s.gray('  loading sessions from the Host…'), this.s.gray('  Ctrl+N still starts a new session')); return lines }
    if (this.sessions.length === 0) { lines.push('', this.s.gray('  no sessions — press Ctrl+N to create one')); return lines }
    const visible = Math.max(3, Math.min(this.sessions.length, budget - 4))
    const start = Math.max(0, Math.min(this.sessionIndex - Math.floor(visible / 2), this.sessions.length - visible))
    for (let index = start; index < Math.min(this.sessions.length, start + visible); index += 1) {
      const row = this.sessions[index]
      if (row === undefined) continue
      const active = index === this.sessionIndex
      const marks = `${row.running ? this.s.green('▶') : ' '}${row.agentAvailable ? this.s.cyan('●') : ' '}`
      const label = clean(row.projections?.values.title ?? (row.cwd ? row.cwd.split('/').filter(Boolean).pop() : row.sessionId))
      const meta = `${row.running ? 'running' : ''}${row.parentSessionId ? ' subagent' : ''}`
      const text = truncate(`${marks} ${label}${meta ? ` ${this.s.gray(`[${meta}]`)}` : ''}`, width - 2)
      lines.push(active ? this.s.inverse(padEnd(` ${stripAnsi(text)}`, width)) : ` ${text}`)
    }
    if (this.nextCursor !== undefined) lines.push(this.s.gray('  … more (End loads)'))
    return lines
  }

  searchModal(width: number, budget: number): string[] {
    const lines = [this.s.bold(this.s.brightCyan('Search sessions'))]
    lines.push(`${this.s.gray('query>')} ${clean(this.searchQuery)}${this.s.inverse(' ')}`)
    if (this.searchError !== undefined) lines.push(this.s.red(`  ${clean(this.searchError)}`))
    const visible = Math.max(0, Math.min(this.searchResults.length, Math.max(1, budget - 5)))
    for (let index = 0; index < visible; index += 1) {
      const hit = this.searchResults[index]
      if (hit === undefined || typeof hit.sessionId !== 'string') break
      const active = index === this.sessionIndex
      const text = `${clean(hit.sessionId).slice(0, 8)}… ${clean(hit.snippet)}`
      lines.push(active ? this.s.inverse(padEnd(truncate(` ${text}`, width), width)) : ` ${truncate(text, width)}`)
    }
    if (this.searchResults.length === 0 && this.searchQuery !== '') lines.push(this.s.gray('  no hits'))
    return lines
  }

  modelModal(width: number, budget: number): string[] {
    const lines = [this.s.bold(this.s.brightCyan('Model / group / effort'))]
    if (this.selection !== undefined) lines.push(this.s.gray(`  current: ${clean(labelForSelection(this.selection))}`))
    if (this.modelCatalog === undefined) lines.push(this.s.gray('  catalog loading…'))
    const visible = Math.max(3, Math.min(this.modelRows.length, budget - 4))
    const start = Math.max(0, Math.min(this.modelIndex - Math.floor(visible / 2), this.modelRows.length - visible))
    for (let index = start; index < Math.min(this.modelRows.length, start + visible); index += 1) {
      const row = this.modelRows[index]
      if (row === undefined) continue
      const active = index === this.modelIndex
      const text = row.kind === 'group'
        ? `${this.s.magenta('▣')} ${clean(row.label)} ${this.s.gray(`(${row.members.length} links${row.disabled ? ', disabled' : ''})`)}`
        : `${this.s.cyan('·')} ${clean(row.provider)}/${clean(row.model)}${row.effort ? ` ${this.s.gray(`[${clean(row.effort)}]`)}` : ''}`
      lines.push(active ? this.s.inverse(padEnd(truncate(` ${stripAnsi(text)}`, width), width)) : ` ${truncate(text, width)}`)
    }
    return lines
  }

  effortModal(width: number, budget: number): string[] {
    const lines = [this.s.bold(this.s.brightCyan('Reasoning effort'))]
    const options = this.effortOptions ?? []
    for (let index = 0; index < Math.min(options.length, budget - 2); index += 1) {
      const option = options[index]
      if (option === undefined) continue
      const text = `${clean(option.id)}${option.name && option.name !== option.id ? ` — ${clean(option.name)}` : ''}`
      lines.push(index === this.effortIndex ? this.s.inverse(padEnd(truncate(` ${stripAnsi(text)}`, width), width)) : ` ${truncate(text, width)}`)
    }
    return lines
  }

  queueModal(width: number, budget: number): string[] {
    const lines = [this.s.bold(this.s.brightCyan('Pending queue'))]
    if (this.queue.length === 0) { lines.push('', this.s.gray('  empty')); return lines }
    const visible = Math.max(2, Math.min(this.queue.length, budget - 3))
    for (let index = 0; index < visible; index += 1) {
      const item = this.queue[index]
      if (item === undefined) continue
      const active = index === this.queueIndex
      const text = `${clean(item.placement)} ${firstPreview(item)}`
      lines.push(active ? this.s.inverse(padEnd(truncate(` ${stripAnsi(text)}`, width), width)) : ` ${truncate(text, width)}`)
    }
    return lines
  }

  transcriptModal(width: number, budget: number): string[] {
    const lines = [this.s.bold(this.s.brightCyan('Transcript pager')) + this.s.gray(`  ${this.records.length} events${this.hasOlder ? ' · more older' : ''}${this.pagerLoading ? ' · loading…' : ''}`)]
    const visible = Math.max(2, Math.min(20, budget - 3))
    const end = Math.max(visible, this.records.length - this.pagerIndex)
    const start = Math.max(0, end - visible)
    for (let index = start; index < end && index < this.records.length; index += 1) {
      const event = this.records[index]
      if (event === undefined) continue
      const view = parseSessionEvent(event)
      if (view === undefined) continue
      const block = this.formatEvent(view)
      if (block === undefined) continue
      for (const line of block.split('\n')) lines.push(truncate(line, width))
    }
    return lines
  }

  askModal(width: number, _budget: number): string[] {
    const ask = this.activeAsk
    if (ask === undefined) return [this.s.gray('no pending ask')]
    if (ask.kind === 'approval') {
      const request = ask.request
      if (!('toolName' in request)) return [this.s.gray('no pending ask')]
      const lines = [
        this.s.bold(this.s.brightYellow('OWNER APPROVAL')),
        this.s.gray(`  session ${clean(ask.sessionId ?? 'unknown')} · never auto-answered`),
        '',
        `${this.s.bold('tool')} ${clean(request.toolName)}${request.callId ? this.s.gray(` (${clean(request.callId)})`) : ''}`,
      ]
      const reason = clean(request.displayReason?.en ?? request.reason)
      if (reason) for (const line of wrap(reason, width - 2)) lines.push(`  ${line}`)
      lines.push('')
      const options = approvalOptions(request)
      options.forEach((option, index) => {
        const text = `${option.key}) ${clean(option.label)}`
        lines.push(index === this.askIndex ? this.s.inverse(padEnd(truncate(` ${stripAnsi(text)}`, width), width)) : ` ${text}`)
      })
      return lines
    }
    const request = ask.request
    if (!('questions' in request)) return [this.s.gray('no pending ask')]
    const questions = request.questions
    const lines = [
      this.s.bold(this.s.brightYellow('OWNER QUESTION')) + (request.wait?.timed ? this.s.yellow('  timed (partial support)') : ''),
      this.s.gray(`  session ${clean(ask.sessionId ?? 'unknown')} · never auto-answered`),
      '',
    ]
    questions.forEach((question, qIndex) => {
      const title = `${qIndex + 1}. ${question.header ? `${clean(question.header)}: ` : ''}${clean(question.question)}`
      for (const line of wrap(title, width - 2)) lines.push(`  ${line}`)
      const options = question.options ?? []
      const selected = new Set(this.askSelection[qIndex] ?? [])
      options.forEach((option, oIndex) => {
        const mark = selected.has(option.label) ? '◉' : '○'
        const text = `${qIndex === this.askIndex ? `${oIndex + 1})` : '  '} ${mark} ${clean(option.label)}${option.description ? this.s.gray(` — ${clean(option.description)}`) : ''}`
        lines.push(` ${truncate(text, width)}`)
      })
      if (options.length === 0) lines.push(this.s.gray('  free-text question — type below and press Enter'))
    })
    if (this.askCustom !== '') lines.push(`${this.s.gray('answer>')} ${this.askCustom}`)
    return lines
  }

  helpModal(_width: number, _budget: number): string[] {
    const lines = [
      this.s.bold(this.s.brightCyan('Enpoi TUI — keys and scope')),
      '',
      this.s.bold('Chat'),
      '  Enter send · Ctrl+J newline · Ctrl+Q queue/steer mode',
      '  Ctrl+C clear input, or explicit stop when empty',
      '  Esc cancel input · Ctrl+D quit',
      this.s.bold('Sessions'),
      '  Ctrl+L list/select · Ctrl+F search · Ctrl+N new · Ctrl+R reconnect',
      this.s.bold('Turn control'),
      '  Ctrl+U pending queue (s steer, x remove) · Enter sends',
      this.s.bold('Model'),
      '  Ctrl+Y provider/model, host-resolved groups, reasoning effort',
      this.s.bold('Transcript'),
      '  Ctrl+T pager · Ctrl+O load an older page',
      this.s.bold('Owner asks'),
      '  Approvals and questions are answered here, never automatically.',
      '  A timed question is labelled partial: the answer is also steered',
      '  through the Host question endpoint.',
      '',
      this.s.gray('Committed transcript is printed to the terminal main buffer, so the'),
      this.s.gray('terminal’s own scrollback, selection, and copy keys keep working.'),
      this.s.gray('This client owns no session store and keeps the Host cookie in memory only.'),
    ]
    return lines.slice(0, Math.max(4, _budget))
  }

  // ------------------------------------------------------------------- input

  handleData(chunk: string | Buffer): void {
    this.pendingInputBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    this.drainInput()
  }

  drainInput() {
    while (this.pendingInputBuffer.length > 0) {
      const buffer = this.pendingInputBuffer
      if (buffer.startsWith('\x1b[200~')) {
        const end = buffer.indexOf('\x1b[201~')
        if (end === -1) return
        const paste = buffer.slice(6, end)
        this.pendingInputBuffer = buffer.slice(end + 6)
        this.onPaste(paste)
        continue
      }
      if (buffer[0] === '\x1b') {
        if (buffer.length === 1) {
          if (this.escapeTimer === undefined) {
            this.escapeTimer = setTimeout(() => {
              this.escapeTimer = undefined
              if (this.pendingInputBuffer === '\x1b') { this.pendingInputBuffer = ''; this.onKey('escape') }
            }, 60)
          }
          return
        }
        if (buffer[1] === '[' || buffer[1] === 'O') {
          const match = buffer[1] === '[' ? /^\x1b\[[0-9;?]*[ -/]*[@-~]/u.exec(buffer) : /^\x1bO./u.exec(buffer)
          if (match === null) return
          this.pendingInputBuffer = buffer.slice(match[0].length)
          this.onKey(translateCsi(match[0]))
          continue
        }
        this.pendingInputBuffer = buffer.slice(2)
        this.onKey('escape')
        continue
      }
      const code = buffer.codePointAt(0)
      if (code === undefined) break
      const char = String.fromCodePoint(code)
      this.pendingInputBuffer = buffer.slice(char.length)
      if (this.escapeTimer !== undefined) { clearTimeout(this.escapeTimer); this.escapeTimer = undefined }
      this.onChar(char, code)
    }
  }

  onChar(char: string, code: number): void {
    if (code < 0x20 || code === 0x7f) {
      this.onControl(code)
      return
    }
    if (this.modal?.kind === 'search') {
      this.searchQuery += clean(char)
      this.scheduleRender()
      return
    }
    if (this.modal?.kind === 'ask' && this.activeAsk?.kind === 'question') {
      const request = this.activeAsk.request
      const question = 'questions' in request ? request.questions[this.askIndex] : undefined
      if ((question?.options?.length ?? 0) === 0) { this.askCustom += clean(char); this.scheduleRender(); return }
    }
    if (this.modal !== undefined) {
      // Printable shortcuts belong to the open modal (stop y/d, queue s/x,
      // question option numbers/letters); they must not reach the composer.
      this.handleModalKey(char)
      return
    }
    if (char === '?' && this.input === '' && this.cursor === 0) {
      this.modal = { kind: 'help' }
      this.scheduleRender()
      return
    }
    this.insertText(char)
  }

  onPaste(text: string): void {
    if (this.modal?.kind === 'search') { this.searchQuery += clean(text); this.scheduleRender(); return }
    if (this.modal?.kind === 'ask') { this.askCustom += clean(text); this.scheduleRender(); return }
    if (this.modal !== undefined) return
    this.insertText(text)
  }

  insertText(text: string): void {
    text = clean(text)
    if (text === '') return
    this.input = this.input.slice(0, this.cursor) + text + this.input.slice(this.cursor)
    this.cursor += text.length
    this.scheduleRender()
  }

  onControl(code: number): void {
    // 0x1b lone Escape, 0x0d Enter, 0x0a Ctrl+J, 0x7f Backspace.
    switch (code) {
      case 0x1b: this.onKey('escape'); return
      case 0x0d: this.onEnter(); return
      case 0x0a: this.onKey('newline'); return
      case 0x7f: this.onKey('backspace'); return
      case 0x03: this.onKey('ctrl-c'); return
      case 0x04: this.onKey('ctrl-d'); return
      case 0x05: this.onKey('ctrl-e'); return
      case 0x06: this.onKey('ctrl-f'); return
      case 0x01: this.onKey('ctrl-a'); return
      case 0x02: this.onKey('left'); return
      case 0x07: this.onKey('ctrl-g'); return
      case 0x0b: this.onKey('ctrl-k'); return
      case 0x0c: this.onKey('ctrl-l'); return
      case 0x0e: this.onKey('ctrl-n'); return
      case 0x0f: this.onKey('ctrl-o'); return
      case 0x11: this.onKey('ctrl-q'); return
      case 0x19: this.onKey('ctrl-y'); return
      case 0x12: this.onKey('ctrl-r'); return
      case 0x14: this.onKey('ctrl-t'); return
      case 0x15: this.onKey('ctrl-u'); return
      case 0x16: this.onKey('ctrl-v'); return
      case 0x17: this.onKey('ctrl-w'); return
      // 0x0d handled above; 0x0a is Ctrl+J.
      default: return
    }
  }

  onKey(key: string): void {
    if (this.modal !== undefined) { this.handleModalKey(key); return }
    switch (key) {
      case 'escape': this.input = ''; this.cursor = 0; this.scheduleRender(); return
      case 'ctrl-c':
        if (this.input !== '') { this.input = ''; this.cursor = 0; this.note('input cleared'); return }
        this.modal = { kind: 'stop' }; this.scheduleRender(); return
      case 'ctrl-d': this.quit(0); return
      case 'ctrl-l': this.modal = { kind: 'sessions' }; this.sessionIndex = 0; this.scheduleRender(); return
      case 'ctrl-f': this.modal = { kind: 'search' }; this.searchQuery = ''; this.searchResults = []; this.searchError = undefined; this.scheduleRender(); return
      case 'ctrl-n': void this.createSession(); return
      case 'ctrl-y': this.openModelPicker(); return
      case 'ctrl-u': this.modal = { kind: 'queue' }; this.queueIndex = 0; void this.refreshState(); this.scheduleRender(); return
      case 'ctrl-t': this.modal = { kind: 'transcript' }; this.pagerIndex = 0; this.scheduleRender(); return
      case 'ctrl-o': void this.loadOlder(); return
      case 'ctrl-r': this.note('reconnecting…'); this.ctx.connection.reconnect(); return
      case 'ctrl-q': this.queueMode = !this.queueMode; this.note(this.queueMode ? 'queue mode' : 'steer mode'); this.scheduleRender(); return
      case 'ctrl-a': this.cursor = 0; this.scheduleRender(); return
      case 'ctrl-e': this.cursor = this.input.length; this.scheduleRender(); return
      case 'ctrl-k': this.input = this.input.slice(0, this.cursor); this.scheduleRender(); return
      case 'ctrl-w': this.deleteWord(); return
      case 'left': this.cursor = Math.max(0, this.cursor - 1); this.scheduleRender(); return
      case 'right': this.cursor = Math.min(this.input.length, this.cursor + 1); this.scheduleRender(); return
      case 'home': this.cursor = 0; this.scheduleRender(); return
      case 'end': this.cursor = this.input.length; this.scheduleRender(); return
      case 'backspace': this.backspace(); return
      case 'delete': this.deleteForward(); return
      case 'newline': this.insertText('\n'); return
      default: return
    }
  }

  backspace() {
    if (this.cursor === 0) return
    this.input = this.input.slice(0, this.cursor - 1) + this.input.slice(this.cursor)
    this.cursor -= 1
    this.scheduleRender()
  }

  deleteForward() {
    if (this.cursor >= this.input.length) return
    this.input = this.input.slice(0, this.cursor) + this.input.slice(this.cursor + 1)
    this.scheduleRender()
  }

  deleteWord() {
    const before = this.input.slice(0, this.cursor)
    const trimmed = before.replace(/\S+\s*$/u, '')
    this.input = trimmed + this.input.slice(this.cursor)
    this.cursor = trimmed.length
    this.scheduleRender()
  }

  onEnter() {
    if (this.modal !== undefined) { this.handleModalKey('enter'); return }
    void this.submitPrompt()
  }

  handleModalKey(key: string): void {
    const modal = this.modal
    if (modal === undefined) return
    switch (modal.kind) {
      case 'sessions': {
        if (key === 'escape') { this.modal = undefined; this.scheduleRender(); return }
        if (key === 'up') { this.sessionIndex = Math.max(0, this.sessionIndex - 1); this.scheduleRender(); return }
        if (key === 'down') { this.sessionIndex = Math.min(this.sessions.length - 1, this.sessionIndex + 1); this.scheduleRender(); return }
        if (key === 'home') { this.sessionIndex = 0; this.scheduleRender(); return }
        if (key === 'end') { this.sessionIndex = Math.max(0, this.sessions.length - 1); void this.loadMoreSessions(); this.scheduleRender(); return }
        if (key === 'ctrl-f') { this.modal = { kind: 'search' }; this.searchQuery = ''; this.searchResults = []; this.scheduleRender(); return }
        if (key === 'ctrl-n') { void this.createSession(); return }
        if (key === 'ctrl-r') { void this.refreshSessions(); this.note('refreshed'); return }
        if (key === 'enter') { this.selectSession(this.sessions[this.sessionIndex]?.sessionId); return }
        return
      }
      case 'search': {
        if (key === 'escape') { this.modal = { kind: 'sessions' }; this.scheduleRender(); return }
        if (key === 'backspace') { this.searchQuery = this.searchQuery.slice(0, -1); this.scheduleRender(); return }
        if (key === 'up') { this.sessionIndex = Math.max(0, this.sessionIndex - 1); this.scheduleRender(); return }
        if (key === 'down') { this.sessionIndex = Math.min(this.searchResults.length - 1, this.sessionIndex + 1); this.scheduleRender(); return }
        if (key === 'enter') { void this.runSearch(); return }
        return
      }
      case 'model': {
        if (key === 'escape') { this.modal = undefined; this.scheduleRender(); return }
        if (key === 'up') { this.modelIndex = Math.max(0, this.modelIndex - 1); this.scheduleRender(); return }
        if (key === 'down') { this.modelIndex = Math.min(this.modelRows.length - 1, this.modelIndex + 1); this.scheduleRender(); return }
        if (key === 'enter') { void this.chooseModelRow(this.modelRows[this.modelIndex]); return }
        return
      }
      case 'effort': {
        if (key === 'escape') { this.modal = { kind: 'model' }; this.scheduleRender(); return }
        if (key === 'up') { this.effortIndex = Math.max(0, this.effortIndex - 1); this.scheduleRender(); return }
        if (key === 'down') { this.effortIndex = Math.min((this.effortOptions?.length ?? 1) - 1, this.effortIndex + 1); this.scheduleRender(); return }
        if (key === 'enter') {
          const effort = this.effortOptions?.[this.effortIndex]
          const base = this.effortBase
          if (base !== undefined && effort !== undefined) {
            void this.applySelection({ ...base, reasoningEffort: effort.id })
          }
          return
        }
        return
      }
      case 'queue': {
        if (key === 'escape') { this.modal = undefined; this.scheduleRender(); return }
        if (key === 'up') { this.queueIndex = Math.max(0, this.queueIndex - 1); this.scheduleRender(); return }
        if (key === 'down') { this.queueIndex = Math.min(this.queue.length - 1, this.queueIndex + 1); this.scheduleRender(); return }
        if (key === 's' || key === 'enter') { void this.updateQueue('steer'); return }
        if (key === 'x') { void this.updateQueue('remove'); return }
        return
      }
      case 'transcript': {
        if (key === 'escape') { this.modal = undefined; this.scheduleRender(); return }
        if (key === 'up') { this.pagerIndex = Math.min(Math.max(0, this.records.length - 1), this.pagerIndex + 1); this.scheduleRender(); return }
        if (key === 'down') { this.pagerIndex = Math.max(0, this.pagerIndex - 1); this.scheduleRender(); return }
        if (key === 'pageup') { this.pagerIndex = Math.min(Math.max(0, this.records.length - 1), this.pagerIndex + 10); void this.loadOlder(); return }
        if (key === 'pagedown') { this.pagerIndex = Math.max(0, this.pagerIndex - 10); this.scheduleRender(); return }
        if (key === 'home') { this.pagerIndex = Math.max(0, this.records.length - 1); this.scheduleRender(); return }
        if (key === 'end') { this.pagerIndex = 0; this.scheduleRender(); return }
        return
      }
      case 'ask': {
        this.handleAskKey(key)
        return
      }
      case 'stop': {
        if (key === 'escape') { this.modal = undefined; this.scheduleRender(); return }
        if (key === 'y' || key === 'Y') { void this.cancel('stop-all'); return }
        if (key === 'd' || key === 'D') { void this.cancel('detach'); return }
        return
      }
      case 'help': {
        if (key === 'escape' || key === 'enter' || key === '?') { this.modal = undefined; this.scheduleRender(); return }
        return
      }
      default: return
    }
  }

  handleAskKey(key: string): void {
    const ask = this.activeAsk
    if (ask === undefined) { this.modal = undefined; return }
    if (key === 'escape') { this.settleAsk(ask, { delegate: true }); return }
    if (ask.kind === 'approval') {
      if (!('toolName' in ask.request)) return
      const options = approvalOptions(ask.request)
      if (key === 'up') { this.askIndex = Math.max(0, this.askIndex - 1); this.scheduleRender(); return }
      if (key === 'down') { this.askIndex = Math.min(options.length - 1, this.askIndex + 1); this.scheduleRender(); return }
      if (/^[1-9]$/u.test(key)) {
        const index = Number(key) - 1
        if (index < options.length) { this.askIndex = index; this.scheduleRender() }
        return
      }
      if (key === 'enter') { this.answerActiveAsk(); return }
      const shortcut = options.find(option => option.key === key)
      if (shortcut !== undefined) { this.askIndex = options.indexOf(shortcut); this.answerActiveAsk() }
      return
    }
    if (!('questions' in ask.request)) return
    const questions = ask.request.questions
    const question = questions[this.askIndex]
    if (question === undefined) return
    const options = question.options ?? []
    if (key === 'up') { this.askIndex = Math.max(0, this.askIndex - 1); this.scheduleRender(); return }
    if (key === 'down') { this.askIndex = Math.min(questions.length - 1, this.askIndex + 1); this.scheduleRender(); return }
    if (/^[1-9]$/u.test(key)) {
      const index = Number(key) - 1
      if (index < options.length) {
        if (question.multiSelect === true) {
          const set = new Set(this.askSelection[this.askIndex] ?? [])
          const option = options[index]
          if (option === undefined) return
          const label = option.label
          if (set.has(label)) set.delete(label); else set.add(label)
          this.askSelection[this.askIndex] = [...set]
        } else {
          const option = options[index]
          if (option === undefined) return
          this.askSelection[this.askIndex] = [option.label]
        }
        this.scheduleRender()
        return
      }
      if (options.length === 0) { this.askCustom += clean(key); this.scheduleRender(); return }
      return
    }
    if (key === 'backspace') { this.askCustom = this.askCustom.slice(0, -1); this.scheduleRender(); return }
    if (key === 'enter') {
      if (options.length === 0 && this.askCustom !== '') {
        this.askSelection[this.askIndex] = [this.askCustom]
      }
      if (this.askIndex < questions.length - 1) { this.askIndex += 1; this.askCustom = ''; this.scheduleRender(); return }
      this.answerActiveAsk()
    }
  }

  async runSearch() {
    const query = this.searchQuery.trim()
    if (query === '') return
    this.searchError = undefined
    try {
      const result = await this.remote.session.search({ query })
      if (!result.ok) { this.searchError = result.error.message; this.scheduleRender(); return }
      this.searchResults = [...result.value.items]
      this.sessionIndex = 0
      this.scheduleRender()
    } catch (error) {
      this.searchError = messageOf(error)
      this.scheduleRender()
    }
  }

  async loadOlder() {
    if (this.selectedId === undefined || this.pagerLoading) return
    if (!this.hasOlder) { this.note('no older history on the Host'); return }
    if (this.firstSeq === undefined) return
    this.pagerLoading = true
    this.scheduleRender()
    try {
      const result = await this.remote.session.events({
        address: { kind: 'session', sessionId: this.selectedId },
        beforeSeq: this.firstSeq,
        maxMessages: Math.max(8, this.attach.history ?? 60),
      })
      if (!result.ok) { this.note(`older page failed: ${result.error.message}`, 'error'); return }
      const records = result.value.records
      const events = records.map(entry => entry.event)
      this.records = [...events, ...this.records]
      this.hasOlder = result.value.hasMore
      const first = events[0]
      if (first !== undefined) this.firstSeq = first.seq
      this.note(`loaded ${events.length} older events`)
      this.dumpOlder(events)
    } catch (error) {
      this.note(`older page failed: ${messageOf(error)}`, 'error')
    } finally {
      this.pagerLoading = false
      this.scheduleRender()
    }
  }

  /**
   * Older pages cannot be prepended above content already in the terminal's
   * scrollback; print them under an explicit banner so the chronological
   * boundary is honest and the pager (Ctrl+T) shows the merged in-memory order.
   */
  dumpOlder(events: readonly SessionWireEvent[]): void {
    const { columns } = this.terminalSize()
    this.printPermanent(this.s.gray(`── older history page (${events.length} events) ──`))
    for (const event of events) {
      const view = parseSessionEvent(event)
      if (view === undefined) continue
      const block = this.formatEvent(view)
      if (block !== undefined) this.printPermanent(block)
    }
    this.printPermanent(this.s.gray('─'.repeat(Math.min(columns, 60))))
  }
}

// --------------------------------------------------------------------- helpers


function trimBody(text: string): string {
  const lines = text.split('\n')
  if (lines.length <= 12) return text
  return `${lines.slice(0, 12).join('\n')}\n… (${lines.length - 12} more lines)`
}

function tailLines(text: string, width: number, count: number): string[] {
  const lines = wrap(text, width)
  return lines.slice(Math.max(0, lines.length - count))
}

function firstPreview(item: SessionQueuedItem): string {
  const content = item.content
  const texts = contentBlocks(content).filter(block => block.type === 'text').map(block => block.text ?? '')
  const text = clean(texts.join(' ').replace(/\s+/gu, ' ').trim())
  return text === '' ? clean(item.id) : text
}

function mergeRows(existing: readonly SessionSummary[], incoming: readonly SessionSummary[] | undefined): SessionSummary[] {
  const rows = new Map<SessionId, SessionSummary>(existing.map(row => [row.sessionId, row]))
  for (const row of incoming ?? []) {
    const previous = rows.get(row.sessionId)
    rows.set(row.sessionId, { ...previous, ...row })
  }
  const order = []
  const seen = new Set()
  for (const row of existing) { if (!seen.has(row.sessionId)) { seen.add(row.sessionId); order.push(row.sessionId) } }
  for (const row of incoming ?? []) { if (!seen.has(row.sessionId)) { seen.add(row.sessionId); order.push(row.sessionId) } }
  return order.flatMap((id) => {
    const row = rows.get(id)
    return row === undefined ? [] : [row]
  })
}

function approvalOptions(request: ApprovalAsk): Choice[] {
  const options = [
    { key: 'a', label: 'Allow once', value: 'allowed-once' },
    { key: 'A', label: 'Allow always (default grant)', value: 'allowed-always' },
  ]
  if (request.broadAllow !== undefined) {
    options.push({ key: 'b', label: `Allow all ${clean(request.broadAllow.label)}`, value: 'allowed-always-broad' })
  }
  options.push({ key: 'r', label: 'Reject', value: 'rejected' })
  options.push({ key: 'd', label: 'Delegate / no local answer', value: '__delegate__' })
  return options
}

function translateCsi(sequence: string): string {
  switch (sequence) {
    case '\x1b[A': return 'up'
    case '\x1b[B': return 'down'
    case '\x1b[C': return 'right'
    case '\x1b[D': return 'left'
    case '\x1b[H': case '\x1b[1~': case '\x1bOH': return 'home'
    case '\x1b[F': case '\x1b[4~': case '\x1bOF': return 'end'
    case '\x1b[3~': return 'delete'
    case '\x1b[5~': return 'pageup'
    case '\x1b[6~': return 'pagedown'
    case '\x1b[Z': return 'shift-tab'
    default: return 'unknown'
  }
}





function modalHint(modal: ModalState): string {
  switch (modal.kind) {
    case 'sessions': return '↑↓ move · Enter open · ^F search · ^N new · ^R refresh · Esc close'
    case 'search': return 'type query · Enter search · ↑↓ results · Enter open · Esc back'
    case 'model': return '↑↓ move · Enter choose · Esc close · groups come from the Host artifact'
    case 'effort': return '↑↓ move · Enter apply · Esc back'
    case 'queue': return '↑↓ move · s steer · x remove · Esc close'
    case 'transcript': return '↑↓ scroll · PgUp older page · PgDn newer · g top · G tail · Esc close'
    case 'ask': return '↑↓ move · number/letter choose · Enter answer · Esc delegate (never auto)'
    case 'stop': return 'Y stop-all · D detach · Esc cancel'
    case 'help': return 'Esc / Enter close'
    default: return ''
  }
}
