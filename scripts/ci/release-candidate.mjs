/**
 * Pure decision logic for release candidates and promotion.
 *
 * The workflows fetch GitHub state (releases, tags, sidecars, test results)
 * and call this script; keeping the rules here makes them unit-testable:
 *   - version choice (reuse a commit's draft, never reuse a published number);
 *   - candidate completeness (five packages, sidecars, test results for this
 *     commit and version);
 *   - digest comparison (a mismatch fails, a missing piece falls back);
 *   - merging per-job test result artifacts into one record.
 *
 * usage: node scripts/ci/release-candidate.mjs <command> [options]
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

export const PLATFORMS = ['linux-x64', 'darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64']
export const REQUIRED_TESTS = [
  'build-linux-x64',
  'build-darwin-arm64',
  'build-darwin-x64',
  'build-win32-x64',
  'build-win32-arm64',
  'windows-unit-win32-x64',
  'windows-unit-win32-arm64',
  'windows-smoke-win32-x64',
  'windows-smoke-win32-arm64',
  'windows-upgrade-win32-x64',
  'windows-upgrade-win32-arm64',
  'unix-smoke-linux-x64',
  'unix-smoke-darwin-arm64',
  'unix-smoke-darwin-x64',
]

export function assetName(version, platform) {
  const extension = platform.startsWith('win32') ? 'zip' : 'tar.gz'
  return `dsh-harness-${version}-${platform}.${extension}`
}

export function expectedAssets(version) {
  return PLATFORMS.flatMap(platform => {
    const asset = assetName(version, platform)
    return [asset, `${asset}.sha256`]
  })
}

export function parseSidecar(text) {
  const line = text.split(/\r?\n/u).find(entry => entry.trim() !== '')
  if (line === undefined) return undefined
  const match = /^([0-9a-f]{64})\s+\*?(.+)$/u.exec(line.trim())
  if (match === null) return undefined
  return { digest: match[1], name: match[2] }
}

function normalizeReleases(releases) {
  const list = releases ?? []
  // Nested pages would silently hide every existing release and draft.
  if (!Array.isArray(list) || list.some(entry => entry === null || typeof entry !== 'object' || Array.isArray(entry))) {
    throw new Error('release-candidate: releases must be one flat array of release objects')
  }
  return list.map(release => ({
    tag: release.tag_name ?? release.tag,
    draft: release.draft === true,
    commit: release.target_commitish ?? release.commit,
    assets: (release.assets ?? []).map(asset => typeof asset === 'string' ? asset : asset.name),
  }))
}

function versionNumber(tag, base) {
  const prefix = `v${base}.`
  if (typeof tag !== 'string' || !tag.startsWith(prefix)) return undefined
  const suffix = tag.slice(prefix.length)
  if (!/^\d+$/u.test(suffix)) return undefined
  return Number.parseInt(suffix, 10)
}

/**
 * Choose the release version for a commit.
 * @param {{base: string, commit: string, releases?: unknown[], tags?: string[]}} input
 * @returns {{action: 'skip'|'reuse'|'create', version: string, tag: string, reason: string}}
 */
export function chooseVersion({ base, commit, releases = [], tags = [] }) {
  const normalized = normalizeReleases(releases)
  const published = normalized.find(release =>
    !release.draft && release.commit === commit && release.assets.includes('SHA256SUMS'))
  if (published !== undefined) {
    return { action: 'skip', version: published.tag.replace(/^v/u, ''), tag: published.tag, reason: `commit ${commit} already has published release ${published.tag}` }
  }
  const existing = normalized.filter(release => release.commit === commit)
  if (existing.length > 0) {
    const ranked = existing
      .map(release => ({ release, number: versionNumber(release.tag, base) ?? -1 }))
      .sort((a, b) => b.number - a.number || String(a.release.tag).localeCompare(String(b.release.tag)))
    const chosen = ranked[0].release
    return { action: 'reuse', version: chosen.tag.replace(/^v/u, ''), tag: chosen.tag, reason: `commit ${commit} already has release ${chosen.tag}; reusing it` }
  }
  let highest = 0
  for (const release of normalized) {
    const number = versionNumber(release.tag, base)
    if (number !== undefined && number > highest) highest = number
  }
  for (const tag of tags) {
    const number = versionNumber(tag, base)
    if (number !== undefined && number > highest) highest = number
  }
  const version = `${base}.${highest + 1}`
  return { action: 'create', version, tag: `v${version}`, reason: `new release version ${version} (highest existing v${base}.${highest})` }
}

function sidecarDigests(sidecars) {
  const map = new Map()
  for (const [name, value] of Object.entries(sidecars ?? {})) {
    if (typeof value === 'string') map.set(name, value)
    else if (value !== null && typeof value === 'object' && typeof value.digest === 'string') map.set(name, value.digest)
  }
  return map
}

