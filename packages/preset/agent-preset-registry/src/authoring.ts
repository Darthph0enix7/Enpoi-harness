/**
 * The authoring preset: the one preset a deployment offers for building
 * harness plugins and modes in conversation.
 *
 * Upstream ships it as `cordis`; this fork ships it as `creator`. A deployment
 * that composes neither may still publish a differently named preset, so the
 * declaration can mark itself with `role: creator` (or `authoring: true`) and
 * every client surface resolves the marker before falling back to the two
 * historical ids. Keeping the role on the preset lets the UI stay generic
 * instead of naming one deployment's id in every call site.
 *
 * @module @deepseek-ai/dsh-agent-preset-registry/authoring
 */

/** The preset marker value that names the authoring seat. */
export const AUTHORING_PRESET_ROLE = 'creator'

/** Historical ids tried, in order, when no declaration carries the marker. */
export const AUTHORING_PRESET_FALLBACK_IDS = ['creator', 'cordis'] as const

/** The fields the resolver reads from one roster entry. */
export interface AuthoringPresetSource {
  /** Stable preset identity. */
  readonly id: string
  /** Declared role marker; `creator` here marks the authoring seat. */
  readonly role?: string
  /** Boolean form of the same marker, for declarations that prefer a flag. */
  readonly authoring?: boolean
}

/**
 * Whether one declaration is the authoring seat.
 * @param preset - roster entry or option.
 * @returns true for a declaration carrying the role/authoring marker.
 */
export function isAuthoringPreset(preset: AuthoringPresetSource): boolean {
  return preset.authoring === true
    || preset.role === AUTHORING_PRESET_ROLE
    || preset.role === 'authoring'
}

/**
 * Resolve the authoring preset among a roster.
 *
 * A marked declaration wins even when the deployment also ships a preset with
 * a fallback id (for example an upstream compatibility row). Without any
 * marker the historical ids are tried in {@link AUTHORING_PRESET_FALLBACK_IDS}
 * order.
 * @param presets - roster entries, in roster order.
 * @returns the authoring preset id, or undefined when the deployment offers none.
 */
export function resolveAuthoringPresetId(presets: readonly AuthoringPresetSource[]): string | undefined {
  const marked = presets.find(isAuthoringPreset)
  if (marked !== undefined) return marked.id
  for (const id of AUTHORING_PRESET_FALLBACK_IDS) {
    if (presets.some(preset => preset.id === id)) return id
  }
  return undefined
}

/**
 * Whether a preset id is one of the historical authoring ids.
 *
 * Analytics call sites only receive the recorded id, not the roster; this
 * keeps their fixed category mapping able to recognise both deployments.
 * @param id - recorded preset id.
 * @returns true for the upstream `cordis` or fork `creator` id.
 */
export function isAuthoringPresetId(id: string): boolean {
  return (AUTHORING_PRESET_FALLBACK_IDS as readonly string[]).includes(id)
}
