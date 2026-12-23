/**
 * Provider detail and Add Provider surfaces for the TUI Settings page.
 *
 * Both panels are thin renderers over `src/adapter/enpoi-providers.ts`, which
 * calls exactly the owner Remotes the Web Models page uses
 * (`settings/*`, `credentials/*`, `llm/*`). No local state is authoritative:
 * every action writes the Host document and re-reads it, so the Web and the
 * TUI show the same provider, key, model-visibility and key-pool state.
 *
 * @module screens/ProviderPanels
 */
import React from 'react'
import { Box, Text, useInput, useTerminalSize } from '../ui.js'
import { Divider } from '../components/design-system/Divider.js'
import { truncateWidth } from '../sessions/format.js'
import {
  addPoolIdentity,
  addProvider,
  addProviderModel,
  addProviderPreset,
  applyDiscoveredModels,
  applyProviderSyncRefresh,
  clearProviderField,
  connectProvider,
  convertProviderToPool,
  effectiveModelHidden,
  effectiveModelHiddenReason,
  knownProviders,
  movePoolIdentity,
  probeProvider,
  probeProviderDraft,
  providerDetection,
  providerPoolSupported,
  readCatalogVisibility,
  readPoolStatus,
  readProviderRows,
  refreshProviderRoute,
  removePoolIdentity,
  removeProvider,
  removeProviderModel,
  resetPoolCooldown,
  setPoolStrategy,
  setProviderCredential,
  setProviderField,
  setProviderModelHidden,
  testPoolIdentity,
  togglePoolIdentity,
  unsetProviderCredential,
  type KnownProvider,
  type ProviderPoolIdentity,
  type ProviderPoolStatus,
  type ProviderRow,
  type CatalogVisibilityDecision,
} from '../adapter/enpoi-providers.js'
import {
  HEAVY_FALLBACK,
  heavyDetection,
  heavyInstall,
  heavyRemove,
  heavyReuse,
  pollHeavyJob,
  readHeavyCatalog,
  readHeavyStatus,
  type HeavyJob,
  type HeavyManifest,
  type HeavyStatus,
} from '../adapter/enpoi-heavy.js'
import { fitKeyHints, KeyHelpOverlay, type KeyHint } from './settingsKeys.js'

interface EditorState {
  readonly title: string
  readonly value: string
  readonly secret?: boolean
  readonly emptyLabel?: string
  readonly selectAll?: boolean
  readonly commit: (value: string) => void
}

interface ChoiceOption {
  readonly label: string
  readonly detail?: string
  readonly value: string
}

interface ChoiceState {
  readonly title: string
  readonly hint?: string
  readonly options: readonly ChoiceOption[]
  readonly onPick: (value: string) => void
}

interface ConfirmState {
  readonly text: string
  readonly action: () => void
}

interface ActionRow {
  readonly id: string
  readonly label: string
  readonly detail?: string
  readonly header?: boolean
  readonly tone?: 'error' | 'warning' | 'success' | 'subtle'
  readonly activate?: () => void
  readonly secondary?: () => void
}

const PROTOCOLS: readonly ChoiceOption[] = [
  { value: 'openai-completions', label: 'OpenAI Chat Completions', detail: 'most gateways' },
  { value: 'openai-responses', label: 'OpenAI Responses', detail: 'responses API' },
  { value: 'anthropic-messages', label: 'Anthropic Messages', detail: 'Claude-compatible' },
  { value: 'google-generative-ai', label: 'Gemini API', detail: 'base URL includes the version' },
]

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseModelIds(text: string): string[] {
  return [...new Set(text.split(/[\n,]/u).map(entry => entry.trim()).filter(entry => entry !== ''))]
}

/** Cooldown timeout as a short label, or undefined when not cooling. */
function cooldownLabel(status: ProviderPoolStatus | undefined, now: number): string | undefined {
  if (status === undefined || status.cooldownUntil <= now) return undefined
  const seconds = Math.ceil((status.cooldownUntil - now) / 1000)
  return seconds >= 60 ? `cooling ${Math.ceil(seconds / 60)}m` : `cooling ${seconds}s`
}

