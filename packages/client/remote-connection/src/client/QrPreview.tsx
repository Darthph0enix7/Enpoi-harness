/**
 * Full-screen QR preview shared by every Connections QR (address, pairing code,
 * phone/browser sign-in). The code stays square, centred, on a white quiet zone
 * even in dark themes; backdrop, ×, and Escape close it and focus is trapped.
 */
import { useEffect, useId, useRef } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import css from './QrPreview.module.css'

/** Props for one full-screen code preview. */
export interface QrPreviewProps {
  open: boolean
  /** The encoded value (URL or pairing code). */
  value: string
  /** Accessible name and visible heading. */
  title: string
  /** Human label for the address or device under the code. */
  detail?: string
  /** Close button label and aria label. */
  closeLabel: string
  onClose: () => void
}

/**
 * Modal preview that scales the code to the viewport.
 * @param props - value, labels, and the close gesture.
 * @returns the overlay, or null when closed.
 */
export function QrPreview({ open, value, title, detail, closeLabel, onClose }: QrPreviewProps): React.ReactNode {
  const headingId = useId()
  const dialog = useRef<HTMLDivElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return undefined
    const previous = typeof document === 'undefined' ? null : document.activeElement
    closeButton.current?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key !== 'Tab' || dialog.current === null) return
      // Focus trap: keep Tab inside the dialog.
      const focusable = dialog.current.querySelectorAll<HTMLElement>('button, [href], input, [tabindex]:not([tabindex="-1"])')
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (first === undefined || last === undefined) return
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (previous instanceof HTMLElement) previous.focus()
    }
  }, [open, onClose])

  if (!open || value === '') return null

  return <div className={css.backdrop} onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <div className={css.dialog} role="dialog" aria-modal="true" aria-labelledby={headingId} ref={dialog}>
      <button ref={closeButton} type="button" className={css.close} aria-label={closeLabel} title={closeLabel} onClick={onClose}>×</button>
      <h2 id={headingId} className={css.title}>{title}</h2>
      <div className={css.stage}>
        <div className={css.frame}>
          <QRCodeSVG
            value={value}
            size={1024}
            marginSize={4}
            level="M"
            role="img"
            aria-label={title}
            title={title}
            bgColor="#ffffff"
            fgColor="#000000"
            className={css.qr}
          />
        </div>
      </div>
      <p className={css.detail}>{detail ?? value}</p>
    </div>
  </div>
}
