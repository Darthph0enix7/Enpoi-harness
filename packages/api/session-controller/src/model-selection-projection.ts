/** Helpers shared by the Session Controller's model-selection readers. */

import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'

/**
 * Read the optional model-group id carried structurally by one request config.
 * dsh-llm declares the field on `GenerateOptions`; a request header echoes the
 * config the loop dispatched.
 *
 * The durable `modelSelection` projection itself is owned by
 * `@deepseek-ai/dsh-agent` (`modelSelectionProjectionDefinition`, registered by
 * the Agent loop). This module deliberately registers nothing: a second
 * definition under the same key would silently lose to whichever registration
 * ran first, and a projection that pins an adapter-defaulted reasoning effort
 * would make the client show a stored value instead of the effort the model
 * actually runs with.
 * @param config - request config as carried by a `request/header` snapshot.
 * @returns the carried group id, or undefined for single-model routing.
 */
export function chainOfRequestConfig(config: LlmCallConfig): string | undefined {
  return (config as LlmCallConfig & { chain?: string }).chain
}
