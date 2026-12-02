/**
 * Attach discovery and the authenticated Node carrier for the TUI.
 *
 * Credentials are never accepted from argv. The supported paths are:
 *   1. the serving instance's own `$DSH_HOME/state/web-url.json` record,
 *   2. a tokenless explicit `--host`/`--url` against an authority the Host
 *      already trusts (loopback/tailnet configuration),
 *   3. `--token-prompt`, which reads one token from the interactive terminal
 *      with echo disabled (the only explicit-origin credential path).
 *
 * The token is exchanged once through the Host's existing root token route
 * (`GET /?token=…`, 303 only) for the browser-session Cookie, which the Host
 * admits as its shared owner Peer with `interactions: answer`. That Peer is the
 * same one a browser tab gets, so approval and question waterfalls reach this
 * client. The Cookie lives in process memory only: it is never written to disk,
 * argv, a log line, or a TUI config file. Closing the process drops it.
 *
 * Every HTTP and WebSocket target is pinned to the exact attach origin (scheme,
 * hostname, effective port) and path prefix. Redirects are refused rather than
 * followed with the Cookie attached.
 * @module @deepseek-ai/dsh-client-tui/attach
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { asRecord, asString } from './events.ts'
import WS from 'ws'

/** Parsed `dsh tui` options; credentials are deliberately absent. */
export interface TuiOptions {
  url?: string | undefined
  host?: string | undefined
  tokenPrompt: boolean
  history: number
  session?: string | undefined
  color?: boolean | undefined
  help: boolean
}

/** Host-written attach record; other fields are Host metadata. */
export interface AttachRecord {
  url: string
  pid?: number
  path: string
  [key: string]: unknown
}

/** Canonical attach target and the credential it may exchange. */
export interface ResolvedAttach {
  baseUrl: string
  origin: string
  token?: string | undefined
  hostLabel: string
  source: 'url' | 'host' | 'state'
  needsTokenPrompt: boolean
  recordPath?: string | undefined
  session?: string | undefined
  history?: number | undefined
  color?: boolean | undefined
}

interface ParsedTarget { parsed: URL; origin: string; baseUrl: string }

/** Bounded token-exchange deadline; a hung Host must not wedge startup. */
export const DEFAULT_EXCHANGE_TIMEOUT_MS = 5_000

/** HTTP schemes this client can attach to. */
const HTTP_SCHEMES = new Set(['http:', 'https:'])

/** Credential-looking query keys never accepted from argv. */
const CREDENTIAL_QUERY_KEYS = new Set(['token', 'access_token', 'id_token', 'auth'])

/** Options accepted by `dsh tui`; unknown flags are left to the app. */
export function parseArgs(argv: readonly string[]): TuiOptions {
  const options: TuiOptions = {
    url: undefined,
    host: undefined,
    tokenPrompt: false,
    history: 60,
    session: undefined,
    color: undefined,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined) break
    const value = (name: string): string => {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('-')) throw new Error(`${name} needs a value`)
      index += 1
      return next
    }
    if (token === '--url') options.url = value('--url')
    else if (token.startsWith('--url=')) options.url = token.slice(6)
    else if (token === '--host' || token === '--endpoint') options.host = value(token)
    else if (token.startsWith('--host=')) options.host = token.slice(7)
    else if (token.startsWith('--endpoint=')) options.host = token.slice(11)
    else if (token === '--token' || token.startsWith('--token=')) {
      throw new Error('--token is not supported: credentials on argv leak through shell history and process listings; use the local attach record or --token-prompt')
    } else if (token === '--token-prompt') options.tokenPrompt = true
    else if (token === '--history') options.history = Math.max(4, Number(value('--history')) || 60)
    else if (token.startsWith('--history=')) options.history = Math.max(4, Number(token.slice(10)) || 60)
    else if (token === '--session') options.session = value('--session')
    else if (token.startsWith('--session=')) options.session = token.slice(10)
    else if (token === '--no-color') options.color = false
    else if (token === '--color') options.color = true
    else if (token === '--help' || token === '-h') options.help = true
  }
  return options
}

/** Read the serving instance's attach record, or undefined when absent/unreadable. */
export function readAttachRecord(home: string = resolveDshHome()): AttachRecord | undefined {
  const path = join(home, 'state', 'web-url.json')
  try {
    const parsed = asRecord(JSON.parse(readFileSync(path, 'utf8')))
    const url = asString(parsed?.url)
    if (url === undefined || url === '') return undefined
    return { ...parsed, url, path }
  } catch {
    return undefined
  }
}

/** Process liveness probe for a recorded pid; unknown/denied counts as alive. */
function pidAlive(pid: number | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== 'ESRCH'
  }
}

/**
 * Parse one HTTP(S) attach target and return its canonical origin/base.
 * @param {string} value
 * @param {{ allowCredentialQuery?: boolean, authorityOnly?: boolean }} [rules]
 */
