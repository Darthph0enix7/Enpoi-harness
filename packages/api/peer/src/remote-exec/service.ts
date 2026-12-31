/**
 * The serving side of native remote execution (`peer.exec.*`).
 *
 * One `TypertRemoteService` exposes the peer device's terminal, filesystem,
 * and OS facts to an authenticated, paired caller. Every method resolves the
 * caller through the same pairing document the session API uses, applies the
 * pair's `exec` policy, enforces a workspace-root path allowlist, classifies
 * dangerous commands, and appends to a bounded audit log. A user-owned pair
 * with `debug` exposure defaults to `allow` with forwarded asks; every other
 * pair defaults to `ask`. In `ask` mode one shared ask is offered at once to
 * the target's attached Agent cards, the host-wide approval page, and (when
 * `forwardAsk` is on) the calling device; the first decisive answer wins and
 * withdraws the rest. This is policy, not a sandbox; the remote switch and the
 * pairing token remain the trust boundary.
 *
 * @module @deepseek-ai/dsh-api-peer/remote-exec/service
 */

import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService, type RemoteStream } from '@deepseek-ai/dsh-typert-protocol'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { HARNESS_VERSION } from '../version.ts'
import type { PeerPairingsStore } from '../pairings.ts'
import { authenticateExecCaller } from './auth.ts'
import { ExecAuditLog, type ExecAuditEntry } from './audit.ts'
import { assertExpectedSha256, FsPreconditionError, fsGlob, fsGrep, fsList, fsRead, fsStat, fsWrite } from './fs.ts'
import {
  classifyDangerousCommand, commandToolName, execPolicyDefaultsForPairing, HARD_MAX_OUTPUT_BYTES, isWithinAny,
  realpathOfNearest, realpathWithinRoots, resolveExecPolicy, toolAllowed, type ResolvedExecPolicy,
} from './policy.ts'
import { execShell, runCommand } from './run.ts'
import { readSysinfo } from './sysinfo.ts'
import type {
  PeerExecAnswerRequest, PeerExecAnswerValue, PeerExecApprovalDecision, PeerExecApprovalSeam,
  PeerExecCaller, PeerExecHandshakeRequest, PeerExecHandshakeValue, PeerExecMode, PeerExecPendingAsk,
  PeerExecPendingRequest, PeerExecPendingValue, PeerExecResultRequest, PeerExecResultValue,
  PeerExecRunRequest, PeerExecRunValue, PeerExecStreamItem, PeerFsGlobRequest, PeerFsGlobValue,
  PeerFsGrepRequest, PeerFsGrepValue, PeerFsListRequest, PeerFsListValue, PeerFsReadRequest,
  PeerFsReadValue, PeerFsStatRequest, PeerFsStatValue, PeerFsWriteRequest, PeerFsWriteValue,
  PeerSysinfoValue,
} from './types.ts'

/** Constructor dependencies for {@link PeerExecService}. */
export interface PeerExecServiceDeps {
  /** The serving host's pairing store (shared with the session API). */
  readonly pairings: PeerPairingsStore
  /** Home directory used when a policy configures no workspace roots. */
  readonly home?: string
  /** Audit file path; defaults under `$DSH_HOME/connections`. */
  readonly auditPath?: string
  /** Audit rotation budget in bytes. */
  readonly auditMaxBytes?: number
  /** Approval ask timeout in milliseconds; defaults to five minutes. */
  readonly approvalTimeoutMs?: number
  /** How long a completed unary result stays fetchable; defaults to ten minutes. */
  readonly resultTtlMs?: number
  /** How often expired results are swept; defaults to one minute. */
  readonly resultSweepMs?: number
  /** Maximum retained unary results; defaults to 100. */
  readonly maxResults?: number
  /** Total byte budget for retained unary results; defaults to 64 MiB. */
  readonly maxResultBytes?: number
}

/** Default timeout for an approval ask that has no caller-provided signal. */
const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000
/** Default how long a completed unary result stays fetchable. */
const RESULT_TTL_MS = 10 * 60 * 1000
/** Default sweep interval for expired results. */
const RESULT_SWEEP_MS = 60 * 1000
/** Default maximum retained unary results. */
const MAX_RESULTS = 100
/** Default total byte budget for retained unary results. */
const MAX_RESULT_BYTES = 64 * 1024 * 1024
/** Maximum accepted caller requestId length. */
const MAX_REQUEST_ID_LENGTH = 128

/** One shared ask awaiting a decisive answer from any surface. */
interface PendingAsk {
  readonly askId: string
  readonly alias: string
  readonly kind: 'exec' | 'write'
  readonly command?: string
  readonly path?: string
  readonly cwd?: string
  readonly requestId?: string
  readonly createdAt: number
  readonly caller: PeerExecCaller
  readonly forward: boolean
  readonly promise: Promise<PeerExecApprovalDecision>
  readonly settle: (decision: PeerExecApprovalDecision) => boolean
  settled: boolean
}

/** Lifecycle of one unary exec/write call, from ask to retained result. */
type OperationStatus = 'pending' | 'running' | 'done' | 'failed'

interface Operation {
  readonly key: string
  readonly alias: string
  readonly kind: 'exec' | 'write'
  askId?: string
  readonly requestId?: string
  /** Stable hash of the full input; a reused requestId with different input is refused. */
  readonly fingerprint?: string
  readonly createdAt: number
  status: OperationStatus
  result?: PeerExecResultValue
  bytes: number
  updatedAt: number
  readonly completion: Promise<PeerExecResultValue>
  readonly resolveCompletion: (value: PeerExecResultValue) => void
}

/** Typed access to an optional Cordis service without importing its module. */
function contextService<T>(ctx: Context, key: string): T | undefined {
  const get = (ctx as unknown as { get?: (name: string) => unknown }).get
  if (typeof get !== 'function') return undefined
  const value = get.call(ctx, key)
  return value === undefined ? undefined : value as T
}

/** A structured refusal for a path outside the workspace roots. */
function pathForbidden(error: unknown): RemoteError {
  return new RemoteError('peer/forbidden', error instanceof Error ? error.message : String(error), { reason: 'path-outside-workspace' })
}

/** A structured refusal for a policy/deny decision. */
function execForbidden(reason: string, message: string, extra: Readonly<Record<string, unknown>> = {}): RemoteError {
  return new RemoteError('peer/forbidden', message, { reason, ...extra })
}

/** Validate a request object is a mapping (the SRC descriptor cannot see this). */
function requireRequest(value: unknown, method: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteError('gateway/bad-request', `${method} requires a request object`, {})
  }
  return value as Record<string, unknown>
}

