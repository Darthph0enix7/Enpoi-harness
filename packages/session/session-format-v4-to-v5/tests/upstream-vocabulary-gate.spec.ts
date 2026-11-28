/**
 * First merge gate: the merged V5 reader must admit every event type the
 * upstream V4 writer requires, refuse an unknown required event, preserve an
 * unknown ignorable event, and retain the fork's amendment-aware compaction
 * checkpoint validation.
 *
 * Fixtures are copied from `/data/enpoi-merge-20261127/checks/history`; see
 * `tests/fixtures/PROVENANCE.md`. Their digests are checked here before use.
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  SessionFormatError,
  SessionFormatEventCollector,
  SessionFormatUnsupportedMigrationError,
} from '@deepseek-ai/dsh-session-format'
import type {
  SessionFormatArtifact,
  SessionFormatCodec,
  SessionFormatCurrentEncoder,
  SessionFormatEvent,
} from '@deepseek-ai/dsh-session-format'
import {
  releasedV4SessionFormatCodec as v4,
  restoreReleasedV4Artifact,
} from '@deepseek-ai/dsh-session-format-v3-to-v4'
import {
  releasedV5SessionFormatCodec as v5,
  restoreReleasedV5Artifact,
  sessionFormatV4ToV5,
} from '../src/index.ts'
import { KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { validateStoredEvents } from '@deepseek-ai/dsh-session-persistence'

type Codec = SessionFormatCodec & SessionFormatCurrentEncoder
type Fixture = { readonly physical: SessionFormatArtifact['header']; readonly rows: readonly SessionFormatEvent[] }
type Converted = { readonly header: SessionFormatArtifact['header']; readonly inheritedEventCount: number; readonly events: readonly SessionFormatEvent[] }

const FIXTURE_URL = new URL('./fixtures/', import.meta.url)
const UPSTREAM_LOG = '4b399c39a6d1479cd84ca591b4d7c88e24d38a96'

const UPSTREAM_FIXTURES = [
  ['upstream-cards.v4', ['action-cards/decision']],
  ['upstream-jobs.v4', ['job/registered', 'job/settled']],
  ['upstream-team.v4', ['team/mode']],
  ['upstream-directories.v4', ['working-directory/change', 'workspace-root/change']],
] as const

function readFixture(name: string): Fixture {
  const lines = readFileSync(new URL(`${name}.jsonl`, FIXTURE_URL), 'utf8').trimEnd().split('\n')
  const [physical, ...rows] = lines.map(line => JSON.parse(line)) as [SessionFormatArtifact['header'], ...SessionFormatEvent[]]
  return { physical, rows }
}

function roundTrip(codec: Codec, { physical, rows }: Fixture): Converted {
  const decoder = codec.createDecoder(physical, 'strict')
  expect(decoder.header).toEqual(codec.decodeHeader(physical))
  const output = new SessionFormatEventCollector()
  for (const row of rows) decoder.decodeRow(row, output)
  const inheritedEventCount = decoder.finish(output)
  expect(inheritedEventCount).toBe(0)
  expect(output.values).toHaveLength(rows.length)
  expect(codec.encodeHeader(decoder.header, inheritedEventCount)).toEqual(physical)
  expect(output.values.map(event => codec.encodeEvent(event))).toEqual(rows)
  return { header: decoder.header, inheritedEventCount, events: output.values }
}

function convert(name: string): Converted {
  const source = roundTrip(v4, readFixture(name))
  const targetHeader = sessionFormatV4ToV5.migrateHeader(source.header)
  const stage = sessionFormatV4ToV5.createStage({
    sourceHeader: source.header,
    targetHeader,
    sourceInheritedEventCount: source.inheritedEventCount,
    sourceKind: 'decoded',
  })
  const output = new SessionFormatEventCollector()
  for (const event of source.events) stage.transformEvent(event, output)
  expect(stage.finish(output)).toBe(source.inheritedEventCount)
  expect(targetHeader).toEqual({ ...source.header, version: 5 })
  expect(output.values).toEqual(source.events)
  return { header: targetHeader, inheritedEventCount: source.inheritedEventCount, events: output.values }
}

const refusesUnknown = (version: number, type: string) => (error: unknown): boolean => (
  error instanceof SessionFormatUnsupportedMigrationError
  && error.message.includes(`format v${version} contains unknown event type ${JSON.stringify(type)}`)
)

// Vitest's `toThrow` accepts a constructor, string, regexp, or Error — not a
// predicate — so a refusal is asserted by running the guard and inspecting
// what it threw.
function expectRefusesFormat(run: () => unknown, message: string): void {
  let thrown: unknown
  try {
    run()
  } catch (error: unknown) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(SessionFormatError)
  expect((thrown as Error).message).toContain(message)
}

describe('V5 history vocabulary gate', () => {
  it.each(readFileSync(new URL('SHA256SUMS', FIXTURE_URL), 'utf8')
    .trimEnd().split('\n').map(line => {
      const [digest, name] = line.trim().split(/\s+/)
      if (digest === undefined || name === undefined) throw new Error(`malformed SHA256SUMS row: ${JSON.stringify(line)}`)
      return [name, digest] as const
    }))(
    'matches the recorded fixture digest for %s', (name, digest) => {
    const bytes = readFileSync(new URL(name, FIXTURE_URL))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(digest)
  })

  it.each(UPSTREAM_FIXTURES)(
    `admits %s from ${UPSTREAM_LOG} and preserves every row through V4→V5`,
    (name, types) => {
      const converted = convert(name)
      const restored = restoreReleasedV5Artifact(converted, KNOWN_SESSION_EVENT_TYPES)
      expect(restored).toEqual(converted)
      expect(restored.events).toHaveLength(converted.events.length)
      for (const type of types) {
        expect(KNOWN_SESSION_EVENT_TYPES.has(type)).toBe(true)
        expect(restored.events.some(event => event.type === type && event.ignorable === undefined)).toBe(true)
        expect(converted.events.map(event => event.type)).toContain(type)
      }
    },
  )

  it('refuses an unknown required event', () => {
    const required = convert('unknown-required.v4')
    expect(() => restoreReleasedV5Artifact(required, KNOWN_SESSION_EVENT_TYPES))
      .toThrow(expect.objectContaining({ name: 'SessionFormatUnsupportedMigrationError' }))
    try {
      restoreReleasedV5Artifact(required, KNOWN_SESSION_EVENT_TYPES)
    } catch (error: unknown) {
      expect(refusesUnknown(5, 'fixture/unknown')(error)).toBe(true)
    }
  })

  it('preserves an unknown ignorable event intact', () => {
    const ignorable = convert('unknown-ignorable.v4')
    const restored = restoreReleasedV5Artifact(ignorable, KNOWN_SESSION_EVENT_TYPES)
    expect(restored).toEqual(ignorable)
    const unknown = restored.events.filter(event => event.type === 'fixture/unknown')
    expect(unknown).toHaveLength(1)
    expect(unknown[0]).toMatchObject({ ignorable: true, data: expect.anything() })
    expect(restored.events.map(event => event.seq)).toEqual(ignorable.events.map(event => event.seq))
  })

  it('applies the same required-vs-ignorable rule at JSONL storage admission', () => {
    const header: SessionHeader = {
      version: 5, id: 'vocabulary-gate' as never, createdAt: 1, isSeeded: false, delegationDepth: 0,
    }
    for (const [name] of UPSTREAM_FIXTURES) {
      expect(() => validateStoredEvents(header, [...convert(name).events] as SessionEvent[])).not.toThrow()
    }
    expect(() => validateStoredEvents(header, [...convert('unknown-required.v4').events] as SessionEvent[]))
      .toThrow(/unknown to this harness and not marked ignorable/)
    const ignorable = convert('unknown-ignorable.v4').events as SessionEvent[]
    expect(validateStoredEvents(header, [...ignorable])).toHaveLength(ignorable.length)
  })

  it('admits the between-turn fork V5 compaction amendment', () => {
    const checkpoint = readFixture('fork-checkpoint.v5')
    const framed = roundTrip(v5, checkpoint)
    const restored = restoreReleasedV5Artifact(framed, KNOWN_SESSION_EVENT_TYPES)
    expect(restored).toEqual(framed)
    // The amendment cites the original checkpoint node and both IDs survive.
    const amendment = restored.events[7] as SessionFormatEvent
    expect(amendment.sourceEventSeqs).toEqual([0, 4])
    expect((amendment.data as { source: { compactionId: string } }).source.compactionId).toBeTruthy()

    // The released V4 codec cannot read a native V5 header at all.
    expectRefusesFormat(() => v4.decodeHeader(checkpoint.physical), 'expected format v4 physical header')
    // A separately restored V4 copy of the unamended base compaction is admitted.
    const control = { physical: { ...checkpoint.physical, version: 4 }, rows: checkpoint.rows.slice(0, -1) }
    expect(restoreReleasedV4Artifact(roundTrip(v4, control), KNOWN_SESSION_EVENT_TYPES)).toBeDefined()
  })

  it('refuses an amendment that changes its source identity', () => {
    const checkpoint = readFixture('fork-checkpoint.v5')
    const wrongRows = structuredClone(checkpoint.rows) as SessionFormatEvent[]
    ;(wrongRows[7]!.data as { source: { compactionId: string } }).source.compactionId = 'different-compaction'
    const wrong = roundTrip(v5, { ...checkpoint, rows: wrongRows })
    expectRefusesFormat(
      () => restoreReleasedV5Artifact(wrong, KNOWN_SESSION_EVENT_TYPES),
      'checkpoint amendment changes its source identity',
    )
  })
})
