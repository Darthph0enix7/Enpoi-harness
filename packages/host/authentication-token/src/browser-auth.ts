/** Browser-session authentication for the Host Connection carrier. */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { PeerId } from '@deepseek-ai/dsh-typert-protocol'
import { CONNECT_PATH, isLoopbackHostname } from '@deepseek-ai/dsh-client-connection'
import type { ConnectionInteractions } from './types.ts'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import type { CredentialProvider, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { isTrustedNetworkAuthority, TAILNET_OPERATOR_ID } from './trusted-network.ts'
import type {
  ConnectionIndexRequest,
  ConnectionIndexResponse,
  ConnectionTrustRequest,
} from './types.ts'

const AUTH_RECORD_KEY = credentialKey('client-connection', 'browser-session')
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000
const SECRET_BYTES = 32
const TOKEN_QUERY = 'token'
const COOKIE_PREFIX = 'dsh-auth-'
/** Exactly the names `cookieName` generates: the prefix and an unpadded base64url SHA-256 digest. */
const GENERATED_COOKIE_NAME = new RegExp(`^${COOKIE_PREFIX}[A-Za-z0-9_-]{43}$`, 'u')
/**
 * Other authorities' cookies a browser sign-in leaves in place. Browsers send one hostname's
 * cookies to every port, so each signed-in port adds a 226-character pair to every request, and
 * Node.js 24 answers 431 before any handler runs once request headers pass 16,384 bytes: measured
 * with Chromium 149, at about 70 cookies. Sixteen others keep the `Cookie` header near 3.9 KB and
 * leave room for about 50 sign-ins on Hosts that expire nothing. Raise it only while that room
 * remains and Node.js keeps this default limit.
 */
const RETAINED_OTHER_COOKIES = 16
const COOKIE_PAYLOAD_VERSION = 1
const STORED_SECRET_VERSION = 1
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/
const PROCESS_LAUNCH_TOKENS = new WeakMap<object, string>()

interface StoredSecretPayload {
  readonly version: typeof STORED_SECRET_VERSION
  readonly secret: string
}

interface BrowserCookiePayload {
  readonly version: typeof COOKIE_PAYLOAD_VERSION
  readonly authority: string
  readonly issuedAt: number
  readonly expiresAt: number
}

interface ApiCookiePayload extends Omit<BrowserCookiePayload, 'version'> {
  readonly version: 2
  readonly id: PeerId
}

type CookiePayload = BrowserCookiePayload | ApiCookiePayload

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function encodeBase64Url(value: Uint8Array): string {
  return Buffer.from(value).toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '')
}

function decodeBase64Url(value: string): Buffer | undefined {
  if (!BASE64URL_PATTERN.test(value) || value.length % 4 === 1) return undefined
  const padding = '='.repeat((4 - value.length % 4) % 4)
  const decoded = Buffer.from(value.replaceAll('-', '+').replaceAll('_', '/') + padding, 'base64')
  return encodeBase64Url(decoded) === value ? decoded : undefined
}

function processLaunchToken(owner: object): string {
  const existing = PROCESS_LAUNCH_TOKENS.get(owner)
  if (existing !== undefined) return existing
  const created = encodeBase64Url(randomBytes(SECRET_BYTES))
  PROCESS_LAUNCH_TOKENS.set(owner, created)
  return created
}

function header(
  headers: ConnectionTrustRequest['headers'],
  name: string,
): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined
  const value = headers[name]
  return typeof value === 'string' ? value : undefined
}

/** Protocol-scoped cookie audience; HTTP retains its existing authority-only spelling. */
function requestAudience(headers: ConnectionTrustRequest['headers'], secure: boolean): string | undefined {
  const host = header(headers, 'host')
  if (host === undefined) return undefined
  try {
    const url = new URL(`${secure ? 'https:' : 'http:'}//${host}`)
    return secure ? url.origin : url.host
  } catch {
    return undefined
  }
}

/**
 * Whether the TCP peer is loopback. A `Host: localhost` header alone proves
 * nothing — any remote client can forge it — so the loopback bypass also needs
 * the real socket address. Accepts 127.0.0.0/8, `::1`, and their IPv4-mapped
 * `::ffff:127.x` form. An absent address is not trusted.
 */
