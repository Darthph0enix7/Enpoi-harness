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

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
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
}

/** Failure value the tools return instead of throwing into the model turn. */
interface ToolFailure {
  readonly ok: false
  readonly error: { readonly code: string; readonly message: string; readonly endpoint?: string }
}

/** Shape returned by every tool: a success payload or a structured failure. */
type ToolResult<T> = (T & { ok: true }) | ToolFailure

const ERROR_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    code: { type: 'string' },
    message: { type: 'string' },
    endpoint: { type: 'string' },
  },
  required: ['code', 'message'],
} as const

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


/** How often the caller polls `peer.exec.pending` while a unary call waits. */
const EXEC_POLL_MS = 250
/** How often an open local card checks whether the remote ask settled elsewhere. */
const EXEC_CARD_POLL_MS = 500
/** How long a local exec approval card stays answerable. */
const EXEC_CARD_TTL_MS = 10 * 60 * 1000

/** One pending exec/write ask as `peer.exec.pending` reports it. */
interface PendingExecAsk {
  readonly askId: string
  readonly kind: 'exec' | 'write'
  readonly command?: string
  readonly path?: string
  readonly cwd?: string
  readonly createdAt: number
}

/** Bounded result of one unary exec/write ask as `peer.exec.result` reports it. */
type ExecResultValue =
  | { readonly status: 'pending' }
  | { readonly status: 'done'; readonly kind: 'exec'; readonly value: Record<string, unknown> }
  | { readonly status: 'done'; readonly kind: 'write'; readonly value: Record<string, unknown> }
  | { readonly status: 'failed'; readonly error: { readonly code: string; readonly message: string; readonly details?: Readonly<Record<string, unknown>> } }

/** List the caller's pending exec asks, or undefined when the host lacks the method. */
async function listPendingExec(client: PeerClient): Promise<readonly PendingExecAsk[] | undefined> {
  try {
    const value = await client.callNamespace<{ asks?: readonly PendingExecAsk[] }>('peer.exec', 'pending', {})
    return Array.isArray(value.asks) ? value.asks : []
  } catch {
    return undefined
  }
}

/** Wait for a unary call to settle or for a matching ask to appear. */
async function waitForCallOrAsk<T>(
  client: PeerClient,
  call: Promise<T>,
  matches: (ask: PendingExecAsk) => boolean,
  signal?: AbortSignal,
): Promise<
  | { readonly kind: 'result'; readonly value: T }
  | { readonly kind: 'error'; readonly error: unknown }
  | { readonly kind: 'ask'; readonly ask: PendingExecAsk }
> {
  let settled = false
  const outcome = call.then(
    value => ({ kind: 'result' as const, value }),
    error => ({ kind: 'error' as const, error }),
  ).finally(() => { settled = true })
  for (;;) {
    if (settled) return await outcome
    if (signal?.aborted === true) return await outcome
    const raced = await Promise.race([
      outcome,
      new Promise<'poll'>((resolve) => {
        const timer = setTimeout(() => { resolve('poll') }, EXEC_POLL_MS)
        timer.unref?.()
      }),
    ])
    if (raced !== 'poll') return raced
    const pending = await listPendingExec(client)
    if (pending === undefined) return await outcome
    if (settled) return await outcome
    const match = pending.find(matches)
    if (match !== undefined) return { kind: 'ask', ask: match }
  }
}

/** Raise the normal local approval card for an exec ask and relay its answer. */
function raiseExecCard(
  ctx: Context,
  client: PeerClient,
  ask: PendingExecAsk,
  alias: string,
  agent: Agent | undefined,
  askCards: LocalAskCards,
): void {
  const approval = (ctx as unknown as {
    get?: (key: string) => unknown
  }).get?.('approval') as {
    request?: (request: { agent: Agent; toolName: string; reason: string; signal: AbortSignal }) => Promise<string>
  } | undefined
  if (approval?.request === undefined || agent === undefined) return
  const controller = new AbortController()
  if (!askCards.register(ask.askId, controller)) return
  const reason = ask.kind === 'write'
    ? `Remote device ${alias} wants to write ${ask.path ?? 'a file'}`
    : `Remote device ${alias} wants to run: ${ask.command ?? ''}`
  const cardSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(EXEC_CARD_TTL_MS)])
  void approval.request({
    agent,
    toolName: ask.kind === 'write' ? 'peer.exec.fsWrite' : 'peer.exec',
    reason,
    signal: cardSignal,
  }).then(async (outcome) => {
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
  }).catch(() => {}).finally(() => { controller.abort(); askCards.release(ask.askId) })
  void watchExecAskSettled(client, ask.askId, controller)
}