function parseHttpTarget(value: string, rules: { allowCredentialQuery?: boolean; authorityOnly?: boolean } = {}): ParsedTarget {
  const raw = /^[a-z][a-z0-9+.-]*:\/\//iu.test(value) ? value : `http://${value}`
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('attach target is not a valid URL')
  }
  if (!HTTP_SCHEMES.has(parsed.protocol)) {
    throw new Error(`unsupported Host scheme ${JSON.stringify(parsed.protocol)}; use http or https`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('attach target must not embed credentials')
  }
  if (rules.allowCredentialQuery !== true) {
    for (const key of CREDENTIAL_QUERY_KEYS) {
      if (parsed.searchParams.has(key)) {
        throw new Error(`attach target must not carry a ${JSON.stringify(key)} query; credentials are not accepted on argv`)
      }
    }
  }
  if (rules.authorityOnly === true && parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error('--host accepts an authority only; use --url for a mounted path')
  }
  parsed.hash = ''
  if (!parsed.pathname.endsWith('/')) parsed.pathname = `${parsed.pathname}/`
  const origin = parsed.origin
  const baseUrl = `${origin}${parsed.pathname}`
  return { parsed, origin, baseUrl }
}

/** Read just the token from a record URL, if present. */
function recordToken(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    if (!HTTP_SCHEMES.has(parsed.protocol)) return undefined
    return parsed.searchParams.get('token') ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve the Host this invocation attaches to.
 * @param {ReturnType<typeof parseArgs>} options
 * @param {{ home?: string, env?: NodeJS.ProcessEnv }} [context]
 */
export function resolveAttach(options: TuiOptions, context: { home?: string; env?: NodeJS.ProcessEnv } = {}): ResolvedAttach {
  const home = context.home ?? resolveDshHome()
  const record = readAttachRecord(home)

  if (options.url !== undefined) {
    const target = parseHttpTarget(options.url)
    return {
      baseUrl: target.baseUrl,
      origin: target.origin,
      token: undefined,
      hostLabel: target.parsed.host,
      source: 'url',
      needsTokenPrompt:  options.tokenPrompt,
    }
  }

  if (options.host !== undefined) {
    const target = parseHttpTarget(options.host, { authorityOnly: true })
    return {
      baseUrl: target.baseUrl,
      origin: target.origin,
      token: undefined,
      hostLabel: target.parsed.host,
      source: 'host',
      needsTokenPrompt:  options.tokenPrompt,
    }
  }

  if (record === undefined) {
    throw new Error(
      'no running Enpoi Web Host found for this DSH_HOME '
      + `${JSON.stringify(home)}; start it with 'dsh web' or pass --url/--host`,
    )
  }
  if (!pidAlive(record.pid)) {
    throw new Error(
      `the recorded Web Host at ${new URL(record.url).host} (pid ${String(record.pid)}) is not running; `
      + "start it with 'dsh web' or pass --url/--host",
    )
  }
  const target = parseHttpTarget(record.url, { allowCredentialQuery: true })
  const token = recordToken(record.url)
  if (options.tokenPrompt) {
    throw new Error('--token-prompt is only for an explicit --url/--host; the local attach record supplies its own token')
  }
  return {
    baseUrl: target.baseUrl,
    origin: target.origin,
    token,
    hostLabel: target.parsed.host,
    source: 'state',
    needsTokenPrompt: false,
    recordPath: record.path,
  }
}

/** Split `Set-Cookie` values into the `name=value` pairs a request may resend. */
function cookiePairs(setCookies: readonly string[]): string[] {
  const pairs: string[] = []
  for (const value of setCookies) {
    const pair = value.split(';', 1)[0]?.trim()
    if (pair !== undefined && pair !== '' && pair.includes('=')) pairs.push(pair)
  }
  return pairs
}

/** Remove URLs, query strings, and control characters from a failure message. */
function sanitizeFailure(message: unknown): string {
  return String(message)
    .replace(/[?&](?:token|access_token|id_token|auth)=[^\s&"'<>]+/giu, '?<redacted>=<redacted>')
    .replace(/https?:\/\/[^\s"'<>]+/giu, (match) => {
      try { return `${new URL(match).origin}/` } catch { return '<url>' }
    })
    .replace(/[\x00-\x1f\x7f-\x9f]/gu, ' ')
    .slice(0, 500)
}

/**
 * Exchange the launch token for the Host's browser-session Cookie.
 * A Host configured to trust this authority (loopback/tailnet) needs none.
 * @param {{ baseUrl: string, token?: string }} attach
 * @param {{ timeoutMs?: number, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<string | undefined>} request `Cookie` header value
 */
export async function exchangeCookie(
  attach: { baseUrl: string; token?: string | undefined },
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
) {
  if (attach.token === undefined || attach.token === '') return undefined
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXCHANGE_TIMEOUT_MS
  const doFetch = options.fetchImpl ?? globalThis.fetch
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort(new Error('exchange deadline')) }, timeoutMs)
  try {
    const url = new URL(attach.baseUrl)
    url.searchParams.set('token', attach.token)
    const response = await doFetch(url, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      headers: { accept: 'text/html' },
      signal: controller.signal,
    })
    if (response.status !== 303) {
      await response.text().catch(() => '')
      throw new Error(`token exchange refused (HTTP ${String(response.status)})`)
    }
    const setCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : []
    const pairs = cookiePairs(setCookies)
    if (pairs.length === 0) {
      await response.text().catch(() => '')
      throw new Error('token exchange refused (no session cookie)')
    }
    return pairs.join('; ')
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`token exchange timed out after ${String(timeoutMs)}ms`)
    }
    throw new Error(sanitizeFailure(error instanceof Error ? error.message : String(error)))
  } finally {
    clearTimeout(timer)
  }
}

