/**
 * Reactive cache for every Context System setting the owner edits in
 * Settings → Context.
 *
 * The engine, budget, Keeper route, summariser seat, board and the background
 * orchestration groups live in the shared `enpoi-orchestration` document
 * (`parameters.*` and `personas.compaction` — the same paths compaction reads
 * per model step). The embedder tier is the loader entry's own
 * `context.embeddings` namespace, and the automatic recall hints are the
 * `context.recall` entry namespace. Every write is one revision-fenced
 * `settings.mutate` leaf (or group), re-read on conflict, so a concurrent edit
 * in the TUI or another browser is merged instead of clobbered. Reads share the
 * package's coalesced describe.
 */
import { createDescribeFence, readSettingsNamespaces, type EnpoiNamespaceView } from './settings-refresh.ts'

/** Embedding tier values the embedder service accepts. */
export type ContextEmbeddingTier = 'auto' | 'off' | 'light' | 'standard' | 'quality'

/** Window whose soft limit anchors the editable curve point. */
export const SOFT_ANCHOR_WINDOW = 1_048_576

/** Bounds of the editable soft limit (1% … 100% of the anchor window). */
export const SOFT_LIMIT_MIN = 16_384
export const SOFT_LIMIT_MAX = SOFT_ANCHOR_WINDOW

/** One model route saved for a seat: a group id, a plain pair, or both. */
export interface ContextModelRoute {
  provider: string
  model: string
  chain?: string
}

/** Runtime knobs of the background Context Keeper (Oracle/Council briefs). */
export interface KeeperRuntimeSettings {
  leaseMs: number
  maxInputEvents: number
  maxOutputTokens: number
  structuralDistanceK: number
  minRefreshMs: number
  negativeCacheMs: number
  claimsBatchSize: number
  claimsBatchMinutes: number
}

/** Legacy compaction engine policy (thresholds and tool-result pruning). */
export interface LegacyCompactionSettings {
  thresholdRatio: number
  retainRatio: number
  headroomTokens: number
  retainTokens: number
  pruneThresholdChars: number
  pruneHeadChars: number
  pruneTailChars: number
}

/** enpoi-memory retrieval parameters. */
export interface MemorySettings {
  retrieverTopK: number
  retrieverCharBudget: number
  retrieverItemChars: number
  getMaxIds: number
}

/** v2 compartment/facts budgets (`parameters.context.compartments`). */
export interface CompartmentSettings {
  budgetRatio: number
  pasteKeepChars: number
  detReportChars: number
  factsTokens: number
}

/** v2 Keeper block and output budgets (`parameters.context.keeper`). */
export interface KeeperBudgetSettings {
  blockRatio: number
  blockMin: number
  blockMax: number
  outputFloorTokens: number
  /** Per-attempt output cap for one Keeper chunk reply. */
  maxOutputTokens: number
}

/** Subagent project-briefing knobs (`context.subagents.*`). */
export interface BriefingSettings {
  /** Deliver the briefing to children at spawn (default true). */
  enabled: boolean
  /** Explicit token ceiling; 0 means auto (scale from the child window). */
  tokens: number
  /** Roles that receive it, or null for every role. */
  roles: readonly string[] | null
  /** Whether a spawn without a role receives it when `roles` is set. */
  defaultForRoles: boolean
}

/** Roles the compact Briefing editor toggles (the shipped subagent roles). */
export const BRIEFING_ROLE_IDS: readonly string[] = ['explorer', 'fixer', 'librarian', 'designer', 'oracle']

/** Recall hint/snippet parameters (`context.recall`). */
export interface RecallParams {
  hintCount: number
  hintTokens: number
  snippetChars: number
}

/** The values this section edits; shipped defaults mirror the engine schema. */
export interface ContextSettingsView {
  engine: 'legacy' | 'v2'
  budget: {
    rMax: number
    rMin: number
    w0: number
    w1: number
    exponent: number
    hardRatio: number
    targetRatio: number
    minFoldIntervalTurns: number
  }
  keeperChain: string
  compartments: CompartmentSettings
  keeperBudget: KeeperBudgetSettings
  summarizer: ContextModelRoute | null
  boardSubagentsWrite: boolean
  briefing: BriefingSettings
  embeddingsTier: ContextEmbeddingTier
  hintsEnabled: boolean
  recallParams: RecallParams
  keeperRuntime: KeeperRuntimeSettings
  compaction: LegacyCompactionSettings
  memory: MemorySettings
}

