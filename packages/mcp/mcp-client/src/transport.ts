/**
 * Transport factory: creates the appropriate MCP transport based on the
 * plugin's resolved config. Stdio spawns a child process (with credential
 * scrubbing); Streamable HTTP connects to a URL.
 *
 * @module
 */

import { execFile } from 'node:child_process'
import type { AuthProvider, FetchLike, Transport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { currentMcpRedactor, currentMcpSessionId, type McpHeaderProvider } from './header-context.ts'
import { acceptsSecretHeader, DEFAULT_SECRET_HEADER_MIN_LENGTH, DEFAULT_SECRET_HEADER_NAMES, SecretRedactor } from './redact.ts'
import type { Config, StreamableHttpConfig } from './index.ts'

/** Validated credential redaction and admission settings. */
export interface HeaderPolicy {
  names: ReadonlySet<string>
  /** Minimum accepted length of a credential header and its authorization payload. */
  minimum: number
}

/**
 * Resolve the credential header names and minimum, even for direct plugin mounting.
 * @param config - Config selecting the HTTP transport.
 * @returns Case-insensitive credential redaction policy.
 */
export function resolveHeaderPolicy(config: StreamableHttpConfig): HeaderPolicy {
  const names = config.secretHeaderNames ?? DEFAULT_SECRET_HEADER_NAMES
  const minimum = config.secretHeaderMinLength ?? DEFAULT_SECRET_HEADER_MIN_LENGTH
  if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !/^[!#$%&'*+.^`|~\w-]+$/.test(name))) {
    throw new Error('MCP secretHeaderNames must be an array of HTTP header names')
  }
  if (!Number.isSafeInteger(minimum) || minimum < 1) throw new Error('MCP secretHeaderMinLength must be a positive integer')
  return { names: new Set(names.map(name => name.toLowerCase())), minimum }
}

/**
 * Validate and track only configured credential headers, never routing metadata.
 * @param config - Config carrying static HTTP headers.
 * @param policy - Validated header policy.
 * @returns Base redactor with all configured HTTP secrets.
 */
export function staticHttpRedactor(config: StreamableHttpConfig, policy: HeaderPolicy): SecretRedactor {
  const redactor = new SecretRedactor()
  try {
    trackHeaders(new Headers(config.headers), policy, redactor, false)
  } catch {
    throw new Error('MCP request headers unavailable')
  }
  return redactor
}

function trackHeaders(headers: Headers, policy: HeaderPolicy, redactor: SecretRedactor, dynamic: boolean): void {
  for (const [name, value] of headers) {
    if (!policy.names.has(name)) continue
    if (!acceptsSecretHeader(value, policy.minimum)) throw new Error('MCP request headers unavailable')
    redactor.addHeader(value, dynamic)
  }
}

/**
 * Resolve and validate dynamic HTTP headers without forwarding provider errors.
 * @param config - HTTP configuration naming the destination.
 * @param provider - Active host service.
 * @param sessionId - Exact executing or discovery session.
 * @param policy - Validated header policy.
 * @param fallbackRedactor - Redactor for discovery outside a tool or resource call.
 * @returns Normalized dynamic headers, or none when none were supplied.
 */
export async function resolveDynamicHeaders(
  config: StreamableHttpConfig,
  provider: McpHeaderProvider | undefined,
  sessionId: string | undefined,
  policy: HeaderPolicy,
  fallbackRedactor: SecretRedactor,
): Promise<Headers | undefined> {
  try {
    const raw = await provider?.headersFor(sessionId, config.serverName)
    if (raw !== undefined) {
      const headers = new Headers(raw)
      if (config.lazyConnect === true && headers.has('mcp-session-id')) throw new Error('MCP session header is transport-owned')
      const redactor = currentMcpRedactor() ?? fallbackRedactor
      trackHeaders(headers, policy, redactor, true)
      if ([...headers.values()].some(value => value.length > 0)) {
        redactor.hasDynamicHeaders = true
        return headers
      }
    }
  } catch {
    throw new Error('MCP request headers unavailable')
  }
  return undefined
}

/** Per-call header seam and credential tracking for Streamable HTTP transports. */
export interface TransportHardening {
  /** Lookup for the optional host-side `mcpHeaderProvider` service. */
  getHeaderProvider?: () => McpHeaderProvider | undefined
  /** Owning agent scope fallback for optional dynamic HTTP headers. */
  scopeSessionId?: string
  /** Redactor updated with dynamically supplied header values. */
  redactor?: SecretRedactor
  /** Validated credential redaction and admission settings. */
  headerPolicy?: HeaderPolicy
  /** Headers authorized for one lazy connection's generation. */
  boundHeaders?: Headers
}

/** OAuth callbacks plus optional hardening for one Streamable HTTP transport. */
export interface CreateTransportOptions extends TransportHardening {
  /** Optional OAuth request wrapper that binds each request to the active grant. */
  oauthFetch?: FetchLike
  /** Optional passive OAuth token and refresh callbacks. */
  authProvider?: AuthProvider
}

/**
 * The subprocess seam's scrubbed parent env (credential-shaped and stale
 * `DSH_*` names dropped), plus the spec's explicit env. The MCP SDK owns the
 * actual spawn, so this transport shares the scrub definition rather than the
 * spawn path.
 */
function buildChildEnv(extra: Record<string, string>): Record<string, string> {
  return { ...scrubbedParentEnv(), ...extra }
}

/** External runner used by the Windows process-tree terminator (injectable for tests). */
export type TreeKillExec = (file: string, args: readonly string[]) => Promise<unknown>

/** Options for {@link terminateWindowsTree}. */
export interface TerminateWindowsTreeOptions {
  platform?: NodeJS.Platform
  exec?: TreeKillExec
}

function defaultTreeKillExec(file: string, args: readonly string[]): Promise<unknown> {
  return new Promise((resolve) => {
    execFile(file, [...args], { timeout: 5000, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ error, stdout, stderr })
    })
  })
}

