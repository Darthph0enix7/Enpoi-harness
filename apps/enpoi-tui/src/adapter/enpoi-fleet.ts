/**
 * Host-owned model fleet: per-role/provider routing over the same settings the
 * Web UI writes.
 *
 * The fleet is not a local preference. It is `enpoi-orchestration.personas`
 * (one `{provider,model,chain?,reasoningEffort?}` per role/council seat),
 * `enpoi-orchestration.roles` (seat visibility and retirement), the live
 * council registry (`enpoiCouncil/list`) and `enpoi-orchestration.chains`
 * (model groups). This module only reads and writes those documents through
 * the owner-scoped `settings/*` Remote; it never invents a route.
 *
 * @module enpoi/fleet
 */

import {
  describeArtifact,
  describeNamespace,
  hostRpc,
  listRoles,
  mutateFenced,
  orchestrationValue,
  readModelCatalog,
  recordField,
  ORCH_NAMESPACE,
  MODEL_CHAINS_ARTIFACT,
  type EffectiveRoleRow,
  type ModelCatalogView,
  type SettingsNamespaceView,
} from './enpoi-admin.js'

/** One persona route (the same shape the Web persona store writes). */
export interface FleetModelSelection {
  readonly provider: string
  readonly model: string
  readonly chain?: string
  readonly reasoningEffort?: string
}

/** One role/council seat. */
export interface FleetSeat {
  readonly id: string
  readonly name: string
  readonly group: string
  /** Unassigned fallback shown instead of a route. */
  readonly defaultLabel?: string
  readonly defaultKind?: 'inherit' | 'builtin-default'
  readonly builtin: boolean
  readonly seat: boolean
  readonly retired: boolean
  readonly persona?: string
}

/** One rendered fleet group. */
export interface FleetCategory {
  readonly key: string
  readonly title: string
  readonly seats: readonly FleetSeat[]
}

/** One member of a model group/chain. */
export interface FleetChainLink {
  readonly provider: string
  readonly model: string
  readonly effort?: string
}

/** One saved or shipped model group. */
export interface FleetChain {
  readonly id: string
  readonly label: string
  readonly links: readonly FleetChainLink[]
  readonly members: readonly FleetChainLink[]
  /** Raw selector predicates; preserved when a built-in is customized. */
  readonly selectors: readonly unknown[]
  readonly disabled: boolean
  readonly source: 'settings' | 'builtin'
  readonly overridesBuiltin: boolean
  readonly attempts?: number
  readonly onCut?: 'failover' | 'continue'
}

/** One council seat as the Host registry declares it. */
export interface FleetCouncilSeat {
  readonly id: string
  readonly label: string
  readonly family?: string
}

/** One council as the Host registry declares it. */
export interface FleetCouncil {
  readonly id: string
  readonly label: string
  readonly seats: readonly FleetCouncilSeat[]
  readonly arbiters: readonly string[]
  readonly enabled: boolean
}

