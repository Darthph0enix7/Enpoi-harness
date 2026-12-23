/**
 * W137 replay harness: runs the frozen old (2.64) and the new fold policy over
 * one real session log and prints before/after tables for 128k, 200k and 1M.
 *
 * Usage: tsx packages/compaction/compaction-basic/scripts/w137-replay.ts <copy.jsonl.zstd>
 * Reads only the supplied copy; never writes the log.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import {
  analyzeTail,
  classifyEvent,
  defaultContextSettings,
  estimateCompartmentTokens,
  planFold,
  raiseBudgetForFixedLayers,
  resolveBudget,
  spanTokens,
  taskUnitCut,
  turnTokens,
  type FoldNode,
  type FoldNodeKind,
  type FoldTurn,
} from '../../context-engine/src/index.ts'
import {
  estimateMessage,
  estimateSystemMessage,
  estimateToolsTokens,
} from '../../../llm/token-meter/src/estimate.ts'
import type { SessionEvent, SessionSeq } from '../../../../core/session/src/index.ts'

interface SimTurn extends FoldTurn {
  /** Original raw events of the turn (recorder facts / cut detection). */
  events: readonly SessionEvent[]
}

interface NodeInput {
  seq: number
  kind: FoldNodeKind
  text: string
  tokens: number
  event: SessionEvent
}

function readLog(path: string): { events: SessionEvent[]; midTurnRewrites: number; rejected: number } {
  const buffer = readFileSync(path)
  const text = path.endsWith('.zstd')
    ? (() => {
      const cli = spawnSync('zstd', ['-dc', path], { maxBuffer: 1024 * 1024 * 1024 })
      return cli.status === 0 ? cli.stdout.toString('utf8') : buffer.toString('utf8')
    })()
    : buffer.toString('utf8')
  const lines = text.split('\n').filter(line => line.trim().length > 0)
  const events: SessionEvent[] = []
  let midTurnRewrites = 0
  let rejected = 0
  let open = false
  for (let index = 1; index < lines.length; index += 1) {
    let event: SessionEvent
    try {
      event = JSON.parse(lines[index]!) as SessionEvent
    } catch {
      rejected += 1
      continue
    }
    events.push(event)
    if (event.type === 'turn/start') open = true
    else if (event.type === 'turn/end') open = false
    else if (open && typeof (event as { surfaceOp?: unknown }).surfaceOp === 'object'
      && (event as { surfaceOp?: { op?: string } }).surfaceOp?.op === 'replace') {
      midTurnRewrites += 1
    }
  }
  return { events, midTurnRewrites, rejected }
}

function textOf(event: SessionEvent): string {
  if (event.type === 'user/message') {
    return event.data.content.map(block => block.type === 'text' ? block.text : '').join('')
  }
  if (event.type === 'assistant/message' || event.type === 'tool/result') {
    return event.data.message.content.map(block => block.type === 'text' ? block.text : '').join('')
  }
  return ''
}

function isOriginalSurfaceNode(event: SessionEvent): boolean {
  const op = (event as { surfaceOp?: unknown }).surfaceOp
  if (typeof op === 'object' && op !== null) return false
  if (event.type === 'user/message') {
    const kind = event.data.source.kind
    return kind === undefined || kind === 'user'
  }
  if (event.type === 'assistant/message') return event.data.message.content.length > 0
  if (event.type === 'tool/result') return true
  return false
}