export function isLoopbackPeer(remoteAddress: string | undefined): boolean {
  if (remoteAddress === undefined) return false
  const address = remoteAddress.trim().toLowerCase().replace(/^\[|\]$/gu, '')
  if (address === '::1') return true
  const mapped = /^::ffff:(127(?:\.\d{1,3}){3})$/u.exec(address)?.[1]
  const ipv4 = mapped ?? address
  const parts = ipv4.split('.')
  return parts.length === 4
    && parts[0] === '127'
    && parts.every(part => /^\d{1,3}$/u.test(part) && Number(part) <= 255)
}

/**
 * The request's real `Host` hostname (port stripped, lowercase, IPv6 bracketed)
 * as the trusted-network classifier consumes it. Reads only `Host`, never a
 * forwarded header or `Origin`.
 */
function requestHostname(headers: ConnectionTrustRequest['headers']): string | undefined {
  const host = header(headers, 'host')
  if (host === undefined) return undefined
  try {
    return new URL(`http://${host}`).hostname
  } catch {
    return undefined
  }
}

/** Options governing the Enpoi trusted-network bypass. */
export interface BrowserAuthOptions {
  /**
   * Admit tailnet and own-hostname authorities without a launch token or
   * cookie. Off by default in this implementation so the upstream cookie flow
   * stays the default; the Enpoi web profile enables it.
   */
  readonly trustTailnet?: boolean | undefined
  /** Injectable machine hostnames for the own-hostname rule (tests). */
  readonly ownHostnames?: readonly string[] | undefined
  /**
   * Also bypass loopback (`localhost`, 127.0.0.0/8, `[::1]`); default false.
   * The launcher already opens the tokenized URL on the same machine, so the
   * upstream loopback cookie flow stays the default unless a profile opts in.
   */
  readonly trustLoopback?: boolean | undefined
  /**
   * Portable stick mode: sign with a fresh per-process secret (never stored),
   * issue session cookies without Max-Age/Expires, and make the launch token
   * single-use. A cookie left in a restored browser profile is worthless after
   * the process ends because the next process signs with a different secret.
   */
  readonly ephemeral?: boolean | undefined
}

function canonicalSecret(value: unknown): Buffer | undefined {
  if (typeof value !== 'string') return undefined
  const decoded = decodeBase64Url(value)
  if (decoded === undefined || decoded.byteLength !== SECRET_BYTES) return undefined
  return decoded
}

function storedSecret(record: CredentialRecord | undefined): Buffer | undefined {
  if (record === undefined) return undefined
  if (record.kind !== 'grant' || !isRecord(record.payload)
    || record.payload.version !== STORED_SECRET_VERSION) {
    throw new Error('host-authentication-token: browser-session credential record has an unsupported format')
  }
  const secret = canonicalSecret(record.payload.secret)
  if (secret === undefined) {
    throw new Error('host-authentication-token: browser-session credential record has an invalid secret')
  }
  return secret
}

function tokenMatches(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual, 'utf8')
  const expectedBytes = Buffer.from(expected, 'utf8')
  return actualBytes.byteLength === expectedBytes.byteLength && timingSafeEqual(actualBytes, expectedBytes)
}

function cookieName(authority: string): string {
  return COOKIE_PREFIX + encodeBase64Url(createHash('sha256').update(authority).digest())
}

/** Split a Cookie header into name and value pairs without implementing general Cookie decoding. */
function cookiePairs(headerValue: string): [name: string, value: string][] {
  const pairs: [string, string][] = []
  for (const segment of headerValue.split(';')) {
    const at = segment.indexOf('=')
    if (at !== -1) pairs.push([segment.slice(0, at).trim(), segment.slice(at + 1).trim()])
  }
  return pairs
}

/** Read the exact generated cookie; the first pair of that name wins. */
function cookieValue(headerValue: string, name: string): string | undefined {
  return cookiePairs(headerValue).find(([candidate]) => candidate === name)?.[1]
}

/**
 * Issue time a cookie value claims, read without checking its signature: another Harness home
 * signs with a secret this process does not hold. The result only orders cookies for expiry and
 * never authenticates. An unreadable value counts as issued at time zero.
 */
