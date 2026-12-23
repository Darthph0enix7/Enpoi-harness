/**
 * Model-facing tool-schema snapshots and conservative plan-surface projection.
 *
 * Uses the same step admission the model receives (conditional `when` tools
 * excluded), attributes schema characters to catalog groups/MCP namespaces,
 * and projects a validated plan onto the visible schema list BEFORE anything
 * is mutated so an automatic plan that grows the tool list can be refused.
 *
 * @module dsh-enpoi-tool-optimization/surface
 */

import {
  groupAllowedForSeat,
  groupVisibleTo,
  toolMemberMatches,
  type ResolvedToolGroups,
  type ToolGroupDefinition,
} from '../../enpoi-tool-groups/src/catalog.js'
import type { PlanMcpRow, SessionToolItems, ValidatedPlan } from './plan.ts'
import type { AgentLike, StoreContext } from './state.ts'

/** One admitted tool-schema snapshot. */
export interface SurfaceSnapshot {
  readonly schemas: readonly unknown[]
  readonly count: number
  readonly chars: number
}

interface ToolsServiceLike {
  schemas?: (scope?: unknown, toolSet?: unknown) => readonly unknown[]
  resolve?: (context: { agent?: unknown; modelSelection?: unknown; signal: AbortSignal }) => Promise<{ dispose?: () => void } | undefined>
}

/** Tool name of one schema object, when readable. */
function schemaName(schema: unknown): string | undefined {
  if (schema === null || typeof schema !== 'object') return undefined
  const name = (schema as { readonly name?: unknown }).name
  return typeof name === 'string' ? name : undefined
}

function schemaChars(schema: unknown): number {
  try { return JSON.stringify(schema).length } catch { return 0 }
}

/**
 * Read the admitted model-facing schema list through the tools service (same
 * admission as `schemaStats`), disposing the temporary selection.
 * @param ctx - context carrying the optional tools service.
 * @param agent - viewing agent.
 * @returns admitted schemas and their serialized size.
 */
export async function readSurfaceSnapshot(ctx: StoreContext, agent: AgentLike): Promise<SurfaceSnapshot> {
  try {
    const tools = ctx.get('tools') as ToolsServiceLike | undefined
    if (typeof tools?.schemas !== 'function') return { schemas: [], count: 0, chars: 0 }
    let toolSet: { dispose?: () => void } | undefined
    if (typeof tools.resolve === 'function') {
      try {
        let selection: unknown = { provider: '', model: '' }
        try { selection = agent.model?.current?.() ?? selection } catch { /* fallback selection */ }
        toolSet = await tools.resolve({ agent, modelSelection: selection, signal: new AbortController().signal })
      } catch {
        toolSet = undefined
      }
    }
    try {
      const schemas = toolSet === undefined ? tools.schemas(agent) : tools.schemas(agent, toolSet)
      return { schemas, count: schemas.length, chars: JSON.stringify(schemas).length }
    } finally {
      try { toolSet?.dispose?.() } catch { /* selection teardown is best effort */ }
    }
  } catch {
    return { schemas: [], count: 0, chars: 0 }
  }
}

/**
 * Read every registered tool schema the raw registry exposes (global plus the
 * agent view), deduplicated by name. Used ONLY to estimate group schemas that
 * are currently filtered out, never as the current surface.
 */
export function readRawSchemas(ctx: StoreContext, agent: AgentLike): readonly unknown[] {
  const tools = ctx.get('tools') as ToolsServiceLike | undefined
  if (typeof tools?.schemas !== 'function') return []
  const out: unknown[] = []
  const seen = new Set<string>()
  const push = (list: readonly unknown[] | undefined): void => {
    if (!Array.isArray(list)) return
    for (const schema of list) {
      const name = schemaName(schema)
      if (name === undefined) continue
      if (seen.has(name)) continue
      seen.add(name)
      out.push(schema)
    }
  }
  try { push(tools.schemas()) } catch { /* global view unavailable */ }
  try { push(tools.schemas(agent)) } catch { /* agent view unavailable */ }
  return out
}

/** The namespace segment of an `mcp__<server>__<tool>` name, if any. */
export function mcpServerOfToolName(name: string): string | undefined {
  if (!name.startsWith('mcp__')) return undefined
  const rest = name.slice('mcp__'.length)
  const separator = rest.indexOf('__')
  return separator <= 0 ? undefined : rest.slice(0, separator)
}

