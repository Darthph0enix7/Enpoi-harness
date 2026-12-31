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
import { withLocalPeer } from '@deepseek-ai/dsh-api-peer'
import { readPairingDocument, loadCallerPairing, dialAlias } from '../../enpoi-peer-bridge/src/pairings.ts'
import { PeerClient } from '../../enpoi-peer-bridge/src/peer-client.ts'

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

/**
 * Destructive peer tools that ask unless the operator opts in or the call
 * carries `userConfirmed: true`. Device approval/revocation/sharing/mode tools
 * are NOT here: their own `userConfirmed` gate is the single confirmation, so
 * the policy must not add a second question or a Full-access denial.
 */
export const PEER_DESTRUCTIVE_TOOLS: readonly string[] = Object.freeze([
  'peer_update', 'peer_restart',
])

/**
 * Shell commands that delete data, wipe or uninstall: ask unless opted in or
 * `userConfirmed: true`. This is a guard against accidents, not a security
 * boundary: a determined caller can obfuscate a command past any pattern.
 */
const DESTRUCTIVE_COMMAND_PATTERNS: readonly RegExp[] = Object.freeze([
  // Unix rm at command position (plain rm of files, rm -rf, sudo rm).
  /(?:^|[;&|]\s*|\b(?:sudo|doas)\s+)rm\s+/iu,
  // Windows PowerShell Remove-Item and its aliases with -Recurse/-Force.
  /\b(?:remove-item|ri)\b[^\n]*\s-(?:recurse|force|r|f)\b/iu,
  // cmd.exe del/erase/rd/rmdir with /s or /q, or PowerShell flags.
  /\b(?:del|erase|rd|rmdir)\b[^\n]*(?:\/[sq]\b|-recurse\b|-force\b)/iu,
  // Disk/volume destruction on Windows, macOS and Linux.
  /\b(?:clear-disk|format-volume|diskpart)\b/iu,
  /\bdiskutil\s+erase\w*/iu,
  /\bdd\s+[^\n]*\bof=/iu,
  /(?:^|[;&|]\s*|\b(?:sudo|doas)\s+)mkfs(?:\.\w+)?\b/iu,
  /(?:^|[;&|]\s*|\b(?:sudo|doas)\s+)wipe(?:fs)?\s+/iu,
  /(?:^|[;&|]\s*|\b(?:sudo|doas)\s+)shred\s+/iu,
  /(?:^|[;&|]\s*|\b(?:sudo|doas)\s+)truncate\s+/iu,
  /\bformat\s+[a-z]:/iu,
  // find ... -delete.
  /\bfind\b[^\n]*\s-delete\b/iu,
  // Package removal/uninstall.
  /\b(?:apt|apt-get|dnf|yum|pacman|apk)\s+(?:remove|purge|autoremove|erase)\b/iu,
  /\b(?:pip|pip3|npm|pnpm|yarn|conda|brew|cargo|gem|go)\s+(?:uninstall|remove|purge)\b/iu,
  /(?:^|[;&|]\s*|\b(?:sudo|doas)\s+)uninstall\s+/iu,
  // Docker/Compose and git destructive operations.
  /\bdocker\s+(?:rm|rmi|system\s+prune|volume\s+rm)\b/iu,
  /\bdocker(?:-compose|\s+compose)\s+down\b[^\n]*\s-v\b/iu,
  /\bgit\s+clean\s+-[a-zA-Z]*f/iu,
  /\bgit\s+reset\s+--hard\b/iu,
  // SQL data destruction.
  /\bdrop\s+(?:database|table)\b/iu,
])

/** Every text peer_exec may run: command string, argv list, script or stdin. */
function commandTextsOf(args: Record<string, unknown>): string[] {
  const out: string[] = []
  const push = (value: unknown): void => {
    if (typeof value === 'string' && value.trim() !== '') out.push(value)
    else if (Array.isArray(value)) {
      const parts = value.filter((item): item is string => typeof item === 'string')
      if (parts.length > 0) out.push(parts.join(' '))
    }
  }
  push(args.command)
  push(args.args)
  push(args.argv)
  push(args.script)
  push(args.stdin)
  return out
}

/** Whether a peer_exec command is destructive (deletes data, wipes or uninstalls). */
function destructiveCommandOf(args: Record<string, unknown>): string | undefined {
  for (const text of commandTextsOf(args)) {
    if (DESTRUCTIVE_COMMAND_PATTERNS.some(pattern => pattern.test(text))) return text
  }
  return undefined
}