/** Map an HTTP base to the WebSocket origin the mux must use. */
function expectedWebSocketOrigin(base: URL): { scheme: string; hostname: string; port: string } {
  const scheme = base.protocol === 'https:' ? 'wss:' : 'ws:'
  const port = base.port !== '' ? base.port : (base.protocol === 'https:' ? '443' : '80')
  return { scheme, hostname: base.hostname, port }
}

/** Exact HTTP same-origin and path-prefix check. */
function assertHttpTarget(base: URL, target: URL): void {
  if (!HTTP_SCHEMES.has(target.protocol) || target.origin !== base.origin) {
    throw new Error('refusing an off-origin HTTP target')
  }
  if (!target.pathname.startsWith(base.pathname)) {
    throw new Error('refusing an HTTP target outside the attached Host path')
  }
}

/** Exact WebSocket origin and path-prefix check. */
function assertWebSocketTarget(base: URL, target: URL): void {
  const expected = expectedWebSocketOrigin(base)
  const port = target.port !== '' ? target.port : (target.protocol === 'wss:' ? '443' : '80')
  if (target.protocol !== expected.scheme || target.hostname !== expected.hostname || port !== expected.port) {
    throw new Error('refusing an off-origin WebSocket target')
  }
  if (!target.pathname.startsWith(base.pathname)) {
    throw new Error('refusing a WebSocket target outside the attached Host path')
  }
}

/**
 * Build the Client Connection carrier for this Host. Both unary HTTP and the
 * mux WebSocket are pinned to the exact attach origin; an absolute target that
 * leaves it is refused before any Cookie is attached.
 * @param {{ baseUrl: string }} attach
 * @param {string | undefined} cookie
 * @param {{ WebSocketImpl?: typeof WS, fetchImpl?: typeof fetch }} [options]
 */
export function createTransport(
  attach: { baseUrl: string },
  cookie: string | undefined,
  options: { WebSocketImpl?: typeof WS; fetchImpl?: typeof fetch } = {},
) {
  const base = new URL(attach.baseUrl)
  if (!base.pathname.endsWith('/')) base.pathname = `${base.pathname}/`
  const WebSocketImpl = options.WebSocketImpl ?? WS
  const doFetch = options.fetchImpl ?? fetch
  const withCookie = (headers?: HeadersInit): Headers => {
    const merged = new Headers(headers ?? undefined)
    if (cookie !== undefined) merged.set('cookie', cookie)
    return merged
  }
  return {
    streamBaseUrl: attach.baseUrl,
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const target = input instanceof URL
        ? new URL(input.href)
        : new URL(typeof input === 'string' ? input : input.url, base)
      assertHttpTarget(base, target)
      // Never follow a redirect with the bearer Cookie attached; a Host
      // redirect is a configuration error, not a cross-origin fetch.
      return await doFetch(target, { ...init, redirect: 'error', headers: withCookie(init?.headers) })
    },
    createWebSocket(url: string) {
      const target = new URL(url)
      assertWebSocketTarget(base, target)
      return cookie === undefined
        ? new WebSocketImpl(target.href)
        : new WebSocketImpl(target.href, { headers: { cookie } })
    },
  }
}

/**
 * Read one token from the interactive terminal without echoing it.
 * @returns {Promise<string>}
 */
export async function promptToken(): Promise<string> {
  if (!process.stdin.isTTY || ! process.stdout.isTTY) {
    throw new Error('--token-prompt requires an interactive terminal')
  }
  const stdin = process.stdin
  const stdout = process.stdout
  stdin.setRawMode(true)
  stdin.setEncoding('utf8')
  stdout.write('Host token: ')
  return await new Promise((resolve, reject) => {
    const chars: string[] = []
    const cleanup = () => {
      stdin.off('data', onData)
      try { stdin.setRawMode(false) } catch { /* already restored */ }
      stdin.pause()
    }
    const onData = (chunk: string | Buffer): void => {
      for (const char of String(chunk)) {
        if (char === '\r' || char === '\n') {
          cleanup()
          stdout.write('\n')
          resolve(chars.join(''))
          return
        }
        if (char === '\x03') {
          cleanup()
          stdout.write('\n')
          reject(new Error('token prompt cancelled'))
          return
        }
        if (char === '\x7f' || char === '\b') {
          chars.pop()
          continue
        }
        if (char >= ' ' && char !== '\x7f') chars.push(char)
      }
    }
    stdin.on('data', onData)
    stdin.resume()
  })
}

/** Redact a URL's token/query for any diagnostic string. */
export function redactUrl(value: string): string {
  try {
    const parsed = new URL(value)
    return `${parsed.origin}/`
  } catch {
    return '<invalid url>'
  }
}
