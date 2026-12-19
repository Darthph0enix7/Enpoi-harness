/** Real profile patches, Loader updates, and consumers of live Config references. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { boot, initProfile, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import Hmr from '@deepseek-ai/dsh-hmr'
import DefaultModel from '@deepseek-ai/dsh-agent-default-model'
import Settings from '../src/index.ts'

export async function configurationFixture(
  options: {
    schema?: z
    apply?: (ctx: Context, config: unknown) => void
    hmr?: boolean
    /** `pending` holds application readiness until the returned commitReady() runs. */
    appReady?: 'ready' | 'pending'
    overlay?: string
    /** Extra rows inserted into the fixture bundle (for namespaced import tests). */
    extraEntries?: readonly Record<string, unknown>[]
    /** Extra loader builtins the extra rows resolve (e.g. `'cordis:llm-pi-ai'`). */
    builtins?: Record<string, unknown>
  } = {},
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'settings-config-')))
  const dir = join(home, 'profiles', 'test')
  onTestFinished(() => { rmSync(home, { recursive: true, force: true }) })
  initProfile(dir, ['test-bundle'])
  const bundle = join(dir, 'node_modules', 'test-bundle')
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(home, 'package.json'), '{"name":"test-installation"}\n')
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({ name: 'test-bundle', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
  writeFileSync(join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert: [
    { id: 'config-editor', name: 'cordis:editor' },
    { id: 'settings', name: 'cordis:settings' },
    { id: 'default-model', name: 'cordis:model', config: { provider: 'test', model: 'original' } },
    { id: 'first', name: 'cordis:probe', config: { ordinary: 'fixed', token: 'private' } },
    { id: 'second', name: 'cordis:probe', config: { ordinary: 'second' } },
    ...(options.extraEntries ?? []),
  ] }]))
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const overlayPath = join(home, 'overlay.patch.yml')
  if (options.overlay !== undefined) writeFileSync(overlayPath, options.overlay)
  const profile: ProfileContext = {
    name: 'test', startedBundles: ['test-bundle'], dir, patchPath: join(dir, 'cordis.patch.yml'),
    installAnchor: join(home, 'package.json'), cwd: home, home,
    overlayPaths: options.overlay === undefined ? [] : [overlayPath], telemetryDisabledEnv: undefined,
  }
  const Probe = {
    inject: ['settings'],
    Config: options.schema ?? z.object({ ordinary: z.string().required(), count: z.number().min(1).default(2).volatile(), token: z.string().role('secret').volatile(), list: z.array(z.object({ name: z.string().required(), token: z.string().role('secret') })).volatile() }),
    apply: options.apply ?? (() => {}),
  }
  let ready = true
  let pendingReady: Array<() => void> = []
  const commitReady = (): void => {
    if (ready) return
    ready = true
    const listeners = pendingReady
    pendingReady = []
    for (const listener of listeners) listener()
  }
  const readyService = {
    onReady: (listener: () => void): (() => void) => {
      if (ready) { listener(); return () => {} }
      pendingReady.push(listener)
      return () => { pendingReady = pendingReady.filter(row => row !== listener) }
    },
  }
  const start = async (): Promise<Context> => {
    ready = options.appReady !== 'pending'
    pendingReady = []
    const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), (ctx) => {
      ctx.provide('profileContext', profile)
      ctx.provide('appReady', readyService)
      Object.assign(ctx.loader.builtins, {
        editor: ConfigEditor, settings: Settings, model: DefaultModel, probe: Probe,
        ...(options.builtins ?? {}),
      })
    })
    onTestFinished(async () => { await ctx.fiber.dispose() })
    if (options.hmr !== false) {
      await ctx.plugin(Timer)
      const hmr = ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 })
      await hmr.await()
      await ctx.hmr.runExclusive(async () => {})
    }
    return ctx
  }
  return { ctx: await start(), profile, home, overlayPath, start, commitReady }
}
