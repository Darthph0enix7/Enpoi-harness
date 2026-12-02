/**
 * Terminal rendering primitives for the Enpoi TUI: color gating, East-Asian
 * width accounting, truncation, and wrapping. No dependency, no terminal mode
 * changes here — the app owns raw mode and restores it.
 * @module @deepseek-ai/dsh-client-tui/ansi
 */

const WIDE: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x2e80, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe4f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f],
  [0x1f900, 0x1f9ff],
  [0x20000, 0x3fffd],
]

/** Visible width of one code point (wide CJK/emoji count 2). */
function codePointWidth(code: number): number {
  for (const [lo, hi] of WIDE) {
    if (code >= lo && code <= hi) return 2
  }
  return 1
}

/**
 * Visible column width of a string, ignoring ANSI SGR/CSI escapes.
 * @param {string} text
 * @returns {number}
 */
export function visibleWidth(text: string): number {
  let width = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.codePointAt(index)
    if (code === undefined) continue
    if (code === 0x1b) {
      const match = /^\x1b\[[0-9;?]*[ -/]*[@-~]/u.exec(text.slice(index))
      if (match !== null) { index += match[0].length - 1; continue }
      index += 1
      continue
    }
    if (code === 0x0a || code === 0x0d) continue
    if (code > 0xffff) index += 1
    width += codePointWidth(code)
  }
  return width
}

/**
 * Truncate to a visible width, keeping a trailing ellipsis and every escape on
 * the retained prefix. A string already inside the width is returned as-is.
 * @param {string} text
 * @param {number} width
 * @returns {string}
 */
export function truncate(text: string, width: number): string {
  if (width <= 0) return ''
  if (visibleWidth(text) <= width) return text
  let out = ''
  let used = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.codePointAt(index)
    if (code === undefined) continue
    if (code === 0x1b) {
      const match = /^\x1b\[[0-9;?]*[ -/]*[@-~]/u.exec(text.slice(index))
      if (match !== null) { out += match[0]; index += match[0].length - 1; continue }
      out += String.fromCodePoint(code)
      continue
    }
    if (code === 0x0a || code === 0x0d) continue
    const size = codePointWidth(code)
    if (used + size > Math.max(0, width - 1)) break
    out += String.fromCodePoint(code)
    used += size
    if (code > 0xffff) index += 1
  }
  return `${out}…`
}

/**
 * Wrap plain text into lines no wider than `width`, preserving explicit
 * newlines and breaking long words. ANSI escapes are counted as zero width.
 * @param {string} text
 * @param {number} width
 * @returns {string[]}
 */
export function wrap(text: string, width: number): string[] {
  const limit = Math.max(1, width)
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    if (paragraph === '') { lines.push(''); continue }
    let line = ''
    let used = 0
    for (const token of paragraph.match(/\s+|\S+/gu) ?? [paragraph]) {
      const tokenWidth = visibleWidth(token)
      if (used + tokenWidth <= limit) {
        line += token
        used += tokenWidth
        continue
      }
      if (/^\s+$/u.test(token) && line !== '') {
        if (line.trimEnd() !== '') lines.push(line)
        line = ''
        used = 0
        continue
      }
      if (line.trimEnd() !== '') lines.push(line.replace(/\s+$/u, ''))
      line = ''
      used = 0
      if (tokenWidth <= limit) {
        line = token.trimStart()
        used = visibleWidth(line)
        continue
      }
      // Hard-break an overlong token.
      for (const char of token) {
        const size = visibleWidth(char)
        if (used + size > limit) { lines.push(line); line = ''; used = 0 }
        line += char
        used += size
      }
    }
    if (line !== '' || lines.length === 0) lines.push(line.trimEnd() === '' ? '' : line)
  }
  return lines
}

/** Build a style function table; `enabled: false` renders plain text. */
export function createStyles(enabled: boolean) {
  const wrapCode = (code: number) => (text: unknown): string => enabled ? `\x1b[${code}m${String(text)}\x1b[0m` : String(text)
  return {
    enabled,
    reset: wrapCode(0),
    dim: wrapCode(2),
    bold: wrapCode(1),
    italic: wrapCode(3),
    underline: wrapCode(4),
    inverse: wrapCode(7),
    black: wrapCode(30),
    red: wrapCode(31),
    green: wrapCode(32),
    yellow: wrapCode(33),
    blue: wrapCode(34),
    magenta: wrapCode(35),
    cyan: wrapCode(36),
    white: wrapCode(37),
    gray: wrapCode(90),
    brightRed: wrapCode(91),
    brightGreen: wrapCode(92),
    brightYellow: wrapCode(93),
    brightBlue: wrapCode(94),
    brightMagenta: wrapCode(95),
    brightCyan: wrapCode(96),
    brightWhite: wrapCode(97),
  }
}

/** Strip SGR/CSI sequences (used before measuring or copying). */
export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/gu, '')
}

/** Pad to a visible width with spaces (never truncates). */
export function padEnd(text: string, width: number): string {
  const size = visibleWidth(text)
  return size >= width ? text : text + ' '.repeat(width - size)
}


/**
 * Strip every terminal-control construct from untrusted text before it reaches
 * a renderer-owned ANSI frame.
 *
 * Assistant/model/user/tool/job/title/modal text is remote data. It must not be
 * able to inject CSI, OSC, DCS, C1 controls, carriage returns, or bidi
 * overrides into the terminal. The TUI only ever emits its own SGR/cursor
 * sequences after this boundary; benign text, newlines, and printable Unicode
 * survive, with tabs expanded for predictable column math.
 * @param {unknown} value
 * @returns {string}
 */
export function sanitizeTerminalText(value: unknown): string {
  if (value === undefined || value === null) return ''
  let text: string
  if (typeof value === 'string') text = value
  else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') text = String(value)
  else if (typeof value === 'function' || typeof value === 'symbol') text = ''
  else {
    try { text = JSON.stringify(value) } catch { text = '' }
  }
  // OSC (7-bit and C1) and DCS/SOS/PM/APC payloads before their introducers are
  // split by the generic escape cleanup below.
  text = text.replace(/\x1b\][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/gu, '')
  text = text.replace(/\x9d[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/gu, '')
  text = text.replace(/\x1b[P^_X][\s\S]*?(?:\x1b\\|\x07|\x9c)/gu, '')
  text = text.replace(/[\x90\x98\x9e\x9f][\s\S]*?(?:\x9c|\x1b\\)/gu, '')
  // CSI (7-bit and C1), then any remaining two-character escape.
  text = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '')
  text = text.replace(/\x9b[0-?]*[ -/]*[@-~]/gu, '')
  text = text.replace(/\x1b[@-_]/gu, '')
  // Any lone ESC or C1 byte left after the structured forms.
  text = text.replace(/\x1b/gu, '')
  // Normalize carriage returns before dropping other C0 controls.
  text = text.replace(/\r\n?/gu, '\n')
  text = text.replace(/[\u2028\u2029]/gu, '\n')
  text = text.replace(/\t/gu, '    ')
  text = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu, '')
  // Bidi/format controls can reorder or disguise labels; display data only.
  text = text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
  return text
}