function extractTurns(events: readonly SessionEvent[]): SimTurn[] {
  const raw: { turn: number; events: SessionEvent[]; nodes: SessionEvent[]; ended: boolean }[] = []
  let cur: { turn: number; events: SessionEvent[]; nodes: SessionEvent[]; ended: boolean } | undefined
  for (const event of events) {
    if (event.type === 'turn/start') {
      cur = { turn: event.data.turn, events: [event], nodes: [], ended: false }
      continue
    }
    if (cur === undefined) continue
    cur.events.push(event)
    if (event.type === 'turn/end') {
      cur.ended = true
      raw.push(cur)
      cur = undefined
      continue
    }
    if (isOriginalSurfaceNode(event)) cur.nodes.push(event)
  }
  if (cur !== undefined) raw.push(cur)

  const turns: SimTurn[] = []
  for (const entry of raw) {
    if (entry.nodes.length === 0) continue
    let finalAssistant: number | undefined
    for (const event of entry.events) {
      if (event.type === 'assistant/message' && textOf(event).trim().length > 0) {
        finalAssistant = Number(event.seq)
      }
    }
    const nodes: FoldNode[] = []
    for (const event of entry.nodes) {
      const message = event.type === 'user/message'
        ? event.data
        : event.data.message
      const kind = classifyEvent(event, finalAssistant === undefined ? {} : { finalAssistantSeq: finalAssistant as SessionSeq }) ?? 'N'
      nodes.push({
        seq: Number(event.seq) as SessionSeq,
        kind,
        text: textOf(event),
        tokens: estimateMessage(message as never),
        event,
      })
    }
    turns.push({
      turn: entry.turn,
      nodes,
      finished: entry.ended,
      events: entry.events,
      startedAt: entry.events[0]?.time,
      endedAt: entry.events[entry.events.length - 1]?.time,
    })
  }
  return turns
}

function fixedLayers(events: readonly SessionEvent[]): { total: number; tools: number; system: number; keeper: number; board: number } {
  let tools = 0
  let system = 0
  let keeper = 0
  let board = 0
  for (const event of events) {
    if (event.type === 'request/header') {
      const header = event.data.header as { tools?: unknown }
      tools = estimateToolsTokens(header as never)
    } else if (event.type === 'system/message') {
      const message = event.data.message
      const source = (message.source ?? {}) as {
        kind?: string
        reset?: boolean
        complete?: boolean
      }
      // A reset/complete system-prompt message is the full current prompt; a
      // delta message (no reset) appends sections to the latest full prompt.
      const fullPrompt = source.kind !== 'system-prompt'
        || source.reset === true || source.complete === true
      if (fullPrompt && message.content.length > 0) {
        system = estimateSystemMessage(message as never)
      }
    } else if (event.type === 'context/keeper-block') {
      keeper = Math.ceil(event.data.version.body.length / 4)
    } else if (event.type === 'context/board') {
      board = Math.ceil(event.data.version.text.length / 4)
    }
  }
  return { total: tools + system + keeper + board, tools, system, keeper, board }
}

/* ------------------------------------------------------------------ */
/* Frozen old (2.64) pure policy                                       */
/* ------------------------------------------------------------------ */

function oldTailStartIndex(surface: readonly FoldTurn[], tail: number): number {
  let accumulated = 0
  let index = surface.length
  while (index > 0) {
    const turn = surface[index - 1]
    if (turn === undefined) break
    const tokens = turnTokens(turn)
    if (accumulated + tokens > tail && accumulated > 0) break
    accumulated += tokens
    index -= 1
    if (accumulated >= tail) break
  }
  return index
}

function oldEstimate(turns: readonly FoldTurn[], options: { detReportChars?: number; pasteKeepChars?: number }): number {
  const reportChars = options.detReportChars ?? 800
  const titleMax = 80
  let tokens = Math.ceil(titleMax / 4) + 40 + Math.ceil(800 * 0.6)
  for (const turn of turns) {
    if (turn.traceLine !== undefined) tokens += Math.ceil(turn.traceLine.length / 4)
    for (const node of turn.nodes) {
      switch (node.kind) {
        case 'U': tokens += Math.ceil(Math.min(node.text.length, options.pasteKeepChars ?? 2_000) / 4) + 24; break
        case 'R':
        case 'S': tokens += Math.ceil(Math.min(node.text.length, reportChars) / 4) + 24; break
        case 'E': tokens += node.tokens + 8; break
        case 'trace': tokens += node.tokens; break
        default: break
      }
    }
  }
  return Math.max(1, Math.ceil(tokens))
}

