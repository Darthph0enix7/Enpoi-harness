/**
 * Public host status vocabulary: JSON-safe rows, provider descriptors, and the
 * out-of-process snapshot document. Types only — no runtime code.
 *
 * @module @deepseek-ai/dsh-host-status/types
 */

/** One JSON-safe host status value. */
export type HostStatusValue = string | number | boolean | null | readonly HostStatusValue[] | { readonly [key: string]: HostStatusValue }

/** One JSON-safe status field map. */
export type HostStatusFields = { readonly [key: string]: HostStatusValue }

/** One plugin status row. */
export interface HostStatusRow {
  readonly id: string
  readonly label: string
  readonly source: string
  readonly state: 'ok' | 'error'
  readonly observedAt: string
  readonly status?: HostStatusFields
  readonly error?: string
}

/** A plugin status contribution. */
export interface HostStatusProvider {
  /** Stable id within the contributing plugin. */
  readonly id: string
  /** Operator-facing label. */
  readonly label: string
  /** Contributing plugin id. */
  readonly source: string
  /**
   * Read the current status. The value must stay JSON-safe; a throw is
   * reported as `{ state: 'error' }` for this row only.
   * @returns the status fields.
   */
  status(): Promise<Record<string, unknown>> | Record<string, unknown>
}

/** The out-of-process snapshot document. */
export interface HostStatusSnapshot {
  readonly version: 1
  readonly observedAt: string
  readonly providers: readonly HostStatusRow[]
}
