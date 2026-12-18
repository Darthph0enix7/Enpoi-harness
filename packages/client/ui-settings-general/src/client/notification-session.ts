/**
 * Read a turn notification's session facts from the object layer's list
 * snapshot: durable title, subagent origin and descriptor label, preset,
 * recorded model selection, and the parent's title for subagent bodies.
 */
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
// Type-only projection-map contributors: agentPreset, modelSelection, subagent facts.
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import type {} from '@deepseek-ai/dsh-agent/types'
import type {} from '@deepseek-ai/dsh-subagent/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ModelSelectionRef } from './notifications.ts'
import type { TurnSessionFacts } from './notification-center.ts'

function selectionOf(row: SessionSummary): ModelSelectionRef | null {
  const projection = row.projectionValues?.modelSelection
  const selection = projection?.lastUsed ?? projection?.next ?? null
  return selection === null ? null : { provider: selection.provider, model: selection.model }
}

function factsOfRow(row: SessionSummary): TurnSessionFacts {
  return {
    sessionId: row.id,
    ...(row.title === undefined ? {} : { title: row.title }),
    displayTitle: row.displayTitle,
    ...(row.parentId === undefined ? {} : { parentId: row.parentId }),
    isSubagent: row.origin === 'subagent' || row.parentId !== undefined,
    ...(row.projectionValues?.agentPreset === undefined ? {} : { preset: row.projectionValues.agentPreset }),
    ...(row.projectionValues?.subagent?.label === undefined ? {} : { subagentLabel: row.projectionValues.subagent.label }),
    model: selectionOf(row),
  }
}

/**
 * Build session facts for one ended turn from the Session list snapshot.
 * @param list - current list snapshot (rows, catalog-derived fallbacks, projections).
 * @param sessionId - Session whose turn ended.
 * @returns facts for formatting, or undefined when the Session is unknown.
 */
export function sessionFactsFromList(list: SessionListState, sessionId: SessionId): TurnSessionFacts | undefined {
  const row = list.byId[sessionId]
  if (row !== undefined) return factsOfRow(row)
  for (const [parentKey, projection] of Object.entries(list.projectionsBySession)) {
    const entry = projection.values.subagentCatalog?.find(candidate => candidate.id === sessionId)
    if (entry === undefined) continue
    const parent = list.byId[parentKey as SessionId]
    return {
      sessionId,
      ...(entry.label === undefined ? {} : { title: entry.label, displayTitle: entry.label, subagentLabel: entry.label }),
      ...(parent === undefined ? {} : { parentId: parentKey }),
      isSubagent: true,
      model: null,
    }
  }
  return undefined
}

/**
 * Parent Session title for a subagent notification body.
 * @param list - current Session list snapshot.
 * @param parentId - direct parent Session identity.
 * @returns the parent's display title, or undefined when not listed.
 */
export function parentTitleFromList(list: SessionListState, parentId: string): string | undefined {
  const row = list.byId[parentId as SessionId]
  if (row === undefined) return undefined
  const title = row.displayTitle.trim() || row.title?.trim()
  return title === '' ? undefined : title
}

/**
 * The main-view Session identity, used for same-session focus suppression.
 * @param list - current Session list snapshot.
 * @returns the Session retained by the main view, when any.
 */
export function mainSessionIdFromList(list: SessionListState): SessionId | undefined {
  return Object.values(list.byId).find(row => (row.retainedBy.mainView ?? 0) > 0)?.id
}