function oldPlanFold(
  surface: readonly FoldTurn[],
  budget: { target: number; tail: number; overheadTokens: number; detReportChars: number; pasteKeepChars: number },
) {
  const overhead = Math.max(0, Math.round(budget.overheadTokens))
  const totalTokens = spanTokens(surface) + overhead
  const l5Start = oldTailStartIndex(surface, budget.tail)
  const l4 = surface.slice(0, l5Start).filter(turn => turn.finished)
  const l4Tokens = spanTokens(l4)
  if (totalTokens <= budget.target) return undefined
  if (l4.length === 0) return undefined
  const options = { detReportChars: budget.detReportChars, pasteKeepChars: budget.pasteKeepChars }
  let needed = l4.length
  let reached = false
  for (let count = 1; count <= l4.length; count += 1) {
    const prefix = l4.slice(0, count)
    const raw = spanTokens(prefix)
    const projected = oldEstimate(prefix, options)
    if (totalTokens - raw + projected <= budget.target) { needed = count; reached = true; break }
  }
  let cutIndex = needed
  let cut: ReturnType<typeof taskUnitCut>
  for (let index = needed - 1; index < l4.length; index += 1) {
    const turn = l4[index]
    if (turn === undefined) continue
    const kind = taskUnitCut(turn, l4[index - 1])
    if (kind !== undefined) { cutIndex = index + 1; cut = kind; break }
  }
  let turns = l4.slice(0, cutIndex)
  let rawTokens = spanTokens(turns)
  let projected = oldEstimate(turns, options)
  if (!reached && projected > 0 && totalTokens - rawTokens + projected > budget.target) {
    const tailTurns = surface.slice(l5Start).filter(turn => turn.finished)
    for (const tailTurn of tailTurns) {
      const candidate = [...turns, tailTurn]
      const nextRaw = spanTokens(candidate)
      const nextProjected = oldEstimate(candidate, options)
      turns = candidate; rawTokens = nextRaw; projected = nextProjected
      if (totalTokens - rawTokens + projected <= budget.target) break
    }
  }
  if (turns.length === 0) return undefined
  return {
    turns,
    seqs: turns.flatMap(turn => turn.nodes.map(node => node.seq)),
    rawTokens,
    projectedTokens: projected,
    projectedWorkingSet: Math.max(0, totalTokens - rawTokens + projected),
    cut,
  }
}

function oldRaise(budget: ReturnType<typeof resolveBudget>, fixedTokens: number, minWorkingTokens: number) {
  const fixed = Math.max(0, Math.round(fixedTokens))
  const working = Math.max(1, Math.round(minWorkingTokens))
  const floor = fixed + working
  const soft = Math.max(budget.soft, floor)
  const hard = Math.max(budget.hard, soft + Math.max(0, budget.hard - budget.soft))
  const target = Math.max(budget.target, fixed)
  return { budget: { ...budget, soft, hard, target }, soft, hard, target }
}

/* ------------------------------------------------------------------ */
/* Shared apply helpers                                                */
/* ------------------------------------------------------------------ */

function rawTurnForSeqs(surface: readonly FoldTurn[], seqs: readonly number[]): FoldTurn[] {
  const wanted = new Set(seqs.map(Number))
  const out: FoldTurn[] = []
  for (const turn of surface) {
    const nodes = turn.nodes.filter(node => wanted.has(Number(node.seq)))
    if (nodes.length === turn.nodes.length) { out.push(turn); continue }
    if (nodes.length === 0) continue
    out.push({ ...turn, nodes, finished: true })
  }
  return out
}

interface Metrics {
  folds: number
  frees: number[]
  planned: number[]
  reached: number
  belowSoft: number
  maxProtectedTail: number
  softFolds: number
  hardFolds: number
  softReached: number
  softBelow: number
  retainedTurns: number[]
  retainedTokens: number[]
  tailOnly: number
  tailUnderHalf: number
  tailUnderHalfOversized: number
  tailUnderHalfShort: number
  promptBefore: number[]
  peakPrompt: number
}

function emptyMetrics(): Metrics {
  return {
    folds: 0, frees: [], planned: [], reached: 0, belowSoft: 0,
    maxProtectedTail: 0, softFolds: 0, hardFolds: 0, softReached: 0, softBelow: 0,
    retainedTurns: [], retainedTokens: [], tailOnly: 0,
    tailUnderHalf: 0, tailUnderHalfOversized: 0, tailUnderHalfShort: 0,
    promptBefore: [], peakPrompt: 0,
  }
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
    : sorted[mid]!
}

