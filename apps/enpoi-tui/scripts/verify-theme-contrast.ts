/**
 * Contrast audit for every built-in palette.
 *
 * The TUI paints several opaque surfaces (overlays, menus, message actions,
 * selection rows) and one badge fill. A token change that makes text or a
 * status colour unreadable on any of those is caught here, so the fix stays in
 * the palette instead of becoming a per-component override.
 *
 * Run after `pnpm build`: `node --import tsx/esm scripts/verify-theme-contrast.ts`.
 */
import { THEME_NAMES, getTheme, type Theme, type ThemeColorKey } from '../src/theme.js'

const ANSI: Readonly<Record<string, readonly [number, number, number]>> = {
  black: [0, 0, 0], red: [128, 0, 0], green: [0, 128, 0], yellow: [128, 128, 0],
  blue: [0, 0, 128], magenta: [128, 0, 128], cyan: [0, 128, 128], white: [192, 192, 192],
  blackBright: [128, 128, 128], redBright: [255, 0, 0], greenBright: [0, 255, 0], yellowBright: [255, 255, 0],
  blueBright: [0, 0, 255], magentaBright: [255, 0, 255], cyanBright: [0, 255, 255], whiteBright: [255, 255, 255],
}

function rgbOf(value: string): readonly [number, number, number] | undefined {
  const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/u.exec(value)
  if (rgb !== null) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] as const
  const hex = /^#([0-9a-f]{6})$/iu.exec(value)
  if (hex !== null) {
    const n = parseInt(hex[1]!, 16)
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255] as const
  }
  const ansi = /^ansi:([A-Za-z]+)$/u.exec(value)
  return ansi === null ? undefined : ANSI[ansi[1]!]
}

function luminance([r, g, b]: readonly [number, number, number]): number {
  const channel = (value: number): number => {
    const s = value / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

function contrast(fg: string, bg: string): number | undefined {
  const a = rgbOf(fg)
  const b = rgbOf(bg)
  if (a === undefined || b === undefined) return undefined
  const la = luminance(a)
  const lb = luminance(b)
  const [light, dark] = la > lb ? [la, lb] : [lb, la]
  return (light + 0.05) / (dark + 0.05)
}

interface Pair { readonly fg: ThemeColorKey; readonly bg: ThemeColorKey; readonly min: number }

const PAIRS: readonly Pair[] = [
  { fg: 'text', bg: 'surface', min: 4.5 },
  { fg: 'inactive', bg: 'surface', min: 3 },
  { fg: 'subtle', bg: 'surface', min: 2.2 },
  { fg: 'suggestion', bg: 'surface', min: 3 },
  { fg: 'remember', bg: 'surface', min: 3 },
  { fg: 'success', bg: 'surface', min: 3 },
  { fg: 'error', bg: 'surface', min: 3 },
  { fg: 'warning', bg: 'surface', min: 3 },
  { fg: 'text', bg: 'toolCardBackground', min: 4.5 },
  { fg: 'inactive', bg: 'toolCardBackground', min: 2.8 },
  { fg: 'text', bg: 'messageActionsBackground', min: 4.5 },
  { fg: 'text', bg: 'selectionBg', min: 3.5 },
  { fg: 'text', bg: 'userMessageBackgroundHover', min: 3.5 },
  { fg: 'inverseText', bg: 'background', min: 4.5 },
] as const

let failed = 0
for (const name of THEME_NAMES) {
  const theme: Theme = getTheme(name)
  const ansi = name.endsWith('-ansi')
  for (const pair of PAIRS) {
    const fg = String(theme[pair.fg])
    const bg = String(theme[pair.bg])
    const ratio = contrast(fg, bg)
    if (ratio === undefined) {
      console.log(`SKIP ${name}: ${pair.fg} on ${pair.bg} (unparseable ${fg} / ${bg})`)
      continue
    }
    // The 16-colour palettes inherit the terminal's own ANSI mapping; a
    // stricter truecolor gate would punish the terminal, not the palette.
    const min = ansi ? Math.min(pair.min, 2) : pair.min
    if (ratio + 0.001 < min) {
      failed += 1
      console.log(`FAIL ${name}: ${pair.fg} on ${pair.bg} = ${ratio.toFixed(2)} < ${min} (${fg} / ${bg})`)
    }
  }
}
console.log(failed === 0 ? '\nAll theme contrast pairs passed' : `\n${failed} contrast pair(s) FAILED`)
process.exit(failed === 0 ? 0 : 1)
