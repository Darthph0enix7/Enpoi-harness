/**
 * Heavy / self-hosted provider directory and lifecycle, over the same
 * `enpoiHeavy` Remote namespace the Web Add Provider and detail cards call.
 *
 * The manifest table is Host truth (`enpoiHeavy.manifests`); the shipped
 * fallback exists only so the Add dialog can name the five heavy rows before
 * a Host answer (or on a profile where the plugin is disabled). Detection,
 * reuse, install and removal are never simulated: they are the Host's own
 * `status`/`reuse`/`install`/`job`/`remove` calls. An unavailable namespace
 * fails soft — the row is listed with a "not available from this Host" note
 * instead of a fake installed state.
 *
 * @module enpoi/heavy
 */

import { hostRpc } from './enpoi-admin.js'

/** One heavy provider's effective manifest as the Host publishes it. */
export interface HeavyManifest {
  readonly id: string
  readonly label: string
  readonly summary: string
  readonly protocol: string
  readonly delivery?: 'service' | 'direct'
  readonly auth: {
    readonly kind?: 'none' | 'unified'
    readonly apiKeyEnv?: string
    readonly keyless?: boolean
  }
  readonly reuse: {
    readonly label?: string
    readonly baseURL: string
    readonly note?: string
  }
  readonly docsUrl?: string
  readonly dashboardUrl?: string
  readonly defaultPort?: number
  readonly quirks?: readonly string[]
  readonly requiresBrowser?: readonly string[]
  readonly unsupported?: {
    readonly reason?: string
    readonly reuseUrl?: string
  }
}

/** One `enpoiHeavy.status` answer reduced to the fields the TUI renders. */
export interface HeavyStatus {
  readonly id: string
  readonly configured: boolean
  readonly mode?: 'reuse' | 'local' | 'unknown'
  readonly installedByHarness?: boolean
  readonly setupKind?: 'harness-install' | 'detected-instance' | 'custom-instance'
  readonly endpoint?: string
  readonly detectedEndpoint?: string
  readonly detectedPort?: number
  readonly health?: {
    readonly ok: boolean
    readonly status?: number
    readonly error?: string
    readonly reachable?: boolean
  }
  readonly platform?: string
  readonly unsupported?: { readonly reason?: string; readonly reuseUrl?: string }
  readonly job?: HeavyJob
}

/** One install/teardown job snapshot. */
export interface HeavyJob {
  readonly id: string
  readonly kind: 'install' | 'teardown'
  readonly state: 'running' | 'succeeded' | 'failed'
  readonly stage: string
  readonly stageIndex: number
  readonly stageCount: number
  readonly pct: number
  readonly logTail: string
  readonly error?: string
}

/** The catalog listing plus where it came from. */
export interface HeavyCatalog {
  readonly manifests: readonly HeavyManifest[]
  readonly source: 'host' | 'fallback'
  readonly problems: readonly string[]
  readonly platform?: string
}

/**
 * The five heavy providers the shipped profile lists. Facts mirror
 * `profile/web/packages/enpoi-heavy-providers/src/manifests.ts`; a live Host
 * answer replaces this table wholesale, so it is only the pre-connection copy.
 */
