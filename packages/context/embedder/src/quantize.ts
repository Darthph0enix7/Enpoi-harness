/**
 * Vector post-processing: MRL truncation, L2 renormalization and symmetric
 * int8 quantization. The index stores int8 values plus the scale; dot products
 * of two normalized int8 vectors approximate cosine similarity.
 *
 * @module @deepseek-ai/dsh-embedder/quantize
 */

/** One quantized vector. `values[i] / scale` recovers the normalized float. */
export interface Int8Vector {
  values: Int8Array
  scale: number
}

/** Highest positive int8 value used by the symmetric quantizer. */
export const INT8_MAX = 127

/** Copy the first `dims` components and L2-normalize in place. */
export function truncateAndNormalize(vector: ArrayLike<number>, dims: number): Float32Array {
  if (!Number.isInteger(dims) || dims < 1 || dims > vector.length) {
    throw new RangeError(`dims ${dims} is outside 1..${vector.length}`)
  }
  const out = new Float32Array(dims)
  let norm = 0
  for (let index = 0; index < dims; index += 1) {
    const value = vector[index] ?? 0
    out[index] = value
    norm += value * value
  }
  norm = Math.sqrt(norm)
  if (norm > 0) for (let index = 0; index < dims; index += 1) out[index] = (out[index] as number) / norm
  return out
}

/** Symmetric int8 quantization of an already normalized vector. */
export function quantizeNormalized(vector: ArrayLike<number>, dims = vector.length): Int8Vector {
  const normalized = truncateAndNormalize(vector, dims)
  const values = new Int8Array(dims)
  for (let index = 0; index < dims; index += 1) {
    const scaled = Math.round((normalized[index] as number) * INT8_MAX)
    values[index] = scaled > INT8_MAX ? INT8_MAX : scaled < -INT8_MAX ? -INT8_MAX : scaled
  }
  return { values, scale: 1 / INT8_MAX }
}

/** Recover float components from a quantized vector. */
export function dequantize(vector: Int8Vector): Float32Array {
  const out = new Float32Array(vector.values.length)
  for (let index = 0; index < vector.values.length; index += 1) out[index] = (vector.values[index] as number) * vector.scale
  return out
}

/** Cosine similarity of two quantized vectors (0 when dimensions differ). */
export function quantizedCosine(left: Int8Vector, right: Int8Vector): number {
  if (left.values.length !== right.values.length) return 0
  let dot = 0
  for (let index = 0; index < left.values.length; index += 1) dot += (left.values[index] as number) * (right.values[index] as number)
  return dot * left.scale * right.scale
}