/** Shipped defaults (packages/compaction/context-engine/src/settings.ts + doc 38). */
export const CONTEXT_DEFAULTS: ContextSettingsView = {
  engine: 'legacy',
  budget: {
    rMax: 0.65,
    rMin: 0.20,
    w0: 65_536,
    w1: 1_048_576,
    exponent: 1,
    hardRatio: 0.8,
    targetRatio: 0.5,
    minFoldIntervalTurns: 3,
  },
  keeperChain: 'free',
  compartments: {
    budgetRatio: 0.18,
    pasteKeepChars: 2_000,
    detReportChars: 2_000,
    factsTokens: 4_000,
  },
  keeperBudget: {
    blockRatio: 0.04,
    blockMin: 2_000,
    blockMax: 16_000,
    outputFloorTokens: 768,
    maxOutputTokens: 16_000,
  },
  summarizer: null,
  boardSubagentsWrite: false,
  briefing: { enabled: true, tokens: 0, roles: null, defaultForRoles: true },
  embeddingsTier: 'auto',
  hintsEnabled: true,
  recallParams: { hintCount: 4, hintTokens: 800, snippetChars: 320 },
  keeperRuntime: {
    leaseMs: 45_000,
    maxInputEvents: 80,
    maxOutputTokens: 3_072,
    structuralDistanceK: 24,
    minRefreshMs: 60_000,
    negativeCacheMs: 120_000,
    claimsBatchSize: 8,
    claimsBatchMinutes: 5,
  },
  compaction: {
    thresholdRatio: 0.6,
    retainRatio: 0.16,
    headroomTokens: 65_536,
    retainTokens: 0,
    pruneThresholdChars: 8_192,
    pruneHeadChars: 4_096,
    pruneTailChars: 1_024,
  },
  memory: { retrieverTopK: 20, retrieverCharBudget: 20_000, retrieverItemChars: 4_000, getMaxIds: 100 },
}

const ORCHESTRATION_NS = 'enpoi-orchestration'
const EMBEDDINGS_NS = 'context.embeddings'
const RECALL_NS = 'context.recall'
const MAX_WRITE_RETRIES = 3

/** The nested orchestration groups this section edits. */
export type ContextParamGroup = 'keeperRuntime' | 'compaction' | 'memory' | 'compartments' | 'keeperBudget' | 'budget'

/** Settings leaf path for each nested group. */
const GROUP_PATHS: Record<ContextParamGroup, readonly string[]> = {
  keeperRuntime: ['parameters', 'keeper'],
  compaction: ['parameters', 'compaction'],
  memory: ['parameters', 'memory'],
  compartments: ['parameters', 'context', 'compartments'],
  keeperBudget: ['parameters', 'context', 'keeper'],
  budget: ['parameters', 'context', 'budget'],
}

/** Persist keys: a whole nested group or one scalar leaf. */
type PersistKey =
  | 'engine'
  | 'budget'
  | 'keeperChain'
  | 'summarizer'
  | 'boardSubagentsWrite'
  | 'briefing'
  | 'embeddingsTier'
  | 'hintsEnabled'
  | 'recallParams'
  | ContextParamGroup

let current: ContextSettingsView = structuredClone(CONTEXT_DEFAULTS)
/**
 * Last server-derived view (before optimistic overlays). Rollback and a
 * coalesced write settle replay from here, not from a transient optimistic
 * snapshot, so one failed leaf never reverts a newer successful one.
 */
let serverView: ContextSettingsView = structuredClone(CONTEXT_DEFAULTS)
const listeners = new Set<() => void>()
/** Paths with an optimistic write in flight; a refresh keeps their local value. */
const pending = new Set<string>()
/**
 * Monotonic local-edit counter. A describe that started before a later local
 * edit is stale (it may answer a revision older than the optimistic value), so
 * it is dropped instead of reverting the UI. The next read re-applies truth.
 */
let localEditSeq = 0

/** Coalesce window for continuous controls (curve drag, number scrub). */
const WRITE_DEBOUNCE_MS = 400

/** One pending coalesced write: its namespace plus the ops merged by path. */
interface ScheduledWrite {
  readonly key: PersistKey
  readonly ns: string
  readonly ops: Map<string, PathOp>
}
const scheduled = new Map<PersistKey, ScheduledWrite>()
let flushTimer: ReturnType<typeof setTimeout> | undefined

