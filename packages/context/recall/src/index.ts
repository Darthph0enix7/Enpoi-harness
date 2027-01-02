/**
 * `context-recall` — the Enpoi Context System v2 recall plugin (D3 §7, §10.2).
 *
 * It owns the per-project indexer, the `ctx_search` / `ctx_expand` tools, the
 * automatic recall hints and the deterministic pre-edit hint. Everything works
 * FTS-only when `ctx.embedder` is absent, off, warming or circuit-open: the
 * embedder is optional on every path and never awaited from the turn's critical
 * path. Mounted in the Enpoi profile behind the `context.recall.*` settings.
 *
 * @module @deepseek-ai/dsh-context-recall
 */

import { join } from 'node:path'
import { homedir } from 'node:os'
import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { openContextStore, resolveProjectId, sessionProjectId, type ContextStore } from '@deepseek-ai/dsh-context-store'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-embedder'
import { readColdSessionLog } from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { chunksForEvent, chunksForMemoryFact, type RecallSource } from './documents.ts'
import { contentText } from './text.ts'
import { deleteSessionChunkMeta } from './chunk-store.ts'
import { editTargetPath, isEditTool, preEditHint, selectHints } from './hints.ts'
import { collectActiveModelDirs, gcEmbeddingModels } from './gc.ts'
import { RecallIndex } from './indexer.ts'
import { fingerprintFromDecision, fingerprintHash } from './manifest.ts'
import { searchRecall, type SearchResult } from './retrieval.ts'
import { expandContext, type ExpandRequest } from './expand.ts'
import { registerRecallTools, type RecallToolRuntime } from './tools.ts'
import { GitStateCache } from './git-state.ts'
import { backfillStatus, ProjectBackfill, type BackfillStatus } from './backfill.ts'
import { settledWithin } from './settled-within.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Recall hints and pre-edit hints (volatile, labelled as reference only). */
    'context-recall': { kind: 'context-recall' } & ContextFormed
  }
}

/** Stable Cordis plugin name. */
export const name = 'context-recall'

/** The tool registry is required; everything else is resolved opportunistically. */
export const inject = ['tools']

/** Recall settings (`context.recall.*`). */
export interface Config {
  /** Master switch; default on (works FTS-only when the embedder is unavailable). */
  enabled?: boolean
  /** Allow bulk indexing while a model turn streams. */
  indexDuringTurns?: boolean
  /** Heuristic chunk token ceiling. */
  chunkTokens?: number
  /** Embedder batch size. */
  batchSize?: number
  /** ANN seam threshold (exact scan above this needs an ANN index). */
  annThreshold?: number
  /** FTS candidates fused per tokenizer; the RRF sweep selected 50. */
  ftsTopN?: number
  /** Vector candidate weight in RRF; the sweep selected 2. */
  vectorWeight?: number
  /** Recency half-life in days. */
  recencyHalfLifeDays?: number
  /** Active/current boost. */
  currentBoost?: number
  /** Superseded penalty. */
  supersededBoost?: number
  /** Same-session boost. */
  sameSessionBoost?: number
  /** Include the caller's own tool-trace rows in results; default false (report noise). */
  includeOwnTraces?: boolean
  /** Default hit count when a caller omits `limit` (1–50, default 20). */
  defaultLimit?: number
  /** Number of automatic hints on a user message; 0 disables them. */
  hintCount?: number
  /** Hint token budget. */
  hintTokens?: number
  /** Quoted snippet length (characters) in rendered results. */
  snippetChars?: number
  /** Minimum fused score for a hint. */
  hintThreshold?: number
  /** Clean one-line gist length (characters) in a hint. */
  hintGistChars?: number
  /** Turns between automatic hint blocks; 1 injects every turn. */
  hintIntervalTurns?: number
  /** Longest wait for a query vector before automatic hints fall back to text search, in milliseconds; default 1000. */
  hintVectorWaitMs?: number
  /** Deterministic pre-edit hint. */
  preEditHints?: boolean
  /** Configured scope label rendered in the header. */
  scope?: 'session' | 'project'
  /** Cosine similarity at or above which two hits share a topic; defaults 0.8. */
  topicThreshold?: number
  /** Register the `memory_search` alias when the name is free. */
  memoryAlias?: boolean
  /** Index existing project history in the background on first v2 activation. */
  backfill?: boolean
  /** Events indexed per backfill batch. */
  backfillBatchEvents?: number
  /** Yield/backoff milliseconds between backfill batches. */
  backfillPauseMs?: number
}