function fmt(metrics: Metrics): string {
  const avg = (values: number[]) => values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length
  const ratio = (part: number) => metrics.folds === 0 ? 0 : part / metrics.folds
  return [
    `folds=${String(metrics.folds)}`,
    `avgFreed=${String(Math.round(avg(metrics.frees)))}`,
    `medFreed=${String(median(metrics.frees))}`,
    `minFreed=${String(metrics.frees.length === 0 ? 0 : Math.round(Math.min(...metrics.frees)))}`,
    `avgPlanned=${String(Math.round(avg(metrics.planned)))}`,
    `avgPredicted/Actual=${avg(metrics.frees) === 0 ? '0' : (avg(metrics.planned) / avg(metrics.frees)).toFixed(2)}`,
    `target=${(ratio(metrics.reached) * 100).toFixed(0)}%`,
    `belowSoft=${(ratio(metrics.belowSoft) * 100).toFixed(0)}%`,
    `soft=${String(metrics.softFolds)} hard=${String(metrics.hardFolds)}`,
    `softTarget=${metrics.softFolds === 0 ? '0' : ((metrics.softReached / metrics.softFolds) * 100).toFixed(0)}%`,
    `softBelow=${metrics.softFolds === 0 ? '0' : ((metrics.softBelow / metrics.softFolds) * 100).toFixed(0)}%`,
    `maxProtectedTail=${String(metrics.maxProtectedTail)}`,
    `retainedTurns avg=${String(Math.round(avg(metrics.retainedTurns)))} med=${String(median(metrics.retainedTurns))} min=${String(metrics.retainedTurns.length === 0 ? 0 : Math.min(...metrics.retainedTurns))} max=${String(metrics.retainedTurns.length === 0 ? 0 : Math.max(...metrics.retainedTurns))}`,
    `retainedTokens avg=${String(Math.round(avg(metrics.retainedTokens)))} med=${String(median(metrics.retainedTokens))} min=${String(metrics.retainedTokens.length === 0 ? 0 : Math.min(...metrics.retainedTokens))} max=${String(metrics.retainedTokens.length === 0 ? 0 : Math.max(...metrics.retainedTokens))}`,
    `tailOnly=${(ratio(metrics.tailOnly) * 100).toFixed(0)}%`,
    `tailUnderHalf=${String(metrics.tailUnderHalf)} (oversized=${String(metrics.tailUnderHalfOversized)}, short=${String(metrics.tailUnderHalfShort)})`,
    `promptAvg=${String(Math.round(avg(metrics.promptBefore)))} promptPeak=${String(metrics.peakPrompt)}`,
  ].join(' ')
}

interface WindowResult { window: number; budget: ReturnType<typeof resolveBudget>; old: Metrics; fresh: Metrics }

function scaleSurface(surface: readonly SimTurn[], scale: number): SimTurn[] {
  return surface.map(turn => ({
    ...turn,
    nodes: turn.nodes.map(node => ({
      ...node,
      tokens: Math.max(0, Math.round(node.tokens * scale)),
    })),
  }))
}

function scaledNodeSum(surface: readonly FoldTurn[], ratio: number): number {
  let total = 0
  for (const turn of surface) {
    for (const node of turn.nodes) total += Math.round(node.tokens * ratio)
  }
  return total
}

function applyFold(
  surface: SimTurn[],
  seqs: readonly number[],
  rawCompartmentTokens: number,
  nextSeq: { value: number },
  compartments: Set<number>,
): SimTurn[] {
  const wanted = new Set(seqs.map(Number))
  const result: SimTurn[] = []
  let inserted = false
  for (const turn of surface) {
    const kept = turn.nodes.filter(node => !wanted.has(Number(node.seq)))
    if (kept.length === turn.nodes.length) { result.push(turn); continue }
    if (!inserted) {
      const seq = nextSeq.value++ as SessionSeq
      compartments.add(Number(seq))
      result.push({
        turn: turn.turn,
        finished: true,
        nodes: [{
          seq,
          kind: 'S',
          text: '[context compartment]',
          tokens: rawCompartmentTokens,
        }],
        events: [],
      })
      inserted = true
    }
    if (kept.length > 0) result.push({ ...turn, nodes: kept, finished: true })
  }
  return result
}

