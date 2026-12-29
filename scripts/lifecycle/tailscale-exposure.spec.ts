/**
 * Shared lifecycle Tailscale exposure: missing Tailscale is a hint, a foreign
 * serve mapping is never removed, and the Windows install path runs the same
 * shared code as the other platforms.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

interface ExposureResult {
  ok: boolean
  skipped?: boolean
  hint?: string
  status?: string
  conflict?: boolean
  message?: string
}

interface TailscaleModule {
  ensureTailscaleExposure(options: Record<string, unknown>): ExposureResult
}

interface InstallResult {
  ok: boolean
  tailscale?: ExposureResult
}

interface InstallModule {
  runInstall(ctx: Record<string, unknown>, options: Record<string, unknown>): Promise<InstallResult>
}

const load = (name: string): Promise<unknown> => import(new URL(`./${name}`, import.meta.url).href)
const tailscale = await load('tailscale.mjs') as TailscaleModule
const installMod = await load('install.mjs') as InstallModule

const roots: string[] = []
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tailscale-exposure-'))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
})

function makeTree(root: string, version: string): string {
  mkdirSync(join(root, 'apps', 'cli', 'lib'), { recursive: true })
  mkdirSync(join(root, 'scripts'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dsh-harness', version }))
  writeFileSync(join(root, 'apps', 'cli', 'lib', 'bin.js'), `console.log("candidate:${version}")\n`)
  return root
}

function makeCtx(root: string): Record<string, unknown> {
  const prefix = join(root, 'prefix')
  const dshHome = join(root, 'home')
  return {
    platform: 'win32',
    arch: 'x64',
    prefix,
    dshHome,
    binDir: join(prefix, 'bin'),
    env: { PATH: '' },
    hostname: 'test-host',
    pid: 4242,
    runPlan: () => ({ ok: true, status: 0 }),
    run: () => 0,
    isPidAlive: () => false,
    service: {
      supported: true,
      task: 'dsh-web-testtask',
      manager: 'schtasks',
      install: () => ({ ok: true, task: 'dsh-web-testtask' }),
      stop: () => ({ ok: true }),
      restart: () => ({ ok: true }),
      status: () => ({ ok: true }),
      uninstall: () => ({ ok: true }),
    },
  }
}

describe('shared tailscale exposure', () => {
  it('keeps a missing Tailscale CLI a hint, not a failure', () => {
    const plans: unknown[] = []
    const result = tailscale.ensureTailscaleExposure({
      platform: 'win32',
      env: {},
      exists: () => false,
      runPlan: (plan: unknown) => { plans.push(plan); return { ok: true } },
    })
    expect(result.ok).toBe(true)
    expect(result.skipped).toBe(true)
    expect(result.hint).toMatch(/Install Tailscale/iu)
    expect(plans).toEqual([])
  })

  it('claims the harness serve entry on Windows without off or reset', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    mkdirSync(join(prefix, 'harness'), { recursive: true })
    writeFileSync(join(prefix, 'harness', 'install-state.json'), JSON.stringify({ webPort: 3189 }))
    const plans: { args?: string[] }[] = []
    const result = tailscale.ensureTailscaleExposure({
      platform: 'win32',
      env: {},
      prefix,
      binary: 'C:\\Program Files\\Tailscale\\tailscale.exe',
      capture: (_command: string, args: string[]) => args[0] === 'status'
        ? JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.tail.ts.net.', TailscaleIPs: ['100.64.0.1'] } })
        : '',
      runPlan: (plan: { args?: string[] }) => { plans.push(plan); return { ok: true } },
    })
    expect(result.ok).toBe(true)
    expect(result.status).toBe('claimed')
    expect(plans).toHaveLength(1)
    expect(plans[0]?.args).toEqual(['serve', '--bg', '--https=8443', 'http://127.0.0.1:3189'])
    expect((plans[0]?.args ?? []).join(' ')).not.toMatch(/\boff\b|reset/u)
    const state = JSON.parse(readFileSync(join(prefix, 'harness', 'install-state.json'), 'utf8')) as {
      tailnet: { enabled: boolean; auto: boolean; httpsPort: number; url: string; trustedHosts: string[] }
    }
    expect(state.tailnet).toMatchObject({ enabled: true, auto: true, httpsPort: 8443, url: 'https://box.tail.ts.net:8443' })
    expect(state.tailnet.trustedHosts).toContain('100.64.0.1:3189')
  })

  it('reports a foreign serve mapping and never removes it', () => {
    const plans: unknown[] = []
    const result = tailscale.ensureTailscaleExposure({
      platform: 'linux',
      env: {},
      binary: '/usr/bin/tailscale',
      capture: (_command: string, args: string[]) => args[0] === 'status'
        ? JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.tail.ts.net.', TailscaleIPs: ['100.64.0.1'] } })
        : 'https://box.tail.ts.net:8443 -> http://127.0.0.1:9999\n',
      runPlan: (plan: unknown) => { plans.push(plan); return { ok: true } },
    })
    expect(result.ok).toBe(true)
    expect(result.conflict).toBe(true)
    expect(result.message).toMatch(/already served/iu)
    expect(plans).toEqual([])
  })

  it('respects the user opt-out and the existing port selection', () => {
    const plans: { args?: string[] }[] = []
    const skipped = tailscale.ensureTailscaleExposure({
      platform: 'linux',
      env: {},
      state: { tailnet: { enabled: false, auto: false } },
      binary: '/usr/bin/tailscale',
      capture: () => '',
      runPlan: (plan: { args?: string[] }) => { plans.push(plan); return { ok: true } },
    })
    expect(skipped.skipped).toBe(true)
    expect(plans).toEqual([])

    const claimed = tailscale.ensureTailscaleExposure({
      platform: 'linux',
      env: { DSH_TAILNET_PORT: '9443' },
      state: { webPort: 3080 },
      binary: '/usr/bin/tailscale',
      capture: (_command: string, args: string[]) => args[0] === 'status'
        ? JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.tail.ts.net.', TailscaleIPs: ['100.64.0.1'] } })
        : '',
      runPlan: (plan: { args?: string[] }) => { plans.push(plan); return { ok: true } },
    })
    expect(claimed.status).toBe('claimed')
    expect(plans[0]?.args).toEqual(['serve', '--bg', '--https=9443', 'http://127.0.0.1:3080'])
  })

  it('changes nothing when the serve status cannot be read', () => {
    const plans: unknown[] = []
    const result = tailscale.ensureTailscaleExposure({
      platform: 'linux',
      env: {},
      binary: '/usr/bin/tailscale',
      capture: (_command: string, args: string[]) => args[0] === 'status'
        ? JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.tail.ts.net.', TailscaleIPs: ['100.64.0.1'] } })
        : undefined,
      runPlan: (plan: unknown) => { plans.push(plan); return { ok: true } },
    })
    expect(result.ok).toBe(true)
    expect(result.status).toBe('unknown')
    expect(result.message).toMatch(/could not read|serve status/iu)
    expect(plans).toEqual([])
  })

  it('honours options.noTailnet and treats a complex JSON entry as foreign', () => {
    const plans: unknown[] = []
    const skipped = tailscale.ensureTailscaleExposure({
      platform: 'win32',
      env: {},
      noTailnet: true,
      binary: 'C:\\Program Files\\Tailscale\\tailscale.exe',
      capture: () => '',
      runPlan: (plan: unknown) => { plans.push(plan); return { ok: true } },
    })
    expect(skipped.skipped).toBe(true)
    expect(plans).toEqual([])

    const json = JSON.stringify({
      TCP: { '8443': { HTTPS: true } },
      Web: { 'box.tail.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3080' }, '/api': { Proxy: 'http://127.0.0.1:9999' } } } },
    })
    const conflict = tailscale.ensureTailscaleExposure({
      platform: 'linux',
      env: {},
      binary: '/usr/bin/tailscale',
      capture: (_command: string, args: string[]) => args[0] === 'status'
        ? JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.tail.ts.net.', TailscaleIPs: ['100.64.0.1'] } })
        : args[2] === '--json' ? json : '',
      runPlan: (plan: unknown) => { plans.push(plan); return { ok: true } },
    })
    expect(conflict.conflict).toBe(true)
    expect(plans).toEqual([])
  })

  it('persists the opt-out on install and keeps it across an update', async () => {
    const root = scratch()
    const ctx = makeCtx(root)
    const source = makeTree(join(root, 'release'), '0.2.3-enpoi.2.12')
    const installed = await installMod.runInstall(ctx, { sourceTree: source, noService: false, updatePath: false, noTailnet: true })
    expect(installed.ok).toBe(true)
    expect(installed.tailscale).toMatchObject({ ok: true, skipped: true })
    const statePath = join(String(ctx.prefix), 'harness', 'install-state.json')
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as { tailnet?: { enabled?: boolean; auto?: boolean } }
    expect(state.tailnet).toMatchObject({ enabled: false, auto: false })
    const updated = await installMod.runInstall(ctx, { sourceTree: source, noService: false, updatePath: false })
    expect(updated.ok).toBe(true)
    const after = JSON.parse(readFileSync(statePath, 'utf8')) as { tailnet?: { enabled?: boolean; auto?: boolean } }
    expect(after.tailnet).toMatchObject({ enabled: false, auto: false })
  })

  it('lifecycle cli claim changes nothing when serve status cannot be read', () => {
    const root = scratch()
    const bin = join(root, 'tailscale')
    const log = join(root, 'tailscale.log')
    writeFileSync(bin, `#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_LOG"
case "$1 $2" in
  "status --json") printf '{"BackendState":"Running","Self":{"DNSName":"box.tail.ts.net.","TailscaleIPs":["100.64.0.1"]}}\n';;
  "serve status") exit 1;;
esac
exit 0
`)
    chmodSync(bin, 0o755)
    const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
    const result = spawnSync(process.execPath, [cli, 'tailscale', 'claim', '--port', '9443', '--web-port', '3080', '--binary', bin], {
      env: { ...process.env, FAKE_LOG: log },
      encoding: 'utf8',
    })
    expect(result.status).toBe(1)
    expect(`${result.stdout ?? ''}${result.stderr ?? ''}`).toMatch(/could not read|serve status/iu)
    expect(readFileSync(log, 'utf8')).not.toMatch(/serve --https=9443 off|serve --bg/u)
  })

  it('runs the shared tailnet exposure step on Windows and keeps missing Tailscale a hint', async () => {
    const root = scratch()
    const ctx = makeCtx(root)
    const source = makeTree(join(root, 'release'), '0.2.3-enpoi.2.11')
    const result = await installMod.runInstall(ctx, { sourceTree: source, noService: false, updatePath: false })
    expect(result.ok).toBe(true)
    expect(result.tailscale).toMatchObject({ ok: true, skipped: true })
    expect(result.tailscale?.hint).toMatch(/Install Tailscale/iu)
  })
})
