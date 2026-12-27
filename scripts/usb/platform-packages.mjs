/**
 * Download the native packages of another system, exactly as pinned in
 * pnpm-lock.yaml, into a local cache. pnpm installs only the build host's own.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

/** Whether an npm `os`, `cpu`, or `libc` list admits one value. */
export const supports = (list, value) => list === undefined || (list.some(item => !item.startsWith('!'))
  ? list.includes(value)
  : !list.includes(`!${value}`))

/**
 * Open the lockfile's platform packages.
 * @param {string} root - repository root holding pnpm-lock.yaml.
 * @param {string} cache - folder that keeps verified, unpacked packages.
 * @param {{ os: string, arch: string }[]} targets - systems the package set is for.
 */
export function platformPackages(root, cache, targets) {
  // The repository root does not depend on yaml itself; the credentials package does.
  const { parse } = createRequire(join(root, 'packages/credentials/credentials-local/package.json'))('yaml')
  const { packages } = parse(readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'))
  mkdirSync(cache, { recursive: true })
  return {
    /** @returns {Promise<string | undefined>} the unpacked folder, or undefined when the package is for none of the targets. */
    async get(name, version) {
      const entry = packages[`${name}@${version}`]
      if (entry === undefined || (entry.os === undefined && entry.cpu === undefined)) return undefined
      if (!targets.some(target => supports(entry.os, target.os) && supports(entry.cpu, target.arch)
        && (target.os !== 'linux' || supports(entry.libc, 'glibc')))) return undefined
      const dir = join(cache, `${name.replace('/', '+')}@${version}`)
      if (existsSync(join(dir, 'package.json'))) return dir
      const [algorithm, expected] = entry.resolution.integrity.split(/-(.*)/s)
      const url = `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) })
      if (!response.ok) throw new Error(`${url} answered ${response.status}`)
      const body = Buffer.from(await response.arrayBuffer())
      if (createHash(algorithm).update(body).digest('base64') !== expected) throw new Error(`${name}@${version} does not match pnpm-lock.yaml`)
      const work = mkdtempSync(join(cache, '.unpack-'))
      try {
        writeFileSync(join(work, 'package.tgz'), body)
        const tar = spawnSync('tar', ['-xzf', 'package.tgz', '--one-top-level=out', '--strip-components=1'], { cwd: work, encoding: 'utf8' })
        if (tar.status !== 0) throw new Error(`cannot unpack ${name}@${version}: ${tar.stderr}`)
        renameSync(join(work, 'out'), dir)
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
      return dir
    },
  }
}
