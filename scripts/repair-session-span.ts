/**
 * Losslessly repair one JSONL session log whose `compaction/summary` /
 * `compaction/prune` shadowed span no longer names an exact current surface
 * span (the W55 v2-fold corruption).
 *
 * The v2 fold used to emit `shadowedSeqs` sorted numerically. Because pruner /
 * checkpoint replacements and re-appended nodes can leave the surface out of
 * seq order, the V4 relationships validator (which recomputes the *positional*
 * slice between `shadowedRange.start` and `shadowedRange.end`) then rejects the
 * whole log on load. The repair replays the surface exactly as the loader does
 * and rewrites only the offending summary/prune payloads to the positional
 * slice; every other byte of every other event is preserved. Surface
 * replacement events are replayed only to reconstruct the surface — their
 * payloads (including legacy range-encoded `sourceEventSeqs`) are left
 * untouched.
 *
 * It also neutralises a second W55 shape: a fold re-appended a step-owned
 * `developer/message`/`system/message` outside its owning turn/step, which the
 * V4 relationships gate rejects on reload. Such an event is retyped to an
 * opaque `plugin:w55/preserved-surface-event` ignorable record (payload kept,
 * surface effect dropped), so the log stays losslessly loadable.
 *
 * Usage:
 *   tsx scripts/repair-session-span.ts --in <session.v5.jsonl.zstd> \
 *     --out <repaired.v5.jsonl.zstd> [--report <report.json>]
 *
 * Refuses to write when a shadowed range cannot be resolved against the live
 * surface (a different, non-mechanical corruption) unless `--allow-partial` is
 * passed, and always reports what it changed.
 *
 * @module scripts/repair-session-span
 */

import { readFileSync, writeFileSync } from 'node:fs'
import {
  compressZstdFrame,
  decompressZstdFrame,
  scanZstdFrames,
} from '../packages/session/session-persistence-jsonl/src/zstd.ts'

const SURFACE_TYPES = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'])
const SPAN_TYPES = new Set(['compaction/summary', 'compaction/prune'])
const STEP_EVENT_TYPES = new Set(['system/message', 'developer/message', 'assistant/attempt'])
const NEUTRAL_TYPE = 'plugin:w55/preserved-surface-event'

interface JsonObject { [key: string]: unknown }

interface EventLike {
  type: string
  seq: number
  data?: JsonObject
  surfaceOp?: unknown
  sourceEventSeqs?: number[]
  [key: string]: unknown
}

interface Frame {
  /** Content lines without their terminating newline. */
  lines: string[]
  /** Whether the decompressed frame ended with a newline. */
  trailingNewline: boolean
}

interface Change {
  seq: number
  type: string
  action: 'reorder-shadowedSeqs' | 'rewrite-shadowedSeqs' | 'neutralize-step-orphan'
  from?: number[]
  to?: number[]
  added?: number[]
}

interface Args { input: string; output: string; report: string | undefined; allowPartial: boolean }

function parseArgs(argv: readonly string[]): Args {
  let input: string | undefined
  let output: string | undefined
  let report: string | undefined
  let allowPartial = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--in') input = argv[++index]
    else if (arg === '--out') output = argv[++index]
    else if (arg === '--report') report = argv[++index]
    else if (arg === '--allow-partial') allowPartial = true
    else throw new Error(`unknown argument ${String(arg)}`)
  }
  if (input === undefined || output === undefined) {
    throw new Error('usage: repair-session-span.ts --in <log> --out <log> [--report <json>] [--allow-partial]')
  }
  return { input, output, report, allowPartial }
}

