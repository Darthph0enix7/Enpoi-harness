/**
 * Display-text sanitization shared by cards, stick records, and access headers.
 *
 * Removes Unicode control, format, line-separator, and paragraph-separator
 * characters (Cc, Cf, Zl, Zp), trims, and bounds the result by code point so a
 * surrogate pair is never cut in half.
 *
 * @module @deepseek-ai/dsh-api-stick-access/text
 */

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
