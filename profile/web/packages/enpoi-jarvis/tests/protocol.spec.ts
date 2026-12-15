/**
 * Canonical protocol v1 conformance: the plugin runs the hub's own vectors
 * (`protocol/v1/vectors/*.json`, vendored verbatim from the hub at commit
 * 3d7c2aa). Every `valid: true` vector must pass and every `valid: false`
 * vector must fail.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parseRequest, validateVector } from '../src/protocol/validate.ts'

const root = join(import.meta.dirname, '..', 'protocol', 'v1')
const vectorDir = join(root, 'vectors')

interface Wrapper {
  readonly schema: string
  readonly valid: boolean
  readonly data: unknown
}

const vectors = readdirSync(vectorDir)
  .filter(name => name.endsWith('.json'))
  .sort()
  .map(name => ({ name, wrapper: JSON.parse(readFileSync(join(vectorDir, name), 'utf8')) as Wrapper }))

it('vendors the hub contract with a source note and both schemas and vectors', () => {
  expect(existsSync(join(root, 'SOURCE.md'))).toBe(true)
  expect(readFileSync(join(root, 'SOURCE.md'), 'utf8')).toContain('5d5c497')
  expect(readdirSync(root).filter(name => name.endsWith('.schema.json')).length).toBeGreaterThanOrEqual(17)
  expect(vectors.length).toBeGreaterThanOrEqual(40)
  expect(vectors.some(row => row.wrapper.valid)).toBe(true)
  expect(vectors.some(row => !row.wrapper.valid)).toBe(true)
})

it('accepts every valid hub conformance vector', () => {
  for (const { name, wrapper } of vectors.filter(row => row.wrapper.valid)) {
    expect(() => validateVector(wrapper.schema, wrapper.data), name).not.toThrow()
  }
})

it('rejects every invalid hub conformance vector', () => {
  for (const { name, wrapper } of vectors.filter(row => !row.wrapper.valid)) {
    expect(() => validateVector(wrapper.schema, wrapper.data), name).toThrow()
  }
})

it('rejects unknown fields instead of silently extending the contract', () => {
  const request = { type: 'status.get', requestId: 'req_12345678', extra: true }
  expect(() => parseRequest(request)).toThrow(/unexpected property/u)
})

it('accepts canonical job.submit without protocolVersion (D1) and rejects the old wrapper', () => {
  const submit = {
    type: 'job.submit', jobId: 'job_01ARZ3NDEKTSV4RRFFQ69G5FG0', fence: 1, requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA',
    goal: 'hello', context: { conversationTail: [] },
  }
  expect(() => parseRequest(submit)).not.toThrow()
  expect(() => parseRequest({ ...submit, protocolVersion: '1' })).toThrow(/unexpected property/u)
})
