// @vitest-environment jsdom
/** Section, setup-card, and hand-written editor behavior over a scripted wire face. */
import { useState } from 'react'
import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Schema from '@deepseek-ai/schemastery'
import { bindSnapshotSelector, RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import type {
  CredentialInfo, RemoteResult, SettingsNamespaceView,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  ModelsSection, needsSetup, providerCopy, providerTargetLabel, removeProviderProfile,
} from '../src/client/ModelsSection.tsx'
import type { ModelsSectionInjected, ModelsSectionProps } from '../src/client/ModelsSection.tsx'
import { ApiKeyInput } from '../src/client/ApiKeyInput.tsx'
import { ProviderEditor, pathOps } from '../src/client/ProviderEditor.tsx'
import type { ProviderEditorProps } from '../src/client/ProviderEditor.tsx'
import {
  DeepSeekModelsEditor, formatCapacity, modelDrafts, parseCapacity, validateDeepSeekModels,
} from '../src/client/DeepSeekModelsEditor.tsx'
import { apiKeyFailure } from '../src/client/apiKey.ts'
import { SettingsDescribeMirror } from '@deepseek-ai/dsh-client-ui-settings/src/client/settings-mirror.ts'
import { deriveKeyRef, ModelsSettingsStore } from '../src/client/store.ts'
import { createModelsOperations } from '../src/client/operations.ts'
import type { ModelsOperations } from '../src/client/operations.ts'
import type { ModelsWire, ProviderRow } from '../src/client/store.ts'
import { en, es, fr, de, ru, pt } from '../src/client/locales.ts'
import { translateEn } from './translate.client.ts'
import { settingsSchema } from './settings-schema.client.ts'
import styles from '../src/client/ModelsSection.module.css'

afterEach(cleanup)

const t: ModelsSectionInjected['t'] = translateEn
const OPENAI_TARGET = { provider: 'openai', displayName: 'openai' }
const openaiCopy = (template: string): string => providerCopy(template, OPENAI_TARGET)
const DEEPSEEK_TARGET = { provider: 'deepseek-official', displayName: 'DeepSeek' }
const deepseekCopy = (template: string): string => providerCopy(template, DEEPSEEK_TARGET)

/** Open one row's capacity disclosure (1-based, as the labels read). */
function expandRow(position: number): void {
  fireEvent.click(screen.getByLabelText(`${en.modelAdvanced} ${String(position)}`))
}

/** The capacity inputs of every open row, in row order. */
function capacityInputs(label: string): HTMLInputElement[] {
  return screen.getAllByLabelText<HTMLInputElement>(new RegExp(label))
}

const PiAiConfig = Schema.object({
  providers: Schema.dict(Schema.object({
    apiKeyEnv: Schema.string().role('credential-ref'),
    baseURL: Schema.string(),
    reasoning: Schema.union(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
    headers: Schema.dict(Schema.string()),
  })),
})

const DeepSeekConfig = Schema.object({
  apiKeyEnv: Schema.string().role('credential-ref'),
  baseURL: Schema.string().pattern(/^https:\/\//),
  reasoningEffort: Schema.union(['off', 'low', 'high', 'max']),
  defaultContextWindow: Schema.number().step(1).min(1),
  models: Schema.array(Schema.object({
    id: Schema.string().required(),
    name: Schema.string(),
    description: Schema.string(),
    contextWindow: Schema.number().step(1).min(1),
  // The adapter declares its catalog as a schema default rather than a
  // composition entry, which is what the restore-defaults path has to read.
  })).default([
    {
      id: 'deepseek-v4-flash',
      name: 'DeepSeek-V4-Flash',
      description: '',
      contextWindow: 1_000_000,
    },
    {
      id: 'deepseek-v4-pro',
      name: 'DeepSeek-V4-Pro',
      description: '',
      contextWindow: 1_000_000,
    },
  ]),
})

const DEFAULT_DEEPSEEK_MODELS = [
  {
    id: 'deepseek-v4-flash',
    name: 'DeepSeek-V4-Flash',
    description: 'Preserved hidden detail',
    contextWindow: 1_000_000,
  },
  { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', contextWindow: 1_000_000 },
]

function wireNamespaces(): SettingsNamespaceView[] {
  return [
    {
      ns: 'llm-deepseek',
      schema: JSON.parse(JSON.stringify(DeepSeekConfig.toJSON())) as JsonValue,
      value: {
        apiKeyEnv: 'DEEPSEEK_API_KEY',
        baseURL: 'https://base',
        defaultContextWindow: 1_000_000,
        maxTokens: 256_000,
        models: DEFAULT_DEEPSEEK_MODELS,
      },
      base: { defaultContextWindow: 1_000_000, maxTokens: 256_000, models: DEFAULT_DEEPSEEK_MODELS },
      user: { baseURL: 'https://base' },
      autoGenerate: true,
      applies: 'live',
      secrets: [],
      revision: 0,
    },
    {
      ns: 'llm-plain',
      schema: JSON.parse(JSON.stringify(Schema.object({
        profiles: Schema.dict(Schema.object({ note: Schema.string() })),
      }).toJSON())) as JsonValue,
      value: {},
      autoGenerate: true,
      applies: 'live',
      secrets: [],
      revision: 0,
    },
    {
      ns: 'llm-pi-ai',
      schema: JSON.parse(JSON.stringify(PiAiConfig.toJSON())) as JsonValue,
      value: { providers: { openai: { apiKeyEnv: 'OPENAI_API_KEY', baseURL: 'https://proxy', headers: { 'X-Team': 'a' } }, zombie: {} } },
      user: { providers: { openai: { apiKeyEnv: 'OPENAI_API_KEY', baseURL: 'https://proxy', headers: { 'X-Team': 'a' } }, zombie: {} } },
      autoGenerate: true,
      applies: 'live',
      secrets: [],
      revision: 0,
    },
    {
      ns: 'subagent-model-selection',
      schema: JSON.parse(JSON.stringify(Schema.object({ enabled: Schema.boolean().default(false) }).toJSON())) as JsonValue,
      value: { enabled: false },
      autoGenerate: true,
      applies: 'live',
      secrets: [],
      revision: 4,
    },
  ]
}

/** Credentials answers over the Remote carrier, which has no envelope. */
function remoteOk<T>(value: T) {
  return { ok: true as const, value }
}
/** The codes this page's scripted Host answers refuse with. */
type RefusalCode = 'credential/rejected' | 'gateway/internal' | 'settings/conflict' | 'settings/rejected'

/** One refusal per code, each carrying the details its own code declares. */
const REFUSALS: { [Code in RefusalCode]: (message: string) => RemoteError<Code> } = {
  'credential/rejected': message => new RemoteError('credential/rejected', message, { ref: 'DEEPSEEK_API_KEY' }),
  'gateway/internal': message => new RemoteError('gateway/internal', message, {}),
  'settings/conflict': message =>
    new RemoteError('settings/conflict', message, { ns: 'llm-pi-ai', expected: 4, actual: 5 }),
  'settings/rejected': message => new RemoteError('settings/rejected', message, { ns: 'llm-pi-ai' }),
}
function remoteFail(message: string, code: RefusalCode = 'credential/rejected') {
  return { ok: false as const, error: REFUSALS[code](message) }
}

function scriptedFace(overrides: {
  update?: ReturnType<typeof vi.fn>
  mutate?: ReturnType<typeof vi.fn>
  set?: ReturnType<typeof vi.fn>
  unset?: ReturnType<typeof vi.fn>
} = {}) {
  const providerNamespace = wireNamespaces().find(view => view.ns === 'llm-pi-ai')!
  const update = overrides.update ?? vi.fn(() => Promise.resolve(remoteOk(providerNamespace)))
  const mutate = overrides.mutate ?? vi.fn(() => Promise.resolve(remoteOk(providerNamespace)))
  const set = overrides.set ?? vi.fn(() => Promise.resolve(remoteOk(undefined)))
  const unset = overrides.unset ?? vi.fn(() => Promise.resolve(remoteOk(undefined)))
  const face = {
    llm: {
      listProviders: vi.fn((): ReturnType<PageContext['remote']['llm']['listProviders']> => Promise.resolve(remoteOk([
        { id: 'deepseek-official', name: 'DeepSeek' },
        { id: 'openai', name: 'openai' },
      ]))),
      listConfigurableProviders: vi.fn(() => Promise.resolve(remoteOk([
        { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [], active: true },
        {
          provider: 'openai', displayName: 'openai', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'], active: true,
          defaultBaseURL: 'https://api.openai.com/v1', baseURLEnv: ['FIXTURE_ENDPOINT'], nativeAuth: { env: ['OPENAI_API_KEY'], oauth: false },
        },
        {
          provider: 'anthropic', displayName: 'anthropic', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'anthropic'], active: false,
          defaultBaseURL: 'https://api.anthropic.com', baseURLEnv: ['FIXTURE_ENDPOINT'],
          nativeAuth: { env: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'], oauth: true },
        },
        { provider: 'zombie', displayName: 'zombie', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'zombie'], active: false },
        { provider: 'broken', displayName: 'broken', settingsNs: 'llm-pi-ai', settingsPath: ['nope', 'x'], active: false },
        { provider: 'plain', displayName: 'plain', settingsNs: 'llm-plain', settingsPath: ['profiles', 'plain'], active: false },
      ].map(({ active: _active, ...entry }) => entry)))),
      discoverModels: vi.fn(() => Promise.resolve(remoteOk([]))),
    },
    settings: {
      describe: vi.fn(() => Promise.resolve(remoteOk({ writable: true, hasDocument: false, namespaces: wireNamespaces() }))),
      update,
      mutate,
    },
    credentials: {
      // Typed as the Remote answer rather than the success branch alone: a
      // case that scripts a refusal replaces this mock.
      describe: vi.fn((refs: string[]): Promise<RemoteResult<Record<string, CredentialInfo>>> =>
        Promise.resolve(remoteOk(
          Object.fromEntries(refs.map(ref => [ref, {
            configured: ref === 'OPENAI_API_KEY',
            ...ref === 'OPENAI_API_KEY' ? { source: 'file', masked: '••••••••' } : {},
            writable: true,
          }])),
        ))),
      set,
      unset,
    },
  }
  return { face, update, mutate, set, unset }
}

/**
 * The generated Remote wire the page consumes. The scripted face implements
 * only the calls these specs make, so the narrowing to {@link ModelsWire}
 * happens once here instead of at every mount.
 */
function wireOf(face: ReturnType<typeof scriptedFace>['face']): ModelsWire {
  return face as unknown as ModelsWire
}

type PageContext = ConstructorParameters<typeof ModelsSettingsStore>[0]

/**
 * The page plugin's context, scripted down to the namespaces the page reaches.
 * One context per face, as in production: an editor effect keyed by the context
 * would otherwise re-probe on every render.
 */
const contexts = new WeakMap<object, PageContext>()
function ctxWith(face: object): PageContext {
  const existing = contexts.get(face)
  if (existing !== undefined) return existing
  const ctx = { remote: face } as unknown as PageContext
  contexts.set(face, ctx)
  return ctx
}

/**
 * The cards' injected Host operations over the same script, bound once per face
 * as the plugin body binds them: an editor effect keyed by this face would
 * otherwise re-probe on every render.
 */
const operations = new WeakMap<object, ModelsOperations>()
function operationsWith(face: object): ModelsOperations {
  const existing = operations.get(face)
  if (existing !== undefined) return existing
  const bound = createModelsOperations(ctxWith(face))
  operations.set(face, bound)
  return bound
}

/** The pi-ai namespace with one more route profile stored in the user layer. */
function piAiNamespaceWith(provider: string, profile: { [key: string]: JsonValue }): SettingsNamespaceView {
  const namespace = wireNamespaces().find(view => view.ns === 'llm-pi-ai')!
  const providers = { ...(namespace.value as { providers: object }).providers, [provider]: profile }
  return { ...namespace, value: { providers }, user: { providers } }
}

/** Render one pi-ai route's editor with the directory and credential facts the page already holds. */
function renderPiAiEditorWithFacts(
  provider: string,
  namespace: SettingsNamespaceView,
  facts: Pick<ProviderEditorProps, 'defaultBaseURL' | 'baseURLEnv' | 'nativeAuth' | 'credential' | 'credentialChecks'> = {},
  face: object = scriptedFace().face,
): void {
  render(<ProviderEditor provider={provider} displayName={provider}
    namespace={namespace} settingsPath={['providers', provider]} schema={settingsSchema}
    operations={operationsWith(face)} t={t} readOnly={false} onClose={vi.fn()} {...facts} />)
}

/** Hover the key label's help button and read its tooltip; null when the label has no button. */
function authHelpText(): string | null {
  const button = screen.queryByRole('button', { name: en.authHelp })
  if (button === null) return null
  fireEvent.pointerEnter(button)
  return screen.getByRole('tooltip').textContent
}

/** One recorded child-slot dispatch: seat name, owner share, kind options. */
type RenderSlotCall = [name: string, owner: Record<string, unknown>, opts?: { entryKey?: string }]

/** Child-slot dispatch stub: records every seat occurrence, renders nothing. */
function stubRenderSlot() {
  return vi.fn((..._call: RenderSlotCall) => null)
}

/** The sidebar row carrying `provider` as its name or slug. */
function providerRow(provider: string): HTMLElement {
  const row = screen.getAllByText(provider)
    .map(node => node.closest<HTMLElement>('[role="button"]'))
    .find(candidate => candidate !== null)
  if (row === undefined || row === null) throw new Error(`no row for ${provider}`)
  return row
}

/**
 * Mount one editor card with the section's close-on-commit behavior: a
 * committed apply unmounts the card, as the page removes it when a row closes.
 */
function EditorHarness(props: {
  provider: string
  displayName: string
  namespace: SettingsNamespaceView
  settingsPath: readonly string[]
  declared?: boolean
  defaultBaseURL?: string
  nativeAuth?: ProviderEditorProps['nativeAuth']
  face: object
}): ReactNode {
  const [open, setOpen] = useState(true)
  if (!open) return null
  return (
    <ProviderEditor
      provider={props.provider}
      displayName={props.displayName}
      namespace={props.namespace}
      schema={settingsSchema}
      settingsPath={props.settingsPath}
      operations={operationsWith(props.face)}
      {...props.declared === undefined ? {} : { declared: props.declared }}
      {...props.defaultBaseURL === undefined ? {} : { defaultBaseURL: props.defaultBaseURL }}
      {...props.nativeAuth === undefined ? {} : { nativeAuth: props.nativeAuth }}
      t={t}
      readOnly={false}
      onClose={() => { setOpen(false) }}
    />
  )
}

/** Mount the DeepSeek whole-section editor (its profile path is the section root). */
function renderDeepSeekEditor(face: object, namespace: SettingsNamespaceView = wireNamespaces()[0]!): void {
  render(<EditorHarness provider="deepseek-official" displayName="DeepSeek" namespace={namespace} settingsPath={[]} face={face} />)
}

/** Mount one pi-ai route's editor over the scripted namespace. */
function renderPiAiEditor(face: object, provider: string, declared = false): void {
  const anthropic = provider === 'anthropic'
  render(<EditorHarness
    provider={provider}
    displayName={provider}
    namespace={wireNamespaces()[2]!}
    settingsPath={['providers', provider]}
    declared={declared}
    {...anthropic ? {
      defaultBaseURL: 'https://api.anthropic.com',
      nativeAuth: { env: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'], oauth: true },
    } : {}}
    face={face}
  />)
}

async function mountFace(scripted: ReturnType<typeof scriptedFace>) {
  const { face, update, mutate, set, unset } = scripted
  const ctx = ctxWith(face)
  const mirror = new SettingsDescribeMirror(ctx)
  const controller = new ModelsSettingsStore(ctx, settingsSchema, mirror)
  await controller.load()
  const renderSlot = stubRenderSlot()
  const injected: ModelsSectionProps = {
    controller,
    useSnapshot: bindSnapshotSelector(controller.store),
    api: wireOf(face),
    schema: settingsSchema,
    t,
    picker: null,
    modelT: key => key,
    renderSlot: renderSlot as unknown as ModelsSectionProps['renderSlot'],
  }
  const view = render(<ModelsSection {...injected} />)
  return { view, ctx, face, update, mutate, set, unset, controller, mirror, renderSlot }
}

async function mountSection(overrides: Parameters<typeof scriptedFace>[0] = {}) {
  return mountFace(scriptedFace(overrides))
}

/**
 * Mount the DeepSeek editor card over a freshly scripted wire face. The card
 * is a component in its own right (the onboarding dialog reuses it) and the
 * restored page renders its own detail panel, so the editor specs mount it
 * directly instead of reaching it through the page.
 */
async function mountDeepSeekCard(overrides: Parameters<typeof scriptedFace>[0] = {}) {
  const scripted = scriptedFace(overrides)
  renderDeepSeekEditor(scripted.face)
  return scripted
}

describe('ModelsSection', () => {
  it('wraps the loaded models page in modelsPage and houses provider detail in providerDetailMain', async () => {
    const { view } = await mountSection()
    expect(view.container.querySelector(`.${styles.modelsPage}`)).not.toBeNull()
    expect(view.container.querySelector(`.${styles.masterDetailLayout}`)).not.toBeNull()
    const detailMain = view.container.querySelector(`.${styles.providerDetailMain}`)
    expect(detailMain).not.toBeNull()
    expect(detailMain?.className).toContain(styles.providerDetailMain)
  })

  it('applies a committed model-metadata write to the mounted page without another describe', async () => {
    const scripted = scriptedFace()
    const initialNamespaces = wireNamespaces()
    const piIndex = initialNamespaces.findIndex(namespace => namespace.ns === 'llm-pi-ai')
    const profile = {
      apiKeyEnv: 'OPENAI_API_KEY',
      baseURL: 'https://proxy',
      models: [{ id: 'm', name: 'Old', contextWindow: 128_000 }],
    }
    const committedProfile = {
      ...profile,
      models: [{ id: 'm', name: 'New', contextWindow: 128_000 }],
    }
    const initial = initialNamespaces.map((namespace, index) => index === piIndex
      ? { ...namespace, value: { providers: { openai: profile } }, user: { providers: { openai: profile } } }
      : namespace)
    const committed = {
      ...initial[piIndex]!,
      revision: 1,
      value: { providers: { openai: committedProfile } },
      user: { providers: { openai: committedProfile } },
    }
    scripted.face.settings.describe.mockResolvedValue(remoteOk({
      writable: true,
      hasDocument: false,
      namespaces: initial,
    }))
    scripted.mutate.mockResolvedValue(remoteOk(committed))

    const { face } = await mountFace(scripted)
    fireEvent.click(providerRow('openai'))
    fireEvent.click(await screen.findByLabelText(en.editModelMetadata.replace('{id}', 'm')))
    const dialog = within(screen.getByRole('dialog', { name: en.metadataDialogTitle }))
    fireEvent.change(dialog.getByLabelText(en.modelName), { target: { value: 'New' } })
    fireEvent.click(dialog.getByRole('button', { name: en.save }))

    // The write answer folds into the held mirror; the mounted page re-renders
    // from it and does not need a reload or a post-write describe. The two
    // reads are the initial mount and the fenced write's own fresh document.
    expect(await screen.findByText('New')).toBeTruthy()
    expect(face.settings.describe).toHaveBeenCalledTimes(2)
    expect(scripted.mutate).toHaveBeenCalledTimes(1)
  })

  it('renders nothing before the slot injects its dependencies', () => {
    const uninjected = {} as ModelsSectionProps
    render(<ModelsSection {...uninjected} />)
    expect(document.body.textContent).toBe('')
  })

  it('renders the provider list with each row carrying its credential state', async () => {
    await mountSection()
    // openai's key is stored; DeepSeek's is not. The sidebar marks both.
    expect(within(providerRow('openai')).getByTitle(en.providerConnected)).toBeTruthy()
    expect(within(providerRow('DeepSeek')).getByTitle(en.providerMissingKey)).toBeTruthy()
  })

  it('adds an unconfigured catalog provider under its own id, and suffixes a configured one', async () => {
    await mountSection()
    fireEvent.click(screen.getByRole('button', { name: en.addProviderAction }))
    const modal = document.querySelector('[class*="addProviderDialog"]') as HTMLElement
    const search = within(modal).getByPlaceholderText(/Search \d+ providers/)
    // 'anthropic' is listed by the directory but owns no profile yet: the add
    // reuses the catalog id, which is what makes its models resolve.
    fireEvent.change(search, { target: { value: 'anthropic' } })
    fireEvent.click(within(modal).getAllByText('Anthropic')[0]!)
    expect(within(modal).getByPlaceholderText<HTMLInputElement>('e.g. openai').value).toBe('anthropic')

    // 'openai' already owns a profile: the add creates a suffixed duplicate.
    fireEvent.click(within(modal).getByRole('button', { name: 'Back' }))
    fireEvent.change(within(modal).getByPlaceholderText(/Search \d+ providers/), { target: { value: 'openai' } })
    fireEvent.click(within(modal).getAllByText('OpenAI')[0]!)
    expect(within(modal).getByPlaceholderText<HTMLInputElement>('e.g. openai').value).toBe('openai-1')
  })

  it('selects a provider on click and shows its detail panel', async () => {
    await mountSection()
    // The page opens on the first configured row; clicking another switches it.
    expect(screen.getAllByRole('heading', { name: 'DeepSeek' }).length).toBeGreaterThan(0)
    fireEvent.click(providerRow('openai'))
    const heading = screen.getByRole('heading', { name: 'openai' })
    expect(heading).toBeTruthy()
    // The unkeyed route's detail panel asks for a key.
    fireEvent.click(providerRow('DeepSeek'))
    expect(screen.getByPlaceholderText(en.keyPlaceholder)).toBeTruthy()
  })

  it('filters the provider list through the sidebar search box', async () => {
    await mountSection()
    const search = screen.getByPlaceholderText(en.providersFilterPlaceholder)
    fireEvent.change(search, { target: { value: 'deep' } })
    expect(screen.queryByText('openai')).toBeNull()
    expect(providerRow('DeepSeek')).toBeTruthy()
    fireEvent.change(search, { target: { value: '' } })
    expect(providerRow('openai')).toBeTruthy()
  })

  it('marks a confirmed missing reference and leaves native state connected', async () => {
    const { face } = scriptedFace()
    face.credentials.describe.mockImplementation((refs: string[]) => Promise.resolve(remoteOk(
      Object.fromEntries(refs.map(ref => [ref, { configured: false, writable: true }])),
    )))
    const controller = new ModelsSettingsStore(ctxWith(face), settingsSchema, new SettingsDescribeMirror(ctxWith(face)))
    await controller.load()
    render(<ModelsSection
      controller={controller}
      useSnapshot={bindSnapshotSelector(controller.store)}
      api={wireOf(face)}
      schema={settingsSchema}
      t={t}
      picker={null}
      modelT={key => key}
      renderSlot={() => null}
    />)

    // A confirmed-missing reference paints the warning dot.
    const missing = within(providerRow('openai')).getByTitle(en.providerMissingKey)
    expect(missing.className).toContain('statusDotYellow')
    // `zombie` names no reference, so its conventional derived reference is
    // the only fact to go on; the describe answered nothing resolves it, so
    // the row reads as missing a key instead of claiming one.
    expect(within(providerRow('zombie')).getByTitle(en.providerMissingKey)).toBeTruthy()
  })

  it('decides setup need from the row state and the read-only posture', () => {
    const entry = { provider: 'p', displayName: 'p', settingsNs: 'llm-deepseek', settingsPath: [], active: true }
    const row = (configured: boolean): ProviderRow => ({
      entry,
      configured,
      removable: false,
      apiKeyEnv: 'X',
      credential: undefined,
    })
    expect(needsSetup(row(false), false)).toBe(true)
    expect(needsSetup(row(true), false)).toBe(false)
    // A resolved profile needs no setup even when its credential is absent;
    // only the unresolved ones are setup candidates.
    expect(needsSetup(row(false), true)).toBe(false)
    expect(needsSetup(undefined, false)).toBe(true)
  })

  it('derives conventional credential references from route ids', () => {
    expect(deriveKeyRef('anthropic')).toBe('ANTHROPIC_API_KEY')
    expect(deriveKeyRef('minimax-cn')).toBe('MINIMAX_CN_API_KEY')
  })

  it('uses one stable provider identity in action copy', () => {
    const target = { provider: 'deepseek-official', displayName: 'DeepSeek' }
    expect(providerTargetLabel(target)).toBe('DeepSeek (deepseek-official)')
    expect(providerCopy(en.deleteTitle, target)).toBe('Delete DeepSeek (deepseek-official)?')
    expect(providerTargetLabel(OPENAI_TARGET)).toBe('openai')
  })

  it('names only changed fields instead of rebuilding the section', () => {
    expect(pathOps(['providers', 'openai'], { baseURL: 'https://old', reasoning: 'high' }, { reasoning: 'high' }))
      .toEqual([{ op: 'unset', path: ['providers', 'openai', 'baseURL'] }])
    expect(pathOps([], { b: 1 }, { b: 2, d: 3 }))
      .toEqual([{ op: 'set', path: ['b'], value: 2 }, { op: 'set', path: ['d'], value: 3 }])
    expect(pathOps([], undefined, {})).toEqual([])
    expect(pathOps([], { a: 1 }, { a: 1 })).toEqual([])
    expect(pathOps([], { p: { m: 'x', n: 1 } }, { p: { m: 'y' } }))
      .toEqual([{ op: 'set', path: ['p', 'm'], value: 'y' }, { op: 'unset', path: ['p', 'n'] }])
    expect(pathOps([], {}, { p: { m: 'x' } })).toEqual([{ op: 'set', path: ['p', 'm'], value: 'x' }])
    expect(pathOps([], { p: 'x' }, { p: { m: 'x' } })).toEqual([{ op: 'set', path: ['p'], value: { m: 'x' } }])
  })
  it('reuses the provider editor as a required credential-only onboarding form', async () => {
    let finishSet: ((response: { ok: true; value: undefined }) => void) | undefined
    const set = vi.fn(() => new Promise<{ ok: true; value: undefined }>((resolve) => {
      finishSet = resolve
    }))
    const { face, mutate } = scriptedFace({ set })
    const onClose = vi.fn()
    const { ProviderEditor } = await import('../src/client/ProviderEditor.tsx')

    render(<ProviderEditor
      provider="deepseek-official"
      displayName="DeepSeek"
      hideTitle
      namespace={wireNamespaces()[0]!}
      schema={settingsSchema}
      settingsPath={[]}
      operations={operationsWith(face)}
      t={t}
      readOnly={false}
      credentialOnly
      credentialRequired
      autoFocusCredential
      cancelLabelKey="onboardingLater"
      submitLabelKey="onboardingSave"
      submitBusyLabelKey="onboardingSaving"
      onClose={onClose}
    />)

    const key = screen.getByLabelText<HTMLInputElement>(en.keyInput)
    const save = screen.getByText<HTMLButtonElement>(en.onboardingSave)
    expect(document.activeElement).toBe(key)
    expect(key.required).toBe(true)
    expect(save.disabled).toBe(true)
    expect(screen.getByText(en.onboardingLater)).toBeTruthy()
    expect(screen.queryByText(en.customized)).toBeNull()
    expect(screen.queryByLabelText(en.baseUrl)).toBeNull()

    fireEvent.change(key, { target: { value: '   ' } })
    expect(screen.getByText(en.keyRequired)).toBeTruthy()
    expect(key.getAttribute('aria-invalid')).toBe('true')
    expect(save.disabled).toBe(true)

    fireEvent.change(key, { target: { value: '  sk-onboarding  ' } })
    expect(screen.queryByText(en.keyRequired)).toBeNull()
    expect(save.disabled).toBe(false)
    fireEvent.click(save)

    expect(await screen.findByText(en.onboardingSaving)).toBeTruthy()
    expect(set).toHaveBeenCalledWith('DEEPSEEK_API_KEY', 'sk-onboarding')
    expect(mutate).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    if (finishSet === undefined) throw new Error('credential write did not start')
    await act(async () => {
      finishSet?.(remoteOk(undefined))
      await Promise.resolve()
    })
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('applies customized deepseek fields as path ops', async () => {
    const { mutate } = await mountDeepSeekCard({
      mutate: vi.fn(() => Promise.resolve(remoteOk(wireNamespaces()[0]))),
    })
    fireEvent.click(screen.getByText(en.customized))
    const baseURL = screen.getByLabelText<HTMLInputElement>(en.baseUrl)
    // The deepseek placeholder is pinned to the public endpoint, not the
    // effective value (which may reflect a launch-environment override).
    expect(baseURL.placeholder).toBe('https://api.deepseek.com/anthropic (Default to use DEEPSEEK_BASE_URL)')
    fireEvent.change(baseURL, { target: { value: 'https://next2' } })
    fireEvent.click(screen.getByText(en.apply))
    await waitFor(() => { expect(mutate).toHaveBeenCalledTimes(1) })
    // Only the field that actually changed: reasoningEffort was already
    // 'high' in the loaded profile, so it produces no op.
    expect(mutate.mock.calls[0]).toEqual([
      'llm-deepseek',
      [{ op: 'set', path: ['baseURL'], value: 'https://next2' }],
      0,
    ])
  })

  it('materializes inherited models and adds an arbitrary DeepSeek id', async () => {
    const { mutate } = await mountDeepSeekCard({
      mutate: vi.fn(() => Promise.resolve(remoteOk(wireNamespaces()[0]))),
    })
    fireEvent.click(screen.getByText(en.customized))
    expect(screen.getByText(en.modelsInherited)).toBeTruthy()
    expect(screen.getAllByLabelText(new RegExp(en.modelId)).map(input => (input as HTMLInputElement).value))
      .toEqual(['deepseek-v4-flash', 'deepseek-v4-pro'])

    fireEvent.click(screen.getByText(en.addModel))
    const ids = screen.getAllByLabelText(new RegExp(en.modelId))
    const names = screen.getAllByLabelText(new RegExp(en.modelName))
    expandRow(3)
    fireEvent.change(ids[2] as HTMLInputElement, { target: { value: 'private-preview' } })
    fireEvent.change(names[2] as HTMLInputElement, { target: { value: 'Private Preview' } })
    // Only row 3 is open, so its capacity is addressed by its own label.
    fireEvent.change(screen.getByLabelText(`${en.contextWindow} 3`), { target: { value: '131072' } })
    fireEvent.click(within(screen.getByRole('group', { name: `${en.modelInputTypes} 3` })).getByRole('checkbox', { name: en.modelInputImage }))
    fireEvent.click(screen.getByText(en.apply))

    await waitFor(() => { expect(mutate).toHaveBeenCalledTimes(1) })
    expect(mutate.mock.calls[0]).toEqual([
      'llm-deepseek',
      [{
        op: 'set',
        path: ['models'],
        value: [
          ...DEFAULT_DEEPSEEK_MODELS,
          { id: 'private-preview', name: 'Private Preview', contextWindow: 131_072, inputModalities: ['text', 'image'] },
        ],
      }],
      0,
    ])
  })

  it('edits the shared DeepSeek card while preserving the YAML protocol selection', async () => {
    const namespace: SettingsNamespaceView = {
      ...wireNamespaces()[0]!,
      ns: 'llm-deepseek',
      value: { protocol: 'messages', apiKeyEnv: 'DEEPSEEK_API_KEY', models: DEFAULT_DEEPSEEK_MODELS },
      user: {},
    }
    const { face, mutate, set } = scriptedFace({
      mutate: vi.fn(() => Promise.resolve(remoteOk(namespace))),
    })
    const { ProviderEditor } = await import('../src/client/ProviderEditor.tsx')
    render(<ProviderEditor
      provider="deepseek-official"
      displayName="DeepSeek"
      namespace={namespace}
      schema={settingsSchema}
      settingsPath={[]}
      operations={operationsWith(face)}
      t={t}
      readOnly={false}
      onClose={vi.fn()}
    />)
    fireEvent.click(screen.getByText(en.customized))
    expect(screen.getByLabelText<HTMLInputElement>(en.baseUrl).placeholder)
      .toBe('https://api.deepseek.com/anthropic (Default to use DEEPSEEK_BASE_URL)')
    expect(screen.queryByLabelText(en.customApi)).toBeNull()
    expect(screen.getByText(en.deepSeekEndpointHint)).toBeTruthy()
    fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: 'sk-messages-test' } })
    fireEvent.change(screen.getByLabelText(en.baseUrl), { target: { value: 'https://messages.example/anthropic' } })
    fireEvent.change(screen.getByLabelText(`${en.modelName} 1`), { target: { value: 'Messages Flash' } })
    fireEvent.click(screen.getByText(en.apply))
    await waitFor(() => { expect(set).toHaveBeenCalledWith('DEEPSEEK_API_KEY', 'sk-messages-test') })
    expect(mutate.mock.calls).toEqual([[
      'llm-deepseek',
      [
        { op: 'set', path: ['baseURL'], value: 'https://messages.example/anthropic' },
        { op: 'set', path: ['models'], value: [
          { ...DEFAULT_DEEPSEEK_MODELS[0], name: 'Messages Flash' },
          DEFAULT_DEEPSEEK_MODELS[1],
        ] },
      ],
      0,
    ]])
  })

  it('rejects duplicate DeepSeek model ids before writing', async () => {
    const { mutate } = await mountDeepSeekCard()
    fireEvent.click(screen.getByText(en.customized))
    fireEvent.click(screen.getByText(en.addModel))
    const ids = screen.getAllByLabelText(new RegExp(en.modelId))
    fireEvent.change(ids[2] as HTMLInputElement, { target: { value: 'deepseek-v4-flash' } })
    fireEvent.click(screen.getByText(en.apply))

    await screen.findByText(`Model 3: ${en.modelIdDuplicate}`)
    expect(mutate).not.toHaveBeenCalled()
  })

  it('validates every adapter-owned model catalog invariant', () => {
    expect(modelDrafts(undefined)).toEqual([])
    expect(modelDrafts([null, 'bad', { id: 'ok' }])).toEqual([{}, {}, { id: 'ok' }])
    expect(validateDeepSeekModels([{}])).toEqual({ index: 0, key: 'modelIdRequired' })
    expect(validateDeepSeekModels([{ id: 'same' }, { id: 'same' }]))
      .toEqual({ index: 1, key: 'modelIdDuplicate' })
    expect(validateDeepSeekModels([{ id: 'model', name: '' }]))
      .toEqual({ index: 0, key: 'modelNameInvalid' })
    expect(validateDeepSeekModels([{ id: 'model', contextWindow: null }]))
      .toEqual({ index: 0, key: 'modelContextInvalid' })
    expect(validateDeepSeekModels([{ id: 'model', contextWindow: 1.5 }]))
      .toEqual({ index: 0, key: 'modelContextInvalid' })
    expect(validateDeepSeekModels([{ id: 'model', contextWindow: 0 }]))
      .toEqual({ index: 0, key: 'modelContextInvalid' })
    expect(validateDeepSeekModels([{ id: 'model', contextWindow: 1 }])).toBeUndefined()
    expect(validateDeepSeekModels([{ id: 'model', maxTokens: null }]))
      .toEqual({ index: 0, key: 'modelMaxTokensInvalid' })
    expect(validateDeepSeekModels([{ id: 'model', maxTokens: 1.5 }]))
      .toEqual({ index: 0, key: 'modelMaxTokensInvalid' })
    expect(validateDeepSeekModels([{ id: 'model', maxTokens: 0 }]))
      .toEqual({ index: 0, key: 'modelMaxTokensInvalid' })
    expect(validateDeepSeekModels([{ id: 'model', maxTokens: 8192 }])).toBeUndefined()
  })

  it('reads context windows written as counts, thousands, or millions', () => {
    expect(parseCapacity('')).toBeUndefined()
    expect(parseCapacity('   ')).toBeUndefined()
    expect(parseCapacity('131072')).toBe(131_072)
    expect(parseCapacity(' 256K ')).toBe(256_000)
    expect(parseCapacity('256k')).toBe(256_000)
    expect(parseCapacity('1M')).toBe(1_000_000)
    expect(parseCapacity('1m')).toBe(1_000_000)
    // 1M is 1000K, not 1024K: capacities are quoted in decimal.
    expect(parseCapacity('1M')).toBe(parseCapacity('1000K'))
    // 2.3 * 1e6 is a few ULPs high in binary floating point; an integral
    // intent must not become a fractional count the validator rejects.
    expect(parseCapacity('2.3M')).toBe(2_300_000)
    expect(Number.isInteger(parseCapacity('1.5M'))).toBe(true)
    // A genuinely fractional count survives as one, for the validator to reject.
    expect(parseCapacity('0.0001K')).toBeCloseTo(0.1)
    expect(parseCapacity('abc')).toBeNaN()
    expect(parseCapacity('1G')).toBeNaN()
    expect(parseCapacity('1M1')).toBeNaN()
  })

  it('spells a stored count in the shortest form that round-trips', () => {
    expect(formatCapacity(1_000_000)).toBe('1M')
    expect(formatCapacity(256_000)).toBe('256K')
    expect(formatCapacity(1_500_000)).toBe('1500K')
    expect(formatCapacity(131_072)).toBe('131072')
    // Values the validator will reject are shown as-is rather than dressed up.
    expect(formatCapacity(Number.NaN)).toBe('NaN')
    expect(formatCapacity(0)).toBe('0')
    for (const text of ['1M', '256K', '131072', '1500K']) {
      expect(formatCapacity(parseCapacity(text) as number)).toBe(text)
    }
  })

  it('accepts a suffixed context window and stores the plain count', async () => {
    const { mutate } = await mountDeepSeekCard({
      mutate: vi.fn(() => Promise.resolve(remoteOk(wireNamespaces()[0]))),
    })
    fireEvent.click(screen.getByText(en.customized))
    expandRow(1)
    expandRow(2)
    const windows = capacityInputs(en.contextWindow)
    // The inherited 1000000 reads back short.
    expect((windows[0] as HTMLInputElement).value).toBe('1M')

    // Keystrokes stay verbatim while the row has focus, so typing `1000` does
    // not rewrite itself to `1K` mid-word.
    fireEvent.change(windows[0] as HTMLInputElement, { target: { value: '1000' } })
    expect((windows[0] as HTMLInputElement).value).toBe('1000')
    fireEvent.change(windows[0] as HTMLInputElement, { target: { value: '1000K' } })
    expect((windows[0] as HTMLInputElement).value).toBe('1000K')
    // Blur settles the row to the canonical spelling of the same count.
    fireEvent.blur(windows[0] as HTMLInputElement)
    expect((windows[0] as HTMLInputElement).value).toBe('1M')

    fireEvent.change(windows[1] as HTMLInputElement, { target: { value: '256K' } })
    fireEvent.blur(windows[1] as HTMLInputElement)
    fireEvent.click(screen.getByText(en.apply))

    await waitFor(() => { expect(mutate).toHaveBeenCalledTimes(1) })
    expect(mutate.mock.calls[0]).toEqual([
      'llm-deepseek',
      [{
        op: 'set',
        path: ['models'],
        value: [
          { ...DEFAULT_DEEPSEEK_MODELS[0], contextWindow: 1_000_000 },
          { ...DEFAULT_DEEPSEEK_MODELS[1], contextWindow: 256_000 },
        ],
      }],
      0,
    ])
  })

  it('keeps unreadable context-window text on screen and refuses the write', async () => {
    const { mutate } = await mountDeepSeekCard()
    fireEvent.click(screen.getByText(en.customized))
    expandRow(1)
    expandRow(2)
    const windows = capacityInputs(en.contextWindow)
    fireEvent.change(windows[0] as HTMLInputElement, { target: { value: '1 gazillion' } })
    // Blurring a row that is not the edited one leaves the buffer alone.
    fireEvent.blur(windows[1] as HTMLInputElement)
    fireEvent.blur(windows[0] as HTMLInputElement)
    // The text the user typed is still there to correct.
    expect((windows[0] as HTMLInputElement).value).toBe('1 gazillion')

    fireEvent.click(screen.getByText(en.apply))
    await screen.findByText(`Model 1: ${en.modelContextInvalid}`)
    expect(mutate).not.toHaveBeenCalled()
  })

  it.each([
    ['the schema default', undefined],
    ['the composition entry', { models: [{ id: 'pinned-by-deployment' }] }],
  ])('restores %s the moment the override is dropped, not after a reload', async (_label, base) => {
    // The regression: reset read the EFFECTIVE value, which still carries the
    // stored override until the unset is applied — so the rows did not change
    // and the catalog only looked restored after reopening the card.
    const { face } = scriptedFace()
    const stored = { models: [{ id: 'user-only-model', name: 'User Only' }] }
    const overridden: SettingsNamespaceView = {
      ns: 'llm-deepseek',
      schema: JSON.parse(JSON.stringify(DeepSeekConfig.toJSON())) as JsonValue,
      value: { ...stored, defaultContextWindow: 1_000_000 },
      ...base === undefined ? {} : { base },
      user: stored,
      autoGenerate: true,
      applies: 'live',
      secrets: [],
      revision: 0,
    }
    const { ProviderEditor } = await import('../src/client/ProviderEditor.tsx')
    render(<ProviderEditor
      provider="deepseek-official"
      displayName="DeepSeek"
      namespace={overridden}
      schema={settingsSchema}
      settingsPath={[]}
      operations={operationsWith(face)}
      t={t}
      readOnly={false}
      onClose={() => {}}
    />)
    fireEvent.click(screen.getByText(en.customized))
    expect(screen.getByText(en.modelsCustomized)).toBeTruthy()
    expect(screen.getAllByLabelText(new RegExp(en.modelId)).map(input => (input as HTMLInputElement).value))
      .toEqual(['user-only-model'])

    fireEvent.click(screen.getByText(en.resetModels))

    expect(screen.getByText(en.modelsInherited)).toBeTruthy()
    expect(screen.getAllByLabelText(new RegExp(en.modelId)).map(input => (input as HTMLInputElement).value))
      .toEqual(base === undefined ? ['deepseek-v4-flash', 'deepseek-v4-pro'] : ['pinned-by-deployment'])
  })

  it('keeps every row\'s unreadable text, not just the last one edited', async () => {
    // The regression: one active buffer meant editing a second row displaced
    // the first, which then fell back to rendering its stored NaN as `NaN` —
    // losing the text the user was told they could still correct.
    await mountDeepSeekCard()
    fireEvent.click(screen.getByText(en.customized))
    expandRow(1)
    expandRow(2)
    const windows = capacityInputs(en.contextWindow)
    fireEvent.change(windows[0] as HTMLInputElement, { target: { value: 'not a number' } })
    fireEvent.blur(windows[0] as HTMLInputElement)
    fireEvent.change(windows[1] as HTMLInputElement, { target: { value: '2M' } })

    expect((windows[0] as HTMLInputElement).value).toBe('not a number')
    expect((windows[1] as HTMLInputElement).value).toBe('2M')
  })

  it('re-keys the typed text around a removed row', async () => {
    await mountDeepSeekCard()
    fireEvent.click(screen.getByText(en.customized))
    const windows = (): HTMLInputElement[] => capacityInputs(en.contextWindow)
    const removeRow = (at: number): void => {
      fireEvent.click(screen.getAllByLabelText(new RegExp(en.removeModel))[at] as HTMLElement)
    }
    // Three rows, with text parked on the outer two.
    fireEvent.click(screen.getByText(en.addModel))
    expandRow(1)
    expandRow(2)
    expandRow(3)
    fireEvent.change(windows()[0] as HTMLInputElement, { target: { value: 'top text' } })
    fireEvent.blur(windows()[0] as HTMLInputElement)
    fireEvent.change(windows()[2] as HTMLInputElement, { target: { value: 'bottom text' } })
    fireEvent.blur(windows()[2] as HTMLInputElement)

    // Dropping the middle row leaves the row above untouched and carries the
    // row below down with its own text, rather than stranding it.
    removeRow(1)
    expect(windows()).toHaveLength(2)
    expect((windows()[0] as HTMLInputElement).value).toBe('top text')
    expect((windows()[1] as HTMLInputElement).value).toBe('bottom text')

    // Dropping a row that holds text takes that text with it; the survivor
    // keeps its own rather than inheriting the deleted row's.
    removeRow(0)
    expect(windows()).toHaveLength(1)
    expect((windows()[0] as HTMLInputElement).value).toBe('bottom text')
  })

  it('drops the typed text when reset replaces the rows it annotated', async () => {
    // The regression: reset removed the override but left the buffer, so an
    // inherited row displayed text no settings layer stores — and because an
    // unreadable buffer never settles, it stayed there indefinitely.
    const { mutate } = await mountDeepSeekCard({
      mutate: vi.fn(() => Promise.resolve(remoteOk(wireNamespaces()[0]))),
    })
    fireEvent.click(screen.getByText(en.customized))
    expandRow(1)
    const windows = capacityInputs(en.contextWindow)
    fireEvent.change(windows[0] as HTMLInputElement, { target: { value: 'garbage' } })
    fireEvent.blur(windows[0] as HTMLInputElement)
    fireEvent.click(screen.getByText(en.resetModels))

    // Reset collapses every row, so the restored capacity needs opening again.
    expandRow(1)
    const restored = capacityInputs(en.contextWindow)
    expect((restored[0] as HTMLInputElement).value).toBe('1M')

    // Reset put the draft back where it started, so Apply writes nothing at
    // all rather than persisting whatever the stale text had parsed to.
    fireEvent.click(screen.getByText(en.apply))
    await waitFor(() => { expect(screen.queryByText(en.apply)).toBeNull() })
    expect(mutate).not.toHaveBeenCalled()
  })

  it('edits an output cap per model and carries its text across a removal', async () => {
    const { mutate } = await mountDeepSeekCard({
      mutate: vi.fn(() => Promise.resolve(remoteOk(wireNamespaces()[0]))),
    })
    fireEvent.click(screen.getByText(en.customized))
    expandRow(1)
    expandRow(2)
    // The profile's own cap is the placeholder both rows inherit.
    expect(capacityInputs(en.maxTokens).map(input => input.placeholder)).toEqual(['256K', '256K'])

    fireEvent.change(screen.getByLabelText(`${en.maxTokens} 2`), { target: { value: '64K' } })
    fireEvent.blur(screen.getByLabelText(`${en.maxTokens} 2`))
    expect(screen.getByLabelText<HTMLInputElement>(`${en.maxTokens} 2`).value).toBe('64K')

    // Dropping the row above carries the cap text down with its own row.
    fireEvent.click(screen.getAllByLabelText(new RegExp(en.removeModel))[0] as HTMLElement)
    expect(screen.getByLabelText<HTMLInputElement>(`${en.maxTokens} 1`).value).toBe('64K')
    // The disclosure closes on a second press.
    expandRow(1)
    expect(screen.queryByLabelText(`${en.maxTokens} 1`)).toBeNull()

    fireEvent.click(screen.getByText(en.apply))
    await waitFor(() => { expect(mutate).toHaveBeenCalledTimes(1) })
    expect(mutate.mock.calls[0]).toEqual([
      'llm-deepseek',
      [{
        op: 'set',
        path: ['models'],
        value: [{ ...DEFAULT_DEEPSEEK_MODELS[1], maxTokens: 64_000 }],
      }],
      0,
    ])
  })

  it('settles a pasted id and refuses whitespace that would never match', async () => {
    await mountDeepSeekCard()
    fireEvent.click(screen.getByText(en.customized))
    const ids = screen.getAllByLabelText<HTMLInputElement>(new RegExp(en.modelId))
    fireEvent.change(ids[0] as HTMLInputElement, { target: { value: '  deepseek-v4-flash  ' } })
    fireEvent.blur(ids[0] as HTMLInputElement)
    expect((ids[0] as HTMLInputElement).value).toBe('deepseek-v4-flash')
    // A settled id needs no second trim.
    fireEvent.blur(ids[0] as HTMLInputElement)
    expect((ids[0] as HTMLInputElement).value).toBe('deepseek-v4-flash')

    // An id that is only whitespace is as absent as an empty one, and a padded
    // id is a duplicate of its trimmed twin.
    expect(validateDeepSeekModels([{ id: '   ' }])).toEqual({ index: 0, key: 'modelIdRequired' })
    expect(validateDeepSeekModels([{ id: 'model' }, { id: 'model ' }]))
      .toEqual({ index: 1, key: 'modelIdDuplicate' })
  })

  it('renders malformed draft fallbacks without inventing catalog values', () => {
    render(<DeepSeekModelsEditor
      models={[{}]}
      overridden={false}
      defaultContextWindow={undefined}
      defaultMaxTokens={undefined}
      t={t}
      disabled={true}
      onChange={vi.fn()}
      onReset={vi.fn()}
    />)
    expect(screen.getByLabelText<HTMLInputElement>(`${en.modelId} 1`).value).toBe('')
    expandRow(1)
    expect(screen.getByLabelText<HTMLInputElement>(`${en.contextWindow} 1`).placeholder)
      .toBe(en.contextWindowPlaceholder)
    expect(screen.getByLabelText<HTMLInputElement>(`${en.maxTokens} 1`).placeholder)
      .toBe(en.maxTokensPlaceholder)
  })

  it('can empty and reset the model override, then clear optional fields without dropping hidden data', async () => {
    const { mutate } = await mountDeepSeekCard({
      mutate: vi.fn(() => Promise.resolve(remoteOk(wireNamespaces()[0]))),
    })
    fireEvent.click(screen.getByText(en.customized))
    fireEvent.click(screen.getAllByLabelText(new RegExp(en.removeModel))[0] as HTMLElement)
    fireEvent.click(screen.getByLabelText(new RegExp(en.removeModel)))
    expect(screen.getByText(en.modelsEmpty)).toBeTruthy()
    fireEvent.click(screen.getByText(en.resetModels))
    expect(screen.getByText(en.modelsInherited)).toBeTruthy()

    const names = screen.getAllByLabelText(new RegExp(en.modelName))
    expandRow(1)
    const windows = capacityInputs(en.contextWindow)
    fireEvent.change(names[0] as HTMLInputElement, { target: { value: '' } })
    fireEvent.change(windows[0] as HTMLInputElement, { target: { value: '' } })
    fireEvent.click(screen.getByText(en.apply))

    await waitFor(() => { expect(mutate).toHaveBeenCalledTimes(1) })
    expect(mutate.mock.calls[0]).toEqual([
      'llm-deepseek',
      [{
        op: 'set',
        path: ['models'],
        value: [
          { id: 'deepseek-v4-flash', description: 'Preserved hidden detail' },
          DEFAULT_DEEPSEEK_MODELS[1],
        ],
      }],
      0,
    ])
  })

  it('clears an inherited override with an unset op, never a whole-section replace', async () => {
    // A whole-section replace would clobber sibling overrides to clear one field.
    const { mutate } = await mountDeepSeekCard()
    fireEvent.click(screen.getByText(en.customized))
    const url = screen.getByLabelText<HTMLInputElement>(en.baseUrl)
    expect(url.value).toBe('https://base')
    fireEvent.change(url, { target: { value: '' } })
    fireEvent.click(screen.getByText(en.apply))
    await waitFor(() => { expect(mutate).toHaveBeenCalledTimes(1) })
    // This editor clears one field through an unset op so it cannot clobber
    // sibling overrides with a whole-section replacement.
    expect(mutate.mock.calls[0]).toEqual([
      'llm-deepseek',
      [{ op: 'unset', path: ['baseURL'] }],
      0,
    ])
  })

  it('pins the deepseek placeholder and clears typed input back to inherited', async () => {
    const { face } = scriptedFace()
    const bare: SettingsNamespaceView = {
      ns: 'llm-deepseek',
      schema: JSON.parse(JSON.stringify(DeepSeekConfig.toJSON())) as JsonValue,
      value: {},
      autoGenerate: true,
      applies: 'live',
      secrets: [],
      revision: 0,
    }
    const { ProviderEditor } = await import('../src/client/ProviderEditor.tsx')
    render(<ProviderEditor
      provider="deepseek-official"
      displayName="DeepSeek"
      namespace={bare}
      schema={settingsSchema}
      settingsPath={[]}
      operations={operationsWith(face)}
      t={t}
      readOnly={false}
      onClose={() => {}}
    />)
    fireEvent.click(screen.getByText(en.customized))
    const baseURL = screen.getByLabelText<HTMLInputElement>(en.baseUrl)
    expect(baseURL.placeholder).toBe('https://api.deepseek.com/anthropic (Default to use DEEPSEEK_BASE_URL)')
    fireEvent.change(baseURL, { target: { value: 'https://x' } })
    expect(baseURL.value).toBe('https://x')
    fireEvent.change(baseURL, { target: { value: '' } })
    expect(baseURL.value).toBe('')
  })

  it('reveals only the current key draft and masks it again on change', async () => {
    const { set } = await mountDeepSeekCard()
    const input = await screen.findByLabelText<HTMLInputElement>(en.keyInput)
    expect(input.type).toBe('password')
    expect(input.value).toBe('')
    expect(screen.queryByRole('button', { name: en.keyReveal })).toBeNull()
    fireEvent.change(input, { target: { value: 'test-key' } })
    const reveal = screen.getByRole('button', { name: en.keyReveal })
    expect(reveal.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(reveal)
    expect(input.type).toBe('text')
    const hide = screen.getByRole('button', { name: en.keyHide })
    expect(hide.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(hide)
    expect(input.type).toBe('password')
    fireEvent.click(screen.getByRole('button', { name: en.keyReveal }))
    fireEvent.change(input, { target: { value: '' } })
    expect(input.type).toBe('password')
    expect(screen.queryByRole('button', { name: en.keyReveal })).toBeNull()
    fireEvent.change(input, { target: { value: 'test-key' } })
    expect(input.type).toBe('password')
    expect(set).not.toHaveBeenCalled()
  })
  it('rejects an invalid draft before writing', async () => {
    const { mutate } = await mountDeepSeekCard()
    fireEvent.click(screen.getByText(en.customized))
    fireEvent.change(screen.getByLabelText(en.baseUrl), { target: { value: 'not-a-url' } })
    fireEvent.click(screen.getByText(en.apply))
    await screen.findByText(/baseURL/)
    expect(mutate).not.toHaveBeenCalled()
  })

  it('edits a pi-ai profile with the curated fields only', async () => {
    // The page hands the editor the credential state it already read; the
    // direct-editor harness supplies the same fact.
    const scripted = scriptedFace()
    renderPiAiEditorWithFacts('openai', wireNamespaces()[2]!, {
      credential: { configured: true, source: 'file', masked: '••••••••', writable: true },
    }, scripted.face)
    // The field names the profile's reference; a stored value stays hidden.
    const editorKey = await screen.findByLabelText<HTMLInputElement>(en.keyInput)
    expect(editorKey.placeholder).toBe('••••••••')
    // pi-ai carries Base URL too: the stored override shows as the value and
    // the effective profile endpoint, ahead of the catalog's, as its placeholder.
    fireEvent.click(screen.getByText(en.customized))
    const url = screen.getByLabelText<HTMLInputElement>(en.baseUrl)
    expect(url.value).toBe('https://proxy')
    expect(url.placeholder).toBe('https://proxy')
    fireEvent.change(url, { target: { value: 'https://proxy/v2' } })
    fireEvent.click(screen.getByText(en.apply))
    await waitFor(() => { expect(scripted.mutate).toHaveBeenCalledTimes(1) })
    // Only the edited field travels: apiKeyEnv and headers were already stored
    // with these values, so no op restates them.
    expect(scripted.mutate.mock.calls[0]).toEqual([
      'llm-pi-ai',
      [{ op: 'set', path: ['providers', 'openai', 'baseURL'], value: 'https://proxy/v2' }],
      0,
    ])
  })

  it('adds a dormant provider with a derived reference and stores its key', async () => {
    const scripted = scriptedFace()
    renderPiAiEditor(scripted.face, 'anthropic')
    // A dormant route shows its catalog endpoint and the first variable its
    // provider reads; a typed key still stores under the derived reference.
    fireEvent.click(screen.getByText(en.customized))
    expect(screen.getByLabelText<HTMLInputElement>(en.baseUrl).placeholder).toBe('https://api.anthropic.com')
    const addKey = screen.getByLabelText<HTMLInputElement>(en.keyInput)
    expect(addKey.placeholder).toBe(en.keyPlaceholderFallback.replace('{hint}', 'ANTHROPIC_AUTH_TOKEN'))
    fireEvent.change(addKey, { target: { value: 'sk-ant' } })
    fireEvent.click(screen.getByText(en.apply))
    await waitFor(() => { expect(scripted.mutate).toHaveBeenCalledTimes(1) })
    expect(scripted.mutate.mock.calls[0]).toEqual([
      'llm-pi-ai',
      [{ op: 'set', path: ['providers', 'anthropic', 'apiKeyEnv'], value: 'ANTHROPIC_API_KEY' }],
      0,
    ])
    await waitFor(() => { expect(scripted.set).toHaveBeenCalledWith('ANTHROPIC_API_KEY', 'sk-ant') })
  })

  it('keeps pi-ai provider-native authentication when no key is entered', async () => {
    const scripted = scriptedFace()
    renderPiAiEditor(scripted.face, 'anthropic')
    fireEvent.click(screen.getByText(en.apply))
    await waitFor(() => { expect(scripted.mutate).toHaveBeenCalledOnce() })
    expect(scripted.mutate.mock.calls[0]).toEqual([
      'llm-pi-ai',
      [{ op: 'set', path: ['providers', 'anthropic'], value: {} }],
      0,
    ])
    expect(scripted.set).not.toHaveBeenCalled()
  })

  it('retries only the credential after refreshed settings already committed', async () => {
    const committed = wireNamespaces()[2]!
    const afterSettings: SettingsNamespaceView = {
      ...committed,
      value: { providers: {
        ...(committed.value as { providers: object }).providers,
        anthropic: { apiKeyEnv: 'ANTHROPIC_API_KEY' },
      } },
      user: { providers: {
        ...(committed.user as { providers: object }).providers,
        anthropic: { apiKeyEnv: 'ANTHROPIC_API_KEY' },
      } },
      revision: 1,
    }
    const mutate = vi.fn(() => Promise.resolve(remoteOk(afterSettings)))
    const set = vi.fn()
      .mockResolvedValueOnce(remoteFail('credential store unavailable'))
      .mockResolvedValueOnce(remoteOk(undefined))
    const scripted = scriptedFace({ mutate, set })
    renderPiAiEditor(scripted.face, 'anthropic')
    fireEvent.change(screen.getByLabelText<HTMLInputElement>(en.keyInput), { target: { value: 'sk-ant' } })
    fireEvent.click(screen.getByText(en.apply))
    await screen.findByText('credential store unavailable')
    expect(mutate).toHaveBeenCalledOnce()
    // The accepted profile write advanced the editor's committed baseline, so
    // the retry re-runs only the credential write.
    fireEvent.click(screen.getByText(en.apply))
    await waitFor(() => { expect(set).toHaveBeenCalledTimes(2) })
    expect(mutate).toHaveBeenCalledOnce()
    expect(set).toHaveBeenLastCalledWith('ANTHROPIC_API_KEY', 'sk-ant')
  })

  it('surfaces a rejected settings write and never stores the key after it', async () => {
    const scripted = scriptedFace({
      mutate: vi.fn(() => Promise.resolve(remoteFail('llm-pi-ai: unknown pi-ai provider "bogus"', 'settings/rejected'))),
    })
    renderPiAiEditor(scripted.face, 'anthropic')
    fireEvent.change(screen.getByLabelText<HTMLInputElement>(en.keyInput), { target: { value: 'sk-x' } })
    fireEvent.click(screen.getByText(en.apply))
    await screen.findByText(/unknown pi-ai provider/)
    expect(scripted.set).not.toHaveBeenCalled()
  })

  it('renders the card without the stored-key hint when the credential probe is refused', async () => {
    const scripted = scriptedFace()
    scripted.face.credentials.describe = vi.fn(() => Promise.resolve(remoteFail('no credential provider')))
    renderDeepSeekEditor(scripted.face)
    const key = await screen.findByLabelText<HTMLInputElement>(en.keyInput)
    expect(key.placeholder).toBe(en.keyPlaceholderFallback.replace('{hint}', 'DEEPSEEK_API_KEY'))
  })

  it('tells the user to reopen when another writer moved the namespace first', async () => {
    // The stale-draft overwrite: two tabs open the same card, the other saves,
    // and this one must be refused rather than replay its opening snapshot.
    const { set } = await mountDeepSeekCard({
      mutate: vi.fn(() => Promise.resolve(remoteFail('changed since it was read', 'settings/conflict'))),
    })
    fireEvent.click(screen.getByText(en.customized))
    fireEvent.change(screen.getByLabelText<HTMLInputElement>(en.baseUrl), { target: { value: 'https://mine' } })
    fireEvent.click(screen.getByText(en.apply))
    await screen.findByText(en.conflict)
    expect(set).not.toHaveBeenCalled()
  })

  it('keeps the card usable after a refused write', async () => {
    await mountDeepSeekCard({
      mutate: vi.fn(() => Promise.resolve(remoteFail('the host refused', 'settings/rejected'))),
    })
    fireEvent.click(screen.getByText(en.customized))
    fireEvent.change(screen.getByLabelText<HTMLInputElement>(en.baseUrl), { target: { value: 'https://next' } })
    fireEvent.click(screen.getByText(en.apply))
    await screen.findByText('the host refused')
    // Not stuck in `applying…`: the finally cleared busy, so Apply is live again.
    expect(screen.getByText(en.apply)).toBeTruthy()
  })

  it('surfaces a refused credential write on the card', async () => {
    const scripted = scriptedFace({
      set: vi.fn(() => Promise.resolve(remoteFail(
        'credentials-local: invalid document at /home/user/.dsh/.credentials.yaml: BAD_INDENT at line 3, column 1',
      ))),
    })
    renderDeepSeekEditor(scripted.face)
    const key = screen.getByLabelText<HTMLInputElement>(en.keyInput)
    fireEvent.change(key, { target: { value: 'sk-live' } })
    fireEvent.click(screen.getByText(en.apply))
    await screen.findByText(/invalid document at \/home\/user\/\.dsh\/\.credentials\.yaml/)
    expect(screen.queryByRole('status')).toBeNull()
  })
  it('keeps a failed credential describe silent and the input usable', async () => {
    // The page's last good snapshot still marks the key saved; the editor
    // consumes that fact and never surfaces the later describe failure.
    const scripted = scriptedFace()
    scripted.face.credentials.describe.mockImplementation(() => Promise.resolve(remoteFail('down', 'gateway/internal')))
    renderPiAiEditorWithFacts('openai', wireNamespaces()[2]!, {
      credential: { configured: true, source: 'file', masked: '••••••••', writable: true },
    }, scripted.face)
    const editorKey = await screen.findByLabelText<HTMLInputElement>(en.keyInput)
    expect(editorKey.placeholder).toBe('••••••••')
    fireEvent.change(editorKey, { target: { value: 'sk-live' } })
    fireEvent.click(screen.getByText(en.apply))
    await waitFor(() => { expect(scripted.set).toHaveBeenCalledTimes(1) })
  })

  it('requires confirmation before removing a user-added provider', async () => {
    const { mutate, unset } = await mountSection()
    fireEvent.click(providerRow('openai'))
    fireEvent.click(screen.getByRole('button', { name: en.remove }))
    const dialog = screen.getByRole('dialog', { name: openaiCopy(en.deleteTitle) })
    expect(dialog.textContent).toContain(openaiCopy(en.deleteDescriptionWithCredential))
    expect(unset).not.toHaveBeenCalled()
    expect(mutate).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: en.cancel }))
    expect(screen.queryByRole('dialog', { name: openaiCopy(en.deleteTitle) })).toBeNull()
    expect(mutate).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: en.remove }))
    fireEvent.click(within(screen.getByRole('dialog', { name: openaiCopy(en.deleteTitle) }))
      .getByRole('button', { name: en.close }))
    expect(screen.queryByRole('dialog', { name: openaiCopy(en.deleteTitle) })).toBeNull()
    expect(mutate).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: en.remove }))
    fireEvent.click(within(screen.getByRole('dialog', { name: openaiCopy(en.deleteTitle) }))
      .getByRole('button', { name: en.confirmDeleteAction }))
    await waitFor(() => { expect(mutate).toHaveBeenCalledTimes(1) })
    await waitFor(() => { expect(unset).toHaveBeenCalledWith('OPENAI_API_KEY') })
    // The route unset commits before the credential write: only a removed
    // route may leave a credential behind, never the other way around.
    expect(mutate.mock.invocationCallOrder[0]).toBeLessThan(unset.mock.invocationCallOrder[0] as number)
    expect(screen.queryByRole('dialog', { name: openaiCopy(en.deleteTitle) })).toBeNull()
    expect(mutate.mock.calls[0]).toEqual([
      'llm-pi-ai',
      [{ op: 'unset', path: ['providers', 'openai'] }],
      0,
    ])
  })

  it('removes a shipped whole-section route by setting its disabled flag and keeps its credential', async () => {
    const scripted = scriptedFace()
    // The shipped route's namespace declares the removal flag its plugin reads.
    const disabledFlag = Schema.object({ disabled: Schema.boolean().default(false) })
    scripted.face.settings.describe.mockResolvedValue(remoteOk({
      writable: true,
      hasDocument: false,
      namespaces: wireNamespaces().map(view => view.ns === 'llm-deepseek'
        ? { ...view, schema: JSON.parse(JSON.stringify(disabledFlag.toJSON())) as JsonValue }
        : view),
    }))
    const { mutate, unset } = await mountFace(scripted)
    fireEvent.click(providerRow('deepseek-official'))
    fireEvent.click(screen.getByRole('button', { name: en.remove }))
    const dialog = screen.getByRole('dialog', { name: deepseekCopy(en.deleteTitle) })
    // DEEPSEEK_API_KEY is shared with the fork's llm-pi-ai deepseek route, so
    // the dialog must not promise to remove the credential.
    expect(dialog.textContent).toContain(deepseekCopy(en.deleteDescription))
    expect(dialog.textContent).not.toContain(deepseekCopy(en.deleteDescriptionWithCredential))
    fireEvent.click(within(dialog).getByRole('button', { name: en.confirmDeleteAction }))
    await waitFor(() => { expect(mutate).toHaveBeenCalledOnce() })
    expect(unset).not.toHaveBeenCalled()
    expect(mutate.mock.calls[0]).toEqual([
      'llm-deepseek',
      [{ op: 'set', path: ['disabled'], value: true }],
      0,
    ])
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: deepseekCopy(en.deleteTitle) })).toBeNull()
    })
  })

  it('blocks duplicate deletion while the confirmed removal is pending', async () => {
    let resolveRemoval!: (response: { ok: true; value: SettingsNamespaceView }) => void
    const mutate = vi.fn(() => new Promise<{ ok: true; value: SettingsNamespaceView }>((resolve) => {
      resolveRemoval = resolve
    }))
    await mountSection({ mutate })
    fireEvent.click(providerRow('openai'))
    fireEvent.click(screen.getByRole('button', { name: en.remove }))
    const dialog = screen.getByRole('dialog', { name: openaiCopy(en.deleteTitle) })
    const confirm = within(dialog).getByRole<HTMLButtonElement>('button', { name: en.confirmDeleteAction })
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    await waitFor(() => { expect(mutate).toHaveBeenCalledOnce() })
    expect(confirm.disabled).toBe(true)
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: en.cancel }).disabled).toBe(true)
    expect(within(dialog).getByRole('button', { name: en.deletingAction })).toBe(confirm)
    await act(async () => { resolveRemoval(remoteOk(wireNamespaces()[2]!)) })
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: openaiCopy(en.deleteTitle) })).toBeNull()
    })
  })

  it('renders the load failure with a retry control', async () => {
    const face = scriptedFace()
    face.face.llm.listProviders.mockResolvedValue(remoteFail('directory down', 'gateway/internal'))
    const controller = new ModelsSettingsStore(
      ctxWith(face.face), settingsSchema, new SettingsDescribeMirror(ctxWith(face.face)))
    await controller.load()
    render(<ModelsSection
      controller={controller}
      useSnapshot={bindSnapshotSelector(controller.store)}
      api={wireOf(face.face)}
      schema={settingsSchema}
      t={t}
      picker={null}
      modelT={key => key}
      renderSlot={() => null}
    />)
    expect(screen.getByText(/directory down/)).toBeTruthy()
    fireEvent.click(screen.getByText(en.retry))
    await waitFor(() => { expect(screen.queryByText(/directory down/)).toBeNull() })
  })

  it('disables mutations for a read-only provider', async () => {
    const { face } = await mountSection()
    face.settings.describe.mockImplementation(() => Promise.resolve(remoteOk({
      writable: false,
      hasDocument: false,
      namespaces: wireNamespaces(),
    })))
    const controller = new ModelsSettingsStore(ctxWith(face), settingsSchema, new SettingsDescribeMirror(ctxWith(face)))
    await controller.load()
    cleanup()
    render(<ModelsSection
      controller={controller}
      useSnapshot={bindSnapshotSelector(controller.store)}
      api={wireOf(face)}
      schema={settingsSchema}
      t={t}
      picker={null}
      modelT={key => key}
      renderSlot={() => null}
    />)
    // The sidebar's add action and the detail panel's delete are both inert.
    expect(screen.getByText(en.readOnly)).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: en.addProviderAction }).disabled).toBe(true)
    fireEvent.click(providerRow('openai'))
    expect(screen.getByRole<HTMLButtonElement>('button', { name: en.remove }).disabled).toBe(true)
  })

  it('loads on first render of an idle controller', async () => {
    const { face } = scriptedFace()
    const controller = new ModelsSettingsStore(ctxWith(face), settingsSchema, new SettingsDescribeMirror(ctxWith(face)))
    render(<ModelsSection
      controller={controller}
      useSnapshot={bindSnapshotSelector(controller.store)}
      api={wireOf(face)}
      schema={settingsSchema}
      t={t}
      picker={null}
      modelT={key => key}
      renderSlot={() => null}
    />)
    await screen.findByText('DeepSeek')
  })

  it('removes by unsetting the profile path, never by rebuilding the section', async () => {
    // The page only needs to name the profile path; rebuilding the section
    // would widen the write for no benefit.
    const { face, mutate, controller } = await mountSection()
    await removeProviderProfile(
      { api: wireOf(face) },
      controller,
      { settingsNs: 'llm-plain', settingsPath: ['ghost-profile'] },
    )
    expect(mutate.mock.calls[0]).toEqual([
      'llm-plain',
      [{ op: 'unset', path: ['ghost-profile'] }],
      0,
    ])
  })

  it('keeps the snapshot untouched and reports the message when a removal write is refused', async () => {
    const { face, controller } = await mountSection({
      mutate: vi.fn(() => Promise.resolve(remoteFail('read-only', 'settings/rejected'))),
    })
    const before = controller.store.getSnapshot().rows
    const failure = await removeProviderProfile(
      { api: wireOf(face) },
      controller,
      { settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'] },
    )
    expect(failure).toBe('read-only')
    expect(controller.store.getSnapshot().rows).toBe(before)
  })

  it('keeps a failed identified deletion recoverable in its confirmation dialog', async () => {
    const mutate = vi.fn()
      .mockResolvedValueOnce(remoteFail('the host refused', 'settings/rejected'))
      .mockResolvedValueOnce(remoteOk(wireNamespaces()[2]!))
    const { unset } = await mountSection({ mutate })
    fireEvent.click(providerRow('openai'))
    fireEvent.click(screen.getByRole('button', { name: en.remove }))
    const dialog = screen.getByRole('dialog', { name: openaiCopy(en.deleteTitle) })
    const confirm = within(dialog).getByRole('button', { name: en.confirmDeleteAction })
    fireEvent.click(confirm)
    await within(dialog).findByText(t('deleteRouteFailed', {
      provider: providerTargetLabel({ provider: 'openai', displayName: 'openai' }),
      reason: 'the host refused',
    }))
    expect(screen.getByRole('dialog', { name: openaiCopy(en.deleteTitle) })).toBe(dialog)
    // The route unset is the refused first write; the credential never ran.
    expect(unset).not.toHaveBeenCalled()
    expect(mutate).toHaveBeenCalledOnce()

    fireEvent.click(confirm)
    await waitFor(() => { expect(unset).toHaveBeenCalledTimes(1) })
    await waitFor(() => { expect(mutate).toHaveBeenCalledTimes(2) })
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: openaiCopy(en.deleteTitle) })).toBeNull()
    })
  })

  it('keeps the reference-cleanup failure in the dialog before the route is removed', async () => {
    const mutate = vi.fn()
      .mockResolvedValueOnce(remoteFail('cleanup refused', 'settings/rejected'))
    const { face, unset } = await mountSection({ mutate })
    // The cleanup pass reads the references from the same describe the page
    // already mirrors; the keeper seat names the route being deleted.
    face.settings.describe.mockResolvedValue(remoteOk({
      writable: true,
      hasDocument: false,
      namespaces: [
        ...wireNamespaces(),
        {
          ns: 'enpoi-orchestration',
          schema: {} as JsonValue,
          value: { personas: { keeper: { provider: 'openai', model: 'gpt' } } },
          autoGenerate: true,
          applies: 'live',
          secrets: [],
          revision: 0,
        },
      ],
    }))
    fireEvent.click(providerRow('openai'))
    fireEvent.click(screen.getByRole('button', { name: en.remove }))
    const dialog = screen.getByRole('dialog', { name: openaiCopy(en.deleteTitle) })
    fireEvent.click(within(dialog).getByRole('button', { name: en.confirmDeleteAction }))
    await within(dialog).findByText(t('deleteCleanupFailed', {
      provider: providerTargetLabel({ provider: 'openai', displayName: 'openai' }),
      reason: 'cleanup refused',
    }))
    // The failed cleanup stopped the flow before any route or credential
    // write: the route is still alive, so the retry can clean up again.
    expect(mutate).toHaveBeenCalledOnce()
    expect(unset).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: openaiCopy(en.deleteTitle) })).toBe(dialog)
  })

  it('reports a route-removal failure after a committed cleanup and retries idempotently', async () => {
    const mutate = vi.fn()
      // The reference cleanup commits, then the route unset is refused.
      .mockResolvedValueOnce(remoteOk(wireNamespaces()[2]!))
      .mockResolvedValueOnce(remoteFail('route refused', 'settings/rejected'))
      .mockResolvedValueOnce(remoteOk(wireNamespaces()[2]!))
      .mockResolvedValue(remoteOk(wireNamespaces()[2]!))
    const { face, unset } = await mountSection({ mutate })
    face.settings.describe.mockResolvedValue(remoteOk({
      writable: true,
      hasDocument: false,
      namespaces: [
        ...wireNamespaces(),
        {
          ns: 'enpoi-orchestration',
          schema: {} as JsonValue,
          value: { personas: { keeper: { provider: 'openai', model: 'gpt' } } },
          autoGenerate: true,
          applies: 'live',
          secrets: [],
          revision: 0,
        },
      ],
    }))
    fireEvent.click(providerRow('openai'))
    fireEvent.click(screen.getByRole('button', { name: en.remove }))
    const dialog = screen.getByRole('dialog', { name: openaiCopy(en.deleteTitle) })
    fireEvent.click(within(dialog).getByRole('button', { name: en.confirmDeleteAction }))
    // Trade-off: the cleanup already reset references while the route remains.
    // The dialog says the route removal failed so the operator can retry.
    await within(dialog).findByText(t('deleteRouteFailed', {
      provider: providerTargetLabel({ provider: 'openai', displayName: 'openai' }),
      reason: 'route refused',
    }))
    expect(mutate).toHaveBeenCalledTimes(2)
    expect(unset).not.toHaveBeenCalled()

    // The retry re-runs the idempotent cleanup (a no-op write), unsets the
    // route, and then removes the credential.
    fireEvent.click(within(dialog).getByRole('button', { name: en.confirmDeleteAction }))
    await waitFor(() => { expect(unset).toHaveBeenCalledWith('OPENAI_API_KEY') })
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: openaiCopy(en.deleteTitle) })).toBeNull()
    })
  })

  it('re-reads and retries the route unset after a settings conflict', async () => {
    const mutate = vi.fn()
      .mockResolvedValueOnce(remoteFail('stale', 'settings/conflict'))
      .mockResolvedValue(remoteOk(wireNamespaces()[2]!))
    const { unset } = await mountSection({ mutate })
    fireEvent.click(providerRow('openai'))
    fireEvent.click(screen.getByRole('button', { name: en.remove }))
    const dialog = screen.getByRole('dialog', { name: openaiCopy(en.deleteTitle) })
    fireEvent.click(within(dialog).getByRole('button', { name: en.confirmDeleteAction }))

    await waitFor(() => { expect(unset).toHaveBeenCalledWith('OPENAI_API_KEY') })
    // One refused attempt plus the replanned retry.
    expect(mutate).toHaveBeenCalledTimes(2)
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: openaiCopy(en.deleteTitle) })).toBeNull()
    })
  })

  it('reports a leftover credential after the route removal committed', async () => {
    const { unset } = await mountSection({ unset: vi.fn(() => Promise.resolve(remoteFail('credential is read-only'))) })
    fireEvent.click(providerRow('openai'))
    fireEvent.click(screen.getByRole('button', { name: en.remove }))
    const dialog = screen.getByRole('dialog', { name: openaiCopy(en.deleteTitle) })
    fireEvent.click(within(dialog).getByRole('button', { name: en.confirmDeleteAction }))
    // The credential failure must not abort the removal: the route is gone and
    // the dialog reports the leftover instead of pretending nothing happened.
    await within(dialog).findByText(t('deleteCredentialFailed', {
      provider: providerTargetLabel({ provider: 'openai', displayName: 'openai' }),
      reason: 'credential is read-only',
    }))
    expect(unset).toHaveBeenCalledOnce()
    expect(screen.getByRole('dialog', { name: openaiCopy(en.deleteTitle) })).toBe(dialog)
  })

  it('retains credentials that are not identified as page-managed', async () => {
    const { unset, mutate } = await mountSection()
    const target = { provider: 'zombie', displayName: 'zombie' }
    fireEvent.click(providerRow('zombie'))
    fireEvent.click(screen.getByRole('button', { name: en.remove }))
    const dialog = screen.getByRole('dialog', { name: providerCopy(en.deleteTitle, target) })
    expect(dialog.textContent).toContain(providerCopy(en.deleteDescription, target))
    fireEvent.click(within(dialog).getByRole('button', { name: en.confirmDeleteAction }))
    await waitFor(() => { expect(mutate).toHaveBeenCalledOnce() })
    expect(unset).not.toHaveBeenCalled()
    expect(mutate.mock.calls[0]).toEqual([
      'llm-pi-ai',
      [{ op: 'unset', path: ['providers', 'zombie'] }],
      0,
    ])
  })

  it('reports a leftover managed credential after the route removal committed', async () => {
    const { face, controller, mutate } = await mountSection({
      unset: vi.fn(() => Promise.resolve(remoteFail('credential is read-only'))),
    })
    const failure = await removeProviderProfile(
      { api: wireOf(face), t },
      controller,
      {
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'openai'],
        credentialRef: 'OPENAI_API_KEY',
      },
    )
    // The credential failure never aborts: the route was unset first and the
    // returned text reports the leftover rather than an untouched route.
    expect(failure).toBe(t('deleteCredentialFailed', {
      provider: 'openai',
      reason: 'credential is read-only',
    }))
    expect(mutate).toHaveBeenCalledOnce()
  })

})

