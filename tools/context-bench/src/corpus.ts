/**
 * Session-log corpus loader and private corpus builder.
 *
 * The reader reuses the persistence backend's Zstandard frame scanner and the
 * canonical session-event adoption helper, so it sees exactly the event stream
 * the live harness writes.
 */

import { copyFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { decodeSeqRanges } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { scanZstdFrames } from '../../../packages/session/session-persistence-jsonl/src/zstd.ts'
import type { CorpusEntry, CorpusManifest } from './types.ts'

export interface RawSessionLog {
  readonly header: { type: 'session'; version: number; id: string; [key: string]: unknown }
  readonly events: readonly SessionEvent[]
  readonly bytes: number
  readonly turns: number
  readonly subagentSettlements: number
  readonly toolErrors: number
  readonly compactionEvents: number
}

/** Recursively list every canonical session generation below one root. */
function listSessionFiles(root: string): string[] {
  const out: string[] = []
  const walk = (directory: string): void => {
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(path)
      } else if (/^session\.v[0-9]+\.jsonl(\.zstd)?$/.test(entry.name)) {
        out.push(path)
      }
    }
  }
  walk(root)
  return out
}

/** One session directory's best generation: the highest `vN` available. */
function bestGeneration(files: readonly string[]): string | undefined {
  let best: string | undefined
  let bestVersion = -1
  for (const file of files) {
    const version = Number(/\.v([0-9]+)\.jsonl/.exec(basename(file))?.[1] ?? -1)
    if (version > bestVersion) {
      best = file
      bestVersion = version
    }
  }
  return best
}

/** Decode one JSONL session artifact, compressed or plain. */
export function readSessionLogSync(path: string): RawSessionLog {
  const bytes = statSync(path).size
  const buffer = readFileSync(path)
  let text: string
  if (path.endsWith('.zstd')) {
    const { frames, tornStart } = scanZstdFrames(buffer)
    const parts: string[] = []
    for (const frame of frames) {
      parts.push(zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8'))
    }
    if (tornStart !== undefined) {
      // A torn tail is not part of the durable committed log; ignore it.
    }
    text = parts.join('')
  } else {
    text = buffer.toString('utf8')
  }
  const lines = text.split('\n').filter(line => line.trim().length > 0)
  if (lines.length === 0) throw new Error(`empty session log: ${path}`)
  const header = JSON.parse(lines[0]!) as RawSessionLog['header']
  if (header.type !== 'session' || typeof header.version !== 'number') {
    throw new Error(`not a session log: ${path}`)
  }
  const events: SessionEvent[] = []
  let turns = 0
  let subagentSettlements = 0
  let toolErrors = 0
  let compactionEvents = 0
  for (const line of lines.slice(1)) {
    const raw = JSON.parse(line) as Record<string, unknown>
    // The JSONL row form range-encodes `sourceEventSeqs`; expand it before the
    // canonical surface fold validates the reference list.
    if (Array.isArray(raw.sourceEventSeqs) && typeof raw.seq === 'number') {
      raw.sourceEventSeqs = decodeSeqRanges(raw.sourceEventSeqs, raw.seq)
    }
    // The bench is a read-only replay: the surface fold validates the history
    // relations it consumes, and skipping typed adoption avoids deep-freezing
    // a multi-gigabyte transcript into the heap.
    events.push(raw as unknown as SessionEvent)
    const type = raw.type
    const data = raw.data as {
      source?: { kind?: string }
      error?: unknown
      message?: { isError?: boolean }
    } | undefined
    if (type === 'turn/start') turns += 1
    if (type === 'user/message' && data?.source?.kind === 'subagent-settled') subagentSettlements += 1
    if (type === 'tool/result' && (data?.error !== undefined || data?.message?.isError === true)) toolErrors += 1
    if (typeof type === 'string' && type.startsWith('compaction/')) compactionEvents += 1
  }
  return { header, events, bytes, turns, subagentSettlements, toolErrors, compactionEvents }
}

export interface SessionStats {
  readonly header: { type: 'session'; version: number; id: string }
  readonly bytes: number
  readonly events: number
  readonly turns: number
  readonly subagentSettlements: number
  readonly toolErrors: number
  readonly compactionEvents: number
}

/**
 * Count one session's selection facts without retaining or deep-freezing its
 * events. The corpus builder scans every stored session, so it must bound
 * memory; the full reader below is used only for selected entries.
 */
export function scanSessionStatsSync(path: string): SessionStats {
  const bytes = statSync(path).size
  const buffer = readFileSync(path)
  let header: SessionStats['header'] | undefined
  let events = 0
  let turns = 0
  let subagentSettlements = 0
  let toolErrors = 0
  let compactionEvents = 0
  const inspect = (text: string): void => {
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) continue
      const raw = JSON.parse(line) as Record<string, unknown>
      if (header === undefined) {
        if (raw.type !== 'session' || typeof raw.version !== 'number' || typeof raw.id !== 'string') {
          throw new Error(`not a session log: ${path}`)
        }
        header = { type: 'session', version: raw.version, id: raw.id }
        continue
      }
      events += 1
      const type = raw.type
      if (type === 'turn/start') turns += 1
      if (type === 'user/message') {
        const data = raw.data as { source?: { kind?: string } } | undefined
        if (data?.source?.kind === 'subagent-settled') subagentSettlements += 1
      }
      if (type === 'tool/result') {
        const data = raw.data as { error?: unknown; message?: { isError?: boolean } } | undefined
        if (data?.error !== undefined || data?.message?.isError === true) toolErrors += 1
      }
      if (typeof type === 'string' && type.startsWith('compaction/')) compactionEvents += 1
    }
  }
  if (path.endsWith('.zstd')) {
    const { frames } = scanZstdFrames(buffer)
    for (const frame of frames) inspect(zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8'))
  } else {
    inspect(buffer.toString('utf8'))
  }
  if (header === undefined) throw new Error(`empty session log: ${path}`)
  return { header, bytes, events, turns, subagentSettlements, toolErrors, compactionEvents }
}

