/**
 * @deepseek-ai/dsh-web-app — the browser-surface bundle's runtime glue plugin
 * plus the bundle patch (`cordis.patch.yml`, declared by the `dsh.bundle.patch`
 * manifest field). The plugin owns the browser-surface glue: it resolves
 * the built frontend dist (workspace knowledge of this bundle, never user
 * config), mounts the `frontend-static` fallback owner over it, registers the
 * bash-visible web runtime variable, the entry URL lines, and the
 * default-browser handoff, and provides the `webApp` service. At readiness it
 * also records this instance's authenticated listener URL so a later `dsh web`
 * can attach instead of starting a second server. An advertised
 * `publicUrl` replaces the published bind-address URL. Non-loopback
 * HTTP binds trigger an exposure warning. App command-line values arrive
 * through the `webStartup` service expressions in the bundle patch.
 * @module @deepseek-ai/dsh-web-app
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { auditStartupEntries } from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-client-connection'
import * as FrontendStatic from '@deepseek-ai/dsh-host-frontend-static'
import { bindUrlHost, isLoopbackHost, type WebEntryUrl } from '@deepseek-ai/dsh-host-webserver'
import { launchedThroughSsh, launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-shell-env'
import { parsePublicUrl } from './public-url.ts'
import { EPHEMERAL_BROWSER_SCRIPT } from './ephemeral-browser.ts'
import { claimWebState, cleanupStaleWebStateTemps, isManagedServiceProcess, removeWebStateSync, type WebInstanceState } from './state.ts'

/** The Web GUI this process serves, provided by the `web-runtime` row. */
export interface WebApp {
  /**
   * The URL this GUI advertises, also used for `DSH_WEB_URL` and the startup URL line.
   * @returns the configured `publicUrl`, otherwise the listener origin.
   */
  getAdvertisedUrl(): string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The Web GUI this process serves; absent when no Web runtime is mounted. */
    webApp: WebApp
  }
}

/** Stable Cordis plugin name. */
export const name = 'web-app'

const ANNOUNCED_ROOTS = new WeakSet<Context>()

/** Services required before the web runtime can mount. */
export const inject = ['webServer']

/** Plugin config: composed deployment settings plus per-invocation command-line values. */
export interface Config {
  /** Permit default-browser handoff after the Loader tree settles; an SSH launch suppresses it. */
  openBrowser: boolean
  /** Print the URL lines on activation; a non-interactive layer can turn them off. */
  printUrl: boolean
  /**
   * Register the `DSH_WEB_URL` bash variable naming this GUI. A one-shot
   * non-interactive layer can turn it off when its user is not in the GUI.
   */
  surfaceContext: boolean
  /**
   * Canonical HTTP(S) root to advertise in the printed and opened URL,
   * `DSH_WEB_URL`, and `webApp.getAdvertisedUrl()`, which supplies the Web GUI
   * URL in agent runtime context, e.g. `https://app.example/ui/`, normalized to end in `/`. Configures no routing
   * or authentication; see [public deployments](../README.md#public-deployments).
   * Absent or YAML `null` advertises the bind-address URL.
   */
  publicUrl?: string
  /**
   * Portable stick mode: inject the early page script that makes
   * `localStorage` and `sessionStorage` memory-only, keeps the document title
   * generic, and disables browser notifications. Default false.
   */
  ephemeralBrowserStorage?: boolean
}

export const Config: z<Config> = z.object({
  openBrowser: z.boolean().default(true),
  printUrl: z.boolean().default(true),
  surfaceContext: z.boolean().default(true),
  publicUrl: z.transform(z.string(), value => parsePublicUrl(value).href),
  ephemeralBrowserStorage: z.boolean().default(false),
})

/** Environment variable naming the advertised URL of this Web GUI. */
const DSH_WEB_URL = 'DSH_WEB_URL' as const

const BROWSER_OPENER_MODULE = import.meta.resolve('open')

