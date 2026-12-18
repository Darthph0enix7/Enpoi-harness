/**
 * Per-job usage aggregation across the job tree (doc 113 §6).
 *
 * The job tree = the job's root session plus every tracked sub-agent session;
 * each `assistant/message` reports provider token buckets and its route
 * (`source.provider` / `source.model`). Buckets follow the recall/token-meter
 * convention: `input` is uncached prompt input; `cacheRead`/`cacheWrite` are
 * the prompt cache buckets; `output` includes `reasoning` (a subset reported
 * by reasoning models and never double-counted in `tokens`).
 *
 * `cost` is emitted only when the operator configured per-million-token rates
 * (`usage.prices["provider/model"]`) for every contributing route. The harness
 * itself bills nothing, so an unconfigured route omits cost rather than
 * inventing zero.
 *
 * @module dsh-enpoi-jarvis/usage
 */
import type { Usage } from './protocol/types.ts'

/** Token buckets reported by one assistant message. */
export interface UsageBuckets {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly reasoningTokens?: number
}

/** The model route attributed to one message. */
export interface UsageRoute {
  readonly provider?: string
  readonly model?: string
}

/** Per-million-token USD rates for one route (cache rates default to input). */
export interface ModelPrice {
  readonly input: number
  readonly output: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
}

/** Detailed aggregate (behind `protocolExtensions.resultUsageDetail`). */
export interface UsageDetail {
  readonly tokens: number
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly reasoning: number
  readonly provider: string
  readonly model: string
  readonly cost?: number
}

interface RouteTotals {
  provider: string
  model: string
  tokens: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/** One job tree's token accumulator. */
export class UsageAccumulator {
  private input = 0
  private output = 0
  private cacheRead = 0
  private cacheWrite = 0
  private reasoning = 0
  private readonly routes = new Map<string, RouteTotals>()

