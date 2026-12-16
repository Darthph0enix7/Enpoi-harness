/**
 * Fail when a profile package intended as a host plugin is never mounted.
 *
 * A package under `profile/web/packages` is mounted when either:
 *   - its name is listed in the profile manifest's `dsh.profile.bundles`, or
 *   - a profile/preset composition row names it (`name: '<package>'`) so a
 *     preset, group, or operator row mounts it (e.g. enpoi-oracle, enpoi-debug,
 *     enpoi-tool-groups in the shipped presets), or
 *   - `profile/web/plugin-mounts.json` explicitly lists it as intentionally
 *     non-mounted (opt-in, library, separate-profile) with a reason.
 *
 * This is the regression guard for the dsh-enpoi-power incident: the plugin
 * package shipped in the profile tree and its bundle patch existed, but it was
 * absent from `dsh.profile.bundles`, so the host booted without it. Run by
 * `pnpm release:preflight`.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const profile = join(root, 'profile', 'web')

interface Manifest {
  readonly dependencies?: Record<string, string>
  readonly dsh?: { readonly profile?: { readonly bundles?: readonly string[] } }
}

interface MountExceptions {
  readonly nonMounted?: Record<string, { readonly kind?: string; readonly reason?: string }>
}

const ALLOWED_KINDS = new Set(['opt-in', 'library', 'separate-profile', 'dead'])

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

function yamlFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    const stat = statSync(path)
    if (stat.isDirectory()) files.push(...yamlFiles(path))
    else if (/\.ya?ml$/.test(entry)) files.push(path)
  }
  return files
}

export interface ProfilePluginCheck {
  readonly failures: readonly string[]
  readonly mountedByBundle: readonly string[]
  readonly mountedByRow: readonly string[]
  readonly nonMounted: readonly { readonly name: string; readonly kind: string; readonly reason: string }[]
}

/**
 * Inspect one profile root and report every unmounted package.
 * @param profileDir - absolute profile directory containing package.json and packages/.
 * @returns mounted rows and any unaccounted package failures.
 */
export function checkProfilePlugins(profileDir: string): ProfilePluginCheck {
  const manifest = readJson<Manifest>(join(profileDir, 'package.json'))
  const bundles = new Set(manifest.dsh?.profile?.bundles ?? [])
  const dependencies = manifest.dependencies ?? {}
  const exceptionsPath = join(profileDir, 'plugin-mounts.json')
  const exceptions: MountExceptions = existsSync(exceptionsPath)
    ? readJson<MountExceptions>(exceptionsPath)
    : {}
  const nonMountedManifest = exceptions.nonMounted ?? {}
  const rows = rowNamesFor(profileDir)
  const packagesDir = join(profileDir, 'packages')
  const packageNames: string[] = []
  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir)) {
      const manifestPath = join(packagesDir, entry, 'package.json')
      if (!existsSync(manifestPath)) continue
      const pkg = readJson<{ readonly name?: string }>(manifestPath)
      if (typeof pkg.name === 'string') packageNames.push(pkg.name)
    }
  }
  packageNames.sort()
  const mountedByBundle: string[] = []
  const mountedByRow: string[] = []
  const nonMounted: { name: string; kind: string; reason: string }[] = []
  const failures: string[] = []
  for (const name of packageNames) {
    if (bundles.has(name)) {
      mountedByBundle.push(name)
      continue
    }
    if (rows.has(name)) {
      mountedByRow.push(name)
      continue
    }
    const exception = Object.hasOwn(nonMountedManifest, name) ? nonMountedManifest[name] : undefined
    if (exception !== undefined) {
      if (exception.reason === undefined || exception.reason.trim() === '') {
        failures.push(`${name}: plugin-mounts.json entry needs a non-empty reason`)
      } else if (exception.kind === undefined || !ALLOWED_KINDS.has(exception.kind)) {
        failures.push(`${name}: plugin-mounts.json kind must be one of ${[...ALLOWED_KINDS].join(', ')}`)
      } else {
        nonMounted.push({ name, kind: exception.kind, reason: exception.reason })
      }
      continue
    }
    failures.push(
      `${name}: profile package is neither in dsh.profile.bundles, referenced by any profile/preset row, `
      + 'nor classified in profile/web/plugin-mounts.json (opt-in/library/separate-profile/dead with reason)',
    )
  }
  for (const name of Object.keys(nonMountedManifest)) {
    if (!packageNames.includes(name)) {
      failures.push(`${name}: listed in plugin-mounts.json but no profile/web/packages package declares that name`)
    } else if (bundles.has(name) || rows.has(name)) {
      failures.push(`${name}: listed in plugin-mounts.json but is actually mounted; remove the stale exception`)
    }
  }
  // A bundle or row that names a profile package must also be an installed dependency so
  // the profile node_modules link exists at runtime.
  for (const name of packageNames) {
    if ((bundles.has(name) || rows.has(name)) && dependencies[name] === undefined) {
      failures.push(`${name}: mounted but missing from profile/web/package.json dependencies`)
    }
  }
  return { failures, mountedByBundle, mountedByRow, nonMounted }
}

function rowNamesFor(profileDir: string): Set<string> {
  const names = new Set<string>()
  const files = [join(profileDir, 'cordis.patch.yml'), join(profileDir, 'cordis.yml')]
  const presets = join(profileDir, 'presets')
  if (existsSync(presets)) files.push(...yamlFiles(presets))
  const pattern = /^\s*(?:-\s*)?name:\s*['"]?([@A-Za-z0-9._/-]+)['"]?\s*(?:#.*)?$/
  for (const file of files) {
    if (!existsSync(file)) continue
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const match = pattern.exec(line)
      if (match?.[1] !== undefined) names.add(match[1])
    }
  }
  return names
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkProfilePlugins(profile)
  if (result.failures.length > 0) {
    process.stderr.write('verify-profile-plugins: FAILED\n')
    for (const failure of result.failures) process.stderr.write(`  - ${failure}\n`)
    process.exit(1)
  }
  process.stdout.write(
    `verify-profile-plugins: OK (${result.mountedByBundle.length} bundle-mounted, `
    + `${result.mountedByRow.length} row-mounted, ${result.nonMounted.length} classified non-mounted)\n`,
  )
}
