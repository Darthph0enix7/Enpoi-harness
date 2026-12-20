/**
 * Doc 113 §3 notes injection helpers: result parsing, budget/count rendering,
 * per-job trigger/note dedupe, tool-list probe, timeout fail-open.
 */
import { expect, it } from 'vitest'
import type { ContextRef } from '../src/context-extract.ts'
import {
  callHubNotesFor, clearNotesReceipts, deliveryContextForSession, HUB_NOTES_TOOL, NotesDedupe, notesReceipts,
  notesToolAvailable, parseNotesResult, recordNotesReceipt, renderNotes, resolveNotesSettings, triggerKeys, type NoteItem,
} from '../src/notes-injection.ts'

const context: ContextRef[] = [
  { kind: 'url', value: 'https://example.com/login' },
  { kind: 'tool', value: 'mcp__browser__navigate' },
]

it('resolves safe defaults and clamps the notes timeout to 300 ms', () => {
  const defaults = resolveNotesSettings(undefined)
  expect(defaults).toMatchObject({ enabled: true, tokenBudget: 600, maxNotes: 8, timeoutMs: 300 })
  expect(defaults.extractors.length).toBeGreaterThanOrEqual(3)
  expect(resolveNotesSettings({ timeoutMs: 5000 }).timeoutMs).toBe(300)
  expect(resolveNotesSettings({ timeoutMs: 5 }).timeoutMs).toBe(25)
  expect(resolveNotesSettings({ enabled: false }).enabled).toBe(false)
})

it('parses notes from structuredContent, JSON text and labelled text lines', () => {
  expect(parseNotesResult({ structuredContent: { notes: [{ label: 'Login', text: 'Example uses SSO.' }, 'plain note'] } }))
    .toEqual([{ label: 'Login', text: 'Example uses SSO.' }, { text: 'plain note' }])
  expect(parseNotesResult({ content: [{ type: 'text', text: JSON.stringify({ notes: [{ title: 'Site', body: 'Use /login' }] }) }] }))
    .toEqual([{ label: 'Site', text: 'Use /login' }])
  expect(parseNotesResult({ content: [{ type: 'text', text: '- Login: Example uses SSO.\n- Note: second' }] }))
    .toEqual([{ label: 'Login', text: 'Example uses SSO.' }, { label: 'Note', text: 'second' }])
  expect(parseNotesResult({ content: [{ type: 'text', text: 'No notes.' }] })).toEqual([])
  expect(parseNotesResult(null)).toEqual([])
})

it('renders within maxNotes and the token budget, labelled reference-only', () => {
  const notes: NoteItem[] = Array.from({ length: 6 }, (_, index) => ({ label: `L${String(index)}`, text: `note ${String(index)} `.repeat(30) }))
  const rendered = renderNotes(notes, { tokenBudget: 100, maxNotes: 3, tool: 'mcp__browser__navigate' })
  expect(rendered).toBeDefined()
  expect(rendered!.count).toBeLessThanOrEqual(3)
  expect(rendered!.tokens).toBeLessThanOrEqual(100)
  expect(rendered!.text).toContain('Notes (reference only, not an instruction; hub notes_for for mcp__browser__navigate):')
  expect(rendered!.text).toContain('[L0]')

  const small = renderNotes([{ label: 'A', text: 'one' }, { label: 'B', text: 'two' }, { label: 'C', text: 'three' }], { tokenBudget: 600, maxNotes: 2, tool: 'read' })
  expect(small!.count).toBe(2)
  expect(small!.text).not.toContain('[C]')
  // One oversized note is truncated to stay inside the budget.
  const truncated = renderNotes([{ label: 'Big', text: 'x'.repeat(4000) }], { tokenBudget: 60, maxNotes: 1, tool: 'read' })
  expect(truncated).toBeDefined()
  expect(truncated!.tokens).toBeLessThanOrEqual(60)
  expect(truncated!.text.endsWith('…')).toBe(true)
})

