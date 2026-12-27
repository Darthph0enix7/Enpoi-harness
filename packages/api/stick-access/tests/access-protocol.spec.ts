import { describe, expect, it } from 'vitest'
import { generateDeviceKeys } from '@deepseek-ai/dsh-api-peer'
import {
  AccessProtocolError,
  readAccessMessages,
  MAX_ACCESS_HEADER_BYTES,
  encodeAccessHeader,
  encodeAccessMessage,
  parseAccessHeader,
  parseAccessMessage,
  sanitizeText,
} from '../src/access-protocol.ts'
import { newGrantId, signGrant } from '../src/grant.ts'

const header = {
  pcName: '  My PC\u0000  ',
  system: 'Linux 6.8',
  user: 'adam',
  machineId: 'machine-hash',
  softwareVersion: '1.2.3',
}

describe('access header', () => {
  it('sanitizes control characters and bounds lengths', () => {
    const parsed = parseAccessHeader(header)
    expect(parsed.pcName).toBe('My PC')
    expect(sanitizeText('a\u0001b\u007fc', 10)).toBe('abc')
    expect(parseAccessHeader({ ...header, pcName: 'x'.repeat(500) }).pcName).toHaveLength(128)
    expect(parseAccessHeader({ ...header, machineId: null }).machineId).toBeNull()
  })

  it('refuses unknown fields, missing fields, empty required text, and oversized headers', () => {
    expect(() => parseAccessHeader({ ...header, extra: 1 })).toThrow(/unknown field/u)
    const { pcName: _pcName, ...missing } = header
    expect(() => parseAccessHeader(missing)).toThrow(/missing field/u)
    expect(() => parseAccessHeader({ ...header, pcName: '   ' })).toThrow(/must not be empty/u)
    expect(() => parseAccessHeader({ ...header, pcName: 'x'.repeat(MAX_ACCESS_HEADER_BYTES) })).toThrow(/exceeds/u)
    expect(() => parseAccessHeader({ ...header, machineId: 5 })).toThrow(/string/u)
  })

  it('strips bidi and zero-width characters and never cuts a surrogate pair', () => {
    const parsed = parseAccessHeader({ ...header, pcName: 'Adam\u202e\u200bPC' })
    expect(parsed.pcName).toBe('AdamPC')
    expect(parseAccessHeader({ ...header, pcName: '😀'.repeat(200) }).pcName).toBe('😀'.repeat(128))
  })

  it('encodes a sanitized header object', () => {
    expect(encodeAccessHeader(header)).toEqual({
      pcName: 'My PC',
      system: 'Linux 6.8',
      user: 'adam',
      machineId: 'machine-hash',
      softwareVersion: '1.2.3',
    })
  })
})

describe('access messages', () => {
  it('round-trips waiting, refused, revoked, and approved', () => {
    const owner = generateDeviceKeys()
    const grant = signGrant({
      version: 1,
      grantId: newGrantId(),
      stickId: '00000000-0000-4000-8000-0000000000aa',
      machineId: 'machine-hash',
      ownerDeviceId: '00000000-0000-4000-8000-0000000000bb',
      scope: 'access',
      devices: ['00000000-0000-4000-8000-0000000000bb'],
      models: [],
      issuedAt: 1,
      expiresAt: null,
    }, owner)
    for (const message of [
      { type: 'waiting' as const },
      { type: 'refused' as const },
      { type: 'revoked' as const, reason: 'expired' },
      { type: 'approved' as const, grant },
    ]) {
      const bytes = encodeAccessMessage(message)
      expect(bytes[bytes.byteLength - 1]).toBe(0x0a)
      expect(parseAccessMessage(JSON.parse(Buffer.from(bytes).toString('utf8')))).toEqual(message)
    }
  })

  it('refuses unknown fields, unknown types, and oversized messages', () => {
    expect(() => parseAccessMessage({ type: 'waiting', extra: 1 })).toThrow(/unknown field/u)
    expect(() => parseAccessMessage({ type: 'approved' })).toThrow(/missing field/u)
    expect(() => parseAccessMessage({ type: 'other' })).toThrow(/unknown access message/u)
    expect(() => parseAccessMessage({ type: 'revoked', reason: 'x'.repeat(100) })).toThrow(AccessProtocolError)
  })
})


describe('access message framing', () => {
  it('decodes a multi-byte character split across chunks', async () => {
    const owner = generateDeviceKeys()
    const grant = signGrant({
      version: 1,
      grantId: newGrantId(),
      stickId: '00000000-0000-4000-8000-0000000000aa',
      machineId: 'machine-hash',
      ownerDeviceId: '00000000-0000-4000-8000-0000000000bb',
      scope: 'access',
      devices: ['00000000-0000-4000-8000-0000000000bb'],
      models: [],
      issuedAt: 1,
      expiresAt: null,
    }, owner)
    const bytes = encodeAccessMessage({ type: 'approved', grant })
    const split = bytes.indexOf(0x0a)
    const chunks = [bytes.subarray(0, split - 1), bytes.subarray(split - 1)]
    const stream = {
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk
      },
    } as never
    const messages = []
    for await (const message of readAccessMessages(stream)) messages.push(message)
    expect(messages).toEqual([{ type: 'approved', grant }])
  })
})