/** Subtle save state the panel renders beside the controls. */
export interface ContextWriteState {
  /** A local edit is queued or in flight. */
  saving: boolean
  /** Epoch ms of the last successful settle; 0 before any write. */
  savedAt: number
  /** The last settle failed and its optimistic value was rolled back. */
  failed: boolean
}
let writeState: ContextWriteState = { saving: false, savedAt: 0, failed: false }
const writeListeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) {
    listener()
  }
}

/** Publish the save indicator only when it actually changes. */
function setWriteState(patch: Partial<ContextWriteState>): void {
  const next = { ...writeState, ...patch }
  if (next.saving === writeState.saving && next.savedAt === writeState.savedAt && next.failed === writeState.failed) return
  writeState = next
  for (const listener of writeListeners) listener()
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function tierOf(value: unknown): ContextEmbeddingTier {
  return value === 'off' || value === 'light' || value === 'standard' || value === 'quality'
    ? value
    : 'auto'
}

function nameOf(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback
}

/** Read one nested group, filling every missing field with its default. */
function groupOf<T extends object>(raw: Record<string, unknown> | undefined, defaults: T): T {
  const next = { ...defaults }
  if (raw === undefined) return next
  const target = next as unknown as Record<string, number>
  const base = defaults as unknown as Record<string, number>
  for (const key of Object.keys(base)) {
    target[key] = numberOr(raw[key], base[key] ?? 0)
  }
  return next
}

/** Read the `personas.compaction` seat as a plain route. */
function summarizerOf(document: Record<string, unknown> | undefined): ContextModelRoute | null {
  const seat = record(record(document?.personas)?.compaction)
  const provider = seat?.provider
  const model = seat?.model
  const chain = seat?.chain
  if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') return null
  return typeof chain === 'string' && chain !== '' ? { provider, model, chain } : { provider, model }
}

/** Read the orchestration document this section writes. */
function orchestrationView(view: EnpoiNamespaceView | undefined): Partial<ContextSettingsView> {
  const document = record(view?.value ?? view?.user)
  const parameters = record(document?.parameters)?.context
  const context = record(parameters)
  const budget = record(context?.budget)
  const keeper = record(context?.keeper)
  const board = record(context?.board)
  const subagents = record(context?.subagents)
  const roleList = Array.isArray(subagents?.briefingRoles)
    ? subagents.briefingRoles.filter((role): role is string => typeof role === 'string' && role.length > 0)
    : undefined
  const briefingTokens = subagents?.briefingTokens
  return {
    engine: context?.engine === 'v2' ? 'v2' : 'legacy',
    budget: {
      rMax: numberOr(budget?.rMax, CONTEXT_DEFAULTS.budget.rMax),
      rMin: numberOr(budget?.rMin, CONTEXT_DEFAULTS.budget.rMin),
      w0: numberOr(budget?.w0, CONTEXT_DEFAULTS.budget.w0),
      w1: numberOr(budget?.w1, CONTEXT_DEFAULTS.budget.w1),
      exponent: numberOr(budget?.exponent, CONTEXT_DEFAULTS.budget.exponent),
      hardRatio: numberOr(budget?.hardRatio, CONTEXT_DEFAULTS.budget.hardRatio),
      targetRatio: numberOr(budget?.targetRatio, CONTEXT_DEFAULTS.budget.targetRatio),
      minFoldIntervalTurns: numberOr(budget?.minFoldIntervalTurns, CONTEXT_DEFAULTS.budget.minFoldIntervalTurns),
    },
    keeperChain: nameOf(keeper?.chain, CONTEXT_DEFAULTS.keeperChain),
    compartments: groupOf(record(context?.compartments) as Record<string, unknown> | undefined, CONTEXT_DEFAULTS.compartments),
    keeperBudget: groupOf(keeper as Record<string, unknown> | undefined, CONTEXT_DEFAULTS.keeperBudget),
    summarizer: summarizerOf(document),
    boardSubagentsWrite: board?.subagentsWrite === true,
    briefing: {
      enabled: subagents?.briefing !== false,
      tokens: typeof briefingTokens === 'number' && Number.isFinite(briefingTokens) && briefingTokens > 0
        ? Math.floor(briefingTokens)
        : 0,
      roles: roleList ?? null,
      defaultForRoles: subagents?.briefingDefaultForRoles !== false,
    },
    keeperRuntime: groupOf(record(document?.parameters)?.keeper as Record<string, unknown> | undefined, CONTEXT_DEFAULTS.keeperRuntime),
    compaction: groupOf(record(document?.parameters)?.compaction as Record<string, unknown> | undefined, CONTEXT_DEFAULTS.compaction),
    memory: groupOf(record(document?.parameters)?.memory as Record<string, unknown> | undefined, CONTEXT_DEFAULTS.memory),
  }
}

/** Fold the three namespaces into one view. */
function mergeViews(views: readonly EnpoiNamespaceView[] | undefined): ContextSettingsView {
  const byNs = new Map((views ?? []).map(view => [view.ns, view]))
  const embeddings = record(byNs.get(EMBEDDINGS_NS)?.value ?? byNs.get(EMBEDDINGS_NS)?.user)
  const recall = record(byNs.get(RECALL_NS)?.value ?? byNs.get(RECALL_NS)?.user)
  const hintCount = numberOr(recall?.hintCount, 3)
  return {
    ...CONTEXT_DEFAULTS,
    ...orchestrationView(byNs.get(ORCHESTRATION_NS)),
    embeddingsTier: embeddings?.enabled === false ? 'off' : tierOf(embeddings?.tier),
    // `hintCount: 0` is the shipped "off" switch; `enabled` is the master switch.
    hintsEnabled: recall?.enabled !== false && hintCount > 0,
    recallParams: {
      hintCount,
      hintTokens: numberOr(recall?.hintTokens, CONTEXT_DEFAULTS.recallParams.hintTokens),
      snippetChars: numberOr(recall?.snippetChars, CONTEXT_DEFAULTS.recallParams.snippetChars),
    },
  }
}

/** Keep the optimistic value for paths a write holds in flight. */
function applyPending(next: ContextSettingsView): ContextSettingsView {
  const merged = { ...next }
  if (pending.has('engine')) merged.engine = current.engine
  if (pending.has('budget')) merged.budget = current.budget
  if (pending.has('keeperChain')) merged.keeperChain = current.keeperChain
  if (pending.has('summarizer')) merged.summarizer = current.summarizer
  if (pending.has('boardSubagentsWrite')) merged.boardSubagentsWrite = current.boardSubagentsWrite
  if (pending.has('briefing')) merged.briefing = current.briefing
  if (pending.has('embeddingsTier')) merged.embeddingsTier = current.embeddingsTier
  if (pending.has('hintsEnabled')) merged.hintsEnabled = current.hintsEnabled
  if (pending.has('recallParams')) merged.recallParams = current.recallParams
  if (pending.has('keeperRuntime')) merged.keeperRuntime = current.keeperRuntime
  if (pending.has('compaction')) merged.compaction = current.compaction
  if (pending.has('memory')) merged.memory = current.memory
  if (pending.has('compartments')) merged.compartments = current.compartments
  if (pending.has('keeperBudget')) merged.keeperBudget = current.keeperBudget
  return merged
}

/**
 * Adoption fence for every describe this store issues. A describe that answers
 * an older revision than one already applied carries a document this store
 * replaced; a describe ISSUED before a later answer was adopted can resolve
 * after it even at an equal revision (the pushed read that races the post-write
 * read). Both are dropped instead of reverting an optimistic value mid-drag.
 */
const describeFence = createDescribeFence()

/**
 * Re-read every namespace and publish the merged view.
 *
 * A read that was in flight while a newer local edit landed answers a document
 * older than that edit, so it is dropped: applying it would revert the operator
 * mid-drag. A read that answers a revision older than one already adopted is
 * dropped for the same reason (a describe started before a committed write).
 * The coalesced write's own settle re-reads the latest revision with
 * `{ fresh: true }` and reconciles it (see {@link flushContextWrites}); pending
 * keys keep their optimistic value through `applyPending`.
 * @param options - `fresh` starts a new describe instead of joining an
 *   in-flight one; used by a write settle so it cannot observe a pre-write read.
 */
export async function refreshContextSettings(options: { fresh?: boolean } = {}): Promise<void> {
  const startedAt = localEditSeq
  const issueToken = describeFence.issue()
  try {
    const views = await readSettingsNamespaces(options.fresh === true ? { fresh: true } : {})
    if (views === undefined) return
    // A newer local edit superseded this answer; its own settle will publish.
    if (localEditSeq !== startedAt) return
    const revision = views.find(view => view.ns === ORCHESTRATION_NS)?.revision
    // A stale describe (older than the adopted revision, or issued before that
    // revision was adopted) must not overwrite the newer snapshot.
    if (!describeFence.accepts(issueToken, revision)) return
    describeFence.adopt(revision)
    serverView = mergeViews(views)
    current = applyPending(serverView)
    notify()
  } catch {
    // Offline or malformed answer: the last snapshot stays until the next push.
  }
}

/** Synchronous snapshot reader for useSyncExternalStore. */
export function getContextSettings(): ContextSettingsView {
  return current
}

/** Subscribe to snapshot changes. */
export function subscribeContextSettings(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** One fenced write outcome. */
interface MutationOutcome {
  ok: boolean
  conflict: boolean
}

/** One path-addressed leaf write. */
interface PathOp {
  path: readonly string[]
  value: unknown
}

/** Monotonic write rpcIds: the gateway echoes the id and duplicate ids race. */
let writeSeq = 0

/** Post one revision-fenced settings write. */
async function postMutation(
  ns: string,
  ops: readonly PathOp[],
  expectedRevision: number | undefined,
): Promise<MutationOutcome> {
  writeSeq += 1
  const args: Record<string, unknown> = {
    ns,
    ops: ops.map(op => ({ op: 'set', path: op.path, value: op.value })),
  }
  if (expectedRevision !== undefined) args.expectedRevision = expectedRevision
  try {
    const res = await fetch('/api/settings.mutate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'settings.mutate',
        rpcId: `context-write-${String(writeSeq)}`,
        payload: { args },
      }),
    })
    if (!res.ok) return { ok: false, conflict: false }
    const json = await res.json() as { result?: { ok?: boolean; error?: { code?: string } } }
    if (json?.result?.ok === true) return { ok: true, conflict: false }
    return { ok: false, conflict: json?.result?.error?.code === 'settings/conflict' }
  } catch {
    return { ok: false, conflict: false }
  }
}

