import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { liveProviderTemplates, applyProviderPresetOverrides, type ProviderTemplate } from './provider-templates.ts'
import type { ProviderPresetOverrides } from './provider-overrides.ts'
import { useHeavyManifestState } from './heavy-manifest-source.ts'
import { resolveHeavyInstall, type HeavyProviderManifest } from './heavy-providers.ts'
import { deriveKeyRef, messageOf, type ModelsWire } from './store.ts'
import { applyFenced, fencedFailureText } from './fenced-mutate.ts'
import { refreshRouteViaPlugin } from './provider-sync-rpc.ts'
import { applyRefreshedModels, type RefreshedCurrentRow } from './provider-sync-apply.ts'
import { normalizeReasoningEfforts, withAdoptedReasoningEfforts } from './reasoning-efforts.ts'
import { OPENAI_BASE_URL_EXAMPLE } from './endpoint-defaults.ts'
import { heavyApi, pollHeavyJob, type HeavyJobView, type HeavyStatusView } from './heavy-rpc.ts'
import { HeavyPreflightNote, resolveDashboardUrl, isBrowserRemoteFromHost } from './HeavyProviderStatus.tsx'
import { HeavyProviderDocs } from './HeavyProviderDocs.tsx'
import { IconSearch, IconServer } from './capability-icons.tsx'
import type { en } from './locales.ts'
import styles from './ModelsSection.module.css'
import modalStyles from './AddProviderModal.module.css'

export interface AddProviderModalProps {
  open: boolean
  taken: readonly string[]
  protocols: readonly string[]
  /**
   * Operator overrides for the preset catalog
   * (`enpoi-orchestration.uiPreferences.providerCatalog`): a hidden preset is
   * absent from every list here, and keyless/popular verdicts are replaced.
   * The Models page keeps a configured route's own row regardless.
   */
  overrides?: ProviderPresetOverrides
  api: ModelsWire
  t: (key: keyof typeof en, params?: Record<string, unknown>) => string
  readOnly: boolean
  /**
   * Close the modal; `created` marks a route that was stored. The returned
   * promise settles after the owner refreshed its provider list, so the modal
   * stays up until the new route is visible behind it.
   */
  onClose: (created?: boolean) => void | Promise<void>
}

/** Unique route id: base, then base-1, base-2... until free. */
function uniqueId(base: string, taken: readonly string[]): string {
  let candidate = base
  let counter = 1
  while (taken.includes(candidate)) {
    candidate = `${base}-${counter++}`
  }
  return candidate
}

/**
 * The origin of one manifest address. The custom-instance field takes an
 * origin only — the host applies the manifest's declared endpoint and health
 * paths to it — so its placeholder must not suggest a path suffix.
 */
function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return url
  }
}

/**
 * Whether this provider's official installer generates and stores the route
 * key itself. The host install RPC ignores a client-supplied key for exactly
 * this provider; the form mirrors that verdict instead of collecting a value
 * the installer will never use.
 * @param manifest - the selected heavy manifest.
 * @returns whether the local install is self-keying.
 */
function isSelfKeyingInstaller(manifest: HeavyProviderManifest | undefined): boolean {
  return manifest?.id === 'cliproxyapi'
}

/** Parse the manual model list: one id per line or comma, blanks dropped. */
function parseModelIds(text: string): string[] {
  return text.split(/[\n,]/).map(entry => entry.trim()).filter(entry => entry !== '')
}

/** One endpoint-interrogation answer at the modal's own boundary. */
type DiscoveryAnswer = { models: readonly { id: string }[] } | { message: string }

/**
 * One model row the discovery endpoint reports for a route. The shared wire
 * type names the minimum; a discovery may disclose capabilities beyond it
 * (modalities, tools, reasoning, price, gate markers), and adoption carries
 * what the stored profile can express instead of dropping it.
 */
type DiscoveredModel = {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  inputModalities?: readonly string[]
  reasoning?: boolean | object
  /** An explicit `false` disables reasoning; `{}` states no selectable level. */
  reasoningEfforts?: false | Record<string, unknown>
  supported_parameters?: string[]
  tools?: boolean
  cost?: unknown
  gated?: boolean
  gateReason?: string
  isFree?: boolean
  /** Where the row came from: a live endpoint listing or the installed catalog. */
  source?: 'endpoint' | 'catalog'
  /** Why the installed catalog answered instead of the endpoint. */
  fallbackReason?: string
}

/**
 * The warning text for a discovery answer the installed catalog answered.
 * A 401 on a catalog-backed route otherwise reads as a successful discovery.
 * @param models - one discovery answer.
 * @param t - the add form translate.
 * @returns the warning text, or undefined for a live endpoint answer.
 */
function catalogFallbackNotice(
  models: readonly DiscoveredModel[],
  t: (key: keyof typeof en, params?: Record<string, unknown>) => string,
): string | undefined {
  const fallback = models.find(model => model.source === 'catalog')
  if (fallback === undefined) return undefined
  return fallback.fallbackReason === undefined || fallback.fallbackReason.trim() === ''
    ? t('discoveryCatalogFallbackNoReason')
    : t('discoveryCatalogFallback', { reason: fallback.fallbackReason })
}

/**
 * One discovered model as the stored profile carries it. A field the discovery
 * did not disclose stays out; a gate reason rides its gate. The reasoning
 * ladder adopts through the shared normalization: an explicit empty ladder is
 * omitted because the settings schema refuses it, while a disclosed `false`
 * and a valid ladder (including its `off` meaning) are preserved. The
 * settings schema tolerates the capability keys the profile type does not
 * enumerate — the provider sync writes the same ones.
 * @param model - one row of a discovery answer.
 * @returns the settings `models` entry for that row.
 */
function adoptedModel(model: DiscoveredModel): RefreshedCurrentRow & Record<string, unknown> {
  const ladder = normalizeReasoningEfforts(model.reasoningEfforts)
  return {
    id: model.id,
    ...model.name !== undefined && model.name !== model.id ? { name: model.name } : {},
    ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
    ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
    ...model.inputModalities === undefined || model.inputModalities.length === 0
      ? {} : { input: [...model.inputModalities] },
    ...model.reasoning === undefined ? {} : { reasoning: model.reasoning },
    ...ladder.value === undefined ? {} : { reasoningEfforts: ladder.value },
    ...model.supported_parameters === undefined ? {} : { supported_parameters: model.supported_parameters },
    ...model.tools === undefined ? {} : { tools: model.tools },
    ...model.cost === undefined ? {} : { cost: model.cost },
    ...model.gated === true ? { gated: true } : {},
    ...model.gated === true && model.gateReason !== undefined ? { gateReason: model.gateReason } : {},
    ...model.isFree === undefined ? {} : { isFree: model.isFree },
  }
}