const BROWSER_OPENER_PROGRAM = `
try {
  const { default: open } = await import(${JSON.stringify(BROWSER_OPENER_MODULE)})
  const launcher = await open(process.argv[1])
  if (process.platform === 'win32') {
    // open resolves at PowerShell spawn; keep it referenced until that launcher hands the URL to Windows.
    const code = launcher.exitCode ?? await new Promise((resolve, reject) => {
      function onError(error) {
        launcher.off('close', onClose)
        reject(error)
      }
      function onClose(code) {
        launcher.off('error', onError)
        resolve(code)
      }
      launcher.ref()
      launcher.once('error', onError)
      launcher.once('close', onClose)
    })
    if (code !== 0) throw new Error('browser operating-system launcher exited with code ' + String(code))
  }
  process.exitCode = 0
} catch (error) {
  // The parent turns this exit into the manual-URL warning.
  console.error(error)
  process.exitCode = 1
}
`

/**
 * Dist location is workspace knowledge of this bundle: anchored on the
 * frontend package manifest, not configured. Existence is a request-time
 * concern — the fallback owner reads files per request, so a composition
 * whose page never reaches the fallback seat (the static worker preview
 * ships its own page and carries no dist) boots without one.
 */
function resolveDistIndex(): string {
  const require = createRequire(import.meta.url)
  try {
    return join(dirname(require.resolve('@deepseek-ai/dsh-web-frontend/package.json')), 'dist', 'index.html')
  } catch {
    /* v8 ignore next 2 -- reachable only when the frontend package is absent from the checkout */
    throw new Error('web-app: @deepseek-ai/dsh-web-frontend is not resolvable from this composition')
  }
}

/** Start the maintained platform opener without forwarding Harness credentials. */
function spawnBrowserLauncher(url: string): ChildProcess {
  const child = spawn(process.execPath, [
    '--input-type=module',
    '--eval', BROWSER_OPENER_PROGRAM,
    '--', url,
  ], {
    env: scrubbedParentEnv(),
    stdio: ['ignore', 'inherit', 'pipe'],
  })
  // The browser is the user's own program; the stick cleanup must never end
  // the launcher or the browser it starts.
  const untrack = (globalThis as Record<symbol, unknown>)[Symbol.for('dsh.processTracker.untrack')]
  if (typeof untrack === 'function') (untrack as (child: unknown) => void)(child)
  return child
}

/** Hand one URL to the operating system's default browser. */
async function openBrowser(url: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const launcher = spawnBrowserLauncher(url)
  let launcherStderr = ''
  launcher.stderr?.setEncoding('utf8')
  launcher.stderr?.on('data', (chunk: string) => { launcherStderr += chunk })
  await new Promise<void>((resolve, reject) => {
    const abort = (): void => { launcher.kill() }
    function onError(error: Error): void {
      launcher.off('close', onClose)
      signal?.removeEventListener('abort', abort)
      reject(error)
    }
    function onClose(code: number | null): void {
      launcher.off('error', onError)
      signal?.removeEventListener('abort', abort)
      if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new Error('Browser handoff cancelled', { cause: signal.reason }))
        return
      }
      if (code !== 0) {
        const firstLine = launcherStderr.trim().split(/\r?\n/u)[0]
        const reason = firstLine === undefined || firstLine === ''
          ? `browser launcher exited with code ${String(code)}`
          : firstLine.replace(/^(?:[A-Za-z]*Error):\s*/u, '')
        reject(new Error(reason))
        return
      }
      if (launcherStderr !== '') process.stderr.write(launcherStderr)
      resolve()
    }
    launcher.once('error', onError)
    launcher.once('close', onClose)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}

/** Set once per process: the exit hook that clears this process's attach state. */
let exitCleanupInstalled = false
/** Timers for every live web-app instance in this process, stopped before exit cleanup. */
const activeAttachReconcilers = new Set<() => void>()

/** Stop every live reconcile timer and remove this process's own record on exit. */
function cleanupAttachStateOnExit(): void {
  for (const stopTimer of [...activeAttachReconcilers]) stopTimer()
  removeWebStateSync(process.pid)
}

/** Explicit per-PC identity the USB launcher sets for the stick. */
function stickPcIdentity(): string | undefined {
  const value = process.env.DSH_STICK_PC_IDENTITY
  return value !== undefined && value !== '' ? value : undefined
}

