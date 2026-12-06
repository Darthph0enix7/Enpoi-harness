#!/usr/bin/env node
/**
 * Project the harness `@deepseek-ai/*` workspace packages that a profile
 * plugin declares as peer dependencies into `<profile>/node_modules`.
 *
 * A prebuilt install creates these links during the profile dependency step
 * (`@deepseek-ai/*` rows in the profile's `node_modules`), so a source
 * declaration build (`tsc`, used by `build:types` producers such as
 * `enpoi-whiteboard`) resolves the same peer imports the runtime will. A bare
 * release checkout has no profile install, so without this step a declaration
 * producer fails with `TS2307 Cannot find module '@deepseek-ai/…'` even though
 * the prebuilt JS bundle verifies. Links are relative so the staged release
 * tree stays relocatable.
 *
 * Usage: node scripts/profile-release-links.mjs <profile-root> <harness-root>
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const harness = realpathSync(process.argv[3] ?? join(scriptDir, '..'))
const profile = realpathSync(process.argv[2] ?? join(harness, 'profile/web'))

function manifest(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined }
}

/** Every workspace package by name, resolved to its real directory. */
const byName = new Map()
function collect(parent) {
  let entries
  try { entries = readdirSync(parent, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(parent, entry.name)
    const pkg = manifest(join(dir, 'package.json'))
    if (pkg !== undefined && typeof pkg.name === 'string') byName.set(pkg.name, realpathSync(dir))
  }
}
for (const group of readdirSync(join(harness, 'packages'), { withFileTypes: true })) {
  if (group.isDirectory()) collect(join(harness, 'packages', group.name))
}
collect(join(harness, 'vendor'))
collect(join(harness, 'apps'))

/** Read every `@deepseek-ai/<name>` specifier a package's sources import. */
function importedHarnessNames(srcDir) {
  const names = new Set()
  const walk = (dir) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { walk(path); continue }
      if (!/\.(?:ts|tsx|mts|cts)$/.test(entry.name)) continue
      let text
      try { text = readFileSync(path, 'utf8') } catch { continue }
      for (const match of text.matchAll(/['"](@deepseek-ai\/[^'"/]+)(?:\/[^'"]*)?['"]/g)) names.add(match[1])
    }
  }
  walk(srcDir)
  return names
}

/** The profile plugin manifests that may be declaration producers. */
const packagesDir = join(profile, 'packages')
let created = 0
for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const packageDir = join(packagesDir, entry.name)
  const pkg = manifest(join(packageDir, 'package.json'))
  if (pkg === undefined) continue
  const declared = [
    ...Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies }),
    ...importedHarnessNames(join(packageDir, 'src')),
  ].filter(name => name.startsWith('@deepseek-ai/'))
  for (const name of declared) {
    const target = byName.get(name)
    if (target === undefined) continue
    const link = join(profile, 'node_modules', name)
    const wanted = relative(dirname(link), target)
    const stat = lstatSync(link, { throwIfNoEntry: false })
    if (stat === undefined) {
      mkdirSync(dirname(link), { recursive: true })
      symlinkSync(wanted, link, 'dir')
      created += 1
    } else if (stat.isSymbolicLink() && readlinkSync(link) !== wanted) {
      // Repoint only a link that already resolves inside this harness; a
      // foreign/installer-owned target is left alone.
      let resolved
      try { resolved = realpathSync(link) } catch { resolved = undefined }
      if (resolved !== undefined && (resolved === target || resolved.startsWith(`${harness}/`))) {
        symlinkSync(wanted, link, 'dir')
        created += 1
      }
    }
  }
}
if (created > 0) console.log(`profile links: projected ${created} @deepseek-ai peer link(s) into ${relative(harness, profile)}/node_modules`)
