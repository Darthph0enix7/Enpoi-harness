/**
 * Build manifest for the USB stick: every shipped file with its size and
 * SHA-256, so a copy onto exFAT (or any other filesystem) can be verified
 * file by file before the smoke runs.
 *
 * The manifest itself and the stick's `data/` folder are not part of it.
 * Metadata files a desktop system may drop (`.DS_Store`, `._*`, Spotlight and
 * fsevents folders) are rejected by verification.
 *
 * usage: node scripts/usb/manifest.mjs write <stick-dir>
 *        node scripts/usb/manifest.mjs verify <stick-dir>
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { parseArgs } from 'node:util'

export const MANIFEST_NAME = 'manifest.json'
export const FORMAT_VERSION = 1

const FORBIDDEN_METADATA = [
  /(^|\/)\.DS_Store$/,
  /(^|\/)\._/,
  /(^|\/)\.Spotlight-V100(\/|$)/,
  /(^|\/)\.fseventsd(\/|$)/,
  /(^|\/)\.Trashes(\/|$)/,
  /(^|\/)\.TemporaryItems(\/|$)/,
  /(^|\/)\.VolumeIcon\.icns$/,
]
// macOS may recreate these at the volume root after mount; they are OS state,
// not stick content. Nested copies are still rejected.
const ROOT_SYSTEM_FOLDERS = [
  /^\.Spotlight-V100(\/|$)/,
  /^\.fseventsd(\/|$)/,
]
const ALLOWED_EXTRA = [
  /^data(\/|$)/,
  /^System Volume Information(\/|$)/,
  /^\$RECYCLE\.BIN(\/|$)/,
  /^lost\+found(\/|$)/,
]

function posix(path) {
  return path.split(sep).join('/')
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function walk(root, visit) {
  const visitDir = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      const rel = posix(relative(root, path))
      if (entry.isSymbolicLink()) {
        visit(rel, path, 'symlink')
        continue
      }
      if (entry.isDirectory()) {
        if (rel === 'data') continue
        visitDir(path)
        continue
      }
      if (entry.isFile()) visit(rel, path, 'file')
    }
  }
  visitDir(root)
}

/** Every shipped file under `root`, as sorted repository-style paths. */
export function listStickFiles(root) {
  const files = []
  walk(root, (rel, _path, kind) => {
    if (kind === 'symlink') throw new Error(`stick contains a symlink: ${rel}`)
    if (rel === MANIFEST_NAME) return
    files.push(rel)
  })
  return files.sort()
}

/**
 * Write `manifest.json` for the stick at `root`.
 * @param {string} root - assembled stick directory.
 * @returns {{ formatVersion: number, files: Record<string, { size: number, sha256: string }> }}
 */
export function writeManifest(root) {
  const files = {}
  for (const rel of listStickFiles(root)) {
    const path = join(root, ...rel.split('/'))
    const stat = lstatSync(path)
    files[rel] = { size: stat.size, sha256: sha256(path) }
  }
  const manifest = { formatVersion: FORMAT_VERSION, files }
  writeFileSync(join(root, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

/**
 * Verify every file in the stick against its manifest.
 * @param {string} root - stick directory (possibly on exFAT).
 * @returns {{ ok: boolean, errors: string[], checked: number, bytes: number }}
 */
export function verifyManifest(root) {
  const errors = []
  const manifestPath = join(root, MANIFEST_NAME)
  if (!existsSync(manifestPath)) {
    return { ok: false, errors: [`missing ${MANIFEST_NAME}`], checked: 0, bytes: 0 }
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return { ok: false, errors: [`cannot read ${MANIFEST_NAME}: ${error instanceof Error ? error.message : String(error)}`], checked: 0, bytes: 0 }
  }
  if (manifest?.formatVersion !== FORMAT_VERSION || typeof manifest.files !== 'object' || manifest.files === null) {
    return { ok: false, errors: [`${MANIFEST_NAME} has an unsupported format`], checked: 0, bytes: 0 }
  }
  const expected = manifest.files
  let checked = 0
  let bytes = 0
  for (const [rel, entry] of Object.entries(expected)) {
    if (rel === '' || rel.startsWith('/') || rel.split('/').some(part => part === '' || part === '.' || part === '..')) {
      errors.push(`invalid manifest path: ${rel}`)
      continue
    }
    if (FORBIDDEN_METADATA.some(pattern => pattern.test(rel))) {
      errors.push(`manifest lists metadata file: ${rel}`)
      continue
    }
    const path = join(root, ...rel.split('/'))
    let stat
    try {
      stat = lstatSync(path)
    } catch {
      errors.push(`missing: ${rel}`)
      continue
    }
    if (stat.isSymbolicLink()) {
      errors.push(`symlink: ${rel}`)
      continue
    }
    if (!stat.isFile()) {
      errors.push(`not a file: ${rel}`)
      continue
    }
    if (stat.size !== entry.size) {
      errors.push(`size differs: ${rel} (expected ${entry.size}, found ${stat.size})`)
      continue
    }
    const actual = sha256(path)
    if (actual !== entry.sha256) {
      errors.push(`content differs: ${rel}`)
      continue
    }
    checked++
    bytes += stat.size
  }
  walk(root, (rel, _path, kind) => {
    if (rel === MANIFEST_NAME) return
    if (ROOT_SYSTEM_FOLDERS.some(pattern => pattern.test(rel))) return
    if (kind === 'symlink') {
      errors.push(`symlink: ${rel}`)
      return
    }
    if (Object.hasOwn(expected, rel)) return
    if (ALLOWED_EXTRA.some(pattern => pattern.test(rel))) return
    if (FORBIDDEN_METADATA.some(pattern => pattern.test(rel))) {
      errors.push(`metadata file: ${rel}`)
      return
    }
    errors.push(`unexpected file: ${rel}`)
  })
  return { ok: errors.length === 0, errors, checked, bytes }
}

function main() {
  const { positionals } = parseArgs({ allowPositionals: true })
  const [command, dir] = positionals
  if ((command !== 'write' && command !== 'verify') || dir === undefined || positionals.length !== 2) {
    throw new Error('usage: manifest.mjs write|verify <stick-dir>')
  }
  if (command === 'write') {
    const manifest = writeManifest(dir)
    const count = Object.keys(manifest.files).length
    console.log(`manifest: wrote ${count} files to ${join(dir, MANIFEST_NAME)}`)
    return
  }
  const result = verifyManifest(dir)
  if (!result.ok) {
    for (const error of result.errors.slice(0, 50)) console.error(`manifest: ${error}`)
    if (result.errors.length > 50) console.error(`manifest: ... and ${result.errors.length - 50} more`)
    console.error(`manifest: ${result.errors.length} problem(s) in ${dir}`)
    process.exit(1)
  }
  console.log(`manifest: verified ${result.checked} files (${(result.bytes / 1e6).toFixed(0)} MB) in ${dir}`)
}

if (import.meta.main) main()
