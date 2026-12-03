/** Read-only projection of the current Cordis Loader plugin entries. */

import type { Context, FiberState } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
// Type-only: the optional agent-preset roster resolved through `ctx.get`.
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-app-boot'
import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
// Typert-generated ./typert and ./remote artifacts import Zod at runtime.
import type {} from 'zod'
import type {
  AgentPresetPluginGroup,
  PluginEntryId,
  PluginFiberPhase,
  PluginInventoryEntry,
  PluginInventorySnapshot,
} from './types.ts'

export type * from './types.ts'

/**
 * How long one inventory read waits for the agent-preset roster to settle
 * before answering without its composition rows. A wedged or slow preset mount
 * must not leave the whole Plugins page on its loading skeleton: the roster is
 * diagnostic detail, while the Loader entries and management availability are
 * what the page needs to list anything.
 */
export const PRESET_INVENTORY_TIMEOUT_MS = 5_000

/** Options for one inventory read. */
export interface ReadPluginInventoryOptions {
  /** Bound for the preset roster; defaults to {@link PRESET_INVENTORY_TIMEOUT_MS}. */
  readonly presetTimeoutMs?: number
  /**
   * Include each agent preset's composition rows. A caller that only needs the
   * Loader entries and management availability (the Plugins page) passes
   * `false` so a slow preset audit cannot hold the list; defaults to true.
   */
  readonly includeAgentPresets?: boolean
}

/**
 * Resolve a promise, or `undefined` when it outlives the bound or rejects.
 * The losing promise keeps its own handlers, so a late rejection is never
 * reported as unhandled.
 * @param promise - work whose completion is not worth blocking a read on.
 * @param timeoutMs - upper bound in milliseconds.
 * @returns the settled value, or undefined on timeout/failure.
 */
