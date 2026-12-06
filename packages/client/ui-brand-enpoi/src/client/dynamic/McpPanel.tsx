/**
 * McpPanel — the MCP catalog editor on the Dynamic settings page.
 *
 * Rows are exactly the ids `enpoi-orchestration.mcpServers` owns in
 * settings.describe; the host heartbeat in `mcpStatus` supplies the state dot
 * and mount-failure text. A shipped catalog descriptor is only a label for a
 * stored id and never fabricates a row — the panel must not list a server the
 * settings document cannot delete. Enable toggles reuse the shared
 * `toggleCapability` writer (`capabilities.mcp.<id>`),
 * add reuses the shared catalog writer `addMcpServer`, remove prefers the
 * host's atomic `enpoiCapabilities.removeMcpServer` route (one fenced write
 * that also prunes the server's policy rows) and falls back to the shared
 * catalog-only `removeMcpServer` writer when the host exposes no such Remote
 * namespace, and inline edits write the whole `mcpServers.<id>` record
 * through a revision-fenced write with conflict retry. Every gesture lands
 * optimistically at 0ms and rolls back behind a compact error line when the
 * host rejects the write.
 */
import { useEffect, useMemo, useState } from 'react'
import { sameJsonValue } from '@deepseek-ai/dsh-client-store'
import { KNOWN_CAPABILITIES } from '../capability-catalog.ts'
import {
  addMcpServer,
  removeMcpServer,
  refreshMcpStatus,
  toggleCapability,
  type McpServerEntry,
  type McpStatusEntry,
} from '../CapabilitiesBody.tsx'
import css from './McpPanel.module.css'
import type { BrandT } from '../locales.ts'
import { setStatus } from './status.ts'
import { withWriteTimeout } from './write-timeout.ts'

/** One path op inside the enpoi-orchestration namespace. */
interface SettingsPathOp {
  op: 'set' | 'unset'
  path: string[]
  value?: unknown
}

/** The settings.describe view of the enpoi-orchestration namespace (MCP subset). */
interface OrchestrationView {
  revision?: number
  value?: {
    capabilities?: { mcp?: Record<string, boolean> }
    mcpStatus?: Record<string, McpStatusEntry>
    mcpServers?: Record<string, McpServerEntry>
  }
}

/** How many times a fenced write re-reads and retries on conflict. */
const MAX_WRITE_RETRIES = 3

let rpcSeq = 0

/** Unique wire rpcId per request (the gateway echoes it; duplicates race). */
function nextRpcId(prefix: string): string {
  rpcSeq += 1
  return `${prefix}-${rpcSeq}`
}

/** Whether a value is a plain JSON record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether a string is an http(s) URL the mount machinery can dial. */
function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/** Read the enpoi-orchestration namespace through the live gateway. */
async function describeOrchestration(): Promise<OrchestrationView | undefined> {
  try {
    const shared = (globalThis as { __dshSettingsDescribe?: unknown }).__dshSettingsDescribe
    if (typeof shared === 'function') {
      const namespaces = (await (shared as () => Promise<{ namespaces?: readonly unknown[] } | undefined>)())?.namespaces
      return Array.isArray(namespaces)
        ? (namespaces as OrchestrationView[]).find(n => (n as { ns?: string }).ns === 'enpoi-orchestration')
        : undefined
    }
    const res = await fetch('/api/settings.describe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'settings.describe',
        rpcId: nextRpcId('mcp-describe'),
        payload: { args: {} },
      }),
    })
    if (!res.ok) return undefined
    const json = await res.json() as { result?: { ok?: boolean; value?: { namespaces?: OrchestrationView[] } } }
    const namespaces = json?.result?.value?.namespaces
    return Array.isArray(namespaces) ? namespaces.find(n => (n as { ns?: string }).ns === 'enpoi-orchestration') : undefined
  } catch {
    return undefined
  }
}

/** Outcome of one fenced settings write. */
interface MutationOutcome {
  ok: boolean
  conflict: boolean
  reason?: string
}

