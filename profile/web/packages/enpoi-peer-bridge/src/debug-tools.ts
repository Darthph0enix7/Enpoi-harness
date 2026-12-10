/**
 * dsh-enpoi-peer-bridge — the `peer_debug` caller tool (doc 69 §9.1, Mode C).
 *
 * One compact, model-friendly read across a paired `debug` host:
 * `what: 'digest'` (one-call Session digest), `'snapshot'` (what the model was
 * sent; bodies only on a user-owned debug pair), `'diagnostics'` (the target's
 * incident store), and `'child'` (a bounded prefix of a descendant's own
 * stream, exposure-filtered on the host like `peer.follow`).
 *
 * This module is intentionally separate from `index.ts`: `registerTools` adds
 * one call to {@link registerPeerDebugTool}, keeping the bridge's edit surface
 * minimal while the debug logic stays self-contained.
 *
 * @module dsh-enpoi-peer-bridge/debug-tools
 */

import type { Context } from '@deepseek-ai/cordis'
import { PeerBridgeError, PeerClient, type PeerFollowFrame } from './peer-client.js'
import type { DialablePairing, PairingDocument } from './pairings.js'
import { defaultPairingsPath, dialAlias, loadCallerPairing } from './pairings.js'

/** One failure value the tool returns instead of throwing into the model turn. */
interface ToolFailure {
  readonly ok: false
  readonly error: { readonly code: string; readonly message: string; readonly endpoint?: string; readonly hint?: string }
}

/** Configuration the debug tool needs from the bridge config. */
export interface PeerDebugToolConfig {
  readonly pairingsPath?: string
  readonly device?: string
  readonly participantName?: string
  readonly maxReconnects?: number
}

/** Carrier seams for tests. */
export interface PeerDebugToolDeps {
  readonly fetch?: typeof fetch
  readonly webSocket?: (url: string) => import('./peer-client.js').PeerWebSocket
}

const WHAT = ['digest', 'snapshot', 'diagnostics', 'child'] as const
type What = typeof WHAT[number]

/** Child streams are read as a bounded prefix, never an unbounded live tail. */
const CHILD_EVENT_LIMIT = 40
const CHILD_DEADLINE_MS = 8_000
const PREVIEW_CHARS = 300

const DESCRIPTION = [
  'Debug a paired device\'s session (doc 69 §9.1; requires Debug access on that device). `what`:',
  '\'digest\' returns the execution latch, model/chain, recent tool calls (with sizes), injection index,',
  'subagent tree, failures, usage, and compaction; \'snapshot\' returns what the model was last sent',
  '(bodies only when includeBodies AND the pair is user-owned, redacted always); \'diagnostics\' returns the',
  'target incident store (list + patterns); \'child\' follows a descendant subagent\'s own stream and returns',
  'a bounded prefix. A pair without debug access is refused with a structured peer/forbidden reason, naming the switch. Read-only.',
].join(' ')

/**
 * Register the `peer_debug` tool.
 * @param ctx - context providing `tools`.
 * @param config - resolved bridge configuration.
 * @param deps - carrier replacements for tests.
 */