/** Withdraw a local card when the remote ask settles on another surface. */
async function watchExecAskSettled(client: PeerClient, askId: string, controller: AbortController): Promise<void> {
  const deadline = Date.now() + EXEC_CARD_TTL_MS
  while (!controller.signal.aborted && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, EXEC_CARD_POLL_MS)
      timer.unref?.()
    })
    if (controller.signal.aborted) return
    const pending = await listPendingExec(client)
    if (pending === undefined) return
    if (!pending.some(ask => ask.askId === askId)) {
      controller.abort(new Error('exec ask settled elsewhere'))
      return
    }
  }
}

/** The early result a tool returns while the remote operation stays pending. */
function waitingApprovalResult(
  alias: string,
  askId: string,
  kind: 'exec' | 'write',
  detail: { readonly command?: string; readonly path?: string },
): Record<string, unknown> {
  const tool = kind === 'write' ? 'peer_fs_write' : 'peer_exec'
  return {
    ok: true,
    status: 'waiting_approval',
    device: alias,
    askId,
    kind,
    ...(detail.command === undefined ? {} : { command: detail.command }),
    ...(detail.path === undefined ? {} : { path: detail.path }),
    nextSteps: [
      `call peer_answer with alias ${JSON.stringify(alias)}, askId ${JSON.stringify(askId)} and outcome allowed-once or rejected`,
      `or call ${tool} with device ${JSON.stringify(alias)} and resume: ${JSON.stringify(askId)} to fetch the final result once answered`,
      'the user can also answer on the target device or in Web/TUI; the first answer wins',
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
function failureFromResult(error: { readonly code: string; readonly message: string; readonly details?: Readonly<Record<string, unknown>> }, endpoint: string): ToolFailure {
  return { ok: false, error: { code: error.code, message: error.message, endpoint } }
}

/** Fetch the bounded result of an answered ask for a resume call. */
async function resumeExecResult(
  client: PeerClient,
  alias: string,
  askId: string,
  kind: 'exec' | 'write',
  detail: { readonly command?: string; readonly path?: string },
): Promise<Record<string, unknown>> {
  let result: ExecResultValue
  try {
    result = await client.callNamespace<ExecResultValue>('peer.exec', 'result', { askId })
  } catch (error) {
    if (error instanceof PeerBridgeError && (error.code === 'peer/not-found' || error.code === 'gateway/lookup-not-found')) {
      return { ok: false, error: { code: 'peer/not-found', message: `no retained result for ask ${askId} — it may have expired or never existed`, endpoint: error.endpoint } }
    }
    if (error instanceof PeerBridgeError && (error.code === 'gateway/not-found' || error.code === 'gateway/bad-request')) {
      return { ok: false, error: { code: 'peer/unsupported', message: 'this host does not support resuming exec asks; answer on the target device or update the host', endpoint: error.endpoint } }
    }
    return failureFrom(error, alias)
  }
  if (result.status === 'pending') return waitingApprovalResult(alias, askId, kind, detail)
  if (result.status === 'failed') return failureFromResult(result.error, alias)
  if (result.kind !== kind) {
    return { ok: false, error: { code: 'gateway/bad-request', message: `ask ${askId} is a ${result.kind} ask, not a ${kind} ask` } }
  }
  const value = result.value
  if (kind === 'exec') {
    return {
      ok: true, device: alias,
      exitCode: value.code, stdout: value.stdout, stderr: value.stderr,
      truncated: value.truncated, durationMs: value.durationMs,
      timedOut: value.timedOut, cancelled: value.cancelled,
    }
  }
  return {
    ok: true, device: alias, path: value.path,
    bytesWritten: value.bytesWritten, mode: value.mode, created: value.created,
  }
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
  ctx.tools.register({
    name: 'peer_exec',
    description: [
      'Run a shell command on a paired device and return its exit code, stdout, and stderr.',
      'Native execution (Mode A): the command runs in the peer\'s own shell and filesystem,',
      'subject to that pair\'s policy (off / ask / allow), workspace roots, deny list, and audit log.',
      'Use it to build, test, inspect, or diagnose on another machine. The device argument is the',
      'pairing alias (the same string on both devices), NOT the host name. Large output is truncated',
      'with a marker; set timeoutMs for long builds. Under ask mode the call returns early with',
      'status "waiting_approval" and an askId while the remote operation stays pending: decide with',
      'peer_answer, or call peer_exec again with resume: askId to fetch the final result. Requires',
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
        resume: { type: 'string', description: 'askId from a waiting_approval result; fetches the final result without running the command again.' },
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
        const result = value as {
          ok: boolean; status?: string; askId?: string; nextSteps?: readonly string[]
          stdout?: string; stderr?: string; exitCode?: number | null; durationMs?: number; truncated?: boolean
          error?: ToolFailure['error']
        }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        if (result.status === 'waiting_approval') {
          return [{ type: 'text', text: `waiting_approval askId=${result.askId ?? ''} — ${(result.nextSteps ?? []).join('; ')}` }]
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
      let pairing: DialablePairing | undefined
      try {
        const alias = requireAlias(request.device)
        const built = makeClient(config, alias, deps)
        pairing = built.pairing
        const client = built.client
        if (resume !== undefined) {
          const command = textField(request.command)
          return await resumeExecResult(client, alias, resume, 'exec', command === undefined ? {} : { command })
        }
        const command = typeof request.command === 'string' ? request.command : ''
        if (command.trim() === '') return badRequest('peer_exec needs a non-empty command (or resume: askId)')
        const call = client.callNamespace<{
          stdout: string; stderr: string; code: number | null; durationMs: number
          truncated: boolean; timedOut: boolean; cancelled: boolean
        }>('peer.exec', 'exec', {
          command,
          ...(textField(request.cwd) === undefined ? {} : { cwd: textField(request.cwd) }),
          ...(numberField(request.timeoutMs) === undefined ? {} : { timeoutMs: numberField(request.timeoutMs) }),
          ...(textField(request.stdin) === undefined ? {} : { stdin: textField(request.stdin) }),
        })
        const outcome = await waitForCallOrAsk(
          client, call,
          ask => ask.kind === 'exec' && (ask.command === undefined || ask.command === command),
          exec?.signal,
        )
        if (outcome.kind === 'ask') {
          raiseExecCard(ctx, client, outcome.ask, alias, exec?.agent, askCards)
          return waitingApprovalResult(alias, outcome.ask.askId, 'exec', { command })
        }
        if (outcome.kind === 'error') {
          const old = oldHostApprovalFailure(outcome.error)
          if (old !== undefined) return old
          if (pairing !== undefined && isStickPairing(pairing) && isTransportFailure(outcome.error)) {
            const unknown = resultUnknownError(pairing.endpoint)
            return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } }
          }
          return failureFrom(outcome.error, aliasSafe(request.device))
        }
        const value = outcome.value
        return {
          ok: true as const, device: alias, exitCode: value.code, stdout: value.stdout, stderr: value.stderr,
          truncated: value.truncated, durationMs: value.durationMs, timedOut: value.timedOut, cancelled: value.cancelled,
        }
      } catch (error) {
        const old = oldHostApprovalFailure(error)
        if (old !== undefined) return old
        if (pairing !== undefined && isStickPairing(pairing) && isTransportFailure(error)) {
          const unknown = resultUnknownError(pairing.endpoint)
          return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } }
        }
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })

  ctx.tools.register({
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

  ctx.tools.register({
    name: 'peer_fs_write',
    description: [
      'Write text (content) or base64 bytes (base64) to a file on a paired device. Exactly one of',
      'content/base64 is required. Defaults to mode 0644; set createParents to create missing',
      'directories. Under the pair\'s ask policy a human on the target confirms before the write;',
      'the call returns early with status "waiting_approval" and an askId while the write stays',
      'pending. Decide with peer_answer, or call peer_fs_write again with resume: askId to fetch',
      'the final result.',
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
        resume: { type: 'string', description: 'askId from a waiting_approval result; fetches the final result without writing again.' },
      },
      required: ['device'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' }, device: { type: 'string' }, path: { type: 'string' },
          bytesWritten: { type: 'number' }, mode: { type: 'number' }, created: { type: 'boolean' },
          status: { type: 'string' }, askId: { type: 'string' }, kind: { type: 'string' },
          nextSteps: { type: 'array', items: { type: 'string' } }, note: { type: 'string' },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as {
          ok: boolean; status?: string; askId?: string; nextSteps?: readonly string[]
          path?: string; bytesWritten?: number; created?: boolean; error?: ToolFailure['error']
        }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        if (result.status === 'waiting_approval') {
          return [{ type: 'text', text: `waiting_approval askId=${result.askId ?? ''} — ${(result.nextSteps ?? []).join('; ')}` }]
        }
        return [{ type: 'text', text: `${result.created === true ? 'created' : 'overwrote'} ${result.path ?? ''} (${String(result.bytesWritten ?? 0)} bytes)` }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const request = narrow(args)
      const resume = textField(request.resume)
      let pairing: DialablePairing | undefined
      try {
        const alias = requireAlias(request.device)
        const built = makeClient(config, alias, deps)
        pairing = built.pairing
        const client = built.client
        if (resume !== undefined) {
          const path = textField(request.path)
          return await resumeExecResult(client, alias, resume, 'write', path === undefined ? {} : { path })
        }
        const content = textField(request.content)
        const base64 = textField(request.base64)
        if ((content === undefined) === (base64 === undefined)) return badRequest('exactly one of content or base64 is required')
        const path = typeof request.path === 'string' ? request.path : ''
        if (path === '') return badRequest('peer_fs_write needs a non-empty path (or resume: askId)')
        const call = client.callNamespace<{ bytesWritten: number; mode: number; created: boolean }>('peer.exec', 'fsWrite', {
          path,
          ...(content === undefined ? {} : { content }),
          ...(base64 === undefined ? {} : { base64 }),
          ...(numberField(request.mode) === undefined ? {} : { mode: numberField(request.mode) }),
          ...(boolField(request.createParents) === undefined ? {} : { createParents: boolField(request.createParents) }),
        })
        const outcome = await waitForCallOrAsk(
          client, call,
          ask => ask.kind === 'write' && (ask.path === undefined || ask.path === path),
          exec?.signal,
        )
        if (outcome.kind === 'ask') {
          raiseExecCard(ctx, client, outcome.ask, alias, exec?.agent, askCards)
          return waitingApprovalResult(alias, outcome.ask.askId, 'write', { path })
        }
        if (outcome.kind === 'error') {
          const old = oldHostApprovalFailure(outcome.error)
          if (old !== undefined) return old
          if (pairing !== undefined && isStickPairing(pairing) && isTransportFailure(outcome.error)) {
            const unknown = resultUnknownError(pairing.endpoint)
            return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } }
          }
          return failureFrom(outcome.error, aliasSafe(request.device))
        }
        const value = outcome.value
        return { ok: true as const, device: alias, path, ...value }
      } catch (error) {
        const old = oldHostApprovalFailure(error)
        if (old !== undefined) return old
        if (pairing !== undefined && isStickPairing(pairing) && isTransportFailure(error)) {
          const unknown = resultUnknownError(pairing.endpoint)
          return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } }
        }
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })

  ctx.tools.register({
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

  ctx.tools.register({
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

  ctx.tools.register({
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

  ctx.tools.register({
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
        const value = await client.callNamespace<Record<string, unknown>>('peer.exec', 'sysinfo', {})
        return { ok: true as const, device: alias, ...value }
      } catch (error) {
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })
}

function aliasSafe(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function renderFailure(error: ToolFailure['error'] | undefined): string {
  if (error === undefined) return 'peer.exec call failed'
  return `${error.code}: ${error.message}${error.endpoint === undefined ? '' : ` (${error.endpoint})`}`
}
