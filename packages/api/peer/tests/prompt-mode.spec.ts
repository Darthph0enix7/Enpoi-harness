import { describe, expect, it } from 'vitest'
import { promptPayloadHash } from '../src/receipts.ts'

const content = [{ type: 'text' as const, text: 'hello' }]

describe('peer prompt mode hashing', () => {
  it('keeps legacy/absent queue identical and makes steer additive', () => {
    expect(promptPayloadHash('session', content)).toBe(promptPayloadHash('session', content, 'queue'))
    expect(promptPayloadHash('session', content, 'steer')).not.toBe(promptPayloadHash('session', content, 'queue'))
    expect(promptPayloadHash('session', content, 'steer')).toBe(promptPayloadHash('session', content, 'steer'))
  })
})
