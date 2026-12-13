/**
 * One canonical derivation of a resolved route's effective context window.
 *
 * Every consumer that sizes prompt capacity — compaction (legacy and v2), the
 * token meter's Context Insights, the model picker, the Providers→Models page,
 * subagent and Keeper member sizing — must read {@link effectiveWindowOf}
 * (or `llm.effectiveWindow`, which resolves the model first) instead of
 * re-implementing the min-window/min-input rule. Keeping the rule here is what
 * makes the number the picker shows the number compaction enforces.
 *
 * @module @deepseek-ai/dsh-llm/effective-window
 */

import type { LlmEffectiveWindow, LlmResolvedModelInfo } from './types.ts'

/**
 * Derive the effective prompt-side window from one resolved model.
 *
 * - A `default`-source combined window is an execution fallback, not a
 *   disclosed capacity, so it never becomes {@link LlmEffectiveWindow.promptTokens}
 *   on its own.
 * - A separately disclosed input-only cap binds before the combined window
 *   even when the combined window is a route default.
 * - The result is absent when no source sized the route; callers that require
 *   capacity must refuse rather than invent one.
 * @param info - exact resolved model metadata for one route.
 * @returns the route's effective window, detached from `info`.
 */
export function effectiveWindowOf(info: LlmResolvedModelInfo): LlmEffectiveWindow {
  const context = info.context
  const contextDefaulted = context?.source === 'default'
  const window = context === undefined || contextDefaulted ? undefined : context.contextWindow
  const input = context?.maxInputTokens !== undefined && context.maxInputTokensSource !== 'default'
    ? context.maxInputTokens
    : undefined
  const promptTokens = input === undefined
    ? window
    : window === undefined ? input : Math.min(window, input)
  return {
    provider: info.provider,
    model: info.id,
    ...window === undefined ? {} : { contextWindow: window },
    contextDefaulted: contextDefaulted || context === undefined,
    ...input === undefined ? {} : { maxInputTokens: input },
    ...promptTokens === undefined ? {} : { promptTokens },
    ...info.maxOutputTokens === undefined ? {} : { maxOutputTokens: info.maxOutputTokens },
    maxOutputTokensDefaulted: info.maxOutputTokensSource === 'default',
    ...context?.source === undefined ? {} : { source: context.source },
    ...context?.maxInputTokensSource === undefined ? {} : { maxInputTokensSource: context.maxInputTokensSource },
  }
}
