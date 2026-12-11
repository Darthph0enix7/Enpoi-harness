import { describe, it, expect, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_BUDGET_TOKENS,
  WHITEBOARD_CONTEXT_NAME,
  WHITEBOARD_CONTEXT_ORDER,
  applyStoreWrites,
  applyWrites,
  checkBudget,
  classifyPathText,
  estimateTokens,
  findEntryTarget,
  lintPaths,
  migrateLegacyStore,
  normalizeDoc,
  normalizeEntry,
  normalizeStore,
  readBoard,
  removeEntry,
  removeStoreEntry,
  renderWhiteboard,
  resolveBoard,
  setPinned,
  sweepSessionBoards,
  type WhiteboardBoard,
  type WhiteboardDoc,
  type WhiteboardEntry,
  type WhiteboardStore,
  writeBoard,
} from '../src/board'
import { apply as applyWhiteboard, resolvedBoard } from '../src/index'

/** In-memory settings service with revision fencing (conflict on a stale writer). */
function makeSettings(initialBoard?: unknown) {
  let board = initialBoard
  let revision = 1
  const mutate = vi.fn(async (_ns: string, ops: Array<{ path: string[]; value: unknown }>, expected?: number) => {
    if (expected !== undefined && expected !== revision) {
      throw Object.assign(new Error('settings conflict'), { code: 'SETTINGS_CONFLICT' })
    }
    for (const op of ops) if (op.path.join('.') === 'whiteboard') board = op.value
    revision += 1
  })
  return {
    mutate,
    get board() { return board },
    set board(next: unknown) { board = next },
    get: (ns: string) => (ns === 'enpoi-orchestration' ? { whiteboard: board } : undefined),
    describe: () => [{ ns: 'enpoi-orchestration', revision }],
  }
}

/** Production-shaped settings: describe() carries { ns, value, revision }; get() must not be needed. */
function makeDescriptorSettings(initialBoard?: unknown) {
  let board = initialBoard
  let revision = 1
  let describeCalls = 0
  const get = vi.fn((_ns: string): unknown => {
    throw new Error('descriptor settings must not read through get()')
  })
  const mutate = vi.fn(async (_ns: string, ops: Array<{ path: string[]; value: unknown }>, expected?: number) => {
    if (expected !== undefined && expected !== revision) {
      throw Object.assign(new Error('settings conflict'), { code: 'SETTINGS_CONFLICT' })
    }
    for (const op of ops) if (op.path.join('.') === 'whiteboard') board = op.value
    revision += 1
  })
  return {
    mutate,
    get,
    get board() { return board },
    set board(next: unknown) { board = next },
    describe: () => {
      describeCalls += 1
      return [{ ns: 'enpoi-orchestration', value: { whiteboard: board }, revision }]
    },
    get describeCalls() { return describeCalls },
  }
}

/** Fake ctx capturing registered tool definitions. */
function makeCtx(settings: object) {
  const definitions = new Map<string, {
    name: string
    execute: (args: unknown, exec?: unknown) => Promise<Record<string, unknown>>
    output?: {
      schema: unknown
      render?: (args: unknown, value: Record<string, unknown>) => Array<{ type: string; text: string }>
    }
  }>()
  const ctx = {
    get: (name: string) => (name === 'settings' ? settings : undefined),
    tools: { register: (definition: { name: string }) => { definitions.set(definition.name, definition as never) } },
    effect: (factory: () => unknown) => factory(),
    on: () => () => {},
  }
  return { ctx, definitions }
}

const sessionExec = { agent: { session: { id: 'sess-1', header: { cwd: '/tmp/opencode/heart-home' } } } }
const otherExec = { agent: { session: { id: 'sess-2', header: { cwd: '/tmp/opencode/heart-home' } } } }
/** A delegated child: durable parent lineage, so the board is read-only. */
const childExec = { agent: { session: { id: 'sess-child', header: { cwd: '/p', parentSession: 'sess-1' } } } }

/** A store with one entry in every layer; the session overrides by id. */
function layeredStore(): WhiteboardStore {
  return normalizeStore({
    version: 9,
    docs: {
      global: {
        version: 2,
        updatedAt: 100,
        entries: [
          { id: 'g1', kind: 'fact', text: 'global one', version: 1 },
          { id: 'g2', kind: 'fact', text: 'global two', version: 1 },
        ],
      },
      projects: {
        '/p': { version: 1, updatedAt: 200, entries: [{ id: 'p1', kind: 'rule', text: 'project one', version: 1 }] },
      },
      sessions: {
        'sess-1': {
          version: 1,
          updatedAt: 300,
          entries: [
            { id: 's1', kind: 'task', text: 'session one', version: 1 },
            { id: 'p1', kind: 'rule', text: 'session override of p1', version: 2 },
          ],
        },
      },
    },
  })
}

