/**
 * Fail when a committed profile plugin bundle differs from a fresh build of
 * its sources. The release workflow ships the committed `lib/` bytes, so a
 * truncated or stale bundle must fail here instead of at release smoke time.
 *
 * `profile/web/build-plugins.sh` normally verifies fingerprints and rebuilds a
 * stale bundle in place. `VERIFY_ONLY=1` rebuilds each bundle to a temporary
 * file and compares its SHA-256 with the committed `lib/index.js` without
 * writing either artifact or fingerprint.
 */

import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const script = join(root, 'profile', 'web', 'build-plugins.sh')
const profile = join(root, 'profile', 'web')

const result = spawnSync('bash', [script, profile], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, VERIFY_ONLY: '1' },
})
if (result.error !== undefined) {
  process.stderr.write(`verify-profile-bundles: ${result.error.message}\n`)
  process.exit(2)
}
process.exit(result.status ?? 1)
