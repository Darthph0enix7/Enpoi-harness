/**
 * Lossless repair for the three mechanical relationship-corruption classes the
 * loader can prove safe to rewrite:
 *
 * - a `compaction/summary` / `compaction/prune` span whose `shadowedSeqs` no
 *   longer names the exact positional surface slice (the W55 v2-fold bug), and
 * - a step-owned `system/message` / `developer/message` / `assistant/attempt`
 *   re-appended outside its owning turn/step, which is preserved as an opaque
 *   `plugin:` ignorable record with no surface effect, and
 * - an ignorable model-switch progress bracket that never held a summary. It
 *   changed nothing on the surface but breaks the compaction relationships, so
 *   its rows are preserved as the same opaque record.
 *
 * Every other byte of every other record is preserved. Unresolvable damage is
 * reported as `unresolved` so callers can refuse to rewrite.
 *
 * @module dsh-session-persistence-jsonl/repair
 */

import { compressZstdFrame, decompressZstdFrame, scanZstdFrames } from './zstd.ts'

const SURFACE_TYPES = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'])
const SPAN_TYPES = new Set(['compaction/summary', 'compaction/prune'])
const STEP_OWNED_TYPES = new Set(['system/message', 'developer/message', 'assistant/attempt'])

/** Event type that preserves the payload of a neutralized step-orphan re-append. */
export const NEUTRALIZED_REPAIR_EVENT_TYPE = 'plugin:repair/preserved-surface-event'

/** A JSON event row as it appears in a session log. */
export interface RepairEventRow {
  type: string
  seq: number
  data?: Record<string, unknown>
  surfaceOp?: unknown
  sourceEventSeqs?: unknown
  ignorable?: unknown
  [key: string]: unknown
}

/** One mechanical rewrite the repair performed. */
export interface SessionLogRepairChange {
  readonly seq: number
  readonly type: string
  readonly action: 'reorder-shadowedSeqs' | 'rewrite-shadowedSeqs' | 'neutralize-step-orphan' | 'neutralize-compaction-progress'
  readonly from?: readonly number[]
  readonly to?: readonly number[]
}

/** Operator-facing receipt for one automatic load-time repair. */
export interface SessionRepairNotice {
  /** Backup of the original bytes, next to the repaired log. */
  readonly backupPath: string
  /** Mechanical rewrites that made the log loadable. */
  readonly changes: readonly SessionLogRepairChange[]
  /** Set when unknown damage forced a read-only valid-prefix open. */
  readonly truncatedAt?: { readonly seq: number; readonly reason?: string }
}

/** Damage that the mechanical repair cannot map. */
export interface SessionLogRepairUnresolved {
  readonly seq: number
  readonly type: string
  readonly reason: string
}

/** Events after in-place inspection; changed rows are mutated copies. */
export interface SessionLogRepairInspection {
  readonly changes: readonly SessionLogRepairChange[]
  readonly unresolved: readonly SessionLogRepairUnresolved[]
}

/** Bytes produced by a repair, plus the change report. */
export interface SessionLogRepairResult {
  readonly bytes: Buffer
  readonly changes: readonly SessionLogRepairChange[]
  readonly eventCount: number
  readonly frameCount: number
}

/** One decompressed physical frame, split into content lines. */
interface Frame {
  lines: string[]
  trailingNewline: boolean
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function count(value: unknown, subject: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) {
    throw new Error(`${subject} must be a non-negative safe integer`)
  }
  return value
}

/** Preserve one row as an opaque ignorable record without a surface effect. */
function neutralize(event: RepairEventRow): void {
  event.type = NEUTRALIZED_REPAIR_EVENT_TYPE
  event.ignorable = true
  delete event.surfaceOp
  delete event.sourceEventSeqs
}

