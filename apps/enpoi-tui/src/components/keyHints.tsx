/**
 * Shared key legend and `?` help overlay for every keyboard surface.
 *
 * A surface declares its keys ONCE as an ordered `KeyHint[]` (most important
 * first). The same array drives:
 *   - the one-row footer (`KeyHintBar` / `fitKeyHints`), which drops the
 *     least important hints as the terminal narrows and ends with
 *     `… ? more` when it had to omit any;
 *   - the compact `?` overlay (`KeyHelpOverlay`), which always lists ALL of
 *     them;
 *   - the host/panel help registry (`panelStore.setKeyHints`), which the side
 *     panel dispatcher and footer read.
 *
 * Keeping the declaration single prevents a footer from advertising a key the
 * surface does not bind (the Wave 8A bug) and prevents the overlay/footer from
 * disagreeing.
 *
 * @module components/keyHints
 */
import React from 'react'
import { Box, Text, useTerminalSize } from '../ui.js'
import { t } from '../i18n.js'
import { Divider } from './design-system/Divider.js'
import { truncateWidth } from '../sessions/format.js'
import { stringWidth } from '../ink/stringWidth.js'

/** One key/description pair, ordered most important first. */
export interface KeyHint {
  readonly keys: string
  readonly label: string
}

/**
 * The chrome labels every surface shares, keyed back to i18n entries. An
 * unknown (surface-specific) label renders verbatim; known labels localize in
 * both the footer and the `?` overlay, which read the same declaration.
 */
const HINT_LABEL_KEYS: Readonly<Record<string, string>> = Object.freeze({
  'move': 'hint-label-move',
  'act': 'hint-label-act',
  'second action': 'hint-label-second-action',
  'reload': 'hint-label-reload',
  'page': 'hint-label-page',
  'next page': 'hint-label-next-page',
  'keys': 'hint-label-keys',
  'close': 'hint-label-close',
  'back': 'hint-label-back',
  'confirm': 'hint-label-confirm',
  'cancel': 'hint-label-cancel',
  'save': 'hint-label-save',
  'subject': 'hint-label-subject',
  'detail': 'hint-label-detail',
  'new bash pattern': 'hint-label-new-bash-pattern',
  'open': 'hint-label-open',
  'edit': 'hint-label-edit',
  'toggle': 'hint-label-toggle',
  'select': 'hint-label-select',
  'retry': 'hint-label-retry',
  'copy': 'hint-label-copy',
  'filter': 'hint-label-filter',
  'refresh': 'hint-label-refresh',
})

/** Localize a shared hint label; surface-specific labels pass through. */
function hintLabel(label: string): string {
  const key = HINT_LABEL_KEYS[label]
  return key === undefined ? label : t(key as never)
}

/** The marker appended when the footer had to omit hints. */
export const MORE_HINTS = '… ? more'

/** How many hints fit on one row. */
export interface FittedHints {
  readonly shown: readonly KeyHint[]
  readonly hidden: number
  readonly text: string
}

/**
 * Greedy fit: keep the most important hints, reserve room for the
 * `… ? more` marker when anything is omitted, and never return a line wider
 * than `columns`. An empty list yields an empty string.
 */
export function fitKeyHintList(hints: readonly KeyHint[], columns: number, separator = ' · '): FittedHints {
  if (hints.length === 0) return { shown: [], hidden: 0, text: '' }
  const width = Math.max(1, columns - 1)
  const text = (hint: KeyHint): string => hint.keys === '' ? hintLabel(hint.label) : `${hint.keys} ${hintLabel(hint.label)}`
  const full = [...hints]
  const shown: KeyHint[] = []
  for (const hint of full) {
    const candidate = [...shown, hint].map(text).join(separator)
    if (shown.length > 0 && stringWidth(candidate) > width) break
    shown.push(hint)
  }
  if (shown.length === full.length) {
    return { shown, hidden: 0, text: truncateWidth(shown.map(text).join(separator), width) }
  }
  const marker = `${separator}${MORE_HINTS}`
  // Drop trailing hints until the marker fits beside the kept ones. Always
  // keep at least one hint (or the marker alone) so `?` cannot disappear.
  while (shown.length > 0) {
    const body = shown.map(text).join(separator)
    if (stringWidth(body) + stringWidth(marker) <= width) {
      return { shown, hidden: full.length - shown.length, text: `${body}${marker}` }
    }
    shown.pop()
  }
  const bare = MORE_HINTS
  return { shown: [], hidden: full.length, text: truncateWidth(bare, width) }
}

/** Join hints, dropping the least important until the line fits. */
export function fitKeyHints(hints: readonly KeyHint[], columns: number, separator = ' · '): string {
  return fitKeyHintList(hints, columns, separator).text
}

/** One-row footer: the fitted hints, dim. */
export function KeyHintBar({ hints, columns, separator }: {
  readonly hints: readonly KeyHint[]
  readonly columns: number
  readonly separator?: string
}): React.ReactNode {
  return <Text dimColor wrap="truncate-end">{fitKeyHints(hints, columns, separator)}</Text>
}

/** The `?` overlay: every key a surface binds, with its exact effect. */
export function KeyHelpOverlay({
  title,
  hints,
  page,
  size,
}: {
  readonly title: string
  readonly hints: readonly KeyHint[]
  readonly page?: string
  /** Override the measured size (a side panel is narrower than the screen). */
  readonly size?: { readonly columns: number; readonly rows: number }
}): React.ReactNode {
  const measured = useTerminalSize()
  const columns = size?.columns ?? measured.columns
  const rows = size?.rows ?? measured.rows
  // The overlay shares the body with the surface chrome; keep six rows for the
  // title, the "more" line, the divider and the close hint.
  const maxRows = Math.max(4, rows - 10)
  const heading = page === undefined || page.toLowerCase() === title.toLowerCase() ? title : `${title} · ${page}`
  return (
    <Box flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden">
      <Text bold>{truncateWidth(t('keys-overlay-title', { title: heading }), Math.max(1, columns - 1))}</Text>
      {hints.slice(0, maxRows).map(hint => (
        <Box key={`${hint.keys}:${hint.label}`} height={1} flexShrink={0} overflow="hidden">
          <Text bold>{truncateWidth(hint.keys, Math.min(18, Math.max(4, columns - 4))).padEnd(Math.min(18, Math.max(4, columns - 4)))}</Text>
          <Text>{truncateWidth(hintLabel(hint.label), Math.max(1, columns - 20))}</Text>
        </Box>
      ))}
      {hints.length > maxRows ? <Text dimColor>{t('keys-overlay-more', { n: hints.length - maxRows })}</Text> : null}
      <Box flexGrow={1} />
      <Divider bleed />
      <Text dimColor>{t('keys-overlay-close')}</Text>
    </Box>
  )
}

/** The standard global hints every settings page shares. */
export const GLOBAL_KEY_HINTS: readonly KeyHint[] = [
  { keys: '↑/↓', label: 'move' },
  { keys: 'Enter', label: 'act' },
  { keys: 'Tab', label: 'next page' },
  { keys: '?', label: 'keys' },
  { keys: 'Esc', label: 'back' },
]
