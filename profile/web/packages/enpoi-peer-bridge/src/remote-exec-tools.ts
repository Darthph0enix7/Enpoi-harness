/**
 * Caller-side tools for native remote execution (`peer.exec.*`).
 *
 * Registered into the calling agent's tool set by `enpoi-peer-bridge`: they
 * let a local agent use a paired device's terminal, filesystem, and OS facts
 * as if local, with the same alias/pairing document and seal/failover carrier
 * the session tools use. The host enforces the per-pair policy, workspace
 * roots, deny list, approvals, and audit; these tools only shape the request
 * and render a compact, model-friendly result.
 *
 * @module dsh-enpoi-peer-bridge/remote-exec-tools
 */

import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { JsonSchemaNode, ToolDefinition } from '@deepseek-ai/dsh-tools'
import { MAX_APPROVAL_TEXT_CHARS, sanitizeApprovalText } from '@deepseek-ai/dsh-api-peer'
import { LocalAskCards } from './ask-cards.js'
import type { DialablePairing } from './pairings.js'
import { PeerBridgeError, PeerClient } from './peer-client.js'
import {
  buildPeerClient,
  isStickPairing,
  isTransportFailure,
  registerStickTargetResolver,
  resolveCallerTarget,
  resultUnknownError,
} from './call-target.js'

/** Live-editable config the bridge already resolves before calling this module. */
export interface RemoteExecToolConfig {
  readonly pairingsPath: string
  readonly device?: string
  readonly maxReconnects?: number
}

/** Test seams shared with the session tools. */
export interface RemoteExecToolDeps {
  readonly fetch?: typeof fetch
  readonly webSocket?: (url: string) => unknown
  /** Shared local-card registry so peer_answer can withdraw an exec card. */
  readonly askCards?: LocalAskCards
  /** Bridge lifetime signal; aborts local cards and watchers on unload. */
  readonly bridgeSignal?: AbortSignal
}

/** Failure value the tools return instead of throwing into the model turn. */
interface ToolFailure {
  readonly ok: false
  readonly error: { readonly code: string; readonly message: string; readonly endpoint?: string }
}

/** Shape returned by every tool: a success payload or a structured failure. */
type ToolResult<T> = (T & { ok: true }) | ToolFailure

const ERROR_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    code: { type: 'string' },
    message: { type: 'string' },
    endpoint: { type: 'string' },
  },
  required: ['code', 'message'],
}

/** Structural JSON-schema node used to project a device result onto declared fields. */
interface SchemaNode {
  readonly type?: string
  readonly properties?: Readonly<Record<string, SchemaNode>>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean | SchemaNode
  readonly items?: SchemaNode
  readonly oneOf?: readonly SchemaNode[]
}

/**
 * Whether a value structurally matches a schema node (type, const, enum,
 * required keys, declared properties, array items, and oneOf branches).
 * @param schema - the schema node to test.
 * @param value - the candidate value.
 * @returns true when the value matches.
 */
function matchesSchema(schema: unknown, value: unknown): boolean {
  if (typeof schema !== 'object' || schema === null) return true
  const node = schema as SchemaNode & { readonly enum?: readonly unknown[]; readonly const?: unknown }
  if (Array.isArray(node.oneOf)) return node.oneOf.some(branch => matchesSchema(branch, value))
  if (node.const !== undefined && value !== node.const) return false
  if (Array.isArray(node.enum) && !node.enum.includes(value)) return false
  if (node.type !== undefined) {
    if (node.type === 'null') { if (value !== null) return false }
    else if (node.type === 'string') { if (typeof value !== 'string') return false }
    else if (node.type === 'number') { if (typeof value !== 'number' || !Number.isFinite(value)) return false }
    else if (node.type === 'integer') { if (typeof value !== 'number' || !Number.isInteger(value)) return false }
    else if (node.type === 'boolean') { if (typeof value !== 'boolean') return false }
    else if (node.type === 'array') { if (!Array.isArray(value)) return false }
    else if (node.type === 'object') { if (typeof value !== 'object' || value === null || Array.isArray(value)) return false }
  }
  if (node.type === 'object' && typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    for (const key of node.required ?? []) {
      if (!Object.hasOwn(record, key)) return false
    }
    for (const [key, propSchema] of Object.entries(node.properties ?? {})) {
      if (Object.hasOwn(record, key) && !matchesSchema(propSchema, record[key])) return false
    }
  }
  if (node.type === 'array' && Array.isArray(value) && node.items !== undefined) {
    if (!value.every(item => matchesSchema(node.items, item))) return false
  }
  return true
}

/**
 * Project a value onto the fields a tool's shipped output schema declares.
 * A newer device may send extra fields; a closed schema (`additionalProperties:
 * false`) would reject the whole result, so undeclared keys are dropped here
 * before the tool runtime validates the output. Declared nested objects and
 * arrays are projected recursively; open objects keep their extra keys.
 * @param schema - the tool's output schema node.
 * @param value - the raw result value.
 * @returns a value containing only declared fields.
 */
export function conformToSchema(schema: unknown, value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (typeof schema !== 'object' || schema === null) return value
  const node = schema as SchemaNode
  if (Array.isArray(node.oneOf)) {
    const branch = node.oneOf.find(candidate => matchesSchema(candidate, value))
    return branch === undefined ? value : conformToSchema(branch, value)
  }
  if (node.type === 'object' && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    const props = node.properties ?? {}
    for (const [key, propSchema] of Object.entries(props)) {
      if (Object.hasOwn(record, key) && record[key] !== undefined) {
        out[key] = conformToSchema(propSchema, record[key])
      }
    }
    if (node.additionalProperties === false) {
      // Closed schema: undeclared keys are dropped.
    } else if (typeof node.additionalProperties === 'object' && node.additionalProperties !== null) {
      for (const [key, val] of Object.entries(record)) {
        if (!Object.hasOwn(props, key) && val !== undefined) out[key] = conformToSchema(node.additionalProperties, val)
      }
    } else {
      // JSON Schema objects are open unless additionalProperties is false.
      for (const [key, val] of Object.entries(record)) {
        if (!Object.hasOwn(props, key) && val !== undefined) out[key] = val
      }
    }
    return out
  }
  if (node.type === 'array' && Array.isArray(value) && node.items !== undefined) {
    return value.map(item => conformToSchema(node.items, item))
  }
  return value
}

/** Register one tool whose result is projected onto its declared output schema. */
function registerTool(ctx: Context, definition: ToolDefinition): void {
  const schema = definition.output.schema
  const execute = definition.execute
  ctx.tools.register({
    ...definition,
    async execute(args, exec) {
      return conformToSchema(schema, await execute(args, exec))
    },
  })
}

/** Build a client for one alias using the caller pairing document or a stick target. */
function makeClient(config: RemoteExecToolConfig, alias: string, deps: RemoteExecToolDeps): { client: PeerClient; pairing: DialablePairing } {
  const { pairing } = resolveCallerTarget(config.pairingsPath, alias)
  const client = buildPeerClient(pairing, {
    pairingsPath: config.pairingsPath,
    device: config.device ?? pairing.peer,
    ...(config.maxReconnects === undefined ? {} : { maxReconnects: config.maxReconnects }),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    ...(deps.webSocket === undefined ? {} : { webSocket: deps.webSocket as never }),
  })
  return { client, pairing }
}

function narrow(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null && !Array.isArray(args) ? args as Record<string, unknown> : {}
}

function requireAlias(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error('device must be a non-empty pairing alias')
  return value
}

function badRequest(message: string): ToolFailure {
  return { ok: false, error: { code: 'gateway/bad-request', message } }
}

function failureFrom(error: unknown, endpoint: string): ToolFailure {
  if (error instanceof PeerBridgeError) {
    return { ok: false, error: { code: error.code, message: error.message, endpoint: error.endpoint } }
  }
  return { ok: false, error: { code: 'peer/target-unreachable', message: error instanceof Error ? error.message : String(error), endpoint } }
}