/** Fenced write with conflict retry. No post-read here: the flush reconciles once. */
async function writeOps(ns: string, ops: readonly PathOp[]): Promise<boolean> {
  for (let attempt = 0; attempt <= MAX_WRITE_RETRIES; attempt += 1) {
    // A describe started before the previous commit carries the revision that
    // commit replaced. Joining it would fence this write with a stale revision,
    // conflict, and retry against the same answer — the burst of rapid edits
    // where the last one rolls back to an earlier value. Ask for a new read.
    const views = await readSettingsNamespaces({ fresh: true })
    if (views === undefined) return false
    const view = views.find(row => row.ns === ns)
    if (view === undefined) return false
    const outcome = await postMutation(ns, ops, view.revision)
    if (outcome.ok) return true
    if (!outcome.conflict) return false
  }
  return false
}

/** Stable map key for one leaf path. */
function pathKey(path: readonly string[]): string {
  return path.join('\u0000')
}

/**
 * Apply one optimistic value immediately, then queue (or merge into) the
 * pending coalesced write for its key. A discrete control flushes on the next
 * microtask; a continuous one resets the debounce so a drag sends one mutate.
 * The optimistic value stays authoritative until that write settles.
 * @param key - persist group whose optimistic value survives a refresh.
 * @param next - the full optimistic view.
 * @param ns - target settings namespace.
 * @param ops - leaf ops to write.
 * @param debounce - coalesce continuous edits instead of writing every tick.
 */