function retainedRaw(surface: readonly SimTurn[], compartments: ReadonlySet<number>): { turns: number; tokens: number } {
  let turns = 0
  let tokens = 0
  for (const turn of surface) {
    let hasRaw = false
    for (const node of turn.nodes) {
      if (compartments.has(Number(node.seq))) continue
      hasRaw = true
      tokens += node.tokens
    }
    if (hasRaw) turns += 1
  }
  return { turns, tokens }
}

function simulateWindow(
  original: readonly SimTurn[],
  window: number,
  fixedRaw: number,
  ratio: number,
  settings: ReturnType<typeof defaultContextSettings>,
  mode: 'old' | 'fresh',
): WindowResult {
  const budget = resolveBudget({ window, outputReserve: Math.round(window * 0.08), settings })
  const options = {
    detReportChars: settings.compartments.detReportChars,
    pasteKeepChars: settings.compartments.pasteKeepChars,
    factsTokens: settings.compartments.factsTokens,
  }
  const exactOptions = { ...options, tokenScale: 1 }
  const surface: SimTurn[] = []
  const compartments = new Set<number>()
  const stubbed = new Set<number>()
  const nextSeq = { value: Math.max(...original.flatMap(turn => turn.nodes.map(node => Number(node.seq)))) + 1_000_000 }
  const fixedScaled = Math.round(fixedRaw * ratio)
  let providerTokens = 0
  let lastFoldTurn: number | undefined
  let skipBelow: number | undefined
  const metrics = emptyMetrics()
  const refreshProvider = (): number => {
    providerTokens = fixedScaled + scaledNodeSum(surface, ratio)
    return providerTokens
  }
  const recordFold = (
    hard: boolean,
    plannedFreed: number,
    actualFreed: number,
    target: number,
    soft: number,
    protectedTail: number,
    promptBefore: number,
  ): void => {
    metrics.folds += 1
    metrics.promptBefore.push(promptBefore)
    if (hard) metrics.hardFolds += 1
    else metrics.softFolds += 1
    metrics.frees.push(actualFreed)
    metrics.planned.push(plannedFreed)
    const reached = providerTokens <= target
    const below = providerTokens < soft
    if (reached) { metrics.reached += 1; if (!hard) metrics.softReached += 1 }
    if (below) { metrics.belowSoft += 1; if (!hard) metrics.softBelow += 1 }
    const kept = retainedRaw(surface, compartments)
    metrics.retainedTurns.push(kept.turns)
    metrics.retainedTokens.push(kept.tokens)
    if (kept.tokens <= protectedTail) metrics.tailOnly += 1
  }
  const recordTail = (analysis: ReturnType<typeof analyzeTail>): void => {
    if (!analysis.tailBelowHalf) return
    metrics.tailUnderHalf += 1
    if (analysis.tailBelowHalfReason === 'oversized-unit') metrics.tailUnderHalfOversized += 1
    else metrics.tailUnderHalfShort += 1
  }
  // Mechanical L5 stub relief at the hard limit (same rule for old and new):
  // stub every old successful tool result beyond the newest tailToolKeep.
  const applyStubRelief = (): boolean => {
    const candidates: { turn: SimTurn; node: FoldNode }[] = []
    for (const turn of surface) {
      for (const node of turn.nodes) {
        if (compartments.has(Number(node.seq)) || stubbed.has(Number(node.seq))) continue
        if (node.event?.type !== 'tool/result') continue
        candidates.push({ turn, node })
      }
    }
    const keep = Math.max(0, Math.floor(budget.tailToolKeep))
    const eligible = candidates.slice(0, Math.max(0, candidates.length - keep))
    let changed = false
    for (const { node } of eligible) {
      const stubTokens = 60
      if (node.tokens <= stubTokens) continue
      node.tokens = stubTokens
      node.text = '[tool result stubbed]'
      stubbed.add(Number(node.seq))
      changed = true
    }
    return changed
  }
  const applyPlan = (spans: readonly { seqs: readonly number[]; compartmentRaw: number }[]): void => {
    for (const span of spans) {
      const wanted = new Set(span.seqs.map(Number))
      const firstTurnIndex = surface.findIndex(turn => turn.nodes.some(node => wanted.has(Number(node.seq))))
      if (firstTurnIndex < 0) continue
      for (const turn of surface) {
        const kept = turn.nodes.filter(node => !wanted.has(Number(node.seq)))
        if (kept.length !== turn.nodes.length) {
          turn.nodes = kept
        }
      }
      const seq = nextSeq.value++ as SessionSeq
      compartments.add(Number(seq))
      const node: FoldNode = {
        seq, kind: 'S', text: '[context compartment]', tokens: span.compartmentRaw,
      }
      const host = surface[firstTurnIndex]
      if (host === undefined) continue
      host.nodes = [...host.nodes, node]
    }
  }
  const rawTurnForSeqs = (seqs: readonly number[]): FoldTurn[] => {
    const wanted = new Set(seqs.map(Number))
    const out: FoldTurn[] = []
    for (const turn of surface) {
      const nodes = turn.nodes.filter(node => wanted.has(Number(node.seq)))
      if (nodes.length === turn.nodes.length && nodes.length > 0) { out.push(turn); continue }
      if (nodes.length > 0) {
        const first = Number(nodes[0]?.seq ?? 0)
        const last = Number(nodes[nodes.length - 1]?.seq ?? 0)
        out.push({
          ...turn,
          nodes,
          finished: true,
          ...(turn.events === undefined ? {} : {
            events: turn.events.filter(event => Number(event.seq) >= first && Number(event.seq) <= last),
          }),
        })
      }
    }
    return out
  }

  /** One fold decision at the current checkpoint. */
  const decide = (kind: 'step' | 'turnEnd', currentTurn: number): void => {
    let measured = refreshProvider()
    metrics.peakPrompt = Math.max(metrics.peakPrompt, measured)
    const computePolicy = (m: number) => {
      if (mode === 'old') {
        const rawSurface = spanTokens(surface)
        const basis = rawSurface + 10_000
        const rawScale = basis > 0 && m > 0 ? m / basis : 1
        const scale = Number.isFinite(rawScale) && rawScale >= 0.5 && rawScale <= 4 ? rawScale : 1
        const scaledSurface = scaleSurface(surface, scale)
        const fixed = Math.max(0, m - spanTokens(scaledSurface))
        const effective = oldRaise(budget, fixed, settings.budget.minWorkingTokens)
        return {
          hard: m >= effective.hard,
          soft: effective.soft,
          target: effective.target,
          scaledSurface,
          fixed,
          planTail: budget.tail,
          tailAnalysis: undefined as ReturnType<typeof analyzeTail> | undefined,
          oldEffective: effective,
        }
      }
      const scaledSurface = scaleSurface(surface, ratio)
      const fixed = Math.max(0, m - spanTokens(scaledSurface))
      const tailAnalysis = analyzeTail(scaledSurface, budget.tail)
      const effective = raiseBudgetForFixedLayers(
        budget, fixed, settings.budget.minWorkingTokens, tailAnalysis.protectedTokens,
      )
      let planTail = effective.budget.tail
      if (effective.shrunkTailTokens > 0) {
        let low = 0
        let high = Math.max(0, Math.floor(budget.tail))
        let best = 0
        while (low <= high) {
          const mid = Math.floor((low + high) / 2)
          if (analyzeTail(scaledSurface, mid).protectedTokens <= effective.protectedTailTokens) {
            best = mid
            low = mid + 1
          } else {
            high = mid - 1
          }
        }
        planTail = best
      }
      return {
        hard: m >= effective.budget.hard,
        soft: effective.budget.soft,
        target: effective.budget.target,
        scaledSurface,
        fixed,
        planTail,
        tailAnalysis,
        oldEffective: undefined as ReturnType<typeof oldRaise> | undefined,
      }
    }
    let policy = computePolicy(measured)
    const enteredHard = policy.hard
    if (!enteredHard && (kind !== 'turnEnd' || measured < policy.soft)) return
    if (enteredHard) {
      const reliefChanged = applyStubRelief()
      if (reliefChanged) {
        measured = refreshProvider()
        if (measured < policy.soft) return
        policy = computePolicy(measured)
      }
    }
    // Once the hard branch was entered, the pressure apply still proceeds even
    // if relief brought the surface just above soft (matching runContextV2).
    const hard = enteredHard
    if (hard && measured < budget.soft && !enteredHard) return
    const runPlan = (): void => {
      let planSpans: {
        seqs: number[]
        compartmentRaw: number
        rawProvider: number
        projectedProvider: number
        fromTurn: number
        toTurn: number
      }[] = []
      let plannedFreed = 0
      let protectedTail = 0
      if (mode === 'old') {
        const effective = policy.oldEffective
        if (effective === undefined) return
        if (!hard) {
          if (lastFoldTurn !== undefined && currentTurn - lastFoldTurn < Math.max(1, settings.budget.minFoldIntervalTurns)) return
          if (policy.fixed + budget.tail >= effective.soft) return
        }
        const plan = oldPlanFold(policy.scaledSurface, {
          target: effective.target,
          tail: budget.tail,
          overheadTokens: policy.fixed,
          detReportChars: options.detReportChars,
          pasteKeepChars: options.pasteKeepChars,
        })
        if (plan === undefined) return
        const protectedTailRaw = spanTokens(surface.slice(oldTailStartIndex(surface, budget.tail)))
        protectedTail = protectedTailRaw
        metrics.maxProtectedTail = Math.max(metrics.maxProtectedTail, protectedTailRaw)
        const rawTurns = rawTurnForSeqs(plan.seqs)
        const projectedRaw = oldEstimate(rawTurns, options)
        plannedFreed = Math.max(0, plan.rawTokens - projectedRaw)
        const projectedAfter = measured - plannedFreed
        const minReclaim = Math.max(1, Math.round(effective.soft * settings.budget.minFoldReclaimRatio))
        const softCeiling = effective.soft * (1 - settings.budget.minFoldReclaimRatio)
        const shallow = (measured - plannedFreed > effective.target && plannedFreed < minReclaim) || projectedAfter > softCeiling
        if (!hard && shallow) return
        const compRaw = estimateCompartmentTokens(rawTurns, exactOptions)
        planSpans = [{
          seqs: plan.seqs,
          compartmentRaw: compRaw,
          rawProvider: plan.rawTokens,
          projectedProvider: Math.max(1, Math.round(projectedRaw * ratio)),
          fromTurn: rawTurns[0]?.turn ?? currentTurn,
          toTurn: rawTurns[rawTurns.length - 1]?.turn ?? currentTurn,
        }]
      } else {
        const tailAnalysis = policy.tailAnalysis
        if (tailAnalysis !== undefined) {
          protectedTail = Math.round(tailAnalysis.protectedTokens / ratio)
          metrics.maxProtectedTail = Math.max(metrics.maxProtectedTail, protectedTail)
        }
        if (!hard) {
          if (skipBelow !== undefined && measured < skipBelow) return
          if (lastFoldTurn !== undefined && currentTurn - lastFoldTurn < Math.max(1, settings.budget.minFoldIntervalTurns)) return
        }
        const plan = planFold(policy.scaledSurface, {
          target: policy.target,
          tail: policy.planTail,
          overheadTokens: policy.fixed,
          detReportChars: options.detReportChars,
          pasteKeepChars: options.pasteKeepChars,
          factsTokens: options.factsTokens,
          tokenScale: ratio,
        })
        const plans = plan.spans ?? (plan.span === undefined ? [] : [plan.span])
        if (plans.length === 0) return
        const minReclaim = Math.max(1, Math.round(policy.soft * settings.budget.minFoldReclaimRatio))
        const softCeiling = policy.soft * (1 - settings.budget.minFoldReclaimRatio)
        plannedFreed = Math.max(0, plan.rawTokens - plan.compartmentTokens)
        const shallow = plannedFreed < minReclaim || measured - plannedFreed > softCeiling
        if (!hard && shallow) {
          skipBelow = Math.max(measured + minReclaim, policy.soft + minReclaim)
          return
        }
        for (const span of plans) {
          const rawTurns = rawTurnForSeqs(span.seqs)
          const compRaw = estimateCompartmentTokens(rawTurns, exactOptions)
          planSpans.push({
            seqs: span.seqs.map(Number),
            compartmentRaw: compRaw,
            rawProvider: span.rawTokens,
            projectedProvider: Math.max(1, Math.round(compRaw * ratio)),
            fromTurn: span.fromTurn,
            toTurn: span.toTurn,
          })
        }
      }
      if (planSpans.length === 0) return
      if (policy.tailAnalysis !== undefined) recordTail(policy.tailAnalysis)
      const beforeApply = providerTokens
      applyPlan(planSpans)
      lastFoldTurn = currentTurn
      skipBelow = undefined
      const after = refreshProvider()
      recordFold(hard, plannedFreed, beforeApply - after, policy.target, policy.soft, protectedTail, beforeApply)
    }
    runPlan()
  }

  for (const inputTurn of original) {
    const turn: SimTurn = { ...inputTurn, nodes: [], finished: false }
    surface.push(turn)
    const nodes = inputTurn.nodes.map(node => ({ ...node }))
    let cursor = 0
    while (cursor < nodes.length && nodes[cursor]?.event?.type === 'user/message') {
      turn.nodes.push(nodes[cursor]!)
      cursor += 1
    }
    if (cursor > 0) decide('step', turn.turn)
    while (cursor < nodes.length) {
      const stepOf = (node: FoldNode): number => {
        const data = (node.event as { data?: { step?: unknown } } | undefined)?.data
        return typeof data?.step === 'number' ? data.step : 1
      }
      const step = stepOf(nodes[cursor]!)
      while (cursor < nodes.length && stepOf(nodes[cursor]!) === step) {
        turn.nodes.push(nodes[cursor]!)
        cursor += 1
      }
      decide('step', turn.turn)
    }
    turn.finished = true
    decide('turnEnd', turn.turn)
  }
  return { window, budget, old: mode === 'old' ? metrics : emptyMetrics(), fresh: mode === 'fresh' ? metrics : emptyMetrics() }
}

