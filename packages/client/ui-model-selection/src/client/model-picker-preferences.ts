/** Picker preference intents and their reconciliation with the Host settings document. */
import type { ClientRemote, SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'

/** Settings entry that owns the two shared picker preferences. */
export const PICKER_SETTINGS_NAMESPACE = 'enpoi-orchestration'
const MAX_CONFLICT_RETRIES = 3

/** A favorite is identified by both provider and its model id. */
export type ModelRef = { readonly provider: string; readonly modelId: string }

/** The shared preferences; recent models and collapse state are browser-only. */
export interface PickerPreferences {
  readonly favorites: readonly ModelRef[]
  readonly providerOrder: readonly string[]
}

/** Place one item immediately on the indicated side of another item. */
export interface PickerMove<T> {
  readonly item: T
  readonly target: T
  readonly side: 'before' | 'after'
}

/** One user gesture, replayable against preferences newer than the rendered list. */
export type PickerEdit =
  | { kind: 'favorite'; ref: ModelRef; starred: boolean }
  | { kind: 'favorite-order'; move: PickerMove<ModelRef> }
  | { kind: 'provider-order'; move: PickerMove<string>; catalogOrder: readonly string[] }

type PickerSettings = Pick<ClientRemote['settings'], 'describeNamespace' | 'update'>
type PreferenceCache = {
  read(): PickerPreferences
  write(value: PickerPreferences): void
  changed(): void
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined
}

/**
 * Decode the picker fields from settings or browser storage.
 * @param value - untyped preference fields.
 * @returns the usable favorites and provider order; missing fields default to empty.
 */
export function decodePickerPreferences(value: unknown): PickerPreferences {
  const favorites = field(value, 'favorites')
  const providerOrder = field(value, 'providerOrder')
  return {
    favorites: Array.isArray(favorites) ? favorites.filter((ref: unknown): ref is ModelRef =>
      typeof field(ref, 'provider') === 'string' && typeof field(ref, 'modelId') === 'string') : [],
    providerOrder: Array.isArray(providerOrder) ? providerOrder.filter((id: unknown): id is string => typeof id === 'string') : [],
  }
}

/**
 * Compare two favorite identities.
 * @param a - first model reference.
 * @param b - second model reference.
 * @returns whether both name the same model on the same provider.
 */
export function sameModelRef(a: ModelRef, b: ModelRef): boolean {
  return a.provider === b.provider && a.modelId === b.modelId
}

function moveItem<T>(list: readonly T[], move: PickerMove<T>, equals: (a: T, b: T) => boolean): readonly T[] {
  const from = list.findIndex(item => equals(item, move.item))
  const target = list.findIndex(item => equals(item, move.target))
  if (from < 0 || target < 0 || from === target) return list
  if (move.side === 'before' ? from === target - 1 : from === target + 1) return list
  const remaining = list.filter((_, index) => index !== from)
  const at = remaining.findIndex(item => equals(item, move.target)) + Number(move.side === 'after')
  return [...remaining.slice(0, at), ...list.slice(from, from + 1), ...remaining.slice(at)]
}

/**
 * Apply just the named membership or move, preserving unrelated items.
 * @param base - latest known preferences.
 * @param edit - local user gesture.
 * @returns the updated preferences, or the original reference for a no-op.
 */
export function applyPickerEdit(base: PickerPreferences, edit: PickerEdit): PickerPreferences {
  switch (edit.kind) {
    case 'favorite': {
      const matches = (ref: ModelRef): boolean => sameModelRef(ref, edit.ref)
      if (base.favorites.some(matches) === edit.starred) return base
      const favorites = edit.starred ? [...base.favorites, edit.ref] : base.favorites.filter(ref => !matches(ref))
      return { ...base, favorites }
    }
    case 'favorite-order': {
      const favorites = moveItem(base.favorites, edit.move, sameModelRef)
      return favorites === base.favorites ? base : { ...base, favorites }
    }
    case 'provider-order': {
      const saved = new Set(base.providerOrder)
      const displayed = [...base.providerOrder, ...edit.catalogOrder.filter(id => !saved.has(id))]
      const providerOrder = moveItem(displayed, edit.move, (a, b) => a === b)
      return providerOrder === displayed ? base : { ...base, providerOrder }
    }
  }
}

function preferencesOf(view: SettingsNamespaceView): PickerPreferences {
  return decodePickerPreferences(field(view.value, 'uiPreferences'))
}

function samePreferences(a: PickerPreferences, b: PickerPreferences): boolean {
  return a.favorites.length === b.favorites.length && a.favorites.every((ref, index) => {
    const other = b.favorites[index]
    return other !== undefined && sameModelRef(ref, other)
  })
    && a.providerOrder.length === b.providerOrder.length && a.providerOrder.every((id, index) => id === b.providerOrder[index])
}

/** One connection's serialized settings reads and optimistic picker edits. */
export class ModelPickerPreferences {
  private base: PickerPreferences
  private visible: PickerPreferences
  private readonly pending: PickerEdit[] = []
  private generation = 0
  private running = false
  private refreshRequested = false
  private announcedRevision = -1
  private localOnly = false

  /**
   * @param settings - the generated settings Remote methods.
   * @param cache - the browser's confirmed preference cache and repaint notification.
   */
  constructor(private readonly settings: PickerSettings, private readonly cache: PreferenceCache) {
    this.base = this.visible = cache.read()
  }

  /** @returns the confirmed preferences with this client's pending edits applied. */
  getSnapshot(): PickerPreferences {
    return this.localOnly && this.pending.length === 0 ? this.cache.read() : this.visible
  }

  /**
   * Echo the gesture immediately; only the Host result becomes the shared cache.
   * @param edit - the membership or move requested by the user.
   */
  edit(edit: PickerEdit): void {
    if (this.localOnly && this.pending.length === 0) this.base = this.cache.read()
    if (edit.kind === 'provider-order') {
      // A previously ordered provider removed concurrently must not come back
      // as an implicit catalog entry on retry.
      const explicit = new Set(this.base.providerOrder)
      edit = { ...edit, catalogOrder: edit.catalogOrder.filter(id => !explicit.has(id)) }
    }
    this.pending.push(edit)
    this.publish()
    this.start()
  }

  /**
   * Re-read the document, serialized with writes.
   * @param revision - the revision in the Host invalidation, if this is a pushed refresh.
   */
  refresh(revision?: number): void {
    if (revision !== undefined) this.announcedRevision = Math.max(revision, this.announcedRevision)
    this.refreshRequested = true
    this.start()
  }

  /** Discard old-generation edits and read a baseline from the new connection. */
  reset(): void {
    this.dispose()
    this.publish()
    this.refresh()
  }

  /** Stop queued edits and prevent late responses from publishing or starting another write. */
  dispose(): void {
    this.generation += 1
    this.running = false
    this.refreshRequested = false
    this.announcedRevision = -1
    this.pending.length = 0
  }

  private start(): void {
    if (this.running) return
    this.running = true
    void this.drain(this.generation)
  }

  private publish(): void {
    const next = this.pending.reduce(applyPickerEdit, this.base)
    if (samePreferences(this.visible, next)) return
    this.visible = next
    this.cache.changed()
  }

  private accept(base: PickerPreferences, cache: boolean): void {
    this.base = base
    if (cache) this.cache.write(base)
    this.publish()
  }

  private async drain(generation: number): Promise<void> {
    let retries = 0
    try {
      while (generation === this.generation && (this.refreshRequested || this.pending.length > 0)) {
        this.refreshRequested = false
        const edit = this.pending[0]
        const result = await this.settings.describeNamespace(PICKER_SETTINGS_NAMESPACE).catch(() => undefined)
        if (generation !== this.generation) return
        // An invalidation after this request started may describe a later commit.
        if (this.refreshRequested) continue
        if (!result?.ok) {
          if (edit !== undefined) this.pending.shift()
          this.publish()
          retries = 0
          continue
        }

        const view = result.value
        this.localOnly = view === undefined
        const base = view === undefined ? this.cache.read() : preferencesOf(view)
        const next = edit === undefined ? base : applyPickerEdit(base, edit)
        if (view === undefined || next === base) {
          if (edit !== undefined) this.pending.shift()
          this.accept(next, view !== undefined || next !== base)
          retries = 0
          continue
        }

        this.accept(base, true)
        if (generation !== this.generation) return
        if (this.refreshRequested) continue
        const uiPreferences = next.favorites !== base.favorites
          ? { favorites: next.favorites.map(ref => ({ ...ref })) }
          : { providerOrder: [...next.providerOrder] }
        // update merges the one leaf and, unlike mutate, does not coalesce
        // same-revision requests before their fences are checked.
        const written = await this.settings.update(PICKER_SETTINGS_NAMESPACE, { uiPreferences }, view.revision).catch(() => undefined)
        if (generation !== this.generation) return
        if (written?.ok === false && written.error.code === 'settings/conflict' && retries < MAX_CONFLICT_RETRIES) {
          retries += 1
          continue
        }
        this.pending.shift()
        retries = 0
        if (written?.ok) {
          const saved = preferencesOf(written.value)
          // A newer commit can be announced before the earlier write answers.
          // Keep that answer only as a fallback until the queued read settles.
          if (written.value.revision < this.announcedRevision) this.base = saved
          else this.accept(saved, true)
        } else {
          // A transport failure can leave the commit outcome unknown. Re-read
          // rather than replaying it or leaving the unconfirmed edit in storage.
          this.refreshRequested = true
          this.publish()
        }
      }
    } finally {
      if (generation === this.generation) this.running = false
    }
  }
}
