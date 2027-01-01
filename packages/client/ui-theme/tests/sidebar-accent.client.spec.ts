/** The active rail/mobile accent must stay readable against the page background in both themes. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(resolve(import.meta.dirname, '../src/styles/design-platform.css'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//gu, '')

/** Collect custom properties from every matching top-level block. */
function tokens(selector: string): Map<string, string> {
  const map = new Map<string, string>()
  const pattern = new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g')
  for (const match of css.matchAll(pattern)) {
    for (const line of (match[1] ?? '').split(';')) {
      const declaration = /^\s*(--[\w-]+)\s*:\s*(.+?)\s*$/u.exec(line)
      if (declaration?.[1] !== undefined && declaration[2] !== undefined) map.set(declaration[1], declaration[2])
    }
  }
  return map
}

/** Resolve a var() chain to its literal value. */
function resolveToken(map: ReadonlyMap<string, string>, name: string): string {
  let value = map.get(name) ?? ''
  for (let depth = 0; depth < 8; depth += 1) {
    const reference = /^var\((--[\w-]+)\)$/u.exec(value.trim())
    if (reference?.[1] === undefined) break
    value = map.get(reference[1]) ?? ''
  }
  return value.trim()
}

/** Parse an rgb()/rgba() literal into channels. */
function channels(value: string): [number, number, number] {
  const match = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/u.exec(value)
  if (match === null) throw new Error(`Expected an rgb() color, got ${value}`)
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** WCAG relative luminance. */
function luminance([red, green, blue]: [number, number, number]): number {
  const linear = (channel: number): number => {
    const value = channel / 255
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
}

/** WCAG contrast ratio between two colors. */
function contrast(left: string, right: string): number {
  const a = luminance(channels(left))
  const b = luminance(channels(right))
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

describe('sidebar active accent', () => {
  it('is readable against the page background in light and dark themes', () => {
    const light = tokens('body')
    const dark = tokens('body[data-ds-dark-theme]')
    const palette = new Map([...light, ...dark])
    const resolve = (map: ReadonlyMap<string, string>, name: string): string =>
      resolveToken(new Map([...palette, ...map]), name)
    const lightAccent = resolve(light, '--dsw-specific-sidebar-nav-item-active-accent')
    const darkAccent = resolve(dark, '--dsw-specific-sidebar-nav-item-active-accent')
    const lightBackground = resolve(light, '--dsw-alias-bg-base')
    const darkBackground = resolve(dark, '--dsw-alias-bg-base')
    expect(contrast(lightAccent, lightBackground)).toBeGreaterThanOrEqual(3)
    expect(contrast(darkAccent, darkBackground)).toBeGreaterThanOrEqual(3)
  })
})
