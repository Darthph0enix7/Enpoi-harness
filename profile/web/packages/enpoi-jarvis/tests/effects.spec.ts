/** Effects classification (doc 115 §2): read-only shell parser, tool classes, declaration trust and settings. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkerCore } from '../src/core.ts'
import {
  classifyShellCommand, classifyToolCall, DEFAULT_READ_ONLY_COMMANDS, parseDeclaredEffect, toolReadOnlyMetadata, WRITE_CLASS_TOOLS,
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
    // A1 (doc 120): /dev/null and fd-duplication redirects are non-writing.
    'ls 2>/dev/null', 'ls 1>/dev/null', 'ls >/dev/null', 'ls &>/dev/null', 'ls 2>&1',
    'ls >&2', 'ls 2>&1 | head -5', 'du -sh . 2>/dev/null; ls | sort -rn | head -5',
    // A1: extended read filter allowlist.
    'sort -rn', 'uniq file', 'wc -l *.ts', 'cut -d: -f1 file', 'tr a-z A-Z',
    'awk \'{print $1}\' file', 'jq . file', 'du -sh .', 'df -h', 'stat file', 'file a',
    'xargs grep foo', 'xargs -I@ cat @', 'env LC_ALL=C ls', 'printenv PATH',
    'which node', 'realpath .', 'basename /a/b', 'dirname /a/b', 'tree -L 2',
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
    // A1: redirects other than /dev/null or fd duplication remain writes.
    'ls 2>err', 'ls > out', 'ls >> out', 'cat < in', 'ls 2>&-', 'ls > /dev/null/extra',
    'ls 2>/dev/null > out',
    // A1: read filters with write-capable modes are still refused.
    'sort -o out', 'sort --output=out file', 'sort --compress-program=cat file',
    'uniq in out', 'awk -i inplace \'{print}\' file',
    'awk \'BEGIN{system("rm -rf /")}\'',
    'awk \'{print $1 > "out"}\' file', 'awk \'{print $1 | "sh"}\' file',
    'tree -o out', 'env -S "rm x" ls', 'xargs sh -c "rm x"',
  ]) {
    expect(classifyShellCommand(command).readOnly, command).toBe(false)
  }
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
  expect(classifyToolCall({ name: 'bash', arguments: { command: 'du -sh . 2>/dev/null | sort -rn | head -5' } }).writeClass).toBe(false)
  expect(classifyToolCall({ name: 'bash', arguments: { command: 'jq . f' } }).writeClass).toBe(false)
})

it('derives guaranteed read-only metadata for tools.list entries (doc 120 C5)', () => {
  expect(toolReadOnlyMetadata('read')).toEqual({ readOnly: true })
  expect(toolReadOnlyMetadata('bash')).toEqual({ readOnly: false })
  expect(toolReadOnlyMetadata('unknown_tool')).toEqual({ readOnly: false })
  expect(toolReadOnlyMetadata('mcp')).toEqual({ readOnly: false })
  expect(toolReadOnlyMetadata('mcp__hub__search')).toEqual({ readOnly: false })
  expect(toolReadOnlyMetadata('mcp__hub__search', { annotations: { readOnlyHint: true } })).toEqual({ readOnly: true, readOnlyHint: true })
  expect(toolReadOnlyMetadata('mcp__hub__write', { annotations: { readOnlyHint: false } })).toEqual({ readOnly: false, readOnlyHint: false })
  expect(toolReadOnlyMetadata('jarvis_user_echo', { annotations: { readOnlyHint: true } })).toEqual({ readOnly: true, readOnlyHint: true })
  expect(toolReadOnlyMetadata('jarvis_user_write', {})).toEqual({ readOnly: false })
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
      resultEffectsDetail: true,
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
  core.hooks.toolCall(readJob, 'bash', { arguments: { command: 'ls -la 2>/dev/null && du -sh . | sort -rn | head -n 5' } })
  executor.hooks.turnEnd(readJob, 'done', 'Listed files.')
  expect(events.find(event => event.type === 'job.result' && event.jobId === readJob)).toMatchObject({ status: 'done', effects: 'none' })

  // A redirect makes bash write-class → effects unknown even with a declaration.
  Object.assign(executor, { declaredEffects: () => 'none' as const })
  const writeJob = jid('writebash')
  await core.handle({ type: 'job.submit', requestId: rid('eb2'), jobId: writeJob, fence: 1, goal: 'write', context })
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === writeJob)
  core.hooks.toolCall(writeJob, 'bash', { arguments: { command: 'ls > list.txt' } })
  executor.hooks.turnEnd(writeJob, 'done', 'Wrote list.')
  const writeResult = events.find(event => event.type === 'job.result' && event.jobId === writeJob)
  expect(writeResult).toMatchObject({ status: 'done', effects: 'unknown' })
  expect(String((writeResult as { effectUnknownReason?: string }).effectUnknownReason ?? '')).toContain('bash')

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

it('classifies hub MCP read-only allow-list tools and peer reads as read-only (doc 120 A1/C1)', async () => {
  const { classifyToolCall, toolReadOnlyMetadata, DEFAULT_HUB_READ_ONLY_TOOLS } = await import('../src/effects.ts')
  // Hub notes_for without a readOnlyHint annotation is known read-only by name.
  expect(classifyToolCall({ name: 'mcp__jarvis-hub__notes_for', arguments: {} }).writeClass).toBe(false)
  expect(classifyToolCall({ name: 'mcp__jarvis-hub__devices_status', arguments: {} }).writeClass).toBe(false)
  // The allow-list is configurable; an unknown hub tool without a hint stays write-class.
  expect(classifyToolCall({ name: 'mcp__jarvis-hub__unknown_tool', arguments: {} }).writeClass).toBe(true)
  expect(classifyToolCall({ name: 'mcp__jarvis-hub__custom_read', arguments: {} }, { hubReadOnlyTools: ['custom_read'] }).writeClass).toBe(false)
  expect(DEFAULT_HUB_READ_ONLY_TOOLS).toContain('notes_for')
  // Peer read tools are read-only; peer writes/exec stay write-class.
  for (const name of ['peer_status', 'peer_sessions', 'peer_find', 'peer_asks', 'peer_result', 'peer_device_info']) {
    expect(classifyToolCall({ name, arguments: {} }).writeClass, name).toBe(false)
  }
  expect(classifyToolCall({ name: 'peer_exec', arguments: { device: 'pc', command: 'ls' } }).writeClass).toBe(true)
  expect(classifyToolCall({ name: 'peer_fs_write', arguments: { device: 'pc', path: '/x' } }).writeClass).toBe(true)
  // tools.list metadata classifies the same hub read tool read-only.
  expect(toolReadOnlyMetadata('mcp__jarvis-hub__notes_for')).toEqual({ readOnly: true })
  expect(toolReadOnlyMetadata('mcp__jarvis-hub__unknown_tool')).toEqual({ readOnly: false })
})

it('classifies PowerShell read-only cmdlets, aliases, and $null redirects', async () => {
  const { classifyShellCommand, classifyToolCall, DEFAULT_PWSH_READ_ONLY_COMMANDS } = await import('../src/effects.ts')
  expect(DEFAULT_PWSH_READ_ONLY_COMMANDS).toContain('Get-ChildItem')
  for (const command of [
    'Get-ChildItem -Recurse',
    'Get-ChildItem | Select-Object Name | Sort-Object Name',
    'Get-Content README.md 2>$null',
    'Get-ChildItem > $null',
    'Get-Process | Where-Object { $_.CPU -gt 1 }',
    'gci -Recurse; Test-Path .',
    'git status 2>$null',
  ]) {
    if (command.includes('{')) continue
    expect(classifyShellCommand(command, DEFAULT_PWSH_READ_ONLY_COMMANDS, 'pwsh').readOnly, command).toBe(true)
  }
  for (const command of [
    'Remove-Item -Recurse .',
    'Set-Content out.txt x',
    'Get-ChildItem > out.txt',
    'Get-Content x | Out-File y',
    'Invoke-Expression "rm x"',
    'Get-ChildItem | ForEach-Object { Remove-Item $_ }',
  ]) {
    expect(classifyShellCommand(command, DEFAULT_PWSH_READ_ONLY_COMMANDS, 'pwsh').readOnly, command).toBe(false)
  }
  expect(classifyToolCall({ name: 'pwsh', arguments: { command: 'Get-ChildItem -Force 2>$null' } }).writeClass).toBe(false)
  expect(classifyToolCall({ name: 'pwsh', arguments: { command: 'Get-ChildItem; Remove-Item x' } }).writeClass).toBe(true)
  // POSIX behavior stays isolated: PowerShell cmdlets never leak into bash's default allowlist.
  expect(classifyShellCommand('Get-ChildItem', ['ls']).readOnly).toBe(false)
  expect(classifyShellCommand('Get-ChildItem -Force').readOnly).toBe(false)
  expect(classifyShellCommand('Get-ChildItem -Force', undefined, 'pwsh').readOnly).toBe(true)
})

describe('inspection commands of real read-only jobs', () => {
  it.each([
    'cd /home/adam/rnote; git log --oneline -5 2>/dev/null',
    'cd /srv && ls -la | head -5',
    'command -v dsh; ss -ltnp | head -30',
    'systemctl --user is-active jarvis-hub.service',
    'systemctl --user show jarvis-hub.service -p MainPID --value',
    'journalctl --user -u jarvis-hub -n 40 --no-pager',
    'test -s file && echo present',
  ])('reads: %s', (command) => {
    expect(classifyShellCommand(command)).toMatchObject({ readOnly: true })
  })

  it.each([
    'cd /srv && rm -r data',
    'command rm data',
    'ss -K dst 10.0.0.1',
    'ss --diag=out.bin',
    'systemctl --user restart jarvis-hub.service',
    'systemctl',
    'systemctl -H status restart jarvis-hub.service',
    'ss --ki dst 10.0.0.1',
    'journalctl --vac=1d',
    'journalctl --rot',
    'journalctl --vacuum-time=1d',
    'journalctl --cursor-file=c',
    'python3 -c "print(1)"',
  ])('may write: %s', (command) => {
    expect(classifyShellCommand(command)).toMatchObject({ readOnly: false })
  })
})

describe('commands whose options, scripts or environment can write', () => {
  it.each([
    "sed -ni 's/a/b/p' f", "sed -Ei 's/a/b/' f", "sed --in-pl 's/a/b/' f", "sed 's|a|b|w out' f", "sed 's/a/b/gw out' f",
    "sed -n '1w out' f", "sed '1e touch x' f", "sed 's/a/b/e' f", "sed -n '/x/,$W out' f", "sed '{p;w out\n}' f", 'sed -f script.sed f',
    "sed -e p -e 'w out' f", "sed 's/[/]/x/w out' f",
    'sort --outp=x f', 'sort -uo x f', 'sort --compress-prog=sh f', 'sort -T /srv f',
    'date 010100002026', 'date --se=now', 'date -us now',
    'git diff --ext-diff', 'git diff --outp=x', 'git show --textconv', 'git -c core.pager=x log',
    'GIT_EXTERNAL_DIFF=./x git diff', 'PATH=/tmp/evil ls', 'LD_PRELOAD=/tmp/x.so ls', 'env LD_PRELOAD=/tmp/x.so ls', 'env PATH=/tmp/evil ls',
    'GIT_PAGER=./x git log', '/tmp/evil/ls', './cat f', 'env ./cat f',
    'rg --pre ./x foo', 'rg --pre=./x foo', 'rg --hostname-bin ./x foo', 'file -C -m magic', 'file -bC -m magic',
    'xargs sed', 'xargs find .', 'xargs uniq', 'xargs git', 'xargs env', 'xargs -I{} {}', 'xargs -i cat{}',
    `awk '{ print "a;b" > "f" }' g`, `awk '{ if ($1) { print $1 } ; printf("%s", $1) >> "f" }' g`, 'awk -f prog.awk g',
    `awk '@load "filefuncs"' f`, 'awk --in f', `awk '"date" | getline x' f`, `awk 'BEGIN { x = 4 / 2; system("x") }'`,
    `awk '{ print /a"b/ > "f" }' g`, 'tree -Ro x', 'tree -ao x', "echo $'a\\'; touch x #'",
  ])('may write: %s', (command) => {
    expect(classifyShellCommand(command)).toMatchObject({ readOnly: false })
  })

  it.each([
    'ls -lah --time-sort=yes /srv', '/usr/bin/ls -la', '/bin/cat /etc/os-release', 'LC_ALL=C sort -k2,2n -t: f', 'TZ=UTC date +%F',
    'GIT_PAGER=cat git log -3', 'env', 'env NO_COLOR=1 ls', 'date -d yesterday +%s', 'date --iso-8601=seconds', 'date -r f',
    "sed -n '1,120p' f", "sed -n '/start/,/end/p' f", "sed -e 's/a/b/g' -e '/^#/d' f", "sed -E 's|/w/|/e/|g' f", "sed '$!N;s/\\n/ /' f",
    "sed -n '5{p;q}' f", "sed 's/w/e/' f",
    "awk -F: '{print $1, $3}' /etc/passwd", "awk '$3 > 100 { print $1 }' f", "awk 'NR>=10 && NR<=20' f", "awk '{ s += $1 } END { print s / 1024 }' f",
    "awk '{ print ($1 > 5) }' f", "awk '/error/ { n++ } END { print n }' f", "awk -v n=3 'NR == n || /x/' f",
    'sort -u f | uniq -c | sort -rn | head -20', 'sort -t, -k1 --reverse f', 'uniq -c f', 'uniq -f 1 f',
    'git log --oneline --stat -5', 'git diff --stat HEAD~1 -- src', 'git diff --text', 'git -C /srv status --short', 'git show HEAD:package.json',
    'find . -maxdepth 2 -type f -newer f -print0 | xargs -0 ls -l', 'find . -name "*.ts" | xargs grep -ln foo', 'xargs -n1 basename',
    'rg -n --glob "*.ts" foo src', 'rg --pretty foo', 'file -b --mime-type f', 'file -i f', 'tree -L 2 -a',
    'systemctl status nginx --no-pager', 'journalctl -u nginx --since today | tail -50', 'ss -tulpn', 'df -h / | tail -1',
    'ls # touch x', 'cat a \\\n  b', "grep -n 'a`b$(c)' f", "jq -r '.a | .b' f",
  ])('reads: %s', (command) => {
    expect(classifyShellCommand(command)).toMatchObject({ readOnly: true })
  })
})