/** Ids of ignorable model-switch progress brackets that never held a summary. */
function progressBracketIds(events: readonly RepairEventRow[]): ReadonlySet<unknown> {
  const ids = new Set<unknown>()
  for (const event of events) {
    const id = event.data?.['compactionId']
    if (event.type === 'compaction/start' && event.ignorable === true
      && typeof id === 'string' && isObject(event.data?.['modelSwitch'])) ids.add(id)
    else if (event.type === 'compaction/summary') ids.delete(id)
  }
  return ids
}

/**
 * Inspect decoded event rows and mechanically rewrite the known corruption
 * classes in place.
 * @param events - event rows in log order (header excluded).
 * @returns the applied changes and any span that could not be mapped.
 */
export function repairSessionRelationships(events: readonly RepairEventRow[]): SessionLogRepairInspection {
  const surface: number[] = []
  const changes: SessionLogRepairChange[] = []
  const unresolved: SessionLogRepairUnresolved[] = []
  let openTurn: number | null = null
  let openStep: number | null = null
  const progress = progressBracketIds(events)
  for (const event of events) {
    const type = event.type
    if ((type === 'compaction/start' || type === 'compaction/end') && progress.has(event.data?.['compactionId'])) {
      neutralize(event)
      changes.push({ seq: event.seq, type, action: 'neutralize-compaction-progress' })
      continue
    }
    if (type === 'turn/start') {
      openTurn = count(event.data?.['turn'], 'turn/start turn')
      openStep = null
      continue
    }
    if (type === 'turn/end') { openTurn = null; openStep = null; continue }
    if (type === 'step/start') { openStep = count(event.data?.['step'], 'step/start step'); continue }
    if (type === 'step/end') { openStep = null; continue }
    if (STEP_OWNED_TYPES.has(type)) {
      const data = isObject(event.data) ? event.data : {}
      if (data['turn'] !== openTurn || data['step'] !== openStep) {
        neutralize(event)
        changes.push({ seq: event.seq, type, action: 'neutralize-step-orphan' })
        continue
      }
    }
    if (SURFACE_TYPES.has(type)) {
      const op = event.surfaceOp
      if (op === 'append') {
        surface.push(event.seq)
        continue
      }
      if (!isObject(op)) throw new Error(`${type} ${String(event.seq)} has an unrecognised surfaceOp`)
      const startSeq = count(op['startSeq'], `${type} surfaceOp.startSeq`)
      const endSeq = count(op['endSeq'], `${type} surfaceOp.endSeq`)
      const first = surface.indexOf(startSeq)
      const last = surface.indexOf(endSeq)
      if (first < 0 || last < first) throw new Error(`${type} ${String(event.seq)} replacement range is not on the surface`)
      surface.splice(first, last - first + 1, event.seq)
      continue
    }
    if (!SPAN_TYPES.has(type)) continue
    const data = isObject(event.data) ? event.data : {}
    const range = data['shadowedRange']
    if (!isObject(range)) {
      unresolved.push({ seq: event.seq, type, reason: 'missing shadowedRange' })
      continue
    }
    const startSeq = count(range['start'], `${type} shadowedRange.start`)
    const endSeq = count(range['end'], `${type} shadowedRange.end`)
    const first = surface.indexOf(startSeq)
    const last = surface.indexOf(endSeq)
    if (first < 0 || last < first) {
      unresolved.push({
        seq: event.seq,
        type,
        reason: `shadowedRange ${String(startSeq)}..${String(endSeq)} is not a current surface span`,
      })
      continue
    }
    const expected = surface.slice(first, last + 1)
    const current = Array.isArray(data['shadowedSeqs'])
      ? data['shadowedSeqs'].map(value => count(value, `${type} shadowedSeqs entry`))
      : []
    if (expected.length === current.length && expected.every((seq, index) => seq === current[index])) continue
    const sameSet = expected.length === current.length && expected.every(seq => current.includes(seq))
    data['shadowedSeqs'] = [...expected]
    changes.push({
      seq: event.seq,
      type,
      action: sameSet ? 'reorder-shadowedSeqs' : 'rewrite-shadowedSeqs',
      from: current,
      to: [...expected],
    })
  }
  return { changes, unresolved }
}

