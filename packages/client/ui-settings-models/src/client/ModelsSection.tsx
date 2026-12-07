/**
 * Models settings section: the fork's master-detail page. The left sidebar
 * lists every configured provider (status dot, name, model count, add and
 * delete) with a client-side filter; the right main panel is the selected
 * row's {@link ProviderDetailPanel} — API key and Test Connection, base URL
 * and protocol editing, the model catalog with capability badges, context
 * windows and hidden-eye toggles, and the Key Pool identities editor. The
 * section footer dispatches the extension seat that carries the Usage &
 * Quota card.
 *
 * The page renders from the shared settings mirror the store joins (settings
 * namespaces + credential state + the configurable-provider directory) and
 * reloads on every pushed invalidation; every mutation writes through the
 * injected Remote faces and the page re-renders from the next describe.
 */

import { useState, useMemo, useEffect } from 'react'
import type { ReactNode } from 'react'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import { Button, IconPlusOutlineRegular, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsRenderSlots, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the model namespace merge for the shared picker's copy seat.
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
// Type-only: pulls this package's SlotMap merge (the two Models child slots).
import type {} from './slot-contract.ts'
import { ProviderDetailPanel } from './ProviderDetailPanel.tsx'
import { AddProviderModal } from './AddProviderModal.tsx'
import { ProviderEditor } from './ProviderEditor.tsx'
import { CustomProviderCard } from './CustomProviderCard.tsx'
import type { ModelsOperations } from './operations.ts'
import { ModelGroupsRow } from './ModelGroupsRow.tsx'
import { ORCHESTRATION_NS } from './model-groups.ts'
import { cleanupFailureText, cleanupRemovedRoute } from './route-references.ts'
import { applyFenced, fencedFailureText } from './fenced-mutate.ts'
import { refreshRoutesViaPlugin, type ProviderSyncRouteStatusView } from './provider-sync-rpc.ts'
import type { ModelPickerFace } from './picker-face.ts'
import { IconSearch, IconServer } from './capability-icons.tsx'
import {
  protocolChoices, providerKeyConfigured, providerUsable, reasoningLevelChoices,
  type ModelsSettingsStore, type ProviderRow, type ModelsWire,
} from './store.ts'
import { loadHostHeavyManifests, resolveHeavyManifest, useHeavyManifestState } from './heavy-manifest-source.ts'
import { heavyApi, heavyStatusCache, type HeavyStatusView } from './heavy-rpc.ts'
import { HeavyDashboardLinks, HeavyStatusDot } from './HeavyProviderStatus.tsx'
import type { SettingsSchemaOperations } from './schema-operations.ts'
import type { en } from './locales.ts'
import styles from './ModelsSection.module.css'

/** Injected dependencies of {@link ModelsSection} (slot `inject`). */
export interface ModelsSectionInjected {
  /** The page store (loaded on mount, refreshed on pushed invalidations). */
  controller: ModelsSettingsStore
  hooks: {
    /** Page snapshot bound by the UI renderer as useSnapshot. */
    snapshot: ModelsSettingsStore['store']
  }
  /** The Remote faces the detail panel and the add modal read and write through. */
  api: ModelsWire
  /** Shared editor operations if the host plugin contributes the advanced forms. */
  operations?: ModelsOperations
  /** Settings schema and immutable path callbacks. */
  schema: SettingsSchemaOperations
  /** Section copy. */
  t: (key: keyof typeof en, params?: Record<string, unknown>) => string
  /**
   * Catalog-backed picker face for the Model groups link editor, or null when
   * the shared model directory service is not mounted.
   */
  picker: ModelPickerFace | null
  /** The shared picker's own copy seat (`model` namespace). */
  modelT: TranslateNS<'model'>
}

/** The child slots this section declares and dispatches (see ./slot-contract.ts). */
type ModelsChildSlots = 'settings.models.provider-card' | 'settings.models.footer'

/** The child-slot dispatch function the renderer binds for the section. */
type ModelsRenderSlot = PropsRenderSlots<ModelsChildSlots>['renderSlot']

/** Props delivered by the slot outlet: the inject face spread flat plus the child-slot dispatch seat. */
export type ModelsSectionProps = Partial<InjectFace<ModelsSectionInjected>> & PropsRenderSlots<ModelsChildSlots>
type ModelsSectionFace = InjectFace<ModelsSectionInjected>

/**
 * Render the Models section, or nothing while the shell has not injected its
 * dependencies yet.
 * @param props - slot-delivered injected dependencies and child-slot seat.
 * @returns the master-detail page.
 */
export function ModelsSection(props: ModelsSectionProps): ReactNode {
  const { controller, useSnapshot, api, operations, schema, t, renderSlot, picker, modelT } = props
  if (
    controller === undefined || useSnapshot === undefined || api === undefined
    || schema === undefined || t === undefined
  ) return null
  const fallbackModelT = ((key: string) => key) as TranslateNS<'model'>
  return (
    <Loaded
      injected={{
        controller, useSnapshot, api, ...operations === undefined ? {} : { operations },
        schema, t, picker: picker ?? null, modelT: modelT ?? fallbackModelT,
      }}
      renderSlot={renderSlot}
    />
  )
}

/**
 * Show a flag only once it has stayed true for `delayMs`. A load that settles
 * inside the window never paints a spinner, so a fast host read cannot flash
 * one; a slow one still gets its affordance after the window.
 * @param active - whether the underlying condition currently holds.
 * @param delayMs - how long the condition must persist before showing.
 * @returns whether the affordance should render now.
 */
function useDelayedFlag(active: boolean, delayMs = 300): boolean {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    if (!active) {
      setShown(false)
      return undefined
    }
    const timer = setTimeout(() => { setShown(true) }, delayMs)
    return () => { clearTimeout(timer) }
  }, [active, delayMs])
  return shown
}

