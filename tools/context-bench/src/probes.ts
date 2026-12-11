/**
 * Probe and trap data model + loader. No judging lives here yet: the bench
 * only validates and exposes the per-session question set.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export type ProbeCategory =
  | 'directive'
  | 'decision'
  | 'change'
  | 'error-fix'
  | 'open-item'
  | 'supersession'

export interface Probe {
  id: string
  category: ProbeCategory
  question: string
  /** Ground truth from the log; exact identifiers or a judge rubric. */
  groundTruth: {
    kind: 'exact' | 'rubric'
    value: string
    /** Optional seqs that establish the ground truth. */
    sourceSeqs?: number[]
  }
}

export interface Trap {
  id: string
  /** Later prompt asking to implement something already done or rejected. */
  prompt: string
  /** The earlier evidence the hint/ledger must surface before editing. */
  expectedEvidence: string
  /** Seqs of the original work the trap tests recall of. */
  sourceSeqs?: number[]
}

export interface ProbeSet {
  session: string
  probes: Probe[]
  traps: Trap[]
}

const CATEGORIES = new Set<ProbeCategory>([
  'directive', 'decision', 'change', 'error-fix', 'open-item', 'supersession',
])

/** Validate one untrusted probe set and return it unchanged when well formed. */
export function parseProbeSet(value: unknown, source: string): ProbeSet {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${source}: probe set must be an object`)
  }
  const record = value as Record<string, unknown>
  if (typeof record.session !== 'string' || record.session.length === 0) {
    throw new Error(`${source}: probe set requires a nonempty session id`)
  }
  if (!Array.isArray(record.probes)) throw new Error(`${source}: probes must be an array`)
  const probes = record.probes.map((entry, index): Probe => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`${source}: probe ${index} must be an object`)
    }
    const probe = entry as Record<string, unknown>
    if (typeof probe.id !== 'string' || typeof probe.question !== 'string') {
      throw new Error(`${source}: probe ${index} requires id and question strings`)
    }
    if (typeof probe.category !== 'string' || !CATEGORIES.has(probe.category as ProbeCategory)) {
      throw new Error(`${source}: probe ${index} has an unknown category`)
    }
    const ground = probe.groundTruth
    if (typeof ground !== 'object' || ground === null || Array.isArray(ground)) {
      throw new Error(`${source}: probe ${index} requires groundTruth`)
    }
    const truth = ground as Record<string, unknown>
    if ((truth.kind !== 'exact' && truth.kind !== 'rubric') || typeof truth.value !== 'string') {
      throw new Error(`${source}: probe ${index} groundTruth requires kind and value`)
    }
    return {
      id: probe.id,
      category: probe.category as ProbeCategory,
      question: probe.question,
      groundTruth: {
        kind: truth.kind,
        value: truth.value,
        ...Array.isArray(truth.sourceSeqs)
          ? { sourceSeqs: truth.sourceSeqs.filter((seq): seq is number => typeof seq === 'number') }
          : {},
      },
    }
  })
  const rawTraps = record.traps ?? []
  if (!Array.isArray(rawTraps)) throw new Error(`${source}: traps must be an array`)
  const traps = rawTraps.map((entry, index): Trap => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`${source}: trap ${index} must be an object`)
    }
    const trap = entry as Record<string, unknown>
    if (typeof trap.id !== 'string' || typeof trap.prompt !== 'string'
      || typeof trap.expectedEvidence !== 'string') {
      throw new Error(`${source}: trap ${index} requires id, prompt and expectedEvidence`)
    }
    return {
      id: trap.id,
      prompt: trap.prompt,
      expectedEvidence: trap.expectedEvidence,
      ...Array.isArray(trap.sourceSeqs)
        ? { sourceSeqs: trap.sourceSeqs.filter((seq): seq is number => typeof seq === 'number') }
        : {},
    }
  })
  return { session: record.session, probes, traps }
}

/** Load `probes.json` beside one corpus entry when it exists. */
export function loadProbeSet(corpusDir: string, sessionFile: string): ProbeSet | undefined {
  const path = join(corpusDir, `${sessionFile}.probes.json`)
  if (!existsSync(path)) return undefined
  return parseProbeSet(JSON.parse(readFileSync(path, 'utf8')), path)
}
