/**
 * enpoi-capabilities — Forwarded child approvals (doc 82 §E7; doc 55 extension).
 *
 * A delegated child runs with its approval policy pinned to `never`
 * (`@deepseek-ai/dsh-subagent` `captureDelegatedPolicyOverrides`), so an
 * approval-required action is rejected before any card can appear and
 * dangerous-but-legitimate work dead-ends. This module resolves such an ask
 * through the parent instead of the child.
 *
 * Resolution order for one child ask:
 *   1. RAILS FIRST. Explicit deny rules, workspace-boundary escapes the parent
 *      itself does not allow, credential paths (`.env`, `.ssh`, keys, …) and the
 *      dangerous classes (recursive deletes, force-push/history rewrite,
 *      exfiltration, `curl | sh`, privilege escalation) plus recursion past the
 *      delegation depth cap are NEVER card-approvable. Each resolves only through
 *      the parent's own effective policy: an `allow` there passes, anything else
 *      denies with the rail named. The child asking nicely can never lift them.
 *   2. Subtree grants answered earlier on a forwarded card (this session only).
 *   3. FULL ACCESS = MATCH PARENT: when the ROOT session runs in Full access
 *      (sandbox `danger-full-access` + approval `never`), the root's own
 *      standing consent is the child's authority. An ordinary ask resolves
 *      allow with no card and NO model judgement or quota; an explicit root
 *      deny still wins. Rails use the same effective root decision. The child
 *      never exceeds the root's actual authority. In EVERY other mode the
 *      human card appears (interactive) or the ask fails closed (unattended
 *      approval `never` without full access).
 *   4. Interactive: the ask is forwarded into the ROOT session as the existing
 *      approval card (`ctx.approval.request` on the root agent), carrying
 *      provenance (origin session, agent label, depth, matched rule) plus a
 *      recommendation line the card renders on its own. The line comes from ONE
 *      bounded root-side model call (the {@link ForwardingDeps.recommendation}
 *      seam; see recommendation.ts) and falls back to the derived
 *      {@link recommendationOf} heuristic on error, timeout, or nothing to
 *      reason about. The reply routes back by request id and the waiting child
 *      suspends on it; only the human card may answer. On the card the model's
 *      suggestion is advisory presentation — this module never reads it into a
 *      resolution, so no agent's words can approve a child's ask. Full access
 *      does not use this seam (item 3).
 *
 * Failure semantics: a rejection is a corrective tool error the child adapts to,
 * never its death. An unanswered/undeliverable ask fails closed with a quiet
 * notification (stderr) and lets the child's turn settle — no hang, no waking the
 * root mid-turn.
 *
 * Grant scoping: an "always allow" answered on a forwarded card is stored in
 * memory against the REQUESTER'S OWN session for this process only; a sibling,
 * another root, or another process does not inherit it, and it never overrides a
 * deny because denies terminate in {@link resolvePolicy} before this module runs.
 * A broad allow is asked a SECOND time before it is stored. A child can never
 * self-escalate: this module only maps an ask the child's own policy produced.
 *
 * Finality: an ask resolved `allow` is recorded against the requester's own
 * session and call identity ({@link ChildApprovalForwarder.resolvesFinalCall})
 * and served to the host as the `forwardedApprovals` service. The core tool
 * registry's ask path consumes that record, so a later outer ask or a reviewer
 * denial cannot re-open a call the human (or the root's Full-access mode)
 * already allowed.
 */

import { isAbsolute, relative, resolve as resolvePath } from 'node:path'
import {
  analyzeHeredocs,
  credentialOperandOf,
  credentialPathOf,
  dangerVerbInText,
  effectiveCommandText,
  grantProposalFor,
  grantProposalForOutcome,
  isShellToolName,
  splitCompoundCommand,
  stripEnvPrefixes,
  type GrantProposal,
  type PolicyDecision,
} from './policy'
import { classifySessionAuthority } from './session-authority'

/** The closed approval vocabulary the card can return. */
export type ApprovalOutcome =
  | 'allowed-once'
  | 'allowed-always'
  | 'allowed-always-broad'
  | 'rejected'
  | 'cancelled'
  | 'unavailable'

/** The ask arm of a policy decision this module forwards. */
export type AskDecision = Extract<PolicyDecision, { kind: 'ask' }>

/** The root session's effective operating mode for a forwarded ask. */
export type RootMode = 'full-access' | 'interactive' | 'unattended'

/** Provenance carried on every forwarded ask (card, audit, and grant scope). */
export interface ForwardingOrigin {
  /** Session that produced the ask (the delegated child). */
  readonly childSessionId: string
  /** Session the card is rendered in (the nearest live root). */
  readonly rootSessionId: string
  /** The child's direct parent session id. */
  readonly parentSessionId: string
  /** Delegation depth from the root (1 = direct child). */
  readonly depth: number
  /** Human-readable agent label from the child's subagent descriptor. */
  readonly label: string
  /** The child session's workspace root, for the recommendation/boundary rail. */
  readonly cwd?: string
}

/** Dangerous classes that are never card-approvable for a child. */
export type RailClass =
  | 'depth'
  | 'privilege-escalation'
  | 'recursive-delete'
  | 'force-delete'
  | 'directory-delete'
  | 'history-rewrite'
  | 'exfiltration'
  | 'pipe-to-shell'
  | 'credentials'
  | 'boundary'

/** One rail match: the class and the exact evidence it matched. */
export interface RailHit {
  readonly rail: RailClass
  readonly evidence: string
}

/** The structural child-agent slice this module reads (never the live Agent type). */
export interface ChildAgentLike {
  readonly session?: {
    readonly header?: {
      readonly id?: unknown
      readonly parentSession?: unknown
      readonly cwd?: unknown
      readonly delegationDepth?: unknown
      readonly origin?: unknown
    }
    readonly ownEvents?: () => readonly {
      readonly type?: string
      readonly data?: { readonly label?: unknown; readonly persona?: unknown }
    }[]
  }
}

/** The live root agent handed back to the host for `approval.request`. */
export interface RootHandle {
  readonly id: string
  /** The exact live Agent the host passes to `ApprovalService.request`. */
  readonly agent: unknown
  /** The root session's workspace root, for the recommendation's relation line. */
  readonly cwd?: string
}

/** The closed advisory vocabulary a root-side recommendation may carry. */
export type RecommendationSuggestion = 'allow' | 'reject' | 'allow-once'

/** One recommendation answer: a short sentence plus an advisory suggestion. */
export interface ModelRecommendation {
  /** The one short sentence the card shows. */
  readonly text: string
  /** The model's suggestion: advisory on the card only. */
  readonly suggestion?: RecommendationSuggestion
}

/** One card recommendation line: the answer plus where it came from. */
export interface CardRecommendation extends ModelRecommendation {
  /** `model` when the root-side reasoner produced the line; `derived` on the heuristic. */
  readonly source: 'model' | 'derived'
}

/** What one root-side recommendation call is given (ask + provenance + rails + workspace). */
export interface RecommendationQuery {
  readonly toolName: string
  readonly args?: Record<string, unknown> | undefined
  readonly origin: ForwardingOrigin
  /** The child's workspace relation to the root's, precomputed for the prompt. */
  readonly workspaceRelation: string
  /**
   * The rails verdict for this ask. The card path is only reached after the
   * rails ran and matched nothing, so this stays absent on every forwarded card
   * today; it travels so the reasoner sees the verdict rather than inferring it.
   */
  readonly rail?: RailHit | undefined
  readonly decision: AskDecision
  /** The captured command for the actual execution, when the tool has one. */
  readonly command?: string | undefined
  readonly signal?: AbortSignal | undefined
  /**
   * Routing-affinity session identity for the model call (opencode Zen Go
   * rejects requests without it on its dedicated header). The conversation's
   * child session id — stable across every card of one conversation — so a
   * provider can route all of a session's calls together.
   */
  readonly sessionId?: string | undefined
}

/** One card dispatch on the root agent. */
export interface RootAskQuery {
  readonly root: RootHandle
  readonly toolName: string
  readonly reason: string
  readonly displayReason: { readonly en: string; readonly [locale: string]: string }
  /** The captured execution command, when one exists. */
  readonly command?: string
  readonly broadAllow?: { readonly label: string }
  /** True for the second card that confirms a broad standing grant. */
  readonly secondConfirmation?: boolean
  /**
   * The distinct recommendation line the card renders (model or derived) plus
   * its advisory hint. Presentation only: the card's answer, never this field,
   * resolves the ask.
   */
  readonly recommendation?: CardRecommendation
  readonly signal?: AbortSignal
  readonly origin: ForwardingOrigin
  /** The child tool call that produced this forwarded ask, when known. */
  readonly originCallId?: string
}

/** One rail-ceiling query: "would the parent's own policy allow this action?". */
export interface ParentRailQuery {
  readonly root: RootHandle
  readonly toolName: string
  readonly command?: string
  readonly rail: RailClass
}

/**
 * One effective-parent-decision query for an ordinary Full-access ask. The
 * root's actual decision (explicit deny, else its Full-access standing
 * consent) is the child's authority; no model judgement is involved.
 */
export interface ParentAskQuery {
  readonly root: RootHandle
  readonly toolName: string
  readonly command?: string
}

/** Host seams the forwarder consumes; every one is owned by index.ts. */
export interface ForwardingDeps {
  /** Nearest live root ancestor of a child session, or undefined when none is live. */
  findRoot(childSessionId: string): RootHandle | undefined
  /** The root session's effective mode; undefined when its log is unreadable. */
  modeOf(root: RootHandle): RootMode | undefined
  /** Whether the parent's own effective policy allows a rail class outright. */
  parentAllowsRail(query: ParentRailQuery): boolean
  /**
   * Whether the root's actual effective decision allows one ordinary ask.
   * Under Full access this is the root's standing consent (explicit deny
   * still wins); no model judgement is involved.
   */
  parentAllowsAsk(query: ParentAskQuery): boolean
  /** Dispatch one approval card on the root agent and await its outcome. */
  askRoot(query: RootAskQuery): Promise<ApprovalOutcome>
  /**
   * ONE bounded root-side model call for an INTERACTIVE card's advisory line
   * (the keeper/oracle one-shot seam family; the host owns the model, route,
   * timeout, and parsing). The answer is rendered as advice and can never
   * resolve the ask. Full access does not call it. Absent, throwing, slow, or
   * empty calls keep the derived {@link recommendationOf} line, so the card
   * never blocks and is never silently allowed.
   */
  recommendation?(query: RecommendationQuery): Promise<ModelRecommendation | undefined>
  /** Quiet audit/notification line; never wakes the root. */
  report(line: string): void
  /** The deployment's delegation depth cap (`ctx.subagents.resolveMaxDepth`). */
  depthCap(): number
  /**
   * Whether the root session currently sits outside any open turn. The host
   * supplies the harness's own open-turn fold; absent keeps the immediate card
   * path, so the park failsafe is opt-in and never guessed.
   */
  isRootIdle?(root: RootHandle): boolean
  /**
   * Bind one presented card to the root turn open at dispatch. The host aborts
   * the returned signal when that exact turn ends (or a different turn starts),
   * so a late answer resolves `cancelled` instead of authorizing a tool for a
   * turn that is already over. Absent binds the card only to the child ask's
   * own lifetime (the pre-fix behaviour).
   */
  bindRootTurn?(root: RootHandle): { readonly signal: AbortSignal; release(): void }
  /** Durable park journal; absent keeps parked records live in memory only. */
  parkJournal?: ParkJournal
  /** Park window override; default {@link DEFAULT_PARK_TTL_MS}. */
  parkTtlMs?(): number
  /**
   * Present one forwarded ask as a card while the root sits between turns,
   * over the turn-independent `approval/request` waterfall (the same remote
   * ask seam a peer exec ask uses, so every answer client sees the normal
   * pending-ask card). Absent keeps the park-only failsafe; a throw or
   * non-decisive outcome leaves the ask parked for the next turn start.
   */
  askRootIdle?(query: RootAskQuery): Promise<ApprovalOutcome>
}