describe('apiKeyFailure', () => {
  it('treats a blank field as no failure — it means keep the stored key', () => {
    expect(apiKeyFailure('')).toBeUndefined()
  })

  it.each([
    ['a printable-ASCII key', 'sk-0123456789'],
    ['a padded key, which the caller trims', '  sk-abc  '],
    ['the printable-ASCII boundary characters', '!~'],
    ['a hyphenated key carrying an equals sign', 'sk-ABC=xyz'],
    ['an all-upper-case key ending in base64 padding', 'ABCD=='],
    ['an all-upper-case key ending in one padding character', 'MNOPQRST='],
  ])('accepts %s', (_label, draft) => {
    expect(apiKeyFailure(draft)).toBeUndefined()
  })

  it.each([
    ['spaces', '   '],
    ['a tab', '\t'],
  ])('fails a field holding only %s instead of silently dropping it', (_label, draft) => {
    expect(apiKeyFailure(draft)).toBe('keyBlank')
  })

  it.each([
    ['an emoji', 'sk-\u{1F600}'],
    ['CJK text', 'sk-你好'],
    ['full-width punctuation', 'sk-abc，'],
    ['an interior space', 'sk-abc def'],
    ['a C0 control character', 'sk-abc\x01'],
    ['a latin-1 character', 'sk-café'],
  ])('fails %s as illegal characters', (_label, draft) => {
    expect(apiKeyFailure(draft)).toBe('keyIllegalCharacters')
  })

  it.each([
    ['a pasted environment line', 'DEEPSEEK_API_KEY=sk-abc'],
    ['double quotes', '"sk-abc"'],
    ['single quotes', '\'sk-abc\''],
    ['backticks', '`sk-abc`'],
  ])('fails %s as a format failure', (_label, draft) => {
    expect(apiKeyFailure(draft)).toBe('keyIllegalCharacters')
  })

  it('needs a matching closing quote before it calls a value wrapped', () => {
    // A lone quote and an unbalanced one are legal printable ASCII, so the
    // heuristic leaves them alone rather than guessing at a paste error.
    expect(apiKeyFailure('"')).toBeUndefined()
  expect(apiKeyFailure('"a')).toBeUndefined()
  })
})