/**
 * Decide whether a draft candidate can be promoted, must be rebuilt, or fails.
 * Missing pieces fall back to a rebuild; a digest mismatch fails.
 * @param {{version: string, commit: string, releases?: unknown[], testResults?: unknown, sidecars?: Record<string, string>, requiredTests?: string[]}} input
 * @returns {{action: 'promote'|'rebuild'|'fail'|'skip', reasons: string[]}}
 */
export function assessCandidate({ version, commit, releases = [], testResults, sidecars = {}, requiredTests = REQUIRED_TESTS }) {
  const normalized = normalizeReleases(releases)
  const tag = `v${version}`
  const release = normalized.find(entry => entry.tag === tag)
  if (release === undefined) return { action: 'rebuild', reasons: [`no draft release ${tag}`] }
  if (!release.draft) return { action: 'skip', reasons: [`release ${tag} is already published`] }
  const rebuild = []
  const fail = []
  for (const platform of PLATFORMS) {
    const asset = assetName(version, platform)
    if (!release.assets.includes(asset)) rebuild.push(`missing package asset: ${asset}`)
    if (!release.assets.includes(`${asset}.sha256`)) rebuild.push(`missing checksum asset: ${asset}.sha256`)
  }
  if (testResults === undefined || testResults === null) {
    rebuild.push('missing test results record')
  } else {
    if (testResults.commit !== commit) rebuild.push(`test results are for commit ${String(testResults.commit)}, not ${commit}`)
    if (testResults.version !== version) rebuild.push(`test results are for version ${String(testResults.version)}, not ${version}`)
    const tests = testResults.tests ?? {}
    const sidecarsMap = sidecarDigests(sidecars)
    for (const name of requiredTests) {
      const entry = tests[name]
      if (entry === undefined) {
        rebuild.push(`missing test result: ${name}`)
        continue
      }
      if (entry.status !== 'success') {
        rebuild.push(`test result not successful: ${name} (${String(entry.status)})`)
        continue
      }
      if (typeof entry.asset === 'string' && typeof entry.digest === 'string') {
        const sidecar = sidecarsMap.get(entry.asset)
        if (sidecar === undefined) rebuild.push(`missing sidecar for ${entry.asset}`)
        else if (sidecar !== entry.digest) fail.push(`digest mismatch for ${entry.asset}: recorded ${entry.digest}, sidecar ${sidecar}`)
      }
    }
  }
  if (fail.length > 0) return { action: 'fail', reasons: [...fail, ...rebuild] }
  if (rebuild.length > 0) return { action: 'rebuild', reasons: rebuild }
  return { action: 'promote', reasons: [] }
}

/**
 * Compare actual downloaded asset digests with the recorded and sidecar digests.
 * @param {{version: string, actual: Record<string, string>, recorded: Record<string, string>, sidecars: Record<string, string>}} input
 * @returns {{ok: boolean, action: 'promote'|'rebuild'|'fail', reasons: string[]}}
 */
export function verifyDigests({ version, actual, recorded, sidecars }) {
  const rebuild = []
  const fail = []
  for (const platform of PLATFORMS) {
    const asset = assetName(version, platform)
    const actualDigest = actual[asset]
    const recordedDigest = recorded[asset]
    const sidecarDigest = sidecars[asset]
    if (actualDigest === undefined) { rebuild.push(`missing downloaded asset: ${asset}`); continue }
    if (sidecarDigest === undefined) { rebuild.push(`missing sidecar digest: ${asset}`); continue }
    if (recordedDigest === undefined) { rebuild.push(`missing recorded digest: ${asset}`); continue }
    if (actualDigest !== sidecarDigest) fail.push(`digest mismatch for ${asset}: actual ${actualDigest}, sidecar ${sidecarDigest}`)
    if (actualDigest !== recordedDigest) fail.push(`digest mismatch for ${asset}: actual ${actualDigest}, recorded ${recordedDigest}`)
  }
  if (fail.length > 0) return { ok: false, action: 'fail', reasons: [...fail, ...rebuild] }
  if (rebuild.length > 0) return { ok: false, action: 'rebuild', reasons: rebuild }
  return { ok: true, action: 'promote', reasons: [] }
}

/**
 * Merge per-job test result artifacts into one record.
 * @param {{commit: string, version: string, results: Array<{name: string, commit: string, version: string, status: string, asset?: string, digest?: string}>}} input
 * @returns {{schema: number, commit: string, version: string, tests: Record<string, {status: string, asset?: string, digest?: string}>}}
 */
export function mergeTestResults({ commit, version, results }) {
  const tests = {}
  for (const result of results) {
    if (result.commit !== commit) throw new Error(`test result ${result.name} is for commit ${result.commit}, not ${commit}`)
    if (result.version !== version) throw new Error(`test result ${result.name} is for version ${result.version}, not ${version}`)
    const entry = { status: result.status }
    if (typeof result.asset === 'string') entry.asset = result.asset
    if (typeof result.digest === 'string') entry.digest = result.digest
    tests[result.name] = entry
  }
  return { schema: 1, commit, version, tests }
}

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function readJson(path) {
  if (path === undefined || path === '' || !existsSync(path)) return undefined
  return JSON.parse(readFileSync(path, 'utf8'))
}