export const HEAVY_FALLBACK: readonly HeavyManifest[] = [
  {
    id: 'freellmapi',
    label: 'FreeLLMAPI',
    summary: 'Self-hosted free-tier gateway: ~30 providers behind one OpenAI-compatible endpoint.',
    protocol: 'openai-completions',
    delivery: 'service',
    auth: { kind: 'unified', apiKeyEnv: 'FREELLMAPI_API_KEY', keyless: false },
    reuse: { label: 'Use a detected instance', baseURL: 'http://127.0.0.1:3002/v1' },
    docsUrl: 'https://freellmapi.co',
    dashboardUrl: 'http://127.0.0.1:3002',
    defaultPort: 3002,
  },
  {
    id: 'antigravity',
    label: 'Antigravity Proxy',
    summary: 'Multi-account Anthropic-compatible proxy for Google Antigravity OAuth accounts.',
    protocol: 'anthropic-messages',
    delivery: 'service',
    auth: { kind: 'none', keyless: true },
    reuse: { label: 'Use a detected instance', baseURL: 'http://127.0.0.1:3121' },
    docsUrl: 'https://www.npmjs.com/package/antigravity-claude-proxy',
    defaultPort: 3121,
  },
  {
    id: 'commandcode',
    label: 'Command Code',
    summary: "Command Code's CLI-shaped API at api.commandcode.ai, served by the DSH provider package and its native multi-key pool — no proxy.",
    protocol: 'commandcode',
    delivery: 'direct',
    auth: { kind: 'unified', apiKeyEnv: 'COMMANDCODE_KEY_1', keyless: false },
    reuse: { label: 'Use the vendor endpoint', baseURL: 'https://api.commandcode.ai' },
    docsUrl: 'https://commandcode.ai',
  },
  {
    id: 'meridian',
    label: 'Meridian',
    summary: "Local proxy that serves the operator's Claude subscription through the official Agent SDK as an Anthropic Messages-compatible endpoint.",
    protocol: 'anthropic-messages',
    delivery: 'service',
    auth: { kind: 'none', keyless: true },
    reuse: { label: 'Use a detected instance', baseURL: 'http://127.0.0.1:3456' },
    docsUrl: 'https://www.npmjs.com/package/@chriswritescode/meridian',
    defaultPort: 3456,
  },
  {
    id: 'cliproxyapi',
    label: 'CLIProxyAPI',
    summary: 'Optional multi-account subscription gateway: one OpenAI-compatible endpoint in front of the CLI accounts you configure in its dashboard.',
    protocol: 'openai-completions',
    delivery: 'service',
    auth: { kind: 'unified', apiKeyEnv: 'CLIPROXYAPI_API_KEY', keyless: true },
    reuse: { label: 'Use a detected instance', baseURL: 'http://127.0.0.1:8317/v1' },
    docsUrl: 'https://github.com/router-for-me/CLIProxyAPI',
    defaultPort: 8317,
  },
]

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

/**
 * Parse one wire manifest, dropping rows without an id/label/baseURL.
 * @param raw - one `enpoiHeavy.manifests.items[]` entry.
 * @returns the manifest, or undefined when unusable.
 */
export function parseHeavyManifest(raw: unknown): HeavyManifest | undefined {
  const item = record(raw)
  const reuse = record(item['reuse'])
  const auth = record(item['auth'])
  if (typeof item['id'] !== 'string' || item['id'] === '') return undefined
  if (typeof item['label'] !== 'string' || item['label'] === '') return undefined
  if (typeof reuse['baseURL'] !== 'string' || reuse['baseURL'] === '') return undefined
  const unsupported = record(item['unsupported'])
  return {
    id: item['id'],
    label: item['label'],
    summary: typeof item['summary'] === 'string' ? item['summary'] : '',
    protocol: typeof item['protocol'] === 'string' ? item['protocol'] : 'openai-completions',
    ...(item['delivery'] === 'direct' || item['delivery'] === 'service' ? { delivery: item['delivery'] } : {}),
    auth: {
      ...(auth['kind'] === 'none' || auth['kind'] === 'unified' ? { kind: auth['kind'] } : {}),
      ...(typeof auth['apiKeyEnv'] === 'string' ? { apiKeyEnv: auth['apiKeyEnv'] } : {}),
      ...(auth['keyless'] === true ? { keyless: true } : {}),
    },
    reuse: {
      ...(typeof reuse['label'] === 'string' ? { label: reuse['label'] } : {}),
      baseURL: reuse['baseURL'],
      ...(typeof reuse['note'] === 'string' ? { note: reuse['note'] } : {}),
    },
    ...(typeof item['docsUrl'] === 'string' ? { docsUrl: item['docsUrl'] } : {}),
    ...(typeof item['dashboardUrl'] === 'string' ? { dashboardUrl: item['dashboardUrl'] } : {}),
    ...(typeof item['defaultPort'] === 'number' ? { defaultPort: item['defaultPort'] } : {}),
    ...(item['quirks'] === undefined ? {} : { quirks: stringArray(item['quirks']) }),
    ...(item['requiresBrowser'] === undefined ? {} : { requiresBrowser: stringArray(item['requiresBrowser']) }),
    ...(Object.keys(unsupported).length === 0 ? {} : {
      unsupported: {
        ...(typeof unsupported['reason'] === 'string' ? { reason: unsupported['reason'] } : {}),
        ...(typeof unsupported['reuseUrl'] === 'string' ? { reuseUrl: unsupported['reuseUrl'] } : {}),
      },
    }),
  }
}

