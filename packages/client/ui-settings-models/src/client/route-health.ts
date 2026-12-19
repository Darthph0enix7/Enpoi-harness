/**
 * Shared route-health status for the Model groups row.
 *
 * The LLM runtime owns the process-local cooldown ledger and publishes it as
 * the `llm/route-health` settings artifact; this module reads that derived
 * artifact (never settings data, never a raw chains map) and exposes a small
 * snapshot store for React. An absent or unreachable artifact answers an empty
 * view so every member renders as ready.
 */
import { useEffect, useSyncExternalStore } from 'react'

/** Artifact key the model-chains plugin publishes the shared ledger under. */
export const ROUTE_HEALTH_ARTIFACT_KEY = 'llm/route-health'

/** One cooling route as the artifact reports it. */
export interface RouteHealthMemberStatus {
  readonly provider: string
  readonly model: string
  readonly class?: string
  readonly reason?: string
  readonly failures?: number
  readonly code?: string
  readonly coolingUntil: number
}

let rows: readonly RouteHealthMemberStatus[] = []
let revision: number | undefined
let inflight: Promise<void> | undefined
let loaded = false
let primed = false
let lastSerialized: string | undefined
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // One broken subscriber must not starve the others.
    }
  }
}

function parse(value: unknown): readonly RouteHealthMemberStatus[] {
  if (!Array.isArray(value)) return []
  const out: RouteHealthMemberStatus[] = []
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object') continue
    const row = entry as Record<string, unknown>
    if (typeof row['provider'] !== 'string' || typeof row['model'] !== 'string') continue
    if (typeof row['coolingUntil'] !== 'number' || !Number.isFinite(row['coolingUntil'])) continue
    out.push({
      provider: row['provider'],
      model: row['model'],
      ...(typeof row['class'] === 'string' ? { class: row['class'] } : {}),
      ...(typeof row['reason'] === 'string' ? { reason: row['reason'] } : {}),
      ...(typeof row['failures'] === 'number' ? { failures: row['failures'] } : {}),
      ...(typeof row['code'] === 'string' ? { code: row['code'] } : {}),
      coolingUntil: row['coolingUntil'],
    })
  }
  return out
}

function publish(next: readonly RouteHealthMemberStatus[]): void {
  const serialized = JSON.stringify(next)
  if (serialized === lastSerialized) {
    loaded = true
    return
  }
  rows = next
  loaded = true
  primed = true
  lastSerialized = serialized
  notify()
}

async function readArtifact(): Promise<{ changed: boolean; value?: unknown } | 'unavailable'> {
  try {
    const res = await fetch('/api/settings.describeArtifact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'settings.describeArtifact',
        rpcId: 'route-health-artifact',
        payload: {
          args: {
            key: ROUTE_HEALTH_ARTIFACT_KEY,
            ...revision === undefined ? {} : { knownRevision: revision },
          },
        },
      }),
    })
    if (!res.ok) return 'unavailable'
    const json: unknown = await res.json()
    const result = (json as { result?: { ok?: unknown; value?: unknown } } | null)?.result
    if (result?.ok !== true || result.value === null || typeof result.value !== 'object') return 'unavailable'
    const read = result.value as { revision?: unknown; changed?: unknown; value?: unknown }
    if (typeof read.revision !== 'number' || typeof read.changed !== 'boolean') return 'unavailable'
    revision = read.revision
    return { changed: read.changed, ...read.changed ? { value: read.value } : {} }
  } catch {
    return 'unavailable'
  }
}

/** Re-read the shared route-health artifact. */
export function refreshRouteHealth(): Promise<void> {
  if (inflight !== undefined) return inflight
  const operation = readArtifact()
    .then((artifact) => {
      if (artifact === 'unavailable') return
      if (artifact.changed) publish(parse(artifact.value))
    })
    .catch(() => {
      // Keep the last status view; the artifact is advisory.
    })
    .finally(() => {
      inflight = undefined
    })
  inflight = operation
  return operation
}

/** Current status snapshot (stable reference between publications). */
export function getRouteHealthSnapshot(): readonly RouteHealthMemberStatus[] {
  if (!primed) {
    primed = true
    if (!loaded) rows = []
  }
  return rows
}

/** Subscribe to status publications. */
export function subscribeRouteHealth(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Look up one member's cooldown record, if it is cooling. */
export function coolingStatusFor(
  entries: readonly RouteHealthMemberStatus[],
  provider: string,
  model: string,
  now: number = Date.now(),
): RouteHealthMemberStatus | undefined {
  return entries.find(entry =>
    entry.provider === provider && entry.model === model && entry.coolingUntil > now)
}

/** Refresh on mount and at a bounded interval while a status surface is open. */
export function useRouteHealth(): readonly RouteHealthMemberStatus[] {
  const snapshot = useSyncExternalStore(subscribeRouteHealth, getRouteHealthSnapshot)
  useEffect(() => {
    void refreshRouteHealth()
    const timer = setInterval(() => { void refreshRouteHealth() }, 15_000)
    return () => { clearInterval(timer) }
  }, [])
  return snapshot
}
