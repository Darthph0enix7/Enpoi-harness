/**
 * Caller-side tools for native remote execution (`peer.exec.*`).
 *
 * Registered into the calling agent's tool set by `enpoi-peer-bridge`: they
 * let a local agent use a paired device's terminal, filesystem, and OS facts
 * as if local, with the same alias/pairing document and seal/failover carrier
 * the session tools use. The host enforces the per-pair policy, workspace
 * roots, deny list, approvals, and audit; these tools only shape the request
 * and render a compact, model-friendly result.
 *
 * @module dsh-enpoi-peer-bridge/remote-exec-tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { DialablePairing } from './pairings.js'
import { PeerBridgeError, PeerClient } from './peer-client.js'
import {
  buildPeerClient,
  isStickPairing,
  isTransportFailure,
  registerStickTargetResolver,
  resolveCallerTarget,
  resultUnknownError,
} from './call-target.js'

/** Live-editable config the bridge already resolves before calling this module. */
export interface RemoteExecToolConfig {
  readonly pairingsPath: string
  readonly device?: string
  readonly maxReconnects?: number
}

/** Test seams shared with the session tools. */
export interface RemoteExecToolDeps {
  readonly fetch?: typeof fetch
  readonly webSocket?: (url: string) => unknown
}

/** Failure value the tools return instead of throwing into the model turn. */
interface ToolFailure {
  readonly ok: false
  readonly error: { readonly code: string; readonly message: string; readonly endpoint?: string }
}

/** Shape returned by every tool: a success payload or a structured failure. */
type ToolResult<T> = (T & { ok: true }) | ToolFailure

const ERROR_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    code: { type: 'string' },
    message: { type: 'string' },
    endpoint: { type: 'string' },
  },
  required: ['code', 'message'],
} as const

/** Build a client for one alias using the caller pairing document or a stick target. */
function makeClient(config: RemoteExecToolConfig, alias: string, deps: RemoteExecToolDeps): { client: PeerClient; pairing: DialablePairing } {
  const { pairing } = resolveCallerTarget(config.pairingsPath, alias)
  const client = buildPeerClient(pairing, {
    device: config.device ?? pairing.peer,
    ...(config.maxReconnects === undefined ? {} : { maxReconnects: config.maxReconnects }),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    ...(deps.webSocket === undefined ? {} : { webSocket: deps.webSocket as never }),
  })
  return { client, pairing }
}

function narrow(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null && !Array.isArray(args) ? args as Record<string, unknown> : {}
}

function requireAlias(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error('device must be a non-empty pairing alias')
  return value
}

function badRequest(message: string): ToolFailure {
  return { ok: false, error: { code: 'gateway/bad-request', message } }
}

function failureFrom(error: unknown, endpoint: string): ToolFailure {
  if (error instanceof PeerBridgeError) {
    return { ok: false, error: { code: error.code, message: error.message, endpoint: error.endpoint } }
  }
  return { ok: false, error: { code: 'peer/target-unreachable', message: error instanceof Error ? error.message : String(error), endpoint } }
}

