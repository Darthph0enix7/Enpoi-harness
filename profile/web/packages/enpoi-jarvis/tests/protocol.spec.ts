/**
 * Canonical protocol v1 conformance: the plugin runs the hub's own vectors
 * (`protocol/v1/vectors/*.json`, vendored verbatim from the hub at commit
 * 3d7c2aa). Every `valid: true` vector must pass and every `valid: false`
 * vector must fail.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parseRequest, validateStatus, validateVector } from '../src/protocol/validate.ts'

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

it('accepts the optional additive mcp status extension and rejects malformed mcp', () => {
  const base = {
    type: 'status', pluginVersion: '0.1.0', protocolVersion: '1',
    orchestrator: { sessionId: 'sess', state: 'idle' },
    queued: [], running: [], openAsks: [], subagents: [],
    routes: { orchestrator: 'default', subagents: 'inherit' }, usage: [],
  }
  const withMcp = {
    ...base,
    mcp: {
      servers: [{ name: 'jarvis-hub', enabled: true, state: 'connected', toolCount: 25 }],
      sessions: [{ sessionId: 'sess', tools: ['mcp__jarvis-hub__calendar_agenda'], servers: [{ name: 'jarvis-hub', tools: ['mcp__jarvis-hub__calendar_agenda'] }] }],
    },
  }
  expect(() => validateStatus(withMcp)).not.toThrow()
  expect(() => validateStatus({ ...base, mcp: { servers: [{ name: 'x', enabled: 'yes', state: 'connected' }], sessions: [] } })).toThrow()
  expect(() => validateStatus({ ...base, mcp: { servers: [] } })).toThrow()
})

it('accepts goals above the old 8192 limit and returns a structured refusal above goalMaxChars (A2)', () => {
  const base = {
    type: 'job.submit', jobId: 'job_01ARZ3NDEKTSV4RRFFQ69G5FG0', fence: 1, requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA',
    context: { conversationTail: [] },
  }
  expect(() => parseRequest({ ...base, goal: 'x'.repeat(12_000) })).not.toThrow()
  expect(() => parseRequest({ ...base, goal: 'x'.repeat(32_768) })).not.toThrow()
  let error: unknown
  try { parseRequest({ ...base, goal: 'x'.repeat(32_769) }) } catch (caught) { error = caught }
  expect(error).toMatchObject({
    code: 'invalid_request',
    details: { field: 'goal', reason: 'too long', limit: 32_768 },
  })
  expect(() => parseRequest({ ...base, goal: 'x'.repeat(101) }, { goalMaxChars: 100 })).toThrow(/longer than 100/u)
})

it('accepts optional context.targets ["harness"] and rejects unknown targets (A3)', () => {
  const base = {
    type: 'job.submit', jobId: 'job_01ARZ3NDEKTSV4RRFFQ69G5FG0', fence: 1, requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA',
    goal: 'edit harness', context: { conversationTail: [], targets: ['harness'] },
  }
  expect(parseRequest(base)).toMatchObject({ context: { targets: ['harness'] } })
  expect(() => parseRequest({ ...base, context: { conversationTail: [], targets: ['other'] } })).toThrow(/harness/u)
  expect(() => parseRequest({ ...base, context: { conversationTail: [], targets: 'harness' } })).toThrow(/array/u)
})

it('accepts and forwards optional structured job context fields and routeFallback (lane w120)', () => {
  const base = {
    type: 'job.submit', jobId: 'job_01ARZ3NDEKTSV4RRFFQ69G5FG0', fence: 1, requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA',
    goal: 'review portal', route: 'free',
  }
  const parsed = parseRequest({
    ...base,
    context: {
      conversationTail: [],
      urls: ['https://portal.example/archive'],
      paths: ['/tmp/portal-demo/file.txt'],
      project: 'proj-portal', automation: 'automation:daily', workspace: '/tmp/portal-demo',
      routeFallback: true,
    },
  })
  expect(parsed).toMatchObject({
    type: 'job.submit', route: 'free',
    context: {
      urls: ['https://portal.example/archive'], paths: ['/tmp/portal-demo/file.txt'],
      project: 'proj-portal', automation: 'automation:daily', workspace: '/tmp/portal-demo', routeFallback: true,
    },
  })
  expect(() => parseRequest({ ...base, context: { conversationTail: [], urls: ['ftp://portal.example/x'] } })).toThrow(/http/u)
  expect(() => parseRequest({ ...base, context: { conversationTail: [], routeFallback: 'yes' } })).toThrow(/boolean/u)
  expect(() => parseRequest({ ...base, context: { conversationTail: [], paths: 'x' } })).toThrow(/array/u)
})
