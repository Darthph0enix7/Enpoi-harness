/**
 * Public records of the per-project context store. The durable session log
 * stays authoritative; {@link ContextStore} materializes these rows and the
 * `context/*` session events let a fresh database rebuild them.
 * @module @deepseek-ai/dsh-context-store/types
 */

/** Any JSON-serializable value, matching the session log's payload contract. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

/** A JSON object payload. */
export interface JsonObject {
  [key: string]: JsonValue
}

/** Durable project-knowledge families (D3 §5). */
export type LedgerKind = 'directive' | 'decision' | 'change' | 'fix' | 'openItem' | 'vision' | 'fact'

/** Who produced a ledger entry. */
export type LedgerSource = 'recorder' | 'keeper' | 'agent' | 'user'

/** Lifecycle state of a ledger entry. Entries are never deleted. */
export type LedgerStatus = 'active' | 'done' | 'superseded'

/** Common fields carried by every ledger entry (D3 §5). */
export interface LedgerEntry {
  /** Stable entry id, unique within one project store. */
  readonly id: string
  /** Ledger family. */
  readonly kind: LedgerKind
  /** Project store id this entry belongs to. */
  readonly projectId: string
  /** Session that produced the entry. */
  readonly sessionId: string
  /** ISO-8601 creation instant. */
  readonly createdAt: string
  /** Session event seqs that justify the entry, in ascending order. */
  readonly seqs: readonly number[]
  /** Writer class. */
  readonly source: LedgerSource
  /** Concrete actor: `user`, `agent:<preset>`, `subagent:<id>`, `peer:<device>`, `recorder`. */
  readonly actor: string
  /** Lifecycle state. */
  readonly status: LedgerStatus
  /** Entries this one explicitly supersedes. */
  readonly supersedes: readonly string[]
  /** Entry that superseded this one, when known. */
  readonly supersededBy?: string
  /** Short stable subject used for supersession matching. */
  readonly subject?: string
  /** Kind-specific JSON fields: quote, what, why, files, commit, error, fix, tests, … */
  readonly data: JsonObject
}

/** One compartment row (D3 §8). */
export interface CompartmentRecord {
  readonly id: string
  readonly projectId: string
  readonly sessionId: string
  readonly seqFrom: number
  readonly seqTo: number
  readonly createdAt: string
  /** Epoch the compartment belongs to. */
  readonly epoch: number
  /** Tier label: `deterministic`, `keeper`, `upgraded`, … */
  readonly tier: string
  /** Whether a mechanical builder produced it without a model call. */
  readonly deterministic: boolean
  readonly title: string
  /** Structured compartment body; shape is owned by the builder. */
  readonly body: JsonValue
  /** Route that produced it, when known. */
  readonly sourceRoute?: string
  /** Compartment that superseded this one, when known. */
  readonly supersededBy?: string
}

/** One keeper-block version (D3 §8). */
export interface KeeperBlockVersion {
  readonly id: string
  readonly projectId: string
  readonly sessionId: string
  /** Monotonic per session tree. */
  readonly version: number
  readonly createdAt: string
  /** Rendered Keeper Markdown. */
  readonly body: string
  /** Producer label, e.g. `keeper:<model>`. */
  readonly source: string
  readonly supersededBy?: string
}

/** One board version (D3 §6). */
export interface BoardVersion {
  readonly id: string
  readonly projectId: string
  readonly sessionId: string
  /** Monotonic written version. */
  readonly version: number
  readonly text: string
  /** Actor that wrote this version. */
  readonly author: string
  readonly createdAt: string
}

/** Digest-map row: one hidden session seq mapped to the digest that covers it. */
export interface DigestMapRow {
  readonly projectId: string
  readonly sessionId: string
  readonly seq: number
  readonly digestId: string
}

/** Fold-log telemetry row (D3 §14). */
export interface FoldLogRow {
  readonly projectId: string
  readonly sessionId: string
  readonly kind: string
  readonly createdAt: string
  readonly data: JsonObject
}

/** Reserved index-manifest row for the later embedding lane (D3 §10). */
export interface IndexManifestRow {
  readonly id: string
  readonly projectId: string
  readonly kind: string
  readonly modelId?: string
  readonly modelRevision?: string
  readonly dimensions?: number
  readonly quantization?: string
  readonly status: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly data?: JsonObject
}

/** A full-text source family indexed in the project store. */
export type SearchSource = 'ledger' | 'compartment' | 'board' | 'keeper' | 'user-message' | 'report' | 'trace'

/** One indexed document. */
export interface SearchDocument {
  readonly source: SearchSource
  readonly sourceId: string
  readonly projectId: string
  readonly sessionId: string
  readonly text: string
}

/** One FTS hit. */
export interface SearchHit {
  readonly source: SearchSource
  readonly sourceId: string
  readonly sessionId: string
  readonly text: string
  readonly score: number
}

/** Result of one pruning pass. */
export interface PruneResult {
  readonly bytesBefore: number
  readonly bytesAfter: number
  readonly deletedSearchRows: number
  readonly prunedSessions: readonly string[]
}

/** Deletion notification delivered to registered listeners. */
export type DeletionEvent =
  | { readonly kind: 'session'; readonly projectId: string; readonly sessionId: string }
  | { readonly kind: 'project'; readonly projectId: string }
