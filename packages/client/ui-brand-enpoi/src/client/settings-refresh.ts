/**
 * Coalesced `enpoi-orchestration` settings reads shared by this package's
 * settings-backed caches (persona, params, permissions, roles, capabilities).
 *
 * Every store reads through {@link readEnpoiNamespace}: one in-flight
 * `settings.describe` is shared by all concurrent callers, so several stores
 * re-reading in the same tick produce exactly one request. The triggers that
 * can miss a pushed `settings/document-updated` — a transport reconnect, the
 * tab becoming visible, a view mounting on a stale cache — call
 * {@link requestSettingsRefresh}, whose short debounce folds a burst into one
 * fan-out over the registered stores. A read that answers the revision the
 * last apply already saw changes nothing, and the stores skip their notify.
 */

/** One describe view of the enpoi-orchestration namespace, structural subset. */
export interface EnpoiNamespaceView {
  ns?: string
  /** Monotonic revision the namespace was read at; the whole-document fence. */
  revision?: number
  value?: Record<string, unknown>
  user?: Record<string, unknown>
}

/**
 * Why the last namespace read ended as it did: `missing` means the gateway
 * answered and this profile mounts no enpoi-orchestration namespace at all —
 * a different repair than an unreachable transport.
 */
export type EnpoiNamespacePresence = 'unknown' | 'present' | 'missing' | 'unreachable'

/** One registered store re-read the triggers fan out to. */
export type SettingsRefreshApplier = () => void | Promise<void>

/**
 * Adoption fence for one store's `settings.describe` answers.
 *
 * A describe carries the revision its document was read at, but a read ISSUED
 * before a later answer was adopted can still resolve after it — the pushed
 * read that joins a coalesced in-flight describe started before the write's own
 * post-write read. Such an answer is stale even when it reports the same
 * revision (a namespace revision is derived from the composed content, so
 * revision reuse and composed-value timing can pair a stale value with an
 * adopted number). The fence stamps every read with the adoption epoch it was
 * issued under and drops any answer older than, or at, the adopted revision
 * that predates that adoption.
 */
export interface DescribeFence {
  /** Capture the adoption epoch before issuing a describe. */
  issue(): number
  /**
   * Whether one answer may be applied: newer than the adopted revision, or at
   * it and issued after that adoption.
   * @param token - the value {@link issue} returned for this read.
   * @param revision - the revision the describe answered, when it named one.
   * @returns whether the answer is current enough to adopt.
   */
  accepts(token: number, revision: number | undefined): boolean
  /** Adopt one applied revision; every read issued earlier becomes stale. */
  adopt(revision: number | undefined): void
  /** The adopted revision (`-1` before the first adoption). */
  readonly revision: number
}

/** One store's adoption fence; see {@link DescribeFence}. */
export function createDescribeFence(): DescribeFence {
  let adopted = -1
  let epoch = 0
  return {
    issue: () => epoch,
    accepts: (token, revision) => {
      // A nameless answer is trusted as-is; it cannot be compared.
      if (revision === undefined) return true
      if (revision < adopted) return false
      return !(revision === adopted && token !== epoch)
    },
    adopt: (revision) => {
      // A nameless answer does not advance the adopted revision, so it must not
      // invalidate concurrent reads that do name one.
      if (revision === undefined) return
      adopted = revision
      epoch += 1
    },
    get revision() { return adopted },
  }
}

/** Trigger-burst debounce: a reconnect and a visibility flip fold into one read. */
const TRIGGER_DEBOUNCE_MS = 50

/** `document.visibilitychange` re-reads at most once per this window. */
const VISIBILITY_THROTTLE_MS = 2_000

/** A view mounting sooner than this after the last successful read reuses the cache. */
export const SETTINGS_MOUNT_STALE_MS = 2_000

let readSeq = 0
/** Monotonic generation so a superseded read cannot clear a fresh in-flight read. */
let readGeneration = 0
let inFlight: Promise<readonly EnpoiNamespaceView[] | undefined> | undefined
let inFlightEnpoi: Promise<EnpoiNamespaceView | undefined> | undefined
let lastSuccessAt = 0
let debounceTimer: ReturnType<typeof setTimeout> | undefined
let lastVisibleAt = 0
const appliers = new Map<string, SettingsRefreshApplier>()
let presence: EnpoiNamespacePresence = 'unknown'
/**
 * Set while a trigger fan-out is starting: the shared describe cache may hold
 * the document from before the pushed commit, so the fan-out's first read must
 * go to the wire even inside the short cache window.
 */