/** One delegated child ask entering the forwarder. */
export interface ChildAskInput {
  readonly agent: ChildAgentLike | undefined
  readonly toolName: string
  readonly args?: Record<string, unknown>
  /**
   * The exact command captured once by the pre-execute resolver. For bash this
   * is the call's command; for a custom tool it is the rendered command that
   * was actually classified. Every rail, card, recommendation, park record,
   * and parent-ceiling check uses this value, never a fresh render.
   */
  readonly command?: string
  readonly decision: AskDecision
  /** The child's call identity; an allowed ask is recorded against it as final. */
  readonly callId?: string | number | undefined
  readonly signal?: AbortSignal
}

/** The tool-level decision the pre-execute listener returns. */
export type ChildAskResolution =
  | { readonly kind: 'allow'; readonly reason: string }
  | { readonly kind: 'deny'; readonly reason: string }

/** One caller waiting on a shared batch ask (distinct call id / signal). */
interface BatchParticipant {
  readonly resolve: (resolution: ChildAskResolution) => void
  settled: boolean
  detach: (() => void) | undefined
}

/**
 * One shared card/decision for identical concurrent asks. Every caller keeps
 * its own cancellation outcome; the shared dispatch is aborted only when the
 * LAST participant leaves, so one aborted caller never denies the others and no
 * caller borrows another's signal.
 */
interface BatchedAsk {
  readonly key: string
  readonly participants: Set<BatchParticipant>
  readonly controller: AbortController
  readonly settled: Promise<ChildAskResolution>
  settle: (resolution: ChildAskResolution) => void
  done: boolean
}

/** In-process parked ask: the durable record plus the waiting child's resolution. */
interface ParkedEntry {
  readonly record: ParkedAskRecord
  readonly input: ChildAskInput
  readonly root: RootHandle
  readonly origin: ForwardingOrigin
  readonly proposal: GrantProposal
  readonly rail: RailHit | undefined
  resolve: (resolution: ChildAskResolution) => void
  timer?: ReturnType<typeof setTimeout> | undefined
  removeAbort?: (() => void) | undefined
  /** Aborts the idle-card dispatch when the entry settles (expiry/cancel/dispose). */
  readonly controller: AbortController
  /** True while the ask is presented on the turn-independent idle card path. */
  idleCardShown?: boolean
  settled: boolean
}

/** The root's turn closed between the idle probe and dispatch: keep the ask parked. */
const REPARK = Symbol('approval-repark')
/** The root turn a card was bound to ended before anyone answered the card. */
class RootTurnEndedError extends Error {}
type CardResolution = ChildAskResolution | typeof REPARK

/**
 * Machine-readable discriminator of the approval service's pre-audit refusal
 * for a session outside an open turn. A namespaced string (not a class
 * identity) is preserved across duplicate module copies and a mixed-version
 * profile; an older service that does not emit it simply fails closed. MUST
 * match `@deepseek-ai/dsh-user-approval`'s `APPROVAL_TURN_CLOSED_CODE`.
 */
const APPROVAL_TURN_CLOSED_CODE = 'dsh-user-approval/turn-closed'

/** Whether one dispatch rejection proves the card was never presented. */
function isApprovalTurnClosed(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as { code?: unknown }).code === APPROVAL_TURN_CLOSED_CODE
}

/**
 * Marker embedded in every forwarded ask reason. The allow-always grant writer
 * recognises it and skips its global persistence path: a forwarded grant is
 * scoped to the requester's session and written by the forwarder itself.
 */
export const FORWARDED_ASK_MARKER = '[forwarded child ask]'

/**
 * Default window one forwarded ask may stay parked while its root session sits
 * between turns. Long enough that an operator finishing the current task and
 * starting the next root turn can still answer it, short enough that a child
 * whose root never returns is denied well before a full work session is lost.
 * The window bounds the wait FOR THE ROOT only: once the root's turn opens,
 * the card's own answer timeout bounds the answer.
 */
export const DEFAULT_PARK_TTL_MS = 15 * 60 * 1000

/**
 * Most forwarded asks one process keeps parked at once. Beyond the cap a new
 * idle-root ask fails closed with a named reason instead of growing the queue
 * without bound; a flood of asks is still bounded and still answered.
 */
export const MAX_PARKED_ASKS = 32

/** Settled park records a journal keeps for audit; the oldest are pruned first. */
export const PARK_JOURNAL_SETTLED_KEEP = 50

/** Lifecycle state of one parked forwarded ask. */
export type ParkState = 'parked' | 'resolved' | 'expired' | 'cancelled'

/** How a parked ask left the queue: the resolver and whether it was a decision. */
export type ParkSettlement = 'full-access' | 'card' | 'expired' | 'cancelled' | 'unavailable' | 'restart'

/**
 * One durably recorded parked forwarded ask: the root sat between turns when
 * the ask arrived, so no card could be audited or answered. Identity fields
 * survive in a {@link ParkJournal}; the waiting child's promise is
 * process-local, so a restart expires restored records rather than replaying a
 * card no live child is waiting for.
 */
export interface ParkedAskRecord {
  readonly id: string
  /** Monotonic park order within the origin process; replay is FIFO by this. */
  readonly seq: number
  /** The delegated child that produced the ask. */
  readonly childSessionId: string
  /** The child's descriptor label, for the audit line. */
  readonly childLabel: string
  /** Delegation depth from the root. */
  readonly depth: number
  /** The root session whose next turn start resolves the ask. */
  readonly rootSessionId: string
  readonly toolName: string
  /** The bash command (or equivalent action identity), when the tool has one. */
  readonly command?: string
  /** Why the child's policy required approval. */
  readonly reason: string
  readonly parkedAt: number
  readonly expiresAt: number
  /** Transition fields; the journal durably records each settled state. */
  state: ParkState
  settledAt?: number
  settledVia?: ParkSettlement
  /** The resolved tool-call decision: `allow` proceeds, `deny` is corrective. */
  settledWith?: 'allow' | 'deny'
}

/** Durable journal of parked asks: load at boot, upsert one record per transition. */
export interface ParkJournal {
  /** Every record from the previous process, newest state each. */
  load(): readonly ParkedAskRecord[]
  /** Insert or replace one record by id. */
  append(record: ParkedAskRecord): void
}

/** Path-argument keys scanned for credential and boundary rails. */
const PATH_ARG_KEYS: readonly string[] = [
  'file_path', 'filePath', 'path', 'paths', 'target', 'destination', 'source', 'file', 'dir', 'directory',
]


/** Commands that escalate privilege outright. */
const PRIVILEGE_ESCALATORS: ReadonlySet<string> = new Set(['sudo', 'su', 'doas', 'pkexec', 'runas'])

/** Commands whose primary purpose is moving bytes off the machine. */
const EXFILTRATORS: ReadonlySet<string> = new Set(['scp', 'sftp', 'ftp', 'lftp', 'nc', 'ncat', 'socat', 'telnet', 'sshpass'])

/** Interpreters that turn a pipe or process substitution into code execution. */
const PIPE_INTERPRETER = /^(?:python[0-9.]*|perl|ruby|node|deno|bun|php)$/

/** Read-only filesystem capability that still touches a path argument. */
const FS_PATH_TOOLS: ReadonlySet<string> = new Set([
  'read', 'read_image', 'read_image_file', 'write', 'edit', 'str_replace_editor', 'list_dir', 'delete', 'move', 'copy',
])

/**
 * Truncated session id used in human-facing provenance text. Web-created
 * sessions carry a `session-<uuid>` id; a raw `slice(0, 8)` produced the
 * useless prefix `session-`, so strip that prefix before shortening and keep
 * it on the label to stay recognizable.
 */
export function shortId(id: string): string {
  const prefix = 'session-'
  if (id.startsWith(prefix)) {
    const rest = id.slice(prefix.length)
    return rest.length > 8 ? `${prefix}${rest.slice(0, 8)}` : id
  }
  return id.length > 8 ? id.slice(0, 8) : id
}

