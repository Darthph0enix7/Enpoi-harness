import { describe, expect, it } from 'vitest'
import { classifyDangerousCommand } from '../src/remote-exec/policy.ts'

describe('Windows deletes follow the same rule as rm on Linux and macOS', () => {
  it.each([
    'Remove-Item -Path "C:\\Users\\adam\\enpoi-direct-test" -Recurse -Force',
    'Remove-Item C:\\Users\\adam\\a, D:\\work\\b -Recurse -ErrorAction SilentlyContinue',
    'Remove-Item -LiteralPath \'C:\\Users\\adam\\My Folder\' -r',
    'Remove-Item "$env:USERPROFILE\\old" -Recurse',
    'Remove-Item ${env:TEMP}\\x -Recurse',
    'if (Test-Path C:\\work\\x) { Remove-Item C:\\work\\x -Recurse }',
    'rm -Recurse -Force .\\build',
    'rd /s /q C:\\Users\\adam\\build',
    'cmd /c "rmdir /s /q C:\\work\\build"',
    'cmd /c "rd /s /q "C:\\work\\my build""',
    'del /f /q C:\\work\\old.log 2>nul',
    'del /q C:\\work\\logs\\*',
    'rm -r *',
    'git rm -r docs',
  ])('allows %s', (command) => { expect(classifyDangerousCommand(command)).toBeUndefined() })

  it.each([
    'Remove-Item C:\\ -Recurse -Force',
    'Remove-Item -Recurse C:\\*',
    'Remove-Item "C:\\work\\.." -Recurse',
    'Remove-Item C:/Users/adam -Recurse',
    'Remove-Item C:\\Users\\adam\\* -Recurse',
    'Remove-Item -Path:C:\\Users -Recurse',
    'Remove-Item $env:USERPROFILE -Recurse',
    'Remove-Item ${env:USERPROFILE} -Recurse',
    'Remove-Item "$HOME\\*" -Recurse',
    'Remove-Item ~ -Recurse',
    'Remove-Item C:\\work\\a, C:\\ -Recurse',
    'rm -Recurse -Force C:\\',
    'ri C:\\Windows -Recurse',
    'rd /s /q C:\\',
    'rd /s/q D:',
    'rd /s /q \\',
    'rd /s /q %USERPROFILE%',
    'rd /s /q %HOMEDRIVE%%HOMEPATH%',
    'cmd /c "rd /s /q C:\\"',
    'powershell -Command "Remove-Item -Recurse C:\\Users\\adam"',
    'rd /s /q \\\\?\\C:\\',
    'del /f /s /q C:\\*.*',
    'del /s /q *',
    'Remove-Item * -Recurse',
    'Remove-Item . -Recurse',
    'Get-ChildItem C:\\ | Remove-Item -Recurse -Force',
    'rd /s /q "C:\\Program Files"',
  ])('blocks %s', (command) => { expect(classifyDangerousCommand(command)).toBeDefined() })
})