/** Post one catalog write fenced by the revision read from describe. */
async function postSettingsMutation(ops: SettingsPathOp[], expectedRevision: number | undefined): Promise<MutationOutcome> {
  const args: Record<string, unknown> = { ns: 'enpoi-orchestration', ops }
  if (expectedRevision !== undefined) args.expectedRevision = expectedRevision
  try {
    const res = await fetch('/api/settings.mutate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'settings.mutate',
        rpcId: nextRpcId('mcp-write'),
        payload: { args },
      }),
    })
    if (!res.ok) return { ok: false, conflict: false, reason: `gateway responded ${res.status}` }
    const json = await res.json() as { result?: { ok?: boolean; error?: { code?: string; message?: unknown } } }
    if (json?.result?.ok === true) return { ok: true, conflict: false }
    const message = json?.result?.error?.message
    return {
      ok: false,
      conflict: json?.result?.error?.code === 'settings/conflict',
      ...(typeof message === 'string' && message !== '' ? { reason: message } : {}),
    }
  } catch (err: unknown) {
    return { ok: false, conflict: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

/** The atomic host removal's verdict: `removed` is false when the host stored
 * no catalog entry (a concurrent removal) or has no writable settings service. */
type AtomicRemoval =
  | { ok: true; removed: boolean; rows: number }
  | { ok: false; reason: string }

/**
 * Remove one catalog server through the host's atomic
 * `enpoiCapabilities.removeMcpServer(id)` route. That single revision-fenced
 * write unsets `enpoi-orchestration.mcpServers.<id>` and prunes every policy
 * row the server owned: `permissions.tools['mcp__<server>__*']` plus exact
 * `mcp__<server>__<tool>` rows, at the global tier and under every
 * `permissions.agents[*]` override. A 404 means the running host exposes no
 * such Remote namespace; `undefined` tells the caller to fall back to the
 * catalog-only writer. Any other gateway answer is a real failure and is
 * reported without a fallback.
 * @param id - the `mcpServers` catalog key to remove.
 * @returns the host verdict, or undefined when the route is absent.
 */
async function removeMcpServerAtomic(id: string): Promise<AtomicRemoval | undefined> {
  try {
    const res = await fetch('/api/enpoiCapabilities.removeMcpServer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'enpoiCapabilities.removeMcpServer',
        rpcId: nextRpcId('mcp-atomic-remove'),
        payload: { args: { id } },
      }),
    })
    if (res.status === 404) return undefined
    if (!res.ok) return { ok: false, reason: `gateway responded ${res.status}` }
    const json = await res.json() as {
      result?: {
        ok?: boolean
        value?: { removed?: unknown; rows?: unknown }
        error?: { message?: unknown }
      }
    }
    const result = json?.result
    if (result?.ok !== true) {
      const message = result?.error?.message
      return { ok: false, reason: typeof message === 'string' && message !== '' ? message : 'atomic remove was rejected' }
    }
    return {
      ok: true,
      removed: result.value?.removed === true,
      rows: typeof result.value?.rows === 'number' ? result.value.rows : 0,
    }
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

/** Parse the optional headers textarea into a flat string map (undefined when blank). */
function parseHeadersField(text: string): Record<string, string> | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  const parsed = JSON.parse(trimmed) as unknown
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('headers must be a JSON object')
  }
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string') throw new Error(`header "${key}" must be a string`)
    headers[key] = value
  }
  return headers
}

/** One catalog display row: a known capability id or a stored server. */
interface McpRow {
  id: string
  name: string
  description: string
  known: boolean
}

/** MCP connection state shown by one row's dot. */
interface StatusFace {
  color: string
  glow: string
  title: string
  error?: string
}

