/**
 * enpoi-update-check — catalog consumption and the install identity
 * (docs/plan/ui-update-manifest.md P2).
 *
 * Decorator-free and dependency-light so the profile vitest pipeline can test
 * every decision: the version comparator, catalog validation, the fetch, and
 * the install-state read. Nothing here ever throws through a caller that did
 * not ask for it — the fetch is the only I/O and its errors are the caller's
 * to handle.
 *
 * @module dsh-enpoi-update-check/catalog
 */

import { readFileSync, readlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import { installStatePath } from '@deepseek-ai/dsh-home-paths'

/** Catalog schema this plugin understands. */
export const CATALOG_SCHEMA_VERSION = 1

/**
 * Catalog fetch base. The file is maintained by harness-release.yml on the
 * `catalog` branch as `<channel>.json` at the branch root, so the raw URL is
 * `.../catalog/<channel>.json`:
 *   https://raw.githubusercontent.com/Darthph0enix7/Enpoi-harness/catalog/stable.json
 *   https://raw.githubusercontent.com/Darthph0enix7/Enpoi-harness/catalog/beta.json
 */
export const CATALOG_RAW_BASE_URL = 'https://raw.githubusercontent.com/Darthph0enix7/Enpoi-harness/catalog'

/** Fetch timeout for one catalog check; no retries beyond the next interval. */
export const CATALOG_FETCH_TIMEOUT_MS = 15_000

/** One release entry as the generator writes it. */
export interface CatalogEntry {
  /** Release tag without the leading `v` (e.g. `0.1.7-enpoi.2.84`). */
  readonly version: string
  /** Short commit prefix the release tag points at. */
  readonly commit: string
  /** Tag date, ISO 8601. */
  readonly releasedAt: string
  /** Commit subjects between the previous release and this one. */
  readonly notes: string[]
}

/** This install's recorded identity (`install-state.json`). */
export interface InstallIdentity {
  /** `stable` unless install-state records `beta`. */
  readonly channel: string
  /** Installed version; empty when the state file and fallback are unreadable. */
  readonly version: string
  /** Installed commit prefix; empty when unrecorded. */
  readonly commit: string
}

/** The catalog URL for one channel under `baseUrl` (a self-hosted mirror or a test feed). */
export function catalogUrl(channel: string, baseUrl: string = CATALOG_RAW_BASE_URL): string {
  return `${baseUrl.replace(/\/$/, '')}/${channel === 'beta' ? 'beta' : 'stable'}.json`
}

/**
 * Compare two release versions segment by segment; numeric segments compare
 * numerically, so `0.1.7-enpoi.2.9 < 0.1.7-enpoi.2.10` and a missing trailing
 * segment is older (`0.1.7-enpoi.2 < 0.1.7-enpoi.2.81`).
 *
 * Semver build metadata (`+…`, the source build's `+g<short sha>` stamp) is
 * ignored, never a separator: `0.1.7-enpoi.2+gbb12abc` equals
 * `0.1.7-enpoi.2` and is older than `0.1.7-enpoi.2.92`. The check still
 * compares commits first; this comparator decides a differing commit.
 *
 * @param left - version text, with or without a leading `v`.
 * @param right - version text, with or without a leading `v`.
 * @returns -1/0/1, or null when either side is not comparable (empty, no
 *   alphanumeric-segment shape, or a numeric/text kind mismatch at one index).
 */
/** Shortest commit prefix considered a safe identity match. */
export const MIN_COMMIT_PREFIX = 7

/**
 * Whether two commit stamps name the same revision. Both sides must be
 * hex-ish and at least {@link MIN_COMMIT_PREFIX} characters; the shorter may
 * be a prefix of the longer (short vs full sha), otherwise they are equal.
 * An empty or malformed side never matches — callers then fall back to the
 * version-string comparison.
 *
 * @param left - one commit stamp (installed or catalog).
 * @param right - the other commit stamp.
 * @returns true when both name the same revision.
 */
export function commitsMatch(left: string, right: string): boolean {
  const a = left.trim().toLowerCase()
  const b = right.trim().toLowerCase()
  if (a.length < MIN_COMMIT_PREFIX || b.length < MIN_COMMIT_PREFIX) return false
  if (!/^[0-9a-f]+$/.test(a) || !/^[0-9a-f]+$/.test(b)) return false
  return a.startsWith(b) || b.startsWith(a)
}

export function compareVersions(left: string, right: string): number | null {
  const leftTokens = versionTokens(left)
  const rightTokens = versionTokens(right)
  if (leftTokens === null || rightTokens === null) return null
  const length = Math.max(leftTokens.length, rightTokens.length)
  for (let index = 0; index < length; index++) {
    const a = leftTokens[index]
    const b = rightTokens[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    if (typeof a === 'number' && typeof b === 'number') {
      if (a !== b) return a < b ? -1 : 1
      continue
    }
    if (typeof a === 'string' && typeof b === 'string') {
      if (a !== b) return a < b ? -1 : 1
      continue
    }
    // A numeric segment on one side and a text segment on the other is not a
    // version pair this comparator can order.
    return null
  }
  return 0
}

/** Split a version into comparable numeric/text segments, or null when unusable. */
function versionTokens(version: unknown): (number | string)[] | null {
  if (typeof version !== 'string') return null
  // Build metadata is stripped before tokenizing so the source build's
  // `base+g<short sha>` stamp compares on its base (the qualifier never
  // separates into segments that cannot be ordered).
  const text = version.trim().replace(/^v/i, '').replace(/\+.*$/, '')
  if (text === '' || text.length > 128) return null
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(text)) return null
  const segments = text.split(/[._-]+/)
  if (!segments.some(segment => /^[0-9]+$/.test(segment))) return null
  return segments.map(segment => (/^[0-9]+$/.test(segment) ? Number(segment) : segment))
}

/** Whether a parsed JSON value looks like one catalog entry. */
function isCatalogEntry(value: unknown): value is CatalogEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  if (typeof entry.version !== 'string' || entry.version === '') return false
  if (typeof entry.commit !== 'string' || typeof entry.releasedAt !== 'string') return false
  if (!Array.isArray(entry.notes) || !entry.notes.every(note => typeof note === 'string')) return false
  return true
}

