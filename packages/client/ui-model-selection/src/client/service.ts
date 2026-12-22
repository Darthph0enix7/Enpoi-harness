/**
 * ModelDirectoryResolver (`ctx.modelDirectories`): the root owner of per-session
 * {@link ModelDirectory} instances. Both selection entries (the /model popup
 * and the composer model seat) resolve their session's directory through
 * this service, which is what makes the dual entry one shared state.
 *
 * Per-session storage follows the client service pattern (InputTriggerService /
 * CommandUiRuntime): a lazy service-internal map whose entry is deleted by the
 * owning scope's disposer. The host `dsh-scope` ScopedLayers registry does
 * does not belong here: it derives scope from the host carrier mechanism
 * (object-keyed), while client scopes tag contexts with branded SessionId
 * strings, and it models global+shadow named registries — this is a
 * per-session singleton with no global layer to merge.
 */
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore, sameJsonValue, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { WeakMapWithValues } from '@deepseek-ai/dsh-util-values'
import { ModelCatalogDirectory } from './catalog.ts'
import { ModelDirectory, type ModelDirectoryState } from './directory.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    modelDirectories: ModelDirectoryResolver
  }
}

/**
 * Namespaces whose commits can move the advertised model inputs: the `llm-*`
 * provider configurations, and `enpoi-orchestration` (pool and rule
 * preferences). Any other settings commit leaves the catalog as it is, so a
 * theme or whiteboard write no longer reloads 1,393 models.
 * @param ns - the namespace named by a `settings/document-updated` event.
 * @returns whether the event can change the model catalog.
 */
function affectsModelCatalog(ns: string): boolean {
  return ns.startsWith('llm-') || ns === 'enpoi-orchestration'
}

/** Live mutable state in one holder (service methods run behind the caller-ctx tracker). */
interface LiveState {
  /** Directories keyed by Client binding, removed by their scope disposer. */
  readonly directories: WeakMapWithValues<SessionBinding, ModelDirectory>
}

/** The `ctx.modelDirectories` session model-selection service. */
export class ModelDirectoryResolver extends Service {
  static inject = ['sessions', 'remote', 'remote.session']

  private readonly live: LiveState = { directories: new WeakMapWithValues() }
  /** Coalesces a burst of catalog-affecting pushes (e.g. one settings write)
   * into one catalog reload instead of one per event. */
  private catalogRefreshTimer: ReturnType<typeof setTimeout> | undefined
  /** The shared Host-generation catalog; global surfaces (e.g. Fleet Routing)
   * read it directly when no session directory exists. */
  readonly catalog: ModelCatalogDirectory
  /**
   * The session-less composer seat's state: the shared catalog plus the Host's
   * deployment default selection. The first-run shell renders the model picker
   * before a session exists, so this is the one directory-shaped value that
   * needs no session scope.
   */
  readonly hero: SnapshotStore<ModelDirectoryState> = createSnapshotStore<ModelDirectoryState>({
    current: null, routable: null, groups: [], failures: [], status: 'idle', pending: null, error: null,
  })

  /**
   * @param ctx - owning root context (the service registers itself as `models`).
   */
  constructor(ctx: Context) {
    super(ctx, 'modelDirectories')
    this.catalog = new ModelCatalogDirectory(ctx)
    this.catalog.store.subscribe(() => { this.syncHero() })
    this.syncHero()
    void this.catalog.load().catch(() => { /* selectors expose the shared error */ })
    ctx.on('connection/reset', () => {
      this.catalog.resetGeneration()
      for (const directory of this.live.directories.values) directory.resetConnected()
    })
    ctx.remote.$on('llm/adapters-updated', () => { this.catalog.refresh() })
    ctx.remote.$on('llm/models-updated', () => { this.catalog.refresh() })
    ctx.remote.$on('settings/document-updated', (ns) => {
      // An `enpoi-orchestration` write emits several events in one tick and is
      // the storm source (every Context/Roles edit); coalesce just that one.
      // A provider-config change still reloads immediately.
      if (ns === 'enpoi-orchestration') this.scheduleCatalogRefresh()
      else if (affectsModelCatalog(ns)) this.catalog.refresh()
    })
    ctx.remote.$on('credentials/record-updated', () => { this.catalog.refresh() })
    ctx.remote.$on('credentials/reference-updated', () => { this.catalog.refresh() })
  }