async function decodeFrames(bytes: Buffer, plaintext: boolean): Promise<{
  frames: Frame[]
  header: Record<string, unknown>
  events: RepairEventRow[]
  layout: { frame: number; line: number }[]
}> {
  const frameBuffers: Buffer[] = []
  if (plaintext) {
    frameBuffers.push(bytes)
  } else {
    const scan = scanZstdFrames(bytes)
    if (scan.tornStart !== undefined) {
      throw new Error(`input has a torn final frame at byte ${String(scan.tornStart)}; repair needs a settled log`)
    }
    for (const range of scan.frames) frameBuffers.push(bytes.subarray(range.start, range.end))
  }
  const frames: Frame[] = []
  let header: Record<string, unknown> | undefined
  const events: RepairEventRow[] = []
  const layout: { frame: number; line: number }[] = []
  for (const [frameIndex, buffer] of frameBuffers.entries()) {
    const text = plaintext ? buffer.toString('utf8') : (await decompressZstdFrame(buffer)).toString('utf8')
    const trailingNewline = text.endsWith('\n')
    const body = trailingNewline ? text.slice(0, -1) : text
    const lines = body.length === 0 ? [] : body.split('\n')
    frames.push({ lines, trailingNewline })
    for (const [lineIndex, line] of lines.entries()) {
      if (line.trim().length === 0) continue
      const value: unknown = JSON.parse(line)
      if (!isObject(value)) throw new Error(`frame ${String(frameIndex)} line ${String(lineIndex)} is not a JSON object`)
      if (value['type'] === 'session') {
        if (header !== undefined) throw new Error('log has more than one session header')
        header = value
        continue
      }
      const seq = count(value['seq'], `event at frame ${String(frameIndex)} line ${String(lineIndex)} seq`)
      if (seq !== events.length) throw new Error(`non-contiguous event seq ${String(seq)}; expected ${String(events.length)}`)
      events.push(value as RepairEventRow)
      layout.push({ frame: frameIndex, line: lineIndex })
    }
  }
  if (header === undefined) throw new Error('log has no session header')
  return { frames, header, events, layout }
}

/** One read-only valid-prefix recovery: re-encoded bytes and where damage began. */
export interface SessionLogPrefixResult {
  /** Header plus every intact event before the damage, re-encoded. */
  readonly bytes: Buffer
  /** Whether mechanical repairs changed any retained row. */
  readonly repaired: boolean
  /** Number of events retained in the prefix. */
  readonly eventCount: number
  /** First event seq omitted after the damage, when the damage is mid-log. */
  readonly droppedFrom?: number
  /** Human-readable damage class for the notice. */
  readonly reason?: string
}

/**
 * Recover the longest valid prefix of a log whose damage no mechanical repair
 * maps. Unknown damage never justifies guessing at the damaged event; the
 * caller opens the intact prefix read-only instead of refusing the session.
 * @param bytes - the physical file bytes.
 * @param compression - physical encoding of the log.
 * @returns the prefix bytes and damage location, or undefined when even the
 *   header is unreadable.
 */