/**
 * Validate a fetched catalog document for `channel`.
 *
 * @param value - parsed JSON value.
 * @param channel - channel the document must declare.
 * @returns the release entries (possibly empty), or null when the document is
 *   malformed: wrong schema version, wrong channel, missing `releases`, or no
 *   valid entry.
 */
export function parseCatalogDocument(value: unknown, channel: string): CatalogEntry[] | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const document = value as Record<string, unknown>
  if (document.schemaVersion !== CATALOG_SCHEMA_VERSION) return null
  if (document.channel !== channel) return null
  if (!Array.isArray(document.releases)) return null
  const releases = document.releases.filter(isCatalogEntry)
  return releases.length === 0 ? null : releases
}

/**
 * Fetch and validate the catalog for `channel`.
 *
 * @param channel - install channel (`stable` or `beta`).
 * @param fetchImpl - fetch implementation (tests inject a stub).
 * @param baseUrl - catalog base; a deployment mirror or a loopback test feed.
 * @returns the release entries, newest first.
 * @throws Error on a transport failure, non-2xx response, or malformed body.
 */
export async function fetchCatalog(
  channel: string,
  fetchImpl: typeof fetch = fetch,
  baseUrl: string = CATALOG_RAW_BASE_URL,
): Promise<CatalogEntry[]> {
  const url = `${catalogUrl(channel, baseUrl)}?t=${Date.now()}`
  const response = await fetchImpl(url, {
    headers: {
      accept: 'application/json',
      'cache-control': 'no-cache, no-store',
    },
    signal: AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`catalog fetch failed: HTTP ${response.status}`)
  const text = await response.text()
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch {
    throw new Error('catalog fetch failed: invalid JSON')
  }
  const entries = parseCatalogDocument(document, channel)
  if (entries === null) throw new Error('catalog fetch failed: malformed document')
  return entries
}

/** Read `version` from a package.json file, or null when unreadable. */
function readPackageVersion(file: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }
    return typeof manifest.version === 'string' && manifest.version !== '' ? manifest.version : null
  } catch {
    return null
  }
}

