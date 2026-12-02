/**
 * Models settings and product-onboarding plugin, browser half. It registers
 * the Models page, the General section's Setup entry, and the ordered
 * first-run wizard, preview-notice, and official-DeepSeek onboarding dialogs,
 * whose UI shares this package's modal wrapper. The Host settings and
 * credential contracts stay behind their existing wire APIs.
 * Export discipline:
 * packages/client/AGENTS.md.
 */
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SyncedConfig } from '@deepseek-ai/dsh-client-config/types'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
// Type-only: pulls the shell's SlotMap merge (the 'settings.section' entry).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only: pulls the settings shell's Context merge (ctx.settingsUi) into
// this program.
import type {} from '@deepseek-ai/dsh-client-ui-settings-general/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls the shell's SlotMap merge (the 'shell.overlay' entry).
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
// Type-only: pulls the ctx.remote merge and the forwarded-event key face
// (settings/credentials invalidations ride the allowlist) into this program.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the ctx.modelDirectories merge and the model locale
// namespace used by the shared picker the group editor embeds.
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { ModelsSection } from './ModelsSection.tsx'
import { refreshFromServer as refreshHiddenModels } from './hidden-models.ts'
import type { ModelsSectionInjected } from './ModelsSection.tsx'
import { PoolProviderCardExtras } from './pool-extras.tsx'
import type { PoolExtrasInjected } from './pool-extras.tsx'
import { DeepSeekOnboardingDialog } from './DeepSeekOnboardingDialog.tsx'
import type { DeepSeekOnboardingInjected } from './DeepSeekOnboardingDialog.tsx'
import { WelcomeNotice } from './WelcomeNotice.tsx'
import type { WelcomeNoticeInjected } from './WelcomeNotice.tsx'
import { WelcomeWizard } from './WelcomeWizard.tsx'
import type { WelcomeWizardInjected } from './WelcomeWizard.tsx'
import { SystemAnalysisChip } from './SystemAnalysisChip.tsx'
import type { SystemAnalysisChipInjected } from './SystemAnalysisChip.tsx'
import { SystemAnalysisStore, systemAnalysisApi } from './system-analysis.ts'
import { SetupRow } from './SetupRow.tsx'
import type { SetupRowInjected } from './SetupRow.tsx'
import { WelcomeNoticeStore } from './welcome-store.ts'
import { WelcomeWizardStore, WIZARD_SETTINGS_NAMESPACE } from './welcome-wizard.ts'
import type { WizardAnalysisApi, WizardScope } from './welcome-wizard.ts'
import { analysisApi } from './welcome-rpc.ts'
import { ModelsSettingsStore } from './store.ts'
import type { ModelsWire } from './store.ts'
import { createModelsOperations } from './operations.ts'
import { createCatalogPickerFace } from './picker-face.ts'
import type { ModelPickerFace } from './picker-face.ts'
import { createSettingsSchemaOperations } from './schema-operations.ts'
import { en, ja, es, fr, de, ru, pt, zh, type ModelsKey } from './locales.ts'
import { WELCOME_NOTICE_SETTINGS_NAMESPACE } from '../onboarding-copy.ts'
import type { ModelsConfig } from '../types.ts'

