/**
 * The view switch's touch geometry and conversation navigation spacing as CSS text.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(
  fileURLToPath(new URL('../src/client/skeleton/ConversationRoot.module.css', import.meta.url)),
  'utf8',
)
const strippedCss = css.replace(/\/\*[\s\S]*?\*\//g, ' ')

/** Declarations of one flat rule, wherever it sits (top level or media body). */
function declarations(selector: string): string[] {
  const rule = new RegExp(`(?:^|[{}])\\s*${selector.replace(/[.[\]():*+^$\\]/g, '\\$&')}\\s*\\{([^{}]*)\\}`).exec(strippedCss)
  if (rule === null) throw new Error(`ConversationRoot.module.css has no \`${selector}\` rule`)
  return (rule[1] ?? '').split(';').map(part => part.trim()).filter(Boolean)
}

/** Brace-matched bodies of every `@media <query>` block. */
function mediaBodies(marker: string): string[] {
  const bodies: string[] = []
  const pattern = new RegExp(`@media\\s*${marker}\\s*\\{`, 'gu')
  for (const match of strippedCss.matchAll(pattern)) {
    const start = (match.index ?? 0) + match[0].length
    let depth = 1
    for (let index = start; index < strippedCss.length; index += 1) {
      if (strippedCss[index] === '{') depth += 1
      else if (strippedCss[index] === '}') {
        depth -= 1
        if (depth === 0) { bodies.push(strippedCss.slice(start, index)); break }
      }
    }
  }
  return bodies
}

function ruleInside(body: string, selector: string): string[] {
  const escaped = selector.replace(/[.[\]():*+^$\\]/g, '\\$&')
  const rule = new RegExp(`(?:^|[{}])\\s*${escaped}\\s*\\{([^{}]*)\\}`, 'u').exec(body)
  if (rule === null) throw new Error(`coarse media block has no \`${selector}\` rule`)
  return (rule[1] ?? '').split(';').map(part => part.trim()).filter(Boolean)
}

const COARSE = mediaBodies('\\(pointer:\\s*coarse\\)')

describe('ConversationRoot.view switch touch geometry', () => {
  it('activates on a plain click with no hover prerequisite', () => {
    expect(declarations('.tab')).toEqual(expect.arrayContaining([
      'touch-action: manipulation',
      'cursor: pointer',
    ]))
    // No rule may hide the strip until a pointer hover; touch has no hover.
    expect(/\.tab[^{}]*\bhover\b[^{}]*\{[^{}]*display:\s*none/u.test(strippedCss)).toBe(false)
    expect(/@media\s*\(hover:\s*hover\)[^{]*\{[^}]*\.tab\b/u.test(strippedCss)).toBe(false)
  })

  it('keeps the strip inside the header at every width', () => {
    expect(declarations('.tabs')).toEqual(expect.arrayContaining([
      'display: flex',
      'min-width: 0',
    ]))
    expect(declarations('.tabs')).not.toEqual(expect.arrayContaining(['overflow-x: auto']))
    expect(declarations('.tab')).toEqual(expect.arrayContaining([
      'flex: none',
      'white-space: nowrap',
    ]))
  })

  it('gives every coarse-pointer mode a 44px-high equal-width target', () => {
    expect(COARSE.length).toBeGreaterThan(0)
    const tab = ruleInside(COARSE.join('\n'), '.tab')
    expect(tab).toEqual(expect.arrayContaining([
      'flex: 1 1 0',
      'min-width: 0',
      'min-height: 44px',
      'padding: 0 4px',
      'overflow: hidden',
      'line-height: 44px',
    ]))
    // Equal columns plus a shrinkable minimum: no fixed gap/padding can push
    // a fourth mode past the 320px header edge.
    expect(tab).not.toEqual(expect.arrayContaining(['width: 89px']))
    const tabs = ruleInside(COARSE.join('\n'), '.tabs')
    expect(tabs).toEqual(expect.arrayContaining(['gap: 2px', 'padding-left: 0']))
  })

  it('drops one font step below 400px so four labels stay whole', () => {
    const narrow = mediaBodies('\\(pointer:\\s*coarse\\)\\s+and\\s+\\(max-width:\\s*399\\.98px\\)')
    expect(narrow.length).toBe(1)
    expect(ruleInside(narrow[0] ?? '', '.tab')).toEqual(expect.arrayContaining(['font-size: 12px', 'padding: 0 2px']))
  })

  it('keeps the header height bounded by trimming the coarse top inset', () => {
    const header = ruleInside(COARSE.join('\n'), '.header')
    expect(header).toEqual(expect.arrayContaining(['padding-top: 4px']))
    // The strip still spans both grid columns.
    expect(declarations('.tabs')).toEqual(expect.arrayContaining(['grid-column: 1 / -1']))
  })
})

describe('conversation header geometry', () => {
  it('removes the extra tab inset only in narrow Web windows', () => {
    const narrow = /@media \(max-width: 767px\) \{([\s\S]*?)\n\}/.exec(css)?.[1]
    expect(narrow).toContain(':global(html:not([data-platform])) .tabs')
    expect(narrow).toContain('padding-left: 0')
  })

  it('keeps the single-line header at the shared 76px height', () => {
    expect(css.match(/\.header\s*\{([^}]*)\}/)?.[1]).toContain('min-height: 76px')
    expect(css.match(/\.viewTabs\s*\{([^}]*)\}/)?.[1]).toContain('min-height: 25px')
    // The tab's 35px press target sits 10px above its 25px row through a negative top margin.
    expect(css.match(/\.tab\s*\{([^}]*)\}/)?.[1]).toContain('min-height: 35px')
    expect(css.match(/\.tab\s*\{([^}]*)\}/)?.[1]).toContain('margin: -10px calc(-1 * var(--dsh-tab-hit-inline)) 0')
    expect(css.match(/\.tab\s*\{([^}]*)\}/)?.[1]).toContain('padding: 10px var(--dsh-tab-hit-inline) 9px')
  })

  it('clips overflowing title actions and fades them inside the gap before the next control', () => {
    const cluster = css.match(/\.titleCluster\s*\{([^}]*)\}/)?.[1]
    expect(cluster).toContain('overflow: clip')
    expect(cluster).toContain('--title-cluster-fade: 20px')
    expect(cluster).toContain('margin: -4px calc(-1 * var(--title-cluster-fade)) -4px -4px')
    expect(cluster).toContain('padding: 4px var(--title-cluster-fade) 4px 4px')
    expect(cluster).toContain('mask-image: linear-gradient(to left, transparent calc(0.3 * var(--title-cluster-fade)), #000 var(--title-cluster-fade))')
    expect(css.match(/^\.headerUtilities\s*\{([^}]*)\}/m)?.[1]).toContain('margin-left: 20px')
    expect(css.match(/\.titleCluster:has\(\+ \.headerUtilities:empty\)\s*\{([^}]*)\}/)?.[1]).toContain('--title-cluster-fade: 8px')
    expect(css.match(/^\.headerCorner\s*\{([^}]*)\}/m)?.[1]).toContain('margin-left: 8px')
  })

  it('uses 32px between view labels without changing the action gap', () => {
    expect(css.match(/\.viewTabs\s*\{([^}]*)\}/)?.[1]).toContain('gap: 32px')
    expect(css.match(/\.tabs\s*\{([^}]*)\}/)?.[1]).toContain('gap: 16px 20px')
  })
})
