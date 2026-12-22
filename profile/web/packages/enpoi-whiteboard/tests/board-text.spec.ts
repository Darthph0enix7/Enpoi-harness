import { describe, expect, it, vi } from 'vitest'
import {
  applyBoardEdit,
  boardBudgetSettings,
  estimateTokens,
  migrateLegacyWhiteboard,
  normalizeBoardStore,
  readBoardRecord,
  renderBoardInjection,
  resolveBoardBudgetTokens,
  writeBoardRecord,
} from '../src/board-text'
import { normalizeStore } from '../src/board'
import { apply as applyBoard, boardReadValue, resolvedTextBoard } from '../src/index'
import { resolveBudget, resolveContextSettings } from '@deepseek-ai/dsh-context-engine'

const ORCH = 'enpoi-orchestration'

/** In-memory settings with revision fencing over the whole orchestration document. */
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
    set document(next: Record<string, unknown>) { document = next },
    get revision() { return revision },
  }
}

type Def = {
  name: string
  execute: (args: unknown, exec?: unknown) => Promise<Record<string, unknown>>
  output?: { render?: (args: unknown, value: Record<string, unknown>) => Array<{ text: string }> }
}

/** A root session (no parent). */
function rootSession(append = vi.fn()) {
  return { id: 'sess-root', header: { cwd: '/p' }, append }
}

/** A delegated child of the root. */
function childSession(append = vi.fn()) {
  return { id: 'sess-child', header: { cwd: '/p', parentSession: 'sess-root' }, append }
}

/** Fake ctx with settings, tools, sessions, and an optional systemPrompt seam. */
function makeCtx(settings: object, sessions: Record<string, unknown> = {}, withPrompt = false, contextWindow?: number, workspaceRegistry?: unknown, subagents?: unknown) {
  const definitions = new Map<string, Def>()
  let contribution: ((assembly: { agent?: unknown }) => string) | undefined
  const ctx = {
    get: (name: string) => {
      if (name === 'settings') return settings
      if (name === 'sessions') return { get: (id: string) => sessions[id] }
      if (name === 'workspaceRegistry') return workspaceRegistry
      if (name === 'subagents') return subagents
      if (name === 'tokenMeter') {
        return { contextPressure: () => (contextWindow === undefined ? undefined : { contextWindow }) }
      }
      if (name === 'systemPrompt' && withPrompt) {
        return {
          context: (input: { text: string | ((assembly: { agent?: unknown }) => string) }) => {
            contribution = typeof input.text === 'function' ? input.text : () => input.text
            return () => {}
          },
        }
      }
      return undefined
    },
    tools: { register: (definition: Def) => { definitions.set(definition.name, definition) } },
    effect: (factory: () => unknown) => factory(),
    on: () => () => {},
  }
  return { ctx, definitions, contribution: () => contribution }
}

