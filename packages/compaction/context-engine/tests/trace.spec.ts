import { describe, expect, it } from 'vitest'
import {
  buildTraceLine,
  DEFAULT_TRACE_MAX_CHARS,
  formatTestSummary,
  parseGitCommit,
  parseTestSummary,
} from '../src/trace.ts'
import {
  bashReadCall,
  cargoOutput,
  editCall,
  gitCommitOutput,
  goTestOkOutput,
  goTestOutput,
  jestOutput,
  pytestOutput,
  readCall,
  tscOutput,
  vitestOutput,
  writeCall,
} from './fixtures/tool-outputs.ts'

describe('test summary parsers', () => {
  it('parses vitest', () => {
    const summary = parseTestSummary('pnpm vitest run', vitestOutput)
    expect(summary).toMatchObject({ runner: 'vitest', passed: 73, failed: 0, total: 73 })
    expect(formatTestSummary(summary!)).toBe('✓73')
  })

  it('parses jest', () => {
    const summary = parseTestSummary('pnpm jest', jestOutput)
    expect(summary).toMatchObject({ runner: 'jest', passed: 12, failed: 1, total: 13 })
    expect(formatTestSummary(summary!)).toBe('1 failed / 12 passed')
  })

  it('parses pytest failures in either order', () => {
    const summary = parseTestSummary('pytest -q', pytestOutput)
    expect(summary).toMatchObject({ runner: 'pytest', passed: 21, failed: 1 })
  })

  it('parses go test package results', () => {
    expect(parseTestSummary('go test ./...', goTestOkOutput)).toMatchObject({ runner: 'go', passed: 2, failed: 0 })
    expect(parseTestSummary('go test ./...', goTestOutput)).toMatchObject({ runner: 'go', passed: 0, failed: 1 })
  })

  it('parses cargo test', () => {
    expect(parseTestSummary('cargo test', cargoOutput)).toMatchObject({ runner: 'cargo', passed: 5, failed: 0 })
  })

  it('counts tsc diagnostics', () => {
    expect(parseTestSummary('pnpm tsc --noEmit', tscOutput)).toMatchObject({ runner: 'tsc', errors: 2 })
  })

  it('returns undefined for an unrelated command', () => {
    expect(parseTestSummary('ls -la', 'file.txt')).toBeUndefined()
  })
})

describe('git commit parsing', () => {
  it('reads the bracket form emitted by git commit', () => {
    expect(parseGitCommit(gitCommitOutput)).toEqual({
      sha: 'd627b06',
      subject: 'Port scoped worker delegation to peer 2.134',
    })
  })

  it('reads the git log form', () => {
    expect(parseGitCommit('commit 0123456789abcdef0123456789abcdef01234567\n    fix(sync): retry backoff')).toEqual({
      sha: '0123456789abcdef0123456789abcdef01234567',
      subject: 'fix(sync): retry backoff',
    })
  })

  it('ignores output without a commit', () => {
    expect(parseGitCommit('nothing here')).toBeUndefined()
  })
})

describe('trace line builder', () => {
  it('renders tool counts, read/edit lists and a test summary', () => {
    const line = buildTraceLine({
      turn: 41,
      startedAt: Date.UTC(2026, 11, 11, 9, 14),
      endedAt: Date.UTC(2026, 11, 11, 9, 31),
      toolCalls: [
        { ...readCall, result: { text: 'file', isError: false } },
        { ...editCall, result: { text: 'done', isError: false } },
        { ...writeCall, result: { text: 'done', isError: false } },
        { ...bashReadCall, result: { text: goTestOutput, isError: false, exitCode: 0 } },
      ],
      errors: [{ tool: 'bash', command: 'go test ./...', message: 'setup failed', resolved: true }],
    })
    expect(line).toContain('turn 41')
    expect(line).toContain('09:14–09:31')
    expect(line).toContain('4 tools')
    expect(line).toContain('read 1 (config.go)')
    expect(line).toContain('edit 2 (config.go, test_text.py)')
    expect(line).toContain('bash 1')
    expect(line).toContain('✗ bash go test ./... → fixed')
    expect(line.startsWith('⟨')).toBe(true)
    expect(line.endsWith('⟩')).toBe(true)
  })

  it('renders a deterministic +N file overflow', () => {
    const calls = ['a.ts', 'b.ts', 'c.ts', 'd.ts'].map(path => ({
      name: 'read',
      arguments: JSON.stringify({ file_path: `/w/${path}` }),
      result: { text: 'x', isError: false },
    }))
    const line = buildTraceLine({ turn: 1, toolCalls: calls })
    expect(line).toContain('read 4 (a.ts, b.ts, c.ts, +1)')
  })

  it('bounds the line at traceLineMaxChars', () => {
    const calls = Array.from({ length: 30 }, (_, index) => ({
      name: 'bash',
      arguments: JSON.stringify({ command: `echo a-very-long-command-name-${String(index)} && echo done` }),
      result: { text: 'x', isError: false },
    }))
    const line = buildTraceLine({ turn: 1, toolCalls: calls }, { maxChars: 120 })
    expect(line.length).toBeLessThanOrEqual(120)
    expect(line.endsWith('…')).toBe(true)
    expect(DEFAULT_TRACE_MAX_CHARS).toBe(600)
  })

  it('handles a turn without tools', () => {
    expect(buildTraceLine({ turn: 3 })).toBe('⟨turn 3 · 0 tools⟩')
  })
})
