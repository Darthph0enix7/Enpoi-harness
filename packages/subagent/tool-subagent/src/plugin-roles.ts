/**
 * Plugin-owned subagent role descriptors (`ctx.subagentRoles`).
 *
 * A plugin registers a role for its own lifetime. The effective registry is
 * the code defaults, then plugin descriptors, then the operator's
 * `enpoi-orchestration.roles` document: an operator entry always wins for the
 * same id, and a plugin can never re-enable an operator-disabled role.
 *
 * @module @deepseek-ai/dsh-tool-subagent/plugin-roles
 */

import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { RoleGroup } from './index.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Plugin-contributed subagent roles; absent unless a root composition mounts {@link PluginRoleRegistry}. */
    subagentRoles?: PluginRoleRegistry
  }
}

/** One role descriptor a plugin contributes. */
export interface PluginRoleDescriptor {
  /** Registry id used by the `role` tool parameter and settings keys. */
  readonly id: string
  /** Contributing plugin id, shown to operators as `plugin:<source>`. */
  readonly source: string
  /** Display label; defaults to the role id on operator surfaces. */
  readonly label?: string
  /** Child system-prompt persona. */
  readonly persona: string
  /** Fleet grouping hint. */
  readonly group?: RoleGroup
  /** Whether a Fleet seat row shows this role (default true). */
  readonly seat?: boolean
  /** Whether the generic delegation tool may spawn it (default true). */
  readonly spawnable?: boolean
  /** Child tool surface; replaces the role's built-in deny map. */
  readonly tools?: { readonly available: readonly string[] }
  /** Optional per-role child model route (provider/model plus optional chain id). */
  readonly route?: { readonly provider: string; readonly model: string; readonly chain?: string }
  /** Optional Jarvis-owned MCP server ids this role may use (empty/absent = all mounted). */
  readonly mcp?: readonly string[]
  /** Optional skill allowlist for children of this role (empty/absent = normal catalog). */
  readonly skills?: readonly string[]
}

/**
 * Registration stack per role id. The last registration for an id is the
 * effective plugin descriptor; disposing it restores the previous one.
 */
export class PluginRoleRegistry extends Service {
  private readonly stacks = new Map<string, PluginRoleDescriptor[]>()

  constructor(ctx: Context) {
    super(ctx, 'subagentRoles')
  }

  /**
   * Contribute one descriptor for the caller's lifetime.
   * `ctx.effect(() => ctx.subagentRoles.register(spec))` owns the disposal.
   * @param descriptor - the role to expose; `id`, `source`, and `persona` are required.
   * @returns an idempotent disposer that restores any previous registration for the id.
   */
  register(descriptor: PluginRoleDescriptor): () => void {
    if (descriptor.id.trim() === '') throw new TypeError('plugin role id must not be empty')
    if (descriptor.source.trim() === '') throw new TypeError(`plugin role ${descriptor.id} must name its source`)
    if (typeof descriptor.persona !== 'string' || descriptor.persona.trim() === '') {
      throw new TypeError(`plugin role ${descriptor.id} must carry a persona`)
    }
    if (descriptor.tools !== undefined && descriptor.tools.available.some(name => typeof name !== 'string')) {
      throw new TypeError(`plugin role ${descriptor.id} has a non-string tool name`)
    }
    const stack = this.stacks.get(descriptor.id) ?? []
    stack.push(descriptor)
    this.stacks.set(descriptor.id, stack)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this.stacks.get(descriptor.id)
      if (current === undefined) return
      const index = current.indexOf(descriptor)
      if (index < 0) return
      current.splice(index, 1)
      if (current.length === 0) this.stacks.delete(descriptor.id)
    }
  }

  /**
   * Snapshot the effective plugin descriptors (latest registration wins).
   * @returns a detached id-to-descriptor map.
   */
  effective(): ReadonlyMap<string, PluginRoleDescriptor> {
    const out = new Map<string, PluginRoleDescriptor>()
    for (const [id, stack] of this.stacks) {
      const latest = stack.at(-1)
      if (latest !== undefined) out.set(id, latest)
    }
    return out
  }
}
