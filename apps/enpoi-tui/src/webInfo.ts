/**
 * Web endpoints for a try-it Host.
 *
 * Launchers forward the Tailscale/MagicDNS launch URLs and the WEB-URL file
 * through the environment so `/web` can print them inside the alt screen,
 * where the pre-launch banner has already scrolled away.
 *
 * @module dsh-tui/webInfo
 */

export interface WebInfo {
  readonly urls: readonly string[]
  readonly file?: string
}

/** Read `DSH_TUI_WEB_URLS` (newline-separated) and `DSH_TUI_WEB_FILE`. */
export function webInfo(env: NodeJS.ProcessEnv = process.env): WebInfo | undefined {
  const urls = (env['DSH_TUI_WEB_URLS'] ?? '')
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => /^https?:\/\//u.test(line))
  const file = env['DSH_TUI_WEB_FILE']?.trim()
  if (urls.length === 0 && (file === undefined || file === '')) return undefined
  return { urls, ...(file === undefined || file === '' ? {} : { file }) }
}
