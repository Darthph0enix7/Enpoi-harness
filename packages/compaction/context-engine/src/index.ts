/**
 * Pure context-system v2 policy modules (D3 §2–3, §13).
 *
 * Nothing in this package performs I/O or reads a Cordis context. The live
 * engine and the replay bench compose these functions.
 *
 * @module @deepseek-ai/dsh-context-engine
 */

export {
  budgetRatio,
  raiseBudgetForFixedLayers,
  resolveBudget,
  winningOverride,
} from './budget.ts'
export type {
  BudgetOverrideScope,
  BudgetSettings,
  FixedLayerBudget,
  ResolvedBudget,
  ResolveBudgetInput,
} from './budget.ts'

export {
  asSessionSeq,
  classifyEvent,
  classifySessionEvents,
  classifyUserSource,
  finalAssistantSeq,
  isBashTool,
  isEditTool,
  isErrorResult,
  isReadTool,
} from './classify.ts'
export type {
  ClassifiedNode,
  ClassifiedTurn,
  ClassifyOptions,
  RetentionClass,
} from './classify.ts'

export {
  buildTraceLine,
  DEFAULT_TRACE_MAX_CHARS,
  formatList,
  formatTestSummary,
  parseGitCommit,
  parseTestSummary,
  toolCallsFromEvents,
  traceTurnFromEvents,
} from './trace.ts'
export type {
  GitCommitFact,
  TestSummary,
  TraceErrorMarker,
  TraceLineOptions,
  TraceToolCall,
  TraceTurnInput,
} from './trace.ts'

export {
  buildErrorLine,
  citedFiles,
  diagnosticMessage,
  normalizeCommand,
  resolveError,
  resolveErrorLines,
} from './errors.ts'
export type {
  ErrorRecord,
  ErrorResolution,
  LaterActivity,
} from './errors.ts'

export {
  pasteHead,
  planDigest,
  turnDigest,
} from './digest.ts'
export type {
  DigestBudget,
  DigestEntry,
  DigestNode,
  DigestPlan,
  DigestTurn,
  TurnDigestOptions,
  TurnDigestResult,
} from './digest.ts'

export {
  planTailStub,
  stubLine,
} from './stub.ts'
export type {
  TailStubBudget,
  TailStubEntry,
  TailStubOptions,
  TailStubPlan,
} from './stub.ts'

export { resolveScopedEngine } from './scopes.ts'
export type { ContextEngineScopeRow } from './scopes.ts'
export {
  BudgetOverrideSchema,
  contextSettingsSchema,
  defaultContextSettings,
  resolveContextSettings,
  resolveNewInstallContextSettings,
  V2_DEFAULT_FOR_NEW_INSTALLS,
} from './settings.ts'
export type {
  AutoNumber,
  AutoString,
  ContextBoardSettings,
  ContextBudgetOverride,
  ContextBudgetSettings,
  ContextCompartmentSettings,
  ContextEmbeddingSettings,
  ContextEngineMode,
  ContextKeeperSettings,
  ContextMediaSettings,
  ContextRecallSettings,
  ContextSettings,
  ContextSpillSettings,
  ContextStorageSettings,
} from './settings.ts'

export {
  estimateCompartmentTokens,
  buildAppendix,
  buildDeterministicCompartment,
  createCompartmentEstimator,
  dateRangeOf,
  extractIdentifiers,
  planEscalation,
  renderBody,
  traceLines,
} from './deterministic.ts'
export type {
  DeterministicAppendix,
  DeterministicCompartment,
  DeterministicCompartmentBody,
  CompartmentEstimator,
  DeterministicOptions,
  DeterministicReport,
  EscalationCompartment,
  EscalationInput,
  EscalationL5Result,
  EscalationPlan,
  EscalationRecord,
  EscalationStep,
} from './deterministic.ts'

export {
  analyzeTail,
  chunkSpan,
  keeperInputBudget,
  planFold,
  protectedTailTokens,
  tailStartIndex,
  taskUnitCut,
} from './fold-plan.ts'
export type {
  FoldBudget,
  FoldPlan,
  FoldPlanReason,
  TailAnalysis,
} from './fold-plan.ts'

export {
  collectSeqs,
  firstSeq,
  lastSeq,
  spanTokens,
  turnTokens,
} from './fold-types.ts'
export type {
  FoldChunk,
  FoldNode,
  FoldNodeKind,
  FoldSpan,
  FoldTurn,
  TaskUnitCut,
} from './fold-types.ts'

export {
  buildKeeperPrompt,
} from './keeper-prompt.ts'
export type {
  KeeperLedgerInput,
  KeeperPrompt,
  KeeperPromptInput,
} from './keeper-prompt.ts'

export {
  KEEPER_FIELD_LIMITS,
  KEEPER_OUTPUT_KEYS,
  KEEPER_OUTPUT_SCHEMA,
  emptyKeeperOutput,
} from './keeper-schema.ts'
export type {
  KeeperChange,
  KeeperDecision,
  KeeperDirective,
  KeeperDirectiveStatus,
  KeeperFix,
  KeeperMemoryCandidate,
  KeeperOpenItem,
  KeeperOutput,
} from './keeper-schema.ts'

export {
  chunkIdentifiers,
  chunkUserTexts,
  parseKeeperJson,
  validateDirectiveQuotes,
  validateKeeperOutput,
  validateKeeperShape,
} from './validate.ts'
export type {
  KeeperCoverage,
  KeeperValidationCode,
  KeeperValidationContext,
  KeeperValidationError,
  KeeperValidationResult,
} from './validate.ts'

export {
  compartmentPrice,
  buildTierMergeRequest,
  mergeCompartments,
  planTierMerge,
} from './tier-merge.ts'
export type {
  MergeableCompartment,
  MergedCompartment,
  TierMergeInput,
  TierMergeOptions,
  TierMergePlan,
  TierMergeRequest,
  TierMergeRequestInput,
} from './tier-merge.ts'

export {
  renderKeeperBlock,
} from './keeper-block.ts'
export type {
  KeeperBlock,
  KeeperBlockInput,
  KeeperBlockLedgerRow,
  KeeperNarrative,
} from './keeper-block.ts'

export {
  checkSpanStale,
  foldReducer,
  initialFoldState,
  restoreFoldState,
  serializeFoldPrepared,
  shouldApply,
} from './fold-state.ts'
export type {
  ApplyDecision,
  ApplyObservation,
  ApplyReason,
  FoldEvent,
  FoldMachineState,
  FoldPreparedPayload,
  FoldState,
  StaleCheck,
} from './fold-state.ts'

export type {
  ContextFoldPreparedChunk,
  ContextFoldPreparedEventData,
  ContextFoldPreparedSpan,
  ContextFoldPreparedTurn,
  ContextFoldTrigger,
} from './events.ts'

export {
  collectRecorderFacts,
  mergeRecorderFacts,
  parseCommitFacts,
  renderRecorderFacts,
} from './recorder-facts.ts'
export type {
  RecorderCommitFact,
  RecorderFacts,
  RecorderFactsAppendix,
  RecorderFileFact,
  RecorderFixFact,
  RecorderTestFact,
} from './recorder-facts.ts'
