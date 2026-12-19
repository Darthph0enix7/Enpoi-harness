/**
 * Jarvis role registration.
 *
 * Roles are owned by the Jarvis plugin: the shipped `errand` and `organizer`
 * defaults live in settings (`roles[]`) and editable/removable from the same
 * list; the model may add owned roles at runtime through the Jarvis admin
 * tools. Each role descriptor carries the child persona, an optional tool
 * allowlist, an optional Jarvis-owned MCP server list, optional skill names
 * and an optional model route. When lane W66's role seam is present
 * (`ctx.subagentRoles.register`) the descriptors are registered with source
 * `jarvis` and re-registered in place on every settings change; otherwise the
 * two legacy personas are written into the operator settings map and removed
 * on disposal. It never touches a role the operator already defined.
 */
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { JARVIS_ROLE_IDS, JARVIS_ROLES } from './prompt.ts'
import { reportRouteDiagnostic, resolveRouteReference } from './routes.ts'

const ORCHESTRATION_NS = 'enpoi-orchestration'
const ORIGIN = 'enpoi-jarvis'

/** One Jarvis-owned role definition stored under the Jarvis settings `roles[]`. */
export interface JarvisOwnedRole {
  /** Registry id used as the `subagent` role parameter. */
  id: string
  /** Display label. */
  label: string
  /** Child system-prompt persona. */
  persona: string
  /** Model route (`provider/model`) or `inherit`. */
  route: string
  /** Exact tool names the child keeps; empty keeps the normal role floor. */
  tools: string[]
  /** Jarvis-owned MCP server ids the child may use; empty means every mounted server. */
  mcp: string[]
  /** Skill names the child may load; empty means the normal skill catalog. */
  skills: string[]
  /** Fleet/organisation grouping labels. */
  groups: string[]
  /** Whether the delegation tool may spawn this role (default true). */
  spawnable: boolean
}

/** Shipped owned-role defaults (editable and removable in the `roles[]` setting). */
export function defaultJarvisRoles(): JarvisOwnedRole[] {
  return JARVIS_ROLE_IDS.map(id => ({
    id,
    label: JARVIS_ROLES[id].label,
    persona: JARVIS_ROLES[id].persona,
    route: 'inherit',
    tools: [...JARVIS_ROLES[id].tools],
    mcp: [],
    skills: [],
    groups: [JARVIS_ROLES[id].group],
    spawnable: true,
  }))
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(item => item !== '') : []
}

/**
 * Normalize the `roles` setting accepting the owned-role array and the older
 * `{ errand, organizer }` persona map (each legacy key becomes the matching
 * shipped role with its custom persona).
 */
export function normalizeJarvisRoles(value: unknown): JarvisOwnedRole[] {
  if (Array.isArray(value)) {
    const out: JarvisOwnedRole[] = []
    const seen = new Set<string>()
    for (const raw of value) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
      const record = raw as Record<string, unknown>
      const id = typeof record.id === 'string' ? record.id.trim() : ''
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id) || seen.has(id)) continue
      const shipped = JARVIS_ROLES[id as keyof typeof JARVIS_ROLES]
      const persona = typeof record.persona === 'string' && record.persona.trim() !== ''
        ? record.persona
        : shipped?.persona
      if (persona === undefined) continue
      seen.add(id)
      const rawGroups = strings(record.groups)
      out.push({
        id,
        label: typeof record.label === 'string' && record.label.trim() !== '' ? record.label.trim() : shipped?.label ?? id,
        persona,
        route: typeof record.route === 'string' && record.route.trim() !== '' ? record.route.trim() : 'inherit',
        tools: 'tools' in record ? strings(record.tools) : [...(shipped?.tools ?? [])],
        mcp: strings(record.mcp),
        skills: strings(record.skills),
        groups: rawGroups.length > 0 ? rawGroups : (shipped === undefined ? [] : [shipped.group]),
        spawnable: record.spawnable !== false,
      })
    }
    return out
  }
  if (value !== null && typeof value === 'object') {
    const legacy = value as Record<string, unknown>
    return defaultJarvisRoles().map(role => typeof legacy[role.id] === 'string' && (legacy[role.id] as string).trim() !== ''
      ? { ...role, persona: legacy[role.id] as string }
      : role)
  }
  return defaultJarvisRoles()
}

