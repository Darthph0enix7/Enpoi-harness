/**
 * Policy-gated settings control over the peer API.
 *
 * Everything here writes through the SAME `settings.mutate` seam the Settings
 * UI uses, so the target's clients receive the ordinary
 * `settings/document-updated` event, the connections sync engine treats it as
 * a normal user edit, and no second settings store exists. The surface is
 * deliberately narrow: a closed set of change kinds (default model, persona
 * route, provider enable/disable, picker visibility), never arbitrary
 * namespace/path writes.
 *
 * @module @deepseek-ai/dsh-api-peer/settings-control
 */

import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type {
  PeerSettingsChange,
  PeerSettingsModelRoute,
  PeerSettingsProviderEntry,
  PeerSettingsView,
} from './types.ts'

/** The `settings` service slice this module reads and writes. */
export interface PeerSettingsSeam {
  describeNamespace(ns: string): { readonly value: unknown; readonly revision: number } | undefined
  mutate(ns: string, ops: readonly SettingsOp[], expectedRevision: number | undefined): Promise<unknown>
}

/** One path-addressed settings edit (the wire `SettingsPathOpView` shape). */
export type SettingsOp =
  | { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: readonly string[] }

/** The `llm` service slice used for the provider directory and live routes. */
export interface PeerSettingsLlm {
  listProviders(): readonly { readonly id: string }[]
  listConfigurableProviders(): readonly {
    readonly provider: string
    readonly settingsNs: string
    readonly settingsPath: readonly string[]
  }[]
}

/** Deployment default selection namespace. */
export const DEFAULT_MODEL_NS = 'agent-default-model'
/** The shared orchestration namespace (personas, chains, UI preferences). */
export const ORCHESTRATION_NS = 'enpoi-orchestration'
/** Persona/seat id vocabulary accepted by the council/tools. */
const PERSONA_PATTERN = /^[a-z0-9_-]{2,32}$/u
/** Fenced-write retries before a conflict is surfaced. */
const MAX_WRITE_RETRIES = 4

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined
  const field = value[key]
  return typeof field === 'string' && field !== '' ? field : undefined
}

function pickRoute(value: unknown): PeerSettingsModelRoute {
  const record = isRecord(value) ? value : {}
  const chain = stringField(record, 'chain')
  // A model group stands on its own: a new device selects one with no fixed model.
  const provider = stringField(record, 'provider') ?? (chain === undefined ? undefined : '')
  const model = stringField(record, 'model') ?? (chain === undefined ? undefined : '')
  if (provider === undefined || model === undefined) {
    throw new RemoteError('peer/unavailable', 'this host has no deployment model selection', { reason: 'settings-unavailable' })
  }
  return {
    provider,
    model,
    ...(stringField(record, 'chain') === undefined ? {} : { chain: stringField(record, 'chain') as string }),
    ...(stringField(record, 'reasoningEffort') === undefined
      ? {}
      : { reasoningEffort: stringField(record, 'reasoningEffort') as string }),
  }
}

function routeOf(value: unknown): PeerSettingsModelRoute | null {
  if (!isRecord(value)) return null
  const chain = stringField(value, 'chain')
  const provider = stringField(value, 'provider') ?? (chain === undefined ? undefined : '')
  const model = stringField(value, 'model') ?? (chain === undefined ? undefined : '')
  if (provider === undefined || model === undefined) return null
  return {
    provider,
    model,
    ...(stringField(value, 'chain') === undefined ? {} : { chain: stringField(value, 'chain') as string }),
    ...(stringField(value, 'reasoningEffort') === undefined
      ? {}
      : { reasoningEffort: stringField(value, 'reasoningEffort') as string }),
  }
}

function stringListMap(value: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  if (!isRecord(value)) return out
  for (const [key, raw] of Object.entries(value)) {
    if (!Array.isArray(raw)) continue
    const list = raw.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
    if (list.length > 0) out[key] = [...new Set(list)]
  }
  return out
}

function valueAtPath(root: unknown, path: readonly string[]): unknown {
  let cursor = root
  for (const key of path) {
    if (!isRecord(cursor)) return undefined
    cursor = cursor[key]
  }
  return cursor
}

