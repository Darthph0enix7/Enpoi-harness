import { describe, expect, it } from 'vitest'
import { fingerprint, generateDeviceKeys } from '@deepseek-ai/dsh-api-peer'
import {
  CardError,
  MAX_CARD_BYTES,
  cardFingerprint,
  decodeInvite,
  decodeOwnerCard,
  decodeStickCard,
  encodeInvite,
  encodeOwnerCard,
  encodeStickCard,
  type DeviceCard,
} from '../src/card.ts'

function card(overrides: Partial<DeviceCard> = {}): DeviceCard {
  const keys = generateDeviceKeys()
  return {
    version: 1,
    deviceId: '00000000-0000-4000-8000-0000000000aa',
    name: 'Stick',
    x25519: keys.x25519Public,
    ed25519: keys.ed25519Public,
    ...overrides,
  }
}

describe('stick and owner cards', () => {
  it('round-trips a stick card and uses the existing fingerprint helper', () => {
    const input = card()
    const text = encodeStickCard(input)
    expect(text.startsWith('enpoi-stick:v1:')).toBe(true)
    const decoded = decodeStickCard(text)
    expect(decoded).toEqual(input)
    expect(cardFingerprint(decoded)).toBe(fingerprint({ x25519: input.x25519, ed25519: input.ed25519 }))
  })

  it('round-trips an owner card with its own prefix', () => {
    const input = card({ name: 'Owner' })
    const text = encodeOwnerCard(input)
    expect(text.startsWith('enpoi-stick-owner:v1:')).toBe(true)
    expect(decodeOwnerCard(text)).toEqual(input)
    expect(() => decodeStickCard(text)).toThrow(CardError)
  })

  it('refuses unknown fields, wrong key lengths, control characters, and oversized cards', () => {
    const base = card()
    const raw = (payload: object): string => `enpoi-stick:v1:${Buffer.from(JSON.stringify(payload)).toString('base64url')}`
    expect(() => decodeStickCard(raw({ ...base, extra: true }))).toThrow(/unknown field/u)
    expect(() => decodeStickCard(raw({ ...base, x25519: 'short' }))).toThrow(/32-byte/u)
    expect(() => decodeStickCard(raw({ ...base, ed25519: 'A'.repeat(42) }))).toThrow(/32-byte/u)
    expect(decodeStickCard(raw({ ...base, name: 'bad\u0000name' })).name).toBe('badname')
    expect(decodeStickCard(raw({ ...base, name: 'Adam\u202e\u200bPC' })).name).toBe('AdamPC')
    expect(decodeStickCard(raw({ ...base, name: 'x'.repeat(70) })).name).toHaveLength(64)
    expect(decodeStickCard(raw({ ...base, name: '😀'.repeat(70) })).name).toBe('😀'.repeat(64))
    expect(() => decodeStickCard(raw({ ...base, version: 2 }))).toThrow(/version/u)
    expect(() => decodeStickCard(`enpoi-stick:v1:${'A'.repeat(MAX_CARD_BYTES)}`)).toThrow(/exceeds/u)
    expect(() => decodeStickCard('enpoi-stick:v1:not base64!')).toThrow(/base64url/u)
    expect(() => decodeStickCard('enpoi-stick:v1:e30')).toThrow(/missing field/u)
  })

  it('round-trips an invite and refuses malformed invites', () => {
    const owner = card({ name: 'Owner' })
    const invite = {
      version: 1 as const,
      relayUrl: 'ws://127.0.0.1:8787',
      ticket: 'A'.repeat(43),
      expiresAt: 1_700_000_000_000,
      owner,
    }
    const text = encodeInvite(invite)
    expect(text.startsWith('enpoi-stick-invite:v1:')).toBe(true)
    expect(decodeInvite(text)).toEqual(invite)
    const raw = (payload: object): string => `enpoi-stick-invite:v1:${Buffer.from(JSON.stringify(payload)).toString('base64url')}`
    expect(() => decodeInvite(raw({ ...invite, relayUrl: 'https://example.test' }))).toThrow(/ws or wss/u)
    expect(() => decodeInvite(raw({ ...invite, relayUrl: 'ws://relay.example.test' }))).toThrow(/loopback/u)
    expect(decodeInvite(raw({ ...invite, relayUrl: 'ws://127.0.0.1:8787' })).relayUrl).toBe('ws://127.0.0.1:8787')
    expect(decodeInvite(raw({ ...invite, relayUrl: 'ws://localhost:8787' })).relayUrl).toBe('ws://localhost:8787')
    expect(decodeInvite(raw({ ...invite, relayUrl: 'wss://relay.example.test' })).relayUrl).toBe('wss://relay.example.test')
    expect(() => decodeInvite(raw({ ...invite, ticket: '' }))).toThrow(/ticket/u)
    expect(() => decodeInvite(raw({ ...invite, extra: 1 }))).toThrow(/unknown field/u)
    expect(() => decodeInvite(raw({ ...invite, owner: { ...owner, extra: 1 } }))).toThrow(/unknown field/u)
  })
})
