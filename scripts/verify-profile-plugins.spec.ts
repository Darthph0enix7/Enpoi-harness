import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkProfilePlugins } from './verify-profile-plugins.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function profile(packages: Record<string, { bundle?: boolean; row?: boolean; manifest?: Record<string, unknown> }>): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-profile-plugins-'))
  roots.push(root)
  const bundles: string[] = []
  const deps: Record<string, string> = {}
  const rowLines: string[] = []
  mkdirSync(join(root, 'packages'), { recursive: true })
  for (const [name, spec] of Object.entries(packages)) {
    const dir = join(root, 'packages', name.replace(/^dsh-/, ''))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }))
    deps[name] = 'workspace:*'
    if (spec.bundle === true || spec.row === true) bundles.push(name)
    if (spec.row === true) rowLines.push(`    - id: ${name}\n      name: '${name}'`)
  }
  // Row-referenced packages are NOT bundle entries; model the shipped separation.
  const bundleEntries = Object.entries(packages).filter(([, spec]) => spec.bundle === true).map(([name]) => name)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: deps, dsh: { profile: { bundles: bundleEntries } } }))
  writeFileSync(join(root, 'cordis.patch.yml'), `${rowLines.join('\n')}\n`)
  const manifest = Object.fromEntries(Object.entries(packages).flatMap(([name, spec]) =>
    spec.manifest === undefined ? [] : [[name, spec.manifest]]))
  writeFileSync(join(root, 'plugin-mounts.json'), JSON.stringify({ nonMounted: manifest }))
  return root
}

describe('checkProfilePlugins', () => {
  it('passes bundle-mounted, row-mounted, and explicitly non-mounted packages', () => {
    const root = profile({
      'dsh-bundle': { bundle: true },
      'dsh-row': { row: true },
      'dsh-lib': { manifest: { kind: 'library', reason: 'plain leaf' } },
    })
    const result = checkProfilePlugins(root)
    expect(result.failures).toEqual([])
    expect(result.mountedByBundle).toEqual(['dsh-bundle'])
    expect(result.mountedByRow).toEqual(['dsh-row'])
    expect(result.nonMounted.map(row => row.name)).toEqual(['dsh-lib'])
  })

  it('fails an unmounted package with no classification (the enpoi-power incident)', () => {
    const root = profile({
      'dsh-bundle': { bundle: true },
      'dsh-enpoi-power': {},
    })
    const result = checkProfilePlugins(root)
    expect(result.failures).toHaveLength(1)
    expect(result.failures[0]).toContain('dsh-enpoi-power')
  })

  it('fails a mount exception without a reason or with an unknown kind', () => {
    const root = profile({
      'dsh-lib': { manifest: { kind: 'library' } },
      'dsh-opt': { manifest: { kind: 'mystery', reason: 'x' } },
    })
    const result = checkProfilePlugins(root)
    expect(result.failures).toHaveLength(2)
  })
})
