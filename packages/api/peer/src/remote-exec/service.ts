/**
 * The serving side of native remote execution (`peer.exec.*`).
 *
 * One `TypertRemoteService` exposes the peer device's terminal, filesystem,
 * and OS facts to an authenticated, paired caller. Every method resolves the
 * caller through the same pairing document the session API uses, applies the
 * pair's `exec` policy, enforces a workspace-root path allowlist, classifies
 * dangerous commands, and appends to a bounded audit log. The user-owned pair
 * default is `ask`: a human on the target confirms each command and write
 * through the approval seam (or the ask is forwarded to the calling agent when
 * the pair allows it). This is policy, not a sandbox; the remote switch and
 * the pairing token remain the trust boundary.
 *
 * @module @deepseek-ai/dsh-api-peer/remote-exec/service
 */

import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService, type RemoteStream } from '@deepseek-ai/dsh-typert-protocol'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { HARNESS_VERSION } from '../version.ts'
import type { PeerPairingsStore } from '../pairings.ts'
import { authenticateExecCaller } from './auth.ts'
import { ExecAuditLog, type ExecAuditEntry } from './audit.ts'
import { fsGlob, fsGrep, fsList, fsRead, fsStat, fsWrite } from './fs.ts'
import {
  classifyDangerousCommand, commandToolName, execPolicyDefaultsForPairing, isWithinAny, realpathOfNearest,
  realpathWithinRoots, resolveExecPolicy, toolAllowed, type ResolvedExecPolicy,
} from './policy.ts'
import { execShell, runCommand } from './run.ts'
import { readSysinfo } from './sysinfo.ts'
import type {
  PeerExecAnswerRequest, PeerExecAnswerValue, PeerExecApprovalDecision, PeerExecApprovalSeam,
  PeerExecCaller, PeerExecHandshakeRequest, PeerExecHandshakeValue, PeerExecRunRequest,
  PeerExecRunValue,
  PeerExecStreamItem, PeerFsGlobRequest, PeerFsGlobValue, PeerFsGrepRequest, PeerFsGrepValue,
  PeerFsListRequest, PeerFsListValue, PeerFsReadRequest, PeerFsReadValue, PeerFsStatRequest,
  PeerFsStatValue, PeerFsWriteRequest, PeerFsWriteValue, PeerSysinfoValue,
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
}

/** Default timeout for a unary approval ask that has no caller-provided signal. */
const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000

