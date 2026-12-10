/* oxlint-disable typescript/no-unnecessary-condition, typescript/no-confusing-void-expression, typescript/no-unsafe-assignment, @stylistic/indent, typescript/no-base-to-string, typescript/no-unnecessary-boolean-literal-compare, @stylistic/arrow-parens, @stylistic/quotes, @stylistic/max-len, typescript/no-dynamic-delete, eslint/no-unused-vars -- pre-existing TUI style rules */
/**
 * Enpoi Host settings screen.
 *
 * A master/detail terminal view over the same Host settings document and
 * Remote methods the Web settings pages use. One page per area — permissions,
 * roles/personas/models, capabilities, tool groups, skills, MCP, plugins,
 * theme and fork-local update info — and every mutation goes through
 * `settings/mutate` with the revision fence (`mutateFenced`), never through a
 * local-only store. Missing APIs are rendered as "not available from this
 * Host"; nothing is guessed.
 *
 * Mounted by the Chat screen when `/settings <section>` names a Host page and
 * by the Settings screen's Host tab strip.
 */
import React from 'react'
import { Box, Text, useInput, useTerminalSize } from '../ui.js'
import { Divider } from '../components/design-system/Divider.js'
import { truncateWidth } from '../sessions/format.js'
import { fitKeyHints, KeyHelpOverlay, type KeyHint } from './settingsKeys.js'
import { qrMatrix, renderTerminalQr } from '../utils/terminal-qr.js'
import {
  CONNECTIONS_CATALOG,
  SYNC_CATEGORY_LABELS,
  SYNC_FLOW_LABELS,
  SYNC_MODE_LABELS,
  transportFamilyOf,
  transportLabel,
} from '../adapter/connections-catalog.js'
import { HOST_SETTINGS_PAGES, compactTabStrip, type HostSettingsPageId } from '../adapter/enpoi-admin-pages.js'
import type { ChannelUi as Channel } from '../adapter/channel/ui-policy.js'
import {
  HostUnavailableError,
  ORCH_NAMESPACE,
  THEME_NAMESPACE,
  describeArtifact,
  describeNamespace,
  listHostBundles,
  listCouncils,
  listRoles,
  listSkills,
  listToolGroups,
  mountMcp,
  mutateFenced,
  orchestrationValue,
  readCapabilities,
  readCapabilityToggles,
  readModelCatalog,
  readRemoteConnection,
  readConnectionsStatus,
  setConnectionsRemote,
  readConnections,
  readConnectionsSync,
  setSyncMode,
  setSyncKeys,
  setSyncGrants,
  setSyncAutoApply,
  cancelSyncRun,
  syncConnectionsNow,
  unpinSyncItem,
  resolveSyncConflict,
  applySyncDeletion,
  keepSyncDeletion,
  createPairInvite,
  joinWithPairCode,
  acceptPairRequest,
  denyPairRequest,
  removePairedDevice,
  renamePairedDevice,
  rekeyPairedDevice,
  setPairedDeviceAccess,
  setPairedDeviceDebug,
  recordField,
  setCapabilityOverride,
  setCapabilityToggle,
  setHostBundleEnabled,
  setToolGroups,
  unmountMcp,
  type EffectiveCouncilRow,
  type EffectiveRoleRow,
  type HostCapabilitiesSnapshot,
  type HostCapabilityToggles,
  type HostPluginBundle,
  type HostToolGroupList,
  type HostSkillRow,
  type HostRemoteConnectionStatus,
  type HostConnectionsStatus,
  type HostConnectionsSnapshot,
  type HostSyncSnapshot,
  type HostSyncCategory,
  type HostSyncMode,
  type ModelCatalogView,
  type SettingsNamespaceView,
  type SettingsPathOp,
} from '../adapter/enpoi-admin.js'
import {
  applyHostUpdate,
  cancelHostUpdate,
  checkHostUpdate,
  clearStaleHostUpdate,
  dismissHostUpdate,
  readHostUpdateRun,
  readHostUpdateStatus,
  startHostUpdate,
  type HostUpdateRun,
  type HostUpdateStatus,
} from '../adapter/enpoi-updates.js'

export {
  HOST_SETTINGS_PAGES,
  isHostSettingsPage,
  type HostSettingsPageId,
} from '../adapter/enpoi-admin-pages.js'

type PolicyValue = 'allow' | 'ask' | 'deny'

interface HostSettingsData {
  readonly orch?: SettingsNamespaceView
  readonly theme?: SettingsNamespaceView
  readonly roles: readonly EffectiveRoleRow[]
  readonly councils: readonly EffectiveCouncilRow[]
  readonly caps?: HostCapabilitiesSnapshot
  readonly skills: readonly HostSkillRow[]
  readonly catalog?: ModelCatalogView
  readonly chains: readonly ChainRow[]
  readonly toolGroups?: HostToolGroupList
  readonly capToggles?: HostCapabilityToggles
  readonly bundles: readonly HostPluginBundle[]
  readonly update?: HostUpdateStatus
  readonly updateRun?: HostUpdateRun | null
  readonly remote?: HostRemoteConnectionStatus
  readonly connections?: HostConnectionsStatus
  readonly pairings?: HostConnectionsSnapshot
  readonly sync?: HostSyncSnapshot
  readonly errors: readonly string[]
}

interface ChainRow {
  readonly id: string
  readonly label: string
  readonly members: number
  readonly disabled: boolean
}

interface Row {
  readonly id: string
  readonly label: string
  readonly detail?: string
  readonly header?: boolean
  readonly tone?: 'error' | 'warning' | 'success' | 'subtle'
  readonly activate?: () => void
  readonly secondary?: () => void
}

interface EditorState {
  readonly title: string
  readonly value: string
  readonly commit: (value: string) => void
}

function errorMessage(error: unknown): string {
  if (error instanceof HostUnavailableError) return error.message
  return error instanceof Error ? error.message : String(error)
}