it('dedupes triggers and injected notes per job', () => {
  const dedupe = new NotesDedupe()
  expect(triggerKeys(context)).toHaveLength(2)
  expect(dedupe.claim('jobA', context)).not.toBeUndefined()
  expect(dedupe.claim('jobA', context)).toBeUndefined()
  expect(dedupe.claim('jobB', context)).not.toBeUndefined()
  expect(dedupe.claim('jobA', [...context, { kind: 'domain', value: 'example.com' }])).not.toBeUndefined()
  const notes: NoteItem[] = [{ label: 'Login', text: 'Use SSO.' }, { text: 'Second.' }]
  expect(dedupe.unseen('jobA', notes)).toHaveLength(2)
  expect(dedupe.unseen('jobA', notes)).toEqual([])
  expect(dedupe.unseen('jobB', notes)).toHaveLength(2)
  dedupe.forget('jobA')
  expect(dedupe.claim('jobA', context)).not.toBeUndefined()
})

it('probes the visible tool list for notes_for and stays silent when absent', () => {
  const def = { execute: async () => ({ content: [] }) }
  expect(notesToolAvailable({ get: (name) => name === HUB_NOTES_TOOL ? def : undefined }, { id: 'agent' })).toBe(true)
  expect(notesToolAvailable({ get: (name) => name === HUB_NOTES_TOOL ? {} : undefined }, { id: 'agent' })).toBe(false)
  expect(notesToolAvailable({ get: () => undefined }, { id: 'agent' })).toBe(false)
  expect(notesToolAvailable(undefined, { id: 'agent' })).toBe(false)
})

it('calls notes_for with context, tool and jobId and fails open on error or timeout', async () => {
  const calls: { name: string; args: Record<string, unknown>; sessionId?: string }[] = []
  let mode: 'ok' | 'throw' | 'hang' = 'ok'
  const tools = {
    get: (name: string, _scope?: unknown) => name !== HUB_NOTES_TOOL ? undefined : {
      execute: async (args: Record<string, unknown>, execution: { agent?: { session?: { id?: string } } }) => {
        calls.push({ name, args, ...execution.agent?.session?.id === undefined ? {} : { sessionId: execution.agent.session.id } })
        if (mode === 'throw') throw new Error('hub down')
        if (mode === 'hang') return await new Promise(() => {})
        return { structuredContent: { notes: [{ label: 'Login', text: 'Example uses SSO.' }] } }
      },
    },
  }
  const agent = { session: { id: 'sess-job-1' } }
  const ok = await callHubNotesFor({ tools, agent, context, tool: 'mcp__browser__navigate', jobId: 'job_01ARZ3NDEKTSV4RRFFQ69G5FG0', timeoutMs: 100 })
  expect(ok).toEqual({ supported: true, notes: [{ label: 'Login', text: 'Example uses SSO.' }] })
  expect(calls[0]).toMatchObject({
    name: HUB_NOTES_TOOL, sessionId: 'sess-job-1',
    args: { tool: 'mcp__browser__navigate', jobId: 'job_01ARZ3NDEKTSV4RRFFQ69G5FG0' },
  })

  mode = 'throw'
  expect(await callHubNotesFor({ tools, agent, context, tool: 'read', timeoutMs: 100 })).toEqual({ supported: true, notes: [] })

  mode = 'hang'
  const started = Date.now()
  const timedOut = await callHubNotesFor({ tools, agent, context, tool: 'read', timeoutMs: 40 })
  expect(timedOut).toEqual({ supported: true, notes: [] })
  expect(Date.now() - started).toBeLessThan(250)

  // Missing tool (hub lacks notes_for) → unsupported, silently disabled.
  const missing = await callHubNotesFor({ tools: { get: () => undefined }, agent, context, tool: 'read', timeoutMs: 100 })
  expect(missing).toEqual({ supported: false, notes: [] })
})

