/**
 * Minimal QR encoder for the terminal Connections overlay.
 *
 * Byte mode, error-correction level L, versions 1–10, fixed mask 0. That is
 * enough for one login or pairing URL and keeps the encoder small; the Web
 * page still uses `qrcode.react` for the full-size code.
 *
 * The tables are the ISO/IEC 18004 values for ECC L. `renderTerminalQr`
 * packs two modules per cell with half-block glyphs so a code fits a normal
 * terminal pane.
 */

/** ECC L block layout per version: `[totalCodewords, dataCodewords]` pairs. */
const RS_BLOCKS: Readonly<Record<number, readonly (readonly [number, number])[]>> = {
  1: [[26, 19]],
  2: [[44, 34]],
  3: [[70, 55]],
  4: [[100, 80]],
  5: [[134, 108]],
  6: [[86, 68], [86, 68]],
  7: [[98, 78], [98, 78]],
  8: [[121, 97], [121, 97]],
  9: [[146, 116], [146, 116]],
  10: [[86, 68], [86, 68], [87, 69], [87, 69]],
}

/** Alignment-pattern centres per version (excluding version 1). */
const ALIGNMENT: Readonly<Record<number, readonly number[]>> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
}

const MODE_BYTE = 0b0100
const ECC_L_BITS = 1
const MASK = 0

// Galois field GF(256) with the QR primitive polynomial x^8 + x^4 + x^3 + x^2 + 1.
const EXP = new Array<number>(512).fill(0)
const LOG = new Array<number>(256).fill(0)
{
  let value = 1
  for (let index = 0; index < 255; index += 1) {
    EXP[index] = value
    LOG[value] = index
    value <<= 1
    if ((value & 0x100) !== 0) value ^= 0x11d
  }
  for (let index = 255; index < 512; index += 1) EXP[index] = EXP[index - 255]!
}

function gfMultiply(left: number, right: number): number {
  if (left === 0 || right === 0) return 0
  return EXP[LOG[left]! + LOG[right]!]!
}

/** Generator polynomial for `degree` error-correction codewords, high term first. */
function generator(degree: number): number[] {
  let polynomial = [1]
  for (let index = 0; index < degree; index += 1) {
    const next = new Array<number>(polynomial.length + 1).fill(0)
    for (let at = 0; at < polynomial.length; at += 1) {
      next[at] = (next[at] ?? 0) ^ polynomial[at]!
      next[at + 1] = (next[at + 1] ?? 0) ^ gfMultiply(polynomial[at]!, EXP[index]!)
    }
    polynomial = next
  }
  return polynomial
}

/** Reed–Solomon remainder for one data block. */
function errorCorrection(data: readonly number[], ecLength: number): number[] {
  const poly = generator(ecLength)
  const remainder = new Array<number>(data.length + ecLength).fill(0)
  for (let index = 0; index < data.length; index += 1) remainder[index] = data[index]!
  for (let index = 0; index < data.length; index += 1) {
    const factor = remainder[index]!
    if (factor === 0) continue
    for (let term = 1; term < poly.length; term += 1) {
      remainder[index + term] = (remainder[index + term] ?? 0) ^ gfMultiply(poly[term]!, factor)
    }
  }
  return remainder.slice(data.length)
}

function utf8(text: string): number[] {
  return [...new TextEncoder().encode(text)]
}

function bitLength(version: number): number {
  return version < 10 ? 8 : 16
}

/** Data bit capacity of one version at ECC L. */
function dataCapacity(version: number): number {
  return RS_BLOCKS[version]!.reduce((sum, [, data]) => sum + data, 0) * 8
}

function chooseVersion(length: number): number {
  for (let version = 1; version <= 10; version += 1) {
    const needed = 4 + bitLength(version) + length * 8
    if (needed <= dataCapacity(version)) return version
  }
  throw new Error(`QR payload is too long for version 10 (${String(length)} bytes)`)
}

class BitBuffer {
  readonly bits: number[] = []
  put(value: number, length: number): void {
    for (let at = length - 1; at >= 0; at -= 1) this.bits.push((value >>> at) & 1)
  }
  get length(): number { return this.bits.length }
}

/** Build the interleaved codeword stream for one payload. */
function codewords(text: string, version: number): number[] {
  const bytes = utf8(text)
  const capacity = dataCapacity(version)
  const buffer = new BitBuffer()
  buffer.put(MODE_BYTE, 4)
  buffer.put(bytes.length, bitLength(version))
  for (const byte of bytes) buffer.put(byte, 8)
  const terminator = Math.min(4, capacity - buffer.length)
  buffer.put(0, terminator)
  while (buffer.length % 8 !== 0) buffer.bits.push(0)
  const data: number[] = []
  for (let at = 0; at < buffer.bits.length; at += 8) {
    let byte = 0
    for (let bit = 0; bit < 8; bit += 1) byte = (byte << 1) | (buffer.bits[at + bit] ?? 0)
    data.push(byte)
  }
  const pad = [0xec, 0x11]
  for (let index = 0; data.length < capacity / 8; index += 1) data.push(pad[index % 2]!)

  const blocks = RS_BLOCKS[version]!.map(([total, size]) => {
    const chunk = data.slice(0, size)
    data.splice(0, size)
    return { data: chunk, ec: errorCorrection(chunk, total - size) }
  })
  const maxData = Math.max(...blocks.map(block => block.data.length))
  const maxEc = Math.max(...blocks.map(block => block.ec.length))
  const out: number[] = []
  for (let index = 0; index < maxData; index += 1) {
    for (const block of blocks) if (index < block.data.length) out.push(block.data[index]!)
  }
  for (let index = 0; index < maxEc; index += 1) {
    for (const block of blocks) if (index < block.ec.length) out.push(block.ec[index]!)
  }
  return out
}