function count(value: unknown, subject: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${subject} must be a non-negative safe integer`)
  }
  return value
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function decodeFrames(bytes: Buffer, plaintext: boolean): Promise<{
  frames: Frame[]
  header: JsonObject
  events: EventLike[]
  layout: { frame: number; line: number }[]
}> {
  const frameBuffers: Buffer[] = []
  if (plaintext) {
    frameBuffers.push(bytes)
  } else {
    const scan = scanZstdFrames(bytes)
    if (scan.tornStart !== undefined) throw new Error(`input has a torn final frame at byte ${String(scan.tornStart)}; repair needs a settled log`)
    for (const range of scan.frames) frameBuffers.push(bytes.subarray(range.start, range.end))
  }
  const frames: Frame[] = []
  let header: JsonObject | undefined
  const events: EventLike[] = []
  const layout: { frame: number; line: number }[] = []
  for (const [frameIndex, buffer] of frameBuffers.entries()) {
    const text = plaintext ? buffer.toString('utf8') : (await decompressZstdFrame(buffer)).toString('utf8')
    const trailingNewline = text.endsWith('\n')
    const body = trailingNewline ? text.slice(0, -1) : text
    const lines = body.length === 0 ? [] : body.split('\n')
    frames.push({ lines, trailingNewline })
    for (const [lineIndex, line] of lines.entries()) {
      if (line.trim().length === 0) continue
      const value = JSON.parse(line) as unknown
      if (!isObject(value)) throw new Error(`frame ${String(frameIndex)} line ${String(lineIndex)} is not a JSON object`)
      if (value['type'] === 'session') {
        if (header !== undefined) throw new Error('log has more than one session header')
        header = value
        continue
      }
      const seq = count(value['seq'], `event at frame ${String(frameIndex)} line ${String(lineIndex)} seq`)
      if (seq !== events.length) throw new Error(`non-contiguous event seq ${String(seq)}; expected ${String(events.length)}`)
      events.push(value as EventLike)
      layout.push({ frame: frameIndex, line: lineIndex })
    }
  }
  if (header === undefined) throw new Error('log has no session header')
  return { frames, header, events, layout }
}

function repairSurfaces(events: readonly EventLike[]): {
  changes: Change[]
  unresolved: { seq: number; type: string; reason: string }[]
} {
  const surface: number[] = []
  const changes: Change[] = []
  const unresolved: { seq: number; type: string; reason: string }[] = []
  let openTurn: number | null = null
  let openStep: number | null = null
  for (const event of events) {
    const type = event.type
    if (type === 'turn/start') {
      openTurn = count(event.data?.['turn'], 'turn/start turn')
      openStep = null
      continue
    }
    if (type === 'turn/end') { openTurn = null; openStep = null; continue }
    if (type === 'step/start') { openStep = count(event.data?.['step'], 'step/start step'); continue }
    if (type === 'step/end') { openStep = null; continue }
    if (STEP_EVENT_TYPES.has(type)) {
      const data = isObject(event.data) ? event.data : {}
      // Step-owned events must name the open turn/step; a fold re-append that
      // lands outside its owning step is unloadable. Keep its payload as an
      // opaque log-only record and drop its surface effect (W55).
      if (data['turn'] !== openTurn || data['step'] !== openStep) {
        event.type = NEUTRAL_TYPE
        event.ignorable = true
        delete event.surfaceOp
        delete event.sourceEventSeqs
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
      unresolved.push({ seq: event.seq, type, reason: `shadowedRange ${String(startSeq)}..${String(endSeq)} is not a current surface span` })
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

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const plaintext = !args.input.endsWith('.zstd')
  const bytes = readFileSync(args.input)
  if (!plaintext) scanZstdFrames(bytes)
  const { frames, header, events, layout } = await decodeFrames(bytes, plaintext)
  const { changes, unresolved } = repairSurfaces(events)
  if (unresolved.length > 0 && !args.allowPartial) {
    throw new Error(
      `refusing to write: ${String(unresolved.length)} span(s) cannot be mapped to the current surface: `
      + unresolved.map(item => `seq ${String(item.seq)} (${item.reason})`).join('; '),
    )
  }
  if (changes.length === 0) {
    console.log(`nothing to repair: ${String(events.length)} events, ${String(frames.length)} frames`)
    return
  }
  const changed = new Set(changes.map(change => change.seq))
  for (const seq of changed) {
    const location = layout[seq]
    const frame = location === undefined ? undefined : frames[location.frame]
    if (location === undefined || frame === undefined) throw new Error(`missing layout for event ${String(seq)}`)
    frame.lines[location.line] = JSON.stringify(events[seq])
  }
  const encoded = await Promise.all(frames.map(async (frame) => {
    const text = frame.lines.join('\n') + (frame.trailingNewline ? '\n' : '')
    return compressZstdFrame(Buffer.from(text, 'utf8'))
  }))
  writeFileSync(args.output, Buffer.concat(encoded))
  const report = {
    input: args.input,
    output: args.output,
    headerId: header['id'],
    eventCount: events.length,
    frameCount: frames.length,
    changed: changes.map(change => ({ seq: change.seq, type: change.type, action: change.action, added: change.added })),
    unresolved,
  }
  if (args.report !== undefined) writeFileSync(args.report, `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
}

await main()