/** One forwarded ask awaiting a caller answer. */
interface PendingAsk {
  readonly alias: string
  readonly resolve: (outcome: 'allowed-once' | 'rejected') => void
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

/**
 * Native remote-execution host service (wire namespace `peer.exec`).
 * @typert service peerExecService
 */
export class PeerExecService extends TypertRemoteService {
  private readonly pairings: PeerPairingsStore
  private readonly home: string
  private readonly audit: ExecAuditLog
  private readonly pending = new Map<string, PendingAsk>()
  /**
   * In-flight human approval asks keyed by caller + action. Several identical
   * `peer.exec.run` retries inside one bounded approval window must share one
   * card, not stack duplicates.
   */
  private readonly approvals = new Map<string, Promise<PeerExecApprovalDecision>>()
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
    ctx.effect(() => () => {
      for (const ask of this.pending.values()) ask.resolve('rejected')
      this.pending.clear()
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
      capabilities: ['run', 'exec', 'fs.read', 'fs.write', 'fs.list', 'fs.stat', 'fs.glob', 'fs.grep', 'sysinfo'],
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
   * Uses the same policy, approval, and audit path as {@link run}; a forwarded
   * ask cannot be answered here, so `ask` mode requires a mounted approval seam
   * (otherwise use `run` and `answer`).
   * @param request - command, cwd, env, timeout, and stdin.
   * @returns the buffered stdout/stderr and settlement.
   */
  @Remote('exec')
  async exec(request: PeerExecRunRequest): Promise<PeerExecRunValue> {
    let stdout = ''
    let stderr = ''
    let exit: Extract<PeerExecStreamItem, { type: 'exit' }> | undefined
    let command = ''
    let cwd = ''
    let shell = execShell().file
    for await (const frame of this.runStream(request, new AbortController().signal)) {
      if (frame.type === 'stdout') stdout += frame.data
      else if (frame.type === 'stderr') stderr += frame.data
      else if (frame.type === 'started') { command = frame.command; cwd = frame.cwd; shell = frame.shell }
      else if (frame.type === 'ask') {
        throw execForbidden('approval-required', 'this pair forwards exec approval asks; use the streamed peer.exec.run plus peer.exec.answer', { askId: frame.askId })
      } else if (frame.type === 'exit') exit = frame
    }
    const settled = exit ?? {
      code: null, signal: null, durationMs: 0,
      stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(stderr),
      truncated: false, cancelled: false, timedOut: false,
    }
    return {
      command, cwd, shell, stdout, stderr,
      code: settled.code, signal: settled.signal, durationMs: settled.durationMs,
      stdoutBytes: settled.stdoutBytes, stderrBytes: settled.stderrBytes,
      truncated: settled.truncated, cancelled: settled.cancelled, timedOut: settled.timedOut,
    }
  }

  private async *runStream(request: PeerExecRunRequest, signal: AbortSignal): AsyncGenerator<PeerExecStreamItem> {
    const record = requireRequest(request, 'run')
    const { caller, policy } = this.authorize(optionalAlias(record))
    this.assertRemoteAllowed(caller.alias)
    if (policy.mode === 'off') throw execForbidden('exec-off', 'native execution is off for this pair')
    const pairingSignal = this.pairings.ephemeralExecSignal(caller.alias)
    const effectiveSignal = pairingSignal === undefined ? signal : AbortSignal.any([signal, pairingSignal])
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
      const decision = await this.askTarget(caller, policy, { kind: 'exec', command, cwd, reason: `peer.exec.run: ${command}` }, effectiveSignal)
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
        if (!policy.forwardAsk) {
          this.auditDenied(caller, policy, { kind: 'exec', command, cwd, reason: 'approval unavailable' })
          throw execForbidden('approval-unavailable', 'no approval answerer is available on the target device')
        }
        const askId = randomUUID()
        yield { type: 'ask', askId, kind: 'exec', command, cwd, reason: `peer.exec.run: ${command}` }
        const answered = await this.awaitAnswer(askId, caller.alias, effectiveSignal)
          .finally(() => { this.pending.delete(askId) })
        if (answered !== 'allowed-once') {
          this.auditDenied(caller, policy, { kind: 'exec', command, cwd, reason: 'forwarded ask not allowed' })
          throw execForbidden('exec-denied', 'the calling agent rejected the command')
        }
      }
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
    })
  }

