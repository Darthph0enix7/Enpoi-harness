/**
 * Local release preflight: run the checks the release workflow runs, with the
 * clean-checkout compiler settings that a warm local `pnpm typecheck` can skip.
 *
 * A `tsc -b` build reuses tsbuildinfo, so a type error that only a clean CI
 * checkout sees (`exactOptionalPropertyTypes` in a referenced project) could
 * pass locally and fail the release. The forced aggregate builds below compile
 * every referenced project, then the normal official build, profile bundle
 * comparison, and catalogs run.
 *
 * Usage: `pnpm release:preflight` (or `pnpm run release:preflight -- --skip-build`).
 */

import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { pnpmCommand } from './process.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc'))
const skipBuild = process.argv.includes('--skip-build')

/** Run one step with inherited stdio and fail the preflight on a non-zero exit. */
function step(label: string, command: string, args: readonly string[]): void {
  process.stdout.write(`\n▸ ${label}\n  ${command} ${args.join(' ')}\n`)
  const result = spawnSync(command, [...args], { cwd: root, stdio: 'inherit' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    process.stderr.write(`\nrelease:preflight FAILED at ${label} (exit ${String(result.status)})\n`)
    process.exit(result.status ?? 1)
  }
}

function pnpm(args: readonly string[]): void {
  const [command, ...leading] = pnpmCommand()
  step(args.join(' '), command, [...leading, ...args])
}

if (!skipBuild) {
  // The release workflow builds the official artifacts (host, client, web).
  pnpm(['run', 'build:official'])
}

// A warm `tsc -b` may skip a project whose tsbuildinfo is current. The release
// runner starts from a clean checkout, so force a full referenced-project build.
step('force host compiler (clean-checkout strictness)', process.execPath, ['--max-old-space-size=8192', tsc, '-b', join(root, 'tsconfig.host.json'), '--force'])
step('force client compiler (clean-checkout strictness)', process.execPath, ['--max-old-space-size=8192', tsc, '-b', join(root, 'tsconfig.client.json'), '--force'])

pnpm(['run', 'verify-profile-bundles'])
step('verify fork removals', process.execPath, ['scripts/verify-fork-removals.mjs'])

for (const catalog of [
  'verify-config-catalog',
  'verify-dependency-catalog',
  'verify-session-format-catalog',
  'verify-persistence-catalog',
  'verify-cordis-catalog',
  'verify-cordis-api',
  'verify-cordis-inspect-catalog',
  'verify-client-catalog',
  'verify-tool-catalog',
  'verify-plugin-packages',
  'verify-profile-plugins',
]) {
  pnpm(['run', catalog])
}

process.stdout.write('\nrelease:preflight OK\n')
