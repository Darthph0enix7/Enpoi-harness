/**
 * Settings → Jarvis. Renders only while the `enpoi-jarvis` host plugin is
 * enabled (jarvis-tab.ts probes `enpoiJarvis.status` and registers the
 * settings.section entry). Every action calls the `enpoiJarvis.*` Remote
 * namespace, so the UI, agents and the CLI drive the same backend methods.
 */
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  jarvisRpc,
  JarvisSettingsStore,
  type JarvisCredentialRef,
  type JarvisMemoryFact,
  type JarvisMemoryStatus,
  type JarvisMcpServer,
  type JarvisPathOp,
  type JarvisSettingsView,
  type JarvisSeatGroupsView,
  type JarvisSkillSummary,
  type JarvisSkillView,
  type JarvisStatusView,
  type JarvisToolDetail,
  type JarvisToolView,
} from './jarvis-api.ts'
import css from './JarvisSettings.module.css'

type JarvisT = PropsLocale<'settings.jarvis'>['t']

/** Props accepted by the Jarvis settings section. */
export type JarvisSettingsProps = PropsLocale<'settings.jarvis'> & {
  /** Optional injected store (tests). */
  store?: JarvisSettingsStore
}

type TabId = 'settings' | 'mcp' | 'skills' | 'tools' | 'memory'

