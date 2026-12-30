import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildWindowsScriptCommand, quoteWindowsArg } from '../src/utils/execFileNoThrow.js'
import { getStandaloneAssetName } from '../src/utils/standaloneAssetName.js'

describe('enpoi-tui Windows portability', () => {
  it('escapes percent signs so cmd.exe never expands arguments', () => {
    expect(quoteWindowsArg('100%PATH%')).toBe('"100%%cd:~,%PATH%%cd:~,%"')
    expect(quoteWindowsArg('plain')).toBe('"plain"')
    // cmd.exe does not know the backslash-quote escape, so quotes are doubled.
    expect(quoteWindowsArg('a"b')).toBe('"a""b"')
    expect(() => quoteWindowsArg('one\ntwo')).toThrow('line break')
    expect(quoteWindowsArg('trail\\')).toBe('"trail\\\\"')
    expect(buildWindowsScriptCommand('C:\\tools\\run.cmd', ['--flag', '50%']))
      .toBe('""C:\\tools\\run.cmd" "--flag" "50%%cd:~,%""')
  })

  it('dsh-tui.cmd resolves bundled runtime Node before falling back to PATH', () => {
    const cmd = readFileSync(fileURLToPath(new URL('../dsh-tui.cmd', import.meta.url)), 'utf8')
    const bundledCurrent = cmd.indexOf('runtime\\node\\current\\node.exe')
    const bundledWildcard = cmd.indexOf('for /d %%D in ("%~dp0runtime\\node\\*")')
    const harnessPrefix = cmd.indexOf('..\\..\\..\\..\\runtime\\node\\current\\node.exe')
    const pathFallback = cmd.indexOf('where node >nul 2>nul')
    expect(bundledCurrent).toBeGreaterThanOrEqual(0)
    expect(bundledWildcard).toBeGreaterThan(bundledCurrent)
    expect(harnessPrefix).toBeGreaterThan(bundledWildcard)
    expect(pathFallback).toBeGreaterThan(harnessPrefix)
    expect(cmd).toContain('"%DSH_NODE%" "%LAUNCHER%" %ARGS%')
    expect(cmd).not.toMatch(/^@node /m)
  })

  it('selects the real Windows release architecture', () => {
    expect(getStandaloneAssetName('win32', 'x64')).toBe('dsh-tui-standalone-win-x64.zip')
    expect(getStandaloneAssetName('win32', 'arm64')).toBe('dsh-tui-standalone-win-arm64.zip')
    expect(getStandaloneAssetName('win32', 'ia32')).toBe('dsh-tui-standalone-win-x64.zip')
    expect(getStandaloneAssetName('linux', 'arm64')).toBe('dsh-tui-standalone-linux-arm64.tar.gz')
  })
})
