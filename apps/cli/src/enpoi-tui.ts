/**
 * Launch the vendored ENPOI Harness TUI for `dsh tui`.
 *
 * The TUI is a separate, self-contained client (apps/enpoi-tui) that attaches
 * to an already-running Host over the Remote transport. `dsh tui` keeps the
 * historical profile boot reachable as `dsh --profile tui`; the bare command is
 * routed here so an installed release opens the ENPOI launchpad directly.
 * @module @deepseek-ai/dsh/enpoi-tui
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** Candidate launcher paths, nearest checkout layout first. */
function candidateBins(): string[] {
  const out: string[] = []
  const fromEnv = process.env.ENPOI_TUI_BIN
  if (fromEnv !== undefined && fromEnv !== '') out.push(fromEnv)
  // apps/cli/{src,lib} -> apps/enpoi-tui/bin/dsh-tui.js
  out.push(fileURLToPath(new URL('../../enpoi-tui/bin/dsh-tui.js', import.meta.url)))
  // Packaged CLI inside node_modules/@deepseek-ai/dsh: keep the same relative app.
  out.push(fileURLToPath(new URL('../../../apps/enpoi-tui/bin/dsh-tui.js', import.meta.url)))
  return out
}

/** Resolve the vendored TUI launcher, or undefined when this tree lacks it. */
export function resolveEnpoiTuiBin(): string | undefined {
  return candidateBins().find(path => existsSync(path))
}

/**
 * Run the vendored TUI with inherited stdio and return its exit status.
 * @param args - inner arguments already parsed by the `dsh` launcher.
 * @returns the child's exit code (1 when the app is absent).
 */
export async function runEnpoiTui(args: readonly string[]): Promise<number> {
  const bin = resolveEnpoiTuiBin()
  if (bin === undefined) {
    process.stderr.write(
      'dsh tui: the ENPOI TUI is not present in this tree. Reinstall the release, ' +
      'or run `dsh --profile tui` for the attach-only profile client.\n',
    )
    return 1
  }
  const child = spawn(process.execPath, [bin, ...args], { stdio: 'inherit', env: process.env })
  return await new Promise<number>((resolveExit, rejectExit) => {
    child.once('error', rejectExit)
    child.once('close', code => { resolveExit(code ?? 1) })
  })
}
