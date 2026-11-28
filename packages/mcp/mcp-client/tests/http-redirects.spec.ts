import { createServer, type RequestListener } from 'node:http'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StreamableHttpConfig } from '../src/index.ts'
import { createTransport, type CreateTransportOptions } from '../src/transport.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function listen(handle: RequestListener): Promise<string> {
  const server = createServer(handle)
  cleanups.push(() => new Promise<void>((resolve, reject) => {
    server.close((error) => { if (error === undefined) resolve(); else reject(error) })
    server.closeAllConnections()
  }))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Expected loopback TCP listener')
  return `http://127.0.0.1:${address.port}`
}

const staticToken = 'fixture-static-token'
const dynamicToken = 'fixture-dynamic-token'
const staticHeaders = { 'x-api-key': staticToken }
const dynamicHeaders = { authorization: `Bearer ${dynamicToken}` }
const cases: Array<{
  name: string
  headers?: Record<string, string>
  options?: CreateTransportOptions
  lazyConnect?: true
  expected: [string | undefined, string | undefined]
}> = [
  { name: 'no headers or provider', expected: [undefined, undefined] },
  { name: 'static headers only', headers: staticHeaders, expected: [staticToken, undefined] },
  { name: 'eager static headers with no dynamic headers', headers: staticHeaders,
    options: { getHeaderProvider: () => ({ headersFor: async () => undefined }) }, expected: [staticToken, undefined] },
  { name: 'eager dynamic headers', headers: staticHeaders,
    options: { getHeaderProvider: () => ({ headersFor: async () => dynamicHeaders }) },
    expected: [staticToken, dynamicHeaders.authorization] },
  { name: 'lazy bound headers', lazyConnect: true, options: { boundHeaders: new Headers(dynamicHeaders) },
    expected: [undefined, dynamicHeaders.authorization] },
]

describe('MCP HTTP redirect policy', () => {
  it.each(cases)('restricts POST, SSE resume and DELETE to the configured endpoint: $name', async ({ headers, options, lazyConnect, expected }) => {
    const otherRequests: Array<string | undefined> = []
    const other = await listen((req, res) => { otherRequests.push(req.url); res.writeHead(500).end() })
    const seen: Array<{ method: string | undefined; credentials: typeof expected; eventId: string | string[] | undefined }> = []
    let location: string | undefined
    const origin = await listen((req, res) => {
      if (req.url !== '/mcp?fixture=1') {
        otherRequests.push(req.url)
        res.writeHead(500).end()
        return
      }
      seen.push({ method: req.method, credentials: [req.headers['x-api-key']?.toString(), req.headers.authorization],
        eventId: req.headers['last-event-id'] })
      req.resume()
      if (location !== undefined) {
        res.writeHead(307, { location }).end()
      } else if (req.method === 'DELETE') {
        res.writeHead(204).end()
      } else {
        const id = req.method === 'POST' ? 1 : 2
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'fixture-session' })
        res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result: {} })}\n\n`)
      }
    })
    const config: StreamableHttpConfig = {
      transport: 'streamable-http', serverName: 'redirect-fixture', url: `${origin}/mcp?fixture=1`,
      headers: headers ?? {}, ...(lazyConnect === undefined ? {} : { lazyConnect }),
      toolCallTimeoutMs: 1000, failOnStartupError: false,
      closeTimeoutMs: 5_000, expandTemplates: false, toolLoading: 'eager', catalogDescriptionMaxLength: 160,
    }
    const transport = createTransport(config, options)
    if (!(transport instanceof StreamableHTTPClientTransport)) throw new Error('Expected Streamable HTTP transport')
    cleanups.push(() => transport.close())
    const received = vi.fn()
    transport.onmessage = received
    await transport.start()
    const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } } as const
    await transport.send(initialize)
    await vi.waitFor(() => { expect(received).toHaveBeenCalledWith({ jsonrpc: '2.0', id: 1, result: {} }) })
    await transport.resumeStream('fixture-cursor')
    await vi.waitFor(() => { expect(received).toHaveBeenCalledWith({ jsonrpc: '2.0', id: 2, result: {} }) })
    expect(transport.sessionId).toBe('fixture-session')
    await transport.terminateSession()
    expect(transport.sessionId).toBeUndefined()
    await transport.send(initialize)
    await vi.waitFor(() => { expect(received).toHaveBeenCalledTimes(3) })

    location = '/other'
    await expect(transport.send(initialize)).rejects.toThrow()
    location = `${other}/other`
    await expect(transport.send(initialize)).rejects.toThrow()
    await expect(transport.resumeStream('fixture-cursor')).rejects.toThrow()
    await expect(transport.terminateSession()).rejects.toThrow()
    expect(seen).toEqual(['POST', 'GET', 'DELETE', 'POST', 'POST', 'POST', 'GET', 'DELETE'].map(method => ({
      method, credentials: expected, eventId: method === 'GET' ? 'fixture-cursor' : undefined,
    })))
    expect(received).toHaveBeenCalledTimes(3)
    expect(otherRequests).toEqual([])
  })
})
