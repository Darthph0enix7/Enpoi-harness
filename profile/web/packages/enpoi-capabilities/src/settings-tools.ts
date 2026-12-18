/**
 * Model-facing settings surface for the Creator seat: read any namespace or
 * path from the settings service (always redacted) and apply revision-fenced
 * path edits through the same `settings.mutate` the Settings UI uses.
 *
 * Both tools are registered on the Host tool registry and presented only to
 * the Creator seat by the `creator` tool-group catalog entry
 * (`enpoi-tool-groups`); the pre-execute seat guard in `policy.ts` backs that
 * presentation up. `settings_mutate` ships `ask` so the operator's approval
 * card carries the scope summary; credential and schema-declared secret paths
 * are refused before the write reaches the settings service.
 *
 * @module dsh-enpoi-capabilities/settings-tools
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { GenericCallView } from '@deepseek-ai/dsh-tools'

/** One schema-declared secret slot reported by the settings service. */
export interface SettingsSecretSlot {
  readonly path: readonly string[]
  readonly set: boolean
}

/** The redacted namespace view this tool consumes. */
export interface SettingsNamespaceSnapshot {
  readonly ns: string
  readonly revision: number
  readonly applies?: string
  readonly value?: unknown
  readonly base?: unknown
  readonly user?: unknown
  readonly schema?: unknown
  readonly secrets?: readonly SettingsSecretSlot[]
}

/** Structural settings service face (the Host `settings` service). */
export interface SettingsServiceLike {
  describe?: (options?: { redactSecrets?: boolean }) => SettingsNamespaceSnapshot[]
  describeNamespace?: (ns: string, options?: { redactSecrets?: boolean }) => SettingsNamespaceSnapshot | undefined
  mutate?: (
    ns: string,
    ops: readonly SettingsPathOp[],
    expectedRevision?: number,
  ) => Promise<unknown>
}

/** One path-addressed edit carried by `settings_mutate`. */
export type SettingsPathOp =
  | { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: readonly string[] }

/** A plain record test. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A non-empty string list. */
function isPath(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(segment => typeof segment === 'string' && segment.length > 0)
}

/** Lowercase path segments that name credential material even when a schema does not mark them secret. */
const CREDENTIAL_SEGMENTS: ReadonlySet<string> = new Set([
  'secret', 'secrets', 'credential', 'credentials', 'password', 'passwd', 'passphrase',
  'token', 'tokens', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'bearertoken',
  'apikey', 'apikeys', 'api_key', 'api-key', 'api_keys', 'api-keys',
  'accesskey', 'accesskeys', 'access_key', 'access-key', 'secretkey', 'secretkeys', 'secret_key', 'secret-key',
  'privatekey', 'privatekeys', 'private_key', 'private-key',
  'authorization', 'authheader', 'auth_header', 'auth-header',
  'cookie', 'cookies', 'sessionkey', 'session_key', 'session-key',
  'clientsecret', 'client_secret', 'client-secret', 'masterkey', 'master_key', 'master-key',
])

/** Namespaces whose whole content is credential material. */
function isCredentialNamespace(ns: string): boolean {
  const lower = ns.toLowerCase()
  return lower === 'credentials' || lower === 'credential'
    || lower === 'secrets' || lower === 'secret'
}

/** Whether one path segment names credential material. */
function isCredentialSegment(segment: string): boolean {
  return CREDENTIAL_SEGMENTS.has(segment.toLowerCase())
}

/** Whether two paths overlap: equal, or one is an ancestor of the other. */
function pathsOverlap(left: readonly string[], right: readonly string[]): boolean {
  const shortest = Math.min(left.length, right.length)
  for (let index = 0; index < shortest; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

/** Read one value at a path; `found` distinguishes an absent key from `undefined`. */
function valueAtPath(root: unknown, path: readonly string[]): { found: boolean; value?: unknown } {
  let current: unknown = root
  for (const segment of path) {
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/u.test(segment)) return { found: false }
      const index = Number(segment)
      if (index >= current.length) return { found: false }
      current = current[index]
      continue
    }
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return { found: false }
    current = current[segment]
  }
  return { found: true, value: current }
}

/** The structured refusal every secret/credential mutation returns. */
function secretRefusal(ns: string, path: readonly string[], secretPath?: readonly string[]): {
  ok: false
  code: 'settings_secret_path'
  namespace: string
  path: string[]
  error: string
} {
  return {
    ok: false,
    code: 'settings_secret_path',
    namespace: ns,
    path: [...path],
    error: secretPath === undefined
      ? `refusing to mutate "${ns}.${path.join('.')}": credential or secret paths are not writable through settings_mutate`
      : `refusing to mutate "${ns}.${path.join('.')}": that path overlaps the schema-declared secret slot "${secretPath.join('.')}"; edit secrets through the credentials surface`,
  }
}