function textField(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function boolField(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

/**
 * Register the native remote-execution tools.
 * @param ctx - context providing `tools`.
 * @param config - resolved bridge config.
 * @param deps - carrier seams for tests.
 */
export function registerRemoteExecTools(ctx: Context, config: RemoteExecToolConfig, deps: RemoteExecToolDeps = {}): void {
  registerStickTargetResolver(config.pairingsPath, ctx)
  ctx.tools.register({
    name: 'peer_exec',
    description: [
      'Run a shell command on a paired device and return its exit code, stdout, and stderr.',
      'Native execution (Mode A): the command runs in the peer\'s own shell and filesystem,',
      'subject to that pair\'s policy (off / ask / allow), workspace roots, deny list, and audit log.',
      'Use it to build, test, inspect, or diagnose on another machine. The device argument is the',
      'pairing alias (the same string on both devices), NOT the host name. Large output is truncated',
      'with a marker; set timeoutMs for long builds. Requires the host to expose `peer.exec`.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias of the target device.' },
        command: { type: 'string', description: 'Shell command to run.' },
        cwd: { type: 'string', description: 'Working directory inside a workspace root; defaults to the first root.' },
        timeoutMs: { type: 'number', description: 'Wall-clock timeout in milliseconds (host clamps).' },
        stdin: { type: 'string', description: 'Optional text written to the command stdin.' },
      },
      required: ['device', 'command'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          device: { type: 'string' },
          exitCode: { oneOf: [{ type: 'number' }, { type: 'null' }] },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
          truncated: { type: 'boolean' },
          durationMs: { type: 'number' },
          timedOut: { type: 'boolean' },
          cancelled: { type: 'boolean' },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as { ok: boolean; stdout?: string; stderr?: string; exitCode?: number | null; durationMs?: number; truncated?: boolean; error?: ToolFailure['error'] }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        const parts = [`exit ${result.exitCode === null ? 'signal' : String(result.exitCode)} in ${String(result.durationMs ?? 0)}ms${result.truncated === true ? ' (truncated)' : ''}`]
        if (result.stdout !== undefined && result.stdout !== '') parts.push(`--- stdout ---\n${result.stdout}`)
        if (result.stderr !== undefined && result.stderr !== '') parts.push(`--- stderr ---\n${result.stderr}`)
        return [{ type: 'text', text: parts.join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      let pairing: DialablePairing | undefined
      try {
        const alias = requireAlias(request.device)
        const built = makeClient(config, alias, deps)
        pairing = built.pairing
        const client = built.client
        const value = await client.callNamespace<{
          stdout: string; stderr: string; code: number | null; durationMs: number
          truncated: boolean; timedOut: boolean; cancelled: boolean
        }>('peer.exec', 'exec', {
          command: typeof request.command === 'string' ? request.command : '',
          ...(textField(request.cwd) === undefined ? {} : { cwd: textField(request.cwd) }),
          ...(numberField(request.timeoutMs) === undefined ? {} : { timeoutMs: numberField(request.timeoutMs) }),
          ...(textField(request.stdin) === undefined ? {} : { stdin: textField(request.stdin) }),
        })
        return {
          ok: true as const, device: alias, exitCode: value.code, stdout: value.stdout, stderr: value.stderr,
          truncated: value.truncated, durationMs: value.durationMs, timedOut: value.timedOut, cancelled: value.cancelled,
        }
      } catch (error) {
        if (pairing !== undefined && isStickPairing(pairing) && isTransportFailure(error)) {
          const unknown = resultUnknownError(pairing.endpoint)
          return { ok: false, error: { code: unknown.code, message: unknown.message, endpoint: unknown.endpoint } }
        }
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })

  ctx.tools.register({
    name: 'peer_fs_read',
    description: [
      'Read a byte range from a file on a paired device. Binary-safe with encoding:"base64";',
      'UTF-8 by default. Use offset/limit to page large files; the result reports size and truncation.',
      'The path must resolve inside one of the pair\'s workspace roots.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias of the target device.' },
        path: { type: 'string', description: 'Absolute path inside a workspace root.' },
        offset: { type: 'number', description: 'Byte offset; defaults to 0.' },
        limit: { type: 'number', description: 'Maximum bytes to read.' },
        encoding: { type: 'string', enum: ['utf8', 'base64'], description: 'Text (default) or base64 bytes.' },
      },
      required: ['device', 'path'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' }, device: { type: 'string' }, path: { type: 'string' },
          size: { type: 'number' }, offset: { type: 'number' }, bytesRead: { type: 'number' },
          truncated: { type: 'boolean' }, encoding: { type: 'string' }, content: { type: 'string' },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as { ok: boolean; path?: string; content?: string; bytesRead?: number; size?: number; truncated?: boolean; error?: ToolFailure['error'] }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        return [{ type: 'text', text: `${result.path ?? ''} (${String(result.bytesRead ?? 0)}/${String(result.size ?? 0)} bytes${result.truncated === true ? ', truncated' : ''})\n${result.content ?? ''}` }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      let pairing: DialablePairing | undefined
      try {
        const alias = requireAlias(request.device)
        const built = makeClient(config, alias, deps)
        pairing = built.pairing
        const client = built.client
        const value = await client.callNamespace<{
          content: string; size: number; offset: number; bytesRead: number; truncated: boolean; encoding: string
        }>('peer.exec', 'fsRead', {
          path: typeof request.path === 'string' ? request.path : '',
          ...(numberField(request.offset) === undefined ? {} : { offset: numberField(request.offset) }),
          ...(numberField(request.limit) === undefined ? {} : { limit: numberField(request.limit) }),
          ...(request.encoding === 'base64' ? { encoding: 'base64' as const } : {}),
        })
        return { ok: true as const, device: alias, path: request.path as string, ...value }
      } catch (error) {
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })

  ctx.tools.register({
    name: 'peer_fs_write',
    description: [
      'Write text (content) or base64 bytes (base64) to a file on a paired device. Exactly one of',
      'content/base64 is required. Defaults to mode 0644; set createParents to create missing',
      'directories. Under the pair\'s ask policy a human on the target confirms before the write.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias of the target device.' },
        path: { type: 'string', description: 'Absolute path inside a workspace root.' },
        content: { type: 'string', description: 'UTF-8 text content.' },
        base64: { type: 'string', description: 'Base64-encoded bytes.' },
        mode: { type: 'number', description: 'File mode for created files (default 420 / 0644).' },
        createParents: { type: 'boolean', description: 'Create missing parent directories.' },
      },
      required: ['device', 'path'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' }, device: { type: 'string' }, path: { type: 'string' },
          bytesWritten: { type: 'number' }, mode: { type: 'number' }, created: { type: 'boolean' },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as { ok: boolean; path?: string; bytesWritten?: number; created?: boolean; error?: ToolFailure['error'] }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        return [{ type: 'text', text: `${result.created === true ? 'created' : 'overwrote'} ${result.path ?? ''} (${String(result.bytesWritten ?? 0)} bytes)` }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const request = narrow(args)
      const content = textField(request.content)
      const base64 = textField(request.base64)
      if ((content === undefined) === (base64 === undefined)) return badRequest('exactly one of content or base64 is required')
      let pairing: DialablePairing | undefined
      try {
        const alias = requireAlias(request.device)
        const built = makeClient(config, alias, deps)
        pairing = built.pairing
        const client = built.client
        const value = await client.callNamespace<{ bytesWritten: number; mode: number; created: boolean }>('peer.exec', 'fsWrite', {
          path: typeof request.path === 'string' ? request.path : '',
          ...(content === undefined ? {} : { content }),
          ...(base64 === undefined ? {} : { base64 }),
          ...(numberField(request.mode) === undefined ? {} : { mode: numberField(request.mode) }),
          ...(boolField(request.createParents) === undefined ? {} : { createParents: boolField(request.createParents) }),
        })
        return { ok: true as const, device: alias, path: request.path as string, ...value }
      } catch (error) {
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })

  ctx.tools.register({
    name: 'peer_fs_list',
    description: [
      'List a directory on a paired device. Returns name, path, type, size, and mtime per entry,',
      'bounded by limit. The path must resolve inside a workspace root.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias of the target device.' },
        path: { type: 'string', description: 'Absolute directory path inside a workspace root.' },
        limit: { type: 'number', description: 'Maximum entries (host clamps).' },
        includeHidden: { type: 'boolean', description: 'Include dotfiles; defaults to true.' },
      },
      required: ['device', 'path'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' }, device: { type: 'string' }, path: { type: 'string' },
          truncated: { type: 'boolean' },
          entries: {
            type: 'array',
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                name: { type: 'string' }, path: { type: 'string' }, type: { type: 'string' },
                size: { type: 'number' }, mtimeMs: { type: 'number' },
              },
              required: ['name', 'path', 'type'],
            },
          },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as { ok: boolean; entries?: Array<{ name: string; type: string; size?: number }>; truncated?: boolean; error?: ToolFailure['error'] }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        const lines = (result.entries ?? []).map(entry => `${entry.type === 'dir' ? 'd' : entry.type === 'symlink' ? 'l' : '-'} ${entry.name}${entry.size === undefined ? '' : ` (${String(entry.size)}b)`}`)
        if (result.truncated === true) lines.push('… (truncated)')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      let pairing: DialablePairing | undefined
      try {
        const alias = requireAlias(request.device)
        const built = makeClient(config, alias, deps)
        pairing = built.pairing
        const client = built.client
        const value = await client.callNamespace<{
          entries: Array<{ name: string; path: string; type: string; size?: number; mtimeMs?: number }>; truncated: boolean
        }>('peer.exec', 'fsList', {
          path: typeof request.path === 'string' ? request.path : '',
          ...(numberField(request.limit) === undefined ? {} : { limit: numberField(request.limit) }),
          ...(boolField(request.includeHidden) === undefined ? {} : { includeHidden: boolField(request.includeHidden) }),
        })
        return { ok: true as const, device: alias, path: request.path as string, ...value }
      } catch (error) {
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })

  ctx.tools.register({
    name: 'peer_fs_stat',
    description: 'Stat a path on a paired device (existence, type, size, mode, times) without following symlinks.',
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias of the target device.' },
        path: { type: 'string', description: 'Absolute path inside a workspace root.' },
      },
      required: ['device', 'path'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean' }, device: { type: 'string' }, path: { type: 'string' },
          exists: { type: 'boolean' }, type: { type: 'string' }, size: { type: 'number' },
          mode: { type: 'number' }, mtimeMs: { type: 'number' }, isSymlink: { type: 'boolean' },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as { ok: boolean; path?: string; exists?: boolean; type?: string; size?: number; error?: ToolFailure['error'] }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        return [{ type: 'text', text: `${result.path ?? ''}: ${result.exists === true ? `${result.type ?? '?'} ${String(result.size ?? 0)}b` : 'missing'}` }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      try {
        const alias = requireAlias(request.device)
        const { client } = makeClient(config, alias, deps)
        const value = await client.callNamespace<Record<string, unknown>>('peer.exec', 'fsStat', {
          path: typeof request.path === 'string' ? request.path : '',
        })
        return { ok: true as const, device: alias, ...value }
      } catch (error) {
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })

  ctx.tools.register({
    name: 'peer_fs_grep',
    description: [
      'Search files on a paired device (ripgrep when installed on the peer, otherwise a JS scan).',
      'Returns path, line, column, and text for each matching line, bounded by limit. Optional glob',
      'filters filenames. The base directory must resolve inside a workspace root.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias of the target device.' },
        pattern: { type: 'string', description: 'Regular expression, or a literal when fixed is true.' },
        cwd: { type: 'string', description: 'Directory searched; defaults to the first workspace root.' },
        glob: { type: 'string', description: 'Filename glob filter, e.g. *.ts.' },
        ignoreCase: { type: 'boolean', description: 'Case-insensitive match.' },
        fixed: { type: 'boolean', description: 'Treat pattern as a literal string.' },
        limit: { type: 'number', description: 'Maximum matching lines.' },
      },
      required: ['device', 'pattern'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean' }, device: { type: 'string' }, engine: { type: 'string' },
          truncated: { type: 'boolean' },
          matches: {
            type: 'array',
            items: {
              type: 'object', additionalProperties: false,
              properties: { path: { type: 'string' }, line: { type: 'number' }, column: { type: 'number' }, text: { type: 'string' } },
              required: ['path', 'line', 'text'],
            },
          },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as { ok: boolean; engine?: string; matches?: Array<{ path: string; line: number; text: string }>; truncated?: boolean; error?: ToolFailure['error'] }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        const lines = (result.matches ?? []).map(match => `${match.path}:${String(match.line)}: ${match.text}`)
        if (lines.length === 0) lines.push('(no matches)')
        if (result.truncated === true) lines.push('… (truncated)')
        return [{ type: 'text', text: `[${result.engine ?? 'js'}]\n${lines.join('\n')}` }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      let pairing: DialablePairing | undefined
      try {
        const alias = requireAlias(request.device)
        const built = makeClient(config, alias, deps)
        pairing = built.pairing
        const client = built.client
        const value = await client.callNamespace<{
          engine: string; matches: Array<{ path: string; line: number; column: number; text: string }>; truncated: boolean
        }>('peer.exec', 'fsGrep', {
          pattern: typeof request.pattern === 'string' ? request.pattern : '',
          ...(textField(request.cwd) === undefined ? {} : { cwd: textField(request.cwd) }),
          ...(textField(request.glob) === undefined ? {} : { glob: textField(request.glob) }),
          ...(boolField(request.ignoreCase) === undefined ? {} : { ignoreCase: boolField(request.ignoreCase) }),
          ...(boolField(request.fixed) === undefined ? {} : { fixed: boolField(request.fixed) }),
          ...(numberField(request.limit) === undefined ? {} : { limit: numberField(request.limit) }),
        })
        return { ok: true as const, device: alias, ...value }
      } catch (error) {
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })

  ctx.tools.register({
    name: 'peer_sysinfo',
    description: [
      'Read a paired device\'s OS, architecture, shell, PATH, which common tools/package managers are',
      'installed, harness version, CPU/memory facts, and home/user. Use it to plan commands before',
      'peer_exec (e.g. choose pnpm vs npm, or confirm git is present). Availability follows the pair\'s',
      'exec policy; the call itself never runs a command.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias of the target device.' },
      },
      required: ['device'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean' }, device: { type: 'string' }, os: { type: 'string' }, platform: { type: 'string' },
          release: { type: 'string' }, arch: { type: 'string' }, hostname: { type: 'string' }, shell: { type: 'string' },
          path: { type: 'string' }, harnessVersion: { type: 'string' }, nodeVersion: { type: 'string' },
          home: { type: 'string' }, user: { type: 'string' }, cpus: { type: 'number' }, memoryBytes: { type: 'number' },
          uptimeSeconds: { type: 'number' },
          pathTools: { type: 'object', additionalProperties: true },
          packageManagers: { type: 'object', additionalProperties: true },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as { ok: boolean; os?: string; arch?: string; hostname?: string; shell?: string; harnessVersion?: string; pathTools?: Record<string, string | false>; packageManagers?: Record<string, string | false>; error?: ToolFailure['error'] }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        const tools = Object.entries(result.pathTools ?? {}).filter(([, v]) => v !== false).map(([k]) => k)
        const pms = Object.entries(result.packageManagers ?? {}).filter(([, v]) => v !== false).map(([k]) => k)
        return [{ type: 'text', text: [
          `${result.os ?? ''} ${result.arch ?? ''} · ${result.hostname ?? ''} · ${result.shell ?? ''}`,
          `harness ${result.harnessVersion ?? ''}`,
          `tools: ${tools.join(', ') || '(none found)'}`,
          `package managers: ${pms.join(', ') || '(none found)'}`,
        ].join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      try {
        const alias = requireAlias(request.device)
        const { client } = makeClient(config, alias, deps)
        const value = await client.callNamespace<Record<string, unknown>>('peer.exec', 'sysinfo', {})
        return { ok: true as const, device: alias, ...value }
      } catch (error) {
        return failureFrom(error, aliasSafe(request.device))
      }
    },
  })
}

function aliasSafe(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function renderFailure(error: ToolFailure['error'] | undefined): string {
  if (error === undefined) return 'peer.exec call failed'
  return `${error.code}: ${error.message}${error.endpoint === undefined ? '' : ` (${error.endpoint})`}`
}