function textField(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function boolField(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}


/** Initial poll interval while a unary call waits for an ask. */
const EXEC_POLL_START_MS = 250
/** Maximum poll interval while a unary call waits for an ask. */
const EXEC_POLL_MAX_MS = 5_000
/** Initial poll interval for an open local card. */
const EXEC_CARD_POLL_START_MS = 500
/** Maximum poll interval for an open local card. */
const EXEC_CARD_POLL_MAX_MS = 5_000
/** How long a local exec approval card stays answerable. */
const EXEC_CARD_TTL_MS = 10 * 60 * 1000

/** One pending exec/write ask as `peer.exec.pending` reports it. */
interface PendingExecAsk {
  readonly askId: string
  readonly kind: 'exec' | 'write'
  readonly command?: string
  readonly path?: string
  readonly cwd?: string
  readonly requestId?: string
  readonly createdAt: number
}

/** Bounded result of one unary exec/write call as `peer.exec.result` reports it. */
type ExecResultValue =
  | { readonly status: 'pending' }
  | { readonly status: 'running' }
  | { readonly status: 'done'; readonly kind: 'exec'; readonly value: Record<string, unknown> }
  | { readonly status: 'done'; readonly kind: 'write'; readonly value: Record<string, unknown> }
  | {
    readonly status: 'failed'
    readonly error: { readonly code: string; readonly message: string; readonly reason?: string }
  }

type PendingListResult =
  | { readonly status: 'ok'; readonly asks: readonly PendingExecAsk[] }
  | { readonly status: 'unsupported' }
  | { readonly status: 'error'; readonly error: unknown }

/** List the caller's pending exec asks, classifying unsupported vs transient errors. */
async function listPendingExec(client: PeerClient): Promise<PendingListResult> {
  try {
    const value = await client.callNamespace<{ asks?: readonly PendingExecAsk[] }>('peer.exec', 'pending', {})
    return { status: 'ok', asks: Array.isArray(value.asks) ? value.asks : [] }
  } catch (error) {
    if (error instanceof PeerBridgeError && (
      error.code === 'gateway/lookup-not-found'
      || error.code === 'gateway/not-found'
      || error.code === 'gateway/bad-request'
      || error.code === 'peer/unsupported'
    )) return { status: 'unsupported' }
    return { status: 'error', error }
  }
}

/** Sleep without keeping the process alive; resolves early on abort. */
function sleepUnref(ms: number, ...signals: readonly (AbortSignal | undefined)[]): Promise<void> {
  return new Promise((resolve) => {
    if (signals.some(signal => signal?.aborted === true)) { resolve(); return }
    const timer = setTimeout(() => { cleanup(); resolve() }, ms)
    timer.unref?.()
    const onAbort = (): void => { clearTimeout(timer); cleanup(); resolve() }
    const cleanup = (): void => {
      for (const signal of signals) signal?.removeEventListener('abort', onAbort)
    }
    for (const signal of signals) signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** How the caller should poll for an ask: ask mode, allow mode (late checks), or unknown. */
type PollPlan = 'ask' | 'allow' | 'unknown'

/** Whether an optional signal is aborted (kept as a call so TS does not narrow across awaits). */
function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** Wait for a unary call to settle, a matching ask to appear, or the local wait to stop. */
async function waitForCallOrAsk<T>(
  client: PeerClient,
  call: Promise<T>,
  matches: (ask: PendingExecAsk) => boolean,
  signal: AbortSignal | undefined,
  plan: PollPlan,
): Promise<
  | { readonly kind: 'result'; readonly value: T }
  | { readonly kind: 'error'; readonly error: unknown }
  | { readonly kind: 'ask'; readonly ask: PendingExecAsk }
  | { readonly kind: 'aborted' }
> {
  let settled = false
  const outcome = call.then(
    value => ({ kind: 'result' as const, value }),
    error => ({ kind: 'error' as const, error }),
  ).finally(() => { settled = true })
  let onAbort: (() => void) | undefined
  const aborted = new Promise<{ readonly kind: 'aborted' }>((resolve) => {
    if (signal?.aborted === true) { resolve({ kind: 'aborted' }); return }
    onAbort = () => { resolve({ kind: 'aborted' }) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  try {
    if (plan === 'allow') {
      // Allow mode normally has no ask. A few late checks with long backoff
      // catch an owner switching allow -> ask between the handshake and the
      // call without returning to constant polling.
      const lateDelays = [1_000, 4_000, 15_000, 40_000, 120_000, 120_000]
      for (const delay of lateDelays) {
        const tick = sleepUnref(delay, signal).then(() => 'tick' as const)
        const raced = await Promise.race([outcome, aborted, tick])
        if (raced !== 'tick') return raced
        if (settled) return await outcome
        if (signalAborted(signal)) return { kind: 'aborted' }
        const pending = await listPendingExec(client)
        if (pending.status === 'unsupported') return await Promise.race([outcome, aborted])
        if (pending.status === 'ok') {
          const match = pending.asks.find(matches)
          if (match !== undefined) return { kind: 'ask', ask: match }
        }
      }
      return await Promise.race([outcome, aborted])
    }
    let interval = EXEC_POLL_START_MS
    for (;;) {
      if (settled) return await outcome
      if (signal?.aborted === true) return { kind: 'aborted' }
      const wait = new Promise<'poll'>((resolve) => {
        const timer = setTimeout(() => { resolve('poll') }, interval)
        timer.unref?.()
      })
      const raced = await Promise.race([outcome, aborted, wait])
      if (raced !== 'poll') return raced
      if (settled) return await outcome
      if (signalAborted(signal)) return { kind: 'aborted' }
      const pending = await listPendingExec(client)
      if (pending.status === 'unsupported') {
        const final = await Promise.race([outcome, aborted])
        return final
      }
      if (pending.status === 'ok') {
        const match = pending.asks.find(matches)
        if (match !== undefined) return { kind: 'ask', ask: match }
      }
      interval = Math.min(interval * 2, EXEC_POLL_MAX_MS)
    }
  } finally {
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
  }
}

/** Sanitize one displayed field, omitting it when it exceeds the shared ceiling. */
function displayField(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  if (value.length > MAX_APPROVAL_TEXT_CHARS) return undefined
  return sanitizeApprovalText(value)
}

/** Raise the normal local approval card for an exec ask and relay its answer. */
function raiseExecCard(
  ctx: Context,
  client: PeerClient,
  ask: PendingExecAsk,
  alias: string,
  agent: Agent | undefined,
  askCards: LocalAskCards,
  bridgeSignal: AbortSignal | undefined,
): void {
  const controller = new AbortController()
  if (!askCards.register(ask.askId, controller)) return
  let removeBridgeListener: (() => void) | undefined
  const cleanup = (): void => {
    removeBridgeListener?.()
    removeBridgeListener = undefined
    controller.abort()
    askCards.release(ask.askId)
  }
  if (bridgeSignal !== undefined) {
    if (bridgeSignal.aborted) { cleanup(); return }
    const onBridgeAbort = (): void => { controller.abort(new Error('bridge unloaded')) }
    bridgeSignal.addEventListener('abort', onBridgeAbort, { once: true })
    removeBridgeListener = () => { bridgeSignal.removeEventListener('abort', onBridgeAbort) }
  }
  const cardSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(EXEC_CARD_TTL_MS)])
  const rawReason = ask.kind === 'write'
    ? `Remote device ${alias} wants to write ${ask.path ?? 'a file'}`
    : `Remote device ${alias} wants to run: ${ask.command ?? ''}`
  const reason = sanitizeApprovalText(rawReason)
  if (reason.length > MAX_APPROVAL_TEXT_CHARS) {
    cleanup()
    return
  }
  const approvals = (ctx as unknown as { get?: (key: string) => unknown }).get?.('peerApprovalsService') as {
    registerLocalAsk?: (request: {
      readonly kind: 'exec' | 'write'
      readonly caller: { readonly alias: string; readonly device: string; readonly name: string }
      readonly command?: string
      readonly path?: string
      readonly cwd?: string
      readonly reason: string
      readonly askId?: string
      readonly createdAt?: number
    }, signal: AbortSignal) => Promise<string>
  } | undefined
  const relay = async (outcome: string): Promise<void> => {
    if (controller.signal.aborted) return
    const mapped = outcome === 'allowed-once' || outcome === 'allowed-always' || outcome === 'allowed-always-broad'
      ? 'allowed-once'
      : outcome === 'rejected' ? 'rejected' : undefined
    if (mapped === undefined) return
    try {
      await client.callNamespace('peer.exec', 'answer', { askId: ask.askId, outcome: mapped })
    } catch {
      // Another surface answered first; the host refuses the late answer.
    }
  }
  if (approvals?.registerLocalAsk !== undefined) {
    // The caller host's peerApprovals page serves Web and TUI without needing
    // an open Agent turn, and stays answerable after the tool returned.
    void approvals.registerLocalAsk({
      kind: ask.kind,
      caller: { alias, device: alias, name: alias },
      ...(ask.command === undefined ? {} : { command: ask.command }),
      ...(ask.path === undefined ? {} : { path: ask.path }),
      ...(ask.cwd === undefined ? {} : { cwd: ask.cwd }),
      reason,
      askId: ask.askId,
      createdAt: ask.createdAt,
    }, cardSignal).then(relay).catch(() => {}).finally(cleanup)
  } else {
    const approval = (ctx as unknown as { get?: (key: string) => unknown }).get?.('approval') as {
      request?: (request: { agent: Agent; toolName: string; reason: string; signal: AbortSignal }) => Promise<string>
    } | undefined
    if (approval?.request === undefined || agent === undefined) {
      cleanup()
      return
    }
    void approval.request({
      agent,
      toolName: ask.kind === 'write' ? 'peer.exec.fsWrite' : 'peer.exec',
      reason,
      signal: cardSignal,
    }).then(relay).catch(() => {}).finally(cleanup)
  }
  void watchExecAskSettled(client, ask.askId, controller, bridgeSignal)
}

/** Withdraw a local card when the remote ask settles on another surface. */
async function watchExecAskSettled(
  client: PeerClient,
  askId: string,
  controller: AbortController,
  bridgeSignal: AbortSignal | undefined,
): Promise<void> {
  const deadline = Date.now() + EXEC_CARD_TTL_MS
  let interval = EXEC_CARD_POLL_START_MS
  while (!controller.signal.aborted && bridgeSignal?.aborted !== true && Date.now() < deadline) {
    await sleepUnref(interval, controller.signal, bridgeSignal)
    if (controller.signal.aborted || signalAborted(bridgeSignal)) return
    const pending = await listPendingExec(client)
    if (pending.status === 'unsupported') return
    if (pending.status === 'ok' && !pending.asks.some(ask => ask.askId === askId)) {
      controller.abort(new Error('exec ask settled elsewhere'))
      return
    }
    interval = Math.min(interval * 2, EXEC_CARD_POLL_MAX_MS)
  }
  if (!controller.signal.aborted) controller.abort(new Error('exec ask watch expired'))
}

/** The early result a tool returns while the remote operation stays pending. */
function waitingApprovalResult(
  alias: string,
  kind: 'exec' | 'write',
  detail: { readonly askId?: string; readonly requestId?: string; readonly command?: string; readonly path?: string },
  toolName?: string,
): Record<string, unknown> {
  const tool = toolName ?? (kind === 'write' ? 'peer_fs_write' : 'peer_exec')
  const resumeId = detail.askId ?? detail.requestId
  const command = displayField(detail.command)
  const path = displayField(detail.path)
  return {
    ok: true,
    status: 'waiting_approval',
    device: alias,
    ...(detail.askId === undefined ? {} : { askId: detail.askId }),
    ...(detail.requestId === undefined ? {} : { requestId: detail.requestId }),
    kind,
    ...(command === undefined ? {} : { command }),
    ...(path === undefined ? {} : { path }),
    nextSteps: [
      'the user decides: on the target device, in Web/TUI here, or by telling you; the first answer wins',
      `only after your user said yes, call peer_answer with alias ${JSON.stringify(alias)}, askId ${JSON.stringify(detail.askId ?? resumeId ?? '')}, outcome allowed-once and userConfirmed: true (rejected needs no confirmation)`,
      `call ${tool} with device ${JSON.stringify(alias)} and resume: ${JSON.stringify(resumeId ?? '')} to fetch the final result once answered`,
    ],
    note: 'the remote operation is still pending; the local approval card stays answerable',
  }
}

/** A clear failure for an older host that cannot poll or resume exec asks. */
function oldHostApprovalFailure(error: unknown): ToolFailure | undefined {
  if (!(error instanceof PeerBridgeError)) return undefined
  const reason = typeof error.details.reason === 'string' ? error.details.reason : undefined
  if (error.code === 'peer/forbidden' && (reason === 'approval-required' || reason === 'approval-unavailable' || reason === 'ask-forward-disabled')) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: `${error.message} — this host does not support remote approval polling; answer on the target device or update the host`,
        endpoint: error.endpoint,
      },
    }
  }
  return undefined
}

/** Convert a stored failed result into the tool failure shape. */
function failureFromResult(error: { readonly code: string; readonly message: string; readonly reason?: string }, endpoint: string): Record<string, unknown> {
  return { ok: false, error: { code: error.code, message: error.message, endpoint } }
}

/** Look up a result by askId first, then by requestId. */
async function lookupExecResult(
  client: PeerClient,
  resume: string,
): Promise<{ readonly result: ExecResultValue; readonly by: 'askId' | 'requestId' } | { readonly error: unknown }> {
  try {
    return { result: await client.callNamespace<ExecResultValue>('peer.exec', 'result', { askId: resume }), by: 'askId' }
  } catch (error) {
    if (!(error instanceof PeerBridgeError) || (error.code !== 'peer/not-found' && error.code !== 'gateway/lookup-not-found')) {
      return { error }
    }
  }
  try {
    return { result: await client.callNamespace<ExecResultValue>('peer.exec', 'result', { requestId: resume }), by: 'requestId' }
  } catch (error) {
    return { error }
  }
}

/** Map a completed exec/write value into the tool result shape. */
function mapDoneResult(
  alias: string,
  kind: 'exec' | 'write',
  idFields: { readonly askId?: string; readonly requestId?: string },
  value: Record<string, unknown>,
): Record<string, unknown> {
  if (kind === 'exec') {
    return {
      ok: true, device: alias, ...idFields,
      exitCode: value.code, stdout: value.stdout, stderr: value.stderr,
      truncated: value.truncated, durationMs: value.durationMs,
      timedOut: value.timedOut, cancelled: value.cancelled,
    }
  }
  return {
    ok: true, device: alias, ...idFields, path: value.path,
    bytesWritten: value.bytesWritten, mode: value.mode, created: value.created,
  }
}

/** Map any stored result state into the tool result shape. */
function mapExecResult(
  alias: string,
  kind: 'exec' | 'write',
  idFields: { readonly askId?: string; readonly requestId?: string },
  result: ExecResultValue,
  detail: { readonly command?: string; readonly path?: string },
  toolName?: string,
): Record<string, unknown> {
  if (result.status === 'pending') return waitingApprovalResult(alias, kind, { ...idFields, ...detail }, toolName)
  if (result.status === 'running') {
    return {
      ok: true,
      status: 'running',
      device: alias,
      ...idFields,
      note: 'approved, still running; call resume again to fetch the final result',
    }
  }
  if (result.status === 'failed') return failureFromResult(result.error, alias)
  if (result.kind !== kind) {
    return {
      ok: false,
      error: {
        code: 'gateway/bad-request',
        message: `ask ${idFields.askId ?? idFields.requestId ?? ''} is a ${result.kind} ask, not a ${kind} ask`,
      },
    }
  }
  return mapDoneResult(alias, kind, idFields, result.value)
}

/** Fetch the bounded result of an answered ask for a resume call. */
async function resumeExecResult(
  client: PeerClient,
  alias: string,
  resume: string,
  kind: 'exec' | 'write',
  detail: { readonly command?: string; readonly path?: string },
  toolName?: string,
): Promise<Record<string, unknown>> {
  const found = await lookupExecResult(client, resume)
  if ('error' in found) {
    const error = found.error
    if (error instanceof PeerBridgeError && (error.code === 'peer/not-found' || error.code === 'gateway/lookup-not-found')) {
      const reason = typeof error.details.reason === 'string' ? error.details.reason : undefined
      return {
        ok: false,
        error: {
          code: 'peer/not-found',
          message: reason === 'result-expired'
            ? `the result for ${resume} expired or is unknown; the operation may have finished — check the target or re-run with a new requestId`
            : `no retained result for ${resume} — it may have expired or never existed`,
          endpoint: error.endpoint,
        },
      }
    }
    if (error instanceof PeerBridgeError && (error.code === 'gateway/not-found' || error.code === 'gateway/bad-request')) {
      return { ok: false, error: { code: 'peer/unsupported', message: 'this host does not support resuming exec asks; answer on the target device or update the host', endpoint: error.endpoint } }
    }
    return failureFrom(error, alias) as unknown as Record<string, unknown>
  }
  const idFields = found.by === 'askId' ? { askId: resume } : { requestId: resume }
  return mapExecResult(alias, kind, idFields, found.result, detail, toolName)
}

type RecoveryOutcome =
  | { readonly kind: 'result'; readonly value: Record<string, unknown> }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'unknown'; readonly reason: 'expired' | 'not-found' | 'unreachable' }

/** After a lost connection, look the result up by requestId with short bounded backoff. */
async function recoverExecByRequestId(
  client: PeerClient,
  alias: string,
  requestId: string,
  kind: 'exec' | 'write',
  detail: { readonly command?: string; readonly path?: string },
  toolName?: string,
): Promise<RecoveryOutcome> {
  const delays = [100, 300, 700]
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    const found = await lookupExecResult(client, requestId)
    if (!('error' in found)) {
      const idFields = found.by === 'askId' ? { askId: requestId } : { requestId }
      return { kind: 'result', value: mapExecResult(alias, kind, idFields, found.result, detail, toolName) }
    }
    const error = found.error
    if (error instanceof PeerBridgeError) {
      if (error.code === 'gateway/lookup-not-found' || error.code === 'gateway/not-found'
        || error.code === 'gateway/bad-request' || error.code === 'peer/unsupported') {
        return { kind: 'unsupported' }
      }
      if (error.code === 'peer/not-found') {
        const reason = typeof error.details.reason === 'string' ? error.details.reason : undefined
        return { kind: 'unknown', reason: reason === 'result-expired' ? 'expired' : 'not-found' }
      }
    }
    if (attempt < delays.length) await sleepUnref(delays[attempt]!)
  }
  return { kind: 'unknown', reason: 'unreachable' }
}