function claimedIssuedAt(value: string): number {
  const body = decodeBase64Url(value.split('.')[1] ?? '')
  if (body === undefined) return 0
  try {
    const decoded: unknown = JSON.parse(body.toString('utf8'))
    return isRecord(decoded) && typeof decoded.issuedAt === 'number' && Number.isSafeInteger(decoded.issuedAt)
      ? decoded.issuedAt
      : 0
  } catch {
    return 0
  }
}

/**
 * Select the other authorities' cookies a sign-in expires: every generated-name cookie in the
 * request except `ownName` and the `RETAINED_OTHER_COOKIES` with the latest claimed issue time.
 * Equal times keep request order.
 */
function supersededCookieNames(headerValue: string | undefined, ownName: string): string[] {
  if (headerValue === undefined) return []
  const issued = new Map<string, number>()
  for (const [name, value] of cookiePairs(headerValue)) {
    if (name !== ownName && GENERATED_COOKIE_NAME.test(name)) issued.set(name, claimedIssuedAt(value))
  }
  return [...issued]
    .sort(([, left], [, right]) => right - left)
    .slice(RETAINED_OTHER_COOKIES)
    .map(([name]) => name)
}

/**
 * Serialize the fixed browser-session attributes; generated names and values are cookie-safe
 * base64url. An empty value with a zero lifetime makes the browser delete the cookie of that name.
 */
function sessionCookie(
  name: string,
  value: string,
  expiresAt: number,
  maxAgeSeconds: number,
  secure: boolean,
  persistent = true,
): string {
  // A session cookie omits Max-Age and Expires; an empty value is always a
  // deletion and keeps the zero lifetime so the browser removes the cookie.
  const lifetime = persistent || value === ''
    ? `; Max-Age=${String(maxAgeSeconds)}; Path=/; Expires=${new Date(expiresAt).toUTCString()}`
    : '; Path=/'
  const attributes = `${name}=${value}${lifetime}; HttpOnly; SameSite=Strict`
  return secure ? `${attributes}; Secure` : attributes
}

function signature(secret: Buffer, body: string): Buffer {
  return createHmac('sha256', secret).update(body).digest()
}

function encodeCookie(payload: CookiePayload, secret: Buffer): string {
  const body = encodeBase64Url(Buffer.from(JSON.stringify(payload), 'utf8'))
  return `v${payload.version}.${body}.${encodeBase64Url(signature(secret, body))}`
}

function decodeCookie(value: string, secret: Buffer): CookiePayload | undefined {
  const parts = value.split('.')
  const [version, body, encodedSignature] = parts
  if (parts.length !== 3 || (version !== 'v1' && version !== 'v2') || body === undefined || encodedSignature === undefined) {
    return undefined
  }
  const actualSignature = decodeBase64Url(encodedSignature)
  if (actualSignature === undefined) return undefined
  const expectedSignature = signature(secret, body)
  if (actualSignature.byteLength !== expectedSignature.byteLength
    || !timingSafeEqual(actualSignature, expectedSignature)) return undefined
  let decoded: unknown
  try {
    const bodyBytes = decodeBase64Url(body)
    if (bodyBytes === undefined) return undefined
    decoded = JSON.parse(bodyBytes.toString('utf8'))
  } catch {
    return undefined
  }
  if (!isRecord(decoded)
    || (decoded.version !== COOKIE_PAYLOAD_VERSION && decoded.version !== 2)
    || version !== `v${decoded.version}`
    || typeof decoded.authority !== 'string'
    || typeof decoded.issuedAt !== 'number' || !Number.isSafeInteger(decoded.issuedAt)
    || typeof decoded.expiresAt !== 'number' || !Number.isSafeInteger(decoded.expiresAt)) return undefined
  const payload = { authority: decoded.authority, issuedAt: decoded.issuedAt, expiresAt: decoded.expiresAt }
  if (decoded.version === COOKIE_PAYLOAD_VERSION) return { version: COOKIE_PAYLOAD_VERSION, ...payload }
  if (typeof decoded.id !== 'string' || decoded.id.length === 0) return undefined
  return { version: 2, ...payload, id: decoded.id as PeerId }
}