  /**
   * Add one assistant message's usage buckets and route.
   * @param buckets - provider-reported token buckets.
   * @param route - message source provider/model, when present.
   * @returns tokens added (the existing `usage.tokens` total contribution).
   */
  add(buckets: UsageBuckets, route?: UsageRoute): number {
    const input = count(buckets.inputTokens)
    const output = count(buckets.outputTokens)
    const cacheRead = count(buckets.cacheReadTokens)
    const cacheWrite = count(buckets.cacheWriteTokens)
    const reasoning = count(buckets.reasoningTokens)
    const tokens = input + output + cacheRead + cacheWrite
    if (tokens === 0 && reasoning === 0) return 0
    this.input += input
    this.output += output
    this.cacheRead += cacheRead
    this.cacheWrite += cacheWrite
    this.reasoning += reasoning
    const provider = typeof route?.provider === 'string' ? route.provider.trim() : ''
    const model = typeof route?.model === 'string' ? route.model.trim() : ''
    if (provider !== '' || model !== '') {
      const key = `${provider}/${model}`
      const current = this.routes.get(key) ?? { provider, model, tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      current.tokens += tokens
      current.input += input
      current.output += output
      current.cacheRead += cacheRead
      current.cacheWrite += cacheWrite
      // Re-insert so Map order tracks the most recent contribution (tie-break).
      this.routes.delete(key)
      this.routes.set(key, current)
    }
    return tokens
  }

  /** Existing total token count (input + output + cacheRead + cacheWrite). */
  get tokens(): number {
    return this.input + this.output + this.cacheRead + this.cacheWrite
  }

  /**
   * Build the detailed aggregate; cost is computed when every contributing
   * route has a configured price.
   * @param prices - optional map of `provider/model` to USD per-million rates.
   * @returns the detailed usage, or undefined when nothing was recorded.
   */
  detail(prices: Readonly<Record<string, ModelPrice>> = {}): UsageDetail | undefined {
    if (this.input === 0 && this.output === 0 && this.cacheRead === 0 && this.cacheWrite === 0 && this.reasoning === 0) return undefined
    let primary: RouteTotals | undefined
    for (const row of this.routes.values()) {
      if (primary === undefined || row.tokens >= primary.tokens) primary = row
    }
    const provider = primary?.provider ?? ''
    const model = primary?.model ?? ''
    const cost = computeCost(this.routes.values(), prices)
    return {
      tokens: this.tokens,
      input: this.input,
      output: this.output,
      cacheRead: this.cacheRead,
      cacheWrite: this.cacheWrite,
      reasoning: this.reasoning,
      provider,
      model,
      ...cost === undefined ? {} : { cost },
    }
  }
}

function computeCost(routes: Iterable<RouteTotals>, prices: Readonly<Record<string, ModelPrice>>): number | undefined {
  let total = 0
  let priced = 0
  for (const route of routes) {
    if (route.tokens === 0) continue
    const key = `${route.provider}/${route.model}`
    const price = prices[key]
    if (price === undefined || !validPrice(price)) return undefined
    const cacheReadRate = price.cacheRead ?? price.input
    const cacheWriteRate = price.cacheWrite ?? price.input
    total += (route.input * price.input + route.output * price.output + route.cacheRead * cacheReadRate + route.cacheWrite * cacheWriteRate) / 1_000_000
    priced += 1
  }
  if (priced === 0) return undefined
  return Math.round(total * 1_000_000) / 1_000_000
}

function validPrice(price: ModelPrice): boolean {
  return Number.isFinite(price.input) && price.input >= 0 && Number.isFinite(price.output) && price.output >= 0
    && (price.cacheRead === undefined || (Number.isFinite(price.cacheRead) && price.cacheRead >= 0))
    && (price.cacheWrite === undefined || (Number.isFinite(price.cacheWrite) && price.cacheWrite >= 0))
}

/**
 * Normalize untrusted `usage.prices` settings.
 * @param input - configured value.
 * @returns valid price entries only.
 */
export function normalizePrices(input: unknown): Record<string, ModelPrice> {
  const out: Record<string, ModelPrice> = {}
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return out
  for (const [route, raw] of Object.entries(input as Record<string, unknown>)) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const record = raw as Record<string, unknown>
    const priceInput = typeof record.input === 'number' && Number.isFinite(record.input) && record.input >= 0 ? record.input : undefined
    const output = typeof record.output === 'number' && Number.isFinite(record.output) && record.output >= 0 ? record.output : undefined
    if (priceInput === undefined || output === undefined) continue
    const cacheRead = typeof record.cacheRead === 'number' && Number.isFinite(record.cacheRead) && record.cacheRead >= 0 ? record.cacheRead : undefined
    const cacheWrite = typeof record.cacheWrite === 'number' && Number.isFinite(record.cacheWrite) && record.cacheWrite >= 0 ? record.cacheWrite : undefined
    out[route.trim()] = {
      input: priceInput,
      output,
      ...cacheRead === undefined ? {} : { cacheRead },
      ...cacheWrite === undefined ? {} : { cacheWrite },
    }
  }
  return out
}

/**
 * Build the wire `usage` object from the existing total and optional detail.
 * @param tokens - existing total (`usage.tokens` stays first-class).
 * @param detail - aggregate from {@link UsageAccumulator.detail}.
 * @param extended - whether `protocolExtensions.resultUsageDetail` is on.
 * @returns the job.result usage payload.
 */
export function buildResultUsage(tokens: number, detail: UsageDetail | undefined, extended: boolean): Usage {
  const base: Usage = {
    tokens: Math.max(0, Math.floor(tokens)),
    ...detail?.cost === undefined ? {} : { cost: detail.cost },
  }
  if (!extended) return base
  return {
    ...base,
    input: detail?.input ?? 0,
    output: detail?.output ?? 0,
    cacheRead: detail?.cacheRead ?? 0,
    cacheWrite: detail?.cacheWrite ?? 0,
    reasoning: detail?.reasoning ?? 0,
    ...detail?.provider === undefined || detail.provider === '' ? {} : { provider: detail.provider },
    ...detail?.model === undefined || detail.model === '' ? {} : { model: detail.model },
  }
}
