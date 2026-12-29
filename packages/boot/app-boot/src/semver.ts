/**
 * Lazy `semver` loader. Version checks run during boot, but the package is
 * ~46 small files; loading it on first use keeps the password prompt and
 * wrong-password exits from paying for it.
 * @module @deepseek-ai/dsh-app-boot/semver
 */

import { createRequire } from 'node:module'

type Semver = typeof import('semver')

let cached: Semver | undefined

/** The `semver` module, loaded once on first call. */
export function semver(): Semver {
  cached ??= createRequire(import.meta.url)('semver') as Semver
  return cached
}