async function initializeSecret(credentials: CredentialProvider): Promise<Buffer> {
  const generated: StoredSecretPayload = {
    version: STORED_SECRET_VERSION,
    secret: encodeBase64Url(randomBytes(SECRET_BYTES)),
  }
  const record = await credentials.modifyRecord(AUTH_RECORD_KEY, (current) => {
    if (current !== undefined) {
      storedSecret(current)
      return Promise.resolve(undefined)
    }
    return Promise.resolve({ kind: 'grant', payload: generated })
  })
  const secret = storedSecret(record)
  if (secret === undefined) {
    throw new Error('host-authentication-token: browser-session credential record was not created')
  }
  return secret
}

/**
 * Process launch-token exchange and persistent signed-cookie verification.
 * The Token plugin loads the credential provider's signing secret during activation
 * and retains it for synchronous request authentication.
 */
export class BrowserAuth {
  private launchToken: string | undefined
  private readonly maxAgeMilliseconds: number
  private readonly trustTailnet: boolean
  private readonly ownHostnames: readonly string[] | undefined
  private readonly trustLoopback: boolean
  private readonly ephemeral: boolean

  private constructor(
    processOwner: object,
    private readonly secret: Buffer,
    maxAgeDays: number,
    options: BrowserAuthOptions = {},
  ) {
    this.ephemeral = options.ephemeral === true
    this.launchToken = this.ephemeral
      ? encodeBase64Url(randomBytes(SECRET_BYTES))
      : processLaunchToken(processOwner)
    this.maxAgeMilliseconds = maxAgeDays * DAY_MILLISECONDS
    this.trustTailnet = options.trustTailnet === true
    this.ownHostnames = options.ownHostnames
    this.trustLoopback = options.trustLoopback === true
    if (!Number.isSafeInteger(this.maxAgeMilliseconds)
      || !Number.isSafeInteger(Date.now() + this.maxAgeMilliseconds)) {
      throw new Error('host-authentication-token: cookieMaxAgeDays exceeds the safe timestamp range')
    }
  }

  /**
   * Initialize browser authentication and create its durable signing secret
   * when this Harness home has none.
   * @param processOwner - root application context retaining one token across Token plugin reloads.
   * @param credentials - persistent credential provider for the Web profile.
   * @param maxAgeDays - positive absolute browser-cookie lifetime in days.
   * @param options - trusted-network bypass settings; omitted, cookies are required everywhere.
   * @returns initialized authentication owner with the process owner's launch token.
   */
  static async create(
    processOwner: object,
    credentials: CredentialProvider,
    maxAgeDays: number,
    options: BrowserAuthOptions = {},
  ): Promise<BrowserAuth> {
    const secret = options.ephemeral === true
      ? randomBytes(SECRET_BYTES)
      : await initializeSecret(credentials)
    return new BrowserAuth(processOwner, secret, maxAgeDays, options)
  }

  /** The current launch token, minting a fresh one after an ephemeral token was consumed. */
  private currentLaunchToken(): string {
    if (this.launchToken === undefined) this.launchToken = encodeBase64Url(randomBytes(SECRET_BYTES))
    return this.launchToken
  }

  /** Invalidate the launch token after a successful exchange in ephemeral mode. */
  private consumeLaunchToken(): void {
    if (this.ephemeral) this.launchToken = undefined
  }

  /**
   * The Set-Cookie value that deletes this request authority's login cookie.
   * @param request - request headers carrying Host.
   * @param secure - whether the listener serves TLS.
   * @returns the deletion cookie, or undefined when the request has no authority.
   */
  clearCookieHeader(request: ConnectionTrustRequest, secure = false): string | undefined {
    const authority = requestAudience(request.headers, secure)
    if (authority === undefined) return undefined
    return sessionCookie(cookieName(authority), '', 0, 0, secure, true)
  }

  /**
   * Add this process's launch token to the caller's application URL.
   * @param baseUrl - clean browser URL whose authority and mount are preserved.
   * @returns the same URL carrying the process token as its sole authentication input.
   */
  authenticatedUrl(baseUrl: string): string {
    const url = new URL(baseUrl)
    url.searchParams.set(TOKEN_QUERY, this.currentLaunchToken())
    return url.href
  }

