/** MRL truncation, renormalization and int8 quantization math. */

import { describe, expect, it } from 'vitest'
import { dequantize, INT8_MAX, quantizeNormalized, quantizedCosine, truncateAndNormalize } from '../src/quantize.ts'

describe('truncateAndNormalize', () => {
  it('keeps the first dims components and renormalizes', () => {
    const out = truncateAndNormalize([3, 4, 12], 2)
    expect(out[0]).toBeCloseTo(0.6)
    expect(out[1]).toBeCloseTo(0.8)
    expect(Math.hypot(...out)).toBeCloseTo(1)
  })

  it('rejects an out-of-range dimension', () => {
    expect(() => truncateAndNormalize([1, 2], 0)).toThrow(RangeError)
    expect(() => truncateAndNormalize([1, 2], 3)).toThrow(RangeError)
  })

  it('leaves a zero vector at zero', () => {
    expect([...truncateAndNormalize([0, 0], 2)]).toEqual([0, 0])
  })
})

describe('quantizeNormalized', () => {
  it('maps a normalized vector onto the int8 range', () => {
    const vector = quantizeNormalized([3, 4], 2)
    expect(vector.scale).toBeCloseTo(1 / INT8_MAX)
    expect([...vector.values]).toEqual([Math.round(0.6 * INT8_MAX), Math.round(0.8 * INT8_MAX)])
  })

  it('round-trips close to the original and preserves cosine ordering', () => {
    const a = quantizeNormalized([1, 0, 0, 0], 4)
    const b = quantizeNormalized([0.9, 0.1, 0, 0], 4)
    const c = quantizeNormalized([0.1, 0.9, 0, 0], 4)
    expect(quantizedCosine(a, b)).toBeGreaterThan(quantizedCosine(a, c))
    expect(dequantize(a)[0]).toBeCloseTo(1, 2)
  })

  it('clamps and compares only matching dimensions', () => {
    const vector = quantizeNormalized([1, 1], 2)
    expect(Math.max(...vector.values)).toBeLessThanOrEqual(INT8_MAX)
    expect(quantizedCosine(vector, quantizeNormalized([1], 1))).toBe(0)
  })
})