function persist(
  key: PersistKey,
  next: ContextSettingsView,
  ns: string,
  ops: readonly PathOp[],
  debounce = false,
): void {
  localEditSeq += 1
  current = next
  notify()
  pending.add(key)
  setWriteState({ saving: true, failed: false })
  const existing = scheduled.get(key)
  if (existing !== undefined) {
    for (const op of ops) existing.ops.set(pathKey(op.path), op)
  } else {
    scheduled.set(key, { key, ns, ops: new Map(ops.map(op => [pathKey(op.path), op])) })
  }
  if (debounce) {
    if (flushTimer !== undefined) clearTimeout(flushTimer)
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      void flushContextWrites()
    }, WRITE_DEBOUNCE_MS)
  } else {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer)
      flushTimer = undefined
    }
    void Promise.resolve().then(() => flushContextWrites())
  }
}

/**
 * Serialize flushes: a discrete edit schedules one microtask flush and a quick
 * run of edits can schedule several. Run concurrently they would all fence on
 * the same revision, conflict, retry against the same answer, and let an
 * earlier value win. Queue them so each flush reads the revision the previous
 * one committed; ops coalesced into `scheduled` before a queued flush starts
 * ride its batch.
 */
let flushQueue: Promise<boolean> = Promise.resolve(true)

/**
 * Send every queued coalesced write, then reconcile with one fresh read. A
 * newer local edit landing during the round trip keeps its optimistic value and
 * its own flush reconciles; a rejected write rolls back to the last server view.
 * @returns whether every queued write was accepted.
 */