describe('free-form board model', () => {
  it('applies a literal edit only on a unique match', () => {
    expect(applyBoardEdit('a b a', 'a', 'x')).toMatchObject({ ok: false, reason: 'not-unique' })
    expect(applyBoardEdit('a b', 'z', 'x')).toMatchObject({ ok: false, reason: 'not-found' })
    expect(applyBoardEdit('a b', '', 'x')).toMatchObject({ ok: false, reason: 'empty-old' })
    expect(applyBoardEdit('one two three', 'two', '2')).toMatchObject({ ok: true, text: 'one 2 three' })
    expect(applyBoardEdit('one two', 'two', '')).toMatchObject({ ok: true, text: 'one ' })
  })

  it('normalizes a board store and bumps a record version per write', () => {
    const store = normalizeBoardStore({ version: 2, boards: { root: { version: 3, text: 'hi', updatedAt: 4 } } })
    expect(readBoardRecord(store, 'root')).toMatchObject({ version: 3, text: 'hi' })
    const next = writeBoardRecord(store, 'root', 'bye', 'root:root', 9)
    expect(readBoardRecord(next, 'root')).toMatchObject({ version: 4, text: 'bye', author: 'root:root' })
    expect(normalizeBoardStore({ boards: { bad: { version: 1 } } }).boards).toEqual({})
  })

  it('scales the budget by soft limit and clamps it', () => {
    const settings = boardBudgetSettings({ context: { board: { ratio: 0.01, min: 2000, max: 3000 } } })
    expect(resolveBoardBudgetTokens(100_000, settings)).toBe(2000)
    expect(resolveBoardBudgetTokens(10_000, settings)).toBe(2000)
    expect(resolveBoardBudgetTokens(1_000_000, settings)).toBe(3000)
    expect(boardBudgetSettings(undefined)).toMatchObject({ ratio: 0.05, min: 2000, max: 12_000, subagentsWrite: false })
  })

  it('renders an injection block only for non-empty text', () => {
    expect(renderBoardInjection('', 3)).toBe('')
    expect(renderBoardInjection('# Plan', 3)).toBe('### Project briefing board (v3)\n# Plan')
  })

  it('migrates legacy entries losslessly into project and session notes', () => {
    const legacy = normalizeStore({
      version: 1,
      docs: {
        global: { version: 1, entries: [{ id: 'g', kind: 'fact', text: 'global fact', version: 1, pinned: true }] },
        projects: { '/p': { version: 1, entries: [{ id: 'p', kind: 'rule', text: 'project rule', version: 1 }] } },
        sessions: { 'sess-root': { version: 1, entries: [{ id: 's', kind: 'task', text: 'session task', version: 1 }] } },
      },
    })
    const result = migrateLegacyWhiteboard(legacy, { sessionId: 'sess-root', projectId: '/p' })
    expect(result.text).toContain('## Project notes')
    expect(result.text).toContain('## Session notes')
    expect(result.text).toContain('global fact')
    expect(result.text).toContain('project rule')
    expect(result.text).toContain('session task')
    expect(result.counts).toMatchObject({ entries: 3, rendered: 3, losses: 0, projectNotes: 2, sessionNotes: 1 })
  })
})