/**
 * Validate one mutation request against the namespace descriptor, returning
 * the refusal for the first credential/secret path or an argument error.
 */
function validateMutation(
  ns: string,
  rawOps: unknown,
  snapshot: SettingsNamespaceSnapshot,
):
  | { ok: true; ops: SettingsPathOp[] }
  | { ok: false; code: string; error: string; path?: string[] } {
  if (!Array.isArray(rawOps) || rawOps.length === 0) {
    return { ok: false, code: 'settings_bad_args', error: 'ops must be a non-empty array of { op, path, value? } edits' }
  }
  if (rawOps.length > 200) {
    return { ok: false, code: 'settings_bad_args', error: 'ops must contain at most 200 edits' }
  }
  const secrets = snapshot.secrets ?? []
  const ops: SettingsPathOp[] = []
  for (const raw of rawOps) {
    if (!isRecord(raw)) return { ok: false, code: 'settings_bad_args', error: 'each op must be an object' }
    const kind = raw['op']
    const path = raw['path']
    if (kind !== 'set' && kind !== 'unset') {
      return { ok: false, code: 'settings_bad_args', error: 'op must be "set" or "unset"' }
    }
    if (!isPath(path)) {
      return { ok: false, code: 'settings_bad_args', error: 'each op requires a non-empty string path array' }
    }
    if (isCredentialNamespace(ns) || path.some(isCredentialSegment)) {
      return { ...secretRefusal(ns, path), path: [...path] }
    }
    const secret = secrets.find(slot => pathsOverlap(path, slot.path))
    if (secret !== undefined) {
      return { ...secretRefusal(ns, path, secret.path), path: [...path] }
    }
    if (kind === 'set') {
      if (!('value' in raw) || raw['value'] === undefined) {
        return { ok: false, code: 'settings_bad_args', error: `op "set" at ${path.join('.')} requires a value` }
      }
      ops.push({ op: 'set', path: [...path], value: raw['value'] })
    } else {
      if ('value' in raw && raw['value'] !== undefined) {
        return { ok: false, code: 'settings_bad_args', error: `op "unset" at ${path.join('.')} must not carry a value` }
      }
      ops.push({ op: 'unset', path: [...path] })
    }
  }
  return { ok: true, ops }
}

/** Whether a thrown settings error is the revision conflict. */
function conflictOf(error: unknown): { expected?: number; actual?: number } | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const candidate = error as { code?: unknown; name?: unknown; message?: unknown; expected?: unknown; actual?: unknown }
  if (candidate.code === 'SETTINGS_CONFLICT' || candidate.name === 'SettingsConflictError') {
    return {
      ...(typeof candidate.expected === 'number' ? { expected: candidate.expected } : {}),
      ...(typeof candidate.actual === 'number' ? { actual: candidate.actual } : {}),
    }
  }
  if (typeof candidate.message === 'string' && /changed since it was read/u.test(candidate.message)) {
    return {}
  }
  return undefined
}

