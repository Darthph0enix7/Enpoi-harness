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
  resolveBudget,
  winningOverride,
} from './budget.ts'
export type {
  BudgetOverrideScope,
  BudgetSettings,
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

export {
  BudgetOverrideSchema,
  contextSettingsSchema,
  defaultContextSettings,
  resolveContextSettings,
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