/** Serialize one thrown failure for the bounded result store. */
function errorOf(error: unknown): { readonly code: string; readonly message: string; readonly reason?: string } {
  if (error instanceof RemoteError) {
    const reason = typeof error.details?.reason === 'string' ? error.details.reason : undefined
    return { code: error.code, message: error.message, ...(reason === undefined ? {} : { reason }) }
  }
  return { code: 'gateway/internal', message: error instanceof Error ? error.message : String(error) }
}

/** Approximate retained size of one result value. */
function resultBytes(value: PeerExecResultValue): number {
  if (value.status === 'done' && value.kind === 'exec') {
    return Buffer.byteLength(value.value.stdout) + Buffer.byteLength(value.value.stderr) + 1024
  }
  return 1024
}

/**
 * Native remote-execution host service (wire namespace `peer.exec`).
 * @typert service peerExecService
 */
export class PeerExecService extends TypertRemoteService {
  private readonly pairings: PeerPairingsStore
  private readonly home: string
  private readonly audit: ExecAuditLog
  private readonly approvalTimeoutMs: number
  private readonly resultTtlMs: number
  private readonly resultSweepMs: number
  private readonly maxResults: number
  private readonly maxResultBytes: number
  /** Shared pending asks keyed by askId. */
  private readonly pendingAsks = new Map<string, PendingAsk>()
  /** Unary operations keyed by requestId (when present) or askId. */
  private readonly operations = new Map<string, Operation>()
  /** askId -> operation key. */
  private readonly askIndex = new Map<string, string>()
  /** requestId -> operation key. */
  private readonly requestIndex = new Map<string, string>()
  private totalResultBytes = 0
  private resultSweepTimer: NodeJS.Timeout | undefined
  /** Per-alias abort controller used to stop running work when mode turns off. */
  private readonly modeAborts = new Map<string, AbortController>()
  /** Device id -> alias learned from authenticated calls, for removal events. */
  private readonly aliasByDevice = new Map<string, string>()
  /** Active streamed runs per pairing alias, for the stick screen's running count. */
  private readonly activeRuns = new Map<string, number>()

  /**
   * @param ctx - owning context.
   * @param deps - pairing store and optional audit/home overrides.
   */
  constructor(ctx: Context, deps: PeerExecServiceDeps) {
    super(ctx, 'peerExecService', { namespace: 'peer.exec' })
    this.pairings = deps.pairings
    this.home = deps.home ?? homedir()
    this.audit = new ExecAuditLog(deps.auditPath ?? dshHomePath('connections', 'exec-audit.jsonl'), deps.auditMaxBytes)
    this.approvalTimeoutMs = deps.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS
    this.resultTtlMs = deps.resultTtlMs ?? RESULT_TTL_MS
    this.resultSweepMs = deps.resultSweepMs ?? RESULT_SWEEP_MS
    this.maxResults = deps.maxResults ?? MAX_RESULTS
    this.maxResultBytes = deps.maxResultBytes ?? MAX_RESULT_BYTES
    const on = (ctx as unknown as { on?: (event: string, listener: (arg: never) => void) => unknown }).on
    if (typeof on === 'function') {
      on.call(ctx, 'connections/pair-exec-mode', ((event: { readonly deviceId: string; readonly mode: PeerExecMode }) => {
        this.onExecModeChanged(event.deviceId, event.mode)
      }) as never)
      on.call(ctx, 'connections/pair-removed', ((event: { readonly deviceId: string }) => {
        this.onPairRemoved(event.deviceId)
      }) as never)
    }
    ctx.effect(() => () => {
      for (const ask of [...this.pendingAsks.values()]) ask.settle('rejected')
      for (const controller of this.modeAborts.values()) controller.abort()
      this.modeAborts.clear()
      if (this.resultSweepTimer !== undefined) {
        clearTimeout(this.resultSweepTimer)
        this.resultSweepTimer = undefined
      }
      this.operations.clear()
      this.askIndex.clear()
      this.requestIndex.clear()
      this.totalResultBytes = 0
    }, 'peer.exec: settle pending asks')
  }

  /** Absolute path of the audit log this service writes. */
  get auditPath(): string {
    return this.audit.path
  }

  /**
   * Number of streamed commands currently running, optionally for one alias.
   * @param alias - pairing alias; omitted counts every alias.
   * @returns the running command count.
   */
  runningCount(alias?: string): number {
    if (alias !== undefined) return this.activeRuns.get(alias) ?? 0
    let total = 0
    for (const count of this.activeRuns.values()) total += count
    return total
  }

  /**
   * Describe the caller's execution policy without running anything.
   * @param request - optional alias hint.
   * @returns mode, roots, limits, and host facts.
   */
  @Remote('handshake')
  handshake(request: PeerExecHandshakeRequest): PeerExecHandshakeValue {
    const { caller, policy } = this.authorize(optionalAlias(requireRequest(request, 'handshake')))
    this.assertRemoteAllowed(caller.alias)
    return {
      supported: true,
      caller: caller.name,
      mode: policy.mode,
      workspaceRoots: policy.workspaceRoots,
      forwardAsk: policy.forwardAsk,
      maxOutputBytes: policy.maxOutputBytes,
      maxTimeoutMs: policy.maxTimeoutMs,
      capabilities: ['run', 'exec', 'exec.user-confirmed', 'fs.read', 'fs.write', 'fs.write.precondition', 'fs.write.atomic', 'fs.list', 'fs.stat', 'fs.glob', 'fs.grep', 'sysinfo'],
      harnessVersion: HARNESS_VERSION,
      platform: process.platform,
      arch: process.arch,
    }
  }

  /**
   * Run one shell command, streaming stdout/stderr and a final exit frame.
   * @param request - command, cwd, env, timeout, and stdin.
   * @param signal - carrier cancellation (stops the child).
   * @returns streamed frames.
   */
  @Remote({ mode: 'stream' })
  run(request: PeerExecRunRequest, signal: AbortSignal): RemoteStream<PeerExecStreamItem> {
    return this.runStream(request, signal)
  }

