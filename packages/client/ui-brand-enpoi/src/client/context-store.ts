/**
 * Reactive cache for the Context System settings the owner edits in the new
 * Settings → Context section.
 *
 * The engine, budget, Keeper and board values live in the shared
 * `enpoi-orchestration` document under `parameters.context` (the same path
 * Compaction reads per model step). The embedder tier is the loader entry's own
 * `context.embeddings` namespace, and the automatic recall hints are the
 * `context.recall` entry namespace. Every write is one revision-fenced
 * `settings.mutate` leaf, re-read on conflict, so a concurrent edit in the TUI
 * or another browser is merged instead of clobbered. Reads share the package's
 * coalesced describe.
 */
import { readSettingsNamespaces, type EnpoiNamespaceView } from './settings-refresh.ts'

/** Embedding tier values the embedder service accepts. */
export type ContextEmbeddingTier = 'auto' | 'off' | 'light' | 'standard' | 'quality'

/** The values this section edits; shipped defaults mirror the engine schema. */
export interface ContextSettingsView {
  engine: 'legacy' | 'v2'
  budget: {
    rMax: number
    rMin: number
    w0: number
    w1: number
  }
  keeperChain: string
  boardSubagentsWrite: boolean
  embeddingsTier: ContextEmbeddingTier
  hintsEnabled: boolean
}

/** Shipped defaults (packages/compaction/context-engine/src/settings.ts). */
export const CONTEXT_DEFAULTS: ContextSettingsView = {
  engine: 'legacy',
  budget: { rMax: 0.65, rMin: 0.20, w0: 65_536, w1: 1_048_576 },
  keeperChain: 'free',
  boardSubagentsWrite: false,
  embeddingsTier: 'auto',
  hintsEnabled: true,
}

const ORCHESTRATION_NS = 'enpoi-orchestration'
const EMBEDDINGS_NS = 'context.embeddings'
const RECALL_NS = 'context.recall'
const MAX_WRITE_RETRIES = 3

let current: ContextSettingsView = structuredClone(CONTEXT_DEFAULTS)
const listeners = new Set<() => void>()
/** Paths with an optimistic write in flight; a refresh keeps their local value. */
const pending = new Set<string>()

function notify(): void {
  for (const listener of listeners) {
    listener()
  }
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

/** Read the orchestration `parameters.context` block. */
function orchestrationView(view: EnpoiNamespaceView | undefined): Partial<ContextSettingsView> {
  const parameters = record(view?.value?.parameters ?? view?.user?.parameters)?.context
  const context = record(parameters)
  const budget = record(context?.budget)
  const keeper = record(context?.keeper)
  const board = record(context?.board)
  return {
    engine: context?.engine === 'v2' ? 'v2' : 'legacy',
    budget: {
      rMax: numberOr(budget?.rMax, CONTEXT_DEFAULTS.budget.rMax),
      rMin: numberOr(budget?.rMin, CONTEXT_DEFAULTS.budget.rMin),
      w0: numberOr(budget?.w0, CONTEXT_DEFAULTS.budget.w0),
      w1: numberOr(budget?.w1, CONTEXT_DEFAULTS.budget.w1),
    },
    keeperChain: nameOf(keeper?.chain, CONTEXT_DEFAULTS.keeperChain),
    boardSubagentsWrite: board?.subagentsWrite === true,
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
  }
}

/** Keep the optimistic value for paths a write holds in flight. */
function applyPending(next: ContextSettingsView): ContextSettingsView {
  const merged = { ...next }
  if (pending.has('engine')) merged.engine = current.engine
  if (pending.has('keeperChain')) merged.keeperChain = current.keeperChain
  if (pending.has('boardSubagentsWrite')) merged.boardSubagentsWrite = current.boardSubagentsWrite
  if (pending.has('embeddingsTier')) merged.embeddingsTier = current.embeddingsTier
  if (pending.has('hintsEnabled')) merged.hintsEnabled = current.hintsEnabled
  return merged
}

/** Re-read every namespace and publish the merged view. */
export async function refreshContextSettings(): Promise<void> {
  try {
    const views = await readSettingsNamespaces()
    if (views === undefined) return
    current = applyPending(mergeViews(views))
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

/** Post one revision-fenced settings write. */
async function postMutation(
  ns: string,
  ops: readonly PathOp[],
  expectedRevision: number | undefined,
): Promise<MutationOutcome> {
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
        rpcId: `context-write-${ns}-${ops.map(op => op.path.join('.')).join('+')}`,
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

/** Fenced write with conflict retry. */
async function writeOps(ns: string, ops: readonly PathOp[]): Promise<boolean> {
  for (let attempt = 0; attempt <= MAX_WRITE_RETRIES; attempt += 1) {
    const views = await readSettingsNamespaces()
    if (views === undefined) return false
    const view = views.find(row => row.ns === ns)
    if (view === undefined) return false
    const outcome = await postMutation(ns, ops, view.revision)
    if (outcome.ok) {
      await refreshContextSettings()
      return true
    }
    if (!outcome.conflict) return false
  }
  return false
}

/** Apply one optimistic value, write it, and roll back when the Host refuses. */
function persist(
  key: 'engine' | 'keeperChain' | 'boardSubagentsWrite' | 'embeddingsTier' | 'hintsEnabled',
  next: ContextSettingsView,
  ns: string,
  ops: readonly PathOp[],
): void {
  const previous = current
  current = next
  notify()
  pending.add(key)
  void (async () => {
    const ok = await writeOps(ns, ops)
    if (!ok) {
      current = previous
      notify()
    }
    pending.delete(key)
    await refreshContextSettings()
  })()
}

/** Toggle the v2 context engine. */
export function setContextEngine(engine: 'legacy' | 'v2'): void {
  persist('engine', { ...current, engine }, ORCHESTRATION_NS, [
    { path: ['parameters', 'context', 'engine'], value: engine },
  ])
}

/** Select the Keeper model group id. */
export function setKeeperChain(chain: string): void {
  persist('keeperChain', { ...current, keeperChain: chain }, ORCHESTRATION_NS, [
    { path: ['parameters', 'context', 'keeper', 'chain'], value: chain },
  ])
}

/** Allow or deny subagent writes on the shared board. */
export function setBoardSubagentsWrite(value: boolean): void {
  persist('boardSubagentsWrite', { ...current, boardSubagentsWrite: value }, ORCHESTRATION_NS, [
    { path: ['parameters', 'context', 'board', 'subagentsWrite'], value },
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