function bchDigit(value: number): number {
  let digit = 0
  let remaining = value
  while (remaining !== 0) { digit += 1; remaining >>>= 1 }
  return digit
}

function bchTypeInfo(data: number): number {
  const generator15 = 0x537
  let value = data << 10
  while (bchDigit(value) - bchDigit(generator15) >= 0) {
    value ^= generator15 << (bchDigit(value) - bchDigit(generator15))
  }
  return ((data << 10) | value) ^ 0x5412
}

function bchTypeNumber(data: number): number {
  const generator18 = 0x1f25
  let value = data << 12
  while (bchDigit(value) - bchDigit(generator18) >= 0) {
    value ^= generator18 << (bchDigit(value) - bchDigit(generator18))
  }
  return (data << 12) | value
}

function maskBit(row: number, col: number): boolean {
  return (row + col) % 2 === 0
}

/**
 * Encode `text` as a QR module matrix (`true` = dark).
 * @param text - payload, encoded as UTF-8 bytes.
 * @returns square matrix including the quiet zone? No: function patterns only.
 */
export function qrMatrix(text: string): boolean[][] {
  const version = chooseVersion(utf8(text).length)
  const size = version * 4 + 17
  const modules: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const fn: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))

  const set = (row: number, col: number, dark: boolean): void => {
    if (row < 0 || col < 0 || row >= size || col >= size) return
    modules[row]![col] = dark
    fn[row]![col] = true
  }

  const probe = (row: number, col: number): void => {
    for (let r = -1; r <= 7; r += 1) {
      for (let c = -1; c <= 7; c += 1) {
        const inside = (r >= 0 && r <= 6 && (c === 0 || c === 6))
          || (c >= 0 && c <= 6 && (r === 0 || r === 6))
          || (r >= 2 && r <= 4 && c >= 2 && c <= 4)
        set(row + r, col + c, inside)
      }
    }
  }
  probe(0, 0)
  probe(size - 7, 0)
  probe(0, size - 7)

  const centres = ALIGNMENT[version]!
  for (const row of centres) {
    for (const col of centres) {
      if ((row === 6 && col === 6) || (row === 6 && col === size - 7) || (row === size - 7 && col === 6)) continue
      for (let r = -2; r <= 2; r += 1) {
        for (let c = -2; c <= 2; c += 1) {
          set(row + r, col + c, Math.max(Math.abs(r), Math.abs(c)) !== 1)
        }
      }
    }
  }

  for (let index = 8; index < size - 8; index += 1) {
    set(6, index, index % 2 === 0)
    set(index, 6, index % 2 === 0)
  }

  // Reserve and write the format area; values are replaced below once the mask
  // is known (it is fixed at 0 here, so this is also the final value).
  const format = bchTypeInfo((ECC_L_BITS << 3) | MASK)
  for (let index = 0; index < 15; index += 1) {
    const dark = ((format >> index) & 1) === 1
    if (index < 6) set(index, 8, dark)
    else if (index < 8) set(index + 1, 8, dark)
    else set(size - 15 + index, 8, dark)
    if (index < 8) set(8, size - index - 1, dark)
    else if (index < 9) set(8, 15 - index - 1 + 1, dark)
    else set(8, 15 - index - 1, dark)
  }
  set(size - 8, 8, true)

  if (version >= 7) {
    const versionBits = bchTypeNumber(version)
    for (let index = 0; index < 18; index += 1) {
      const dark = ((versionBits >> index) & 1) === 1
      set(Math.floor(index / 3), index % 3 + size - 8 - 3, dark)
      set(index % 3 + size - 8 - 3, Math.floor(index / 3), dark)
    }
  }

  const data = codewords(text, version)
  let bit = 0
  let upward = true
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step
      for (let offset = 0; offset < 2; offset += 1) {
        const current = col - offset
        if (fn[row]![current] === true) continue
        const byte = data[bit >> 3]
        const value = byte === undefined ? false : ((byte >> (7 - (bit & 7))) & 1) === 1
        modules[row]![current] = value !== maskBit(row, current)
        bit += 1
      }
    }
    upward = !upward
  }

  return modules
}

/** Render a QR as terminal lines using half blocks (two module rows per cell). */
export function renderTerminalQr(text: string, margin = 2): string[] {
  const matrix = qrMatrix(text)
  const width = matrix.length + margin * 2
  const padded: boolean[][] = Array.from({ length: margin }, () => new Array<boolean>(width).fill(false))
  const rows = matrix.map(row => [...new Array<boolean>(margin).fill(false), ...row, ...new Array<boolean>(margin).fill(false)])
  const all = [...padded, ...rows, ...padded]
  const lines: string[] = []
  for (let index = 0; index < all.length; index += 2) {
    const top = all[index]!
    const bottom = all[index + 1] ?? new Array<boolean>(width).fill(false)
    let line = ''
    for (let col = 0; col < width; col += 1) {
      const topDark = top[col] === true
      const bottomDark = bottom[col] === true
      line += topDark ? (bottomDark ? '█' : '▀') : (bottomDark ? '▄' : ' ')
    }
    lines.push(line)
  }
  return lines
}
