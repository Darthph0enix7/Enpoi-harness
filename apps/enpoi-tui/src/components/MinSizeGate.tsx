import React from 'react'
import { Box, Text, useInput, useTerminalSize } from '../ui.js'
import { t } from '../i18n.js'

/** Smallest terminal the layout is designed for (composer stays usable). */
export const MIN_TERMINAL_COLUMNS = 40
export const MIN_TERMINAL_ROWS = 12

/**
 * Cover the app with a centered notice below the supported minimum.
 *
 * The subtree MUST stay mounted. Replacing it with the notice (the old
 * behavior) unmounted the whole Chat tree, so growing the terminal back
 * remounted it with fresh state — the launchpad again instead of the session,
 * and a replay that re-animated history. Here the app keeps its state and the
 * notice paints as an absolute overlay (smaller terminal = hidden, not reset).
 *
 * Sits OUTSIDE `PageMargin`/`<AlternateScreen>` so it reads the real terminal
 * size (not the content box). The overlay is `opaque`: every cell inside the
 * notice rectangle is blanked, so the app underneath cannot bleed through.
 */
/**
 * Swallow every key while the notice covers the app. The subtree stays mounted
 * (state must survive the resize) but it must not react to keys the user cannot
 * see it receive. Quit stays possible: Ctrl+C and Ctrl+D pass through.
 *
 * Rendered before `{children}` so its input listener is registered first; the
 * event's stopImmediatePropagation then keeps the hidden Chat/composer from
 * seeing the key at all.
 */
function GateInputBlocker({ active }: { active: boolean }): null {
  useInput((input, key, event) => {
    if (!active) return
    if (key.ctrl === true && (input === 'c' || input === 'd')) return
    event?.stopImmediatePropagation()
  })
  return null
}

export function MinSizeGate({ children }: { children: React.ReactNode }): React.ReactNode {
  const { columns, rows } = useTerminalSize()
  const ok = columns >= MIN_TERMINAL_COLUMNS && rows >= MIN_TERMINAL_ROWS
  return (
    <Box flexDirection="column" width="100%" {...(ok ? {} : { height: rows })} flexShrink={0}>
      <GateInputBlocker active={!ok} />
      {children}
      {ok ? null : (
        <Box
          position="absolute"
          top={0}
          left={0}
          width="100%"
          height="100%"
          flexDirection="column"
          alignItems="center"
          justifyContent="center"
          opaque
        >
          <Text color="warning" bold>{t('terminal-too-small')}</Text>
          <Text dimColor>
            {t('terminal-too-small-detail', {
              columns: MIN_TERMINAL_COLUMNS,
              rows: MIN_TERMINAL_ROWS,
              current: `${columns}\u00d7${rows}`,
            })}
          </Text>
        </Box>
      )}
    </Box>
  )
}
