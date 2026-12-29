/**
 * Removal cleanup order: close the vault first so no later write can land,
 * then run every cleanup step in isolation so one failure never skips the
 * remaining kills.
 * @module @deepseek-ai/dsh-usb/removal
 */

/**
 * Close the vault, then run each cleanup step even when an earlier one throws.
 * @param closeVault - closes the vault and zeroes the key.
 * @param steps - independent cleanup actions (stop link, kill processes, ...).
 */
export function runRemoval(closeVault: () => void, steps: readonly (() => void)[]): void {
  try { closeVault() } catch { /* the vault may already be closed */ }
  for (const step of steps) {
    try { step() } catch { /* one failed step must not skip the rest */ }
  }
}