export function registerPeerDebugTool(ctx: Context, config: PeerDebugToolConfig, deps: PeerDebugToolDeps = {}): void {
  const pairingsPath = config.pairingsPath ?? defaultPairingsPath()
  ctx.tools.register({
    name: 'peer_debug',
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: 'Pairing alias from the caller-role entries in the pairings document.' },
        what: { type: 'string', enum: [...WHAT], description: 'Which debug read to perform (default digest).' },
        sessionId: { type: 'string', description: 'Session to inspect; defaults to the alias binding / pinned remoteSessionId.' },
        childId: { type: 'string', description: 'Required with what=\'child\': the descendant subagent Session id to follow.' },
        recentTools: { type: 'number', description: 'Digest recent tool calls (0..50, default 10).' },
        includeBodies: { type: 'boolean', description: 'HEAVY + SECRET-BEARING: request the captured system prompt/tool schemas/message bodies. Only honored on a user-owned debug pair; redacted always.' },
        since: { type: 'number', description: 'Diagnostics: only incidents at or after this epoch-ms.' },
        limit: { type: 'number', description: 'Diagnostics: max rows (1..500, default 50).' },
        maxMessages: { type: 'number', description: 'Child stream: opening message window.' },
      },
      required: ['alias'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          alias: { type: 'string' },
          device: { type: 'string' },
          what: { type: 'string' },
          note: { type: 'string' },
          error: {
            type: 'object',
            additionalProperties: false,
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              endpoint: { type: 'string' },
              hint: { type: 'string' },
            },
            required: ['code', 'message'],
          },
          digest: { type: 'object', additionalProperties: true },
          snapshot: { type: 'object', additionalProperties: true },
          diagnostics: { type: 'object', additionalProperties: true },
          child: { type: 'object', additionalProperties: true },
        },
        required: ['ok'],
      },
      render: (_args, value) => [{ type: 'text', text: renderPeerDebug(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args: unknown): Promise<unknown> {
      const request = narrow(args)
      const alias = typeof request.alias === 'string' && request.alias !== '' ? request.alias : undefined
      if (alias === undefined) return badRequest('alias must be a non-empty string')
      const what = (WHAT as readonly string[]).includes(String(request.what)) ? request.what as What : 'digest'
      let entry: { readonly pairing: DialablePairing; readonly document: PairingDocument }
      try {
        entry = loadCallerPairing(pairingsPath, alias)
      } catch (error) {
        return failureFrom(error, '')
      }
      const { pairing } = entry
      const client = makeClient(pairing, config, deps)
      const sessionId = typeof request.sessionId === 'string' && request.sessionId !== '' ? request.sessionId : undefined
      const target = sessionId !== undefined
        ? { kind: 'session' as const, sessionId }
        : pairing.remoteSessionId !== undefined
          ? { kind: 'session' as const, sessionId: pairing.remoteSessionId }
          : { kind: 'alias' as const, alias: dialAlias(pairing) }
      try {
        if (what === 'digest') {
          const value = await client.debugDigest({
            target,
            ...(typeof request.recentTools === 'number' ? { recentTools: request.recentTools } : {}),
          })
          return { ok: true, alias, device: pairing.peer, what, note: '', digest: compactDigest(value.digest) }
        }
        if (what === 'snapshot') {
          const value = await client.debugSnapshot({ target, includeBodies: request.includeBodies === true })
          return {
            ok: true,
            alias,
            device: pairing.peer,
            what,
            note: value.bodiesPolicy === 'included'
              ? 'bodies included: secret-bearing; do not echo credentials'
              : value.bodiesPolicy === 'forbidden'
                ? 'bodies refused: includeBodies only applies to a user-owned debug pair'
                : 'snapshot bodies excluded',
            snapshot: value.snapshot,
          }
        }
        if (what === 'diagnostics') {
          const value = await client.debugDiagnostics({
            alias: dialAlias(pairing),
            ...(typeof request.since === 'number' ? { since: request.since } : {}),
            ...(typeof request.limit === 'number' ? { limit: request.limit } : {}),
          })
          return {
            ok: true,
            alias,
            device: pairing.peer,
            what,
            note: '',
            diagnostics: { generatedAt: value.generatedAt, incidents: value.incidents, patterns: value.patterns },
          }
        }
        const childId = typeof request.childId === 'string' && request.childId !== '' ? request.childId : undefined
        if (childId === undefined) return badRequest('what=child requires childId')
        const child = await readChildPrefix(client, {
          target,
          childId,
          ...(typeof request.maxMessages === 'number' ? { maxMessages: request.maxMessages } : {}),
        })
        return { ok: true, alias, device: pairing.peer, what, note: '', child }
      } catch (error) {
        return failureFrom(error, pairing.endpoint)
      }
    },
  })
}

/** Read a bounded prefix of one child's stream and fold it for the model. */
async function readChildPrefix(
  client: PeerClient,
  request: { readonly target: { readonly kind: 'alias'; readonly alias: string } | { readonly kind: 'session'; readonly sessionId: string }; readonly childId: string; readonly maxMessages?: number },
): Promise<Readonly<Record<string, unknown>>> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CHILD_DEADLINE_MS)
  const events: Record<string, unknown>[] = []
  let cursor = 0
  let terminal = 'prefix-limit'
  let targetSessionId = request.childId
  try {
    for await (const frame of client.followDebugChild(request, controller.signal)) {
      if (frame.type === 'snapshot') {
        targetSessionId = frame.target.sessionId
        cursor = frame.cursor
        for (const record of frame.records) events.push(compactEvent(record))
      } else if (frame.type === 'event') {
        cursor = frame.cursor
        events.push(compactEvent(frame.record))
      } else if (frame.type === 'end') {
        terminal = `end:${frame.reason}`
        break
      } else if (frame.type === 'gap') {
        terminal = `gap:${frame.reason}`
        break
      } else if (frame.type === 'assistant-stream') {
        continue
      }
      if (events.length >= CHILD_EVENT_LIMIT) break
    }
  } catch (error) {
    if (controller.signal.aborted) terminal = 'deadline'
    else throw error
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
  return {
    childId: request.childId,
    sessionId: targetSessionId,
    cursor,
    terminal,
    events: events.slice(0, CHILD_EVENT_LIMIT),
    eventCount: events.length,
    truncated: events.length >= CHILD_EVENT_LIMIT,
  }
}