  /**
   * Run one shell command and buffer the result (non-streaming convenience).
   * Uses the same policy, shared ask, and audit path as {@link run}. When the
   * pair forwards asks, the ask is offered to the caller too; the caller can
   * discover it with `peer.exec.pending`, answer it with `peer.exec.answer`,
   * and fetch the bounded result with `peer.exec.result`.
   * @param request - command, cwd, env, timeout, and stdin.
   * @returns the buffered stdout/stderr and settlement.
   */
  @Remote('exec')
  async exec(request: PeerExecRunRequest): Promise<PeerExecRunValue> {
    const record = requireRequest(request, 'exec')
    const { caller, policy } = this.authorize(optionalAlias(record))
    this.assertRemoteAllowed(caller.alias)
    const requestId = optionalRequestId(record)
    const fingerprint = execFingerprint(record)
    if (requestId !== undefined) {
      const existing = this.operationByRequestId(requestId)
      if (existing !== undefined) {
        if (existing.alias !== caller.alias) throw execForbidden('request-id-not-yours', 'this requestId belongs to another caller')
        if (existing.fingerprint !== fingerprint) {
          throw execForbidden('request-id-mismatch', 'requestId was already used with different input; use a new requestId', { requestId })
        }
        return await this.awaitOperation(existing, 'exec')
      }
    }
    if (policy.mode === 'off') throw execForbidden('exec-off', 'native execution is off for this pair')
    let operation = requestId === undefined ? undefined : this.createOperation({
      key: requestId, alias: caller.alias, kind: 'exec', requestId, fingerprint,
      status: policy.mode === 'ask' ? 'pending' : 'running',
    })
    let stdout = ''
    let stderr = ''
    let exit: Extract<PeerExecStreamItem, { type: 'exit' }> | undefined
    let command = ''
    let cwd = ''
    let shell = ''
    try {
      shell = execShell().file
      for await (const frame of this.runStream(request, new AbortController().signal, operation, requestId, true, (op) => {
        operation = op
      })) {
        if (frame.type === 'stdout') stdout += frame.data
        else if (frame.type === 'stderr') stderr += frame.data
        else if (frame.type === 'started') { command = frame.command; cwd = frame.cwd; shell = frame.shell }
        else if (frame.type === 'exit') exit = frame
      }
    } catch (error) {
      if (operation !== undefined) this.failOperation(operation, error)
      throw error
    }
    const settled = exit ?? {
      code: null, signal: null, durationMs: 0,
      stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(stderr),
      truncated: false, cancelled: false, timedOut: false,
    }
    const value: PeerExecRunValue = {
      command, cwd, shell, stdout, stderr,
      code: settled.code, signal: settled.signal, durationMs: settled.durationMs,
      stdoutBytes: settled.stdoutBytes, stderrBytes: settled.stderrBytes,
      truncated: settled.truncated, cancelled: settled.cancelled, timedOut: settled.timedOut,
    }
    if (operation !== undefined) this.finishOperation(operation, { status: 'done', kind: 'exec', value })
    return value
  }

  private async *runStream(
    request: PeerExecRunRequest,
    signal: AbortSignal,
    operation?: Operation,
    requestId?: string,
    trackResult = false,
    onOperation?: (operation: Operation) => void,
  ): AsyncGenerator<PeerExecStreamItem> {
    const record = requireRequest(request, 'run')
    const { caller, policy } = this.authorize(optionalAlias(record))
    this.assertRemoteAllowed(caller.alias)
    if (policy.mode === 'off') throw execForbidden('exec-off', 'native execution is off for this pair')
    const pairingSignal = this.pairings.ephemeralExecSignal(caller.alias)
    const modeSignal = this.execSignalFor(caller.alias)
    const effectiveSignal = AbortSignal.any([
      signal,
      modeSignal,
      ...(pairingSignal === undefined ? [] : [pairingSignal]),
    ])
    const command = typeof record.command === 'string' ? record.command : ''
    if (command.trim() === '') throw new RemoteError('gateway/bad-request', 'command must be a non-empty string', {})
    const roots = policy.workspaceRoots
    let cwd: string
    try {
      cwd = await realpathWithinRoots(typeof record.cwd === 'string' ? record.cwd : (roots[0] ?? this.home), roots)
    } catch (error) {
      throw pathForbidden(error)
    }
    const danger = classifyDangerousCommand(command, policy.denyPatterns)
    if (danger !== undefined) {
      this.auditDenied(caller, policy, { kind: 'exec', command, cwd, reason: `blocked: ${danger.reason}` })
      throw execForbidden('exec-denied', `command blocked by policy: ${danger.reason}`, { pattern: danger.pattern })
    }
    const tool = commandToolName(command)
    if (!toolAllowed(tool, policy.allowedTools)) {
      this.auditDenied(caller, policy, { kind: 'exec', command, cwd, reason: `tool not allowed: ${String(tool)}` })
      throw execForbidden('exec-denied', `tool ${JSON.stringify(tool)} is not on this pair's allowlist`)
    }
    if (policy.mode === 'ask') {
      const ask = this.beginSharedAsk(caller, policy, {
        kind: 'exec', command, cwd, reason: `peer.exec.run: ${command}`, ...(requestId === undefined ? {} : { requestId }),
      }, effectiveSignal, policy.forwardAsk)
      if (trackResult) {
        if (operation === undefined) {
          operation = this.createOperation({
            key: ask.askId, alias: caller.alias, kind: 'exec', askId: ask.askId,
            ...(requestId === undefined ? {} : { requestId }), status: 'pending',
          })
          onOperation?.(operation)
        } else {
          this.linkAsk(operation, ask.askId)
        }
      }
      if (policy.forwardAsk) {
        yield { type: 'ask', askId: ask.askId, kind: 'exec', command, cwd, reason: `peer.exec.run: ${command}` }
      }
      const decision = await ask.promise
      const current = this.authorize(optionalAlias(record)).policy
      if (current.mode === 'off') {
        this.auditDenied(caller, current, { kind: 'exec', command, cwd, reason: 'execution turned off while waiting' })
        throw execForbidden('exec-off', 'native execution is off for this pair')
      }
      if (decision === 'too-large') {
        this.auditDenied(caller, policy, { kind: 'exec', command, cwd, reason: 'approval request too large' })
        throw execForbidden('approval-too-large', 'the command is too long to show for approval')
      }
      if (decision === 'rejected') {
        this.auditDenied(caller, policy, { kind: 'exec', command, cwd, reason: 'approval rejected' })
        throw execForbidden('exec-denied', 'the target device rejected the command')
      }
      if (decision === 'unavailable') {
        this.auditDenied(caller, policy, { kind: 'exec', command, cwd, reason: 'approval unavailable' })
        throw execForbidden('approval-unavailable', 'no approval answerer is available on the target device')
      }
      // Re-check mode and abort immediately before spawning: a mode change or
      // removed pairing during the ask must never start the command.
      if (this.authorize(optionalAlias(record)).policy.mode === 'off') {
        this.auditDenied(caller, policy, { kind: 'exec', command, cwd, reason: 'execution turned off before start' })
        throw execForbidden('exec-off', 'native execution is off for this pair')
      }
      if (effectiveSignal.aborted) {
        this.auditDenied(caller, policy, { kind: 'exec', command, cwd, reason: 'cancelled before start' })
        throw execForbidden('exec-denied', 'the call was cancelled before the command started')
      }
      if (operation !== undefined) operation.status = 'running'
    }

    const env = normalizeEnv(record.env)
    const requestedTimeout = typeof record.timeoutMs === 'number' && Number.isFinite(record.timeoutMs)
      ? Math.floor(record.timeoutMs) : policy.maxTimeoutMs
    const timeoutMs = Math.max(1_000, Math.min(requestedTimeout, policy.maxTimeoutMs))
    const stdin = typeof record.stdin === 'string' ? record.stdin : undefined

    let exit: Extract<PeerExecStreamItem, { type: 'exit' }> | undefined
    this.activeRuns.set(caller.alias, (this.activeRuns.get(caller.alias) ?? 0) + 1)
    try {
      for await (const frame of runCommand(command, {
        cwd,
        env,
        timeoutMs,
        maxOutputBytes: policy.maxOutputBytes,
        ...(stdin === undefined ? {} : { stdin }),
      }, effectiveSignal)) {
        if (frame.type === 'exit') exit = frame
        yield frame
      }
    } finally {
      const remaining = (this.activeRuns.get(caller.alias) ?? 1) - 1
      if (remaining <= 0) this.activeRuns.delete(caller.alias)
      else this.activeRuns.set(caller.alias, remaining)
    }
    const settled = exit ?? { type: 'exit' as const, code: null, signal: null, durationMs: 0, stdoutBytes: 0, stderrBytes: 0, truncated: false, cancelled: false, timedOut: false }
    this.audit.append({
      at: Date.now(),
      kind: 'exec',
      caller: caller.name,
      alias: caller.alias,
      command,
      cwd,
      outcome: settled.timedOut ? 'timeout' : settled.cancelled ? 'cancelled' : (settled.code === 0 ? 'ok' : 'error'),
      exitCode: settled.code,
      durationMs: settled.durationMs,
      stdoutBytes: settled.stdoutBytes,
      stderrBytes: settled.stderrBytes,
      policy: policy.mode,
      ...(record.userConfirmed === true ? { userConfirmed: true } : {}),
    })
  }