describe('board tools', () => {
  it('reads empty, writes, and reads the text back with a version', async () => {
    const settings = makeSettings()
    const root = rootSession()
    const { ctx, definitions } = makeCtx(settings, { 'sess-root': root })
    applyBoard(ctx as never, {})
    const exec = { agent: { session: root } }

    const empty = await definitions.get('board_read')!.execute({}, exec)
    expect(empty).toMatchObject({ ok: true, text: '', version: 0 })

    const write = await definitions.get('board_write')!.execute({ text: '# Plan\n- one', baseVersion: 0 }, exec)
    expect(write).toMatchObject({ ok: true, op: 'replace', version: 1, changed: true })

    const read = await definitions.get('board_read')!.execute({}, exec)
    expect(read).toMatchObject({ ok: true, text: '# Plan\n- one', version: 1 })
  })

  it('shares one board per project so a new root session inherits it', async () => {
    const settings = makeSettings()
    const first = rootSession()
    const second = { id: 'sess-root-2', header: { cwd: '/p' }, append: vi.fn() }
    const registry = { list: () => [{ id: 'proj-1', path: '/p' }] }
    const { ctx, definitions } = makeCtx(settings, { 'sess-root': first, 'sess-root-2': second }, false, undefined, registry)
    applyBoard(ctx as never, {})
    const write = await definitions.get('board_write')!.execute({ text: '# Project', baseVersion: 0 }, { agent: { session: first } })
    expect(write).toMatchObject({ ok: true, version: 1 })
    const read = await definitions.get('board_read')!.execute({}, { agent: { session: second } })
    expect(read).toMatchObject({ ok: true, text: '# Project', version: 1 })
    expect((settings.document.board as { boards: Record<string, unknown> }).boards['proj-1']).toBeDefined()
    expect((settings.document.board as { boards: Record<string, unknown> }).boards['sess-root']).toBeUndefined()
  })

  it('migrates a pre-project root-keyed board to the project on first write', async () => {
    const settings = makeSettings({ board: { version: 1, boards: { 'sess-root': { version: 4, text: '# Old', updatedAt: 1 } } } })
    const root = rootSession()
    const registry = { list: () => [{ id: 'proj-1', path: '/p' }] }
    const { ctx, definitions } = makeCtx(settings, { 'sess-root': root }, false, undefined, registry)
    applyBoard(ctx as never, {})
    const read = await definitions.get('board_read')!.execute({}, { agent: { session: root } })
    expect(read).toMatchObject({ ok: true, text: '# Old', version: 4 })
    const write = await definitions.get('board_write')!.execute({ text: '# New', baseVersion: 4 }, { agent: { session: root } })
    expect(write).toMatchObject({ ok: true, version: 5 })
    const boards = (settings.document.board as { boards: Record<string, { text: string }> }).boards
    expect(boards['proj-1']?.text).toBe('# New')
    expect(boards['sess-root']).toBeUndefined()
  })

  it('edits with unique-match semantics and errors on 0 or >1 matches', async () => {
    const settings = makeSettings()
    const root = rootSession()
    const { ctx, definitions } = makeCtx(settings, { 'sess-root': root })
    applyBoard(ctx as never, {})
    const exec = { agent: { session: root } }
    await definitions.get('board_write')!.execute({ text: '- a\n- b\n- a', baseVersion: 0 }, exec)

    const notFound = await definitions.get('board_write')!.execute({ old: 'zzz', new: 'x', baseVersion: 1 }, exec)
    expect(notFound).toMatchObject({ ok: false, reason: 'refused' })
    expect(String(notFound.message)).toContain('not found')

    const notUnique = await definitions.get('board_write')!.execute({ old: '- a', new: '- c', baseVersion: 1 }, exec)
    expect(notUnique).toMatchObject({ ok: false, reason: 'refused' })
    expect(String(notUnique.message)).toContain('matches 2 times')

    const edited = await definitions.get('board_write')!.execute({ old: '- b', new: '- B', baseVersion: 1 }, exec)
    expect(edited).toMatchObject({ ok: true, op: 'edit', version: 2 })
    const read = await definitions.get('board_read')!.execute({}, exec)
    expect(read.text).toBe('- a\n- B\n- a')
  })

  it('returns a conflict for a stale baseVersion (two concurrent subagents)', async () => {
    const settings = makeSettings({ context: { board: { subagentsWrite: true, softTokens: 100_000 } } })
    const root = rootSession()
    const childA = childSession()
    const childB = childSession()
    const { ctx, definitions } = makeCtx(settings, { 'sess-root': root })
    applyBoard(ctx as never, {})
    const read = await definitions.get('board_read')!.execute({}, { agent: { session: childA } })
    expect(read).toMatchObject({ ok: true, version: 0 })

    const first = await definitions.get('board_write')!.execute({ text: 'A', baseVersion: 0 }, { agent: { session: childA } })
    expect(first).toMatchObject({ ok: true, version: 1 })
    const second = await definitions.get('board_write')!.execute({ text: 'B', baseVersion: 0 }, { agent: { session: childB } })
    expect(second).toMatchObject({ ok: false, reason: 'conflict', version: 1 })
    expect(String(second.message)).toContain('version 1')
  })

  it('refuses a write over budget with the current size', async () => {
    const settings = makeSettings()
    const root = rootSession()
    const { ctx, definitions } = makeCtx(settings, { 'sess-root': root })
    applyBoard(ctx as never, { budgetTokens: 5 })
    const exec = { agent: { session: root } }
    const refused = await definitions.get('board_write')!.execute({ text: 'x'.repeat(100), baseVersion: 0 }, exec)
    expect(refused).toMatchObject({ ok: false, reason: 'refused', budget: 5 })
    expect(String(refused.message)).toContain('current board is')
    expect((await definitions.get('board_read')!.execute({}, exec)).text).toBe('')
  })

  it('lets children read through to the root board', async () => {
    const settings = makeSettings()
    const root = rootSession()
    const child = childSession()
    const { ctx, definitions } = makeCtx(settings, { 'sess-root': root })
    applyBoard(ctx as never, {})
    await definitions.get('board_write')!.execute({ text: 'root state', baseVersion: 0 }, { agent: { session: root } })
    const read = await definitions.get('board_read')!.execute({}, { agent: { session: child } })
    expect(read).toMatchObject({ ok: true, text: 'root state', version: 1 })
  })

  it('denies child writes by default and allows attributed writes when configured', async () => {
    const settings = makeSettings()
    const root = rootSession()
    const child = childSession()
    const { ctx, definitions } = makeCtx(settings, { 'sess-root': root })
    applyBoard(ctx as never, {})
    const denied = await definitions.get('board_write')!.execute({ text: 'x', baseVersion: 0 }, { agent: { session: child } })
    expect(denied).toMatchObject({ ok: false, reason: 'refused' })
    expect(String(denied.message)).toContain('subagents read the board')

    settings.document = { context: { board: { subagentsWrite: true, softTokens: 100_000 } } }
    const allowed = await definitions.get('board_write')!.execute({ text: 'child note', baseVersion: 0 }, { agent: { session: child } })
    expect(allowed).toMatchObject({ ok: true, version: 1 })
    expect(root.append).toHaveBeenCalledWith(
      'context/board',
      expect.objectContaining({ version: expect.objectContaining({ author: 'subagent:sess-child', text: 'child note' }) }),
      { ignorable: true },
    )
  })

  it('migrates legacy boards on first read and reports no losses', async () => {
    const settings = makeSettings({
      whiteboard: {
        version: 1,
        docs: {
          global: { version: 1, entries: [{ id: 'g', kind: 'fact', text: 'global fact', version: 1 }] },
          projects: { '/p': { version: 1, entries: [{ id: 'p', kind: 'rule', text: 'project rule', version: 1 }] } },
          sessions: { 'sess-root': { version: 1, entries: [{ id: 's', kind: 'task', text: 'session task', version: 1 }] } },
        },
      },
    })
    const root = rootSession()
    const { ctx, definitions } = makeCtx(settings, { 'sess-root': root })
    applyBoard(ctx as never, {})
    const read = await definitions.get('board_read')!.execute({}, { agent: { session: root } })
    expect(read).toMatchObject({ ok: true, version: 1, migrated: true })
    expect(read.text).toContain('global fact')
    expect(read.text).toContain('project rule')
    expect(read.text).toContain('session task')
    expect(read.text).toContain('## Project notes')
    expect(estimateTokens(String(read.text))).toBeGreaterThan(0)
    // The migration is durable: the project board text now exists in the store,
    // so a second read is no longer a legacy render.
    const boards = (settings.document.board as { boards: Record<string, { text: string; author?: string }> }).boards
    expect(boards['session-sess-root']?.text).toContain('global fact')
    expect(boards['session-sess-root']?.author).toBe('migration')
    const again = await definitions.get('board_read')!.execute({}, { agent: { session: root } })
    expect(again).toMatchObject({ ok: true, version: 1, migrated: false })
    expect(again.text).toBe(read.text)
  })

  it('emits runtime context only when the board text changes', async () => {
    const settings = makeSettings()
    const root = rootSession()
    const { ctx, definitions, contribution } = makeCtx(settings, { 'sess-root': root }, true)
    applyBoard(ctx as never)
    const text = contribution()
    expect(text).toBeDefined()
    const assembly = { session: root }
    expect(text!(assembly)).toBe('')
    await definitions.get('board_write')!.execute({ text: '# Plan', baseVersion: 0 }, { agent: { session: root } })
    expect(text!(assembly)).toBe('### Project briefing board (v1)\n# Plan')
    const identical = await definitions.get('board_write')!.execute({ text: '# Plan', baseVersion: 1 }, { agent: { session: root } })
    expect(identical).toMatchObject({ ok: true, changed: false, op: 'unchanged', version: 1 })
    expect(text!(assembly)).toBe('### Project briefing board (v1)\n# Plan')
  })

  it('registers a project briefing provider with board + keeper + pointers', async () => {
    let provider: ((request: { session?: unknown; role?: string }) => string) | undefined
    const subagents = { setBriefingProvider: (fn: typeof provider) => { provider = fn; return () => { provider = undefined } } }
    const settings = makeSettings({
      board: { version: 1, boards: { 'proj-1': { version: 2, text: '# Briefing\nVision: one hub', updatedAt: 1 } } },
    })
    const root = {
      id: 'sess-root',
      header: { cwd: '/p' },
      append: vi.fn(),
      seq: 2,
      eventAt: (seq: number) => seq === 0 ? { type: 'state/checkpoint', data: { text: 'Goal: ship' } } : undefined,
    }
    const registry = { list: () => [{ id: 'proj-1', path: '/p' }] }
    const { ctx } = makeCtx(settings, { 'sess-root': root }, false, 64_000, registry, subagents)
    applyBoard(ctx as never, {})
    expect(provider).toBeDefined()
    const text = provider!({ session: root, role: 'explorer' })
    expect(text).toContain('## Project briefing')
    expect(text).toContain('Vision: one hub')
    expect(text).toContain('Goal: ship')
    expect(text).toContain('ctx_search')
    // role gate
    settings.document = { ...settings.document, context: { subagents: { briefingRoles: ['fixer'] } } }
    expect(provider!({ session: root, role: 'explorer' })).toBe('')
    expect(provider!({ session: root, role: 'fixer' })).toContain('Vision: one hub')
    // off switch
    settings.document = { ...settings.document, context: { subagents: { briefing: false } } }
    expect(provider!({ session: root, role: 'fixer' })).toBe('')
  })

  it('reads board and briefing settings from parameters.context with document.context as fallback', () => {
    const fromParameters = boardBudgetSettings({
      parameters: {
        context: {
          board: { ratio: 0.1, min: 1000, max: 4000, softTokens: 12_000, subagentsWrite: true },
          budget: { softRatio: 0.25 },
        },
      },
    })
    expect(fromParameters).toMatchObject({ ratio: 0.1, min: 1000, max: 4000, softTokens: 12_000, subagentsWrite: true, softRatio: 0.25 })
    // The legacy top-level location still works when parameters.context is absent.
    expect(boardBudgetSettings({ context: { board: { ratio: 0.2 }, budget: { softRatio: 0.4 } } }))
      .toMatchObject({ ratio: 0.2, softRatio: 0.4 })

    let provider: ((request: { session?: unknown; role?: string }) => string) | undefined
    const subagents = { setBriefingProvider: (fn: typeof provider) => { provider = fn; return () => { provider = undefined } } }
    const settings = makeSettings({
      board: { version: 1, boards: { 'proj-1': { version: 2, text: '# Briefing\nVision: one hub', updatedAt: 1 } } },
      parameters: { context: { subagents: { briefingRoles: ['fixer'], briefingTokens: 2048 } } },
    })
    const root = { id: 'sess-root', header: { cwd: '/p' }, append: vi.fn() }
    const registry = { list: () => [{ id: 'proj-1', path: '/p' }] }
    const { ctx } = makeCtx(settings, { 'sess-root': root }, false, 64_000, registry, subagents)
    applyBoard(ctx as never, {})
    expect(provider!({ session: root, role: 'explorer' })).toBe('')
    expect(provider!({ session: root, role: 'fixer' })).toContain('Vision: one hub')

    settings.document = {
      ...settings.document,
      parameters: { context: { subagents: { briefing: false } } },
    }
    expect(provider!({ session: root, role: 'fixer' })).toBe('')
  })

  it('suppresses root injection and child briefing live when the board group is disabled', () => {
    let provider: ((request: { session?: unknown; role?: string }) => string) | undefined
    const subagents = { setBriefingProvider: (fn: typeof provider) => { provider = fn; return () => { provider = undefined } } }
    const settings = makeSettings({
      board: { version: 1, boards: { 'proj-1': { version: 2, text: '# Briefing\nVision: one hub', updatedAt: 1 } } },
    })
    const root = { id: 'sess-root', header: { cwd: '/p' }, append: vi.fn() }
    const registry = { list: () => [{ id: 'proj-1', path: '/p' }] }
    const { ctx, contribution } = makeCtx(settings, { 'sess-root': root }, true, 64_000, registry, subagents)
    applyBoard(ctx as never, {})
    const text = contribution()
    expect(text).toBeDefined()
    const assembly = { session: root }
    expect(text!(assembly)).toContain('Vision: one hub')
    expect(provider!({ session: root, role: 'explorer' })).toContain('Vision: one hub')

    settings.document = { ...settings.document, toolGroups: { groups: { board: { enabled: false } } } }
    expect(text!(assembly)).toBe('')
    expect(provider!({ session: root, role: 'explorer' })).toBe('')

    settings.document = { ...settings.document, toolGroups: { groups: { whiteboard: { enabled: false } } } }
    expect(text!(assembly)).toBe('')
    expect(provider!({ session: root, role: 'explorer' })).toBe('')

    settings.document = { ...settings.document, toolGroups: { groups: { board: { enabled: true } } } }
    expect(text!(assembly)).toContain('Vision: one hub')
    expect(provider!({ session: root, role: 'explorer' })).toContain('Vision: one hub')

    settings.document = { ...settings.document, toolGroups: undefined }
    expect(text!(assembly)).toContain('Vision: one hub')
    expect(provider!({ session: root, role: 'explorer' })).toContain('Vision: one hub')
  })

  it('retires the legacy whiteboard_* aliases from the tool surface', () => {
    const settings = makeSettings()
    const root = rootSession()
    const { ctx, definitions } = makeCtx(settings, { 'sess-root': root })
    applyBoard(ctx as never, {})
    for (const name of ['whiteboard_read', 'whiteboard_write', 'whiteboard_pin', 'whiteboard_unpin', 'whiteboard_forget']) {
      expect(definitions.get(name), name).toBeUndefined()
    }
  })
})

