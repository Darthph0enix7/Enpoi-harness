/** The Watchtower halt control uses the W65 named-parameter wire shape. */
import { expect, it, vi } from 'vitest'
import { requestSessionHalt } from '../src/client/session-halt.ts'

it('wraps session.cancel in payload.args.request', async () => {
  const response = { ok: true } as Response
  const doFetch = vi.fn(async () => response)
  expect(await requestSessionHalt('session-1', doFetch)).toBe(true)
  expect(doFetch).toHaveBeenCalledTimes(1)
  const [url, init] = doFetch.mock.calls[0] as unknown as [string, RequestInit]
  expect(url).toBe('/api/session.cancel')
  const body = JSON.parse(String(init.body)) as Record<string, unknown>
  expect(body).toMatchObject({
    type: 'client-request',
    method: 'session.cancel',
    payload: { args: { request: { sessionId: 'session-1' } } },
  })
})

it('reports a transport failure instead of throwing', async () => {
  const doFetch = vi.fn(async () => { throw new Error('offline') })
  expect(await requestSessionHalt('session-2', doFetch)).toBe(false)
})
