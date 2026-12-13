/**
 * enpoi-whiteboard — the free-form Markdown board (D3 §6).
 *
 * One board is one plain Markdown text per ROOT session tree, stored in the
 * shared settings namespace `enpoi-orchestration.board`. The agent reads and
 * edits it like a file through two tools:
 *
 * - `board_read()` -> `{ text, version }`
 * - `board_write({ text, baseVersion })` -> full replace
 * - `board_write({ old, new, baseVersion })` -> literal unique-match edit
 *
 * Every write carries `baseVersion`; a mismatch returns a conflict with the
 * current version, so concurrent subagents cannot overwrite each other. Children
 * read the root's board and may write only when `context.board.subagentsWrite`
 * is on (their writes are attributed). The board is injected as an append-only
 * runtime-context contribution (order 140); the runtime-context layer emits a
 * new snapshot only when the text changes.
 *
 * The legacy per-scope entry store (global/project/session) stays readable and
 * is rendered deterministically into the text on first read. The five old
 * entry tools remain registered as thin deprecated aliases for one release and
 * are hidden from the tool-group menu.
 *
 * @module dsh-enpoi-whiteboard
 */

import { copyFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { ToolRuntime } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import Schema from '@deepseek-ai/schemastery'
import { readOrchestrationDocument, type SettingsDocumentReader } from 'dsh-enpoi-contracts'
import { resolveBudget, resolveContextSettings } from '@deepseek-ai/dsh-context-engine'
import {
  normalizeStore,
  resolveBoard,
  type BoardScopeFacts,
  type ResolvedBoard,
} from './board'
import {
  BOARD_CONTEXT_NAME,
  BOARD_CONTEXT_ORDER,
  FALLBACK_SOFT_LIMIT,
  applyBoardEdit,
  boardBudgetSettings,
  estimateTokens,
  migrateLegacyWhiteboard,
  normalizeBoardStore,
  readBoardRecord,
  renderBoardInjection,
  resolveBoardBudgetTokens,
  writeBoardRecord,
  type BoardBudgetSettings,
  type BoardStore,
} from './board-text'
import { classifySessionAuthority, type SessionAuthorityHeader } from './session-authority'
import {
  assembleProjectBriefing,
  briefingRoleEnabled,
  resolveBriefingTokens,
  type BriefingSettings,
} from './briefing'

/** Cordis plugin name (kept so presets and capability rows stay valid). */
export const name = 'enpoi-whiteboard'

/** The board's storage namespace is a shared service; tools are the write path. */
export const inject = ['tools']

/** Mark a schema subtree live-editable; the pre-0.1.7 vendored schemastery build predates `.volatile()`. */
function live<T extends object>(schema: T): T {
  return (schema as T & { volatile?: () => T }).volatile?.() ?? schema
}

/** Read one effective numeric Config field (Volatile ref on 0.1.7+, plain value before it). */
function value(field: number | Volatile<number> | undefined): number | undefined {
  if (field === undefined) return undefined
  if (typeof field === 'number') return field
  return field.get()
}

/** Live-editable board config. */
export interface Config {
  /**
   * Explicit budget override for tests/tools. Omitted in production so the
   * budget scales with the session soft limit through `context.board.*`.
   */
  budgetTokens?: Volatile<number>
}

export const Config = Schema.object({
  budgetTokens: live(Schema.number()),
})

/** Resolved plugin config. */
interface ResolvedConfig {
  budgetTokens?: number
}

/** The structural slice of the settings service this plugin uses. */
interface SettingsLike extends SettingsDocumentReader {
  get?: (ns: string) => unknown
  describeNamespace?: (ns: string) => { ns: string; value?: unknown } | undefined
  describe?: () => Array<{ ns: string; revision?: number; value?: unknown }>
  mutate?: (
    ns: string,
    ops: Array<{ op: 'set'; path: string[]; value: unknown }>,
    expectedRevision?: number,
  ) => Promise<unknown>
}

/** Structural session header fields this plugin reads. */
interface HeaderLike extends SessionAuthorityHeader {
  cwd?: string
}

/** Structural live session face (tool identity and the sessions service). */
interface SessionLike {
  id?: unknown
  header?: HeaderLike
  append?: (type: string, data: unknown, opts?: { ignorable?: true }) => unknown
  /** Live log length (runtime-context and briefing readers). */
  seq?: number
  /** Live event access by sequence (runtime-context and briefing readers). */
  // `any` keeps the service structurally assignable from the session's branded
  // sequence type; this plugin only reads, never owns, the log handle.
  eventAt?: (seq: any) => { type?: string; data?: unknown } | undefined
}

/** Structural live sessions registry. */
interface SessionsLike {
  get?: (id: string) => SessionLike | undefined
}

/** Structural persistence read for a non-live parent. */
interface PersistenceLike {
  stat?: (id: string, options?: { signal?: AbortSignal }) => Promise<{ header?: HeaderLike } | undefined>
}

/** The structural slice of the tool-execution identity this plugin uses. */
interface ToolExecLike {
  agent?: {
    session?: SessionLike
  }
}

/** The structural slice of `systemPrompt` this plugin uses. */
interface SystemPromptLike {
  context?: (contribution: {
    name: string
    order: number
    text: string | ((assembly: { session?: SessionLike }) => string)
  }) => () => void
  section?: (section: {
    name: string
    order: number
    text: string | ((assembly: { session?: SessionLike }) => string)
  }) => () => void
}

/** Shared settings namespace (owned by enpoi-capabilities). */
const ORCH_NS = 'enpoi-orchestration'
/** New free-form board store key. */
const BOARD_KEY = 'board'
/** Legacy per-scope whiteboard key (read for migration and Oracle only). */
const LEGACY_KEY = 'whiteboard'

function settingsOf(ctx: Context): SettingsLike | undefined {
  try {
    return ctx.get('settings') as SettingsLike | undefined
  } catch {
    return undefined
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Stringify an error without letting a hostile `toString` throw. */
function errorText(error: unknown): string {
  try {
    return String(error)
  } catch {
    return 'unknown error'
  }
}

/** Bound text by code points with an explicit truncation marker. */
function boundText(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`
}

/** Escape control characters in one dynamic receipt value. */
function escapeControls(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, (char) => {
    if (char === '\n') return '\\n'
    if (char === '\r') return '\\r'
    if (char === '\t') return '\\t'
    const code = char.codePointAt(0) ?? 0
    return `\\u${code.toString(16).padStart(4, '0')}`
  })
}

/** Escape and bound one refusal/receipt value. */
function safeMessage(message: string): string {
  return boundText(escapeControls(String(message)), 600)
}

/** A read result. */
export interface BoardReadValue {
  ok: true
  /** The whole Markdown board text. */
  text: string
  /** Current board version (0 when not yet persisted). */
  version: number
  /** Estimated tokens of the text. */
  tokens: number
  /** Effective budget in tokens. */
  budget: number
  /** Whether the current text is over budget (a write must shorten it). */
  overBudget: boolean
  /** True when the text was rendered from the legacy entry store. */
  migrated: boolean
  /** Epoch ms of the stored board's last write, when known. */
  updatedAt?: number
  /** Author of the stored board's last write, when known. */
  author?: string
}

/** A version-mismatch result. */
export interface BoardConflictValue {
  ok: false
  reason: 'conflict'
  message: string
  /** The current board version to retry against. */
  version: number
  /** The current text size. */
  tokens: number
  budget: number
}

/** A refused write (uniqueness, budget, authorization, malformed args). */
export interface BoardRefusalValue {
  ok: false
  reason: 'refused'
  message: string
  version?: number
  tokens?: number
  budget?: number
}

/** A successful write. */
export interface BoardWriteValue {
  ok: true
  op: 'replace' | 'edit' | 'unchanged'
  version: number
  tokens: number
  budget: number
  /** Whether the stored text changed. */
  changed: boolean
}

/** A successful migration report (used by tests and the W47 report). */
export interface BoardMigrationReport {
  rootSessionId: string
  text: string
  chars: number
  tokens: number
  counts: ReturnType<typeof migrateLegacyWhiteboard>['counts']
}

/** The root identity one tool call or assembly resolves. */
interface RootIdentity {
  rootId: string
  rootCwd: string
  /** Context-store project id (workspace id, else `session-<rootId>`). */
  projectId: string
  /** Workspace path, if the project is a registered workspace. */
  projectPath: string | undefined
  currentId: string
  currentHeader: HeaderLike
  isChild: boolean
  author: string
}

/** The resolved facts for a root tree. */
function rootFacts(identity: RootIdentity): BoardScopeFacts {
  return {
    sessionId: identity.rootId,
    projectId: identity.projectId,
    ...identity.projectPath === undefined ? {} : { projectPath: identity.projectPath },
  }
}

/** The workspace registry slice the board uses to resolve its project id. */
export interface WorkspaceRegistryLike {
  list?: () => ReadonlyArray<{ id?: unknown; path?: unknown }>
}

/**
 * Resolve the context-store project identity for one session cwd from a
 * registry slice. Pure so the Oracle/Council derived view can reuse it without
 * a board Context: the context store keys a project by its workspace-registry
 * id and falls back to `session-<id>` for an unregistered directory.
 * @param registry - the workspace registry (or a `list()`-bearing slice).
 * @param cwd - session working directory.
 * @param fallbackSessionId - session id used for the pseudo-project fallback.
 * @returns the project id and matched workspace path when known.
 */
export function projectIdentityFor(
  registry: WorkspaceRegistryLike | undefined,
  cwd: string | undefined,
  fallbackSessionId: string,
): { projectId: string; projectPath: string | undefined } {
  const path = typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
  if (path !== undefined) {
    let canonical: string | undefined
    try {
      canonical = realpathSync(path)
    } catch {
      canonical = undefined
    }
    for (const workspace of registry?.list?.() ?? []) {
      if (typeof workspace.id !== 'string' || typeof workspace.path !== 'string') continue
      if (workspace.path === path || workspace.path === canonical) {
        return { projectId: workspace.id, projectPath: workspace.path }
      }
    }
  }
  return { projectId: `session-${fallbackSessionId}`, projectPath: path }
}

/**
 * Resolve the context-store project identity for one session cwd. The context
 * store keys a project by its workspace-registry id and falls back to
 * `session-<id>` for an unregistered directory; the board follows the same
 * rule so a new orchestrator session in the same project inherits the board.
 * Synchronous on purpose: the runtime-context and child-briefing seams cannot
 * await. `resolveByPath` is realpath-normalized, so we canonicalize the cwd and
 * compare it with the registry's canonical paths.
 * @param ctx - context carrying an optional workspace registry.
 * @param cwd - session working directory.
 * @param fallbackSessionId - session id used for the pseudo-project fallback.
 * @returns the project id and workspace path when known.
 */
function projectIdentity(ctx: Context, cwd: string | undefined, fallbackSessionId: string): { projectId: string; projectPath: string | undefined } {
  return projectIdentityFor(ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined, cwd, fallbackSessionId)
}

/** Resolve a session header by id through the live registry, then persistence. */
async function headerOf(ctx: Context, id: string): Promise<HeaderLike | undefined> {
  const sessions = ctx.get('sessions') as SessionsLike | undefined
  const live = sessions?.get?.(id)
  if (live?.header !== undefined) return live.header
  const persistence = ctx.get('sessionPersistence') as PersistenceLike | undefined
  try {
    return (await persistence?.stat?.(id))?.header
  } catch {
    return undefined
  }
}

/** Walk the parent chain to the root session. */
async function rootIdentity(ctx: Context, exec: ToolExecLike | undefined): Promise<RootIdentity | { error: string }> {
  const current = exec?.agent?.session
  const header = current?.header
  const currentId = typeof current?.id === 'string' ? current.id : typeof header?.id === 'string' ? header.id : ''
  if (currentId.length === 0 || header === undefined) {
    return { error: 'board authoring requires a trusted session header' }
  }
  let rootId = currentId
  let rootHeader: HeaderLike | undefined = header
  let parent = typeof header.parentSession === 'string' && header.parentSession.length > 0 ? header.parentSession : undefined
  const seen = new Set<string>([currentId])
  for (let depth = 0; depth < 32 && parent !== undefined && !seen.has(parent); depth += 1) {
    seen.add(parent)
    const next = await headerOf(ctx, parent)
    if (next === undefined) {
      rootId = parent
      rootHeader = undefined
      break
    }
    rootId = typeof next.id === 'string' && next.id.length > 0 ? next.id : parent
    rootHeader = next
    parent = typeof next.parentSession === 'string' && next.parentSession.length > 0 ? next.parentSession : undefined
    if (parent === undefined) break
  }
  const authority = classifySessionAuthority(header)
  const isChild = authority.kind !== 'root'
  const rootCwd = rootHeader?.cwd ?? header.cwd ?? ''
  const project = projectIdentity(ctx, rootCwd, rootId)
  return {
    rootId,
    rootCwd,
    projectId: project.projectId,
    projectPath: project.projectPath,
    currentId,
    currentHeader: header,
    isChild,
    author: isChild ? `subagent:${currentId}` : `root:${currentId}`,
  }
}

/** Synchronous root walk for the runtime-context contribution (live parents only). */
function rootIdentitySync(ctx: Context, session: SessionLike | undefined): RootIdentity | undefined {
  const current = session
  const header = current?.header
  const currentId = typeof current?.id === 'string' ? current.id : typeof header?.id === 'string' ? header.id : ''
  if (currentId.length === 0 || header === undefined) return undefined
  const sessions = ctx.get('sessions') as SessionsLike | undefined
  let rootId = currentId
  let rootHeader: HeaderLike | undefined = header
  let parent = typeof header.parentSession === 'string' && header.parentSession.length > 0 ? header.parentSession : undefined
  const seen = new Set<string>([currentId])
  for (let depth = 0; depth < 32 && parent !== undefined && !seen.has(parent); depth += 1) {
    seen.add(parent)
    const next = sessions?.get?.(parent)?.header
    if (next === undefined) {
      rootId = parent
      rootHeader = undefined
      break
    }
    rootId = typeof next.id === 'string' && next.id.length > 0 ? next.id : parent
    rootHeader = next
    parent = typeof next.parentSession === 'string' && next.parentSession.length > 0 ? next.parentSession : undefined
  }
  const isChild = classifySessionAuthority(header).kind !== 'root'
  const rootCwd = rootHeader?.cwd ?? header.cwd ?? ''
  const project = projectIdentity(ctx, rootCwd, rootId)
  return {
    rootId,
    rootCwd,
    projectId: project.projectId,
    projectPath: project.projectPath,
    currentId,
    currentHeader: header,
    isChild,
    author: isChild ? `subagent:${currentId}` : `root:${currentId}`,
  }
}

/** A strict mutation-read result. */
type StrictDocumentRead =
  | { ok: true; document: Record<string, unknown> | undefined; revision?: number }
  | { ok: false; message: string }

/**
 * Read the orchestration document for a mutation. Any surface throw refuses,
 * so a transient read failure can never be mistaken for an empty board.
 */
function strictDocument(settings: SettingsLike | undefined): StrictDocumentRead {
  if (settings === undefined) return { ok: false, message: 'settings service unavailable — board not written' }
  let sawSurface = false
  let revision: number | undefined
  let document: Record<string, unknown> | undefined
  let descriptor: { ns: string; revision?: number; value?: unknown } | undefined
  if (typeof settings.describe === 'function') {
    sawSurface = true
    try {
      const entries = settings.describe()
      descriptor = entries.find((entry) => entry.ns === ORCH_NS)
      if (descriptor !== undefined) revision = descriptor.revision
    } catch (error) {
      return { ok: false, message: `board read failed — board not written (${errorText(error)})` }
    }
  }
  if (descriptor?.value !== undefined) {
    if (!isObjectRecord(descriptor.value)) return { ok: false, message: 'orchestration document is malformed — board not written' }
    document = descriptor.value
  } else {
    if (typeof settings.get === 'function') {
      sawSurface = true
      try {
        const value = settings.get(ORCH_NS)
        if (value !== undefined) {
          if (!isObjectRecord(value)) return { ok: false, message: 'orchestration document is malformed — board not written' }
          document = value
        }
      } catch (error) {
        return { ok: false, message: `board read failed — board not written (${errorText(error)})` }
      }
    }
    if (document === undefined && typeof settings.describeNamespace === 'function') {
      sawSurface = true
      try {
        const narrow = settings.describeNamespace(ORCH_NS)
        if (narrow?.value !== undefined) {
          if (!isObjectRecord(narrow.value)) return { ok: false, message: 'orchestration document is malformed — board not written' }
          document = narrow.value
        }
      } catch (error) {
        return { ok: false, message: `board read failed — board not written (${errorText(error)})` }
      }
    }
  }
  if (!sawSurface) return { ok: false, message: 'settings service unavailable — board not written' }
  return { ok: true, document, revision }
}

/** Fail-open read of the orchestration document (never throws). */
function documentOf(ctx: Context): Record<string, unknown> | undefined {
  try {
    return readOrchestrationDocument(settingsOf(ctx))
  } catch {
    return undefined
  }
}

/** The live or migrated board state for one root tree. */
interface CurrentBoard {
  store: BoardStore
  text: string
  version: number
  migrated: boolean
  updatedAt: number
  author?: string
  settings: BoardBudgetSettings
}

/** Resolve the current text for a root tree, migrating the legacy store on first read. */
function currentBoard(document: Record<string, unknown> | undefined, identity: RootIdentity): CurrentBoard {
  const settings = boardBudgetSettings(document)
  const store = normalizeBoardStore(document?.[BOARD_KEY])
  const record = readBoardRecord(store, identity.projectId)
  if (record !== undefined) {
    return {
      store,
      text: record.text,
      version: record.version,
      migrated: false,
      updatedAt: record.updatedAt,
      ...(record.author === undefined ? {} : { author: record.author }),
      settings,
    }
  }
  // Migrate a pre-project store keyed by root session id on first read. The
  // write path then persists it under the project id, so a NEW orchestrator
  // session in the same project inherits the same board.
  const rootRecord = identity.rootId === identity.projectId ? undefined : readBoardRecord(store, identity.rootId)
  if (rootRecord !== undefined) {
    return {
      store,
      text: rootRecord.text,
      version: rootRecord.version,
      migrated: true,
      updatedAt: rootRecord.updatedAt,
      ...(rootRecord.author === undefined ? {} : { author: rootRecord.author }),
      settings,
    }
  }
  const legacy = normalizeStore(document?.[LEGACY_KEY])
  const migration = migrateLegacyWhiteboard(legacy, rootFacts(identity))
  return { store, text: migration.text, version: 0, migrated: migration.text.length > 0, updatedAt: 0, settings }
}

/**
 * The effective input window from the live token meter, when it can answer.
 */
function contextWindowForSession(ctx: Context, session: unknown): number | undefined {
  const meter = ctx.get('tokenMeter') as
    | { contextPressure?: (session: unknown) => { contextWindow?: number } | undefined }
    | undefined
  try {
    const pressure = meter?.contextPressure?.(session)
    if (typeof pressure?.contextWindow === 'number' && pressure.contextWindow > 0) return pressure.contextWindow
  } catch {
    // A meter failure falls through to the conservative fallback.
  }
  return undefined
}

function contextWindowFor(ctx: Context, exec: ToolExecLike | undefined): number | undefined {
  return contextWindowForSession(ctx, exec?.agent?.session)
}

/** Resolve the effective budget for one call. */
function budgetFor(
  ctx: Context,
  exec: ToolExecLike | undefined,
  identity: RootIdentity,
  config: ResolvedConfig,
  document: Record<string, unknown> | undefined,
  settings: BoardBudgetSettings,
): number {
  void identity
  if (config.budgetTokens !== undefined) return config.budgetTokens
  // An explicit soft override stays authoritative for tests/operators.
  if (settings.softTokens !== undefined) return resolveBoardBudgetTokens(settings.softTokens, settings)
  const window = contextWindowFor(ctx, exec)
  if (window !== undefined) {
    // Same resolver the compaction engine uses, so the board block is a true
    // slice of the session soft budget (D3 §3), not a local approximation.
    const contextSettings = resolveContextSettings(document?.context)
    return resolveBudget({ window, settings: contextSettings }).board
  }
  return resolveBoardBudgetTokens(undefined, settings)
}

/** Read the board for one root tree. */
export function boardReadValue(
  ctx: Context,
  identity: RootIdentity,
  config: ResolvedConfig = {},
): BoardReadValue {
  const document = documentOf(ctx)
  const current = currentBoard(document, identity)
  const budget = budgetFor(ctx, undefined, identity, config, document, current.settings)
  const tokens = estimateTokens(current.text)
  return {
    ok: true,
    text: current.text,
    version: current.version,
    tokens,
    budget,
    overBudget: tokens > budget,
    migrated: current.migrated,
    updatedAt: current.updatedAt,
    ...(current.author === undefined ? {} : { author: current.author }),
  }
}

/**
 * Persist a first-read migration so the project board text really exists in
 * the store instead of being re-rendered from legacy entries on every read.
 * The legacy document is never mutated; the migrated text is written under the
 * project key with the source record's version carried forward. A settings
 * conflict retries, a revision fence keeps concurrent readers from clobbering
 * each other, and a failed persistence still returns the rendered text so a
 * read never fails closed.
 * @param ctx - owning Host Context.
 * @param identity - the root tree whose board is read.
 * @param value - the just-rendered read value.
 * @returns the read value, upgraded to the persisted version when the write landed.
 */
async function persistMigratedBoard(
  ctx: Context,
  identity: RootIdentity,
  value: BoardReadValue,
): Promise<BoardReadValue> {
  if (!value.migrated || value.text.trim().length === 0) return value
  const settings = settingsOf(ctx)
  if (settings?.mutate === undefined) return value
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const strict = strictDocument(settings)
    if (!strict.ok) return value
    const store = normalizeBoardStore(strict.document?.[BOARD_KEY])
    if (readBoardRecord(store, identity.projectId) !== undefined) return value
    const now = Date.now()
    // A legacy render starts at v0 and becomes v1; moving a pre-project text
    // board keeps its version (the content did not change).
    const nextStore = writeBoardRecord(
      store,
      identity.projectId,
      value.text,
      'migration',
      now,
      Math.max(0, value.version - 1),
    )
    if (identity.rootId !== identity.projectId) delete nextStore.boards[identity.rootId]
    try {
      await settings.mutate(ORCH_NS, [{ op: 'set', path: [BOARD_KEY], value: nextStore }], strict.revision)
    } catch (error) {
      if ((error as { code?: string })?.code === 'SETTINGS_CONFLICT' && attempt < 2) continue
      return value
    }
    const record = readBoardRecord(nextStore, identity.projectId)
    return {
      ...value,
      version: record?.version ?? value.version + 1,
      updatedAt: now,
      author: 'migration',
    }
  }
  return value
}

/** Read a board and durably migrate the legacy entry store on first read. */
async function readBoardPersisting(
  ctx: Context,
  identity: RootIdentity,
  config: ResolvedConfig = {},
): Promise<BoardReadValue> {
  return persistMigratedBoard(ctx, identity, boardReadValue(ctx, identity, config))
}

/** The event payload shape `context/board` carries (matches the context store). */
interface BoardVersionEvent {
  id: string
  projectId: string
  sessionId: string
  version: number
  text: string
  author: string
  createdAt: string
}

/** Find the session that should receive the board history event. */
function eventSession(ctx: Context, exec: ToolExecLike | undefined, rootId: string): SessionLike | undefined {
  const current = exec?.agent?.session
  if (typeof current?.id === 'string' && current.id === rootId) return current
  const sessions = ctx.get('sessions') as SessionsLike | undefined
  return sessions?.get?.(rootId) ?? current
}

/** Append one recoverable board version event; a history failure never fails the write. */
function appendBoardVersion(ctx: Context, exec: ToolExecLike | undefined, rootId: string, event: BoardVersionEvent): void {
  const session = eventSession(ctx, exec, rootId)
  if (session?.append === undefined) {
    process.stderr.write('[enpoi-whiteboard] no live session for board history event\n')
    return
  }
  try {
    session.append('context/board', { version: event }, { ignorable: true })
  } catch (error) {
    process.stderr.write(`[enpoi-whiteboard] board history append failed: ${errorText(error)}\n`)
  }
}

/** One committed write. */
type CommitBoardResult =
  | { ok: true; value: BoardWriteValue }
  | { ok: false; value: BoardConflictValue | BoardRefusalValue }

/**
 * Commit one board transition under the settings revision fence and the
 * per-board version CAS. `apply` maps the current text to the next text (or a
 * refusal). A version mismatch is a conflict, not a retry.
 */
async function commitBoard(
  ctx: Context,
  config: ResolvedConfig,
  identity: RootIdentity,
  exec: ToolExecLike | undefined,
  args: Record<string, unknown>,
): Promise<CommitBoardResult> {
  const requested = typeof args.baseVersion === 'number' && Number.isFinite(args.baseVersion)
    ? Math.floor(args.baseVersion)
    : undefined
  if (requested === undefined || requested < 0) {
    return { ok: false, value: { ok: false, reason: 'refused', message: 'baseVersion is required (use board_read first)' } }
  }
  const settings = settingsOf(ctx)
  if (settings?.mutate === undefined) {
    return { ok: false, value: { ok: false, reason: 'refused', message: 'settings service unavailable — board not written' } }
  }
  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const strict = strictDocument(settings)
    if (!strict.ok) return { ok: false, value: { ok: false, reason: 'refused', message: strict.message } }
    const document = strict.document
    const current = currentBoard(document, identity)
    const budget = budgetFor(ctx, exec, identity, config, document, current.settings)
    const currentTokens = estimateTokens(current.text)
    if (requested !== current.version) {
      return {
        ok: false,
        value: {
          ok: false,
          reason: 'conflict',
          message: `version conflict: baseVersion ${requested} but the board is at version ${current.version}; board_read and retry`,
          version: current.version,
          tokens: currentTokens,
          budget,
        },
      }
    }
    const applied = applyWriteArgs(args, current.text)
    if (!applied.ok) return { ok: false, value: { ok: false, reason: 'refused', message: applied.message } }
    if (applied.text === current.text) {
      return {
        ok: true,
        value: { ok: true, op: 'unchanged', version: current.version, tokens: currentTokens, budget, changed: false },
      }
    }
    const tokens = estimateTokens(applied.text)
    if (tokens > budget) {
      return {
        ok: false,
        value: {
          ok: false,
          reason: 'refused',
          message: `over budget: the write is ${tokens} tokens (budget ${budget}); current board is ${currentTokens} tokens at version ${current.version}. Shorten the text and retry.`,
          version: current.version,
          tokens,
          budget,
        },
      }
    }
    const now = Date.now()
    const nextStore = writeBoardRecord(current.store, identity.projectId, applied.text, identity.author, now, current.version)
    if (identity.rootId !== identity.projectId) delete nextStore.boards[identity.rootId]
    try {
      await settings.mutate(ORCH_NS, [{ op: 'set', path: [BOARD_KEY], value: nextStore }], strict.revision)
    } catch (error) {
      lastError = error
      if ((error as { code?: string })?.code === 'SETTINGS_CONFLICT' && attempt < 2) continue
      return { ok: false, value: { ok: false, reason: 'refused', message: `board write failed: ${errorText(error)}` } }
    }
    const record = readBoardRecord(nextStore, identity.projectId)
    if (record !== undefined) {
      appendBoardVersion(ctx, exec, identity.rootId, {
        id: `${identity.projectId}:${record.version}`,
        projectId: identity.projectId,
        sessionId: identity.rootId,
        version: record.version,
        text: record.text,
        author: identity.author,
        createdAt: new Date(now).toISOString(),
      })
    }
    return {
      ok: true,
      value: { ok: true, op: applied.op, version: record?.version ?? current.version + 1, tokens, budget, changed: true },
    }
  }
  return {
    ok: false,
    value: { ok: false, reason: 'refused', message: `board write failed after retries: ${errorText(lastError)}` },
  }
}

/** Resolve full-replace vs literal-edit arguments. */
function applyWriteArgs(
  args: Record<string, unknown>,
  currentText: string,
): { ok: true; text: string; op: 'replace' | 'edit' } | { ok: false; message: string } {
  const hasText = Object.hasOwn(args, 'text')
  const hasEdit = Object.hasOwn(args, 'old') || Object.hasOwn(args, 'new')
  if (hasText && hasEdit) return { ok: false, message: 'pass either text (full replace) or old/new (literal edit), not both' }
  if (hasText) {
    if (typeof args.text !== 'string') return { ok: false, message: 'text must be a string' }
    return { ok: true, text: args.text, op: 'replace' }
  }
  if (typeof args.old !== 'string' || typeof args.new !== 'string') {
    return { ok: false, message: 'a literal edit requires string old and new; a full replace requires text' }
  }
  const edited = applyBoardEdit(currentText, args.old, args.new)
  if (!edited.ok) return { ok: false, message: edited.message }
  return { ok: true, text: edited.text, op: 'edit' }
}

/** Render a read value for the model. */
function renderRead(value: BoardReadValue): string {
  const footer = `— board v${value.version} · ${value.tokens}/${value.budget} tokens${value.overBudget ? ' · OVER BUDGET' : ''}${value.migrated ? ' · migrated from legacy entries' : ''}`
  if (value.text.trim().length === 0) return `Board is empty (v${value.version}, 0/${value.budget} tokens). Use board_write to start it.`
  return `${value.text}${value.text.endsWith('\n') ? '' : '\n'}\n${footer}`
}

/** Render a write result (success, conflict, or refusal). */
function renderWrite(value: BoardWriteValue | BoardConflictValue | BoardRefusalValue): string {
  if (value.ok === false) {
    const current = typeof value.version === 'number' ? ` current v${value.version}` : ''
    return `${value.reason === 'conflict' ? 'Board conflict' : 'Board write refused'}: ${safeMessage(value.message)}${current}`
  }
  if (!value.changed) return `Board unchanged (v${value.version} · ${value.tokens}/${value.budget} tokens).`
  return `Board ${value.op === 'edit' ? 'edited' : 'written'} (v${value.version} · ${value.tokens}/${value.budget} tokens).`
}

/** The result property set declared once so schemas cannot drift. */
const BOARD_RESULT_PROPERTIES = {
  ok: { type: 'boolean' as const },
  reason: { type: 'string' as const },
  message: { type: 'string' as const },
  text: { type: 'string' as const },
  op: { type: 'string' as const },
  version: { type: 'number' as const },
  tokens: { type: 'number' as const },
  budget: { type: 'number' as const },
  overBudget: { type: 'boolean' as const },
  migrated: { type: 'boolean' as const },
  changed: { type: 'boolean' as const },
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Resolve one read render value, failing loud if the schema and renderer drift. */
function readRenderValue(value: JsonValue): BoardReadValue {
  if (isObject(value) && value.ok === true && typeof value.text === 'string' && typeof value.version === 'number') {
    return value as unknown as BoardReadValue
  }
  throw new Error('board_read rendered a value outside its output schema')
}

/** Resolve one write render value. */
function writeRenderValue(value: JsonValue): BoardWriteValue | BoardConflictValue | BoardRefusalValue {
  if (isObject(value) && typeof value.ok === 'boolean') return value as unknown as BoardWriteValue
  throw new Error('board_write rendered a value outside its output schema')
}

/**
 * Register the board tools. The old entry tools stay as deprecated aliases so
 * a preset or policy that still names them does not break for one release; the
 * tool-group menu exposes only `board_read` and `board_write`.
 */
function registerTools(ctx: Context, config: ResolvedConfig): void {
  const tools: ToolRuntime | undefined = ctx.tools
  if (tools === undefined) {
    process.stderr.write('[enpoi-whiteboard] no tools service — board tools not mounted\n')
    return
  }

  tools.register({
    name: 'board_read',
    description: [
      'Read the project briefing board for this session tree: one free-form Markdown text shared by the root session and its subagents, plus its current version.',
      'It is the durable project briefing — what the project is, its vision, where the code and docs live, conventions, and the current focus — kept short. Every write must carry the version returned here as baseVersion. Children read the root\'s board; use ctx_search for history, not the board.',
    ].join(' '),
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ...BOARD_RESULT_PROPERTIES },
        required: ['ok', 'text', 'version', 'tokens', 'budget', 'overBudget', 'migrated'],
      },
      render: (_args: unknown, value: JsonValue) => [{ type: 'text', text: renderRead(readRenderValue(value)) }],
    },
    isConcurrencySafe: () => true,
    async execute(_args: unknown, exec: ToolExecLike) {
      const identity = await rootIdentity(ctx, exec)
      if ('error' in identity) {
        return { ok: true, text: '', version: 0, tokens: 0, budget: 0, overBudget: false, migrated: false, message: identity.error }
      }
      return readBoardPersisting(ctx, identity, config)
    },
  })

  tools.register({
    name: 'board_write',
    description: [
      'Write the project briefing board for this session tree. Full replace: pass { text, baseVersion }. Literal edit: pass { old, new, baseVersion }; old must occur exactly once (same semantics as the file edit tool).',
      'Keep it durable and short — what the fleet must not have to repeat, not a transcript; update it when the project changes, not every turn. A stale baseVersion returns a conflict with the current version — re-read and retry. A write over the board budget is refused with the current size, so shorten the text. Identical content is a no-op.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Full replacement text' },
        old: { type: 'string', description: 'Literal text to replace (unique match required)' },
        new: { type: 'string', description: 'Replacement for old (may be empty to delete)' },
        baseVersion: { type: 'number', description: 'Version returned by board_read; required for every write' },
      },
      required: ['baseVersion'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ...BOARD_RESULT_PROPERTIES },
        required: ['ok'],
      },
      render: (_args: unknown, value: JsonValue) => [{ type: 'text', text: renderWrite(writeRenderValue(value)) }],
    },
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, exec: ToolExecLike) {
      const identity = await rootIdentity(ctx, exec)
      if ('error' in identity) return { ok: false, reason: 'refused', message: identity.error }
      const document = documentOf(ctx)
      const settings = boardBudgetSettings(document)
      if (identity.isChild && !settings.subagentsWrite) {
        return {
          ok: false,
          reason: 'refused',
          message: 'subagents read the board by default; the root session writes it (enable context.board.subagentsWrite to allow attributed child writes)',
        }
      }
      const committed = await commitBoard(ctx, config, identity, exec, args)
      return committed.value
    },
  })

  // ── Deprecated aliases (hidden from the menu, removed next release) ────────

  tools.register({
    name: 'whiteboard_read',
    description: 'Deprecated alias for board_read (reads the project briefing text).',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ...BOARD_RESULT_PROPERTIES },
        required: ['ok', 'text', 'version', 'tokens', 'budget', 'overBudget', 'migrated'],
      },
      render: (_args: unknown, value: JsonValue) => [{ type: 'text', text: renderRead(readRenderValue(value)) }],
    },
    isConcurrencySafe: () => true,
    async execute(_args: unknown, exec: ToolExecLike) {
      const identity = await rootIdentity(ctx, exec)
      if ('error' in identity) {
        return { ok: true, text: '', version: 0, tokens: 0, budget: 0, overBudget: false, migrated: false, message: identity.error }
      }
      return readBoardPersisting(ctx, identity, config)
    },
  })

  tools.register({
    name: 'whiteboard_write',
    description: 'Deprecated alias for board_write: writes the project briefing text. Pass { text, baseVersion } or { old, new, baseVersion }; legacy { entries } append as Markdown bullets.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        old: { type: 'string' },
        new: { type: 'string' },
        baseVersion: { type: 'number' },
        entries: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              kind: { type: 'string' },
              text: { type: 'string' },
              pinned: { type: 'boolean' },
            },
            required: ['text'],
          },
        },
        mode: { type: 'string' },
        scope: { type: 'string' },
        sessionId: { type: 'string' },
        projectId: { type: 'string' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ...BOARD_RESULT_PROPERTIES },
        required: ['ok'],
      },
      render: (_args: unknown, value: JsonValue) => [{ type: 'text', text: renderWrite(writeRenderValue(value)) }],
    },
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, exec: ToolExecLike) {
      const identity = await rootIdentity(ctx, exec)
      if ('error' in identity) return { ok: false, reason: 'refused', message: identity.error }
      const document = documentOf(ctx)
      const settings = boardBudgetSettings(document)
      if (identity.isChild && !settings.subagentsWrite) {
        return { ok: false, reason: 'refused', message: 'subagents read the board by default (context.board.subagentsWrite)' }
      }
      const current = currentBoard(document, identity)
      const legacyArgs = Array.isArray(args.entries)
        ? legacyEntriesToWrite(args.entries, current.text)
        : undefined
      const baseVersion = typeof args.baseVersion === 'number'
        ? args.baseVersion
        : current.version
      const committed = await commitBoard(ctx, config, identity, exec, legacyArgs === undefined
        ? { ...args, baseVersion }
        : { ...legacyArgs, baseVersion })
      return committed.value
    },
  })

  for (const name of ['whiteboard_pin', 'whiteboard_unpin', 'whiteboard_forget'] as const) {
    tools.register({
      name,
      description: `${name} is deprecated: the board is one Markdown text; edit it with board_write({ old, new, baseVersion }).`,
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { ...BOARD_RESULT_PROPERTIES }, required: ['ok'] },
        render: (_args: unknown, value: JsonValue) => [{ type: 'text', text: renderWrite(writeRenderValue(value)) }],
      },
      isConcurrencySafe: () => false,
      async execute() {
        return {
          ok: false,
          reason: 'refused',
          message: 'deprecated tool: the board is one free-form Markdown text — use board_read and board_write({ old, new, baseVersion })',
        }
      },
    })
  }
}

/** Render legacy `entries` args as an append to the current text. */
function legacyEntriesToWrite(entries: readonly unknown[], currentText: string): Record<string, unknown> | undefined {
  const lines: string[] = []
  for (const raw of entries) {
    if (!isObject(raw)) continue
    const text = typeof raw.text === 'string' ? raw.text.trim() : ''
    if (text.length === 0) continue
    const kind = typeof raw.kind === 'string' && raw.kind.length > 0 ? raw.kind : 'note'
    const pin = raw.pinned === true ? '📌 ' : ''
    lines.push(`- ${pin}[${kind}] ${text}`)
  }
  if (lines.length === 0) return undefined
  const separator = currentText.length === 0 || currentText.endsWith('\n') ? '' : '\n'
  return { text: `${currentText}${separator}${lines.join('\n')}\n` }
}

/** The newest Keeper block (v2) or legacy checkpoint text for one live root. */
function latestKeeperText(session: SessionLike | undefined): string | undefined {
  if (session?.eventAt === undefined || typeof session.seq !== 'number') return undefined
  let keeperBlock: string | undefined
  let checkpoint: string | undefined
  try {
    for (let seq = 0; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq)
      if (event === undefined) continue
      const data = event.data as { version?: { body?: unknown }; text?: unknown } | undefined
      if (event.type === 'context/keeper-block') {
        if (typeof data?.version?.body === 'string' && data.version.body.trim().length > 0) keeperBlock = data.version.body
      } else if (event.type === 'state/checkpoint') {
        if (typeof data?.text === 'string' && data.text.trim().length > 0) checkpoint = data.text
      }
    }
  } catch {
    return undefined
  }
  return keeperBlock ?? checkpoint
}

/** Effective `context.subagents.*` briefing knobs. */
function briefingSettings(document: Record<string, unknown> | undefined): BriefingSettings {
  const context = isObjectRecord(document?.context) ? document.context : undefined
  const subagents = isObjectRecord(context?.subagents) ? context.subagents : {}
  const tokens = subagents.briefingTokens
  const roles = Array.isArray(subagents.briefingRoles)
    ? subagents.briefingRoles.filter((role): role is string => typeof role === 'string' && role.length > 0)
    : undefined
  return {
    enabled: subagents.briefing !== false,
    ...typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0 ? { tokens: Math.floor(tokens) } : {},
    ...roles === undefined ? {} : { roles },
    defaultForRoles: subagents.briefingDefaultForRoles !== false,
  }
}

/** The deterministic project-briefing block a child receives at spawn. */
function renderProjectBriefing(ctx: Context, request: { session?: SessionLike; role?: string }): string {
  try {
    const session = request.session
    const identity = rootIdentitySync(ctx, session)
    if (session === undefined || identity === undefined) return ''
    const document = documentOf(ctx)
    const settings = briefingSettings(document)
    if (!briefingRoleEnabled(settings, request.role)) return ''
    const current = currentBoard(document, identity)
    const rootSession = (ctx.get('sessions') as SessionsLike | undefined)?.get?.(identity.rootId)
    const keeper = latestKeeperText(rootSession)
    const window = contextWindowForSession(ctx, session)
    return assembleProjectBriefing(
      { board: current.text, keeper },
      resolveBriefingTokens(window, settings.tokens),
    )
  } catch {
    return ''
  }
}

/** Structural slice of the subagent service the briefing provider attaches to. */
interface BriefingProviderHost {
  setBriefingProvider?: (
    provider: (request: { session?: SessionLike; role?: string }) => string,
  ) => () => void
}

/**
 * Attach the project-briefing provider to the subagent runtime. The provider is
 * consulted from the child's own scoped system prompt, so it does not depend on
 * runtime-context suppression and applies to every local spawn path (tool,
 * Oracle, Council).
 */
function installBriefing(ctx: Context): void {
  const host = ctx.get('subagents') as BriefingProviderHost | undefined
  if (host?.setBriefingProvider === undefined) return
  const dispose = host.setBriefingProvider((request) => renderProjectBriefing(ctx, request))
  ctx.effect(() => dispose, 'enpoi-whiteboard: project briefing provider')
}

/**
 * Install the runtime-context contribution. The contribution renders the root
 * project's board text; the runtime-context layer is append-only (W47b) and
 * emits a new snapshot only when this text/version changes, at a step boundary.
 * Children receive the spawn briefing instead, so the root block is not
 * duplicated in every child request.
 */
function installInjection(ctx: Context): void {
  const systemPrompt = ctx.get('systemPrompt') as SystemPromptLike | undefined
  if (systemPrompt?.context === undefined) {
    process.stderr.write('[enpoi-whiteboard] no systemPrompt service — runtime-context injection skipped\n')
    return
  }
  const dispose = systemPrompt.context({
    name: BOARD_CONTEXT_NAME,
    order: BOARD_CONTEXT_ORDER,
    text: (assembly) => {
      try {
        const identity = rootIdentitySync(ctx, assembly?.session)
        if (identity === undefined || identity.isChild) return ''
        const document = documentOf(ctx)
        const current = currentBoard(document, identity)
        return renderBoardInjection(current.text, current.version)
      } catch {
        return ''
      }
    },
  })
  ctx.effect(() => dispose, 'enpoi-whiteboard: runtime-context injection')
}

/** Resolve one session id to its root tree and read the board (Remote-facing). */
export async function boardReadForSession(ctx: Context, sessionId: string): Promise<BoardReadValue> {
  const header = await headerOf(ctx, sessionId)
  if (header === undefined) {
    return { ok: true, text: '', version: 0, tokens: 0, budget: 0, overBudget: false, migrated: false }
  }
  const identity = await rootIdentity(ctx, { agent: { session: { id: sessionId, header } } })
  if ('error' in identity) {
    return { ok: true, text: '', version: 0, tokens: 0, budget: 0, overBudget: false, migrated: false }
  }
  return readBoardPersisting(ctx, identity)
}

/**
 * Read the free-form text board for one session tree. Boards written since W53
 * are keyed by the context-store **project** identity (workspace-registry id,
 * else `session-<rootId>`); pre-W53 boards are keyed by a root session id. Try
 * the project key first, then `session-<session|parent>`, then the legacy plain
 * session keys — the same project-first fallback the Watchtower uses. Used by
 * the Oracle/Council derived view with the legacy entry store as the fallback.
 * Fail-open: a missing/malformed document resolves undefined.
 * @param settings - the `settings` service, if present.
 * @param facts - the reader's session/parent/project facts.
 * @returns the board text and version, or undefined when none is stored.
 */
export function resolvedTextBoard(
  settings: SettingsDocumentReader | undefined,
  facts: BoardScopeFacts = {},
): { text: string; version: number } | undefined {
  try {
    const store = normalizeBoardStore(readOrchestrationDocument(settings)?.[BOARD_KEY])
    const candidates: Array<string | undefined> = [
      facts.projectId,
      facts.sessionId === undefined ? undefined : `session-${facts.sessionId}`,
      facts.parentSessionId === undefined ? undefined : `session-${facts.parentSessionId}`,
      facts.sessionId,
      facts.parentSessionId,
      facts.projectPath,
    ]
    const seen = new Set<string>()
    for (const id of candidates) {
      if (id === undefined || id.length === 0 || seen.has(id)) continue
      seen.add(id)
      const record = readBoardRecord(store, id)
      if (record !== undefined && record.text.trim().length > 0) return { text: record.text, version: record.version }
    }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * Read the legacy per-scope board resolved for one reader. Kept as the public
 * compatibility read for the Oracle's derived view; the free-form board uses
 * {@link boardReadValue}. Fail-open: a missing/malformed document resolves
 * empty and never throws.
 * @param settings - the `settings` service, if present.
 * @param facts - the reader's session/project/parent facts.
 * @returns the resolved legacy view.
 */
export function resolvedBoard(settings: SettingsDocumentReader | undefined, facts: BoardScopeFacts = {}): ResolvedBoard {
  try {
    return resolveBoard(normalizeStore(readOrchestrationDocument(settings)?.[LEGACY_KEY]), facts)
  } catch {
    return resolveBoard(normalizeStore(undefined), facts)
  }
}

export type { BoardScopeFacts, ResolvedBoard }

/** Commit one operator/remote board write through the host tool path. */
async function boardWriteForSession(
  ctx: Context,
  config: ResolvedConfig,
  request: { sessionId: string; text: string; baseVersion: number },
): Promise<BoardWriteValue | BoardConflictValue | BoardRefusalValue> {
  const header = await headerOf(ctx, request.sessionId)
  if (header === undefined) {
    return { ok: false, reason: 'refused', message: 'session unavailable — board not written' }
  }
  const identity = await rootIdentity(ctx, { agent: { session: { id: request.sessionId, header } } })
  if ('error' in identity) return { ok: false, reason: 'refused', message: identity.error }
  const document = documentOf(ctx)
  const settings = boardBudgetSettings(document)
  if (identity.isChild && !settings.subagentsWrite) {
    return {
      ok: false,
      reason: 'refused',
      message: 'subagents read the board by default; the root session writes it (enable context.board.subagentsWrite to allow attributed child writes)',
    }
  }
  const committed = await commitBoard(ctx, config, identity, undefined, {
    text: request.text,
    baseVersion: request.baseVersion,
  })
  return committed.value
}

/** Filesystem-backed session listing slice the boot migration needs. */
interface PersistenceListLike {
  list?: () => Promise<readonly { header: HeaderLike }[]>
}

/** Real profile settings file, when the install laid one down. */
function settingsFilePath(): string {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'profiles', 'web', 'cordis.patch.yml')
}

/** Copy the live profile patch before the first boot migration write. */
function backupSettingsFile(): void {
  const file = settingsFilePath()
  if (!existsSync(file)) return
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')
  const dir = join(home, 'backups', 'upgrade-migrations', stamp)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = join(dir, 'cordis.patch.yml')
  if (!existsSync(target)) copyFileSync(file, target)
}

/**
 * Boot migration: persist the legacy per-scope board of every root session as
 * the project Markdown board (the same lossless render the first read does),
 * so an upgraded install has the board before any session is opened. Backs up
 * the settings document first. Idempotent: a project whose board already
 * exists is skipped by `persistMigratedBoard`, and failures are contained.
 * @param ctx - owning Host Context with settings and persistence services.
 */
async function migrateBoardsOnBoot(ctx: Context): Promise<void> {
  const persistence = ctx.get('sessionPersistence') as PersistenceListLike | undefined
  if (persistence?.list === undefined || ctx.get('settings') === undefined) return
  let snapshots: readonly { header: HeaderLike }[]
  try {
    snapshots = await persistence.list()
  } catch (error) {
    ctx.logger?.warn?.(`enpoi-whiteboard: boot board migration could not list sessions: ${String(error)}`)
    return
  }
  let backedUp = false
  let migrated = 0
  for (const snapshot of snapshots) {
    const header = snapshot.header
    const id = typeof header?.id === 'string' ? header.id : ''
    if (id === '' || typeof header?.parentSession === 'string' && header.parentSession.length > 0) continue
    const cwd = typeof header?.cwd === 'string' ? header.cwd : ''
    const project = projectIdentity(ctx, cwd, id)
    const identity: RootIdentity = {
      rootId: id,
      rootCwd: cwd,
      projectId: project.projectId,
      projectPath: project.projectPath,
      currentId: id,
      currentHeader: header,
      isChild: false,
      author: `root:${id}`,
    }
    try {
      const value = boardReadValue(ctx, identity)
      if (!value.migrated || value.text.trim().length === 0) continue
      if (!backedUp) {
        backupSettingsFile()
        backedUp = true
      }
      const persisted = await persistMigratedBoard(ctx, identity, value)
      if (persisted.version > value.version) migrated += 1
    } catch (error) {
      ctx.logger?.warn?.(`enpoi-whiteboard: boot board migration failed for ${id}: ${String(error)}`)
    }
  }
  if (migrated > 0) ctx.logger?.info?.(`enpoi-whiteboard: migrated ${String(migrated)} legacy board(s) on boot`)
}

export function apply(ctx: Context, config: Config = {}): void {
  const override = value(config.budgetTokens)
  const resolved: ResolvedConfig = {
    ...(typeof override === 'number' && Number.isFinite(override) && override > 0
      ? { budgetTokens: Math.floor(override) }
      : {}),
  }
  registerTools(ctx, resolved)
  installInjection(ctx)
  installBriefing(ctx)
  // Upgrade migration: persist legacy boards shortly after boot, once the
  // settings and persistence services are composed. Deferred so it never
  // competes with the first client connection; disposal clears the timer.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['settings', 'sessionPersistence'], (scope) => {
      const timer = setTimeout(() => { void migrateBoardsOnBoot(scope) }, 10_000)
      timer.unref?.()
      scope.effect(() => () => { clearTimeout(timer) }, 'enpoi-whiteboard: boot board migration')
    })
  }
  // Host-plane Remote mirror of the read tool for outside owner clients.
  if (ctx.get('typert') !== undefined) {
    void import('./remote.js').then((remote) => {
      try {
        remote.mountWhiteboardRemote(
          ctx,
          (sessionId) => boardReadForSession(ctx, sessionId),
          (request) => boardWriteForSession(ctx, resolved, request),
        )
      } catch (error) {
        ctx.logger?.warn?.(`enpoi-whiteboard: remote mount failed: ${String(error)}`)
      }
    }).catch((error: unknown) => {
      ctx.logger?.warn?.(`enpoi-whiteboard: remote module failed to load: ${String(error)}`)
    })
  }
  process.stderr.write('[enpoi-whiteboard] mounted (project briefing board + spawn briefing for local children)\n')
}