it.each(['file', 'env', 'project-env', 'user-env'] as const)('shows the existing authentication with a blank input for source %s', (source) => {
  renderPiAiEditorWithFacts('openai', piAiNamespaceWith('openai', { apiKeyEnv: 'OPENAI_API_KEY' }), {
    credential: { configured: true, source, writable: true, ...source === 'file' ? { masked: '••••••••' } : {} },
  })
  const hint = en.keyFallbackDetected.replace('{hint}', 'OPENAI_API_KEY')
  const input = screen.getByLabelText<HTMLInputElement>(en.keyInput)
  expect(screen.queryByText(/^API key source:/)).toBeNull()
  if (source === 'file') expect(screen.getByText(en.keySaved)).toBeTruthy()
  else expect(screen.getAllByText(hint)).toHaveLength(1)
  expect(input.value).toBe('')
  expect(input.placeholder)
    .toBe(source === 'file' ? '••••••••' : en.keyPlaceholderFallback.replace('{hint}', 'OPENAI_API_KEY'))
  fireEvent.change(input, { target: { value: 'new-key' } })
  expect(screen.queryByText(hint)).toBeNull()
  expect(screen.queryByText(/^API key source:/)).toBeNull()
  if (source === 'file') {
    expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe(en.keyReplacePending)
  } else {
    expect(screen.queryByText(en.keyReplacePending)).toBeNull()
    expect(input.getAttribute('aria-describedby')).toBeNull()
  }
  fireEvent.change(input, { target: { value: '' } })
  if (source === 'file') expect(screen.getByText(en.keyRemovePendingEnvironment.replace('{hint}', 'OPENAI_API_KEY'))).toBeTruthy()
  else expect(screen.getAllByText(hint)).toHaveLength(1)
})