/**
 * Read the Host heavy manifest table; fall back to the shipped five when the
 * namespace is not mounted (the try-it overlay disables it) or the call fails.
 * @returns the listing and its provenance.
 */
export async function readHeavyCatalog(): Promise<HeavyCatalog> {
  try {
    const answer = record(await hostRpc<unknown>('enpoiHeavy/manifests', {}))
    const items = Array.isArray(answer['items']) ? answer['items'] : []
    const manifests = items.flatMap(item => {
      const parsed = parseHeavyManifest(item)
      return parsed === undefined ? [] : [parsed]
    })
    if (manifests.length === 0) throw new Error('empty manifest table')
    return {
      manifests,
      source: 'host',
      problems: stringArray(answer['problems']),
      ...(typeof answer['platform'] === 'string' ? { platform: answer['platform'] } : {}),
    }
  } catch {
    return { manifests: HEAVY_FALLBACK, source: 'fallback', problems: [] }
  }
}

function parseJob(raw: unknown): HeavyJob | undefined {
  const job = record(raw)
  if (typeof job['id'] !== 'string' || job['state'] !== 'running' && job['state'] !== 'succeeded' && job['state'] !== 'failed') return undefined
  return {
    id: job['id'],
    kind: job['kind'] === 'teardown' ? 'teardown' : 'install',
    state: job['state'],
    stage: typeof job['stage'] === 'string' ? job['stage'] : '',
    stageIndex: typeof job['stageIndex'] === 'number' ? job['stageIndex'] : 0,
    stageCount: typeof job['stageCount'] === 'number' ? job['stageCount'] : 0,
    pct: typeof job['pct'] === 'number' ? job['pct'] : 0,
    logTail: typeof job['logTail'] === 'string' ? job['logTail'] : '',
    ...(typeof job['error'] === 'string' ? { error: job['error'] } : {}),
  }
}

/**
 * One provider's configured/health/job state.
 * @param id - heavy provider id.
 * @returns the status, or undefined when the namespace/route is unavailable.
 */
export async function readHeavyStatus(id: string): Promise<HeavyStatus | undefined> {
  try {
    const answer = record(await hostRpc<unknown>('enpoiHeavy/status', { request: { id } }))
    if (typeof answer['id'] !== 'string') return undefined
    const health = record(answer['health'])
    const job = parseJob(answer['job'])
    const unsupported = record(answer['unsupported'])
    return {
      id: answer['id'],
      configured: answer['configured'] === true,
      ...(answer['mode'] === 'reuse' || answer['mode'] === 'local' || answer['mode'] === 'unknown' ? { mode: answer['mode'] } : {}),
      ...(answer['installedByHarness'] === true ? { installedByHarness: true } : {}),
      ...(answer['setupKind'] === 'harness-install' || answer['setupKind'] === 'detected-instance' || answer['setupKind'] === 'custom-instance'
        ? { setupKind: answer['setupKind'] }
        : {}),
      ...(typeof answer['endpoint'] === 'string' ? { endpoint: answer['endpoint'] } : {}),
      ...(typeof answer['detectedEndpoint'] === 'string' ? { detectedEndpoint: answer['detectedEndpoint'] } : {}),
      ...(typeof answer['detectedPort'] === 'number' ? { detectedPort: answer['detectedPort'] } : {}),
      ...(Object.keys(health).length === 0 ? {} : {
        health: {
          ok: health['ok'] === true,
          ...(typeof health['status'] === 'number' ? { status: health['status'] } : {}),
          ...(typeof health['error'] === 'string' ? { error: health['error'] } : {}),
          ...(health['reachable'] === true ? { reachable: true } : {}),
        },
      }),
      ...(typeof answer['platform'] === 'string' ? { platform: answer['platform'] } : {}),
      ...(Object.keys(unsupported).length === 0 ? {} : {
        unsupported: {
          ...(typeof unsupported['reason'] === 'string' ? { reason: unsupported['reason'] } : {}),
          ...(typeof unsupported['reuseUrl'] === 'string' ? { reuseUrl: unsupported['reuseUrl'] } : {}),
        },
      }),
      ...(job === undefined ? {} : { job }),
    }
  } catch {
    return undefined
  }
}