export async function repairSessionLogPrefix(
  bytes: Buffer,
  compression: 'zstd' | 'none',
): Promise<SessionLogPrefixResult | undefined> {
  const plaintext = compression === 'none'
  let frameBuffers: Buffer[] = []
  if (plaintext) frameBuffers = [bytes]
  else {
    let scan
    try { scan = scanZstdFrames(bytes) } catch { return undefined }
    for (const range of scan.frames) frameBuffers.push(bytes.subarray(range.start, range.end))
  }
  let header: Record<string, unknown> | undefined
  const events: RepairEventRow[] = []
  let reason: string | undefined
  for (const [frameIndex, buffer] of frameBuffers.entries()) {
    let text: string
    try {
      text = plaintext ? buffer.toString('utf8') : (await decompressZstdFrame(buffer)).toString('utf8')
    } catch {
      reason = `undecodable frame ${String(frameIndex)}`
      break
    }
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) continue
      let value: unknown
      try { value = JSON.parse(line) } catch { reason = 'invalid JSON row'; break }
      if (!isObject(value)) { reason = 'non-object row'; break }
      if (value['type'] === 'session') {
        if (header !== undefined) { reason = 'duplicate session header'; break }
        header = value
        continue
      }
      let seq: number
      try { seq = count(value['seq'], 'event seq') } catch { reason = 'invalid event seq'; break }
      if (seq !== events.length) { reason = `non-contiguous event seq ${String(seq)}`; break }
      events.push(value as RepairEventRow)
    }
    if (reason !== undefined) break
  }
  if (header === undefined) return undefined
  let kept = events.length
  let repaired = false
  try {
    const inspection = repairSessionRelationships(events)
    repaired = inspection.changes.length > 0
    if (inspection.unresolved.length > 0) {
      kept = Math.min(...inspection.unresolved.map(item => item.seq))
      reason ??= inspection.unresolved[0]?.reason ?? 'unresolved relationship damage'
    }
  } catch {
    return undefined
  }
  // An undamaged image needs no re-encoding; the loader may still refuse it.
  if (!repaired && kept === events.length && reason === undefined) {
    return { bytes, repaired, eventCount: events.length }
  }
  const prefixEvents = events.slice(0, kept)
  const headerLine = `${JSON.stringify(header)}\n`
  const eventText = prefixEvents.map(event => `${JSON.stringify(event)}\n`).join('')
  // Zstandard logs require the first frame to be exactly the header line; the
  // rest of the prefix is one event frame.
  const encoded = plaintext
    ? Buffer.from(`${headerLine}${eventText}`, 'utf8')
    : Buffer.concat([
      await compressZstdFrame(Buffer.from(headerLine, 'utf8')),
      ...(eventText.length === 0 ? [] : [await compressZstdFrame(Buffer.from(eventText, 'utf8'))]),
    ])
  return {
    bytes: encoded,
    repaired,
    eventCount: prefixEvents.length,
    ...(kept < events.length || reason !== undefined ? { droppedFrom: kept } : {}),
    ...(reason === undefined ? {} : { reason }),
  }
}

/**
 * Repair one complete session log image.
 * @param bytes - the physical file bytes.
 * @param compression - physical encoding of the log.
 * @returns repaired bytes and the change report.
 * @throws when the log is unreadable or structurally inconsistent.
 */
export async function repairSessionLogBytes(
  bytes: Buffer,
  compression: 'zstd' | 'none',
): Promise<SessionLogRepairResult> {
  const { frames, events, layout } = await decodeFrames(bytes, compression === 'none')
  const { changes, unresolved } = repairSessionRelationships(events)
  if (unresolved.length > 0) {
    throw new Error(
      `session log repair is unresolved: ${unresolved.map(item => `seq ${String(item.seq)} (${item.reason})`).join('; ')}`,
    )
  }
  if (changes.length === 0) {
    return { bytes, changes: [], eventCount: events.length, frameCount: frames.length }
  }
  const changed = new Set(changes.map(change => change.seq))
  for (const seq of changed) {
    const location = layout[seq]
    const frame = location === undefined ? undefined : frames[location.frame]
    if (location === undefined || frame === undefined) throw new Error(`missing layout for event ${String(seq)}`)
    frame.lines[location.line] = JSON.stringify(events[seq])
  }
  const encoded: Buffer[] = []
  for (const frame of frames) {
    if (compression === 'none') {
      encoded.push(Buffer.from(frame.lines.join('\n') + (frame.trailingNewline ? '\n' : ''), 'utf8'))
    } else {
      const text = frame.lines.join('\n') + (frame.trailingNewline ? '\n' : '')
      encoded.push(await compressZstdFrame(Buffer.from(text, 'utf8')))
    }
  }
  return { bytes: Buffer.concat(encoded), changes, eventCount: events.length, frameCount: frames.length }
}