it.each([
  ['openai', `sk-proj-${'•'.repeat(8)}wxyz`],
  ['anthropic', `sk-ant-a${'•'.repeat(8)}wxyz`],
  ['google', `AIzaS${'•'.repeat(8)}wxyz`],
  ['deepseek', `sk-abcde${'•'.repeat(8)}wxyz`],
  ['acme-gateway', `vendor_abcde${'•'.repeat(8)}wxyz`],
] as const)('protects the saved %s key and reveals only its replacement', (provider, masked) => {
  renderPiAiEditorWithFacts(provider, piAiNamespaceWith(provider, { apiKeyEnv: 'TEAM_API_KEY' }), {
    credential: { configured: true, source: 'file', writable: true, masked },
  })
  const input = screen.getByLabelText<HTMLInputElement>(en.keyInput)
  expect(input.value).toBe('')
  expect(input.type).toBe('password')
  expect(input.placeholder).toBe(masked)
  expect(screen.queryByRole('button', { name: 'Clear saved key' })).toBeNull()
  expect(screen.queryByRole('button', { name: en.keyReveal })).toBeNull()
  expect(fireEvent.copy(input)).toBe(false)
  expect(fireEvent.cut(input)).toBe(false)
  fireEvent.change(input, { target: { value: 'replacement-key' } })
  expect(screen.queryByText(en.keySaved)).toBeNull()
  expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe(en.keyReplacePending)
  fireEvent.click(screen.getByRole('button', { name: en.keyReveal }))
  expect(input.type).toBe('text')
  expect(input.value).toBe('replacement-key')
  expect(fireEvent.copy(input)).toBe(true)
  expect(fireEvent.cut(input)).toBe(true)
  fireEvent.change(input, { target: { value: '' } })
  expect(screen.getByText(en.keyRemovePendingEnvironment.replace('{hint}', 'TEAM_API_KEY'))).toBeTruthy()
  expect(input.placeholder).toBe(en.keyPlaceholderFallback.replace('{hint}', 'TEAM_API_KEY'))
  expect(screen.queryByLabelText(en.keyReveal)).toBeNull()
})

