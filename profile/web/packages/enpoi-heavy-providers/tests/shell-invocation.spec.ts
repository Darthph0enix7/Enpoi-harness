/**
 * Provider install steps use the platform's shell: /bin/bash -lc on POSIX and
 * PowerShell on Windows. The argv builder must default sensibly per platform,
 * honour a configured shell, and reject invalid shell values.
 */
import { expect, it } from 'vitest'
import { shellInvocation } from '../src/index.js'

it('defaults to /bin/bash -lc on POSIX', () => {
  expect(shellInvocation('echo hi', {}, 'linux')).toEqual(['/bin/bash', '-lc', 'echo hi'])
  expect(shellInvocation('echo hi', {}, 'darwin')).toEqual(['/bin/bash', '-lc', 'echo hi'])
})

it('honours a configured shell and argument list', () => {
  expect(shellInvocation('echo hi', { shell: '/usr/local/bin/bash', shellArgs: ['-c'] }, 'darwin'))
    .toEqual(['/usr/local/bin/bash', '-c', 'echo hi'])
})

it('uses PowerShell on win32 and honours an executable-name override', () => {
  expect(shellInvocation('Get-Date', {}, 'win32'))
    .toEqual(['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'Get-Date'])
  expect(shellInvocation('Get-Date', { shell: 'pwsh.exe' }, 'win32'))
    .toEqual(['pwsh.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'Get-Date'])
  expect(shellInvocation('Get-Date', { shell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' }, 'win32')[0])
    .toBe('C:\\Program Files\\PowerShell\\7\\pwsh.exe')
  expect(() => shellInvocation('Get-Date', { shell: 'bad shell' }, 'win32')).toThrow(/absolute path or executable name/u)
})

it('requires the configured shell to be absolute', () => {
  expect(() => shellInvocation('echo hi', { shell: 'bash' }, 'linux')).toThrow(/must be an absolute path/u)
})