describe('enpoi-whiteboard board vocabulary', () => {
  it('normalizes a malformed stored value into the empty board and store', () => {
    expect(normalizeDoc(undefined)).toMatchObject({ version: 0, entries: [] })
    expect(normalizeDoc({ version: 'x', entries: [{ kind: 'bogus', text: 'x' }, { kind: 'rule', text: '' }] })).toMatchObject({ version: 0, entries: [] })
    const store = normalizeStore({ version: 'x', docs: { projects: null, sessions: 'nope' } })
    expect(store).toMatchObject({ version: 0, docs: { projects: {}, sessions: {} } })
    expect(store.docs.global).toBeUndefined()
  })

  it('migrates a legacy single board into the bucket its own scope names', () => {
    const global = normalizeStore({
      version: 4,
      scope: 'global',
      updatedAt: 11,
      entries: [{ id: 'g', kind: 'fact', text: 'global fact', version: 1 }],
    })
    expect(global.version).toBe(4)
    expect(global.docs.global?.entries[0]).toMatchObject({ id: 'g' })
    expect(global.docs.sessions).toEqual({})

    const session = normalizeStore({
      version: 2,
      scope: 'session',
      sessionId: 'sess-9',
      updatedAt: 12,
      entries: [{ id: 's', kind: 'rule', text: 'session rule', version: 1 }],
    })
    expect(session.docs.sessions['sess-9']?.entries[0]).toMatchObject({ id: 's' })
    expect(session.docs.global).toBeUndefined()

    const project = normalizeStore({
      version: 1,
      scope: 'project',
      projectId: '/p',
      updatedAt: 13,
      entries: [{ id: 'p', kind: 'rule', text: 'project rule', version: 1 }],
    })
    expect(project.docs.projects['/p']?.entries[0]).toMatchObject({ id: 'p' })

    // The new shape round-trips through the normalizer unchanged.
    const round = normalizeStore(JSON.parse(JSON.stringify(layeredStore())) as unknown)
    expect(round).toEqual(layeredStore())
  })

  it('migrates the real legacy global board into its writing session and leaves global empty', () => {
    const legacy = {
      version: 4,
      scope: 'global',
      entries: [
        {
          id: 'wb-fact-1',
          kind: 'fact',
          text: 'DeepSeek Harness GUI is running on http://127.0.0.1:3080',
          pinned: true,
          pinnedAt: 1790156322892,
          version: 1,
        },
        {
          id: 'wb-rule-1',
          kind: 'rule',
          text: 'Always run verification before claiming completion',
          pinned: false,
          pinnedAt: 0,
          version: 1,
        },
        {
          id: 'wb-task-1',
          kind: 'task',
          text: 'Demonstrate whiteboard read, write, pin, and replace operations (Completed)',
          pinned: false,
          pinnedAt: 1790156333464,
          version: 2,
        },
      ],
      updatedAt: 1790156496640,
    }
    const sessionId = 'session-297eded4-4cd1-4d61-aacc-3190bb44b09e'
    const first = migrateLegacyStore(legacy, sessionId)
    expect(first.migrated).toBe(true)
    expect(first.attributedTo).toBe(sessionId)
    expect(first.entries).toBe(3)
    expect(first.store.version).toBe(4)
    expect(first.store.docs.global).toBeUndefined()
    expect(first.store.docs.sessions[sessionId]?.entries.map((entry) => entry.id))
      .toEqual(['wb-fact-1', 'wb-rule-1', 'wb-task-1'])
    expect(first.store.docs.sessions[sessionId]?.updatedAt).toBe(1790156496640)

    // The three legacy entries resolve only in the attributed session.
    expect(resolveBoard(first.store, { sessionId }).entries).toHaveLength(3)
    expect(resolveBoard(first.store, { sessionId: 'session-other' }).entries).toHaveLength(0)
    expect(renderWhiteboard(resolveBoard(first.store, { sessionId: 'session-other' }))).toBe('')

    // Deterministic + idempotent: the migrated value is a fixed point.
    const second = migrateLegacyStore(JSON.parse(JSON.stringify(first.store)) as unknown, sessionId)
    expect(second.migrated).toBe(false)
    expect(second.store).toEqual(first.store)

    // The general rule needs no external hint: `meta.writtenBySessionId` alone suffices.
    const stamped = migrateLegacyStore({ ...legacy, meta: { writtenBySessionId: sessionId } })
    expect(stamped.attributedTo).toBe(sessionId)
    expect(stamped.store).toEqual(first.store)
    // Reads apply the same attribution without the migration call.
    expect(normalizeStore({ ...legacy, meta: { writtenBySessionId: sessionId } })).toEqual(first.store)
    // A legacy global without attribution keeps the old global behavior.
    expect(migrateLegacyStore(legacy).store.docs.global?.entries).toHaveLength(3)
  })

  it('removes one entry by id and returns it in full', () => {
    const board = normalizeStore({
      version: 2,
      scope: 'session',
      sessionId: 's',
      entries: [
        { id: 'a', kind: 'rule', text: 'keep', version: 1 },
        { id: 'b', kind: 'fact', text: 'drop me', pinned: true, pinnedAt: 5, version: 3 },
      ],
    }).docs.sessions['s']!
    const removal = removeEntry(board, 'b', 99)
    expect(removal.ok).toBe(true)
    if (!removal.ok) throw new Error('unreachable')
    expect(removal.removed).toMatchObject({ id: 'b', kind: 'fact', text: 'drop me', pinned: true, version: 3 })
    expect(removal.board.entries.map((entry) => entry.id)).toEqual(['a'])
    expect(removal.board.updatedAt).toBe(99)
    expect(removeEntry(board, 'missing', 99).ok).toBe(false)
  })

  it('sweeps session boards to the newest limit and reports what it dropped', () => {
    const store = normalizeStore({
      version: 1,
      docs: {
        sessions: {
          oldest: { version: 1, updatedAt: 10, entries: [{ id: 'a', kind: 'fact', text: 'oldest', version: 1 }] },
          middle: { version: 1, updatedAt: 20, entries: [{ id: 'b', kind: 'fact', text: 'middle', version: 1 }] },
          newest: { version: 1, updatedAt: 30, entries: [{ id: 'c', kind: 'fact', text: 'newest', version: 1 }] },
        },
      },
    })
    const swept = sweepSessionBoards(store, 2)
    expect(swept.dropped).toEqual(['oldest'])
    expect(Object.keys(swept.store.docs.sessions).sort()).toEqual(['middle', 'newest'])
    // A fixed point at or under the limit, and other buckets untouched.
    expect(sweepSessionBoards(store, 3).dropped).toEqual([])
    expect(swept.store.docs.projects).toEqual({})
  })

  it('keeps __proto__/constructor bucket ids as own data and never reads Object.prototype', () => {
    const empty = normalizeStore(undefined)
    expect(JSON.stringify(empty)).toBe('{"version":0,"docs":{"projects":{},"sessions":{}}}')
    expect(readBoard(empty, { scope: 'session', sessionId: '__proto__' })).toBeUndefined()
    expect(readBoard(empty, { scope: 'session', sessionId: 'constructor' })).toBeUndefined()
    expect(readBoard(empty, { scope: 'project', projectId: '__proto__' })).toBeUndefined()
    expect(resolveBoard(empty, { projectId: '__proto__', sessionId: 'constructor', parentSessionId: 'constructor' }).entries).toEqual([])
    expect(findEntryTarget(empty, { sessionId: '__proto__', projectId: 'constructor' }, 'toString')).toBeUndefined()

    const sessionBoard: WhiteboardBoard = {
      version: 1,
      updatedAt: 1,
      entries: [{ id: '__proto__', kind: 'fact', text: 'proto', pinned: false, pinnedAt: 0, version: 1 }],
    }
    const projectBoard: WhiteboardBoard = {
      version: 1,
      updatedAt: 2,
      entries: [{ id: 'constructor', kind: 'fact', text: 'ctor', pinned: false, pinnedAt: 0, version: 1 }],
    }
    const written = writeBoard(
      writeBoard(empty, { scope: 'session', sessionId: '__proto__' }, sessionBoard),
      { scope: 'project', projectId: 'constructor' },
      projectBoard,
    )
    expect(readBoard(written, { scope: 'session', sessionId: '__proto__' })?.entries[0]?.id).toBe('__proto__')
    expect(readBoard(written, { scope: 'project', projectId: 'constructor' })?.entries[0]?.id).toBe('constructor')
    expect(resolveBoard(written, { sessionId: '__proto__', projectId: 'constructor' }).entries.map((entry) => entry.id))
      .toEqual(['constructor', '__proto__'])
    expect(findEntryTarget(written, { sessionId: '__proto__', projectId: 'constructor' }, '__proto__'))
      .toEqual({ scope: 'session', sessionId: '__proto__' })
    expect(findEntryTarget(written, { sessionId: '__proto__', projectId: 'constructor' }, 'constructor'))
      .toEqual({ scope: 'project', projectId: 'constructor' })

    const serialized = JSON.stringify(written)
    expect(serialized).toContain('"__proto__"')
    expect(serialized).toContain('"constructor"')
    expect(JSON.stringify(JSON.parse(serialized))).toBe(serialized)
    const parsed = normalizeStore(JSON.parse(serialized))
    expect(parsed.docs.sessions['__proto__']?.entries[0]?.id).toBe('__proto__')
    expect(parsed.docs.projects['constructor']?.entries[0]?.id).toBe('constructor')
    expect(Object.hasOwn(parsed.docs.sessions, '__proto__')).toBe(true)
    expect(Object.hasOwn(parsed.docs.projects, 'constructor')).toBe(true)
    expect(Object.getPrototypeOf(parsed.docs.sessions)).toBeNull()
    expect(Object.getPrototypeOf(parsed.docs.projects)).toBeNull()
    expect(Object.getPrototypeOf({})).toBe(Object.prototype)
    expect(Object.hasOwn(Object.prototype, 'entries')).toBe(false)
  })

  it('sweeps __proto__/constructor session ids without prototype leakage', () => {
    let store = normalizeStore(undefined)
    store = writeBoard(store, { scope: 'session', sessionId: '__proto__' }, {
      version: 1,
      updatedAt: 10,
      entries: [{ id: 'p', kind: 'fact', text: 'p', pinned: false, pinnedAt: 0, version: 1 }],
    })
    store = writeBoard(store, { scope: 'session', sessionId: 'constructor' }, {
      version: 1,
      updatedAt: 20,
      entries: [{ id: 'c', kind: 'fact', text: 'c', pinned: false, pinnedAt: 0, version: 1 }],
    })
    const swept = sweepSessionBoards(store, 1)
    expect(swept.dropped).toEqual(['__proto__'])
    expect(Object.keys(swept.store.docs.sessions)).toEqual(['constructor'])
    expect(Object.hasOwn(swept.store.docs.sessions, 'constructor')).toBe(true)
    expect(Object.hasOwn(swept.store.docs.sessions, '__proto__')).toBe(false)
    expect(Object.getPrototypeOf({})).toBe(Object.prototype)
  })

  it('renders pinned first, marks stale, and keeps the injected block version-free', () => {
    const doc: WhiteboardBoard = {
      version: 4,
      updatedAt: 0,
      entries: [
        { id: 'a', kind: 'fact', text: 'plain', pinned: false, pinnedAt: 0, version: 1 },
        { id: 'b', kind: 'path', text: 'docs/x.md', pinned: true, pinnedAt: 1, version: 3, stale: true },
      ],
    }
    const rendered = renderWhiteboard(doc)
    expect(rendered.startsWith('### Pinned context\n')).toBe(true)
    // A store version is bookkeeping, not injected content: version-only writes
    // must not churn the request context.
    expect(rendered).not.toContain('(v4)')
    expect(rendered.indexOf('docs/x.md')).toBeLessThan(rendered.indexOf('plain'))
    expect(rendered).toContain('📌 [path] docs/x.md (stale)')
    // The version still renders in the freshness line for spawns/read results.
    expect(renderWhiteboard({ ...doc, version: 5 })).toBe(rendered)
  })

  it('measures the budget in code points and refuses exactly over the limit', () => {
    const budget = 10
    const doc = normalizeDoc({
      version: 1,
      entries: [{ id: 'a', kind: 'rule', text: 'x'.repeat(200), version: 1 }],
    })
    const check = checkBudget(doc, budget)
    expect(check.ok).toBe(false)
    expect(check.tokens).toBeGreaterThan(check.budget)
    // Multibyte text counts as code points, not UTF-16 units.
    expect(estimateTokens('🎯🎯🎯🎯')).toBe(1)
  })

  it('append rejects a duplicate id; replace bumps the entry version', () => {
    const base = normalizeStore({ version: 1, scope: 'global', entries: [{ id: 'a', kind: 'rule', text: 'one', version: 1 }] }).docs.global!
    const duplicate = applyWrites(base, [{ id: 'a', kind: 'rule', text: 'two' }], 'append', 5)
    expect(duplicate.ok).toBe(false)
    const replaced = applyWrites(base, [{ replaceId: 'a', kind: 'rule', text: 'two' }], 'replace', 5)
    expect(replaced.ok).toBe(true)
    if (!replaced.ok) throw new Error('unreachable')
    expect(replaced.board.entries[0]).toMatchObject({ text: 'two', version: 2 })
  })

  it('lint flags missing paths and never deletes them', () => {
    const board = normalizeStore({
      version: 2,
      scope: 'global',
      entries: [
        { id: 'a', kind: 'path', text: 'missing.md', version: 1 },
        { id: 'b', kind: 'rule', text: 'keep', version: 1 },
      ],
    }).docs.global!
    const { doc: linted, stale } = lintPaths(board, (entry) => `/root/${entry.text}`, (path) => path === '/root/keep.md', 99)
    expect(stale).toEqual(['a'])
    expect(linted.entries).toHaveLength(2)
    expect(linted.entries[0]).toMatchObject({ id: 'a', stale: true, lastValidatedAt: 99 })
    expect(linted.entries[1]!.stale).toBeUndefined()
  })

  it('classifies exactly one filesystem path and treats prose, lists, URLs, globs, and foreign absolutes as unknown', () => {
    expect(classifyPathText('docs/plan.md')).toEqual({ kind: 'path', path: 'docs/plan.md' })
    expect(classifyPathText('"docs/my plan.md"')).toEqual({ kind: 'path', path: 'docs/my plan.md' })
    expect(classifyPathText("'docs/my plan.md'")).toEqual({ kind: 'path', path: 'docs/my plan.md' })
    expect(classifyPathText('`docs/my plan.md`')).toEqual({ kind: 'path', path: 'docs/my plan.md' })
    expect(classifyPathText('/home/adam/docs/plan.md')).toEqual({ kind: 'path', path: '/home/adam/docs/plan.md', absolute: 'posix' })
    expect(classifyPathText('C:\\Users\\Adam\\plan.md')).toEqual({ kind: 'path', path: 'C:\\Users\\Adam\\plan.md', absolute: 'windows' })
    expect(classifyPathText('\\\\server\\share\\plan.md')).toMatchObject({ kind: 'path', absolute: 'windows' })
    expect(classifyPathText('docs/my plan.md')).toEqual({ kind: 'unknown', reason: 'multiple' })
    expect(classifyPathText('path plan-docs /home/a.md /home/b.md')).toEqual({ kind: 'unknown', reason: 'multiple' })
    expect(classifyPathText('see docs/a.md')).toEqual({ kind: 'unknown', reason: 'multiple' })
    expect(classifyPathText('docs/a.md\n/home/b.md')).toEqual({ kind: 'unknown', reason: 'multiline' })
    expect(classifyPathText('docs/*.md')).toEqual({ kind: 'unknown', reason: 'glob' })
    expect(classifyPathText('docs/plan[1].md')).toEqual({ kind: 'unknown', reason: 'glob' })
    expect(classifyPathText('"docs/plan[1].md"')).toMatchObject({ kind: 'path', path: 'docs/plan[1].md' })
    expect(classifyPathText('"/tmp/{x}/a.md"')).toMatchObject({ kind: 'path', path: '/tmp/{x}/a.md', absolute: 'posix' })
    expect(classifyPathText('"path?.md"')).toMatchObject({ kind: 'path', path: 'path?.md' })
    expect(classifyPathText('https://example.com/plan.md')).toEqual({ kind: 'unknown', reason: 'url' })
    expect(classifyPathText('a plain sentence')).toEqual({ kind: 'unknown', reason: 'multiple' })
    expect(classifyPathText('plan-docs')).toEqual({ kind: 'unknown', reason: 'prose' })
    expect(classifyPathText('"my notes"')).toEqual({ kind: 'unknown', reason: 'prose' })
    expect(classifyPathText('"my notes.md"')).toMatchObject({ kind: 'path', path: 'my notes.md' })
    expect(classifyPathText('')).toEqual({ kind: 'unknown', reason: 'empty' })
  })

  it('lints only exact single paths and reports mixed/foreign entries as unknown, not stale', () => {
    const board: WhiteboardBoard = {
      version: 1,
      updatedAt: 1,
      entries: [
        { id: 'posix', kind: 'path', text: '/repo/docs/plan.md', pinned: false, pinnedAt: 0, version: 1 },
        { id: 'prose', kind: 'path', text: 'path plan-docs /repo/docs/a.md /repo/docs/b.md', pinned: false, pinnedAt: 0, version: 1, stale: true, lastValidatedAt: 77 },
        { id: 'missing', kind: 'path', text: 'missing.md', pinned: false, pinnedAt: 0, version: 1 },
        { id: 'win', kind: 'path', text: 'C:\\Users\\Adam\\plan.md', pinned: false, pinnedAt: 0, version: 1, lastValidatedAt: 77 },
        { id: 'rule', kind: 'rule', text: 'not a path', pinned: false, pinnedAt: 0, version: 1 },
      ],
    }
    const { doc: linted, stale, unknown } = lintPaths(board, (_entry, path) => path, (path) => path === '/repo/docs/plan.md', 42)
    expect(stale).toEqual(['missing'])
    expect(unknown).toEqual(['prose', 'win'])
    expect(linted.entries.find((entry) => entry.id === 'prose')!.stale).toBeUndefined()
    expect(linted.entries.find((entry) => entry.id === 'prose')!.lastValidatedAt).toBeUndefined()
    expect(linted.entries.find((entry) => entry.id === 'missing')).toMatchObject({ stale: true, lastValidatedAt: 42 })
    expect(linted.entries.find((entry) => entry.id === 'win')!.stale).toBeUndefined()
    expect(linted.entries.find((entry) => entry.id === 'win')!.lastValidatedAt).toBeUndefined()
    expect(linted.entries.find((entry) => entry.id === 'rule')!.stale).toBeUndefined()
    // A Win32 host checks the Windows absolute path and treats the POSIX one as foreign.
    const win = lintPaths(board, (_entry, path) => path === 'C:\\Users\\Adam\\plan.md' ? '/present' : path, () => true, 43, 'windows')
    expect(win.stale).toEqual([])
    expect(win.unknown).toEqual(['posix', 'prose'])
  })

  it('drops a legacy false stale flag on normalize and preserves real path stale flags', () => {
    const prose = normalizeEntry({ id: 'plan-docs', kind: 'path', text: 'path plan-docs /a.md /b.md', stale: true, lastValidatedAt: 77, version: 2 })
    expect(prose).toMatchObject({ id: 'plan-docs', kind: 'path', text: 'path plan-docs /a.md /b.md' })
    expect(prose!.stale).toBeUndefined()
    expect(prose!.lastValidatedAt).toBeUndefined()
    const missing = normalizeEntry({ id: 'm', kind: 'path', text: 'definitely-missing.md', stale: true, version: 1 })
    expect(missing!.stale).toBe(true)
    // Non-path kinds never carry a stale flag from stored data.
    expect(normalizeEntry({ id: 'r', kind: 'rule', text: 'prose', stale: true, version: 1 })!.stale).toBeUndefined()
  })

  it('refuses new path text that is not exactly one path while preserving legacy values on pin-only edits', () => {
    const base = normalizeStore({ version: 1, scope: 'global', entries: [{ id: 'a', kind: 'rule', text: 'one', version: 1 }] }).docs.global!
    const prose = applyWrites(base, [{ id: 'p', kind: 'path', text: 'path plan-docs /a.md /b.md' }], 'append', 1)
    expect(prose.ok).toBe(false)
    if (prose.ok) throw new Error('unreachable')
    expect(prose.message).toContain('exactly one filesystem path')
    const glob = applyWrites(base, [{ id: 'g', kind: 'path', text: 'docs/*.md' }], 'append', 1)
    expect(glob.ok).toBe(false)
    const quoted = applyWrites(base, [{ id: 'q', kind: 'path', text: '"docs/my plan.md"' }], 'append', 1)
    expect(quoted.ok).toBe(true)
    if (!quoted.ok) throw new Error('unreachable')
    expect(quoted.changedIds).toEqual(['q'])
    // Existing mixed prose/path text is not re-judged when only the pin changes.
    const legacy: WhiteboardBoard = {
      ...base,
      entries: [{ id: 'legacy', kind: 'path', text: 'path plan-docs /a.md /b.md', pinned: false, pinnedAt: 0, version: 1 }],
    }
    const pin = applyWrites(legacy, [{ replaceId: 'legacy', kind: 'path', text: 'path plan-docs /a.md /b.md', pinned: true }], 'replace', 2)
    expect(pin.ok).toBe(true)
    if (!pin.ok) throw new Error('unreachable')
    expect(pin.changedIds).toEqual(['legacy'])
    expect(pin.board.entries[0]).toMatchObject({ pinned: true, version: 2, text: 'path plan-docs /a.md /b.md' })
  })

  it('treats an identical append or replace as a deterministic no-op', () => {
    const base = normalizeStore({ version: 1, scope: 'global', entries: [{ id: 'a', kind: 'rule', text: 'one', version: 2 }] }).docs.global!
    const append = applyWrites(base, [{ id: 'a', kind: 'rule', text: ' one ' }], 'append', 5)
    expect(append.ok).toBe(true)
    if (!append.ok) throw new Error('unreachable')
    expect(append.changedIds).toEqual([])
    expect(append.board.entries[0]).toMatchObject({ text: 'one', version: 2 })
    const replace = applyWrites(base, [{ replaceId: 'a', kind: 'rule', text: 'one', pinned: false }], 'replace', 6)
    expect(replace.ok).toBe(true)
    if (!replace.ok) throw new Error('unreachable')
    expect(replace.changedIds).toEqual([])
    expect(replace.board.entries[0]!.version).toBe(2)
    const edit = applyWrites(base, [{ replaceId: 'a', kind: 'rule', text: 'two' }], 'replace', 7)
    expect(edit.ok).toBe(true)
    if (!edit.ok) throw new Error('unreachable')
    expect(edit.changedIds).toEqual(['a'])
    expect(edit.board.entries[0]!.version).toBe(3)
    const duplicateDifferent = applyWrites(base, [{ id: 'a', kind: 'rule', text: 'two' }], 'append', 8)
    expect(duplicateDifferent.ok).toBe(false)
  })

  it('pin/unpin toggles the flag without touching text or entry version', () => {
    const board = normalizeStore({ version: 1, scope: 'global', entries: [{ id: 'a', kind: 'rule', text: 'one', version: 3 }] }).docs.global!
    const pinned = setPinned(board, 'a', true, 7)
    expect(pinned.ok).toBe(true)
    if (!pinned.ok) throw new Error('unreachable')
    expect(pinned.board.entries[0]).toMatchObject({ pinned: true, pinnedAt: 7, version: 3, text: 'one' })
    const unpinned = setPinned(pinned.board, 'a', false, 8)
    expect(unpinned.ok).toBe(true)
    if (!unpinned.ok) throw new Error('unreachable')
    expect(unpinned.board.entries[0]).toMatchObject({ pinned: false, pinnedAt: 7, version: 3 })
  })

  it('resolves global → project → session, overriding by id with per-entry provenance', () => {
    const resolved = resolveBoard(layeredStore(), { sessionId: 'sess-1', projectId: '/p' })
    expect(resolved.version).toBe(9)
    expect(resolved.scope).toBe('session')
    expect(resolved.updatedAt).toBe(300)
    const byId = new Map(resolved.entries.map((entry) => [entry.id, entry]))
    expect(byId.get('g2')).toMatchObject({ text: 'global two', scope: 'global' })
    expect(byId.get('g1')).toMatchObject({ text: 'global one', scope: 'global' })
    expect(byId.get('p1')).toMatchObject({ text: 'session override of p1', scope: 'session', version: 2 })
    expect(byId.get('s1')).toMatchObject({ text: 'session one', scope: 'session' })
    // Stable merge order: global first, later contributions appended.
    expect(resolved.entries.map((entry) => entry.id)).toEqual(['g1', 'g2', 'p1', 's1'])
  })

  it('resolves an unrelated session without the session-scoped entries', () => {
    const store = layeredStore()
    const other = resolveBoard(store, { sessionId: 'sess-2', projectId: '/p' })
    expect(other.scope).toBe('project')
    expect(other.entries.map((entry) => entry.id)).toEqual(['g1', 'g2', 'p1'])
    expect(other.entries.find((entry) => entry.id === 'p1')).toMatchObject({ text: 'project one', scope: 'project' })
    // A session with no matching project and no parent resolves global only.
    const bare = resolveBoard(store, { sessionId: 'nowhere' })
    expect(bare.entries.map((entry) => [entry.id, entry.scope])).toEqual([['g1', 'global'], ['g2', 'global']])
    expect(bare.scope).toBe('global')
  })

  it('lets a direct child inherit its parent session board', () => {
    const store = normalizeStore({
      version: 1,
      docs: { sessions: { parent: { version: 1, updatedAt: 5, entries: [{ id: 'p', kind: 'rule', text: 'parent rule', version: 1 }] } } },
    })
    const child = resolveBoard(store, { sessionId: 'child', parentSessionId: 'parent' })
    expect(child.entries).toEqual([expect.objectContaining({ id: 'p', scope: 'session' })])
    const childWithOwn = resolveBoard(normalizeStore({
      version: 2,
      docs: {
        sessions: {
          parent: { version: 1, updatedAt: 5, entries: [{ id: 'p', kind: 'rule', text: 'parent rule', version: 1 }] },
          child: { version: 1, updatedAt: 6, entries: [{ id: 'c', kind: 'rule', text: 'child rule', version: 1 }] },
        },
      },
    }), { sessionId: 'child', parentSessionId: 'parent' })
    expect(childWithOwn.entries.map((entry) => entry.id)).toEqual(['p', 'c'])
  })

  it('findEntryTarget prefers the most specific board that holds the id', () => {
    const store = layeredStore()
    const facts = { sessionId: 'sess-1', projectId: '/p' }
    expect(findEntryTarget(store, facts, 's1')).toEqual({ scope: 'session', sessionId: 'sess-1' })
    expect(findEntryTarget(store, facts, 'p1')).toEqual({ scope: 'session', sessionId: 'sess-1' })
    expect(findEntryTarget(store, { sessionId: 'sess-2', projectId: '/p' }, 'p1')).toEqual({ scope: 'project', projectId: '/p' })
    expect(findEntryTarget(store, { sessionId: 'sess-2' }, 'g1')).toEqual({ scope: 'global' })
    expect(findEntryTarget(store, { sessionId: 'sess-2' }, 'nope')).toBeUndefined()
  })

  it('applies a store write to one bucket and bumps that board and the store version', () => {
    const store = layeredStore()
    const applied = applyStoreWrites(store, { scope: 'session', sessionId: 'sess-1' }, [{ id: 'new', kind: 'fact', text: 'added' }], 'append', 42)
    expect(applied.ok).toBe(true)
    if (!applied.ok) throw new Error('unreachable')
    const board = applied.store.docs.sessions['sess-1']!
    expect(board.version).toBe(2)
    expect(board.updatedAt).toBe(42)
    expect(board.entries.map((entry) => entry.id)).toEqual(['s1', 'p1', 'new'])
    // Other buckets are untouched copies.
    expect(applied.store.docs.global?.entries).toHaveLength(2)
    expect(applied.store.docs.projects['/p']?.version).toBe(1)
  })
})