/** Read the compact settings view for one pair. */
export function readPeerSettings(seam: PeerSettingsSeam, llm: PeerSettingsLlm): PeerSettingsView {
  const defaultValue = seam.describeNamespace(DEFAULT_MODEL_NS)?.value
  const orchestration = seam.describeNamespace(ORCHESTRATION_NS)?.value
  const personasRaw = isRecord(orchestration) ? orchestration['personas'] : undefined
  const personas: Record<string, PeerSettingsModelRoute | null> = {}
  if (isRecord(personasRaw)) {
    for (const [seat, raw] of Object.entries(personasRaw)) personas[seat] = routeOf(raw)
  }
  const uiPreferences = isRecord(orchestration) && isRecord(orchestration['uiPreferences'])
    ? orchestration['uiPreferences']
    : undefined
  const registry = new Set(llm.listProviders().map(route => route.id))
  const providers: PeerSettingsProviderEntry[] = llm.listConfigurableProviders().map((entry) => {
    const namespaceValue = seam.describeNamespace(entry.settingsNs)?.value
    const profile = entry.settingsPath.length === 0 ? namespaceValue : valueAtPath(namespaceValue, entry.settingsPath)
    const enabled = entry.settingsPath.length === 0
      ? !(isRecord(namespaceValue) && namespaceValue['disabled'] === true)
      : profile !== undefined
    return { provider: entry.provider, enabled, usable: registry.has(entry.provider) }
  })
  return {
    defaultModel: pickRoute(defaultValue),
    personas,
    providers,
    visibility: {
      hidden: stringListMap(uiPreferences?.['hiddenModels']),
      shown: stringListMap(uiPreferences?.['shownModels']),
    },
  }
}


/**
 * Apply one path-fenced write, re-reading and retrying on a revision conflict or
 * a transient file lock (the same posture the Settings UI's fenced writes use).
 */
async function fencedWrite(
  seam: PeerSettingsSeam,
  ns: string,
  plan: (view: { readonly value: unknown; readonly revision: number } | undefined) => readonly SettingsOp[],
): Promise<void> {
  let attempt = 0
  for (;;) {
    const view = seam.describeNamespace(ns)
    try {
      await seam.mutate(ns, plan(view), view?.revision)
      return
    } catch (error) {
      const code = isRecord(error) && typeof error['code'] === 'string' ? error['code'] : ''
      const lock = code === 'FILE_LOCK_TIMEOUT' || code === 'ELOCKED'
      const conflict = code === 'SETTINGS_CONFLICT' || code === 'settings/conflict'
      if (attempt >= MAX_WRITE_RETRIES || (!conflict && !lock)) throw error
      attempt += 1
      if (lock) await new Promise<void>((resolve) => { setTimeout(resolve, 40 * attempt).unref?.() })
    }
  }
}

function requireRoute(change: { provider?: unknown; model?: unknown }, kind: string): { provider: string; model: string } {
  if (typeof change.provider !== 'string' || change.provider === ''
    || typeof change.model !== 'string' || change.model === '') {
    throw new RemoteError('gateway/bad-request', `${kind} needs a non-empty provider and model`, {})
  }
  return { provider: change.provider, model: change.model }
}

function requireOptionalText(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value === '') {
    throw new RemoteError('gateway/bad-request', `${field} must be a non-empty string when present`, {})
  }
  return value
}

/**
 * Apply every change in order, then return the settings view after the last
 * commit. A change that fails throws; earlier changes stay committed (matching
 * the Settings UI's per-write semantics, and the caller can retry the rest).
 */
