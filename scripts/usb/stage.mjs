/**
 * Lay out the portable harness as plain folders: no symlinks, no pnpm store,
 * and only the packages the portable bundle can reach.
 *
 * usage: node scripts/usb/stage.mjs <out-dir> [--os linux|darwin|win32] [--arch x64|arm64]
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { os: { type: 'string', default: process.platform }, arch: { type: 'string', default: process.arch } },
})
if (positionals.length !== 1) throw new Error('usage: stage.mjs <out-dir> [--os <os>] [--arch <arch>]')
const out = resolve(positionals[0])
const target = `${values.os}-${values.arch}`
const readJson = file => JSON.parse(readFileSync(file, 'utf8'))

/** Bundles name every row they can mount as a dependency; here only their own code counts. */
const OWN_IMPORTS_ONLY = new Set(['@deepseek-ai/dsh-web-app'])
const SKIP_DIRS = new Set(['node_modules', '.git', 'test', 'tests', '__tests__', 'docs', 'example', 'examples', 'benchmarks', 'coverage'])
const SKIP_FILE = /(?:\.map|\.tsbuildinfo|\.[cm]?tsx?|\.cc|\.h|\.gyp|\.md|\.markdown|\.pdb|\.i18n\.yaml)$/i
const KEEP_FILE = /^(?:licen[cs]e|notice|copying|third)/i

function localPackages() {
  const found = new Map()
  const scan = (dir, depth) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || ['node_modules', 'lib', 'src', 'dist'].includes(entry.name)) continue
      const path = join(dir, entry.name)
      if (existsSync(join(path, 'package.json'))) found.set(readJson(join(path, 'package.json')).name, path)
      if (depth > 0) scan(path, depth - 1)
    }
  }
  scan(join(root, 'packages'), 1)
  scan(join(root, 'vendor'), 0)
  scan(join(root, 'profile/web/packages'), 0)
  scan(join(root, 'native/system'), 1)
  scan(join(root, 'apps'), 0)
  return found
}
const local = localPackages()

/** Resolve like Node does, then fall back to a workspace package of that name. */
function find(from, name) {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate)
    if (dir === dirname(dir)) return local.has(name) ? realpathSync(local.get(name)) : undefined
  }
}

const inWorkspace = dir => !relative(root, dir).split(sep).includes('node_modules')