/** Read one `.dsh-install-complete` marker's version and commit, or null. */
function readInstallMarker(file: string): { version: string | null; commit: string | null } | null {
  try {
    const marker = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown; commit?: unknown }
    return {
      version: typeof marker.version === 'string' && marker.version !== '' ? marker.version : null,
      commit: typeof marker.commit === 'string' && marker.commit !== '' ? marker.commit : null,
    }
  } catch {
    return null
  }
}

/**
 * The active tree's identity per the installer's own rule: the
 * `harness/current` symlink names the tree, and its marker (when consistent
 * with that directory name) is the release version. A source build appends a
 * `-<suffix>` to the directory while its marker records the base version.
 *
 * `install-state.json` is a record, not the truth: an update that switched the
 * symlink but could not rewrite the state (or a hand-installed tree) would
 * otherwise make the UI report a much older version as "currently installed".
 */
function readActiveTree(prefix: string, homeDir: string): { version: string; commit: string } | null {
  for (const base of prefix === homeDir ? [prefix] : [prefix, homeDir]) {
    let dir = ''
    try {
      dir = basename(readlinkSync(join(base, 'harness', 'current')))
    } catch {
      continue
    }
    if (dir === '' || dir === '.' || dir === '/') continue
    const marker = readInstallMarker(join(base, 'harness', dir, '.dsh-install-complete'))
    // A marker whose version does not name this tree belongs to a different
    // release (a half-applied update). Neither its version nor its commit is
    // trustworthy, so the tree name wins and the commit is unknown — never the
    // other release's commit.
    const consistent = marker !== null && marker.version !== null
      && (dir === marker.version || dir.startsWith(`${marker.version}-`))
    const version = consistent ? (marker as { version: string }).version : dir
    return { version, commit: consistent ? (marker?.commit ?? '') : '' }
  }
  return null
}

/**
 * Read this install's identity from the active harness tree, falling back to
 * `$DSH_HOME/harness/install-state.json`.
 *
 * The installer treats the `harness/current` symlink as the truth and heals a
 * stale state file to it; the UI mirrors that rule here. Only when no symlink
 * is readable does the recorded (or package.json) version win, so a state file
 * left behind by an older release can never label the current install with a
 * previous version.
 *
 * @param homeDir - harness home (resolved `$DSH_HOME`).
 * @returns the identity; fields are empty strings when nothing is readable.
 */
export function readInstallIdentity(homeDir: string): InstallIdentity {
  let state: Record<string, unknown> = {}
  try {
    state = JSON.parse(readFileSync(installStatePath(homeDir), 'utf8')) as Record<string, unknown>
  } catch {
    state = {}
  }
  const channel = state.channel === 'beta' ? 'beta' : 'stable'
  const recorded = typeof state.version === 'string' && state.version !== '' ? state.version : null
  const recordedCommit = typeof state.commit === 'string' && state.commit !== '' ? state.commit : ''
  const prefix = typeof state.prefix === 'string' && state.prefix !== '' ? state.prefix : homeDir
  const active = readActiveTree(prefix, homeDir)
  const version = active?.version
    ?? recorded
    ?? readPackageVersion(join(prefix, 'harness', 'current', 'package.json'))
    ?? readPackageVersion(join(homeDir, 'harness', 'current', 'package.json'))
    ?? ''
  return {
    channel,
    version,
    // The active tree is authoritative for its commit too. When it exists but
    // its marker was inconsistent the commit is unknown (''); a recorded commit
    // from install-state.json would name a different release and must not leak.
    commit: active !== null ? active.commit : recordedCommit,
  }
}