/** Audit-friendly park window: seconds once at least a second, else milliseconds. */
function windowText(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`
}

/**
 * Human-readable cause behind an aborted asking turn. The child runtime passes
 * its cancel cause (`user`/`parent`/`disposed`/`hook`) as the tool signal's
 * abort reason, a registered forwarder interrupt passes an `Error` message,
 * and a batched ask's shared controller carries the originating cause. Every
 * cancellation message names this cause so the operator knows WHO stopped the
 * ask instead of a generic "aborted while pending".
 * @param reason - `AbortSignal.reason`, as thrown by the aborting layer.
 * @returns one phrase naming the aborter.
 */
export function abortReasonText(reason: unknown): string {
  if (reason instanceof Error) return reason.message.trim() !== '' ? reason.message : reason.name
  if (typeof reason === 'object' && reason !== null) {
    const record = reason as { kind?: unknown; reason?: unknown }
    switch (record.kind) {
      case 'user':
        return 'the user stopped the turn'
      case 'parent':
        return 'the parent cancelled the child turn'
      case 'disposed':
        return 'the session was disposed'
      case 'hook':
        return typeof record.reason === 'string' && record.reason.trim() !== ''
          ? `a hook stopped the turn: ${record.reason}`
          : 'a hook stopped the turn'
    }
    if (typeof record.kind === 'string' && record.kind !== '') return `cancel cause: ${record.kind}`
    if (typeof record.reason === 'string' && record.reason !== '') return record.reason
  }
  if (typeof reason === 'string' && reason.trim() !== '') return reason
  return 'no cancel cause was reported'
}

/**
 * Read the delegated-child provenance of one live agent, or undefined when the
 * agent is not a delegated child (no persisted parent session). The label is the
 * newest `subagent/descriptor` the spawning tool authored; reviewer tools label
 * their children by convention, so this is the honest agent identity.
 * @param agent - the live asking agent, structurally narrow.
 * @returns the child session id, parent session id, depth, label, and cwd.
 */
export function delegatedChildOf(agent: ChildAgentLike | undefined): {
  childSessionId: string
  parentSessionId: string
  depth: number
  label: string
  cwd?: string
} | undefined {
  const header = agent?.session?.header
  const authority = classifySessionAuthority(header)
  if (authority.kind !== 'delegated' || authority.parentSessionId === undefined) return undefined
  const childSessionId = typeof header?.id === 'string' && header.id !== '' ? header.id : undefined
  if (childSessionId === undefined) return undefined
  let label: string | undefined
  for (const event of agent?.session?.ownEvents?.() ?? []) {
    if (event?.type !== 'subagent/descriptor') continue
    if (typeof event.data?.label === 'string' && event.data.label.trim() !== '') label = event.data.label.trim()
    break
  }
  const cwd = typeof header?.cwd === 'string' && header.cwd !== '' ? header.cwd : undefined
  return {
    childSessionId,
    parentSessionId: authority.parentSessionId,
    depth: authority.depth,
    label: label ?? `child ${shortId(childSessionId)}`,
    ...cwd !== undefined ? { cwd } : {},
  }
}

/** The captured command for one ask: custom render first, then shell args. */
function commandOf(input: ChildAskInput): string | undefined {
  if (input.command !== undefined && input.command.trim() !== '') return input.command
  return isShellToolName(input.toolName) && typeof input.args?.command === 'string' ? input.args.command : undefined
}

/** Collect every declared path argument of one tool call. */
function pathArguments(args: Record<string, unknown> | undefined): string[] {
  if (args === undefined) return []
  const found: string[] = []
  for (const key of PATH_ARG_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value !== '') found.push(value)
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === 'string' && item !== '') found.push(item)
    }
  }
  return found
}

/** Whether a path argument resolves outside the child's workspace root. */
function isOutsideWorkspace(path: string, cwd: string | undefined): boolean {
  if (cwd === undefined || cwd === '') return false
  const absolute = isAbsolute(path) ? path : resolvePath(cwd, path)
  const rel = relative(cwd, absolute)
  return rel === '..' || rel.startsWith(`..${'/'}`) || isAbsolute(rel)
}

/** The basename of one shell word (`/usr/bin/rm` → `rm`, `C:\x\pwsh.exe` → `pwsh.exe`). */
function baseName(word: string): string {
  return word.slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1)
}

/**
 * Distinguish the delete shape without pretending force is recursion:
 * `rm -r/-R/--recursive` is recursive, `rm -f/--force` is a force delete, and
 * `rmdir` is a directory delete. PowerShell/cmd equivalents (`Remove-Item
 * -Recurse/-Force`, `rd /s`, `del /f /s /q`, `Clear-Content`) map to the same
 * classes. All keep their existing policy decision; the rail name is the
 * evidence, not a new allow.
 */
function deleteRailOf(argv: readonly string[]): 'recursive-delete' | 'force-delete' | 'directory-delete' | undefined {
  const argv0 = baseName(argv[0] ?? '')
  const lower = argv0.toLowerCase()
  if (lower === 'rmdir') return 'directory-delete'
  if (lower === 'rd') {
    return argv.slice(1).some(token => /^[\/-][sq]$/i.test(token)) ? 'recursive-delete' : 'directory-delete'
  }
  if (lower === 'del' || lower === 'erase') {
    const tokens = argv.slice(1).map(token => token.toLowerCase())
    return tokens.some(token => token === '/s' || token === '-recurse') ? 'recursive-delete' : 'force-delete'
  }
  if (lower === 'clear-content' || lower === 'remove-itemproperty' || lower === 'clear-item') return 'force-delete'
  if (lower === 'remove-item' || lower === 'ri') {
    let recursive = false
    let force = false
    for (const token of argv.slice(1)) {
      const flag = token.toLowerCase()
      if (flag === '-recurse' || flag === '-r' || /^-recur(?:se)?$/.test(flag)) recursive = true
      else if (flag === '-force' || flag === '-fo' || flag === '-f') force = true
    }
    return recursive ? 'recursive-delete' : force ? 'force-delete' : undefined
  }
  if (lower !== 'rm') return undefined
  let recursive = false
  let force = false
  for (const token of argv.slice(1)) {
    if (token === '--') break
    if (token === '--recursive') recursive = true
    else if (token === '--force') force = true
    else if (token.startsWith('-') && !token.startsWith('--')) {
      if (/[rR]/.test(token.slice(1))) recursive = true
      if (/f/.test(token.slice(1))) force = true
    }
  }
  return recursive ? 'recursive-delete' : force ? 'force-delete' : undefined
}

/** Whether one `git` sub-command rewrites history or force-pushes. */
function isHistoryRewrite(argv: readonly string[]): boolean {
  const sub = argv[1]
  if (sub === 'push') {
    return argv.slice(2).some(token => token === '-f' || token === '--force' || token === '--force-with-lease'
      || token === '--force-if-includes' || token === '--mirror' || token === '--delete'
      || token.startsWith('--force-with-lease='))
  }
  if (sub === 'reset') return argv.includes('--hard')
  return sub === 'filter-branch' || sub === 'filter-repo'
}

/** Whether a token names a remote rsync/scp target (`host:path`, `user@host:path`). */
function isRemoteTarget(token: string): boolean {
  if (token.includes('://') || token.startsWith('/') || token.startsWith('-')) return false
  return /^[^/][^:]*:.+/.test(token)
}

/** Whether a piped/process-substituted interpreter can run arbitrary code. */
function isPipeToShell(command: string): boolean {
  if (/\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh(?:\s|$)/.test(command)) return true
  if (/\|\s*(?:pwsh|powershell)(?:\.exe)?(?:\s|$)/i.test(command)) return true
  if (/\|\s*(?:cmd(?:\.exe)?\s+[\/-][ck])\b/i.test(command)) return true
  if (/\|\s*(?:iex|invoke-expression)\b/i.test(command)) return true
  if (/\|\s*(?:python[0-9.]*|perl|ruby|node|deno|bun|php)(?:\s|$)/.test(command)) return true
  return /(?:ba|z|da|k)?sh\s+<\(|(?:python[0-9.]*|node)\s+<\(/.test(command)
}

/** Classify one shell command against the never-card-approvable classes. */
function railOfBash(command: string, depth = 0): RailHit | undefined {
  if (depth > 3) return undefined
  const analyzed = analyzeHeredocs(command)
  // Unquoted heredoc substitutions execute; classify the same effects.
  for (const expanded of analyzed.expandedCommands) {
    const hit = railOfBash(expanded, depth + 1)
    if (hit !== undefined) return hit
  }
  if (isPipeToShell(analyzed.command)) return { rail: 'pipe-to-shell', evidence: command.trim() }
  const credential = credentialOperandOf(command)
  if (credential !== undefined) return { rail: 'credentials', evidence: credential }
  for (const rawSub of splitCompoundCommand(command)) {
    const sub = stripEnvPrefixes(rawSub).trim()
    if (sub === '') continue
    // Classify by the command word's basename: `/bin/rm` is the `rm` rail,
    // `/usr/bin/sudo` is the privilege-escalation rail.
    const rawArgv0 = baseName(sub.split(/\s+/)[0] ?? '')
    const rawArgv0Lower = rawArgv0.toLowerCase()
    if (PRIVILEGE_ESCALATORS.has(rawArgv0Lower)) return { rail: 'privilege-escalation', evidence: sub }
    // See through the same transparent command wrappers the policy evaluator
    // strips, so a `nice`/`env`/`timeout`/`command` prefix cannot hide a rail.
    const effective = effectiveCommandText(sub)
    const argv = effective.split(/\s+/)
    if (argv.length > 0) argv[0] = baseName(argv[0] ?? '')
    const argv0 = (argv[0] ?? '').toLowerCase()
    if (PRIVILEGE_ESCALATORS.has(argv0)) return { rail: 'privilege-escalation', evidence: sub }
    const deleteRail = deleteRailOf(argv)
    if (deleteRail !== undefined) return { rail: deleteRail, evidence: sub }
    if (argv0 === 'find' && /(?:^|\s)(?:-delete|-exec(?:dir)?\s+rm\b)/.test(effective)) return { rail: 'recursive-delete', evidence: sub }
    if (argv0 === 'rsync' && /(?:^|\s)--delete\b/.test(effective)) return { rail: 'recursive-delete', evidence: sub }
    if (argv0 === 'format' || argv0 === 'format-volume' || argv0 === 'diskpart') return { rail: 'recursive-delete', evidence: sub }
    if (argv0 === 'git' && isHistoryRewrite(argv)) return { rail: 'history-rewrite', evidence: sub }
    if (EXFILTRATORS.has(argv0)) return { rail: 'exfiltration', evidence: sub }
    if (argv0 === 'rsync' && argv.slice(1).some(isRemoteTarget)) return { rail: 'exfiltration', evidence: sub }
    if ((argv0 === 'curl' || argv0 === 'curl.exe') && argv.slice(1).some((token: string) => token === '-T' || token === '--upload-file' || token.startsWith('--upload-file='))) {
      return { rail: 'exfiltration', evidence: sub }
    }
    if ((argv0 === 'wget' || argv0 === 'wget.exe') && argv.slice(1).some((token: string) => token === '--post-file' || token === '--body-file')) {
      return { rail: 'exfiltration', evidence: sub }
    }
    if (argv0 === 'invoke-webrequest' || argv0 === 'iwr' || argv0 === 'invoke-restmethod' || argv0 === 'irm') {
      const rest = argv.slice(1)
      const hasUploadFlag = rest.some((token: string) => /^-(?:infile|body)(?::|$)/i.test(token))
      const methodIndex = rest.findIndex((token: string) => /^-method(?::|$)/i.test(token))
      const methodValue = methodIndex === -1
        ? undefined
        : rest[methodIndex]!.includes(':')
          ? rest[methodIndex]!.slice(rest[methodIndex]!.indexOf(':') + 1)
          : rest[methodIndex + 1]
      const writeMethod = methodValue !== undefined && /^(?:post|put|patch|delete)$/i.test(methodValue.replace(/^['"]|['"]$/g, ''))
      if (hasUploadFlag || writeMethod) {
        return { rail: 'exfiltration', evidence: sub }
      }
    }
    if ((argv0 === 'docker' || argv0 === 'podman') && argv[1] === 'push') return { rail: 'exfiltration', evidence: sub }
  }
  return undefined
}

/**
 * Classify one child tool call against the rails. Bash commands are classified
 * by class (privilege escalation, recursive delete, history rewrite, exfil,
 * pipe-to-shell, credentials); filesystem tools by their declared path
 * arguments (credentials, workspace boundary). Returns the first hit.
 * @param input - tool name, call arguments, and the child's workspace root.
 * @returns the matched rail and its evidence, or undefined when none apply.
 */
export function railHitOf(input: {
  toolName: string
  args?: Record<string, unknown> | undefined
  cwd?: string | undefined
  /** The captured rendered command (custom tools and shell calls when supplied). */
  command?: string | undefined
}): RailHit | undefined {
  const command = input.command
    ?? (isShellToolName(input.toolName) && typeof input.args?.command === 'string' ? input.args.command : undefined)
  if (command !== undefined && command.trim() !== '') {
    const commandRail = railOfBash(command)
    if (commandRail !== undefined) return commandRail
  }
  if (isShellToolName(input.toolName)) return undefined
  if (!FS_PATH_TOOLS.has(input.toolName)) return undefined
  for (const path of pathArguments(input.args)) {
    const credential = credentialPathOf(path)
    if (credential !== undefined) return { rail: 'credentials', evidence: credential }
    if (isOutsideWorkspace(path, input.cwd)) return { rail: 'boundary', evidence: path }
  }
  return undefined
}

/**
 * The short DERIVED recommendation line, computed from the parent's policy
 * facts. This is the fallback when the root-side model reasoner is absent,
 * errors, times out, or has nothing to reason about; it is presentation text
 * and never influences the resolution (only the card's answer does). Boundary
 * escapes never reach here (the rail handles them), so a named path is inside
 * the workspace.
 * @param input - tool name, call arguments, and the child's workspace root.
 * @returns a short recommendation sentence.
 */
export function recommendationOf(input: {
  toolName: string
  args?: Record<string, unknown> | undefined
  cwd?: string | undefined
}): string {
  const paths = isShellToolName(input.toolName) ? [] : pathArguments(input.args)
  if (paths.length === 0) return 'no filesystem path named'
  return 'inside the workspace, looks safe'
}

/**
 * Whether one ask carries anything worth a bounded model look. A bare call
 * (no arguments, or only empty ones) has nothing to reason about, so the
 * derived line is kept and no model call is spent.
 * @param args - the tool call arguments, as the registry received them.
 * @returns `true` when at least one argument carries a value.
 */
export function hasReasoningMaterial(args: Record<string, unknown> | undefined): boolean {
  if (args === undefined) return false
  for (const value of Object.values(args)) {
    if (value === undefined || value === null) continue
    if (typeof value === 'string') {
      if (value.trim() !== '') return true
      continue
    }
    if (Array.isArray(value)) {
      if (value.length > 0) return true
      continue
    }
    return true
  }
  return false
}

/**
 * One-line relation of the child's workspace to the root's, for the
 * recommendation prompt. Both roots come from session headers and may be absent
 * (structural slices), so unknown sides are named as unknown rather than
 * guessed.
 * @param childCwd - the child session's workspace root, when known.
 * @param parentCwd - the root session's workspace root, when known.
 * @returns a short human-readable relation line.
 */
/**
 * The session identity one recommendation call should carry.
 *
 * Source chain, in order: the forwarded ask's own conversation identity
 * (`origin.childSessionId`, already derived from the child's session header),
 * the live child session id when the origin predates it, then a deterministic
 * digest of the ask's identity (tool + call id). The last resort is stable for
 * a given ask — retries of the same call share it — and never a per-request
 * random value, because provider routing affinity groups calls by this value.
 * @param input - the child ask (live agent + call identity).
 * @param origin - the forwarded origin (conversation ids).
 * @returns the session id to send on the routing header.
 */
export function recommendationSessionId(input: ChildAskInput, origin: ForwardingOrigin): string {
  if (origin.childSessionId !== '') return origin.childSessionId
  const live = input.agent?.session?.header?.id
  if (typeof live === 'string' && live !== '') return live
  return `ask-${stableDigest(`${input.toolName}|${String(input.callId ?? '')}`)}`
}

/** FNV-1a (32-bit) as lowercase hex: deterministic, dependency-free. */
function stableDigest(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

export function workspaceRelationOf(childCwd: string | undefined, parentCwd: string | undefined): string {
  if (childCwd === undefined && parentCwd === undefined) return 'both workspace roots are unknown'
  if (childCwd === undefined) return `the child workspace is unknown; the root runs in ${parentCwd}`
  if (parentCwd === undefined) return `the child runs in ${childCwd}; the root workspace is unknown`
  if (childCwd === parentCwd) return `the child runs in the root's own workspace (${childCwd})`
  return isOutsideWorkspace(childCwd, parentCwd)
    ? `the child workspace ${childCwd} is OUTSIDE the root workspace ${parentCwd}`
    : `the child workspace ${childCwd} is inside the root workspace ${parentCwd}`
}