function main(): void {
  const logPath = process.argv[2]
  if (logPath === undefined) {
    process.stderr.write('usage: tsx w137-replay.ts <session.jsonl.zstd>\n')
    process.exit(2)
  }
  const { events, midTurnRewrites, rejected } = readLog(logPath)
  const turns = extractTurns(events)
  const fixed = fixedLayers(events)
  const ratio = Number(process.env.W137_RATIO ?? '1.79')
  const settings = defaultContextSettings()
  if (process.env.W137_MIN_WORKING !== undefined) {
    settings.budget.minWorkingTokens = Number(process.env.W137_MIN_WORKING)
  }
  if (process.env.W137_RMIN !== undefined) settings.budget.rMin = Number(process.env.W137_RMIN)
  if (process.env.W137_SOFT_ANCHOR !== undefined) {
    // Optional operator override: set soft at 1M, expressed as rMin (curve anchor).
    settings.budget.rMin = Number(process.env.W137_SOFT_ANCHOR) / 1_048_576
  }
  process.stdout.write(`log events=${String(events.length)} rejected=${String(rejected)} turns=${String(turns.length)} `
    + `fixedRaw=${String(fixed.total)} (tools=${String(fixed.tools)} system=${String(fixed.system)} keeper=${String(fixed.keeper)} board=${String(fixed.board)}) `
    + `providerRatio=${String(ratio)} logMidTurnRewrites=${String(midTurnRewrites)}\n`)
  const windows = process.env.W137_WINDOWS === undefined
    ? [128_000, 200_000, 1_000_000]
    : process.env.W137_WINDOWS.split(',').map(value => Number(value))
  for (const window of windows) {
    const windowSettings = structuredClone(settings)
    if (process.env.W137_SCALE_MIN_WORKING === '1') {
      windowSettings.budget.minWorkingTokens = Math.max(8_192, Math.min(32_768, Math.round(window * 0.25)))
    }
    const oldResult = simulateWindow(turns, window, fixed.total, ratio, windowSettings, 'old')
    const freshResult = simulateWindow(turns, window, fixed.total, ratio, windowSettings, 'fresh')
    process.stdout.write(`\nwindow=${String(window)} soft=${String(freshResult.budget.soft)} hard=${String(freshResult.budget.hard)} `
      + `target=${String(freshResult.budget.target)} tail=${String(freshResult.budget.tail)}\n`)
    process.stdout.write(`  old   : ${fmt(oldResult.old)}\n`)
    process.stdout.write(`  fresh : ${fmt(freshResult.fresh)}\n`)
  }
  process.stdout.write(`\nprompt-cache-breaking mid-turn rewrites: live log ${String(midTurnRewrites)}; simulated policy below-soft rewrites 0 (maintenance gated to turn boundaries; hard-limit relief only)\n`)
}

main()