/**
 * Terminate a Windows process tree rooted at `pid` with `taskkill /PID <pid>
 * /T /F`. The SDK's `StdioClientTransport.close()` only signals the direct
 * child, which leaves grandchildren (npx/node servers) running; this is
 * invoked alongside close and never throws (a vanished process or missing
 * taskkill fails open).
 * @returns whether taskkill was invoked successfully.
 */
export async function terminateWindowsTree(
  pid: number,
  options: TerminateWindowsTreeOptions = {},
): Promise<boolean> {
  if ((options.platform ?? process.platform) !== 'win32') return false
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    await (options.exec ?? defaultTreeKillExec)('taskkill', ['/PID', String(pid), '/T', '/F'])
    return true
  } catch {
    return false
  }
}

/**
 * Run a transport close alongside the Windows tree kill. Both settle before
 * returning; a tree-kill failure is swallowed so transport teardown still
 * completes.
 */
export async function closeWithWindowsTreeKill(
  close: () => Promise<void>,
  pid: number | null,
  options: TerminateWindowsTreeOptions & { killTree?: (pid: number) => Promise<boolean> } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform
  const kill = platform === 'win32' && pid !== null
    ? (options.killTree ?? ((target: number) => terminateWindowsTree(target, options)))(pid)
      .then(ok => ok, () => false)
    : Promise.resolve(false)
  await Promise.all([close(), kill])
}

/**
 * Stdio transport that adds Windows grandchild cleanup to close. Spawning
 * itself is unchanged (the SDK uses cross-spawn, which handles `.cmd` shims).
 */
export class TreeKillStdioClientTransport extends StdioClientTransport {
  override async close(): Promise<void> {
    await closeWithWindowsTreeKill(() => super.close(), this.pid)
  }
}

/**
 * Create an MCP transport from the resolved plugin config.
 *
 * Every Streamable HTTP request, including the SSE GET and DELETE, is sent to
 * the configured endpoint with `redirect: 'error'`; a redirect can therefore
 * never move a request (or its credentials) to another origin.
 *
 * @param config - Resolved plugin config discriminated on `transport`.
 * @param options - optional OAuth wrapper/callbacks and per-call header hardening.
 * @returns an unstarted MCP transport (stdio or Streamable HTTP).
 */
export function createTransport(config: Config, options: CreateTransportOptions = {}): Transport {
  switch (config.transport) {
    case 'stdio':
      return new TreeKillStdioClientTransport({
        command: config.command,
        args: config.args,
        env: buildChildEnv(config.env),
        cwd: config.cwd,
      })
    case 'streamable-http': {
      const destination = new URL(config.url).href
      const { oauthFetch, authProvider, getHeaderProvider, boundHeaders } = options
      const required = config.requireDynamicHeaders === true || config.lazyConnect === true
      const policy = options.headerPolicy ?? resolveHeaderPolicy(config)
      const fallbackRedactor = options.redactor ?? new SecretRedactor()
      const requestInit = { headers: config.headers, redirect: 'error' } as const
      const httpFetch: FetchLike = async (input, init) => {
        const requestUrl = typeof input === 'string' ? input : input.href
        if (new URL(requestUrl).href !== destination) {
          throw new Error('MCP request destination does not match the configured endpoint')
        }
        const session = currentMcpSessionId() ?? (required ? undefined : options.scopeSessionId)
        // The host header provider decides whether a session-less request is
        // authorized: a server whose roster is browsable with the plugin
        // bearer (no per-job headers yet) returns headers for `undefined`,
        // while a provider that requires a session returns `undefined` and
        // `required` still fails closed. Never skip the provider just because
        // the session is absent — that made a preset-level MCP mount unable to
        // ever list its tools before a job existed.
        const dynamicHeaders = boundHeaders ?? (getHeaderProvider === undefined ? undefined
          : await resolveDynamicHeaders(config, getHeaderProvider(), session, policy, fallbackRedactor))
        init?.signal?.throwIfAborted()
        let headers = init?.headers
        if (dynamicHeaders !== undefined) {
          const merged = new Headers(headers)
          // Lazy registrations do not consume unsolicited legacy streams, but can resume request streams.
          if (boundHeaders !== undefined && init?.method === 'GET' && !merged.has('last-event-id')) {
            return new Response(null, { status: 405 })
          }
          for (const [key, value] of dynamicHeaders) merged.set(key, value)
          headers = merged
        } else if (required) {
          throw new Error('MCP request headers unavailable')
        }
        const request: RequestInit = { ...init, redirect: requestInit.redirect, ...(headers === undefined ? {} : { headers }) }
        return oauthFetch === undefined ? fetch(destination, request) : oauthFetch(destination, request)
      }
      return new StreamableHTTPClientTransport(new URL(destination), {
        requestInit,
        fetch: httpFetch,
        ...authProvider === undefined ? {} : { authProvider, onInsufficientScope: 'throw' as const },
      })
    }
  }
}