describe('free-form board readers and budget', () => {
  it('reads the text board first for the Oracle derived view', () => {
    const settings = makeSettings({
      board: {
        version: 1,
        boards: { root: { version: 3, text: '# Board\n\n## Plan\n- ship it', updatedAt: 1 } },
      },
    })
    expect(resolvedTextBoard(settings, { sessionId: 'root' })).toEqual({ text: '# Board\n\n## Plan\n- ship it', version: 3 })
    expect(resolvedTextBoard(settings, { sessionId: 'child', parentSessionId: 'root' })?.version).toBe(3)
    expect(resolvedTextBoard(settings, { sessionId: 'other' })).toBeUndefined()
  })

  it('resolves the board budget through the context-engine resolver', () => {
    const settings = makeSettings({})
    const { ctx } = makeCtx(settings, { root: rootSession() }, false, 128_000)
    const identity = {
      rootId: 'root',
      rootCwd: '/p',
      projectId: 'session-root',
      projectPath: '/p',
      currentId: 'root',
      currentHeader: { cwd: '/p' },
      isChild: false,
      author: 'root:root',
    }
    const read = boardReadValue(ctx as never, identity, {})
    const expected = resolveBudget({ window: 128_000, settings: resolveContextSettings(undefined) }).board
    expect(read.budget).toBe(expected)
  })
})