/** Turn a failed recovery into a truthful unknown result with requestId and resume hint. */
function recoveryFailure(
  alias: string,
  kind: 'exec' | 'write',
  requestId: string,
  outcome: Exclude<RecoveryOutcome, { readonly kind: 'result' }>,
  error: unknown,
  endpoint: string,
  stick: boolean,
  toolName?: string,
): Record<string, unknown> {
  const tool = toolName ?? (kind === 'write' ? 'peer_fs_write' : 'peer_exec')
  const what = kind === 'write' ? 'write' : 'command'
  if (outcome.kind === 'unsupported') {
    const message = `this host does not support result-by-requestId; the ${what} may still be running — check the target or update the host`
    return { ok: false, status: 'unknown', device: alias, requestId, note: message, error: { code: 'peer/unsupported', message, endpoint } }
  }
  if (outcome.kind === 'unknown' && outcome.reason === 'expired') {
    const message = `the result for ${requestId} expired or is unknown; the ${what} may have finished — check the target or re-run with a new requestId`
    return { ok: false, status: 'unknown', device: alias, requestId, note: message, error: { code: 'peer/not-found', message, endpoint } }
  }
  if (outcome.kind === 'unknown' && outcome.reason === 'not-found') {
    const message = `the result for ${requestId} is unknown (not found on the target); the ${what} may still be running — call ${tool} with resume: ${requestId} to check again`
    return { ok: false, status: 'unknown', device: alias, requestId, note: message, error: { code: 'peer/result-unknown', message, endpoint } }
  }
  const original = error instanceof PeerBridgeError ? error : undefined
  const code = stick || original?.code === 'peer/result-unknown' ? 'peer/result-unknown' : (original?.code ?? 'peer/result-unknown')
  const message = code === 'peer/result-unknown'
    ? `The connection was lost; the ${what} result is unknown and was not retried. Call ${tool} with resume: ${requestId} to check.`
    : `${original?.message ?? (error instanceof Error ? error.message : String(error))} — the ${what} may still be running; call ${tool} with resume: ${requestId} to check.`
  return { ok: false, status: 'unknown', device: alias, requestId, note: message, error: { code, message, endpoint } }
}