export function flushContextWrites(): Promise<boolean> {
  const run = flushQueue.then(() => flushContextWritesOnce())
  flushQueue = run.then(() => true, () => false)
  return run
}

/** One queued flush body; see {@link flushContextWrites}. */
async function flushContextWritesOnce(): Promise<boolean> {
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer)
    flushTimer = undefined
  }
  if (scheduled.size === 0) return true
  const batch = [...scheduled.values()]
  scheduled.clear()
  const seq = localEditSeq
  // Serialize the batch: every write is revision-fenced, so concurrent writes
  // read the same expected revision and all but one conflict, retry, and can
  // exhaust their retries — the reported "one edit reverts another". One at a
  // time lets each fenced write observe the previous commit's revision.
  const results: boolean[] = []
  for (const entry of batch) {
    results.push(await writeOps(entry.ns, [...entry.ops.values()]))
  }
  const failed = results.some(ok => !ok)
  if (localEditSeq === seq) {
    // No newer edit: adopt server truth (a failed leaf is absent from it, so
    // this is the rollback; a clamped successful value is adopted too). The
    // read is forced past any describe that started before the mutation.
    await refreshContextSettings({ fresh: true })
    // A newer edit may have landed during the reconcile read; keep its value.
    if (localEditSeq === seq) {
      for (const entry of batch) pending.delete(entry.key)
      current = applyPending(serverView)
      notify()
    } else {
      for (const entry of batch) {
        if (!scheduled.has(entry.key)) pending.delete(entry.key)
      }
    }
  } else {
    // A newer edit owns the display now; only settle keys it did not re-queue.
    for (const entry of batch) {
      if (!scheduled.has(entry.key)) pending.delete(entry.key)
    }
  }
  setWriteState({
    saving: scheduled.size > 0,
    ...(failed ? {} : { savedAt: Date.now() }),
    failed,
  })
  return !failed
}

/** Whether a local edit is queued or in flight (subtle panel indicator). */
export function getContextWriteState(): ContextWriteState {
  return writeState
}

/** Subscribe to the save indicator. */
export function subscribeContextWriteState(listener: () => void): () => void {
  writeListeners.add(listener)
  return () => writeListeners.delete(listener)
}

/** Toggle the v2 context engine. */
export function setContextEngine(engine: 'legacy' | 'v2'): void {
  persist('engine', { ...current, engine }, ORCHESTRATION_NS, [
    { path: ['parameters', 'context', 'engine'], value: engine },
  ])
}

/** Set the soft limit at the 1M anchor by writing the curve's `rMin`. */
export function setSoftLimitTokens(tokens: number): void {
  const bounded = Math.min(SOFT_LIMIT_MAX, Math.max(SOFT_LIMIT_MIN, Math.round(tokens)))
  const rMin = bounded / SOFT_ANCHOR_WINDOW
  persist('budget', { ...current, budget: { ...current.budget, rMin } }, ORCHESTRATION_NS, [
    { path: ['parameters', 'context', 'budget', 'rMin'], value: rMin },
  ])
}

/** Restore the shipped 1M soft limit (20% of the anchor window). */
export function resetSoftLimit(): void {
  persist('budget', {
    ...current,
    budget: { ...current.budget, rMin: CONTEXT_DEFAULTS.budget.rMin },
  }, ORCHESTRATION_NS, [
    { path: ['parameters', 'context', 'budget', 'rMin'], value: CONTEXT_DEFAULTS.budget.rMin },
  ])
}

/** Write the full budget curve: endpoint shares and the shape exponent. */
export function setBudgetCurve(curve: {
  rMax?: number
  rMin?: number
  exponent?: number
  hardRatio?: number
}): void {
  const bound = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))
  const next = {
    rMax: curve.rMax === undefined ? current.budget.rMax : bound(curve.rMax, 0, 1),
    rMin: curve.rMin === undefined ? current.budget.rMin : bound(curve.rMin, 0, 1),
    exponent: curve.exponent === undefined ? current.budget.exponent : bound(curve.exponent, 0.1, 4),
    hardRatio: curve.hardRatio === undefined ? current.budget.hardRatio : bound(curve.hardRatio, 0.1, 1),
  }
  const ops: PathOp[] = []
  if (curve.rMax !== undefined) ops.push({ path: ['parameters', 'context', 'budget', 'rMax'], value: next.rMax })
  if (curve.rMin !== undefined) ops.push({ path: ['parameters', 'context', 'budget', 'rMin'], value: next.rMin })
  if (curve.exponent !== undefined) ops.push({ path: ['parameters', 'context', 'budget', 'exponent'], value: next.exponent })
  if (curve.hardRatio !== undefined) ops.push({ path: ['parameters', 'context', 'budget', 'hardRatio'], value: next.hardRatio })
  if (ops.length === 0) return
  // A drag fires on every pointer tick; coalesce them into one mutate 400 ms
  // after the last change (or immediately on release via flushContextWrites).
  persist('budget', { ...current, budget: { ...current.budget, ...next } }, ORCHESTRATION_NS, ops, true)
}

