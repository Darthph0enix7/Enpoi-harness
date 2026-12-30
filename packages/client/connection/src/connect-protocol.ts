/** API connection inputs shared by the Host and its clients. */

/** Whether a Peer participates in forwarded human interactions. */
export type ConnectionInteractions = 'answer' | 'none'

/** Launch-token exchange route for API clients. */
export const CONNECT_PATH = '/connect'

/**
 * Host route that clears this origin's browser data: it answers with
 * `Clear-Site-Data` and expires the login cookie. The portable stick edition
 * registers it; the client cleanup helper calls it best-effort.
 */
export const CLEAR_SITE_DATA_PATH = '/__dsh/clear-site-data'
