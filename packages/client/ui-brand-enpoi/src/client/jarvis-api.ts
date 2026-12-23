/**
 * `enpoiJarvis.*` Remote client + reactive settings store for Settings → Jarvis.
 *
 * Every action is a backend Remote method (so agents/CLI can do the same).
 * Settings writes reuse the package's DescribeFence and coalesce into one
 * revision-fenced `mutate` after a short debounce; the UI updates optimistically
 * and never reverts (a failed write surfaces an error and the next describe
 * reconciles).
 */
import { createDescribeFence, type DescribeFence } from './settings-refresh.ts'

/** One settings path op sent to `enpoiJarvis.mutate`. */
export interface JarvisPathOp {
  op: 'set' | 'unset'
  path: string[]
  value?: unknown
}

/** The Jarvis settings namespace view. */
export interface JarvisSettingsView {
  ns: string
  revision: number
  writable: boolean
  value: Record<string, unknown>
  base?: unknown
  user?: unknown
  defaults: { prompt: string; roles: { errand: string; organizer: string } }
}

/** Result of one settings mutation. */
export type JarvisMutateResult =
  | { ok: true; view: JarvisSettingsView }
  | { ok: false; conflict: boolean; reason: string }

/** One tool group available to the Jarvis seat. */
export interface JarvisSeatGroupRow {
  id: string
  label: string
  purpose: string
  mode: 'static' | 'on-demand'
  enabled: boolean
  on: boolean
}

/** The Jarvis seat's tool-group policy view. */
export interface JarvisSeatGroupsView {
  seat: string
  unlisted: string
  groups: JarvisSeatGroupRow[]
}

/** One MCP server row with live status. */
export interface JarvisMcpServer {
  name: string
  url: string
  command: string
  args: string[]
  headers: Record<string, string>
  enabled: boolean
  status: { state: string; toolCount?: number; lastError?: string; reason?: string }
}

/** A list-mutation result for MCP servers. */
export interface JarvisMcpListResult {
  ok: boolean
  conflict?: boolean
  reason?: string
  revision?: number
  servers?: JarvisMcpServer[]
}

/** One Jarvis skill summary. */
export interface JarvisSkillSummary {
  name: string
  description: string
  path: string
}

/** One Jarvis skill with its markdown body. */
export interface JarvisSkillView extends JarvisSkillSummary {
  content: string
}

/** One assistant-authored tool row. */
export interface JarvisToolView {
  id: string
  name: string
  description: string
  command: string
  args: string[]
  params: Record<string, { type: string; description?: string; required?: boolean }>
  timeoutMs: number
}

/** One file beside a tool. */
export interface JarvisToolFile {
  name: string
  path: string
  sizeBytes: number
  content: string
  truncated: boolean
}

/** One tool detail. */
export interface JarvisToolDetail {
  tool: JarvisToolView
  files: JarvisToolFile[]
}

/** One Jarvis memory fact. */
export interface JarvisMemoryFact {
  id: string
  fact: string
  category: string
  tags: string
  state: string
  trust: string
  origin: string
  createdAt: number
  committedAt: number | null
}

/** Jarvis memory stats. */
export interface JarvisMemoryStatus {
  path: string
  sizeBytes: number
  facts: number
  codingStore: string
  searchOtherStores: boolean
}

/** One credential reference suggestion. */
export interface JarvisCredentialRef {
  ref: string
  configured?: boolean
}

/** Status overview payload. */
export interface JarvisStatusView {
  enabled: boolean
  pluginVersion: string
  port: number | null
  preset: { ok: boolean; error?: string }
  orchestrator: { sessionId: string; state: string }
  queue: {
    queued: readonly { jobId: string; fence: number; goal?: string }[]
    running: readonly { jobId: string; fence: number; goal?: string }[]
  }
  openAsks: readonly { askId: string; jobId: string; kind: string; expiresAt: string }[]
  lastError: string | null
  routes: { orchestrator: string; subagents: string }
  hub: {
    url: string
    mcpUrl: string
    credentialRef: string
    configured: boolean
    state: string
    toolCount?: number
    lastError: string | null
  }
  mcp: unknown
  memory: unknown
  skills: unknown
  tools: unknown
  toolManifestErrors: unknown
  skillsDir: string
  toolsDir: string
}

/** Outcome of one raw Remote call. */
export type JarvisRpcResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; code?: string }

let rpcSeq = 0

/**
 * Call one `enpoiJarvis.*` Remote method through the live gateway.
 * @param method - Remote method name (without the namespace).
 * @param args - named arguments matching the Host method parameters.
 * @returns the unwrapped value or an error.
 */
