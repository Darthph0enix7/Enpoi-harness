/**
 * Stable per-agent-preset identity colors.
 *
 * The Host's `agentPresets/list` row carries no color/icon, so the TUI derives
 * one deterministically from the preset id: the same preset always receives the
 * same accent across sessions, restarts and terminals, and user-authored
 * presets are covered without any registration. The palette is the Enpoi
 * summer-liquid-glass set (ice/rose/amber/lime plus complementary tints) so the
 * chip, composer border and transcript speaker label read as one identity.
 * @module presetColors
 */

/** Accent palette; ordered so adjacent hash buckets stay distinguishable. */
const PRESET_PALETTE: readonly `#${string}`[] = [
  '#67DCE7', // ice cyan
  '#DD8FAC', // rose
  '#F3B75F', // amber
  '#CBE77D', // lime
  '#9B8CFF', // violet
  '#6FD3A6', // mint
  '#E58D6B', // coral
  '#79B8FF', // sky
  '#B48EAD', // mauve
  '#E5C07B', // sand
  '#56B6C2', // teal
  '#F28FAD', // blush
]

/**
 * Deterministic 32-bit FNV-1a hash (no dependency, stable across platforms).
 * @param value - Preset id.
 * @returns Unsigned 32-bit hash.
 */
function hash(value: string): number {
  let result = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    result ^= value.charCodeAt(index)
    result = Math.imul(result, 0x01000193)
  }
  return result >>> 0
}

/**
 * Accent for one preset id, or undefined when no preset is active.
 * @param presetId - The Host preset id (`standard`, a user preset id, …).
 * @returns A stable hex color.
 */
export function presetAccent(presetId: string | undefined): `#${string}` | undefined {
  if (presetId === undefined || presetId.trim() === '') return undefined
  return PRESET_PALETTE[hash(presetId) % PRESET_PALETTE.length]
}

/**
 * Human-readable preset label: the Host row's name when the caller has one,
 * else the id with separators opened and words capitalised.
 * @param presetId - The Host preset id.
 * @param name - Optional Host-provided display name.
 * @returns The label, or undefined when no preset is active.
 */
export function presetLabel(presetId: string | undefined, name?: string): string | undefined {
  if (name !== undefined && name.trim() !== '') return name
  if (presetId === undefined || presetId.trim() === '') return undefined
  return presetId
    .split(/[-_.\s]+/u)
    .filter(part => part !== '')
    .map(part => part[0]!.toUpperCase() + part.slice(1))
    .join(' ')
}