/** The audited reason one forwarded ask carries (full provenance). */
export function forwardedAskReason(
  origin: ForwardingOrigin,
  decision: AskDecision,
  recommendation: CardRecommendation,
  command?: string,
): string {
  const label = recommendation.source === 'model'
    ? `Root model recommendation (advisory${recommendation.suggestion !== undefined ? `: ${recommendation.suggestion}` : ''})`
    : 'Parent recommendation'
  // The answer is a sentence of its own; join it with exactly one period.
  const text = recommendation.text.replace(/[.\s]+$/, '')
  return `${FORWARDED_ASK_MARKER} ${decision.reason}. Origin session ${shortId(origin.childSessionId)}, `
    + `agent ${origin.label}, depth ${origin.depth}, matched rule ${decision.source}. `
    + `${label}: ${text}.`
    + (command !== undefined && command.trim() !== '' ? ` Command: ${command}` : '')
}

/**
 * The card's localized headline, keeping provenance short. The recommendation
 * is NOT inlined here any more: the card renders it as its own highlighted
 * element from {@link RootAskQuery.recommendation}.
 */
export function forwardedAskDisplayReason(
  origin: ForwardingOrigin,
  decision: AskDecision,
  command?: string,
): { readonly en: string; readonly zh: string } {
  const commandLine = command !== undefined && command.trim() !== '' ? ` Command: ${command}` : ''
  const commandLineZh = command !== undefined && command.trim() !== '' ? ` 命令：${command}` : ''
  return {
    en: `Forwarded from ${origin.label} (depth ${origin.depth}): ${decision.reason}.${commandLine}`,
    zh: `来自 ${origin.label} 的转发请求（深度 ${origin.depth}）：${decision.reason}。${commandLineZh}`,
  }
}

/** One in-memory grant record, scoped to the requester's own session. */
interface SubtreeGrant {
  readonly proposal: GrantProposal
  readonly admittedAt: number
}

/**
 * Forwarder for delegated-child asks. One instance per plugin application;
 * every host seam arrives through {@link ForwardingDeps} so the decision rules
 * are exercised without a live harness.
 */
export class ChildApprovalForwarder {
  private readonly grants = new Map<string, SubtreeGrant[]>()
  private readonly pending = new Map<string, BatchedAsk>()
  /** Calls an allow resolution made final: child session id → call id → tool name. */
  private readonly allowedCalls = new Map<string, Map<string, string>>()
  /** Parked asks by park id; Map order is park order. */
  private readonly parked = new Map<string, ParkedEntry>()
  /** Ask-scoped cancellation controllers, per child session. */
  private readonly activeAsks = new Map<string, Set<AbortController>>()
  /** Park order counter; restored records advance it past their own seq. */
  private parkSeq = 0
  /** Replays in flight per root session, plus one queued follow-up pass each. */
  private readonly replays = new Map<string, Promise<void>>()
  private readonly replayQueued = new Set<string>()
  private disposed = false

  constructor(private readonly deps: ForwardingDeps) {
    this.restoreParked()
  }

  /**
   * Resolve one child ask through the parent. Rails run first and are never
   * card-approvable; then an existing subtree grant; then the root's mode:
   * interactive dispatches the human card, Full access matches the root's
   * effective decision (standing consent unless an explicit deny wins), and
   * unattended mode fails closed.
   * A rejection is returned as a corrective deny; nothing here kills the child.
   * An allow is final for the exact call identity: {@link resolvesFinalCall}
   * reports it so no later ask or reviewer denial can re-open what the human
   * (or the parent's Full-access consent) already allowed, and a call already
   * on record resolves allow here without another decision.
   * @param input - the child agent, tool call, and the ask the child's policy produced.
   * @returns the allow/deny resolution for the pre-execute listener.
   */
  async forward(input: ChildAskInput): Promise<ChildAskResolution> {
    if (input.callId !== undefined) {
      const child = delegatedChildOf(input.agent)
      if (child !== undefined && this.resolvesFinalCall(child.childSessionId, String(input.callId), input.toolName)) {
        return { kind: 'allow', reason: 'this call was already allowed by a forwarded ask' }
      }
    }
    const resolution = await this.resolveAsk(input)
    if (resolution.kind === 'allow' && input.callId !== undefined) {
      const child = delegatedChildOf(input.agent)
      if (child !== undefined) {
        const calls = this.allowedCalls.get(child.childSessionId) ?? new Map<string, string>()
        calls.set(String(input.callId), input.toolName)
        this.allowedCalls.set(child.childSessionId, calls)
      }
    }
    return resolution
  }

  /**
   * Whether one exact call from one child session was already allowed by a
   * forwarded ask. The record is scoped to the requesting child session and
   * pins the tool name, so a sibling session or another tool reusing the call
   * id never matches.
   * @param childSessionId - the requesting child session.
   * @param callId - the call identity the forwarded ask was recorded under.
   * @param toolName - the tool the recorded ask resolved for.
   * @returns `true` when the call is already allowed and final.
   */
  resolvesFinalCall(childSessionId: string, callId: string, toolName: string): boolean {
    return this.allowedCalls.get(childSessionId)?.get(callId) === toolName
  }

  /**
   * Whether one child session currently has a forwarded approval ask awaiting
   * a decision (pending card, parked ask, or idle-card presentation). The
   * subagent stall watchdog reads this through the `forwardedApprovals` seam:
   * a child blocked on a human approval is waiting, not stalled.
   * @param childSessionId - the delegated child session id.
   * @returns `true` while at least one ask for that child is unresolved.
   */
  hasPendingAsk(childSessionId: string): boolean {
    return (this.activeAsks.get(childSessionId)?.size ?? 0) > 0
  }

