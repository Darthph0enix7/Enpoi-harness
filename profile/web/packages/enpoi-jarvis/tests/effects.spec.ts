/** Effects classification (doc 115 §2): read-only shell parser, tool classes, declaration trust and settings. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { WorkerCore } from '../src/core.ts'
import {
  classifyShellCommand, classifyToolCall, DEFAULT_READ_ONLY_COMMANDS, parseDeclaredEffect, WRITE_CLASS_TOOLS,
} from '../src/effects.ts'
import { JarvisMemory } from '../src/memory.ts'
import type { PluginEvent } from '../src/protocol/types.ts'
import { StateStore } from '../src/state.ts'
import { FakeExecutor } from './fake-executor.ts'
import { jid, rid } from './ids.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const context = { conversationTail: [] as string[] }
const waitFor = async (events: PluginEvent[], predicate: (event: PluginEvent) => boolean): Promise<PluginEvent> => {
  const deadline = Date.now() + 3000
  for (;;) {
    const found = events.find(predicate)
    if (found !== undefined) return found
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

it('parses conservative read-only shell commands and rejects any write syntax', () => {
  for (const command of [
    'ls -la', 'du -sh .', 'df -h', 'cat README.md', 'head -n 5 a', 'tail -n 5 a',
    'find . -name "*.md"', 'grep -rn foo .', 'rg pattern src', 'stat file', 'wc -l *.ts',
    'file a', 'which node', 'echo hello', 'pwd', 'date -u', 'git status', 'git log --oneline -5',
    'git diff HEAD~1', 'git show HEAD', 'ps aux', 'free -m', 'uptime',
    'ls | grep foo | wc -l', 'ls && du -sh .', 'cat a || cat b',
    'sed -n "1,10p" file', 'LC_ALL=C ls',
  ]) {
    expect(classifyShellCommand(command).readOnly, command).toBe(true)
  }
  for (const command of [
    '', 'rm -rf x', 'touch x', 'ls > out', 'ls >> out', 'cat a 2> err', 'ls | tee out',
    'sed -i s/a/b/ f', 'sed -i.bak s/a/b/ f', "sed 's/a/b/w out' f",
    'find . -delete', 'find . -exec rm {} \\;', 'find . -execdir echo {} +', 'find . -ok rm {} \\;',
    'git push', 'git commit -m x', 'git diff --output=patch', 'date -s "2020-01-01"',
    'ls; echo $(rm x)', 'echo `touch x`', 'ls &', '(ls)', 'ls $(pwd)', 'unknowncmd --x',
    'ls <<< x', 'xargs rm', 'env rm x', 'echo "unterminated',
  ]) {
    expect(classifyShellCommand(command).readOnly, command).toBe(false)
  }
  expect(classifyShellCommand('jq . file').readOnly).toBe(false)
  expect(classifyShellCommand('jq . file', [...DEFAULT_READ_ONLY_COMMANDS, 'jq']).readOnly).toBe(true)
})

it('classifies read-only tools, MCP readOnlyHint, script declarations and write-class tools', () => {
  expect(classifyToolCall({ name: 'read' }).writeClass).toBe(false)
  expect(classifyToolCall({ name: 'mcp__hub__search' }).writeClass).toBe(true)
  expect(classifyToolCall({ name: 'mcp__hub__search', readOnlyHint: true }).writeClass).toBe(false)
  expect(classifyToolCall({ name: 'jarvis_echo_note' }).writeClass).toBe(true)
  expect(classifyToolCall({ name: 'jarvis_echo_note', readOnlyHint: true }).writeClass).toBe(false)
  for (const name of ['edit', 'write', 'apply_patch', 'mkdir', 'rm', 'jarvis_skill_write', 'jarvis_role_save', 'memory_save']) {
    expect(classifyToolCall({ name }).writeClass, name).toBe(true)
  }
  for (const name of WRITE_CLASS_TOOLS) {
    expect(classifyToolCall({ name }).writeClass, name).toBe(true)
  }
  expect(classifyToolCall({ name: 'bash', arguments: { command: 'ls -la' } }).writeClass).toBe(false)
  expect(classifyToolCall({ name: 'bash', arguments: JSON.stringify({ command: 'du -sh .' }) }).writeClass).toBe(false)
  expect(classifyToolCall({ name: 'bash', arguments: { command: 'touch x' } }).writeClass).toBe(true)
  expect(classifyToolCall({ name: 'bash' }).writeClass).toBe(true)
  expect(classifyToolCall({ name: 'bash', arguments: { command: 'jq . f' } }).writeClass).toBe(true)
  expect(classifyToolCall({ name: 'bash', arguments: { command: 'jq . f' } }, { readOnlyCommands: ['jq'] }).writeClass).toBe(false)
})

it('parses explicit model effect declarations', () => {
  expect(parseDeclaredEffect('Nothing was modified. effects: none')).toBe('none')
  expect(parseDeclaredEffect('{"effects":"applied"}')).toBe('applied')
  expect(parseDeclaredEffect('effects = unknown')).toBe('unknown')
  expect(parseDeclaredEffect('no declaration here')).toBeUndefined()
})

it('reports effects none for read-only bash, unknown for write-class, and honors a declaration only without a write call', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-effects-'))
  roots.push(root)
  const state = new StateStore(join(root, 'state.json'))
  const memory = new JarvisMemory(join(root, 'memory.db'))
  const executor = new FakeExecutor()
  const core = new WorkerCore({
    state, memory, executor, pluginVersion: '0.1.0',
    settings: () => ({
      defaultTokens: 0, defaultWallMs: 0, defaultToolCalls: 0, maxTokens: 0, maxWallMs: 0, maxToolCalls: 0,
      askTimeoutMs: 500, debug: true, orchestratorRoute: 'test/model', subagentsRoute: 'inherit',
      readOnlyCommands: [...DEFAULT_READ_ONLY_COMMANDS],
    }),
  })
  executor.hooks = core.hooks
  const events: PluginEvent[] = []
  core.subscribe(event => { events.push(event) })
  await core.start()

  // Read-only bash job (ls/du chain) → effects none.
  const readJob = jid('readbash')
  await core.handle({ type: 'job.submit', requestId: rid('eb1'), jobId: readJob, fence: 1, goal: 'list', context })
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === readJob)
  core.hooks.toolCall(readJob, 'bash', { arguments: { command: 'ls -la && du -sh . | head -n 5' } })
  executor.hooks.turnEnd(readJob, 'done', 'Listed files.')
  expect(events.find(event => event.type === 'job.result' && event.jobId === readJob)).toMatchObject({ status: 'done', effects: 'none' })

  // A redirect makes bash write-class → effects unknown even with a declaration.
  Object.assign(executor, { declaredEffects: () => 'none' as const })
  const writeJob = jid('writebash')
  await core.handle({ type: 'job.submit', requestId: rid('eb2'), jobId: writeJob, fence: 1, goal: 'write', context })
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === writeJob)
  core.hooks.toolCall(writeJob, 'bash', { arguments: { command: 'ls > list.txt' } })
  executor.hooks.turnEnd(writeJob, 'done', 'Wrote list.')
  expect(events.find(event => event.type === 'job.result' && event.jobId === writeJob)).toMatchObject({ status: 'done', effects: 'unknown' })

  // No write-class call: an explicit model declaration is accepted.
  Object.assign(executor, { declaredEffects: () => 'applied' as const })
  const declaredJob = jid('declared')
  await core.handle({ type: 'job.submit', requestId: rid('eb3'), jobId: declaredJob, fence: 1, goal: 'declare', context })
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === declaredJob)
  core.hooks.toolCall(declaredJob, 'bash', { arguments: { command: 'cat file' } })
  executor.hooks.turnEnd(declaredJob, 'done', 'Declared applied.')
  expect(events.find(event => event.type === 'job.result' && event.jobId === declaredJob)).toMatchObject({ status: 'done', effects: 'applied' })

  // readOnlyHint tool (MCP/script declaration) is read-only.
  Object.assign(executor, { declaredEffects: () => undefined })
  const hintJob = jid('hint')
  await core.handle({ type: 'job.submit', requestId: rid('eb4'), jobId: hintJob, fence: 1, goal: 'hint', context })
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === hintJob)
  core.hooks.toolCall(hintJob, 'mcp__testmcp__echo_test', { readOnlyHint: true })
  executor.hooks.turnEnd(hintJob, 'done', 'Hinted.')
  expect(events.find(event => event.type === 'job.result' && event.jobId === hintJob)).toMatchObject({ status: 'done', effects: 'none' })

  await core.shutdown()
})