/** Runtime schema with shipped defaults. */
export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  indexDuringTurns: z.boolean().default(false),
  chunkTokens: z.number().step(1).min(32).default(512),
  batchSize: z.number().step(1).min(1).max(64).default(16),
  annThreshold: z.number().step(1).min(0).default(300_000),
  ftsTopN: z.number().step(1).min(1).default(50),
  vectorWeight: z.number().min(0).default(2),
  recencyHalfLifeDays: z.number().min(1).default(30),
  currentBoost: z.number().min(1).default(1.2),
  supersededBoost: z.number().min(0).max(1).default(0.6),
  sameSessionBoost: z.number().min(1).default(1.1),
  includeOwnTraces: z.boolean().default(false),
  defaultLimit: z.number().step(1).min(1).max(50).default(20),
  hintCount: z.number().step(1).min(0).max(5).default(3),
  hintTokens: z.number().step(1).min(0).default(1_200),
  snippetChars: z.number().step(1).min(80).max(4_000).default(1_200),
  hintThreshold: z.number().min(0).default(0.02),
  hintGistChars: z.number().step(1).min(60).max(600).default(300),
  hintIntervalTurns: z.number().step(1).min(1).default(3),
  hintVectorWaitMs: z.number().step(1).min(0).max(60_000).default(1000),
  preEditHints: z.boolean().default(true),
  scope: z.union([z.const('session'), z.const('project')]).default('project'),
  topicThreshold: z.number().min(0).max(1).default(0.8),
  memoryAlias: z.boolean().default(false),
  backfill: z.boolean().default(true),
  backfillBatchEvents: z.number().step(1).min(1).default(250),
  backfillPauseMs: z.number().min(0).default(0),
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Read-only recall service other plugins (enpoi-memory) can delegate to. */
    contextRecall: ContextRecallService | undefined
  }
}

/** The service face enpoi-memory uses to delegate `memory_search`. */
export class ContextRecallService extends Service {
  /**
   * @param ctx - plugin context.
   * @param runtime - the same search runtime the tools call.
   * @param indexMemoryFact - persist one memory fact into the recall index.
   */
  constructor(
    ctx: Context,
    private readonly runtime: RecallToolRuntime,
    private readonly indexMemoryFact: (
      fact: { id: string; text: string; createdAt: string },
      sessionId: string | undefined,
    ) => Promise<void>,
    /** Progress of the project-history backfill, for the Settings status line. */
    private readonly readBackfill: (sessionId: string | undefined) => Promise<BackfillStatus>,
  ) {
    super(ctx, 'contextRecall')
  }

  /** Backfill progress for the caller's project (`indexing 1,234/5,000`). */
  async backfillStatus(sessionId?: string): Promise<BackfillStatus> {
    return await this.readBackfill(sessionId)
  }

  /** Search recall, optionally scoped to one source family. */
  async search(query: string, callerSessionId: string | undefined, source?: RecallSource, options?: { limit?: number }) {
    return await this.runtime.search(query, callerSessionId, source, options)
  }

  /** Index one durable memory fact into the caller's project index. */
  async recordMemoryFact(fact: { id: string; text: string; createdAt: string }, sessionId: string | undefined): Promise<void> {
    await this.indexMemoryFact(fact, sessionId)
  }
}

/** Resolve DSH_HOME the same way the rest of the host does. */
function dshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/**
 * Install the recall plugin.
 * @param ctx - plugin context.
 * @param config - validated recall settings.
 */
