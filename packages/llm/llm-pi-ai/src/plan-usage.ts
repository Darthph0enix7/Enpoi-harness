/**
 * Plan-usage reads the vendor exposes for a subscription route.
 *
 * Vercel's AI Gateway exposes a team's Token Pass allowance on its AI Gateway
 * credits endpoint (`GET {baseURL}/credits`): `token_pass` carries the monthly
 * remaining credit and reset instant plus, on the $5 plan, the current fixed
 * 5-hour window (`limit`, `used`, `started_at`, `resets_at`). That is the
 * only public usage surface; the dashboard tab renders the same facts.
 *
 * The response shape is normalized into the harness's existing identity quota
 * vocabulary so every status surface shows it without a new field: whichever of
 * the active 5-hour window and the monthly allowance leaves less credit. A plan with no active pass (`token_pass: null`) reports nothing.
 *
 * @module dsh-llm-pi-ai/plan-usage
 */

import { isPlanPeriodQuotaExceededError } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

/** Normalized quota facts a plan-usage probe returns. */
export interface PlanUsageQuota {
  /** Remaining share of the active window or monthly allowance, 0–1, when computable. */
  readonly remainingFraction?: number
  /** ISO-8601 reset instant of the reported window/allowance. */
  readonly resetTime?: string
  /** Which credit surface answered: active 5-hour window or monthly allowance. */
  readonly source: string
}

/** Inputs one plan-usage probe needs. */
export interface PlanUsageProbe {
  /** Route endpoint base; `/credits` is appended under it. */
  readonly baseURL: string
  /** Bearer credential for the vendor's credits endpoint. */
  readonly apiKey: string
  /** Deployment headers configured on the route. */
  readonly headers?: Readonly<Record<string, string>>
  /** Optional fetch override (tests); defaults to global fetch. */
  readonly fetch?: typeof globalThis.fetch
  /** Abort budget for the probe; defaults to five seconds. */
  readonly timeoutMs?: number
}

/** a plain JSON object, or undefined. */
function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined
}

/** A finite non-negative USD/number field, numeric string or number. */
function amount(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : undefined
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parsed = Number(value.trim())
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

/** An ISO-8601 reset instant that parses, kept in its original spelling. */
function resetInstant(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '' || Number.isNaN(Date.parse(value))) return undefined
  return value
}

/** Clamp a share to [0, 1]. */
function share(value: number): number {
  return Math.max(0, Math.min(1, value))
}

/**
 * Read the Token Pass quota out of one `GET /credits` response body.
 * @param body - parsed JSON reply.
 * @returns quota facts when the response carries an active Token Pass, otherwise undefined.
 */
export function readTokenPassQuota(body: unknown): PlanUsageQuota | undefined {
  const root = record(body)
  const pass = record(root?.token_pass)
  if (pass === undefined) return undefined
  const window = record(pass.window)
  const limit = amount(window?.limit)
  const used = amount(window?.used)
  const windowReset = resetInstant(window?.resets_at)
  const granted = amount(pass.granted)
  const remaining = amount(pass.remaining)
  const monthlyReset = resetInstant(pass.resets_at)
  // An idle window (no reset instant) limits nothing yet. An active one binds
  // only while it leaves less credit than the month; both use the same unit.
  if (limit !== undefined && limit > 0 && used !== undefined && windowReset !== undefined
    && (remaining === undefined || limit - used < remaining)) {
    return {
      remainingFraction: share((limit - used) / limit),
      resetTime: windowReset,
      source: 'credits:token-pass-window',
    }
  }
  return {
    ...granted !== undefined && granted > 0 && remaining !== undefined
      ? { remainingFraction: share(remaining / granted) }
      : {},
    ...monthlyReset === undefined ? {} : { resetTime: monthlyReset },
    source: 'credits:token-pass',
  }
}

/**
 * Whether one route speaks the Vercel AI Gateway credits contract: the known
 * gateway host, or an explicit Vercel gateway routing switch on any endpoint.
 * @param profile - route endpoint and compat switches.
 * @returns true when the credits endpoint should be probed.
 */
export function hasVercelCreditsProbe(profile: {
  readonly baseURL?: string
  readonly compat?: unknown
}): boolean {
  if (record(profile.compat)?.['vercelGatewayRouting'] !== undefined) return true
  if (profile.baseURL === undefined) return false
  try {
    return new URL(profile.baseURL).hostname === 'ai-gateway.vercel.sh'
  } catch {
    return false
  }
}

/** Build the credits URL under a route's endpoint base. */
function creditsUrl(baseURL: string): string {
  return `${baseURL.replace(/\/+$/, '')}/credits`
}

/**
 * Probe one route's vendor credits endpoint for plan usage.
 * @param probe - endpoint, credential, headers, and optional fetch override.
 * @returns normalized quota facts, or undefined when the endpoint exposes none.
 */
export async function probePlanUsage(probe: PlanUsageProbe): Promise<PlanUsageQuota | undefined> {
  const fetchImpl = probe.fetch ?? globalThis.fetch
  const headers = new Headers(probe.headers === undefined ? undefined : Object.entries(probe.headers))
  headers.set('accept', 'application/json')
  headers.set('authorization', `Bearer ${probe.apiKey}`)
  const response = await fetchImpl(creditsUrl(probe.baseURL), {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(probe.timeoutMs ?? 5_000),
  })
  if (!response.ok) return undefined
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return undefined
  }
  return readTokenPassQuota(body)
}

/** Budget for the reset lookup, short because a failed request is waiting on it. */
const RESET_LOOKUP_TIMEOUT_MS = 3_000

/**
 * Add the exact reset to a used-up billing-period allowance. The provider's
 * error names no reset time, but its usage endpoint does. Every other chunk
 * passes through untouched, and a failed lookup leaves the failure as it was.
 * @param chunks - one attempt's stream.
 * @param route - endpoint, routing switches, and headers of the route.
 * @param apiKey - credential the attempt used.
 * @returns the same stream, with the reset on such a failure.
 */
export async function* withPlanReset(
  chunks: AsyncIterable<StreamChunk>,
  route: { readonly baseURL?: string; readonly compat?: unknown; readonly headers?: Readonly<Record<string, string>> },
  apiKey: string | undefined,
): AsyncGenerator<StreamChunk> {
  for await (const chunk of chunks) {
    if (chunk.type !== 'finish' || chunk.reason.kind !== 'error'
      || chunk.reason.failure.providerRetryAfterMs !== undefined
      || apiKey === undefined || route.baseURL === undefined
      || !isPlanPeriodQuotaExceededError(chunk.reason.failure.message)
      || !hasVercelCreditsProbe(route)) {
      yield chunk
      continue
    }
    const usage = await probePlanUsage({
      baseURL: route.baseURL,
      apiKey,
      timeoutMs: RESET_LOOKUP_TIMEOUT_MS,
      ...route.headers === undefined ? {} : { headers: route.headers },
    }).catch(() => undefined)
    // Only the month's own reset answers this failure, not the 5-hour window's.
    const delayMs = usage?.source === 'credits:token-pass' && usage.resetTime !== undefined
      ? Date.parse(usage.resetTime) - Date.now()
      : 0
    yield delayMs > 0
      ? {
        ...chunk,
        reason: {
          ...chunk.reason,
          failure: { ...chunk.reason.failure, providerRetryAfterMs: delayMs, providerRetryAfterSource: 'plan-usage' },
        },
      }
      : chunk
  }
}