/** The detection line the Web heavy card shows, reduced to text and a tone. */
export function heavyDetection(status: HeavyStatus | undefined, manifest: HeavyManifest): {
  text: string
  tone: 'success' | 'warning' | 'error' | 'subtle'
} {
  if (status?.unsupported !== undefined || manifest.unsupported !== undefined) {
    return { text: `unsupported on this Host${manifest.unsupported?.reason === undefined ? '' : ` · ${manifest.unsupported.reason}`}`, tone: 'warning' }
  }
  if (status === undefined) return { text: 'not detected · Host heavy API unavailable', tone: 'subtle' }
  if (status.configured) {
    return {
      text: `configured${status.mode === undefined ? '' : ` · ${status.mode}`}${status.endpoint === undefined ? '' : ` · ${status.endpoint}`}`,
      tone: 'success',
    }
  }
  if (status.installedByHarness === true) return { text: 'installed locally · no route yet', tone: 'warning' }
  if (status.detectedEndpoint !== undefined) {
    return { text: `detected instance · ${status.detectedEndpoint}`, tone: 'success' }
  }
  if (status.health !== undefined && status.health.ok !== true && status.health.error !== undefined) {
    return { text: `not running · ${status.health.error}`, tone: 'subtle' }
  }
  return { text: 'not installed · install locally or detect an instance', tone: 'subtle' }
}

/** Add by detected instance (or the vendor endpoint for a direct manifest). */
export async function heavyReuse(id: string, key?: string, baseURL?: string): Promise<Record<string, unknown>> {
  return record(await hostRpc<unknown>('enpoiHeavy/reuse', {
    request: {
      id,
      ...(key === undefined || key === '' ? {} : { key }),
      ...(baseURL === undefined || baseURL === '' ? {} : { baseURL }),
    },
  }))
}

/** Start the Host's local install job. */
export async function heavyInstall(id: string, key?: string): Promise<Record<string, unknown>> {
  return record(await hostRpc<unknown>('enpoiHeavy/install', {
    request: { id, ...(key === undefined || key === '' ? {} : { key }) },
  }))
}

/** Poll one provider's current install/teardown job. */
export async function heavyJob(id: string): Promise<HeavyJob | undefined> {
  const answer = record(await hostRpc<unknown>('enpoiHeavy/job', { request: { id } }))
  return parseJob(answer['job'])
}

/** Remove the route, and optionally the harness-owned local install. */
export async function heavyRemove(id: string, uninstall: boolean): Promise<Record<string, unknown>> {
  return record(await hostRpc<unknown>('enpoiHeavy/remove', { request: { id, uninstall } }))
}

/**
 * Poll a running job until it settles or the caller aborts.
 * @param id - heavy provider id.
 * @param onUpdate - called with every snapshot.
 * @param signal - abort handle (dialog close).
 * @param intervalMs - poll cadence.
 * @returns the settled job, or the last running snapshot on abort.
 */
export async function pollHeavyJob(
  id: string,
  onUpdate: (job: HeavyJob) => void,
  signal: AbortSignal,
  intervalMs = 700,
  read: (id: string) => Promise<HeavyJob | undefined> = heavyJob,
): Promise<HeavyJob | undefined> {
  let last: HeavyJob | undefined
  while (!signal.aborted) {
    const job = await read(id).catch(() => undefined)
    if (job !== undefined) {
      last = job
      onUpdate(job)
      if (job.state !== 'running') return job
    }
    await new Promise<void>(resolve => {
      const done = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, intervalMs)
      signal.addEventListener('abort', done, { once: true })
    })
  }
  return last
}
