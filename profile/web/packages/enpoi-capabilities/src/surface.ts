/**
 * enpoi-capabilities — the model-visible tool surface, as a pure deny set.
 *
 * Upstream selects the tools for each step from
 * `ToolsService.view(agent).visible`, which applies every `tools.restrict()`
 * along the agent scope chain. The capabilities plugin therefore expresses its
 * surface policy as a scoped restriction (see `index.ts`): this module derives
 * the deny set from the session's effective state so it can be reused by the
 * installer and asserted directly in tests.
 *
 * The four guarantees:
 *   1. capability-disabled tools (minus the I15 PROTECTED set);
 *   2. tools whose effective policy resolves `deny` (never shown then refused;
 *      an `ask` stays visible because it is answerable);
 *   3. the seat/role deny and the read-only veto list (incl. mutating `peer_*`);
 *   4. tools of an MCP server outside the session's world.
 *
 * @module dsh-enpoi-capabilities/surface
 */

import type { PermissionPolicyConfig } from './policy'
import { mcpServerOfToolName } from './mcp-mounts'
import {
  READ_ONLY_VETO_TOOLS, advertisedToolNames, seatToolDenyFor,
} from './policy'
import { PROTECTED_CAPABILITIES } from './types'

/** Inputs to the per-agent surface derivation. */
export interface SurfaceDenyInput {
  /** Every globally registered tool name (the policy universe). */
  readonly universe: readonly string[]
  /** The session's effective capability toggles. */
  readonly capabilityTools: Readonly<Record<string, boolean>>
  /** The asking agent's role/seat id. */
  readonly role?: string
  /** The permission document (permissions.tools/agents/defaults). */
  readonly config: PermissionPolicyConfig
  /** The session's pinned approval policy, when logged. */
  readonly approvalPolicy?: string
  /** The session's effective sandbox mode. */
  readonly sandboxMode?: string
  /** The orchestration document's `seatToolDeny` override record. */
  readonly seatToolDenyDocument?: unknown
  /** Mounted MCP server names (catalog `serverName ?? id - '-mcp'`). */
  readonly mcpServerNames?: readonly string[]
  /** Mounted server names outside this session's MCP world. */
  readonly mcpHiddenServers?: ReadonlySet<string>
  /** Protected capabilities; defaults to the shipped I15 set. */
  readonly protectedCapabilities?: ReadonlySet<string>
}

/**
 * Derive the deny list for one agent's model-facing tool surface.
 * @param input - live session, policy, and registry inputs.
 * @returns sorted tool names that must be absent from the surface.
 */
export function surfaceDenySet(input: SurfaceDenyInput): string[] {
  const deny = new Set<string>()
  const protectedCapabilities = input.protectedCapabilities ?? PROTECTED_CAPABILITIES
  for (const [id, enabled] of Object.entries(input.capabilityTools)) {
    if (enabled === false && !protectedCapabilities.has(id)) deny.add(id)
  }
  const kept = new Set(advertisedToolNames(input.universe, input.approvalPolicy, {
    agent: input.role,
    config: input.config,
    sandboxMode: input.sandboxMode,
    mcpServerNames: input.mcpServerNames ?? [],
  }))
  for (const name of input.universe) {
    if (!kept.has(name)) deny.add(name)
  }
  for (const name of seatToolDenyFor(input.role, input.seatToolDenyDocument)) deny.add(name)
  if (input.sandboxMode === 'read-only') {
    for (const name of READ_ONLY_VETO_TOOLS) deny.add(name)
  }
  const hidden = input.mcpHiddenServers
  if (hidden !== undefined && hidden.size > 0) {
    for (const name of input.universe) {
      const server = mcpServerOfToolName(name)
      if (server !== undefined && hidden.has(server)) deny.add(name)
    }
  }
  return [...deny].sort()
}