/**
 * Record this instance's authenticated listener URL for a later `dsh web`
 * attach, and install the exit hook that removes it again. The record is
 * written before the caller prints readiness, so a launcher that reads it as
 * soon as the URL line appears cannot observe the previous boot's record. A
 * failed write is not fatal: it only disables attach for the next invocation.
 *
 * The claim respects a live answering owner (managed service first). A cheap
 * unref'd timer re-checks the record and writes ours again if it disappears,
 * becomes unreadable, or names a dead or non-answering instance — for example
 * when another Harness on the same home exits and its cleanup removes the
 * file. The timer stops on disposal or exit and never writes after cleanup.
 * @param authenticatedUrl - the listener URL with this process's token included.
 * @param host - the bound host, as probed by attach.
 * @param port - the bound port.
 * @param ctx - plugin context owning the timer's lifetime.
 * @returns fulfillment after the initial claim (or after a failed write).
 */
async function recordAttachState(authenticatedUrl: string, host: string, port: number, ctx: Context): Promise<void> {
  const identity = stickPcIdentity()
  const state: WebInstanceState = {
    url: authenticatedUrl,
    host,
    port,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    ...(identity === undefined ? {} : { machine: identity }),
    ...(isManagedServiceProcess() ? { managed: true } : {}),
  }
  let stopped = false
  let timer: ReturnType<typeof setInterval> | undefined
  let reconciling = false
  let cleanupTick = 0
  const stop = (): void => {
    stopped = true
    clearInterval(timer)
    timer = undefined
    activeAttachReconcilers.delete(stop)
  }
  const claim = async (): Promise<'written' | 'kept' | 'skipped'> => await claimWebState(state, { shouldWrite: () => !stopped })
  const reconcile = async (): Promise<void> => {
    /* v8 ignore next -- overlapping ticks are dropped; the timer clears on stop */
    if (stopped || reconciling) return
    reconciling = true
    try {
      const result = await claim()
      cleanupTick += 1
      if (result === 'written' || cleanupTick >= 30) {
        cleanupTick = 0
        await cleanupStaleWebStateTemps()
      }
    } catch {
      // Attach state is an optimization; a transient filesystem failure never fails the server.
    } finally {
      reconciling = false
    }
  }
  try {
    await claim()
    await cleanupStaleWebStateTemps()
  } catch {
    // Attach state is an optimization for later invocations; never fail the boot on it.
  }
  if (!exitCleanupInstalled) {
    exitCleanupInstalled = true
    process.once('exit', cleanupAttachStateOnExit)
  }
  activeAttachReconcilers.add(stop)
  timer = setInterval(() => { void reconcile() }, internals.attachStateReconcileMs)
  timer.unref()
  ctx.effect(() => () => { stop() }, 'web-app: attach state reconcile')
}

/** Test hooks for the built dist, native browser handoff, and reconcile cadence; production never mutates them. */
export const internals: {
  resolveDistIndex: () => string
  openBrowser: (url: string, signal?: AbortSignal) => Promise<void>
  attachStateReconcileMs: number
  cleanupAttachStateOnExit: () => void
} = { resolveDistIndex, openBrowser, attachStateReconcileMs: 2_000, cleanupAttachStateOnExit }

/**
 * Mount the Web runtime: dist serving, the bash runtime variable, entry URL
 * publication, and the default-browser handoff.
 * @param ctx - plugin context carrying the webServer service.
 * @param config - validated {@link Config}.
 */
