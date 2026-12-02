import React from 'react'
import Box from '../../ink/components/Box.js'
import Text from '../design-system/ThemedText.js'
import { stringWidth } from '../../ink/stringWidth.js'

type Props = {
  /** Wall-clock ms of the assistant message event. */
  timestamp?: number
  /** Model id that produced this message; empty when the durable record
   *  carries none (never substitute the session's current model). */
  model?: string
  /** Provider that served the request (durable header). */
  provider?: string
  /** Model-group id carried by the producing selection, when any. */
  chain?: string
  /** Group label resolved from the live catalog (falls back to the id). */
  chainLabel?: string
  /**
   * Show the wall-clock timestamp and the full provenance line. Ctrl+O (or a
   * per-row expand) sets this. Without it only the durable model-group badge
   * (`Free → provider/model`) stays visible — the one metadata the transcript
   * needs to explain which route answered; timestamps and bare model ids are
   * detail, not default chrome.
   */
  showTimestamp?: boolean
}

/**
 * Transcript-mode metadata row, right-aligned above the assistant text.
 *
 * One rule for every block: the used-model badge is always visible when the
 * turn ran through a model group; timestamps and the remaining provenance are
 * detail revealed by Ctrl+O (the same expansion that opens thinking/tool
 * bodies). A single-model turn therefore shows nothing until expanded.
 */
export function MessageMetadata({
  timestamp,
  model,
  provider,
  chain,
  chainLabel,
  showTimestamp = false,
}: Props): React.ReactNode {
  const hasChain = chain !== undefined && chain !== ''
  if (!hasChain && !showTimestamp) return null

  const formatted = timestamp === undefined
    ? undefined
    : new Date(timestamp).toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    })
  const served = model === undefined || model === ''
    ? undefined
    : provider === undefined || provider === '' ? model : `${provider}/${model}`
  // Web parity: `Free → kilo/baidu/...` when the turn ran through a group;
  // a single-model turn keeps the plain `provider/model` form.
  const badge = hasChain
    ? `${chainLabel === undefined || chainLabel === '' ? chain : chainLabel}${served === undefined ? '' : ` → ${served}`}`
    : served
  const desc = showTimestamp ? (badge === undefined ? formatted : formatted === undefined ? badge : `${formatted} · ${badge}`) : badge
  if (desc === undefined) return null
  return (
    <Box minWidth={stringWidth(desc)}>
      <Text dimColor>{desc}</Text>
    </Box>
  )
}
