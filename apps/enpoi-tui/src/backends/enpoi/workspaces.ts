/**
 * Enpoi Host workspace browser source.
 *
 * The Web sidebar reads the authoritative Workspace ledger through
 * `workspace/list` (T1 first used the `workspace/follow` baseline before the
 * unary endpoint existed). The TUI session browser asks for the same value so
 * named workspace identity, order and membership are preserved instead of
 * being synthesized from distinct session cwds.
 * @module enpoi/workspaces
 */

import type { WorkspaceBrowserEntry } from '../../agent/capabilities.js'
import type { EnpoiClient } from './client.js'

interface WireWorkspace {
  readonly workspaceId?: unknown
  readonly path?: unknown
  readonly title?: unknown
  readonly sessionIds?: unknown
  readonly hideSessions?: unknown
}

interface WireWorkspaceBaseline {
  readonly items?: unknown
  readonly archivedSessionIds?: unknown
}

/** One complete Workspace baseline (rows plus the archived id set). */
export interface WorkspaceBaselineValue {
  readonly entries: readonly WorkspaceBrowserEntry[]
  readonly archivedSessionIds: readonly string[]
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** Map one authoritative Workspace row to the browser entry vocabulary. */
function toEntry(row: WireWorkspace): WorkspaceBrowserEntry | undefined {
  const id = asString(row.workspaceId)
  const path = asString(row.path)
  if (id === undefined || path === undefined || path === '') return undefined
  return {
    id,
    path,
    title: asString(row.title) ?? path,
    present: true,
    sessionCount: asArray(row.sessionIds).length,
    hidden: row.hideSessions === true,
  }
}

function parseBaseline(value: WireWorkspaceBaseline): WorkspaceBaselineValue {
  return {
    entries: asArray(value.items)
      .map(item => toEntry(item as WireWorkspace))
      .filter((entry): entry is WorkspaceBrowserEntry => entry !== undefined),
    archivedSessionIds: asArray(value.archivedSessionIds).filter((id): id is string => typeof id === 'string'),
  }
}

/**
 * Older Hosts registered only the `workspace/follow` stream: read its first
 * baseline frame and close the stream. This is the T1 path the unary
 * `workspace/list` replaced, kept as a fallback so the session manager still
 * groups by the real ledger on a Host that predates the unary endpoint.
 */
function readBaselineViaFollow(client: EnpoiClient): Promise<WorkspaceBaselineValue | undefined> {
  return new Promise((resolve) => {
    let settled = false
    let streamId: string | undefined
    const finish = (value: WorkspaceBaselineValue | undefined): void => {
      if (settled) return
      settled = true
      if (streamId !== undefined) client.closeStream(streamId)
      resolve(value)
    }
    const timer = setTimeout(() => finish(undefined), 3_000)
    try {
      streamId = client.open('workspace/follow', {}, {
        onItem(value) {
          const frame = value as { type?: unknown; value?: unknown }
          if (frame?.type !== 'baseline') return
          clearTimeout(timer)
          finish(parseBaseline((frame.value ?? {}) as WireWorkspaceBaseline))
        },
        onEnd() { clearTimeout(timer); finish(undefined) },
        onError() { clearTimeout(timer); finish(undefined) },
      })
    } catch {
      clearTimeout(timer)
      finish(undefined)
    }
  })
}

/**
 * Read the complete workspace baseline once. Prefers `workspace/list`; an
 * older Host (404) falls back to the first `workspace/follow` baseline. An
 * absent ledger resolves to an empty baseline: the session browser then keeps
 * its cwd-derived fallback grouping, which is exactly the pre-Host behaviour.
 */
export async function readWorkspaceBaseline(client: EnpoiClient): Promise<WorkspaceBaselineValue> {
  try {
    const value = await client.rpc('workspace/list', {}) as WireWorkspaceBaseline
    return parseBaseline(value)
  } catch {
    return await readBaselineViaFollow(client) ?? { entries: [], archivedSessionIds: [] }
  }
}

/** Read the Workspace rows, with the follow-stream fallback above. */
export async function readWorkspaceEntries(client: EnpoiClient): Promise<readonly WorkspaceBrowserEntry[]> {
  return (await readWorkspaceBaseline(client)).entries
}