  /**
   * List the caller's own pending asks (bound to its pairing). Only asks the
   * caller may answer (forwarded asks) are listed.
   * @param request - optional alias hint.
   * @returns pending asks, oldest first.
   */
  @Remote('pending')
  pending(request: PeerExecPendingRequest): PeerExecPendingValue {
    const record = requireRequest(request, 'pending')
    const { caller, policy } = this.authorize(optionalAlias(record))
    this.assertRemoteAllowed(caller.alias)
    if (policy.mode === 'off') return { asks: [] }
    const asks: PeerExecPendingAsk[] = []
    for (const ask of this.pendingAsks.values()) {
      if (ask.alias !== caller.alias || !ask.forward || ask.settled) continue
      asks.push({
        askId: ask.askId,
        kind: ask.kind,
        ...(ask.command === undefined ? {} : { command: ask.command }),
        ...(ask.path === undefined ? {} : { path: ask.path }),
        ...(ask.cwd === undefined ? {} : { cwd: ask.cwd }),
        ...(ask.requestId === undefined ? {} : { requestId: ask.requestId }),
        createdAt: ask.createdAt,
      })
    }
    asks.sort((left, right) => left.createdAt - right.createdAt)
    return { asks }
  }

  /**
   * Fetch the bounded result of an answered unary exec/write ask. Bound to the
   * caller that owns the ask; another pair cannot read it.
   * @param request - ask id and optional alias hint.
   * @returns pending, done, or failed.
   */
  @Remote('result')
  result(request: PeerExecResultRequest): PeerExecResultValue {
    const record = requireRequest(request, 'result')
    const { caller } = this.authorize(optionalAlias(record))
    this.assertRemoteAllowed(caller.alias)
    const askId = typeof record.askId === 'string' && record.askId !== '' ? record.askId : undefined
    const requestId = optionalRequestId(record)
    if (askId === undefined && requestId === undefined) {
      throw new RemoteError('gateway/bad-request', 'result requires an askId or requestId', {})
    }
    const operation = (askId === undefined ? undefined : this.operationByAskId(askId))
      ?? (requestId === undefined ? undefined : this.operationByRequestId(requestId))
    if (operation !== undefined && operation.alias === caller.alias) {
      if (operation.status === 'pending') return { status: 'pending' }
      if (operation.status === 'running') return { status: 'running' }
      if (operation.result !== undefined) return operation.result
    }
    throw new RemoteError('peer/not-found', 'exec result is unknown or expired; the operation may have finished — check the target or re-run with a new requestId', {
      ...(askId === undefined ? {} : { askId }),
      ...(requestId === undefined ? {} : { requestId }),
      reason: 'result-expired',
    })
  }

  /**
   * Answer a forwarded ask emitted from a `run` stream or discovered through
   * `pending`. First answer wins; a late answer is refused.
   * @param request - ask id and outcome.
   * @returns acceptance.
   */
  @Remote('answer')
  answer(request: PeerExecAnswerRequest): PeerExecAnswerValue {
    const record = requireRequest(request, 'answer')
    const { caller, policy } = this.authorize(optionalAlias(record))
    this.assertRemoteAllowed(caller.alias)
    if (!policy.forwardAsk) throw execForbidden('ask-forward-disabled', 'this pair does not forward exec asks')
    const askId = typeof record.askId === 'string' ? record.askId : ''
    const pending = this.pendingAsks.get(askId)
    if (pending === undefined) throw new RemoteError('peer/not-found', 'exec ask is unknown or already settled', { askId })
    if (pending.alias !== caller.alias) throw execForbidden('ask-not-yours', 'this ask belongs to another caller')
    if (!pending.forward) throw execForbidden('ask-forward-disabled', 'this ask is not forwarded to the caller')
    const outcome = record.outcome === 'allowed-once' ? 'allowed-once' : 'rejected'
    if (!pending.settle(outcome)) throw new RemoteError('peer/not-found', 'exec ask is unknown or already settled', { askId })
    return { accepted: true, askId }
  }

  /**
   * Read a byte range from a file.
   * @param request - path, offset, limit, encoding.
   * @returns content and paging facts.
   */
  @Remote('fsRead')
  async fsRead(request: PeerFsReadRequest): Promise<PeerFsReadValue> {
    const record = requireRequest(request, 'fsRead')
    const { caller, policy } = this.authorize(optionalAlias(record))
    this.assertRemoteAllowed(caller.alias)
    this.assertNotOff(policy)
    const denyPaths = await this.realDenyPaths(policy)
    const path = await this.resolvePath(record.path, policy, denyPaths)
    const offset = typeof record.offset === 'number' ? record.offset : undefined
    const limit = typeof record.limit === 'number' ? record.limit : undefined
    const encoding = record.encoding === 'base64' ? 'base64' : 'utf8'
    return fsRead(path, {
      ...(offset === undefined ? {} : { offset }),
      ...(limit === undefined ? {} : { limit }),
      encoding,
      maxBytes: policy.maxOutputBytes,
    })
  }

