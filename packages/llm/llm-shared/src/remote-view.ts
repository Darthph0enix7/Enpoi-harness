/**
 * Map owner-side model records to the safe views returned by the Remote
 * namespace and forwarded to the browser.
 *
 * @module @deepseek-ai/dsh-llm-shared/remote-view
 */

import type { ModelPermission, OfferableModel } from './protocol.ts'
import type { ModelPermissionView, OfferableModelView } from './remote-types.ts'

/**
 * Strip a stored permission to the fields the browser needs.
 * @param permission - stored permission.
 * @returns the safe permission view.
 */
export function toPermissionView(permission: ModelPermission): ModelPermissionView {
  return {
    id: permission.id,
    grantId: permission.grantId,
    provider: permission.provider,
    model: permission.model,
    ...permission.dailyTokenLimit === undefined ? {} : { dailyTokenLimit: permission.dailyTokenLimit },
    createdAt: permission.createdAt,
  }
}

/**
 * Copy one offerable model without any provider configuration.
 * @param model - offerable model.
 * @returns the safe model view.
 */
export function toOfferableModelView(model: OfferableModel): OfferableModelView {
  return {
    provider: model.provider,
    model: model.model,
    name: model.name,
    ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
    ...model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens },
    ...model.reasoning === undefined ? {} : { reasoning: model.reasoning },
    ...model.images === undefined ? {} : { images: model.images },
    ...model.tools === undefined ? {} : { tools: model.tools },
    ...model.reasoningEfforts === undefined
      ? {}
      : { reasoningEfforts: model.reasoningEfforts.map(effort => ({ id: effort.id, name: effort.name })) },
    ...model.defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort: model.defaultReasoningEffort },
  }
}
