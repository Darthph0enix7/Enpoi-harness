// Test-local programmable Remote fake (NOT the fixture: fixture is a demo
// data source on a real clock; behavior tests need per-case responses and
// deferred-controlled timing). Session streams are hand pumps: pushFollow/pushControl.
import type {
  MessageId,
  SessionId, SessionSearchItem,
  SubagentInterruptReceipt, SubagentPromptReceipt,
  WorkspaceId, WorkspaceView,
} from '@deepseek-ai/dsh-api-remotes/client'
import type {
  SessionAddress,
  SessionAssistantStreamBaseline,
  SessionDigestValue,
  SessionExecutionStateValue,
  SessionControlBaseline,
  SessionControlFrame,
  SessionFollowFrame,
  SessionFollowRequest,
  SessionEventsPage,
  SessionPage,
  SessionPageRequest,
  SessionProjectionBaseline,
  SessionRequestSnapshotRequest,
  SessionRequestSnapshotValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  SessionRevertValue,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { WorkspaceRemote } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { WorkspaceFollowFrame } from '@deepseek-ai/dsh-api-workspace-controller/types'
import type { RemoteFailure, RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import {
  RemoteStream,
  type RemoteStreamOptions,
} from '@deepseek-ai/dsh-api-gateway/client'
import { streamHandle } from '@deepseek-ai/dsh-remote-mock'
import type { SessionRemotes } from '../src/client/sessions/remotes.ts'
import { followSnapshot, pageThrough, emptyRevertFold } from './remote/history.client.ts'

const AVAILABLE_STREAM_CONNECTION = {
  generation: {
    getSnapshot: () => ({ id: 1, host: { home: '/h' } }),
    subscribe: () => () => {},
  },
}

/** Programmable-default workspace row (branded id, ISO-ish times). */
function fakeWorkspace(id: string, over: Partial<WorkspaceView> = {}): WorkspaceView {
  return {
    workspaceId: id as WorkspaceId,
    path: '/f/ws',
    title: 'ws',
    sessionIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  }
}

function addressSessionId(address: SessionAddress): SessionId {
  return address.kind === 'session' ? address.sessionId : address.childSessionId
}

export interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

/** Test-held settlement: the case decides when an RPC lands (history-pending injections etc.). */
export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * Successful generated Remote result for programmable domain fakes.
 * @param value - the value the Host answers with.
 * @returns the success branch of a Remote result.
 */
export function ok<T>(value: T): RemoteResult<T> {
  return { ok: true, value }
}

/**
 * Failed generated Remote result carrying the owner's declared failure.
 * @param error - the owner-declared failure.
 * @returns the failure branch of a Remote result.
 */
export function err<T>(error: RemoteFailure): RemoteResult<T> {
  return { ok: false, error }
}

type ValueStreamItem<F> =
  | { kind: 'frame'; value: F; delivered?: () => void }
  | { kind: 'end' }
  | { kind: 'fail'; error: unknown }

interface ValueStreamConn<F> {
  feed(item: ValueStreamItem<F>): void
}

interface OpenValueStream<F> {
  readonly values: AsyncGenerator<F>
  dispose(): void
}

/**
 * Commands Remote double: the generated face delivers the carrier's outcome, so
 * a test that programs nothing sees an empty catalog and an unmatched line.
 * @returns the Remote namespaces the session cluster calls.
 */
export type RuntimeRemotes = SessionRemotes & { readonly workspace: WorkspaceRemote }

export function fakeRemote(api = new FakeApiClient()): RuntimeRemotes {
  return api.sessionRemotes()
}

/** An observation stream this fake does not drive: iterating it fails loudly instead of hanging a test. */
// eslint-disable-next-line require-yield
async function* unavailableObservation(name: string): AsyncGenerator<never, void, undefined> {
  throw new Error(`session.${name} is unavailable in the fake API`)
}

export class FakeApiClient {
  /** Chronological call record: [method, payload]. */
  readonly calls: { method: string; payload: unknown }[] = []
  /** Session ids in physical follow-generation opening order. */
  readonly followStarts: SessionId[] = []

  // Programmable slots (defaults answer OK-empty); reassign per case.
  onList: (payload: unknown) => Promise<RemoteResult<{ items: never[] }>> = () => Promise.resolve(ok({ items: [] }))
  onSearch: (payload: unknown) => Promise<RemoteResult<{ items: SessionSearchItem[]; hasMore: boolean }>> =
    () => Promise.resolve(ok({ items: [], hasMore: false }))
  onRequestSnapshot: (payload: SessionRequestSnapshotRequest) => Promise<RemoteResult<SessionRequestSnapshotValue>> =
    payload => Promise.resolve(ok({
      capturedAt: 0,
      sessionId: payload.sessionId,
      provider: 'fixture',
      model: 'fixture',
      system: null,
      tools: [],
      messages: [],
      bodiesIncluded: false,
    }))
  onCreate: (payload: unknown) => Promise<RemoteResult<{ sessionId: SessionId }>> = () => Promise.resolve(ok({ sessionId: 'fk-new' as SessionId }))
  onSelectModel: (payload: SessionSelectModelRequest) => Promise<RemoteResult<SessionSelectModelValue>> =
    payload => Promise.resolve(ok({
      selected: {
        provider: payload.provider,
        model: payload.model,
        ...(payload.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: payload.reasoningEffort }),
      },
    }))
  onRename: (payload: unknown) => Promise<RemoteResult<{ title: string; seq: number }>> = () => Promise.resolve(ok({ title: 'fk-renamed', seq: 0 }))
  onFork: (payload: unknown) => Promise<RemoteResult<{ sessionId: SessionId }>> = () => Promise.resolve(ok({ sessionId: 'fk-fork' as SessionId }))
  onRevert: (payload: unknown) => Promise<RemoteResult<SessionRevertValue>> = () => Promise.resolve(ok({ accepted: true, revertedText: 'fk-reverted', revertedContent: [{ type: 'text', text: 'fk-reverted' }], revertedCount: 1 }))
  onRevertIterations: (payload: unknown) => Promise<RemoteResult<{ groups: readonly never[] }>> =
    () => Promise.resolve(ok({ groups: [] }))
  onRevertIterationRestore: (payload: unknown) => Promise<RemoteResult<{ accepted: true }>> =
    () => Promise.resolve(ok({ accepted: true as const }))
  onRevertRestore: (payload: unknown) => Promise<RemoteResult<{ accepted: true }>> = () => Promise.resolve(ok({ accepted: true }))
  onResolveFileConflict: (payload: unknown) => Promise<RemoteResult<{ accepted: true }>> = () => Promise.resolve(ok({ accepted: true }))
  onDelete: (payload: unknown) => Promise<RemoteResult<{ deleted: true }>> = () => Promise.resolve(ok({ deleted: true }))
  onExecutionState: (payload: unknown) => Promise<RemoteResult<SessionExecutionStateValue>> = () => Promise.resolve(ok({
    latch: 'idle',
    since: 0,
    source: 'host-latch',
    activeDescendants: 0,
    descendantsExact: true,
    pendingAsks: [],
  }))
  onDigest: (payload: unknown) => Promise<RemoteResult<SessionDigestValue>> = (payload) => {
    const sessionId = (payload as { readonly sessionId: SessionId }).sessionId
    return Promise.resolve(ok({
      sessionId,
      state: {
        latch: 'idle',
        since: 0,
        source: 'host-latch',
        activeDescendants: 0,
        descendantsExact: true,
        pendingAsks: [],
      },
      recentFailures: [],
      recentToolCalls: [],
      injectionIndex: [],
      subagentTree: [],
      pendingInteractions: [],
    }))
  }
  onHistory: (payload: { sessionId: SessionId; throughSeq?: number; beforeSeq?: number; maxMessages?: number })
  => Promise<RemoteResult<SessionPage & { readonly projections?: SessionProjectionBaseline }>> =
    () => Promise.resolve(ok({ records: [], hasMore: false, revert: emptyRevertFold() }))

  onPrompt: (payload: unknown) => Promise<RemoteResult<{ accepted: true }>> = () => Promise.resolve(ok({ accepted: true as const }))
  onAttachment: (payload: unknown) => Promise<RemoteResult<{ attachment: { attachmentId: never; mediaType: 'image/png'; bytes: number; width: number; height: number }; data: string }>> =
    () => Promise.resolve(ok({ attachment: { attachmentId: 'a' as never, mediaType: 'image/png', bytes: 1, width: 1, height: 1 }, data: 'AA==' }))
  onUpdateQueue: (payload: unknown) => Promise<RemoteResult<{ accepted: true }>> = () => Promise.resolve(ok({ accepted: true as const }))
  onCancel: (payload: unknown) => Promise<RemoteResult<{ accepted: true }>> = () => Promise.resolve(ok({ accepted: true as const }))
  onOpenWorkspacePath: (payload: unknown) => Promise<RemoteResult<{ opened: true }>> =
    () => Promise.resolve(ok({ opened: true as const }))

  private readonly followConns = new Map<SessionId, ValueStreamConn<SessionFollowFrame>[]>()
  private readonly controlConns: ValueStreamConn<SessionControlFrame>[] = []
  private readonly workspaceConns: ValueStreamConn<WorkspaceFollowFrame>[] = []
  /** Optional Host opening cursor override for stale-page and reconnect tests. */
  followCursor: number | undefined
  controlBaseline: SessionControlBaseline = {
    projections: {},
  }
  assistantStreamBaseline: SessionAssistantStreamBaseline = {
    revision: 0,
  }
  workspaceBaseline: Extract<WorkspaceFollowFrame, { type: 'baseline' }>['value'] = {
    items: [],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  }
  lastSearchSignal: AbortSignal | undefined

  onSubagentPrompt: (payload: unknown) => Promise<RemoteResult<SubagentPromptReceipt>>
    = () => Promise.resolve(ok({ messageId: 'fake-message' as MessageId }))

  onSubagentInterrupt: (payload: unknown) => Promise<RemoteResult<SubagentInterruptReceipt>>
    = () => Promise.resolve(ok({ accepted: true as const }))

  onWorkspaceCreate: (payload: unknown) => Promise<RemoteResult<{ workspace: WorkspaceView; created: boolean }>> =
    () => Promise.resolve(ok({ workspace: fakeWorkspace('fk-ws'), created: true }))

  onWorkspaceRename: (payload: unknown) => Promise<RemoteResult<{ workspace: WorkspaceView }>> =
    () => Promise.resolve(ok({ workspace: fakeWorkspace('fk-ws') }))

  onWorkspaceDelete: (payload: unknown) => Promise<RemoteResult<{ deleted: true }>> =
    () => Promise.resolve(ok({ deleted: true }))

  onWorkspaceInsertBefore: (payload: unknown) => Promise<RemoteResult<{ workspaceIds: WorkspaceId[] }>> =
    () => Promise.resolve(ok({ workspaceIds: [] }))

  onWorkspaceInsertSessionBefore: (payload: unknown) => Promise<RemoteResult<{ workspace: WorkspaceView }>> =
    () => Promise.resolve(ok({ workspace: fakeWorkspace('fk-ws') }))

  onWorkspaceArchiveSession: (payload: unknown) => Promise<RemoteResult<{ archivedSessionIds: SessionId[] }>> =
    payload => Promise.resolve(ok({ archivedSessionIds: [(payload as { sessionId: SessionId }).sessionId] }))
  onWorkspaceUnarchiveSession: (payload: unknown) => Promise<RemoteResult<{ archivedSessionIds: SessionId[] }>> =
    payload => Promise.resolve(ok({ archivedSessionIds: [(payload as { sessionId: SessionId }).sessionId] }))
  onWorkspaceMoveSession: (payload: unknown) => Promise<RemoteResult<void>> =
    () => Promise.resolve(ok(undefined))

  onWorkspacePinSession: (payload: unknown) => Promise<RemoteResult<{ readonly pinnedSessionIds: readonly SessionId[] }>> =
    () => Promise.resolve(ok({ pinnedSessionIds: [] }))

  onWorkspaceUnpinSession: (payload: unknown) => Promise<RemoteResult<{ readonly pinnedSessionIds: readonly SessionId[] }>> =
    () => Promise.resolve(ok({ pinnedSessionIds: [] }))

  /** Remote namespaces bound to this fake's programmable unary slots and stream pumps. */
  sessionRemotes(): RuntimeRemotes {
    return {
      $stream: <Item>(options: RemoteStreamOptions<Item>) => (
        new RemoteStream(AVAILABLE_STREAM_CONNECTION, options)
      ),
      commands: {
        execute: () => Promise.resolve({ ok: true, value: undefined }),
      },
      session: {
        canOpenWorkspacePath: () => Promise.resolve(ok(true)),
        initializeDefaultModel: () => Promise.resolve(ok(undefined)),
        verifyLog: () => Promise.resolve(ok({ ok: true, committedEventCount: 0, issues: [] })),
        repairLog: () => Promise.resolve(ok({ ok: true, committedEventCount: 0, repairs: [], issues: [] })),
        contextRepairPreview: () => Promise.reject(new Error('context repair preview is unavailable in the fake API')),
        contextRepairApply: () => Promise.reject(new Error('context repair apply is unavailable in the fake API')),
        list: payload => this.record('session.list', payload, this.onList(payload)),
        modelCatalog: () => Promise.resolve({
          ok: true,
          value: {
            default: { provider: 'fixture', model: 'fixture' },
            routableProviders: [],
            groups: [],
            failures: [],
          },
        }),
        search: (payload, signal) => {
          this.lastSearchSignal = signal
          return this.record('session.search', payload, this.onSearch(payload))
        },
        requestSnapshot: payload => this.record(
          'session.requestSnapshot',
          payload,
          this.onRequestSnapshot(payload),
        ),
        create: payload => this.record('session.create', payload, this.onCreate(payload)),
        selectModel: payload => this.record(
          'session.selectModel',
          payload,
          this.onSelectModel(payload),
        ),
        rename: payload => this.record('session.rename', payload, this.onRename(payload)),
        fork: payload => this.record('session.fork', payload, this.onFork(payload)),
        prompt: payload => this.record('session.prompt', payload, this.onPrompt(payload)),
        attachment: payload => this.record('session.attachment', payload, this.onAttachment(payload)),
        updateQueue: payload => this.record('session.updateQueue', payload, this.onUpdateQueue(payload)),
        cancel: payload => this.record('session.cancel', payload, this.onCancel(payload)),
        openWorkspacePath: payload => this.record(
          'session.openWorkspacePath',
          payload,
          this.onOpenWorkspacePath(payload),
        ),
        page: request => this.page(request),
        // `events` is the non-deprecated name of `page`; the Enpoi client still reads through `page`/`follow`.
        events: request => this.page(request),
        // Upstream's Remote read surface (state/wait/observe*) is not driven by this client: refuse loudly if a test reaches it.
        state: () => Promise.reject(new Error('session state is unavailable in the fake API')),
        wait: () => Promise.reject(new Error('session wait is unavailable in the fake API')),
        observeEvent: () => streamHandle(unavailableObservation('observeEvent')),
        observeProjections: () => streamHandle(unavailableObservation('observeProjections')),
        observeState: () => streamHandle(unavailableObservation('observeState')),
        projections: payload => this.record(
          'session.projections',
          payload,
          Promise.resolve(ok({ kind: 'sequenced' as const, asOfSeq: -1, values: {} })),
        ),
        follow: (request, signal) => streamHandle(this.openFollow(request, signal)),
        control: signal => streamHandle(this.openControl(signal)),
        revert: payload => this.record('session.revert', payload, this.onRevert(payload)),
        revertRestore: payload => this.record('session.revertRestore', payload, this.onRevertRestore(payload)),
        revertIterations: payload => this.record('session.revertIterations', payload, this.onRevertIterations(payload)),
        revertIterationRestore: payload => this.record('session.revertIterationRestore', payload, this.onRevertIterationRestore(payload)),
        resolveFileConflict: payload => this.record('session.resolveFileConflict', payload, this.onResolveFileConflict(payload)),
        delete: payload => this.record('session.delete', payload, this.onDelete(payload)),
        executionState: payload => this.record('session.executionState', payload, this.onExecutionState(payload)),
        digest: payload => this.record('session.digest', payload, this.onDigest(payload)),
        usage: payload => this.record('session.usage', payload, Promise.resolve(ok({
          sessionId: (payload as { sessionId: SessionId }).sessionId,
          cost: {
            available: false as const,
            reason: 'no-pricing-source' as const,
            detail: 'the fake exposes no pricing',
          },
        }))),
        workspacePathApplications: payload => this.record(
          'session.workspacePathApplications',
          payload,
          Promise.resolve(ok([])),
        ),
      },
      subagents: {
        prompt: request => this.record('subagents.prompt', request, this.onSubagentPrompt(request)),
        interruptByUser: childSessionId => this.record(
          'subagents.interruptByUser',
          { childSessionId },
          this.onSubagentInterrupt({ childSessionId }),
        ),
      },
      workspace: {
        list: () => Promise.resolve(ok({ items: [], archivedSessionIds: [], pinnedSessionIds: [] })),
        create: payload => this.record('workspace.create', payload, this.onWorkspaceCreate(payload)),
        adoptCwd: payload => this.record('workspace.adoptCwd', payload, this.onWorkspaceCreate(payload)),
        initializeDefault: () => Promise.resolve(ok(undefined)),
        rename: payload => this.record('workspace.rename', payload, this.onWorkspaceRename(payload)),
        delete: payload => this.record('workspace.delete', payload, this.onWorkspaceDelete(payload)),
        insertBefore: payload => this.record(
          'workspace.insertBefore',
          payload,
          this.onWorkspaceInsertBefore(payload),
        ),
        insertSessionBefore: payload => this.record(
          'workspace.insertSessionBefore',
          payload,
          this.onWorkspaceInsertSessionBefore(payload),
        ),
        archiveSession: payload => this.record(
          'workspace.archiveSession',
          payload,
          this.onWorkspaceArchiveSession(payload),
        ),
        unarchiveSession: payload => this.record(
          'workspace.unarchiveSession',
          payload,
          this.onWorkspaceUnarchiveSession(payload),
        ),
        moveSession: payload => this.record(
          'workspace.moveSession',
          payload,
          this.onWorkspaceMoveSession(payload),
        ),
        pinSession: payload => this.record(
          'workspace.pinSession',
          payload,
          this.onWorkspacePinSession(payload),
        ),
        unpinSession: payload => this.record(
          'workspace.unpinSession',
          payload,
          this.onWorkspaceUnpinSession(payload),
        ),
        follow: signal => streamHandle(this.openWorkspace(signal)),
      },
    }
  }

  /** Push one live Session event to every follower of that Session. */
  async pushFollow(
    sessionId: SessionId,
    frame: Exclude<SessionFollowFrame, { type: 'snapshot' }>,
  ): Promise<void> {
    await Promise.all([...(this.followConns.get(sessionId) ?? [])].map(conn => new Promise<void>((resolve) => {
      conn.feed({ kind: 'frame', value: frame, delivered: resolve })
    })))
  }

  /** Push one Host-wide control update. */
  pushControl(frame: Exclude<SessionControlFrame, { type: 'baseline' }>): void {
    for (const conn of [...this.controlConns]) conn.feed({ kind: 'frame', value: frame })
  }

  /** Push one Workspace projection increment. */
  pushWorkspace(frame: Exclude<WorkspaceFollowFrame, { type: 'baseline' }>): void {
    for (const conn of [...this.workspaceConns]) conn.feed({ kind: 'frame', value: frame })
  }

  /** End (clean close) or fail (throw) every open stream — reconnect-path material. */
  endStreams(): void {
    for (const conns of this.followConns.values()) {
      for (const conn of [...conns]) conn.feed({ kind: 'end' })
    }
    for (const conn of [...this.controlConns]) conn.feed({ kind: 'end' })
    for (const conn of [...this.workspaceConns]) conn.feed({ kind: 'end' })
  }

  failStreams(error: unknown): void {
    for (const conns of this.followConns.values()) {
      for (const conn of [...conns]) conn.feed({ kind: 'fail', error })
    }
    for (const conn of [...this.controlConns]) conn.feed({ kind: 'fail', error })
    for (const conn of [...this.workspaceConns]) conn.feed({ kind: 'fail', error })
  }

  callsOf(method: string): unknown[] {
    return this.calls.filter(c => c.method === method).map(c => c.payload)
  }

  /** Number of currently attached journal generations for one Session. */
  activeFollows(sessionId: SessionId): number {
    return this.followConns.get(sessionId)?.length ?? 0
  }

  private record<T>(method: string, payload: unknown, response: Promise<T>): Promise<T> {
    this.calls.push({ method, payload })
    return response
  }

  private page(request: SessionPageRequest): Promise<RemoteResult<SessionEventsPage>> {
    return this.fetchPage(request)
  }

  private async fetchPage(
    request: SessionPageRequest,
    response?: Promise<RemoteResult<SessionPage>>,
  ): Promise<RemoteResult<SessionEventsPage>> {
    const sessionId = addressSessionId(request.address)
    const payload = request.address.kind === 'session'
      ? {
        sessionId,
        throughSeq: request.throughSeq,
        ...request.beforeSeq === undefined ? {} : { beforeSeq: request.beforeSeq },
        ...request.maxMessages === undefined ? {} : { maxMessages: request.maxMessages },
      }
      : {
        parentSessionId: request.address.parentSessionId,
        childSessionId: request.address.childSessionId,
        mode: request.address.mode,
        throughSeq: request.throughSeq,
        ...request.beforeSeq === undefined ? {} : { beforeSeq: request.beforeSeq },
        ...request.maxMessages === undefined ? {} : { maxMessages: request.maxMessages },
      }
    const method = request.address.kind === 'session' ? 'session.history' : 'subagent.history'
    const result = await this.record(method, payload, response ?? this.onHistory({
      sessionId,
      ...request.throughSeq === undefined ? {} : { throughSeq: request.throughSeq },
      ...request.beforeSeq === undefined ? {} : { beforeSeq: request.beforeSeq },
      ...request.maxMessages === undefined ? {} : { maxMessages: request.maxMessages },
    }))
    if (!result.ok) return result
    return {
      ok: true,
      value: pageThrough(
        result.value,
        request.throughSeq ?? result.value.records.at(-1)?.event.seq ?? -1,
      ),
    }
  }

  private async *openFollow(
    request: SessionFollowRequest,
    signal: AbortSignal = new AbortController().signal,
  ): AsyncGenerator<SessionFollowFrame> {
    const sessionId = addressSessionId(request.address)
    this.followStarts.push(sessionId)
    this.calls.push({ method: 'session.follow', payload: request })
    const conns = this.followConns.get(sessionId) ?? []
    if (!this.followConns.has(sessionId)) this.followConns.set(sessionId, conns)
    const stream = this.openValueStream(conns, signal)
    try {
      const response = await this.onHistory({
        sessionId,
        maxMessages: request.maxMessages ?? 50,
      })
      if (!response.ok) throw response.error
      const page = response.value
      yield followSnapshot(page, request, this.followCursor, this.assistantStreamBaseline)
      yield* stream.values
    } finally {
      stream.dispose()
    }
  }

  private async *openControl(
    signal: AbortSignal = new AbortController().signal,
  ): AsyncGenerator<SessionControlFrame> {
    const stream = this.openValueStream(this.controlConns, signal)
    try {
      yield { type: 'baseline', value: this.controlBaseline }
      yield* stream.values
    } finally {
      stream.dispose()
    }
  }

  private async *openWorkspace(
    signal: AbortSignal = new AbortController().signal,
  ): AsyncGenerator<WorkspaceFollowFrame> {
    const stream = this.openValueStream(this.workspaceConns, signal)
    try {
      yield { type: 'baseline', value: this.workspaceBaseline }
      yield* stream.values
    } finally {
      stream.dispose()
    }
  }

  private openValueStream<F>(
    registry: ValueStreamConn<F>[],
    signal: AbortSignal,
  ): OpenValueStream<F> {
    const inbox: ValueStreamItem<F>[] = []
    let wake: (() => void) | null = null
    let inFlightDelivered: (() => void) | undefined
    let disposed = false
    const conn: ValueStreamConn<F> = {
      feed: (item) => {
        inbox.push(item)
        wake?.()
      },
    }
    registry.push(conn)
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      inFlightDelivered?.()
      for (const item of inbox) {
        if (item.kind === 'frame') item.delivered?.()
      }
      const index = registry.indexOf(conn)
      if (index >= 0) registry.splice(index, 1)
      wake?.()
    }
    const values = (async function* (): AsyncGenerator<F> {
      try {
        while (!signal.aborted && !disposed) {
          while (inbox.length > 0) {
            const item = inbox.shift() as ValueStreamItem<F>
            if (item.kind === 'end') return
            if (item.kind === 'fail') throw item.error
            inFlightDelivered = item.delivered
            yield item.value
            inFlightDelivered?.()
            inFlightDelivered = undefined
          }
          await new Promise<void>((resolve) => {
            wake = resolve
            signal.addEventListener('abort', () => { resolve() }, { once: true })
          })
          wake = null
        }
      } finally {
        dispose()
      }
    })()
    return { values, dispose }
  }

}