/** The MCP catalog editor. */
export function McpPanel({ t }: { t: BrandT }) {
  const [servers, setServers] = useState<Record<string, McpServerEntry> | null>(null)
  const [mcpStatus, setMcpStatus] = useState<Record<string, McpStatusEntry>>({})
  const [caps, setCaps] = useState<Record<string, boolean>>({})
  const [loadError, setLoadError] = useState<string | null>(null)

  const [addOpen, setAddOpen] = useState(false)
  const [addName, setAddName] = useState('')
  const [addUrl, setAddUrl] = useState('')
  const [addApiKeyEnv, setAddApiKeyEnv] = useState('')
  const [addHeaders, setAddHeaders] = useState('')
  const [addBusy, setAddBusy] = useState(false)

  const [editId, setEditId] = useState<string | null>(null)
  const [editUrl, setEditUrl] = useState('')
  const [editApiKeyEnv, setEditApiKeyEnv] = useState('')
  const [editHeaders, setEditHeaders] = useState('')
  const [editBusy, setEditBusy] = useState(false)

  const [confirmRemove, setConfirmRemove] = useState<string | null>(null)

  /** Re-read catalog, heartbeat, and enable flags in one pass. */
  const refresh = async (): Promise<void> => {
    const view = await describeOrchestration()
    if (view === undefined) {
      setLoadError('settings service is unavailable')
      return
    }
    setLoadError(null)
    const value = view.value ?? {}
    const nextServers = isRecord(value.mcpServers) ? value.mcpServers as Record<string, McpServerEntry> : {}
    const nextStatus = isRecord(value.mcpStatus) ? value.mcpStatus as Record<string, McpStatusEntry> : {}
    const nextCaps = isRecord(value.capabilities?.mcp) ? value.capabilities.mcp as Record<string, boolean> : {}
    // The 15 s heartbeat poll usually returns the same maps; keeping the old
    // references when nothing moved stops an idle editor from re-rendering.
    setServers(previous => sameJsonValue(previous, nextServers) ? previous : nextServers)
    setMcpStatus(previous => sameJsonValue(previous, nextStatus) ? previous : nextStatus)
    setCaps(previous => sameJsonValue(previous, nextCaps) ? previous : nextCaps)
  }

  useEffect(() => {
    void refresh()
    // Prime the shared capability catalog too: the shared remove writer only
    // unsets ids its own cache has seen.
    void refreshMcpStatus()
    const interval = window.setInterval(() => { void refresh() }, 15_000)
    return () => { window.clearInterval(interval) }
  }, [])

  /** Apply a write with conflict retry; returns the reason, or null when persisted. */
  const writeFenced = (ops: SettingsPathOp[]): Promise<string | null> => withWriteTimeout((async () => {
    for (let attempt = 0; attempt <= MAX_WRITE_RETRIES; attempt++) {
      const view = await describeOrchestration()
      if (view === undefined) return 'settings service is unavailable'
      const outcome = await postSettingsMutation(ops, view.revision)
      if (outcome.ok) return null
      if (!outcome.conflict) return outcome.reason ?? 'settings write was rejected'
    }
    return 'settings write conflicted repeatedly'
  })(), 'settings write timed out')

  /** Flip one server's capability flag through the shared writer. */
  const onToggle = (id: string, next: boolean): void => {
    setStatus(null)
    const previous = caps
    setCaps(current => ({ ...current, [id]: next }))
    void withWriteTimeout(toggleCapability('mcp', id, next), false).then((accepted) => {
      if (!accepted) {
        setCaps(previous)
        setStatus(`could not ${next ? 'enable' : 'disable'} "${id}"`)
      }
    })
  }

  /** Open the inline editor with the stored record's values. */
  const startEdit = (id: string, entry: McpServerEntry | undefined): void => {
    setStatus(null)
    setConfirmRemove(null)
    setEditId(id)
    setEditUrl(entry?.url ?? '')
    setEditApiKeyEnv(entry?.apiKeyEnv ?? '')
    setEditHeaders(entry?.headers !== undefined ? JSON.stringify(entry.headers) : '')
  }

  /** Persist one inline edit as a whole-record fenced write. */
  const saveEdit = async (id: string): Promise<void> => {
    setStatus(null)
    const url = editUrl.trim()
    if (!isHttpUrl(url)) { setStatus('url must be an http(s) address'); return }
    let headers: Record<string, string> | undefined
    try {
      headers = parseHeadersField(editHeaders)
    } catch (err: unknown) {
      setStatus(err instanceof Error ? err.message : String(err))
      return
    }
    const existing = servers?.[id]
    const entry: McpServerEntry = {
      serverName: id,
      transport: existing?.transport ?? 'streamable-http',
      url,
      ...(editApiKeyEnv.trim() !== '' ? { apiKeyEnv: editApiKeyEnv.trim() } : {}),
      ...(headers !== undefined ? { headers } : {}),
    }
    const previous = servers
    setServers(current => ({ ...(current ?? {}), [id]: entry }))
    setEditBusy(true)
    const reason = await writeFenced([{ op: 'set', path: ['mcpServers', id], value: entry }])
    setEditBusy(false)
    if (reason !== null) {
      setServers(previous)
      setStatus(reason)
      return
    }
    setEditId(null)
    void refreshMcpStatus()
  }

  /** Submit the add form through the shared catalog writer. */
  const submitAdd = async (): Promise<void> => {
    setStatus(null)
    const id = addName.trim()
    const url = addUrl.trim()
    if (id === '') { setStatus('server id is required'); return }
    if (!isHttpUrl(url)) { setStatus('url must be an http(s) address'); return }
    if (servers !== null && servers[id] !== undefined) { setStatus(`server id "${id}" already exists`); return }
    let headers: Record<string, string> | undefined
    try {
      headers = parseHeadersField(addHeaders)
    } catch (err: unknown) {
      setStatus(err instanceof Error ? err.message : String(err))
      return
    }
    const entry: McpServerEntry = {
      serverName: id,
      transport: 'streamable-http',
      url,
      ...(addApiKeyEnv.trim() !== '' ? { apiKeyEnv: addApiKeyEnv.trim() } : {}),
      ...(headers !== undefined ? { headers } : {}),
    }
    const previous = servers
    setServers(current => ({ ...(current ?? {}), [id]: entry }))
    setAddBusy(true)
    const result = await withWriteTimeout(addMcpServer({
      serverName: id,
      url,
      apiKeyEnv: addApiKeyEnv,
      ...(headers !== undefined ? { headers } : {}),
    }), { ok: false, reason: 'settings write timed out' } as const)
    setAddBusy(false)
    if (!result.ok) {
      setServers(previous)
      setStatus(result.reason)
      return
    }
    setAddName('')
    setAddUrl('')
    setAddApiKeyEnv('')
    setAddHeaders('')
    setAddOpen(false)
    void refreshMcpStatus()
  }

  /** Confirm-and-remove one catalog server through the host writers. */
  const submitRemove = async (id: string): Promise<void> => {
    setStatus(null)
    setConfirmRemove(null)
    const previous = servers
    setServers(current => Object.fromEntries(
      Object.entries(current ?? {}).filter(([candidate]) => candidate !== id),
    ))
    // Preferred route: the host's single fenced write, which also prunes the
    // `mcp__<server>__*` / `mcp__<server>__<tool>` policy rows the server owned.
    const atomic = await withWriteTimeout<AtomicRemoval | undefined>(
      removeMcpServerAtomic(id),
      { ok: false, reason: 'settings write timed out' },
    )
    if (atomic !== undefined) {
      if (!atomic.ok) {
        setServers(previous)
        setStatus(atomic.reason)
        return
      }
      if (!atomic.removed) {
        // No entry was stored host-side: either a concurrent removal or an
        // unwritable settings service. Confirm the key actually left the document.
        const after = await describeOrchestration()
        if (after === undefined || after.value?.mcpServers?.[id] !== undefined) {
          setServers(previous)
          setStatus(after === undefined ? 'settings service is unavailable' : `mcpServers.${id} was not removed`)
          return
        }
      }
      void refreshMcpStatus()
      return
    }
    // Route absent on this host: catalog-only unset through the shared writer.
    // The shared writer skips ids its own catalog cache has not seen: sync it first.
    await refreshMcpStatus()
    const result = await withWriteTimeout(removeMcpServer(id), { ok: false, reason: 'settings write timed out' } as const)
    if (!result.ok) {
      setServers(previous)
      setStatus(result.reason)
      return
    }
    // A no-op (cache miss) still answers ok; confirm the key actually left the document.
    const after = await describeOrchestration()
    if (after === undefined || after.value?.mcpServers?.[id] !== undefined) {
      setServers(previous)
      setStatus(after === undefined ? 'settings service is unavailable' : `mcpServers.${id} was not removed`)
      return
    }
    void refreshMcpStatus()
  }

  /** Connection dot of one row from the host heartbeat. */
  const statusFace = (id: string): StatusFace => {
    const entry = mcpStatus[id]
    if (entry === undefined) return { color: '#475569', glow: 'none', title: t('mcpStatusNoHeartbeat') }
    if (Date.now() - entry.checkedAt > 45_000) return { color: '#475569', glow: 'none', title: t('mcpStatusChecking') }
    if (entry.error !== undefined) {
      return { color: '#e5716f', glow: '0 0 4px rgba(229, 113, 111, 0.35)', title: t('mcpStatusMountFailed', { reason: entry.error }), error: entry.error }
    }
    if (entry.state === 'down') return { color: '#e5716f', glow: '0 0 4px rgba(229, 113, 111, 0.35)', title: t('mcpStatusDown') }
    if (entry.mounted) return { color: '#34d399', glow: '0 0 5px rgba(52, 211, 153, 0.6)', title: t('mcpStatusMounted') }
    return {
      color: '#67dce7',
      glow: '0 0 5px rgba(103, 220, 231, 0.45)',
      title: entry.authError === true ? t('mcpStatusAuthRejected') : t('mcpStatusOff'),
    }
  }

  const rows = useMemo<McpRow[]>(() => {
    // The settings document owns the row list: only stored `mcpServers.<id>`
    // records render, so every visible row has a delete affordance and no
    // shipped descriptor can seed a phantom server on a fresh device.
    return Object.entries(servers ?? {}).map(([id, entry]) => {
      const known = KNOWN_CAPABILITIES.find(cap => cap.kind === 'mcp' && cap.id === id)
      let host = 'MCP server'
      try { host = new URL(entry.url ?? '').host } catch { /* keep the default label */ }
      return {
        id,
        name: known?.name ?? id,
        description: known?.description ?? host,
        known: known !== undefined,
      }
    })
  }, [servers])

  return (
    <div className={css.container}>
      <p className={css.hint}>
        {t('mcpHintLead')} <code>enpoi-orchestration.mcpServers</code>{t('mcpHintTail')}
      </p>
      {loadError !== null && (
        <div className={css.errorRow}>
          <span className={css.errorLine} title={loadError}>{loadError}</span>
          <button type="button" className={css.retryBtn} onClick={() => { void refresh() }}>{t('commonRetry')}</button>
        </div>
      )}
      <div className={css.list}>
        {servers === null && <div className={css.empty}>{t('mcpLoading')}</div>}
        {servers !== null && rows.map((row) => {
          const entry = servers[row.id]
          const face = statusFace(row.id)
          const enabled = caps[row.id] === true
          const editing = editId === row.id
          return (
            <div className={css.card} key={row.id}>
              <div className={css.row}>
                <span className={css.dot} title={face.title} style={{ background: face.color, boxShadow: face.glow }} />
                <div className={css.rowInfo}>
                  <div className={css.rowName}>
                    <span>{row.name}</span>
                    {!row.known && <span className={css.rowId}>{row.id}</span>}
                  </div>
                  <div className={css.rowDesc} title={entry?.url ?? row.description}>{entry?.url ?? row.description}</div>
                  {face.error !== undefined && <div className={css.rowError} title={face.error}>{t('mcpMountFailed', { reason: face.error })}</div>}
                </div>
                <div className={css.rowActions}>
                  <label className={css.switch} title={enabled ? t('mcpDisableServer') : t('mcpEnableServer')}>
                    <input
                      className={css.switchInput}
                      type="checkbox"
                      aria-label={t('mcpEnableAria', { name: row.name })}
                      checked={enabled}
                      onChange={(e) => { onToggle(row.id, e.target.checked) }}
                    />
                    <span className={`${css.switchTrack}${enabled ? ` ${css.switchOn}` : ''}`}>
                      <span className={`${css.switchKnob}${enabled ? ` ${css.switchKnobOn}` : ''}`} />
                    </span>
                  </label>
                  <button
                    type="button"
                    className={css.btn}
                    aria-label={t('mcpEditAria', { name: row.name })}
                    onClick={() => {
                      if (editing) setEditId(null)
                      else startEdit(row.id, entry)
                    }}
                  >
                    {editing ? t('commonClose') : t('commonEdit')}
                  </button>
                  {/* A catalog row with no stored record has nothing to unset. */}
                  {entry !== undefined && (confirmRemove === row.id ? (
                    <>
                      <span className={css.confirmText}>{t('mcpRemoveConfirm')}</span>
                      <button type="button" className={css.confirmBtn} aria-label={t('mcpConfirmRemoveAria', { name: row.name })} onClick={() => { void submitRemove(row.id) }}>
                        {t('commonRemove')}
                      </button>
                      <button type="button" className={css.btn} onClick={() => { setConfirmRemove(null) }}>{t('commonCancel')}</button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className={css.removeBtn}
                      aria-label={t('mcpRemoveAria', { name: row.name })}
                      title={t('mcpUnsetTitle', { id: row.id })}
                      onClick={() => { setStatus(null); setConfirmRemove(row.id) }}
                    >
                      ×
                    </button>
                  ))}
                </div>
              </div>
              {editing && (
                <div className={css.editor}>
                  <label className={css.field}>
                    <span className={css.fieldLabel}>{t('mcpUrl')}</span>
                    <input className={css.addInput} aria-label={t('mcpEditUrlAria', { name: row.name })} placeholder={t('mcpServerUrlPlaceholder')} value={editUrl} onChange={(e) => { setEditUrl(e.target.value) }} />
                  </label>
                  <label className={css.field}>
                    <span className={css.fieldLabel}>{t('mcpApiKeyEnv')}</span>
                    <input className={css.addInput} aria-label={t('mcpEditApiKeyAria', { name: row.name })} placeholder={t('mcpApiKeyPlaceholder')} value={editApiKeyEnv} onChange={(e) => { setEditApiKeyEnv(e.target.value) }} />
                  </label>
                  <label className={css.field}>
                    <span className={css.fieldLabel}>{t('mcpHeadersJson')}</span>
                    <textarea className={css.addInput} rows={2} aria-label={t('mcpEditHeadersAria', { name: row.name })} placeholder={t('mcpHeadersPlaceholder')} value={editHeaders} onChange={(e) => { setEditHeaders(e.target.value) }} />
                  </label>
                  <div className={css.addActions}>
                    <button type="button" className={css.addBtn} disabled={editBusy} onClick={() => { void saveEdit(row.id) }}>
                      {editBusy ? t('commonSaving') : t('mcpSaveServer')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>
      <div className={css.addWrap}>
        {addOpen ? (
          <div className={css.addForm}>
            <input className={css.addInput} aria-label={t('mcpServerIdAria')} placeholder="server-id" value={addName} onChange={(e) => { setAddName(e.target.value) }} />
            <input className={css.addInput} aria-label={t('mcpServerUrlAria')} placeholder={t('mcpServerUrlPlaceholder')} value={addUrl} onChange={(e) => { setAddUrl(e.target.value) }} />
            <input className={css.addInput} aria-label={t('mcpServerApiKeyAria')} placeholder={t('mcpApiKeyEnv')} value={addApiKeyEnv} onChange={(e) => { setAddApiKeyEnv(e.target.value) }} />
            <textarea className={css.addInput} rows={2} aria-label={t('mcpServerHeadersAria')} placeholder={t('mcpAddHeadersPlaceholder')} value={addHeaders} onChange={(e) => { setAddHeaders(e.target.value) }} />
            <div className={css.addActions}>
              <button type="button" className={css.addBtn} disabled={addBusy} onClick={() => { void submitAdd() }}>
                {addBusy ? t('commonAdding') : t('mcpAddServer')}
              </button>
              <button type="button" className={css.btn} onClick={() => { setAddOpen(false); setStatus(null) }}>{t('commonCancel')}</button>
            </div>
          </div>
        ) : (
          <button type="button" className={css.addBtn} onClick={() => { setAddOpen(true); setStatus(null) }}>
            {t('mcpAddServerCta')}
          </button>
        )}
      </div>
    </div>
  )
}