export async function applyPeerSettings(
  seam: PeerSettingsSeam,
  llm: PeerSettingsLlm,
  changes: readonly PeerSettingsChange[],
): Promise<PeerSettingsView> {
  for (const change of changes) {
    switch (change.kind) {
      case 'default-model': {
        const route = requireRoute(change, 'default-model')
        const chain = requireOptionalText(change.chain, 'chain')
        const effort = requireOptionalText(change.reasoningEffort, 'reasoningEffort')
        await fencedWrite(seam, DEFAULT_MODEL_NS, () => [
          { op: 'set', path: ['provider'], value: route.provider },
          { op: 'set', path: ['model'], value: route.model },
          chain === undefined ? { op: 'unset', path: ['chain'] } : { op: 'set', path: ['chain'], value: chain },
          effort === undefined
            ? { op: 'unset', path: ['reasoningEffort'] }
            : { op: 'set', path: ['reasoningEffort'], value: effort },
        ])
        break
      }
      case 'persona-route': {
        if (typeof change.persona !== 'string' || !PERSONA_PATTERN.test(change.persona)) {
          throw new RemoteError('gateway/bad-request', 'persona must match [a-z0-9_-]{2,32}', {})
        }
        if (change.clear === true) {
          await fencedWrite(seam, ORCHESTRATION_NS, () => [{ op: 'unset', path: ['personas', change.persona] }])
          break
        }
        const route = requireRoute(change, 'persona-route')
        const chain = requireOptionalText(change.chain, 'chain')
        const effort = requireOptionalText(change.reasoningEffort, 'reasoningEffort')
        await fencedWrite(seam, ORCHESTRATION_NS, () => [{
          op: 'set',
          path: ['personas', change.persona],
          value: {
            provider: route.provider,
            model: route.model,
            ...(chain === undefined ? {} : { chain }),
            ...(effort === undefined ? {} : { reasoningEffort: effort }),
          },
        }])
        break
      }
      case 'provider-enabled': {
        const entry = llm.listConfigurableProviders().find(candidate => candidate.provider === change.provider)
        if (entry === undefined) {
          throw new RemoteError('peer/forbidden', `provider ${JSON.stringify(change.provider)} is not configurable on this host`, {
            reason: 'unknown-provider',
            denied: change.provider,
          })
        }
        if (entry.settingsPath.length === 0) {
          await fencedWrite(seam, entry.settingsNs, () => [
            change.enabled
              ? { op: 'unset', path: ['disabled'] }
              : { op: 'set', path: ['disabled'], value: true },
          ])
          break
        }
        // A profile route lives at `providers.<id>`; removal unsets it and the
        // route can only be re-enabled by configuring a profile again.
        const profile = valueAtPath(seam.describeNamespace(entry.settingsNs)?.value, entry.settingsPath)
        if (change.enabled && profile === undefined) {
          throw new RemoteError('peer/forbidden', 'enabling this provider requires a stored profile; configure it in Settings first', {
            reason: 'provider-profile-required',
            denied: change.provider,
          })
        }
        if (!change.enabled && profile !== undefined) {
          await fencedWrite(seam, entry.settingsNs, () => [{ op: 'unset', path: [...entry.settingsPath] }])
        }
        break
      }
      case 'model-visibility': {
        if (typeof change.provider !== 'string' || change.provider === ''
          || typeof change.model !== 'string' || change.model === '') {
          throw new RemoteError('gateway/bad-request', 'model-visibility needs a non-empty provider and model', {})
        }
        if (typeof change.hidden !== 'boolean') {
          throw new RemoteError('gateway/bad-request', 'model-visibility.hidden must be a boolean', {})
        }
        await fencedWrite(seam, ORCHESTRATION_NS, (view) => {
          const value = isRecord(view?.value) ? view?.value : undefined
          const ui = value !== undefined && isRecord(value['uiPreferences']) ? value['uiPreferences'] : {}
          const hidden = stringListMap(ui['hiddenModels'])
          const shown = stringListMap(ui['shownModels'])
          const current = hidden[change.provider] ?? []
          const currentShown = shown[change.provider] ?? []
          if (change.hidden) {
            hidden[change.provider] = [...new Set([...current, change.model])]
            shown[change.provider] = currentShown.filter(model => model !== change.model)
          } else {
            hidden[change.provider] = current.filter(model => model !== change.model)
            shown[change.provider] = [...new Set([...currentShown, change.model])]
          }
          return [
            { op: 'set', path: ['uiPreferences', 'hiddenModels', change.provider], value: hidden[change.provider] },
            { op: 'set', path: ['uiPreferences', 'shownModels', change.provider], value: shown[change.provider] },
          ]
        })
        break
      }
      default: {
        const never: never = change
        throw new RemoteError('gateway/bad-request', `unknown settings change ${JSON.stringify((never as { kind?: unknown }).kind)}`, {})
      }
    }
  }
  return readPeerSettings(seam, llm)
}