/** One durable child event, bounded for a model-facing result. */
function compactEvent(record: { readonly seq: number; readonly time: number; readonly type: string; readonly data: unknown }): Record<string, unknown> {
  return {
    seq: record.seq,
    time: record.time,
    type: record.type,
    dataPreview: preview(typeof record.data === 'string' ? record.data : JSON.stringify(record.data)),
  }
}

/** Shrink the digest to the fields an orchestrator reads first, bounded. */
function compactDigest(digest: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const state = digest['state'] as Record<string, unknown> | undefined
  const model = digest['model'] as { provider?: string; model?: string; chain?: string } | undefined
  const toolCalls = Array.isArray(digest['recentToolCalls']) ? digest['recentToolCalls'] as readonly Record<string, unknown>[] : []
  const subagents = Array.isArray(digest['subagentTree']) ? digest['subagentTree'] as readonly Record<string, unknown>[] : []
  const injections = Array.isArray(digest['injectionIndex']) ? digest['injectionIndex'] as readonly Record<string, unknown>[] : []
  const failures = Array.isArray(digest['recentFailures']) ? digest['recentFailures'] as readonly Record<string, unknown>[] : []
  return {
    latch: state?.['latch'] ?? digest['latch'] ?? 'unknown',
    since: state?.['since'],
    activeDescendants: state?.['activeDescendants'],
    descendantsExact: state?.['descendantsExact'],
    model: model === undefined ? undefined : `${model.provider ?? '?'}/${model.model ?? '?'}${model.chain === undefined ? '' : ` (${model.chain})`}`,
    lastTurnEnd: state?.['lastTurnEnd'] ?? undefined,
    lastParticipantAction: digest['lastParticipantAction'] ?? undefined,
    pendingInteractions: digest['pendingInteractions'] ?? [],
    recentFailures: failures.slice(0, 5).map(row => ({
      provider: row['provider'], model: row['model'], code: row['code'], message: preview(row['message']),
    })),
    recentToolCalls: toolCalls.slice(0, 10).map(row => ({
      tool: row['tool'], status: row['status'],
      argumentChars: row['argumentChars'], resultChars: row['resultChars'],
      argumentPreview: preview(row['argumentPreview']), resultPreview: preview(row['resultPreview']),
    })),
    injectionIndex: injections.slice(0, 15).map(row => ({ kind: row['kind'], label: row['label'], chars: row['chars'], seq: row['seq'] })),
    subagentTree: subagents.slice(0, 20).map(row => ({
      childSessionId: row['childSessionId'], mode: row['mode'], quiet: row['quiet'], status: row['status'],
      preset: row['preset'], queryPreview: preview(row['queryPreview']),
    })),
    usage: digest['usage'],
    compaction: digest['compaction'],
  }
}

