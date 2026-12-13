/**
 * Protocol v1 conformance: every shipped vector must land on the side its
 * manifest names (valid accepts, invalid rejects), and the schemas must parse.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parseRequest, validatePluginEvent, validateStreamFrame } from '../src/protocol/validate.ts'

const root = join(import.meta.dirname, '..', 'protocol', 'v1')
const manifest = JSON.parse(readFileSync(join(root, 'vectors', 'manifest.json'), 'utf8')) as {
  valid: Record<string, 'requests' | 'events' | 'stream'>
  invalid: Record<string, 'requests' | 'events' | 'stream'>
}

function check(schema: 'requests' | 'events' | 'stream', message: unknown): void {
  if (schema === 'requests') parseRequest(message)
  else if (schema === 'events') validatePluginEvent(message)
  else validateStreamFrame(message)
}

it('ships every schema described by the manifest', () => {
  expect(readdirSync(join(root, 'schema')).sort()).toEqual([
    'envelope.schema.json', 'events.schema.json', 'requests.schema.json', 'stream.schema.json',
  ])
  expect(Object.keys(manifest.valid).length).toBeGreaterThanOrEqual(20)
  expect(Object.keys(manifest.invalid).length).toBeGreaterThanOrEqual(12)
})

it('accepts every valid conformance vector', () => {
  for (const [file, schema] of Object.entries(manifest.valid)) {
    const message = JSON.parse(readFileSync(join(root, 'vectors', file), 'utf8')) as unknown
    expect(() => check(schema, message), file).not.toThrow()
  }
})

it('rejects every invalid conformance vector', () => {
  for (const [file, schema] of Object.entries(manifest.invalid)) {
    const message = JSON.parse(readFileSync(join(root, 'vectors', file), 'utf8')) as unknown
    expect(() => check(schema, message), file).toThrow()
  }
})

it('rejects unknown fields instead of silently extending the contract', () => {
  expect(() => parseRequest({ type: 'status.get', protocolVersion: '1', requestId: 'r', extra: true })).toThrow(/unexpected property/u)
})

it('names version skew separately from malformed bodies', () => {
  try {
    parseRequest({ type: 'status.get', protocolVersion: '2', requestId: 'r' })
    throw new Error('expected a refusal')
  } catch (error) {
    expect((error as { code?: string }).code).toBe('protocol/version-skew')
  }
})