/** Restore the shipped curve: rMax/rMin endpoints, exponent and 1M anchor. */
export function resetBudgetCurve(): void {
  const budget = { ...CONTEXT_DEFAULTS.budget }
  persist('budget', { ...current, budget }, ORCHESTRATION_NS, [
    { path: ['parameters', 'context', 'budget', 'rMax'], value: budget.rMax },
    { path: ['parameters', 'context', 'budget', 'rMin'], value: budget.rMin },
    { path: ['parameters', 'context', 'budget', 'w0'], value: budget.w0 },
    { path: ['parameters', 'context', 'budget', 'w1'], value: budget.w1 },
    { path: ['parameters', 'context', 'budget', 'exponent'], value: budget.exponent },
    { path: ['parameters', 'context', 'budget', 'hardRatio'], value: budget.hardRatio },
    { path: ['parameters', 'context', 'budget', 'targetRatio'], value: budget.targetRatio },
    { path: ['parameters', 'context', 'budget', 'minFoldIntervalTurns'], value: budget.minFoldIntervalTurns },
  ])
}

/** Write one recall parameter (`context.recall`) with the hint master switch. */
export function setRecallParam(key: 'hintCount' | 'hintTokens' | 'snippetChars', value: number): void {
  const next = { ...current, recallParams: { ...current.recallParams, [key]: value } }
  persist('recallParams', next, RECALL_NS, [
    { path: [key], value: Math.max(0, Math.round(value)) },
  ])
}

/** Select the Keeper route: a group id or a plain `provider/model` pair. */
export function setKeeperChain(chain: string): void {
  persist('keeperChain', { ...current, keeperChain: chain }, ORCHESTRATION_NS, [
    { path: ['parameters', 'context', 'keeper', 'chain'], value: chain },
  ])
}

/** Select the legacy summariser seat (provider/model and optional group id). */
export function setSummarizerRoute(route: ContextModelRoute): void {
  const value: Record<string, string> = { provider: route.provider, model: route.model }
  if (route.chain !== undefined && route.chain !== '') value.chain = route.chain
  persist('summarizer', { ...current, summarizer: route }, ORCHESTRATION_NS, [
    { path: ['personas', 'compaction'], value },
  ])
}

/** Clear the summariser seat so it inherits the session model again. */
export function clearSummarizerRoute(): void {
  persist('summarizer', { ...current, summarizer: null }, ORCHESTRATION_NS, [
    { path: ['personas', 'compaction'], value: null },
  ])
}

/** Allow or deny subagent writes on the shared board. */
export function setBoardSubagentsWrite(value: boolean): void {
  persist('boardSubagentsWrite', { ...current, boardSubagentsWrite: value }, ORCHESTRATION_NS, [
    { path: ['parameters', 'context', 'board', 'subagentsWrite'], value },
  ])
}

/** Deliver or suppress the spawn briefing for every child. */
export function setBriefingEnabled(value: boolean): void {
  persist('briefing', { ...current, briefing: { ...current.briefing, enabled: value } }, ORCHESTRATION_NS, [
    { path: ['parameters', 'context', 'subagents', 'briefing'], value },
  ])
}

/** Set the briefing token ceiling; `0` means auto (scale from the child window). */
export function setBriefingTokens(tokens: number): void {
  const value = Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0
  persist('briefing', { ...current, briefing: { ...current.briefing, tokens: value } }, ORCHESTRATION_NS, [
    { path: ['parameters', 'context', 'subagents', 'briefingTokens'], value: value === 0 ? null : value },
  ])
}

/**
 * Toggle one role in the briefing role set. `null` means every role receives
 * the briefing; toggling resolves to an explicit list, and turning every
 * shipped role back on restores the implicit all-roles value (`null`).
 * @param role - role id to include or exclude.
 * @param enabled - whether the role receives the briefing.
 */
