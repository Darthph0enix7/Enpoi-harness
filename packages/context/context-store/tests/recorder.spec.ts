/** Recorder parser and derivation tests on redacted corpus fixtures. */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  deriveRecorderRows,
  parseFileTouchesFromToolCall,
  parseGitCommitSubjectFromCommand,
  parseGitCommitsFromOutput,
  parseTestRun,
  type RecorderTarget,
} from '../src/index.ts'

const fixture = (): SessionEvent[] => JSON.parse(
  readFileSync(new URL('./fixtures/recorder-events.json', import.meta.url), 'utf8'),
) as SessionEvent[]

const target: RecorderTarget = { projectId: 'project-a', sessionId: 'session-a' }

describe('git output parser', () => {
  it('reads commit output, commit blocks and oneline listings', () => {
    const bracket = parseGitCommitsFromOutput([
      '[dev 2ac7ed0] Fix transcript line replacement across turns',
      ' 1 file changed, 3 insertions(+)',
    ].join('\n'))
    expect(bracket).toEqual([
      { sha: '2ac7ed0', branch: 'dev', subject: 'Fix transcript line replacement across turns', files: [] },
    ])

    const block = parseGitCommitsFromOutput([
      'commit 5f84814b963ed7eca666ebc0d54afa6ccb94f5e2',
      'Author: A <a@example.com>',
      'Date:   Sun Oct 25 14:06:41 2026 +0000',
      '',
      '    Restore USAGE_MEDIA speaker volume',
      '',
      'diff --git a/server/app/main.py b/server/app/main.py',
      'diff --git a/server/app/endpointing.py b/server/app/endpointing.py',
    ].join('\n'))
    expect(block[0]?.sha).toBe('5f84814b963ed7eca666ebc0d54afa6ccb94f5e2')
    expect(block[0]?.subject).toBe('Restore USAGE_MEDIA speaker volume')
    expect(block[0]?.files).toEqual(['server/app/main.py', 'server/app/endpointing.py'])

    const oneline = parseGitCommitsFromOutput([
      'd8d9edd Remove the stray UI hierarchy dump',
      'dbcfbc85 Make the phone the control surface for every watch parameter',
    ].join('\n'), 'log')
    expect(oneline.map(commit => commit.sha)).toEqual(['d8d9edd', 'dbcfbc85'])
  })

  it('extracts a commit subject from the command itself', () => {
    expect(parseGitCommitSubjectFromCommand('git commit -m "Add the ledger"'))
      .toBe('Add the ledger')
    expect(parseGitCommitSubjectFromCommand([
      "git commit -F - <<'EOF'",
      'Fix live-word rendering',
      '',
      'Longer body.',
      'EOF',
    ].join('\n'))).toBe('Fix live-word rendering')
    expect(parseGitCommitSubjectFromCommand('git status')).toBeUndefined()
  })
})

describe('file touch and test run parsers', () => {
  it('collects write/edit paths from the recorded fixtures', () => {
    const events = fixture()
    const writes = events.filter(event => event.type === 'tool/call') as Array<Extract<SessionEvent, { type: 'tool/call' }>>
    const fileWrites = writes.filter(call => call.data.name === 'write' || call.data.name === 'edit')
    expect(fileWrites.length).toBeGreaterThanOrEqual(2)
    for (const call of fileWrites) {
      const args = JSON.parse(call.data.arguments) as Record<string, unknown>
      expect(parseFileTouchesFromToolCall(call.data.name, args).length).toBeGreaterThan(0)
    }
    expect(parseFileTouchesFromToolCall('read', { file_path: '/a' })).toEqual([])
    expect(parseFileTouchesFromToolCall('apply_patch', {
      patch: '*** Begin Patch\n*** Update File: src/a.ts\n*** Add File: src/b.ts\n*** End Patch',
    })).toEqual(['src/a.ts', 'src/b.ts'])
  })

  it('parses pass/fail counts for recognised test commands', () => {
    expect(parseTestRun('python -m pytest -q', '1 failed, 21 passed in 0.52s', true))
      .toMatchObject({ status: 'fail', passed: 21, failed: 1 })
    expect(parseTestRun('pnpm vitest run', 'Tests  22 passed (22)', false))
      .toMatchObject({ status: 'pass', passed: 22 })
    expect(parseTestRun('go test ./...', 'ok  example.com/pkg 0.12s', false))
      .toMatchObject({ status: 'pass' })
    expect(parseTestRun('ls -la', '22 passed')).toBeUndefined()
  })
})

describe('recorder derivation', () => {
  it('derives commit, file-touch, test and fix rows from one session', () => {
    const rows = deriveRecorderRows(fixture(), target)
    const commits = rows.filter(row => typeof row.data.commit === 'string')
    expect(commits.some(row => row.data.commit === '2ac7ed0')).toBe(true)
    expect(commits.some(row => row.data.commit === '5f84814b963ed7eca666ebc0d54afa6ccb94f5e2')).toBe(true)
    const full = commits.find(row => row.data.commit === '5f84814b963ed7eca666ebc0d54afa6ccb94f5e2')
    expect(Array.isArray(full?.data.files) && full.data.files.length > 0).toBe(true)

    const touches = rows.filter(row => row.data.what === 'file touches')
    expect(touches.length).toBeGreaterThanOrEqual(2)
    expect(touches.every(row => Array.isArray(row.data.files))).toBe(true)

    const tests = rows.filter(row => row.data.what === 'test run')
    expect(tests.length).toBeGreaterThanOrEqual(1)
    expect(tests[0]?.data.tests).toMatchObject({ status: 'pass', passed: 22 })

    const fixes = rows.filter(row => row.kind === 'fix' && row.data.resolved === true)
    expect(fixes.length).toBeGreaterThanOrEqual(1)
    expect(String(fixes[0]?.data.error)).toContain('EACCES')

    const command = rows.find(row => row.data.what === 'Fix transcript line replacement across turns'
      || row.subject === 'Fix live-word rendering')
    expect(command).toBeDefined()
  })
})
