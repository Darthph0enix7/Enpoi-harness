import { describe, expect, it } from 'vitest'
import {
  decodeBase64Url,
  decodeLinkEncrypted,
  decodeLinkHandshake,
  encodeBase64Url,
  encodeLinkEncrypted,
  encodeLinkHandshake,
  encodeLinkMessage,
  encodeRelayFrame,
  MAX_FRAME_BYTES,
  parseClientFrame,
  parseJsonObject,
  parseLinkMessage,
  parseServerFrame,
  RelayProtocolError,
} from '../src/protocol.ts'
import { sanitizeHeaders, validateRelayPath } from '../src/carrier.ts'

const key32 = encodeBase64Url(new Uint8Array(32).fill(7))
const sig64 = encodeBase64Url(new Uint8Array(64).fill(9))

describe('relay protocol codecs', () => {
  it('round-trips valid client and server frames', () => {
    const signin = {
      type: 'signin' as const,
      deviceId: 'device-0001',
      name: 'stick',
      ed25519Public: key32,
      signature: sig64,
    }
    expect(parseClientFrame(encodeRelayFrame(signin))).toEqual(signin)
    const send = { type: 'send' as const, to: 'device-0002', payload: encodeBase64Url(new Uint8Array([1, 2, 3])) }
    expect(parseClientFrame(encodeRelayFrame(send))).toEqual(send)
    const welcome = { type: 'welcome' as const, deviceId: 'device-0001', role: 'owner' as const }
    expect(parseServerFrame(encodeRelayFrame(welcome))).toEqual(welcome)
    const recv = { type: 'recv' as const, from: 'device-0002', payload: send.payload }
    expect(parseServerFrame(encodeRelayFrame(recv))).toEqual(recv)
  })

  it('rejects unknown fields, unknown types, and malformed values', () => {
    expect(() => parseClientFrame(JSON.stringify({ type: 'ping', extra: 1 }))).toThrow(RelayProtocolError)
    expect(() => parseClientFrame(JSON.stringify({ type: 'nope' }))).toThrow(RelayProtocolError)
    expect(() => parseClientFrame('not json')).toThrow(RelayProtocolError)
    expect(() => parseClientFrame(JSON.stringify({ type: 'send', to: 'bad', payload: 'AA' }))).toThrow(RelayProtocolError)
    expect(() => parseClientFrame(JSON.stringify({ type: 'send', to: 'device-0002', payload: 'not base64!' }))).toThrow(RelayProtocolError)
    expect(() => parseServerFrame(JSON.stringify({ type: 'welcome', deviceId: 'device-0001', role: 'admin' }))).toThrow(RelayProtocolError)
    expect(() => parseServerFrame(JSON.stringify({ type: 'error', code: 'Bad Code', message: 'x' }))).toThrow(RelayProtocolError)
  })

  it('rejects oversized frames and non-canonical base64url', () => {
    const huge = JSON.stringify({ type: 'ping', pad: 'x'.repeat(MAX_FRAME_BYTES) })
    expect(() => parseClientFrame(huge)).toThrow(RelayProtocolError)
    expect(() => decodeBase64Url('AB', 'x')).toThrow(RelayProtocolError)
    expect(() => decodeBase64Url('AA==', 'x')).toThrow(RelayProtocolError)
  })

  it('round-trips link handshake, encrypted header, and link messages', () => {
    const hello = { t: 'hello' as const, deviceId: 'device-0001', eph: key32 }
    expect(decodeLinkHandshake(encodeLinkHandshake(hello))).toEqual(hello)
    const ciphertext = new Uint8Array(32).fill(3)
    const linkId = new Uint8Array(8).fill(5)
    const encrypted = encodeLinkEncrypted(linkId, 42n, ciphertext)
    const decoded = decodeLinkEncrypted(encrypted)
    expect(decoded.linkId).toEqual(linkId)
    expect(decoded.counter).toBe(42n)
    expect(decoded.ciphertext).toEqual(ciphertext)
    const message = { t: 'open' as const, id: 1, kind: 'http', header: { method: 'POST', path: '/api/peer/x' } }
    expect(parseLinkMessage(encodeLinkMessage(message))).toEqual(message)
    expect(() => parseLinkMessage(encodeLinkMessage({ t: 'data', id: 1, data: encodeBase64Url(new Uint8Array(1)) }))).not.toThrow()
  })

  it('round-trips owner request frames with request ids', () => {
    const ticket = { type: 'ticket.create' as const, requestId: 'req-1', deviceId: 'device-0001', name: 'stick', ed25519Public: key32 }
    expect(parseClientFrame(encodeRelayFrame(ticket))).toEqual(ticket)
    const list = { type: 'device.list' as const, requestId: 'req-2' }
    expect(parseClientFrame(encodeRelayFrame(list))).toEqual(list)
    const reply = { type: 'ticket' as const, requestId: 'req-1', ticket: 'abc', expiresAt: 123 }
    expect(parseServerFrame(encodeRelayFrame(reply))).toEqual(reply)
    const error = { type: 'error' as const, code: 'forbidden', message: 'no', requestId: 'req-1' }
    expect(parseServerFrame(encodeRelayFrame(error))).toEqual(error)
    expect(() => parseClientFrame(JSON.stringify({ type: 'device.list' }))).toThrow(RelayProtocolError)
    expect(() => parseClientFrame(JSON.stringify({ type: 'device.list', requestId: 'bad id' }))).toThrow(RelayProtocolError)
  })

  it('rejects malformed link messages and headers', () => {
    expect(() => parseLinkMessage(new Uint8Array(Buffer.from(JSON.stringify({ t: 'open', id: 1, kind: 'HTTP', header: {} }))))).toThrow(RelayProtocolError)
    expect(() => parseLinkMessage(new Uint8Array(Buffer.from(JSON.stringify({ t: 'credit', id: 1, n: 0 }))))).toThrow(RelayProtocolError)
    expect(() => parseJsonObject({ a: Number.NaN })).toThrow(RelayProtocolError)
    expect(() => parseJsonObject([])).toThrow(RelayProtocolError)
  })
})