/** Parse a `provider/model` route; `inherit`/empty → undefined. */
export function parseRoleRoute(route: string): { provider: string; model: string } | undefined {
  const trimmed = route.trim()
  if (trimmed === '' || trimmed === 'inherit' || trimmed === 'default') return undefined
  const slash = trimmed.indexOf('/')
  if (slash <= 0 || slash === trimmed.length - 1) return undefined
  return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) }
}

interface RoleSeam {
  register?: (definition: {
    id: string; source: string; label: string; group: string; persona: string; spawnable: boolean
    tools?: { available: readonly string[] }
    route?: { provider: string; model: string; chain?: string }
    mcp?: readonly string[]
    skills?: readonly string[]
    groups?: readonly string[]
  }) => (() => void) | Promise<() => void>
}

interface SettingsLike {
  describe?: () => readonly { ns: string; revision?: number; value?: unknown }[]
  mutate?: (ns: string, ops: readonly ({ op: 'set'; path: string[]; value: unknown } | { op: 'unset'; path: string[] })[], revision?: number) => Promise<void>
}

interface RoleEntry {
  label?: string
  persona?: string
  group?: string
  spawnable?: boolean
  origin?: string
  tools?: { available?: string[] }
  route?: string
  chain?: string
  mcp?: string[]
  skills?: string[]
}

function asRoleMap(value: unknown): Record<string, RoleEntry> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  return { ...value as Record<string, RoleEntry> }
}

/**
 * Resolve one owned role's route text through the shared route resolver:
 * `provider/model`, a chain id (carrying the chain for failover), or
 * `inherit`/`default`/empty (undefined). A stale or refused route falls through
 * to inheritance with one diagnostics row naming the role and stale reference.
 * @param ctx - plugin context.
 * @param roleId - owning role id.
 * @param routeText - configured route text.
 * @returns the resolved route, or undefined to inherit.
 */
async function resolveOwnedRoleRoute(
  ctx: Context,
  roleId: string,
  routeText: string,
): Promise<{ provider: string; model: string; chain?: string } | undefined> {
  const trimmed = routeText.trim()
  if (trimmed === '' || trimmed === 'inherit' || trimmed === 'default') return undefined
  const resolution = await resolveRouteReference(ctx, trimmed, { timeoutMs: 2000 })
  if (!resolution.ok) {
    reportRouteDiagnostic(
      ctx,
      'model-routes/stale-role-route',
      `role "${roleId}" route "${trimmed}" is stale/unusable: ${resolution.reason}; child inherits parent route`,
    )
    return undefined
  }
  return {
    provider: resolution.provider,
    model: resolution.model,
    ...resolution.chain === undefined ? {} : { chain: resolution.chain },
  }
}

/**
 * Register the Jarvis-owned roles; returns the disposal.
 * @param ctx - plugin context.
 * @param roles - normalized owned roles (defaults to the shipped errand/organizer).
 * @param routeOverrides - per-role route overrides from `subagents.roles`.
 */
