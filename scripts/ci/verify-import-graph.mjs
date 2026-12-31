/**
 * Compare the real imports in tests and sources against the selection graph.
 *
 * Reports:
 *   - imports of another workspace/profile package that are not declared in
 *     package.json (the selection graph still follows them);
 *   - any import edge the selection would miss (a hard failure);
 *   - how many scripts specs a package change selects.
 *
 * usage: node scripts/ci/verify-import-graph.mjs [--root <dir>]
 */
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  buildImportGraph,
  selectAffectedTests,
  workspacePackages,
  profilePackages,
} from './affected-tests.mjs'

function manifestNames(manifest) {
  const names = new Set()
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const name of Object.keys(manifest[field] ?? {})) names.add(name)
  }
  return names
}

function representativePath(dir) {
  return `${dir}/src/index.ts`
}

function main() {
  const { values } = parseArgs({ options: { root: { type: 'string', default: process.cwd() } }, allowPositionals: false })
  const root = resolve(values.root)
  const graph = buildImportGraph(root)
  const packages = workspacePackages(root)
  const profile = profilePackages(root)
  const missing = []
  const undeclared = []

  const rootTestsByTarget = new Map()
  for (const [file, targets] of graph.rootTestImports) {
    for (const target of targets) {
      const key = `${target.kind}:${target.dir}`
      if (!rootTestsByTarget.has(key)) rootTestsByTarget.set(key, [])
      rootTestsByTarget.get(key).push(file)
    }
  }
  const profileTestsByTarget = new Map()
  for (const [file, targets] of graph.profileTestImports) {
    for (const target of targets) {
      const key = `${target.kind}:${target.dir}`
      if (!profileTestsByTarget.has(key)) profileTestsByTarget.set(key, [])
      profileTestsByTarget.get(key).push(file)
    }
  }

  const selectionCache = new Map()
  const selectionFor = (changedPath) => {
    if (!selectionCache.has(changedPath)) selectionCache.set(changedPath, selectAffectedTests(root, [changedPath], graph))
    return selectionCache.get(changedPath)
  }
  const checkSelection = (changedPath, expectedRoot, expectedProfile, label) => {
    const selection = selectionFor(changedPath)
    for (const file of expectedRoot) {
      if (selection.root.mode !== 'all' && !selection.root.files.includes(file)) {
        missing.push(`${label}: root test ${file} imports the changed package but is not selected`)
      }
    }
    for (const file of expectedProfile) {
      if (selection.profile.mode !== 'all' && !selection.profile.files.includes(file)) {
        missing.push(`${label}: profile test ${file} imports the changed package but is not selected`)
      }
    }
  }

  for (const entry of packages.byDir.values()) {
    checkSelection(
      representativePath(entry.dir),
      rootTestsByTarget.get(`workspace:${entry.dir}`) ?? [],
      profileTestsByTarget.get(`workspace:${entry.dir}`) ?? [],
      `workspace ${entry.dir}`,
    )
  }
  for (const entry of profile.byDir.values()) {
    checkSelection(
      representativePath(entry.dir),
      rootTestsByTarget.get(`profile:${entry.dir}`) ?? [],
      profileTestsByTarget.get(`profile:${entry.dir}`) ?? [],
      `profile ${entry.dir}`,
    )
  }

  for (const entry of packages.byDir.values()) {
    const declared = manifestNames(entry.manifest)
    for (const targetDir of graph.workspaceSourceImports.get(entry.dir) ?? []) {
      const target = packages.byDir.get(targetDir)
      if (target === undefined) continue
      if (!declared.has(target.name)) {
        undeclared.push(`${entry.dir} imports ${target.name} (${targetDir}) without declaring it`)
      }
      checkSelection(
        representativePath(targetDir),
        rootTestsByTarget.get(`workspace:${targetDir}`) ?? [],
        profileTestsByTarget.get(`workspace:${targetDir}`) ?? [],
        `workspace source ${entry.dir} -> ${targetDir}`,
      )
    }
  }

  for (const entry of profile.byDir.values()) {
    const declared = manifestNames(entry.manifest)
    for (const target of graph.profileSourceImports.get(entry.dir) ?? []) {
      const targetEntry = target.kind === 'workspace' ? packages.byDir.get(target.dir) : profile.byDir.get(target.dir)
      if (targetEntry === undefined) continue
      if (!declared.has(targetEntry.name)) {
        undeclared.push(`${entry.dir} imports ${targetEntry.name} (${target.dir}) without declaring it`)
      }
    }
  }

  const sample = selectAffectedTests(root, [representativePath('packages/account/deepseek-account')], graph)
  const scriptsSelected = sample.root.mode === 'all'
    ? 'all'
    : String(sample.root.files.filter(file => file.startsWith('scripts/')).length)

  console.log(`workspace packages: ${packages.byDir.size}`)
  console.log(`profile plugins: ${profile.byDir.size}`)
  console.log(`root tests: ${graph.rootTests.length}`)
  console.log(`profile tests: ${graph.profileTests.length}`)
  console.log(`root test import edges: ${[...graph.rootTestImports.values()].reduce((n, set) => n + set.size, 0)}`)
  console.log(`profile test import edges: ${[...graph.profileTestImports.values()].reduce((n, set) => n + set.size, 0)}`)
  console.log(`workspace source import edges: ${[...graph.workspaceSourceImports.values()].reduce((n, set) => n + set.size, 0)}`)
  console.log(`profile source import edges: ${[...graph.profileSourceImports.values()].reduce((n, set) => n + set.size, 0)}`)
  console.log(`scripts specs selected for a package change: ${scriptsSelected}`)
  console.log(`undeclared imports: ${undeclared.length}`)
  for (const line of undeclared.slice(0, 100)) console.log(`  ${line}`)
  if (undeclared.length > 100) console.log(`  ... and ${undeclared.length - 100} more`)
  console.log(`missing selection edges: ${missing.length}`)
  for (const line of missing.slice(0, 100)) console.log(`  ${line}`)
  if (missing.length > 100) console.log(`  ... and ${missing.length - 100} more`)
  if (missing.length > 0) process.exit(1)
}

main()
