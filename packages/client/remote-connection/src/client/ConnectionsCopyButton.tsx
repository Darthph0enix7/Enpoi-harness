/** Small controls shared by the compact Connections page: copy and QR glyphs. */
import { Button, IconCopyOutlineMedium, IconCheckOutlineRegular, useClipboardCopy } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ReactNode } from 'react'

/** Copy a value with a short, local success state. */
export function ConnectionsCopyButton({ text, label, copiedLabel, className }: {
  text: string
  label: string
  copiedLabel: string
  className?: string | undefined
}) {
  const { copied, onCopy } = useClipboardCopy(text)
  return <Button
    variant="outline"
    size="sm"
    className={className}
    aria-label={copied ? copiedLabel : label}
    title={copied ? copiedLabel : label}
    onClick={onCopy}
  >{copied ? <IconCheckOutlineRegular /> : <IconCopyOutlineMedium />}</Button>
}

/** Icon-only copy action for dense list rows. */
export function ConnectionsIconCopyButton({ text, label, copiedLabel }: {
  text: string
  label: string
  copiedLabel: string
}) {
  const { copied, onCopy } = useClipboardCopy(text)
  return <Button
    variant="ghost"
    size="sm"
    aria-label={copied ? copiedLabel : label}
    title={copied ? copiedLabel : label}
    onClick={onCopy}
  >{copied ? <IconCheckOutlineRegular /> : <IconCopyOutlineMedium />}</Button>
}

/** A tiny QR-shaped mark; the real code lives in the on-demand sheet. */
export function QrGlyph({ size = 15 }: { size?: number }): ReactNode {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
    <rect x="1" y="1" width="5" height="5" rx="1" stroke="currentColor" strokeWidth="1.4" />
    <rect x="10" y="1" width="5" height="5" rx="1" stroke="currentColor" strokeWidth="1.4" />
    <rect x="1" y="10" width="5" height="5" rx="1" stroke="currentColor" strokeWidth="1.4" />
    <rect x="10.5" y="10.5" width="2" height="2" fill="currentColor" />
    <rect x="13.5" y="13.5" width="1.5" height="1.5" fill="currentColor" />
  </svg>
}
