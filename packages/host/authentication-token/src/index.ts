/** Default token authentication, HTTP exchanges, and entry URL contribution. */
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-credentials'
import { CLEAR_SITE_DATA_PATH, CONNECT_PATH, registerTrustedNetworkClassifier } from '@deepseek-ai/dsh-client-connection'
import type { ConnectionTrustRequest, PeerScope } from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { BrowserAuth } from './browser-auth.ts'
import {
  isTrustedNetworkAuthority,
  TAILNET_OPERATOR_ID,
  TRUSTED_NETWORK_RULES,
} from './trusted-network.ts'

/** Stable plugin name. */
export const name = 'host-authentication-token'
/** Services owning request admission and the persistent signing key. */
export const inject = ['connection', 'connection.authentication', 'credentials']

/** Default browser and API cookie lifetime. */
export interface Config {
  /** Absolute cookie lifetime in days; default 30. */
  cookieMaxAgeDays: number
  /**
   * Admit tailnet and own-hostname authorities without a launch token or
   * cookie (Enpoi: default true). Off, every authority keeps the upstream
   * token/cookie flow. Only the real `Host` is classified.
   */
  trustTailnet: boolean
  /**
   * Also bypass loopback (`localhost`, 127.0.0.0/8, `[::1]`); default false.
   * The shipped Enpoi profile can enable it when it must not rely on the
   * launcher's automatically opened tokenized URL.
   */
  trustLoopback: boolean
  /**
   * Portable stick mode: per-process signing secret, session-only cookies,
   * single-use launch token, and the clear-site-data route. Default false.
   */
  ephemeralSession?: boolean
}

/** Validate cookie lifetime and trusted-network trust before preparing the token implementation. */
export const Config: z<Config> = z.object({
  cookieMaxAgeDays: z.natural().min(1).default(30),
  trustTailnet: z.boolean().default(true),
  trustLoopback: z.boolean().default(false),
  ephemeralSession: z.boolean().default(false),
})

