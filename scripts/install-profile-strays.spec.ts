/**
 * Release-owned profile package directories.
 *
 * An untracked file left in a shipped plugin package (an old manual edit, a
 * pre-manifest release, an editor backup) changes the bundle fingerprint, and
 * a prebuilt release without esbuild then aborts the whole update at plugin
 * verification. The installer quarantines such files to
 * `$DSH_HOME/backups/profile-strays-<ts>/<path>` before verification and keeps
 * installer sidecars and operator packages untouched.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const installSh = join(dirname(fileURLToPath(import.meta.url)), 'install.sh')
const win32 = process.platform === 'win32'
const cleanups: string[] = []

afterAll(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-profile-strays-'))
  cleanups.push(dir)
  return dir
}

function runLib(body: string, env: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const dir = scratch()
  const file = join(dir, 'lib.sh')
  writeFileSync(file, ['set -u', 'export DSH_INSTALL_LIB_ONLY=1', '. "$INSTALL_SH" >/dev/null 2>&1', body, ''].join('\n'))
  const result = spawnSync('bash', [file], { encoding: 'utf8', env: { ...process.env, INSTALL_SH: installSh, ...env } })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

interface Fixture {
  root: string
  home: string
  live: string
  stage: string
  log: string
}

function fixture(): Fixture {
  const root = scratch()
  const home = join(root, 'home')
  const live = join(home, 'profiles/web')
  const stage = join(root, 'stage')
  const log = join(root, 'install.log')
  for (const base of [live, stage]) {
    mkdirSync(join(base, 'packages/enpoi-one/src'), { recursive: true })
    writeFileSync(join(base, 'packages/enpoi-one/src/index.ts'), 'export default 1\n')
  }
  // A package the operator added is not release-owned and must survive.
  mkdirSync(join(live, 'packages/operator-extra/src'), { recursive: true })
  writeFileSync(join(live, 'packages/operator-extra/src/index.ts'), 'export default 2\n')
  return { root, home, live, stage, log }
}

describe.skipIf(win32)('quarantine_profile_package_strays', () => {
  it('moves a stray source file under the shipped package to the backup root before verification', () => {
    const f = fixture()
    writeFileSync(join(f.live, 'packages/enpoi-one/src/contracts.d.ts'), 'export type Stray = true\n')
    writeFileSync(join(f.live, 'packages/enpoi-one/notes.txt'), 'leftover\n')
    // An installer-created backup of a shipped file is already a preserved user copy.
    writeFileSync(join(f.live, 'packages/enpoi-one/src/index.ts.dsh-shipped-20261205-010203'), 'old shipped\n')

    const result = runLib(String.raw`
DSH_HOME="$HOME_DIR"; LOG_FILE="$LOG"
quarantine_profile_package_strays "$STAGE" "$LIVE"
printf 'RC=%s\n' "$?"
`, { HOME_DIR: f.home, LOG: f.log, STAGE: f.stage, LIVE: f.live })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('RC=0')
    const log = readFileSync(f.log, 'utf8')
    expect(log).toContain('quarantined stray file packages/enpoi-one/src/contracts.d.ts')
    expect(log).toContain('quarantined stray file packages/enpoi-one/notes.txt')

    expect(existsSync(join(f.live, 'packages/enpoi-one/src/contracts.d.ts'))).toBe(false)
    expect(existsSync(join(f.live, 'packages/enpoi-one/notes.txt'))).toBe(false)
    const backupRoots = readdirSync(join(f.home, 'backups')).filter(name => name.startsWith('profile-strays-'))
    expect(backupRoots).toHaveLength(1)
    const backup = join(f.home, 'backups', backupRoots[0] ?? '')
    expect(readFileSync(join(backup, 'packages/enpoi-one/src/contracts.d.ts'), 'utf8')).toContain('Stray')
    expect(readFileSync(join(backup, 'packages/enpoi-one/notes.txt'), 'utf8')).toBe('leftover\n')
    // Shipped inputs, installer sidecars, and operator packages stay in place.
    expect(readFileSync(join(f.live, 'packages/enpoi-one/src/index.ts'), 'utf8')).toBe('export default 1\n')
    expect(existsSync(join(f.live, 'packages/enpoi-one/src/index.ts.dsh-shipped-20261205-010203'))).toBe(true)
    expect(readFileSync(join(f.live, 'packages/operator-extra/src/index.ts'), 'utf8')).toBe('export default 2\n')
  })

  it('restores quarantined strays when the update fails before the switch', () => {
    const f = fixture()
    const stray = join(f.live, 'packages/enpoi-one/src/contracts.d.ts')
    writeFileSync(stray, 'export type Stray = true\n')
    const result = runLib(String.raw`
DSH_HOME="$HOME_DIR"; LOG_FILE="$LOG"
quarantine_profile_package_strays "$STAGE" "$LIVE"
test -e "$LIVE/packages/enpoi-one/src/contracts.d.ts" && { echo "stray-not-moved"; }
restore_profile_strays
test -e "$LIVE/packages/enpoi-one/src/contracts.d.ts" && echo "RESTORED"
printf 'RC=%s\n' "$?"
`, { HOME_DIR: f.home, LOG: f.log, STAGE: f.stage, LIVE: f.live })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('RESTORED')
    expect(result.stdout).not.toContain('stray-not-moved')
    expect(readFileSync(stray, 'utf8')).toContain('Stray')
    expect(readFileSync(f.log, 'utf8')).toContain('restored quarantined stray')
  })

  it('keeps only the newest five profile-strays backups', () => {
    const f = fixture()
    const backups = join(f.home, 'backups')
    mkdirSync(backups, { recursive: true })
    const old = Date.now() / 1000 - 60 * 24 * 60 * 60
    for (let index = 0; index < 7; index += 1) {
      const dir = join(backups, `profile-strays-2026010${index}-000000`)
      mkdirSync(dir, { recursive: true })
      utimesSync(dir, old + index, old + index)
    }
    writeFileSync(join(f.live, 'packages/enpoi-one/src/contracts.d.ts'), 'export type Stray = true\n')
    const result = runLib(String.raw`
DSH_HOME="$HOME_DIR"; LOG_FILE="$LOG"
quarantine_profile_package_strays "$STAGE" "$LIVE"
printf 'RC=%s\n' "$?"
`, { HOME_DIR: f.home, LOG: f.log, STAGE: f.stage, LIVE: f.live })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('RC=0')
    const remaining = readdirSync(backups).filter(name => name.startsWith('profile-strays-')).sort()
    expect(remaining).toHaveLength(5)
    expect(remaining).not.toContain('profile-strays-20260100-000000')
    expect(remaining).not.toContain('profile-strays-20260101-000000')
    expect(remaining).not.toContain('profile-strays-20260102-000000')
    expect(remaining).toContain('profile-strays-20260106-000000')
  })

  it('is a no-op when the profile has no shipped package tree', () => {
    const f = fixture()
    writeFileSync(join(f.live, 'packages/enpoi-one/src/contracts.d.ts'), 'export type Stray = true\n')
    const result = runLib(String.raw`
DSH_HOME="$HOME_DIR"; LOG_FILE="$LOG"
quarantine_profile_package_strays "$EMPTY" "$LIVE"
printf 'RC=%s\n' "$?"
`, { HOME_DIR: f.home, LOG: f.log, EMPTY: join(f.root, 'no-shipped'), LIVE: f.live })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('RC=0')
    expect(existsSync(join(f.live, 'packages/enpoi-one/src/contracts.d.ts'))).toBe(true)
    expect(existsSync(join(f.home, 'backups'))).toBe(false)
  })
})
