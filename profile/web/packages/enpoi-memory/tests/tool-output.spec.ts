/**
 * Output-schema conformance for every enpoi-memory tool result.
 *
 * Runs each registered tool's REAL execute() result through the shipped runtime
 * validator (closed schemas reject undeclared keys) and its renderer.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { openMemoryDb } from '../src/db'
import { makePipeline } from '../src/pipeline'
import { registerMemoryTools } from '../src/tools'
import {
  exerciseToolOutput,
  validateRegisteredToolOutputs,
  type OutputContractTool,
} from '../../../tests/tool-output-schema'

type Registered = OutputContractTool & { execute(args: unknown, exec?: unknown): Promise<unknown> }

let db: DatabaseSync

beforeEach(() => {
  const m = require('node:os').tmpdir()
  process.env.DSH_MEMORY_DB = `${m}/enpoi-mem-out-${Date.now()}-${Math.random().toString(16).slice(2)}.db`
  db = openMemoryDb()
})

afterEach(() => {
  db.close()
  try { require('node:fs').unlinkSync(process.env.DSH_MEMORY_DB ?? '') } catch { /* ok */ }
  delete process.env.DSH_MEMORY_DB
})

function captureTools(parameters?: unknown): Registered[] {
  const tools: Registered[] = []
  const ctx = {
    tools: { register: (definition: Registered) => void tools.push(definition) },
    ...parameters === undefined ? {} : {
      get: (ns: string) => ns === 'settings' ? { get: () => ({ parameters }) } : undefined,
    },
  }
  registerMemoryTools(ctx as never, db, makePipeline(db, { factMaxChars: 8_000 }))
  return tools
}

const rootExec = (cwd = '/work/a') => ({
  agent: { session: { id: 'session-1', header: { cwd } } },
  signal: new AbortController().signal,
})

describe('enpoi-memory tool output schemas', () => {
  it('validates every registered memory tool result against the shipped output gate', async () => {
    const pipeline = makePipeline(db, { factMaxChars: 8_000 })
    const [row] = await pipeline.intake([
      { fact: 'rich decision about the archive bucket\n\nrationale and evidence path /work/a/docs/design.md', category: 'ARCHITECTURE' },
    ], { origin: 'orchestrator', trust: 'operator' })
    const tentative = await pipeline.intake([
      { fact: 'tentative memory fact awaiting confirmation', category: 'PROJECT' },
    ], { origin: 'keeper', trust: 'untrusted_external' })
    const tools = captureTools({ memory: { retrieverTopK: 20, retrieverCharBudget: 20_000, retrieverItemChars: 4_000 } })
    expect(tools.map(tool => tool.name).sort()).toEqual([
      'memory_confirm', 'memory_get', 'memory_rescind', 'memory_save', 'memory_search',
    ])

    const exec = rootExec()
    await validateRegisteredToolOutputs(tools, {
      memory_save: [
        { label: 'saved', args: { fact: 'the archive bucket lives in eu-central-3 with rationale', category: 'PROJECT' }, exec },
        { label: 'secret refused', args: { fact: 'the key is sk-TESTONLY-DO-NOT-USE-0000000000000000', category: 'CONFIG_VALUES' }, exec },
      ],
      memory_search: [
        { label: 'hits', args: { query: 'archive bucket decision' }, exec },
        { label: 'no hits', args: { query: 'zzzz-no-match-token' }, exec },
      ],
      memory_get: [
        { label: 'batch with missing', args: { ids: [row!.id, 'claim-missing'] }, exec },
        { label: 'empty ids', args: { ids: [] }, exec },
      ],
      memory_confirm: [
        { label: 'unknown', args: { id: 'claim-missing' }, exec },
        { label: 'tentative', args: { id: tentative[0]!.id }, exec },
      ],
      memory_rescind: [
        { label: 'rescind', args: { id: row!.id, reason: 'schema check' }, exec },
        { label: 'unknown', args: { id: 'claim-missing' }, exec },
      ],
    })
  })

  it('truncated memory_search excerpts conform and expand through memory_get', async () => {
    const pipeline = makePipeline(db)
    const long = 'Long rich fact about the peer pairing protocol. '.repeat(40).trim()
    const [row] = await pipeline.intake([{ fact: long, category: 'ARCHITECTURE' }], { origin: 'orchestrator', trust: 'operator' })
    const tools = captureTools({ memory: { retrieverTopK: 10, retrieverCharBudget: 20_000, retrieverItemChars: 300 } })
    const search = tools.find(tool => tool.name === 'memory_search')!
    const get = tools.find(tool => tool.name === 'memory_get')!

    const result = await exerciseToolOutput(search, { query: 'peer pairing protocol' }, rootExec(), 'truncated excerpt') as {
      facts: Array<{ id: string; fact: string }>
    }
    expect(result.facts[0]!.fact).toContain(`[truncated, expand with memory_get id=${row!.id}]`)

    const expanded = await exerciseToolOutput(get, { ids: [row!.id] }, rootExec(), 'expanded fact') as {
      facts: Array<{ fact: string }>
    }
    expect(expanded.facts[0]!.fact).toBe(long)
  })
})
