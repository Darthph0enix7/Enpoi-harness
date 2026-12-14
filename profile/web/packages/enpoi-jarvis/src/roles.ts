/**
 * Jarvis role registration.
 *
 * The harness has no first-class role-registration API today: effective roles
 * are code defaults merged with the `enpoi-orchestration.roles` settings map.
 * When lane W66's role seam is present (`ctx.subagentRoles.register`) this
 * adapter uses it; otherwise it writes the two plugin-owned entries through
 * the privileged settings path and removes exactly those entries on disposal.
 * It never touches a role the operator already defined.
 */
import type { Context } from '@deepseek-ai/cordis'
import { JARVIS_ROLE_IDS, JARVIS_ROLES } from './prompt.ts'

const ORCHESTRATION_NS = 'enpoi-orchestration'
const ORIGIN = 'enpoi-jarvis'

interface RoleSeam {
  register?: (definition: { id: string; source: string; label: string; group: string; persona: string; spawnable: boolean }) => (() => void) | Promise<() => void>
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
}

function asRoleMap(value: unknown): Record<string, RoleEntry> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  return { ...value as Record<string, RoleEntry> }
}

/** Register the plugin roles; returns the disposal. */
export async function registerJarvisRoles(ctx: Context, personas: Partial<Record<string, string>> = {}): Promise<() => Promise<void>> {
  const personaOf = (id: keyof typeof JARVIS_ROLES): string => {
    const override = personas[id]
    return typeof override === 'string' && override.trim() !== '' ? override : JARVIS_ROLES[id].persona
  }
  const seam = ctx.get('subagentRoles') as RoleSeam | undefined
  if (seam?.register !== undefined) {
    const disposers: (() => void)[] = []
    for (const id of JARVIS_ROLE_IDS) {
      const role = JARVIS_ROLES[id]
      const dispose = await seam.register({ id, source: 'jarvis', label: role.label, group: role.group, persona: personaOf(id), spawnable: true })
      disposers.push(dispose)
    }
    return async () => { for (const dispose of disposers) dispose() }
  }

  const settings = ctx.get('settings') as SettingsLike | undefined
  if (settings?.mutate === undefined || settings.describe === undefined) return async () => {}
  const added: Record<string, RoleEntry> = {}
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const descriptor = settings.describe().find(row => row.ns === ORCHESTRATION_NS)
      const roles = asRoleMap((descriptor?.value as { roles?: unknown } | undefined)?.roles)
      const missing = JARVIS_ROLE_IDS.filter(id => roles[id] === undefined)
      if (missing.length === 0) return makeRemover(settings, added)
      const ops: { op: 'set'; path: string[]; value: unknown }[] = []
      for (const id of missing) {
        const role = JARVIS_ROLES[id]
        const entry: RoleEntry = { label: role.label, persona: personaOf(id), group: role.group, spawnable: true, origin: ORIGIN }
        added[id] = entry
        ops.push({ op: 'set', path: ['roles', id], value: entry })
      }
      await settings.mutate(ORCHESTRATION_NS, ops, descriptor?.revision)
      return makeRemover(settings, added)
    } catch (error) {
      if (attempt === 2) {
        ctx.logger?.warn(`enpoi-jarvis: could not register roles: ${error instanceof Error ? error.message : String(error)}`)
        return async () => {}
      }
      await new Promise(resolve => setTimeout(resolve, 50))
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