/** Render one settings_describe value. */
function renderDescribe(_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/** Render the scope summary one settings_mutate returns. */
function renderMutate(_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/**
 * Read one namespace/path through the redaction boundary.
 * @returns a replay-safe summary or the structured refusal.
 */
function describeSettings(
  settings: SettingsServiceLike | undefined,
  args: { namespace?: string; path?: readonly string[]; includeSchema?: boolean },
): Record<string, unknown> {
  if (settings === undefined || settings.describe === undefined) {
    return { ok: false, code: 'settings_unavailable', error: 'the settings service is not mounted' }
  }
  const namespace = typeof args.namespace === 'string' && args.namespace.trim() !== '' ? args.namespace.trim() : undefined
  if (namespace === undefined) {
    if (args.path !== undefined && args.path.length > 0) {
      return { ok: false, code: 'settings_bad_args', error: 'path requires a namespace' }
    }
    const rows = settings.describe({ redactSecrets: true })
    return {
      ok: true,
      namespaces: rows.map(row => ({
        ns: String(row.ns),
        revision: row.revision,
        ...(row.applies === undefined ? {} : { applies: row.applies }),
        secrets: (row.secrets ?? []).map(slot => ({ path: [...slot.path], set: slot.set })),
      })),
    }
  }
  const snapshot = settings.describeNamespace !== undefined
    ? settings.describeNamespace(namespace, { redactSecrets: true })
    : settings.describe({ redactSecrets: true }).find(row => String(row.ns) === namespace)
  if (snapshot === undefined) {
    return {
      ok: false,
      code: 'settings_unknown_namespace',
      namespace,
      error: `unknown settings namespace "${namespace}"`,
    }
  }
  const secrets = (snapshot.secrets ?? []).map(slot => ({ path: [...slot.path], set: slot.set }))
  const path = Array.isArray(args.path) ? [...args.path] : []
  let value: unknown = snapshot.value
  if (path.length > 0) {
    const secret = snapshot.secrets?.find(slot => pathsOverlap(path, slot.path))
    if (secret !== undefined) {
      return {
        ok: true,
        namespace,
        revision: snapshot.revision,
        path,
        redacted: true,
        secret: true,
        set: secret.set,
        note: 'this path is a schema-declared secret slot; its value never leaves the Host',
      }
    }
    const read = valueAtPath(snapshot.value, path)
    if (!read.found) {
      return {
        ok: false,
        code: 'settings_unknown_path',
        namespace,
        path,
        revision: snapshot.revision,
        error: `path "${path.join('.')}" does not exist in namespace "${namespace}"`,
      }
    }
    value = read.value
  }
  return {
    ok: true,
    namespace,
    revision: snapshot.revision,
    ...(snapshot.applies === undefined ? {} : { applies: snapshot.applies }),
    ...(path.length > 0 ? { path } : {}),
    value,
    secrets,
    ...(args.includeSchema === true ? { schema: snapshot.schema } : {}),
    ...(args.includeSchema === true ? { user: snapshot.user, base: snapshot.base } : {}),
  }
}

/**
 * Register `settings_describe` and `settings_mutate` on the Host tool registry.
 * @param ctx Host plugin context (tools and settings services).
 */
export function registerSettingsTools(ctx: Context): void {
  const settingsOf = (): SettingsServiceLike | undefined => ctx.get('settings') as SettingsServiceLike | undefined

  ctx.tools.register(defineTool({
    name: 'settings_describe',
    description: 'Read the live profile settings document (every plugin entry\'s effective configuration) without editing files. '
      + 'Omit namespace to list every namespace with its revision and declared secret slots. '
      + 'Pass namespace (and optional path) to read the redacted value, schema, user override layer, and revision. '
      + 'Schema-declared secrets are always removed before the result crosses the wire; a secret path reports only whether it is set. '
      + 'Read the revision here before calling settings_mutate.',
    parameters: {
      namespace: { type: 'string', description: 'Settings namespace (profile entry id, e.g. "enpoi-orchestration", "power"). Omit to list namespaces.' },
      path: { type: 'array', items: { type: 'string' }, description: 'Optional path inside the namespace value, e.g. ["toolGroups","seats","jarvis"]. Requires namespace.' },
      includeSchema: { type: 'boolean', description: 'Include the namespace\'s derived form schema and base/user layers.' },
    },
    output: { schema: { type: 'json' }, render: renderDescribe as never },
    isConcurrencySafe: () => true,
    async execute(args: { namespace?: string; path?: string[]; includeSchema?: boolean }): Promise<unknown> {
      return describeSettings(settingsOf(), args ?? {})
    },
    presentCall: (args: { namespace?: string; path?: string[] }): GenericCallView => ({
      card: 'generic',
      kind: 'read',
      title: args.namespace === undefined
        ? 'List settings namespaces'
        : `Read settings ${args.namespace}${Array.isArray(args.path) && args.path.length > 0 ? `.${args.path.join('.')}` : ''}`,
    }),
  }))

  ctx.tools.register(defineTool({
    name: 'settings_mutate',
    description: 'Change the live profile settings document through the same revision-fenced path operations the Settings UI uses. '
      + 'Pass namespace, expectedRevision from settings_describe, and ops ([{op:"set",path:[...],value}] or [{op:"unset",path:[...]}]). '
      + 'Changes apply live and persist in the profile patch for every session whose composition mounts the namespace; the result is a scope summary naming the namespace, paths, and who is affected. '
      + 'Requires operator approval by default (policy ask) so the operator sees that summary. '
      + 'Credential and schema-declared secret paths are refused; manage secrets through the credentials surface instead.',
    parameters: {
      namespace: { type: 'string', required: true, description: 'Settings namespace (profile entry id) to edit.' },
      expectedRevision: { type: 'integer', required: true, description: 'Revision read from settings_describe; a stale revision is refused with a conflict.' },
      ops: {
        type: 'array',
        required: true,
        description: 'Ordered path-addressed edits applied atomically against the stored section.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            op: { type: 'string', required: true, enum: ['set', 'unset'], description: 'set writes the value at path (creating intermediates); unset removes it.' },
            path: { type: 'array', required: true, items: { type: 'string' }, description: 'Non-empty path from the namespace root; array indexes are numeric strings.' },
            value: { type: 'json', description: 'Required for set: any lossless JSON value.' },
          },
        },
      },
      reason: { type: 'string', description: 'Optional one-line purpose shown in the scope summary and approval card.' },
    },
    output: { schema: { type: 'json' }, render: renderMutate as never },
    isConcurrencySafe: () => false,
    async execute(args: {
      namespace: string
      expectedRevision: number
      ops: unknown
      reason?: string
    }): Promise<unknown> {
      const settings = settingsOf()
      if (settings === undefined || settings.mutate === undefined) {
        return { ok: false, code: 'settings_unavailable', error: 'the settings service is not mounted' }
      }
      const namespace = typeof args.namespace === 'string' ? args.namespace.trim() : ''
      if (namespace === '') throw new ToolArgsError(['namespace must be a non-empty string'])
      if (!Number.isInteger(args.expectedRevision) || args.expectedRevision < 0) {
        throw new ToolArgsError(['expectedRevision must be a non-negative integer from settings_describe'])
      }
      const descriptor = settings.describeNamespace !== undefined
        ? settings.describeNamespace(namespace, { redactSecrets: true })
        : settings.describe?.({ redactSecrets: true }).find(row => String(row.ns) === namespace)
      if (descriptor === undefined) {
        return {
          ok: false,
          code: 'settings_unknown_namespace',
          namespace,
          error: `unknown settings namespace "${namespace}"`,
        }
      }
      if (isCredentialNamespace(namespace)) {
        return secretRefusal(namespace, [])
      }
      if (descriptor.revision !== args.expectedRevision) {
        return {
          ok: false,
          code: 'settings_conflict',
          namespace,
          expectedRevision: args.expectedRevision,
          actualRevision: descriptor.revision,
          error: `settings namespace "${namespace}" changed since it was read (expected revision ${String(args.expectedRevision)}, now ${String(descriptor.revision)}); read it again before editing`,
        }
      }
      const validated = validateMutation(namespace, args.ops, descriptor)
      if (!validated.ok) return validated
      const { ops } = validated
      const paths = [...new Set(ops.map(op => op.path.join('.')))]
      try {
        await settings.mutate(namespace, ops, args.expectedRevision)
      } catch (error) {
        const conflict = conflictOf(error)
        if (conflict !== undefined) {
          return {
            ok: false,
            code: 'settings_conflict',
            namespace,
            expectedRevision: args.expectedRevision,
            ...conflict,
            error: `settings namespace "${namespace}" changed while writing; read it again before retrying`,
          }
        }
        return {
          ok: false,
          code: 'settings_rejected',
          namespace,
          paths,
          error: error instanceof Error ? error.message : String(error),
        }
      }
      const after = settings.describeNamespace !== undefined
        ? settings.describeNamespace(namespace, { redactSecrets: true })
        : settings.describe?.({ redactSecrets: true }).find(row => String(row.ns) === namespace)
      const readBack: Record<string, unknown> = {}
      for (const op of ops) {
        const key = op.path.join('.')
        const read = after === undefined ? { found: false } : valueAtPath(after.value, op.path)
        readBack[key] = read.found ? read.value : null
      }
      return {
        ok: true,
        namespace,
        revision: after?.revision ?? null,
        paths,
        ops: ops.map(op => ({ op: op.op, path: [...op.path] })),
        affected: {
          namespace,
          entry: namespace,
          scope: 'profile',
          sessions: 'every session whose composition mounts this namespace (changes apply live and persist in the profile patch)',
          seats: 'every seat whose preset mounts this namespace',
        },
        ...(typeof args.reason === 'string' && args.reason.trim() !== '' ? { reason: args.reason.trim() } : {}),
        readBack,
      }
    },
    presentCall: (args: { namespace?: string; ops?: Array<{ op?: string; path?: string[] }>; reason?: string }): GenericCallView => {
      const paths = Array.isArray(args.ops)
        ? args.ops.map(entry => Array.isArray(entry.path) ? entry.path.join('.') : '?').join(', ')
        : ''
      const summary = `namespace ${args.namespace ?? '?'}`
        + (paths === '' ? '' : ` — paths: ${paths}`)
        + (typeof args.reason === 'string' && args.reason.trim() !== '' ? ` — ${args.reason.trim()}` : '')
      return {
        card: 'generic',
        kind: 'other',
        title: `Mutate settings: ${args.namespace ?? '?'}`,
        rawInput: args,
        content: [{ type: 'text', text: `${summary}. Applies live to every session whose composition mounts this namespace.` }],
      }
    },
  }))
}