it('hides the reveal control and masks a disabled key draft', () => {
  const view = render(<ApiKeyInput value="new-key" t={t} />)
  fireEvent.click(screen.getByRole('button', { name: en.keyReveal }))
  expect(screen.getByRole<HTMLInputElement>('textbox').type).toBe('text')
  view.rerender(<ApiKeyInput value="new-key" t={t} disabled />)
  expect(screen.queryByRole('button')).toBeNull()
  expect(document.querySelector('input')?.type).toBe('password')
})

it('does not invent a preview when the credential provider omits it', () => {
  renderPiAiEditorWithFacts('openai', piAiNamespaceWith('openai', { apiKeyEnv: 'OPENAI_API_KEY' }), {
    credential: { configured: true, source: 'file', writable: true },
  })
  const input = screen.getByLabelText<HTMLInputElement>(en.keyInput)
  expect(input.value).toBe('')
  expect(input.placeholder).toBe('')
  expect(screen.getByText(en.keySaved)).toBeTruthy()
  expect(screen.queryByRole('button', { name: en.keyReveal })).toBeNull()
})

it.each(['Backspace', 'Delete'])('stages whole saved-key deletion with %s and can cancel it', async (key) => {
  const { face, unset } = scriptedFace()
  const namespace = piAiNamespaceWith('openai', { apiKeyEnv: 'OPENAI_API_KEY' })
  const closed = vi.fn()
  const view = render(<ProviderEditor provider="openai" displayName="openai" namespace={namespace}
    settingsPath={['providers', 'openai']} schema={settingsSchema} operations={operationsWith(face)}
    t={t} readOnly={false} onClose={closed}
    credential={{ configured: true, source: 'file', writable: true, masked: '••••••••' }} />)
  let input = screen.getByLabelText<HTMLInputElement>(en.keyInput)
  expect(input.placeholder).toBe('••••••••')
  fireEvent.keyDown(input, { key: 'ArrowLeft' })
  expect(input.placeholder).toBe('••••••••')
  fireEvent.keyDown(input, { key })
  expect(input.placeholder).toBe(en.keyPlaceholderFallback.replace('{hint}', 'OPENAI_API_KEY'))
  expect(screen.getByText(en.keyRemovePendingEnvironment.replace('{hint}', 'OPENAI_API_KEY'))).toBeTruthy()
  expect(unset).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: en.cancel }))
  expect(unset).not.toHaveBeenCalled()
  view.unmount()
  render(<ProviderEditor provider="openai" displayName="openai" namespace={namespace}
    settingsPath={['providers', 'openai']} schema={settingsSchema} operations={operationsWith(face)}
    t={t} readOnly={false} onClose={closed}
    credential={{ configured: true, source: 'file', writable: true, masked: '••••••••' }} />)
  input = screen.getByLabelText<HTMLInputElement>(en.keyInput)
  expect(input.placeholder).toBe('••••••••')
  fireEvent.keyDown(input, { key })
  fireEvent.click(screen.getByRole('button', { name: en.apply }))
  await waitFor(() => { expect(unset).toHaveBeenCalledExactlyOnceWith('OPENAI_API_KEY') })
})