  /**
   * Fold a burst of catalog-moving pushes into one reload. A settings write can
   * emit several document-updated events in the same tick; reloading the whole
   * catalog per event made every open picker flash its loading state.
   */
  private scheduleCatalogRefresh(): void {
    if (this.catalogRefreshTimer !== undefined) clearTimeout(this.catalogRefreshTimer)
    this.catalogRefreshTimer = setTimeout(() => {
      this.catalogRefreshTimer = undefined
      try {
        this.catalog.refresh()
      } catch {
        // The context was disposed between the push and the debounce.
      }
    }, 250)
  }

  /**
   * Resolve the per-session shared directory (lazy; the scope disposer
   * removes and disposes it). Unknown sessions fail loud.
   * @param sessionId - the owning session.
   * @returns the resident directory both entries share.
   */
  directoryFor(sessionId: SessionId): ModelDirectory {
    const { live } = this
    const sessions = this.ctx.sessions
    const actx = sessions.scope(sessionId)
    if (actx === undefined) throw new Error(`ui-model-selection: session "${String(sessionId)}" resolved no scope`)
    const binding = sessions.binding(sessionId)
    if (binding === undefined) throw new Error(`ui-model-selection: session "${String(sessionId)}" resolved no binding`)
    const existing = live.directories.get(binding)
    if (existing !== undefined) return existing
    const directory = new ModelDirectory(
      this.ctx.remote.session,
      sessionId,
      () => sessions.subagentAddress(sessionId) === undefined,
      this.catalog,
      binding.session.projections.faceOf('modelSelection'),
      () => binding.session.getSnapshot().blank,
      (name, attributes) => this.ctx.get('productAnalytics')?.track(name, attributes),
    )
    live.directories.set(binding, directory)
    actx.effect(() => () => {
      directory.dispose()
      live.directories.delete(binding)
    }, 'ui-model-selection: session directory')
    return directory
  }

  /**
   * Republish the session-less seat state from the shared catalog: the Host's
   * deployment default (`baidu/ernie-5.5-flash-preview:free` in the shipped profile) is the
   * selection the picker shows, with its effort caption, while no session
   * exists.
   */
  private syncHero(): void {
    const catalog = this.catalog.store.getSnapshot()
    const selection = catalog.value?.default ?? null
    const reasoning = selection === null ? undefined : this.catalog.reasoningFor(selection)
    const effort = selection?.reasoningEffort ?? reasoning?.defaultEffort
    const retainedEffort = effort === undefined ? undefined
      : reasoning?.efforts.find(level => level.id === effort)?.name ?? effort
    const groupOnly = selection !== null
      && (selection.provider === '' || selection.model === '') && selection.chain !== undefined
    const routable = selection === null
      ? null
      : groupOnly || (catalog.value?.groups.some(group => group.id === selection.provider
        && group.models.some(model => model.id === selection.model)) ?? false)
    const next: ModelDirectoryState = {
      current: selection,
      ...retainedEffort === undefined ? {} : { retainedEffort },
      routable,
      groups: catalog.value?.groups ?? [],
      failures: catalog.value?.failures ?? [],
      status: catalog.status === 'error' ? 'error' : catalog.status === 'ready' ? 'ready' : 'loading',
      pending: null,
      error: catalog.error,
    }
    // The catalog store notifies on every refresh (including the idle→ready
    // pair around a settings push); republishing an identical hero state would
    // re-render the session-less picker for no reason.
    if (sameJsonValue(this.hero.getSnapshot(), next)) return
    this.hero.set(next)
  }
}