/** Render the tool result as compact text. */
export function renderPeerDebug(value: unknown): string {
  const result = value as {
    ok?: boolean
    alias?: string
    device?: string
    what?: string
    note?: string
    error?: { code: string; message: string } | null
    digest?: Record<string, unknown> | null
    snapshot?: Record<string, unknown> | null
    diagnostics?: Record<string, unknown> | null
    child?: Record<string, unknown> | null
  }
  if (result.ok !== true) {
    return `peer_debug FAILED ${result.error?.code ?? 'unknown'}: ${result.error?.message ?? 'no detail'}`
  }
  const lines: string[] = [`peer_debug ${String(result.alias)} (${String(result.what)}) → ${String(result.device ?? '')}`]
  if (result.note !== undefined && result.note !== '') lines.push(`  ${result.note}`)
  if (result.digest !== undefined && result.digest !== null) {
    const d = result.digest
    lines.push(`  latch=${String(d.latch)} descendants=${String(d.activeDescendants)}${d.descendantsExact === false ? ' (inexact)' : ''} model=${String(d.model ?? '?')}`)
    const tools = (d.recentToolCalls ?? []) as readonly Record<string, unknown>[]
    lines.push(`  recent tools (${String(tools.length)})`)
    for (const tool of tools) {
      lines.push(`    · ${String(tool.tool)} ${String(tool.status)} args=${String(tool.argumentChars ?? '?')} result=${String(tool.resultChars ?? '?')}`)
    }
    const subs = (d.subagentTree ?? []) as readonly Record<string, unknown>[]
    lines.push(`  subagents (${String(subs.length)})`)
    for (const sub of subs) {
      lines.push(`    · ${String(sub.childSessionId)} ${String(sub.mode)} ${String(sub.status)}${sub.preset === undefined ? '' : ` preset=${String(sub.preset)}`}`)
    }
    const failures = (d.recentFailures ?? []) as readonly Record<string, unknown>[]
    if (failures.length > 0) {
      lines.push(`  recent failures (${String(failures.length)})`)
      for (const failure of failures) lines.push(`    · ${String(failure.provider)}/${String(failure.model)} ${String(failure.code)}: ${String(failure.message)}`)
    }
    if (d.usage !== undefined) lines.push(`  usage=${JSON.stringify(d.usage)}`)
    if (d.compaction !== undefined) lines.push(`  compaction=${JSON.stringify(d.compaction)}`)
  }
  if (result.snapshot !== undefined && result.snapshot !== null) {
    const s = result.snapshot
    lines.push(`  snapshot ${String(s.provider ?? '?')}/${String(s.model ?? '?')} bodies=${String(s.bodiesIncluded ?? false)} tools=${Array.isArray(s.tools) ? String((s.tools as unknown[]).length) : '?'} messages=${Array.isArray(s.messages) ? String((s.messages as unknown[]).length) : '?'}`)
  }
  if (result.diagnostics !== undefined && result.diagnostics !== null) {
    const incidents = result.diagnostics.incidents as { items?: unknown[] } | undefined
    const patterns = result.diagnostics.patterns as { items?: unknown[] } | undefined
    lines.push(`  diagnostics incidents=${String(incidents?.items?.length ?? 0)} patterns=${String(patterns?.items?.length ?? 0)}`)
  }
  if (result.child !== undefined && result.child !== null) {
    const c = result.child
    lines.push(`  child ${String(c.childId)} cursor=${String(c.cursor)} events=${String(c.eventCount)} terminal=${String(c.terminal)}`)
    for (const event of (c.events ?? []) as readonly Record<string, unknown>[]) {
      lines.push(`    · #${String(event.seq)} ${String(event.type)} ${String(event.dataPreview ?? '')}`)
    }
  }
  return lines.join('\n')
}

function narrow(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null ? args as Record<string, unknown> : {}
}

function preview(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  const text = value.replaceAll(/\s+/gu, ' ').trim()
  if (text === '') return undefined
  return text.length <= PREVIEW_CHARS ? text : `${text.slice(0, PREVIEW_CHARS - 1)}…`
}

function badRequest(message: string): ToolFailure {
  return { ok: false, error: { code: 'gateway/bad-request', message } }
}

function failureFrom(error: unknown, endpoint: string): ToolFailure {
  if (error instanceof PeerBridgeError) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.code === 'peer/target-unreachable' ? `REMOTE TARGET UNREACHABLE: ${error.endpoint}` : error.message,
        endpoint: error.endpoint,
        ...(error.code === 'peer/forbidden' && error.details.reason === 'exposure'
          ? { hint: 'the pairing control scope is answer-only; ask the owner to set agent access to full' }
          : error.code === 'peer/forbidden' && error.details.reason === 'debug-disabled'
            ? { hint: 'ask the owner to enable Debug access for this device under Connections → device → Advanced' }
            : {}),
      },
    }
  }
  const code = (error as { code?: unknown } | undefined)?.code
  return {
    ok: false,
    error: { code: typeof code === 'string' ? code : 'gateway/internal', message: error instanceof Error ? error.message : String(error), endpoint },
  }
}

/** Build one dialing client from a resolved pairing entry. */
function makeClient(pairing: DialablePairing, config: PeerDebugToolConfig, deps: PeerDebugToolDeps): PeerClient {
  const headers: Record<string, string> = pairing.outboundToken === undefined
    ? {}
    : { authorization: `Bearer ${pairing.outboundToken}` }
  const seal = /^http:/u.test(pairing.endpoint) && pairing.localPairId !== undefined && pairing.sealKey !== undefined
    ? { pairId: pairing.localPairId, sealKey: pairing.sealKey }
    : undefined
  return new PeerClient({
    endpoint: pairing.endpoint,
    ...(pairing.endpoints === undefined ? {} : { endpoints: pairing.endpoints }),
    device: config.device ?? pairing.peer,
    headers,
    ...(seal === undefined ? {} : { seal }),
    ...(config.maxReconnects === undefined ? {} : { maxReconnects: config.maxReconnects }),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    ...(deps.webSocket === undefined ? {} : { webSocket: deps.webSocket }),
  })
}

export type { PeerFollowFrame }
