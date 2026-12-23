/**
 * W137 review point 1: compare each historical fold's predicted post-fold
 * size (old projectedTokensAfter, 59cd meter totalTokensAfter, and the new
 * provider-scaled meter) with the next provider prompt on the real log.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '../../../llm/token-meter/src/index.ts'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'

interface UsageShape { inputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }

function deepUsage(data: unknown): UsageShape | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const record = data as Record<string, unknown>
  const usage = record['usage']
  if (typeof usage === 'object' && usage !== null
    && ('inputTokens' in usage || 'cacheReadTokens' in usage)) {
    return usage as UsageShape
  }
  const message = record['message']
  if (typeof message === 'object' && message !== null) {
    const nested = deepUsage(message)
    if (nested !== undefined) return nested
  }
  return undefined
}

function promptTotal(usage: UsageShape): number {
  return (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
}

function main(): void {
  const path = process.argv[2]
  if (path === undefined) {
    process.stderr.write('usage: tsx w137-prediction.ts <session.jsonl.zstd>\n')
    process.exit(2)
  }
  const raw = spawnSync('zstd', ['-dc', path], { maxBuffer: 1024 * 1024 * 1024 })
  const text = raw.status === 0 ? raw.stdout.toString('utf8') : readFileSync(path, 'utf8')
  const lines = text.split('\n').filter(line => line.trim().length > 0)
  const events: SessionEvent[] = []
  for (let index = 1; index < lines.length; index += 1) {
    try { events.push(JSON.parse(lines[index]!) as SessionEvent) } catch { /* skip */ }
  }
  const ctx = new Context()
  new SessionProjectionRegistry(ctx)
  const meter = new TokenMeter(ctx, {})
  const fake = {
    seq: 0,
    eventAt: (seq: number) => events[seq],
    requestContext: () => undefined,
  } as unknown as Session

  interface FoldRow {
    seq: number
    oldProjected?: number
    meterAfter?: number
    providerBefore?: number
    providerAfter?: number
    newPredicted?: number
  }
  const folds: FoldRow[] = []
  let lastProvider: number | undefined
  // First pass: provider prompts solely from assistant messages (source order).
  const providerAt: (number | undefined)[] = []
  const pendingUsages: { index: number; total: number }[] = []
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!
    providerAt.push(lastProvider)
    if (event.type === 'assistant/message') {
      const usage = deepUsage(event.data)
      if (usage !== undefined) {
        const total = promptTotal(usage)
        if (total > 1000) {
          lastProvider = total
          pendingUsages.push({ index, total })
        }
      }
    }
  }
  // Next provider prompt after each event index.
  const nextProvider = new Map<number, number>()
  let cursor = 0
  for (let index = 0; index < events.length; index += 1) {
    while (cursor < pendingUsages.length && pendingUsages[cursor]!.index <= index) cursor += 1
    const next = pendingUsages[cursor]
    if (next !== undefined) nextProvider.set(index, next.total)
  }
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!
    if (event.type !== 'compaction/telemetry') continue
    const data = event.data as { totalTokensAfter?: number; projectedTokensAfter?: number }
    if (typeof data.totalTokensAfter !== 'number') continue
    folds.push({
      seq: Number(event.seq),
      ...(typeof data.projectedTokensAfter === 'number' ? { oldProjected: data.projectedTokensAfter } : {}),
      meterAfter: data.totalTokensAfter,
      ...(providerAt[index] === undefined ? {} : { providerBefore: providerAt[index] }),
      ...(nextProvider.has(index) ? { providerAfter: nextProvider.get(index) } : {}),
    })
  }
  // Second pass: replay with the new meter and measure at each fold telemetry.
  let foldCursor = 0
  let processed = 0
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!
    processed = index + 1
    fake.seq = processed
    if (event.type !== 'compaction/telemetry') continue
    const fold = folds[foldCursor]
    if (fold === undefined || fold.seq !== Number(event.seq)) continue
    const measurement = meter.measure(fake)
    fold.newPredicted = measurement.totalTokens
    foldCursor += 1
  }
  const pct = (pred: number | undefined, actual: number | undefined): string => {
    if (pred === undefined || actual === undefined || actual === 0) return 'n/a'
    return `${(((pred - actual) / actual) * 100).toFixed(1)}%`
  }
  process.stdout.write('foldSeq route oldPred error | 59cdMeter error | newPred error | providerBefore providerAfter\n')
  for (const fold of folds) {
    if (fold.providerAfter === undefined) continue
    process.stdout.write(`${String(fold.seq)} ${String(fold.oldProjected ?? 'n/a')} ${pct(fold.oldProjected, fold.providerAfter)}`
      + ` | ${String(fold.meterAfter ?? 'n/a')} ${pct(fold.meterAfter, fold.providerAfter)}`
      + ` | ${String(fold.newPredicted ?? 'n/a')} ${pct(fold.newPredicted, fold.providerAfter)}`
      + ` | ${String(fold.providerBefore ?? 'n/a')} ${String(fold.providerAfter)}\n`)
  }
  const errors = (key: 'oldProjected' | 'meterAfter' | 'newPredicted'): number[] => folds
    .filter(fold => fold.providerAfter !== undefined && fold[key] !== undefined)
    .map(fold => Math.abs(fold[key]! - fold.providerAfter!) / fold.providerAfter!)
  const summary = (label: string, key: 'oldProjected' | 'meterAfter' | 'newPredicted'): void => {
    const values = errors(key).sort((a, b) => a - b)
    if (values.length === 0) { process.stdout.write(`${label}: no rows\n`); return }
    const med = values[Math.floor(values.length / 2)] ?? 0
    const mean = values.reduce((a, b) => a + b, 0) / values.length
    process.stdout.write(`${label}: n=${String(values.length)} medianError=${(med * 100).toFixed(1)}% meanError=${(mean * 100).toFixed(1)}% maxError=${(values.at(-1)! * 100).toFixed(1)}%\n`)
  }
  summary('old', 'oldProjected')
  summary('59cd', 'meterAfter')
  summary('new', 'newPredicted')
}

main()
