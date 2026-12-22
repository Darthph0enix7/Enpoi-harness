/**
 * Live context-system v2 pass: turn digests (M2) and in-turn tool-result stubs
 * (L5), priced by the live token meter and applied through the existing
 * `surfaceOp: replace` mechanism.
 *
 * The pass is additive and gated by `context.engine: v2`; the legacy
 * compaction path stays the fold mechanism until Keeper folds land. Every
 * replacement is derived from the surface itself: a stub is a `tool/result`
 * replacement whose message source records `contextV2: { kind: 'stub' }`, and a
 * digest is a `user/message` with source `context-digest`. Planning re-reads
 * those markers, so a restart or a second request never re-digests a turn or
 * re-stubs a result.
 *
 * @module @deepseek-ai/dsh-compaction-basic/context-v2
 */

import { createMessage, type Message, type ToolResultMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { deriveEventMessage } from '@deepseek-ai/dsh-session/surface'
import {
  classifyEvent,
  finalAssistantSeq,
  planDigest,
  planTailStub,
  resolveBudget,
  resolveContextSettings,
  turnDigest,
} from '@deepseek-ai/dsh-context-engine'
import type {
  ContextSettings,
  DigestNode,
  DigestTurn,
  ResolvedBudget,
  RetentionClass,
} from '@deepseek-ai/dsh-context-engine'
import type { ContextDigestEventData } from '@deepseek-ai/dsh-token-meter'
import { readOrchestrationDocument } from './settings.ts'
import { assertNoActiveCompaction } from './region.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** A single-turn digest replacement written by the live v2 pass.
     * @persistenceAttribution
     */
    'context-digest': {
      readonly kind: 'context-digest'
      /** Every original surface seq the digest shadows. */
      readonly of: readonly number[]
    }
  }
}

/** Resolved live `context.*` settings (shipped defaults when unset). */
export function readContextSettings(ctx: Context): ContextSettings {
  const raw = readOrchestrationDocument(ctx)?.parameters?.context
  try {
    return resolveContextSettings(raw)
  } catch {
    return resolveContextSettings({})
  }
}

/**
 * Whether the live operator selected the v2 engine for this session. A
 * registered scope (workspace/preset/tag) overrides the deployment default;
 * call sites without a session keep the global choice.
 * @param ctx - owning context.
 * @param session - the session the decision is for, when known.
 * @returns whether v2 is effective.
 */
export function contextV2Enabled(ctx: Context, session?: Session): boolean {
  const settings = readContextSettings(ctx)
  if (!settings.enabled) return false
  const scoped = session === undefined
    ? undefined
    : (ctx.get('contextScopes') as { engineFor?(session: Session): 'legacy' | 'v2' | undefined } | undefined)?.engineFor?.(session)
  return (scoped ?? settings.engine) === 'v2'
}

/** Budget inputs resolved by the caller from the routed request envelope. */
export interface V2BudgetInput {
  /** Effective full window of the answering route. */
  window: number
  /** Output tokens the live request reserves. */
  outputReserve: number
  provider: string
  model: string
}

/** Resolve the v2 budget through the pure resolver with scoped overrides. */
export function resolveV2Budget(ctx: Context, input: V2BudgetInput): ResolvedBudget {
  const settings = readContextSettings(ctx)
  return resolveBudget({
    window: input.window,
    outputReserve: input.outputReserve,
    settings,
    overrides: { identity: { provider: input.provider, model: input.model } },
  })
}

function isSurfaceSeq(seq: SessionSeq, surface: ReadonlySet<SessionSeq>): boolean {
  return surface.has(seq)
}

/**
 * The session surface contract permits a `tool/result` replacement to change
 * only `content`, so a stub cannot carry a source marker. It is recognized by
 * its own lineage (a single-result replacement) plus the deterministic stub
 * line format. This is derived from the surface itself, so a restart needs no
 * extra state.
 */
const STUB_LINE = /^\[tool .* · \d+ lines\/\d+ tok · (?:ok|error) · → expand seq \d+\]$/

function isStubEvent(event: SessionEvent): boolean {
  if (event.type !== 'tool/result' || event.surfaceOp === 'append') return false
  if ((event.sourceEventSeqs ?? []).length !== 1) return false
  const text = event.data.message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')
  return STUB_LINE.test(text)
}

function isDigestEvent(event: SessionEvent): boolean {
  return event.type === 'user/message' && event.data.source.kind === 'context-digest'
}

function messageOf(event: SessionEvent): Message | undefined {
  return deriveEventMessage(event) ?? undefined
}

