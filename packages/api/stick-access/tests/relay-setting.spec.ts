/** The relay address through a real profile, ConfigEditor, Loader, and settings service. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { initProfile, mountRootInclude, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import Settings from '@deepseek-ai/dsh-settings'
import { StickAccessService } from '../src/index.ts'
import { fakeConnections, ownerContext } from './host-helpers.ts'
import { TestScope } from './helpers.ts'

const URL_A = 'ws://127.0.0.1:9'
const scopes: TestScope[] = []
afterEach(async () => { await Promise.all(scopes.splice(0).map(scope => scope.close())) })

/** The row id the web bundle ships; the settings service names the namespace after it. */
function shippedRowId(): string {
  const patch = readFileSync(new URL('../../../bundle/web-app/cordis.patch.yml', import.meta.url), 'utf8')
  const id = /- id: (\S+)\n\s+name: '@deepseek-ai\/dsh-api-stick-access'/.exec(patch)?.[1]
  if (id === undefined) throw new Error('the web bundle has no stick access row')
  return id
}

function makeProfile(s: TestScope): ProfileContext {
  const home = s.dir
  const dir = join(home, 'profile')
  initProfile(dir, ['test-bundle'])
  const bundle = join(dir, 'node_modules', 'test-bundle')
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(home, 'package.json'), '{"name":"test-installation"}\n')
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({ name: 'test-bundle', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
  const connectionsDir = join(home, 'connections')
  writeFileSync(join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert: [{
    id: shippedRowId(),
    name: 'cordis:stick-access',
    config: {
      relayUrl: '', storeDir: join(home, 'stick-access'), connectionsDir,
      identityPath: join(connectionsDir, 'identity.json'), pairsDir: join(connectionsDir, 'pairs'),
    },
  }] }]))
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  return {
    name: 'test', startedBundles: ['test-bundle'], dir, patchPath: join(dir, 'cordis.patch.yml'),
    installAnchor: join(home, 'package.json'), cwd: home, home, overlayPaths: [], telemetryDisabledEnv: undefined,
  }
}

async function boot(s: TestScope, profile: ProfileContext): Promise<Context> {
  const ctx = new Context()
  s.onCleanup(() => ctx.fiber.dispose())
  ctx.baseUrl = pathToFileURL(profile.home).href + '/'
  ctx.provide('profileContext', profile)
  ctx.provide('connections', fakeConnections() as never)
  await ctx.plugin(Loader)
  ctx.loader.builtins['stick-access'] = StickAccessService
  await ctx.plugin(ConfigEditor)
  await ctx.plugin(Settings)
  await mountRootInclude(ctx, join(profile.dir, 'cordis.yml'), readProfilePatches('test', profile))
  await ctx.loader.await()
  return ctx
}

describe('relay address setting', () => {
  it('is saved to the profile, applied without a remount, and read again after a restart', async () => {
    const s = new TestScope()
    scopes.push(s)
    const profile = makeProfile(s)
    const first = await boot(s, profile)
    const service = first.get('stickAccess') as StickAccessService
    const owner = service.owner
    expect(owner.relayActive).toBe(false)

    const status = await ownerContext(first, 'stickAccess', 'setRelayUrl').stickAccess.setRelayUrl(URL_A)
    expect(status).toMatchObject({ relayUrl: URL_A, relayActive: true })
    expect((first.get('stickAccess') as StickAccessService).owner === owner).toBe(true)
    expect(readFileSync(profile.patchPath, 'utf8')).toContain(URL_A)
    await first.fiber.dispose()

    const second = await boot(s, profile)
    const restarted = second.get('stickAccess') as StickAccessService
    expect(restarted.owner.relayUrl).toBe(URL_A)
    expect(restarted.owner.relayActive).toBe(true)
    await ownerContext(second, 'stickAccess', 'setRelayUrl').stickAccess.setRelayUrl('')
    expect(restarted.owner.relayActive).toBe(false)
  })
})