describe('carrier path and header rules', () => {
  it('accepts allow-listed paths and rejects traversal and absolute URLs', () => {
    expect(validateRelayPath('/api/peer/handshake')).toBe('/api/peer/handshake')
    expect(validateRelayPath('/api/remote.mux')).toBe('/api/remote.mux')
    expect(validateRelayPath('/api/connections/pair/verify')).toBe('/api/connections/pair/verify')
    for (const bad of [
      'http://evil.example/api/peer/x',
      '//evil.example/api/peer/x',
      '/api/peer/../admin',
      '/api/peer/%2e%2e/admin',
      '/api/peer/%252e%252e/admin',
      '/api/peer/%2fadmin',
      '/api/peer/..%5cadmin',
      '/api/peer\\..\\admin',
      '/api/other/x',
      '/api/peer',
      '/api/remote.mux/extra',
      '/api/peer/%00x',
    ]) {
      expect(() => validateRelayPath(bad), bad).toThrow()
    }
  })

  it('strips hop-by-hop, cookie, host, and forwarded headers', () => {
    const request = sanitizeHeaders({
      Authorization: 'Bearer token',
      Cookie: 'a=b',
      Host: 'evil',
      Forwarded: 'for=1.2.3.4',
      'X-Forwarded-For': '1.2.3.4',
      'CF-Connecting-IP': '1.2.3.4',
      Connection: 'keep-alive, x-custom',
      'X-Custom': 'drop',
      'Content-Type': 'application/json',
    }, 'request')
    expect(request).toEqual({ authorization: 'Bearer token', 'content-type': 'application/json' })
    const response = sanitizeHeaders({
      'Set-Cookie': 'a=b',
      'Content-Encoding': 'gzip',
      'Content-Length': '10',
      'Content-Type': 'application/json',
      'X-Ok': 'yes',
    }, 'response')
    expect(response).toEqual({ 'content-type': 'application/json', 'x-ok': 'yes' })
  })
})