/** Format a route-level quota reset instant as a UTC clock when it parses. */
function planResetLabel(resetTime: string | number | null | undefined): string | undefined {
  if (resetTime === undefined || resetTime === null) return undefined
  const parsed = typeof resetTime === 'number' ? resetTime : Date.parse(resetTime)
  if (!Number.isFinite(parsed)) return String(resetTime)
  return `${new Date(parsed).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

/** One route-level plan usage row when the provider status reports quota without a pool. */
function planUsageRow(status: ProviderPoolStatus | undefined): ActionRow | undefined {
  const quota = status?.quota
  if (quota === undefined) return undefined
  const percent = quota.remainingFraction === undefined || quota.remainingFraction === null
    ? undefined
    : `${Math.round(quota.remainingFraction * 100)}% remaining`
  const reset = planResetLabel(quota.resetTime)
  if (percent === undefined && reset === undefined) return undefined
  return {
    id: 'plan-usage',
    label: 'Plan usage',
    detail: [percent, reset === undefined ? undefined : `resets ${reset}`].filter((part): part is string => part !== undefined).join(' · '),
    tone: 'subtle',
  }
}

/** The Web identity status pill reduced to text and a tone. */
function identityState(identity: ProviderPoolIdentity, status: ProviderPoolStatus | undefined, now: number): { text: string; tone: ActionRow['tone'] } {
  if (identity.enabled === false) return { text: 'off', tone: 'subtle' }
  const cooling = cooldownLabel(status, now)
  if (cooling !== undefined) return { text: cooling, tone: 'warning' }
  if (status?.lastStatus === 401 || status?.lastStatus === 403) return { text: 'auth failed', tone: 'error' }
  if (status?.lastStatus !== undefined && status.lastStatus >= 400) {
    return { text: `error: HTTP ${status.lastStatus}${status.lastError === undefined || status.lastError === '' ? '' : ` ${status.lastError}`}`, tone: 'error' }
  }
  if (status?.lastError !== undefined && status.lastError !== '') return { text: `error: ${status.lastError}`, tone: 'error' }
  const quota = status?.quota?.remainingFraction
  return {
    text: quota === undefined || quota === null ? 'ready' : `ready · ${Math.round(quota * 100)}% quota`,
    tone: 'success',
  }
}

/**
 * One provider's full detail page: connection, credential, endpoint fields,
 * model visibility/discovery and the key pool.
 * @param props - provider id, close and change callbacks.
 * @returns the detail surface.
 */
export function ProviderDetailPanel({ provider, onClose, onChanged }: {
  readonly provider: string
  readonly onClose: () => void
  readonly onChanged: () => void
}): React.ReactNode {
  const { columns, rows: terminalRows } = useTerminalSize()
  const [row, setRow] = React.useState<ProviderRow | undefined>(undefined)
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<{ text: string; tone: 'error' | 'success' | 'warning' } | undefined>(undefined)
  const [index, setIndex] = React.useState(0)
  const [editor, setEditor] = React.useState<EditorState | undefined>(undefined)
  const [choice, setChoice] = React.useState<ChoiceState | undefined>(undefined)
  const [choiceIndex, setChoiceIndex] = React.useState(0)
  const [confirm, setConfirm] = React.useState<ConfirmState | undefined>(undefined)
  const [statuses, setStatuses] = React.useState<readonly ProviderPoolStatus[]>([])
  const [decisions, setDecisions] = React.useState<ReadonlyMap<string, CatalogVisibilityDecision>>(new Map())
  const [manifest, setManifest] = React.useState<HeavyManifest | undefined>(undefined)
  const [heavy, setHeavy] = React.useState<HeavyStatus | undefined>(undefined)
  const [helpOpen, setHelpOpen] = React.useState(false)
  const [job, setJob] = React.useState<HeavyJob | undefined>(undefined)
  const generation = React.useRef(0)
  const pollAbort = React.useRef<AbortController | null>(null)

  const reload = React.useCallback(async (silent = false): Promise<void> => {
    const current = generation.current + 1
    generation.current = current
    if (!silent) setLoading(true)
    try {
      const [rows, visibility, catalog] = await Promise.all([
        readProviderRows(),
        readCatalogVisibility(),
        readHeavyCatalog(),
      ])
      if (generation.current !== current) return
      const next = rows.find(entry => entry.provider === provider)
      setRow(next)
      setDecisions(visibility)
      const heavyManifest = catalog.manifests.find(entry => entry.id === provider)
      setManifest(heavyManifest)
      setHeavy(heavyManifest === undefined ? undefined : await readHeavyStatus(provider))
      if (!silent) setLoading(false)
    } catch (error) {
      if (generation.current !== current) return
      setLoading(false)
      setNotice({ text: errorMessage(error), tone: 'error' })
    }
  }, [provider])

  React.useEffect(() => { void reload() }, [reload])
  React.useEffect(() => () => { pollAbort.current?.abort() }, [])

  const refreshStatus = React.useCallback(async (): Promise<void> => {
    if (row === undefined || !providerPoolSupported(row)) { setStatuses([]); return }
    setStatuses(await readPoolStatus(row))
  }, [row])

  React.useEffect(() => {
    void refreshStatus()
    const timer = setInterval(() => { void refreshStatus() }, 15_000)
    return () => clearInterval(timer)
  }, [refreshStatus])

  const run = React.useCallback((label: string, write: () => Promise<unknown>) => {
    setConfirm(undefined)
    setBusy(true)
    setNotice({ text: `${label}…`, tone: 'warning' })
    void write().then(() => {
      setBusy(false)
      setNotice({ text: `${label}: saved`, tone: 'success' })
      void reload(true)
      onChanged()
    }).catch((error: unknown) => {
      setBusy(false)
      setNotice({ text: `${label}: ${errorMessage(error)}`, tone: 'error' })
    })
  }, [onChanged, reload])

  const ask = React.useCallback((text: string, action: () => void) => setConfirm({ text, action }), [])
  const askText = React.useCallback((title: string, commit: (value: string) => void, options: { secret?: boolean; emptyLabel?: string; selectAll?: boolean; value?: string } = {}) => {
    setEditor({ title, value: options.value ?? '', ...options, commit })
  }, [])

  const beginKey = React.useCallback((target: ProviderRow) => {
    const ref = target.credentialRef ?? `${target.provider.toUpperCase().replace(/[^A-Z0-9]+/gu, '_')}_API_KEY`
    askText(`API key for ${ref}`, (value) => {
      if (value.trim() === '') { setNotice({ text: 'the API key is empty', tone: 'warning' }); return }
      run(`key ${target.provider}`, async () => {
        await setProviderCredential(ref, value.trim())
        if (target.apiKeyEnv !== ref && target.settingsPath.length > 0) await setProviderField(target, 'apiKeyEnv', ref)
      })
    }, { secret: true, emptyLabel: target.credential?.masked === undefined ? 'write-only; paste the key' : `saved ${target.credential.masked} · typing replaces` })
  }, [askText, run])

  const beginAddModel = React.useCallback((target: ProviderRow) => {
    askText(`${target.provider} model id`, (value) => {
      if (value.trim() === '') return
      run(`model ${value.trim()}`, () => addProviderModel(target, value.trim()))
    })
  }, [askText, run])

  const beginDiscover = React.useCallback((target: ProviderRow) => {
    setBusy(true)
    setNotice({ text: `discovering ${target.provider}…`, tone: 'warning' })
    void probeProvider(target).then(result => {
      setBusy(false)
      if (!result.ok) {
        setNotice({ text: `discovery: ${result.message ?? 'refused'} — add model ids by hand`, tone: 'error' })
        beginAddModel(target)
        return
      }
      if (result.models.length === 0) {
        setNotice({ text: 'the endpoint listed no models — add an id by hand', tone: 'warning' })
        beginAddModel(target)
        return
      }
      const newIds = result.models.map(model => model.id).filter(id => !target.modelIds.includes(id))
      setNotice({ text: `discovery: ${result.models.length} models · ${newIds.length} new`, tone: 'success' })
      ask(`Add ${newIds.length} discovered model${newIds.length === 1 ? '' : 's'} to ${target.provider}'s explicit list? Existing tuned rows stay.`, () => {
        run(`discover ${target.provider}`, async () => {
          const added = await applyDiscoveredModels(target, result.models.map(model => model.id))
          setNotice({ text: `discovery: added ${added} model${added === 1 ? '' : 's'}`, tone: 'success' })
        })
      })
    }).catch(error => {
      setBusy(false)
      setNotice({ text: `discovery: ${errorMessage(error)}`, tone: 'error' })
    })
  }, [ask, beginAddModel, run])

  const beginSyncModels = React.useCallback((target: ProviderRow) => {
    setBusy(true)
    setNotice({ text: `provider-sync: refreshing ${target.provider}…`, tone: 'warning' })
    void refreshProviderRoute(target.provider).then(answer => {
      if (!answer.ok) {
        setBusy(false)
        setNotice({ text: `provider-sync: ${answer.message} — falling back to discovery`, tone: 'warning' })
        beginDiscover(target)
        return
      }
      run(`refresh ${target.provider}`, async () => {
        const count = await applyProviderSyncRefresh(target, answer.value)
        setNotice({
          text: `provider-sync: ${count} models · ${answer.value.removed.length} removed${answer.value.degraded ? ' · removals withheld' : ''}`,
          tone: 'success',
        })
      })
    }).catch(error => {
      setBusy(false)
      setNotice({ text: `provider-sync: ${errorMessage(error)}`, tone: 'error' })
    })
  }, [beginDiscover, run])

  const beginHeavyReuse = React.useCallback((target: ProviderRow, heavyManifest: HeavyManifest, baseURL?: string) => {
    const add = (key: string): void => {
      run(`add ${heavyManifest.id}`, async () => {
        const answer = await heavyReuse(heavyManifest.id, key, baseURL)
        if (answer['ok'] !== true) {
          const blocked = answer['blocked'] as { reason?: string } | undefined
          const pending = answer['pendingRestart'] as { ns?: string } | undefined
          throw new Error(blocked?.reason ?? (pending === undefined ? String(answer['message'] ?? 'the Host refused the route') : `${pending.ns ?? 'the route namespace'} is not mounted yet — restart the Host and retry`))
        }
        onChanged()
        onClose()
      })
    }
    if (heavyManifest.auth.keyless === true) { add(''); return }
    askText(`${heavyManifest.label} API key (blank = detected/native)`, (key) => add(key.trim()), {
      secret: true,
      emptyLabel: heavyManifest.auth.apiKeyEnv === undefined ? 'optional' : `stored as ${heavyManifest.auth.apiKeyEnv}`,
    })
  }, [askText, onChanged, onClose, run])

  const beginHeavyInstall = React.useCallback((heavyManifest: HeavyManifest) => {
    const start = (key: string): void => {
      pollAbort.current?.abort()
      const abort = new AbortController()
      pollAbort.current = abort
      setJob(undefined)
      run(`install ${heavyManifest.id}`, async () => {
        const answer = await heavyInstall(heavyManifest.id, key)
        if (answer['ok'] !== true) {
          const blocked = answer['blocked'] as { reason?: string } | undefined
          throw new Error(blocked?.reason ?? 'the Host refused the install')
        }
        const unsupported = answer['unsupported'] as { reason?: string } | undefined
        if (unsupported !== undefined) throw new Error(unsupported.reason ?? 'this platform is unsupported')
        const pending = answer['pendingRestart'] as { ns?: string } | undefined
        if (pending !== undefined) throw new Error(`${pending.ns ?? 'the route namespace'} is not mounted yet — restart the Host and retry`)
        const initial = answer['job'] as HeavyJob | undefined
        if (initial !== undefined) {
          setJob(initial)
          const settled = await pollHeavyJob(heavyManifest.id, snapshot => { setJob(snapshot) }, abort.signal)
          if (settled?.state === 'failed') throw new Error(settled.error ?? `install failed at ${settled.stage}`)
        }
        setJob(undefined)
        onChanged()
        onClose()
      })
    }
    // CLIProxyAPI's installer generates and stores its own key; the Host
    // ignores a client value, so the TUI never asks for one.
    if (heavyManifest.id === 'cliproxyapi') { start(''); return }
    if (heavyManifest.auth.keyless === true) { start(''); return }
    askText(`${heavyManifest.label} API key (blank = installer default)`, (key) => start(key.trim()), {
      secret: true,
      emptyLabel: heavyManifest.auth.apiKeyEnv === undefined ? 'optional' : `stored as ${heavyManifest.auth.apiKeyEnv}`,
    })
  }, [askText, onChanged, onClose, run])

  const beginHeavyDetect = React.useCallback((heavyManifest: HeavyManifest) => {
    setBusy(true)
    setNotice({ text: `detecting ${heavyManifest.id}…`, tone: 'warning' })
    void readHeavyStatus(heavyManifest.id).then(status => {
      setBusy(false)
      setHeavy(status)
      if (status?.detectedEndpoint === undefined) {
        setNotice({ text: `detect: no instance answered${status?.health?.error === undefined ? '' : ` (${status.health.error})`}`, tone: 'warning' })
        return
      }
      ask(`Use the detected ${heavyManifest.label} at ${status.detectedEndpoint}?`, () => beginHeavyReuse(
        row ?? { provider: heavyManifest.id } as ProviderRow,
        heavyManifest,
        heavyManifest.delivery === 'direct' ? undefined : status.detectedEndpoint,
      ))
    }).catch(error => {
      setBusy(false)
      setNotice({ text: `detect: ${errorMessage(error)}`, tone: 'error' })
    })
  }, [ask, beginHeavyReuse, row])

  const beginPoolKey = React.useCallback((target: ProviderRow) => {
    askText('Key label (identity id)', (id) => {
      if (id.trim() === '') return
      askText('Credential reference (blank = derived)', (ref) => {
        askText('API key (write-only)', (value) => {
          if (value.trim() === '') { setNotice({ text: 'the API key is empty', tone: 'warning' }); return }
          run(`pool key ${id.trim()}`, async () => {
            await addPoolIdentity(target, { id: id.trim(), credentialRef: ref.trim() === '' ? undefined : ref.trim(), value: value.trim() })
            setStatuses(await readPoolStatus(target))
          })
        }, { secret: true })
      }, { emptyLabel: `blank = ${target.provider.toUpperCase().replace(/[^A-Z0-9_]/gu, '_')}_KEY_…` })
    })
  }, [askText, run])

  const beginIdentityMenu = React.useCallback((target: ProviderRow, identityId: string) => {
    const pool = target.pool
    if (pool === undefined) return
    const identity = pool.identities.find(entry => entry.id === identityId)
    if (identity === undefined) return
    setChoiceIndex(0)
    setChoice({
      title: `Key ${identity.id} · ${identity.credentialRef}`,
      hint: 'Same operations as the Web Key Pool card.',
      options: [
        { value: 'toggle', label: identity.enabled === false ? 'Enable identity' : 'Disable identity', detail: 'keeps its quota and cooldown state' },
        { value: 'up', label: 'Move up', detail: 'priority order' },
        { value: 'down', label: 'Move down', detail: 'priority order' },
        { value: 'test', label: 'Test key', detail: 'one request through the Host pool' },
        { value: 'reset', label: 'Reset cooldown' },
        { value: 'remove', label: 'Remove identity', detail: 'the stored secret is kept' },
      ],
      onPick: (picked) => {
        setChoice(undefined)
        if (picked === 'remove') {
          ask(`Remove key ${identity.id} from ${target.provider}?`, () => run(`remove key ${identity.id}`, () => removePoolIdentity(target, identity.id)))
          return
        }
        if (picked === 'test') {
          setBusy(true)
          setNotice({ text: `testing ${identity.id}…`, tone: 'warning' })
          void testPoolIdentity(target, identity.id).then(result => {
            setBusy(false)
            setNotice(result.ok
              ? { text: `test ${identity.id}: ok${result.latencyMs === undefined ? '' : ` ${result.latencyMs}ms`}`, tone: 'success' }
              : { text: `test ${identity.id}: ${result.error ?? 'failed'}`, tone: 'error' })
            void refreshStatus()
          }).catch(error => { setBusy(false); setNotice({ text: `test ${identity.id}: ${errorMessage(error)}`, tone: 'error' }) })
          return
        }
        if (picked === 'reset') {
          run(`reset cooldown ${identity.id}`, async () => {
            await resetPoolCooldown(target, identity.id)
            setStatuses(await readPoolStatus(target))
          })
          return
        }
        if (picked === 'toggle') {
          run(`${identity.enabled === false ? 'enable' : 'disable'} ${identity.id}`, () => togglePoolIdentity(target, identity.id))
          return
        }
        run(`move ${identity.id}`, () => movePoolIdentity(target, identity.id, picked === 'up' ? -1 : 1))
      },
    })
  }, [ask, refreshStatus, run])

  const buildRows = (target: ProviderRow): ActionRow[] => {
    const out: ActionRow[] = [{ id: 'provider-header', label: 'Provider', header: true }]
    const detection = providerDetection(target)
    if (!target.settingsPath.length) {
      out.push({ id: 'connect', label: 'Deployment-managed provider', detail: 'whole-section profile · credentials editable below', tone: 'subtle' })
    } else if (target.configured) {
      out.push({
        id: 'disconnect',
        label: 'Disconnect / remove provider',
        detail: target.removable ? 'unsets the user profile and its own stored key' : 'inherited from the composition; no user profile to unset',
        ...(target.removable ? { tone: 'warning' as const } : { tone: 'subtle' as const }),
        ...(target.removable ? { activate: () => ask(`Remove ${target.provider}? Its own stored key is removed; shared keys are kept.`, () => run(`remove ${target.provider}`, async () => { await removeProvider(target); onClose() })) } : {}),
      })
    } else {
      out.push({
        id: 'connect',
        label: 'Connect provider',
        detail: target.keyless ? 'keyless route · activates the catalog profile' : 'asks for an API key',
        activate: () => {
          if (target.keyless) {
            run(`connect ${target.provider}`, () => connectProvider(target))
            return
          }
          askText(`${target.provider} API key`, (value) => {
            if (value.trim() === '') { setNotice({ text: 'the API key is empty', tone: 'warning' }); return }
            run(`connect ${target.provider}`, () => connectProvider(target, value.trim()))
          }, { secret: true, emptyLabel: 'write-only; paste the key' })
        },
      })
    }
    out.push({
      id: 'key',
      label: target.keyless ? 'API key (optional BYOK)' : 'API key',
      detail: `${target.credentialRef ?? 'provider-native auth'} · ${detection.text}`,
      tone: detection.tone,
      ...(target.credentialRef === undefined && !target.keyless
        ? {}
        : { activate: () => beginKey(target) }),
    })
    if (target.credential?.configured === true && target.credentialRef !== undefined) {
      out.push({
        id: 'key-remove',
        label: 'Remove stored API key',
        detail: `stages removal of ${target.credentialRef}; environment fallback applies after`,
        tone: 'warning',
        activate: () => ask(`Remove the stored credential ${target.credentialRef}? ${target.checkRefs?.some(check => check.info.configured) === true ? 'An environment key will be used.' : 'The provider has no authentication afterwards.'}`, () => run(`unset ${target.credentialRef}`, () => unsetProviderCredential(target.credentialRef!))),
      })
    }
    if (target.checkRefs !== undefined && target.checkRefs.length > 0) {
      out.push({
        id: 'env',
        label: 'Environment detection',
        detail: target.checkRefs.map(check => `${check.ref} ${check.info.configured ? 'detected' : 'missing'}`).join(' · '),
        tone: target.checkRefs.some(check => check.info.configured) ? 'success' : 'warning',
      })
    }
    if (manifest !== undefined) {
      const state = heavyDetection(heavy, manifest)
      out.push({ id: 'heavy-header', label: 'Self-hosted / heavy provider', header: true })
      out.push({
        id: 'heavy-status',
        label: 'Detection status',
        detail: `${state.text}${job === undefined ? '' : ` · ${job.kind} ${job.state} ${job.pct}%`}`,
        tone: state.tone,
        activate: () => beginHeavyDetect(manifest),
      })
      out.push({
        id: 'heavy-reuse',
        label: manifest.reuse.label ?? (manifest.delivery === 'direct' ? 'Use the vendor endpoint' : 'Use a detected instance'),
        detail: `${manifest.reuse.baseURL}${manifest.delivery === 'direct' ? ' · direct vendor route' : ' · zero install'}`,
        tone: 'success',
        activate: () => beginHeavyReuse(target, manifest),
      })
      out.push({
        id: 'heavy-install',
        label: 'Install locally',
        detail: manifest.unsupported === undefined ? 'runs the Host install job · polled' : `unsupported: ${manifest.unsupported.reason ?? 'this platform'}`,
        tone: manifest.unsupported === undefined ? 'success' : 'warning',
        ...(manifest.unsupported === undefined ? { activate: () => beginHeavyInstall(manifest) } : {}),
      })
      if (heavy?.installedByHarness === true || heavy?.mode === 'local') {
        out.push({
          id: 'heavy-uninstall',
          label: 'Remove local install',
          detail: 'stops the service and removes the harness-owned files',
          tone: 'warning',
          activate: () => ask(`Remove ${manifest.label}'s local install? The route, its stored key and the owned files are removed.`, () => run(`uninstall ${manifest.id}`, async () => {
            const answer = await heavyRemove(manifest.id, true)
            if (answer['ok'] !== true) {
              const summary = answer['summary'] as { errors?: string[]; teardown?: { failedStep?: string } } | undefined
              throw new Error([...(summary?.errors ?? []), summary?.teardown?.failedStep ?? ''].filter(Boolean).join('; ') || 'the Host refused the removal')
            }
            onChanged()
            onClose()
          })),
        })
      }
    }
    if (target.settingsPath.length > 0) {
      out.push(
        { id: 'name', label: 'Display name', detail: target.displayName ?? '(provider id)', activate: () => askText(`${target.provider} display name`, (value) => run(`name ${target.provider}`, () => value.trim() === '' ? clearProviderField(target, 'displayName') : setProviderField(target, 'displayName', value.trim())), { value: target.displayName ?? '', selectAll: true, emptyLabel: 'blank = provider id' }) },
        { id: 'baseurl', label: 'Base URL', detail: target.baseURL ?? '(adapter default)', activate: () => askText(`${target.provider} base URL`, (value) => run(`base URL ${target.provider}`, () => value.trim() === '' ? clearProviderField(target, 'baseURL') : setProviderField(target, 'baseURL', value.trim())), { emptyLabel: 'blank restores the adapter default' }) },
        { id: 'protocol', label: 'API protocol', detail: target.api ?? '(adapter default)', activate: () => { setChoiceIndex(Math.max(0, PROTOCOLS.findIndex(option => option.value === target.api))); setChoice({ title: `${target.provider} wire protocol`, hint: 'Same protocol presets as the Web custom-provider card.', options: PROTOCOLS, onPick: (value) => { setChoice(undefined); run(`protocol ${target.provider}`, () => setProviderField(target, 'api', value)) } }) } },
      )
    }
    const planUsage = planUsageRow(statuses.find(candidate => candidate.id === target.provider))
    if (planUsage !== undefined) out.push(planUsage)
    out.push(
      { id: 'test', label: 'Test connection', detail: 'llm/discoverModels · no secret stored', activate: () => beginDiscover(target) },
      { id: 'discover', label: 'Discover / refresh models', detail: 'provider-sync re-lists and persists the canonical membership', activate: () => beginSyncModels(target) },
    )
    const hiddenCount = target.modelIds.filter(model => effectiveModelHidden(target, model, decisions)).length
    const pinnedShown = target.shownModels.length
    out.push({
      id: 'models-header',
      label: `Models · ${target.modelIds.length === 0 ? 'whole catalog' : `${target.modelIds.length} explicit`} · ${hiddenCount} hidden${pinnedShown === 0 ? '' : ` · ${pinnedShown} pinned shown`}`,
      header: true,
    })
    if (target.modelIds.length === 0) {
      out.push({ id: 'models-none', label: 'Serving the whole installed catalog', detail: 'adding a model writes an explicit list', tone: 'subtle' })
    }
    for (const model of target.modelIds) {
      const hidden = effectiveModelHidden(target, model, decisions)
      const reason = effectiveModelHiddenReason(target, model, decisions)
      out.push({
        id: `model:${model}`,
        label: model,
        detail: hidden
          ? `hidden in pickers${reason === undefined ? ' · manual pin' : ` · ${reason}`}`
          : 'visible in pickers',
        tone: hidden ? 'subtle' : undefined,
        activate: () => run(`${hidden ? 'show' : 'hide'} ${model}`, () => setProviderModelHidden(target.provider, model, !hidden)),
        secondary: () => ask(`Remove ${model} from ${target.provider}'s explicit list?`, () => run(`remove model ${model}`, () => removeProviderModel(target, model))),
      })
    }
    out.push({ id: 'add-model', label: 'Add model id', detail: 'writes an explicit list entry', activate: () => beginAddModel(target) })
    if (providerPoolSupported(target)) {
      const pool = target.pool
      out.push({ id: 'pool-header', label: `Key pool · ${pool?.identities.length ?? 0} keys`, header: true })
      out.push(pool === undefined
        ? {
          id: 'pool-strategy',
          label: target.apiKeyEnv === undefined ? 'Strategy' : 'Create key pool from saved key',
          detail: target.apiKeyEnv === undefined ? 'no pool yet · adding a key creates one' : `uses ${target.apiKeyEnv} as the primary identity`,
          ...(target.apiKeyEnv === undefined ? { tone: 'subtle' as const } : { activate: () => run(`create pool ${target.provider}`, () => convertProviderToPool(target)) }),
        }
        : {
          id: 'pool-strategy',
          label: 'Strategy',
          detail: `${pool.strategy ?? 'priority-sticky'} · ${pool.strategy === 'balanced' ? 'round-robin' : 'highest priority serves'}`,
          activate: () => run(`strategy ${target.provider}`, () => setPoolStrategy(target, pool.strategy === 'balanced' ? 'priority-sticky' : 'balanced')),
        })
      const now = Date.now()
      for (const identity of pool?.identities ?? []) {
        const status = statuses.find(candidate => candidate.id === identity.id)
        const state = identityState(identity, status, now)
        out.push({
          id: `pool:${identity.id}`,
          label: `#${identity.priority ?? '—'} ${identity.id}`,
          detail: `${identity.credentialRef} · ${state.text}`,
          tone: state.tone,
          activate: () => beginIdentityMenu(target, identity.id),
        })
      }
      out.push({ id: 'add-pool-key', label: 'Add pool key', detail: 'label, reference and write-only secret', activate: () => beginPoolKey(target) })
    }
    return out
  }

  const pageRows = row === undefined ? [] : buildRows(row)
  const selectable = pageRows.filter(entry => entry.header !== true)
  const clamped = Math.min(index, Math.max(0, selectable.length - 1))
  const selected = selectable[clamped]

  useInput((input, key) => {
    if (helpOpen) {
      if (key.escape || input === '?') setHelpOpen(false)
      return
    }
    if (confirm !== undefined) {
      if (key.return || input === 'y') { const action = confirm.action; setConfirm(undefined); action() }
      else if (key.escape || input === 'n' || input === 'q') setConfirm(undefined)
      return
    }
    if (choice !== undefined) {
      if (key.escape) { setChoice(undefined); return }
      if (key.upArrow) { setChoiceIndex(value => Math.max(0, value - 1)); return }
      if (key.downArrow) { setChoiceIndex(value => Math.min(Math.max(0, choice.options.length - 1), value + 1)); return }
      if (key.return) {
        const option = choice.options[choiceIndex]
        setChoice(undefined)
        if (option !== undefined) choice.onPick(option.value)
      }
      return
    }
    if (editor !== undefined) {
      if (key.return) { const value = editor.value; setEditor(undefined); editor.commit(value) }
      else if (key.escape) setEditor(undefined)
      else if (key.backspace || key.delete) setEditor(state => state === undefined ? undefined : { ...state, value: state.selectAll === true ? '' : state.value.slice(0, -1), selectAll: false })
      else if (!key.ctrl && !key.meta && input !== '') {
        const typed = input.replace(/\p{Cc}/gu, '')
        if (typed !== '') setEditor(state => state === undefined ? undefined : { ...state, value: state.selectAll === true ? typed : state.value + typed, selectAll: false })
      }
      return
    }
    if (input === '?') { setHelpOpen(true); return }
    if (key.escape) { onClose(); return }
    if (key.upArrow) { setIndex(Math.max(0, clamped - 1)); return }
    if (key.downArrow) { setIndex(Math.min(Math.max(0, selectable.length - 1), clamped + 1)); return }
    if (key.return || input === ' ') { selected?.activate?.(); return }
    if (key.ctrl || key.meta) return
    if (input === 'x') { selected?.secondary?.(); return }
    if (input === 'r') { void reload(); void refreshStatus(); return }
  })

  const detailHints: readonly KeyHint[] = [
    { keys: '↑/↓', label: 'move' },
    { keys: 'Enter', label: 'act' },
    { keys: 'x', label: 'remove model' },
    { keys: 'r', label: 'reload' },
    { keys: '?', label: 'keys' },
    { keys: 'Esc', label: 'back' },
  ]

  const body = (): React.ReactNode => {
    if (helpOpen) return <KeyHelpOverlay title={`${provider} provider`} page="provider detail" hints={detailHints} />
    if (loading && row === undefined) return <Text dimColor>Loading provider…</Text>
    if (row === undefined) return <Text color="error">{`${provider} is no longer listed by this Host`}</Text>
    if (choice !== undefined) {
      const maxRows = Math.max(3, terminalRows - 8)
      return (
        <Box flexDirection="column">
          <Text color="suggestion" bold>{choice.title}</Text>
          {choice.hint === undefined ? null : <Text dimColor>{choice.hint}</Text>}
          {choice.options.map((option, at) => (
            <Box key={option.value} height={1} flexShrink={0} overflow="hidden">
              <Text color={at === choiceIndex ? 'suggestion' : undefined} bold={at === choiceIndex}>
                {at === choiceIndex ? '❯ ' : '  '}{truncateWidth(`${option.label}${option.detail === undefined ? '' : ` — ${option.detail}`}`, Math.max(1, columns - 2))}
              </Text>
            </Box>
          ))}
          {choice.options.length > maxRows ? <Text dimColor>↑/↓ · Enter · Esc</Text> : null}
        </Box>
      )
    }
    if (pageRows.length === 0) return <Text dimColor>Nothing to configure.</Text>
    const maxRows = Math.max(3, terminalRows - 8)
    const first = Math.max(0, Math.min(clamped - Math.floor(maxRows / 2), pageRows.length - maxRows))
    return (
      <Box flexDirection="column">
        <Text bold>{`${row.icon} ${row.name}`}<Text dimColor>{`  ${row.provider}${row.active ? ' · active' : ''}`}</Text></Text>
        <Text dimColor>{truncateWidth(row.description, Math.max(1, columns - 1))}</Text>
        {pageRows.slice(first, first + maxRows).map(entry => (
          <Box key={entry.id} height={1} flexShrink={0} overflow="hidden">
            <Text color={entry.header === true ? 'subtle' : entry.id === selected?.id ? 'suggestion' : entry.tone} bold={entry.header === true || entry.id === selected?.id}>
              {entry.header === true ? '  ' : entry.id === selected?.id ? '❯ ' : '  '}
              {truncateWidth(`${entry.label}${entry.detail === undefined || entry.detail === '' ? '' : ` — ${entry.detail}`}`, Math.max(1, columns - 2))}
            </Text>
          </Box>
        ))}
      </Box>
    )
  }

  const help = confirm !== undefined
    ? 'Enter/y confirm · Esc/n cancel'
    : choice !== undefined
      ? '↑/↓ choose · Enter select · Esc cancel'
      : editor !== undefined
        ? `Type ${editor.secret === true ? 'secret (masked)' : editor.title} · Enter save${editor.emptyLabel === undefined ? '' : ` · ${editor.emptyLabel}`} · Esc cancel`
        : fitKeyHints(detailHints, columns)

  return (
    <Box flexDirection="column" width={columns} height={terminalRows}>
      <Box height={1}>
        <Text bold>Host settings</Text>
        <Text dimColor>{` › providers › ${provider}`}</Text>
        <Box flexGrow={1} />
        {busy && <Text color="warning">saving </Text>}
      </Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden">{body()}</Box>
      <Box height={1} flexShrink={0}>
        {confirm !== undefined
          ? <Text color="warning">{`Confirm: ${confirm.text}`}</Text>
          : editor !== undefined
            ? <Text color="suggestion">{`${editor.title}: `}{editor.secret === true ? '•'.repeat(Math.min(editor.value.length, 32)) : editor.value}█</Text>
            : <Text color={notice?.tone === 'error' ? 'error' : notice?.tone === 'success' ? 'success' : 'warning'}>{notice === undefined ? ' ' : notice.text}</Text>}
      </Box>
      <Divider bleed />
      <Box height={1}><Text dimColor italic>{truncateWidth(help, Math.max(1, columns - 1))}</Text></Box>
    </Box>
  )
}

