/**
 * Host permission modes (read-only / workspace-write / full access / auto).
 *
 * The Web has two distinct surfaces and this module keeps them distinct:
 * - the process catalog (`permissionPresets/catalog`) and one live Session's
 *   current mode (`permissionPresets/set`, read back from the `permissions`
 *   Session projection) — changes apply to THIS session only;
 * - `permission.defaultPreset` in the `permission` settings namespace — the
 *   default for sessions created later, never a rewrite of the current one.
 *
 * @module enpoi/permission
 */

import {
  describeNamespace,
  hostRpc,
  mutateFenced,
  recordField,
  type SettingsNamespaceView,
} from './enpoi-admin.js'

/** One selectable permission mode. */
export interface PermissionModeRow {
  readonly value: string
  readonly name: string
  readonly description?: string
  /** Present only when a later session may use it as its default. */
  readonly defaultEligible: boolean
}

/** The process catalog plus the effective default. */
export interface PermissionCatalog {
  readonly options: readonly PermissionModeRow[]
  readonly defaultPreset: string
}

const LABELS: Readonly<Record<string, string>> = {
  'read-only': 'Read Only',
  'workspace-write': 'Workspace Write',
  'danger-full-access': 'Full access',
  'system-analysis': 'System analysis',
  auto: 'Auto review',
}

/** Localized label for a preset id, matching the Web's built-in labels. */
export function permissionModeLabel(value: string, name?: string): string {
  return LABELS[value] ?? (name === undefined || name === '' ? value.split('-').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(' ') : name)
}

/** Whether this mode needs the Web's explicit risk acknowledgement. */
export function permissionModeNeedsConfirm(value: string): boolean {
  return value === 'danger-full-access' || value === 'auto'
}

/** Read the process-level permission catalog (selectable modes + default). */
export async function readPermissionCatalog(): Promise<PermissionCatalog> {
  const value = await hostRpc<{
    options?: readonly { value?: string; name?: string; description?: string }[]
    defaultOptions?: readonly { value?: string; name?: string }[]
    defaultPreset?: string
  }>('permissionPresets/catalog', {})
  const defaultEligible = new Set((value.defaultOptions ?? []).flatMap(option => typeof option.value === 'string' ? [option.value] : []))
  const options = (value.options ?? []).flatMap(option => {
    if (typeof option.value !== 'string' || option.value === '') return []
    return [{
      value: option.value,
      name: permissionModeLabel(option.value, option.name),
      description: option.description,
      defaultEligible: defaultEligible.has(option.value),
    }]
  })
  return { options, defaultPreset: typeof value.defaultPreset === 'string' ? value.defaultPreset : 'read-only' }
}

/** Read one live Session's current mode from the `permissions` projection. */
export async function readSessionPermission(sessionId: string): Promise<string | undefined> {
  try {
    const value = await hostRpc<{ values?: Record<string, unknown> }>('session/projections', { request: { sessionId } })
    const permissions = recordField(value.values ?? {}, 'permissions')
    return typeof permissions['currentValue'] === 'string' ? permissions['currentValue'] : undefined
  } catch {
    return undefined
  }
}

/** Switch the current Session (writes the Session log; the Host owns it). */
export async function setSessionPermission(sessionId: string, preset: string): Promise<string> {
  const value = await hostRpc<{ currentValue?: string }>('permissionPresets/set', { request: { sessionId, preset } })
  return typeof value.currentValue === 'string' ? value.currentValue : preset
}

/** The `permission` settings namespace view, when the Host exposes it. */
export async function readPermissionNamespace(): Promise<SettingsNamespaceView | undefined> {
  return await describeNamespace('permission')
}

/** Read the default preset for future sessions (settings layer). */
export async function readPermissionDefault(): Promise<string | undefined> {
  try {
    const catalog = await readPermissionCatalog()
    const view = await readPermissionNamespace()
    const value = view?.value
    const stored = value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)['defaultPreset']
      : undefined
    return typeof stored === 'string' ? stored : catalog.defaultPreset
  } catch {
    return undefined
  }
}

/**
 * Write the default preset for sessions created later. This never switches a
 * live Session; the Web keeps the two writes separate for the same reason.
 */
export async function setPermissionDefault(preset: string): Promise<void> {
  await mutateFenced('permission', () => [{ op: 'set', path: ['defaultPreset'], value: preset }])
}

/** A compact one-line scope note shared by the settings rows and the chip. */
export function permissionScopeNote(scope: 'session' | 'default'): string {
  return scope === 'session'
    ? 'this session only'
    : 'default for new sessions · the current session is unchanged'
}