export function apply(ctx: Context, config: Config): void {
  // The schema validates a present string; an explicit YAML `null` bypasses
  // the string transform and reaches here, meaning unset.
  const publicUrl = config.publicUrl ?? undefined
  const boundHost = ctx.webServer.host
  if (publicUrl === undefined && bindUrlHost(boundHost) === undefined) {
    throw new Error(
      `web-app: bind address ${JSON.stringify(boundHost)} carries an interface zone id, which no URL can express;`
      + ' pass --public-url with the root browsers actually reach it through',
    )
  }
  if (ctx.webServer.protocol === 'http:' && !isLoopbackHost(boundHost)) {
    console.warn(`dsh web: listening on ${boundHost} over plain HTTP; restrict this port to a trusted proxy or network`)
  }
  // The bind URL belongs to this host. Under SSH, the operator reaches it
  // through a local forwarding address that this process cannot derive.
  const handoffBrowser = config.openBrowser && !launchedThroughSsh(launchEnvironmentOf(ctx))
  /** The advertised root: the canonical `publicUrl`, or the listener's own origin. */
  const appRootUrl = (): string => publicUrl ?? ctx.webServer.getOrigin()
  ctx.provide('webApp', { getAdvertisedUrl: appRootUrl } satisfies WebApp)
  if (config.ephemeralBrowserStorage === true) {
    ctx.on('webserver/index-inject', (table) => {
      table.push({ kind: 'script', placement: 'head', text: EPHEMERAL_BROWSER_SCRIPT })
    })
  }
  ctx.plugin(FrontendStatic, { distIndex: internals.resolveDistIndex() })
  if (config.surfaceContext) {
    ctx.inject(['shellEnv'], (runtimeCtx) => {
      runtimeCtx.shellEnv.register({
        name: 'web-runtime',
        variables: {
          [DSH_WEB_URL]: { description: 'Advertised URL of the DeepSeek Harness Web GUI serving this session.' },
        },
        resolve: () => ({ [DSH_WEB_URL]: appRootUrl() }),
      })
    })
  }
  if (config.printUrl || handoffBrowser) {
    const lifetime = new AbortController()
    let opening: Promise<void> | undefined
    ctx.effect(() => async () => {
      lifetime.abort()
      await opening
    }, 'web-app: startup handoff')
    const announceReady = async (): Promise<void> => {
      if (lifetime.signal.aborted || ctx.get('webServer') === undefined || ANNOUNCED_ROOTS.has(ctx[Context.root])) return
      const entries: WebEntryUrl[] = []
      ctx.emit(ctx.webServer, 'webserver/entry-url', appRootUrl(), entries)
      ANNOUNCED_ROOTS.add(ctx[Context.root])
      const entry = entries.find(entry => entry.open)
      // Attach state always describes the listener's own origin, never the
      // advertised `publicUrl`: a later local `dsh web` probes the bound
      // endpoint and needs a URL reachable from this host. Under `publicUrl`
      // the announced root is the proxy, so collect the authenticated listener
      // entry separately and keep its token.
      let attachEntry = entry
      if (publicUrl !== undefined) {
        const localEntries: WebEntryUrl[] = []
        if (typeof ctx.webServer.getOrigin === 'function') {
          ctx.emit(ctx.webServer, 'webserver/entry-url', ctx.webServer.getOrigin(), localEntries)
        }
        attachEntry = localEntries.find(entry => entry.open)
      }
      if (attachEntry !== undefined) {
        const port = ctx.webServer.port
        if (port !== undefined) await recordAttachState(attachEntry.url, ctx.webServer.host, port, ctx)
      }
      if (config.printUrl) {
        for (const printed of entries) console.log(`${printed.label}: ${printed.url}`)
      }
      if (handoffBrowser && entry !== undefined) {
        console.log('dsh web: opening the default browser; pass --no-open to disable')
        opening = internals.openBrowser(entry.url, lifetime.signal).catch((error: unknown) => {
          if (lifetime.signal.aborted) return
          const reason = (error instanceof Error ? error.message : String(error)).replaceAll(entry.url, '[login URL]')
          console.error(`web-app: could not open the default browser because ${reason}; use the dsh web URL printed at startup`)
        })
      }
    }
    const settled = ctx.get('loader')?.await()
    if (settled === undefined) {
      void announceReady()
    } else {
      void settled.then(async () => {
        if (lifetime.signal.aborted) return
        await auditStartupEntries(ctx[Context.root], 'dsh web', () => {})
        await announceReady()
      }).catch(() => {
        // The Loader/startup audit owns failure diagnostics; failed startup remains unpublished.
      })
    }
  }
}