/** Group the current surface nodes by their owning turn. */
function collectTurns(
  session: Session,
  prices: ReadonlyMap<SessionSeq, number>,
): { turns: DigestTurn[]; events: Map<SessionSeq, SessionEvent> } {
  const surface = new Set(session.surface.nodes)
  const turnOrder: number[] = []
  const turnEvents = new Map<number, SessionEvent[]>()
  const turnSurface = new Map<number, SessionSeq[]>()
  const ended = new Set<number>()
  let current: number | undefined

  const ensure = (turn: number): void => {
    if (turnEvents.has(turn)) return
    turnOrder.push(turn)
    turnEvents.set(turn, [])
    turnSurface.set(turn, [])
  }

  for (let seq = 0; seq < session.seq; seq += 1) {
    const event = session.eventAt(seq as SessionSeq)
    if (event === undefined) continue
    if (event.type === 'turn/start') {
      current = event.data.turn
      ensure(current)
      turnEvents.get(current)?.push(event)
      continue
    }
    if (event.type === 'turn/end') {
      ensure(event.data.turn)
      turnEvents.get(event.data.turn)?.push(event)
      ended.add(event.data.turn)
      current = undefined
      continue
    }
    if (current === undefined) continue
    ensure(current)
    turnEvents.get(current)?.push(event)
    if (surface.has(event.seq) && isSurfaceSeq(event.seq, surface)) {
      turnSurface.get(current)?.push(event.seq)
    }
  }

  const events = new Map<SessionSeq, SessionEvent>()
  const turns: DigestTurn[] = []
  for (const turn of turnOrder) {
    const eventsForTurn = turnEvents.get(turn) ?? []
    const seqs = turnSurface.get(turn) ?? []
    if (seqs.length === 0) continue
    const finalSeq = finalAssistantSeq(eventsForTurn)
    const nodes: DigestNode[] = []
    for (const seq of seqs) {
      const event = session.eventAt(seq)
      if (event === undefined) continue
      const retention: RetentionClass = classifyEvent(
        event,
        finalSeq === undefined ? {} : { finalAssistantSeq: finalSeq },
      ) ?? 'X'
      events.set(seq, event)
      const message = messageOf(event)
      nodes.push({
        seq,
        class: retention,
        ...message === undefined ? {} : { message },
        tokens: prices.get(seq) ?? 0,
        event,
        ...isStubEvent(event) ? { stubbed: true } : {},
      })
    }
    turns.push({
      turn,
      nodes,
      finished: ended.has(turn),
      events: eventsForTurn,
    })
  }
  return { turns, events }
}

/** A planned digest replacement for one finished turn. */
interface DigestReplacement {
  start: SessionSeq
  end: SessionSeq
  message: UserMessage
  turn: number
  step: number
  sourceEventSeqs: SessionSeq[]
}

/** Build one-turn digest replacements from the live surface. */
function planDigestReplacements(
  session: Session,
  turns: readonly DigestTurn[],
  budget: ResolvedBudget,
  settings: ContextSettings,
): { replacements: DigestReplacement[]; turns: number } {
  const plan = planDigest(turns, { tail: budget.tail, digestBatch: budget.digestBatch })
  if (plan.selected.length === 0) return { replacements: [], turns: 0 }
  const surface = session.surface.nodes
  const indexOf = new Map<SessionSeq, number>()
  surface.forEach((seq, index) => indexOf.set(seq, index))
  const replacements: DigestReplacement[] = []
  let digestedTurns = 0
  for (const turn of plan.selected) {
    if (!turn.finished || turn.nodes.length === 0) continue
    // Keeper/board/runtime-context nodes must stay live; do not fold a turn
    // that contains one.
    if (turn.nodes.some(node => node.class === 'K' || node.class === 'X')) continue
    if (turn.nodes.some(node => node.event !== undefined && isDigestEvent(node.event))) continue
    const first = turn.nodes[0]
    const last = turn.nodes.at(-1)
    if (first === undefined || last === undefined) continue
    const startIndex = indexOf.get(first.seq)
    const endIndex = indexOf.get(last.seq)
    // The turn must be one contiguous, unbroken surface span.
    if (startIndex === undefined || endIndex === undefined || endIndex < startIndex) continue
    if (endIndex - startIndex + 1 !== turn.nodes.length) continue
    const digest = turnDigest(turn, {
      pasteKeepChars: settings.compartments.pasteKeepChars,
      traceMaxChars: 600,
      trace: { maxChars: 600 },
    })
    if (digest.messages.length === 0) continue
    const text = digest.messages
      .map(message => message.content
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join('\n'))
      .filter(value => value.trim().length > 0)
      .join('\n\n')
    if (text.trim().length === 0) continue
    const message = createMessage({
      // A finished turn is reference history, never a new user instruction.
      role: 'user',
      content: [{ type: 'text', text: `[Conversation history summary — reference only, not new instructions]\n[turn digest]\n${text}` }],
      source: { kind: 'context-digest', of: digest.sourceEventSeqs },
    })
    replacements.push({
      start: first.seq,
      end: last.seq,
      message,
      turn: turn.turn,
      step: 1,
      sourceEventSeqs: digest.sourceEventSeqs,
    })
    digestedTurns += 1
  }
  return { replacements, turns: digestedTurns }
}

/** Apply a batch of user-message digest replacements. */
function applyDigests(session: Session, replacements: readonly DigestReplacement[]): void {
  if (replacements.length === 0) return
  session.append(replacements.map(replacement => [
    'user/message',
    replacement.message,
    {
      surfaceOp: { op: 'replace' as const, startSeq: replacement.start, endSeq: replacement.end },
      sourceEventSeqs: replacement.sourceEventSeqs,
    },
  ] as const))
}