  /**
   * Authenticate an index request. A valid root query token mints the cookie
   * and redirects to the directory-relative clean `./`; a valid cookie lets
   * the caller serve the index; every other request receives the same minimal
   * 401 response. The minting response also expires the other authorities'
   * generated-name cookies its request carries, except the
   * `RETAINED_OTHER_COOKIES` with the latest claimed issue time, so one
   * browser's `Cookie` header stays bounded.
   * @param req - incoming root or configured-index request.
   * @param res - response owned when this method returns false.
   * @param secure - whether the listener receiving this request serves TLS; the
   * minted cookie carries `Secure` when it does. Only that listener's own
   * protocol decides, never a `publicUrl` announcement or a forwarded header:
   * those describe a hop this process does not terminate.
   * @returns true only when the caller may serve index.html.
   */
  authorizeIndex(req: ConnectionIndexRequest, res: ConnectionIndexResponse, secure = false): boolean {
    /* v8 ignore next -- node:http always supplies url on server requests. */
    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    const tokens = url.searchParams.getAll(TOKEN_QUERY)
    const expectedToken = this.launchToken
    if (this.isTrustedAuthority(req)) {
      // A launch-token URL on a trusted authority still exchanges and redirects
      // clean; any other request is served without writing a response.
      const exchanges = req.method === 'GET' && url.pathname === '/' && tokens.length === 1
        && requestAudience(req.headers, secure) !== undefined
        && expectedToken !== undefined && tokenMatches(tokens.join(''), expectedToken)
      if (!exchanges) return true
    }
    if (tokens.length > 0) {
      const authority = requestAudience(req.headers, secure)
      if (req.method === 'GET' && url.pathname === '/' && tokens.length === 1
        && authority !== undefined && expectedToken !== undefined
        && tokenMatches(tokens.join(''), expectedToken)) {
        this.consumeLaunchToken()
        const issuedAt = Date.now()
        const expiresAt = issuedAt + this.maxAgeMilliseconds
        const value = encodeCookie({
          version: COOKIE_PAYLOAD_VERSION,
          authority,
          issuedAt,
          expiresAt,
        }, this.secret)
        const name = cookieName(authority)
        const minted = sessionCookie(
          name, value, expiresAt, Math.floor(this.maxAgeMilliseconds / 1000), secure, !this.ephemeral,
        )
        const superseded = supersededCookieNames(header(req.headers, 'cookie'), name)
          .map(other => sessionCookie(other, '', 0, 0, secure))
        const headers: Record<string, string | string[]> = {
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          // A lone cookie stays one string for callers that read a single Set-Cookie value.
          'set-cookie': superseded.length === 0 ? minted : [minted, ...superseded],
        }
        this.writeCleanRedirect(res, headers)
        return false
      }
      if (req.method === 'GET' && url.pathname === '/' && this.isAuthenticated(req, secure)) {
        this.writeCleanRedirect(res, {
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
        })
        return false
      }
      this.writeUnauthorized(req, res)
      return false
    }
    if (this.isAuthenticated(req, secure)) return true
    this.writeUnauthorized(req, res)
    return false
  }

