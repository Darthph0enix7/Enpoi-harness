/**
 * Output-schema conformance for every whiteboard tool result.
 *
 * `board_read` shipped `updatedAt` and `author` in its canonical value while
 * the closed output schema (`additionalProperties: false`) did not declare
 * them, so every live call failed the runtime's output gate with
 * `INVALID_TOOL_OUTPUT`. This suite runs each tool's REAL execute() result
 * through the shipped runtime validator for every success and refusal shape.
 */
import { describe, expect, it, vi } from 'vitest'
import { apply as applyBoard } from '../src/index'
import {
  exerciseToolOutput,
  outputViolations,
  validateRegisteredToolOutputs,
  type OutputContractTool,
} from '../../../tests/tool-output-schema'

const ORCH = 'enpoi-orchestration'

function makeSettings(initial: Record<string, unknown> = {}) {
  let document: Record<string, unknown> = structuredClone(initial)
  let revision = 1
  const mutate = vi.fn(async (ns: string, ops: Array<{ path: string[]; value: unknown }>, expected?: number) => {
    if (ns !== ORCH) throw new Error(`unexpected namespace ${ns}`)
    if (expected !== undefined && expected !== revision) {
      throw Object.assign(new Error('settings conflict'), { code: 'SETTINGS_CONFLICT' })
    }
    for (const op of ops) document = { ...document, [op.path.join('.')]: op.value }
    revision += 1
  })
  return {
    mutate,
    get: (ns: string) => (ns === ORCH ? document : undefined),
    describe: () => [{ ns: ORCH, value: document, revision }],
    get document() { return document },
  }
}

function harness(settings: unknown, sessions: Record<string, unknown>, config: Record<string, unknown> = {}) {
  const definitions = new Map<string, OutputContractTool & { execute(args: unknown, exec?: unknown): Promise<unknown> }>()
  const ctx = {
    get: (name: string) => {
      if (name === 'settings') return settings
      if (name === 'sessions') return { get: (id: string) => sessions[id] }
      if (name === 'workspaceRegistry') return undefined
      if (name === 'tokenMeter') return { contextPressure: () => undefined }
      return undefined
    },
    tools: {
      register: (definition: OutputContractTool & { execute(args: unknown, exec?: unknown): Promise<unknown> }) => {
        definitions.set(definition.name, definition)
        return () => { definitions.delete(definition.name) }
      },
    },
    effect: (factory: () => unknown) => factory(),
    on: () => () => {},
  }
  applyBoard(ctx as never, config)
  return { ctx, definitions }
}

const root = () => ({ id: 'sess-root', header: { cwd: '/p' }, append: vi.fn() })
const child = () => ({ id: 'sess-child', header: { cwd: '/p', parentSession: 'sess-root' }, append: vi.fn() })
const execFor = (session: unknown) => ({ agent: { session } })

describe('whiteboard tool output schemas', () => {
  it('validates every registered whiteboard tool result against the shipped output gate', async () => {
    const settings = makeSettings({
      board: {
        version: 2,
        boards: { 'session-sess-root': { version: 3, text: '# Board\nVision: one hub', updatedAt: 1700000000000, author: 'root:sess-root' } },
      },
      whiteboard: {
        version: 1,
        docs: {
          global: { version: 1, entries: [{ id: 'g', kind: 'fact', text: 'global fact', version: 1, pinned: true }] },
        },
      },
    })
    const rootSession = root()
    const childSession = child()
    const { definitions } = harness(settings, { 'sess-root': rootSession, 'sess-child': childSession })
    const tools = [...definitions.values()]
    expect(tools.map(tool => tool.name).sort()).toEqual(['board_read', 'board_write'])

    const rootExec = execFor(rootSession)
    const childExec = execFor(childSession)
    await validateRegisteredToolOutputs(tools, {
      board_read: [
        { label: 'root stored board (updatedAt + author)', args: {}, exec: rootExec },
        { label: 'child reads root board', args: {}, exec: childExec },
        { label: 'no session header error', args: {}, exec: {} },
      ],
      board_write: [
        { label: 'replace', args: { text: '# Board\nVision: one hub v4', baseVersion: 3 }, exec: rootExec },
        { label: 'unchanged', args: { text: '# Board\nVision: one hub v4', baseVersion: 4 }, exec: rootExec },
        { label: 'literal edit', args: { old: 'v4', new: 'v5', baseVersion: 4 }, exec: rootExec },
        { label: 'conflict', args: { text: 'stale', baseVersion: 1 }, exec: rootExec },
        { label: 'missing baseVersion', args: { text: 'x' }, exec: rootExec },
        { label: 'child refused', args: { text: 'child write', baseVersion: 5 }, exec: childExec },
        { label: 'no session refused', args: { text: 'x', baseVersion: 0 }, exec: {} },
      ],
    })

    // The exact live regression: a migrated legacy board lands with updatedAt
    // and author on the read value and must still pass the closed schema.
    const legacySettings = makeSettings({
      whiteboard: {
        version: 1,
        docs: { global: { version: 1, entries: [{ id: 'g', kind: 'fact', text: 'global fact', version: 1 }] } },
      },
    })
    const legacyRoot = root()
    const legacy = harness(legacySettings, { 'sess-root': legacyRoot })
    const read = await exerciseToolOutput(legacy.definitions.get('board_read')!, {}, execFor(legacyRoot), 'migrated legacy board')
    expect(read).toMatchObject({ ok: true, migrated: true, version: 1 })
    expect(typeof (read as { updatedAt?: unknown }).updatedAt).toBe('number')
    expect((read as { author?: unknown }).author).toBe('migration')

    // The pre-fix schema is rejected on the same real value, proving the gate
    // is live rather than a vacuous expectation.
    const staleSchema = {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean' as const },
        text: { type: 'string' as const },
        version: { type: 'number' as const },
        tokens: { type: 'number' as const },
        budget: { type: 'number' as const },
        overBudget: { type: 'boolean' as const },
        migrated: { type: 'boolean' as const },
      },
      required: ['ok', 'text', 'version', 'tokens', 'budget', 'overBudget', 'migrated'],
    }
    expect(outputViolations({ output: { schema: staleSchema, render: () => [] } }, read).length).toBeGreaterThan(0)

    // Over-budget refusal shape also conforms.
    const small = harness(makeSettings({}), { 'sess-root': legacyRoot }, { budgetTokens: 5 })
    await exerciseToolOutput(small.definitions.get('board_write')!, { text: 'x'.repeat(100), baseVersion: 0 }, execFor(legacyRoot), 'over budget')

    // No settings service: refusal is still schema-valid.
    const noSettings = harness(undefined, { 'sess-root': legacyRoot })
    await exerciseToolOutput(noSettings.definitions.get('board_read')!, {}, execFor(legacyRoot), 'read without settings')
    await exerciseToolOutput(noSettings.definitions.get('board_write')!, { text: 'x', baseVersion: 0 }, execFor(legacyRoot), 'write without settings')
  })
})
