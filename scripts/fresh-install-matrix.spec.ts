/**
 * Fresh-install matrix invariants: the shipped seed does not flip an existing
 * operator's context engine, the prepared new-install default is still off, the
 * installer seeds that file, and the hardware tier policy covers the matrix
 * devices (low RAM, x64 without AVX2, arm64).
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { load } from 'js-yaml'
import {
  resolveNewInstallContextSettings,
  V2_DEFAULT_FOR_NEW_INSTALLS,
} from '@deepseek-ai/dsh-context-engine'
import { SHIPPED_MODELS, resolveTier, type HardwareInfo } from '@deepseek-ai/dsh-embedder'

const root = join(import.meta.dirname, '..')
const fresh = load(readFileSync(join(root, 'profile', 'web', 'fresh-settings.yaml'), 'utf8')) as Record<string, unknown>
const install = readFileSync(join(root, 'scripts', 'install.sh'), 'utf8')

const capable: HardwareInfo = {
  os: 'linux', arch: 'x64', cpu: 'fixture', cores: 8, threads: 16,
  simd: ['sse4_2', 'avx', 'avx2', 'fma'], ramTotalMB: 16_384, ramAvailMB: 12_000, diskFreeMB: 50_000,
  gpu: 'none', detectedAt: '2026-01-01T00:00:00.000Z',
}

describe('fresh-install matrix', () => {
  it('ships no context.engine so an upgrade never flips an operator choice', () => {
    expect(fresh).not.toHaveProperty('context.engine')
    expect(V2_DEFAULT_FOR_NEW_INSTALLS).toBe(false)
    expect(resolveNewInstallContextSettings(fresh).engine).toBe('legacy')
  })

  it('is ready to make v2 the new-install default behind the constant', () => {
    expect(resolveNewInstallContextSettings(fresh, true).engine).toBe('v2')
    expect(resolveNewInstallContextSettings({ engine: 'legacy' }, true).engine).toBe('legacy')
  })

  it('seeds fresh-settings.yaml from the installer without forcing an engine', () => {
    expect(install).toContain('fresh-settings.yaml')
    expect(install).not.toMatch(/context:\s*\n\s*engine:/u)
    expect(spawnSync('bash', ['-n', join(root, 'scripts', 'install.sh')]).status).toBe(0)
  })

  it('resolves embedding tiers for low-RAM, no-AVX2, and arm64 devices', () => {
    expect(resolveTier({ ...capable, ramTotalMB: 6_000 }, { catalog: SHIPPED_MODELS })).toMatchObject({ tier: 'light' })
    expect(resolveTier({ ...capable, simd: ['sse4_2'] }, { catalog: SHIPPED_MODELS })).toMatchObject({ tier: 'light' })
    expect(resolveTier({ ...capable, arch: 'arm64', simd: ['neon', 'asimd'] }, { catalog: SHIPPED_MODELS }).artifact?.quant).toBe('fp32')
  })
})
