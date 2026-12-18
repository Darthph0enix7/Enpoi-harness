/**
 * Live preset and role display-name sources for notifications. Rows are read
 * from the Host's preset roster and effective role registry (built-in, plugin,
 * and user-created roles), cached, and refreshed on invalidation; a failed
 * read keeps the last good rows.
 */
import type { PresetNameSource, RoleNameSource } from './notifications.ts'

/** Injected loaders return rows, or undefined when the read failed. */
export interface NotificationRegistryLoaders {
  presets(): Promise<readonly PresetNameSource[] | undefined>
  roles(): Promise<readonly RoleNameSource[] | undefined>
}

/** Cached display-name registries read at notification time. */
export class NotificationRegistries {
  private presetRows: readonly PresetNameSource[] = []
  private roleRows: readonly RoleNameSource[] = []
  private presetInflight: Promise<void> | undefined
  private roleInflight: Promise<void> | undefined

  /**
   * @param loaders - Host reads for the preset roster and effective role registry.
   */
  constructor(private readonly loaders: NotificationRegistryLoaders) {}

  /**
   * Read the last accepted preset roster rows.
   * @returns cached preset rows.
   */
  presets(): readonly PresetNameSource[] {
    return this.presetRows
  }

  /**
   * Read the last accepted effective role rows.
   * @returns cached role rows.
   */
  roles(): readonly RoleNameSource[] {
    return this.roleRows
  }

  /**
   * Refresh the preset roster; concurrent calls share one read.
   * @returns once the read settles.
   */
  async refreshPresets(): Promise<void> {
    if (this.presetInflight !== undefined) return this.presetInflight
    this.presetInflight = this.run(async () => {
      const rows = await this.loaders.presets()
      if (rows !== undefined) this.presetRows = rows
    }).finally(() => { this.presetInflight = undefined })
    return this.presetInflight
  }

  /**
   * Refresh the effective role registry; concurrent calls share one read.
   * @returns once the read settles.
   */
  async refreshRoles(): Promise<void> {
    if (this.roleInflight !== undefined) return this.roleInflight
    this.roleInflight = this.run(async () => {
      const rows = await this.loaders.roles()
      if (rows !== undefined) this.roleRows = rows
    }).finally(() => { this.roleInflight = undefined })
    return this.roleInflight
  }

  private async run(operation: () => Promise<void>): Promise<void> {
    try {
      await operation()
    } catch {
      // Fail-open: keep the previous rows (or empty fallbacks).
    }
  }
}

/**
 * Parse one `enpoiRoles.list` response payload into role rows.
 * @param value - raw response body.
 * @returns parsed rows, or undefined when the payload is malformed.
 */
export function parseRoleRows(value: unknown): RoleNameSource[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const rows = (value as { roles?: unknown }).roles
  if (!Array.isArray(rows)) return undefined
  const parsed: RoleNameSource[] = []
  for (const raw of rows) {
    if (typeof raw !== 'object' || raw === null) continue
    const record = raw as { id?: unknown; label?: unknown }
    if (typeof record.id !== 'string' || record.id.trim() === '') continue
    parsed.push({
      id: record.id,
      ...(typeof record.label === 'string' && record.label.trim() !== '' ? { label: record.label } : {}),
    })
  }
  return parsed
}

/** Monotonic rpcIds for the role-registry read; the gateway echoes and dedupes them. */
let roleRpcSeq = 0

/**
 * Read the effective role registry through the profile's `enpoiRoles.list`
 * RPC. Returns undefined when the endpoint is absent, fails, or answers a
 * malformed payload, so callers keep their previous rows.
 * @returns parsed role rows, or undefined on failure.
 */
export async function fetchEffectiveRoleRows(): Promise<RoleNameSource[] | undefined> {
  if (typeof fetch !== 'function') return undefined
  roleRpcSeq += 1
  try {
    const response = await fetch('/api/enpoiRoles.list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'enpoiRoles.list',
        rpcId: `notify-roles-${roleRpcSeq}`,
        payload: { args: {} },
      }),
    })
    if (!response.ok) return undefined
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null) return undefined
    const result = (body as { result?: unknown }).result
    if (typeof result !== 'object' || result === null) return undefined
    const record = result as { ok?: unknown; value?: unknown }
    if (record.ok !== true) return undefined
    return parseRoleRows(record.value)
  } catch {
    return undefined
  }
}