function textAt(value: Record<string, unknown>, path: readonly string[]): unknown {
  let current: unknown = value
  for (const part of path) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function bool(value: unknown): boolean {
  return value === true
}

function listText(value: unknown): string {
  return Array.isArray(value) ? value.map(String).join(', ') : ''
}

function parseList(text: string): string[] {
  return text.split(',').map(part => part.trim()).filter(part => part !== '')
}

function TextField({ label, value, onCommit, hint, multiline, placeholder, listId }: {
  label: string
  value: string
  onCommit: (value: string) => void
  hint?: string
  multiline?: boolean
  placeholder?: string
  listId?: string
}) {
  const [draft, setDraft] = useState(value)
  const focused = useRef(false)
  useEffect(() => {
    if (!focused.current) setDraft(value)
  }, [value])
  const commit = (): void => {
    focused.current = false
    if (draft !== value) onCommit(draft)
  }
  return (
    <label className={css.field}>
      <span className={css.fieldLabel}>{label}</span>
      {multiline
        ? <textarea
          className={css.textarea}
          value={draft}
          placeholder={placeholder}
          onFocus={() => { focused.current = true }}
          onChange={(event) => { setDraft(event.target.value) }}
          onBlur={commit}
        />
        : <input
          className={css.input}
          value={draft}
          placeholder={placeholder}
          list={listId}
          onFocus={() => { focused.current = true }}
          onChange={(event) => { setDraft(event.target.value) }}
          onBlur={commit}
          onKeyDown={(event) => { if (event.key === 'Enter') (event.target as HTMLInputElement).blur() }}
        />}
      {hint !== undefined && <span className={css.hint}>{hint}</span>}
    </label>
  )
}

function NumberField({ label, value, onCommit }: { label: string; value: number; onCommit: (value: number) => void }) {
  const [draft, setDraft] = useState(String(value))
  const focused = useRef(false)
  useEffect(() => { if (!focused.current) setDraft(String(value)) }, [value])
  const commit = (): void => {
    focused.current = false
    const parsed = Number(draft)
    if (Number.isFinite(parsed) && parsed !== value) onCommit(parsed)
    else setDraft(String(value))
  }
  return (
    <label className={css.field}>
      <span className={css.fieldLabel}>{label}</span>
      <input
        className={css.input}
        type="number"
        value={draft}
        onFocus={() => { focused.current = true }}
        onChange={(event) => { setDraft(event.target.value) }}
        onBlur={commit}
        onKeyDown={(event) => { if (event.key === 'Enter') (event.target as HTMLInputElement).blur() }}
      />
    </label>
  )
}

function BoolField({ label, value, onCommit }: { label: string; value: boolean; onCommit: (value: boolean) => void }) {
  return (
    <label className={css.checkRow}>
      <input type="checkbox" checked={value} onChange={(event) => { onCommit(event.target.checked) }} />
      <span>{label}</span>
    </label>
  )
}

function JsonField({ label, value, onCommit, hint }: { label: string; value: unknown; onCommit: (value: unknown) => void; hint?: string }) {
  const [draft, setDraft] = useState(JSON.stringify(value ?? {}, null, 2))
  const [error, setError] = useState(false)
  const focused = useRef(false)
  useEffect(() => { if (!focused.current) setDraft(JSON.stringify(value ?? {}, null, 2)) }, [value])
  const commit = (): void => {
    focused.current = false
    try {
      const parsed: unknown = JSON.parse(draft)
      setError(false)
      if (JSON.stringify(parsed) !== JSON.stringify(value)) onCommit(parsed)
    } catch {
      setError(true)
    }
  }
  return (
    <label className={css.field}>
      <span className={css.fieldLabel}>{label}</span>
      <textarea
        className={error ? `${css.textarea} ${css.inputError}` : css.textarea}
        value={draft}
        onFocus={() => { focused.current = true }}
        onChange={(event) => { setDraft(event.target.value) }}
        onBlur={commit}
      />
      {hint !== undefined && <span className={css.hint}>{hint}</span>}
    </label>
  )
}

/** Status chip for an MCP server mount state. */
function McpBadge({ server, t }: { server: JarvisMcpServer; t: JarvisT }) {
  const state = server.enabled ? server.status.state : 'disabled'
  const good = state === 'connected'
  const bad = state === 'failed' || state === 'reconnecting' || state.startsWith('waiting')
  const label = good ? t('stConnected') : bad ? t('stFailed') : state === 'disabled' ? t('stDisabled') : t('stConnecting')
  return (
    <span className={good ? `${css.badge} ${css.badgeOk}` : bad ? `${css.badge} ${css.badgeBad}` : css.badge}>
      <span className={good ? `${css.dot} ${css.dotOk}` : bad ? `${css.dot} ${css.dotBad}` : css.dot} />
      {label}
      {typeof server.status.toolCount === 'number' && ` · ${t('mcpToolCount', { count: String(server.status.toolCount) })}`}
      {server.status.lastError !== undefined && ` · ${server.status.lastError}`}
    </span>
  )
}

/** The Settings → Jarvis section body. */
export function JarvisSettings({ t, store: injectedStore }: JarvisSettingsProps) {
  const [store] = useState(() => injectedStore ?? new JarvisSettingsStore())
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [tab, setTab] = useState<TabId>('settings')

  const [status, setStatus] = useState<JarvisStatusView | undefined>()
  const [seatGroups, setSeatGroups] = useState<JarvisSeatGroupsView | undefined>()
  const [statusError, setStatusError] = useState<string | null>(null)
  const [credentialRefs, setCredentialRefs] = useState<JarvisCredentialRef[]>([])
  const [servers, setServers] = useState<JarvisMcpServer[]>([])
  const [skills, setSkills] = useState<JarvisSkillSummary[]>([])
  const [tools, setTools] = useState<JarvisToolView[]>([])
  const [toolErrors, setToolErrors] = useState<string[]>([])
  const [memoryStatus, setMemoryStatus] = useState<JarvisMemoryStatus | undefined>()
  const [facts, setFacts] = useState<JarvisMemoryFact[]>([])
  const [message, setMessage] = useState<string | null>(null)
  const [memoryQuery, setMemoryQuery] = useState('')
  const [skillView, setSkillView] = useState<JarvisSkillView | undefined>()
  const [toolDetail, setToolDetail] = useState<JarvisToolDetail | undefined>()
  const listId = useId()

  const loadStatus = async (): Promise<void> => {
    const res = await jarvisRpc<JarvisStatusView>('status')
    if (res.ok) { setStatus(res.value); setStatusError(null) }
    else setStatusError(res.error)
  }
  const loadSeatGroups = async (): Promise<void> => {
    const res = await jarvisRpc<{ ok: boolean; view?: JarvisSeatGroupsView; reason?: string }>('seatGroups')
    if (res.ok && res.value?.ok === true && res.value.view !== undefined) setSeatGroups(res.value.view)
  }
  const toggleSeatGroup = async (group: string, enabled: boolean): Promise<void> => {
    const res = await jarvisRpc<{ ok: boolean; view?: JarvisSeatGroupsView; reason?: string }>('seatGroupsSet', { request: { group, enabled } })
    if (res.ok && res.value?.ok === true && res.value.view !== undefined) setSeatGroups(res.value.view)
    else setMessage(res.ok ? (res.value.reason ?? t('saveFailed')) : res.error)
  }
  const loadServers = async (): Promise<void> => {
    const res = await jarvisRpc<{ ok: boolean; servers?: JarvisMcpServer[]; reason?: string }>('mcpServersList')
    if (res.ok && res.value?.ok === true) setServers(res.value.servers ?? [])
    else if (!res.ok) setMessage(res.error)
  }
  const loadSkills = async (): Promise<void> => {
    const res = await jarvisRpc<{ ok: boolean; skills?: JarvisSkillSummary[]; reason?: string }>('skillsList')
    if (res.ok && res.value?.ok === true) setSkills(res.value.skills ?? [])
  }
  const loadTools = async (): Promise<void> => {
    const res = await jarvisRpc<{ ok: boolean; tools?: JarvisToolView[]; errors?: string[] }>('toolsList')
    if (res.ok && res.value?.ok === true) { setTools(res.value.tools ?? []); setToolErrors(res.value.errors ?? []) }
  }
  const loadMemory = async (query = memoryQuery): Promise<void> => {
    const [stats, search] = await Promise.all([
      jarvisRpc<JarvisMemoryStatus>('memoryStatus'),
      jarvisRpc<{ ok: boolean; facts?: JarvisMemoryFact[]; reason?: string }>('memorySearch', { request: { query, limit: 25 } }),
    ])
    if (stats.ok) setMemoryStatus(stats.value)
    if (search.ok && search.value?.ok === true) setFacts(search.value.facts ?? [])
  }

  useEffect(() => {
    void store.load()
    if (injectedStore === undefined) return () => { store.dispose() }
    return undefined
  }, [store, injectedStore])

  useEffect(() => {
    void loadStatus()
    void loadSeatGroups()
    void jarvisRpc<{ ok: boolean; refs?: JarvisCredentialRef[] }>('credentialRefs').then((res) => {
      if (res.ok && res.value?.ok === true) setCredentialRefs(res.value.refs ?? [])
    })
    const timer = setInterval(() => { void loadStatus() }, 5000)
    return () => { clearInterval(timer) }
  }, [])

  useEffect(() => {
    if (tab === 'mcp') void loadServers()
    else if (tab === 'skills') void loadSkills()
    else if (tab === 'tools') void loadTools()
    else if (tab === 'memory') void loadMemory('')
  }, [tab])

  const view: JarvisSettingsView | undefined = snapshot.view
  const value = view?.value ?? {}
  const edit = (ops: JarvisPathOp[]): void => {
    store.edit(ops)
    void loadStatus()
  }
  const setPath = (path: string[], next: unknown): void => { edit([{ op: 'set', path, value: next }]) }

  // MCP server form state.
  const [mcpForm, setMcpForm] = useState<{
    open: boolean
    originalName: string | null
    name: string
    url: string
    command: string
    args: string
    enabled: boolean
    headers: { key: string; ref: string }[]
  }>({ open: false, originalName: null, name: '', url: '', command: '', args: '', enabled: true, headers: [] })
  // Skills create form.
  const setMcp = (patch: Partial<typeof mcpForm>): void => { setMcpForm(previous => ({ ...previous, ...patch })) }
  const updateHeader = (index: number, patch: Partial<{ key: string; ref: string }>): void => {
    setMcpForm(previous => ({ ...previous, headers: previous.headers.map((row, i) => i === index ? { ...row, ...patch } : row) }))
  }
  const removeHeader = (index: number): void => {
    setMcpForm(previous => ({ ...previous, headers: previous.headers.filter((_, i) => i !== index) }))
  }
  const addHeader = (): void => {
    setMcpForm(previous => ({ ...previous, headers: [...previous.headers, { key: 'authorization', ref: '' }] }))
  }
  const setSkill = (patch: Partial<typeof skillForm>): void => { setSkillForm(previous => ({ ...previous, ...patch })) }
  const [skillForm, setSkillForm] = useState({ name: '', description: '', content: '' })
  // Tools create form.
  const [toolForm, setToolForm] = useState({ id: '', name: '', description: '', command: '', args: '', params: '{}', timeoutMs: '60000', scriptName: '', script: '' })
  const setTool = (patch: Partial<typeof toolForm>): void => { setToolForm(previous => ({ ...previous, ...patch })) }

  const openAddServer = (): void => {
    setMcpForm({ open: true, originalName: null, name: '', url: '', command: '', args: '', enabled: true, headers: [] })
  }
  const openEditServer = (server: JarvisMcpServer): void => {
    setMcpForm({
      open: true, originalName: server.name, name: server.name, url: server.url, command: server.command,
      args: server.args.join('\n'), enabled: server.enabled,
      headers: Object.entries(server.headers ?? {}).map(([key, ref]) => ({ key, ref })),
    })
  }
  const saveMcp = async (): Promise<void> => {
    const headers: Record<string, string> = {}
    for (const row of mcpForm.headers) if (row.key.trim() !== '' && row.ref.trim() !== '') headers[row.key.trim()] = row.ref.trim()
    const server = {
      name: mcpForm.name.trim(),
      url: mcpForm.url.trim(),
      command: mcpForm.command.trim(),
      args: mcpForm.args.split('\n').map(line => line.trim()).filter(line => line !== ''),
      headers,
      enabled: mcpForm.enabled,
    }
    // Optimistic list update; a rejected write surfaces an error and the
    // next list read reconciles (no revert of the operator's draft).
    setServers((previous) => {
      const exists = previous.some(row => row.name === (mcpForm.originalName ?? server.name))
      return exists
        ? previous.map(row => row.name === (mcpForm.originalName ?? server.name) ? { ...row, ...server, status: row.status } : row)
        : [...previous, { ...server, status: { state: server.enabled ? 'connecting' : 'disabled' } }]
    })
    setMcpForm({ open: false, originalName: null, name: '', url: '', command: '', args: '', enabled: true, headers: [] })
    const request = { server, ...(mcpForm.originalName !== null ? { originalName: mcpForm.originalName } : {}) }
    const res = await jarvisRpc<{ ok: boolean; servers?: JarvisMcpServer[]; reason?: string }>('mcpServersSave', { request })
    if (res.ok && res.value?.ok === true) setServers(res.value.servers ?? [])
    else setMessage(res.ok ? (res.value.reason ?? t('saveFailed')) : res.error)
    void loadStatus()
  }
  const removeMcp = async (name: string): Promise<void> => {
    setServers(previous => previous.filter(row => row.name !== name))
    const res = await jarvisRpc<{ ok: boolean; servers?: JarvisMcpServer[]; reason?: string }>('mcpServersRemove', { request: { name } })
    if (res.ok && res.value?.ok === true) setServers(res.value.servers ?? [])
    else setMessage(res.ok ? (res.value.reason ?? t('saveFailed')) : res.error)
    void loadStatus()
  }
  const toggleMcp = async (server: JarvisMcpServer, enabled: boolean): Promise<void> => {
    setServers(previous => previous.map(row => row.name === server.name ? { ...row, enabled, status: { ...row.status, state: enabled ? 'connecting' : 'disabled' } } : row))
    const res = await jarvisRpc<{ ok: boolean; servers?: JarvisMcpServer[]; reason?: string }>('mcpServersSetEnabled', { request: { name: server.name, enabled } })
    if (res.ok && res.value?.ok === true) setServers(res.value.servers ?? [])
    else setMessage(res.ok ? (res.value.reason ?? t('saveFailed')) : res.error)
    void loadStatus()
  }
  const createSkill = async (): Promise<void> => {
    const res = await jarvisRpc<{ ok: boolean; skill?: JarvisSkillView; reason?: string }>('skillsCreate', {
      request: { name: skillForm.name.trim(), description: skillForm.description.trim(), content: skillForm.content },
    })
    if (res.ok && res.value?.ok === true) {
      setSkillForm({ name: '', description: '', content: '' })
      await loadSkills()
    } else setMessage(res.ok ? (res.value.reason ?? t('saveFailed')) : res.error)
  }
  const deleteSkill = async (name: string): Promise<void> => {
    const res = await jarvisRpc<{ ok: boolean; reason?: string }>('skillsDelete', { name })
    if (res.ok && res.value?.ok === true) { setSkills(previous => previous.filter(row => row.name !== name)); setSkillView(undefined) }
    else setMessage(res.ok ? (res.value.reason ?? t('saveFailed')) : res.error)
  }
  const viewSkill = async (name: string): Promise<void> => {
    const res = await jarvisRpc<{ ok: boolean; skill?: JarvisSkillView; reason?: string }>('skillsRead', { name })
    if (res.ok && res.value?.ok === true) setSkillView(res.value.skill)
    else setMessage(res.ok ? (res.value.reason ?? t('errLoad')) : res.error)
  }
  const createTool = async (): Promise<void> => {
    let params: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(toolForm.params || '{}')
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) params = parsed as Record<string, unknown>
    } catch {
      setMessage(t('hintJson'))
      return
    }
    const request = {
      id: toolForm.id.trim(),
      ...toolForm.name.trim() === '' ? {} : { name: toolForm.name.trim() },
      description: toolForm.description.trim(),
      command: toolForm.command.trim(),
      args: toolForm.args.split('\n').map(line => line.trim()).filter(line => line !== ''),
      params,
      timeoutMs: Number(toolForm.timeoutMs) > 0 ? Number(toolForm.timeoutMs) : undefined,
      ...toolForm.scriptName.trim() === '' ? {} : { scriptName: toolForm.scriptName.trim() },
      ...toolForm.scriptName.trim() === '' ? {} : { script: toolForm.script },
    }
    const res = await jarvisRpc<{ ok: boolean; tool?: JarvisToolView; reason?: string }>('toolsCreate', { request })
    if (res.ok && res.value?.ok === true) {
      setToolForm({ id: '', name: '', description: '', command: '', args: '', params: '{}', timeoutMs: '60000', scriptName: '', script: '' })
      await loadTools()
    } else setMessage(res.ok ? (res.value.reason ?? t('saveFailed')) : res.error)
  }
  const removeTool = async (id: string): Promise<void> => {
    setTools(previous => previous.filter(row => row.id !== id))
    const res = await jarvisRpc<{ ok: boolean; reason?: string }>('toolsRemove', { id })
    if (!(res.ok && res.value?.ok === true)) setMessage(res.ok ? (res.value.reason ?? t('saveFailed')) : res.error)
    else setToolDetail(undefined)
  }
  const viewTool = async (id: string): Promise<void> => {
    const res = await jarvisRpc<{ ok: boolean; detail?: JarvisToolDetail; reason?: string }>('toolsRead', { id })
    if (res.ok && res.value?.ok === true) setToolDetail(res.value.detail)
    else setMessage(res.ok ? (res.value.reason ?? t('errLoad')) : res.error)
  }
  const rescindFact = async (factId: string): Promise<void> => {
    setFacts(previous => previous.filter(fact => fact.id !== factId))
    const res = await jarvisRpc<{ ok: boolean; reason?: string }>('memoryRescind', { request: { factId } })
    if (!(res.ok && res.value?.ok === true)) setMessage(res.ok ? (res.value.reason ?? t('saveFailed')) : res.error)
    else void loadMemory(memoryQuery)
  }

  const errorLine = snapshot.error ?? statusError
  return (
    <div className={css.container}>
      <datalist id={listId}>
        {credentialRefs.map(row => <option key={row.ref} value={row.ref} />)}
      </datalist>

      <section className={css.card} aria-label={t('statusTitle')}>
        <div className={css.cardHead}>
          <h3 className={css.sectionTitle}>{t('statusTitle')}</h3>
          <button type="button" className={css.button} onClick={() => { void loadStatus() }}>{t('stRefresh')}</button>
        </div>
        {status !== undefined && (
          <div className={css.statusGrid}>
            <div className={css.statusItem}><span className={css.statusLabel}>{t('stOrchestrator')}</span><span>{status.orchestrator.state}{status.orchestrator.sessionId !== '' ? ` · ${status.orchestrator.sessionId}` : ''}</span></div>
            <div className={css.statusItem}><span className={css.statusLabel}>{t('stQueue')}</span><span>{status.queue.running.length} {t('stRunning')} · {status.queue.queued.length} {t('stQueued')}</span></div>
            <div className={css.statusItem}><span className={css.statusLabel}>{t('stAsks')}</span><span>{status.openAsks.length === 0 ? t('stNone') : String(status.openAsks.length)}</span></div>
            <div className={css.statusItem}><span className={css.statusLabel}>{t('stLastError')}</span><span className={status.lastError === null ? '' : css.badText}>{status.lastError ?? t('stNone')}</span></div>
            <div className={css.statusItem}>
              <span className={css.statusLabel}>{t('stHub')}</span>
              <span className={css.badge}>
                <span className={status.hub.state === 'connected' ? `${css.dot} ${css.dotOk}` : status.hub.state === 'failed' ? `${css.dot} ${css.dotBad}` : css.dot} />
                {status.hub.state === 'connected' ? t('stConnected') : status.hub.state === 'failed' ? t('stFailed') : t('stConnecting')}
                {typeof status.hub.toolCount === 'number' && ` · ${t('mcpToolCount', { count: String(status.hub.toolCount) })}`}
              </span>
              <span className={css.hint}>{status.hub.configured ? t('stHubConfigured') : t('stHubMissing')} · {status.hub.url}</span>
            </div>
            <div className={css.statusItem}><span className={css.statusLabel}>{t('stPreset')}</span><span className={status.preset.ok ? '' : css.badText}>{status.preset.ok ? 'OK' : (status.preset.error ?? 'failed')}</span></div>
            <div className={css.statusItem}><span className={css.statusLabel}>{t('stPort')}</span><span>{status.port === null ? t('stNone') : String(status.port)}</span></div>
          </div>
        )}
      </section>

      <nav className={css.tabs} aria-label={t('nav')}>
        {(['settings', 'mcp', 'skills', 'tools', 'memory'] as const).map(id => (
          <button
            key={id}
            type="button"
            className={tab === id ? `${css.tab} ${css.tabActive}` : css.tab}
            aria-pressed={tab === id}
            onClick={() => { setTab(id); setMessage(null) }}
          >
            {id === 'settings' ? t('tabSettings') : id === 'mcp' ? t('tabMcp') : id === 'skills' ? t('tabSkills') : id === 'tools' ? t('tabTools') : t('tabMemory')}
          </button>
        ))}
      </nav>

      {errorLine !== null && <p className={css.error} role="alert">{errorLine}</p>}
      {message !== null && <p className={css.error} role="alert">{message}</p>}

      {tab === 'settings' && (
        snapshot.status === 'loading' && view === undefined
          ? <p className={css.hint}>{t('loading')}</p>
          : view === undefined
            ? <p className={css.hint}>{t('unavailable')}</p>
            : (
              <section className={css.panel}>
                <h4 className={css.sectionTitle}>{t('secConnection')}</h4>
                <div className={css.grid}>
                  <BoolField label={t('lblEnabled')} value={bool(textAt(value, ['enabled']))} onCommit={(next) => { setPath(['enabled'], next) }} />
                  <TextField label={t('lblWorkdir')} value={str(textAt(value, ['workdir']))} onCommit={(next) => { setPath(['workdir'], next) }} />
                  <TextField label={t('lblHubUrl')} value={str(textAt(value, ['hub', 'url']))} onCommit={(next) => { setPath(['hub', 'url'], next) }} />
                  <TextField label={t('lblHubCredential')} value={str(textAt(value, ['hub', 'credential']))} onCommit={(next) => { setPath(['hub', 'credential'], next) }} listId={listId} />
                  <TextField label={t('lblHubMcpUrl')} value={str(textAt(value, ['hub', 'mcpUrl']))} onCommit={(next) => { setPath(['hub', 'mcpUrl'], next) }} />
                  <NumberField label={t('lblListenPort')} value={num(textAt(value, ['listen', 'port']))} onCommit={(next) => { setPath(['listen', 'port'], next) }} />
                  <TextField label={t('lblBrowserUrl')} value={str(textAt(value, ['browser', 'url']))} onCommit={(next) => { setPath(['browser', 'url'], next) }} />
                </div>

                <h4 className={css.sectionTitle}>{t('secRoutes')}</h4>
                <div className={css.grid}>
                  <TextField label={t('lblOrchestratorRoute')} value={str(textAt(value, ['orchestrator', 'route']))} onCommit={(next) => { setPath(['orchestrator', 'route'], next) }} />
                  <TextField label={t('lblSubagentRoute')} value={str(textAt(value, ['subagents', 'route']))} onCommit={(next) => { setPath(['subagents', 'route'], next) }} />
                  <JsonField label={t('lblRoleRoutes')} value={textAt(value, ['subagents', 'roles']) ?? {}} onCommit={(next) => { setPath(['subagents', 'roles'], next) }} hint={t('hintJson')} />
                  <BoolField label={t('lblHubRouteOverride')} value={bool(textAt(value, ['hubRouteOverride']))} onCommit={(next) => { setPath(['hubRouteOverride'], next) }} />
                  <TextField label={t('lblAllowedRoutes')} value={listText(textAt(value, ['allowedRoutes']))} onCommit={(next) => { setPath(['allowedRoutes'], parseList(next)) }} hint={t('hintComma')} />
                </div>

                <h4 className={css.sectionTitle}>{t('secLimits')}</h4>
                <div className={css.grid}>
                  <NumberField label={t('lblDefaultTokens')} value={num(textAt(value, ['limits', 'defaultTokens']))} onCommit={(next) => { setPath(['limits', 'defaultTokens'], next) }} />
                  <NumberField label={t('lblDefaultWall')} value={num(textAt(value, ['limits', 'defaultWallMs']))} onCommit={(next) => { setPath(['limits', 'defaultWallMs'], next) }} />
                  <NumberField label={t('lblDefaultTools')} value={num(textAt(value, ['limits', 'defaultToolCalls']))} onCommit={(next) => { setPath(['limits', 'defaultToolCalls'], next) }} />
                  <NumberField label={t('lblMaxTokens')} value={num(textAt(value, ['limits', 'maxTokens']))} onCommit={(next) => { setPath(['limits', 'maxTokens'], next) }} />
                  <NumberField label={t('lblMaxWall')} value={num(textAt(value, ['limits', 'maxWallMs']))} onCommit={(next) => { setPath(['limits', 'maxWallMs'], next) }} />
                  <NumberField label={t('lblMaxTools')} value={num(textAt(value, ['limits', 'maxToolCalls']))} onCommit={(next) => { setPath(['limits', 'maxToolCalls'], next) }} />
                  <NumberField label={t('lblMaxSubagents')} value={num(textAt(value, ['limits', 'maxConcurrentSubagents']), 4)} onCommit={(next) => { setPath(['limits', 'maxConcurrentSubagents'], next) }} />
                  <NumberField label={t('lblAskTimeout')} value={num(textAt(value, ['asks', 'timeoutMs']), 1_800_000)} onCommit={(next) => { setPath(['asks', 'timeoutMs'], next) }} />
                </div>

                <h4 className={css.sectionTitle}>{t('secBehavior')}</h4>
                <div className={css.grid}>
                  <BoolField label={t('lblFullAccess')} value={bool(textAt(value, ['fullAccess']))} onCommit={(next) => { setPath(['fullAccess'], next) }} />
                  <BoolField label={t('lblDebug')} value={bool(textAt(value, ['debug']))} onCommit={(next) => { setPath(['debug'], next) }} />
                  <BoolField label={t('lblHideSessions')} value={bool(textAt(value, ['visibility', 'hideSessions']))} onCommit={(next) => { setPath(['visibility', 'hideSessions'], next) }} />
                  <BoolField label={t('lblResume')} value={bool(textAt(value, ['resume', 'afterRestart']))} onCommit={(next) => { setPath(['resume', 'afterRestart'], next) }} />
                  <NumberField label={t('lblShellTimeout')} value={num(textAt(value, ['guard', 'shellTimeoutMs']), 120_000)} onCommit={(next) => { setPath(['guard', 'shellTimeoutMs'], next) }} />
                  <NumberField label={t('lblMaxShellCalls')} value={num(textAt(value, ['guard', 'maxShellCallsPerJob']), 16)} onCommit={(next) => { setPath(['guard', 'maxShellCallsPerJob'], next) }} />
                  <TextField label={t('lblReadOnlyTools')} value={listText(textAt(value, ['effects', 'readOnlyTools']))} onCommit={(next) => { setPath(['effects', 'readOnlyTools'], parseList(next)) }} hint={t('hintComma')} />
                </div>

                <h4 className={css.sectionTitle}>{t('secMemory')}</h4>
                <div className={css.grid}>
                  <TextField label={t('lblMemoryPath')} value={str(textAt(value, ['memory', 'path']))} onCommit={(next) => { setPath(['memory', 'path'], next) }} />
                  <BoolField label={t('lblSearchOtherStores')} value={bool(textAt(value, ['memory', 'searchOtherStores']))} onCommit={(next) => { setPath(['memory', 'searchOtherStores'], next) }} />
                  <BoolField label={t('lblKeepOnRemove')} value={bool(textAt(value, ['memory', 'keepOnRemove']))} onCommit={(next) => { setPath(['memory', 'keepOnRemove'], next) }} />
                </div>

                <h4 className={css.sectionTitle}>{t('secContent')}</h4>
                <div className={css.grid}>
                  <TextField label={t('lblSkillsDir')} value={str(textAt(value, ['skills', 'dir']))} onCommit={(next) => { setPath(['skills', 'dir'], next) }} />
                  <TextField label={t('lblIncludeSkills')} value={listText(textAt(value, ['skills', 'include']))} onCommit={(next) => { setPath(['skills', 'include'], parseList(next)) }} hint={t('hintComma')} />
                  <TextField label={t('lblToolsDir')} value={str(textAt(value, ['tools', 'dir']))} onCommit={(next) => { setPath(['tools', 'dir'], next) }} />
                  <TextField label={t('lblErrand')} value={str(textAt(value, ['roles', 'errand']))} onCommit={(next) => { setPath(['roles', 'errand'], next) }} multiline />
                  <TextField label={t('lblOrganizer')} value={str(textAt(value, ['roles', 'organizer']))} onCommit={(next) => { setPath(['roles', 'organizer'], next) }} multiline />
                </div>

                <h4 className={css.sectionTitle}>{t('secToolGroups')}</h4>
                <p className={css.hint}>{t('hintToolGroups')}</p>
                {seatGroups === undefined
                  ? <p className={css.hint}>{t('loading')}</p>
                  : (
                    <div className={css.grid}>
                      {seatGroups.groups.map(group => (
                        <label key={group.id} className={css.checkRow} title={group.purpose}>
                          <input
                            type="checkbox"
                            checked={group.on}
                            disabled={!group.enabled}
                            onChange={(event) => { void toggleSeatGroup(group.id, event.target.checked) }}
                          />
                          <span>{group.label} · {group.mode}</span>
                        </label>
                      ))}
                    </div>
                  )}

                <h4 className={css.sectionTitle}>{t('secPrompt')}</h4>
                <TextField label={t('lblPrompt')} value={str(textAt(value, ['prompt']))} onCommit={(next) => { setPath(['prompt'], next) }} multiline hint={t('hintPromptReset')} />
                <div className={css.actions}>
                  <button type="button" className={css.button} onClick={() => { void store.resetPrompt() }}>{t('promptReset')}</button>
                </div>
              </section>
            )
      )}

      {tab === 'mcp' && (
        <section className={css.panel}>
          <div className={css.cardHead}>
            <h4 className={css.sectionTitle}>{t('tabMcp')}</h4>
            <button type="button" className={css.button} onClick={openAddServer}>{t('mcpAdd')}</button>
          </div>
          {servers.length === 0 && <p className={css.hint}>{t('mcpEmpty')}</p>}
          <ul className={css.list}>
            {servers.map(server => (
              <li key={server.name} className={css.listRow}>
                <div className={css.rowMain}>
                  <strong>{server.name}</strong>
                  <span className={css.hint}>{server.url !== '' ? server.url : `${server.command} ${server.args.join(' ')}`}</span>
                  <McpBadge server={server} t={t} />
                </div>
                <div className={css.actions}>
                  <label className={css.checkRow}>
                    <input type="checkbox" checked={server.enabled} onChange={(event) => { void toggleMcp(server, event.target.checked) }} />
                    <span>{t('mcpEnabled')}</span>
                  </label>
                  <button type="button" className={css.button} onClick={() => { openEditServer(server) }}>{t('edit')}</button>
                  <button type="button" className={`${css.button} ${css.buttonDanger}`} onClick={() => { void removeMcp(server.name) }}>{t('remove')}</button>
                </div>
              </li>
            ))}
          </ul>
          {mcpForm.open && (
            <div className={css.form}>
              <h5 className={css.sectionTitle}>{mcpForm.originalName === null ? t('mcpAdd') : t('mcpEdit')}</h5>
              <div className={css.grid}>
                <label className={css.field}><span className={css.fieldLabel}>{t('mcpName')}</span>
                  <input className={css.input} value={mcpForm.name} onChange={(e) => { setMcp({ name: e.target.value }) }} />
                </label>
                <label className={css.field}><span className={css.fieldLabel}>{t('mcpUrl')}</span>
                  <input className={css.input} value={mcpForm.url} onChange={(e) => { setMcp({ url: e.target.value }) }} />
                </label>
                <label className={css.field}><span className={css.fieldLabel}>{t('mcpCommand')}</span>
                  <input className={css.input} value={mcpForm.command} onChange={(e) => { setMcp({ command: e.target.value }) }} />
                </label>
                <label className={css.field}><span className={css.fieldLabel}>{t('mcpArgs')}</span>
                  <textarea className={css.textarea} value={mcpForm.args} onChange={(e) => { setMcp({ args: e.target.value }) }} />
                </label>
                <BoolField label={t('mcpEnabled')} value={mcpForm.enabled} onCommit={(next) => { setMcp({ enabled: next }) }} />
              </div>
              <div className={css.headersBlock}>
                <span className={css.fieldLabel}>{t('mcpHeaders')}</span>
                <p className={css.hint}>{t('mcpHeaderHint')}</p>
                {mcpForm.headers.map((header, index) => (
                  <div key={index} className={css.headerRow}>
                    <input
                      className={css.input}
                      aria-label={`${t('mcpHeaderName')} ${String(index + 1)}`}
                      placeholder={t('mcpHeaderName')}
                      value={header.key}
                      onChange={(event) => { updateHeader(index, { key: event.target.value }) }}
                    />
                    <input
                      className={css.input}
                      aria-label={`${t('mcpHeaderRef')} ${String(index + 1)}`}
                      placeholder={t('mcpHeaderRef')}
                      list={listId}
                      value={header.ref}
                      onChange={(event) => { updateHeader(index, { ref: event.target.value }) }}
                    />
                    <button type="button" className={css.button} onClick={() => { removeHeader(index) }}>{t('remove')}</button>
                  </div>
                ))}
                <button type="button" className={css.button} onClick={addHeader}>{t('add')} {t('mcpHeaders')}</button>
              </div>
              <div className={css.actions}>
                <button type="button" className={css.button} onClick={() => { void saveMcp() }}>{t('save')}</button>
                <button type="button" className={css.button} onClick={() => { setMcp({ open: false }) }}>{t('cancel')}</button>
              </div>
            </div>
          )}
        </section>
      )}

      {tab === 'skills' && (
        <section className={css.panel}>
          <h4 className={css.sectionTitle}>{t('tabSkills')}</h4>
          {skills.length === 0 && <p className={css.hint}>{t('skillEmpty')}</p>}
          <ul className={css.list}>
            {skills.map(skill => (
              <li key={skill.name} className={css.listRow}>
                <div className={css.rowMain}>
                  <strong>{skill.name}</strong>
                  <span className={css.hint}>{skill.description}</span>
                </div>
                <div className={css.actions}>
                  <button type="button" className={css.button} onClick={() => { void viewSkill(skill.name) }}>{t('skillView')}</button>
                  <button type="button" className={`${css.button} ${css.buttonDanger}`} onClick={() => { void deleteSkill(skill.name) }}>{t('skillDelete')}</button>
                </div>
              </li>
            ))}
          </ul>
          {skillView !== undefined && (
            <div className={css.form}>
              <div className={css.cardHead}>
                <strong>{skillView.name}</strong>
                <button type="button" className={css.button} onClick={() => { setSkillView(undefined) }}>{t('close')}</button>
              </div>
              <pre className={css.pre}>{skillView.content}</pre>
            </div>
          )}
          <div className={css.form}>
            <h5 className={css.sectionTitle}>{t('skillCreate')}</h5>
            <div className={css.grid}>
              <label className={css.field}><span className={css.fieldLabel}>{t('skillName')}</span>
                <input className={css.input} value={skillForm.name} onChange={(e) => { setSkill({ name: e.target.value }) }} />
              </label>
              <label className={css.field}><span className={css.fieldLabel}>{t('skillDescription')}</span>
                <input className={css.input} value={skillForm.description}
                  onChange={(e) => { setSkill({ description: e.target.value }) }} />
              </label>
            </div>
            <label className={css.field}><span className={css.fieldLabel}>{t('skillContent')}</span>
              <textarea className={css.textarea} value={skillForm.content} onChange={(e) => { setSkill({ content: e.target.value }) }} />
            </label>
            <div className={css.actions}>
              <button type="button" className={css.button} onClick={() => { void createSkill() }}>{t('skillCreate')}</button>
            </div>
          </div>
        </section>
      )}

      {tab === 'tools' && (
        <section className={css.panel}>
          <h4 className={css.sectionTitle}>{t('tabTools')}</h4>
          {toolErrors.length > 0 && (
            <div className={css.error}>
              <strong>{t('toolErrors')}</strong>
              <ul>{toolErrors.map((error, index) => <li key={index}>{error}</li>)}</ul>
            </div>
          )}
          {tools.length === 0 && toolErrors.length === 0 && <p className={css.hint}>{t('toolEmpty')}</p>}
          <ul className={css.list}>
            {tools.map(tool => (
              <li key={tool.id} className={css.listRow}>
                <div className={css.rowMain}>
                  <strong>{tool.name}</strong>
                  <span className={css.hint}>{tool.description} · {tool.command} {tool.args.join(' ')}</span>
                </div>
                <div className={css.actions}>
                  <button type="button" className={css.button} onClick={() => { void viewTool(tool.id) }}>{t('toolView')}</button>
                  <button type="button" className={`${css.button} ${css.buttonDanger}`} onClick={() => { void removeTool(tool.id) }}>{t('toolRemove')}</button>
                </div>
              </li>
            ))}
          </ul>
          {toolDetail !== undefined && (
            <div className={css.form}>
              <div className={css.cardHead}>
                <strong>{toolDetail.tool.name}</strong>
                <button type="button" className={css.button} onClick={() => { setToolDetail(undefined) }}>{t('close')}</button>
              </div>
              <pre className={css.pre}>{JSON.stringify(toolDetail.tool, null, 2)}</pre>
              {toolDetail.files.length > 0 && <span className={css.fieldLabel}>{t('toolFiles')}</span>}
              {toolDetail.files.map(file => (
                <div key={file.name}>
                  <span className={css.hint}>{file.name} · {file.sizeBytes} B{file.truncated ? ' (truncated)' : ''}</span>
                  <pre className={css.pre}>{file.content}</pre>
                </div>
              ))}
            </div>
          )}
          <div className={css.form}>
            <h5 className={css.sectionTitle}>{t('toolCreate')}</h5>
            <div className={css.grid}>
              <label className={css.field}><span className={css.fieldLabel}>{t('toolId')}</span>
                <input className={css.input} value={toolForm.id} onChange={(e) => { setTool({ id: e.target.value }) }} />
              </label>
              <label className={css.field}><span className={css.fieldLabel}>{t('toolName')}</span>
                <input className={css.input} value={toolForm.name} onChange={(e) => { setTool({ name: e.target.value }) }} />
              </label>
              <label className={css.field}><span className={css.fieldLabel}>{t('toolDescription')}</span>
                <input className={css.input} value={toolForm.description} onChange={(e) => { setTool({ description: e.target.value }) }} />
              </label>
              <label className={css.field}><span className={css.fieldLabel}>{t('toolCommand')}</span>
                <input className={css.input} value={toolForm.command} onChange={(e) => { setTool({ command: e.target.value }) }} />
              </label>
              <label className={css.field}><span className={css.fieldLabel}>{t('toolArgs')}</span>
                <textarea className={css.textarea} value={toolForm.args} onChange={(e) => { setTool({ args: e.target.value }) }} />
              </label>
              <label className={css.field}><span className={css.fieldLabel}>{t('toolParams')}</span>
                <textarea className={css.textarea} value={toolForm.params} onChange={(e) => { setTool({ params: e.target.value }) }} />
              </label>
              <label className={css.field}><span className={css.fieldLabel}>{t('toolTimeout')}</span>
                <input className={css.input} type="number" value={toolForm.timeoutMs} onChange={(e) => { setTool({ timeoutMs: e.target.value }) }} />
              </label>
              <label className={css.field}><span className={css.fieldLabel}>{t('toolScriptName')}</span>
                <input className={css.input} value={toolForm.scriptName} onChange={(e) => { setTool({ scriptName: e.target.value }) }} />
              </label>
            </div>
            <label className={css.field}><span className={css.fieldLabel}>{t('toolScript')}</span>
              <textarea className={css.textarea} value={toolForm.script} onChange={(e) => { setTool({ script: e.target.value }) }} />
            </label>
            <div className={css.actions}>
              <button type="button" className={css.button} onClick={() => { void createTool() }}>{t('toolCreate')}</button>
            </div>
          </div>
        </section>
      )}

      {tab === 'memory' && (
        <section className={css.panel}>
          <h4 className={css.sectionTitle}>{t('tabMemory')}</h4>
          {memoryStatus !== undefined && (
            <div className={css.statusGrid}>
              <div className={css.statusItem}><span className={css.statusLabel}>{t('memPath')}</span><span>{memoryStatus.path}</span></div>
              <div className={css.statusItem}><span className={css.statusLabel}>{t('memSize')}</span><span>{memoryStatus.sizeBytes} B</span></div>
              <div className={css.statusItem}><span className={css.statusLabel}>{t('memFacts')}</span><span>{memoryStatus.facts}</span></div>
              <div className={css.statusItem}><span className={css.statusLabel}>{t('memCodingStore')}</span><span>{memoryStatus.codingStore}</span></div>
            </div>
          )}
          <div className={css.searchRow}>
            <input
              className={css.input}
              placeholder={t('memSearchPlaceholder')}
              aria-label={t('memSearch')}
              value={memoryQuery}
              onChange={(event) => { setMemoryQuery(event.target.value) }}
              onKeyDown={(event) => { if (event.key === 'Enter') void loadMemory(memoryQuery) }}
            />
            <button type="button" className={css.button} onClick={() => { void loadMemory(memoryQuery) }}>{t('memSearch')}</button>
          </div>
          {facts.length === 0 && <p className={css.hint}>{t('memEmpty')}</p>}
          <ul className={css.list}>
            {facts.map(fact => (
              <li key={fact.id} className={css.listRow}>
                <div className={css.rowMain}>
                  <span>{fact.fact}</span>
                  <span className={css.hint}>{fact.id} · {fact.category} · {t('memState')}: {fact.state}</span>
                </div>
                <div className={css.actions}>
                  <button type="button" className={`${css.button} ${css.buttonDanger}`} onClick={() => { void rescindFact(fact.id) }}>{t('memRescind')}</button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