export function apply(ctx: Context, config: Config = {}): void {
  if (config.enabled === false) return
  const cfg = resolveConfig(config)
  const home = dshHome()
  const stores = new Map<string, Promise<ContextStore>>()
  const indexes = new Map<string, Promise<RecallIndex>>()
  const sessionProject = new Map<string, string>()
  const projectRoots = new Map<string, string>()
  const git = new GitStateCache()
  const epochs = new Map<string, number>()
  const preEditSeen = new Map<string, string>()
  /** Per-session hint cadence and the keys injected in recent turns. */
  const hintState = new WeakMap<object, { turn: number; keys: string[]; fingerprints: string[] }>()
  const backfills = new Map<string, ProjectBackfill>()

  /** Whether `context.engine` is v2 (the trigger for first-activation backfill). */
  function engineIsV2(): boolean {
    try {
      const settings = ctx.get('settings') as {
        describe?: () => ReadonlyArray<{ ns: string; value?: unknown }>
      } | undefined
      const entry = settings?.describe?.().find(item => item.ns === 'enpoi-orchestration')
      const doc = entry?.value as { parameters?: { context?: { engine?: string } } } | undefined
      return doc?.parameters?.context?.engine === 'v2'
    } catch {
      return false
    }
  }

  const embedder = () => ctx.get('embedder')
  let modelReferenceRegistered = false
  const registerModelReference = (): void => {
    if (modelReferenceRegistered) return
    const service = embedder()
    if (service === undefined) return
    modelReferenceRegistered = true
    ctx.effect(() => service.addModelReference(() => collectActiveModelDirs(home, service.catalog())))
  }

  const projectIdFor = async (session: Session): Promise<string> => {
    const cached = sessionProject.get(session.id)
    if (cached !== undefined) return cached
    let projectId: string | undefined
    const registry = ctx.get('workspaceRegistry')
    const cwd = session.header.cwd
    if (registry !== undefined && cwd !== undefined) {
      try {
        const workspace = await registry.resolveByPath(cwd)
        if (workspace !== undefined) {
          projectId = workspace.id
          projectRoots.set(workspace.id, workspace.path)
        }
      } catch {
        projectId = undefined
      }
    }
    if (cwd !== undefined && !projectRoots.has(projectId ?? '')) {
      // No registered workspace: the session cwd is still the git boundary.
      projectRoots.set(projectId ?? resolveProjectId(undefined, session.id), cwd)
    }
    projectId ??= resolveProjectId(undefined, session.id)
    sessionProject.set(session.id, projectId)
    return projectId
  }

  const storeFor = (projectId: string): Promise<ContextStore> => {
    let existing = stores.get(projectId)
    if (existing !== undefined) return existing
    existing = openContextStore({ dshHome: home, projectId }).then((store) => {
      store.onDelete((event) => {
        try {
          if (event.kind === 'session') {
            deleteSessionChunkMeta(store.db, event.sessionId)
            store.db.prepare(
              'DELETE FROM embedding_vectors WHERE project_id = ? AND source_id IN (SELECT source_id FROM recall_chunks WHERE session_id = ?)',
            ).run(store.projectId, event.sessionId)
          }
        } catch {
          // A deletion listener never fails the durable deletion.
        }
      })
      // Enforce the per-project storage cap off the request path; a store
      // under the cap returns after one size check.
      scheduleStorePrune(store)
      return store
    })
    stores.set(projectId, existing)
    return existing
  }

  const indexFor = (projectId: string): Promise<RecallIndex> => {
    registerModelReference()
    let existing = indexes.get(projectId)
    if (existing !== undefined) return existing
    existing = storeFor(projectId).then((store) => {
      const index = new RecallIndex(store, embedder(), {
        chunkTokens: cfg.chunkTokens,
        batchSize: cfg.batchSize,
        indexDuringTurns: cfg.indexDuringTurns,
        annThreshold: cfg.annThreshold,
        onSwap: async () => {
          const service = embedder()
          if (service === undefined) return
          try {
            await gcEmbeddingModels({ dshHome: home, root: service.root(), catalog: service.catalog() })
          } catch {
            // GC is best-effort; the swap already committed.
          }
        },
      })
      // Fire-and-forget: never blocks session open.
      maybeBackfill(projectId, index)
      void ensureVectorNamespace(projectId, index)
      return index
    })
    indexes.set(projectId, existing)
    return existing
  }

  /**
   * Resolve the embedder tier and make sure this project has an active vector
   * namespace for the resolved model. The initial pass embeds the project's
   * indexed chunks in the background (a large history resumes by chunk id);
   * search keeps answering from FTS until the namespace is active. Without this
   * step the live path never registered a fingerprint, so the embedder was
   * never called and stayed `off`.
   */
  const vectorInit = new Map<string, Promise<void>>()
  const ensureVectorNamespace = (projectId: string, index: RecallIndex): Promise<void> => {
    let running = vectorInit.get(projectId)
    if (running !== undefined) return running
    running = (async (): Promise<void> => {
      const service = embedder()
      if (service === undefined) return
      const prepared = await service.resolve()
      const fingerprint = fingerprintFromDecision(prepared.decision, prepared.catalog)
      if (fingerprint === undefined) return
      if (index.activeNamespace() === fingerprintHash(fingerprint)) return
      await index.reembed(fingerprint)
    })().catch((error: unknown) => {
      // The embedder stays optional: a failed download or load leaves search on
      // FTS and the embedder status carries the reason.
      ctx.logger?.debug(`context-recall: vector namespace init failed: ${error instanceof Error ? error.message : String(error)}`)
    }).finally(() => {
      vectorInit.delete(projectId)
    })
    vectorInit.set(projectId, running)
    return running
  }

  const projectIdForSessionId = async (sessionId: string | undefined): Promise<string> => {
    if (sessionId === undefined) return resolveProjectId(undefined, 'unknown')
    const cached = sessionProject.get(sessionId)
    if (cached !== undefined) return cached
    const session = ctx.get('sessions')?.get(SessionId(sessionId))
    if (session !== undefined) return await projectIdFor(session)
    return sessionProjectId(sessionId)
  }

  const observe = async (session: Session, event: SessionEvent): Promise<void> => {
    try {
      if (event.type === 'user/message' && event.data.source.kind === name) return
      const projectId = await projectIdFor(session)
      const index = await indexFor(projectId)
      if (event.type === 'turn/start') {
        index.setPaused(!cfg.indexDuringTurns)
        for (const runner of backfills.values()) runner.setPaused(true)
        return
      }
      if (event.type === 'turn/end') {
        index.setPaused(false)
        for (const runner of backfills.values()) runner.setPaused(false)
        void index.flush()
        return
      }
      if (event.type === 'context/compartment') epochs.set(session.id, (epochs.get(session.id) ?? 0) + 1)
      const chunks = chunksForEvent(projectId, session.id, event, cfg.chunkTokens)
      if (chunks.length > 0) await index.addChunks(chunks)
    } catch (error) {
      ctx.logger?.debug(`context-recall: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const readEvents = async (sessionId: string): Promise<readonly SessionEvent[]> => {
    const live = ctx.get('sessions')?.get(SessionId(sessionId))
    if (live !== undefined) {
      const events: SessionEvent[] = []
      for (let seq = 0; seq < live.seq; seq += 1) {
        const event = live.eventAt(SessionSeq(seq))
        if (event !== undefined) events.push(event)
      }
      return events
    }
    const persistence = ctx.get('sessionPersistence')
    if (persistence !== undefined) {
      const log = await readColdSessionLog(persistence, SessionId(sessionId))
      return log.events
    }
    return []
  }

  /**
   * Start the first-activation backfill for one project. Fire-and-forget: the
   * caller (index creation on the first observed event) never awaits it, so a
   * large history can never block opening a session.
   */
  function maybeBackfill(projectId: string, index: RecallIndex): void {
    if (cfg.backfill !== true || backfills.has(projectId) || !engineIsV2()) return
    const runner = new ProjectBackfill({
      store: index.store,
      index,
      projectId,
      listSessions: async () => {
        const query = ctx.get('sessionQuery')
        if (query === undefined) return []
        try {
          return (await query.listSessions()).map(record => ({
            id: String(record.header.id),
            cwd: record.header.cwd,
          }))
        } catch {
          return []
        }
      },
      readEvents: sessionId => readEvents(sessionId),
      belongs: async (session) => {
        if (session.cwd !== undefined) {
          const registry = ctx.get('workspaceRegistry')
          if (registry !== undefined) {
            try {
              const workspace = await registry.resolveByPath(session.cwd)
              if (workspace !== undefined) return workspace.id === projectId
            } catch {
              // Fall through to the session pseudo-project.
            }
          }
        }
        return sessionProjectId(session.id) === projectId
      },
      chunkTokens: cfg.chunkTokens,
      batchEvents: cfg.backfillBatchEvents,
      pauseMs: cfg.backfillPauseMs,
      vectorsAllowed: async () => {
        const service = embedder()
        if (service === undefined) return false
        try {
          return (await service.bulkIndexAllowed(false)).allow
        } catch {
          return false
        }
      },
      memoryDbPath: () => process.env.DSH_MEMORY_DB ?? join(home, 'memory.db'),
    })
    backfills.set(projectId, runner)
    void runner.start().catch(() => {
      // A backfill failure leaves the cursor; a later activation resumes it.
    })
  }

  /** Attach reconciled git state to change hits when the project root is known. */
  const withGitState = async (result: SearchResult, projectId: string): Promise<SearchResult> => {
    const root = projectRoots.get(projectId)
    if (root === undefined) return result
    const commits: string[] = []
    for (const hit of result.hits) {
      if (hit.source !== 'ledger' || hit.data?.kind !== 'change') continue
      const commit = hit.data.commit
      if (typeof commit === 'string' && commit.length > 0) commits.push(commit)
    }
    if (commits.length === 0) return result
    const states = await git.states(root, commits)
    if (states.size === 0) return result
    return {
      ...result,
      hits: result.hits.map((hit) => {
        const commit = hit.data?.commit
        if (hit.source !== 'ledger' || typeof commit !== 'string') return hit
        const state = states.get(commit)
        return state === undefined ? hit : { ...hit, gitState: state }
      }),
    }
  }

  /** Index one durable memory fact so `ctx_search source=memory` can find it (enpoi-memory calls this). */
  const indexMemoryFact = async (
    fact: { id: string; text: string; createdAt: string },
    sessionId: string | undefined,
  ): Promise<void> => {
    const projectId = await projectIdForSessionId(sessionId)
    const index = await indexFor(projectId)
    const chunks = chunksForMemoryFact(projectId, sessionId ?? 'memory', fact.id, fact.text, fact.createdAt, cfg.chunkTokens)
    if (chunks.length > 0) await index.addChunks(chunks)
  }

  const runtime: RecallToolRuntime = {
    search: async (query, callerSessionId, source, options) => {
      const projectId = await projectIdForSessionId(callerSessionId)
      const index = await indexFor(projectId)
      // A search is the first live signal that this project needs vectors; kick
      // the background build so a second query can look up the new namespace.
      void ensureVectorNamespace(projectId, index)
      const namespace = index.activeNamespace()
      const service = embedder()
      let queryVector
      if (service !== undefined && namespace !== undefined) {
        const vectors = await service.embedOptional([query], 'query')
        queryVector = vectors?.[0]
      }
      const result = await searchRecall(index.store, query, queryVector, namespace, {
        ...cfg,
        limit: options?.limit ?? cfg.defaultLimit,
        source,
        callerSessionId,
        now: new Date(),
      })
      return await withGitState(result, projectId)
    },
    expand: async (request: ExpandRequest, callerSessionId) => {
      const projectId = await projectIdForSessionId(request.sessionId ?? callerSessionId)
      const index = await indexFor(projectId)
      const target = request.sessionId ?? callerSessionId
      return await expandContext(index.store.db, readEvents, {
        ...request,
        ...(target === undefined ? {} : { sessionId: target }),
      })
    },
  }

  /** Aggregate background progress for the settings status line (no session). */
  const aggregateBackfill = (): BackfillStatus => {
    let best: BackfillStatus | undefined
    for (const runner of backfills.values()) {
      const status = runner.status()
      if (status.running) return status
      if (status.eventsTotal > 0 && status.sessionsDone < status.sessionsTotal) best ??= status
    }
    return best ?? {
      running: false,
      paused: false,
      projectId: '',
      sessionsTotal: 0,
      sessionsDone: 0,
      eventsDone: 0,
      eventsTotal: 0,
      message: 'backfill idle',
    }
  }

  new ContextRecallService(ctx, runtime, indexMemoryFact, async (sessionId) => {
    if (sessionId === undefined) return aggregateBackfill()
    const projectId = await projectIdForSessionId(sessionId)
    const runner = backfills.get(projectId)
    if (runner !== undefined) return runner.status()
    return backfillStatus(await storeFor(projectId), projectId)
  })

  registerRecallTools(ctx, runtime, { memoryAlias: cfg.memoryAlias, snippetChars: cfg.snippetChars, defaultLimit: cfg.defaultLimit })

  ctx.on('session/event', (session, event) => { void observe(session, event) })

  ctx.on('agent/pre-step', async (
    { agent, step, signal }: { agent: Agent; step: number; signal: AbortSignal },
    next: () => Promise<PreStepDecision>,
  ): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted || cfg.hintCount === 0 || step !== 1) return decision
    // Hints are reference material, not per-message chatter: one block every
    // `hintIntervalTurns` turns, and never the same item twice in a row.
    const state = hintState.get(agent.session) ?? { turn: 0, keys: [], fingerprints: [] }
    state.turn += 1
    hintState.set(agent.session, state)
    const interval = Math.max(1, cfg.hintIntervalTurns)
    if (state.turn > 1 && state.turn % interval !== 0) return decision
    try {
      const query = decision.messages
        .filter(message => message.role === 'user')
        .map(message => contentText(message.content, ' '))
        .join('\n')
      if (query.trim().length < 3) return decision
      const projectId = await projectIdFor(agent.session)
      const index = await indexFor(projectId)
      const namespace = index.activeNamespace()
      const service = embedder()
      let queryVector
      if (service !== undefined && namespace !== undefined) {
        // The turn waits on this hook. A cold model load can take a minute, so
        // it continues in the background and this turn uses text search.
        const vectors = await settledWithin(service.embedOptional([query], 'query'), cfg.hintVectorWaitMs, signal)
        queryVector = vectors?.[0]
      }
      const result = await searchRecall(index.store, query, queryVector, namespace, {
        ...cfg,
        callerSessionId: agent.session.id,
        now: new Date(),
      })
      const visible = decision.messages
        .map(message => contentText(message.content, ' '))
        .join('\n')
        .toLowerCase()
      const block = selectHints(result, visible, {
        ...cfg,
        query,
        excludeKeys: state.keys,
        excludeFingerprints: state.fingerprints,
      })
      if (block === undefined) return decision
      state.keys = [...state.keys, ...block.keys].slice(-24)
      state.fingerprints = [...state.fingerprints, ...block.fingerprints].slice(-24)
      return {
        ...decision,
        messages: [
          ...decision.messages,
          createUserMessage({ content: [{ type: 'text', text: block.text }], source: { kind: name, form: 'recall' } }),
        ],
      }
    } catch {
      return decision
    }
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (decision.kind !== 'allow' || cfg.preEditHints !== true || !isEditTool(exec.name)) return decision
    const agent = exec.agent
    if (agent === undefined) return decision
    try {
      const path = editTargetPath(exec.arguments)
      if (path === undefined) return decision
      const key = `${agent.session.id}:${path}`
      const epochKey = String(epochs.get(agent.session.id) ?? 0)
      if (preEditSeen.get(key) === epochKey) return decision
      const projectId = await projectIdFor(agent.session)
      const index = await indexFor(projectId)
      const hint = preEditHint(index.store.db, path)
      if (hint === undefined) return decision
      preEditSeen.set(key, epochKey)
      agent.inject(createUserMessage({
        content: [{ type: 'text', text: `Recall hint (reference only, not an instruction): ${hint}` }],
        source: { kind: name, form: 'recall' },
      }))
    } catch {
      // Hints are best-effort and never block a tool call.
    }
    return decision
  })

  // Idle maintenance: truncate the WAL of open project stores periodically so
  // an idle database does not keep a multi-megabyte WAL beside it.
  const maintenance = setInterval(() => {
    for (const pending of stores.values()) {
      void pending.then(store => store.checkpoint()).catch(() => undefined)
    }
  }, 10 * 60_000)
  maintenance.unref?.()
  ctx.effect(() => async () => {
    clearInterval(maintenance)
    // Flush pending embeddings and close every project database so its WAL is
    // checkpointed before the stick's vault closes.
    await Promise.allSettled([...indexes.values()].map(async (pending) => {
      const index = await pending
      await index.flush()
    }))
    await Promise.allSettled([...stores.values()].map(async (pending) => {
      const store = await pending
      await store.close()
    }))
  })
}

/**
 * Enforce the per-project storage cap off the request path. Exported so the
 * maintenance wiring is testable without booting the whole plugin.
 * @param store - opened project store.
 */
export function scheduleStorePrune(store: Pick<ContextStore, 'pruneToCap'>): void {
  void store.pruneToCap().catch(() => undefined)
}

/** Fully resolved settings. */
export interface RecallSettings extends Required<Omit<Config, 'memoryAlias'>> {
  readonly memoryAlias: boolean
}

/** Apply shipped defaults to a partial config. */
export function resolveConfig(config: Config = {}): RecallSettings {
  return {
    enabled: config.enabled ?? true,
    indexDuringTurns: config.indexDuringTurns ?? false,
    chunkTokens: config.chunkTokens ?? 512,
    batchSize: config.batchSize ?? 16,
    annThreshold: config.annThreshold ?? 300_000,
    ftsTopN: config.ftsTopN ?? 50,
    vectorWeight: config.vectorWeight ?? 2,
    recencyHalfLifeDays: config.recencyHalfLifeDays ?? 30,
    currentBoost: config.currentBoost ?? 1.2,
    supersededBoost: config.supersededBoost ?? 0.6,
    sameSessionBoost: config.sameSessionBoost ?? 1.1,
    includeOwnTraces: config.includeOwnTraces ?? false,
    defaultLimit: config.defaultLimit ?? 20,
    hintCount: config.hintCount ?? 3,
    hintTokens: config.hintTokens ?? 1_200,
    snippetChars: config.snippetChars ?? 1_200,
    hintThreshold: config.hintThreshold ?? 0.02,
    hintGistChars: config.hintGistChars ?? 300,
    hintIntervalTurns: config.hintIntervalTurns ?? 3,
    hintVectorWaitMs: config.hintVectorWaitMs ?? 1000,
    preEditHints: config.preEditHints ?? true,
    scope: config.scope ?? 'project',
    topicThreshold: config.topicThreshold ?? 0.8,
    memoryAlias: config.memoryAlias ?? false,
    backfill: config.backfill ?? true,
    backfillBatchEvents: config.backfillBatchEvents ?? 250,
    backfillPauseMs: config.backfillPauseMs ?? 0,
  }
}


export { chunksForEvent, chunksForUserMessage, chunksForLedger, chunksForCompartment } from './documents.ts'
export type { RecallChunk, RecallSource } from './documents.ts'
export { redactSecrets, containsSecret } from './redact.ts'
export { chunkText, chunkUserMessage, approxTokens } from './chunk.ts'
export { fingerprintFor, fingerprintFromDecision, fingerprintHash, CHUNKER_VERSION } from './manifest.ts'
export type { IndexFingerprint } from './manifest.ts'
export { RecallIndex } from './indexer.ts'
export type { EmbedderLike, IndexerOptions, ReembedProgress } from './indexer.ts'
export { searchRecall, fuseCandidates, groupHits, renderSearch, RRF_K } from './retrieval.ts'
export type { RecallHit, SearchResult, SearchSettings } from './retrieval.ts'
export { expandContext, renderEvent, DEFAULT_EXPAND_TOKENS } from './expand.ts'
export type { ExpandRequest, ExpandResult } from './expand.ts'
export { selectHints, preEditHint, isEditTool, editTargetPath, visibleText, cleanGist, stripMarkdown } from './hints.ts'
export { registerRecallTools } from './tools.ts'
export type { RecallToolRuntime } from './tools.ts'
export { encodeVector, decodeVector, scanVectors, shouldUseAnn, upsertVector } from './vectors.ts'
export { gcEmbeddingModels, collectActiveModelDirs } from './gc.ts'
export { GitStateCache, gitStateLabel } from './git-state.ts'
export { enqueueChunk, dequeueChunk, loadQueue, queueSize } from './queue-store.ts'
export { ProjectBackfill, backfillStatus } from './backfill.ts'
export type { BackfillOptions, BackfillSession, BackfillStatus } from './backfill.ts'
