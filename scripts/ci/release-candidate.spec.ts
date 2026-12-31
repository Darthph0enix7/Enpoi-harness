import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  REQUIRED_TESTS,
  assetName,
  assessCandidate,
  chooseVersion,
  expectedAssets,
  mergeTestResults,
  parseSidecar,
  verifyDigests,
} from './release-candidate.mjs'

const base = '0.2.3-enpoi.2'
const commit = 'a'.repeat(40)
const otherCommit = 'b'.repeat(40)
const version = `${base}.3`

function release(tag: string, draft: boolean, target: string, assets: string[] = []) {
  return { tag_name: tag, draft, target_commitish: target, assets: assets.map(name => ({ name })) }
}

function completeAssets(v: string): string[] {
  return expectedAssets(v)
}

function completeResults(v: string, c: string) {
  const tests: Record<string, { status: string; asset?: string; digest?: string }> = {}
  for (const name of REQUIRED_TESTS) {
    if (name.startsWith('build-')) {
      const platform = name.slice('build-'.length)
      const asset = assetName(v, platform)
      tests[name] = { status: 'success', asset, digest: `digest-${asset}` }
    } else if (name.startsWith('windows-smoke-')) {
      const platform = name.slice('windows-smoke-'.length)
      const asset = assetName(v, platform)
      tests[name] = { status: 'success', asset, digest: `digest-${asset}` }
    } else {
      tests[name] = { status: 'success' }
    }
  }
  return { schema: 1, commit: c, version: v, tests }
}

function sidecars(v: string): Record<string, string> {
  const map: Record<string, string> = {}
  for (const platform of ['linux-x64', 'darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64']) {
    const asset = assetName(v, platform)
    map[asset] = `digest-${asset}`
  }
  return map
}

describe('release candidate version choice', () => {
  it('creates the next number above drafts and published releases', () => {
    const result = chooseVersion({
      base,
      commit,
      releases: [
        release(`v${base}.1`, false, otherCommit, ['SHA256SUMS']),
        release(`v${base}.2`, true, otherCommit),
      ],
    })
    expect(result).toMatchObject({ action: 'create', version: `${base}.3`, tag: `v${base}.3` })
  })

  it('reuses a draft for the same commit', () => {
    const result = chooseVersion({ base, commit, releases: [release(`v${base}.4`, true, commit)] })
    expect(result).toMatchObject({ action: 'reuse', version: `${base}.4`, tag: `v${base}.4` })
  })

  it('skips a commit that already has a published release with SHA256SUMS', () => {
    const result = chooseVersion({ base, commit, releases: [release(`v${base}.4`, false, commit, ['SHA256SUMS'])] })
    expect(result.action).toBe('skip')
  })

  it('handles two drafts for the same commit deterministically', () => {
    const result = chooseVersion({
      base,
      commit,
      releases: [release(`v${base}.4`, true, commit), release(`v${base}.5`, true, commit)],
    })
    expect(result).toMatchObject({ action: 'reuse', version: `${base}.5` })
  })

  it('does not let an abandoned draft block the next release', () => {
    const result = chooseVersion({ base, commit, releases: [release(`v${base}.7`, true, otherCommit)] })
    expect(result).toMatchObject({ action: 'create', version: `${base}.8` })
  })

  it('never reuses a published number even when the release was deleted but the tag remains', () => {
    const result = chooseVersion({ base, commit, releases: [], tags: [`v${base}.9`] })
    expect(result).toMatchObject({ action: 'create', version: `${base}.10` })
  })
})

describe('release candidate assessment', () => {
  it('promotes a complete candidate', () => {
    const result = assessCandidate({
      version,
      commit,
      releases: [release(`v${version}`, true, commit, completeAssets(version))],
      testResults: completeResults(version, commit),
      sidecars: sidecars(version),
    })
    expect(result).toEqual({ action: 'promote', reasons: [] })
  })

  it('rebuilds when a package is missing', () => {
    const assets = completeAssets(version).filter(name => !name.includes('darwin-x64.tar.gz'))
    const result = assessCandidate({
      version,
      commit,
      releases: [release(`v${version}`, true, commit, assets)],
      testResults: completeResults(version, commit),
      sidecars: sidecars(version),
    })
    expect(result.action).toBe('rebuild')
    expect(result.reasons.join('\n')).toContain('missing package asset')
  })

  it('rebuilds when a test result is missing', () => {
    const results = completeResults(version, commit)
    delete results.tests['windows-smoke-win32-x64']
    const result = assessCandidate({
      version,
      commit,
      releases: [release(`v${version}`, true, commit, completeAssets(version))],
      testResults: results,
      sidecars: sidecars(version),
    })
    expect(result.action).toBe('rebuild')
    expect(result.reasons.join('\n')).toContain('missing test result: windows-smoke-win32-x64')
  })

  it('rebuilds when test results are from another commit', () => {
    const result = assessCandidate({
      version,
      commit,
      releases: [release(`v${version}`, true, commit, completeAssets(version))],
      testResults: completeResults(version, otherCommit),
      sidecars: sidecars(version),
    })
    expect(result.action).toBe('rebuild')
    expect(result.reasons.join('\n')).toContain('test results are for commit')
  })

  it('fails on a digest mismatch instead of falling back', () => {
    const results = completeResults(version, commit)
    const asset = assetName(version, 'linux-x64')
    const entry = results.tests['build-linux-x64']
    if (entry === undefined) throw new Error('missing build result')
    entry.digest = 'different'
    const result = assessCandidate({
      version,
      commit,
      releases: [release(`v${version}`, true, commit, completeAssets(version))],
      testResults: results,
      sidecars: sidecars(version),
    })
    expect(result.action).toBe('fail')
    expect(result.reasons.join('\n')).toContain(`digest mismatch for ${asset}`)
  })

  it('skips an already published release', () => {
    const result = assessCandidate({
      version,
      commit,
      releases: [release(`v${version}`, false, commit, completeAssets(version))],
      testResults: completeResults(version, commit),
      sidecars: sidecars(version),
    })
    expect(result.action).toBe('skip')
  })

  it('promotes after a re-run completes a partial upload', () => {
    const partial = completeAssets(version).filter(name => !name.endsWith('.sha256'))
    const before = assessCandidate({
      version,
      commit,
      releases: [release(`v${version}`, true, commit, partial)],
      testResults: completeResults(version, commit),
      sidecars: sidecars(version),
    })
    expect(before.action).toBe('rebuild')
    const after = assessCandidate({
      version,
      commit,
      releases: [release(`v${version}`, true, commit, completeAssets(version))],
      testResults: completeResults(version, commit),
      sidecars: sidecars(version),
    })
    expect(after.action).toBe('promote')
  })
})