export async function jarvisRpc<T>(method: string, args: Record<string, unknown> = {}): Promise<JarvisRpcResult<T>> {
  rpcSeq += 1
  const rpcId = `jarvis-${rpcSeq}`
  try {
    const res = await fetch(`/api/enpoiJarvis.${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: `enpoiJarvis.${method}`,
        rpcId,
        payload: { args },
      }),
    })
    if (!res.ok) return { ok: false, error: `gateway responded ${res.status}`, code: `http-${res.status}` }
    const json = await res.json() as {
      result?: { ok?: boolean; value?: T; error?: { code?: string; message?: unknown } }
    }
    if (json.result?.ok !== true) {
      const message = json.result?.error?.message
      return {
        ok: false,
        error: typeof message === 'string' && message !== '' ? message : 'the request was rejected',
        ...json.result?.error?.code === undefined ? {} : { code: json.result.error.code },
      }
    }
    return { ok: true, value: json.result.value as T }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Settings namespaces (profile entry ids) the opt-in Jarvis plugin is mounted under. */
const JARVIS_NAMESPACES = ['enpoi-jarvis', 'jarvis', 'dsh-enpoi-jarvis'] as const

/** What the Host says about Jarvis; `unknown` means it gave no clear answer. */
export type JarvisProbeState = 'enabled' | 'disabled' | 'absent' | 'unknown'

/**
 * Read one settings namespace's master switch. `settings.describeNamespace`
 * answers HTTP 200 without a value for an absent namespace, so this check never
 * logs a failed request and never transfers the other namespaces.
 * @param ns - namespace to look up.
 * @returns the state the namespace describes.
 */
async function namespaceState(ns: string): Promise<JarvisProbeState> {
  rpcSeq += 1
  try {
    const res = await fetch('/api/settings.describeNamespace', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'settings.describeNamespace',
        rpcId: `jarvis-mount-${rpcSeq}`,
        payload: { args: { ns } },
      }),
    })
    if (!res.ok) return 'unknown'
    const json = await res.json() as { result?: { ok?: boolean; value?: { value?: { enabled?: unknown } } | null } }
    if (json.result?.ok !== true) return 'unknown'
    const view = json.result.value
    if (view === undefined || view === null) return 'absent'
    return view.value?.enabled === false ? 'disabled' : 'enabled'
  } catch {
    return 'unknown'
  }
}

/**
 * Whether the opt-in Jarvis plugin is mounted and switched on in this Host,
 * read from its settings only.
 * @returns the configured state.
 */
export async function jarvisConfigured(): Promise<JarvisProbeState> {
  const states = await Promise.all(JARVIS_NAMESPACES.map(namespaceState))
  return (['enabled', 'disabled', 'unknown'] as const).find(state => states.includes(state)) ?? 'absent'
}

/**
 * Apply path ops to one settings value (optimistic local mirror).
 * @param value - current namespace value.
 * @param ops - ordered path operations.
 * @returns the updated copy.
 */
export function applySettingsOps(value: Record<string, unknown>, ops: readonly JarvisPathOp[]): Record<string, unknown> {
  const out = structuredClone(value) as Record<string, unknown>
  for (const op of ops) {
    if (op.path.length === 0) continue
    let parent: Record<string, unknown> = out
    for (const part of op.path.slice(0, -1)) {
      const next = parent[part]
      if (next === null || typeof next !== 'object') parent[part] = {}
      parent = parent[part] as Record<string, unknown>
    }
    const leaf = op.path[op.path.length - 1]
    if (leaf === undefined) continue
    if (op.op === 'set') parent[leaf] = structuredClone(op.value)
    else Reflect.deleteProperty(parent, leaf)
  }
  return out
}

/** Snapshot of the Jarvis settings store. */
export interface JarvisSettingsSnapshot {
  status: 'loading' | 'ready' | 'unavailable' | 'error'
  view?: JarvisSettingsView
  error: string | null
  saving: boolean
  revision: number
}

/** Reactive settings store with debounced, revision-fenced, optimistic writes. */
export class JarvisSettingsStore {
  private snapshot: JarvisSettingsSnapshot = { status: 'loading', error: null, saving: false, revision: -1 }
  private readonly listeners = new Set<() => void>()
  private readonly fence: DescribeFence = createDescribeFence()
  private readonly pending: JarvisPathOp[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private inFlight: Promise<void> | undefined
  private disposed = false

  constructor(
    private readonly rpc: <T>(method: string, args?: Record<string, unknown>) => Promise<JarvisRpcResult<T>> = jarvisRpc,
    private readonly debounceMs = 250,
  ) {}

  getSnapshot = (): JarvisSettingsSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private set(patch: Partial<JarvisSettingsSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener()
  }

  /** Read the namespace through `enpoiJarvis.describe`, fenced against stale answers. */
  async load(): Promise<void> {
    if (this.disposed) return
    const token = this.fence.issue()
    const res = await this.rpc<{ ok: boolean; view?: JarvisSettingsView; reason?: string }>('describe')
    if (this.disposed) return
    if (!res.ok) {
      this.set({ status: res.code?.startsWith('http-') === true ? 'unavailable' : 'error', error: res.error })
      return
    }
    if (res.value?.ok !== true || res.value.view === undefined) {
      this.set({ status: 'unavailable', error: res.value?.reason ?? 'not served' })
      return
    }
    const view = res.value.view
    if (!this.fence.accepts(token, view.revision)) return
    this.fence.adopt(view.revision)
    this.set({ status: 'ready', error: null, revision: this.fence.revision })
    if (this.pending.length > 0 || this.inFlight !== undefined) return
    this.set({ view })
  }

  /** Apply one optimistic edit; the fenced write is debounced and coalesced. */
  edit(ops: readonly JarvisPathOp[]): void {
    if (this.disposed || this.snapshot.view === undefined) return
    const view = this.snapshot.view
    this.set({ view: { ...view, value: applySettingsOps(view.value, ops) }, error: null })
    this.pending.push(...ops.map(op => structuredClone(op)))
    this.schedule()
  }

  /** Optimistically restore the shipped prompt and call `enpoiJarvis.resetPrompt`. */
  async resetPrompt(): Promise<void> {
    if (this.disposed || this.snapshot.view === undefined) return
    const view = this.snapshot.view
    this.set({ view: { ...view, value: applySettingsOps(view.value, [{ op: 'unset', path: ['prompt'] }]) }, error: null })
    this.pending.push({ op: 'unset', path: ['prompt'] })
    await this.flush()
    if (this.disposed) return
    const expectedRevision = this.fence.revision >= 0 ? this.fence.revision : view.revision
    const res = await this.rpc<JarvisMutateResult>('resetPrompt', { expectedRevision })
    if (this.disposed) return
    if (res.ok && res.value?.ok === true) {
      this.adoptView(res.value.view)
      this.set({ saving: false, error: null })
    } else {
      const reason = res.ok ? (res.value.ok ? 'save failed' : res.value.reason) : res.error
      this.set({ saving: false, error: reason })
    }
  }

  private schedule(): void {
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.flush()
    }, this.debounceMs)
  }

  private adoptView(view: JarvisSettingsView): void {
    this.fence.adopt(view.revision)
    const current = this.snapshot.view
    const nextView = current === undefined
      ? view
      : {
        ...current,
        revision: view.revision,
        defaults: view.defaults,
        ...view.base === undefined ? {} : { base: view.base },
        ...view.user === undefined ? {} : { user: view.user },
      }
    this.set({ revision: this.fence.revision, view: nextView })
  }

  /** Flush queued ops as one revision-fenced mutate (retry once after a conflict re-read). */
  async flush(): Promise<void> {
    if (this.disposed) return
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.inFlight !== undefined) {
      await this.inFlight
      if (this.pending.length > 0) return this.flush()
      return
    }
    if (this.pending.length === 0) return
    const ops = this.pending.splice(0)
    const revision = this.fence.revision >= 0 ? this.fence.revision : this.snapshot.view?.revision
    this.set({ saving: true })
    const run = async (): Promise<void> => {
      const first = await this.rpc<JarvisMutateResult>('mutate', { ops, expectedRevision: revision })
      if (this.disposed) return
      if (first.ok && first.value?.ok === true) {
        this.adoptView(first.value.view)
        this.set({ saving: false, error: null })
        return
      }
      if (first.ok && first.value?.ok === false) {
        if (!first.value.conflict) {
          this.set({ saving: false, error: first.value.reason })
          return
        }
        // Conflict: re-read the revision and retry the same ops once (no revert).
        const fresh = await this.rpc<{ ok: boolean; view?: JarvisSettingsView }>('describe')
        if (this.disposed) return
        if (fresh.ok && fresh.value?.ok === true && fresh.value.view !== undefined) {
          this.fence.adopt(fresh.value.view.revision)
          const retry = await this.rpc<JarvisMutateResult>('mutate', { ops, expectedRevision: fresh.value.view.revision })
          if (this.disposed) return
          if (retry.ok && retry.value?.ok === true) {
            this.adoptView(retry.value.view)
            this.set({ saving: false, error: null })
            return
          }
          const reason = retry.ok ? (retry.value.ok ? 'save failed' : retry.value.reason) : retry.error
          this.set({ saving: false, error: reason })
          return
        }
        this.set({ saving: false, error: first.value.reason })
        return
      }
      this.set({ saving: false, error: first.ok ? 'save failed' : first.error })
    }
    this.inFlight = run().finally(() => {
      this.inFlight = undefined
      if (!this.disposed && this.pending.length > 0) this.schedule()
    })
    await this.inFlight
  }

  /** Stop timers and drop listeners. */
  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.listeners.clear()
  }
}
