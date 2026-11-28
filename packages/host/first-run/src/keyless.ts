/**
 * Live resolution of the shipped keyless default model.
 *
 * A provider's free catalogue changes without notice: the id a release shipped
 * as its first-run default can be retired weeks later, leaving a fresh install
 * pointing at a model the gateway answers 404 for. This module asks the same
 * `GET {baseURL}/models` listing the provider-sync plugin discovers with,
 * selects a tools-capable free model by an explicit rule, and remembers the
 * answer in `$DSH_HOME/cache/keyless-default.json`. No live answer (offline,
 * refused listing, no eligible model) falls back to the last cached choice and
 * then to the shipped constant, so boot never fails for lack of network.
 *
 * Selection rule, in order:
 *   1. the configured ordered preference list (first id that is present,
 *      free, and tools-capable);
 *   2. otherwise the eligible candidate with the widest context window, then
 *      the largest output budget, then the lexical id.
 * Router ids (`kilo-auto/*`, `openrouter/*`) are excluded: they rotate a
 * request to an arbitrary model and have answered with empty content.
 *
 * @module @deepseek-ai/dsh-host-first-run/keyless
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { dshCachePath } from '@deepseek-ai/dsh-home-paths'

/** Cache format version; a file stamped otherwise is ignored, never guessed at. */
export const KEYLESS_CACHE_VERSION = 1
/** Cache filename under the Harness home's `cache` directory. */
export const KEYLESS_CACHE_FILE = 'keyless-default.json'
/** Smallest context window a selectable default must advertise. */
export const KEYLESS_MIN_CONTEXT = 65_536
/** Router ids rotate to an arbitrary model; never a stable session default. */
const ROUTER_PREFIXES = ['kilo-auto/', 'openrouter/'] as const

/** One model row as an OpenAI-compatible listing answers it. */
export interface KeylessCatalogModel {
  readonly id?: unknown
  readonly name?: unknown
  readonly isFree?: unknown
  readonly gated?: unknown
  readonly context_length?: unknown
  readonly contextWindow?: unknown
  readonly supported_parameters?: unknown
  readonly tools?: unknown
  readonly pricing?: { readonly prompt?: unknown; readonly completion?: unknown } | undefined
  readonly top_provider?: { readonly max_completion_tokens?: unknown } | undefined
  readonly maxTokens?: unknown
}

/** The resolved keyless default and where it came from. */
export interface KeylessDefault {
  /** Provider-owned model id to write into the seeded route. */
  readonly model: string
  /** Display name the listing disclosed, when one was. */
  readonly name?: string
  /** How this answer was reached, for the boot log. */
  readonly source: 'preference' | 'catalog' | 'cache' | 'fallback'
  /** Unix epoch milliseconds of the listing that produced it, when one did. */
  readonly fetchedAt?: number
  /** Why a non-live answer was used, when it was. */
  readonly reason?: string
  /** Every id the live listing advertised, when one was read. */
  readonly catalogIds?: readonly string[]
}

/** Persisted shape read back on a later boot. */
interface KeylessCacheFile {
  readonly version: number
  readonly baseURL?: string
  readonly model: string
  readonly name?: string
  readonly fetchedAt: number
}

/** Whether a listing row is a zero-priced model. */
function isFree(row: KeylessCatalogModel): boolean {
  if (row.isFree === true) return true
  const pricing = row.pricing
  return pricing !== undefined && String(pricing.prompt) === '0' && String(pricing.completion) === '0'
}

/** Whether a listing row advertises tool calling. */
function hasTools(row: KeylessCatalogModel): boolean {
  if (row.tools === true) return true
  return Array.isArray(row.supported_parameters) && row.supported_parameters.includes('tools')
}

/** Read a numeric field without trusting its type. */
function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Context window a row advertises, whichever spelling it used. */
function contextWindowOf(row: KeylessCatalogModel): number | undefined {
  return numberOf(row.context_length) ?? numberOf(row.contextWindow)
}

/** Output budget a row advertises, when it discloses one. */
function maxTokensOf(row: KeylessCatalogModel): number | undefined {
  return numberOf(row.top_provider?.max_completion_tokens) ?? numberOf(row.maxTokens)
}

/** Whether a row is eligible as a stable session default. */
function eligible(row: KeylessCatalogModel): boolean {
  const id = typeof row.id === 'string' ? row.id : ''
  if (id === '' || row.gated === true || !isFree(row) || !hasTools(row)) return false
  if (ROUTER_PREFIXES.some(prefix => id.startsWith(prefix))) return false
  const context = contextWindowOf(row)
  return context === undefined || context >= KEYLESS_MIN_CONTEXT
}

/**
 * Select the best tools-capable free model from one listing.
 * @param models - rows as the provider listing answered them.
 * @param preference - ordered ids to prefer; the first eligible match wins.
 * @returns the chosen id and its disclosed name, or undefined when nothing qualifies.
 */