  /**
   * Write text or base64 bytes inside a workspace root.
   * @param request - path, content, mode, parent creation.
   * @returns write facts.
   */
  @Remote('fsWrite')
  async fsWrite(request: PeerFsWriteRequest): Promise<PeerFsWriteValue> {
    const record = requireRequest(request, 'fsWrite')
    const { caller, policy } = this.authorize(optionalAlias(record))
    this.assertRemoteAllowed(caller.alias)
    const requestId = optionalRequestId(record)
    const expectedSha256 = typeof record.expectedSha256 === 'string' && record.expectedSha256 !== ''
      ? record.expectedSha256.toLowerCase()
      : undefined
    if (expectedSha256 !== undefined && !/^[0-9a-f]{64}$/u.test(expectedSha256)) {
      throw new RemoteError('gateway/bad-request', 'expectedSha256 must be a 64-character hex SHA-256', {})
    }
    const fingerprint = fsWriteFingerprint(record)
    if (requestId !== undefined) {
      const existing = this.operationByRequestId(requestId)
      if (existing !== undefined) {
        if (existing.alias !== caller.alias) throw execForbidden('request-id-not-yours', 'this requestId belongs to another caller')
        if (existing.fingerprint !== fingerprint) {
          throw execForbidden('request-id-mismatch', 'requestId was already used with different input; use a new requestId', { requestId })
        }
        return await this.awaitOperation(existing, 'write')
      }
    }
    if (policy.mode === 'off') throw execForbidden('exec-off', 'native execution is off for this pair')
    // Reserve the operation synchronously before any await so two concurrent
    // retries of the same requestId cannot both write.
    let operation = requestId === undefined ? undefined : this.createOperation({
      key: requestId, alias: caller.alias, kind: 'write', requestId, fingerprint,
      status: policy.mode === 'ask' ? 'pending' : 'running',
    })
    let resolvedPath = ''
    try {
      // This call's own signal: a later lookup by alias finds nothing after removal, or a newer link.
      const pairingSignal = this.pairings.ephemeralExecSignal(caller.alias)
      const modeSignal = this.execSignalFor(caller.alias)
      const effectiveSignal = AbortSignal.any([
        modeSignal,
        ...(pairingSignal === undefined ? [] : [pairingSignal]),
      ])
      const denyPaths = await this.realDenyPaths(policy)
      const path = await this.resolvePath(record.path, policy, denyPaths)
      resolvedPath = path
      if (policy.mode === 'ask') {
        const ask = this.beginSharedAsk(caller, policy, {
          kind: 'write', path, reason: `peer.exec.fsWrite: ${path}`, ...(requestId === undefined ? {} : { requestId }),
        }, effectiveSignal, policy.forwardAsk)
        if (operation === undefined) {
          operation = this.createOperation({
            key: ask.askId, alias: caller.alias, kind: 'write', askId: ask.askId,
            ...(requestId === undefined ? {} : { requestId }), status: 'pending',
          })
        } else {
          this.linkAsk(operation, ask.askId)
        }
        const decision = await ask.promise
        const current = this.authorize(optionalAlias(record)).policy
        if (current.mode === 'off') {
          this.auditDenied(caller, current, { kind: 'write', path, reason: 'execution turned off while waiting' })
          throw execForbidden('exec-off', 'native execution is off for this pair')
        }
        if (decision === 'too-large') {
          this.auditDenied(caller, policy, { kind: 'write', path, reason: 'approval request too large' })
          throw execForbidden('approval-too-large', 'the path is too long to show for approval')
        }
        if (decision === 'rejected') {
          this.auditDenied(caller, policy, { kind: 'write', path, reason: 'approval rejected' })
          throw execForbidden('exec-denied', 'the target device rejected the write')
        }
        if (decision !== 'allowed-once') {
          this.auditDenied(caller, policy, { kind: 'write', path, reason: 'approval unavailable' })
          throw execForbidden('approval-unavailable', 'no approval answerer is available on the target device')
        }
        // Re-check mode and abort immediately before writing.
        if (this.authorize(optionalAlias(record)).policy.mode === 'off') {
          this.auditDenied(caller, policy, { kind: 'write', path, reason: 'execution turned off before write' })
          throw execForbidden('exec-off', 'native execution is off for this pair')
        }
        if (effectiveSignal.aborted) {
          this.auditDenied(caller, policy, { kind: 'write', path, reason: 'cancelled before write' })
          throw execForbidden('exec-off', 'remote access ended before the write')
        }
        if (operation !== undefined) operation.status = 'running'
      }
      if (pairingSignal?.aborted === true) throw execForbidden('exec-off', 'remote access ended before the write')
      if (expectedSha256 !== undefined) {
        try {
          await assertExpectedSha256(path, expectedSha256)
        } catch (error) {
          if (error instanceof FsPreconditionError) {
            this.auditDenied(caller, policy, { kind: 'write', path, reason: 'precondition-failed' })
            throw new RemoteError('peer/conflict', error.message, { reason: 'precondition-failed' })
          }
          throw error
        }
      }
      const content = typeof record.content === 'string' ? record.content : undefined
      const base64 = typeof record.base64 === 'string' ? record.base64 : undefined
      if ((content === undefined) === (base64 === undefined)) {
        throw new RemoteError('gateway/bad-request', 'exactly one of content or base64 is required', {})
      }
      const mode = typeof record.mode === 'number' ? record.mode : undefined
      const result = await fsWrite(path, {
        ...(content === undefined ? {} : { content }),
        ...(base64 === undefined ? {} : { base64 }),
        ...(mode === undefined ? {} : { mode }),
        createParents: record.createParents === true,
        ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
      })
      this.audit.append({
        at: Date.now(), kind: 'write', caller: caller.device, alias: caller.alias,
        path, outcome: 'ok', durationMs: 0, stdoutBytes: result.bytesWritten, stderrBytes: 0, policy: policy.mode,
      })
      if (operation !== undefined) this.finishOperation(operation, { status: 'done', kind: 'write', value: result })
      return result
    } catch (error) {
      if (operation !== undefined) this.failOperation(operation, error)
      if (error instanceof FsPreconditionError) {
        this.auditDenied(caller, policy, { kind: 'write', path: resolvedPath, reason: 'precondition-failed' })
        throw new RemoteError('peer/conflict', error.message, { reason: 'precondition-failed' })
      }
      throw error
    }
  }