/** One `peer.exec.handshake` read: mode, ask forwarding, and capabilities. */
interface ExecHandshakeInfo {
  readonly mode?: string
  readonly forwardAsk?: boolean
  readonly capabilities: readonly string[]
}

/** Read the exec handshake, returning undefined when the host does not answer it. */
async function readExecHandshake(client: PeerClient): Promise<ExecHandshakeInfo | undefined> {
  try {
    const handshake = await client.callNamespace<{ mode?: string; forwardAsk?: boolean; capabilities?: unknown }>('peer.exec', 'handshake', {})
    return {
      ...(handshake.mode === undefined ? {} : { mode: handshake.mode }),
      ...(handshake.forwardAsk === undefined ? {} : { forwardAsk: handshake.forwardAsk }),
      capabilities: Array.isArray(handshake.capabilities)
        ? handshake.capabilities.filter((capability): capability is string => typeof capability === 'string')
        : [],
    }
  } catch {
    return undefined
  }
}

/** Ask the host whether this call can produce a caller-visible ask. */
async function shouldPollForAsk(client: PeerClient): Promise<PollPlan> {
  const handshake = await readExecHandshake(client)
  if (handshake?.mode === undefined) return 'unknown'
  return handshake.mode === 'ask' && handshake.forwardAsk === true ? 'ask' : 'allow'
}

/** Bounded in-process memory of caller requestIds and their edit arguments. */
const editRequestFingerprints = new Map<string, string>()

/** Remember one edit requestId's argument fingerprint, bounded to the newest 200. */
function rememberEditRequest(requestId: string, fingerprint: string): void {
  editRequestFingerprints.set(requestId, fingerprint)
  if (editRequestFingerprints.size > 200) {
    const oldest = editRequestFingerprints.keys().next().value
    if (oldest !== undefined) editRequestFingerprints.delete(oldest)
  }
}

/** Stable fingerprint of one peer_fs_edit call's arguments. */
function editFingerprintOf(path: string, oldString: string, newString: string, replaceAll: boolean): string {
  return createHash('sha256').update(JSON.stringify({ path, oldString, newString, replaceAll })).digest('hex')
}

/** The truthful early result when the local wait is stopped. */
function stoppedResult(alias: string, kind: 'exec' | 'write', requestId: string, toolName?: string): Record<string, unknown> {
  const what = kind === 'write' ? 'write' : 'command'
  const tool = toolName ?? (kind === 'write' ? 'peer_fs_write' : 'peer_exec')
  const message = `the local wait was stopped; the remote ${what} may still be running — call ${tool} with resume: ${requestId} to fetch the result`
  return {
    ok: false,
    status: 'cancelled',
    device: alias,
    requestId,
    note: message,
    error: { code: 'peer/cancelled', message },
  }
}

/** Recover a lost unary call by requestId, or return undefined when not applicable. */
async function recoverOrFail(
  client: PeerClient | undefined,
  alias: string,
  requestId: string | undefined,
  kind: 'exec' | 'write',
  detail: { readonly command?: string; readonly path?: string },
  error: unknown,
  pairing: DialablePairing | undefined,
  toolName?: string,
): Promise<Record<string, unknown> | undefined> {
  if (client === undefined || requestId === undefined || !isTransportFailure(error)) return undefined
  const recovered = await recoverExecByRequestId(client, alias, requestId, kind, detail, toolName)
  if (recovered.kind === 'result') return recovered.value
  return recoveryFailure(
    alias, kind, requestId, recovered, error,
    pairing?.endpoint ?? alias, pairing !== undefined && isStickPairing(pairing), toolName,
  )
}

/**
 * Register the native remote-execution tools.
 * @param ctx - context providing `tools`.
 * @param config - resolved bridge config.
 * @param deps - carrier seams for tests.
 */