export function selectKeylessFreeModel(
  models: readonly KeylessCatalogModel[],
  preference: readonly string[] = [],
): { id: string; name?: string } | undefined {
  const candidates = models.filter(eligible)
  for (const id of preference) {
    const match = candidates.find(candidate => candidate.id === id)
    if (match !== undefined) {
      return {
        id,
        ...typeof match.name === 'string' && match.name !== '' ? { name: match.name } : {},
      }
    }
  }
  const best = [...candidates].sort((left, right) => {
    const context = (contextWindowOf(right) ?? 0) - (contextWindowOf(left) ?? 0)
    if (context !== 0) return context
    const tokens = (maxTokensOf(right) ?? 0) - (maxTokensOf(left) ?? 0)
    if (tokens !== 0) return tokens
    return String(left.id).localeCompare(String(right.id))
  })[0]
  if (best === undefined) return undefined
  return {
    id: String(best.id),
    ...typeof best.name === 'string' && best.name !== '' ? { name: best.name } : {},
  }
}

/** Extract the model array from the accepted listing envelopes. */
function rowsOf(payload: unknown): KeylessCatalogModel[] {
  if (Array.isArray(payload)) return payload as KeylessCatalogModel[]
  if (typeof payload !== 'object' || payload === null) return []
  const record = payload as Record<string, unknown>
  const rows = record.data ?? record.models
  return Array.isArray(rows) ? rows as KeylessCatalogModel[] : []
}

/** Absolute cache path for this Harness home. */
export function keylessDefaultCachePath(): string {
  return dshCachePath(KEYLESS_CACHE_FILE)
}

/**
 * Read the last resolved keyless default, ignoring an absent, malformed, or
 * foreign-route cache.
 * @param baseURL - route the cached answer must belong to.
 * @returns the cached model, or undefined.
 */
export function readKeylessDefaultCache(baseURL: string): KeylessDefault | undefined {
  try {
    const parsed = JSON.parse(readFileSync(keylessDefaultCachePath(), 'utf8')) as KeylessCacheFile
    if (parsed.version !== KEYLESS_CACHE_VERSION || typeof parsed.model !== 'string' || parsed.model === '') return undefined
    if (parsed.baseURL !== undefined && parsed.baseURL !== baseURL) return undefined
    return {
      model: parsed.model,
      ...typeof parsed.name === 'string' && parsed.name !== '' ? { name: parsed.name } : {},
      source: 'cache',
      ...typeof parsed.fetchedAt === 'number' ? { fetchedAt: parsed.fetchedAt } : {},
    }
  } catch {
    return undefined
  }
}

/** Write the resolved answer; a failed cache write never blocks boot. */
function writeCache(baseURL: string, resolved: KeylessDefault, logger?: { warn: (message: string, ...args: unknown[]) => void }): void {
  try {
    const path = keylessDefaultCachePath()
    mkdirSync(dirname(path), { recursive: true })
    const file: KeylessCacheFile = {
      version: KEYLESS_CACHE_VERSION,
      baseURL,
      model: resolved.model,
      ...resolved.name === undefined ? {} : { name: resolved.name },
      fetchedAt: resolved.fetchedAt ?? Date.now(),
    }
    writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`)
  } catch (error: unknown) {
    logger?.warn('first-run: could not cache the resolved keyless default:', error)
  }
}

/** Fetch options that tests override to avoid the network. */
export interface KeylessResolveOptions {
  /** Route endpoint the listing lives under. */
  readonly baseURL: string
  /** Ordered ids to prefer before the structural rule. */
  readonly preference?: readonly string[]
  /** Offline fallback when no listing and no cache answer the question. */
  readonly fallback: { readonly model: string; readonly name?: string }
  /** Wall-clock budget for the listing request; defaults to 10000 ms. */
  readonly timeoutMs?: number
  /** Listing fetcher; defaults to global `fetch`. */
  readonly fetchImpl?: typeof fetch
  /** Logger for a non-fatal fallback or cache failure. */
  readonly logger?: { warn: (message: string, ...args: unknown[]) => void }
}

/**
 * Resolve the keyless default from the provider's live catalogue.
 * Never throws: an unreachable or unreadable listing falls back to the cache,
 * then to the shipped constant.
 * @param options - route, preference list, fallback, and optional test seams.
 * @returns the resolved model, its name, and how it was chosen.
 */
export async function resolveKeylessDefault(options: KeylessResolveOptions): Promise<KeylessDefault> {
  const baseURL = options.baseURL.replace(/\/+$/u, '')
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  let reason: string | undefined
  try {
    const response = await fetchImpl(`${baseURL}/models`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    })
    if (!response.ok) {
      reason = `the model listing answered HTTP ${String(response.status)}`
    } else {
      const rows = rowsOf(await response.json())
      const selected = selectKeylessFreeModel(rows, options.preference ?? [])
      if (selected === undefined) {
        reason = 'the model listing advertised no eligible tools-capable free model'
      } else {
        const resolved: KeylessDefault = {
          model: selected.id,
          ...selected.name === undefined ? {} : { name: selected.name },
          source: (options.preference ?? []).includes(selected.id) ? 'preference' : 'catalog',
          fetchedAt: Date.now(),
          catalogIds: rows.flatMap(row => typeof row.id === 'string' ? [row.id] : []),
        }
        writeCache(baseURL, resolved, options.logger)
        return resolved
      }
    }
  } catch (error: unknown) {
    reason = error instanceof Error ? error.message : String(error)
  }
  const cached = readKeylessDefaultCache(baseURL)
  if (cached !== undefined) return { ...cached, reason }
  return {
    model: options.fallback.model,
    ...options.fallback.name === undefined ? {} : { name: options.fallback.name },
    source: 'fallback',
    reason,
  }
}