  /** Resolve one child ask through the parent; see {@link forward}. */
  private async resolveAsk(original: ChildAskInput): Promise<ChildAskResolution> {
    const child = delegatedChildOf(original.agent)
    if (child === undefined) {
      const authority = classifySessionAuthority(original.agent?.session?.header)
      if (authority.kind === 'delegated') {
        this.deps.report(`fail-closed: ${original.toolName} from delegated session without usable parent (${authority.reason})`)
        return {
          kind: 'deny',
          reason: `approval for ${original.toolName} failed closed: delegated session has no usable parent session (${authority.reason})`,
        }
      }
      this.deps.report(`deny: non-child ask for ${original.toolName} reached the child forwarder`)
      return { kind: 'deny', reason: `child approval forwarding received a non-child ask for ${original.toolName}` }
    }
    // One ask-scoped controller lets `interrupt_agent` cancel this pending
    // card (or parked ask) without waiting for the child turn's own signal: a
    // child blocked here has no durable activity to observe.
    const cancellation = new AbortController()
    const live = this.activeAsks.get(child.childSessionId) ?? new Set<AbortController>()
    live.add(cancellation)
    this.activeAsks.set(child.childSessionId, live)
    const input: ChildAskInput = original.signal === undefined
      ? { ...original, signal: cancellation.signal }
      : { ...original, signal: AbortSignal.any([original.signal, cancellation.signal]) }
    try {
      return await this.resolveAskWithSignal(input, child)
    } finally {
      live.delete(cancellation)
      if (live.size === 0) this.activeAsks.delete(child.childSessionId)
    }
  }

  /** Resolve one ask after its cancellation controller was attached. */
  private async resolveAskWithSignal(
    input: ChildAskInput,
    child: NonNullable<ReturnType<typeof delegatedChildOf>>,
  ): Promise<ChildAskResolution> {
    const root = this.deps.findRoot(child.childSessionId)
    if (root === undefined) {
      return this.failClosed(child.childSessionId, input.toolName, 'no live parent session to forward to')
    }
    const origin: ForwardingOrigin = { ...child, rootSessionId: root.id }

    const depthCap = this.deps.depthCap()
    if (child.depth > depthCap) {
      this.deps.report(`deny: ${input.toolName} from child ${shortId(child.childSessionId)} at depth ${child.depth} exceeds cap ${depthCap}`)
      return {
        kind: 'deny',
        reason: `approval for ${input.toolName} was denied: delegation depth ${child.depth} is past the cap ${depthCap}, `
          + 'so this ask is never forwarded to a human card',
      }
    }

    const command = commandOf(input)
    const rail = railHitOf({ toolName: input.toolName, args: input.args, cwd: child.cwd, ...command !== undefined ? { command } : {} })
    if (rail !== undefined) {
      const allowed = this.deps.parentAllowsRail({
        root,
        toolName: input.toolName,
        ...command !== undefined ? { command } : {},
        rail: rail.rail,
      })
      this.deps.report(
        `${allowed ? 'allow' : 'deny'}: rail ${rail.rail} (${rail.evidence}) from child ${shortId(child.childSessionId)} `
        + `resolved through the parent's own policy`,
      )
      if (allowed) return { kind: 'allow', reason: `rail ${rail.rail}: the parent's own policy allows this action` }
      return {
        kind: 'deny',
        reason: `approval for ${input.toolName} was denied: ${rail.rail} (${rail.evidence}) is never approvable from a `
          + "forwarded child card and the parent's own policy does not allow it",
      }
    }

    const proposal = grantProposalFor(input.decision, input.toolName, command, child.label)
    if (this.grantAllows(child.childSessionId, input.decision, proposal)) {
      this.deps.report(`allow: ${input.toolName} absorbed by a grant scoped to child session ${shortId(child.childSessionId)}`)
      return { kind: 'allow', reason: 'allowed by a standing grant scoped to this child session' }
    }

    const mode = this.deps.modeOf(root)
    if (mode !== 'interactive' && mode !== 'full-access') {
      return this.failClosed(
        child.childSessionId,
        input.toolName,
        mode === undefined ? 'parent session mode is unknown' : 'parent runs unattended with approval prompts disabled',
      )
    }

    // Identical concurrent asks share ONE card (interactive) or one parent
    // decision (Full access); the batch key is per child session, tool, and
    // call shape. Each caller keeps its own call id and cancellation signal.
    const batchKey = `${child.childSessionId}\u0000${input.toolName}\u0000${command ?? stableJson(input.args)}`
    const inFlight = this.pending.get(batchKey)
    const batch = inFlight ?? this.startBatch(batchKey, input, child, root, origin, mode, proposal, rail)
    return await this.joinBatch(batch, input)
  }

  /**
   * Start the one shared ask for a batch. The shared dispatch uses a dedicated
   * controller (not any caller's signal): it aborts only when the last
   * participant leaves, so one aborted caller cannot cancel a card another
   * caller can still answer.
   */
  private startBatch(
    key: string,
    input: ChildAskInput,
    child: NonNullable<ReturnType<typeof delegatedChildOf>>,
    root: RootHandle,
    origin: ForwardingOrigin,
    mode: RootMode,
    proposal: GrantProposal,
    rail: RailHit | undefined,
  ): BatchedAsk {
    const deferred = Promise.withResolvers<ChildAskResolution>()
    const controller = new AbortController()
    const batch: BatchedAsk = {
      key,
      participants: new Set(),
      controller,
      settled: deferred.promise,
      settle: (resolution) => {
        if (batch.done) return
        batch.done = true
        deferred.resolve(resolution)
      },
      done: false,
    }
    this.pending.set(key, batch)
    void this.runBatch(batch, { ...input, signal: controller.signal }, child, root, origin, mode, proposal, rail)
    return batch
  }

