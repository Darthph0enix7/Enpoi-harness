/**
 * Owner "halt" control for the Watchtower.
 *
 * The `session.cancel` Remote takes one `request` parameter, so the client
 * envelope must carry `payload.args.request` — the W65 gateway no longer
 * accepts a flat argument object. Kept as a small seam so the wire shape is
 * unit-tested without rendering the full cockpit.
 */

/** One fetch-compatible transport. */
export type HaltFetch = (input: string, init: RequestInit) => Promise<Response>

/**
 * Ask the host to cancel one Session's active turn.
 * @param sessionId - the Session to stop.
 * @param doFetch - transport override (tests); defaults to the page fetch.
 * @returns whether the gateway accepted the request.
 */
export async function requestSessionHalt(
  sessionId: string,
  doFetch: HaltFetch = (input, init) => globalThis.fetch(input, init),
): Promise<boolean> {
  try {
    const response = await doFetch('/api/session.cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'session.cancel',
        rpcId: 'wt-halt',
        payload: { args: { request: { sessionId } } },
      }),
    })
    return response.ok
  } catch {
    return false
  }
}
