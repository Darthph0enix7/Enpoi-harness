import { describe, expect, it } from 'vitest'
import { buildWindowsScriptCommand, quoteWindowsArg } from '../src/utils/execFileNoThrow.js'
import { getStandaloneAssetName } from '../src/utils/standaloneAssetName.js'

describe('enpoi-tui Windows portability', () => {
  it('escapes percent signs so cmd.exe never expands arguments', () => {
    expect(quoteWindowsArg('100%PATH%')).toBe('"100%%PATH%%"')
    expect(quoteWindowsArg('plain')).toBe('"plain"')
    expect(quoteWindowsArg('a"b')).toBe('"a\\"b"')
    expect(quoteWindowsArg('trail\\')).toBe('"trail\\\\"')
    expect(buildWindowsScriptCommand('C:\\tools\\run.cmd', ['--flag', '50%']))
      .toBe('""C:\\tools\\run.cmd" "--flag" "50%%""')
  })

  it('selects the real Windows release architecture', () => {
    expect(getStandaloneAssetName('win32', 'x64')).toBe('dsh-tui-standalone-win-x64.zip')
    expect(getStandaloneAssetName('win32', 'arm64')).toBe('dsh-tui-standalone-win-arm64.zip')
    expect(getStandaloneAssetName('win32', 'ia32')).toBe('dsh-tui-standalone-win-x64.zip')
    expect(getStandaloneAssetName('linux', 'arm64')).toBe('dsh-tui-standalone-linux-arm64.tar.gz')
  })
})
