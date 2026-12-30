/**
 * Display-text sanitization shared by approval cards and the host-wide
 * approvals page. Mirrors the USB stick's own text rules so a command shown on
 * a normal host is escaped and bounded exactly like one shown on the stick.
 *
 * @module @deepseek-ai/dsh-api-peer/remote-exec/approval-text
 */

/** Generous ceiling for one approval command/path; above it the request is refused, never shortened. */
export const MAX_APPROVAL_TEXT_CHARS = 64 * 1024

/** Unicode categories removed from displayed text. */
const DISPLAY_CONTROLS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

/**
 * Remove invisible and control characters from displayed text.
 * @param value - raw text.
 * @returns text without Cc, Cf, Zl, or Zp characters.
 */
export function stripDisplayControls(value: string): string {
  return value.replace(DISPLAY_CONTROLS, '')
}

/**
 * Strip invisible characters, trim, and bound by code point.
 * @param value - raw text.
 * @param max - maximum number of code points.
 * @returns sanitized text.
 */
export function sanitizeDisplayText(value: string, max: number): string {
  const cleaned = stripDisplayControls(value).trim()
  const points = Array.from(cleaned)
  return points.length <= max ? cleaned : points.slice(0, max).join('')
}

/** Control, format, and separator characters escaped in approval text. */
const APPROVAL_CONTROLS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

/**
 * Sanitize a command, path, or reason for the approval view without hiding
 * its meaning. Line breaks and tabs stay; every other control, format, or
 * direction character is shown as a visible escape instead of being removed.
 * @param value - raw text from the remote side.
 * @returns the whole text with visible escapes.
 */
export function sanitizeApprovalText(value: string): string {
  let out = ''
  for (const char of value) {
    if (char === '\n' || char === '\r' || char === '\t') {
      out += char
      continue
    }
    if (APPROVAL_CONTROLS.test(char)) {
      const code = char.codePointAt(0) ?? 0
      out += code <= 0xff
        ? `\\x${code.toString(16).padStart(2, '0')}`
        : `\\u{${code.toString(16)}}`
      continue
    }
    out += char
  }
  return out
}
