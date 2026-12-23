/**
 * Test-only shim for the shared runtime's validation-capable chain call.
 * The lightweight fake ctx in these specs exposes only `llm.stream`; this
 * mirrors the runtime contract (ordered links, one local repair, ledger
 * report calls when the fake provides them) without importing the host.
 */
type StreamFn = (options: Record<string, unknown>) => AsyncIterable<Record<string, unknown>>

interface ValidationOutcome {
  ok: boolean
  reason?: string
  code?: string
  errors?: readonly unknown[]
}

export function attachCallValidated<T extends {
  stream: StreamFn
  reportRouteFailure?: (report: Record<string, unknown>) => unknown
  reportRouteSuccess?: (provider: string, model: string) => void
}>(llm: T): T & { callValidated: (...args: unknown[]) => Promise<Record<string, unknown>> } {
  const callValidated = async (
    options: Record<string, unknown>,
    validate: (text: string, finishKind: string) => ValidationOutcome | Promise<ValidationOutcome>,
    config: {
      chainLinks?: readonly { provider: string; model: string; effort?: string }[]
      chain?: string
      repair?: (options: Record<string, unknown>, validation: ValidationOutcome) => Record<string, unknown> | undefined
      maxRepairs?: number
    } = {},
  ): Promise<Record<string, unknown>> => {
    const links = config.chainLinks ?? []
    const maxRepairs = config.maxRepairs ?? 1
    const reasons: string[] = []
    let firstCategory: string | undefined
    const operator = options['operatorReasoningEffort'] !== undefined
      ? options['operatorReasoningEffort']
      : options['reasoningEffort']
    for (const link of links) {
      const effort = operator !== undefined && operator !== null
        ? operator
        : link.effort
      let request: Record<string, unknown> = {
        ...options,
        provider: link.provider,
        model: link.model,
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
      }
      for (let repair = 0; repair <= maxRepairs; repair += 1) {
        const parts: string[] = []
        const deltas: string[] = []
        let finishKind = 'stop'
        let failure: { message?: string; code?: string } | undefined
        for await (const chunk of llm.stream(request)) {
          if (chunk['type'] === 'block-end') {
            const block = chunk['block'] as { type?: string; text?: string } | undefined
            if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
          } else if (chunk['type'] === 'text-delta') {
            const delta = chunk['text']
            if (typeof delta === 'string') deltas.push(delta)
          }
          if (chunk['type'] === 'finish') {
            const reason = chunk['reason'] as { kind?: string; failure?: { message?: string; code?: string } } | undefined
            finishKind = reason?.kind ?? 'stop'
            if (finishKind === 'error' || finishKind === 'aborted') failure = reason?.failure
          }
        }
        if (failure !== undefined) {
          const code = failure.code ?? 'UNKNOWN'
          const category = code === 'AUTH' ? 'auth' : code === 'TIMEOUT' ? 'timeout' : code === 'IDLE_TIMEOUT' ? 'idle' : code === 'RATE_LIMIT' ? 'rate_limit' : 'provider_5xx'
          firstCategory ??= category
          llm.reportRouteFailure?.({ provider: link.provider, model: link.model, code, category, message: failure.message, chain: config.chain })
          reasons.push(`${link.provider}/${link.model}: ${category} (${failure.message ?? code})`)
          break
        }
        const text = parts.length > 0 ? parts.join('\n') : deltas.join('')
        const validation = await validate(text, finishKind)
        if (validation.ok) {
          llm.reportRouteSuccess?.(link.provider, link.model)
          return { ok: true, text, finishKind, provider: link.provider, model: link.model }
        }
        firstCategory ??= 'invalid'
        llm.reportRouteFailure?.({
          provider: link.provider, model: link.model,
          code: validation.code ?? 'INVALID_RESPONSE', category: 'invalid',
          message: validation.reason, chain: config.chain,
        })
        reasons.push(`${link.provider}/${link.model}: invalid (${validation.reason ?? 'rejected'})`)
        if (repair < maxRepairs && config.repair !== undefined) {
          const repaired = config.repair(request, validation)
          if (repaired !== undefined) {
            request = repaired
            continue
          }
        }
        break
      }
    }
    return { ok: false, reason: reasons.join('; '), ...(firstCategory === undefined ? {} : { category: firstCategory }) }
  }
  return Object.assign(llm, { callValidated })
}