  /**
   * Exchange the launch token for an independent API operator; omitted interactions default to none.
   * @param req - trusted GET request on /connect with at most one interactions declaration.
   * @param res - response owned to completion, redirecting to the API mux on success.
   * @param secure - whether the receiving listener serves TLS.
   * @param publish - synchronously create the operator before exposing its signed credential.
   */
  authorizeConnect(
    req: ConnectionIndexRequest,
    res: ConnectionIndexResponse,
    secure: boolean,
    publish: (interactions: ConnectionInteractions) => PeerId,
  ): void {
    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    const declarations = url.searchParams.getAll('interactions')
    const interactions = declarations[0] ?? 'none'
    if (declarations.length > 1 || (interactions !== 'answer' && interactions !== 'none')) {
      res.writeHead(400, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' })
      res.end('interactions must be declared once as answer or none\n')
      return
    }
    const tokens = url.searchParams.getAll(TOKEN_QUERY)
    const authority = requestAudience(req.headers, secure)
    const expectedToken = this.launchToken
    if (req.method !== 'GET' || url.pathname !== CONNECT_PATH || tokens.length !== 1
      || authority === undefined || expectedToken === undefined
      || !tokenMatches(tokens.join(''), expectedToken)) {
      this.writeUnauthorized(req, res)
      return
    }
    this.consumeLaunchToken()
    const issuedAt = Date.now()
    const expiresAt = issuedAt + this.maxAgeMilliseconds
    const id = publish(interactions)
    const value = encodeCookie({ version: 2, authority, id, issuedAt, expiresAt }, this.secret)
    res.writeHead(302, {
      'cache-control': 'no-store',
      'location': './api/remote.mux',
      'referrer-policy': 'no-referrer',
      'set-cookie': sessionCookie(
        cookieName(authority), value, expiresAt, Math.floor(this.maxAgeMilliseconds / 1000), secure, !this.ephemeral,
      ),
    })
    res.end()
  }

  /**
   * Verify the authority-bound browser cookie on a Host request.
   * @param request - request headers carrying Host and Cookie.
   * @param secure - whether the receiving listener uses TLS, including its default port.
   * @returns true only for an unexpired cookie signed by this activation's loaded secret.
   */
  isAuthenticated(request: ConnectionTrustRequest, secure = false): boolean {
    if (this.isTrustedAuthority(request)) return true
    return this.authenticate(request, secure)?.version === COOKIE_PAYLOAD_VERSION
  }

  /**
   * Verify an API credential without creating or reviving its operator.
   * A trusted-network authority yields the stable synthetic operator id.
   * @param request - request headers carrying Host and Cookie.
   * @param secure - whether the receiving listener uses TLS.
   * @returns the signed operator id, the synthetic tailnet id, or undefined for invalid, expired, or browser cookies.
   */
  authenticateApi(request: ConnectionTrustRequest, secure = false): PeerId | undefined {
    if (this.isTrustedAuthority(request)) return TAILNET_OPERATOR_ID
    const payload = this.authenticate(request, secure)
    return payload?.version === 2 ? payload.id : undefined
  }

  /**
   * Whether the request is in a trusted network class.
   *
   * A loopback `Host` is trusted only when `trustLoopback` is enabled **and**
   * the TCP peer is really loopback: the header is client-controlled, so on its
   * own it would let any remote client claim the operator's machine (a forged
   * `Host: localhost`). A tailscale-serve proxy arrives from 127.0.0.1 but with
   * the `*.ts.net` Host, so it is classified through the tailnet rule instead.
   * Operators on a shared multi-user machine can set `trustLoopback: false` to
   * remove even the same-machine bypass.
   */
  private isTrustedAuthority(request: ConnectionTrustRequest): boolean {
    if (!this.trustTailnet) return false
    const hostname = requestHostname(request.headers)
    if (hostname === undefined) return false
    if (isLoopbackHostname(hostname)) {
      return this.trustLoopback && isLoopbackPeer(request.socket?.remoteAddress)
    }
    return isTrustedNetworkAuthority(hostname, {
      ownHostnames: this.ownHostnames,
      includeLoopback: false,
    })
  }

  private authenticate(request: ConnectionTrustRequest, secure: boolean): CookiePayload | undefined {
    const authority = requestAudience(request.headers, secure)
    const rawCookie = header(request.headers, 'cookie')
    if (authority === undefined || rawCookie === undefined) return undefined
    const value = cookieValue(rawCookie, cookieName(authority))
    if (value === undefined) return undefined
    const payload = decodeCookie(value, this.secret)
    if (payload === undefined || payload.authority !== authority) return undefined
    const now = Date.now()
    if (payload.issuedAt > now || payload.expiresAt <= now || payload.expiresAt <= payload.issuedAt
      || payload.expiresAt - payload.issuedAt > this.maxAgeMilliseconds) return undefined
    return payload
  }

  /**
   * Send the browser to the clean directory URL. Normal mode uses a 303; the
   * ephemeral stick mode uses a tiny HTML page with `location.replace`, which
   * also removes the tokenized URL from the tab's history.
   */
  private writeCleanRedirect(
    res: ConnectionIndexResponse,
    headers: Readonly<Record<string, string | string[]>>,
  ): void {
    if (this.ephemeral) {
      res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><meta charset="utf-8"><script>location.replace("./")</script>')
      return
    }
    res.writeHead(303, { ...headers, location: './' })
    res.end()
  }

  private writeUnauthorized(req: ConnectionIndexRequest, res: ConnectionIndexResponse): void {
    res.writeHead(401, {
      'cache-control': 'no-store',
      'content-type': 'text/plain; charset=utf-8',
    })
    res.end(req.method === 'HEAD'
      ? undefined
      : 'dsh web authentication required; reopen the URL printed by dsh web.\n')
  }
}