function ownImports(dir) {
  const names = new Set()
  for (const file of readdirSync(join(dir, 'lib')).filter(name => name.endsWith('.js'))) {
    const text = readFileSync(join(dir, 'lib', file), 'utf8')
    for (const match of text.matchAll(/["'`]((?:@[\w.-]+\/)?[a-z][\w.-]*)(?:\/[\w./-]*)?["'`]/g)) names.add(match[1])
  }
  return names
}

const supports = (list, value) => list === undefined || (list.some(item => !item.startsWith('!'))
  ? list.includes(value)
  : !list.includes(`!${value}`))

const missing = []
const infoCache = new Map()
function info(dir) {
  const cached = infoCache.get(dir)
  if (cached !== undefined) return cached
  const manifest = readJson(join(dir, 'package.json'))
  const own = OWN_IMPORTS_ONLY.has(manifest.name) ? ownImports(dir) : undefined
  const deps = new Map()
  const add = (map, optional) => {
    for (const name of Object.keys(map ?? {})) {
      if (deps.has(name) || name.startsWith('@types/') || (own !== undefined && !own.has(name))) continue
      const found = find(dir, name)
      if (found === undefined) { if (!optional) missing.push(`${name} <- ${manifest.name}`); continue }
      const child = readJson(join(found, 'package.json'))
      if (!supports(child.os, values.os) || !supports(child.cpu, values.arch)) continue
      deps.set(name, found)
    }
  }
  const optionalPeers = new Set(Object.entries(manifest.peerDependenciesMeta ?? {}).filter(([, meta]) => meta.optional).map(([name]) => name))
  add(manifest.dependencies, false)
  add(manifest.optionalDependencies, true)
  add(Object.fromEntries(Object.entries(manifest.peerDependencies ?? {}).filter(([name]) => !optionalPeers.has(name))), false)
  // Profile plugins are built with the harness packages external and declare some of them only for development.
  if (manifest.name.startsWith('dsh-enpoi-')) {
    for (const name of ownImports(dir)) if (local.has(name) && !deps.has(name)) deps.set(name, realpathSync(local.get(name)))
  }
  const result = { dir, name: manifest.name, id: `${manifest.name}@${manifest.version}`, manifest, deps }
  infoCache.set(dir, result)
  return result
}

/** One placed copy. `children` mirrors its node_modules folder. */
const app = { info: info(join(root, 'apps/usb')), path: join(out, 'app'), children: new Map(), parent: undefined }
const bundle = info(realpathSync(local.get('@deepseek-ai/dsh-usb-app')))
for (const name of bundle.manifest.dsh.portable.profilePackages) {
  if (!local.has(name)) throw new Error(`profile package is missing: ${name}`)
  bundle.deps.set(name, realpathSync(local.get(name)))
}
const visible = (node, name) => { for (let at = node; at !== undefined; at = at.parent) if (at.children.has(name)) return at.children.get(name) }
const queue = [app]
for (let node = queue.shift(); node !== undefined; node = queue.shift()) {
  for (const [name, dir] of node.info.deps) {
    const child = info(dir)
    const seen = visible(node, name)
    if (seen?.info.id === child.id) continue
    const holder = seen === undefined ? app : node
    const placed = { info: child, path: join(holder.path, 'node_modules', name), children: new Map(), parent: holder }
    holder.children.set(name, placed)
    queue.push(placed)
  }
}
if (missing.length > 0) throw new Error(`packages not installed:\n  ${[...new Set(missing)].join('\n  ')}`)

function keep(source, pkg, base) {
  const name = basename(source)
  const path = relative(base, source).split(sep)
  if (path[0] === '') return true
  const stat = lstatSync(source)
  if (stat.isSymbolicLink()) return false
  if (stat.isDirectory()) {
    if (SKIP_DIRS.has(name) && (path.length === 1 || name === 'node_modules')) return false
    if (inWorkspace(base) && path.length === 1 && name === 'src') return false
    if (pkg === 'node-pty' && path[0] === 'prebuilds' && path.length === 2) return name === target
    if (pkg === 'node-pty' && path.length === 1) return ['lib', 'prebuilds'].includes(name)
    return true
  }
  if (KEEP_FILE.test(name)) return true
  if (inWorkspace(base) && path.length === 1 && /^(?:tsconfig|tsdown|vitest|README)/.test(name)) return false
  return !SKIP_FILE.test(name)
}

rmSync(join(out, 'app'), { recursive: true, force: true })
let count = 0
const place = (node) => {
  mkdirSync(node.path, { recursive: true })
  const base = node.info.dir
  cpSync(base, node.path, { recursive: true, dereference: false, filter: source => keep(source, node.info.name, base) })
  const { devDependencies: _dev, scripts: _scripts, ...manifest } = node.info.manifest
  if (OWN_IMPORTS_ONLY.has(node.info.name)) manifest.dependencies = Object.fromEntries(Object.entries(manifest.dependencies).filter(([name]) => node.info.deps.has(name)))
  if (node.info === bundle) manifest.dependencies = { ...manifest.dependencies, ...Object.fromEntries(bundle.manifest.dsh.portable.profilePackages.map(name => [name, '*'])) }
  writeFileSync(join(node.path, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  count++
  for (const child of node.children.values()) place(child)
}
place(app)

let files = 0, bytes = 0, links = 0
const measure = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isSymbolicLink()) links++
    else if (entry.isDirectory()) measure(path)
    else { files++; bytes += statSync(path).size }
  }
}
measure(join(out, 'app'))
if (links > 0) throw new Error(`${links} symlinks in the package`)
console.log(`${target}: ${count} packages, ${files} files, ${(bytes / 1e6).toFixed(0)} MB, no links`)