it('keeps a saved read-only credential masked when deletion is unavailable', () => {
  renderPiAiEditorWithFacts('openai', piAiNamespaceWith('openai', { apiKeyEnv: 'OPENAI_API_KEY' }), {
    credential: { configured: true, source: 'file', writable: false, masked: '••••••••' },
  })
  const input = screen.getByLabelText<HTMLInputElement>(en.keyInput)
  fireEvent.keyDown(input, { key: 'Delete' })
  expect(input.placeholder).toBe('••••••••')
  expect(screen.queryByText(en.keyRemovePending)).toBeNull()
  fireEvent.change(input, { target: { value: 'replacement' } })
  fireEvent.change(input, { target: { value: '' } })
  expect(input.placeholder).toBe('••••••••')
})

it('keeps a hidden OAuth reference out of the saved API-key controls', () => {
  renderPiAiEditorWithFacts('anthropic', piAiNamespaceWith('anthropic', { apiKeyEnv: 'ANTHROPIC_OAUTH_TOKEN' }), {
    credential: { configured: true, source: 'file', writable: true, masked: '••••••••' },
  })
  const input = screen.getByLabelText<HTMLInputElement>(en.keyInput)
  expect(input.value).toBe('')
  expect(input.placeholder).toBe(en.keyPlaceholder)
  fireEvent.keyDown(input, { key: 'Delete' })
  expect(screen.queryByText(en.keyRemovePending)).toBeNull()
})

