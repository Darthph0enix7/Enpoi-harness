/**
 * Lay out the portable harness as plain folders: no symlinks, no pnpm store,
 * and only the packages the portable bundle can reach. All systems share one
 * copy; their native parts are separate packages that sit side by side.
 *
 * usage: node scripts/usb/stage.mjs <out-dir> [--target linux-x64]...
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { homedir } from 'node:os'
import { platformPackages, supports } from './platform-packages.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const ALL_TARGETS = ['linux-x64', 'darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64']
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { target: { type: 'string', multiple: true, default: ALL_TARGETS } },
})
if (positionals.length !== 1) throw new Error('usage: stage.mjs <out-dir> [--target <os>-<arch>]...')
const out = resolve(positionals[0])
for (const name of values.target) if (!ALL_TARGETS.includes(name)) throw new Error(`unknown target ${name}; use ${ALL_TARGETS.join(', ')}`)
const targets = values.target.map((name) => { const [os, arch] = name.split('-'); return { name, os, arch } })
const platform = platformPackages(root, join(homedir(), '.cache/enpoi-usb/packages'), targets)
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
    if (dir !== dirname(dir)) continue
    if (local.has(name)) return realpathSync(local.get(name))
    // A downloaded platform package sits outside the workspace; its shared dependencies are in pnpm's hoisted folder.
    const hoisted = join(root, 'node_modules/.pnpm/node_modules', name)
    return !inWorkspace(from) && existsSync(join(hoisted, 'package.json')) ? realpathSync(hoisted) : undefined
  }
}

const inWorkspace = (dir) => {
  const parts = relative(root, dir).split(sep)
  return parts[0] !== '..' && !parts.includes('node_modules')
}

function ownImports(dir) {
  const names = new Set()
  for (const file of readdirSync(join(dir, 'lib')).filter(name => name.endsWith('.js'))) {
    const text = readFileSync(join(dir, 'lib', file), 'utf8')
    for (const match of text.matchAll(/["'`]((?:@[\w.-]+\/)?[a-z][\w.-]*)(?:\/[\w./-]*)?["'`]/g)) names.add(match[1])
  }
  return names
}

const missing = []
const infoCache = new Map()
async function info(dir) {
  const cached = infoCache.get(dir)
  if (cached !== undefined) return cached
  const manifest = readJson(join(dir, 'package.json'))
  const own = OWN_IMPORTS_ONLY.has(manifest.name) ? ownImports(dir) : undefined
  const deps = new Map()
  const add = async (map, optional) => {
    for (const [name, version] of Object.entries(map ?? {})) {
      if (deps.has(name) || name.startsWith('@types/') || (own !== undefined && !own.has(name))) continue
      const found = find(dir, name) ?? await platform.get(name, version)
      if (found === undefined) { if (!optional) missing.push(`${name} <- ${manifest.name}`); continue }
      const child = readJson(join(found, 'package.json'))
      if (!targets.some(target => supports(child.os, target.os) && supports(child.cpu, target.arch))) continue
      deps.set(name, found)
    }
  }
  const optionalPeers = new Set(Object.entries(manifest.peerDependenciesMeta ?? {}).filter(([, meta]) => meta.optional).map(([name]) => name))
  await add(manifest.dependencies, false)
  await add(manifest.optionalDependencies, true)
  await add(Object.fromEntries(Object.entries(manifest.peerDependencies ?? {}).filter(([name]) => !optionalPeers.has(name))), false)
  // Profile plugins are built with the harness packages external and declare some of them only for development.
  if (manifest.name.startsWith('dsh-enpoi-')) {
    for (const name of ownImports(dir)) if (local.has(name) && !deps.has(name)) deps.set(name, realpathSync(local.get(name)))
  }
  const result = { dir, name: manifest.name, id: `${manifest.name}@${manifest.version}`, manifest, deps }
  infoCache.set(dir, result)
  return result
}

// Bundle the start program here: a leftover one would run on the stick with old rules.
execFileSync(process.execPath, [join(root, 'node_modules/tsdown/dist/run.mjs'), '--config-loader', 'native'], { cwd: join(root, 'apps/usb'), stdio: 'inherit' })

/** One placed copy. `children` mirrors its node_modules folder. */
const app = { info: await info(join(root, 'apps/usb')), path: join(out, 'app'), children: new Map(), parent: undefined }
const bundle = await info(realpathSync(local.get('@deepseek-ai/dsh-usb-app')))
for (const name of bundle.manifest.dsh.portable.profilePackages) {
  if (!local.has(name)) throw new Error(`profile package is missing: ${name}`)
  bundle.deps.set(name, realpathSync(local.get(name)))
}
const visible = (node, name) => { for (let at = node; at !== undefined; at = at.parent) if (at.children.has(name)) return at.children.get(name) }
const queue = [app]
for (let node = queue.shift(); node !== undefined; node = queue.shift()) {
  for (const [name, dir] of node.info.deps) {
    const child = await info(dir)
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
    if (pkg === 'node-pty' && path[0] === 'prebuilds' && path.length === 2) return values.target.includes(name)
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

// Enrolment is per stick and carries a one-time secret; it must never be
// baked into the shared stick image.
const leakedEnrol = readdirSync(join(out, 'app'), { recursive: true })
  .map(entry => String(entry))
  .filter(entry => basename(entry) === 'enrol.json')
if (leakedEnrol.length > 0) {
  throw new Error(`enrol.json must not be shipped in the stick image: ${leakedEnrol.join(', ')}`)
}

// The terminal UI is a separate client process that attaches to the host over
// HTTP. It lives under app/tui so its @deepseek-ai/* imports resolve to the
// stick's single harness tree (app/node_modules) instead of a second copy.
const tuiSource = join(root, 'apps/enpoi-tui')
const tuiOut = join(out, 'app/tui')
if (!existsSync(join(tuiSource, 'lib/types/dsh-adapter/host-entry.js'))) {
  throw new Error('the terminal UI is not built; run scripts/build-enpoi-tui.sh before staging the stick')
}
if (!existsSync(join(tuiSource, 'node_modules/supports-hyperlinks/node_modules/supports-color'))) {
  throw new Error('the terminal UI node_modules is not the hoisted stick layout; run DSH_TUI_STICK=1 bash scripts/build-enpoi-tui.sh')
}
rmSync(tuiOut, { recursive: true, force: true })
mkdirSync(tuiOut, { recursive: true })
const TUI_SKIP_DIRS = new Set(['src', 'tests', 'test', '__tests__', 'docs', 'scripts', 'captures', 'coverage', 'benchmarks', 'example', 'examples'])
const TUI_SKIP_FILE = /(?:\.map|\.tsbuildinfo|\.[cm]?tsx?|\.md|\.markdown|\.pdb|\.i18n\.yaml)$/i
const TUI_KEEP_FILE = /^(?:licen[cs]e|notice|copying|third)/i
const tuiKeep = (source, base) => {
  const name = basename(source)
  const rel = relative(base, source).split(sep)
  if (rel[0] === '') return true
  const stat = lstatSync(source)
  if (stat.isSymbolicLink()) return false
  if (stat.isDirectory()) {
    if (TUI_SKIP_DIRS.has(name)) return false
    // The optional whale-girl sticker pack is 13 MB and off by default.
    if (rel[0] === 'assets' && name === 'whaleGirl') return false
    return true
  }
  if (TUI_KEEP_FILE.test(name)) return true
  if (rel[0] === 'guide') return true
  return !TUI_SKIP_FILE.test(name)
}
for (const entry of ['bin', 'lib', 'assets', 'locale', 'tui-profile', 'presets', 'guide', 'package.json', 'NOTICE', 'THIRD_PARTY_LICENSES', 'LICENSE', 'cordis.patch.yml', 'cordis.yml', 'cli']) {
  const source = join(tuiSource, entry)
  if (!existsSync(source)) continue
  cpSync(source, join(tuiOut, entry), { recursive: true, dereference: false, filter: source => tuiKeep(source, tuiSource) })
}

// Runtime dependencies only: @deepseek-ai/*, sharp and the native require
// helper resolve from app/node_modules; type-only packages are dropped.
const TUI_NM_SKIP = new Set(['.bin', '.pnpm', '.pnpm-workspace-state-v1.json', '@deepseek-ai', 'sharp', '@img', '@types', 'type-fest', 'undici-types'])
const tuiNmKeep = (source, base) => {
  const name = basename(source)
  const rel = relative(base, source).split(sep)
  if (rel[0] === '') return true
  const stat = lstatSync(source)
  // cpSync runs with dereference: true here, so workspace links become real files.
  if (stat.isSymbolicLink()) return true
  if (stat.isDirectory()) {
    if (TUI_SKIP_DIRS.has(name)) return false
    // Keep nested node_modules for version conflicts (e.g. supports-hyperlinks
    // needs supports-color 10 while another package needs 7), but not the
    // vendor packages' dev-only links.
    if (name === 'node_modules' && (rel[0] === '@dsh-std' || rel[0] === '@dsh-tui-vendor')) return false
    return true
  }
  if (TUI_KEEP_FILE.test(name)) return true
  return !TUI_SKIP_FILE.test(name)
}
const tuiNodeModules = join(tuiSource, 'node_modules')
const tuiOutNodeModules = join(tuiOut, 'node_modules')
mkdirSync(tuiOutNodeModules, { recursive: true })
for (const entry of readdirSync(tuiNodeModules)) {
  if (TUI_NM_SKIP.has(entry) || entry.startsWith('node-addon-require-builtin')) continue
  const source = join(tuiNodeModules, entry)
  cpSync(source, join(tuiOutNodeModules, entry), { recursive: true, dereference: true, filter: source => tuiNmKeep(source, tuiNodeModules) })
}
let tuiFiles = 0, tuiBytes = 0, tuiLinks = 0
const measureTui = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isSymbolicLink()) tuiLinks++
    else if (entry.isDirectory()) measureTui(path)
    else { tuiFiles++; tuiBytes += statSync(path).size }
  }
}
measureTui(tuiOut)
if (tuiLinks > 0) throw new Error(`${tuiLinks} symlinks in the terminal UI package`)
console.log(`terminal UI: ${tuiFiles} files, ${(tuiBytes / 1e6).toFixed(0)} MB, no links`)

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
const needed = targets.flatMap(({ name, os }) => [
  `@vscode/ripgrep-${name}/bin/rg${os === 'win32' ? '.exe' : ''}`,
  `@koromix/koffi-${name}/package.json`,
  `@img/sharp-${name}/package.json`,
  `node-pty/prebuilds/${name}`,
  // Windows locks files without an addon.
  ...os === 'win32' ? [] : [`@deepseek-ai/node-addon-system-${name}/bin/${os === 'linux' ? 'glibc/' : ''}system.node`],
])
const absent = needed.filter(path => !existsSync(join(out, 'app/node_modules', path)))
if (absent.length > 0) throw new Error(`native parts are missing:\n  ${absent.join('\n  ')}`)
if (links > 0) throw new Error(`${links} symlinks in the package`)
console.log(`${values.target.join(' ')}: ${count} packages, ${files} files, ${(bytes / 1e6).toFixed(0)} MB, no links`)