/** Whether peer_settings_set changes widen access (enable a provider or unhide a model). */
function settingsWideningOf(args: Record<string, unknown>): string | undefined {
  const changes = args.changes
  if (!Array.isArray(changes)) return undefined
  for (const change of changes) {
    if (change === null || typeof change !== 'object') continue
    const record = change as Record<string, unknown>
    if (record.kind === 'provider-enabled' && record.enabled === true) return 'provider-enabled'
    if (record.kind === 'model-visibility' && record.hidden === false) return 'model-visibility'
  }
  return undefined
}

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
      if (entry.pairId !== undefined && entry.pairId.trim() !== '') nameToAlias.set(entry.pairId.trim(), alias)
      for (const other of entry.otherNames ?? []) {
        if (other.trim() !== '') nameToAlias.set(other.trim(), alias)
      }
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
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return normalize(resolve(home, trimmed.slice(2)))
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
  if (!toolName.startsWith('peer_') && !toolName.startsWith('device_')) return undefined
  const record = stringArgs(args)
  const isDeviceTool = toolName.startsWith('device_')
  const userConfirmed = record.userConfirmed === true
  const destructiveCommand = toolName === 'peer_exec' ? destructiveCommandOf(record) : undefined
  const wideningSettings = toolName === 'peer_settings_set' ? settingsWideningOf(record) : undefined
  const destructive = PEER_DESTRUCTIVE_TOOLS.includes(toolName) || destructiveCommand !== undefined || wideningSettings !== undefined
  if (destructive && !policy.allowDestructive && !userConfirmed) {
    const what = destructiveCommand !== undefined
      ? 'runs a destructive command'
      : wideningSettings !== undefined
        ? `widens access (${wideningSettings})`
        : 'is a destructive peer tool'
    return {
      kind: 'ask',
      reason: `${toolName} ${what}: ask the owner, then repeat with userConfirmed: true (or set enpoi-jarvis peer.allowDestructive / an operator permission row)`,
    }
  }
  const devices = targetDevices(record)
  // Device tools name pending request ids, stick ids or not-yet-paired names;
  // only an explicit device/alias target is checked against the allowed list.
  if ((!isDeviceTool || devices.length > 0) && !deviceAllowed(devices, policy)) {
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


/** Session-addressed tools whose effective workspace must be resolved when no path argument is given. */
const SESSION_WORKSPACE_TOOLS: ReadonlySet<string> = new Set([
  'peer_ask', 'peer_answer', 'peer_read', 'peer_peek', 'peer_rename', 'peer_archive', 'peer_asks', 'peer_cancel',
  'peer_switch_model', 'peer_dispatch', 'peer_create',
])

/** Lookup input for resolving an existing peer session's workspace. */
export interface PeerSessionWorkspaceQuery {
  readonly alias?: string
  readonly device?: string
  readonly sessionId?: string
}

/** Result of resolving a session workspace on the peer. */
export interface PeerSessionWorkspaceResolution {
  /** `exists` (scope read), `absent` (no session yet), or `unknown` (could not tell). */
  readonly status: 'exists' | 'absent' | 'unknown'
  readonly cwd?: string
  readonly workspace?: string
  readonly source: 'peer_sessions' | 'peer_state' | 'unknown'
}

/** Resolver seam used by {@link decidePeerToolAsync}. */
export type PeerSessionWorkspaceResolver = (query: PeerSessionWorkspaceQuery) => Promise<PeerSessionWorkspaceResolution>

/** Minimal local peer service shape needed to resolve sessions in-process. */
interface LocalPeerServiceLike {
  readonly [method: string]: unknown
}

/** Options for building the bridge-backed session workspace resolver. */
export interface PeerSessionWorkspaceResolverOptions {
  readonly pairingsPath: string
  /** Accessor for the mounted local peer service (`self`/`local` targets). */
  readonly localService?: () => LocalPeerServiceLike | undefined
  readonly device?: string
  readonly fetch?: typeof fetch
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function sessionQueryOf(args: Record<string, unknown>): PeerSessionWorkspaceQuery {
  const alias = stringValue(args.alias) ?? stringValue(args.device) ?? stringValue(args.peer)
    ?? stringValue(args.target) ?? stringValue(args.to)
  const sessionId = stringValue(args.sessionId) ?? stringValue(args.session)
  return {
    ...(alias === undefined ? {} : { alias }),
    ...(typeof args.device === 'string' && args.device !== '' ? { device: args.device } : {}),
    ...(sessionId === undefined ? {} : { sessionId }),
  }
}

function isLocalTarget(alias: string): boolean {
  const lowered = alias.toLowerCase()
  return lowered === 'self' || lowered === 'local'
}

function entryResolution(entry: Record<string, unknown> | undefined, source: 'peer_sessions' | 'peer_state'): PeerSessionWorkspaceResolution {
  if (entry === undefined) return { status: 'absent', source }
  const cwd = stringValue(entry.cwd)
  const workspace = stringValue(entry.workspaceTitle) ?? stringValue(entry.workspaceId)
  return {
    status: 'exists',
    ...(cwd === undefined ? {} : { cwd }),
    ...(workspace === undefined ? {} : { workspace }),
    source,
  }
}

function sessionPageResolution(
  page: Record<string, unknown>,
  sessionId: string | undefined,
  source: 'peer_sessions' | 'peer_state',
): PeerSessionWorkspaceResolution {
  const sessions = Array.isArray(page.sessions) ? page.sessions.map(recordOf) : []
  const match = sessionId === undefined
    ? sessions.find(entry => entry.bound === true)
    : sessions.find(entry => entry.sessionId === sessionId)
  if (match === undefined) {
    if (sessionId !== undefined) return { status: 'absent', source }
    return { status: 'absent', source }
  }
  return entryResolution(match, source)
}

async function resolveLocalSessionWorkspace(
  service: LocalPeerServiceLike,
  query: PeerSessionWorkspaceQuery,
): Promise<PeerSessionWorkspaceResolution> {
  const sessionsFn = service.sessions
  if (typeof sessionsFn !== 'function') return { status: 'unknown', source: 'unknown' }
  let sessionId = query.sessionId
  const stateFn = service.state
  if (sessionId === undefined && typeof stateFn === 'function') {
    try {
      const state = recordOf(await withLocalPeer(() => Promise.resolve(
        (stateFn as (input: unknown) => unknown).call(service, { target: { kind: 'alias', alias: 'self' } }),
      )))
      sessionId = stringValue(recordOf(state.target).sessionId)
    } catch { /* fall through to bound-entry discovery */ }
  }
  try {
    const page = recordOf(await withLocalPeer(() => Promise.resolve(
      (sessionsFn as (input: unknown) => unknown).call(service, {
        alias: 'self',
        ...(sessionId === undefined ? { limit: 100 } : { query: sessionId, limit: 10 }),
      }),
    )))
    return sessionPageResolution(page, sessionId, sessionId === undefined ? 'peer_state' : 'peer_sessions')
  } catch {
    return { status: 'unknown', source: 'unknown' }
  }
}

async function resolveRemoteSessionWorkspace(
  options: PeerSessionWorkspaceResolverOptions,
  query: PeerSessionWorkspaceQuery,
): Promise<PeerSessionWorkspaceResolution> {
  const alias = query.alias ?? (query.device !== undefined && isLocalTarget(query.device) ? query.device : undefined)
  if (alias === undefined) return { status: 'unknown', source: 'unknown' }
  if (isLocalTarget(alias)) {
    const service = options.localService?.()
    return service === undefined
      ? { status: 'unknown', source: 'unknown' }
      : await resolveLocalSessionWorkspace(service, query)
  }
  let pairing
  let documentDevice: string | undefined
  try {
    const loaded = loadCallerPairing(options.pairingsPath, alias)
    pairing = loaded.pairing
    documentDevice = loaded.document.device
  } catch {
    return { status: 'unknown', source: 'unknown' }
  }
  const headers: Record<string, string> = pairing.outboundToken === undefined
    ? {}
    : { authorization: `Bearer ${pairing.outboundToken}` }
  const plain = [pairing.endpoint, ...pairing.endpoints ?? []].some(url => /^http:/u.test(url))
  const seal = plain && pairing.localPairId !== undefined && pairing.sealKey !== undefined
    ? { pairId: pairing.localPairId, sealKey: pairing.sealKey }
    : undefined
  const client = new PeerClient({
    endpoint: pairing.endpoint,
    ...(pairing.endpoints === undefined ? {} : { endpoints: pairing.endpoints }),
    device: options.device ?? documentDevice ?? pairing.peer,
    headers,
    ...(seal === undefined ? {} : { seal }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  })
  const remoteAlias = dialAlias(pairing)
  let sessionId = query.sessionId
  let stateConfirmed = false
  if (sessionId === undefined && pairing.remoteSessionId !== undefined) {
    sessionId = pairing.remoteSessionId
  }
  try {
    if (sessionId === undefined) {
      try {
        const state = recordOf(await client.state({ kind: 'alias', alias: remoteAlias }) as unknown)
        const pinned = stringValue(recordOf(state.target).sessionId)
        if (pinned !== undefined) {
          sessionId = pinned
          stateConfirmed = true
        }
      } catch { /* discovery below may still answer */ }
    }
    const page = recordOf(await client.sessions({
      alias: remoteAlias,
      ...(sessionId === undefined ? { limit: 100 } : { query: sessionId, limit: 10 }),
    }) as unknown)
    const resolved = sessionPageResolution(page, sessionId, stateConfirmed ? 'peer_state' : 'peer_sessions')
    if (resolved.status === 'exists' || sessionId === undefined) return resolved
    // Session id was explicit but absent from discovery: confirm with state.
    try {
      const state = recordOf(await client.state({ kind: 'session', sessionId }) as unknown)
      if (stringValue(recordOf(state.target).sessionId) === sessionId) {
        return { status: 'exists', source: 'peer_state' }
      }
    } catch { /* fall through */ }
    return resolved
  } catch {
    return { status: 'unknown', source: 'unknown' }
  }
}

/**
 * Build the bridge-backed resolver that reads an existing session's workspace
 * from `peer.sessions` (with `peer.state` confirmation) on `self` or a paired
 * device. Errors fail closed as `unknown`, which makes the async policy ask.
 */
export function createPeerSessionWorkspaceResolver(
  options: PeerSessionWorkspaceResolverOptions,
): PeerSessionWorkspaceResolver {
  return async (query) => await resolveRemoteSessionWorkspace(options, query)
}

/**
 * Async companion to {@link decidePeerTool}: when a session-addressed peer
 * tool carries no path argument, resolve the existing session's workspace via
 * {@link PeerSessionWorkspaceResolver} and apply the same allowedWorkspaces
 * boundary (closes the W113 caller-side lexical-only limitation). The target
 * host independently enforces its own pairing workspace grant.
 */
export async function decidePeerToolAsync(
  toolName: string,
  args: unknown,
  policy: ReturnType<typeof resolvePeerPolicy>,
  options: {
    readonly home?: string
    readonly resolveSessionWorkspace?: PeerSessionWorkspaceResolver
  } = {},
): Promise<PeerPolicyDecision | undefined> {
  const home = options.home ?? homedir()
  const base = decidePeerTool(toolName, args, policy, home)
  if (base === undefined || base.kind !== 'allow') return base
  const record = stringArgs(args)
  if (workspaceTargets(record).length > 0) return base
  if (!SESSION_WORKSPACE_TOOLS.has(toolName)) return base
  if (toolName === 'peer_create' && stringValue(record.sessionId) === undefined) return base
  const query = sessionQueryOf(record)
  if (query.alias === undefined && query.device === undefined) {
    return {
      kind: 'ask',
      reason: `${toolName} targets an existing session but names no device alias to resolve its workspace`,
    }
  }
  const resolve = options.resolveSessionWorkspace
  if (resolve === undefined) {
    return {
      kind: 'ask',
      reason: `${toolName} targets an existing session; its workspace could not be resolved without a peer resolver`,
    }
  }
  const resolved = await resolve(query)
  if (resolved.status === 'absent') return { kind: 'allow', reason: 'no existing session workspace to bound; target enforces create scope' }
  if (resolved.status !== 'exists' || resolved.cwd === undefined) {
    return {
      kind: 'ask',
      reason: `${toolName} targets an existing session whose workspace could not be resolved (${resolved.status}/${resolved.source})`,
    }
  }
  if (!workspacesAllowed([resolved.cwd], policy, home)) {
    return {
      kind: 'ask',
      reason: `${toolName} targets ${resolved.source} session workspace ${resolved.cwd} outside the Jarvis peer allowedWorkspaces list (${policy.allowedWorkspaces.join(', ')})`,
    }
  }
  return { kind: 'allow', reason: `within the Jarvis peer allowed workspaces (resolved session workspace via ${resolved.source})` }
}
