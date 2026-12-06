/**
 * Full-screen QR preview shared by every Connections QR (address, pairing code,
 * phone/browser sign-in). The code stays square, centred, on a white quiet zone
 * even in dark themes; backdrop, ×, and Escape close it and focus is trapped.
 */
import { useId } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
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
 * Modal preview that scales the code to the viewport. It rides the shared
 * body-portaled Modal layer, so it always stacks ABOVE an already-open sheet
 * (pair dialog, scan-to-connect) instead of rendering behind its mask; Escape
 * is consumed here so it closes only the preview, never the sheet beneath.
 * @param props - value, labels, and the close gesture.
 * @returns the overlay, or null when closed.
 */
export function QrPreview({ open, value, title, detail, closeLabel, onClose }: QrPreviewProps): React.ReactNode {
  const headingId = useId()
  return <Modal
    open={open && value !== ''}
    onClose={onClose}
    title={title}
    headless
    className={css.dialog ?? ''}
    shortcutModal="qr-preview"
    onKeyDownCapture={(event) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }}
  >
    <button type="button" className={css.close} aria-label={closeLabel} title={closeLabel} onClick={onClose} data-modal-autofocus="">×</button>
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
  </Modal>
}