export type { ModelsSectionInjected, ModelsSectionProps } from './ModelsSection.tsx'
export type { ModelsFooterOwnerProps, ProviderCardExtrasOwnerProps } from './slot-contract.ts'
export type { ModelsKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The Models page + product-onboarding copy. */
    'settings.models': ModelsKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'settings.models'

/** Credential-onboarding choice while the Host sends none; the Host schema default. */
const ABSENT_CREDENTIAL_ONBOARDING = true

export type {
  ModelsSettingsState, ProviderDirectoryEntry, ProviderRow,
} from './store.ts'
export type { ModelDiscoveryOutcome, ModelsOperations, SettingsWriteOutcome } from './operations.ts'

/**
 * Refetch the page snapshot only after its first load: an unopened Models
 * page must not fetch on background invalidations.
 * @param controller - the page store.
 */
export function refreshIfLoaded(controller: ModelsSettingsStore): void {
  if (controller.store.getSnapshot().status === 'idle') return
  void controller.load()
}

/**
 * Required services (cordis fiber inject). The target slot is declared by
 * ui-settings' apply, whose activation order relative to this one is NOT
 * constrained; registration depends on each slot through `slots.inject()`.
 */
export const inject = [
  'slots', 'locale', 'remote', 'remote.credentials', 'remote.llm', 'remote.settings', 'remote.session',
  'configForms', 'settingsSchema', 'settingsUi',
]

/**
 * Register the Models section once the `settings.section` declaration is on
 * the ledger, wire its store to the connection, and keep it fresh on every
 * pushed invalidation (settings, credentials, or provider topology).
 * @param ctx - client root context.
 * @param config - Host-synced credential-onboarding choice, followed live until the official-DeepSeek step mounts.
 */
export function apply(ctx: ClientContext, config: SyncedConfig<ModelsConfig>): void {
  const nativeShell = 'dshDesktop' in globalThis
  // Whether the official-DeepSeek step opens on its own; the native shell owns its own onboarding.
  const automatic: ObservableSnapshot<boolean> = {
    getSnapshot: () => !nativeShell && (config.credentialOnboarding.get() ?? ABSENT_CREDENTIAL_ONBOARDING),
    subscribe: listener => config.credentialOnboarding.subscribe(listener),
  }
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-settings-models: copy dictionaries')

  const schema = createSettingsSchemaOperations(ctx.settingsSchema)
  // Bound once here, where the Remote namespaces are declared in this plugin's
  // own `inject`; the detail panel and the add modal receive the wire faces and
  // never a context.
  const wire: ModelsWire = {
    credentials: ctx.remote.credentials,
    llm: ctx.remote.llm,
    settings: ctx.remote.settings,
  }
  // Bound once here, where the Remote namespaces are declared in this plugin's
  // own `inject`; the cards receive callbacks and never a context.
  const describe = ctx.configForms.describe()
  const operations = createModelsOperations(ctx, view => { describe.acceptView(view) })
  const controller = new ModelsSettingsStore(ctx, schema, describe)
  // Registration-time text (the nav label thunk) and the inject faces share
  // one bound translate; copy freshness rides the locale revision.
  const t = ctx.locale.bind(NS) as ModelsSectionInjected['t']
  // The embedded picker reads its own package's dictionary; the namespace is
  // registered by ui-model-selection (a soft service edge, see `picker`).
  const modelT = ctx.locale.bind('model')
  // The group editor's picker face is resolved lazily through `ctx.get`, not a
  // fiber inject: the Models page must render even when the model-selection
  // plugin is absent, and a lazy read sees the service regardless of which
  // plugin activated first.
  const pickerDisposers: Array<() => void> = []
  let pickerFace: ModelPickerFace | null | undefined
  const picker = (): ModelPickerFace | null => {
    if (pickerFace !== undefined) return pickerFace
    const service = ctx.get('modelDirectories')
    if (service === undefined) {
      pickerFace = null
      return null
    }
    const created = createCatalogPickerFace(service.catalog)
    pickerDisposers.push(created.dispose)
    pickerFace = created.face
    return pickerFace
  }
  const injected = (): ModelsSectionInjected => ({
    controller,
    hooks: { snapshot: controller.store },
    api: wire,
    operations,
    schema,
    t,
    picker: picker(),
    modelT,
  })
  const deepSeekOnboardingInjected = (): DeepSeekOnboardingInjected => ({
    track: (name, attributes) => ctx.get('productAnalytics')?.track(name, attributes),
    controller,
    hooks: { models: controller.store, automatic },
    operations,
    schema,
    t,
  })
  const welcomeController = new WelcomeNoticeStore(ctx.configForms.get<Record<string, unknown>>(WELCOME_NOTICE_SETTINGS_NAMESPACE))
  const welcomeInjected = (): WelcomeNoticeInjected => ({
    controller: welcomeController,
    hooks: { welcome: welcomeController.store },
    t,
  })
  // The frame-wide system-analysis chip owns its own store: it follows the run
  // the wizard's agents step starts, shows the stored profile for the
  // accept/reject decision independently of the wizard, and stays hidden when
  // nothing needs the operator. The notice shares the durable
  // `ui-settings-general` scope so its × retires it for later loads. Nothing
  // starts without an explicit action.
  const analysisController = new SystemAnalysisStore(
    systemAnalysisApi,
    ctx.configForms.get<Record<string, unknown>>(WELCOME_NOTICE_SETTINGS_NAMESPACE),
  )
  // The wizard's agents step starts the same host run; its adapter wakes the
  // chip store so the progress bar adopts the run the step just began.
  const wizardAnalysisApi: WizardAnalysisApi = {
    start: async () => {
      const result = await analysisApi.start()
      if (result.ok) void analysisController.load()
      return result
    },
    status: analysisApi.status,
  }
  // First-run setup: one store drives the wizard step and the General
  // section's Setup entry, so both surfaces agree on the completion marker.
  // Upstream keeps every authenticated browser on Host persistence (the fork's
  // process-local memory scope is gone), so the wizard's host|memory scope
  // reads through the shared form as `host`; its snapshot and subscription
  // stay the form's own.
  const wizardForm = ctx.configForms.get<Record<string, unknown>>(WIZARD_SETTINGS_NAMESPACE)
  const wizardScope: WizardScope = {
    getSnapshot: () => ({ ...wizardForm.getSnapshot(), mode: 'host' }),
    subscribe: listener => wizardForm.subscribe(listener),
    set: (field, value) => wizardForm.set(field, value),
  }
  const wizardController = new WelcomeWizardStore(
    wizardScope,
    wizardAnalysisApi,
    () => { ctx.settingsUi.requestOnboarding() },
  )
  const wizardInjected = (): WelcomeWizardInjected => ({
    store: wizardController,
    hooks: { wizard: wizardController.store, models: controller.store },
    modelsController: controller,
    operations,
    api: wire,
    schema,
    t,
  })
  const setupInjected = (): SetupRowInjected => ({
    reopen: () => { void wizardController.reopen() },
  })
  const analysisInjected = (): SystemAnalysisChipInjected => ({
    actions: {
      open: () => { void analysisController.open() },
      accept: () => { void analysisController.accept() },
      reject: () => { void analysisController.reject() },
      dismiss: () => { void analysisController.dismiss() },
      dismissNotice: () => { void analysisController.dismissNotice() },
      retry: () => { void analysisController.retry() },
    },
    hooks: { analysis: analysisController.store },
  })
  // The Key Pool extension's Remote faces are bound once here, where the
  // namespaces are declared in this plugin's own `inject`; the components
  // receive callbacks and data and never a context.
  const poolExtrasInjected = (): PoolExtrasInjected => ({
    settings: ctx.remote.settings,
    credentials: ctx.remote.credentials,
    llm: ctx.remote.llm,
    t,
  })

  // Pushed invalidations converge every open surface without polling. The
  // configForms injection makes ui-settings activate first, and remote
  // dispatch preserves listener order; its listener therefore starts the
  // mirror refresh before this store joins that refresh. The welcome notice
  // follows its settings scope, so it needs no subscription here.
  ctx.effect(() => {
    const refreshModels = (): void => { refreshIfLoaded(controller) }
    // The page's join: the settings namespaces its provider rows render from
    // plus `enpoi-orchestration` (hidden models / group registry). A commit to
    // any other namespace cannot change a row, so the page does not reload.
    const pageNamespaces = (): ReadonlySet<string> => new Set(
      controller.store.getSnapshot().rows
        .map(row => row.entry.settingsNs)
        .filter(ns => ns !== ''))
    // Cross-client live sync for the hidden-model map: an
    // enpoi-orchestration commit in any other client is debounced, then merged
    // into the local store (the settings page and the model picker both
    // subscribe to its change event).
    let hiddenRefreshTimer: ReturnType<typeof setTimeout> | undefined
    const scheduleHiddenModelsRefresh = (): void => {
      if (hiddenRefreshTimer !== undefined) clearTimeout(hiddenRefreshTimer)
      hiddenRefreshTimer = setTimeout(() => {
        hiddenRefreshTimer = undefined
        void refreshHiddenModels()
      }, 250)
    }
    const disposers = [
      ctx.remote.$on('settings/document-updated', (ns) => {
        if (ns === 'enpoi-orchestration') {
          scheduleHiddenModelsRefresh()
          refreshModels()
          return
        }
        if (pageNamespaces().has(ns)) refreshModels()
      }),
      ctx.remote.$on('credentials/record-updated', refreshModels),
      ctx.remote.$on('credentials/reference-updated', refreshModels),
      ctx.remote.$on('llm/adapters-updated', refreshModels),
      ctx.on('connection/reset', () => {
        scheduleHiddenModelsRefresh()
        refreshModels()
      }),
    ]
    return () => {
      if (hiddenRefreshTimer !== undefined) clearTimeout(hiddenRefreshTimer)
      welcomeController.dispose()
      wizardController.dispose()
      analysisController.dispose()
      for (const dispose of pickerDisposers) dispose()
      for (const dispose of disposers) dispose()
    }
  }, 'ui-settings-models: pushed invalidations')
  // The chip reads the host state once on activation: a stored profile offers
  // the decision and a run already in flight is adopted. Nothing is started
  // here; only the wizard's agents step starts a run.
  ctx.effect(() => {
    void wizardController.load().then(() => analysisController.load())
    return () => { analysisController.dispose() }
  }, 'ui-settings-models: system-analysis status')

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'models',
    order: 10,
    label: () => t('nav'),
    inject: injected,
    children: {
      'settings.models.provider-card': { kind: 'keyed', scope: 'root' },
      'settings.models.footer': { kind: 'list', scope: 'root' },
    },
  }, ModelsSection))
  // Key Pool UI rides the Models page's official extension seats. The
  // per-card editor registration stays (inert — the restored page edits the
  // pool in its detail panel's Keys card). The Usage & Quota footer card was
  // REMOVED by operator directive: it never reported real quota (these
  // upstreams return no rate-limit headers) and it cluttered the page.
  ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
    name: 'settings.models.provider-card',
    key: 'llm-pi-ai',
    inject: poolExtrasInjected,
  }, PoolProviderCardExtras))
  if (!nativeShell) {
    ctx.slots.inject('settings.onboarding', () => ctx.slots.register({
      name: 'settings.onboarding',
      id: 'welcome-notice',
      order: -100,
      inject: welcomeInjected,
    }, WelcomeNotice))
    // First-run setup leads the coordinator queue: the wizard hands the slot to
    // the welcome notice when it completes or when the marker already exists.
    // A native shell owns first-run onboarding, so neither web surface mounts.
    ctx.slots.inject('settings.onboarding', () => ctx.slots.register({
      name: 'settings.onboarding',
      id: 'welcome-wizard',
      order: -200,
      inject: wizardInjected,
    }, WelcomeWizard))
  }
  // The Setup entry re-runs the flow later: the store raises the shell's
  // onboarding request, which mounts the wizard immediately through the
  // coordinator whatever the session state is.
  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item',
    id: 'setup',
    order: 90,
    locale: NS,
    inject: setupInjected,
  }, SetupRow))
  ctx.slots.inject('settings.onboarding', () => ctx.slots.register({
    name: 'settings.onboarding',
    id: 'deepseek-official',
    children: { 'settings.models.sign-in': { kind: 'single', scope: 'root' } },
    order: 0,
    inject: deepSeekOnboardingInjected,
  }, DeepSeekOnboardingDialog))
  // Frame-wide bottom-right chip: progress phases, the ready decision, and the
  // failure retry. It lives in the shell overlay so it outlives every panel.
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'system-analysis',
    locale: NS,
    inject: analysisInjected,
  }, SystemAnalysisChip))
}