  /**
   * List one directory.
   * @param request - path, limit, hidden filter.
   * @returns entries.
   */
  @Remote('fsList')
  async fsList(request: PeerFsListRequest): Promise<PeerFsListValue> {
    const record = requireRequest(request, 'fsList')
    const { caller, policy } = this.authorize(optionalAlias(record))
    this.assertRemoteAllowed(caller.alias)
    this.assertNotOff(policy)
    const denyPaths = await this.realDenyPaths(policy)
    const path = await this.resolvePath(record.path, policy, denyPaths)
    return fsList(path, {
      ...(typeof record.limit === 'number' ? { limit: record.limit } : {}),
      ...(typeof record.includeHidden === 'boolean' ? { includeHidden: record.includeHidden } : {}),
      ...(denyPaths.length === 0 ? {} : { excludePaths: denyPaths }),
    })
  }

  /**
   * Stat one path.
   * @param request - path.
   * @returns existence and metadata.
   */
  @Remote('fsStat')
  async fsStat(request: PeerFsStatRequest): Promise<PeerFsStatValue> {
    const record = requireRequest(request, 'fsStat')
    const { caller, policy } = this.authorize(optionalAlias(record))
    this.assertRemoteAllowed(caller.alias)
    this.assertNotOff(policy)
    const denyPaths = await this.realDenyPaths(policy)
    return fsStat(await this.resolvePath(record.path, policy, denyPaths))
  }

  /**
   * Glob under a workspace directory.
   * @param request - pattern, cwd, limit.
   * @returns matching paths.
   */
  @Remote('fsGlob')
  async fsGlob(request: PeerFsGlobRequest): Promise<PeerFsGlobValue> {
    const record = requireRequest(request, 'fsGlob')
    const { caller, policy } = this.authorize(optionalAlias(record))
    this.assertRemoteAllowed(caller.alias)
    this.assertNotOff(policy)
    const pattern = typeof record.pattern === 'string' ? record.pattern : ''
    if (pattern === '') throw new RemoteError('gateway/bad-request', 'pattern must be a non-empty string', {})
    const denyPaths = await this.realDenyPaths(policy)
    const cwd = await this.resolvePath(typeof record.cwd === 'string' ? record.cwd : (policy.workspaceRoots[0] ?? this.home), policy, denyPaths)
    return fsGlob(cwd, pattern, typeof record.limit === 'number' ? record.limit : 500, denyPaths)
  }

  /**
   * Search a workspace directory (ripgrep when present, JS fallback).
   * @param request - pattern, cwd, glob, case, fixed, limit.
   * @returns matches and the engine used.
   */
  @Remote('fsGrep')
  async fsGrep(request: PeerFsGrepRequest): Promise<PeerFsGrepValue> {
    const record = requireRequest(request, 'fsGrep')
    const { caller, policy } = this.authorize(optionalAlias(record))
    this.assertRemoteAllowed(caller.alias)
    this.assertNotOff(policy)
    const pattern = typeof record.pattern === 'string' ? record.pattern : ''
    if (pattern === '') throw new RemoteError('gateway/bad-request', 'pattern must be a non-empty string', {})
    const denyPaths = await this.realDenyPaths(policy)
    const cwd = await this.resolvePath(typeof record.cwd === 'string' ? record.cwd : (policy.workspaceRoots[0] ?? this.home), policy, denyPaths)
    return fsGrep(cwd, {
      pattern,
      ...(typeof record.glob === 'string' ? { glob: record.glob } : {}),
      ignoreCase: record.ignoreCase === true,
      fixed: record.fixed === true,
      limit: typeof record.limit === 'number' ? record.limit : 200,
      ...(denyPaths.length === 0 ? {} : { excludePaths: denyPaths }),
    })
  }

  /**
   * Read OS, shell, tool, and harness facts.
   * @returns sysinfo.
   */
  @Remote('sysinfo')
  sysinfo(): PeerSysinfoValue {
    const { caller, policy } = this.authorize(undefined)
    this.assertRemoteAllowed(caller.alias)
    this.assertNotOff(policy)
    return readSysinfo()
  }

  // ── internals ──────────────────────────────────────────────────────────

  private authorize(alias: string | undefined): { readonly caller: PeerExecCaller; readonly policy: ResolvedExecPolicy } {
    const { caller, pairing } = authenticateExecCaller(this.pairings, alias)
    this.aliasByDevice.set(caller.device, caller.alias)
    if (caller.peerId !== undefined) this.aliasByDevice.set(caller.peerId, caller.alias)
    return { caller, policy: resolveExecPolicy(pairing.exec, this.home, execPolicyDefaultsForPairing(pairing)) }
  }

  private async resolvePath(candidate: unknown, policy: ResolvedExecPolicy, denyPaths: readonly string[]): Promise<string> {
    try {
      // Real-path containment: a symlink inside a root must not escape it, and
      // a create target that does not exist is checked at its nearest ancestor.
      const resolved = await realpathWithinRoots(typeof candidate === 'string' ? candidate : '', policy.workspaceRoots)
      if (isWithinAny(resolved, denyPaths, true)) {
        throw new Error(`path ${JSON.stringify(resolved)} is protected and cannot be reached through peer.exec.fs*`)
      }
      return resolved
    } catch (error) {
      throw pathForbidden(error)
    }
  }

  /** Resolve protected roots to real paths so a link cannot hide the protected folder. */
  private async realDenyPaths(policy: ResolvedExecPolicy): Promise<readonly string[]> {
    if (policy.denyPaths.length === 0) return []
    const fs = await import('node:fs/promises')
    const out: string[] = []
    for (const deny of policy.denyPaths) {
      try { out.push(await fs.realpath(deny)) } catch { out.push(await realpathOfNearest(deny, fs.realpath)) }
    }
    return out
  }

  private assertNotOff(policy: ResolvedExecPolicy): void {
    if (policy.mode === 'off') throw execForbidden('exec-off', 'native execution is off for this pair')
  }

  private assertRemoteAllowed(alias?: string): void {
    const connections = contextService<{ isRemoteEnabled?: () => boolean }>(this.ctx, 'connections')
    if (connections?.isRemoteEnabled === undefined) return
    let enabled = true
    try {
      enabled = connections.isRemoteEnabled()
    } catch {
      enabled = true
    }
    if (enabled) return
    // The USB stick's remote switch is off by design; an approved relay
    // pairing is the only way in and is allowed through the loopback gate.
    if (alias !== undefined && this.pairings.ephemeralProof(alias) !== undefined) return
    throw execForbidden('remote-connection-off', 'Remote connection is off on this host')
  }

  private approvalSeam(): PeerExecApprovalSeam | undefined {
    const candidate = contextService<PeerExecApprovalSeam>(this.ctx, 'peerExecApproval')
    return candidate !== undefined && typeof candidate.request === 'function' ? candidate : undefined
  }