export function registerRemoteExecTools(ctx: Context, config: RemoteExecToolConfig, deps: RemoteExecToolDeps = {}): void {
  registerStickTargetResolver(config.pairingsPath, ctx)
  const askCards = deps.askCards ?? new LocalAskCards()
  registerTool(ctx, {
    name: 'peer_exec',
    description: [
      'Run a shell command on a paired device and return its exit code, stdout, and stderr.',
      'Native execution (Mode A): the command runs in the peer\'s own shell and filesystem,',
      'subject to that pair\'s policy (off / ask / allow), workspace roots, deny list, and audit log.',
      'Use it to build, test, inspect, or diagnose on another machine. The device argument is the',
      'pairing alias (the same string on both devices), NOT the host name. Large output is truncated',
      'with a marker; set timeoutMs for long builds. Under ask mode the call returns early with',
      'status "waiting_approval" and an askId while the remote operation stays pending: the user',
      'decides (peer_answer needs their yes), or call peer_exec again with resume: askId (or requestId) to fetch the final',
      'result. A long call can be resumed by requestId even after the local wait stops. Requires',
      'the host to expose `peer.exec`.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias of the target device.' },
        command: { type: 'string', description: 'Shell command to run (omit when resuming by askId).' },
        cwd: { type: 'string', description: 'Working directory inside a workspace root; defaults to the first root.' },
        timeoutMs: { type: 'number', description: 'Wall-clock timeout in milliseconds (host clamps).' },
        stdin: { type: 'string', description: 'Optional text written to the command stdin.' },
        requestId: { type: 'string', description: 'Optional caller-generated idempotency key; echoed in pending/result and used to resume.' },
        resume: { type: 'string', description: 'askId or requestId from a waiting_approval/running result; fetches the final result without running the command again.' },
        userConfirmed: { type: 'boolean', description: 'Set only after the owner explicitly said yes to this exact action. Recorded in the audit entry; not sent to older hosts.' },
      },
      required: ['device'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          device: { type: 'string' },
          requestId: { type: 'string' },
          exitCode: { oneOf: [{ type: 'number' }, { type: 'null' }] },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
          truncated: { type: 'boolean' },
          durationMs: { type: 'number' },
          timedOut: { type: 'boolean' },
          cancelled: { type: 'boolean' },
          status: { type: 'string' },
          askId: { type: 'string' },
          kind: { type: 'string' },
          command: { type: 'string' },
          nextSteps: { type: 'array', items: { type: 'string' } },
          note: { type: 'string' },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as unknown as {
          ok: boolean; status?: string; askId?: string; requestId?: string; nextSteps?: readonly string[]; note?: string
          stdout?: string; stderr?: string; exitCode?: number | null; durationMs?: number; truncated?: boolean
          error?: ToolFailure['error']
        }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        if (result.status === 'waiting_approval') {
          return [{ type: 'text', text: `waiting_approval askId=${result.askId ?? ''} requestId=${result.requestId ?? ''} — ${(result.nextSteps ?? []).join('; ')}` }]
        }
        if (result.status === 'running') {
          return [{ type: 'text', text: `running requestId=${result.requestId ?? ''} — ${result.note ?? 'approved, still running'}` }]
        }
        const parts = [`exit ${result.exitCode === null ? 'signal' : String(result.exitCode)} in ${String(result.durationMs ?? 0)}ms${result.truncated === true ? ' (truncated)' : ''}`]
        if (result.stdout !== undefined && result.stdout !== '') parts.push(`--- stdout ---\n${result.stdout}`)
        if (result.stderr !== undefined && result.stderr !== '') parts.push(`--- stderr ---\n${result.stderr}`)
        return [{ type: 'text', text: parts.join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const request = narrow(args)
      const resume = textField(request.resume)
      let alias = ''
      let pairing: DialablePairing | undefined
      let client: PeerClient | undefined
      let requestId: string | undefined
      let command = ''
      try {
        alias = requireAlias(request.device)
        const built = makeClient(config, alias, deps)
        pairing = built.pairing
        client = built.client
        if (resume !== undefined) {
          const resumeCommand = textField(request.command)
          return await resumeExecResult(client, alias, resume, 'exec', resumeCommand === undefined ? {} : { command: resumeCommand })
        }
        command = typeof request.command === 'string' ? request.command : ''
        if (command.trim() === '') return badRequest('peer_exec needs a non-empty command (or resume: askId)')
        requestId = textField(request.requestId) ?? `peer-exec-${randomUUID()}`
        const handshake = await readExecHandshake(client)
        const plan: PollPlan = handshake?.mode === undefined
          ? 'unknown'
          : handshake.mode === 'ask' && handshake.forwardAsk === true ? 'ask' : 'allow'
        const userConfirmed = request.userConfirmed === true
        const sendUserConfirmed = userConfirmed && handshake?.capabilities.includes('exec.user-confirmed') === true
        const call = client.callNamespace<{
          stdout: string; stderr: string; code: number | null; durationMs: number
          truncated: boolean; timedOut: boolean; cancelled: boolean
        }>('peer.exec', 'exec', {
          command,
          requestId,
          ...(textField(request.cwd) === undefined ? {} : { cwd: textField(request.cwd) }),
          ...(numberField(request.timeoutMs) === undefined ? {} : { timeoutMs: numberField(request.timeoutMs) }),
          ...(textField(request.stdin) === undefined ? {} : { stdin: textField(request.stdin) }),
          ...(sendUserConfirmed ? { userConfirmed: true } : {}),
        })
        const outcome = await waitForCallOrAsk(
          client, call,
          ask => ask.requestId === requestId
            || (ask.requestId === undefined && ask.kind === 'exec' && (ask.command === undefined || ask.command === command)),
          exec?.signal,
          plan,
        )
        if (outcome.kind === 'aborted') return stoppedResult(alias, 'exec', requestId)
        if (outcome.kind === 'ask') {
          raiseExecCard(ctx, client, outcome.ask, alias, exec?.agent, askCards, deps.bridgeSignal)
          return waitingApprovalResult(alias, 'exec', { askId: outcome.ask.askId, requestId, command })
        }
        if (outcome.kind === 'error') {
          const old = oldHostApprovalFailure(outcome.error)
          if (old !== undefined) return old
          const recovered = await recoverOrFail(client, alias, requestId, 'exec', { command }, outcome.error, pairing)
          if (recovered !== undefined) return recovered
          if (pairing !== undefined && isStickPairing(pairing) && isTransportFailure(outcome.error)) {
            const unknown = resultUnknownError(pairing.endpoint)
            return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } }
          }
          return failureFrom(outcome.error, aliasSafe(request.device))
        }
        const value = outcome.value
        return {
          ok: true as const, device: alias, requestId, exitCode: value.code, stdout: value.stdout, stderr: value.stderr,
          truncated: value.truncated, durationMs: value.durationMs, timedOut: value.timedOut, cancelled: value.cancelled,
        }
      } catch (error) {
        const old = oldHostApprovalFailure(error)
        if (old !== undefined) return old
        const recovered = await recoverOrFail(client, alias, requestId, 'exec', { command }, error, pairing)
        if (recovered !== undefined) return recovered
        if (pairing !== undefined && isStickPairing(pairing) && isTransportFailure(error)) {
          const unknown = resultUnknownError(pairing.endpoint)
          return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } }
        }
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })

  registerTool(ctx, {
    name: 'peer_fs_read',
    description: [
      'Read a byte range from a file on a paired device. Binary-safe with encoding:"base64";',
      'UTF-8 by default. Use offset/limit to page large files; the result reports size and truncation.',
      'The path must resolve inside one of the pair\'s workspace roots.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias of the target device.' },
        path: { type: 'string', description: 'Absolute path inside a workspace root.' },
        offset: { type: 'number', description: 'Byte offset; defaults to 0.' },
        limit: { type: 'number', description: 'Maximum bytes to read.' },
        encoding: { type: 'string', enum: ['utf8', 'base64'], description: 'Text (default) or base64 bytes.' },
      },
      required: ['device', 'path'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' }, device: { type: 'string' }, path: { type: 'string' },
          size: { type: 'number' }, offset: { type: 'number' }, bytesRead: { type: 'number' },
          truncated: { type: 'boolean' }, encoding: { type: 'string' }, content: { type: 'string' },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as { ok: boolean; path?: string; content?: string; bytesRead?: number; size?: number; truncated?: boolean; error?: ToolFailure['error'] }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        return [{ type: 'text', text: `${result.path ?? ''} (${String(result.bytesRead ?? 0)}/${String(result.size ?? 0)} bytes${result.truncated === true ? ', truncated' : ''})\n${result.content ?? ''}` }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      try {
        const alias = requireAlias(request.device)
        const { client } = makeClient(config, alias, deps)
        const value = await client.callNamespace<{
          content: string; size: number; offset: number; bytesRead: number; truncated: boolean; encoding: string
        }>('peer.exec', 'fsRead', {
          path: typeof request.path === 'string' ? request.path : '',
          ...(numberField(request.offset) === undefined ? {} : { offset: numberField(request.offset) }),
          ...(numberField(request.limit) === undefined ? {} : { limit: numberField(request.limit) }),
          ...(request.encoding === 'base64' ? { encoding: 'base64' as const } : {}),
        })
        return { ok: true as const, device: alias, path: request.path as string, ...value }
      } catch (error) {
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })

  registerTool(ctx, {
    name: 'peer_fs_write',
    description: [
      'Write text (content) or base64 bytes (base64) to a file on a paired device. Exactly one of',
      'content/base64 is required. Defaults to mode 0644; set createParents to create missing',
      'directories. Under the pair\'s ask policy a human on the target confirms before the write;',
      'the call returns early with status "waiting_approval" and an askId while the write stays',
      'pending. The user decides (peer_answer needs their yes), or call peer_fs_write again with resume: askId (or',
      'requestId) to fetch the final result. The write is atomic (temp file + rename) when the file',
      'has one link and the same owner/group; otherwise it falls back to an in-place write and reports',
      'atomic: false. Read-only files are refused.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias of the target device.' },
        path: { type: 'string', description: 'Absolute path inside a workspace root (omit when resuming by askId).' },
        content: { type: 'string', description: 'UTF-8 text content.' },
        base64: { type: 'string', description: 'Base64-encoded bytes.' },
        mode: { type: 'number', description: 'File mode for created files (default 420 / 0644).' },
        createParents: { type: 'boolean', description: 'Create missing parent directories.' },
        requestId: { type: 'string', description: 'Optional caller-generated idempotency key; echoed in pending/result and used to resume.' },
        resume: { type: 'string', description: 'askId or requestId from a waiting_approval/running result; fetches the final result without writing again.' },
      },
      required: ['device'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' }, device: { type: 'string' }, path: { type: 'string' },
          requestId: { type: 'string' },
          bytesWritten: { type: 'number' }, mode: { type: 'number' }, created: { type: 'boolean' }, atomic: { type: 'boolean' },
          status: { type: 'string' }, askId: { type: 'string' }, kind: { type: 'string' },
          nextSteps: { type: 'array', items: { type: 'string' } }, note: { type: 'string' },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as unknown as {
          ok: boolean; status?: string; askId?: string; requestId?: string; nextSteps?: readonly string[]; note?: string
          path?: string; bytesWritten?: number; created?: boolean; atomic?: boolean; error?: ToolFailure['error']
        }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        if (result.status === 'waiting_approval') {
          return [{ type: 'text', text: `waiting_approval askId=${result.askId ?? ''} requestId=${result.requestId ?? ''} — ${(result.nextSteps ?? []).join('; ')}` }]
        }
        if (result.status === 'running') {
          return [{ type: 'text', text: `running requestId=${result.requestId ?? ''} — ${result.note ?? 'approved, still running'}` }]
        }
        return [{ type: 'text', text: `${result.created === true ? 'created' : 'overwrote'} ${result.path ?? ''} (${String(result.bytesWritten ?? 0)} bytes, ${result.atomic === true ? 'atomic' : 'in-place'})` }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const request = narrow(args)
      const resume = textField(request.resume)
      let alias = ''
      let pairing: DialablePairing | undefined
      let client: PeerClient | undefined
      let requestId: string | undefined
      let path = ''
      try {
        alias = requireAlias(request.device)
        const built = makeClient(config, alias, deps)
        pairing = built.pairing
        client = built.client
        if (resume !== undefined) {
          const resumePath = textField(request.path)
          return await resumeExecResult(client, alias, resume, 'write', resumePath === undefined ? {} : { path: resumePath })
        }
        const base64 = textField(request.base64)
        // An empty string is a valid file, unless it only accompanies base64.
        const content = typeof request.content === 'string' && (request.content !== '' || base64 === undefined) ? request.content : undefined
        if ((content === undefined) === (base64 === undefined)) return badRequest('exactly one of content or base64 is required')
        path = typeof request.path === 'string' ? request.path : ''
        if (path === '') return badRequest('peer_fs_write needs a non-empty path (or resume: askId)')
        requestId = textField(request.requestId) ?? `peer-fs-write-${randomUUID()}`
        const plan = await shouldPollForAsk(client)
        const call = client.callNamespace<{ bytesWritten: number; mode: number; created: boolean; atomic: boolean }>('peer.exec', 'fsWrite', {
          path,
          requestId,
          ...(content === undefined ? {} : { content }),
          ...(base64 === undefined ? {} : { base64 }),
          ...(numberField(request.mode) === undefined ? {} : { mode: numberField(request.mode) }),
          ...(boolField(request.createParents) === undefined ? {} : { createParents: boolField(request.createParents) }),
        })
        const outcome = await waitForCallOrAsk(
          client, call,
          ask => ask.requestId === requestId
            || (ask.requestId === undefined && ask.kind === 'write' && (ask.path === undefined || ask.path === path)),
          exec?.signal,
          plan,
        )
        if (outcome.kind === 'aborted') return stoppedResult(alias, 'write', requestId)
        if (outcome.kind === 'ask') {
          raiseExecCard(ctx, client, outcome.ask, alias, exec?.agent, askCards, deps.bridgeSignal)
          return waitingApprovalResult(alias, 'write', { askId: outcome.ask.askId, requestId, path })
        }
        if (outcome.kind === 'error') {
          const old = oldHostApprovalFailure(outcome.error)
          if (old !== undefined) return old
          const recovered = await recoverOrFail(client, alias, requestId, 'write', { path }, outcome.error, pairing)
          if (recovered !== undefined) return recovered
          if (pairing !== undefined && isStickPairing(pairing) && isTransportFailure(outcome.error)) {
            const unknown = resultUnknownError(pairing.endpoint)
            return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } }
          }
          return failureFrom(outcome.error, aliasSafe(request.device))
        }
        const value = outcome.value
        return { ok: true as const, device: alias, path, requestId, ...value }
      } catch (error) {
        const old = oldHostApprovalFailure(error)
        if (old !== undefined) return old
        const recovered = await recoverOrFail(client, alias, requestId, 'write', { path }, error, pairing)
        if (recovered !== undefined) return recovered
        if (pairing !== undefined && isStickPairing(pairing) && isTransportFailure(error)) {
          const unknown = resultUnknownError(pairing.endpoint)
          return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } }
        }
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })

  registerTool(ctx, {
    name: 'peer_fs_edit',
    description: [
      'Edit an existing UTF-8 text file on a paired device by replacing literal text, with the same',
      'semantics as the local edit tool: oldString must be non-empty and differ from newString; when',
      'replaceAll is false oldString must occur exactly once, otherwise the call fails with a clear',
      'error. The file is read, compared and written back with the same Allow/Ask/Off policy, path',
      'protection and requestId idempotency as peer_fs_write; under ask mode the call returns early',
      'with status "waiting_approval" and an askId. The file mode, line endings and UTF-8 encoding',
      '(including a BOM) are preserved. On hosts that advertise fs.write.precondition the host checks',
      'the expected SHA-256 after approval and immediately before an atomic temp-file rename; on older',
      'hosts the tool checks stat before and after the read and again before the write, and refuses Ask',
      'mode with an update message because the check cannot be made after approval. The result reports',
      'atomic: false when the host fell back to an in-place write (hard links, different owner/group, or',
      'no temp file allowed).',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias of the target device.' },
        path: { type: 'string', description: 'Absolute path inside a workspace root (omit when resuming by askId).' },
        oldString: { type: 'string', description: 'Literal text to replace; must occur exactly once unless replaceAll is true.' },
        newString: { type: 'string', description: 'Literal replacement text; use an empty string to delete the match.' },
        replaceAll: { type: 'boolean', description: 'Replace every occurrence; defaults to false.' },
        requestId: { type: 'string', description: 'Optional caller-generated idempotency key; echoed in pending/result and used to resume.' },
        resume: { type: 'string', description: 'askId or requestId from a waiting_approval/running result; fetches the final result without editing again.' },
      },
      required: ['device'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' }, device: { type: 'string' }, path: { type: 'string' },
          requestId: { type: 'string' },
          bytesWritten: { type: 'number' }, mode: { type: 'number' }, created: { type: 'boolean' }, atomic: { type: 'boolean' },
          replaced: { type: 'number' }, replaceAll: { type: 'boolean' }, replayed: { type: 'boolean' },
          status: { type: 'string' }, askId: { type: 'string' }, kind: { type: 'string' },
          nextSteps: { type: 'array', items: { type: 'string' } }, note: { type: 'string' },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as unknown as {
          ok: boolean; status?: string; askId?: string; requestId?: string; nextSteps?: readonly string[]; note?: string
          path?: string; bytesWritten?: number; replaced?: number; replaceAll?: boolean; atomic?: boolean; error?: ToolFailure['error']
        }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        if (result.status === 'waiting_approval') {
          return [{ type: 'text', text: `waiting_approval askId=${result.askId ?? ''} requestId=${result.requestId ?? ''} — ${(result.nextSteps ?? []).join('; ')}` }]
        }
        if (result.status === 'running') {
          return [{ type: 'text', text: `running requestId=${result.requestId ?? ''} — ${result.note ?? 'approved, still running'}` }]
        }
        return [{ type: 'text', text: `updated ${result.path ?? ''} (${String(result.replaced ?? 0)} replacement${result.replaced === 1 ? '' : 's'}, ${String(result.bytesWritten ?? 0)} bytes)` }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const request = narrow(args)
      const resume = textField(request.resume)
      let alias = ''
      let pairing: DialablePairing | undefined
      let client: PeerClient | undefined
      let requestId: string | undefined
      let path = ''
      try {
        alias = requireAlias(request.device)
        const built = makeClient(config, alias, deps)
        pairing = built.pairing
        client = built.client
        if (resume !== undefined) {
          const resumePath = textField(request.path)
          return await resumeExecResult(client, alias, resume, 'write', resumePath === undefined ? {} : { path: resumePath }, 'peer_fs_edit')
        }
        path = typeof request.path === 'string' ? request.path : ''
        if (path === '') return badRequest('peer_fs_edit needs a non-empty path (or resume: askId)')
        const oldString = typeof request.oldString === 'string' ? request.oldString : ''
        const newString = typeof request.newString === 'string' ? request.newString : undefined
        if (oldString === '') return badRequest('oldString must be a non-empty string')
        if (newString === undefined) return badRequest('newString must be a string (use an empty string to delete the match)')
        if (oldString === newString) return badRequest('oldString and newString must differ')
        const replaceAll = request.replaceAll === true
        const callerRequestId = textField(request.requestId)
        requestId = callerRequestId ?? `peer-fs-edit-${randomUUID()}`
        const editFingerprint = editFingerprintOf(path, oldString, newString, replaceAll)
        if (callerRequestId !== undefined) {
          const remembered = editRequestFingerprints.get(requestId)
          if (remembered !== undefined && remembered !== editFingerprint) {
            return { ok: false, error: { code: 'peer/forbidden', message: 'requestId was already used with different edit arguments; use a new requestId' } }
          }
          const found = await lookupExecResult(client, requestId)
          if (!('error' in found)) {
            if (remembered === undefined) {
              return { ok: false, error: { code: 'peer/forbidden', message: 'requestId was already used; cannot verify the edit arguments after a restart; use a new requestId' } }
            }
            const idFields = found.by === 'askId' ? { askId: requestId } : { requestId }
            const mapped = mapExecResult(alias, 'write', idFields, found.result, { path }, 'peer_fs_edit')
            return mapped.ok === true ? { ...mapped, replayed: true } : mapped
          }
        }
        const handshake = await readExecHandshake(client)
        const hasPrecondition = handshake?.capabilities.includes('fs.write.precondition') === true
        if (!hasPrecondition && handshake?.mode === 'ask') {
          return {
            ok: false,
            error: {
              code: 'peer/device-too-old',
              message: 'Update this device to edit files in Ask mode: it cannot check the file after approval',
              endpoint: pairing?.endpoint ?? alias,
            },
          }
        }
        const plan: PollPlan = handshake?.mode === undefined
          ? 'unknown'
          : handshake.mode === 'ask' && handshake.forwardAsk === true ? 'ask' : 'allow'
        const beforeStat = await client.callNamespace<{
          exists: boolean; type: string; size: number; mode: number; mtimeMs: number; isSymlink: boolean
        }>('peer.exec', 'fsStat', { path })
        if (beforeStat.exists !== true || beforeStat.type !== 'file') {
          return { ok: false, error: { code: 'gateway/bad-request', message: `${path} is not an existing regular file` } }
        }
        const read = await client.callNamespace<{
          content: string; size: number; offset: number; bytesRead: number; truncated: boolean; encoding: string
        }>('peer.exec', 'fsRead', { path, encoding: 'base64', limit: EDIT_MAX_BYTES })
        if (read.truncated === true) {
          return { ok: false, error: { code: 'gateway/bad-request', message: `file is larger than the host read limit; peer_fs_edit cannot edit ${path} in one piece` } }
        }
        const readBytes = Buffer.from(read.content, 'base64')
        const readSha256 = createHash('sha256').update(readBytes).digest('hex')
        const text = decodeUtf8Strict(read.content)
        if (text === undefined) {
          return { ok: false, error: { code: 'gateway/bad-request', message: 'file is not valid UTF-8 text; peer_fs_edit only edits UTF-8 text files' } }
        }
        if (text.includes('\u0000')) {
          return { ok: false, error: { code: 'gateway/bad-request', message: 'file looks binary (contains NUL bytes); peer_fs_edit only edits UTF-8 text files' } }
        }
        if (!hasPrecondition) {
          const afterReadStat = await client.callNamespace<{
            exists: boolean; size: number; mode: number; mtimeMs: number
          }>('peer.exec', 'fsStat', { path })
          if (afterReadStat.exists !== true || afterReadStat.mtimeMs !== beforeStat.mtimeMs || afterReadStat.size !== beforeStat.size || afterReadStat.mode !== beforeStat.mode) {
            return { ok: false, error: { code: 'peer/conflict', message: `${path} changed while it was being read; re-read the file and retry` } }
          }
        }
        const occurrences = countOccurrences(text, oldString)
        if (occurrences === 0) {
          return { ok: false, error: { code: 'gateway/bad-request', message: `oldString was not found in ${path}` } }
        }
        if (!replaceAll && occurrences > 1) {
          return { ok: false, error: { code: 'gateway/bad-request', message: `oldString occurs ${String(occurrences)} times in ${path}; provide more context or set replaceAll: true` } }
        }
        const nextText = replaceAll ? text.split(oldString).join(newString) : replaceFirst(text, oldString, newString)
        const nextBytes = Buffer.from(nextText, 'utf8')
        if (!hasPrecondition) {
          const preWriteStat = await client.callNamespace<{
            exists: boolean; size: number; mode: number; mtimeMs: number
          }>('peer.exec', 'fsStat', { path })
          if (preWriteStat.exists !== true || preWriteStat.mtimeMs !== beforeStat.mtimeMs || preWriteStat.size !== beforeStat.size || preWriteStat.mode !== beforeStat.mode) {
            return { ok: false, error: { code: 'peer/conflict', message: `${path} changed while it was being edited; re-read the file and retry` } }
          }
        }
        if (callerRequestId !== undefined) rememberEditRequest(requestId, editFingerprint)
        const call = client.callNamespace<{ bytesWritten: number; mode: number; created: boolean; atomic: boolean }>('peer.exec', 'fsWrite', {
          path,
          requestId,
          base64: nextBytes.toString('base64'),
          mode: beforeStat.mode & 0o7777,
          ...(hasPrecondition ? { expectedSha256: readSha256 } : {}),
        })
        const outcome = await waitForCallOrAsk(
          client, call,
          ask => ask.requestId === requestId
            || (ask.requestId === undefined && ask.kind === 'write' && (ask.path === undefined || ask.path === path)),
          exec?.signal,
          plan,
        )
        if (outcome.kind === 'aborted') return stoppedResult(alias, 'write', requestId, 'peer_fs_edit')
        if (outcome.kind === 'ask') {
          raiseExecCard(ctx, client, outcome.ask, alias, exec?.agent, askCards, deps.bridgeSignal)
          return waitingApprovalResult(alias, 'write', { askId: outcome.ask.askId, requestId, path }, 'peer_fs_edit')
        }
        if (outcome.kind === 'error') {
          const old = oldHostApprovalFailure(outcome.error)
          if (old !== undefined) return old
          const recovered = await recoverOrFail(client, alias, requestId, 'write', { path }, outcome.error, pairing, 'peer_fs_edit')
          if (recovered !== undefined) return recovered
          if (pairing !== undefined && isStickPairing(pairing) && isTransportFailure(outcome.error)) {
            const unknown = resultUnknownError(pairing.endpoint)
            return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } }
          }
          return failureFrom(outcome.error, aliasSafe(request.device))
        }
        const value = outcome.value
        return {
          ok: true as const, device: alias, path, requestId,
          bytesWritten: value.bytesWritten, mode: value.mode, created: value.created, atomic: value.atomic,
          replaced: occurrences, replaceAll,
        }
      } catch (error) {
        const old = oldHostApprovalFailure(error)
        if (old !== undefined) return old
        const recovered = await recoverOrFail(client, alias, requestId, 'write', { path }, error, pairing, 'peer_fs_edit')
        if (recovered !== undefined) return recovered
        if (pairing !== undefined && isStickPairing(pairing) && isTransportFailure(error)) {
          const unknown = resultUnknownError(pairing.endpoint)
          return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } }
        }
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })

  registerTool(ctx, {
    name: 'peer_fs_list',
    description: [
      'List a directory on a paired device. Returns name, path, type, size, and mtime per entry,',
      'bounded by limit. The path must resolve inside a workspace root.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias of the target device.' },
        path: { type: 'string', description: 'Absolute directory path inside a workspace root.' },
        limit: { type: 'number', description: 'Maximum entries (host clamps).' },
        includeHidden: { type: 'boolean', description: 'Include dotfiles; defaults to true.' },
      },
      required: ['device', 'path'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' }, device: { type: 'string' }, path: { type: 'string' },
          truncated: { type: 'boolean' },
          entries: {
            type: 'array',
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                name: { type: 'string' }, path: { type: 'string' }, type: { type: 'string' },
                size: { type: 'number' }, mtimeMs: { type: 'number' },
              },
              required: ['name', 'path', 'type'],
            },
          },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as { ok: boolean; entries?: Array<{ name: string; type: string; size?: number }>; truncated?: boolean; error?: ToolFailure['error'] }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        const lines = (result.entries ?? []).map(entry => `${entry.type === 'dir' ? 'd' : entry.type === 'symlink' ? 'l' : '-'} ${entry.name}${entry.size === undefined ? '' : ` (${String(entry.size)}b)`}`)
        if (result.truncated === true) lines.push('… (truncated)')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      try {
        const alias = requireAlias(request.device)
        const { client } = makeClient(config, alias, deps)
        const value = await client.callNamespace<{
          entries: Array<{ name: string; path: string; type: string; size?: number; mtimeMs?: number }>; truncated: boolean
        }>('peer.exec', 'fsList', {
          path: typeof request.path === 'string' ? request.path : '',
          ...(numberField(request.limit) === undefined ? {} : { limit: numberField(request.limit) }),
          ...(boolField(request.includeHidden) === undefined ? {} : { includeHidden: boolField(request.includeHidden) }),
        })
        return { ok: true as const, device: alias, path: request.path as string, ...value }
      } catch (error) {
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })

  registerTool(ctx, {
    name: 'peer_fs_stat',
    description: 'Stat a path on a paired device (existence, type, size, mode, times) without following symlinks.',
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias of the target device.' },
        path: { type: 'string', description: 'Absolute path inside a workspace root.' },
      },
      required: ['device', 'path'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean' }, device: { type: 'string' }, path: { type: 'string' },
          exists: { type: 'boolean' }, type: { type: 'string' }, size: { type: 'number' },
          mode: { type: 'number' }, mtimeMs: { type: 'number' }, isSymlink: { type: 'boolean' },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as { ok: boolean; path?: string; exists?: boolean; type?: string; size?: number; error?: ToolFailure['error'] }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        return [{ type: 'text', text: `${result.path ?? ''}: ${result.exists === true ? `${result.type ?? '?'} ${String(result.size ?? 0)}b` : 'missing'}` }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      try {
        const alias = requireAlias(request.device)
        const { client } = makeClient(config, alias, deps)
        const value = await client.callNamespace<Record<string, unknown>>('peer.exec', 'fsStat', {
          path: typeof request.path === 'string' ? request.path : '',
        })
        return { ok: true as const, device: alias, ...value }
      } catch (error) {
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })

  registerTool(ctx, {
    name: 'peer_fs_grep',
    description: [
      'Search files on a paired device (ripgrep when installed on the peer, otherwise a JS scan).',
      'Returns path, line, column, and text for each matching line, bounded by limit. Optional glob',
      'filters filenames. The base directory must resolve inside a workspace root.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias of the target device.' },
        pattern: { type: 'string', description: 'Regular expression, or a literal when fixed is true.' },
        cwd: { type: 'string', description: 'Directory searched; defaults to the first workspace root.' },
        glob: { type: 'string', description: 'Filename glob filter, e.g. *.ts.' },
        ignoreCase: { type: 'boolean', description: 'Case-insensitive match.' },
        fixed: { type: 'boolean', description: 'Treat pattern as a literal string.' },
        limit: { type: 'number', description: 'Maximum matching lines.' },
      },
      required: ['device', 'pattern'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean' }, device: { type: 'string' }, engine: { type: 'string' },
          truncated: { type: 'boolean' },
          matches: {
            type: 'array',
            items: {
              type: 'object', additionalProperties: false,
              properties: { path: { type: 'string' }, line: { type: 'number' }, column: { type: 'number' }, text: { type: 'string' } },
              required: ['path', 'line', 'text'],
            },
          },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as { ok: boolean; engine?: string; matches?: Array<{ path: string; line: number; text: string }>; truncated?: boolean; error?: ToolFailure['error'] }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        const lines = (result.matches ?? []).map(match => `${match.path}:${String(match.line)}: ${match.text}`)
        if (lines.length === 0) lines.push('(no matches)')
        if (result.truncated === true) lines.push('… (truncated)')
        return [{ type: 'text', text: `[${result.engine ?? 'js'}]\n${lines.join('\n')}` }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      try {
        const alias = requireAlias(request.device)
        const { client } = makeClient(config, alias, deps)
        const value = await client.callNamespace<{
          engine: string; matches: Array<{ path: string; line: number; column: number; text: string }>; truncated: boolean
        }>('peer.exec', 'fsGrep', {
          pattern: typeof request.pattern === 'string' ? request.pattern : '',
          ...(textField(request.cwd) === undefined ? {} : { cwd: textField(request.cwd) }),
          ...(textField(request.glob) === undefined ? {} : { glob: textField(request.glob) }),
          ...(boolField(request.ignoreCase) === undefined ? {} : { ignoreCase: boolField(request.ignoreCase) }),
          ...(boolField(request.fixed) === undefined ? {} : { fixed: boolField(request.fixed) }),
          ...(numberField(request.limit) === undefined ? {} : { limit: numberField(request.limit) }),
        })
        return { ok: true as const, device: alias, ...value }
      } catch (error) {
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })

  registerTool(ctx, {
    name: 'peer_sysinfo',
    description: [
      'Read a paired device\'s OS, architecture, shell, PATH, which common tools/package managers are',
      'installed, harness version, CPU/memory facts, and home/user. Use it to plan commands before',
      'peer_exec (e.g. choose pnpm vs npm, or confirm git is present). Availability follows the pair\'s',
      'exec policy; the call itself never runs a command.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias of the target device.' },
      },
      required: ['device'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean' }, device: { type: 'string' }, os: { type: 'string' }, platform: { type: 'string' },
          release: { type: 'string' }, arch: { type: 'string' }, hostname: { type: 'string' }, shell: { type: 'string' },
          path: { type: 'string' }, harnessVersion: { type: 'string' }, nodeVersion: { type: 'string' },
          home: { type: 'string' }, user: { type: 'string' }, cpus: { type: 'number' }, memoryBytes: { type: 'number' },
          uptimeSeconds: { type: 'number' },
          pathTools: { type: 'object', additionalProperties: true },
          packageManagers: { type: 'object', additionalProperties: true },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as { ok: boolean; os?: string; arch?: string; hostname?: string; shell?: string; harnessVersion?: string; pathTools?: Record<string, string | false>; packageManagers?: Record<string, string | false>; error?: ToolFailure['error'] }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        const tools = Object.entries(result.pathTools ?? {}).filter(([, v]) => v !== false).map(([k]) => k)
        const pms = Object.entries(result.packageManagers ?? {}).filter(([, v]) => v !== false).map(([k]) => k)
        return [{ type: 'text', text: [
          `${result.os ?? ''} ${result.arch ?? ''} · ${result.hostname ?? ''} · ${result.shell ?? ''}`,
          `harness ${result.harnessVersion ?? ''}`,
          `tools: ${tools.join(', ') || '(none found)'}`,
          `package managers: ${pms.join(', ') || '(none found)'}`,
        ].join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      try {
        const alias = requireAlias(request.device)
        const { client } = makeClient(config, alias, deps)
        const value = await client.callNamespace<Record<string, unknown>>('peer.exec', 'sysinfo', undefined)
        return { ok: true as const, device: alias, ...value }
      } catch (error) {
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })
}

/** Maximum bytes one edit reads; the host may clamp lower through maxOutputBytes. */
const EDIT_MAX_BYTES = 8 * 1_048_576

/** Decode base64 UTF-8 strictly, returning undefined for invalid bytes. */
function decodeUtf8Strict(base64: string): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(base64, 'base64'))
  } catch {
    return undefined
  }
}

/** Count non-overlapping literal occurrences. */
function countOccurrences(text: string, needle: string): number {
  let count = 0
  let index = 0
  for (;;) {
    const found = text.indexOf(needle, index)
    if (found < 0) return count
    count += 1
    index = found + needle.length
  }
}

/** Replace the first literal occurrence without `$` replacement semantics. */
function replaceFirst(text: string, needle: string, replacement: string): string {
  const index = text.indexOf(needle)
  if (index < 0) return text
  return text.slice(0, index) + replacement + text.slice(index + needle.length)
}

function aliasSafe(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function renderFailure(error: ToolFailure['error'] | undefined): string {
  if (error === undefined) return 'peer.exec call failed'
  return `${error.code}: ${error.message}${error.endpoint === undefined ? '' : ` (${error.endpoint})`}`
}
