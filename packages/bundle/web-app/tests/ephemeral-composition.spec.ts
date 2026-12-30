/**
 * REAL-composition coverage for the portable stick browser mode: the real
 * Loader boots webserver + connection + authentication-token + web-app with
 * the stick settings, and every assertion observes the served HTTP surface.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import * as Token from '@deepseek-ai/dsh-host-authentication-token'
import LocalCredentials from '@deepseek-ai/dsh-credentials-local'
import HttpServer from '@deepseek-ai/dsh-host-webserver'
import * as WebApp from '../src/index.ts'

let root: string | undefined
let context: Context | undefined
const originalResolve = WebApp.internals.resolveDistIndex
const originalHome = process.env.DSH_HOME

afterEach(async () => {
  WebApp.internals.resolveDistIndex = originalResolve
  if (originalHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalHome
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

async function boot(ephemeral: boolean): Promise<{ ctx: Context; port: number; dist: string }> {
  root = await mkdtemp(join(tmpdir(), 'dsh-ephemeral-composition-'))
  process.env.DSH_HOME = join(root, 'home')
  const dist = join(root, 'dist')
  await mkdir(dist)
  const distIndex = join(dist, 'index.html')
  await writeFile(distIndex, '<head><title>Enpoi Harness</title></head><body>shell</body>')
  await writeFile(join(dist, 'app.js'), 'export {}')
  WebApp.internals.resolveDistIndex = () => distIndex
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-credentials-local'",
    '  config:',
    `    path: '${join(root, '.credentials.yaml')}'`,
    '    watch: false',
    "- name: '@deepseek-ai/dsh-host-webserver'",
    '  config:',
    "    host: '127.0.0.1'",
    '    port: 0',
    ...(ephemeral ? ['    noStore: true'] : []),
    "- name: '@deepseek-ai/dsh-client-connection'",
    "- name: '@deepseek-ai/dsh-host-authentication-token'",
    '  config:',
    '    trustTailnet: false',
    '    trustLoopback: false',
    ...(ephemeral ? ['    ephemeralSession: true'] : []),
    "- name: '@deepseek-ai/dsh-web-app'",
    '  config:',
    '    openBrowser: false',
    '    printUrl: false',
    '    surfaceContext: false',
    ...(ephemeral ? ['    ephemeralBrowserStorage: true'] : []),
    '',
  ].join('\n'))
  context = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-credentials-local', LocalCredentials],
    ['@deepseek-ai/dsh-host-webserver', HttpServer],
    ['@deepseek-ai/dsh-client-connection', Connection],
    ['@deepseek-ai/dsh-host-authentication-token', Token],
    ['@deepseek-ai/dsh-web-app', WebApp],
  ])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await context.loader.await()
  const port = context.webServer.port
  if (port === undefined) throw new Error('ephemeral composition test: listener did not bind')
  return { ctx: context, port, dist }
}

function launchUrl(ctx: Context, port: number): string {
  const entries: { label: string; url: string; open: boolean }[] = []
  ctx.emit(ctx.webServer, 'webserver/entry-url', `http://127.0.0.1:${String(port)}`, entries)
  const entry = entries.find(candidate => candidate.url.includes('token='))
  if (entry === undefined) throw new Error('ephemeral composition test: no token entry URL')
  return entry.url
}

describe('real web composition with stick settings', () => {
  it('serves the early script, session cookie, no-store headers, single-use token, and clear-site-data', async () => {
    const { ctx, port } = await boot(true)
    const loginUrl = launchUrl(ctx, port)
    const login = await fetch(loginUrl, { redirect: 'manual' })
    expect(login.status).toBe(303)
    expect(login.headers.get('location')).toBe('./')
    const setCookie = login.headers.get('set-cookie')
    if (setCookie === null) throw new Error('ephemeral composition test: no login cookie')
    expect(setCookie).not.toMatch(/Max-Age=/u)
    expect(setCookie).not.toMatch(/Expires=/u)
    const cookie = setCookie.split(';', 1)[0]!

    const index = await fetch(`http://127.0.0.1:${String(port)}/`, { headers: { cookie } })
    expect(index.status).toBe(200)
    expect(index.headers.get('cache-control')).toBe('no-store')
    const html = await index.text()
    expect(html).toContain('__DSH_EPHEMERAL_BROWSER__')
    expect(html).toContain('MemoryStorage')
    expect(html).toContain('<title>Enpoi Harness</title>')

    const asset = await fetch(`http://127.0.0.1:${String(port)}/app.js`)
    expect(asset.status).toBe(200)
    expect(asset.headers.get('cache-control')).toBe('no-store')

    // The launch token is single-use.
    const replay = await fetch(loginUrl, { redirect: 'manual' })
    expect(replay.status).toBe(401)

    const cleared = await fetch(`http://127.0.0.1:${String(port)}/__dsh/clear-site-data`, {
      method: 'POST', headers: { cookie },
    })
    expect(cleared.status).toBe(200)
    expect(cleared.headers.get('clear-site-data')).toBe('"cache", "cookies", "storage"')
    expect(cleared.headers.get('set-cookie')).toMatch(/=; Max-Age=0;/u)
  })

  it('keeps the normal composition unchanged', async () => {
    const { ctx, port } = await boot(false)
    const login = await fetch(launchUrl(ctx, port), { redirect: 'manual' })
    expect(login.status).toBe(303)
    expect(login.headers.get('location')).toBe('./')
    const setCookie = login.headers.get('set-cookie')
    if (setCookie === null) throw new Error('normal composition test: no login cookie')
    expect(setCookie).toMatch(/Max-Age=/u)
    expect(setCookie).toMatch(/Expires=/u)
    const cookie = setCookie.split(';', 1)[0]!

    const index = await fetch(`http://127.0.0.1:${String(port)}/`, { headers: { cookie } })
    expect(index.status).toBe(200)
    expect(index.headers.get('cache-control')).toBe('no-cache')
    const html = await index.text()
    expect(html).not.toContain('__DSH_EPHEMERAL_BROWSER__')

    const cleared = await fetch(`http://127.0.0.1:${String(port)}/__dsh/clear-site-data`, { method: 'POST' })
    expect(cleared.status).toBe(405)
  })
})
