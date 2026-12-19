/**
 * Jarvis peer-tool policy (doc 120 C1 / lane w113 2a).
 *
 * The Jarvis worker uses the operator's own peer interconnect (sessions,
 * asks, discovery) without local approval prompts, bounded by an allowed
 * device list and an allowed workspace list. The shipped default is the
 * local `self` target plus every paired device, and the operator's home
 * directory (`~`). Destructive peer-admin tools (native exec, filesystem
 * write, settings change, update/restart) always ask unless the operator
 * explicitly opts in through `peer.allowDestructive` or an operator
 * permission row.
 *
 * This module is pure over its inputs (settings, pairing document path, tool
 * arguments) so it can be unit-tested and reused by both the capability
 * policy seam and the Jarvis plugin status surface.
 */
import { homedir } from 'node:os'
import { isAbsolute, normalize, resolve, sep } from 'node:path'
import { readPairingDocument } from '../../enpoi-peer-bridge/src/pairings.ts'

/** Jarvis peer policy settings (`peer` in the enpoi-jarvis settings). */
export interface PeerPolicySettings {
  readonly allowedDevices?: readonly string[]
  readonly allowedWorkspaces?: readonly string[]
  readonly allowDestructive?: boolean
}

/** Resolved policy with concrete device/workspace lists. */
export interface ResolvedPeerPolicy {
  /** Allowed device aliases/names (always includes `self` unless explicitly omitted). */
  readonly allowedDevices: readonly string[]
  /** Allowed workspace roots (expanded absolute prefixes; `*` allows every path). */
  readonly allowedWorkspaces: readonly string[]
  /** Whether destructive peer-admin tools may run without an ask. */
  readonly allowDestructive: boolean
}

/** One decision returned to the capability policy seam. */
export interface PeerPolicyDecision {
  readonly kind: 'allow' | 'ask' | 'deny'
  readonly reason?: string
}

/** Destructive peer-admin tools: ask unless the operator opts in. */
export const PEER_DESTRUCTIVE_TOOLS: readonly string[] = Object.freeze([
  'peer_exec', 'peer_fs_write', 'peer_settings_set', 'peer_update', 'peer_restart',
])

/** Shipped default allowed workspaces. */
export const DEFAULT_PEER_ALLOWED_WORKSPACES: readonly string[] = Object.freeze(['~'])

/** Device names that address this host itself (the local `self` target). */
const SELF_NAMES: ReadonlySet<string> = new Set(['self', 'local', 'localhost', '127.0.0.1'])

/** Read caller-role pairing aliases/names from a pairings document, best effort. */
function pairedDevices(pairingsPath: string): { aliases: string[]; nameToAlias: Map<string, string> } {
  const aliases: string[] = []
  const nameToAlias = new Map<string, string>()
  try {
    const doc = readPairingDocument(pairingsPath)
    for (const entry of doc.pairings) {
      if (entry.endpoint === undefined) continue
      const alias = entry.alias.trim()
      if (alias === '') continue
      if (!aliases.includes(alias)) aliases.push(alias)
      if (entry.peer.trim() !== '') nameToAlias.set(entry.peer.trim(), alias)
    }
  } catch { /* no pairings document: self remains the default target */ }
  return { aliases, nameToAlias }
}

/** Default pairings document path from the current DSH home. */
export function defaultPeerPairingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME !== undefined && env.DSH_HOME !== '' ? env.DSH_HOME : resolve(homedir(), '.dsh')
  return resolve(home, 'pairings.yaml')
}

/** Expand `~` and resolve a workspace path against the operator home. */
function expandWorkspace(value: string, home: string): string {
  const trimmed = value.trim()
  if (trimmed === '~') return normalize(home)
  if (trimmed.startsWith('~/')) return normalize(resolve(home, trimmed.slice(2)))
  return isAbsolute(trimmed) ? normalize(trimmed) : normalize(resolve(home, trimmed))
}

/**
 * Resolve the shipped defaults and operator settings into concrete lists.
 * @param settings - the `peer` settings block (may be empty).
 * @param options - pairings path and home override for tests.
 */
