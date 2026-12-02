/**
 * Provider install steps are POSIX shell. The argv builder must (a) default to
 * /bin/bash -lc, (b) honour a configured shell, and (c) refuse Windows with an
 * explicit "unsupported on this OS" message instead of a raw spawn ENOENT.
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

it('refuses win32 explicitly before any spawn', () => {
  expect(() => shellInvocation('echo hi', {}, 'win32')).toThrow(/unsupported on this OS/u)
  expect(() => shellInvocation('echo hi', {}, 'win32')).toThrow(/WSL 2/u)
})

it('requires the configured shell to be absolute', () => {
  expect(() => shellInvocation('echo hi', { shell: 'bash' }, 'linux')).toThrow(/must be an absolute path/u)
})