it.each([
  ['google', 'GOOGLE_API_KEY', { env: ['GEMINI_API_KEY'], oauth: false }, true],
  ['openai', 'TEAM_API_KEY', { env: ['OPENAI_API_KEY'], oauth: false }, false],
  ['acme', 'ACME_API_KEY', undefined, false],
] as const)('clears %s through its saved reference and preserves the endpoint', async (provider, ref, nativeAuth, removesReference) => {
  const { face, unset, set, mutate } = scriptedFace()
  const namespace = piAiNamespaceWith(provider, { apiKeyEnv: ref, baseURL: 'https://gateway.example/v1' })
  const closed = vi.fn()
  render(<ProviderEditor provider={provider} displayName={provider} namespace={namespace}
    settingsPath={['providers', provider]} schema={settingsSchema} operations={operationsWith(face)}
    t={t} readOnly={false} onClose={closed} {...nativeAuth === undefined ? {} : { nativeAuth }}
    credential={{ configured: true, source: 'file', writable: true, masked: '••••••••' }} />)
  fireEvent.keyDown(screen.getByLabelText(en.keyInput), { key: 'Delete' })
  const envRef = removesReference && nativeAuth !== undefined ? nativeAuth.env[0] : ref
  expect(screen.getByLabelText<HTMLInputElement>(en.keyInput).placeholder)
    .toBe(en.keyPlaceholderFallback.replace('{hint}', envRef))
  expect(screen.getByText(en.keyRemovePendingEnvironment.replace('{hint}', envRef))).toBeTruthy()
  fireEvent.click(screen.getByText(en.customized))
  expect(screen.getByRole<HTMLButtonElement>('button', { name: en.fetchModels }).disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: en.apply }))
  await waitFor(() => { expect(closed).toHaveBeenCalledWith(true) })
  expect(unset).toHaveBeenCalledExactlyOnceWith(ref)
  expect(set).not.toHaveBeenCalled()
  if (removesReference) expect(mutate.mock.calls[0]?.[1])
    .toEqual([{ op: 'unset', path: ['providers', provider, 'apiKeyEnv'] }])
  else expect(mutate).not.toHaveBeenCalled()
})

it('keeps the clear hint generic when native authentication has no visible environment reference', () => {
  renderPiAiEditorWithFacts('openai', piAiNamespaceWith('openai', { apiKeyEnv: 'OPENAI_API_KEY' }), {
    nativeAuth: { env: [], oauth: false },
    credential: { configured: true, source: 'file', writable: true, masked: '••••••••' },
  })
  fireEvent.keyDown(screen.getByLabelText(en.keyInput), { key: 'Delete' })
  expect(screen.getByText(en.keyRemovePending)).toBeTruthy()
  expect(screen.getByLabelText<HTMLInputElement>(en.keyInput).placeholder).toBe(en.keyPlaceholder)
})

it.each(['cancel', 'replace'])('keeps authentication unchanged after refused deletion, then %s', async (action) => {
  const { face, unset, set, mutate } = scriptedFace({
    unset: vi.fn(() => Promise.resolve(remoteFail('credential store locked'))),
  })
  const closed = vi.fn()
  render(<ProviderEditor provider="google" displayName="Google"
    namespace={piAiNamespaceWith('google', { apiKeyEnv: 'GOOGLE_API_KEY' })}
    settingsPath={['providers', 'google']} schema={settingsSchema} operations={operationsWith(face)}
    t={t} readOnly={false} onClose={closed} nativeAuth={{ env: ['GEMINI_API_KEY'], oauth: false }}
    credential={{ configured: true, source: 'file', writable: true, masked: '••••••••' }} />)
  fireEvent.keyDown(screen.getByLabelText(en.keyInput), { key: 'Delete' })
  fireEvent.click(screen.getByRole('button', { name: en.apply }))
  await screen.findByText('credential store locked')
  expect(mutate).not.toHaveBeenCalled()
  expect(screen.getByText(en.keyRemovePendingEnvironment.replace('{hint}', 'GEMINI_API_KEY'))).toBeTruthy()
  if (action === 'cancel') {
    fireEvent.click(screen.getByRole('button', { name: en.cancel }))
    expect(closed).toHaveBeenCalledWith(false)
  } else {
    fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: 'new-key' } })
    expect(screen.queryByText('credential store locked')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.apply }))
    await waitFor(() => { expect(closed).toHaveBeenCalledWith(true) })
    expect(set).toHaveBeenCalledExactlyOnceWith('GOOGLE_API_KEY', 'new-key')
  }
  expect(unset).toHaveBeenCalledExactlyOnceWith('GOOGLE_API_KEY')
  expect(mutate).not.toHaveBeenCalled()
})

it.each(['retry', 'close'])('reports a completed deletion when settings fail, then %s', async (action) => {
  const namespace = piAiNamespaceWith('google', { apiKeyEnv: 'GOOGLE_API_KEY' })
  const written = { ...namespace, revision: namespace.revision + 1,
    user: { providers: { google: {} } }, value: { providers: { google: {} } } }
  const mutate = vi.fn().mockResolvedValueOnce(remoteFail('settings locked')).mockResolvedValueOnce(remoteOk(written))
  const { face, unset } = scriptedFace({ mutate })
  const closed = vi.fn()
  render(<ProviderEditor provider="google" displayName="Google" namespace={namespace}
    settingsPath={['providers', 'google']} schema={settingsSchema} operations={operationsWith(face)}
    t={t} readOnly={false} onClose={closed} nativeAuth={{ env: ['GEMINI_API_KEY'], oauth: false }}
    credential={{ configured: true, source: 'file', writable: true, masked: '••••••••' }} />)
  fireEvent.keyDown(screen.getByLabelText(en.keyInput), { key: 'Delete' })
  fireEvent.click(screen.getByRole('button', { name: en.apply }))
  await screen.findByText('settings locked')
  expect(screen.getByText(en.keyRemoveApplied)).toBeTruthy()
  expect(screen.getByLabelText<HTMLInputElement>(en.keyInput).disabled).toBe(true)
  if (action === 'retry') {
    fireEvent.click(screen.getByRole('button', { name: en.apply }))
    await waitFor(() => { expect(closed).toHaveBeenCalledWith(true) })
    expect(mutate).toHaveBeenCalledTimes(2)
  } else {
    fireEvent.click(screen.getByRole('button', { name: en.close }))
    expect(closed).toHaveBeenCalledWith(false)
    expect(mutate).toHaveBeenCalledOnce()
  }
  expect(unset).toHaveBeenCalledExactlyOnceWith('GOOGLE_API_KEY')
})

it('clears the selected reference when refreshed metadata names a different credential', async () => {
  const { face, unset, mutate } = scriptedFace()
  const props: ProviderEditorProps = {
    provider: 'openai', displayName: 'OpenAI', namespace: piAiNamespaceWith('openai', { apiKeyEnv: 'OLD_KEY' }),
    settingsPath: ['providers', 'openai'], schema: settingsSchema, operations: operationsWith(face),
    t, readOnly: false, onClose: vi.fn(), credential: { configured: true, source: 'file', writable: true, masked: '••••••••' },
  }
  const view = render(<ProviderEditor {...props} />)
  fireEvent.keyDown(screen.getByLabelText(en.keyInput), { key: 'Delete' })
  view.rerender(<ProviderEditor {...props} namespace={piAiNamespaceWith('openai', { apiKeyEnv: 'NEW_KEY' })} />)
  fireEvent.click(screen.getByRole('button', { name: en.apply }))
  await waitFor(() => { expect(unset).toHaveBeenCalledExactlyOnceWith('OLD_KEY') })
  expect(mutate).not.toHaveBeenCalled()
})

