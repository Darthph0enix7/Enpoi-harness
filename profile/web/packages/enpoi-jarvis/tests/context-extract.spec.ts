/**
 * Doc 113 §3 context extraction table per tool family (browser, fs/bash,
 * computer-use, MCP, unknown tool) and its data-driven configurability.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import {
  clearGitRootCache, DEFAULT_DOMAIN_TLDS, DEFAULT_NOTES_EXTRACTORS, extractContext, extractKnownContext, hasKnownTld,
  normalizeContextRefs, normalizeExtractors, normalizeTlds,
} from '../src/context-extract.ts'

const roots: string[] = []
afterEach(() => {
  clearGitRootCache()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const values = (entries: { kind: string; value: string }[], kind: string): string[] =>
  entries.filter(entry => entry.kind === kind).map(entry => entry.value)

it('extracts browser URL/domain from arguments and the result, plus mcp_server/tool', () => {
  const fromArgs = extractContext({
    name: 'mcp__browser__navigate',
    args: { url: 'https://Example.com/login?next=/home' },
    resultText: 'Navigated',
  })
  expect(values(fromArgs, 'url')).toEqual(['https://example.com/login?next=/home'])
  expect(values(fromArgs, 'domain')).toEqual(['example.com'])
  expect(values(fromArgs, 'mcp_server')).toEqual(['browser'])
  expect(values(fromArgs, 'tool')).toEqual(['mcp__browser__navigate'])

  const fromResult = extractContext({
    name: 'browser_click',
    args: { selector: '#submit' },
    resultText: 'Opened https://shop.example.org/cart and kept https://other.test/x',
  })
  expect(values(fromResult, 'url')).toEqual(['https://shop.example.org/cart', 'https://other.test/x'])
  expect(values(fromResult, 'domain')).toEqual(['shop.example.org', 'other.test'])
})

it('extracts absolute paths and the containing git root for fs/read/edit/bash', () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-extract-'))
  roots.push(root)
  mkdirSync(join(root, '.git'))
  mkdirSync(join(root, 'src', 'nested'), { recursive: true })
  const file = join(root, 'src', 'nested', 'app.ts')

  const read = extractContext({ name: 'read', args: { file_path: file } })
  expect(values(read, 'path')).toContain(file)
  expect(values(read, 'project')).toEqual([root])

  const bash = extractContext({
    name: 'bash',
    args: { command: `grep -n TODO ${file} && cat package.json` },
    resultText: `wrote /tmp/outside/file.txt`,
  })
  expect(values(bash, 'path')).toContain(file)
  expect(values(bash, 'path')).toContain('/tmp/outside/file.txt')
  expect(values(bash, 'project')).toEqual([root])

  const relative = extractContext({ name: 'edit', args: { file_path: 'src/app.ts' } })
  expect(values(relative, 'path')).toEqual([])
  expect(values(relative, 'project')).toEqual([])
})

it('extracts app/window for computer-use and covers unknown tools with tool + mcp_server only', () => {
  const cua = extractContext({
    name: 'mcp__cua-driver-mcp__click',
    args: { app: 'Calculator', windowTitle: 'Calculator — Standard' },
  })
  expect(values(cua, 'app')).toContain('Calculator')
  expect(values(cua, 'mcp_server')).toEqual(['cua-driver-mcp'])
  expect(values(cua, 'tool')).toEqual(['mcp__cua-driver-mcp__click'])

  const unknown = extractContext({ name: 'brand_new_tool', args: { foo: 'https://ignored.test/x', path: '/etc/hosts' } })
  expect(unknown).toEqual([{ kind: 'tool', value: 'brand_new_tool' }])

  const unknownMcp = extractContext({ name: 'mcp__new-server__do_thing', args: { x: 1 } })
  expect(unknownMcp).toEqual([
    { kind: 'tool', value: 'mcp__new-server__do_thing' },
    { kind: 'mcp_server', value: 'new-server' },
  ])
})

it('is data-driven: notes.extractors replaces/extends families without code changes', () => {
  const custom = normalizeExtractors([
    {
      family: 'tickets',
      tools: ['ticket_*'],
      fields: [
        { kind: 'topic', from: 'both', keys: ['projectKey'], value: 'regex', pattern: '[A-Z]{2,}-[0-9]+', scan: false },
        { kind: 'url', from: 'both', value: 'url', scan: true },
      ],
    },
  ])
  expect(custom).toHaveLength(1)
  const extracted = extractContext({
    name: 'ticket_update',
    args: { projectKey: 'OPS-42', note: 'see https://tracker.example/t/OPS-42' },
    extractors: custom,
  })
  expect(values(extracted, 'topic')).toEqual(['OPS-42'])
  expect(values(extracted, 'url')).toEqual(['https://tracker.example/t/OPS-42'])
  // Default browser/fs families are gone once the table is replaced, but tool remains.
  const read = extractContext({ name: 'read', args: { file_path: '/etc/hosts' }, extractors: custom })
  expect(read).toEqual([{ kind: 'tool', value: 'read' }])

  // Malformed entries are dropped individually; non-array falls back to shipped defaults.
  expect(normalizeExtractors('nope')).toEqual(normalizeExtractors(DEFAULT_NOTES_EXTRACTORS))
  expect(normalizeExtractors([{ family: 'x', tools: [], fields: [] }, { family: 'y', tools: ['t'], fields: [{ kind: '' }] }])).toEqual([])
})


it('ships data-driven defaults for app/path/mcp/automation/workflow/peer context kinds', () => {
  const mcp = extractContext({
    name: 'mcp__custom__sync',
    args: { server: 'custom', path: '/tmp/workspace/data.json', app: 'Notes' },
  })
  expect(values(mcp, 'mcp_server')).toContain('custom')
  expect(values(mcp, 'path')).toContain('/tmp/workspace/data.json')
  expect(values(mcp, 'app')).toContain('Notes')

  const automation = extractContext({
    name: 'automation_run',
    args: { automationId: 'automation:daily-digest', step: 'collect' },
  })
  expect(values(automation, 'automation')).toEqual(['automation:daily-digest'])
  expect(values(automation, 'automation_step')).toEqual(['collect'])

  const workflow = extractContext({ name: 'skill', args: { name: 'portal-login' } })
  expect(values(workflow, 'workflow')).toEqual(['portal-login'])

  const peer = extractContext({ name: 'peer_create', args: { device: 'macbook: Adam', workspace: '/Users/adam/work' } })
  expect(values(peer, 'device')).toEqual(['macbook: Adam'])
  expect(values(peer, 'workspace')).toEqual(['/Users/adam/work'])

  const app = extractContext({ name: 'app_focus', args: { appName: 'Calculator', bundleId: 'com.apple.calculator', path: '/Applications/Calculator.app' } })
  expect(values(app, 'app')).toContain('Calculator')
  expect(values(app, 'path')).toContain('/Applications/Calculator.app')
})

it('derives bounded known context from goal/context with provenance and optional structured fields', () => {
  const known = extractKnownContext({
    goal: 'Open https://portal.example/archive and inspect /tmp/demo/file.txt before filtering',
    context: {
      conversationTail: ['operator: use the portal note'],
      knowledge: 'also https://known.example/docs',
      devices: ['macbook: Adam'],
      targets: ['harness'],
      automation: 'automation:daily',
      workspace: '/tmp/demo',
      project: 'proj-portal',
      workflow: 'portal-login',
      urls: ['https://explicit.example/start'],
      paths: ['/tmp/demo/file.txt'],
    },
  })
  expect(known).toContainEqual({ kind: 'url', value: 'https://portal.example/archive', source: 'job-goal' })
  expect(known).toContainEqual({ kind: 'domain', value: 'portal.example', source: 'job-goal' })
  expect(known).toContainEqual({ kind: 'path', value: '/tmp/demo/file.txt', source: 'job-context' })
  // A path only present in the goal is tagged job-goal.
  expect(extractKnownContext({ goal: 'Inspect /tmp/goal-only/file.txt' })).toContainEqual({ kind: 'path', value: '/tmp/goal-only/file.txt', source: 'job-goal' })
  expect(known).toContainEqual({ kind: 'url', value: 'https://known.example/docs', source: 'job-context' })
  expect(known).toContainEqual({ kind: 'url', value: 'https://explicit.example/start', source: 'job-context' })
  expect(known).toContainEqual({ kind: 'device', value: 'macbook: Adam', source: 'job-context' })
  expect(known).toContainEqual({ kind: 'target', value: 'harness', source: 'job-context' })
  expect(known).toContainEqual({ kind: 'automation', value: 'automation:daily', source: 'job-context' })
  expect(known).toContainEqual({ kind: 'workspace', value: '/tmp/demo', source: 'job-context' })
  expect(known).toContainEqual({ kind: 'project', value: 'proj-portal', source: 'job-context' })
  expect(known).toContainEqual({ kind: 'workflow', value: 'portal-login', source: 'job-context' })
  // Dedupe keeps one entry per kind+value and the cap bounds the list.
  expect(new Set(known.map(entry => `${entry.kind}\u0000${entry.value}`)).size).toBe(known.length)
  expect(extractKnownContext({ goal: 'https://a.example/x', maxEntries: 2 }).length).toBeLessThanOrEqual(2)
  // Normalize optional typed context refs safely.
  expect(normalizeContextRefs([
    { kind: 'url', value: 'https://x.example', source: 'tool-result' },
    { kind: 'url', value: 'https://x.example', source: 'session' },
    { kind: '', value: 'skip' },
  ])).toEqual([{ kind: 'url', value: 'https://x.example', source: 'tool-result' }])
})


it('requires a known TLD for scanned domains so file names never match (lane w120)', () => {
  const scanned = extractContext({
    name: 'browser_click',
    args: { domain: 'foo.txt' },
    resultText: 'opened foo.txt and package.json from https://portal.example/archive',
  })
  expect(values(scanned, 'domain')).toEqual(['portal.example'])
  expect(values(scanned, 'url')).toEqual(['https://portal.example/archive'])
  const known = extractKnownContext({ goal: 'Open foo.txt and package.json on example.com' })
  expect(values(known, 'domain')).toEqual(['example.com'])
  // Data-driven: a custom TLD list (or '*') accepts other labels.
  expect(hasKnownTld('foo.txt')).toBe(false)
  expect(hasKnownTld('foo.txt', ['txt'])).toBe(true)
  expect(hasKnownTld('anything.whatever', ['*'])).toBe(true)
  expect(normalizeTlds(['.TXT', 'md', 'txt', ''])).toEqual(['txt', 'md'])
  expect(normalizeTlds(undefined)).toEqual([...DEFAULT_DOMAIN_TLDS])
  expect(values(extractKnownContext({ goal: 'open foo.txt on example.com', tlds: ['txt', 'com'] }), 'domain'))
    .toEqual(['foo.txt', 'example.com'])
  expect(values(extractContext({ name: 'browser_click', args: { domain: 'foo.txt' }, tlds: ['txt'] }), 'domain')).toEqual(['foo.txt'])
})