let pendingFresh = false

/** Consume the pending trigger freshness, combining it with an explicit `fresh`. */
function takeFresh(explicit: boolean): boolean {
  const fresh = explicit || pendingFresh
  pendingFresh = false
  return fresh
}

/** Adopt one namespaces answer: present, missing from this profile, or unusable. */
function adoptNamespaces(namespaces: unknown): readonly EnpoiNamespaceView[] | undefined {
  if (!Array.isArray(namespaces)) {
    presence = 'unreachable'
    return undefined
  }
  const rows = namespaces as EnpoiNamespaceView[]
  presence = rows.some(row => row.ns === 'enpoi-orchestration') ? 'present' : 'missing'
  return rows
}

/** Read every namespace through the live gateway, preferring the wire root's shared coalesced describe. */
async function describeAllNamespaces(options: { fresh?: boolean } = {}): Promise<readonly EnpoiNamespaceView[] | undefined> {
  readSeq += 1
  try {
    const shared = (globalThis as { __dshSettingsDescribe?: unknown }).__dshSettingsDescribe
    if (typeof shared === 'function') {
      const value = await (shared as (options?: { fresh?: boolean }) => Promise<{ namespaces?: readonly unknown[] } | undefined>)(
        options.fresh === true ? { fresh: true } : undefined,
      )
      return adoptNamespaces(value?.namespaces)
    }
    const res = await fetch('/api/settings.describe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'settings.describe',
        rpcId: `enpoi-describe-${readSeq}`,
        payload: { args: {} },
      }),
    })
    if (!res.ok) {
      presence = 'unreachable'
      return undefined
    }
    const json: unknown = await res.json()
    const namespaces = (json as { result?: { value?: { namespaces?: unknown } } })?.result?.value?.namespaces
    return adoptNamespaces(namespaces)
  } catch {
    // A transport failure names itself: the presence flips to unreachable.
    presence = 'unreachable'
    return undefined
  }
}

/**
 * Why the last read ended without a view (or with one).
 * @returns the presence the settings surfaces render their absence copy from.
 */
export function getEnpoiNamespacePresence(): EnpoiNamespacePresence {
  return presence
}

/**
 * Read every described namespace, sharing one in-flight request with every
 * concurrent caller. A failed or malformed answer resolves `undefined`; the
 * stores keep their last snapshot.
 *
 * `fresh` starts a new read even when an earlier one is still in flight. That
 * matters after a committed write: a describe started BEFORE the mutation
 * carries the pre-write revision, and joining it would hand the caller the
 * stale document it just replaced. A generation token keeps the superseded
 * read's `finally` from clearing the fresh one.
 * @param options - `fresh` bypasses (but does not cancel) an in-flight read.
 * @returns every namespace view, or undefined when the gateway could not answer.
 */
export function readSettingsNamespaces(options: { fresh?: boolean } = {}): Promise<readonly EnpoiNamespaceView[] | undefined> {
  const fresh = takeFresh(options.fresh === true)
  if (fresh) inFlight = undefined
  if (inFlight === undefined) {
    readGeneration += 1
    const generation = readGeneration
    inFlight = describeAllNamespaces(fresh ? { fresh: true } : {})
      .then((views) => {
        if (views !== undefined) lastSuccessAt = Date.now()
        return views
      })
      .finally(() => {
        // A newer fresh read owns the slot; do not clear its in-flight promise.
        if (generation === readGeneration) inFlight = undefined
      })
  }
  return inFlight
}

/**
 * Read one namespace from the shared coalesced describe.
 * @param ns - namespace id (the loader entry id).
 * @returns the namespace view, or undefined when it is not served.
 */
export async function readSettingsNamespace(ns: string): Promise<EnpoiNamespaceView | undefined> {
  const views = await readSettingsNamespaces()
  return views?.find(view => view.ns === ns)
}