function Loaded({ injected, renderSlot }: { injected: ModelsSectionFace; renderSlot: ModelsRenderSlot }): ReactNode {
  const { controller, api, operations, schema, t, picker, modelT } = injected
  const snapshot = injected.useSnapshot(value => value)
  const state = {
    ...snapshot,
    rows: snapshot.rows.map(row => row.entry.provider === 'deepseek-account'
      ? { ...row, entry: { ...row.entry, displayName: t('deepSeekAccount') } }
      : row),
  }
  // A whole-page spinner is a last resort: hold it for 300 ms so a fast load
  // never flashes it, and keep the same (empty) container while it is held so
  // the layout does not jump when the real rows arrive.
  const loadingEmpty = (state.status === 'idle' || state.status === 'loading') && state.rows.length === 0
  const showLoadingSpinner = useDelayedFlag(loadingEmpty)

  // The host's `enpoiHeavy.manifests` reply is the single manifest source:
  // one accepted reply replaces the labelled fallback table and re-renders
  // every heavy surface from host truth.
  const manifestState = useHeavyManifestState()
  useEffect(() => { void loadHostHeavyManifests() }, [])

  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null)
  const [providerSearch, setProviderSearch] = useState('')
  const [addModalOpen, setAddModalOpen] = useState(false)
  const [editor, setEditor] = useState<{ kind: 'custom' } | { kind: 'advanced'; provider: string } | null>(null)
  const [editorBusy, setEditorBusy] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<ProviderRow | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [heavyUninstall, setHeavyUninstall] = useState(false)
  const [deleteTargetStatus, setDeleteTargetStatus] = useState<HeavyStatusView | null>(null)
  const [deleteStatusChecking, setDeleteStatusChecking] = useState(false)
  const [deleteStatusSettled, setDeleteStatusSettled] = useState(false)
  // Owned local installs that have no route yet: the sidebar keeps an
  // uninstall entry for them because no provider row can carry the action.
  const [heavyInstallStatuses, setHeavyInstallStatuses] = useState<HeavyStatusView[]>([])
  const [heavyInstallProbe, setHeavyInstallProbe] = useState(0)
  const [uninstallingId, setUninstallingId] = useState<string | null>(null)
  const [uninstallError, setUninstallError] = useState<string | null>(null)
  // Host removal warnings survive the dialog (which closes on a clean exit)
  // so a credential kept or a skipped teardown is never presented as silence.
  const [deleteWarnings, setDeleteWarnings] = useState<string[]>([])
  const [removalWarning, setRemovalWarning] = useState<string | null>(null)

  const heavyDeleteManifest = deleteTarget ? resolveHeavyManifest(deleteTarget.entry.provider) : undefined
  // A status snapshot is only usable for the provider it was read for: the
  // dialog can switch targets before the force-read effect settles, and a
  // prior target's ownership must never enable this one's actions.
  const deleteProviderId = deleteTarget === null ? undefined : deleteTarget.entry.provider
  const deleteStatusMatches = deleteProviderId !== undefined && deleteTargetStatus !== null
    && deleteTargetStatus.id === deleteProviderId
  const deleteBlockedByInstall = deleteStatusMatches
    && deleteTargetStatus.job?.state === 'running'
  const isInstalledLocal = deleteStatusMatches
    && deleteTargetStatus.installedByHarness === true
    && deleteTargetStatus.mode === 'local'
  // A failed read settles with no snapshot; that is allowed only because the
  // dialog then offers the explicit route-only removal.
  const deleteStatusFailed = deleteStatusSettled && !deleteStatusChecking && deleteTargetStatus === null
  const deleteStatusResolvedForTarget = deleteStatusMatches || (deleteStatusSettled && deleteTargetStatus === null)

  useEffect(() => {
    setHeavyUninstall(false)
    setDeleteWarnings([])
    if (!deleteTarget || !resolveHeavyManifest(deleteTarget.entry.provider)) {
      setDeleteTargetStatus(null)
      setDeleteStatusChecking(false)
      setDeleteStatusSettled(false)
      return
    }
    const providerId = deleteTarget.entry.provider
    setDeleteStatusChecking(true)
    setDeleteStatusSettled(false)
    let cancelled = false
    void heavyStatusCache.read(providerId, { force: true }).then((result) => {
      if (cancelled) return
      setDeleteTargetStatus(result.ok ? result.value : null)
      setDeleteStatusChecking(false)
      setDeleteStatusSettled(true)
    }).catch(() => {
      if (cancelled) return
      setDeleteTargetStatus(null)
      setDeleteStatusChecking(false)
      setDeleteStatusSettled(true)
    })
    return () => {
      cancelled = true
    }
  }, [deleteTarget])
  // Route-less owned installs are invisible to the configured-row list, so
  // one status pass over the manifest table is what lets the sidebar offer
  // their uninstall. The shared cache keeps this to one probe per TTL.
  useEffect(() => {
    let cancelled = false
    void Promise.all(manifestState.manifests.map(manifest =>
      heavyStatusCache.read(manifest.id).catch(() => ({ ok: false as const, message: '' })),
    )).then((results) => {
      if (cancelled) return
      setHeavyInstallStatuses(results.flatMap(result => result.ok ? [result.value] : []))
    })
    return () => {
      cancelled = true
    }
  }, [manifestState.manifests, heavyInstallProbe])

  /** Stop and remove one owned local install that has no configured route. */
  const uninstallRouteLess = async (status: HeavyStatusView): Promise<void> => {
    const manifest = resolveHeavyManifest(status.id)
    const provider = manifest?.label ?? status.id
    if (!window.confirm(t('heavyUninstallConfirm', { provider }))) return
    setUninstallingId(status.id)
    setUninstallError(null)
    setRemovalWarning(null)
    const result = await heavyApi.remove(status.id, true)
    const summary = result.ok ? result.value.summary : undefined
    const teardown = summary?.teardown
    const warnings = summary?.warnings ?? []
    // A route-less uninstall always asked for teardown, so `ran: false` is a
    // skipped uninstall even though every named step that ran succeeded.
    if (!result.ok || summary === undefined || summary.errors.length > 0
      || teardown?.ok === false || teardown?.ran !== true) {
      const failedStep = summary !== undefined && !summary.teardown.ok ? summary.teardown.failedStep ?? '' : ''
      const reason = result.ok
        ? [...summary?.errors ?? [], teardown?.ran !== true ? t('heavyTeardownSkipped') : '', failedStep, ...warnings]
          .filter(Boolean).join('; ')
        : result.message
      setUninstallError(t('heavyUninstallFailed', { reason: reason === '' ? t('heavyJobFailedHint') : reason }))
      setUninstallingId(null)
      await controller.load()
      return
    }
    if (warnings.length > 0) {
      setRemovalWarning(t('heavyRemovedWithWarnings', { warnings: warnings.join('; ') }))
    }
    heavyStatusCache.invalidate(status.id)
    setHeavyInstallStatuses(previous => previous.filter(entry => entry.id !== status.id))
    setUninstallingId(null)
    await controller.load()
  }

  // The page-level full refresh: one host pass over every discoverable route.
  // Its statuses stay on screen (unlike the detail panel's toast) because the
  // operator needs to see which endpoints answered and which are static.
  const [refreshAll, setRefreshAll] = useState<{
    running: boolean
    message?: string
    isError?: boolean
    routes?: ProviderSyncRouteStatusView[]
  }>({ running: false })

  // Ensure store is loaded
  useEffect(() => {
    if (state.status === 'idle') void controller.load()
  }, [controller, state.status])

  // Configured rows
  const configuredRows = useMemo(() => {
    return state.rows.filter(row => row.configured)
  }, [state.rows])

  // Auto-select first provider if none selected
  useEffect(() => {
    const first = configuredRows[0]
    if (first && !selectedProviderId) {
      setSelectedProviderId(first.entry.provider)
    } else if (first && selectedProviderId) {
      const exists = configuredRows.some(r => r.entry.provider === selectedProviderId)
      if (!exists) {
        setSelectedProviderId(first.entry.provider)
      }
    }
  }, [configuredRows, selectedProviderId])

  // Filtered providers
  const filteredRows = useMemo(() => {
    const q = providerSearch.toLowerCase().trim()
    if (!q) return configuredRows
    return configuredRows.filter(
      r =>
        r.entry.displayName.toLowerCase().includes(q) ||
        r.entry.provider.toLowerCase().includes(q),
    )
  }, [configuredRows, providerSearch])

  // Heavy/self-hosted rows render in their own clearly-labelled group AFTER
  // the mainstream providers; the filter above searches both.
  const mainstreamRows = useMemo(
    () => filteredRows.filter(row => resolveHeavyManifest(row.entry.provider) === undefined),
    [filteredRows, manifestState.manifests],
  )
  const heavyRows = useMemo(
    () => filteredRows.filter(row => resolveHeavyManifest(row.entry.provider) !== undefined),
    [filteredRows, manifestState.manifests],
  )
  const routeLessInstalls = useMemo(
    () => heavyInstallStatuses.filter(status => status.installedByHarness === true && status.mode === 'local' && !status.configured),
    [heavyInstallStatuses],
  )

  // Selected row
  const selectedRow = useMemo(() => {
    return configuredRows.find(r => r.entry.provider === selectedProviderId) || null
  }, [configuredRows, selectedProviderId])

  const selectedNamespace = useMemo(() => {
    if (!selectedRow) return undefined
    return state.namespaces.get(selectedRow.entry.settingsNs)
  }, [selectedRow, state.namespaces])
  const piAi = state.namespaces.get('llm-pi-ai')
  const advancedRow = editor?.kind === 'advanced'
    ? configuredRows.find(row => row.entry.provider === editor.provider)
    : undefined
  const advancedNamespace = advancedRow && state.namespaces.get(advancedRow.entry.settingsNs)
  const closeEditor = (changed: boolean): void => {
    setEditor(null)
    setEditorBusy(false)
    if (changed) void controller.load()
  }

  // 0ms pool: cache per-provider model counts so left list does not walk schema.getPath 20× per switch
  const modelCountByProvider = useMemo(() => {
    const m = new Map<string, number | undefined>()
    for (const row of configuredRows) {
      const ns = state.namespaces.get(row.entry.settingsNs)
      const profile = ns ? (schema.getPath(ns.value, row.entry.settingsPath) as Record<string, unknown> | undefined) : undefined
      m.set(row.entry.provider, Array.isArray(profile?.models) ? (profile.models as unknown[]).length : undefined)
    }
    return m
  }, [configuredRows, state.namespaces, schema])

  // Protocols for Custom Add
  const protocols = useMemo(() => {
    return protocolChoices(state.namespaces.get('llm-pi-ai'), schema)
  }, [schema, state.namespaces])

  const takenProviderIds = useMemo(() => {
    // Only a route that already owns a profile (or serves live) is taken. The
    // joined directory lists every installed catalog provider, so treating that
    // listing as taken forced every catalog add onto a suffixed duplicate the
    // installed catalog cannot describe.
    return state.rows
      .filter(row => row.configured || row.entry.active)
      .map(row => row.entry.provider)
  }, [state.rows])

  /** Translate one route status for the report list. */
  const routeStateLabel = (status: ProviderSyncRouteStatusView['status']): string => {
    switch (status) {
      case 'ok': return t('refreshRouteOk')
      case 'unreachable': return t('refreshRouteUnreachable')
      case 'static-catalog': return t('refreshRouteStaticCatalog')
      default: return t('refreshRouteNoListing')
    }
  }

  /**
   * Re-list every discoverable route. The host refreshes the online catalogue,
   * fetches each route's own listing, persists the configured routes, and
   * updates the discovery caches; the answer names what happened per route, so
   * a route with no listing is reported instead of silently skipped.
   */
  const runRefreshAll = async (): Promise<void> => {
    if (refreshAll.running || !state.writable) return
    setRefreshAll({ running: true })
    const answer = await refreshRoutesViaPlugin()
    if (!answer.ok) {
      setRefreshAll({ running: false, isError: true, message: t('refreshAllFailed', { message: answer.message }) })
      return
    }
    const routes = answer.value.routes
    const ok = routes.filter(route => route.status === 'ok').length
    setRefreshAll({ running: false, routes, message: t('refreshAllDone', { ok, total: routes.length }) })
    // Configured routes may have been rewritten by this pass; reload the
    // shared mirror so the sidebar counts and the open panel read host truth.
    await controller.load()
  }

  // Delete Provider
  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    setDeleteError(null)
    setDeleteWarnings([])
    setRemovalWarning(null)

    try {
      // A HEAVY provider's removal belongs to its manifest: the host plugin
      // runs the teardown and clears route, credential, pool state, cache,
      // and chain links in one confirmed operation. Per-provider confirmation
      // text (and the antigravity OpenCode/dotfiles caveat) is shown above.
      if (resolveHeavyManifest(deleteTarget.entry.provider) !== undefined) {
        // 1. The HOST removal runs first. It can refuse without mutating
        //    anything (a running install holds the per-provider lock) or fail
        //    to unset the route, so no client reference may be wiped before it
        //    confirms: favorites, defaults, and groups stay usable on a
        //    refusal and the retry is the same operation.
        const removal = await heavyApi.remove(deleteTarget.entry.provider, isInstalledLocal && heavyUninstall)
        if (!removal.ok) {
          setDeleteError(removal.message)
          setDeleting(false)
          return
        }
        const summary = removal.value.summary
        const errors = summary?.errors ?? []
        const teardown = summary?.teardown
        const warnings = summary?.warnings ?? []
        if (errors.length > 0 || teardown?.ok === false) {
          // Keep the dialog up: the operator must see which named step failed
          // instead of believing the provider was fully removed.
          setDeleteError(`${t('heavyRemoveFailed')}: ${[...errors, teardown?.failedStep ?? ''].filter(Boolean).join('; ')}`)
          setDeleting(false)
          await controller.load()
          return
        }
        // 2. Only a confirmed host removal lets the client mirrors follow.
        //    The host already rewrote the settings references itself; this
        //    pass prunes the picker's synchronous mirrors and is idempotent.
        if (warnings.length > 0) setDeleteWarnings(warnings)
        const cleanup = await cleanupRemovedRoute(api, deleteTarget.entry.provider)
        if (cleanup.error !== null) {
          setDeleteError(t('deleteCleanupFailed', {
            provider: providerTargetLabel(deleteTarget.entry),
            reason: cleanupFailureText(t, cleanup.error),
          }))
          setDeleting(false)
          await controller.load()
          return
        }
        heavyStatusCache.invalidate(deleteTarget.entry.provider)
        // A route-only removal of an owned local install leaves a route-less
        // service whose uninstall entry must appear without a page reload.
        setHeavyInstallProbe(count => count + 1)
        // A requested uninstall that never ran leaves the service and its
        // data installed: that is not success, so keep the dialog (and the
        // named warnings) up while the route-only removal still lands.
        const teardownSkipped = heavyUninstall && teardown !== undefined && !teardown.ran
        if (teardownSkipped) {
          setDeleteError(t('heavyTeardownSkipped'))
          setDeleting(false)
          await controller.load()
          return
        }
        if (warnings.length > 0) {
          setRemovalWarning(t('heavyRemovedWithWarnings', { warnings: warnings.join('; ') }))
        }
        setDeleteTarget(null)
        setDeleting(false)
        await controller.load()
        return
      } else {
        // 1. Reference cleanup runs BEFORE the route leaves settings. Once the
        //    profile is unset the route vanishes from this page and a failed
        //    cleanup could never be retried; a failure here leaves the route
        //    alive and the dialog up. Trade-off: a route removal that fails
        //    after a committed cleanup leaves the references reset while the
        //    route still exists — the retry re-runs the idempotent cleanup.
        const cleanup = await cleanupRemovedRoute(api, deleteTarget.entry.provider)
        if (cleanup.error !== null) {
          setDeleteError(t('deleteCleanupFailed', {
            provider: providerTargetLabel(deleteTarget.entry),
            reason: cleanupFailureText(t, cleanup.error),
          }))
          setDeleting(false)
          await controller.load()
          return
        }

        // 2. Remove the route with one fenced write. A shipped route
        //    addresses the whole section: its removal is the namespace's own
        //    `disabled` flag. A profile route unsets its settings path.
        const shipped = deleteTarget.entry.settingsPath.length === 0
        const outcome = await applyFenced(api, deleteTarget.entry.settingsNs, () => {
          const ops: SettingsPathOpView[] = shipped
            ? [{ op: 'set', path: ['disabled'], value: true }]
            : [{ op: 'unset', path: [...deleteTarget.entry.settingsPath] }]
          return { ops }
        })
        if (outcome.error !== null) {
          setDeleteError(t('deleteRouteFailed', {
            provider: providerTargetLabel(deleteTarget.entry),
            reason: fencedFailureText(t, outcome.error),
          }))
          setDeleting(false)
          await controller.load()
          return
        }

        // 3. The credential goes last and its failure never aborts: the route
        //    is already gone, so the dialog reports the leftover instead of
        //    pretending the removal did not happen. Retrying runs the
        //    idempotent cleanup and route unset again, then retries the
        //    credential. A shipped route never unsets a shared credential.
        if (!shipped && deleteTarget.apiKeyEnv) {
          const credRes = await api.credentials.unset(deleteTarget.apiKeyEnv)
          if (!credRes.ok) {
            setDeleteError(t('deleteCredentialFailed', {
              provider: providerTargetLabel(deleteTarget.entry),
              reason: credRes.error.message,
            }))
            setDeleting(false)
            await controller.load()
            return
          }
        }
      }
      heavyStatusCache.invalidate(deleteTarget.entry.provider)
      // A route-only removal of an owned local install leaves a route-less
      // service whose uninstall entry must appear without a page reload.
      setHeavyInstallProbe(count => count + 1)
      setDeleteTarget(null)
      await controller.load()
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err))
    } finally {
      setDeleting(false)
    }
  }

  /** One sidebar row; shared by the mainstream list and the heavy group. */
  const renderProviderRow = (row: ProviderRow): ReactNode => {
    const isSelected = row.entry.provider === selectedProviderId
    const isConfigured = row.accountAvailable === true || providerKeyConfigured(row)
    // One source for the dot and the picker: both require the route to be
    // registered with the provider runtime. A route that only has a key in
    // settings but was never registered (the state a synced provider stayed in
    // until its catalog pass ran) is config-present, not usable.
    const isUsable = providerUsable(row)
    const modelCount = modelCountByProvider.get(row.entry.provider)

    return (
      <div
        key={row.entry.provider}
        className={`${styles['providerListItem']} ${isSelected ? styles['providerListItemActive'] : ''}`}
        role="button"
        tabIndex={0}
        // 0ms optimistic: synchronous state switch, no await before DOM update
        onClick={() => { setSelectedProviderId(row.entry.provider) }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') setSelectedProviderId(row.entry.provider)
        }}
      >
        <span
          className={`${styles['providerStatusDot']} ${
            isUsable ? styles['statusDotGreen'] : styles['statusDotYellow']
          }`}
          title={isUsable
            ? row.accountAvailable ? t('accountSignedIn') : t('providerConnected')
            : isConfigured ? t('providerInactive') : t('providerMissingKey')}
        />

        <div className={styles['providerListInfo']}>
          <div className={styles['providerListNameRow']}>
            <span className={styles['providerListName']}>{row.entry.displayName}</span>
            {row.entry.declared && <span className={styles['customTagSmall']}>{t('customTag')}</span>}
          </div>
          <span className={styles['providerListSlug']}>{row.entry.provider}</span>
          {/* Heavy routes always show their dashboard URL(s) and the cached
                endpoint state, in either mode. */}
          {resolveHeavyManifest(row.entry.provider) !== undefined && (
            <span className={styles['heavyRowMeta']}>
              <HeavyStatusDot providerId={row.entry.provider} t={t} />
              <HeavyDashboardLinks providerId={row.entry.provider} compact t={t} />
            </span>
          )}
        </div>

        {modelCount !== undefined && (
          <span className={styles['providerModelCountPill']}>{modelCount}</span>
        )}
      </div>
    )
  }
  if (loadingEmpty) {
    return showLoadingSpinner
      ? (
        <div className={styles['loadingState']}>
          <div className={styles['spinner']} />
          <span>{t('providersLoading')}</span>
        </div>
      )
      : <div className={styles['loadingState']} aria-busy="true" />
  }

  if (state.status === 'error') {
    return (
      <div className={styles['section']}>
        <p className={styles['error']}>{`${t('loadFailed')}: ${state.error}`}</p>
        <Button variant="outline" onClick={() => void controller.load()}>
          {t('retry')}
        </Button>
      </div>
    )
  }

  return (
    <div className={styles['modelsPage']}>
      {!state.writable && state.status === 'ready' ? <p className={styles['notice']}>{t('readOnly')}</p> : null}
      <div className={styles['masterDetailLayout']}>
        {/* LEFT SIDEBAR: Provider List */}
        <aside className={styles['providersSidebar']}>
          <div className={styles['sidebarHeader']}>
            <div className={styles['sidebarTitleRow']}>
              <span className={styles['sidebarTitle']}>{t('providersTitle')}</span>
              <span className={styles['providerCountBadge']}>{configuredRows.length}</span>
            </div>

            <div className={styles['sidebarSearchWrap']}>
              <IconSearch size={13} />
              <input
                className={styles['sidebarSearchInput']}
                type="text"
                placeholder={t('providersFilterPlaceholder')}
                value={providerSearch}
                onChange={(e) => { setProviderSearch(e.target.value) }}
              />
            </div>
          </div>

          <div className={styles['providerListScrollable']}>
            {filteredRows.length === 0 ? (
              <div className={styles['emptySidebar']}>{t('providersEmpty')}</div>
            ) : (
              <>
                {mainstreamRows.map(renderProviderRow)}
                {/* Self-hosted/heavy providers get their own labelled group
                    AFTER the mainstream list — not first, not buried last. */}
                {heavyRows.length > 0 && (
                  <div className={styles['sidebarGroupLabel']}>{t('heavyGroup')}</div>
                )}
                {heavyRows.map(renderProviderRow)}
              </>
            )}
          </div>

          {routeLessInstalls.length > 0 && (
            <div className={styles['heavyInstalledPanel']} data-heavy-route-less>
              <div className={styles['sidebarGroupLabel']}>{t('heavyRouteLessTitle')}</div>
              {routeLessInstalls.map((status) => {
                const manifest = resolveHeavyManifest(status.id)
                return (
                  <div key={status.id} className={styles['heavyInstalledRow']}>
                    <div className={styles['heavyInstalledInfo']}>
                      <span className={styles['providerListName']}>{manifest?.label ?? status.id}</span>
                      <span className={styles['heavyModeNote']}>{t('heavyRouteLessHint')}</span>
                    </div>
                    <Button
                      variant="outline"
                      className={styles['deleteBtn']}
                      disabled={uninstallingId !== null || !state.writable}
                      onClick={() => { void uninstallRouteLess(status) }}
                    >
                      {uninstallingId === status.id ? t('heavyUninstalling') : t('heavyUninstallAction')}
                    </Button>
                  </div>
                )
              })}
              {uninstallError !== null && <p className={styles['error']}>{uninstallError}</p>}
            </div>
          )}

          <div className={styles['sidebarFooter']}>
            <div className={styles['sidebarFooterRow']}>
              <Button
                variant="outline"
                className={styles['addProviderBtn']}
                onClick={() => { setAddModalOpen(true) }}
                disabled={!state.writable}
              >
                <IconPlusOutlineRegular size={14} />
                {t('addProviderAction')}
              </Button>
              <Button
                variant="outline"
                className={styles['addProviderBtn']}
                onClick={() => { void runRefreshAll() }}
                disabled={!state.writable || refreshAll.running}
                title={t('refreshAllAction')}
              >
                {refreshAll.running ? t('refreshAllRunning') : t('refreshAllAction')}
              </Button>
            </div>
            {operations !== undefined && piAi !== undefined && protocols.length > 0 && (
              <Button variant="outline" disabled={!state.writable || state.status !== 'ready'} onClick={() => { setEditor({ kind: 'custom' }) }}>
                {t('addCustom')}
              </Button>
            )}
            {removalWarning !== null && (
              <p className={styles['refreshAllMessage']} data-removal-warning>
                {removalWarning}
              </p>
            )}
            {refreshAll.message && (
              <p className={refreshAll.isError ? styles['refreshAllError'] : styles['refreshAllMessage']}>
                {refreshAll.message}
              </p>
            )}
            {refreshAll.routes !== undefined && refreshAll.routes.length > 0 && (
              <ul className={styles['refreshAllRoutes']}>
                {refreshAll.routes.map(route => (
                  <li key={route.route} className={styles['refreshAllRouteRow']}>
                    <span className={styles['refreshAllRouteName']} title={route.message ?? route.authority}>
                      {route.route}
                    </span>
                    <span className={styles['refreshAllRouteCount']}>{route.modelCount}</span>
                    <span className={styles['refreshAllRouteState']}>{routeStateLabel(route.status)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </aside>

        {/* RIGHT MAIN PANEL: Provider Detail */}
        <main className={styles['providerDetailMain']}>
          {selectedRow?.entry.provider === 'deepseek-account' ? (
            <div className={styles['sectionHeader']}>
              <h2 className={styles['title']}>{selectedRow.entry.displayName}</h2>
              <p className={styles['intro']}>{t('accountSignedIn')}</p>
            </div>
          ) : selectedRow && selectedNamespace ? (
            <>
              {selectedRow.entry.error && <p className={styles['error']} role="alert">{selectedRow.entry.error}</p>}
              {operations !== undefined && (selectedRow.entry.settingsNs === 'llm-pi-ai' || selectedRow.entry.settingsNs === 'llm-deepseek') && (
                <Button variant="outline" className={styles['customizedEntry']} disabled={state.status !== 'ready'} onClick={() => { setEditor({ kind: 'advanced', provider: selectedRow.entry.provider }) }}>
                  {t('customized')}
                </Button>
              )}
              <ProviderDetailPanel
                key={selectedRow.entry.provider}
                row={selectedRow}
                namespace={selectedNamespace}
                schema={schema}
                api={api}
                t={t}
                readOnly={!state.writable}
                onDelete={() => {
                  if (controller.store.getSnapshot().status !== 'ready') return
                  setHeavyUninstall(false)
                  setDeleteTarget(selectedRow)
                }}
                onSaved={(view) => { void controller.applyWritten(view) }}
              />
            </>
          ) : (
            <div className={styles['emptyDetail']}>
              <div className={styles['emptyDetailIcon']}>
                <IconServer size={32} />
              </div>
              <h3>{t('noProviderSelected')}</h3>
              <p>{t('noProviderSelectedHint')}</p>
            </div>
          )}
        </main>

        {operations !== undefined && (
          <Modal
            open={editor?.kind === 'custom' ? piAi !== undefined : advancedNamespace !== undefined}
            title={t(editor?.kind === 'custom' ? 'addCustom' : 'customized')}
            closeLabel={t('close')}
            onClose={() => { if (!editorBusy) closeEditor(false) }}
          >
            {editor?.kind === 'custom' && piAi !== undefined && <CustomProviderCard
              taken={state.rows.map(row => row.entry.provider)} protocols={protocols}
              reasoningLevels={reasoningLevelChoices(piAi, schema)} revision={piAi.revision}
              operations={operations} t={t} readOnly={!state.writable} onBusyChange={setEditorBusy} onClose={closeEditor}
            />}
            {advancedRow && advancedNamespace && <ProviderEditor
              key={advancedRow.entry.provider}
              provider={advancedRow.entry.provider} displayName={advancedRow.entry.displayName}
              namespace={advancedNamespace} schema={schema} settingsPath={advancedRow.entry.settingsPath}
              {...advancedRow.entry.declared === undefined ? {} : { declared: advancedRow.entry.declared }}
              {...advancedRow.entry.defaultBaseURL === undefined ? {} : { defaultBaseURL: advancedRow.entry.defaultBaseURL }}
              {...advancedRow.entry.baseURLEnv === undefined ? {} : { baseURLEnv: advancedRow.entry.baseURLEnv }}
              {...advancedRow.entry.nativeAuth === undefined ? {} : { nativeAuth: advancedRow.entry.nativeAuth }}
              {...advancedRow.credential === undefined ? {} : { credential: advancedRow.credential }}
              {...advancedRow.credentialChecks === undefined ? {} : { credentialChecks: advancedRow.credentialChecks }}
              operations={operations} t={t} readOnly={!state.writable} onBusyChange={setEditorBusy} onClose={closeEditor}
            />}
          </Modal>
        )}

        {/* ADD PROVIDER MODAL */}
        <AddProviderModal
          open={addModalOpen}
          taken={takenProviderIds}
          protocols={protocols}
          overrides={state.providerOverrides}
          api={api}
          t={t}
          readOnly={!state.writable}
          onClose={async () => {
            // A failed install can still leave a receipt-owned service with
            // no route: an endpoint-authority or key failure aborts after the
            // lifecycle is registered. Always re-read ownership when the form
            // closes, so that route-less install is visible without a reload.
            try {
              heavyStatusCache.invalidate()
              setHeavyInstallProbe(count => count + 1)
              await controller.load()
            } finally {
              setAddModalOpen(false)
            }
          }}
        />

        {/* DELETE CONFIRMATION MODAL */}
        <Modal
          open={deleteTarget !== null}
          // A delete in flight keeps the dialog up: dismissing it would hide a
          // failure and leave the operator believing the provider was removed.
          onClose={() => { if (!deleting) setDeleteTarget(null) }}
          title={deleteTarget ? providerCopy(t('deleteTitle'), deleteTarget.entry) : ''}
          closeLabel={t('close')}
          description={
            deleteTarget
              ? providerCopy(
                deleteTarget.apiKeyEnv && deleteTarget.entry.settingsPath.length > 0
                  ? t('deleteDescriptionWithCredential')
                  : t('deleteDescription'),
                deleteTarget.entry,
              )
              : ''
          }
          className={styles['deleteDialog'] ?? ''}
          footer={
            <>
              <Button variant="outline" disabled={deleting} onClick={() => { setDeleteTarget(null) }}>
                {t('cancel')}
              </Button>
              <Button
                variant="outline"
                className={styles['deleteConfirmBtn']}
                disabled={deleting || (heavyDeleteManifest !== undefined
                  && (!deleteStatusResolvedForTarget || deleteStatusChecking || deleteBlockedByInstall))}
                onClick={() => { void confirmDelete() }}
              >
                {deleting ? (heavyDeleteManifest !== undefined && isInstalledLocal && heavyUninstall ? t('heavyRemoving') : t('deletingAction')) : t('confirmDeleteAction')}
              </Button>
            </>
          }
        >
          {deleteError && <p className={styles['error']}>{deleteError}</p>}
          {deleteWarnings.length > 0 && (
            <div className={styles['heavyPanel']} data-removal-warnings>
              <div className={styles['heavySectionLabel']}>{t('heavyRemovalWarnings')}</div>
              <ul className={styles['heavyList']}>
                {deleteWarnings.map(warning => <li key={warning}>{warning}</li>)}
              </ul>
            </div>
          )}
          {deleteBlockedByInstall && (
            <p className={styles['error']} data-delete-blocked="running-install">
              {t('heavyDeleteBlockedRunningInstall')}
            </p>
          )}
          {heavyDeleteManifest !== undefined && (
            <div className={styles['heavyPanel']}>
              <div className={styles['heavySectionLabel']}>{t('heavyRemoveWarnings')}</div>
              <ul className={styles['heavyList']}>
                {heavyDeleteManifest.removal.warnings.map(warning => <li key={warning}>{warning}</li>)}
              </ul>
              {deleteStatusSettled && !deleteStatusChecking && (
                deleteStatusFailed ? (
                  <p className={styles['heavyModeNote']} data-removal-notice="status-unavailable">
                    {t('heavyStatusReadFailedRouteOnly')}
                  </p>
                ) : isInstalledLocal ? (
                  <>
                    {heavyDeleteManifest.removal.steps.length > 0 && (
                      <label className={styles['heavyMode']}>
                        <input
                          type="checkbox"
                          checked={heavyUninstall}
                          disabled={deleting || deleteBlockedByInstall}
                          onChange={(event) => { setHeavyUninstall(event.target.checked) }}
                        />
                        <span>{t('heavyAlsoUninstall')}</span>
                      </label>
                    )}
                    {heavyUninstall ? (
                      <p className={styles['heavyModeNote']} data-removal-notice="owned-uninstall">
                        {t('heavyOwnedUninstallNotice')}
                      </p>
                    ) : (
                      <p className={styles['heavyModeNote']} data-removal-notice="owned-route-only">
                        {t('heavyOwnedRouteOnlyNotice')}
                      </p>
                    )}
                  </>
                ) : (
                  <p className={styles['heavyModeNote']} data-removal-notice="route-only">
                    {deleteTargetStatus?.endpoint
                      ? t('heavyRouteOnlyRemovalNoticeWithEndpoint', { endpoint: deleteTargetStatus.endpoint })
                      : t('heavyRouteOnlyRemovalNotice')}
                  </p>
                )
              )}
            </div>
          )}
        </Modal>
      </div>
      {/* MODEL GROUPS: a full-width row below the master-detail page. It
          renders nothing while no group exists, and it is the only creation
          surface, so the picker and provider list carry no group chrome. */}
      <ModelGroupsRow
        namespace={state.namespaces.get(ORCHESTRATION_NS)}
        api={api}
        readOnly={!state.writable}
        picker={picker}
        t={t}
        modelT={modelT}
        onSaved={() => void controller.load()}
      />
      {/* Extensions (pool usage & quota, catalog helpers). Rendered FULL-WIDTH
          below the master-detail row: inside the flex row it became a third
          column that compressed the provider list and detail into unusable
          widths. */}
      {renderSlot('settings.models.footer', {})}
    </div>
  )
}

/** Formats a provider's target label (e.g. "DeepSeek (deepseek-official)"). */
export function providerTargetLabel(target: { provider: string; displayName: string }): string {
  return target.displayName === target.provider ? target.displayName : `${target.displayName} (${target.provider})`
}

/** Injects a provider target label into a localized template string. */
export function providerCopy(template: string, target: { provider: string; displayName: string }): string {
  return template.replace('{provider}', () => providerTargetLabel(target))
}

/** Returns whether a provider row requires setup. */
export function needsSetup(row: ProviderRow | undefined, readOnly: boolean): boolean {
  return !readOnly && !row?.configured
}

/**
 * Helper to remove a provider route from settings. The order is the delete
 * dialog's: reference cleanup first (a route that leaves settings vanishes
 * from the page, so a failed cleanup could never be retried), then the fenced
 * route removal, then the credential. A credential failure does not abort —
 * the route is already gone, and the returned text says so. A route removal
 * failure after a committed cleanup leaves references reset while the route
 * exists; the retry re-runs the idempotent cleanup.
 * @param face - settings + credentials Remote faces and copy.
 * @param _controller - unused; kept for the existing call shape.
 * @param target - the profile address, optional credential reference, route id.
 * @returns null once removed (a leftover credential still returns its text), or the failure text.
 */
export async function removeProviderProfile(
  face: { api: Pick<ModelsWire, 'settings' | 'credentials'>; t?: (key: keyof typeof en, params?: Record<string, unknown>) => string },
  _controller: ModelsSettingsStore,
  target: { settingsNs: string; settingsPath: string[]; credentialRef?: string; provider?: string },
): Promise<string | null> {
  // The profile path ends in the route id by construction; an explicit
  // provider wins for a shipped namespace whose address carries no id.
  const removedProvider = target.provider ?? target.settingsPath[target.settingsPath.length - 1]
  if (removedProvider !== undefined && removedProvider !== '') {
    const cleanup = await cleanupRemovedRoute(face.api, removedProvider)
    if (cleanup.error !== null) return cleanupFailureText(face.t, cleanup.error)
  }

  // An empty settings path means the shipped route's address is its whole
  // namespace: removal is the namespace's own `disabled` flag.
  const shipped = target.settingsPath.length === 0
  const outcome = await applyFenced(face.api, target.settingsNs, () => {
    const ops: SettingsPathOpView[] = shipped
      ? [{ op: 'set', path: ['disabled'], value: true }]
      : [{ op: 'unset', path: target.settingsPath }]
    return { ops }
  })
  if (outcome.error !== null) return fencedFailureText(face.t, outcome.error)

  // The credential goes last and its failure never aborts: the route is gone,
  // and the returned text reports the leftover so the caller does not read it
  // as an untouched route.
  if (!shipped && target.credentialRef) {
    const credRes = await face.api.credentials.unset(target.credentialRef)
    if (!credRes.ok) {
      return face.t?.('deleteCredentialFailed', {
        provider: removedProvider ?? target.settingsNs,
        reason: credRes.error.message,
      }) ?? credRes.error.message
    }
  }
  return null
}
