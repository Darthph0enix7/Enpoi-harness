/**
 * The running-reasoning sweep must stay compositor-only. jsdom has no layout,
 * so this reads stylesheets. The merged tree renders the running indicator
 * through ui-primitives' `TextShimmer` (the upstream mechanism that replaced
 * the fork's local row `::after` sweep), so the assertions follow that shared
 * sweep: it animates a transform track instead of the layout `left` property,
 * and the reduced-motion override still removes it.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const reasoningCss = readFileSync(
  fileURLToPath(new URL('../src/client/chat/ReasoningRow.module.css', import.meta.url)),
  'utf8',
)
const shimmerCss = readFileSync(
  fileURLToPath(new URL('../../ui-primitives/src/TextShimmer.module.css', import.meta.url)),
  'utf8',
)

describe('reasoning-row running sweep', () => {
  it('animates transform on the compositor, never the layout left property', () => {
    // The fork's local sweep is gone; the row's running preview is TextShimmer.
    expect(reasoningCss).not.toContain('dsh-reasoning-row-sweep')
    const keyframes = /@keyframes dsh-row-shimmer-sweep \{([\s\S]*?)\n\}/.exec(shimmerCss)
    expect(keyframes).not.toBeNull()
    expect(keyframes![1]).toContain('transform: translateX(')
    expect(keyframes![1]).not.toContain('left:')
    const highlight = /@keyframes dsh-row-shimmer-highlight \{([\s\S]*?)\n\}/.exec(shimmerCss)
    expect(highlight).not.toBeNull()
    expect(highlight![1]).toContain('transform: translateX(')
    expect(highlight![1]).not.toContain('left:')
  })

  it('still disables the sweep for reduced motion', () => {
    const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(shimmerCss)
    expect(reduced).not.toBeNull()
    expect(reduced![1]).toContain('.sweep')
    expect(reduced![1]).toContain('animation: none')
  })
})