export function AddProviderModal(props: AddProviderModalProps): ReactNode {
  const { open, taken, protocols, overrides, api, t, readOnly, onClose } = props
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<ProviderTemplate | 'empty' | null>(null)

  // Form fields
  const [providerId, setProviderId] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [protocol, setProtocol] = useState<string>('openai-completions')
  const [baseURL, setBaseURL] = useState('')
  const [sessionHeader, setSessionHeader] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [discovering, setDiscovering] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Manual model ids: the fallback whenever the endpoint's /models listing
  // cannot describe the route (a config-only route or an offline endpoint).
  const [manualModels, setManualModels] = useState('')
  // Set when the route is stored but resolves no models: the modal stays open
  // with discovery and manual-list paths instead of a dead end.
  const [recovery, setRecovery] = useState<{ message: string } | null>(null)
  // Heavy-provider flow: mode choice, optional unified key, detection, progress.
  const [heavyMode, setHeavyMode] = useState<'reuse' | 'local'>('reuse')
  // A ref, not state: the status fetch resolves after the selection handler,
  // and a stale closure would keep suppressing (or applying) the default.
  const heavyModeTouched = useRef(false)
  const [heavyKey, setHeavyKey] = useState('')
  // Custom-instance fallback (service manifests only): the operator types the
  // address the route should use when detection finds nothing (or they pick
  // it explicitly). Empty keeps detection / the declared endpoint.
  const [heavyCustomBase, setHeavyCustomBase] = useState('')
  const [heavyStatus, setHeavyStatus] = useState<HeavyStatusView | null>(null)
  const [heavyWarning, setHeavyWarning] = useState<string | null>(null)
  const [heavyChecking, setHeavyChecking] = useState(false)
  const [heavyJob, setHeavyJob] = useState<HeavyJobView | null>(null)
  // The running install poll's abort handle: closing the modal stops the
  // polled job cleanly instead of leaving the request loop running.
  const heavyPollAbort = useRef<AbortController | null>(null)
  const statusGeneration = useRef(0)
  const currentManifestId = useRef<string | null>(null)
  // Whether this add already wrote a route. A warning reply keeps the dialog
  // open, and closing it then must still refresh the page behind it.
  const routeCreated = useRef(false)

  // The listing is rebuilt from the current manifest table: the host reply
  // replaces the labelled fallback heavy rows without a page copy. Operator
  // overrides apply on top: hidden presets leave every list here, while the
  // Models page's own configured rows are unaffected.
  const manifestState = useHeavyManifestState()
  const templates = useMemo(
    () => applyProviderPresetOverrides(liveProviderTemplates(), overrides ?? {}),
    [manifestState, overrides],
  )

  const filtered = useMemo(() => {
    const q = search.toLowerCase().trim()
    if (!q) return templates
    return templates.filter(
      p => p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q),
    )
  }, [search, templates])

  const heavyTemplates = useMemo(
    () => templates.filter(p => p.heavy !== undefined),
    [templates],
  )

  // The Popular group follows the generated `popular` rank, so the shipped
  // order lives in the data; an override-administered provider sorts after
  // every ranked row (stable sort keeps catalog order among equals).
  const popular = useMemo(
    () => templates
      .filter(tpl => tpl.popular !== undefined)
      .toSorted((left, right) => (left.popular ?? 0) - (right.popular ?? 0)),
    [templates],
  )

  const keylessSelected = selected !== 'empty' && selected !== null && selected.keyless === true
  // The convention reference the selected preset names, when it names one:
  // the key field probes it so its label cannot read as a key already in
  // place while nothing resolves it.
  const presetEnvRef = selected !== null && selected !== 'empty' && !keylessSelected
    && selected.env.length > 0
    ? selected.env[0]
    : undefined
  const [envRefAnswer, setEnvRefAnswer] = useState<{ ref: string; configured: boolean } | undefined>(undefined)
  // An answer belongs to the reference it described: a selected preset reads
  // only its own answer, so a late reply for a previously selected route
  // cannot lend this field a claim.
  const envRefConfigured = presetEnvRef !== undefined && envRefAnswer?.ref === presetEnvRef
    ? envRefAnswer.configured
    : undefined
  useEffect(() => {
    if (!open || presetEnvRef === undefined) return
    void api.credentials.describe([presetEnvRef]).then((response) => {
      if (!response.ok) return
      const described = response.value[presetEnvRef]
      if (described !== undefined) setEnvRefAnswer({ ref: presetEnvRef, configured: described.configured })
    }).catch(() => {
      // A refused describe leaves the field with no configured claim.
    })
  }, [open, api.credentials, presetEnvRef])

  // Reopening starts from the template list: a form left over from the last
  // add would otherwise hide the created route behind its old slug and make
  // the same id read as taken instead of showing the fresh list.
  useEffect(() => {
    if (open) return
    heavyPollAbort.current?.abort()
    heavyPollAbort.current = null
    setSearch('')
    setSelected(null)
    setProviderId('')
    setDisplayName('')
    setBaseURL('')
    setApiKey('')
    setBusy(false)
    setDiscovering(false)
    setError(null)
    setManualModels('')
    setRecovery(null)
    setHeavyMode('reuse')
    setHeavyKey('')
    setHeavyCustomBase('')
    setHeavyStatus(null)
    setHeavyWarning(null)
    setHeavyChecking(false)
    setHeavyJob(null)
    heavyModeTouched.current = false
    currentManifestId.current = null
    statusGeneration.current += 1
    routeCreated.current = false
  }, [open])

  if (!open) return null

  // A preset that names an environment reference genuinely needs a key: say so
  // plainly while still allowing a save without one (the route stays
  // repairable from the Models page).
  const needsKeyHint = selected !== 'empty' && selected !== null && !keylessSelected
    && selected.env.length > 0 && apiKey.trim().length === 0
  const heavy: HeavyProviderManifest | undefined = selected !== 'empty' && selected !== null ? selected.heavy : undefined
  const heavyUnsupported = heavy?.unsupported

  const refreshHeavyStatus = (manifest: HeavyProviderManifest, gen: number) => {
    setHeavyChecking(true)
    void heavyApi.status(manifest.id).then((result) => {
      // Discard if the selected provider changed or a newer status check started
      if (currentManifestId.current !== manifest.id || statusGeneration.current !== gen) {
        return
      }
      if (result.ok) {
        setHeavyStatus(result.value)
        const isService = (manifest.delivery ?? 'service') === 'service'
        const isConfigured = result.value.configured
        const isHealthy = result.value.health.ok
        const hasDetected = result.value.detectedEndpoint !== undefined
        const healthStatus = result.value.health.status
        const isAuthRequired = healthStatus === 401 || healthStatus === 403

        // Auto-local only service && !configured && health.ok!==true && no detectedEndpoint && not401/403.
        // Direct CommandCode MUST stay reuse even no detection; healthy custom endpoints stay reuse; win32 Create allowed reuse.
        if (
          isService &&
          !isConfigured &&
          !isHealthy &&
          !hasDetected &&
          !isAuthRequired &&
          !heavyModeTouched.current
        ) {
          setHeavyMode('local')
        }
      }
      setHeavyChecking(false)
    })
  }

  const handleSelect = (tpl: ProviderTemplate | 'empty') => {
    setSelected(tpl)
    setError(null)
    setManualModels('')
    setRecovery(null)
    setHeavyStatus(null)
    setHeavyWarning(null)
    setHeavyJob(null)
    setHeavyKey('')
    setHeavyCustomBase('')
    setHeavyMode('reuse')
    heavyModeTouched.current = false
    const manifestId = tpl !== 'empty' && tpl.heavy !== undefined ? tpl.heavy.id : null
    currentManifestId.current = manifestId
    const gen = ++statusGeneration.current
    if (tpl === 'empty') {
      setProviderId(uniqueId('provider', taken))
      setDisplayName(t('emptyProviderName'))
      setProtocol(protocols.includes('openai-completions') ? 'openai-completions' : protocols[0] || 'openai-completions')
      setBaseURL('')
      setSessionHeader('')
      setApiKey('')
      return
    }
    setProviderId(tpl.heavy !== undefined ? tpl.id : uniqueId(tpl.id, taken))
    setDisplayName(tpl.name)
    setProtocol(protocols.includes(tpl.protocol) ? tpl.protocol : protocols[0] || tpl.protocol)
    setBaseURL(tpl.baseURL)
    // Routing-affinity routes (opencode Zen Go) need the session header on
    // every request; the preset carries it so a picker-added route works.
    setSessionHeader(tpl.sessionHeader ?? '')
    setApiKey('')
    if (tpl.heavy !== undefined && tpl.heavy.unsupported === undefined) refreshHeavyStatus(tpl.heavy, gen)
  }

  const handleBack = () => {
    currentManifestId.current = null
    statusGeneration.current += 1
    setSelected(null)
    setError(null)
  }

  /** The heavy add: reuse writes the route after a probe; local runs the polled job. */
  const handleHeavyCreate = async (manifest: HeavyProviderManifest) => {
    setHeavyJob(null)
    if (manifest.unsupported !== undefined) {
      setError(`${manifest.unsupported.reason} (${manifest.unsupported.plannedWith})`)
      return
    }
    if (heavyMode === 'reuse') {
      // The custom instance URL is a reuse-only, service-only fallback: a
      // direct vendor route has no on-device instance to retarget.
      const customBase = manifest.delivery === 'direct' ? undefined : heavyCustomBase.trim()
      const result = await heavyApi.reuse(manifest.id, heavyKey, customBase)
      if (!result.ok) {
        setError(result.message)
        return
      }
      // The route namespace of a custom-protocol provider is mounted only
      // after the profile build + restart; report the ordering fact instead
      // of a route that was never written.
      if (result.value.pendingRestart !== undefined) {
        setError(result.value.pendingRestart.message)
        return
      }
      if (result.value.blocked !== undefined) {
        setError(`${result.value.blocked.reason} (${result.value.blocked.plannedWith})`)
        return
      }
      routeCreated.current = true
      const catalog = result.value.catalog
      if (catalog !== undefined && (catalog.state === 'failed' || catalog.state === 'unauthorized')) {
        setHeavyWarning(t('heavyReuseCatalogFailed', {
          state: catalog.state,
          detail: catalog.error === undefined ? '' : ` (${catalog.error})`,
        }))
        return
      }
      await onClose(true)
      return
    }
    const started = await heavyApi.install(manifest.id, isSelfKeyingInstaller(manifest) ? undefined : heavyKey)
    if (!started.ok) {
      setError(started.message)
      return
    }
    // Same ordering fact reuse reports: the local install cannot write its
    // route until the profile build + restart mounts the namespace.
    if (started.value.pendingRestart !== undefined) {
      setError(started.value.pendingRestart.message)
      return
    }
    if (started.value.blocked !== undefined) {
      setError(`${started.value.blocked.reason} (${started.value.blocked.plannedWith})`)
      return
    }
    if (started.value.job !== undefined) setHeavyJob(started.value.job)
    // One abort handle owns this poll: a modal close aborts the loop at its
    // next sleep, and a fresh install aborts any previous one.
    heavyPollAbort.current?.abort()
    const controller = new AbortController()
    heavyPollAbort.current = controller
    const final = await pollHeavyJob(manifest.id, setHeavyJob, { signal: controller.signal })
    if (controller.signal.aborted) return
    if (final?.state === 'succeeded') {
      routeCreated.current = true
      await onClose(true)
      return
    }
    setError(final?.error ?? t('heavyFailed'))
  }

  /** Ask the endpoint what it serves, at the modal's own error boundary. */
  const runDiscovery = async (id: string, cleanKey: string): Promise<DiscoveryAnswer> => {
    try {
      const discovery = await api.llm.discoverModels('llm-pi-ai', {
        provider: id,
        baseURL: baseURL.trim(),
        api: protocol,
        ...(cleanKey.length > 0 ? { apiKey: cleanKey } : {}),
      })
      if (!discovery.ok) return { message: discovery.error.message }
      // The Host filters a stored route itself; a first write that was refused
      // left no route, so the plan's list is applied here as well.
      const include = selected === 'empty' ? undefined : selected?.includeModels
      return {
        models: include === undefined
          ? discovery.value
          : discovery.value.filter(model => include.includes(model.id)),
      }
    } catch (err) {
      return { message: messageOf(err) }
    }
  }

  /** Persist discovered models onto the stored route with a fenced leaf write. */
  const storeDiscovered = async (id: string, models: readonly DiscoveredModel[]): Promise<boolean> => {
    const value = models.map(adoptedModel)
    const outcome = await applyFenced(api, 'llm-pi-ai', () => ({
      ops: [{ op: 'set', path: ['providers', id, 'models'], value: value as unknown as JsonValue }],
    }))
    if (outcome.error !== null) {
      setError(fencedFailureText(t, outcome.error))
      return false
    }
    return true
  }

  /** The route profile for the current form, carrying the given model ids. */
  const profileFor = (id: string, modelIds: readonly string[], discovered?: readonly DiscoveredModel[]): Record<string, unknown> => {
    const cleanKey = apiKey.trim()
    const needsPlaceholderModel = selected === 'empty' && modelIds.length === 0 && discovered === undefined
    return {
      displayName: displayName.trim() || id,
      api: protocol,
      baseURL: baseURL.trim(),
      ...sessionHeader.length > 0 ? { sessionHeader } : {},
      ...selected !== 'empty' && selected?.compat !== undefined ? { compat: selected.compat } : {},
      ...selected !== 'empty' && selected?.includeModels !== undefined
        ? { includeModels: [...selected.includeModels] } : {},
      // A keyless preset stores its reference too, so a key supplied later
      // authenticates the paid/BYOK path; without one the route serves
      // anonymously.
      ...keylessSelected
        ? { keyless: true, apiKeyEnv: deriveKeyRef(id) }
        : cleanKey.length > 0 ? { apiKeyEnv: deriveKeyRef(id) } : {},
      ...needsPlaceholderModel ? { models: [{ id: 'auto' }] } : {},
      ...modelIds.length > 0 ? { models: modelIds.map(modelId => ({ id: modelId })) } : {},
      ...discovered !== undefined ? { models: discovered.map(adoptedModel) } : {},
    }
  }

  /** Store the provider profile, saving a typed credential first. */
  const storeProfile = async (id: string, modelIds: readonly string[], discovered?: readonly DiscoveredModel[]): Promise<boolean> => {
    const cleanKey = apiKey.trim()
    if (cleanKey.length > 0) {
      const credRes = await api.credentials.set(deriveKeyRef(id), cleanKey)
      if (!credRes.ok) {
        setError(credRes.error.message)
        return false
      }
    }
    // The draft profile is rebuilt per attempt; the fence only needs the fresh
    // revision, because a create owns the whole `providers.<id>` node.
    const outcome = await applyFenced(api, 'llm-pi-ai', () => ({
      ops: [{ op: 'set', path: ['providers', id], value: profileFor(id, modelIds, discovered) as JsonValue }],
    }))
    if (outcome.error !== null) {
      setError(fencedFailureText(t, outcome.error))
      return false
    }
    return true
  }

  /**
   * Converge a freshly stored route onto the provider-sync plugin's canonical
   * membership. The add's discovery lists the endpoint's raw live catalog;
   * the plugin owns the authoritative membership (catalog confirmation,
   * protections, shrink guards) and its `providerSync.refreshRoute` RPC
   * returns the same plan the hourly pass computes. Applying that plan through
   * the Models page's replace semantics (the detail panel's catalog refresh,
   * shared in provider-sync-apply) leaves the stored route at canonical
   * membership from its first render.
   *
   * Best-effort by design: the plugin is optional, so an RPC that is
   * unavailable, refused, malformed, or degraded — or a rejected convergence
   * write — keeps the discovered list exactly as stored, silently and without
   * failing the add.
   * @param id - the route key just stored.
   * @param discovered - the discovered records just persisted; a row the plan
   *   omits but never reports removed survives with its own fields.
   */
  const convergeStoredRoute = async (id: string, discovered: readonly RefreshedCurrentRow[]): Promise<void> => {
    const answer = await refreshRouteViaPlugin(id)
    if (!answer.ok || answer.value.degraded) return
    // The host answer is the canonical membership, but a degraded or older
    // sync may still hand back an empty ladder the settings schema refuses;
    // the shared normalization keeps the persisted route valid either way.
    const merged = applyRefreshedModels(
      discovered,
      answer.value.models.map(withAdoptedReasoningEfforts),
      answer.value.removed,
    )
    try {
      await applyFenced(api, 'llm-pi-ai', () => ({
        ops: [{ op: 'set', path: ['providers', id, 'models'], value: merged as unknown as JsonValue }],
      }))
    } catch {
      // A rejected convergence write keeps the discovered list: the optional
      // plugin must never fail an otherwise successful add.
    }
  }

  /**
   * Whether this route still needs models listed: an adapter that knows the
   * route only because configuration declared it (llm-pi-ai's `declared`
   * flag) resolves nothing without a model list, and a stored route carrying a
   * catalog diagnostic resolves nothing either. An unanswerable directory
   * read keeps the safe assumption that models are required.
   */
  const routeNeedsModels = async (id: string): Promise<boolean> => {
    try {
      const directory = await api.llm.listConfigurableProviders()
      if (!directory.ok) return true
      const entry = directory.value.find(candidate => candidate.provider === id)
      return entry?.declared === true || entry?.error !== undefined
    } catch {
      return true
    }
  }

  /** The route was stored but no models arrived: keep the modal repairable. */
  const enterRecovery = (message: string): void => {
    setRecovery({ message })
    setDiscovering(false)
    setBusy(false)
  }

  /** Retry the endpoint's /models listing from the recovery panel. */
  const retryDiscovery = async (): Promise<void> => {
    const id = providerId.trim().toLowerCase()
    setBusy(true)
    setError(null)
    setDiscovering(true)
    try {
      const answer = await runDiscovery(id, apiKey.trim())
      if ('models' in answer && answer.models.length > 0) {
        // The full profile is rewritten: a rejected first write left no route,
        // so a models-only write would store a partial profile.
        if (await storeProfile(id, [], answer.models)) {
          await convergeStoredRoute(id, answer.models.map(adoptedModel))
          const fallback = catalogFallbackNotice(answer.models, t)
          if (fallback !== undefined) {
            routeCreated.current = true
            enterRecovery(fallback)
            return
          }
          await onClose(true)
        }
        return
      }
      enterRecovery('models' in answer ? t('addNoModelsFound') : answer.message)
    } catch (err) {
      // A rejected write must not leave the panel spinning: report it and keep
      // the manual list usable.
      enterRecovery(messageOf(err))
    } finally {
      setDiscovering(false)
      setBusy(false)
    }
  }

  /** Save the typed model ids onto the stored route and close. */
  const saveManualModels = async (): Promise<void> => {
    const id = providerId.trim().toLowerCase()
    const manual = parseModelIds(manualModels)
    if (manual.length === 0) return
    setBusy(true)
    setError(null)
    try {
      if (await storeProfile(id, manual)) await onClose(true)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  const handleCreate = async () => {
    const id = providerId.trim().toLowerCase()
    if (!id || !/^[a-z][a-z0-9-_]*$/.test(id)) {
      setError(t('customRouteInvalid'))
      return
    }
    if (taken.includes(id)) {
      setError(t('customRouteTaken'))
      return
    }
    if (!heavy && !baseURL.trim()) {
      setError(t('customNeedsBaseUrl'))
      return
    }

    setBusy(true)
    setError(null)
    setRecovery(null)

    try {
      if (heavy !== undefined) {
        setDiscovering(heavyMode === 'reuse')
        await handleHeavyCreate(heavy)
        return
      }
      const cleanKey = apiKey.trim()
      const manual = parseModelIds(manualModels)

      // The typed credential serves the add and the later paid path alike.
      if (cleanKey.length > 0) {
        const credRes = await api.credentials.set(deriveKeyRef(id), cleanKey)
        if (!credRes.ok) {
          setError(credRes.error.message)
          setBusy(false)
          return
        }
      }

      // Create the route profile under the namespace revision fence. The
      // profile is the draft of this add and is rebuilt on every attempt.
      const outcome = await applyFenced(api, 'llm-pi-ai', () => ({
        ops: [{ op: 'set', path: ['providers', id], value: profileFor(id, manual) as JsonValue }],
      }))

      if (outcome.error !== null) {
        const message = fencedFailureText(t, outcome.error)
        // A stored route whose adapter cannot resolve it is repairable on the
        // spot: the recovery panel offers discovery and the manual list.
        if (/resolves no models/.test(message)) {
          enterRecovery(message)
          return
        }
        setError(message)
        setBusy(false)
        return
      }

      if (manual.length > 0) {
        await onClose(true)
        return
      }

      // Discovery is part of the add: the new route's models land without a
      // manual refresh. A refusal or an empty listing keeps the modal open
      // with the recovery paths instead of closing on a dead route.
      setDiscovering(true)
      const answer = await runDiscovery(id, cleanKey)
      if ('models' in answer && answer.models.length > 0) {
        // A refused model-list write keeps the panel open with its message:
        // closing here would hide the route's missing models behind a
        // refresh that cannot resolve them.
        if (!await storeDiscovered(id, answer.models)) return
        await convergeStoredRoute(id, answer.models.map(adoptedModel))
        const fallback = catalogFallbackNotice(answer.models, t)
        if (fallback !== undefined) {
          routeCreated.current = true
          enterRecovery(fallback)
          return
        }
        await onClose(true)
        return
      }
      const needsModels = selected === 'empty' ? false : await routeNeedsModels(id)
      setDiscovering(false)
      if (!needsModels) {
        // The installed catalog describes this route (or the empty provider
        // keeps its placeholder model); the models are optional.
        await onClose(true)
        return
      }
      enterRecovery('models' in answer ? t('addNoModelsFound') : answer.message)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
      setDiscovering(false)
    }
  }

  const heavyLocalInstall = heavy !== undefined ? resolveHeavyInstall(heavy.local, heavyStatus?.platform ?? '') : undefined
  const heavyLocalUnsupported = heavy !== undefined && heavyMode === 'local' && (
    heavyLocalInstall?.unsupported !== undefined || heavyStatus?.preflight?.path === 'unsupported'
  )

  return (
    <Modal
      open={open}
      onClose={() => { if (!busy || heavyJob?.state !== 'running') void onClose(routeCreated.current) }}
      title={selected === null ? t('add') : t('addProviderTitle', { provider: displayName || t('provider') })}
      closeLabel={t('close')}
      className={`${styles['addProviderDialog'] ?? ''} ${modalStyles.dialog ?? ''}`}
      contentClassName={modalStyles.content ?? ''}
      footer={
        selected === null ? (
          <Button variant="outline" onClick={() => { void onClose(false) }}>
            {t('cancel')}
          </Button>
        ) : (
          <>
            <Button variant="ghost" disabled={busy} onClick={handleBack}>
              {t('back')}
            </Button>
            <Button
              variant="primary"
              disabled={busy || readOnly || heavyUnsupported !== undefined || heavyLocalUnsupported}
              onClick={() => { void handleCreate() }}
            >
              {heavy !== undefined && busy && heavyJob?.state === 'running'
                ? t('heavyInstalling')
                : discovering ? t('discovering') : busy ? t('creating') : t('create')}
            </Button>
          </>
        )
      }
    >
      {selected === null ? (
        <div className={styles['templatePickerContainer']}>
          <div className={styles['templateSearchRow']}>
            <div className={styles['searchWrap']}>
              <IconSearch size={14} />
              <input
                className={styles['searchInput']}
                type="text"
                placeholder={t('addSearchPlaceholder', { count: templates.length })}
                value={search}
                onChange={e => setSearch(e.target.value)}
                autoFocus
              />
            </div>
            <Button variant="outline" className={styles['customBtn']} onClick={() => handleSelect('empty')}>
              {t('emptyProvider')}
            </Button>
          </div>

          <div className={styles['templateGrid']}>
            {search.trim() === '' ? (
              <>
                <div className={styles['templateGroupLabel']}>{t('popularGroup')}</div>
                {popular.map(tpl => (
                  <TemplateCard key={tpl.id} tpl={tpl} onSelect={handleSelect} configured={taken.includes(tpl.id)} t={t} />
                ))}
                <div className={styles['templateGroupLabel']}>{t('allProvidersGroup')}</div>
                {filtered.filter(tpl => tpl.heavy === undefined).map(tpl => (
                  <TemplateCard key={tpl.id} tpl={tpl} onSelect={handleSelect} configured={taken.includes(tpl.id)} t={t} />
                ))}
                {/* Self-hosted/heavy providers render in their own labelled
                    group AFTER the mainstream catalog; search still finds
                    them through the flat filtered list above. */}
                <div className={styles['templateGroupLabel']}>{t('heavyGroup')}</div>
                {heavyTemplates.map(tpl => (
                  <TemplateCard key={tpl.id} tpl={tpl} onSelect={handleSelect} configured={taken.includes(tpl.id)} t={t} />
                ))}
              </>
            ) : (
              filtered.map(tpl => (
                <TemplateCard key={tpl.id} tpl={tpl} onSelect={handleSelect} configured={taken.includes(tpl.id)} t={t} />
              ))
            )}
            {filtered.length === 0 && (
              <div className={styles['emptySidebar']}>{t('noProvidersMatch', { query: search })}</div>
            )}
          </div>
        </div>
      ) : (
        <div className={styles['addForm']}>
          {error && <div className={styles['formError']}>{error}</div>}
          {heavyWarning !== null && (
            <div className={styles['formError']} data-heavy-catalog-warning role="alert">{heavyWarning}</div>
          )}

          {recovery !== null && (
            <div className={styles['recoveryPanel']} data-add-recovery role="alert">
              <strong>{t('addRecoveryTitle')}</strong>
              <p>{t('addRecoveryBody')}</p>
              <p className={styles['recoveryDetail']}>{recovery.message}</p>
              <div className={styles['recoveryActions']}>
                <Button variant="outline" disabled={busy} onClick={() => { void retryDiscovery() }}>
                  {t('addDiscoverRetry')}
                </Button>
                <Button
                  variant="primary"
                  disabled={busy || parseModelIds(manualModels).length === 0}
                  onClick={() => { void saveManualModels() }}
                >
                  {t('addSaveModels')}
                </Button>
                <Button variant="ghost" disabled={busy} onClick={() => { void onClose(true) }}>
                  {t('addRecoveryClose')}
                </Button>
              </div>
            </div>
          )}

          <div className={styles['field']}>
            <label className={styles['fieldLabel']}>{t('customDisplayName')}</label>
            <input
              className={styles['input']}
              type="text"
              value={displayName}
              placeholder={t('customDisplayNamePlaceholder')}
              onChange={e => setDisplayName(e.target.value)}
              disabled={busy || readOnly || heavy !== undefined}
            />
          </div>

          <div className={styles['fieldGrid']}>
            <div className={styles['field']}>
              <label className={styles['fieldLabel']}>{t('providerIdLabel')}</label>
              <input
                className={styles['input']}
                type="text"
                value={providerId}
                placeholder={t('customRoutePlaceholder')}
                onChange={e => setProviderId(e.target.value.toLowerCase().replace(/[^a-z0-9-_]/g, ''))}
                disabled={busy || readOnly || heavy !== undefined}
              />
            </div>

            <div className={styles['field']}>
              <label className={styles['fieldLabel']}>{t('customApi')}</label>
              <select
                className={`${styles['input']} ${styles['selectInput']}`}
                value={protocol}
                onChange={e => setProtocol(e.target.value)}
                disabled={busy || readOnly}
              >
                {protocols.map(p => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {heavy === undefined ? (
            <>
              <div className={styles['field']}>
                <label className={styles['fieldLabel']}>{t('customBaseUrlLabel')}</label>
                <input
                  className={styles['input']}
                  type="text"
                  value={baseURL}
                  placeholder={OPENAI_BASE_URL_EXAMPLE}
                  onChange={e => setBaseURL(e.target.value)}
                  disabled={busy || readOnly}
                />
              </div>

              <div className={styles['field']}>
                <label className={styles['fieldLabel']}>{t('keyInput')}</label>
                <input
                  className={styles['input']}
                  type="password"
                  value={apiKey}
                  placeholder={keylessSelected
                    ? t('keylessApiKeyPlaceholder')
                    : presetEnvRef === undefined
                      ? t('keyPlaceholderOptional')
                      : envRefConfigured === undefined
                        ? t('addEnvRefPending', { ref: presetEnvRef })
                        : envRefConfigured
                          ? t('addEnvRefConfigured').replace('{ref}', presetEnvRef)
                          : t('addEnvRefMissing').replace('{ref}', presetEnvRef)}
                  onChange={e => setApiKey(e.target.value)}
                  disabled={busy || readOnly}
                />
                {needsKeyHint && (
                  <p className={styles['presetMetaItem']} data-add-needs-key>{t('addNeedsKeyHint')}</p>
                )}
              </div>

              <div className={styles['field']}>
                <label className={styles['fieldLabel']}>{t('addModelsLabel')}</label>
                <textarea
                  className={`${styles['input']} ${styles['modelsInput']}`}
                  rows={3}
                  value={manualModels}
                  placeholder={t('addModelsHint')}
                  onChange={e => setManualModels(e.target.value)}
                  disabled={busy || readOnly}
                />
              </div>
            </>
          ) : (
            <HeavyProviderForm
              manifest={heavy}
              mode={heavyMode}
              selfKeyingLocal={isSelfKeyingInstaller(heavy)}
              onMode={(mode) => { heavyModeTouched.current = true; setHeavyMode(mode) }}
              keyValue={heavyKey}
              onKey={setHeavyKey}
              customBase={heavyCustomBase}
              onCustomBase={setHeavyCustomBase}
              status={heavyStatus}
              checking={heavyChecking}
              job={heavyJob}
              readOnly={readOnly}
              busy={busy}
              t={t}
              onCheck={() => refreshHeavyStatus(heavy, ++statusGeneration.current)}
            />
          )}

          {selected !== 'empty' && heavy === undefined && (
            <div className={styles['presetMeta']}>
              <span className={styles['presetMetaItem']}>
                {t('envLabel')} {selected.env.length > 0 ? selected.env.join(', ') : t('heavyNone')}
              </span>
              {keylessSelected && (
                <span className={styles['presetMetaItem']}>{t('keylessProviderHint')}</span>
              )}
              {selected.doc && (
                <a className={styles['presetMetaItem']} href={selected.doc} target="_blank" rel="noreferrer">
                  {t('docsLink')}
                </a>
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  )
}

/** The heavy-provider form: summary, quirks, browser badges, mode choice, progress. */
function HeavyProviderForm(props: {
  manifest: HeavyProviderManifest
  mode: 'reuse' | 'local'
  /** The local installer owns (generates and stores) the route key. */
  selfKeyingLocal: boolean
  onMode: (mode: 'reuse' | 'local') => void
  keyValue: string
  onKey: (value: string) => void
  customBase: string
  onCustomBase: (value: string) => void
  status: HeavyStatusView | null
  checking: boolean
  job: HeavyJobView | null
  readOnly: boolean
  busy: boolean
  t: (key: keyof typeof en, params?: Record<string, unknown>) => string
  onCheck: () => void
}): ReactNode {
  const {
    manifest, mode, selfKeyingLocal, onMode, keyValue, onKey, customBase, onCustomBase,
    status, checking, job, readOnly, busy, t, onCheck,
  } = props
  const disabled = busy || readOnly
  const platform = status?.platform
  const health = status?.health ?? null
  const activeEndpoint = mode === 'reuse'
    ? (customBase.trim() || status?.detectedEndpoint || manifest.reuse.baseURL)
    : (status?.detectedEndpoint || manifest.local.baseURL)
  const rawDashboardUrl = mode === 'local' ? (manifest.local.dashboardUrl ?? manifest.dashboardUrl) : manifest.dashboardUrl
  const dashboardUrl = resolveDashboardUrl(rawDashboardUrl, activeEndpoint, manifest)
  const dashboardRemoteHost = dashboardUrl ? isBrowserRemoteFromHost(dashboardUrl) : false
  const [docsOpen, setDocsOpen] = useState(false)
  const install = resolveHeavyInstall(manifest.local, platform ?? '')
  const isAuth = health?.status === 401 || health?.status === 403
  // Local mode of a self-keying installer: the generated key lives on the
  // host, so a client key field would collect a value the host never stores.
  const keyGeneratedByInstaller = selfKeyingLocal && mode === 'local'
  const installerKeyPath = status?.managementKeyPath ?? status?.bootstrapPath
  return (
    <div className={styles['heavyPanel']}>
      <p className={styles['heavySummary']}>{manifest.summary}</p>

      <div className={styles['heavyMetaRow']}>
        {dashboardUrl !== undefined && (
          <a
            className={styles['presetMetaItem']}
            href={dashboardUrl}
            target="_blank"
            rel="noreferrer"
            title={dashboardRemoteHost ? t('heavyDashboardHostLoopbackTitle') : undefined}
          >
            {t('heavyDashboard')} ↗{dashboardRemoteHost ? ` (${t('heavyHostLoopback')})` : ''}
          </a>
        )}
        {manifest.docsUrl !== undefined && (
          <a className={styles['presetMetaItem']} href={manifest.docsUrl} target="_blank" rel="noreferrer">
            {t('heavyDocs')} ↗
          </a>
        )}
        <span className={styles['heavyHealthBadge']} data-ok={isAuth ? 'auth' : health === null ? 'unknown' : health.ok ? 'true' : 'false'}>
          {health === null
            ? t('heavyHealthUnknown')
            : isAuth
              ? `${t('heavyHealthAuth')} · ${String(health.status)}`
              : health.ok
                ? t('heavyHealthOk')
                : t('heavyHealthDown')}
          {health?.status !== undefined && !isAuth ? ` · ${String(health.status)}` : ''}
        </span>
        <button type="button" className={styles['heavyLinkBtn']} onClick={onCheck} disabled={checking}>
          {checking ? t('heavyChecking') : t('heavyCheckNow')}
        </button>
      </div>

      {manifest.requiresBrowser.length > 0 && (
        <div className={styles['heavyBadges']}>
          {manifest.requiresBrowser.map(line => (
            <span key={line} className={styles['heavyBrowserBadge']} title={line}>
              {t('heavyBrowserBadge')}
            </span>
          ))}
        </div>
      )}

      <div className={styles['heavySectionLabel']}>{t('heavyQuirks')}</div>
      <ul className={styles['heavyList']}>
        {manifest.quirks.map(quirk => <li key={quirk}>{quirk}</li>)}
      </ul>

      {manifest.unsupported !== undefined ? (
        <div className={styles['heavyBlocked']}>
          <strong>{t('heavyBlockedTitle')}</strong>
          <p>{manifest.unsupported.reason}</p>
          <p className={styles['heavyBlockedHint']}>
            {t('heavyBlockedHint').replace('{planned}', manifest.unsupported.plannedWith)}
            {' · '}
            <a href={manifest.unsupported.reuseUrl} target="_blank" rel="noreferrer">{t('heavyReuseUrl')} ↗</a>
          </p>
        </div>
      ) : (
        <>
          <div className={styles['heavySectionLabel']}>{t('heavySummary')}</div>
          {/* Detection first, then the runtime preflight for the local path. */}
          <HeavyPreflightNote status={status} t={t} />
          <div className={styles['heavyModes']}>
            <label className={styles['heavyMode']}>
              <input
                type="radio"
                name="heavy-mode"
                checked={mode === 'reuse'}
                disabled={disabled}
                onChange={() => onMode('reuse')}
              />
              <span>
                <strong>{t('heavyReuse')}</strong>
                {status?.detectedEndpoint !== undefined && <em> · {t('heavyRecommended')}</em>}
                <span className={styles['heavyModeNote']}>{manifest.reuse.note}</span>
                <span className={styles['heavyModeNote']}>{manifest.reuse.baseURL}</span>
              </span>
            </label>
            <label className={styles['heavyMode']}>
              <input
                type="radio"
                name="heavy-mode"
                checked={mode === 'local'}
                disabled={disabled}
                onChange={() => onMode('local')}
              />
              <span>
                <strong>{t('heavyLocal')}</strong>
                <span className={styles['heavyModeNote']}>
                  {t('heavyDeps')}: {install.deps.join(', ')} · {t('heavyDisk')}: {install.diskHint}
                </span>
                <span className={styles['heavyModeNote']}>{manifest.local.baseURL}</span>
              </span>
            </label>
          </div>

          {/* Custom-instance fallback: a service manifest the detection did
              not find (or one the operator points elsewhere) can still be
              reused by typing its address. A direct vendor route has no
              on-device instance and never gets this field. */}
          {mode === 'reuse' && manifest.delivery !== 'direct' && (
            <div className={styles['field']}>
              <label className={styles['fieldLabel']}>{t('heavyCustomLabel')}</label>
              <input
                className={styles['input']}
                type="text"
                value={customBase}
                placeholder={originOf(manifest.reuse.baseURL)}
                onChange={e => onCustomBase(e.target.value)}
                disabled={disabled}
                data-heavy-custom-url
              />
              <p className={styles['heavyModeNote']}>{t('heavyCustomHint')}</p>
            </div>
          )}

          {/* Ordering: the route namespace is mounted only after the profile
              build + restart, so say so before the click instead of letting
              the write fail as a raw settings.mutate error. */}
          {status?.settingsReady === false && (
            <p className={styles['heavyModeNote']} data-state="pending-restart">
              {t('heavyPendingRestart').replace('{ns}', status.settingsNs ?? '')}
            </p>
          )}

          {mode === 'local' && (install.steps.length > 0 || install.unsupported !== undefined) && (
            <>
              <div className={styles['heavySectionLabel']}>{t('heavyInstallSteps')}</div>
              <p className={styles['heavyModeNote']}>
                {install.label}
                {platform !== undefined && platform !== ''
                  ? ` · ${t('heavyPlatformHost').replace('{platform}', platform)}`
                  : ''}
              </p>
              {install.unsupported !== undefined && <p className={styles['heavyModeNote']}>{install.unsupported}</p>}
              {install.steps.length > 0 && (
                <ol
                  className={`${styles['heavyList']} ${modalStyles['heavyStepsList']}`}
                  data-heavy-steps-list
                >
                  {install.steps.map(step => <li key={step.label}>{step.label}</li>)}
                </ol>
              )}
            </>
          )}

          <div className={styles['heavyMetaRow']}>
            <button
              type="button"
              className={styles['heavyLinkBtn']}
              aria-pressed={docsOpen}
              onClick={() => setDocsOpen(open => !open)}
            >
              {docsOpen ? t('heavyHideDocumentation') : t('heavyDocumentation')}
            </button>
          </div>
          {docsOpen && <HeavyProviderDocs manifest={manifest} platform={platform} t={t} />}

          {manifest.auth.kind === 'unified' ? (
            keyGeneratedByInstaller ? (
              <p className={styles['heavyModeNote']} data-heavy-self-keyed>
                {t('heavySelfKeyedKeyNotice')}
              </p>
            ) : (
              <div className={styles['field']}>
                <label className={styles['fieldLabel']}>{t('heavyKeyLabel')}</label>
                <input
                  className={styles['input']}
                  type="password"
                  value={keyValue}
                  placeholder={t('heavyKeyPlaceholder')}
                  onChange={e => onKey(e.target.value)}
                  disabled={disabled}
                />
              </div>
            )
          ) : (
            <p className={styles['heavyModeNote']}>{t('heavyAuthNone')}</p>
          )}

          {installerKeyPath !== undefined && status?.installedByHarness === true && status.mode === 'local' && (
            <p className={styles['heavyModeNote']} data-heavy-key-path title={installerKeyPath}>
              {t('heavyInstallKeyPath', { path: installerKeyPath })}
            </p>
          )}

          {/* A succeeded run is never rendered as progress: the modal closes on
              success, and a snapshot from an earlier install must not paint a
              full track and its old log tail. */}
          {job !== null && job.state !== 'succeeded' && (
            <div
              className={`${styles['heavyProgress']} ${modalStyles['heavyProgress']}`}
              data-heavy-progress
            >
              <div className={styles['heavyProgressHead']}>
                <span>{t('heavyProgress').replace('{step}', String(job.stageIndex + 1)).replace('{total}', String(job.stageCount))}</span>
                <span>{job.pct}%</span>
              </div>
              <div className={styles['heavyProgressTrack']}>
                <div className={styles['heavyProgressFill']} style={{ width: `${job.pct}%` }} data-state={job.state} />
              </div>
              <div className={styles['heavyStage']}>{job.stage}</div>
              {job.state === 'running' && <p className={styles['heavyModeNote']}>{t('heavyJobBackground')}</p>}
              {job.logTail !== '' && (
                <pre
                  className={`${styles['heavyLog']} ${modalStyles['heavyLog']}`}
                  data-heavy-log
                >
                  {job.logTail}
                </pre>
              )}
              {job.state === 'failed' && (
                <p className={styles['heavyProgressError']}>{t('heavyFailed')}: {job.error}</p>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}

function TemplateCard({
  tpl,
  onSelect,
  configured,
  t,
}: {
  tpl: ProviderTemplate
  onSelect: (tpl: ProviderTemplate) => void
  /** The provider already owns a route: its heavy row reads as configured. */
  configured: boolean
  t: (key: keyof typeof en, params?: Record<string, unknown>) => string
}): ReactNode {
  return (
    <div
      className={styles['templateCard']}
      role="button"
      tabIndex={0}
      onClick={() => onSelect(tpl)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') onSelect(tpl)
      }}
    >
      <div className={styles['templateCardHead']}>
        <div className={styles['templateIcon']}>
          <IconServer size={16} />
        </div>
        <div className={styles['templateInfo']}>
          <span className={styles['templateName']}>{tpl.name}</span>
          <span className={styles['templateCategory']}>{tpl.id}</span>
          {tpl.heavy !== undefined && (
            <span className={styles['heavyCardBadge']}>
              {configured ? t('heavyBadgeShort') : t('heavyListedBadge')}
            </span>
          )}
        </div>
      </div>
    </div>
  )
}