/** First 12 significant fingerprint characters, grouped for scanning. */
function shortFingerprint(value: string): string {
  const compact = value.replace(/[^0-9a-zA-Z]/gu, '').slice(0, 12)
  return compact.replace(/(.{4})(?=.)/gu, '$1 ')
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

function objectMap(value: unknown): Record<string, unknown> {
  return record(value)
}

function policyOf(value: unknown): PolicyValue | undefined {
  return value === 'allow' || value === 'ask' || value === 'deny' ? value : undefined
}

function cyclePolicy(value: PolicyValue | undefined): PolicyValue | undefined {
  return value === undefined ? 'allow' : value === 'allow' ? 'ask' : value === 'ask' ? 'deny' : undefined
}

function policyLabel(value: PolicyValue | undefined): string {
  return value ?? 'inherit'
}

/**
 * Capabilities whose disable is destructive enough to require a confirmation:
 * shell/file/task authority and the orchestration surface itself. Protected
 * infrastructure ids are refused by the Host before this list matters.
 */
const RISKY_CAPABILITIES: ReadonlySet<string> = new Set([
  'bash', 'shell', 'exec', 'write', 'edit', 'apply_patch', 'patch',
  'task', 'subagent', 'tool_groups', 'computer', 'browser',
])

/** Whether turning `id` off is a risky disable (only when it is currently on). */
function riskyDisable(id: string, nowEnabled: boolean): boolean {
  return nowEnabled && RISKY_CAPABILITIES.has(id)
}

function parseChains(value: unknown): ChainRow[] {
  const entries: [string, unknown][] = Array.isArray(value)
    ? value.map((entry, index) => [String(record(entry)['id'] ?? index), entry])
    : Object.entries(record(value))
  const rows: ChainRow[] = []
  for (const [key, raw] of entries) {
    const group = record(raw)
    const id = typeof group['id'] === 'string' ? group['id'] : key
    if (id === '') continue
    const links = Array.isArray(group['links']) ? group['links'] : []
    const members = Array.isArray(group['members']) ? group['members'] : links
    rows.push({
      id,
      label: typeof group['label'] === 'string' ? group['label'] : id,
      members: members.length,
      disabled: group['disabled'] === true,
    })
  }
  return rows
}

async function loadData(sessionId: string): Promise<HostSettingsData> {
  const results = await Promise.allSettled([
    describeNamespace(ORCH_NAMESPACE),
    describeNamespace(THEME_NAMESPACE),
    listRoles(),
    readCapabilities(sessionId),
    listSkills(sessionId),
    readModelCatalog(),
    describeArtifact('modelChains.resolved'),
    listHostBundles(),
    readHostUpdateStatus(),
    listToolGroups(sessionId),
    readCapabilityToggles(),
    listCouncils(),
    readHostUpdateRun(),
    readRemoteConnection(),
    readConnectionsStatus(),
    readConnections(),
    readConnectionsSync(),
  ] as const)
  const errors: string[] = []
  const value = <T,>(index: number, fallback: T): T => {
    const result = results[index]
    if (result !== undefined && result.status === 'fulfilled') return result.value as T
    if (result !== undefined && result.status === 'rejected') errors.push(errorMessage(result.reason))
    return fallback
  }
  const orch = value<SettingsNamespaceView | undefined>(0, undefined)
  const theme = value<SettingsNamespaceView | undefined>(1, undefined)
  const roles = value<readonly EffectiveRoleRow[]>(2, [])
  const caps = value<HostCapabilitiesSnapshot | undefined>(3, undefined)
  const skills = value<readonly HostSkillRow[]>(4, [])
  const catalog = value<ModelCatalogView | undefined>(5, undefined)
  const chains = parseChains(value<{ value?: unknown } | undefined>(6, undefined)?.value)
  const bundles = value<readonly HostPluginBundle[]>(7, [])
  const update = value<HostUpdateStatus | undefined>(8, undefined)
  const toolGroups = value<HostToolGroupList | undefined>(9, undefined)
  const capToggles = value<HostCapabilityToggles | undefined>(10, undefined)
  const councils = value<readonly EffectiveCouncilRow[]>(11, [])
  const updateRun = value<HostUpdateRun | null>(12, null)
  const remote = value<HostRemoteConnectionStatus | undefined>(13, undefined)
  const connections = value<HostConnectionsStatus | undefined>(14, undefined)
  const pairings = value<HostConnectionsSnapshot | undefined>(15, undefined)
  const sync = value<HostSyncSnapshot | undefined>(16, undefined)
  const uniqueErrors = [...new Set(errors)]
  return { orch, theme, roles, councils, caps, skills, catalog, chains, toolGroups, capToggles, bundles, update, updateRun, remote, connections, pairings, sync, errors: uniqueErrors }
}

/** Full-terminal QR overlay; `q` opens the address code, invite opens the pair code. */
function ConnectionsQrOverlay({ value, title, detail, columns, rows, onClose }: {
  value: string
  title: string
  detail?: string
  columns: number
  rows: number
  onClose: () => void
}): React.ReactNode {
  let lines: string[] = []
  if (value !== '') {
    try {
      // Grow the quiet zone until the code fills the shorter viewport axis, so
      // the overlay uses the whole terminal instead of a fixed small square.
      const modules = qrMatrix(value).length
      const availableCols = Math.max(modules, columns - 2)
      const availableRows = Math.max(modules, (rows - 5) * 2)
      const target = Math.min(availableCols, availableRows)
      const margin = Math.max(2, Math.floor((target - modules) / 2))
      lines = renderTerminalQr(value, margin)
    } catch {
      lines = []
    }
  }
  return (
    <Box flexDirection="column" width={columns} height={rows} justifyContent="center" alignItems="center">
      <Text bold>{title}</Text>
      {value === ''
        ? <Text dimColor>No reachable address yet.</Text>
        : <>
          {detail !== undefined && detail !== '' && <Text dimColor>{detail}</Text>}
          {lines.map((line, index) => <Text key={String(index)}>{line}</Text>)}
        </>}
      <Text dimColor>Esc closes</Text>
    </Box>
  )
}

function RowLine({ row, selected, width }: { row: Row; selected: boolean; width: number }): React.ReactNode {
  const text = row.header === true
    ? row.label
    : `${row.label}${row.detail === undefined || row.detail === '' ? '' : ` — ${row.detail}`}`
  return (
    <Box height={1} flexShrink={0} overflow="hidden">
      <Text color={selected ? 'suggestion' : row.tone} bold={selected || row.header === true}>
        {selected ? '❯ ' : '  '}{truncateWidth(text, Math.max(1, width - 2))}
      </Text>
    </Box>
  )
}

export function HostSettings({
  channel,
  page,
  onPage,
  onOpenUpdate,
  onClose,
}: {
  channel: Channel
  page: HostSettingsPageId
  onPage: (page: HostSettingsPageId) => void
  /** Open the full `/update` screen (same adapter) from the Update page. */
  onOpenUpdate?: () => void
  onClose: () => void
}): React.ReactNode {
  const { columns, rows: terminalRows } = useTerminalSize()
  const sessionId = channel.sessionId
  const [data, setData] = React.useState<HostSettingsData | undefined>(undefined)
  const [loading, setLoading] = React.useState(true)
  const [notice, setNotice] = React.useState<{ text: string; tone: 'error' | 'success' | 'warning' } | undefined>(undefined)
  const [busy, setBusy] = React.useState(false)
  const [index, setIndex] = React.useState(0)
  const [editor, setEditor] = React.useState<EditorState | undefined>(undefined)
  const [subject, setSubject] = React.useState('global')
  const [detail, setDetail] = React.useState(false)
  const [confirm, setConfirm] = React.useState<{ text: string; action: () => void } | undefined>(undefined)
  const [helpOpen, setHelpOpen] = React.useState(false)
  const [qr, setQr] = React.useState<{ value: string; title: string; detail?: string } | undefined>(undefined)
  const generation = React.useRef(0)

  const reload = React.useCallback(() => {
    const current = generation.current + 1
    generation.current = current
    setLoading(true)
    void loadData(sessionId).then(next => {
      if (generation.current !== current) return
      setData(next)
      setLoading(false)
    }).catch((error: unknown) => {
      if (generation.current !== current) return
      setLoading(false)
      setNotice({ text: errorMessage(error), tone: 'error' })
    })
  }, [sessionId])

  React.useEffect(() => { reload() }, [reload])

  /**
   * The Update page mirrors the Host's one update run while it is on screen:
   * the same 3 s cadence the `/update` screen uses, so a prepare→prepared or
   * apply→success transition grows the Apply/Retry rows without a manual
   * reload. Other pages stay load-on-open (they are static documents).
   */
  React.useEffect(() => {
    if (page !== 'update') return undefined
    const timer = setInterval(() => { reload() }, 3_000)
    return () => { clearInterval(timer) }
  }, [page, reload])

  const run = React.useCallback((label: string, write: () => Promise<unknown>) => {
    setConfirm(undefined)
    setBusy(true)
    setNotice({ text: `${label}…`, tone: 'warning' })
    void write().then(() => {
      setBusy(false)
      setNotice({ text: `${label}: saved`, tone: 'success' })
      reload()
    }).catch((error: unknown) => {
      setBusy(false)
      setNotice({ text: `${label}: ${errorMessage(error)}`, tone: 'error' })
    })
  }, [reload])

  const mutate = React.useCallback((label: string, build: (view: SettingsNamespaceView) => readonly SettingsPathOp[], ns = ORCH_NAMESPACE) => {
    run(label, () => mutateFenced(ns, build))
  }, [run])

  /** Ask before a destructive write; Enter/y confirms, Esc/n cancels. */
  const ask = React.useCallback((text: string, action: () => void) => {
    setConfirm({ text, action })
  }, [])

  const goPage = (delta: number): void => {
    const at = HOST_SETTINGS_PAGES.findIndex(entry => entry.id === page)
    const next = HOST_SETTINGS_PAGES[(at + delta + HOST_SETTINGS_PAGES.length) % HOST_SETTINGS_PAGES.length]
    if (next === undefined) return
    setIndex(0)
    setDetail(false)
    setEditor(undefined)
    onPage(next.id)
  }

  const orch = orchestrationValue(data?.orch)
  const permissions = recordField(orch, 'permissions')
  const agents = recordField(permissions, 'agents')

  const subjects = React.useMemo(() => {
    const names = ['global', ...(data?.roles.map(role => role.id) ?? [])]
    for (const id of Object.keys(agents)) if (!names.includes(id)) names.push(id)
    return names
  }, [data?.roles, agents])

  const currentSubject = subjects.includes(subject) ? subject : 'global'
  const subjectPolicy = currentSubject === 'global' ? permissions : record(agents[currentSubject])
  const currentRole = data?.roles.find(role => role.id === currentSubject)

  const tools = React.useMemo(() => {
    const names = new Set<string>([
      ...(data?.caps?.registeredTools ?? []),
      ...Object.keys(record(subjectPolicy['tools'])),
      ...Object.keys(record(permissions['tools'])),
    ])
    return [...names].sort((left, right) => left.localeCompare(right))
  }, [data?.caps, subjectPolicy, permissions])

  const permissionRows = React.useMemo<Row[]>(() => {
    const out: Row[] = []
    if (currentSubject === 'global') {
      const unknown = policyOf(record(permissions['defaults'])['unknownTools']) ?? 'ask'
      out.push({ id: 'unknown', label: 'Unknown tools', detail: policyLabel(unknown), activate: () => {
        const next = cyclePolicy(unknown)
        mutate('unknown tools', () => [next === undefined ? { op: 'unset', path: ['permissions', 'defaults', 'unknownTools'] } : { op: 'set', path: ['permissions', 'defaults', 'unknownTools'], value: next }])
      } })
    }
    out.push({ id: 'tools-header', label: `Tool policy${currentSubject === 'global' ? '' : ` · ${currentSubject}`}`, header: true })
    for (const tool of tools) {
      const own = policyOf(record(subjectPolicy['tools'])[tool])
      const available = stringList(currentRole?.available).includes(tool)
      out.push({
        id: `tool:${tool}`,
        label: tool,
        detail: `${policyLabel(own)}${currentSubject === 'global' ? '' : available ? ' · available' : ' · unavailable'}`,
        activate: () => {
          const next = cyclePolicy(own)
          const path = currentSubject === 'global' ? ['permissions', 'tools', tool] : ['permissions', 'agents', currentSubject, 'tools', tool]
          mutate(`policy ${tool}`, () => [next === undefined ? { op: 'unset', path } : { op: 'set', path, value: next }])
        },
        ...(currentSubject === 'global' ? {} : {
          secondary: () => {
            const current = stringList(currentRole?.available)
            const next = current.includes(tool) ? current.filter(name => name !== tool) : [...current, tool].sort((left, right) => left.localeCompare(right))
            mutate(`availability ${tool}`, () => [next.length === 0 ? { op: 'unset', path: ['permissions', 'agents', currentSubject, 'available'] } : { op: 'set', path: ['permissions', 'agents', currentSubject, 'available'], value: next }])
          },
        }),
      })
    }
    const patterns = Array.isArray(subjectPolicy['bashPatterns']) ? subjectPolicy['bashPatterns'] : []
    out.push({ id: 'bash-header', label: `Bash patterns (${patterns.length})`, header: true })
    for (const [patternIndex, raw] of patterns.entries()) {
      const rule = record(raw)
      const pattern = typeof rule['pattern'] === 'string' ? rule['pattern'] : String(patternIndex)
      const policy = policyOf(rule['policy']) ?? 'ask'
      out.push({
        id: `bash:${pattern}:${patternIndex}`,
        label: `/^${pattern}/`,
        detail: policy,
        activate: () => {
          const next = cyclePolicy(policy)
          mutate(`bash ${pattern}`, view => {
            const fresh = orchestrationValue(view)
            const base = currentSubject === 'global' ? recordField(fresh, 'permissions') : record(recordField(recordField(fresh, 'permissions'), 'agents')[currentSubject])
            const list = Array.isArray(base['bashPatterns']) ? [...base['bashPatterns']] : []
            list[patternIndex] = { ...record(list[patternIndex]), pattern, ...(next === undefined ? { policy: 'ask' } : { policy: next }) }
            const path = currentSubject === 'global' ? ['permissions', 'bashPatterns'] : ['permissions', 'agents', currentSubject, 'bashPatterns']
            return [{ op: 'set', path, value: list }]
          })
        },
        secondary: () => {
          mutate(`remove bash ${pattern}`, view => {
            const fresh = orchestrationValue(view)
            const base = currentSubject === 'global' ? recordField(fresh, 'permissions') : record(recordField(recordField(fresh, 'permissions'), 'agents')[currentSubject])
            const list = (Array.isArray(base['bashPatterns']) ? [...base['bashPatterns']] : []).filter((_entry, at) => at !== patternIndex)
            const path = currentSubject === 'global' ? ['permissions', 'bashPatterns'] : ['permissions', 'agents', currentSubject, 'bashPatterns']
            return [list.length === 0 ? { op: 'unset', path } : { op: 'set', path, value: list }]
          })
        },
      })
    }
    if (currentSubject === 'global') {
      const grants = record(permissions['grants'])
      const grantsList = Object.entries(grants)
      out.push({ id: 'grants-header', label: `Standing grants (${grantsList.length})`, header: true })
      for (const [grantId, raw] of grantsList) {
        const grant = record(raw)
        out.push({
          id: `grant:${grantId}`,
          label: typeof grant['tool'] === 'string' ? grant['tool'] : grantId,
          detail: `${grant['global'] === true ? 'all agents' : typeof grant['agent'] === 'string' ? `agent ${grant['agent']}` : 'all agents'}${typeof grant['pattern'] === 'string' ? ` · ${grant['pattern']}` : ''}`,
          tone: 'success',
          secondary: () => {
            ask(`Revoke standing grant ${grantId}?`, () => {
              mutate(`revoke ${grantId}`, view => {
                const freshGrants = record(recordField(orchestrationValue(view), 'permissions')['grants'])
                delete freshGrants[grantId]
                return [{ op: 'set', path: ['permissions', 'grants'], value: freshGrants }]
              })
            })
          },
        })
      }
    }
    return out
  }, [currentSubject, permissions, subjectPolicy, tools, currentRole, mutate, ask])

  const roleRows = React.useMemo<Row[]>(() => (data?.roles ?? []).map(role => {
    const entry = record(recordField(orch, 'roles')[role.id])
    const persona = typeof entry['persona'] === 'string' ? entry['persona'] : role.persona
    const seat = entry['seat'] !== false && role.seat
    const retired = entry['disabled'] === true
    return {
      id: `role:${role.id}`,
      label: role.label ?? role.id,
      detail: `${role.id} · ${seat ? 'seat' : 'no seat'}${retired ? ' · retired' : ''}${persona === undefined || persona === '' ? '' : ` · ${persona}`}`,
      activate: () => {
        mutate(`seat ${role.id}`, view => [{ op: 'set', path: ['roles', role.id], value: { ...roleEntry(view, role.id), seat: !seat } }])
      },
      secondary: () => {
        mutate(`retire ${role.id}`, view => [{ op: 'set', path: ['roles', role.id], value: { ...roleEntry(view, role.id), disabled: !retired } }])
      },
    }
  }), [data?.roles, orch, mutate])

  const modelRows = React.useMemo<Row[]>(() => {
    const out: Row[] = []
    const prefs = recordField(orch, 'uiPreferences')
    const favorites = Array.isArray(prefs['favorites']) ? prefs['favorites'] : []
    const hidden = record(prefs['hiddenModels'])
    out.push({ id: 'providers', label: `Providers (${data?.catalog?.groups.length ?? 0})`, header: true })
    for (const provider of data?.catalog?.groups ?? []) {
      out.push({
        id: `provider:${provider.id}`,
        label: provider.name || provider.id,
        detail: `${provider.models.length} models`,
        tone: 'subtle',
      })
      for (const model of provider.models) {
        const favorite = favorites.some(entry => record(entry)['provider'] === provider.id && record(entry)['model'] === model.id)
        const manualHidden = stringList(hidden[provider.id]).includes(model.id)
        const isHidden = model.hidden === true || manualHidden
        out.push({
          id: `model:${provider.id}/${model.id}`,
          label: model.name || model.id,
          detail: `${favorite ? '★ ' : ''}${isHidden ? 'hidden' : 'visible'}${isHidden && model.hiddenReason !== undefined ? ` (${model.hiddenReason})` : ''}${model.contextWindow === undefined ? '' : ` · ${model.contextWindow} ctx`}`,
          activate: () => {
            mutate(`favorite ${model.id}`, view => {
              const fresh = recordField(orchestrationValue(view), 'uiPreferences')
              const list = Array.isArray(fresh['favorites']) ? [...fresh['favorites']] : []
              const at = list.findIndex(entry => record(entry)['provider'] === provider.id && record(entry)['model'] === model.id)
              if (at >= 0) list.splice(at, 1)
              else list.push({ provider: provider.id, model: model.id })
              return [{ op: 'set', path: ['uiPreferences', 'favorites'], value: list }]
            })
          },
          secondary: () => {
            mutate(`hide ${model.id}`, view => {
              const fresh = recordField(orchestrationValue(view), 'uiPreferences')
              const map = record(fresh['hiddenModels'])
              const list = stringList(map[provider.id])
              const next = list.includes(model.id) ? list.filter(id => id !== model.id) : [...list, model.id]
              return [{ op: 'set', path: ['uiPreferences', 'hiddenModels'], value: { ...map, [provider.id]: next } }]
            })
          },
        })
      }
    }
    out.push({ id: 'chains', label: `Chains (${data?.chains.length ?? 0})`, header: true })
    for (const chain of data?.chains ?? []) {
      out.push({
        id: `chain:${chain.id}`,
        label: chain.label,
        detail: `${chain.members} members${chain.disabled ? ' · disabled' : ''}`,
        activate: () => {
          mutate(`chain ${chain.id}`, view => {
            const chains = recordField(orchestrationValue(view), 'chains')
            return [{ op: 'set', path: ['chains', chain.id], value: { ...record(chains[chain.id]), disabled: !chain.disabled } }]
          })
        },
      })
    }
    return out
  }, [data?.catalog, data?.chains, orch, mutate])

  const capabilityRows = React.useMemo<Row[]>(() => {
    const out: Row[] = []
    if (data?.caps === undefined || data.capToggles === undefined) return out
    const toggles = data.capToggles
    const toggleGlobal = (kind: 'tools' | 'skills' | 'mcp', id: string, enabledNow: boolean, label: string): void => {
      const doToggle = (): void => {
        run(`global ${label}`, async () => {
          const result = await setCapabilityToggle(kind, id, !enabledNow, toggles.revision)
          if (!result.ok) throw new Error(result.reason ?? 'refused by the Host')
        })
      }
      if (riskyDisable(id, enabledNow)) ask(`Disable the global ${label} capability? Tools that rely on it stop working.`, doToggle)
      else doToggle()
    }
    out.push({ id: 'global-tools', label: 'Global tools', header: true })
    for (const tool of data.caps.registeredTools) {
      const override = data.caps.overrides.tools[tool]
      const enabledNow = toggles.tools[tool] !== false
      out.push({
        id: `cap:tool:${tool}`,
        label: tool,
        detail: `global ${enabledNow ? 'on' : 'off'} · session ${override === undefined ? 'inherit' : override ? 'on' : 'off'}`,
        activate: () => toggleGlobal('tools', tool, enabledNow, tool),
        secondary: () => {
          const next = !(override ?? true)
          const doSession = (): void => { run(`session ${tool}`, () => setCapabilityOverride(sessionId, 'tools', tool, next)) }
          if (!next && riskyDisable(tool, override ?? true)) ask(`Disable ${tool} for this session?`, doSession)
          else doSession()
        },
      })
    }
    // Supervision tools have no spawnable role row (the Oracle is tool-only)
    // and a fresh profile strips stored flags, so list them unconditionally —
    // the Web drawer's exact rule. A registry row with the same id wins.
    for (const tool of ['oracle_review', 'keeper']) {
      if (data.caps.registeredTools.includes(tool)) continue
      const override = data.caps.overrides.tools[tool]
      const enabledNow = toggles.tools[tool] !== false
      out.push({
        id: `cap:supervision:${tool}`,
        label: tool === 'oracle_review' ? 'The Oracle (supervisor)' : 'Keeper (background)',
        detail: `global ${enabledNow ? 'on' : 'off'} · session ${override === undefined ? 'inherit' : override ? 'on' : 'off'} · supervision`,
        activate: () => toggleGlobal('tools', tool, enabledNow, tool),
        secondary: () => {
          const next = !(override ?? true)
          run(`session ${tool}`, () => setCapabilityOverride(sessionId, 'tools', tool, next))
        },
      })
    }
    const spawnableRoles = (data.roles ?? []).filter(role => role.spawnable)
    if (spawnableRoles.length > 0) {
      out.push({ id: 'global-subagents', label: `Sub-agents / roles (${spawnableRoles.length})`, header: true })
      for (const role of spawnableRoles) {
        const override = data.caps.overrides.tools[role.id]
        const enabledNow = toggles.tools[role.id] !== false
        out.push({
          id: `cap:role:${role.id}`,
          label: role.label || role.id,
          // The same `capabilities.tools.<role id>` flag the Web's
          // Capabilities drawer writes: it removes the delegated role from
          // the spawn affordance without retiring its registry row.
          detail: `global ${enabledNow ? 'on' : 'off'} · session ${override === undefined ? 'inherit' : override ? 'on' : 'off'}${role.group === undefined ? '' : ` · ${role.group}`}`,
          activate: () => toggleGlobal('tools', role.id, enabledNow, role.label || role.id),
          secondary: () => {
            const next = !(override ?? true)
            run(`session role ${role.id}`, () => setCapabilityOverride(sessionId, 'tools', role.id, next))
          },
        })
      }
    }
    if ((data.councils ?? []).length > 0) {
      out.push({ id: 'global-councils', label: `Councils (${data.councils.length})`, header: true })
      for (const council of data.councils) {
        const override = data.caps.overrides.tools[council.id]
        const enabledNow = toggles.tools[council.id] !== false && council.enabled !== false
        const seats = (council.seats ?? []).map(seat => seat.label ?? seat.id)
        out.push({
          id: `cap:council:${council.id}`,
          label: council.label || council.id,
          detail: `global ${enabledNow ? 'on' : 'off'} · session ${override === undefined ? 'inherit' : override ? 'on' : 'off'}${seats.length === 0 ? '' : ` · seats: ${seats.join(', ')}`}${council.error === undefined ? '' : ` · ${council.error}`}`,
          tone: council.error === undefined ? undefined : 'error',
          activate: () => toggleGlobal('tools', council.id, enabledNow, council.label || council.id),
          secondary: () => {
            const next = !(override ?? true)
            run(`session council ${council.id}`, () => setCapabilityOverride(sessionId, 'tools', council.id, next))
          },
        })
      }
    }
    if (data.skills.length > 0) {
      out.push({ id: 'global-skills', label: 'Global skills', header: true })
      for (const skill of data.skills) {
        const override = data.caps.overrides.skills[skill.name]
        const enabledNow = toggles.skills[skill.name] !== false
        out.push({
          id: `cap:skill:${skill.name}`,
          label: skill.name,
          detail: `global ${enabledNow ? 'on' : 'off'} · session ${override === undefined ? 'inherit' : override ? 'on' : 'off'}`,
          activate: () => toggleGlobal('skills', skill.name, enabledNow, `skill ${skill.name}`),
          secondary: () => {
            const next = !(override ?? true)
            const doSession = (): void => { run(`session skill ${skill.name}`, () => setCapabilityOverride(sessionId, 'skills', skill.name, next)) }
            if (!next && riskyDisable(skill.name, override ?? true)) ask(`Disable skill ${skill.name} for this session?`, doSession)
            else doSession()
          },
        })
      }
    }
    if (data.caps.mcpTools.length > 0) {
      out.push({ id: 'global-mcp', label: 'Global MCP tools', header: true })
      for (const tool of data.caps.mcpTools) {
        const override = data.caps.overrides.mcp[tool]
        const enabledNow = toggles.mcp[tool] !== false
        out.push({
          id: `cap:mcp:${tool}`,
          label: tool,
          detail: `global ${enabledNow ? 'on' : 'off'} · session ${override === undefined ? 'inherit' : override ? 'on' : 'off'}`,
          activate: () => toggleGlobal('mcp', tool, enabledNow, tool),
          secondary: () => {
            const next = !(override ?? true)
            run(`session ${tool}`, () => setCapabilityOverride(sessionId, 'mcp', tool, next))
          },
        })
      }
    }
    return out
  }, [data?.caps, data?.capToggles, data?.skills, ask, run, sessionId])

  const toolGroupRows = React.useMemo<Row[]>(() => {
    const rows: Row[] = []
    const live = data?.toolGroups
    if (live === undefined) return rows
    if (live.groups.length === 0) {
      rows.push({
        id: 'group-none',
        header: true,
        label: (channel.agentPreset ?? '') === ''
          ? 'This session has no agent preset, so the Host exposes no seat tool groups.'
          : 'No enabled on-demand tool groups are visible to this session.',
      })
      return rows
    }
    for (const group of live.groups) {
      const attachable = group.mode === 'on-demand' && group.enabled
      rows.push({
        id: `group:${group.id}`,
        label: group.label,
        detail: `${group.mode === 'static' ? 'static · always on' : `${group.attached ? 'attached' : 'detached'} · ${group.enabled ? 'enabled' : 'disabled'} · ${group.mode}`}${group.purpose === '' ? '' : ` · ${group.purpose}`}`,
        ...(group.enabled ? {} : { tone: 'subtle' as const }),
        activate: () => {
          if (!attachable) {
            setNotice({ text: group.mode === 'static'
              ? `${group.label} is a static group; it cannot be attached or detached.`
              : `${group.label} is disabled; enable its definition before attaching.`, tone: 'warning' })
            return
          }
          run(`${group.attached ? 'detach' : 'attach'} ${group.id}`, () => setToolGroups(
            sessionId,
            group.attached ? [] : [group.id],
            group.attached ? [group.id] : [],
          ))
        },
        secondary: () => {
          const id = group.id
          mutate(`group ${id}`, view => {
            const fresh = record(recordField(orchestrationValue(view), 'toolGroups')['groups'])
            return [{ op: 'set', path: ['toolGroups', 'groups', id], value: { ...record(fresh[id]), enabled: record(fresh[id])['enabled'] === false } }]
          })
        },
      })
    }
    return rows
  }, [data?.toolGroups, channel.agentPreset, run, mutate, sessionId])

  const skillRows = React.useMemo<Row[]>(() => (data?.skills ?? []).map(skill => ({
    id: `skill:${skill.name}`,
    label: skill.name,
    detail: skill.description,
  })), [data?.skills])

  const mcpRows = React.useMemo<Row[]>(() => {
    const servers = record(orch['mcpServers'])
    const status = record(orch['mcpStatus'])
    const mounts = new Map((data?.caps?.mounts ?? []).map(mount => [mount.serverName, mount]))
    const toggles = data?.capToggles
    const caps = data?.caps
    const out: Row[] = []
    const entries = Object.entries(servers)
    out.push({ id: 'mcp-header', label: `MCP servers (${entries.length})`, header: true })
    for (const [id, raw] of entries) {
      const server = record(raw)
      const label = typeof server['serverName'] === 'string' && server['serverName'] !== '' ? server['serverName'] : id
      // The registered tool prefix uses the serverName, not the catalog key.
      const prefix = `mcp__${typeof server['serverName'] === 'string' ? server['serverName'] : id}__`
      const tools = (caps?.mcpTools ?? []).filter(name => name.startsWith(prefix))
      const mount = mounts.get(label) ?? mounts.get(id)
      const heartbeat = record(status[id])
      const online = heartbeat['state'] === 'online'
      const statusText = typeof heartbeat['error'] === 'string' && heartbeat['error'] !== ''
        ? `error: ${heartbeat['error']}`
        : heartbeat['state'] === undefined
          ? 'status unknown'
          : `${online ? 'online' : 'down'}${heartbeat['mounted'] === true ? ' · mounted' : ''}${heartbeat['authError'] === true ? ' · auth rejected' : ''}`
      const enabledNow = toggles?.mcp[id] !== false
      const catalogOn = server['enabled'] !== false
      out.push({
        id: `mcp:${id}`,
        label,
        // Web parity: the server row carries the reachability dot, the
        // global switch, the mount/catalog state and its registered tool count.
        detail: `global ${enabledNow ? 'on' : 'off'} · catalog ${catalogOn ? 'on' : 'off'} · ${statusText} · ${mount === undefined ? 'not mounted' : `mounted (${mount.toolCount})`} · ${tools.length} tools · ${server['url'] === undefined ? 'no url' : String(server['url'])}`,
        tone: typeof heartbeat['error'] === 'string' || heartbeat['state'] === 'down' ? 'error' : enabledNow ? undefined : 'subtle',
        // Enter is the session mount (the Web mounts per session); x is the
        // Web drawer's per-server master switch (`capabilities.mcp.<id>`).
        activate: () => {
          run(mount === undefined ? `mount ${id}` : `unmount ${id}`, () => mount === undefined ? mountMcp(sessionId, id) : unmountMcp(sessionId, id))
        },
        secondary: () => {
          const doToggle = (): void => {
            run(`server ${id}`, async () => {
              const result = await setCapabilityToggle('mcp', id, !enabledNow, toggles?.revision)
              if (!result.ok) throw new Error(result.reason ?? 'refused by the Host')
            })
          }
          if (enabledNow) ask(`Disable MCP server ${label} for every session?`, doToggle)
          else doToggle()
        },
      })
      if (tools.length === 0) continue
      for (const tool of tools) {
        const short = tool.slice(prefix.length) || tool
        const toolEnabled = toggles?.mcp[tool] !== false
        const override = caps?.overrides.mcp[tool]
        out.push({
          id: `mcp-tool:${tool}`,
          label: `  ${short}`,
          detail: `global ${toolEnabled ? 'on' : 'off'} · session ${override === undefined ? 'inherit' : override ? 'on' : 'off'}`,
          tone: toolEnabled && enabledNow ? undefined : 'subtle',
          activate: () => {
            const doToggle = (): void => {
              run(`tool ${short}`, async () => {
                const result = await setCapabilityToggle('mcp', tool, !toolEnabled, toggles?.revision)
                if (!result.ok) throw new Error(result.reason ?? 'refused by the Host')
              })
            }
            if (toolEnabled) ask(`Disable MCP tool ${short} for every session?`, doToggle)
            else doToggle()
          },
          secondary: () => {
            const next = !(override ?? true)
            run(`session tool ${short}`, () => setCapabilityOverride(sessionId, 'mcp', tool, next))
          },
        })
      }
    }
    return out
  }, [orch, data?.caps, data?.capToggles, mutate, run, ask, sessionId])

  const pluginRows = React.useMemo<Row[]>(() => (data?.bundles ?? []).map(bundle => {
    const disabling = bundle.enabled !== false
    return {
      id: `plugin:${bundle.name}`,
      label: bundle.title ?? bundle.name,
      detail: `${disabling ? 'enabled' : 'disabled'}${bundle.version === undefined ? '' : ` · ${bundle.version}`}`,
      activate: () => {
        const doToggle = (): void => {
          run(`plugin ${bundle.name}`, () => setHostBundleEnabled(bundle.name, !disabling))
        }
        if (disabling) ask(`Disable Host plugin bundle ${bundle.name}?`, doToggle)
        else doToggle()
      },
    }
  }), [data?.bundles, run, ask])

  const themePreference = typeof record(data?.theme?.value)['preference'] === 'string'
    ? String(record(data?.theme?.value)['preference'])
    : 'system'
  const themeRows = React.useMemo<Row[]>(() => [
    {
      id: 'theme',
      label: 'Host theme preference',
      detail: `${themePreference} · TUI mapping: ${themePreference === 'light' ? 'light' : themePreference === 'dark' ? 'dark' : 'auto'}`,
      activate: () => {
        const next = themePreference === 'light' ? 'dark' : themePreference === 'dark' ? 'system' : 'light'
        mutate('host theme', () => [{ op: 'set', path: ['preference'], value: next }], THEME_NAMESPACE)
      },
    },
    { id: 'theme-note', label: 'TUI theme', detail: 'local /theme switches the terminal palette; skins stay web-side', tone: 'subtle' },
  ], [themePreference, mutate])

  /**
   * Update page — the SAME `updateCheck` Remote and adapter (`enpoi-updates`)
   * the `/update` screen and the footer badge use. Nothing is decided here:
   * the Host owns the catalog fetch, install comparison and the one update
   * run. This page shows the live identity/status/run and relays Check now,
   * Update (prepare), Apply, Skip, Retry and Cancel; the full release-notes
   * surface is one Enter away.
   */
  const updateRows = React.useMemo<Row[]>(() => {
    const status = data?.update
    const updateRun = data?.updateRun
    const current = status?.current
    const latest = status?.latest
    const executing = updateRun !== null && updateRun !== undefined
      && (updateRun.phase === 'starting' || updateRun.phase === 'preparing' || updateRun.phase === 'applying')
    const prepared = updateRun?.rung === 'two-phase' && updateRun.phase === 'prepared'
    const failed = updateRun !== null && updateRun !== undefined && updateRun.result !== null && updateRun.result !== 'success'
    const available = status?.state === 'available' || status?.state === 'dismissed'
    const notes = latest?.notes ?? []
    const rows: Row[] = [
      {
        id: 'upd-current',
        label: 'Host version',
        detail: `${current?.version ?? 'unknown'}${current?.channel === undefined ? '' : ` · ${current.channel}`}${current?.commit === undefined ? '' : ` · ${current.commit.slice(0, 8)}`}`,
      },
      {
        id: 'upd-state',
        label: 'Update check',
        detail: `${status?.state ?? 'unknown'}${status?.checkedAt === undefined ? '' : ` · checked ${status.checkedAt}`}${status?.error === undefined ? '' : ` · ${status.error}`}`,
        tone: status?.error === undefined ? undefined : 'error',
      },
      {
        id: 'upd-latest',
        label: 'Latest',
        detail: latest === undefined
          ? 'none reported'
          : `${latest.version}${latest.releasedAt === undefined ? '' : ` · ${latest.releasedAt}`}${notes.length === 0 ? '' : ` · ${String(notes.length)} notes`}`,
        tone: available ? 'success' : undefined,
      },
      {
        id: 'upd-check-now',
        label: 'Check now',
        detail: 'ask the Host for the newest release on this channel',
        activate: () => run('update check', async () => { await checkHostUpdate() }),
      },
      ...(available && latest !== undefined ? [{
        id: 'upd-start',
        label: 'Update now',
        detail: `prepare ${latest.version}${prepared ? ' (already staged)' : ''}`,
        activate: () => run(`prepare ${latest.version}`, async () => { await startHostUpdate() }),
      } satisfies Row] : []),
      ...(prepared ? [{
        id: 'upd-apply',
        label: 'Restart to apply',
        detail: `staged ${updateRun?.target ?? ''} · restarts the Host service`,
        activate: () => ask(`Apply the staged update and restart the Host service?`, () => run('apply update', async () => { await applyHostUpdate() })),
      } satisfies Row] : []),
      ...(available && latest !== undefined ? [{
        id: 'upd-skip',
        label: 'Skip this version',
        detail: `${latest.version} · re-arms on a newer release`,
        activate: () => run(`skip ${latest.version}`, async () => { await dismissHostUpdate(latest.version) }),
      } satisfies Row] : []),
      ...(executing ? [{
        id: 'upd-cancel',
        label: 'Cancel run',
        detail: `${updateRun?.phase ?? ''}${updateRun?.lastLine === undefined ? '' : ` · ${updateRun?.lastLine ?? ''}`}`,
        activate: () => ask('Cancel the running update?', () => run('cancel update', async () => { await cancelHostUpdate() })),
      } satisfies Row] : []),
      ...(failed ? [{
        id: 'upd-retry',
        label: 'Retry / recover',
        detail: updateRun?.reason ?? updateRun?.lastLine ?? 'clear the stale run and prepare again',
        tone: 'warning' as const,
        activate: () => run('retry update', async () => {
          const healed = await clearStaleHostUpdate()
          if (healed?.staged === true) await applyHostUpdate()
          else await startHostUpdate()
        }),
      } satisfies Row] : []),
      ...(updateRun === null || updateRun === undefined ? [] : [{
        id: 'upd-run',
        label: 'Last run',
        detail: `${updateRun.phase ?? 'unknown'}${updateRun.step === undefined ? '' : ` ${String(updateRun.step)}/${String(updateRun.steps ?? 0)}`}${updateRun.result == null ? '' : ` · ${updateRun.result}`}${updateRun?.lastLine === undefined ? '' : ` · ${updateRun.lastLine}`}`,
        tone: failed ? 'error' as const : updateRun.phase === 'success' ? 'success' as const : undefined,
      } satisfies Row]),
      ...(notes.map((note, index) => ({
        id: `upd-note-${String(index)}`,
        label: index === 0 ? 'Release notes' : '',
        detail: note,
        tone: 'subtle' as const,
      }))),
      ...(onOpenUpdate === undefined ? [] : [{
        id: 'upd-open',
        label: 'Open full update screen',
        detail: 'release notes, progress and log tail',
        activate: onOpenUpdate,
      } satisfies Row]),
    ]
    return rows
  }, [data?.update, data?.updateRun, onOpenUpdate, run, ask])

  /**
   * Connections page — one compact status line, the switch, the primary URL,
   * the remaining addresses, then pair state. QR is never part of the list;
   * `q` opens it on demand.
   */
  const connectionsRows = React.useMemo<Row[]>(() => {
    const connections = data?.connections
    if (connections === undefined) return []
    const ts = connections.tailscale
    const reach = ts.served && connections.remote.enabled
      ? CONNECTIONS_CATALOG.statusLanTailscale
      : ts.served
        ? CONNECTIONS_CATALOG.statusTailscale
        : connections.remote.enabled ? CONNECTIONS_CATALOG.statusLan : CONNECTIONS_CATALOG.statusLocalOnly
    const primary = [...connections.addresses].filter(address => address.reachable)
      .sort((left, right) => left.rank - right.rank)[0] ?? connections.addresses[0]
    const others = connections.addresses.filter(address => address.url !== primary?.url)
    const rows: Row[] = [
      {
        id: 'conn-status',
        label: 'This device',
        detail: `${reach}${primary === undefined ? '' : ` · ${primary.url}`}`,
        tone: ts.served ? 'success' as const : connections.remote.enabled ? 'warning' as const : undefined,
      },
      {
        id: 'conn-toggle',
        label: connections.remote.enabled
          ? `${CONNECTIONS_CATALOG.remoteConnection}: on`
          : `${CONNECTIONS_CATALOG.remoteConnection}: off`,
        detail: connections.remote.restartRequired
          ? (connections.remote.restarting ? 'restarting…' : 'restart required to apply')
          : 'Enter to change (the Host restarts)',
        tone: connections.remote.enabled ? 'success' as const : undefined,
        activate: () => ask(
          `Turn remote connection ${connections.remote.enabled ? 'off' : 'on'}? The Host restarts to apply the listener change.`,
          () => { run(`Remote connection ${connections.remote.enabled ? 'off' : 'on'}`, () => setConnectionsRemote(!connections.remote.enabled)) },
        ),
      },
    ]
    if (primary !== undefined) rows.push({ id: 'conn-primary', label: 'Primary address', detail: primary.url })
    if (others.length > 0) {
      rows.push({ id: 'conn-addresses', label: 'Other addresses', header: true })
      for (const address of others) {
        rows.push({
          id: `conn-address-${address.url}`,
          label: address.label,
          detail: address.reachable ? address.url : `${address.url} (after restart)`,
          tone: address.reachable ? undefined : 'subtle' as const,
        })
      }
    }
    if (connections.remote.enabled && !ts.served) {
      rows.push({
        id: 'conn-tailscale',
        label: 'Tailscale',
        detail: ts.installed
          ? 'plain HTTP on your network — Tailscale recommended (dsh tailscale serve)'
          : 'not installed — https://tailscale.com/download',
        tone: 'warning' as const,
      })
    }
    return rows
  }, [data?.connections, ask, run])

  /**
   * Pair state for the same page: a pending banner, pair actions, then the
   * compact device rows. Enter opens the row's primary action; `e` renames,
   * `d` denies a pending request, `x` re-keys a paired device.
   */
  const pairingRows = React.useMemo<Row[]>(() => {
    const snapshot = data?.pairings
    if (snapshot === undefined) return []
    const rows: Row[] = [
      { id: 'conn-pairs-header', label: 'Pairing', header: true },
      { id: 'conn-identity', label: snapshot.deviceName, detail: `${snapshot.deviceId.slice(0, 8)} · fp=${shortFingerprint(snapshot.fingerprint)}`, tone: 'subtle' as const },
      {
        id: 'conn-invite',
        label: 'Pair a device',
        detail: 'show a one-time code · Enter',
        activate: () => {
          run('connections-invite', async () => {
            const invite = await createPairInvite()
            setNotice({ text: `Pairing code: ${invite.token} (expires ${new Date(invite.expiresAt).toLocaleTimeString()})`, tone: 'success' })
            // The same full-terminal preview the address QR uses, now for the
            // single-use pairing code.
            setQr({
              value: invite.token,
              title: 'Pairing code',
              detail: `Expires ${new Date(invite.expiresAt).toLocaleTimeString()} · single use`,
            })
            return invite
          })
        },
      },
      {
        id: 'conn-join',
        label: 'Join with code',
        detail: 'paste another device\'s code · Enter',
        activate: () => setEditor({
          title: 'Pairing code',
          value: '',
          commit: (value) => {
            run('connections-join', async () => {
              const join = await joinWithPairCode(value.trim())
              setNotice({ text: `Asked ${join.hostName} (${join.hostFingerprint}); waiting for its confirmation…`, tone: 'warning' })
              return join
            })
          },
        }),
      },
    ]
    if (snapshot.pending.length > 0) {
      rows.push({
        id: 'conn-pending',
        label: `Pending requests (${String(snapshot.pending.length)})`,
        detail: 'enter accept · d deny',
        tone: 'warning' as const,
      })
      for (const request of snapshot.pending) {
        rows.push({
          id: `conn-pending:${request.requestId}`,
          label: request.deviceName,
          detail: `wants to pair · fp=${shortFingerprint(request.fingerprint)}`,
          tone: 'warning' as const,
          activate: () => {
            run('connections-accept', async () => {
              await acceptPairRequest(request.requestId)
              setNotice({ text: `Accepted ${request.deviceName}.`, tone: 'success' })
            })
          },
          secondary: () => {
            run('connections-deny', async () => {
              await denyPairRequest(request.requestId)
              setNotice({ text: `Denied ${request.deviceName}.`, tone: 'warning' })
            })
          },
        })
      }
    }
    for (const pair of snapshot.pairs) {
      const online = pair.reachability === undefined
        ? pair.lastSeen !== undefined && Date.now() - pair.lastSeen < 10 * 60_000
        : Object.values(pair.reachability).some(Boolean)
      const active = pair.activeTransport ?? pair.endpoints.find(endpoint => pair.reachability?.[endpoint.url] === true) ?? pair.endpoints[0]
      const transport = active === undefined ? CONNECTIONS_CATALOG.transportNone : transportLabel(transportFamilyOf(active))
      const endpointStatus = pair.endpoints.map(endpoint => `${endpoint.kind}:${pair.reachability?.[endpoint.url] === true ? 'up' : pair.reachability?.[endpoint.url] === false ? 'down' : '?'}`).join(' ')
      rows.push({
        id: `conn-pair:${pair.deviceId}`,
        label: pair.name,
        detail: `${online ? CONNECTIONS_CATALOG.online : CONNECTIONS_CATALOG.offline} · ${transport} · access=${pair.exposure === 'answer-only' ? 'answer-only' : 'full'} · debug=${pair.debug === true ? 'on' : 'off'} · fp=${shortFingerprint(pair.fingerprint)} · ${pair.lastSeen === undefined ? 'never seen' : new Date(pair.lastSeen).toLocaleString()}${endpointStatus === '' ? '' : ` · ${endpointStatus}`}`,
        tone: online ? 'success' as const : 'subtle' as const,
        activate: () => {
          ask(`Remove ${pair.name}?`, () => {
            run('connections-remove', async () => {
              await removePairedDevice(pair.deviceId)
              setNotice({ text: `Removed ${pair.name}.`, tone: 'warning' })
            })
          })
        },
        secondary: () => {
          run('connections-rekey', async () => {
            await rekeyPairedDevice(pair.deviceId)
            setNotice({ text: `Re-keyed ${pair.name}.`, tone: 'success' })
          })
        },
      })
    }
    return rows
  }, [data?.pairings, ask, run])

  /**
   * Connections page — selective sync matrix, keys toggle, conflicts, pending
   * deletions, last-sync time, and "Sync now".
   */
  const syncRows = React.useMemo<Row[]>(() => {
    const snapshot = data?.sync
    if (snapshot === undefined) return []
    const categories: Array<{ id: HostSyncCategory; label: string }> = ([
      'providers', 'provider-keys', 'search', 'groups', 'catalog', 'default-model',
      'skills', 'plugins', 'mcp', 'roles', 'councils', 'presets', 'tool-groups', 'permissions', 'settings',
    ] as HostSyncCategory[]).map(id => ({ id, label: SYNC_CATEGORY_LABELS[id] ?? id }))
    const next = (mode: HostSyncMode): HostSyncMode => mode === 'off' ? 'send' : mode === 'send' ? 'receive' : mode === 'receive' ? 'both' : 'off'
    const rows: Row[] = [{ id: 'sync-header', label: 'Selective sync', header: true }]
    for (const pair of snapshot.status.pairs) {
      rows.push({ id: `sync-pair:${pair.deviceId}`, label: `${pair.name} · sync`, header: true })
      for (const category of categories) {
        const mode = pair.modes[category.id]
        const peerMode = pair.peerModes?.[category.id] ?? 'off'
        const flow = pair.effective?.[category.id] ?? 'off'
        rows.push({
          id: `sync-mode:${pair.deviceId}:${category.id}`,
          label: `${category.label}: ${SYNC_MODE_LABELS[mode] ?? mode} · peer ${SYNC_MODE_LABELS[peerMode] ?? peerMode} · ${SYNC_FLOW_LABELS[flow] ?? flow}`,
          detail: 'Enter cycles off → send → receive → both',
          activate: () => {
            run('sync-mode', async () => { await setSyncMode(pair.deviceId, category.id, next(mode)) })
          },
        })
      }
      if (pair.runState !== undefined && !['idle', 'done', 'error', 'cancelled'].includes(pair.runState.phase)) {
        const runState = pair.runState
        rows.push({
          id: `sync-progress:${pair.deviceId}`,
          label: `${runState.phase} · ${String(runState.index)}/${String(runState.total)}${runState.category === undefined ? '' : ` · ${SYNC_CATEGORY_LABELS[runState.category] ?? runState.category}`}`,
          detail: `${String(runState.applied)} applied · ${String(runState.pushed)} pushed · ${String(runState.conflicted)} conflict · ${String(runState.pending)} pending · ${String(runState.blocked)} blocked`,
          tone: 'subtle' as const,
        })
        rows.push({
          id: `sync-cancel:${pair.deviceId}`,
          label: 'Cancel sync',
          detail: 'Stops this pair at the next category boundary',
          activate: () => { run('sync-cancel', async () => { await cancelSyncRun(pair.deviceId) }) },
        })
      }
      rows.push({
        id: `sync-autoapply:${pair.deviceId}`,
        label: `Auto-apply deletions: ${pair.autoApplyDeletions === true ? 'on' : 'off'}`,
        detail: 'Off by default: a peer deletion asks Apply / Keep',
        activate: () => {
          run('sync-autoapply', async () => {
            await setSyncAutoApply(pair.deviceId, pair.autoApplyDeletions !== true)
            setNotice({ text: `Auto-apply deletions ${pair.autoApplyDeletions === true ? 'off' : 'on'} for ${pair.name}.`, tone: 'warning' })
          })
        },
      })
      rows.push({
        id: `sync-keys:${pair.deviceId}`,
        label: `Provider keys: ${pair.withKeys ? 'with keys' : 'without keys'}`,
        detail: pair.withKeys ? 'nested-encrypted with the pair key; OAuth may log the other device out' : 'keys never leave this device',
        activate: () => {
          run('sync-keys', async () => {
            await setSyncKeys(pair.deviceId, !pair.withKeys)
            setNotice({ text: `Keys ${pair.withKeys ? 'off' : 'on'} for ${pair.name}.`, tone: 'warning' })
          })
        },
      })
      rows.push({
        id: `sync-grants:${pair.deviceId}`,
        label: `Standing grants: ${pair.withGrants ? 'with grants' : 'rules only'}`,
        detail: 'Grants never travel by default; approve or deny this pair explicitly',
        activate: () => {
          run('sync-grants', async () => {
            await setSyncGrants(pair.deviceId, !pair.withGrants)
            setNotice({ text: `Standing grants ${pair.withGrants ? 'off' : 'on'} for ${pair.name}.`, tone: 'warning' })
          })
        },
      })
      rows.push({
        id: `sync-now:${pair.deviceId}`,
        label: `Sync now · ${pair.lastSyncAt === undefined ? 'never synced' : new Date(pair.lastSyncAt).toLocaleString()}`,
        detail: `${String(pair.conflicts)} conflict(s) · ${String(pair.pending)} pending deletion(s)`,
        activate: () => {
          run('sync-now', async () => {
            await syncConnectionsNow(pair.deviceId)
            setNotice({ text: `Synced ${pair.name}.`, tone: 'success' })
          })
        },
      })
    }
    if (snapshot.status.pins.length > 0) {
      rows.push({ id: 'sync-pins-header', label: 'Device-local pins', header: true })
      for (const pin of snapshot.status.pins) {
        rows.push({
          id: `sync-pin:${pin.key}`,
          label: `${pin.category} · ${pin.itemId}`,
          detail: 'pinned: never sent or overwritten · Enter unpin',
          tone: 'subtle' as const,
          activate: () => {
            run('sync-unpin', async () => { await unpinSyncItem(pin.category, pin.itemId) })
          },
        })
      }
    }
    if (snapshot.conflicts.length > 0) rows.push({ id: 'sync-conflicts-header', label: 'Conflicts', header: true })
    for (const conflict of snapshot.conflicts) {
      rows.push({
        id: `sync-conflict:${conflict.id}`,
        label: `${conflict.category} · ${conflict.itemId}`,
        detail: 'Enter keep mine · d take theirs',
        tone: 'warning' as const,
        activate: () => {
          run('sync-resolve', async () => { await resolveSyncConflict(conflict.deviceId, conflict.id, 'mine') })
        },
        secondary: () => {
          run('sync-resolve', async () => { await resolveSyncConflict(conflict.deviceId, conflict.id, 'theirs') })
        },
      })
    }
    if (snapshot.pending.length > 0) rows.push({ id: 'sync-pending-header', label: 'Pending deletions', header: true })
    for (const pending of snapshot.pending) {
      rows.push({
        id: `sync-pending:${pending.id}`,
        label: `${pending.category} · ${pending.itemId}`,
        detail: 'Enter apply · d keep (pins the item)',
        tone: 'warning' as const,
        activate: () => {
          run('sync-apply', async () => { await applySyncDeletion(pending.deviceId, pending.id) })
        },
        secondary: () => {
          run('sync-keep', async () => { await keepSyncDeletion(pending.deviceId, pending.id) })
        },
      })
    }
    const log = snapshot.status.log.slice(-10).reverse()
    if (log.length > 0) {
      rows.push({ id: 'sync-log-header', label: 'Sync log (last 10)', header: true })
      for (const [index, entry] of log.entries()) {
        rows.push({
          id: `sync-log:${String(index)}`,
          label: `${new Date(entry.at).toLocaleTimeString()} · ${entry.level}`,
          detail: entry.message,
          tone: 'subtle' as const,
        })
      }
    }
    return rows
  }, [data?.sync])

  const pageRows: readonly Row[] = page === 'permissions' ? permissionRows
    : page === 'roles' ? roleRows
      : page === 'models' ? modelRows
        : page === 'capabilities' ? capabilityRows
          : page === 'tool-groups' ? toolGroupRows
            : page === 'skills' ? skillRows
              : page === 'mcp' ? mcpRows
                : page === 'plugins' ? pluginRows
                  : page === 'theme' ? themeRows
                    : page === 'connections' ? [...connectionsRows, ...pairingRows, ...syncRows]
                    : updateRows

  const selectable = data === undefined ? [] : pageRows.filter(row => row.header !== true)
  const clamped = Math.min(index, Math.max(0, selectable.length - 1))
  const selected = selectable[clamped]

  // Permissions page: ←/→ move the subject rail, ↑/↓ move the detail rows.
  useInput((input, key) => {
    if (qr !== undefined) {
      if (key.escape || input === 'q') setQr(undefined)
      return
    }
    if (helpOpen) {
      if (key.escape || input === '?') setHelpOpen(false)
      return
    }
    if (confirm !== undefined) {
      if (key.return || input === 'y') {
        const action = confirm.action
        setConfirm(undefined)
        action()
      } else if (key.escape || input === 'n' || input === 'q') {
        setConfirm(undefined)
      }
      return
    }
    if (editor !== undefined) {
      if (key.return) {
        const value = editor.value
        setEditor(undefined)
        editor.commit(value)
      } else if (key.escape) {
        setEditor(undefined)
      } else if (key.backspace || key.delete) {
        setEditor(state => state === undefined ? undefined : { ...state, value: state.value.slice(0, -1) })
      } else if (!key.ctrl && !key.meta && input !== '' && !key.return) {
        const typed = input.replace(/\p{Cc}/gu, '')
        if (typed !== '') setEditor(state => state === undefined ? undefined : { ...state, value: state.value + typed })
      }
      return
    }
    if (key.tab) { goPage(key.shift ? -1 : 1); return }
    if (input === '?') { setHelpOpen(true); return }
    if (key.escape) {
      if (page === 'permissions' && detail) { setDetail(false); setIndex(0); return }
      onClose()
      return
    }
    // A page cannot act before its data lands: the default render (for
    // example the theme row's `system`) is not a Host value, and writing it
    // would be a misleading no-op.
    if (data === undefined) return
    if (page === 'connections' && input === 'q') {
      const connections = data.connections
      const primary = connections === undefined
        ? undefined
        : [...connections.addresses].filter(address => address.reachable).sort((left, right) => left.rank - right.rank)[0] ?? connections.addresses[0]
      setQr({
        value: primary?.loginUrl ?? primary?.url ?? '',
        title: 'Scan to connect',
        detail: primary === undefined ? '' : `${primary.label} · ${primary.url}`,
      })
      return
    }
    if (page === 'connections' && input === 'd' && selected?.secondary !== undefined) {
      selected.secondary()
      return
    }
    if (page === 'connections' && input === 'e' && selected !== undefined && selected.id.startsWith('conn-pair:')) {
      const deviceId = selected.id.slice('conn-pair:'.length)
      const pair = data?.pairings?.pairs.find(entry => entry.deviceId === deviceId)
      if (pair !== undefined) {
        setEditor({
          title: 'Device name',
          value: pair.name,
          commit: (value) => {
            if (value.trim() === '') return
            run('connections-rename', async () => { await renamePairedDevice(pair.deviceId, value.trim()) })
          },
        })
      }
      return
    }
    if (page === 'connections' && input === 'a' && selected !== undefined && selected.id.startsWith('conn-pair:')) {
      const deviceId = selected.id.slice('conn-pair:'.length)
      const pair = data?.pairings?.pairs.find(entry => entry.deviceId === deviceId)
      if (pair !== undefined) {
        const next = pair.exposure === 'answer-only' ? 'full' : 'answer-only'
        run('connections-access', async () => { await setPairedDeviceAccess(pair.deviceId, next) })
        setNotice({ text: `${pair.name}: agent access ${next}.`, tone: 'success' })
      }
      return
    }
    if (page === 'connections' && input === 'g' && selected !== undefined && selected.id.startsWith('conn-pair:')) {
      const deviceId = selected.id.slice('conn-pair:'.length)
      const pair = data?.pairings?.pairs.find(entry => entry.deviceId === deviceId)
      if (pair !== undefined) {
        const next = pair.debug !== true
        run('connections-debug', async () => { await setPairedDeviceDebug(pair.deviceId, next) })
        setNotice({ text: `${pair.name}: debug access ${next ? 'on' : 'off'}.`, tone: 'success' })
      }
      return
    }
    if (page === 'permissions' && !detail) {
      if (key.upArrow) {
        const at = subjects.indexOf(currentSubject)
        setSubject(subjects[Math.max(0, at - 1)] ?? 'global')
        setIndex(0)
        return
      }
      if (key.downArrow) {
        const at = subjects.indexOf(currentSubject)
        setSubject(subjects[Math.min(subjects.length - 1, at + 1)] ?? 'global')
        setIndex(0)
        return
      }
      if (key.return || key.rightArrow) { setDetail(true); setIndex(0); return }
    } else {
      if (key.upArrow) { setIndex(Math.max(0, clamped - 1)); return }
      if (key.downArrow) { setIndex(Math.min(Math.max(0, selectable.length - 1), clamped + 1)); return }
      if (key.leftArrow && page === 'permissions') { setDetail(false); setIndex(0); return }
      if (key.return || input === ' ') { selected?.activate?.(); return }
    }
    if (input === 'x') { selected?.secondary?.(); return }
    if (input === 'r') { reload(); return }
    if (input === 'n' && page === 'permissions') {
      setEditor({
        title: 'New bash pattern',
        value: '',
        commit: pattern => {
          if (pattern.trim() === '') return
          mutate(`add bash ${pattern}`, view => {
            const fresh = orchestrationValue(view)
            const base = currentSubject === 'global' ? recordField(fresh, 'permissions') : record(recordField(recordField(fresh, 'permissions'), 'agents')[currentSubject])
            const list = [...(Array.isArray(base['bashPatterns']) ? base['bashPatterns'] : []), { pattern: pattern.trim(), policy: 'ask' }]
            const path = currentSubject === 'global' ? ['permissions', 'bashPatterns'] : ['permissions', 'agents', currentSubject, 'bashPatterns']
            return [{ op: 'set', path, value: list }]
          })
        },
      })
      return
    }
    if (input === 'e' && page === 'roles' && selected !== undefined && selected.id.startsWith('role:')) {
      const roleId = selected.id.slice('role:'.length)
      const entry = record(recordField(orch, 'roles')[roleId])
      const effective = data?.roles.find(role => role.id === roleId)
      setEditor({
        title: `Persona for ${roleId}`,
        value: typeof entry['persona'] === 'string' ? entry['persona'] : effective?.persona ?? '',
        commit: persona => {
          mutate(`persona ${roleId}`, view => {
            const next = persona.trim() === '' ? undefined : persona.trim()
            const base = roleEntry(view, roleId)
            if (next === undefined) delete (base as { persona?: string }).persona
            else base.persona = next
            return [{ op: 'set', path: ['roles', roleId], value: base }]
          })
        },
      })
      return
    }
    if (input === 'm' && page === 'roles' && selected !== undefined && selected.id.startsWith('role:')) {
      const roleId = selected.id.slice('role:'.length)
      // Role/persona cycling only offers routes the model picker would offer:
      // the Host catalogue rules already hid the rest.
      const models = (data?.catalog?.groups ?? []).flatMap(provider =>
        provider.models.filter(model => model.hidden !== true).map(model => ({ provider: provider.id, model: model.id })))
      if (models.length === 0) { setNotice({ text: 'no model catalog from this Host', tone: 'warning' }); return }
      const personas = recordField(orch, 'personas')
      const current = record(personas[roleId])
      const at = models.findIndex(entry => entry.provider === current['provider'] && entry.model === current['model'])
      const next = at < 0 ? undefined : models[(at + 1) % (models.length + 1)]
      mutate(`persona model ${roleId}`, () => [next === undefined ? { op: 'unset', path: ['personas', roleId] } : { op: 'set', path: ['personas', roleId], value: next }])
    }
  })

  const pageIndex = Math.max(0, HOST_SETTINGS_PAGES.findIndex(entry => entry.id === page))
  // Narrow terminals scroll/abbreviate the strip instead of dropping to the
  // active tab alone: the active page and its neighbours stay visible, with
  // ‹/› marking the pages Tab still reaches.
  const tabCells = compactTabStrip(HOST_SETTINGS_PAGES, pageIndex, columns)
  const tabs = tabCells.map(cell => cell.overflow !== undefined
    ? <Text key={cell.id} dimColor>{` ${cell.label} `}</Text>
    : (
      <Box key={cell.id} flexShrink={0} onClick={() => onPage(cell.id as HostSettingsPageId)}>
        <Text color={cell.active ? 'suggestion' : undefined} bold={cell.active}>{` ${cell.label} `}</Text>
      </Box>
    ))
  const tabPosition = ''

  const pageHints: readonly KeyHint[] = confirm !== undefined
    ? [{ keys: 'Enter/y', label: 'confirm' }, { keys: 'Esc/n', label: 'cancel' }]
    : editor !== undefined
      ? [{ keys: 'Enter', label: 'save' }, { keys: 'Esc', label: 'cancel' }]
      : page === 'connections'
        ? [
          { keys: '↑/↓', label: 'move' }, { keys: 'Enter', label: 'act' }, { keys: 'x', label: 'second action' },
          { keys: 'e', label: 'rename' }, { keys: 'd', label: 'deny' }, { keys: 'q', label: 'QR' },
          { keys: 'r', label: 'reload' }, { keys: 'Tab', label: 'page' }, { keys: '?', label: 'keys' },
          { keys: 'Esc', label: 'close' },
        ]
      : page === 'permissions' && !detail
        ? [
          { keys: '↑/↓', label: 'subject' }, { keys: 'Enter', label: 'detail' }, { keys: 'n', label: 'new bash pattern' },
          { keys: 'Tab', label: 'page' }, { keys: '?', label: 'keys' }, { keys: 'Esc', label: 'close' },
        ]
        : [
          { keys: '↑/↓', label: 'move' }, { keys: 'Enter', label: 'act' }, { keys: 'x', label: 'second action' },
          { keys: 'n', label: page === 'permissions' && detail ? 'new bash pattern' : '—' },
          { keys: 'r', label: 'reload' }, { keys: 'Tab', label: 'page' }, { keys: '?', label: 'keys' },
          { keys: 'Esc', label: page === 'permissions' && detail ? 'back' : 'close' },
        ].filter(hint => hint.label !== '—')

  const body = () => {
    if (qr !== undefined) return <ConnectionsQrOverlay {...qr} columns={columns} rows={terminalRows} onClose={() => setQr(undefined)} />
    if (helpOpen) return <KeyHelpOverlay title={HOST_SETTINGS_PAGES.find(entry => entry.id === page)?.label ?? page} page={page} hints={pageHints} />
    if (loading && data === undefined) return <Text dimColor>Loading Host settings…</Text>
    if (page === 'permissions' && !detail) {
      return (
        <Box flexDirection="column">
          <Text dimColor>Subjects (Enter opens the detail pane)</Text>
          {['global', ...subjects.filter(id => id !== 'global')].map(id => (
            <Box key={id} height={1}>
              <Text color={id === currentSubject ? 'suggestion' : undefined} bold={id === currentSubject}>
                {id === currentSubject ? '❯ ' : '  '}{id}
                <Text dimColor>{id === 'global' ? ' · Global policy' : ' · per-role override'}</Text>
              </Text>
            </Box>
          ))}
        </Box>
      )
    }
    const pageErrors = (data?.errors ?? []).filter(error =>
      (page === 'update' || !/updateCheck/u.test(error))
      && (page === 'connections' || !/connections|remoteConnection/u.test(error)))
    if (data !== undefined && pageErrors.length > 0 && pageRows.length === 0) {
      return (
        <Box flexDirection="column">
          {pageErrors.map(error => <Text key={error} color="error">{`not available from this Host: ${error}`}</Text>)}
        </Box>
      )
    }
    if (pageRows.length === 0) {
      return <Text dimColor>{page === 'mcp' ? 'No MCP servers are configured in this Host.' : 'Nothing to show on this page.'}</Text>
    }
    const maxRows = Math.max(3, terminalRows - 7)
    const first = Math.max(0, Math.min(clamped - Math.floor(maxRows / 2), pageRows.length - maxRows))
    return (
      <Box flexDirection="column">
        {pageRows.slice(first, first + maxRows).map(row => (
          <RowLine key={row.id} row={row} selected={row.header !== true && row.id === selected?.id} width={columns} />
        ))}
      </Box>
    )
  }

  const help = confirm !== undefined
    ? 'Enter/y confirm · Esc/n cancel'
    : editor !== undefined
    ? `Type ${editor.title.toLowerCase()} · Enter save · Esc cancel`
    : fitKeyHints(pageHints, columns)

  return (
    <Box flexDirection="column" width={columns} height={terminalRows}>
      <Box height={1}>
        <Text bold>Host settings</Text>
        <Text dimColor>{` › ${page}`}</Text>
        <Box flexGrow={1} />
        {busy && <Text color="warning">saving </Text>}
      </Box>
      <Box height={1} flexShrink={0} overflow="hidden">{tabs}{tabPosition === '' ? null : <Text dimColor>{tabPosition}</Text>}</Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden">{body()}</Box>
      <Box height={1} flexShrink={0}>
        {confirm !== undefined
          ? <Text color="warning">{`Confirm: ${confirm.text}`}</Text>
          : editor !== undefined
          ? <Text color="suggestion">{`${editor.title}: ${editor.value}█`}</Text>
          : <Text color={notice?.tone === 'error' ? 'error' : notice?.tone === 'success' ? 'success' : 'warning'}>
              {notice === undefined ? ' ' : notice.text}
            </Text>}
      </Box>
      <Divider bleed />
      <Box height={1}>
        <Text dimColor italic>{truncateWidth(help, Math.max(1, columns - 1))}</Text>
      </Box>
    </Box>
  )
}

/** A fresh `roles.<id>` entry from the live settings, preserving siblings. */
function roleEntry(view: SettingsNamespaceView, id: string): Record<string, unknown> & { persona?: string } {
  const roles = recordField(orchestrationValue(view), 'roles')
  return { ...record(roles[id]) }
}
