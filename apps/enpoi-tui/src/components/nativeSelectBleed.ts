/**
 * Full-bleed flag for native-select mode.
 *
 * PageMargin sits ABOVE Chat (it is the root inset box), so a scene rendered
 * inside Chat cannot escape its padding by itself: with the default `normal`
 * margin every selected line would carry a two-column gutter and drag-select
 * would copy it. Chat raises this flag while the native-select scene is up;
 * PageMargin reads it and drops the inset for that frame so the selectable
 * cells begin at column 0 (and the size context reports the real terminal).
 *
 * A module-level store rather than a prop: the consumer is above the producer
 * in the tree, and the chat subtree re-render cannot drive PageMargin.
 * @module dsh-tui/nativeSelectBleed
 */

let bleeding = false
const listeners = new Set<() => void>()

/** Enable or disable the full-bleed native-select layout. */
export function setNativeSelectFullBleed(active: boolean): void {
  if (bleeding === active) return
  bleeding = active
  for (const listener of [...listeners]) {
    try { listener() } catch { /* one listener must not break the others */ }
  }
}

/** Whether native-select full-bleed mode is active. */
export function getNativeSelectFullBleed(): boolean {
  return bleeding
}

/** Subscribe to changes (for useSyncExternalStore). */
export function subscribeNativeSelectBleed(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