function readSidecars(dir) {
  const map = {}
  if (dir === undefined || dir === '' || !existsSync(dir)) return map
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.sha256')) continue
    const parsed = parseSidecar(readFileSync(join(dir, name), 'utf8'))
    if (parsed !== undefined) map[parsed.name] = parsed.digest
  }
  return map
}

function recordedDigests(testResults) {
  const map = {}
  for (const entry of Object.values(testResults?.tests ?? {})) {
    if (typeof entry?.asset === 'string' && typeof entry?.digest === 'string') map[entry.asset] = entry.digest
  }
  return map
}

function main() {
  const [command, ...rest] = process.argv.slice(2)
  if (command === 'choose-version') {
    const { values } = parseArgs({ args: rest, options: { base: { type: 'string' }, commit: { type: 'string' }, releases: { type: 'string' }, tags: { type: 'string' } } })
    const tags = values.tags !== undefined && existsSync(values.tags)
      ? readFileSync(values.tags, 'utf8').split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
      : []
    process.stdout.write(`${JSON.stringify(chooseVersion({ base: values.base, commit: values.commit, releases: readJson(values.releases) ?? [], tags }))}\n`)
    return
  }
  if (command === 'assess') {
    const { values } = parseArgs({ args: rest, options: { version: { type: 'string' }, commit: { type: 'string' }, releases: { type: 'string' }, 'test-results': { type: 'string' }, 'sidecars-dir': { type: 'string' }, required: { type: 'string' } } })
    const requiredTests = values.required !== undefined && values.required !== '' ? values.required.split(',').map(item => item.trim()).filter(Boolean) : REQUIRED_TESTS
    const result = assessCandidate({
      version: values.version,
      commit: values.commit,
      releases: readJson(values.releases) ?? [],
      testResults: readJson(values['test-results']),
      sidecars: readSidecars(values['sidecars-dir']),
      requiredTests,
    })
    process.stdout.write(`${JSON.stringify(result)}\n`)
    if (result.action === 'fail') process.exit(1)
    return
  }
  if (command === 'verify-digests') {
    const { values } = parseArgs({ args: rest, options: { version: { type: 'string' }, actual: { type: 'string' }, recorded: { type: 'string' }, 'sidecars-dir': { type: 'string' } } })
    const testResults = readJson(values.recorded)
    const result = verifyDigests({
      version: values.version,
      actual: readJson(values.actual) ?? {},
      recorded: recordedDigests(testResults),
      sidecars: readSidecars(values['sidecars-dir']),
    })
    process.stdout.write(`${JSON.stringify(result)}\n`)
    if (result.action === 'fail') process.exit(1)
    return
  }
  if (command === 'merge-results') {
    const { values, positionals } = parseArgs({ args: rest, options: { commit: { type: 'string' }, version: { type: 'string' }, out: { type: 'string' } }, allowPositionals: true })
    const results = positionals.map(path => JSON.parse(readFileSync(path, 'utf8')))
    const merged = mergeTestResults({ commit: values.commit, version: values.version, results })
    writeFileSync(values.out, `${JSON.stringify(merged, null, 2)}\n`)
    return
  }
  if (command === 'verify-sha256') {
    const { values } = parseArgs({ args: rest, options: { file: { type: 'string' }, sidecar: { type: 'string' } } })
    const parsed = parseSidecar(readFileSync(values.sidecar, 'utf8'))
    if (parsed === undefined) throw new Error(`release-candidate: cannot parse sidecar ${values.sidecar}`)
    const actual = sha256File(values.file)
    if (actual !== parsed.digest) {
      console.error(`release-candidate: sha256 mismatch for ${values.file}: actual ${actual}, sidecar ${parsed.digest}`)
      process.exit(1)
    }
    console.log(`release-candidate: sha256 ok for ${values.file}`)
    return
  }
  if (command === 'expected-assets') {
    const { values } = parseArgs({ args: rest, options: { version: { type: 'string' } } })
    process.stdout.write(`${JSON.stringify(expectedAssets(values.version))}\n`)
    return
  }
  if (command === 'required-tests') {
    process.stdout.write(`${JSON.stringify(REQUIRED_TESTS)}\n`)
    return
  }
  if (command === 'asset-name') {
    const { values } = parseArgs({ args: rest, options: { version: { type: 'string' }, platform: { type: 'string' } } })
    process.stdout.write(`${assetName(values.version, values.platform)}\n`)
    return
  }
  throw new Error(`release-candidate: unknown command ${JSON.stringify(command)}`)
}

if (import.meta.main) main()
