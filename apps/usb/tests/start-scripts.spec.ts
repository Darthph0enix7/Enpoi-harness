import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { windowsQuote } from '../../../scripts/usb/windows-quote.mjs'

const startDir = fileURLToPath(new URL('../../../scripts/usb/start/', import.meta.url))
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stick-start-'))
  dirs.push(dir)
  return dir
}

function fakeNode(stick: string, target: string): void {
  const dir = join(stick, 'node', target)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'node')
  writeFileSync(file, '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$ARGV_FILE"\n')
  chmodSync(file, 0o755)
}

function runScript(script: string, args: string[], env: NodeJS.ProcessEnv): string[] {
  const argvFile = join(scratch(), 'argv.txt')
  const result = spawnSync('sh', [script, ...args], {
    env: { ...process.env, ...env, ARGV_FILE: argvFile },
    encoding: 'utf8',
  })
  expect(result.status, result.stderr).toBe(0)
  return readFileSync(argvFile, 'utf8').split('\n').slice(0, -1)
}

describe('stick start scripts', () => {
  it('passes arguments through start-linux.sh with spaces and a drive root', () => {
    const stick = join(scratch(), 'stick with spaces')
    mkdirSync(stick, { recursive: true })
    copyFileSync(join(startDir, 'start-linux.sh'), join(stick, 'start-linux.sh'))
    fakeNode(stick, 'linux-x64')
    const args = ['--terminal', '--workspace', 'E:\\', 'folder with spaces', '--', '--resume', 'abc']
    expect(runScript(join(stick, 'start-linux.sh'), args, {})).toEqual([
      join(stick, 'app', 'lib', 'main.js'), '--data', join(stick, 'data'), ...args,
    ])
  })

  it('passes arguments through Start Mac.command for both Mac architectures', () => {
    for (const [arm, target] of [['0', 'darwin-x64'], ['1', 'darwin-arm64']] as const) {
      const stick = join(scratch(), 'stick with spaces')
      mkdirSync(stick, { recursive: true })
      copyFileSync(join(startDir, 'Start Mac.command'), join(stick, 'Start Mac.command'))
      fakeNode(stick, 'darwin-x64')
      fakeNode(stick, 'darwin-arm64')
      const bin = join(scratch(), 'bin')
      mkdirSync(bin, { recursive: true })
      const sysctl = join(bin, 'sysctl')
      writeFileSync(sysctl, `#!/bin/sh\necho ${arm}\n`)
      chmodSync(sysctl, 0o755)
      const args = ['--terminal', '--workspace', 'E:\\', 'folder with spaces']
      expect(runScript(join(stick, 'Start Mac.command'), args, { PATH: `${bin}:${process.env.PATH ?? ''}` })).toEqual([
        join(stick, 'app', 'lib', 'main.js'), '--data', join(stick, 'data'), ...args,
      ])
      expect(target).toMatch(/^darwin-/)
    }
  })

  it('passes arguments through the enpoi attach script', () => {
    const stick = join(scratch(), 'stick with spaces')
    mkdirSync(stick, { recursive: true })
    copyFileSync(join(startDir, 'enpoi'), join(stick, 'enpoi'))
    fakeNode(stick, 'linux-x64')
    const args = ['--no-start', '--', '--resume', 'abc']
    expect(runScript(join(stick, 'enpoi'), args, {})).toEqual([
      join(stick, 'app', 'lib', 'attach-client.js'), '--data', join(stick, 'data'), ...args,
    ])
  })

  it('clears the smoke harness switch in every start script', () => {
    for (const name of ['start-linux.sh', 'Start Mac.command']) {
      const script = readFileSync(join(startDir, name), 'utf8')
      expect(script).toContain('unset DSH_USB_TEST_HARNESS DSH_STICK_TEST_MACHINE_ID')
    }
    const windows = readFileSync(join(startDir, 'Start Windows.cmd'), 'utf8')
    expect(windows).toContain('set "DSH_USB_TEST_HARNESS="')
    expect(windows).toContain('set "DSH_STICK_TEST_MACHINE_ID="')
    const enpoi = readFileSync(join(startDir, 'enpoi'), 'utf8')
    expect(enpoi).toContain('unset DSH_USB_TEST_HARNESS DSH_STICK_TEST_MACHINE_ID')
    const enpoiCmd = readFileSync(join(startDir, 'enpoi.cmd'), 'utf8')
    expect(enpoiCmd).toContain('set "DSH_USB_TEST_HARNESS="')
    expect(enpoiCmd).toContain('set "DSH_STICK_TEST_MACHINE_ID="')
    expect(enpoiCmd).toContain('attach-client.js')
  })

  it('quotes Windows paths without breaking a drive root', () => {
    expect(windowsQuote('E:\\')).toBe('"E:\\\\"')
    expect(windowsQuote('C:\\folder with spaces\\')).toBe('"C:\\folder with spaces\\\\"')
    expect(windowsQuote('--terminal')).toBe('"--terminal"')
    const script = readFileSync(join(startDir, 'Start Windows.cmd'), 'utf8')
    expect(script).toContain('"%~dp0node\\%TARGET%\\node.exe"')
    expect(script).toContain('"%~dp0app\\lib\\main.js"')
    expect(script).toContain('--data "%~dp0data"')
    expect(script).toContain('%*')
    // A bare "%~dp0" would end in a backslash at a drive root (E:\) and break quoting.
    expect(script).not.toMatch(/"%~dp0"/)
  })
})