/**
 * Register the token provider and its optional Web transport integration.
 * @param ctx - plugin scope owning the shared Peer and registrations.
 * @param config - validated browser and API cookie lifetime.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const trustTailnet = config.trustTailnet ?? true
  const trustLoopback = config.trustLoopback ?? false
  const ephemeral = config.ephemeralSession === true
  const auth = await BrowserAuth.create(
    ctx[Context.root],
    ctx.credentials,
    config.cookieMaxAgeDays,
    { trustTailnet, trustLoopback, ephemeral },
  )
  const peer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  if (trustTailnet) {
    // The same classifier the provider uses also admits these Hosts through
    // Connection's browser-trust fence before credential verification.
    ctx.effect(() => registerTrustedNetworkClassifier(hostname => isTrustedNetworkAuthority(hostname)))
    ctx.logger.info(
      '[host-authentication-token] tailnet trust enabled for: %s; no launch token, cookie, or password is required on those authorities',
      TRUSTED_NETWORK_RULES.join(', '),
    )
  }
  const apiPeers = new Map<PeerScope['id'], PeerScope>()
  ctx.connection.authentication.register({
    authenticate(request) {
      const secure = ctx.get('webServer')?.protocol === 'https:'
      const id = auth.authenticateApi(request, secure)
      if (id !== undefined) return id === TAILNET_OPERATOR_ID ? peer : apiPeers.get(id)
      if (auth.isAuthenticated(request, secure)) return peer
      return undefined
    },
  })
  ctx.inject(['webServer'], (webCtx) => {
    let active = true
    const sockets = new Map<PeerScope, () => Promise<void>>()
    webCtx.effect(() => async () => {
      active = false
      apiPeers.clear()
      await Promise.all([...sockets.values()].map(release => release()))
    }, 'host-authentication-token: API sockets')
    webCtx.on('webserver/request', async (request, response, next) => {
      const facts: ConnectionTrustRequest = request
      if (facts.socket?.destroyed || response.destroyed || facts.signal?.aborted) return
      if (!active) { await next(); return }
      const url = new URL(request.url ?? '/', 'http://dsh.invalid')
      if (url.pathname !== '/' || !url.searchParams.has('token')) {
        await next()
        return
      }
      auth.authorizeIndex(request, response, webCtx.webServer.protocol === 'https:')
    })
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact', path: CONNECT_PATH, auth: 'anonymous',
      handler(request, response) {
        const facts: ConnectionTrustRequest = request
        if (facts.socket?.destroyed || response.destroyed || facts.signal?.aborted) return
        if (!active) {
          response.writeHead(401)
          response.end('unauthorized')
          return
        }
        auth.authorizeConnect(request, response, webCtx.webServer.protocol === 'https:', (interactions) => {
          const apiPeer = webCtx.connection.createPeer({ principal: { kind: 'owner' }, interactions })
          apiPeers.set(apiPeer.id, apiPeer)
          apiPeer.ctx.effect(() => () => { apiPeers.delete(apiPeer.id) }, 'authentication-token: API credential')
          return apiPeer.id
        })
      },
    }), 'host-authentication-token: API connect')
    if (ephemeral) {
      webCtx.effect(() => webCtx.webServer.register({
        kind: 'exact', path: CLEAR_SITE_DATA_PATH, auth: 'anonymous',
        handler(request, response) {
          const facts: ConnectionTrustRequest = request
          if (facts.socket?.destroyed || response.destroyed || facts.signal?.aborted) return
          if (request.method !== 'POST') {
            response.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
            response.end()
            return
          }
          const secure = webCtx.webServer.protocol === 'https:'
          const cookie = auth.clearCookieHeader(facts, secure)
          const headers: Record<string, string | string[]> = {
            'cache-control': 'no-store',
            'clear-site-data': '"cache", "cookies", "storage"',
            'content-type': 'text/plain; charset=utf-8',
          }
          if (cookie !== undefined) headers['set-cookie'] = cookie
          response.writeHead(200, headers)
          response.end('ok\n')
        },
      }), 'host-authentication-token: clear site data')
    }
    webCtx.on('webserver/upgrade', async (request, socket, _head, admittedPeer, next) => {
      if (admittedPeer === undefined) { await next(); return }
      if (new URL(request.url ?? '/', 'http://dsh.invalid').pathname !== '/api/remote.mux') {
        await next()
        return
      }
      if (apiPeers.get(admittedPeer.id) !== admittedPeer) {
        if (auth.authenticateApi(request, webCtx.webServer.protocol === 'https:') === admittedPeer.id) {
          socket.destroy()
          return
        }
        await next()
        return
      }
      if (!active || admittedPeer.signal.aborted) { socket.destroy(); return }
      if (sockets.has(admittedPeer)) {
        socket.end([
          'HTTP/1.1 409 Conflict',
          'Connection: close',
          'Content-Type: text/plain; charset=utf-8',
          'Content-Length: 8',
          '',
          'conflict',
        ].join('\r\n'))
        return
      }
      const closed = Promise.withResolvers<undefined>()
      let released: Promise<void> | undefined
      const release = (): Promise<void> => {
        if (released !== undefined) return released
        // Revocation precedes asynchronous Peer and stream cleanup.
        apiPeers.delete(admittedPeer.id)
        socket.destroy()
        released = Promise.all([
          closed.promise,
          admittedPeer.dispose().catch((error: unknown) => {
            console.error('[host-authentication-token] Peer release failed:', error)
          }),
        ]).then(() => {
          sockets.delete(admittedPeer)
          void disposeSocket()
        })
        return released
      }
      const failed = (): void => { void release() }
      const finish = (): void => {
        socket.removeListener('error', failed)
        socket.removeListener('close', finish)
        closed.resolve(undefined)
        void release()
      }
      sockets.set(admittedPeer, release)
      const disposeSocket = webCtx.effect(() => release, 'host-authentication-token: owned API socket')
      admittedPeer.ctx.effect(() => {
        socket.on('error', failed)
        socket.once('close', finish)
        return async () => {
          apiPeers.delete(admittedPeer.id)
          socket.destroy()
          // Await only the transport: release itself awaits this Peer disposer.
          await closed.promise
        }
      }, 'host-authentication-token: API socket')
      if (socket.closed) finish()
      if (socket.destroyed) { await release(); return }
      try {
        await next()
      } catch (error) {
        await release()
        throw error
      }
    })
  })
  ctx.on('webserver/entry-url', (baseUrl, entries) => {
    entries.push({ label: 'dsh web', url: auth.authenticatedUrl(baseUrl), open: true })
  })
}