/**
 * One Add Provider row: the name, plus a status only when it says something
 * the reader can act on. Everything technical is in the selected row's footer.
 */
function addRowText(item: KnownProvider): string {
  if (item.configured) return `${item.name} · configured`
  return item.detectionTone === 'success' ? `${item.name} · ${item.detection}` : item.name
}

interface AddForm {
  id: string
  name: string
  baseURL: string
  api: string
  key: string
  modelIds: readonly string[]
  preset?: KnownProvider
}

/**
 * The Add Provider dialog: a searchable list of the Web catalog plus the
 * Custom form, with the same detection status the Web card shows.
 * @param props - live provider rows, close and created callbacks.
 * @returns the dialog surface.
 */
export function ProviderAddDialog({ rows, onClose, onCreated, onOpen, unavailable }: {
  readonly rows: readonly ProviderRow[]
  readonly onClose: () => void
  readonly onCreated: () => void
  /** Open the detail page of an already configured provider. */
  readonly onOpen?: (provider: string) => void
  /** Directory read failure text; the catalog is known but live routes are not. */
  readonly unavailable?: string
}): React.ReactNode {
  const { columns, rows: terminalRows } = useTerminalSize()
  const [query, setQuery] = React.useState('')
  const [index, setIndex] = React.useState(0)
  const [form, setForm] = React.useState<AddForm | undefined>(undefined)
  const [editor, setEditor] = React.useState<EditorState | undefined>(undefined)
  const [choice, setChoice] = React.useState<ChoiceState | undefined>(undefined)
  const [choiceIndex, setChoiceIndex] = React.useState(0)
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<string | undefined>(undefined)
  const [helpOpen, setHelpOpen] = React.useState(false)
  const [heavyCatalog, setHeavyCatalog] = React.useState<{ manifests: readonly HeavyManifest[]; source: 'host' | 'fallback' }>({ manifests: HEAVY_FALLBACK, source: 'fallback' })
  const [heavyStatuses, setHeavyStatuses] = React.useState<ReadonlyMap<string, HeavyStatus>>(new Map())
  const [job, setJob] = React.useState<HeavyJob | undefined>(undefined)
  const pollAbort = React.useRef<AbortController | null>(null)

  React.useEffect(() => {
    let alive = true
    void readHeavyCatalog().then(async catalog => {
      if (!alive) return
      setHeavyCatalog({ manifests: catalog.manifests, source: catalog.source })
      const entries = await Promise.all(catalog.manifests.map(async manifest => {
        const status = await readHeavyStatus(manifest.id)
        return status === undefined ? undefined : [manifest.id, status] as const
      }))
      if (!alive) return
      setHeavyStatuses(new Map(entries.filter((entry): entry is readonly [string, HeavyStatus] => entry !== undefined)))
    }).catch(() => {})
    return () => {
      alive = false
      pollAbort.current?.abort()
    }
  }, [])

  const known = knownProviders(rows, query, heavyCatalog.manifests, heavyStatuses)
  const knownTotal = React.useMemo(
    () => knownProviders(rows, '', heavyCatalog.manifests, heavyStatuses).length,
    [rows, heavyCatalog, heavyStatuses],
  )
  const customItem: KnownProvider = {
    id: 'custom',
    name: 'Custom (OpenAI/Anthropic-compatible)',
    icon: '＋',
    description: 'relay, company gateway or self-hosted server not in the catalog',
    configured: false,
    detection: 'provider id, base URL, protocol and model required',
    detectionTone: 'subtle',
  }

  // Web grouping: Popular, All providers (mainstream), Self-hosted / heavy.
  // Search flattens every group, exactly as the Web modal does.
  const grouped = React.useMemo(() => {
    if (query.trim() !== '') return known.map(item => ({ kind: 'item' as const, item }))
    const mainstream = known.filter(item => item.heavy === undefined && item.id !== 'custom')
    const popular = mainstream.filter(item => item.preset?.popular !== undefined)
      .toSorted((left, right) => (left.preset?.popular ?? 0) - (right.preset?.popular ?? 0))
    const rest = mainstream.filter(item => item.preset?.popular === undefined)
    const heavy = known.filter(item => item.heavy !== undefined)
    return [
      { kind: 'item' as const, item: customItem },
      ...popular.length === 0 ? [] : [{ kind: 'header' as const, key: 'popular', label: 'Popular' }, ...popular.map(item => ({ kind: 'item' as const, item }))],
      { kind: 'header' as const, key: 'all', label: 'All providers' },
      ...rest.map(item => ({ kind: 'item' as const, item })),
      { kind: 'header' as const, key: 'heavy', label: `Self-hosted / heavy (${heavy.length})` },
      ...heavy.map(item => ({ kind: 'item' as const, item })),
    ]
  }, [customItem, known, query])
  // Navigation skips headers; the selected index addresses this list.
  const items = React.useMemo(() => grouped.flatMap(row => row.kind === 'item' ? [row.item] : []), [grouped])
  const clamped = Math.min(index, Math.max(0, items.length - 1))
  const selected = items[clamped]

  const beginText = React.useCallback((title: string, commit: (value: string) => void, options: { secret?: boolean; emptyLabel?: string; value?: string; selectAll?: boolean } = {}) => {
    setEditor({ title, value: options.value ?? '', ...options, commit })
  }, [])

  const save = React.useCallback((draft: AddForm) => {
    if (draft.modelIds.length === 0) { setNotice('at least one model id is required'); return }
    const presetId = draft.preset?.preset?.id
    if (rows.some(entry => entry.provider === draft.id && entry.configured) || (presetId !== draft.id && rows.some(entry => entry.provider === draft.id))) {
      setNotice(`${draft.id} already exists on this Host — open it from the provider list or choose another id`)
      return
    }
    setBusy(true)
    setNotice(`creating ${draft.id}…`)
    const write = draft.preset?.preset === undefined
      ? addProvider({ id: draft.id, displayName: draft.name, baseURL: draft.baseURL, api: draft.api, models: draft.modelIds, ...(draft.key === '' ? {} : { apiKey: draft.key }) })
      : addProviderPreset(draft.preset.preset, { displayName: draft.name, baseURL: draft.baseURL, api: draft.api, models: draft.modelIds, ...(draft.key === '' ? {} : { apiKey: draft.key }) })
    void write.then(() => {
      setBusy(false)
      onCreated()
    }).catch(error => {
      setBusy(false)
      setNotice(errorMessage(error))
    })
  }, [onCreated, rows])

  const askModels = React.useCallback((draft: AddForm) => {
    setBusy(true)
    setNotice('discovering models…')
    void probeProviderDraft({ provider: draft.id, baseURL: draft.baseURL, api: draft.api, ...(draft.preset?.preset?.includeModels === undefined ? {} : { includeModels: draft.preset.preset.includeModels }), ...(draft.key === '' ? {} : { apiKey: draft.key }) }).then(result => {
      setBusy(false)
      if (!result.ok || result.models.length === 0) {
        setNotice(result.ok ? 'the endpoint listed no models — enter ids by hand' : `discovery: ${result.message ?? 'refused'} — enter ids by hand`)
        beginText('Model ids (comma separated)', (value) => save({ ...draft, modelIds: parseModelIds(value) }))
        return
      }
      setChoiceIndex(0)
      setChoice({
        title: `${result.models.length} models advertised by ${draft.baseURL}`,
        hint: 'Use all, or enter the exact ids by hand.',
        options: [
          { value: '\u0000all', label: `Use all ${result.models.length} discovered models` },
          { value: '\u0000manual', label: 'Enter model ids manually' },
        ],
        onPick: (picked) => {
          setChoice(undefined)
          if (picked === '\u0000all') save({ ...draft, modelIds: result.models.map(model => model.id) })
          else beginText('Model ids (comma separated)', (value) => save({ ...draft, modelIds: parseModelIds(value) }), { emptyLabel: 'the endpoint did not list a usable model' })
        },
      })
    }).catch(error => { setBusy(false); setNotice(errorMessage(error)) })
  }, [beginText, save])

  const runHeavy = React.useCallback((label: string, work: () => Promise<void>) => {
    setBusy(true)
    setNotice(`${label}…`)
    void work().then(() => {
      setBusy(false)
      setJob(undefined)
      onCreated()
    }).catch(error => {
      setBusy(false)
      setNotice(`${label}: ${errorMessage(error)}`)
    })
  }, [onCreated])

  const beginHeavy = React.useCallback((item: KnownProvider, manifest: HeavyManifest) => {
    const reuseKey = (baseURL?: string): void => {
      const add = (key: string): void => runHeavy(`add ${manifest.label}`, async () => {
        const answer = await heavyReuse(manifest.id, key, baseURL)
        if (answer['ok'] !== true) {
          const blocked = answer['blocked'] as { reason?: string } | undefined
          const pending = answer['pendingRestart'] as { ns?: string } | undefined
          throw new Error(blocked?.reason ?? (pending === undefined ? 'the Host refused the route' : `${pending.ns ?? 'the route namespace'} is not mounted yet — restart the Host and retry`))
        }
      })
      if (manifest.auth.keyless === true) { add(''); return }
      beginText(`${manifest.label} API key (blank = detected/native)`, (key) => add(key.trim()), {
        secret: true,
        emptyLabel: manifest.auth.apiKeyEnv === undefined ? 'optional' : `stored as ${manifest.auth.apiKeyEnv}`,
      })
    }
    const install = (): void => {
      const start = (key: string): void => {
        pollAbort.current?.abort()
        const abort = new AbortController()
        pollAbort.current = abort
        runHeavy(`install ${manifest.label}`, async () => {
          const answer = await heavyInstall(manifest.id, key)
          if (answer['ok'] !== true) {
            const blocked = answer['blocked'] as { reason?: string } | undefined
            throw new Error(blocked?.reason ?? 'the Host refused the install')
          }
          const pending = answer['pendingRestart'] as { ns?: string } | undefined
          if (pending !== undefined) throw new Error(`${pending.ns ?? 'the route namespace'} is not mounted yet — restart the Host and retry`)
          const initial = answer['job'] as HeavyJob | undefined
          if (initial !== undefined) {
            setJob(initial)
            const settled = await pollHeavyJob(manifest.id, snapshot => { setJob(snapshot) }, abort.signal)
            if (settled?.state === 'failed') throw new Error(settled.error ?? `install failed at ${settled.stage}`)
          }
          setJob(undefined)
        })
      }
      if (manifest.id === 'cliproxyapi' || manifest.auth.keyless === true) { start(''); return }
      beginText(`${manifest.label} API key (blank = installer default)`, (key) => start(key.trim()), {
        secret: true,
        emptyLabel: manifest.auth.apiKeyEnv === undefined ? 'optional' : `stored as ${manifest.auth.apiKeyEnv}`,
      })
    }
    const custom = (): void => beginText(`${manifest.label} instance URL`, (value) => {
      if (!/^https?:\/\//u.test(value.trim())) { setNotice('the instance URL must start with http:// or https://'); return }
      reuseKey(value.trim())
    }, { emptyLabel: manifest.reuse.baseURL })
    const options: ChoiceOption[] = [
      {
        value: 'reuse',
        label: manifest.reuse.label ?? (manifest.delivery === 'direct' ? 'Use the vendor endpoint' : 'Use a detected instance'),
        detail: manifest.reuse.baseURL,
      },
      ...manifest.unsupported === undefined
        ? [{ value: 'install', label: 'Install locally', detail: 'runs the Host install job and polls it' }]
        : [],
      ...manifest.delivery === 'direct'
        ? []
        : [{ value: 'custom', label: 'Use a custom instance URL', detail: 'an existing service elsewhere on this device' }],
    ]
    setChoiceIndex(0)
    setChoice({
      title: `Add ${manifest.label}`,
      hint: `${manifest.summary}${heavyCatalog.source === 'fallback' ? ' · Host heavy API unavailable; rows are the shipped manifest' : ''}`,
      options,
      onPick: (picked) => {
        setChoice(undefined)
        if (picked === 'reuse') reuseKey()
        else if (picked === 'install') install()
        else custom()
      },
    })
  }, [beginText, heavyCatalog.source, runHeavy])

  const choose = React.useCallback((item: KnownProvider) => {
    if (item.heavy !== undefined) {
      if (item.configured && item.row !== undefined && onOpen !== undefined) { onOpen(item.row.provider); return }
      beginHeavy(item, item.heavy)
      return
    }
    if (item.configured && item.row !== undefined && onOpen !== undefined) { onOpen(item.row.provider); return }
    const preset = item.preset
    const draft: AddForm = {
      id: item.id === 'custom' ? '' : item.id,
      name: item.id === 'custom' ? '' : item.name,
      baseURL: preset?.baseURL ?? item.row?.baseURL ?? '',
      api: preset?.protocol ?? item.row?.api ?? 'openai-completions',
      key: '',
      modelIds: [],
      ...(preset === undefined ? {} : { preset: item }),
    }
    if (item.id === 'custom') {
      beginText('Provider id', (id) => {
        const next = id.trim()
        if (!/^[a-z0-9][a-z0-9._-]*$/u.test(next)) { setNotice('provider id must be a lowercase route id (letters, digits, . _ -)'); return }
        beginText('Display name (blank = provider id)', (name) => {
          beginText('Base URL', (baseURL) => {
            if (!/^https?:\/\//u.test(baseURL.trim())) { setNotice('base URL must start with http:// or https://'); return }
            const afterProtocol: AddForm = { ...draft, id: next, name: name.trim(), baseURL: baseURL.trim() }
            setChoiceIndex(0)
            setChoice({
              title: 'Wire protocol',
              hint: 'Same protocol presets as the Web custom-provider card.',
              options: PROTOCOLS,
              onPick: (api) => {
                setChoice(undefined)
                beginText('API key (blank = no stored key)', (key) => askModels({ ...afterProtocol, api, key: key.trim() }), { secret: true })
              },
            })
          }, { emptyLabel: 'https://gateway.example/v1' })
        }, { emptyLabel: 'blank = provider id' })
      }, { emptyLabel: 'lowercase route id, e.g. acme-gateway' })
      return
    }
    beginText(`${item.name} API key (blank = use env/native auth)`, (key) => askModels({ ...draft, key: key.trim() }), { secret: true, emptyLabel: item.detection })
  }, [askModels, beginHeavy, beginText, onOpen])

  useInput((input, key) => {
    if (helpOpen) {
      if (key.escape || input === '?') setHelpOpen(false)
      return
    }
    if (choice !== undefined) {
      if (key.escape) { setChoice(undefined); return }
      if (key.upArrow) { setChoiceIndex(value => Math.max(0, value - 1)); return }
      if (key.downArrow) { setChoiceIndex(value => Math.min(Math.max(0, choice.options.length - 1), value + 1)); return }
      if (key.return) { const option = choice.options[choiceIndex]; setChoice(undefined); if (option !== undefined) choice.onPick(option.value) }
      return
    }
    if (editor !== undefined) {
      if (key.return) { const value = editor.value; setEditor(undefined); editor.commit(value) }
      else if (key.escape) setEditor(undefined)
      else if (key.backspace || key.delete) setEditor(state => state === undefined ? undefined : { ...state, value: state.selectAll === true ? '' : state.value.slice(0, -1), selectAll: false })
      else if (!key.ctrl && !key.meta && input !== '') {
        const typed = input.replace(/\p{Cc}/gu, '')
        if (typed !== '') setEditor(state => state === undefined ? undefined : { ...state, value: state.selectAll === true ? typed : state.value + typed, selectAll: false })
      }
      return
    }
    if (input === '?') { setHelpOpen(true); return }
    if (key.escape) { if (query !== '') setQuery(''); else onClose(); return }
    if (key.upArrow) { setIndex(Math.max(0, clamped - 1)); return }
    if (key.downArrow) { setIndex(Math.min(Math.max(0, items.length - 1), clamped + 1)); return }
    if (key.return) { if (selected !== undefined) choose(selected); return }
    if (key.backspace || key.delete) { setQuery(value => value.slice(0, -1)); setIndex(0); return }
    if (!key.ctrl && !key.meta && input !== '') {
      const typed = input.replace(/\p{Cc}/gu, '')
      if (typed !== '') { setQuery(value => value + typed); setIndex(0) }
    }
  })

  const addHints: readonly KeyHint[] = [
    { keys: '↑/↓', label: 'move' },
    { keys: 'Enter', label: 'add / open' },
    { keys: 'type', label: 'search' },
    { keys: '?', label: 'keys' },
    { keys: 'Esc', label: 'clear / close' },
  ]

  const maxRows = Math.max(3, terminalRows - 8)
  const selectedRow = grouped.findIndex(row => row.kind === 'item' && row.item === selected)
  const first = Math.max(0, Math.min(selectedRow - Math.floor(maxRows / 2), Math.max(0, grouped.length - maxRows)))

  return (
    <Box flexDirection="column" width={columns} height={terminalRows}>
      <Box height={1}><Text bold>Add model provider</Text><Text dimColor>{`  ${knownTotal} known · ${rows.filter(entry => entry.configured).length} configured${query === '' ? '' : ` · ${known.length} match`}`}</Text></Box>
      {unavailable === undefined ? null : <Text color="error">{`provider directory unavailable from this Host: ${unavailable}`}</Text>}
      <Box height={1} flexShrink={0} overflow="hidden"><Text color="suggestion">{`Search: ${query === '' ? 'type a provider, env variable or endpoint' : query}█`}</Text></Box>
      {busy ? <Text color="warning">{job === undefined ? (notice ?? 'working…') : `${notice ?? 'installing…'} · ${job.stage} ${job.pct}%`}</Text> : notice === undefined ? null : <Text color="warning">{notice}</Text>}
      <Box flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden">
        {helpOpen
          ? <KeyHelpOverlay title="Add provider" page={heavyCatalog.source === 'fallback' ? 'heavy table: shipped fallback' : 'heavy table: Host manifests'} hints={addHints} />
          : grouped.slice(first, first + maxRows).map((row, offset) => row.kind === 'header'
            ? (
              <Box key={`header:${row.key}`} height={1} flexShrink={0} overflow="hidden">
                <Text bold color="subtle">{truncateWidth(row.label, Math.max(1, columns - 2))}</Text>
              </Box>
            )
            : (
              <Box key={`${row.item.id}:${first + offset}`} height={1} flexShrink={0} overflow="hidden">
                <Text color={row.item === selected ? 'suggestion' : row.item.detectionTone} bold={row.item === selected}>
                  {row.item === selected ? '❯ ' : '  '}{row.item.icon} {truncateWidth(addRowText(row.item), Math.max(1, columns - 6))}
                </Text>
              </Box>
            ))}
      </Box>
      {choice !== undefined
        ? (
          <Box flexDirection="column" height={Math.min(choice.options.length + 2, 8)} flexShrink={0}>
            <Text color="suggestion" bold>{choice.title}</Text>
            {choice.hint === undefined ? null : <Text dimColor>{choice.hint}</Text>}
            {choice.options.map((option, at) => (
              <Text key={option.value} color={at === choiceIndex ? 'suggestion' : undefined} bold={at === choiceIndex}>{at === choiceIndex ? '❯ ' : '  '}{option.label}</Text>
            ))}
          </Box>
        )
        : null}
      <Box height={1} flexShrink={0}>
        {editor === undefined
          ? <Text dimColor>{fitKeyHints(addHints, columns)}</Text>
          : <Text color="suggestion">{`${editor.title}: `}{editor.secret === true ? '•'.repeat(Math.min(editor.value.length, 32)) : editor.value}█</Text>}
      </Box>
      <Divider bleed />
      <Box height={1}><Text dimColor italic>{truncateWidth(editor === undefined ? (selected === undefined ? 'No provider matches this search.' : `${selected.detection} · ${selected.description}`) : `Enter save${editor.emptyLabel === undefined ? '' : ` · ${editor.emptyLabel}`} · Esc cancel`, Math.max(1, columns - 1))}</Text></Box>
    </Box>
  )
}