describe('release digest verification', () => {
  it('promotes when actual, recorded and sidecar digests agree', () => {
    const actual: Record<string, string> = {}
    for (const platform of ['linux-x64', 'darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64']) {
      const asset = assetName(version, platform)
      actual[asset] = `digest-${asset}`
    }
    const result = verifyDigests({ version, actual, recorded: actual, sidecars: actual })
    expect(result).toEqual({ ok: true, action: 'promote', reasons: [] })
  })

  it('fails when an actual digest differs from the recorded digest', () => {
    const actual: Record<string, string> = {}
    const recorded: Record<string, string> = {}
    for (const platform of ['linux-x64', 'darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64']) {
      const asset = assetName(version, platform)
      actual[asset] = `digest-${asset}`
      recorded[asset] = `digest-${asset}`
    }
    recorded[assetName(version, 'win32-x64')] = 'tampered'
    const result = verifyDigests({ version, actual, recorded, sidecars: actual })
    expect(result.ok).toBe(false)
    expect(result.action).toBe('fail')
  })

  it('rebuilds when a downloaded asset is missing', () => {
    const actual: Record<string, string> = {}
    const result = verifyDigests({ version, actual, recorded: {}, sidecars: {} })
    expect(result.action).toBe('rebuild')
  })
})

describe('release test result merging', () => {
  it('merges results for the same commit and version', () => {
    const merged = mergeTestResults({
      commit,
      version,
      results: [
        { name: 'build-linux-x64', commit, version, status: 'success', asset: 'a', digest: 'd' },
        { name: 'windows-unit-win32-x64', commit, version, status: 'success' },
      ],
    })
    expect(merged.tests['build-linux-x64']).toEqual({ status: 'success', asset: 'a', digest: 'd' })
    expect(merged.tests['windows-unit-win32-x64']).toEqual({ status: 'success' })
  })

  it('rejects a result from another commit', () => {
    expect(() => mergeTestResults({
      commit,
      version,
      results: [{ name: 'build-linux-x64', commit: otherCommit, version, status: 'success' }],
    })).toThrow(/another commit|not a/u)
  })
})

describe('release sidecar parsing', () => {
  it('parses sha256sum output', () => {
    expect(parseSidecar(`${'a'.repeat(64)}  dsh-harness-1-linux-x64.tar.gz\n`)).toEqual({
      digest: 'a'.repeat(64),
      name: 'dsh-harness-1-linux-x64.tar.gz',
    })
  })
})

describe('release list shape', () => {
  it('refuses nested pages instead of ignoring existing releases', () => {
    const page = [{ tag_name: 'v1.0.0.4', draft: true, target_commitish: 'abc', assets: [] }]
    expect(() => chooseVersion({ base: '1.0.0', commit: 'abc', releases: [page] })).toThrow(/flat array/u)
    expect(chooseVersion({ base: '1.0.0', commit: 'abc', releases: page }).action).toBe('reuse')
  })

  it('fetches a flat list and keeps candidate jobs alive when verify is skipped', () => {
    const workflow = readFileSync(new URL('../../.github/workflows/harness-release.yml', import.meta.url), 'utf8')
    expect(workflow).not.toMatch(/gh api[^\n]*--slurp/u)
    for (const job of ['windows-smoke', 'record-results']) {
      const body = workflow.split(`\n  ${job}:\n`)[1]?.split(/\n {2}[a-z][a-z-]*:\n/u)[0] ?? ''
      expect(body, job).toMatch(/\n {4}if: always\(\) &&/u)
    }
  })
})