  /**
   * Answer a forwarded ask emitted from a `run` stream.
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
    const pending = this.pending.get(askId)
    if (pending === undefined) throw new RemoteError('peer/not-found', 'exec ask is unknown or already settled', { askId })
    if (pending.alias !== caller.alias) throw execForbidden('ask-not-yours', 'this ask belongs to another caller')
    this.pending.delete(askId)
    pending.resolve(record.outcome === 'allowed-once' ? 'allowed-once' : 'rejected')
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
    // This call's own signal: a later lookup by alias finds nothing after removal, or a newer link.
    const pairingSignal = this.pairings.ephemeralExecSignal(caller.alias)
    this.assertRemoteAllowed(caller.alias)
    if (policy.mode === 'off') throw execForbidden('exec-off', 'native execution is off for this pair')
    const denyPaths = await this.realDenyPaths(policy)
    const path = await this.resolvePath(record.path, policy, denyPaths)
    if (policy.mode === 'ask') {
      const askSignal = pairingSignal === undefined
        ? AbortSignal.timeout(APPROVAL_TIMEOUT_MS)
        : AbortSignal.any([AbortSignal.timeout(APPROVAL_TIMEOUT_MS), pairingSignal])
      const decision = await this.askTarget(caller, policy, {
        kind: 'write', path, reason: `peer.exec.fsWrite: ${path}`,
      }, askSignal)
      const current = this.authorize(optionalAlias(record)).policy
      if (current.mode === 'off') {
        this.auditDenied(caller, current, { kind: 'write', path, reason: 'execution turned off while waiting' })
        throw execForbidden('exec-off', 'native execution is off for this pair')
      }
      if (decision === 'too-large') {
        this.auditDenied(caller, policy, { kind: 'write', path, reason: 'approval request too large' })
        throw execForbidden('approval-too-large', 'the path is too long to show for approval')
      }
      if (decision !== 'allowed-once') {
        this.auditDenied(caller, policy, { kind: 'write', path, reason: decision === 'rejected' ? 'approval rejected' : 'approval unavailable' })
        throw decision === 'rejected'
          ? execForbidden('exec-denied', 'the target device rejected the write')
          : execForbidden('approval-unavailable', 'no approval answerer is available on the target device')
      }
    }
    if (pairingSignal?.aborted === true) throw execForbidden('exec-off', 'remote access ended before the write')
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
    })
    this.audit.append({
      at: Date.now(), kind: 'write', caller: caller.device, alias: caller.alias,
      path, outcome: 'ok', durationMs: 0, stdoutBytes: result.bytesWritten, stderrBytes: 0, policy: policy.mode,
    })
    return result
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

  private async askTarget(
    caller: PeerExecCaller,
    policy: ResolvedExecPolicy,
    detail: { readonly kind: 'exec' | 'write'; readonly command?: string; readonly path?: string; readonly cwd?: string; readonly reason: string },
    signal: AbortSignal,
  ): Promise<PeerExecApprovalDecision> {
    void policy
    const seam = this.approvalSeam()
    if (seam === undefined) return 'unavailable'
    const key = `${caller.alias}\u0000${detail.kind}\u0000${detail.command ?? detail.path ?? ''}`
    const existing = this.approvals.get(key)
    if (existing !== undefined) return await existing
    // A pending exec ask must expire; bound it by the existing approval wait so
    // an abandoned or retried call cannot leak a card forever.
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(APPROVAL_TIMEOUT_MS)])
    const promise = seam.request({
      kind: detail.kind,
      caller,
      ...(detail.command === undefined ? {} : { command: detail.command }),
      ...(detail.path === undefined ? {} : { path: detail.path }),
      ...(detail.cwd === undefined ? {} : { cwd: detail.cwd }),
      reason: detail.reason,
    }, bounded).catch((): PeerExecApprovalDecision => 'unavailable')
    this.approvals.set(key, promise)
    try {
      return await promise
    } finally {
      if (this.approvals.get(key) === promise) this.approvals.delete(key)
    }
  }

  private awaitAnswer(askId: string, alias: string, signal: AbortSignal): Promise<'allowed-once' | 'rejected'> {
    return new Promise<'allowed-once' | 'rejected'>((resolve) => {
      const settle = (outcome: 'allowed-once' | 'rejected'): void => {
        this.pending.delete(askId)
        signal.removeEventListener('abort', onAbort)
        resolve(outcome)
      }
      const onAbort = (): void => { settle('rejected') }
      this.pending.set(askId, { alias, resolve: settle })
      if (signal.aborted) { settle('rejected'); return }
      signal.addEventListener('abort', onAbort, { once: true })
    })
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
     * Optional page-facing approval seam (the USB stick's own page). The
     * default seam races it with attached Agent cards; absent on normal hosts.
     */
    peerExecApprovalPage: import('./types.ts').PeerExecApprovalPage
  }
}