/** Minimal JSON-Schema check for the declared tool output contracts. */
function assertSchema(schema: unknown, value: unknown, path: string): void {
  const node = schema as {
    type?: string
    properties?: Record<string, unknown>
    additionalProperties?: boolean
    required?: string[]
    items?: unknown
  } | undefined
  if (node === undefined) throw new Error(`${path}: missing schema`)
  if (node.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${path}: expected object`)
    const record = value as Record<string, unknown>
    for (const [key, entry] of Object.entries(record)) {
      const property = node.properties?.[key]
      if (property === undefined) {
        if (node.additionalProperties === false) throw new Error(`${path}.${key} is not a declared property`)
        continue
      }
      assertSchema(property, entry, `${path}.${key}`)
    }
    for (const key of node.required ?? []) {
      if (!(key in record)) throw new Error(`${path}.${key} is required`)
    }
    return
  }
  if (node.type === 'array') {
    if (!Array.isArray(value)) throw new Error(`${path}: expected array`)
    for (const entry of value) assertSchema(node.items, entry, path)
    return
  }
  if (node.type === 'boolean' && typeof value !== 'boolean') throw new Error(`${path}: expected boolean`)
  if (node.type === 'number' && typeof value !== 'number') throw new Error(`${path}: expected number`)
  if (node.type === 'string' && typeof value !== 'string') throw new Error(`${path}: expected string`)
}