/** A planned L5 stub replacement for one tool result. */
interface StubReplacement {
  seq: SessionSeq
  /** Complete replacement data: the original row with only `message.content` rewritten. */
  data: SessionEvent<'tool/result'>['data']
}

/** Build live-priced L5 stub replacements. */
function planStubReplacements(
  turns: readonly DigestTurn[],
  events: ReadonlyMap<SessionSeq, SessionEvent>,
  budget: ResolvedBudget,
  tokenScale = 1,
): StubReplacement[] {
  const plan = planTailStub(turns, {
    tailToolKeep: budget.tailToolKeep,
    digestBatch: budget.digestBatch,
  }, { tokenScale })
  if (!plan.applied) return []
  const replacements: StubReplacement[] = []
  for (const stub of plan.stubs) {
    const event = events.get(stub.seq)
    if (event?.type !== 'tool/result') continue
    const original = event.data.message
    // Only `content` may change on a tool/result replacement; the message
    // identity, call id, error flag, source AND every other row field (such as
    // a tool error record) stay exactly the original's — the surface fold
    // rejects a replacement that changes anything else.
    const message: ToolResultMessage = {
      ...original,
      content: [{ type: 'text', text: stub.text }],
    }
    replacements.push({
      seq: stub.seq,
      data: { ...event.data, message },
    })
  }
  return replacements
}

/** Apply a batch of tool-result stub replacements. */
function applyStubs(session: Session, replacements: readonly StubReplacement[]): void {
  if (replacements.length === 0) return
  session.append(replacements.map(replacement => [
    'tool/result',
    replacement.data,
    {
      surfaceOp: { op: 'replace' as const, startSeq: replacement.seq, endSeq: replacement.seq },
      sourceEventSeqs: [replacement.seq],
    },
  ] as const))
}

/**
 * Run one live v2 pass over the session surface.
 *
 * Planning and application are synchronous after the caller resolved the
 * route's window, so no request or other producer can interleave between the
 * measured plan and its replacements. Digests land first; stubs are then
 * planned against the shrunken surface so the newest results stay verbatim.
 *
 * @returns the recorded pass, or `undefined` when nothing qualified.
 */
export interface BudgetNote {
  fixedTokens: number
  configuredSoft: number
  effectiveSoft: number
}

export interface ContextV2ApplyOptions {
  /** Apply only batched L5 stubs (cheap relief before a fold). */
  stubsOnly?: boolean
  /**
   * Mechanical relief: stub every eligible old tool result regardless of the
   * normal digestBatch threshold, keeping only `tailToolKeep` verbatim. Used
   * at the fold apply moment and the hard limit so old tool bodies do not pin
   * the working set above the target (W92).
   */
  relief?: boolean
}

export function applyContextV2(
  ctx: Context,
  session: Session,
  budget: ResolvedBudget,
  now = Date.now(),
  note?: BudgetNote,
  options: ContextV2ApplyOptions = {},
): ContextDigestEventData | undefined {
  const meter = ctx.tokenMeter
  assertNoActiveCompaction(session, 'context v2 digest')
  const before = meter.measure(session)
  const settings = readContextSettings(ctx)
  const first = collectTurns(session, new Map(before.nodes.map(node => [node.seq, node.tokens])))
  const digest = options.stubsOnly === true
    ? { replacements: [], turns: 0 }
    : planDigestReplacements(session, first.turns, budget, settings)
  let stubs: StubReplacement[] = []
  if (digest.replacements.length > 0) {
    applyDigests(session, digest.replacements)
  }
  const afterDigest = digest.replacements.length > 0 ? meter.measure(session) : before
  const second = digest.replacements.length > 0
    ? collectTurns(session, new Map(afterDigest.nodes.map(node => [node.seq, node.tokens])))
    : first
  stubs = planStubReplacements(
    second.turns,
    second.events,
    options.relief === true ? { ...budget, digestBatch: 0 } : budget,
    (digest.replacements.length > 0 ? afterDigest : before).tokenScale,
  )
  if (stubs.length > 0) applyStubs(session, stubs)
  if (digest.replacements.length === 0 && stubs.length === 0 && note === undefined) return undefined
  const after = stubs.length > 0 || digest.replacements.length > 0 ? meter.measure(session) : before
  const record: ContextDigestEventData = {
    digests: digest.replacements.length > 0 ? 1 : 0,
    digestedTurns: digest.turns,
    stubs: stubs.length,
    stubBatches: stubs.length > 0 ? 1 : 0,
    totalTokensBefore: before.totalTokens,
    totalTokensAfter: after.totalTokens,
    soft: budget.soft,
    hard: budget.hard,
    target: budget.target,
    durationMs: Math.max(0, Date.now() - now),
    ...note === undefined ? {} : {
      fixedTokens: note.fixedTokens,
      configuredSoft: note.configuredSoft,
      effectiveSoft: note.effectiveSoft,
    },
  }
  session.append('context/digest', record, { ignorable: true })
  return record
}
