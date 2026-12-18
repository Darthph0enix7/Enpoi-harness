/**
 * Doc 113 §3 context extraction table per tool family (browser, fs/bash,
 * computer-use, MCP, unknown tool) and its data-driven configurability.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import {
  clearGitRootCache, DEFAULT_NOTES_EXTRACTORS, extractContext, normalizeExtractors,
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
