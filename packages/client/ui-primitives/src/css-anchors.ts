/**
 * Feature detection for CSS anchor positioning.
 *
 * Upstream places portalled menus and popovers with `anchor-name` /
 * `position-anchor` / `anchor()`. Browsers without that module (Firefox before
 * 147, older WebKit, jsdom) drop those declarations and an anchored element
 * falls back to the top-left of the viewport. Those consumers restore the
 * fork's measured JS placement when this returns false.
 *
 * The probe is cheap and deliberately not memoized: tests (and embedded
 * documents) may swap the engine under one module instance.
 */

/**
 * Whether this document's engine supports CSS anchor positioning.
 * @returns true when `anchor-name` is a recognized property.
 */
export function supportsCssAnchorPositioning(): boolean {
  // A document without `CSS.supports` (jsdom, SSR, very old engines) cannot be
  // probed. Treat it as capable so the CSS-anchor layout is left untouched
  // rather than forcing measured geometry into a DOM with no layout engine.
  if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function') return true
  return CSS.supports('anchor-name: --dsh-anchor-probe')
}
