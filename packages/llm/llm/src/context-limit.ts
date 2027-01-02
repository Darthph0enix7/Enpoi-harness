/**
 * Context limits a provider states while refusing a request. A gateway can route
 * one model id to upstreams with different windows, so the refusal is the only
 * place the limit that actually applied is named.
 * @module dsh-llm/context-limit
 */

/** Token counts read from one refusal. */
export interface ContextLimitFacts {
  /** Combined input and output tokens the serving endpoint accepts. */
  readonly limitTokens: number
  /** Input tokens the endpoint counted, when it says so. */
  readonly inputTokens?: number
}

const COUNT = String.raw`(\d[\d,_]*)`

/** `input + output > limit`, used by Anthropic-style endpoints. */
const SUM_FORM = new RegExp(String.raw`${COUNT}\s*\+\s*${COUNT}\s*>\s*${COUNT}`)

const LIMIT_FORMS = [
  new RegExp(String.raw`(?:maximum|max)(?:\s+\w+)?\s+context\s+(?:length|window)(?:\s+(?:is|of))?\s*:?\s*${COUNT}`, 'i'),
  new RegExp(String.raw`context\s+(?:length|window|limit)\s+(?:is|of)\s+(?:only\s+)?${COUNT}`, 'i'),
  new RegExp(String.raw`${COUNT}\s*tokens?\s*>\s*${COUNT}\s*maximum`, 'i'),
]

const INPUT_FORMS = [
  new RegExp(String.raw`${COUNT}\s+(?:tokens?\s+)?(?:from|in|of)\s+(?:the\s+|your\s+)?(?:input|messages?|prompt|text\s+input)`, 'i'),
  new RegExp(String.raw`${COUNT}\s+(?:input|prompt)\s+tokens`, 'i'),
  new RegExp(String.raw`prompt\s+(?:is\s+too\s+long|contains)\s*:?\s*(?:at\s+least\s+)?${COUNT}`, 'i'),
]

function tokenCount(text: string | undefined): number | undefined {
  if (text === undefined) return undefined
  const value = Number(text.replaceAll(/[,_]/g, ''))
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/**
 * Read the limit, and the counted input when present, from refusal text.
 * @param detail - provider error text.
 * @returns the stated facts, or `undefined` when no limit is named.
 */
export function contextLimitFacts(detail: string): ContextLimitFacts | undefined {
  const sum = SUM_FORM.exec(detail)
  if (sum !== null) {
    const inputTokens = tokenCount(sum[1])
    const limitTokens = tokenCount(sum[3])
    if (inputTokens !== undefined && limitTokens !== undefined) return { limitTokens, inputTokens }
  }
  let limitTokens: number | undefined
  for (const form of LIMIT_FORMS) {
    limitTokens = tokenCount(form.exec(detail)?.at(-1))
    if (limitTokens !== undefined) break
  }
  if (limitTokens === undefined) return undefined
  for (const form of INPUT_FORMS) {
    const inputTokens = tokenCount(form.exec(detail)?.[1])
    if (inputTokens !== undefined) return { limitTokens, inputTokens }
  }
  return { limitTokens }
}

/** Less room than this is not worth a retry: the input has to shrink instead. */
const MIN_COMPLETION_TOKENS = 4_096

/** Headroom over a provider's own count; another upstream may count differently. */
const COUNTED_MARGIN = 0.02

/** Headroom over a local character estimate. */
const ESTIMATED_MARGIN = 0.15

/**
 * Largest completion size that fits beside the input.
 * @param facts - the limit, and the provider's input count when known.
 * @param estimatedInput - local input estimate used when the provider gave no count.
 * @param requested - completion size asked for; `undefined` means the adapter default.
 * @returns a strictly smaller completion size, or `undefined` when shrinking it cannot help.
 */
export function fittingCompletionTokens(
  facts: ContextLimitFacts,
  estimatedInput: number,
  requested: number | undefined,
): number | undefined {
  const input = facts.inputTokens ?? estimatedInput
  const margin = Math.max(1_024, Math.ceil(input * (facts.inputTokens === undefined ? ESTIMATED_MARGIN : COUNTED_MARGIN)))
  const room = facts.limitTokens - input - margin
  if (room < MIN_COMPLETION_TOKENS) return undefined
  return requested === undefined || room < requested ? room : undefined
}
