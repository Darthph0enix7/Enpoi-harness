/** Shared data model for the context replay bench. */

export interface CorpusEntry {
  /** Filename inside the corpus directory. */
  file: string
  /** Original absolute path the corpus copy came from. */
  source: string
  /** Session format version parsed from the header. */
  version: number
  /** Compressed/on-disk bytes of the copied artifact. */
  bytes: number
  /** Number of session events after the header. */
  events: number
  /** Number of `turn/start` events. */
  turns: number
  /** `user/message` records whose source kind is `subagent-settled`. */
  subagentSettlements: number
  /** `tool/result` records carrying an error. */
  toolErrors: number
  /** Why the session was selected: `longest`, `subagents`, `errors`. */
  reason: string[]
}

export interface CorpusManifest {
  readonly version: 1
  readonly createdAt: string
  readonly sourceRoot: string
  readonly entries: CorpusEntry[]
}

/** One model-visible request reconstructed from a recorded session. */
export interface ReplayRequest {
  /** Zero-based request ordinal inside the session. */
  index: number
  /** Seq of the `assistant/message` event that answered this request. */
  answeredAtSeq: number
  /** Index of that event in the raw event array. */
  answeredAtEventIndex: number
  /** Deterministic heuristic prompt price in tokens. */
  tokens: number
  /** Ordered serialized prefix parts: system head, tool schema, then messages. */
  parts: RequestPart[]
  /** Route identity of the request envelope, when a header was recorded. */
  route?: { provider: string; model: string }
  /** Compact summaries of events since the previous request, for break attribution. */
  sincePrevious: { type: string; sourceKind?: string }[]
}

export interface RequestPart {
  kind: 'system' | 'tools' | 'message'
  /** Serialized identity compared by the cache simulator. */
  key: string
  /** Heuristic token price of this part. */
  tokens: number
  /** Surface seq of the message part, when it is a message. */
  seq?: number
}

export interface WorkingSetStats {
  p50: number
  p95: number
  max: number
  total: number
}

export type CacheBreakCause =
  | 'compaction'
  | 'checkpoint replace'
  | 'tool schema change'
  | 'system section change'
  | 'other'

export interface CacheBreak {
  requestIndex: number
  commonTokens: number
  requestTokens: number
  cause: CacheBreakCause
}

export interface DigestBenchResult {
  /** Window used for the resolved budget. */
  window: number
  /** Resolved soft limit for the window. */
  soft: number
  /** Resolved hard limit for the window. */
  hard: number
  /** Digest batches applied. */
  digestCount: number
  /** Turns folded into a digest. */
  digestedTurns: number
  /** L5 stub batches applied. */
  stubBatches: number
  /** Distinct tool results replaced by an L5 stub. */
  stubbedResults: number
  /** Raw tokens replaced by L5 stubs. */
  stubTokens: number
  /** Requests whose working set is at or below the soft limit. */
  withinSoft: number
  /** Working-set summary for the v2 replay. */
  workingSet: WorkingSetStats
  workingSetCurve: number[]
  /** Simulated cache share for the v2 replay. */
  cache: {
    sharedTokens: number
    requestTokens: number
    share: number
    pairedRequests: number
    breaks: Record<CacheBreakCause, number>
    breakDetails: CacheBreak[]
  }
  route?: { provider: string; model: string }
}

export interface FoldProbeResult {
  total: number
  present: number
  byCategory: Record<'directive' | 'commit' | 'file', { total: number; present: number }>
}

export interface FoldBenchResult {
  /** Window used for the resolved budget. */
  window: number
  soft: number
  hard: number
  /** Share of requests at or below soft / hard. */
  withinSoft: number
  withinHard: number
  /** Fold applications. */
  foldCount: number
  deterministicCompartments: number
  keeperCompartments: number
  compartmentTokens: number
  digestCount: number
  digestedTurns: number
  stubBatches: number
  stubbedResults: number
  workingSet: WorkingSetStats
  workingSetCurve: number[]
  cache: {
    sharedTokens: number
    requestTokens: number
    share: number
    pairedRequests: number
    breaks: Record<CacheBreakCause, number>
    breakDetails: CacheBreak[]
  }
  /** Deterministic recall floor for the auto-generated probes. */
  probeRecall?: FoldProbeResult
  route?: { provider: string; model: string }
}

export interface SessionBenchResult {
  session: string
  source: string
  version: number
  events: number
  turns: number
  requests: number
  workingSet: WorkingSetStats
  workingSetCurve: number[]
  compactionEvents: number
  digest?: DigestBenchResult
  fold?: FoldBenchResult
  cache: {
    /** Sum of simulated common-prefix tokens over the whole session. */
    sharedTokens: number
    /** Sum of request sizes over the whole session. */
    requestTokens: number
    /** sharedTokens / requestTokens; 0 when no paired requests exist. */
    share: number
    pairedRequests: number
    breaks: Record<CacheBreakCause, number>
    breakDetails: CacheBreak[]
  }
  error?: string
}

export interface CorpusBenchReport {
  generatedAt: string
  corpus: string
  sessions: SessionBenchResult[]
  aggregate: {
    sessions: number
    requests: number
    workingSet: WorkingSetStats
    cache: {
      sharedTokens: number
      requestTokens: number
      share: number
      breaks: Record<CacheBreakCause, number>
    }
    digest?: {
      window: number
      soft: number
      digestCount: number
      digestedTurns: number
      stubBatches: number
      stubbedResults: number
      withinSoft: number
      workingSet: WorkingSetStats
      cacheShare: number
    }
    fold?: {
      window: number
      soft: number
      hard: number
      foldCount: number
      deterministicCompartments: number
      keeperCompartments: number
      compartmentTokens: number
      withinSoft: number
      withinHard: number
      workingSet: WorkingSetStats
      cacheShare: number
      probeRecall?: FoldProbeResult
    }
  }
}
