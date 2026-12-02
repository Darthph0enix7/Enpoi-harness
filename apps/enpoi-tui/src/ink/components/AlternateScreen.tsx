import React, { type PropsWithChildren, useContext, useInsertionEffect, useState, useEffect } from 'react'
import instances from '../instances.js'
import { logMouseDebug } from '../../utils/debug.js'
import { DISABLE_ALT_SCROLL, DISABLE_MOUSE_TRACKING, ENABLE_ALT_SCROLL, ENABLE_MOUSE_TRACKING, ENTER_ALT_SCREEN, EXIT_ALT_SCREEN, HIDE_CURSOR } from '../termio/dec.js'
import { TerminalWriteContext } from '../useTerminalNotification.js'
import { handoffAckArmed, noteScreenAdopted, ownsAltScreenExit } from '../../handoffAck.js'
import Box from './Box.js'
import { TerminalSizeContext } from './TerminalSizeContext.js'
import { readMousePref, subscribeMousePref } from '../../mousePrefs.js'

type Props = PropsWithChildren<{ mouseTracking?: boolean }>

/** The live capture preference; an explicit prop (tests/embedders) wins. */
function useMouseTracking(override: boolean | undefined): boolean {
  const [pref, setPref] = useState(() => readMousePref())
  useEffect(() => subscribeMousePref(() => setPref(readMousePref())), [])
  return override ?? pref
}

/**
 * Own the alternate buffer and its input modes for the lifetime of this subtree.
 *
 * Kernel-switch handoff: when the process booted as a handoff replacement,
 * the terminal is already in the alternate buffer (the old parent entered
 * it and handed the screen over instead of restoring the main buffer).
 * Adoption skips ENTER_ALT_SCREEN (a second enter would push a stray
 * save-cursor and can double-buffer on some terminals) and reports
 * "adopted" on the ACK pipe. Until the replacement ACKs its first flushed
 * frame the 1049 exit stays with the old parent, so a replacement that dies
 * before it is ready leaves exactly one process to close the bracket.
 */
export function AlternateScreen({ children, mouseTracking: mouseOverride }: Props) {
  const mouseTracking = useMouseTracking(mouseOverride)
  const size = useContext(TerminalSizeContext)
  const write = useContext(TerminalWriteContext)
  const adopting = handoffAckArmed()
  // The alternate buffer is entered ONCE for the subtree's lifetime. Mouse
  // capture is a separate mode: `/mouse off` must never leave/re-enter 1049
  // (that flashes the main screen and can deposit a stale partial frame in
  // the terminal's own scrollback). It only flips the tracking sequences —
  // and turns alternate-scroll (1007) on when capture is off, so the wheel
  // still reaches the transcript as Up/Down.
  useInsertionEffect(() => {
    if (!write) return
    // Custom streams are supported only when a single renderer can be identified.
    const renderer = instances.get(process.stdout) ?? (instances.size === 1 ? instances.values().next().value : undefined)
    logMouseDebug('alt-screen enter', { mouseTracking, inkFound: !!renderer, adopting })
    write(HIDE_CURSOR + (adopting ? '' : ENTER_ALT_SCREEN) + '\x1b[2J\x1b[H')
    renderer?.setAltScreenActive(true, mouseTracking)
    if (adopting) noteScreenAdopted()
    return () => {
      renderer?.setAltScreenActive(false)
      renderer?.clearTextSelection()
      // Pre-ready adoption: the old parent still owns the 1049 bracket —
      // this process must not close what it did not open (handoff exit rule).
      if (adopting && !ownsAltScreenExit()) {
        logMouseDebug('alt-screen exit skipped (handoff bracket owned by the old parent)', {})
        return
      }
      write(DISABLE_MOUSE_TRACKING + DISABLE_ALT_SCROLL + EXIT_ALT_SCREEN)
      logMouseDebug('alt-screen exit', {})
    }
  }, [write, adopting])
  useInsertionEffect(() => {
    if (!write) return
    const renderer = instances.get(process.stdout) ?? (instances.size === 1 ? instances.values().next().value : undefined)
    renderer?.setAltScreenActive(true, mouseTracking)
    if (mouseTracking) write(ENABLE_MOUSE_TRACKING + DISABLE_ALT_SCROLL)
    else write(DISABLE_MOUSE_TRACKING + ENABLE_ALT_SCROLL)
    return () => {
      if (mouseTracking) write(DISABLE_MOUSE_TRACKING)
      else write(DISABLE_ALT_SCROLL)
    }
  }, [write, mouseTracking])
  return <Box flexDirection="column" height={size?.rows ?? 24} width="100%" flexShrink={0}>{children}</Box>
}
