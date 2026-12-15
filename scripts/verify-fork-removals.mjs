#!/usr/bin/env node
/**
 * Upstream-merge guard: fail when a fork removal documented in
 * `fork-removals.json` reappears in the tree.
 *
 * Checks package directories, package names in workspace manifests/tsconfig
 * paths, profile/preset/bundle composition rows, and the model-facing workflow
 * tool registration. Run by `pnpm release:preflight`.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const spec = JSON.parse(readFileSync(join(root, 'fork-removals.json'), 'utf8'))
const failures = []

function walk(dir, out) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'lib' || entry.name === 'dist' || entry.name === '.tmp') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path, out)
    else if (/\.(ts|tsx|mts|cts|js|mjs|json|yml|yaml|md)$/.test(entry.name)) out.push(path)
  }
}

for (const removal of spec.removals ?? []) {
  for (const rel of removal.removedPackages ?? []) {
    if (existsSync(join(root, rel))) failures.push(`removed package directory reappeared: ${rel}`)
  }
  for (const name of removal.removedPackageNames ?? []) {
    for (const manifest of ['package.json', 'tsconfig.base.json', 'tsconfig.host.json', 'tsconfig.client.json', 'pnpm-lock.yaml']) {
      const path = join(root, manifest)
      if (!existsSync(path)) continue
      const text = readFileSync(path, 'utf8')
      if (text.includes(name)) failures.push(`${manifest} references removed package ${name}`)
    }
  }
  // Composition rows: any shipped profile/preset/bundle/TUI YAML naming a removed id or package.
  const rowIds = removal.forbiddenProfileRows ?? []
  const rowNames = removal.removedPackageNames ?? []
  const yamlPaths = []
  for (const base of ['profile', 'packages/bundle', 'packages/experimental', 'apps', 'snapshots']) {
    const dir = join(root, base)
    if (!existsSync(dir)) continue
    const dirs = base === 'profile' ? [join(dir, 'web')] : [dir]
    for (const candidate of dirs) {
      const files = []
      walk(candidate, files)
      for (const file of files) {
        if (!/\.ya?ml$/.test(file)) continue
        if (file.includes('.backup-') || file.includes('/node_modules/')) continue
        yamlPaths.push(file)
      }
    }
  }
  for (const file of yamlPaths) {
    const text = readFileSync(file, 'utf8')
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      const id = /^\s*-\s+id:\s*['"]?([^\s'"]+)['"]?\s*$/.exec(lines[i])
      if (id !== null && rowIds.includes(id[1])) {
        failures.push(`${relative(root, file)}:${i + 1}: removed row id '${id[1]}' reappeared`)
      }
      const name = /^\s*name:\s*['"]?([^'"\s#]+)['"]?\s*(?:#.*)?$/.exec(lines[i])
      if (name !== null && rowNames.includes(name[1])) {
        failures.push(`${relative(root, file)}:${i + 1}: removed package '${name[1]}' reappeared in a composition`)
      }
    }
  }
  // Prompt/tool-group prose must not mention a removed tool by name.
  const promptFiles = [
    ...['orchestrator', 'sysadmin', 'creator'].map(name => `profile/web/presets/${name}/agent.cordis.yml`),
    'profile/web/cordis.patch.yml',
    'packages/subagent/tool-subagent/src/index.ts',
    'profile/web/packages/enpoi-tool-groups/src/catalog.ts',
    'profile/web/packages/enpoi-tool-groups/src/locales.ts',
  ]
  for (const toolName of removal.forbiddenToolNames ?? []) {
    const exact = new RegExp('\\b' + toolName + ' tool\\b|`' + toolName + '`|tool:' + toolName + "|'" + toolName + "'|\"" + toolName + '\"', 'i')
    for (const rel of promptFiles) {
      const path = join(root, rel)
      if (!existsSync(path)) continue
      const lines = readFileSync(path, 'utf8').split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        if (exact.test(lines[i])) failures.push(`${rel}:${i + 1}: prompt/tool-group text mentions removed tool '${toolName}'`)
      }
    }
  }
  // Model-facing registration of a removed tool name in packages/ source.
  for (const toolName of removal.forbiddenToolNames ?? []) {
    const files = []
    walk(join(root, 'packages'), files)
    for (const file of files) {
      if (!/\.(ts|tsx)$/.test(file) || file.includes('/tests/')) continue
      const text = readFileSync(file, 'utf8')
      const define = new RegExp(`name:\\s*['"]${toolName}['"][\\s\\S]{0,400}?defineTool|defineTool\\s*\\(\\s*\\{[\\s\\S]{0,200}?name:\\s*['"]${toolName}['"]`)
      if (define.test(text)) failures.push(`${relative(root, file)}: removed tool '${toolName}' is registered again`)
      if (/toolName:\s*['"]workflow['"]/.test(text)) failures.push(`${relative(root, file)}: removed tool name 'workflow' is configured again`)
    }
  }
}

if (failures.length > 0) {
  process.stderr.write('verify-fork-removals: FAILED\n')
  for (const failure of failures) process.stderr.write(`  - ${failure}\n`)
  process.stderr.write('See fork-removals.json for the reason/date and the migration that removes legacy rows.\n')
  process.exit(1)
}
console.log(`verify-fork-removals: OK (${spec.removals?.length ?? 0} documented removal(s))`)