/**
 * Read the enpoi-orchestration namespace, sharing one in-flight request with
 * every concurrent caller. The returned promise keeps that shared identity so
 * a coalesced caller can assert one wire read. A failed or malformed answer
 * resolves `undefined`; the stores keep their last snapshot.
 * @returns the enpoi-orchestration namespace view, or undefined.
 */
export function readEnpoiNamespace(options: { fresh?: boolean } = {}): Promise<EnpoiNamespaceView | undefined> {
  const fresh = takeFresh(options.fresh === true)
  if (fresh) inFlightEnpoi = undefined
  if (inFlightEnpoi === undefined) {
    inFlightEnpoi = readSettingsNamespaces(fresh ? { fresh: true } : {})
      .then(views => views?.find(view => view.ns === 'enpoi-orchestration'))
      .finally(() => {
        inFlightEnpoi = undefined
      })
  }
  return inFlightEnpoi
}

/**
 * Register one store's re-read under a stable key; a later registration for
 * the same key replaces the earlier one.
 * @param key - stable store name.
 * @param applier - the store's re-read.
 * @returns unregister function; it clears the row only while it still owns it.
 */
export function registerSettingsRefresh(key: string, applier: SettingsRefreshApplier): () => void {
  appliers.set(key, applier)
  return () => {
    if (appliers.get(key) === applier) appliers.delete(key)
  }
}

/**
 * Fan one re-read out to every registered store (they share the in-flight
 * describe). The fan-out reads the wire: a push, reconnect, or visibility
 * trigger means the shared short-lived describe cache may predate the change.
 */
async function refreshRegisteredStores(): Promise<void> {
  const pending: Array<void | Promise<void>> = []
  pendingFresh = true
  for (const applier of appliers.values()) pending.push(applier())
  // Every applier starts its read synchronously; clear the flag so an
  // unrelated later caller is not forced past its cache.
  pendingFresh = false
  await Promise.all(pending)
}

/**
 * Schedule one debounced re-read of every registered store. A burst of
 * triggers folds into one fan-out; the fan-out always reads, even when some
 * other store's read landed first — that read is not this fan-out's, and
 * swallowing the trigger would leave the other stores on their stale snapshot.
 */
export function requestSettingsRefresh(): void {
  if (debounceTimer !== undefined) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debounceTimer = undefined
    void refreshRegisteredStores()
  }, TRIGGER_DEBOUNCE_MS)
}

/**
 * The transport generation reset (live wiring: `ctx.on('connection/reset', …)`):
 * a page that reconnected may have missed pushes while the socket was down.
 */
export function handleSettingsReconnect(): void {
  requestSettingsRefresh()
}

/**
 * `document.visibilitychange`: a tab that becomes visible may have missed
 * pushes while backgrounded. Throttled so focus churn cannot storm the host.
 */
export function handleSettingsVisibility(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
  const now = Date.now()
  if (now - lastVisibleAt < VISIBILITY_THROTTLE_MS) return
  lastVisibleAt = now
  requestSettingsRefresh()
}

/**
 * Attach the tab re-activation trigger to the document.
 * @returns disposer that removes the listener.
 */
export function installSettingsVisibilityListener(): () => void {
  if (typeof document === 'undefined') return () => {}
  const listener = (): void => { handleSettingsVisibility() }
  document.addEventListener('visibilitychange', listener)
  return () => { document.removeEventListener('visibilitychange', listener) }
}

/**
 * Whether a read succeeded within the last `maxAgeMs`.
 * @param maxAgeMs - the freshness window in milliseconds.
 * @returns whether the cache is current enough to paint without a read.
 */
export function isSettingsCacheFresh(maxAgeMs: number): boolean {
  return lastSuccessAt !== 0 && Date.now() - lastSuccessAt < maxAgeMs
}

/**
 * View-mount path: a fresher cache paints without a request; a stale one
 * schedules the shared re-read.
 * @param maxAgeMs - the freshness window in milliseconds.
 */
export function ensureSettingsFresh(maxAgeMs: number): void {
  if (isSettingsCacheFresh(maxAgeMs)) return
  requestSettingsRefresh()
}