it('clears the detected native key instead of an unused derived reference', async () => {
  const { face, unset, mutate } = scriptedFace()
  render(<ProviderEditor provider="google" displayName="Google" namespace={piAiNamespaceWith('google', {})}
    settingsPath={['providers', 'google']} schema={settingsSchema} operations={operationsWith(face)}
    t={t} readOnly={false} onClose={vi.fn()} nativeAuth={{ env: ['GEMINI_API_KEY'], oauth: false }}
    credentialChecks={{ GEMINI_API_KEY: { configured: true, source: 'file', writable: true, masked: '••••••••' } }} />)
  fireEvent.keyDown(screen.getByLabelText(en.keyInput), { key: 'Delete' })
  fireEvent.click(screen.getByRole('button', { name: en.apply }))
  await waitFor(() => { expect(unset).toHaveBeenCalledExactlyOnceWith('GEMINI_API_KEY') })
  expect(mutate).not.toHaveBeenCalled()
})

it.each([
  ['unconfigured', { apiKeyEnv: 'OPENAI_API_KEY' }, { configured: false, source: 'env', writable: true }],
  ['unknown source', { apiKeyEnv: 'OPENAI_API_KEY' }, { configured: true, source: 'oauth', writable: true }],
  ['native authentication', {}, { configured: true, source: 'file', writable: true, masked: '••••••••' }],
] as const)('does not guess a source for %s', (_label, profile, credential) => {
  renderPiAiEditorWithFacts('openai', piAiNamespaceWith('openai', profile), { credential })
  expect(screen.queryByText(/^API key source:/)).toBeNull()
  expect(document.body.textContent).not.toMatch(/oauth/i)
})

it('refreshes a blank editor from saved credentials to environment detection without an editor probe', async () => {
  const { face } = scriptedFace()
  const props: ProviderEditorProps = {
    provider: 'openai', displayName: 'openai', namespace: piAiNamespaceWith('openai', { apiKeyEnv: 'OPENAI_API_KEY' }),
    settingsPath: ['providers', 'openai'], schema: settingsSchema, operations: operationsWith(face),
    t, readOnly: false, onClose: vi.fn(),
  }
  const view = render(<ProviderEditor {...props}
    credential={{ configured: true, source: 'file', writable: true, masked: '••••••••' }} />)
  expect(screen.getByLabelText<HTMLInputElement>(en.keyInput).placeholder).toBe('••••••••')
  expect(screen.queryByText(/^API key source:/)).toBeNull()
  expect(screen.queryByText(/Env var detected/)).toBeNull()
  view.rerender(<ProviderEditor {...props}
    credential={{ configured: true, source: 'env', writable: true }} />)
  expect(screen.getByText(en.keyFallbackDetected.replace('{hint}', 'OPENAI_API_KEY'))).toBeTruthy()
  expect(screen.queryByText(/^API key source:/)).toBeNull()
})

it('keeps an OAuth-only provider on its native authentication path', () => {
  renderPiAiEditorWithFacts('openai-codex', wireNamespaces().find(view => view.ns === 'llm-pi-ai')!, {
    nativeAuth: { env: [], oauth: true },
  })
  expect(screen.queryByLabelText(en.keyInput)).toBeNull()
  expect(authHelpText()).toBeNull()
  expect(document.body.textContent).not.toMatch(/oauth/i)
})

it.each([
  ['anthropic', ['ANTHROPIC_API_KEY'], en.keyHelp.replace('{env}', 'ANTHROPIC_API_KEY')],
  ['openai', ['OPENAI_API_KEY'], en.keyHelp.replace('{env}', 'OPENAI_API_KEY')],
] as const)('opens authentication help for %s on click and dismisses it with Escape', (provider, env, text) => {
  renderPiAiEditorWithFacts(provider, piAiNamespaceWith(provider, {}), {
    nativeAuth: { env: [...env], oauth: true },
  })
  const help = screen.getByLabelText(en.authHelp)
  fireEvent.click(help)
  const tooltip = screen.getByRole('tooltip')
  expect(tooltip.textContent).toBe(text)
  expect(help.getAttribute('aria-describedby')).toBe(tooltip.id)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('tooltip')).toBeNull()
})

it.each([
  ['an OAuth-only provider', 'openai-codex', 'CODEX_TOKEN', { env: [], oauth: true }],
  [
    'a provider with catalog variables and an OAuth sign-in', 'anthropic', 'TEAM_ANTHROPIC_KEY',
    { env: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'], oauth: true },
  ],
] as const)('names the profile reference of %s instead of its native authentication', (_label, provider, ref, nativeAuth) => {
  renderPiAiEditorWithFacts(provider, piAiNamespaceWith(provider, { apiKeyEnv: ref }), { nativeAuth })
  expect(screen.getByLabelText<HTMLInputElement>(en.keyInput).placeholder)
    .toBe(en.keyPlaceholderFallback.replace('{hint}', ref))
  expect(authHelpText()).toBe(en.keyHelp.replace('{env}', ref))
  expect(document.body.textContent).not.toMatch(/oauth/i)
})

it.each([
  [
    'with an OAuth sign-in', 'anthropic',
    { env: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'], oauth: true },
    'ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY',
  ],
  ['without an OAuth sign-in', 'minimax-cn', { env: ['MINIMAX_CN_API_KEY'], oauth: false }, 'MINIMAX_CN_API_KEY'],
] as const)('lists method-neutral fallbacks for a catalog route %s', (_label, provider, nativeAuth, refs) => {
  renderPiAiEditorWithFacts(provider, piAiNamespaceWith(provider, {}), { nativeAuth })
  expect(screen.getByLabelText<HTMLInputElement>(en.keyInput).placeholder)
    .toBe(en.keyPlaceholderFallback.replace('{hint}', nativeAuth.env[0]))
  expect(authHelpText()).toBe(en.keyHelp.replace('{env}', refs))
  expect(document.body.textContent).not.toMatch(/oauth/i)
})

it('shows the next method-neutral fallback without modifying native authentication metadata', () => {
  const nativeAuth = { env: ['ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'], oauth: true }
  renderPiAiEditorWithFacts('anthropic', piAiNamespaceWith('anthropic', {}), { nativeAuth })
  expect(screen.getByLabelText<HTMLInputElement>(en.keyInput).placeholder)
    .toBe(en.keyPlaceholderFallback.replace('{hint}', 'ANTHROPIC_API_KEY'))
  expect(authHelpText()).toBe(en.keyHelp.replace('{env}', 'ANTHROPIC_API_KEY'))
  expect(nativeAuth.env).toEqual(['ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'])
  expect(document.body.textContent).not.toMatch(/oauth/i)
})

it('detects a hidden native credential without displaying its reference', () => {
  renderPiAiEditorWithFacts('anthropic', piAiNamespaceWith('anthropic', {}), {
    nativeAuth: { env: ['ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'], oauth: true },
    credentialChecks: {
      ANTHROPIC_OAUTH_TOKEN: { configured: true, source: 'env', writable: true },
      ANTHROPIC_API_KEY: { configured: false, writable: true },
    },
  })
  expect(screen.queryByText(en.keyFallbackMissing.replace('{hint}', 'ANTHROPIC_API_KEY'))).toBeNull()
  expect(document.body.textContent).toContain('Env var detected.')
  expect(document.body.textContent).not.toMatch(/oauth/i)
})

it.each([
  ['cloudflare-ai-gateway', ['CLOUDFLARE_API_KEY', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_GATEWAY_ID'], ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_GATEWAY_ID']],
  ['cloudflare-workers-ai', ['CLOUDFLARE_API_KEY', 'CLOUDFLARE_ACCOUNT_ID'], ['CLOUDFLARE_ACCOUNT_ID']],
  ['google-vertex', ['GOOGLE_CLOUD_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION'], ['GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION']],
] as const)('does not report endpoint variables as detected credentials for %s', (provider, env, baseURLEnv) => {
  renderPiAiEditorWithFacts(provider, piAiNamespaceWith(provider, {}), {
    nativeAuth: { env, oauth: false },
    baseURLEnv,
    credentialChecks: Object.fromEntries(env.map(ref => [ref, {
      configured: baseURLEnv.some(name => name === ref), source: 'env', writable: true,
    }])),
  })
  expect(screen.getByText(en.keyFallbackMissing.replace('{hint}', env[0]))).toBeTruthy()
  expect(authHelpText()).toBe(en.keyHelp.replace('{env}', env[0]))
  expect(screen.queryByText(/Env var detected/)).toBeNull()
})

it('keeps a method-specific profile reference usable without displaying its name', () => {
  renderPiAiEditorWithFacts('anthropic', piAiNamespaceWith('anthropic', { apiKeyEnv: 'TEAM_OAUTH_TOKEN' }), {
    nativeAuth: { env: ['ANTHROPIC_API_KEY'], oauth: true },
  })
  expect(screen.getByLabelText<HTMLInputElement>(en.keyInput).placeholder).toBe(en.keyPlaceholder)
  expect(authHelpText()).toBeNull()
  expect(document.body.textContent).not.toMatch(/oauth/i)
})

it('offers a plain key field to a route the adapter reports no authentication or endpoint for', () => {
  renderPiAiEditorWithFacts('zombie', wireNamespaces().find(view => view.ns === 'llm-pi-ai')!)
  expect(screen.getByLabelText<HTMLInputElement>(en.keyInput).placeholder).toBe(en.keyPlaceholder)
  expect(authHelpText()).toBeNull()
  fireEvent.click(screen.getByText(en.customized))
  expect(screen.getByLabelText<HTMLInputElement>(en.baseUrl).placeholder).toBe(en.baseUrlDefault)
})

it('shows endpoint configuration variables without presenting them as credential keys', () => {
  const baseURLEnv = ['AZURE_OPENAI_BASE_URL', 'AZURE_OPENAI_RESOURCE_NAME']
  renderPiAiEditorWithFacts('azure', wireNamespaces().find(view => view.ns === 'llm-pi-ai')!, {
    baseURLEnv, nativeAuth: { env: ['AZURE_OPENAI_API_KEY'], oauth: false },
  })
  expect(authHelpText()).toContain('AZURE_OPENAI_API_KEY')
  expect(authHelpText()).not.toContain('AZURE_OPENAI_BASE_URL')
  fireEvent.click(screen.getByText(en.customized))
  const input = screen.getByLabelText<HTMLInputElement>(en.baseUrl)
  expect(input.placeholder).toBe(en.baseUrlConfigured)
  expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent)
    .toBe(en.baseUrlEnvironment.replace('{env}', baseURLEnv.join(', ')))
})

it.each([true, false, undefined])('shows the confirmed fallback state without assuming a connection works: %s', (configured) => {
  renderPiAiEditorWithFacts('deepseek', wireNamespaces().find(view => view.ns === 'llm-pi-ai')!, {
    nativeAuth: { env: ['DEEPSEEK_API_KEY'], oauth: false },
    ...configured === undefined ? {} : { credentialChecks: { DEEPSEEK_API_KEY: { configured, writable: true } } },
  })
  const input = screen.getByLabelText<HTMLInputElement>(en.keyInput)
  expect(input.placeholder).toBe(en.keyPlaceholderFallback.replace('{hint}', 'DEEPSEEK_API_KEY'))
  const hint = configured === true ? en.keyFallbackDetected.replace('{hint}', 'DEEPSEEK_API_KEY')
    : configured === false ? en.keyFallbackMissing.replace('{hint}', 'DEEPSEEK_API_KEY') : en.keyFallbackUnchecked
  expect(screen.getByText(hint).getAttribute('role')).toBeNull()
  expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe(hint)
  fireEvent.change(input, { target: { value: 'new-key' } })
  expect(screen.queryByText(hint)).toBeNull()
  expect(input.getAttribute('aria-describedby')).toBeNull()
})

it('checks all native fallback names and displays a later configured source', () => {
  renderPiAiEditorWithFacts('anthropic', piAiNamespaceWith('anthropic', {}), {
    nativeAuth: { env: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'], oauth: true },
    credentialChecks: {
      ANTHROPIC_AUTH_TOKEN: { configured: false, writable: true },
      ANTHROPIC_OAUTH_TOKEN: { configured: true, writable: true },
      ANTHROPIC_API_KEY: { configured: true, source: 'env', writable: true },
    },
  })
  expect(screen.getByText(en.keyFallbackDetectedHidden)).toBeTruthy()
  expect(document.body.textContent).not.toMatch(/oauth/i)
})

it('keeps an inherited profile endpoint ahead of dynamic provider configuration', () => {
  const namespace = wireNamespaces().find(view => view.ns === 'llm-pi-ai')!
  renderPiAiEditorWithFacts('azure', { ...namespace, value: { providers: { azure: { baseURL: 'https://team.example/openai/v1' } } } }, {
    baseURLEnv: ['AZURE_OPENAI_BASE_URL'],
  })
  fireEvent.click(screen.getByText(en.customized))
  const input = screen.getByLabelText<HTMLInputElement>(en.baseUrl)
  expect(input.placeholder).toBe('https://team.example/openai/v1')
  expect(input.getAttribute('aria-describedby')).toBeNull()
})

it('renders the localized account row without an edit action', async () => {
  const scripted = scriptedFace({})
  const { controller } = await mountFace(scripted)
  const row = controller.store.getSnapshot().rows[0]!
  await act(async () => { controller.store.update((state) => {
    state.rows = [{ ...row, accountAvailable: true, entry: { ...row.entry, provider: 'deepseek-account' } }]
  }) })
  expect(providerRow(en.deepSeekAccount)).toBeTruthy()
  expect(screen.queryByRole('button', { name: en.edit })).toBeNull()
})

it.each([es, fr, de, ru, pt])('keeps capacity examples in translated validation messages parseable', (dictionary) => {
  for (const [key, examples] of [
    ['modelContextInvalid', ['131072', '256K', '1M']],
    ['modelMaxTokensInvalid', ['8192', '64K', '1M']],
  ] as const) {
    for (const example of examples) {
      const token = dictionary[key].match(new RegExp(`(?<![0-9])${example}(?![0-9A-Za-z])`, 'u'))?.[0]
      expect(token, dictionary[key]).toBe(example)
      expect(parseCapacity(token!)).toBeGreaterThan(0)
    }
  }
})
