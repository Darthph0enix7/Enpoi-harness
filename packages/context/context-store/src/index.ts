/**
 * Per-project SQLite context store, deterministic ledger recorder, supersession
 * helper and git reconciliation for the Enpoi Context System v2 (D3 §5, §8).
 * @module @deepseek-ai/dsh-context-store
 */

export type {
  BoardVersion,
  CompartmentRecord,
  DeletionEvent,
  DigestMapRow,
  FoldLogRow,
  IndexManifestRow,
  JsonObject,
  JsonValue,
  KeeperBlockVersion,
  LedgerEntry,
  LedgerKind,
  LedgerSource,
  LedgerStatus,
  PruneResult,
  SearchDocument,
  SearchHit,
  SearchSource,
} from './types.ts'

export {
  appendContextBoard,
  appendContextCompartment,
  appendContextKeeperBlock,
  appendContextLedger,
  type ContextBoardEventData,
  type ContextCompartmentEventData,
  type ContextKeeperBlockEventData,
  type ContextLedgerEventData,
} from './events.ts'

export {
  CONTEXT_STORE_APPLICATION_ID,
  CONTEXT_STORE_MIGRATIONS,
  CONTEXT_STORE_SCHEMA_VERSION,
  ContextStoreCorruptionError,
  contextDatabasePath,
  contextDatabaseSize,
  openContextDatabase,
  type IncompatibleSignal,
  type OpenContextDatabaseResult,
  type RebuildSignal,
} from './schema.ts'

export {
  CONTEXT_STORE_DEFAULT_MAX_PROJECT_BYTES,
  ContextStore,
  openContextStore,
  type ContextStoreSqlValue,
  type DeletionListener,
  type OpenContextStoreOptions,
  type RebuildStats,
} from './store.ts'

export {
  InvalidProjectIdError,
  assertValidProjectId,
  migrateSessionProject,
  resolveProjectId,
  sessionProjectId,
  type ProjectId,
} from './project.ts'

export {
  advanceSearchMapStep,
  boardSearchText,
  compartmentSearchText,
  deletePrunableSessionSync,
  deleteSearchDocumentSync,
  isSearchMapReady,
  keeperSearchText,
  ledgerSearchText,
  oldestPrunableSession,
  prepareSearchMap,
  searchDocuments,
  searchSessionFor,
  searchTextFor,
  sessionSearchDocuments,
  upsertSearchDocumentSync,
  type SearchMode,
  type SearchOptions,
} from './fts.ts'

export {
  collectSearchDocuments,
  deriveRecorderRows,
  parseFileTouchesFromToolCall,
  parseGitCommitSubjectFromCommand,
  parseGitCommitsFromOutput,
  parseTestRun,
  parseToolArguments,
  recorderRowToEntry,
  recordSessionEvents,
  textOfContent,
  type ParsedGitCommit,
  type ParsedTestRun,
  type RecordResult,
  type RecorderRow,
  type RecorderTarget,
} from './recorder.ts'

export {
  findSupersessionLinks,
  supersessionSubject,
  type SimilarityHook,
  type SupersessionRequest,
  type SupersessionSubject,
} from './supersession.ts'

export {
  reconcileCommit,
  reconcileCommits,
  type GitCommitState,
  type ReconcileOptions,
} from './git.ts'

export {
  rebuildProjectFromEvents,
  type RebuildProjectRequest,
  type RebuildProjectResult,
} from './rebuild.ts'