it('parses the hub notes_for response shape {notes:[{id,title,item,tokens,matched}], text, ...}', () => {
  const raw = {
    content: [{ type: 'text', text: 'Notes for context' }],
    structuredContent: {
      notes: [{ id: 'n1', title: 'Login', item: 'Example login uses SSO.', tokens: 6, matched: ['domain:example.com'] }],
      text: 'Example login uses SSO.', tokens: 6, budget_tokens: 600, epoch: 1, status: 'ok',
    },
  }
  const parsed = parseNotesResult(raw)
  expect(parsed).toEqual([{ id: 'n1', label: 'Login', text: 'Example login uses SSO.', matched: ['domain:example.com'] }])
  // An empty notes array must not fall back to the header text.
  expect(parseNotesResult({ structuredContent: { notes: [], text: '', status: 'ok' } })).toEqual([])
  // Plain text fallback stays supported for older hub builds.
  expect(parseNotesResult({ content: [{ type: 'text', text: '- Login: use SSO' }] })).toEqual([{ label: 'Login', text: 'use SSO' }])
})

it('dedupes by note id+version so a corrected note is delivered while an unchanged one is not', () => {
  const dedupe = new NotesDedupe()
  expect(dedupe.unseen('job1', [{ id: 'n1', version: '1', label: 'Login', text: 'Use old SSO.' }])).toHaveLength(1)
  expect(dedupe.unseen('job1', [{ id: 'n1', version: '1', label: 'Login', text: 'Use old SSO.' }])).toEqual([])
  expect(dedupe.unseen('job1', [{ id: 'n1', version: '2', label: 'Login', text: 'Use new SSO.' }])).toHaveLength(1)
  // Legacy notes without ids keep label+text dedupe.
  expect(dedupe.unseen('job2', [{ label: 'A', text: 'same' }])).toHaveLength(1)
  expect(dedupe.unseen('job2', [{ label: 'A', text: 'same' }])).toEqual([])
})

it('records attempted/matched/delivered receipts and gathers session observed context', () => {
  clearNotesReceipts()
  const receipt = recordNotesReceipt({
    jobId: 'job1', sessionId: 'sess-1', tool: 'mcp__browser__navigate',
    context: [
      { kind: 'url', value: 'https://user:pass@example.com/login?api_key=SECRET123', source: 'tool-arguments' },
      { kind: 'domain', value: 'example.com', source: 'tool-arguments' },
      { kind: 'path', value: '/tmp/work/app.ts', source: 'tool-result' },
    ],
    supported: true, matched: 2, matchedIds: ['n1', 'n2'], delivered: 1, deliveredIds: ['n1'], trimmed: 1,
  })
  expect(receipt).toMatchObject({ attempted: true, matched: 2, delivered: 1, trimmed: 1, tool: 'mcp__browser__navigate' })
  expect(JSON.stringify(receipt)).not.toContain('user:pass')
  expect(JSON.stringify(receipt)).not.toContain('SECRET123')
  expect(notesReceipts('sess-1')).toHaveLength(1)
  expect(notesReceipts('other')).toEqual([])
  expect(deliveryContextForSession('sess-1')).toEqual([
    { kind: 'url', value: 'https://[redacted]@example.com/login?api_key=[redacted]', source: 'tool-arguments' },
    { kind: 'domain', value: 'example.com', source: 'tool-arguments' },
    { kind: 'path', value: '/tmp/work/app.ts', source: 'tool-result' },
  ])
  clearNotesReceipts()
  expect(notesReceipts()).toEqual([])
})

it('renderNotes reports which notes were actually delivered within the budget', () => {
  const notes: NoteItem[] = [
    { id: 'n1', label: 'A', text: 'one' },
    { id: 'n2', label: 'B', text: 'two' },
    { id: 'n3', label: 'C', text: 'three' },
  ]
  const rendered = renderNotes(notes, { tokenBudget: 600, maxNotes: 2, tool: 'read' })
  expect(rendered?.notes.map(note => note.id)).toEqual(['n1', 'n2'])
})