export function setBriefingRole(role: string, enabled: boolean): void {
  const all = current.briefing.roles === null
  const selected = new Set(all ? BRIEFING_ROLE_IDS : current.briefing.roles)
  if (enabled) selected.add(role)
  else selected.delete(role)
  const allOn = BRIEFING_ROLE_IDS.every(id => selected.has(id)) && selected.size === BRIEFING_ROLE_IDS.length
  const roles = allOn ? null : [...selected]
  persist('briefing', { ...current, briefing: { ...current.briefing, roles } }, ORCHESTRATION_NS, [
    { path: ['parameters', 'context', 'subagents', 'briefingRoles'], value: roles },
  ])
}

/** Whether a spawn without a role id receives the briefing when roles are set. */
export function setBriefingDefaultForRoles(value: boolean): void {
  persist('briefing', { ...current, briefing: { ...current.briefing, defaultForRoles: value } }, ORCHESTRATION_NS, [
    { path: ['parameters', 'context', 'subagents', 'briefingDefaultForRoles'], value },
  ])
}

/** Select the embedding tier; `auto` lets the hardware probe choose. */
export function setEmbeddingsTier(tier: ContextEmbeddingTier): void {
  persist('embeddingsTier', { ...current, embeddingsTier: tier }, EMBEDDINGS_NS, [
    { path: ['tier'], value: tier },
    { path: ['enabled'], value: tier !== 'off' },
  ])
}

/** Turn the automatic recall hints on or off (the shipped `hintCount` switch). */
export function setHintsEnabled(value: boolean): void {
  persist('hintsEnabled', { ...current, hintsEnabled: value }, RECALL_NS, [
    { path: ['hintCount'], value: value ? 3 : 0 },
  ])
}

/** Write one scalar inside a nested orchestration group (fenced). */
export function setContextParam(group: ContextParamGroup, key: string, value: number): void {
  const next = structuredClone(current)
  ;(next[group] as unknown as Record<string, number>)[key] = value
  persist(group, next, ORCHESTRATION_NS, [
    { path: [...GROUP_PATHS[group], key], value },
  ])
}

/** Reset one nested orchestration group to its shipped defaults (fenced). */
export function resetContextGroup(group: ContextParamGroup): void {
  const defaults = structuredClone(CONTEXT_DEFAULTS[group]) as unknown as Record<string, number>
  const next = structuredClone(current)
  ;(next as unknown as Record<ContextParamGroup, Record<string, number>>)[group] = defaults
  // Write each default leaf instead of replacing the whole group: the live
  // group carries fields this section does not edit (e.g. the Keeper chain,
  // compartment tier depth), and a group replace would silently drop them.
  persist(group, next, ORCHESTRATION_NS,
    Object.entries(defaults).map(([key, value]) => ({ path: [...GROUP_PATHS[group], key], value })))
}

/** One embedder status answer from the diagnostics Remote. */
export interface EmbedderStatusView {
  available: boolean
  status?: {
    state: 'off' | 'loading' | 'ready' | 'indexing' | 'circuit-open'
    modelId?: string
    tier?: string
    reason?: string
    rssMB?: number
    crashCount: number
    lastError?: string
  }
  decision?: { tier: string; modelId?: string; reason: string }
}

/** Read the live embedder lifecycle (never throws). */
export async function fetchEmbedderStatus(): Promise<EmbedderStatusView | undefined> {
  try {
    const res = await fetch('/api/diagnostics.embedderStatus', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'diagnostics.embedderStatus',
        rpcId: 'context-embedder-status',
        payload: { args: {} },
      }),
    })
    if (!res.ok) return undefined
    const json = await res.json() as { result?: { ok?: boolean; value?: EmbedderStatusView } }
    return json?.result?.ok === true ? json.result.value : undefined
  } catch {
    return undefined
  }
}

/** One backfill progress answer from the diagnostics Remote. */
export interface BackfillStatusView {
  available: boolean
  status?: {
    running: boolean
    paused: boolean
    sessionsTotal: number
    sessionsDone: number
    eventsDone: number
    eventsTotal: number
    message: string
  }
}

/** Read project-history backfill progress (never throws). */
export async function fetchBackfillStatus(): Promise<BackfillStatusView | undefined> {
  try {
    const res = await fetch('/api/diagnostics.backfillStatus', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'diagnostics.backfillStatus',
        rpcId: 'context-backfill-status',
        payload: { args: {} },
      }),
    })
    if (!res.ok) return undefined
    const json = await res.json() as { result?: { ok?: boolean; value?: BackfillStatusView } }
    return json?.result?.ok === true ? json.result.value : undefined
  } catch {
    return undefined
  }
}
