import { describe, expect, it } from 'vitest'
import {
  buildErrorLine,
  citedFiles,
  normalizeCommand,
  resolveError,
  resolveErrorLines,
  type ErrorRecord,
} from '../src/errors.ts'
import { tscOutput } from './fixtures/tool-outputs.ts'

const error: ErrorRecord = {
  id: '1',
  turn: 41,
  tool: 'bash',
  command: 'pnpm typecheck',
  exitCode: 2,
  output: tscOutput,
  files: ['src/session.ts'],
}

describe('error lines', () => {
  it('normalizes whitespace and line continuations', () => {
    expect(normalizeCommand('pnpm   typecheck \\\n --pretty false')).toBe('pnpm typecheck --pretty false')
  })

  it('extracts cited files', () => {
    expect(citedFiles(tscOutput)).toEqual(expect.arrayContaining(['src/session.ts', 'src/router.ts']))
  })

  it('builds a bounded deterministic line', () => {
    const line = buildErrorLine(error)
    expect(line).toContain('[turn 41 · bash]')
    expect(line).toContain('pnpm typecheck')
    expect(line).toContain('exit 2')
    expect(line).toContain('TS2345')
    expect(line).toContain('src/session.ts')
  })

  it('appends a resolution note', () => {
    const line = buildErrorLine(error, { resolved: true, byTurn: 42, note: 'edit + same check passed (turn 42)' })
    expect(line).toContain('(resolved: edit + same check passed (turn 42))')
  })
})

describe('error resolution', () => {
  it('resolves on a later identical successful command', () => {
    expect(resolveError(error, [{
      turn: 42,
      commands: [{ command: 'pnpm   typecheck', success: true }],
    }])).toMatchObject({ resolved: true, byTurn: 42 })
  })

  it('does not resolve on a later identical failed command', () => {
    expect(resolveError(error, [{
      turn: 42,
      commands: [{ command: 'pnpm typecheck', success: false }],
    }]).resolved).toBe(false)
  })

  it('does not resolve a changed check when only an unrelated file was edited', () => {
    expect(resolveError({ ...error, command: 'pnpm typecheck src/session.ts' }, [{
      turn: 42,
      commands: [{ command: 'pnpm typecheck --pretty false src/session.ts', success: true }],
      editedFiles: ['src/other.ts'],
    }]).resolved).toBe(false)
  })

  it('resolves when a later edit touches the cited file and the same check passes', () => {
    const targeted: ErrorRecord = { ...error, command: 'pnpm typecheck --filter session' }
    expect(resolveError(targeted, [{
      turn: 42,
      commands: [{ command: 'pnpm typecheck --pretty false', success: true }],
      editedFiles: ['/repo/src/session.ts'],
    }])).toMatchObject({ resolved: true, byTurn: 42 })
  })

  it('ignores activity at or before the error turn', () => {
    expect(resolveError(error, [{
      turn: 41,
      commands: [{ command: 'pnpm typecheck', success: true }],
    }]).resolved).toBe(false)
  })

  it('splits resolved and unresolved lines', () => {
    const result = resolveErrorLines([error], [{
      turn: 42,
      commands: [{ command: 'pnpm typecheck', success: true }],
    }])
    expect(result.resolved).toHaveLength(1)
    expect(result.unresolved).toHaveLength(0)
    expect(result.lines[0]).toContain('resolved')
  })
})