/**
 * Stream one session's events without retaining the log. Frames are decoded
 * one at a time, so an 80k-event corpus entry does not need its transcript in
 * the heap at once.
 */
export function* streamSessionEvents(path: string): Generator<SessionEvent> {
  const buffer = readFileSync(path)
  const inspect = function* (text: string): Generator<SessionEvent> {
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) continue
      const raw = JSON.parse(line) as Record<string, unknown>
      if (raw.type === 'session') continue
      if (Array.isArray(raw.sourceEventSeqs) && typeof raw.seq === 'number') {
        raw.sourceEventSeqs = decodeSeqRanges(raw.sourceEventSeqs, raw.seq)
      }
      yield raw as unknown as SessionEvent
    }
  }
  if (path.endsWith('.zstd')) {
    const { frames } = scanZstdFrames(buffer)
    for (const frame of frames) {
      yield* inspect(zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8'))
    }
  } else {
    yield* inspect(buffer.toString('utf8'))
  }
}

export interface CorpusBuildOptions {
  sessionsRoot: string
  corpusDir: string
  longest: number
  subagents: number
  errors: number
}

/** Scan, rank, copy and describe the private corpus. */
export function buildCorpus(options: CorpusBuildOptions): CorpusManifest {
  const files = listSessionFiles(options.sessionsRoot)
  const bySessionDir = new Map<string, string[]>()
  for (const file of files) {
    const dir = file.slice(0, file.lastIndexOf('/'))
    const list = bySessionDir.get(dir) ?? []
    list.push(file)
    bySessionDir.set(dir, list)
  }

  interface Candidate {
    path: string
    bytes: number
    events: number
    turns: number
    subagentSettlements: number
    toolErrors: number
    version: number
    sessionId: string
  }
  const candidates: Candidate[] = []
  for (const list of bySessionDir.values()) {
    const path = bestGeneration(list)
    if (path === undefined) continue
    try {
      const log = scanSessionStatsSync(path)
      candidates.push({
        path,
        bytes: log.bytes,
        events: log.events,
        turns: log.turns,
        subagentSettlements: log.subagentSettlements,
        toolErrors: log.toolErrors,
        version: log.header.version,
        sessionId: log.header.id,
      })
    } catch {
      // A corrupt or unsupported historical generation never blocks selection.
    }
  }

  const chosen = new Map<string, Set<string>>()
  const mark = (candidate: Candidate, reason: string): void => {
    const reasons = chosen.get(candidate.path) ?? new Set<string>()
    reasons.add(reason)
    chosen.set(candidate.path, reasons)
  }
  const byLongest = [...candidates].sort((a, b) => b.events - a.events || b.bytes - a.bytes)
  for (const candidate of byLongest.slice(0, options.longest)) mark(candidate, 'longest')
  const bySubagents = [...candidates].sort((a, b) => b.subagentSettlements - a.subagentSettlements)
  for (const candidate of bySubagents.slice(0, options.subagents)) {
    if (candidate.subagentSettlements > 0) mark(candidate, 'subagents')
  }
  const byErrors = [...candidates].sort((a, b) => b.toolErrors - a.toolErrors)
  for (const candidate of byErrors.slice(0, options.errors)) {
    if (candidate.toolErrors > 0) mark(candidate, 'errors')
  }

  mkdirSync(options.corpusDir, { recursive: true, mode: 0o700 })
  chmodSync(options.corpusDir, 0o700)
  const byPath = new Map(candidates.map(candidate => [candidate.path, candidate]))
  const entries: CorpusEntry[] = []
  for (const [path, reasons] of chosen) {
    const candidate = byPath.get(path)
    if (candidate === undefined) continue
    const safe = `${candidate.sessionId.replaceAll(/[^A-Za-z0-9._-]/gu, '_')}.v${candidate.version}${path.endsWith('.zstd') ? '.jsonl.zstd' : '.jsonl'}`
    const destination = join(options.corpusDir, safe)
    copyFileSync(path, destination)
    chmodSync(destination, 0o400)
    entries.push({
      file: safe,
      source: path,
      version: candidate.version,
      bytes: candidate.bytes,
      events: candidate.events,
      turns: candidate.turns,
      subagentSettlements: candidate.subagentSettlements,
      toolErrors: candidate.toolErrors,
      reason: [...reasons].sort(),
    })
  }
  entries.sort((a, b) => b.events - a.events || a.file.localeCompare(b.file))
  const manifest: CorpusManifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    sourceRoot: options.sessionsRoot,
    entries,
  }
  writeFileSync(join(options.corpusDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

/** Read the corpus manifest, with a helpful failure for a missing file. */
export function loadCorpusManifest(corpusDir: string): CorpusManifest {
  const path = join(corpusDir, 'manifest.json')
  if (!existsSync(path)) {
    throw new Error(`corpus manifest not found at ${path}; run with --build-corpus first`)
  }
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as CorpusManifest
  if (manifest.version !== 1 || !Array.isArray(manifest.entries)) {
    throw new Error(`unsupported corpus manifest at ${path}`)
  }
  return manifest
}

/** Read one corpus entry's artifact. */
export function readCorpusEntry(corpusDir: string, entry: CorpusEntry): RawSessionLog {
  return readSessionLogSync(join(corpusDir, entry.file))
}

/** Default private sessions root. */
export function defaultSessionsRoot(): string {
  return join(homedir(), '.dsh', 'sessions')
}