/** Mounted namespace for one MCP row (`serverName` else id minus `-mcp`). */
export function mcpServerNameOf(row: Pick<PlanMcpRow, 'id' | 'serverName'>): string {
  return row.serverName ?? row.id.replace(/-mcp$/, '')
}

function groupMatchesSchema(group: ToolGroupDefinition, name: string): boolean {
  return group.members.some(member => toolMemberMatches(member, name))
}

/** Sum of serialized schema characters whose names belong to one group. */
export function groupSchemaChars(schemas: readonly unknown[], group: ToolGroupDefinition): number {
  let chars = 0
  for (const schema of schemas) {
    const name = schemaName(schema)
    if (name !== undefined && groupMatchesSchema(group, name)) chars += schemaChars(schema)
  }
  return chars
}

function mcpSchemaChars(schemas: readonly unknown[], server: string): number {
  let chars = 0
  for (const schema of schemas) {
    const name = schemaName(schema)
    if (name !== undefined && mcpServerOfToolName(name) === server) chars += schemaChars(schema)
  }
  return chars
}

/**
 * Largest single-request schema reduction realistically available from the
 * current surface: one unused attached on-demand group OR one unused mounted
 * MCP server (largest contribution, not their sum). Used groups and static or
 * built-in tools are never counted.
 * @param input - admitted schemas, catalog, seat, attached set, recent calls and MCP rows.
 * @returns reduction in schema characters (0 when nothing removable exists).
 */
export function largestRemovableSchemaChars(input: {
  readonly schemas: readonly unknown[]
  readonly catalog: ResolvedToolGroups
  readonly seat: string
  readonly attached: readonly string[]
  readonly recentCalls: Readonly<Record<string, number>>
  readonly mcpRows: readonly PlanMcpRow[] | undefined
}): number {
  const attachedSet = new Set(input.attached)
  const calledNames = Object.keys(input.recentCalls).filter(name => (input.recentCalls[name] ?? 0) > 0)
  let largest = 0

  for (const group of input.catalog.groups) {
    if (group.mode !== 'on-demand' || !group.enabled || !attachedSet.has(group.id)) continue
    if (!(groupVisibleTo(group, input.seat) || groupAllowedForSeat(input.catalog, group, input.seat))) continue
    const used = calledNames.some(name => group.members.some(member => toolMemberMatches(member, name)))
    if (used) continue
    const chars = groupSchemaChars(input.schemas, group)
    if (chars > largest) largest = chars
  }

  for (const row of input.mcpRows ?? []) {
    if (row.state !== 'mounted') continue
    const server = mcpServerNameOf(row)
    const used = calledNames.some(name => mcpServerOfToolName(name) === server)
    if (used) continue
    const chars = mcpSchemaChars(input.schemas, server)
    if (chars > largest) largest = chars
  }

  return largest
}

/** Projection outcome for one validated plan against the current snapshot. */
export interface PlanSurfaceProjection {
  readonly projectedChars: number
  readonly projectedCount: number
  readonly deltaChars: number
  readonly reductionChars: number
  readonly averageSchemaChars: number
  readonly addedChars: number
  readonly removedChars: number
}

/**
 * Project one validated plan onto the current visible schema list without
 * mutating anything. Circuit breaker for automatic runs: any growth or
 * insufficient reduction is visible before the first mutation or notice.
 * @param input - current snapshot, raw registry schemas, catalog, validated plan, MCP rows and items.
 * @returns projected schema characters/count and the signed delta.
 */