  /** Per-alias abort signal that fires when the pair's mode turns off. */
  private execSignalFor(alias: string): AbortSignal {
    let controller = this.modeAborts.get(alias)
    if (controller === undefined) {
      controller = new AbortController()
      this.modeAborts.set(alias, controller)
    }
    return controller.signal
  }

  /**
   * Register one shared ask and offer it at once to the target seam (attached
   * Agent cards + host-wide/stick page) and, when `forward` is on, to the
   * calling device. Identical concurrent asks share one askId.
   */
  private beginSharedAsk(
    caller: PeerExecCaller,
    policy: ResolvedExecPolicy,
    detail: {
      readonly kind: 'exec' | 'write'
      readonly command?: string
      readonly path?: string
      readonly cwd?: string
      readonly reason: string
      readonly requestId?: string
    },
    signal: AbortSignal,
    forward: boolean,
  ): PendingAsk {
    void policy
    const askId = randomUUID()
    const createdAt = Date.now()
    const targetAbort = new AbortController()
    const timeout = AbortSignal.timeout(this.approvalTimeoutMs)
    const modeSignal = this.execSignalFor(caller.alias)
    const combined = AbortSignal.any([signal, timeout, modeSignal])
    let resolvePromise!: (decision: PeerExecApprovalDecision) => void
    const promise = new Promise<PeerExecApprovalDecision>((resolve) => { resolvePromise = resolve })
    const state: { ask?: PendingAsk } = {}
    const cleanup = (): void => {
      this.pendingAsks.delete(askId)
      combined.removeEventListener('abort', onAbort)
      targetAbort.abort()
    }
    const settle = (decision: PeerExecApprovalDecision): boolean => {
      const ask = state.ask
      if (ask === undefined || ask.settled) return false
      ask.settled = true
      cleanup()
      resolvePromise(decision)
      return true
    }
    const onAbort = (): void => {
      if (timeout.aborted) settle('unavailable')
      else settle('rejected')
    }
    const ask: PendingAsk = {
      askId,
      alias: caller.alias,
      kind: detail.kind,
      ...(detail.command === undefined ? {} : { command: detail.command }),
      ...(detail.path === undefined ? {} : { path: detail.path }),
      ...(detail.cwd === undefined ? {} : { cwd: detail.cwd }),
      ...(detail.requestId === undefined ? {} : { requestId: detail.requestId }),
      createdAt,
      caller,
      forward,
      promise,
      settle,
      settled: false,
    }
    state.ask = ask
    this.pendingAsks.set(askId, ask)
    combined.addEventListener('abort', onAbort, { once: true })
    if (combined.aborted) onAbort()
    const seam = this.approvalSeam()
    if (seam === undefined) {
      if (!forward) settle('unavailable')
    } else {
      void seam.request({
        kind: detail.kind,
        caller,
        ...(detail.command === undefined ? {} : { command: detail.command }),
        ...(detail.path === undefined ? {} : { path: detail.path }),
        ...(detail.cwd === undefined ? {} : { cwd: detail.cwd }),
        reason: detail.reason,
        askId,
        createdAt,
      }, AbortSignal.any([combined, targetAbort.signal])).then((decision) => {
        if (decision !== 'unavailable') settle(decision)
        else if (!forward) settle('unavailable')
      }, () => {
        if (!forward) settle('unavailable')
      })
    }
    return ask
  }

  private createOperation(input: {
    readonly key: string
    readonly alias: string
    readonly kind: 'exec' | 'write'
    readonly askId?: string
    readonly requestId?: string
    readonly fingerprint?: string
    readonly status: OperationStatus
  }): Operation {
    let resolveCompletion!: (value: PeerExecResultValue) => void
    const completion = new Promise<PeerExecResultValue>((resolve) => { resolveCompletion = resolve })
    const operation: Operation = {
      key: input.key,
      alias: input.alias,
      kind: input.kind,
      ...(input.askId === undefined ? {} : { askId: input.askId }),
      ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
      ...(input.fingerprint === undefined ? {} : { fingerprint: input.fingerprint }),
      createdAt: Date.now(),
      status: input.status,
      bytes: 0,
      updatedAt: Date.now(),
      completion,
      resolveCompletion,
    }
    this.operations.set(operation.key, operation)
    if (input.askId !== undefined) this.askIndex.set(input.askId, operation.key)
    if (input.requestId !== undefined) this.requestIndex.set(input.requestId, operation.key)
    return operation
  }

  private linkAsk(operation: Operation, askId: string): void {
    if (operation.askId !== undefined) return
    operation.askId = askId
    this.askIndex.set(askId, operation.key)
  }

  private operationByAskId(askId: string): Operation | undefined {
    const key = this.askIndex.get(askId)
    return key === undefined ? undefined : this.operations.get(key)
  }

  private operationByRequestId(requestId: string): Operation | undefined {
    const key = this.requestIndex.get(requestId)
    return key === undefined ? undefined : this.operations.get(key)
  }

  private finishOperation(operation: Operation, result: PeerExecResultValue): void {
    if (operation.status === 'done' || operation.status === 'failed') return
    operation.status = result.status === 'done' ? 'done' : 'failed'
    operation.result = result
    operation.updatedAt = Date.now()
    operation.bytes = resultBytes(result)
    this.totalResultBytes += operation.bytes
    operation.resolveCompletion(result)
    this.pruneResults(operation.key)
    this.scheduleResultSweep()
  }

  private failOperation(operation: Operation, error: unknown): void {
    this.finishOperation(operation, { status: 'failed', error: errorOf(error) })
  }

  private async awaitOperation<T extends PeerExecRunValue | PeerFsWriteValue>(operation: Operation, kind: 'exec' | 'write'): Promise<T> {
    const result = await operation.completion
    if (result.status === 'failed') {
      const details = result.error.reason === undefined ? {} : { reason: result.error.reason }
      throw new RemoteError(result.error.code as 'peer/forbidden', result.error.message, details as never)
    }
    if (result.status !== 'done' || result.kind !== kind) {
      throw new RemoteError('gateway/internal', 'stored operation result does not match the request', {})
    }
    return result.value as T
  }

  private deleteOperation(key: string): void {
    const operation = this.operations.get(key)
    if (operation === undefined) return
    if (operation.status === 'done' || operation.status === 'failed') {
      this.totalResultBytes = Math.max(0, this.totalResultBytes - operation.bytes)
    }
    this.operations.delete(key)
    if (operation.askId !== undefined && this.askIndex.get(operation.askId) === key) this.askIndex.delete(operation.askId)
    if (operation.requestId !== undefined && this.requestIndex.get(operation.requestId) === key) {
      this.requestIndex.delete(operation.requestId)
    }
  }