/** The complete fleet snapshot. */
export interface FleetData {
  readonly view: SettingsNamespaceView | undefined
  readonly revision?: number
  readonly roles: readonly EffectiveRoleRow[]
  readonly councils: readonly FleetCouncil[]
  readonly personas: Readonly<Record<string, FleetModelSelection | null>>
  readonly chains: readonly FleetChain[]
  readonly favorites: readonly FleetModelSelection[]
  readonly hidden: Readonly<Record<string, readonly string[]>>
  readonly catalog: ModelCatalogView
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

function selectionOf(value: unknown): FleetModelSelection | null {
  const entry = record(value)
  if (typeof entry['provider'] !== 'string' || typeof entry['model'] !== 'string') return null
  return {
    provider: entry['provider'],
    model: entry['model'],
    ...(typeof entry['chain'] === 'string' ? { chain: entry['chain'] } : {}),
    ...(typeof entry['reasoningEffort'] === 'string' ? { reasoningEffort: entry['reasoningEffort'] } : {}),
  }
}

/** Read the saved persona map from a settings value. */
function personasOf(value: Record<string, unknown>): Record<string, FleetModelSelection | null> {
  const raw = record(value['personas'])
  const out: Record<string, FleetModelSelection | null> = {}
  for (const [id, entry] of Object.entries(raw)) out[id] = selectionOf(entry)
  return out
}

/** Last published group labels, for route labels outside a data-bearing call. */
const chainLabels = new Map<string, string>()

function chainsOf(value: unknown): FleetChain[] {
  const groups = record(value)
  const out: FleetChain[] = []
  for (const [key, raw] of Object.entries(groups)) {
    const group = record(raw)
    const id = typeof group['id'] === 'string' ? group['id'] : key
    if (id === '') continue
    const label = typeof group['label'] === 'string' ? group['label'] : id
    chainLabels.set(id, label)
    out.push({
      id,
      label,
      links: linksOf(group['links']),
      members: linksOf(group['members'] ?? group['links']),
      selectors: Array.isArray(group['selectors']) ? [...group['selectors']] : [],
      disabled: group['disabled'] === true,
      source: group['source'] === 'builtin' ? 'builtin' : 'settings',
      overridesBuiltin: group['overridesBuiltin'] === true,
      ...(typeof group['attempts'] === 'number' ? { attempts: group['attempts'] } : {}),
      ...(group['onCut'] === 'failover' || group['onCut'] === 'continue' ? { onCut: group['onCut'] } : {}),
    })
  }
  return out
}

function linksOf(value: unknown): FleetChainLink[] {
  if (!Array.isArray(value)) return []
  const out: FleetChainLink[] = []
  for (const raw of value) {
    const entry = record(raw)
    const provider = typeof entry['provider'] === 'string' ? entry['provider'] : undefined
    const model = typeof entry['model'] === 'string' ? entry['model'] : undefined
    if (provider === undefined || model === undefined) continue
    const effort = typeof entry['effort'] === 'string' ? entry['effort']
      : typeof entry['reasoningEffort'] === 'string' ? entry['reasoningEffort'] : undefined
    out.push({ provider, model, ...(effort === undefined ? {} : { effort }) })
  }
  return out
}

interface CouncilListValue {
  readonly councils?: readonly {
    readonly id?: string
    readonly label?: string
    readonly seats?: readonly { readonly id?: string; readonly label?: string; readonly family?: string }[]
    readonly arbiters?: readonly string[]
    readonly enabled?: boolean
  }[]
}

/** Read the complete fleet snapshot from the Host. */
export async function readFleetData(): Promise<FleetData> {
  const [view, artifact, roles, catalog, councilValue] = await Promise.all([
    describeNamespace(ORCH_NAMESPACE),
    describeArtifact(MODEL_CHAINS_ARTIFACT).catch(() => undefined),
    listRoles(),
    readModelCatalog(),
    hostRpc<CouncilListValue>('enpoiCouncil/list', {}).catch(() => ({ councils: [] })),
  ])
  const value = orchestrationValue(view)
  const prefs = recordField(value, 'uiPreferences')
  const favorites = Array.isArray(prefs['favorites'])
    ? prefs['favorites'].map(selectionOf).filter((entry): entry is FleetModelSelection => entry !== null)
    : []
  const hidden: Record<string, string[]> = {}
  for (const [provider, models] of Object.entries(record(prefs['hiddenModels']))) hidden[provider] = strings(models)
  const councils: FleetCouncil[] = (councilValue.councils ?? []).flatMap(council => {
    const id = typeof council.id === 'string' ? council.id : ''
    if (id === '') return []
    return [{
      id,
      label: typeof council.label === 'string' && council.label !== '' ? council.label : id,
      seats: (council.seats ?? []).flatMap(seat => {
        const seatId = typeof seat.id === 'string' ? seat.id : ''
        if (seatId === '') return []
        return [{
          id: seatId,
          label: typeof seat.label === 'string' && seat.label !== '' ? seat.label : seatId,
          ...(typeof seat.family === 'string' ? { family: seat.family } : {}),
        }]
      }),
      arbiters: strings(council.arbiters),
      enabled: council.enabled !== false,
    }]
  })
  return {
    view,
    ...(view?.revision === undefined ? {} : { revision: view.revision }),
    roles,
    councils,
    personas: personasOf(value),
    chains: chainsOf(artifact?.value),
    favorites,
    hidden,
    catalog,
  }
}

// The shipped role defaults the Web fleet groups by. Kept here (data only) so
// a Host that has no `roles` override still renders the same seats as the Web.
const BUILT_IN_GROUPS: Readonly<Record<string, string>> = {
  keeper: 'supervision', compaction: 'supervision',
  oracle: 'supervision', fixer: 'specialists', explorer: 'specialists',
  librarian: 'specialists', designer: 'specialists',
  referee: 'council', chair: 'council', skeptic: 'council', architect: 'council',
  pragmatist: 'council', visionary: 'council', experiencer: 'council',
  integrator: 'council', curator: 'council',
}

const BUILT_IN_LABELS: Readonly<Record<string, string>> = {
  oracle: 'The Oracle', keeper: 'Context Keeper', compaction: 'CTX Summarizer',
  referee: 'Referee', chair: 'Chair', skeptic: 'Skeptic', architect: 'Architect',
  pragmatist: 'Pragmatist', visionary: 'Visionary', experiencer: 'Experiencer',
  integrator: 'Integrator', curator: 'Curator',
}

const GROUP_ORDER = ['supervision', 'specialists', 'council', 'custom'] as const
const GROUP_TITLES: Record<string, string> = {
  supervision: 'Supervision', specialists: 'Specialists', council: 'Council', custom: 'Custom',
}
const KEEPER_ROUTE = 'Free'

function normalizeId(id: string): string {
  return id.trim().toLowerCase().replace(/^the\s+/u, '')
}

function titleCase(id: string): string {
  return id.split(/[-_\s]+/u).filter(Boolean).map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}

/**
 * Build the fleet groups exactly as the Web Agent Models tab does: registry
 * seats in group order, one group per live council, the shared arbiter group,
 * persona-only seats, then the always-present compaction seat. A council owns
 * the first row for a seat id; `seat: false` stays hidden.
 * @param data - the fleet snapshot.
 * @returns non-empty groups in render order.
 */
export function buildFleetCategories(data: FleetData): FleetCategory[] {
  const roleById = new Map(data.roles.map(role => [normalizeId(role.id), role]))
  const settingsRoles = recordField(orchestrationValue(data.view), 'roles')
  const seen = new Set<string>()
  const emitted = new Set<string>()
  const category = new Map<string, FleetSeat[]>()
  const push = (group: string, seat: FleetSeat): void => {
    const list = category.get(group)
    if (list === undefined) category.set(group, [seat])
    else list.push(seat)
  }
  const retired = (id: string): boolean => record(settingsRoles[id])['disabled'] === true
  const seatVisible = (id: string): boolean => record(settingsRoles[id])['seat'] !== false
  const resolve = (id: string, name?: string): FleetSeat => {
    const effective = roleById.get(id)
    const env = record(settingsRoles[id])
    return {
      id,
      name: name ?? (typeof env['label'] === 'string' && env['label'] !== '' ? env['label'] : undefined)
        ?? effective?.label ?? BUILT_IN_LABELS[id] ?? titleCase(id),
      group: (typeof env['group'] === 'string' ? env['group'] : undefined) ?? effective?.group ?? BUILT_IN_GROUPS[id] ?? 'custom',
      builtin: effective?.builtin ?? (BUILT_IN_GROUPS[id] !== undefined),
      seat: effective?.seat !== false && seatVisible(id),
      retired: retired(id),
      ...(typeof env['persona'] === 'string' && env['persona'] !== '' ? { persona: env['persona'] } : effective?.persona === undefined ? {} : { persona: effective.persona }),
      ...(id === 'keeper' ? { defaultLabel: `built-in default: ${KEEPER_ROUTE}`, defaultKind: 'builtin-default' as const } : {}),
      ...(id === 'compaction' ? { defaultLabel: 'inherit session model', defaultKind: 'inherit' as const } : {}),
    }
  }
  // Council own rows first.
  const ownership = new Map<string, number>()
  data.councils.forEach((council, index) => {
    for (const seat of council.seats) if (!ownership.has(normalizeId(seat.id))) ownership.set(normalizeId(seat.id), index)
  })
  const councilRows = new Map<number, FleetSeat[]>()
  data.councils.forEach((council, index) => {
    for (const seat of council.seats) {
      const id = normalizeId(seat.id)
      if (id === '' || ownership.get(id) !== index || emitted.has(id) || !seatVisible(id)) continue
      emitted.add(id)
      seen.add(id)
      const row = resolve(id, seat.label)
      const list = councilRows.get(index)
      if (list === undefined) councilRows.set(index, [row])
      else list.push(row)
    }
  })
  for (const role of data.roles) {
    seen.add(normalizeId(role.id))
    if (!seatVisible(normalizeId(role.id)) || emitted.has(normalizeId(role.id))) continue
    const seat = resolve(normalizeId(role.id))
    if (seat.group === 'council') push('council', seat)
    else push(GROUP_ORDER.includes(seat.group as typeof GROUP_ORDER[number]) ? seat.group : 'custom', seat)
  }
  for (const [id, entry] of Object.entries(settingsRoles)) {
    const normalized = normalizeId(id)
    if (record(entry)['disabled'] === true) continue
    seen.add(normalized)
    if (!seatVisible(normalized) || emitted.has(normalized) || roleById.has(normalized)) continue
    const seat = resolve(normalized, typeof record(entry)['label'] === 'string' ? String(record(entry)['label']) : undefined)
    push(GROUP_ORDER.includes(seat.group as typeof GROUP_ORDER[number]) ? seat.group : 'ungrouped', seat)
  }
  for (const id of Object.keys(data.personas).map(normalizeId)) {
    if (id === '' || seen.has(id) || !seatVisible(id)) continue
    seen.add(id)
    const seat = resolve(id)
    const bucket = seat.group === 'council' ? 'council' : seat.group === 'custom' ? 'ungrouped' : seat.group
    push(GROUP_ORDER.includes(bucket as typeof GROUP_ORDER[number]) ? bucket : 'ungrouped', seat)
  }
  // Arbiters belong to every council; their seat is registry data, so an
  // unassigned/cleared arbiter never loses its row.
  for (const council of data.councils) {
    for (const raw of council.arbiters) {
      const id = normalizeId(raw)
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      push('council', resolve(id))
    }
  }
  if (!seen.has('compaction')) push(BUILT_IN_GROUPS['compaction'] ?? 'supervision', resolve('compaction'))
  const out: FleetCategory[] = []
  for (const group of GROUP_ORDER) {
    if (group === 'council') continue
    const seats = category.get(group)
    if (seats !== undefined && seats.length > 0) out.push({ key: group, title: GROUP_TITLES[group] ?? group, seats })
  }
  data.councils.forEach((council, index) => {
    const seats = councilRows.get(index)
    if (seats !== undefined && seats.length > 0) out.push({ key: `council:${council.id}`, title: council.label, seats })
  })
  const shared = category.get('council')
  if (shared !== undefined && shared.length > 0) out.push({ key: 'council', title: GROUP_TITLES['council']!, seats: shared })
  const ungrouped = category.get('ungrouped')
  if (ungrouped !== undefined && ungrouped.length > 0) out.push({ key: 'ungrouped', title: 'Ungrouped', seats: ungrouped })
  return out
}

/** `provider/model` display for one assignment. */
export function fleetRouteLabel(selection: FleetModelSelection | null | undefined): string {
  if (selection === null || selection === undefined) return ''
  const base = selection.provider === '' && selection.model === '' && selection.chain !== undefined
    ? chainLabels.get(selection.chain) ?? selection.chain
    : `${selection.provider}/${selection.model}`
  return selection.reasoningEffort === undefined ? base : `${base} · ${selection.reasoningEffort}`
}

/** Assign one explicit route to a seat (global; new and current sessions). */
export async function assignFleetPersona(id: string, selection: FleetModelSelection): Promise<void> {
  const key = normalizeId(id)
  await mutateFenced(ORCH_NAMESPACE, () => [{
    op: 'set',
    path: ['personas', key],
    value: {
      provider: selection.provider,
      model: selection.model,
      ...(selection.chain === undefined ? {} : { chain: selection.chain }),
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    },
  }])
}

/** Clear a seat's explicit route, restoring its inherit/built-in fallback. */
export async function clearFleetPersona(id: string): Promise<void> {
  await mutateFenced(ORCH_NAMESPACE, () => [{ op: 'set', path: ['personas', normalizeId(id)], value: null }])
}

/** Show or hide one registry seat without deleting the role. */
export async function setFleetSeatVisible(id: string, visible: boolean, base?: { label?: string; group?: string; persona?: string }): Promise<void> {
  const key = normalizeId(id)
  await mutateFenced(ORCH_NAMESPACE, view => [{
    op: 'set',
    path: ['roles', key],
    value: {
      ...(base?.label === undefined ? {} : { label: base.label }),
      ...(base?.group === undefined ? {} : { group: base.group }),
      ...(base?.persona === undefined ? {} : { persona: base.persona }),
      ...record(recordField(orchestrationValue(view), 'roles')[key]),
      seat: visible,
    },
  }])
}

/** Retire or restore one role. */
export async function setFleetRoleRetired(id: string, retired: boolean, base?: { label?: string; group?: string; persona?: string }): Promise<void> {
  const key = normalizeId(id)
  await mutateFenced(ORCH_NAMESPACE, view => [{
    op: 'set',
    path: ['roles', key],
    value: {
      ...(base?.label === undefined ? {} : { label: base.label }),
      ...(base?.group === undefined ? {} : { group: base.group }),
      ...(base?.persona === undefined ? {} : { persona: base.persona }),
      ...record(recordField(orchestrationValue(view), 'roles')[key]),
      disabled: retired,
    },
  }])
}

/** Set one role's persona prose (the Dynamic → Roles field). */
export async function setFleetPersonaText(id: string, persona: string, base?: { label?: string; group?: string }): Promise<void> {
  const key = normalizeId(id)
  await mutateFenced(ORCH_NAMESPACE, view => {
    const entry = {
      ...(base?.label === undefined ? {} : { label: base.label }),
      ...(base?.group === undefined ? {} : { group: base.group }),
      ...record(recordField(orchestrationValue(view), 'roles')[key]),
    }
    if (persona.trim() === '') delete (entry as { persona?: string }).persona
    else (entry as { persona?: string }).persona = persona.trim()
    return [{ op: 'set', path: ['roles', key], value: entry }]
  })
}

/** Toggle a favorite pin (the Web `uiPreferences.favorites` list). */
export async function toggleFleetFavorite(provider: string, model: string): Promise<void> {
  await mutateFenced(ORCH_NAMESPACE, view => {
    const prefs = recordField(orchestrationValue(view), 'uiPreferences')
    const list = Array.isArray(prefs['favorites']) ? [...prefs['favorites']] : []
    const at = list.findIndex(entry => record(entry)['provider'] === provider && record(entry)['model'] === model)
    if (at >= 0) list.splice(at, 1)
    else list.push({ provider, model })
    return [{ op: 'set', path: ['uiPreferences', 'favorites'], value: list }]
  })
}

/**
 * Set one model's picker visibility with the Web's exact write
 * (`hidden-models.ts`): hiding adds to `hiddenModels` and removes from
 * `shownModels`; showing does the reverse. Writing both maps is what lets an
 * operator override a catalogue rule or gate.
 * @param provider - route id.
 * @param model - model id.
 * @param hidden - true hides, false shows.
 */
export async function setFleetModelHidden(provider: string, model: string, hidden: boolean): Promise<void> {
  await mutateFenced(ORCH_NAMESPACE, view => {
    const prefs = recordField(orchestrationValue(view), 'uiPreferences')
    const hiddenMap = record(prefs['hiddenModels'])
    const shownMap = record(prefs['shownModels'])
    const hiddenList = strings(hiddenMap[provider])
    const shownList = strings(shownMap[provider])
    const nextHidden = hidden ? (hiddenList.includes(model) ? hiddenList : [...hiddenList, model]) : hiddenList.filter(id => id !== model)
    const nextShown = hidden ? shownList.filter(id => id !== model) : (shownList.includes(model) ? shownList : [...shownList, model])
    return [
      { op: 'set', path: ['uiPreferences', 'hiddenModels'], value: { ...hiddenMap, [provider]: nextHidden } },
      { op: 'set', path: ['uiPreferences', 'shownModels'], value: { ...shownMap, [provider]: nextShown } },
    ]
  })
}

/** Toggle one model's picker visibility from its current effective state. */
export async function toggleFleetHidden(provider: string, model: string, currentlyHidden?: boolean): Promise<void> {
  if (currentlyHidden !== undefined) {
    await setFleetModelHidden(provider, model, !currentlyHidden)
    return
  }
  await mutateFenced(ORCH_NAMESPACE, view => {
    const prefs = recordField(orchestrationValue(view), 'uiPreferences')
    const map = record(prefs['hiddenModels'])
    const list = strings(map[provider])
    const next = list.includes(model) ? list.filter(id => id !== model) : [...list, model]
    return [{ op: 'set', path: ['uiPreferences', 'hiddenModels'], value: { ...map, [provider]: next } }]
  })
}

/** Add (or replace) one model group in `chains`. */
export async function saveFleetChain(chain: {
  id: string
  label: string
  links: readonly FleetChainLink[]
  selectors?: readonly unknown[]
  disabled?: boolean
  attempts?: number
  onCut?: 'failover' | 'continue'
}): Promise<void> {
  await mutateFenced(ORCH_NAMESPACE, () => [{
    op: 'set',
    path: ['chains', chain.id],
    value: {
      label: chain.label,
      links: chain.links.map(link => ({
        provider: link.provider,
        model: link.model,
        ...(link.effort === undefined ? {} : { effort: link.effort }),
      })),
      ...(chain.selectors === undefined || chain.selectors.length === 0 ? {} : { selectors: chain.selectors }),
      ...(chain.disabled === true ? { disabled: true } : {}),
      ...(chain.attempts === undefined ? {} : { attempts: chain.attempts }),
      ...(chain.onCut === undefined ? {} : { onCut: chain.onCut }),
    },
  }])
}

/** Remove one settings group row (a built-in returns to its shipped form). */
export async function deleteFleetChain(id: string): Promise<void> {
  await mutateFenced(ORCH_NAMESPACE, () => [{ op: 'unset', path: ['chains', id] }])
}

/** Enable/disable one model group. */
export async function setFleetChainDisabled(id: string, disabled: boolean): Promise<void> {
  await mutateFenced(ORCH_NAMESPACE, view => {
    const chains = recordField(orchestrationValue(view), 'chains')
    return [{ op: 'set', path: ['chains', id], value: { ...record(chains[id]), disabled } }]
  })
}

/** Append one link to a settings group, creating the row when absent. */
export async function addFleetChainLink(
  id: string,
  link: FleetChainLink,
  base?: Pick<FleetChain, 'label' | 'links' | 'selectors' | 'disabled' | 'attempts' | 'onCut'>,
): Promise<void> {
  await mutateFenced(ORCH_NAMESPACE, view => {
    const chains = recordField(orchestrationValue(view), 'chains')
    const current = record(chains[id])
    // Customizing a built-in starts from its resolved declaration so the
    // shipped selectors (the Free group's zero-price rule) survive the first
    // operator link; a settings row already owns its own definition.
    const existing = Object.keys(current).length > 0 || base === undefined ? current : {
      label: base.label,
      links: base.links,
      ...(base.selectors.length === 0 ? {} : { selectors: base.selectors }),
      ...(base.disabled ? { disabled: true } : {}),
      ...(base.attempts === undefined ? {} : { attempts: base.attempts }),
      ...(base.onCut === undefined ? {} : { onCut: base.onCut }),
    }
    const links = Array.isArray(existing['links']) ? [...existing['links']] : []
    links.push({ provider: link.provider, model: link.model, ...(link.effort === undefined ? {} : { effort: link.effort }) })
    return [{ op: 'set', path: ['chains', id], value: { ...existing, links } }]
  })
}

/** Remove one member from a settings group's explicit links. */
export async function removeFleetChainLink(id: string, index: number): Promise<void> {
  await mutateFenced(ORCH_NAMESPACE, view => {
    const chains = recordField(orchestrationValue(view), 'chains')
    const current = record(chains[id])
    const links = (Array.isArray(current['links']) ? current['links'] : []).filter((_entry, at) => at !== index)
    return [links.length === 0
      ? { op: 'unset', path: ['chains', id] }
      : { op: 'set', path: ['chains', id], value: { ...current, links } }]
  })
}

/**
 * Move one explicit link inside a stored group by one step, renumbering the
 * ordered list. Reordering a built-in's resolved members customizes the group
 * first (`base` carries its declaration), matching the Web editor's rule that
 * every edit of a built-in writes an operator-owned whole spec.
 * @param id - group id.
 * @param index - current link index.
 * @param direction - -1 up, 1 down.
 * @param base - the group declaration when the row is a built-in.
 */
export async function moveFleetChainLink(
  id: string,
  index: number,
  direction: -1 | 1,
  base?: Pick<FleetChain, 'label' | 'links' | 'selectors' | 'disabled' | 'attempts' | 'onCut'>,
): Promise<void> {
  await mutateFenced(ORCH_NAMESPACE, view => {
    const chains = recordField(orchestrationValue(view), 'chains')
    const stored = record(chains[id])
    const current = Object.keys(stored).length > 0 || base === undefined ? stored : {
      label: base.label,
      links: base.links,
      ...(base.selectors.length === 0 ? {} : { selectors: base.selectors }),
      ...(base.disabled ? { disabled: true } : {}),
      ...(base.attempts === undefined ? {} : { attempts: base.attempts }),
      ...(base.onCut === undefined ? {} : { onCut: base.onCut }),
    }
    const links = Array.isArray(current['links']) ? [...current['links']] : []
    const to = index + direction
    if (index < 0 || index >= links.length || to < 0 || to >= links.length) return []
    const [moved] = links.splice(index, 1)
    if (moved === undefined) return []
    links.splice(to, 0, moved)
    return [{ op: 'set', path: ['chains', id], value: { ...current, links } }]
  })
}

/**
 * Append one selector rule to a group (`chains.<id>.selectors[]`). A built-in
 * group is copied into settings first so its shipped selector survives.
 * @param id - group id.
 * @param selector - `{ when, adopt, label? }`.
 * @param base - the built-in declaration, when customizing.
 */
export async function addFleetChainSelector(
  id: string,
  selector: { when: Record<string, unknown>; adopt: boolean; label?: string },
  base?: Pick<FleetChain, 'label' | 'links' | 'selectors' | 'disabled' | 'attempts' | 'onCut'>,
): Promise<void> {
  await mutateFenced(ORCH_NAMESPACE, view => {
    const chains = recordField(orchestrationValue(view), 'chains')
    const stored = record(chains[id])
    const current = Object.keys(stored).length > 0 || base === undefined ? stored : {
      label: base.label,
      links: base.links,
      ...(base.selectors.length === 0 ? {} : { selectors: base.selectors }),
      ...(base.disabled ? { disabled: true } : {}),
      ...(base.attempts === undefined ? {} : { attempts: base.attempts }),
      ...(base.onCut === undefined ? {} : { onCut: base.onCut }),
    }
    const selectors = Array.isArray(current['selectors']) ? [...current['selectors']] : []
    selectors.push({ when: selector.when, adopt: selector.adopt, ...(selector.label === undefined ? {} : { label: selector.label }) })
    return [{ op: 'set', path: ['chains', id], value: { ...current, selectors } }]
  })
}

/**
 * Remove one selector rule from a stored group. A built-in row is copied into
 * settings first (`base`) so removing one of its shipped rules is a real edit
 * rather than a no-op against an absent settings row.
 * @param id - group id.
 * @param index - selector index.
 * @param base - the built-in declaration, when customizing.
 */
export async function removeFleetChainSelector(
  id: string,
  index: number,
  base?: Pick<FleetChain, 'label' | 'links' | 'selectors' | 'disabled' | 'attempts' | 'onCut'>,
): Promise<void> {
  await mutateFenced(ORCH_NAMESPACE, view => {
    const chains = recordField(orchestrationValue(view), 'chains')
    const stored = record(chains[id])
    const current = Object.keys(stored).length > 0 || base === undefined ? stored : {
      label: base.label,
      links: base.links,
      selectors: base.selectors,
      ...(base.disabled ? { disabled: true } : {}),
      ...(base.attempts === undefined ? {} : { attempts: base.attempts }),
      ...(base.onCut === undefined ? {} : { onCut: base.onCut }),
    }
    const selectors = (Array.isArray(current['selectors']) ? current['selectors'] : []).filter((_entry, at) => at !== index)
    const links = Array.isArray(current['links']) ? current['links'] : []
    if (selectors.length === 0 && links.length === 0) return [{ op: 'unset', path: ['chains', id] }]
    return [selectors.length === 0
      ? { op: 'unset', path: ['chains', id, 'selectors'] }
      : { op: 'set', path: ['chains', id], value: { ...current, selectors } }]
  })
}

/** Every route a fleet picker can choose, provider groups first then groups. */
export interface FleetRouteRow {
  readonly kind: 'header' | 'route' | 'chain'
  readonly id: string
  readonly label: string
  readonly detail: string
  readonly chain?: string
  readonly provider?: string
  readonly model?: string
  readonly disabled?: boolean
}

/**
 * Flatten the picker list: saved model groups first (their members are real
 * routes with a chain id), then providers. The caller collapses providers; a
 * hidden model is excluded unless it is a favorite or the search names it.
 * @param data - fleet snapshot.
 * @param query - case-insensitive filter over provider/model/group labels.
 * @param options - `favoritesOnly` keeps only pinned routes.
 * @returns ordered rows with headers.
 */
export function buildFleetRouteRows(data: FleetData, query = '', options: { favoritesOnly?: boolean } = {}): FleetRouteRow[] {
  const needle = query.trim().toLowerCase()
  const favoriteKeys = new Set(data.favorites.map(entry => `${entry.provider}/${entry.model}`))
  const hidden = new Set(Object.entries(data.hidden).flatMap(([provider, models]) => models.map(model => `${provider}/${model}`)))
  const visible = (provider: string, model: string): boolean => {
    const key = `${provider}/${model}`
    if (options.favoritesOnly === true) return favoriteKeys.has(key)
    if (hidden.has(key) && !favoriteKeys.has(key)) return false
    return true
  }
  const matches = (text: string): boolean => needle === '' || text.toLowerCase().includes(needle)
  const out: FleetRouteRow[] = []
  if (options.favoritesOnly !== true) {
    for (const chain of data.chains) {
      if (!matches(`${chain.id} ${chain.label} ${chain.members.map(link => `${link.provider}/${link.model}`).join(' ')}`)) continue
      out.push({
        kind: 'header',
        id: `chain-header:${chain.id}`,
        label: `Model group · ${chain.label}${chain.disabled ? ' (disabled)' : ''}${chain.source === 'builtin' ? ' · built-in' : ''}`,
        detail: `${chain.members.length} members`,
        chain: chain.id,
        disabled: chain.disabled,
      })
      // The group itself is a first-class route: selecting it binds the whole
      // chain (the Web one-button picker), while the member rows below are
      // explicit single-model picks.
      const head = chain.members[0]
      if (!chain.disabled && head !== undefined) {
        out.push({
          kind: 'route',
          id: `chain:${chain.id}`,
          label: `Use group · ${chain.label}`,
          detail: `selects the chain itself · ${chain.members.length} members`,
          chain: chain.id,
          // Explicit group pick: blank provider and model plus the group id.
          provider: '',
          model: '',
        })
      }
      for (const link of chain.members) {
        if (!matches(`${link.provider}/${link.model}`) && needle !== '') continue
        if (!visible(link.provider, link.model)) continue
        out.push({
          kind: 'route',
          id: `chain:${chain.id}:${link.provider}/${link.model}`,
          label: `${link.provider}/${link.model}`,
          detail: link.effort === undefined ? `via ${chain.label}` : `via ${chain.label} · ${link.effort}`,
          chain: chain.id,
          provider: link.provider,
          model: link.model,
        })
      }
    }
  }
  for (const provider of data.catalog.groups) {
    const models = provider.models.filter(model => matches(`${provider.id}/${model.id} ${model.name}`) && visible(provider.id, model.id))
    if (models.length === 0 && !matches(`${provider.id} ${provider.name}`)) continue
    out.push({
      kind: 'header',
      id: `provider-header:${provider.id}`,
      label: `Provider · ${provider.name || provider.id}`,
      detail: `${models.length} shown`,
    })
    for (const model of models) {
      const key = `${provider.id}/${model.id}`
      const efforts = model.reasoning?.efforts ?? []
      out.push({
        kind: 'route',
        id: `model:${key}`,
        label: `${model.name || model.id}${favoriteKeys.has(key) ? ' ★' : ''}`,
        detail: [
          `${provider.id}/${model.id}`,
          ...(model.contextWindow === undefined ? [] : [`${model.contextWindow} ctx`]),
          ...(efforts.length === 0 ? [] : [`${efforts.map(effort => effort.id).join('/')}`]),
        ].join(' · '),
        provider: provider.id,
        model: model.id,
      })
    }
  }
  return out
}

/** The reasoning levels one route advertises (empty when it has none). */
export function fleetEfforts(data: FleetData, provider: string, model: string): readonly { readonly id: string; readonly name: string }[] {
  const group = data.catalog.groups.find(candidate => candidate.id === provider)
  const entry = group?.models.find(candidate => candidate.id === model)
  return entry?.reasoning?.efforts ?? []
}

/** The provider/model route a chain member names. */
export function chainMemberSelection(link: FleetChainLink, chainId: string): FleetModelSelection {
  return {
    provider: link.provider,
    model: link.model,
    chain: chainId,
    ...(link.effort === undefined ? {} : { reasoningEffort: link.effort }),
  }
}

/** Picker-only preferences (favorites, hidden models) from the Web store. */
export interface PickerPreferences {
  readonly favorites: readonly FleetModelSelection[]
  readonly hidden: Readonly<Record<string, readonly string[]>>
}

/** Read only the picker preferences, without the roles/catalog joins. */
export async function readPickerPreferences(): Promise<PickerPreferences> {
  try {
    const view = await describeNamespace(ORCH_NAMESPACE)
    const prefs = recordField(orchestrationValue(view), 'uiPreferences')
    const favorites = Array.isArray(prefs['favorites'])
      ? prefs['favorites'].map(selectionOf).filter((entry): entry is FleetModelSelection => entry !== null)
      : []
    const hidden: Record<string, string[]> = {}
    for (const [provider, models] of Object.entries(record(prefs['hiddenModels']))) hidden[provider] = strings(models)
    return { favorites, hidden }
  } catch {
    return { favorites: [], hidden: {} }
  }
}
