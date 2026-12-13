import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { describe, expect, it } from 'vitest'
import { testProfileResolution } from './profiles/headless/tests/profile-resolution.ts'

/**
 * Keyless source-launch and profile-resolution checks through the production
 * tsx ESM-only entry. The Node compatibility matrix runs this file without a
 * build; source tool execution with native/generated dependencies belongs to
 * the build-backed source-tool suite.
 */

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const dshSourceBin = 'apps/cli/src/bin.ts'

describe('dsh SOURCE launcher (node --import tsx/esm)', () => {
  testProfileResolution('src')

  it('launches the source CLI without building', async () => {
    const rootPackage = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8')) as {
      readonly scripts?: Record<string, string>
    }
    expect(rootPackage.scripts?.dsh).toBe('node --import tsx/esm apps/cli/src/bin.ts')
  })

  it('boots the source entry and prints the command overview for a bare non-TTY launch', async () => {
    const result = await execa(process.execPath, ['--import', 'tsx/esm', dshSourceBin], {
      cwd: repoRoot,
      // The source launcher refuses an unset DSH_HOME when the machine has a
      // managed live install (W69 guard). A bare help launch still owns no
      // state, but the guard is unconditional; give it a throwaway home.
      env: { ...process.env, DSH_HOME: join(tmpdir(), `dsh-source-launch-${String(process.pid)}`) },
      input: '',
      timeout: 25_000,
      killSignal: 'SIGKILL',
      reject: false,
    })
    if (result.timedOut) {
      throw new Error(`dsh source launch did not exit within 25s. stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
    }
    // A bare `dsh` opens the TUI; on a non-TTY stdout it prints the same
    // complete overview as `dsh -h` instead of hanging or demanding a profile.
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('Usage: dsh [command] [options] [app-args...]')
    expect(result.stdout).toContain('tui                   open the terminal UI (default for a bare `dsh`)')
    expect(result.stderr).toBe('')
  }, 30_000)
})
