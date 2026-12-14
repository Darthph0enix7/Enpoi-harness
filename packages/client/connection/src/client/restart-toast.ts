/**
 * Framework-free connection toast for a seamless Host restart.
 *
 * The page keeps its React state and reconnects on its own; this DOM-only
 * notice tells the user what is happening ("Restarting…" → "Reconnected") and,
 * only when the Host build fingerprint changed, offers a gentle reload action
 * instead of forcing one. It never touches the application tree.
 */

/** One toast handle; `setText` updates the same element, `dismiss` removes it. */
export interface ConnectionToast {
  /** Replace the visible text and (re)arm the auto-dismiss timer when given. */
  setText(text: string, options?: { readonly dismissAfterMs?: number; readonly reload?: boolean }): void
  /** Remove the toast immediately. */
  dismiss(): void
}

const TOAST_ID = 'dsh-connection-restart-toast'

/** Remove any existing toast element (idempotent). */
function removeExisting(): void {
  if (typeof document === 'undefined') return
  document.getElementById(TOAST_ID)?.remove()
}

/**
 * Show or update the connection toast. With no DOM (worker/tests without a
 * document) this is a no-op object.
 * @returns a handle to update or dismiss the toast.
 */
export function showConnectionToast(text: string, options: { dismissAfterMs?: number; reload?: boolean } = {}): ConnectionToast {
  if (
    typeof document === 'undefined'
    || document.body == null
    || typeof document.createElement !== 'function'
    || typeof document.getElementById !== 'function'
  ) {
    return { setText: () => {}, dismiss: () => {} }
  }
  let element = document.getElementById(TOAST_ID)
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = (dismissAfterMs?: number): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    if (dismissAfterMs !== undefined) {
      timer = setTimeout(() => {
        if (element?.isConnected === true) element.remove()
      }, dismissAfterMs)
    }
  }
  const render = (nextText: string, nextOptions: { dismissAfterMs?: number; reload?: boolean }): void => {
    if (element === null || !element.isConnected) {
      removeExisting()
      element = document.createElement('div')
      element.id = TOAST_ID
      element.setAttribute('role', 'status')
      element.setAttribute('aria-live', 'polite')
      Object.assign(element.style, {
        position: 'fixed', left: '50%', bottom: '24px', transform: 'translateX(-50%)',
        zIndex: '2147483647', display: 'flex', alignItems: 'center', gap: '10px',
        padding: '8px 14px', borderRadius: '999px', fontSize: '13px', lineHeight: '1.4',
        background: 'rgba(24, 24, 27, 0.92)', color: '#fafafa',
        boxShadow: '0 4px 18px rgba(0, 0, 0, 0.28)', pointerEvents: 'auto',
      } satisfies Partial<CSSStyleDeclaration>)
      document.body.append(element)
    }
    element.replaceChildren()
    const span = document.createElement('span')
    span.textContent = nextText
    element.append(span)
    if (nextOptions.reload === true) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = 'Reload'
      Object.assign(button.style, {
        marginLeft: '2px', padding: '2px 10px', borderRadius: '999px', cursor: 'pointer',
        border: '1px solid rgba(255,255,255,0.35)', background: 'transparent', color: '#fafafa',
        fontSize: '12px',
      } satisfies Partial<CSSStyleDeclaration>)
      button.addEventListener('click', () => { location.reload() })
      element.append(button)
    }
    arm(nextOptions.dismissAfterMs)
  }
  render(text, options)
  return {
    setText(nextText, nextOptions = {}) { render(nextText, nextOptions) },
    dismiss() {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      if (element?.isConnected === true) element.remove()
      element = null
    },
  }
}