export function resolvePeerPolicy(
  settings: PeerPolicySettings | undefined,
  options: { readonly pairingsPath?: string; readonly home?: string } = {},
): ResolvedPeerPolicy & { readonly pairedAliases: readonly string[]; readonly nameToAlias: ReadonlyMap<string, string> } {
  const home = options.home ?? homedir()
  const pairingsPath = options.pairingsPath ?? defaultPeerPairingsPath()
  const paired = pairedDevices(pairingsPath)
  const configuredDevices = (settings?.allowedDevices ?? []).map(entry => entry.trim()).filter(entry => entry !== '')
  // An empty configured list means the shipped default: the local self target
  // plus every paired device. The builder below always keeps `self`.
  const allowedDevices = configuredDevices.length === 0
    ? ['self', ...paired.aliases]
    : configuredDevices
  const configuredWorkspaces = (settings?.allowedWorkspaces ?? []).map(entry => entry.trim()).filter(entry => entry !== '')
  const allowedWorkspaces = (configuredWorkspaces.length === 0 ? [...DEFAULT_PEER_ALLOWED_WORKSPACES] : configuredWorkspaces)
    .map(entry => entry === '*' ? '*' : expandWorkspace(entry, home))
  return {
    allowedDevices,
    allowedWorkspaces,
    allowDestructive: settings?.allowDestructive === true,
    pairedAliases: paired.aliases,
    nameToAlias: paired.nameToAlias,
  }
}

function stringArgs(args: unknown): Record<string, unknown> {
  return args !== null && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {}
}

/** All target device strings named by one peer tool call. */
function targetDevices(args: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const key of ['alias', 'device', 'peer', 'target', 'to']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') out.push(value.trim())
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === 'string' && item.trim() !== '') out.push(item.trim())
    }
  }
  return [...new Set(out)]
}

function deviceAllowed(
  targets: readonly string[],
  policy: ReturnType<typeof resolvePeerPolicy>,
): boolean {
  const allowed = new Set(policy.allowedDevices.map(name => name.toLowerCase()))
  if (allowed.has('*')) return true
  // No explicit target on a discovery tool means "every paired device": allowed
  // only when every known paired device is in the allowed list (or defaults).
  if (targets.length === 0) {
    if (policy.pairedAliases.length === 0) return allowed.has('self') || allowed.has('local')
    return policy.pairedAliases.every(alias => allowed.has(alias.toLowerCase()))
  }
  for (const target of targets) {
    const lower = target.toLowerCase()
    if (SELF_NAMES.has(lower) && (allowed.has('self') || allowed.has('local'))) continue
    if (allowed.has(lower)) continue
    const mapped = policy.nameToAlias.get(target) ?? policy.nameToAlias.get(lower)
    if (mapped !== undefined && allowed.has(mapped.toLowerCase())) continue
    return false
  }
  return true
}

function pathUnderRoot(candidate: string, root: string, home: string): boolean {
  if (root === '*') return true
  const path = expandWorkspace(candidate, home)
  return path === root || path.startsWith(`${root}${sep}`)
}

/** Workspace path arguments one peer tool call names (cwd/path/workspace). */
function workspaceTargets(args: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const key of ['cwd', 'path', 'workspace', 'directory', 'dir']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') out.push(value.trim())
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === 'string' && item.trim() !== '') out.push(item.trim())
    }
  }
  return [...new Set(out)]
}

function workspacesAllowed(
  targets: readonly string[],
  policy: ReturnType<typeof resolvePeerPolicy>,
  home: string,
): boolean {
  if (targets.length === 0) return true
  return targets.every(target => policy.allowedWorkspaces.some(root => pathUnderRoot(target, root, home)))
}

/**
 * Decide one Jarvis-seat peer tool call against the allowed device/workspace
 * lists. Returns undefined for tools outside the peer family.
 * @param toolName - wire tool name.
 * @param args - raw tool arguments.
 * @param policy - resolved policy from {@link resolvePeerPolicy}.
 * @param home - operator home used to expand `~` paths.
 */
export function decidePeerTool(
  toolName: string,
  args: unknown,
  policy: ReturnType<typeof resolvePeerPolicy>,
  home: string = homedir(),
): PeerPolicyDecision | undefined {
  if (!toolName.startsWith('peer_')) return undefined
  const record = stringArgs(args)
  const destructive = PEER_DESTRUCTIVE_TOOLS.includes(toolName)
  if (destructive && !policy.allowDestructive) {
    return {
      kind: 'ask',
      reason: `${toolName} is a destructive peer-admin tool; it asks unless the operator sets enpoi-jarvis peer.allowDestructive or an operator permission row allows it`,
    }
  }
  const devices = targetDevices(record)
  if (!deviceAllowed(devices, policy)) {
    return {
      kind: 'ask',
      reason: `${toolName} targets ${devices.length === 0 ? 'a device' : devices.join(', ')} outside the Jarvis peer allowedDevices list (${policy.allowedDevices.join(', ')})`,
    }
  }
  const workspaces = workspaceTargets(record)
  if (!workspacesAllowed(workspaces, policy, home)) {
    return {
      kind: 'ask',
      reason: `${toolName} targets a workspace outside the Jarvis peer allowedWorkspaces list (${policy.allowedWorkspaces.join(', ')})`,
    }
  }
  return { kind: 'allow', reason: 'within the Jarvis peer allowed devices and workspaces' }
}
