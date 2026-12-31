/**
 * Assemble the complete stick: the app, Node for every system, and one start
 * script per system. Copy the result onto a stick; an existing data folder on
 * the stick is not part of it and stays.
 *
 * usage: node scripts/usb/build.mjs <out-dir>
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeManifest } from './manifest.mjs'

const NODE_VERSION = '24.22.3'
const RUNTIMES = {
  'linux-x64': { archive: 'node-v24.22.3-linux-x64.tar.xz', member: 'bin/node', file: 'node', sha256: '4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb' },
  'darwin-arm64': { archive: 'node-v24.22.3-darwin-arm64.tar.gz', member: 'bin/node', file: 'node', sha256: 'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd' },
  'darwin-x64': { archive: 'node-v24.22.3-darwin-x64.tar.gz', member: 'bin/node', file: 'node', sha256: '977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7' },
  'win32-x64': { archive: 'node-v24.22.3-win-x64.zip', member: 'node.exe', file: 'node.exe', sha256: 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f' },
  'win32-arm64': { archive: 'node-v24.22.3-win-arm64.zip', member: 'node.exe', file: 'node.exe', sha256: 'b3cc74a295b39d4f273271e96f58c06dd2b35757ca12abec64c7d0598b434f14' },
}

if (process.argv.length !== 3) throw new Error('usage: build.mjs <out-dir>')
const here = dirname(fileURLToPath(import.meta.url))
const out = resolve(process.argv[2])
const cache = join(homedir(), '.cache/enpoi-usb/node')
mkdirSync(cache, { recursive: true })
mkdirSync(out, { recursive: true })

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { maxBuffer: 512 * 1024 * 1024, ...options })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed: ${String(result.stderr ?? '').trim()}`)
  return result.stdout
}

const sha256 = body => createHash('sha256').update(body).digest('hex')

run(process.execPath, [join(here, 'stage.mjs'), out], { stdio: 'inherit' })

for (const [target, runtime] of Object.entries(RUNTIMES)) {
  const archive = join(cache, runtime.archive)
  if (!existsSync(archive) || sha256(readFileSync(archive)) !== runtime.sha256) {
    const response = await fetch(`https://nodejs.org/dist/v${NODE_VERSION}/${runtime.archive}`, { signal: AbortSignal.timeout(300_000) })
    if (!response.ok) throw new Error(`${runtime.archive}: HTTP ${response.status}`)
    const body = Buffer.from(await response.arrayBuffer())
    if (sha256(body) !== runtime.sha256) throw new Error(`${runtime.archive} does not match its pinned checksum`)
    writeFileSync(`${archive}.part`, body)
    renameSync(`${archive}.part`, archive)
  }
  const member = `${runtime.archive.replace(/\.(?:tar\.[a-z]+|zip)$/, '')}/${runtime.member}`
  const dir = join(out, 'node', target)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const binary = runtime.archive.endsWith('.zip') ? run('unzip', ['-p', archive, member]) : run('tar', ['-xOf', archive, member])
  writeFileSync(join(dir, runtime.file), binary, { mode: 0o755 })
}

for (const name of readdirSync(join(here, 'start'))) {
  copyFileSync(join(here, 'start', name), join(out, name))
  chmodSync(join(out, name), 0o755)
}
const manifest = writeManifest(out)
console.log(`stick ready in ${out} (${Object.keys(manifest.files).length} files in manifest.json)`)