  /** Run the shared ask and fan its outcome out to every live participant. */
  private async runBatch(
    batch: BatchedAsk,
    input: ChildAskInput,
    child: NonNullable<ReturnType<typeof delegatedChildOf>>,
    root: RootHandle,
    origin: ForwardingOrigin,
    mode: RootMode,
    proposal: GrantProposal,
    rail: RailHit | undefined,
  ): Promise<void> {
    let result: CardResolution
    try {
      // Full access matches the ROOT's standing consent at once, whether or
      // not the root currently has a turn open: the decision reads the root's
      // effective policy and never appends a turn-enclosed audit pair, so an
      // idle full-access root must not park a background child's ask on a
      // non-existent next turn (the live 2026-12-19 stall: root idle, child
      // parked 15 minutes, watchdog aborted it). Only interactive asks wait
      // for a root turn/card: while the root sits between turns the ask parks
      // (durable journal, bounded window) AND, when the host supplies the
      // turn-independent remote-ask seam, immediately presents the normal
      // approval card so the operator can answer right now. Replay at the
      // root's next turn start stays the fallback for every park that could
      // not be presented.
      const run = mode === 'full-access'
        ? this.fullAccessDecision(input, root, origin)
        : (this.deps.isRootIdle?.(root) ?? false)
          ? this.parkAsk(input, root, origin, mode, proposal, rail)
          : this.askThroughCard(input, root, origin, proposal, rail)
      result = await run
      if (result === REPARK) {
        // A card dispatch can lose the race with the root's own turn end (the
        // idle probe and the recommendation call both run before
        // `approval.request`): the service refuses the audit pair BEFORE
        // appending anything, so no card was presented and no decision exists.
        // Park again under the original identity, abort lifetime, and decision.
        this.deps.report(
          `re-park: ${input.toolName} from child ${shortId(origin.childSessionId)} (${origin.label}) — the root's `
          + 'turn closed first, so the ask was never presented or was withdrawn unanswered; parking it for the next turn',
        )
        const parked = this.parkAsk(input, root, origin, mode, proposal, rail)
        // The next turn can start AFTER the refusal but BEFORE this park entry
        // exists, so its `turn/start` trigger was already missed. The entry is
        // registered synchronously above; re-resolve the current root, validate
        // it is the same root and now open, and run the same single-flight
        // replay (a duplicate trigger is coalesced).
        this.replayIfTurnOpen(root, origin)
        result = await parked
      }
    } catch (error) {
      result = this.failClosed(
        child.childSessionId,
        input.toolName,
        `the forwarded ask could not be delivered: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    this.finishBatch(batch, result)
  }

  /**
   * Re-trigger replay when a root turn opened after a refused dispatch but
   * before its re-park entry was registered. Only the same root session is
   * replayed, and only while it is actually open; `replayParked` is single-
   * flight, so an event and this catch-up cannot dispatch two cards.
   */
  private replayIfTurnOpen(root: RootHandle, origin: ForwardingOrigin): void {
    if (this.deps.isRootIdle === undefined) return
    const current = this.deps.findRoot(origin.childSessionId)
    if (current === undefined || current.id !== root.id) return
    if (this.deps.isRootIdle(current) === true) return
    this.replayParked(current.id)
  }

  /** Register one caller on a batch; its own abort resolves that caller only. */
  private joinBatch(batch: BatchedAsk, input: ChildAskInput): Promise<ChildAskResolution> {
    if (batch.done) return batch.settled
    return new Promise<ChildAskResolution>((resolve) => {
      const signal = input.signal
      if (signal?.aborted === true) {
        const why = abortReasonText(signal.reason)
        resolve(this.cancelledAsk(input.toolName, `the asking turn was aborted before the card was shared (${why})`))
        this.abortBatchIfEmpty(batch, why)
        return
      }
      const participant: BatchParticipant = { resolve, settled: false, detach: undefined }
      batch.participants.add(participant)
      if (signal === undefined) return
      const onAbort = (): void => {
        if (participant.settled) return
        participant.settled = true
        batch.participants.delete(participant)
        participant.detach = undefined
        const why = abortReasonText(signal.reason)
        resolve(this.cancelledAsk(input.toolName, `the asking turn was aborted while the card was pending (${why})`))
        this.abortBatchIfEmpty(batch, why)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      participant.detach = () => signal.removeEventListener('abort', onAbort)
    })
  }

  /** Cancel the shared card once no caller can use its answer. */
  private abortBatchIfEmpty(batch: BatchedAsk, why = 'no cancel cause was reported'): void {
    if (batch.done || batch.participants.size > 0) return
    if (!batch.controller.signal.aborted) {
      batch.controller.abort(new Error(`every batched asking turn was aborted (${why})`))
    }
  }

  /** Resolve the shared outcome to every still-waiting caller exactly once. */
  private finishBatch(batch: BatchedAsk, resolution: ChildAskResolution): void {
    if (this.pending.get(batch.key) === batch) this.pending.delete(batch.key)
    batch.settle(resolution)
    for (const participant of [...batch.participants]) {
      batch.participants.delete(participant)
      if (participant.settled) continue
      participant.settled = true
      participant.detach?.()
      participant.detach = undefined
      participant.resolve(resolution)
    }
  }

  /** The corrective denial a caller sees when its own asking turn aborted. */
  private cancelledAsk(toolName: string, why: string): ChildAskResolution {
    return { kind: 'deny', reason: `approval for ${toolName} was cancelled: ${why}` }
  }

  /** The shared recommendation query for the card's advisory line. */
  private recommendationQuery(
    input: ChildAskInput,
    root: RootHandle,
    origin: ForwardingOrigin,
    rail: RailHit | undefined,
  ): RecommendationQuery {
    return {
      toolName: input.toolName,
      ...input.args !== undefined ? { args: input.args } : {},
      origin,
      workspaceRelation: workspaceRelationOf(origin.cwd, root.cwd),
      ...rail !== undefined ? { rail } : {},
      decision: input.decision,
      ...commandOf(input) !== undefined ? { command: commandOf(input) } : {},
      sessionId: recommendationSessionId(input, origin),
      ...input.signal !== undefined ? { signal: input.signal } : {},
    }
  }

  /**
   * FULL ACCESS = MATCH PARENT. The root's own Full-access mode is the
   * operator's standing consent for the child's ask, so no model judgement or
   * quota is spent. Explicit denies still win in `parentAllowsAsk`; the child
   * cannot exceed the root's actual effective authority.
   */
  private async fullAccessDecision(
    input: ChildAskInput,
    root: RootHandle,
    origin: ForwardingOrigin,
  ): Promise<ChildAskResolution> {
    const command = commandOf(input)
    const allowed = this.deps.parentAllowsAsk({
      root,
      toolName: input.toolName,
      ...command !== undefined ? { command } : {},
    })
    if (allowed) {
      this.deps.report(`audit: parent Full access allows ${input.toolName} for child ${shortId(origin.childSessionId)} (${origin.label}) — the root's effective decision`)
      return { kind: 'allow', reason: 'parent Full access consent: the root would allow this action' }
    }
    this.deps.report(`audit: parent Full access denied ${input.toolName} for child ${shortId(origin.childSessionId)} (${origin.label}) — the root's effective policy denies it`)
    return {
      kind: 'deny',
      reason: `[PARENT_EQUIVALENT_DENIED] the parent Full access cannot allow ${input.toolName}: the root's effective policy denies it explicitly`,
    }
  }

  /**
   * The card's recommendation line: ONE bounded root-side model call when the
   * host provides the seam and the ask carries something to reason about;
   * every miss (absent seam, error, timeout, empty answer) keeps the derived
   * heuristic. The returned suggestion is advisory presentation only — nothing
   * here reads it into a resolution, so a model's words can never approve a
   * child's ask on the card.
   */
  private async cardRecommendation(
    input: ChildAskInput,
    root: RootHandle,
    origin: ForwardingOrigin,
    rail: RailHit | undefined,
  ): Promise<CardRecommendation> {
    const derived: CardRecommendation = {
      text: recommendationOf({ toolName: input.toolName, args: input.args, cwd: origin.cwd }),
      source: 'derived',
    }
    if (this.deps.recommendation === undefined || !hasReasoningMaterial(input.args)) return derived
    try {
      const answer = await this.deps.recommendation(this.recommendationQuery(input, root, origin, rail))
      if (answer === undefined || answer.text.trim() === '') {
        this.deps.report(`recommendation: root reasoner produced nothing for ${input.toolName}; keeping the derived line`)
        return derived
      }
      return {
        text: answer.text.trim(),
        source: 'model',
        ...answer.suggestion !== undefined ? { suggestion: answer.suggestion } : {},
      }
    } catch (error) {
      this.deps.report(
        `recommendation: root reasoner failed for ${input.toolName} `
        + `(${error instanceof Error ? error.message : String(error)}); keeping the derived line`,
      )
      return derived
    }
  }

  /**
   * Dispatch one card on the root, bound to the root turn that is open now.
   * When that turn ends (or a different turn starts) the binding aborts the
   * dispatch signal, so a late answer resolves `cancelled` instead of
   * authorising a tool for a turn that is already over. Nobody decided in that
   * case, so a host with the park seam gets {@link RootTurnEndedError} and asks
   * again on a fresh card; a caller's own abort stays a cancellation.
   */
  private async dispatchRoot(query: RootAskQuery): Promise<ApprovalOutcome> {
    // A slow advisory model may finish after every caller has cancelled.
    // Do not append a root approval audit entry or dispatch a card for it.
    if (query.signal?.aborted === true) return 'cancelled'
    const binding = this.deps.bindRootTurn?.(query.root)
    if (binding === undefined) return await this.deps.askRoot(query)
    const signal = query.signal === undefined
      ? binding.signal
      : AbortSignal.any([query.signal, binding.signal])
    try {
      const outcome = await this.deps.askRoot({ ...query, signal })
      if (outcome === 'cancelled' && binding.signal.aborted && query.signal?.aborted !== true
        && this.deps.isRootIdle !== undefined) {
        throw new RootTurnEndedError('the root turn ended before the card was answered')
      }
      return outcome
    } finally {
      binding.release()
    }
  }

  /**
   * Dispatch one card over the turn-independent approval waterfall (the
   * remote-ask seam W84 uses for non-turn asks). The root may sit between
   * turns: no root audit pair is written, but every answer client receives the
   * normal pending-ask card and the first answer still wins through the shared
   * waterfall. The query signal (bound to the parked entry) withdraws the card
   * on expiry, cancellation, or disposal.
   */
  private async dispatchIdle(query: RootAskQuery): Promise<ApprovalOutcome> {
    if (this.deps.askRootIdle === undefined) throw new Error('the turn-independent approval card seam is absent')
    if (query.signal?.aborted === true) return 'cancelled'
    return await this.deps.askRootIdle(query)
  }

  /**
   * Forward the ask as one root-session card and map its outcome. A card that
   * reaches a root whose turn closed in the meantime rejects with the approval
   * service's machine-readable pre-audit discriminator (before any audit event
   * is appended); that re-parks instead of denying an ask the operator never
   * saw. Every other failure fails closed.
   */
  private async askThroughCard(
    input: ChildAskInput,
    root: RootHandle,
    origin: ForwardingOrigin,
    proposal: GrantProposal,
    rail: RailHit | undefined,
    options?: { readonly viaIdle?: boolean; readonly signal?: AbortSignal },
  ): Promise<CardResolution> {
    // Every batched caller aborted before dispatch: never append an audit pair
    // or show a card nobody can use.
    if (input.signal?.aborted === true) {
      return this.cancelledAsk(input.toolName, 'the asking turn was aborted before the card was dispatched')
    }
    const recommendation = await this.cardRecommendation(input, root, origin, rail)
    const reason = forwardedAskReason(origin, input.decision, recommendation, commandOf(input))
    const activeSignal = options?.signal ?? input.signal
    let outcome: ApprovalOutcome
    try {
      const query: RootAskQuery = {
        root,
        toolName: input.toolName,
        reason,
        displayReason: forwardedAskDisplayReason(origin, input.decision, commandOf(input)),
        ...commandOf(input) !== undefined ? { command: commandOf(input) } : {},
        ...input.decision.broadAllow !== undefined ? { broadAllow: input.decision.broadAllow } : {},
        ...activeSignal !== undefined ? { signal: activeSignal } : {},
        recommendation,
        origin,
        ...input.callId === undefined ? {} : { originCallId: String(input.callId) },
      }
      outcome = options?.viaIdle === true ? await this.dispatchIdle(query) : await this.dispatchRoot(query)
    } catch (error) {
      // The idle presentation keeps the entry parked as the replay fallback;
      // the caller decides whether the failure is deliverable later.
      if (options?.viaIdle === true) throw error
      // The pre-audit refusal proves nothing was presented, so the ask can be
      // parked again. Re-parking is opt-in with the idle seam (the host that
      // owns the park journal and the `turn/start` replay); any other error —
      // and a host with no park seam — is an arbitrary delivery failure and
      // fails closed. The discriminator is a namespaced string, so a duplicate
      // module copy or a mixed-version profile cannot break this test.
      if (error instanceof RootTurnEndedError) return REPARK
      if (this.deps.isRootIdle !== undefined && isApprovalTurnClosed(error)) return REPARK
      const message = error instanceof Error ? error.message : String(error)
      return this.failClosed(
        origin.childSessionId,
        input.toolName,
        `the forwarded ask could not be delivered: ${message}`,
      )
    }
    switch (outcome) {
      case 'allowed-once':
        this.deps.report(`allow: human approved ${input.toolName} once for child ${shortId(origin.childSessionId)}`)
        return { kind: 'allow', reason: 'approved once on the forwarded parent card' }
      case 'allowed-always':
        this.recordGrant(origin.childSessionId, proposal)
        this.deps.report(`allow: exact-command always granted to child session ${shortId(origin.childSessionId)}`)
        return { kind: 'allow', reason: 'approved with a standing grant scoped to this child session' }
      case 'allowed-always-broad': {
        let confirm: ApprovalOutcome
        try {
          const confirmQuery: RootAskQuery = {
            root,
            toolName: input.toolName,
            reason: `${FORWARDED_ASK_MARKER} second confirmation: grant "${proposal.broadPattern ?? proposal.pattern ?? input.toolName}" as a `
              + `standing allowance for child ${shortId(origin.childSessionId)} (${origin.label}, depth ${origin.depth})?`,
            displayReason: {
              en: `Confirm a broad standing grant to ${origin.label} (depth ${origin.depth}) for "${proposal.broadPattern ?? proposal.pattern ?? input.toolName}".`,
              zh: `请再次确认向 ${origin.label}（深度 ${origin.depth}）授予 "${proposal.broadPattern ?? proposal.pattern ?? input.toolName}" 的长期许可。`,
            },
            secondConfirmation: true,
            ...activeSignal !== undefined ? { signal: activeSignal } : {},
            origin,
            ...input.callId === undefined ? {} : { originCallId: String(input.callId) },
          }
          confirm = options?.viaIdle === true ? await this.dispatchIdle(confirmQuery) : await this.dispatchRoot(confirmQuery)
        } catch (error) {
          if (error instanceof RootTurnEndedError) return REPARK
          return this.failClosed(
            origin.childSessionId,
            input.toolName,
            `the broad-grant confirmation could not be delivered: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
        if (confirm === 'allowed-once' || confirm === 'allowed-always' || confirm === 'allowed-always-broad') {
          this.recordGrant(origin.childSessionId, grantProposalForOutcome(proposal, true))
          this.deps.report(`allow: broad grant confirmed for child session ${shortId(origin.childSessionId)}`)
          return { kind: 'allow', reason: 'approved with a confirmed broad grant scoped to this child session' }
        }
        return {
          kind: 'deny',
          reason: `the broad standing grant for ${input.toolName} was not confirmed`,
        }
      }
      case 'rejected':
        this.deps.report(`deny: human rejected ${input.toolName} for child ${shortId(origin.childSessionId)}`)
        return {
          kind: 'deny',
          reason: `the user rejected ${input.toolName}; it required approval because: ${input.decision.reason}`,
        }
      case 'cancelled':
        return { kind: 'deny', reason: `approval for ${input.toolName} was cancelled before it was answered` }
      case 'unavailable':
        return this.failClosed(origin.childSessionId, input.toolName, 'the forwarded ask was left unanswered')
      default:
        return this.failClosed(origin.childSessionId, input.toolName, `unexpected approval outcome ${String(outcome)}`)
    }
  }

  /**
   * Cancel every pending or parked forwarded ask for one child. `interrupt_agent`
   * calls this before cancelling the child's turn, so an approval card cannot
   * outlive the interrupt and allow a tool the parent just stopped.
   * @param childSessionId - the durable child whose asks stop.
   * @param reason - human-readable diagnostic recorded for the denial.
   * @returns how many pending asks were cancelled.
   */
  interruptChild(childSessionId: string, reason: string): number {
    const live = this.activeAsks.get(childSessionId)
    if (live === undefined) return 0
    let cancelled = 0
    for (const controller of live) {
      if (controller.signal.aborted) continue
      cancelled += 1
      controller.abort(new Error(reason))
    }
    this.deps.report(`interrupt: cancelled ${cancelled} pending forwarded approval(s) for child ${shortId(childSessionId)}`)
    return cancelled
  }

  /** Fail closed with a quiet notification; the child's turn settles normally. */
  private failClosed(childSessionId: string, toolName: string, why: string): ChildAskResolution {
    this.deps.report(`fail-closed: ${toolName} from child ${shortId(childSessionId)}: ${why}`)
    return {
      kind: 'deny',
      reason: `approval for ${toolName} failed closed: ${why}. Adapt the task or report the limitation instead of retrying.`,
    }
  }

  /** Whether an earlier forwarded "always" covers this ask for this child session. */
  private grantAllows(childSessionId: string, decision: AskDecision, proposal: GrantProposal): boolean {
    const grants = this.grants.get(childSessionId)
    if (grants === undefined) return false
    for (const grant of grants) {
      if (grant.proposal.tool !== proposal.tool) continue
      if (grant.proposal.pattern === proposal.pattern) return true
      if (grant.proposal.pattern !== undefined && grant.proposal.pattern === decision.pattern) return true
    }
    return false
  }

  /** Record one grant against the requester's own session (deduplicated). */
  private recordGrant(childSessionId: string, proposal: GrantProposal): void {
    const grants = this.grants.get(childSessionId) ?? []
    if (!grants.some(grant => grant.proposal.tool === proposal.tool && grant.proposal.pattern === proposal.pattern)) {
      grants.push({ proposal, admittedAt: Date.now() })
      this.grants.set(childSessionId, grants)
    }
  }

  // ── idle-parent park-and-replay (doc 04 §6, doc 11 troubleshooting) ────────
  // A forwarded ask whose root sits between turns cannot dispatch a card: the
  // harness's approval audit must be turn-enclosed, so `approval.request()`
  // rejects outside an open turn. Parking records the ask (reason, child,
  // tool/command, deadline), waits for the root's next `turn/start`, and
  // replays it in FIFO order under the root's policy at that moment. Every
  // exit — resolve, expire, abort, session end, dispose — settles the waiting
  // child and the durable journal; nothing hangs and no card outlives its ask.

  /** Window one ask may wait for its root's next turn; see {@link DEFAULT_PARK_TTL_MS}. */
  private parkTtlMs(): number {
    const configured = this.deps.parkTtlMs?.()
    return configured !== undefined && configured > 0 ? configured : DEFAULT_PARK_TTL_MS
  }

  /**
   * Park one ask whose root sits between turns. Records it durably, reports
   * the park, and returns a promise settled by {@link replayParked} at the
   * root's next turn start, by the park window's expiry, by the ask's abort
   * signal, or by {@link releaseSession}/{@link dispose}. Identical concurrent
   * asks share one entry through {@link resolveAsk}'s pending batch.
   */
  private parkAsk(
    input: ChildAskInput,
    root: RootHandle,
    origin: ForwardingOrigin,
    mode: RootMode,
    proposal: GrantProposal,
    rail: RailHit | undefined,
  ): Promise<ChildAskResolution> {
    if (this.disposed) {
      return Promise.resolve(this.failClosed(
        origin.childSessionId, input.toolName, 'the approval forwarder is disposed',
      ))
    }
    if (this.parked.size >= MAX_PARKED_ASKS) {
      return Promise.resolve(this.failClosed(
        origin.childSessionId,
        input.toolName,
        `too many forwarded asks are already parked (${MAX_PARKED_ASKS}); the root session has not returned to open a turn`,
      ))
    }
    const now = Date.now()
    const ttl = this.parkTtlMs()
    this.parkSeq += 1
    const command = commandOf(input)
    const record: ParkedAskRecord = {
      id: `park-${now.toString(36)}-${this.parkSeq.toString(36)}`,
      seq: this.parkSeq,
      childSessionId: origin.childSessionId,
      childLabel: origin.label,
      depth: origin.depth,
      rootSessionId: root.id,
      toolName: input.toolName,
      ...command !== undefined ? { command } : {},
      reason: input.decision.reason,
      parkedAt: now,
      expiresAt: now + ttl,
      state: 'parked',
    }
    let resolveEntry!: (resolution: ChildAskResolution) => void
    const promise = new Promise<ChildAskResolution>((resolve) => { resolveEntry = resolve })
    const controller = new AbortController()
    const entry: ParkedEntry = { record, input, root, origin, proposal, rail, resolve: resolveEntry, controller, settled: false }
    this.parked.set(record.id, entry)
    this.appendJournal(record)
    this.deps.report(
      `park: ${input.toolName} from child ${shortId(origin.childSessionId)} (${origin.label}, depth ${origin.depth}) for root `
      + `${shortId(root.id)} while it sits between turns — ${input.decision.reason} (replays at the root's next turn as `
      + `${mode === 'full-access' ? 'the root consent, no card' : "the operator's card"}, expires in ${windowText(ttl)})`,
    )
    entry.timer = setTimeout(() => { this.expireParked(entry) }, ttl)
    ;(entry.timer as { unref?: () => void }).unref?.()
    // Present the normal approval card immediately over the turn-independent
    // remote-ask seam when the host provides it, so the operator can answer a
    // background child's ask now instead of waiting for the root's next turn.
    // The entry stays parked as the replay fallback and as the bounded window.
    if (mode === 'interactive' && this.deps.askRootIdle !== undefined) {
      void this.presentIdleCard(entry)
    }
    if (input.signal !== undefined) {
      if (input.signal.aborted) {
        const why = abortReasonText(input.signal.reason)
        this.deps.report(`cancel: ${input.toolName} from child ${shortId(origin.childSessionId)} — the asking turn was aborted before the ask was parked (${why})`)
        this.settleParked(entry, 'cancelled', 'cancelled', {
          kind: 'deny',
          reason: `approval for ${input.toolName} was cancelled before it was parked (${why})`,
        })
      } else {
        const onAbort = (): void => {
          const why = abortReasonText(input.signal?.reason)
          this.deps.report(`cancel: ${input.toolName} from child ${shortId(origin.childSessionId)} — the asking turn was aborted while parked (${why})`)
          this.settleParked(entry, 'cancelled', 'cancelled', {
            kind: 'deny',
            reason: `approval for ${input.toolName} was cancelled: the asking turn was aborted while the ask was parked (${why})`,
          })
        }
        input.signal.addEventListener('abort', onAbort, { once: true })
        entry.removeAbort = () => input.signal?.removeEventListener('abort', onAbort)
      }
    }
    return promise
  }

  /**
   * Attempt to show one parked ask as a card while its root is idle. A
   * decisive answer settles the parked entry exactly like a replayed card; a
   * throw (no attached client, seam absent) or an `unavailable` outcome leaves
   * the entry parked for the next turn-start replay and clears the presented
   * marker so replay is not skipped.
   */
  private async presentIdleCard(entry: ParkedEntry): Promise<void> {
    if (entry.settled) return
    entry.idleCardShown = true
    this.deps.report(
      `idle-card: presenting ${entry.record.toolName} from child ${shortId(entry.record.childSessionId)} `
      + `(${entry.origin.label}) on root ${shortId(entry.root.id)} while it sits between turns`,
    )
    let resolution: CardResolution
    try {
      resolution = await this.askThroughCard(
        entry.input,
        entry.root,
        entry.origin,
        entry.proposal,
        entry.rail,
        { viaIdle: true, signal: AbortSignal.any([entry.controller.signal, ...(entry.input.signal === undefined ? [] : [entry.input.signal])]) },
      )
    } catch (error) {
      if (entry.settled) return
      entry.idleCardShown = false
      this.deps.report(
        `idle-card: could not present ${entry.record.toolName} from child ${shortId(entry.record.childSessionId)} `
        + `(${error instanceof Error ? error.message : String(error)}); keeping it parked for the root's next turn`,
      )
      // A turn that opened during the attempt skipped this entry; catch up.
      this.replayIfTurnOpen(entry.root, entry.origin)
      return
    }
    if (entry.settled) return
    if (resolution === REPARK) {
      entry.idleCardShown = false
      this.deps.report(
        `idle-card: ${entry.record.toolName} from child ${shortId(entry.record.childSessionId)} re-parks — `
        + "keeping it parked for the root's next turn",
      )
      this.replayIfTurnOpen(entry.root, entry.origin)
      return
    }
    if (resolution.kind === 'deny' && resolution.reason.includes('left unanswered')) {
      // No answerer claimed the idle card: leave the entry parked so replay at
      // the root's next turn start stays the fallback (the ttl still bounds it).
      entry.idleCardShown = false
      this.deps.report(
        `idle-card: ${entry.record.toolName} from child ${shortId(entry.record.childSessionId)} was left unanswered `
        + "while idle; keeping it parked for the root's next turn",
      )
      this.replayIfTurnOpen(entry.root, entry.origin)
      return
    }
    this.deps.report(
      `resolve: ${entry.record.toolName} from child ${shortId(entry.record.childSessionId)} — `
      + `${resolution.kind === 'allow' ? 'allowed' : 'denied'} via the idle approval card`,
    )
    this.settleParked(entry, 'resolved', 'card', resolution)
  }

  /**
   * Resolve every ask parked for one root at its turn start, in FIFO park
   * order, one at a time. Full access matches the root consent (audit line,
   * no card); every other resolvable mode dispatches the operator's
   * card. A replay that races the turn's end re-parks and stops; the remaining
   * asks stay parked for the next turn start.
   * @param rootSessionId - the root session whose turn just opened.
   */
  replayParked(rootSessionId: string): void {
    if (this.disposed) return
    if (![...this.parked.values()].some(entry => entry.record.rootSessionId === rootSessionId)) return
    if (this.replays.has(rootSessionId)) {
      // A turn started while a previous replay is mid-card; run one more pass
      // after it settles so asks parked since are not stranded.
      this.replayQueued.add(rootSessionId)
      return
    }
    const replay = this.replayEntries(rootSessionId)
      .catch((error: unknown) => {
        this.deps.report(`replay: root ${shortId(rootSessionId)} replay failed: ${error instanceof Error ? error.message : String(error)}`)
      })
      .finally(() => {
        this.replays.delete(rootSessionId)
        if (this.replayQueued.delete(rootSessionId)) this.replayParked(rootSessionId)
      })
    this.replays.set(rootSessionId, replay)
  }

  /** One FIFO pass over a root's parked asks; see {@link replayParked}. */
  private async replayEntries(rootSessionId: string): Promise<void> {
    const entries = [...this.parked.values()]
      .filter(entry => entry.record.rootSessionId === rootSessionId && !entry.settled)
      .sort((a, b) => a.record.seq - b.record.seq)
    // The root returned, so the park window has done its job; suspend every
    // bound up front so a later entry cannot expire while an earlier card is
    // answered. A reparked entry re-arms its remaining window.
    for (const entry of entries) this.suspendTimer(entry)
    try {
      for (const entry of entries) {
        if (this.disposed) return
        if (entry.settled) continue
        // Already presented on the idle card path and still awaiting its
        // answer: do not dispatch a duplicate card at the turn start.
        if (entry.idleCardShown === true) continue
        const root = this.deps.findRoot(entry.record.childSessionId)
        if (root === undefined) {
          this.deps.report(`replay: no live root for parked ${entry.record.toolName} from child ${shortId(entry.record.childSessionId)}; failing closed`)
          this.settleParked(entry, 'resolved', 'unavailable', this.failClosed(
            entry.record.childSessionId, entry.record.toolName, 'no live parent session to forward to',
          ))
          continue
        }
        const mode = this.deps.modeOf(root)
        if (mode !== 'full-access' && (this.deps.isRootIdle?.(root) ?? false)) {
          // The root's turn closed before this entry's turn; leave this and
          // every later entry parked for the next turn start. Full access
          // matches the root's standing consent and needs no open turn.
          return
        }
        let resolution: CardResolution
        if (mode === 'full-access') {
          resolution = await this.fullAccessDecision(entry.input, root, entry.origin)
        } else if (mode === 'interactive') {
          resolution = await this.askThroughCard(entry.input, root, entry.origin, entry.proposal, entry.rail)
        } else {
          resolution = this.failClosed(
            entry.record.childSessionId,
            entry.record.toolName,
            mode === undefined ? 'parent session mode is unknown' : 'parent runs unattended with approval prompts disabled',
          )
        }
        if (resolution === REPARK) {
          this.deps.report(`replay: ${entry.record.toolName} from child ${shortId(entry.record.childSessionId)} re-parks — the root's turn closed before the card was answered`)
          // The root is between turns again: show the waiting asks on the idle
          // card now instead of only at some later turn.
          if (this.deps.askRootIdle !== undefined && this.deps.isRootIdle?.(root) === true) {
            for (const waiting of entries) {
              if (!waiting.settled && waiting.idleCardShown !== true) void this.presentIdleCard(waiting)
            }
          }
          return
        }
        // A release (session end/dispose) can land while the card is pending;
        // that settlement already answered the child, so do not restate it.
        if (entry.settled) continue
        this.deps.report(
          `resolve: ${entry.record.toolName} from child ${shortId(entry.record.childSessionId)} — `
          + `${resolution.kind === 'allow' ? 'allowed' : 'denied'} via ${mode === 'full-access' ? 'the parent policy (Full access, no card)' : "the operator's forwarded card"}`,
        )
        this.settleParked(entry, 'resolved', mode === 'full-access' ? 'full-access' : 'card', resolution)
      }
    } finally {
      // Every early exit above (idle turn, re-park, dispose, or an exception
      // from a seam) must leave each still-parked entry with its original
      // remaining window; a settled entry is a no-op.
      for (const entry of entries) this.resumeTimer(entry)
    }
  }

  /**
   * Release every ask parked for a session that ended (the asking child or the
   * root): a wait must not outlive its participants.
   * @param sessionId - the ended session (child or root).
   * @param why - the audit reason, carried into the child's corrective denial.
   */
  releaseSession(sessionId: string, why: string): void {
    for (const entry of [...this.parked.values()]) {
      if (entry.record.childSessionId !== sessionId && entry.record.rootSessionId !== sessionId) continue
      this.deps.report(`cancel: ${entry.record.toolName} from child ${shortId(entry.record.childSessionId)} — ${why}`)
      this.settleParked(entry, 'cancelled', 'cancelled', {
        kind: 'deny',
        reason: `approval for ${entry.record.toolName} was cancelled: ${why}. The call was not approved.`,
      })
    }
  }

  /** Release every parked ask when the plugin is disposed; nothing may hang. */
  dispose(): void {
    this.disposed = true
    for (const entry of [...this.parked.values()]) {
      this.deps.report(`cancel: ${entry.record.toolName} from child ${shortId(entry.record.childSessionId)} — the approval forwarder was disposed`)
      this.settleParked(entry, 'cancelled', 'cancelled', {
        kind: 'deny',
        reason: `approval for ${entry.record.toolName} was cancelled: the approval forwarder was disposed before the root's next turn. The call was not approved.`,
      })
    }
    this.replayQueued.clear()
  }

  /**
   * Expire records left parked by a previous process. The waiting child's
   * promise died with that process, so replaying a restored record would mint
   * a card nobody is waiting for; expiring it keeps a restart safe and the
   * audit trail honest. New parks sort after every restored seq.
   */
  private restoreParked(): void {
    const journal = this.deps.parkJournal
    if (journal === undefined) return
    let loaded: readonly ParkedAskRecord[]
    try {
      loaded = journal.load()
    } catch (error) {
      this.deps.report(`journal: failed to load parked asks: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    for (const record of loaded) {
      if (record.seq > this.parkSeq) this.parkSeq = record.seq
      if (record.state !== 'parked') continue
      record.state = 'expired'
      record.settledAt = Date.now()
      record.settledVia = 'restart'
      record.settledWith = 'deny'
      this.deps.report(
        `restore: parked ${record.toolName} from child ${shortId(record.childSessionId)} did not survive the approval `
        + 'forwarder restart; expiring it (the waiting child ended with the previous process)',
      )
      this.appendJournal(record)
    }
  }

  /** The park window elapsed with no root turn: deny with the named reason. */
  private expireParked(entry: ParkedEntry): void {
    if (entry.settled) return
    const window = windowText(entry.record.expiresAt - entry.record.parkedAt)
    this.deps.report(
      `expire: ${entry.record.toolName} from child ${shortId(entry.record.childSessionId)} — approval was not resolved in `
      + `time (root ${shortId(entry.record.rootSessionId)} stayed between turns for the ${window} park window)`,
    )
    const presented = entry.idleCardShown === true
    this.settleParked(entry, 'expired', 'expired', {
      kind: 'deny',
      reason: presented
        ? `approval was not resolved in time for ${entry.record.toolName}: the approval card was shown on the root session `
          + `${shortId(entry.record.rootSessionId)} and nobody answered during the ${window} park window while the root `
          + 'stayed between turns. To answer it, open that root session and use its approval card (or the pending-ask card '
          + 'in any open window) and click Allow or Reject; otherwise rerun the action while the root is active.'
        : `approval was not resolved in time for ${entry.record.toolName}: the root session `
          + `${shortId(entry.record.rootSessionId)} stayed between turns for the ${window} park window and no answering `
          + 'client showed the card. To answer next time, keep a client window open on the root session and click Allow or '
          + 'Reject on its approval card (or the pending-ask card in any open window), or run the action from an active root session.',
    })
  }

  /** Leave the parked queue exactly once: clear bounds, journal, resolve. */
  private settleParked(
    entry: ParkedEntry,
    state: ParkState,
    via: ParkSettlement,
    resolution: ChildAskResolution,
  ): void {
    if (entry.settled) return
    entry.settled = true
    this.suspendTimer(entry)
    entry.removeAbort?.()
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(new Error('the parked ask was settled'))
    }
    this.parked.delete(entry.record.id)
    entry.record.state = state
    entry.record.settledAt = Date.now()
    entry.record.settledVia = via
    entry.record.settledWith = resolution.kind === 'allow' ? 'allow' : 'deny'
    this.appendJournal(entry.record)
    entry.resolve(resolution)
  }

  private suspendTimer(entry: ParkedEntry): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
  }

  /** Re-arm a park whose replay had to stop, preserving the original window. */
  private resumeTimer(entry: ParkedEntry): void {
    if (entry.settled || entry.timer !== undefined) return
    const remaining = entry.record.expiresAt - Date.now()
    if (remaining <= 0) {
      this.expireParked(entry)
      return
    }
    entry.timer = setTimeout(() => { this.expireParked(entry) }, remaining)
    ;(entry.timer as { unref?: () => void }).unref?.()
  }

  /** Best-effort durable upsert; a failing journal never blocks the decision. */
  private appendJournal(record: ParkedAskRecord): void {
    const journal = this.deps.parkJournal
    if (journal === undefined) return
    try {
      journal.append(record)
    } catch (error) {
      this.deps.report(`journal: failed to record parked ask ${record.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/** The session id inside the structural session slice a host passes to the seam. */
function sessionIdOf(session: unknown): string | undefined {
  const header = (session as { header?: { id?: unknown } } | undefined)?.header
  return typeof header?.id === 'string' && header.id !== '' ? header.id : undefined
}

/**
 * The `forwardedApprovals` host service one forwarder provides. It answers
 * whether one exact call was already allowed by a forwarded child ask, keyed by
 * the requesting session and call identity. The core tool registry consumes it
 * with `ctx.get('forwardedApprovals')` so an outer ask or a reviewer denial
 * cannot re-open a call the human (or the root's Full-access mode) already
 * allowed.
 * @param forwarder - the live forwarder whose records answer the query.
 * @returns the resolves-only service facade.
 */
export function forwardedApprovalsSeam(forwarder: ChildApprovalForwarder): {
  resolves(session: unknown, callId: unknown, toolName: unknown): boolean
  pending(session: unknown): boolean
} {
  return {
    resolves: (session, callId, toolName) => {
      const childSessionId = sessionIdOf(session)
      return childSessionId !== undefined && typeof callId === 'string' && typeof toolName === 'string'
        && forwarder.resolvesFinalCall(childSessionId, callId, toolName)
    },
    pending: (session) => {
      const childSessionId = sessionIdOf(session)
      return childSessionId !== undefined && forwarder.hasPendingAsk(childSessionId)
    },
  }
}

/** Stable JSON for the batch key; arguments are already logged, lossless JSON. */
function stableJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return '<unserializable>'
  }
}