  private pruneResults(protectKey?: string): void {
    // A single exec result is bounded by the host output cap
    // (HARD_MAX_OUTPUT_BYTES = 16 MiB) plus the 1 KiB accounting overhead, so
    // protecting the just-finished result can exceed maxResultBytes by at most
    // that much. With the default 64 MiB budget it fits; the real maximum
    // retained memory is max(maxResultBytes, HARD_MAX_OUTPUT_BYTES + 1024).
    void HARD_MAX_OUTPUT_BYTES
    const now = Date.now()
    for (const [key, operation] of [...this.operations]) {
      if (operation.status !== 'done' && operation.status !== 'failed') continue
      if (now - operation.updatedAt > this.resultTtlMs) this.deleteOperation(key)
    }
    const evictable = [...this.operations.values()]
      .filter(operation => (operation.status === 'done' || operation.status === 'failed') && operation.key !== protectKey)
      .sort((left, right) => left.updatedAt - right.updatedAt)
    const storedCount = (): number => [...this.operations.values()]
      .filter(operation => operation.status === 'done' || operation.status === 'failed').length
    while (storedCount() > this.maxResults && evictable.length > 0) {
      const operation = evictable.shift()
      if (operation !== undefined) this.deleteOperation(operation.key)
    }
    while (this.totalResultBytes > this.maxResultBytes && evictable.length > 0) {
      const operation = evictable.shift()
      if (operation !== undefined) this.deleteOperation(operation.key)
    }
  }

  private scheduleResultSweep(): void {
    if (this.resultSweepTimer !== undefined) return
    const hasStored = [...this.operations.values()].some(operation => operation.status === 'done' || operation.status === 'failed')
    if (!hasStored) return
    this.resultSweepTimer = setTimeout(() => {
      this.resultSweepTimer = undefined
      this.pruneResults()
      this.scheduleResultSweep()
    }, this.resultSweepMs)
    this.resultSweepTimer.unref?.()
  }

  private onExecModeChanged(deviceId: string, mode: PeerExecMode): void {
    const alias = this.aliasByDevice.get(deviceId)
      ?? this.pairings.load().pairings.find(pairing => pairing.peer === deviceId || pairing.pairId === deviceId)?.alias
    if (alias === undefined) return
    if (mode === 'off') {
      const controller = this.modeAborts.get(alias)
      if (controller !== undefined) {
        this.modeAborts.delete(alias)
        controller.abort()
      }
      this.settleAsksForAlias(alias, 'rejected')
    }
  }

  private onPairRemoved(deviceId: string): void {
    const alias = this.aliasByDevice.get(deviceId)
    if (alias !== undefined) {
      const controller = this.modeAborts.get(alias)
      if (controller !== undefined) {
        this.modeAborts.delete(alias)
        controller.abort()
      }
      this.settleAsksForAlias(alias, 'rejected')
    }
    for (const ask of [...this.pendingAsks.values()]) {
      if (ask.caller.device === deviceId || ask.caller.peerId === deviceId) ask.settle('rejected')
    }
  }

  private settleAsksForAlias(alias: string, decision: PeerExecApprovalDecision): void {
    for (const ask of [...this.pendingAsks.values()]) {
      if (ask.alias === alias) ask.settle(decision)
    }
  }

  private auditDenied(
    caller: PeerExecCaller,
    policy: ResolvedExecPolicy,
    detail: { readonly kind: 'exec' | 'write'; readonly command?: string; readonly path?: string; readonly cwd?: string; readonly reason: string },
  ): void {
    const entry: ExecAuditEntry = {
      at: Date.now(), kind: detail.kind, caller: caller.device, alias: caller.alias,
      ...(detail.command === undefined ? {} : { command: detail.command }),
      ...(detail.path === undefined ? {} : { path: detail.path }),
      ...(detail.cwd === undefined ? {} : { cwd: detail.cwd }),
      outcome: 'denied', reason: detail.reason, policy: policy.mode,
    }
    this.audit.append(entry)
  }
}

/** Read an optional alias hint off a validated request record. */
function optionalAlias(record: Record<string, unknown>): string | undefined {
  return typeof record.alias === 'string' && record.alias !== '' ? record.alias : undefined
}

/** Stable hash of the full exec input; a reused requestId with different input is refused. */
function execFingerprint(record: Record<string, unknown>): string {
  const env = normalizeEnv(record.env)
  const sortedEnv = Object.keys(env).sort().map(key => [key, env[key]])
  const payload = {
    command: typeof record.command === 'string' ? record.command : '',
    cwd: typeof record.cwd === 'string' ? record.cwd : undefined,
    env: sortedEnv,
    stdin: typeof record.stdin === 'string' ? record.stdin : undefined,
    timeoutMs: typeof record.timeoutMs === 'number' && Number.isFinite(record.timeoutMs) ? Math.floor(record.timeoutMs) : undefined,
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

/** Stable hash of the full fsWrite input; a reused requestId with different input is refused. */
function fsWriteFingerprint(record: Record<string, unknown>): string {
  const payload = {
    path: typeof record.path === 'string' ? record.path : '',
    content: typeof record.content === 'string' ? record.content : undefined,
    base64: typeof record.base64 === 'string' ? record.base64 : undefined,
    mode: typeof record.mode === 'number' && Number.isFinite(record.mode) ? record.mode : undefined,
    createParents: record.createParents === true,
    expectedSha256: typeof record.expectedSha256 === 'string' && record.expectedSha256 !== ''
      ? record.expectedSha256.toLowerCase()
      : undefined,
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

/** Validate an optional caller-generated requestId. */
function optionalRequestId(record: Record<string, unknown>): string | undefined {
  const value = record.requestId
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_REQUEST_ID_LENGTH
    || !/^[A-Za-z0-9._:-]+$/u.test(value)) {
    throw new RemoteError('gateway/bad-request', 'requestId must be 1-128 characters of [A-Za-z0-9._:-]', {})
  }
  return value
}

/** Keep only string-valued environment overrides. */
function normalizeEnv(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string') out[key] = entry
  }
  return out
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Native remote-execution host surface (namespace `peer.exec`). */
    peerExecService: PeerExecService
    /**
     * Optional target-local human approval seam for `peer.exec` `ask` mode.
     * A deployment that does not mount one fails closed (unless the pair
     * forwards its asks to the calling agent).
     */
    peerExecApproval: PeerExecApprovalSeam
    /**
     * Optional page-facing approval seam (the USB stick's own page or the
     * host-wide approvals page). The default seam races it with attached Agent
     * cards.
     */
    peerExecApprovalPage: import('./types.ts').PeerExecApprovalPage
  }
}