async function settlementWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => { resolve(undefined) }, timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([promise, timeout])
  } catch {
    return undefined
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Brand an existing Loader-tree entry id at the owning boundary.
 * @param value - the entry id as the Loader tree spells it.
 * @returns the same id as the inventory's branded entry id.
 */
export function pluginEntryId(value: string): PluginEntryId {
  return value as PluginEntryId
}

/** Runtime mirror: FiberState is a cross-package const enum. */
const FIBER_STATE = {
  PENDING: 0 as FiberState.PENDING,
  LOADING: 1 as FiberState.LOADING,
  ACTIVE: 2 as FiberState.ACTIVE,
  FAILED: 3 as FiberState.FAILED,
  DISPOSED: 4 as FiberState.DISPOSED,
  UNLOADING: 5 as FiberState.UNLOADING,
} as const

/** Complete public projection of Cordis Fiber states. */
const FIBER_PHASE = {
  [FIBER_STATE.PENDING]: 'pending',
  [FIBER_STATE.LOADING]: 'loading',
  [FIBER_STATE.ACTIVE]: 'active',
  [FIBER_STATE.FAILED]: 'failed',
  [FIBER_STATE.DISPOSED]: null,
  [FIBER_STATE.UNLOADING]: 'unloading',
} as const satisfies Record<FiberState, PluginFiberPhase>

/** Remote-only service exposing the Loader's current non-group entry state. */
export class PluginInventoryGateway extends TypertRemoteService {
  static inject = ['loader']

  constructor(ctx: Context) {
    super(ctx, 'pluginInventory')
  }

  /**
   * Read the Loader directly on every call. Cordis's internal plugin/status
   * events already maintain Entry.fiber and Fiber.state, so a second cache
   * would only add another lifecycle truth to keep synchronized.
   *
   * When an agent-preset roster is composed, the snapshot also carries each
   * preset's composition rows, because those rows — not the Loader's own
   * entries — are where a deployment that mounts the roster runs its
   * model-facing plugins.
   * @returns Current non-group Loader entries in Loader order, with optional display metadata
   * and per-preset compositions when a roster is composed.
   */
  @Remote('list')
  async list(options?: { readonly includeAgentPresets?: boolean }): Promise<PluginInventorySnapshot> {
    return readPluginInventory(this.ctx, options ?? {})
  }
}

export default PluginInventoryGateway

/**
 * One in-flight default read per host context. The Plugins page asks the
 * inventory endpoint and pluginManager.listPlugins together; both need the
 * same projection, so join them instead of walking the Loader and auditing
 * every preset twice. A read is not cached after it settles: Cordis events are
 * the lifecycle truth, and callers always observe the current tree.
 */
const IN_FLIGHT = new WeakMap<Context, Promise<PluginInventorySnapshot>>()

/** Read current Loader entries and optional preset compositions.
 * @param ctx Context with the Loader service.
 * @param options Preset-roster bound; a custom bound bypasses the shared read.
 * @returns Current inventory with optional display metadata and no settled cache.
 */
export function readPluginInventory(
  ctx: Context,
  options: ReadPluginInventoryOptions = {},
): Promise<PluginInventorySnapshot> {
  if (options.presetTimeoutMs !== undefined) return computePluginInventory(ctx, options)
  const existing = IN_FLIGHT.get(ctx)
  if (existing !== undefined) return existing
  const pending = computePluginInventory(ctx, options)
  IN_FLIGHT.set(ctx, pending)
  void pending.then(
    () => { if (IN_FLIGHT.get(ctx) === pending) IN_FLIGHT.delete(ctx) },
    () => { if (IN_FLIGHT.get(ctx) === pending) IN_FLIGHT.delete(ctx) },
  )
  return pending
}

/** Compute one inventory projection from the live Loader and preset roster.
 * @param ctx Context with the Loader service.
 * @param options Preset-roster bound.
 * @returns The projection for this call.
 */
async function computePluginInventory(
  ctx: Context,
  options: ReadPluginInventoryOptions,
): Promise<PluginInventorySnapshot> {
  const entries: PluginInventoryEntry[] = []
  const packages = ctx.get('pluginPackages')
  for (const entry of ctx.loader.entries()) {
    if (entry.options.group) continue
    const base = entry.parent.tree.ctx.baseUrl
    const meta = base === undefined ? undefined : packages?.metaOf(entry.options.name, base)
    const fiber = entry.fiber
    const fiberPhase = fiber === undefined ? null : FIBER_PHASE[fiber.state]
    let diagnostic: string | undefined
    if (fiber !== undefined && fiberPhase === 'failed') {
      try { await fiber.await() } catch (error) { diagnostic = error instanceof Error ? error.message : String(error) }
    }
    entries.push({
      entryId: pluginEntryId(entry.id),
      moduleName: entry.options.name,
      enabled: !entry.disabled,
      fiberPhase,
      ...diagnostic === undefined ? {} : { diagnostic },
      ...meta === undefined ? {} : { meta },
    })
  }
  const management = ctx.get('pluginManager') === undefined ? {} : { managementAvailable: true }
  if (options.includeAgentPresets === false) return { entries, ...management }
  const presets = ctx.get('agentPresets')
  if (presets === undefined) return { entries, ...management }
  const compositions = await settlementWithin(
    presets.compositionInventory(),
    options.presetTimeoutMs ?? PRESET_INVENTORY_TIMEOUT_MS,
  )
  // A slow preset mount is diagnostic detail, not a reason to hide the bundle
  // list: answer with the Loader entries and management availability instead.
  if (compositions === undefined) return { entries, ...management }
  const agentPresets: AgentPresetPluginGroup[] = compositions.map(
    composition => ({
      ...composition,
      rows: composition.rows.map(({ fiberState, ...row }) => {
        const meta = ctx.baseUrl === undefined ? undefined : packages?.metaOf(row.moduleName, ctx.baseUrl)
        return {
          ...row,
          fiberPhase: fiberState === undefined ? null : FIBER_PHASE[fiberState],
          ...meta === undefined ? {} : { meta },
        }
      }),
    }),
  )
  return { entries, agentPresets, ...management }
}