export async function registerJarvisRoles(
  ctx: Context,
  roles: readonly JarvisOwnedRole[] = defaultJarvisRoles(),
  routeOverrides: Readonly<Record<string, string>> = {},
): Promise<() => Promise<void>> {
  const seam = ctx.get('subagentRoles') as RoleSeam | undefined
  if (seam?.register !== undefined) {
    const disposers: (() => void)[] = []
    for (const role of roles) {
      const shipped = JARVIS_ROLES[role.id as keyof typeof JARVIS_ROLES]
      const group = role.groups[0] ?? shipped?.group ?? 'specialists'
      const routeText = (routeOverrides[role.id] ?? '').trim() !== '' ? routeOverrides[role.id] : role.route
      const route = await resolveOwnedRoleRoute(ctx, role.id, routeText ?? 'inherit')
      const disposable = await seam.register({
        id: role.id,
        source: 'jarvis',
        label: role.label,
        group,
        persona: role.persona,
        spawnable: role.spawnable,
        ...role.tools.length > 0 ? { tools: { available: [...role.tools] } } : {},
        ...route === undefined ? {} : { route },
        ...role.mcp.length > 0 ? { mcp: [...role.mcp] } : {},
        ...role.skills.length > 0 ? { skills: [...role.skills] } : {},
        ...role.groups.length > 0 ? { groups: [...role.groups] } : {},
      })
      disposers.push(disposable)
    }
    return async () => { for (const dispose of disposers) dispose() }
  }

  // Compatibility path for older compositions without the role seam: owned
  // roles are mirrored into `enpoi-orchestration.roles` with an ownership
  // marker. Operator entries without the marker always win, and only entries
  // this plugin wrote are updated or removed.
  const settings = ctx.get('settings') as SettingsLike | undefined
  if (settings?.mutate === undefined || settings.describe === undefined) return async () => {}
  const touched: Record<string, RoleEntry> = {}
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const descriptor = settings.describe().find(row => row.ns === ORCHESTRATION_NS)
      const existing = asRoleMap((descriptor?.value as { roles?: unknown } | undefined)?.roles)
      const ops: ({ op: 'set'; path: string[]; value: unknown } | { op: 'unset'; path: string[] })[] = []
      const ownedIds = new Set(roles.map(role => role.id))
      for (const role of roles) {
        if (existing[role.id] !== undefined && existing[role.id]?.origin !== ORIGIN) continue
        const shipped = JARVIS_ROLES[role.id as keyof typeof JARVIS_ROLES]
        const route = await resolveOwnedRoleRoute(ctx, role.id, routeOverrides[role.id] ?? role.route ?? 'inherit')
        const entry: RoleEntry = {
          label: role.label, persona: role.persona, group: role.groups[0] ?? shipped?.group ?? 'specialists',
          spawnable: role.spawnable, origin: ORIGIN,
          ...role.tools.length > 0 ? { tools: { available: [...role.tools] } } : {},
          ...route === undefined ? {} : { route: `${route.provider}/${route.model}` },
          ...route?.chain === undefined ? {} : { chain: route.chain },
          ...role.mcp.length > 0 ? { mcp: [...role.mcp] } : {},
          ...role.skills.length > 0 ? { skills: [...role.skills] } : {},
        }
        touched[role.id] = entry
        // Boot mirrors the owned roles into settings; when an earlier mirror
        // already carries this exact entry, skip the write entirely (a no-op
        // row edit still costs a live settings update and profile write).
        if (!isDeepStrictEqual(existing[role.id], entry)) ops.push({ op: 'set', path: ['roles', role.id], value: entry })
      }
      for (const id of Object.keys(touched)) {
        if (ownedIds.has(id)) continue
        if (existing[id]?.origin !== ORIGIN) continue
        delete touched[id]
        ops.push({ op: 'unset', path: ['roles', id] })
      }
      for (const [id, entry] of Object.entries(existing)) {
        if (ownedIds.has(id) || entry.origin !== ORIGIN) continue
        if (ops.some(op => op.op === 'unset' && op.path[1] === id)) continue
        ops.push({ op: 'unset', path: ['roles', id] })
      }
      if (ops.length === 0) return makeRemover(settings, touched)
      await settings.mutate(ORCHESTRATION_NS, ops, descriptor?.revision)
      return makeRemover(settings, touched)
    } catch (error) {
      if (attempt === 3) {
        ctx.logger?.warn(`enpoi-jarvis: could not register roles: ${error instanceof Error ? error.message : String(error)}`)
        return async () => {}
      }
      await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)))
    }
  }
  return async () => {}
}

/** Remove only entries this plugin wrote and the operator has not edited. */
function makeRemover(settings: SettingsLike, added: Record<string, RoleEntry>): () => Promise<void> {
  return async () => {
    if (Object.keys(added).length === 0 || settings.mutate === undefined || settings.describe === undefined) return
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const descriptor = settings.describe().find(row => row.ns === ORCHESTRATION_NS)
        const roles = asRoleMap((descriptor?.value as { roles?: unknown } | undefined)?.roles)
        const remove = Object.keys(added).filter(id => roles[id]?.origin === ORIGIN)
        if (remove.length === 0) return
        await settings.mutate(ORCHESTRATION_NS, remove.map(id => ({ op: 'unset' as const, path: ['roles', id] })), descriptor?.revision)
        return
      } catch {
        // A concurrent settings write moved the revision; retry from a fresh read.
      }
    }
  }
}