export function projectPlanSurface(input: {
  readonly snapshot: SurfaceSnapshot
  readonly rawSchemas: readonly unknown[]
  readonly catalog: ResolvedToolGroups
  readonly validated: ValidatedPlan
  readonly mcpRowsBefore: readonly PlanMcpRow[] | undefined
  readonly itemsBefore: SessionToolItems
  readonly itemsAfter: SessionToolItems
}): PlanSurfaceProjection {
  const { snapshot, validated } = input
  const detachedIds = new Set(validated.attachedBefore.filter(id => !validated.attachedAfter.includes(id)))
  const attachedNewIds = new Set(validated.attachedAfter.filter(id => !validated.attachedBefore.includes(id)))
  const detachedGroups = [...detachedIds].map(id => input.catalog.byId.get(id)).filter((group): group is ToolGroupDefinition => group !== undefined)
  const attachedGroups = [...attachedNewIds].map(id => input.catalog.byId.get(id)).filter((group): group is ToolGroupDefinition => group !== undefined)
  const mcpRows = input.mcpRowsBefore ?? []
  const unmountServers = new Set<string>()
  for (const id of validated.mcpUnmount) {
    const row = mcpRows.find(candidate => candidate.id === id)
    unmountServers.add(row === undefined ? id.replace(/-mcp$/, '') : mcpServerNameOf(row))
  }
  const mountRows = validated.mcpMount.map(id => mcpRows.find(candidate => candidate.id === id)).filter((row): row is PlanMcpRow => row !== undefined)

  const removesScriptTool = input.itemsBefore.scripts.length > 0 && input.itemsAfter.scripts.length === 0
  const addsScriptTool = input.itemsBefore.scripts.length === 0 && input.itemsAfter.scripts.length > 0

  const isRemoved = (schema: unknown): boolean => {
    const name = schemaName(schema)
    if (name === undefined) return false
    if (removesScriptTool && name === 'run_session_script') return true
    for (const group of detachedGroups) if (groupMatchesSchema(group, name)) return true
    const server = mcpServerOfToolName(name)
    if (server !== undefined && unmountServers.has(server)) return true
    return false
  }

  const remaining = snapshot.schemas.filter(schema => !isRemoved(schema))
  const remainingNames = new Set<string>()
  for (const schema of remaining) {
    const name = schemaName(schema)
    if (name !== undefined) remainingNames.add(name)
  }

  const added: unknown[] = []
  let syntheticAddedChars = 0
  let syntheticAddedCount = 0
  const addIfMissing = (schema: unknown): boolean => {
    const name = schemaName(schema)
    if (name === undefined || remainingNames.has(name)) return false
    remainingNames.add(name)
    added.push(schema)
    return true
  }

  const averageSchemaChars = snapshot.schemas.length > 0
    ? snapshot.schemas.reduce((sum, schema) => sum + schemaChars(schema), 0) / snapshot.schemas.length
    : 0
  for (const group of attachedGroups) {
    let addedCount = 0
    for (const schema of input.rawSchemas) {
      const name = schemaName(schema)
      if (name !== undefined && groupMatchesSchema(group, name) && addIfMissing(schema)) addedCount += 1
    }
    // The raw registry view can be seat/scope filtered; underestimate of an
    // addition would make a growing automatic plan look like a reduction, so
    // charge the measured average schema size for any member we could not see.
    const hasWildcard = group.members.some(member => member.includes('*'))
    const expectedCount = hasWildcard ? Math.max(addedCount, 1) : group.members.length
    const unknownCount = Math.max(0, expectedCount - addedCount)
    if (unknownCount > 0) {
      syntheticAddedChars += unknownCount * averageSchemaChars
      syntheticAddedCount += unknownCount
    }
  }
  for (const row of mountRows) {
    const server = mcpServerNameOf(row)
    let addedCount = 0
    for (const schema of input.rawSchemas) {
      const name = schemaName(schema)
      if (name !== undefined && mcpServerOfToolName(name) === server && addIfMissing(schema)) addedCount += 1
    }
    const expectedCount = Math.max(0, Math.floor(row.toolCount ?? 0))
    const unknownCount = Math.max(0, expectedCount - addedCount)
    if (unknownCount > 0) {
      syntheticAddedChars += unknownCount * averageSchemaChars
      syntheticAddedCount += unknownCount
    }
  }

  if (addsScriptTool) {
    for (const schema of input.rawSchemas) {
      if (schemaName(schema) === 'run_session_script') addIfMissing(schema)
    }
  }

  const projected = [...remaining, ...added]
  const projectedChars = JSON.stringify(projected).length + syntheticAddedChars
  const projectedCount = projected.length + syntheticAddedCount
  const removedChars = Math.max(0, snapshot.chars - JSON.stringify(remaining).length)
  const addedChars = Math.max(0, projectedChars - JSON.stringify(remaining).length)
  return {
    projectedChars,
    projectedCount,
    deltaChars: projectedChars - snapshot.chars,
    reductionChars: snapshot.chars - projectedChars,
    averageSchemaChars,
    addedChars,
    removedChars,
  }
}
