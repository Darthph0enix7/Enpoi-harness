/**
 * The Host settings page vocabulary, split out of the React screen so command
 * routing and verification can share it without pulling the renderer in.
 *
 * Two families share the `/settings <page>` entry:
 * - `HOST_SETTINGS_PAGES` — the master/detail pages owned by HostSettings;
 * - `ADVANCED_HOST_SETTINGS_PAGES` — the richer model-fleet, provider,
 *   permission-mode and orchestration pages owned by HostAdvanced.
 */

export type HostSettingsPageId =
  | 'permissions' | 'roles' | 'models' | 'capabilities' | 'tool-groups'
  | 'skills' | 'mcp' | 'plugins' | 'theme' | 'update' | 'remote' | 'connections'
  | AdvancedHostSettingsPageId

export type AdvancedHostSettingsPageId =
  | 'general' | 'fleet' | 'providers' | 'model-groups'
  | 'presets' | 'orchestration' | 'mode'

export const HOST_SETTINGS_PAGES: readonly {
  readonly id: HostSettingsPageId
  readonly label: string
  /** One-line statement of what the page controls (shown in General's
   *  "More Host settings" list, where a repeated placeholder is useless). */
  readonly description: string
}[] = [
  { id: 'permissions', label: 'Permissions', description: 'allow / ask / deny per tool and agent role' },
  { id: 'models', label: 'Models', description: 'model catalogue and hidden-model flags (Providers adds/edits routes)' },
  { id: 'capabilities', label: 'Capabilities', description: 'enable or disable capabilities and MCP servers' },
  { id: 'tool-groups', label: 'Tool groups', description: 'on-demand tool families and seat pre-attach' },
  { id: 'skills', label: 'Skills', description: 'installed skills and their enable state' },
  { id: 'mcp', label: 'MCP', description: 'MCP servers: mount state and tools' },
  { id: 'plugins', label: 'Plugins', description: 'plugin bundles and their enable/disable switches' },
  { id: 'theme', label: 'Theme', description: 'Host theme, skins and wallpaper' },
  { id: 'update', label: 'Update', description: 'version, update channel and update check' },
  { id: 'remote', label: 'Remote', description: 'advertised access address, token login and pairing state' },
  { id: 'connections', label: 'Connections', description: 'paired devices: invite, join, accept, rename, rekey, remove' },
]

export const ADVANCED_HOST_SETTINGS_PAGES: readonly { readonly id: AdvancedHostSettingsPageId; readonly label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'fleet', label: 'Fleet' },
  { id: 'providers', label: 'Providers' },
  { id: 'model-groups', label: 'Model groups' },
  { id: 'presets', label: 'Presets' },
  { id: 'orchestration', label: 'Orchestration' },
  { id: 'mode', label: 'Permission mode' },
]

export function isAdvancedHostSettingsPage(value: string): value is AdvancedHostSettingsPageId {
  return ADVANCED_HOST_SETTINGS_PAGES.some(page => page.id === value)
}

export function isHostSettingsPage(value: string): value is HostSettingsPageId {
  return HOST_SETTINGS_PAGES.some(page => page.id === value) || isAdvancedHostSettingsPage(value)
}

/** One cell of a compact, scrolling page-tab strip. */
export interface CompactTabCell {
  readonly id: string
  readonly label: string
  /** The page you are on (drawn inverse). */
  readonly active: boolean
  /** A dim `‹`/`›` marker: more pages are reachable by Tab in that direction. */
  readonly overflow?: 'before' | 'after'
}

/**
 * Lay a page-tab strip out in `columns` without ever dropping the active tab
 * or its immediate neighbours. When the whole strip fits it is returned
 * unchanged; otherwise a window grows outward from the active page (next,
 * then previous, alternating) and `‹`/`›` markers stand in for the rest.
 *
 * This is what keeps the compact Host settings row usable: at <100 columns the
 * old render showed only the active label plus `i/N`, so Terminal (the last
 * entry) vanished and could only be reached by walking every page. The window
 * always shows the active tab with a neighbour on each side when there is room.
 */
export function compactTabStrip(
  items: readonly { readonly id: string; readonly label: string }[],
  activeIndex: number,
  columns: number,
): readonly CompactTabCell[] {
  if (items.length === 0) return []
  const cells = (label: string): number => [...label].length + 2
  const total = items.reduce((sum, item) => sum + cells(item.label), 0) + Math.max(0, items.length - 1)
  const budget = Math.max(1, columns - 1)
  if (total <= budget) {
    return items.map((item, index) => ({ id: item.id, label: item.label, active: index === activeIndex }))
  }
  const active = Math.max(0, Math.min(activeIndex, items.length - 1))
  // The active label always wins; truncate it only when it alone overflows.
  const activeLabel = items[active]!.label
  const activeCost = Math.min(cells(activeLabel), Math.max(3, budget - 6))
  let used = activeCost
  let left = active - 1
  let right = active + 1
  const before: number[] = []
  const after: number[] = []
  const takeLeft = (): boolean => {
    if (left < 0) return false
    const cost = cells(items[left]!.label) + 1
    if (used + cost > budget) return false
    before.unshift(left)
    used += cost
    left -= 1
    return true
  }
  const takeRight = (): boolean => {
    if (right >= items.length) return false
    const cost = cells(items[right]!.label) + 1
    if (used + cost > budget) return false
    after.push(right)
    used += cost
    right += 1
    return true
  }
  // Alternate so the active tab ends up with a neighbour on each side,
  // preferring the next page (the one Tab reaches first).
  let progressed = true
  while (progressed) {
    progressed = false
    if (takeRight()) progressed = true
    if (takeLeft()) progressed = true
  }
  const out: CompactTabCell[] = []
  if (left >= 0) out.push({ id: 'overflow-before', label: '‹', active: false, overflow: 'before' })
  for (const index of [...before, active, ...after]) {
    const item = items[index]!
    out.push({ id: item.id, label: item.label, active: index === active })
  }
  if (right < items.length) out.push({ id: 'overflow-after', label: '›', active: false, overflow: 'after' })
  return out
}
