/**
 * Connections → Devices: one list of paired devices. Each row collapses to a
 * single line (status, name, transport, last seen); expanding it shows
 * everything that belongs to THAT device — first-time sync setup, sync state,
 * items that need a decision, the per-category directions, and the rarely used
 * switches under "Advanced". Pairing lives in one dialog behind "Pair".
 */
import { Component, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import {
  Button, IconChevronDownOutlineMedium, IconEllipsisOutlineMedium, IconPlusOutlineMedium, Input, Menu,
  SegmentedControl, Sheet, StateDot, Switch, Tag, relativeTime,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ConnectionsSyncCategory, ConnectionsSyncConflict, ConnectionsSyncFlow, ConnectionsSyncMode,
  ConnectionsSyncPair, ConnectionsSyncPending, ConnectionsTailnetDevice,
} from '@deepseek-ai/dsh-connections-contract'
import type { ConnectionsPair, ConnectionsPairsFace, ConnectionsPairsState, ConnectionsPeerFollowFrame, ConnectionsPeerRecord, ConnectionsPeerSession } from './connections-controller.ts'
import type { ConnectionsSyncFace, ConnectionsSyncSetupStrategy, ConnectionsSyncState } from './sync-controller.ts'
import type { ConnectionsLocaleKey } from './connections-locales.ts'
import { ConnectionsCopyButton } from './ConnectionsCopyButton.tsx'
import { QrPreview } from './QrPreview.tsx'
import { activeTransport, countdown, errorText, pairOnline, shortFingerprint, transportKey, transportKeyOf } from './connections-ui.ts'
import { useConnectionsClock } from './use-connections-clock.ts'
import {
  oneLine, updateLineFor, usePeerAdmin,
  type AdminDeviceRow, type PeerAdminState, type PeerAdminFace,
} from './peer-admin.ts'
import card from './ConnectionsPage.module.css'
import css from './ConnectionsDevices.module.css'

type T = PropsLocale<'connections'>['t']

/** Both controllers' faces plus the Remote switch state. */
export type ConnectionsDevicesProps =
  & InjectFace<ConnectionsPairsFace>
  & Omit<InjectFace<ConnectionsSyncFace>, 'load' | 'dismiss'>
  & PropsLocale<'connections'>
  & { remoteEnabled?: boolean; loadSync: () => void; dismissSync: () => void; peerAdmin?: PeerAdminFace | undefined }

const CATEGORIES: readonly ConnectionsSyncCategory[] = [
  'providers', 'provider-keys', 'search', 'groups', 'catalog', 'default-model',
  'skills', 'plugins', 'mcp', 'roles', 'councils', 'presets', 'tool-groups', 'permissions', 'settings',
]
const MODES: readonly ConnectionsSyncMode[] = ['off', 'send', 'receive', 'both']
const MODE_LABEL: Record<ConnectionsSyncMode, ConnectionsLocaleKey> = {
  off: 'syncModeOff', send: 'syncModeSend', receive: 'syncModeReceive', both: 'syncModeBoth',
}
const FLOW_LABEL: Record<ConnectionsSyncFlow, ConnectionsLocaleKey> = {
  send: 'syncFlowSend', receive: 'syncFlowReceive', both: 'syncFlowBoth', off: 'syncFlowOff',
  'blocked:peer-off': 'syncFlowPeerOff', 'blocked:keys-off': 'syncFlowKeysOff', 'blocked:grants-off': 'syncFlowGrantsOff',
  'paused-incompatible': 'syncFlowPaused',
}
const CATEGORY_LABEL: Record<ConnectionsSyncCategory, ConnectionsLocaleKey> = {
  providers: 'syncCategoryProviders', 'provider-keys': 'syncCategoryKeys', search: 'syncCategorySearch',
  groups: 'syncCategoryGroups', catalog: 'syncCategoryCatalog', 'default-model': 'syncCategoryDefault',
  skills: 'syncCategorySkills', plugins: 'syncCategoryPlugins', mcp: 'syncCategoryMcp', roles: 'syncCategoryRoles',
  councils: 'syncCategoryCouncils', presets: 'syncCategoryPresets', 'tool-groups': 'syncCategoryToolGroups',
  permissions: 'syncCategoryPermissions', settings: 'syncCategorySettings',
}
const KEEP_BOTH: ReadonlySet<ConnectionsSyncCategory> = new Set(['providers', 'groups', 'roles', 'councils', 'presets', 'tool-groups'])
/** Decisions shown before "Show all". */
const ATTENTION_PREVIEW = 5

function isRunActive(phase: string | undefined): boolean {
  return phase !== undefined && !['idle', 'done', 'error', 'cancelled'].includes(phase)
}

/**
 * Keep one device's render failure inside its own card. A bad field from the
 * Host (an object where a string was expected, a missing array) shows an
 * inline Retry instead of taking down the whole Connections page.
 */
class DeviceCardBoundary extends Component<{ t: T; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('connections: device card failed to render', error, info.componentStack)
  }

  override render(): ReactNode {
    if (this.state.failed) {
      return <li className={css.device}>
        <div className={css.body}>
          <p className={css.error} role="alert">{this.props.t('cardCrashed')}</p>
          <Button variant="ghost" size="sm" onClick={() => { this.setState({ failed: false }) }}>
            {this.props.t('retry')}
          </Button>
        </div>
      </li>
    }
    return this.props.children
  }
}

/** "just now" / "5 min ago" / "3 h ago" / "2 d ago". */
export function ago(t: T, at: number, now: number): string {
  const r = relativeTime(at, now)
  if (r.unit === 'now') return t('timeNow')
  if (r.unit === 'minutes') return t('timeMinutes', { n: String(r.n) })
  if (r.unit === 'hours') return t('timeHours', { n: String(r.n) })
  const days = Math.max(1, Math.floor((now - at) / 86_400_000))
  return t('timeDays', { n: String(days) })
}

/**
 * Render the Devices card.
 * @param props - pair + sync actions and state, locale, Remote switch.
 * @returns the card with its pair and rename dialogs.
 */
export function ConnectionsDevices(props: ConnectionsDevicesProps) {
  const { t, usePairs, useSync, load, loadSync, setPageVisible, remoteEnabled, peerAdmin } = props
  const pairsState = usePairs(value => value)
  const sync = useSync(value => value)
  const admin = usePeerAdmin(peerAdmin, t)
  const [openId, setOpenId] = useState<string | null>(null)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [renaming, setRenaming] = useState<ConnectionsPair | null>(null)
  const [rekeying, setRekeying] = useState<ConnectionsPair | null>(null)
  const known = useRef<ReadonlySet<string> | null>(null)
  const remoteOff = remoteEnabled === false
  const now = useConnectionsClock(true, 30_000)

  useEffect(() => {
    setPageVisible(true)
    load()
    loadSync()
    return () => { setPageVisible(false) }
  }, [setPageVisible, load, loadSync])

  // A device that appears while the page is open (a join just got accepted)
  // opens itself, so the first-time sync step is right in front of the user.
  useEffect(() => {
    if (pairsState.phase !== 'ready') return
    const ids = new Set(pairsState.pairs.map(pair => pair.deviceId))
    const before = known.current
    known.current = ids
    if (before === null) return
    const fresh = pairsState.pairs.find(pair => !before.has(pair.deviceId))
    if (fresh !== undefined) {
      setOpenId(fresh.deviceId)
      setSheetOpen(false)
      loadSync()
    }
  }, [pairsState.phase, pairsState.pairs, loadSync])

  // The admin dashboard reads the pair store; refresh it as soon as the pair
  // list changes so a removal on the other side disappears from this list
  // without waiting for the admin poll.
  const pairIds = pairsState.pairs.map(pair => pair.deviceId).join(',')
  useEffect(() => {
    if (peerAdmin !== undefined) admin.refresh()
  }, [pairIds, peerAdmin])

  const syncFor = (deviceId: string): ConnectionsSyncPair | undefined =>
    (sync.status?.pairs ?? []).find(pair => pair.deviceId === deviceId)
  const notice = pairsState.notice?.tone === 'error'
    ? pairsState.notice.text
    : sync.notice
  const adminFor = (pair: ConnectionsPair): AdminDeviceRow | undefined =>
    admin.dashboard?.devices.find(row => row.device === pair.deviceId || row.alias === pair.alias)
  const adminOnly = (admin.dashboard?.devices ?? []).filter(row =>
    !pairsState.pairs.some(pair => pair.deviceId === row.device || pair.alias === row.alias))
  const discovered = pairsState.discovered.filter(device =>
    !pairsState.pairs.some(pair =>
      (device.deviceId !== undefined && pair.deviceId === device.deviceId)
      || pair.endpoints.some(endpoint => endpoint.url.replace(/\/$/u, '') === device.endpoint.replace(/\/$/u, ''))))
  const joining = pairsState.joining

  return <section className={card.card} aria-label={t('devicesTitle')}>
    <header className={card.cardHeader}>
      <div className={card.titleRow}>
        <h3 className={card.cardTitle}>{t('devicesTitle')}</h3>
        {pairsState.pairs.length > 0 && <Tag tone="neutral">{String(pairsState.pairs.length + 1)}</Tag>}
      </div>
      <div className={css.headerActions}>
        {peerAdmin !== undefined && <Button variant="ghost" size="sm" onClick={admin.refresh}>{t('adminRefresh')}</Button>}
        <Button variant="primary" size="sm" icon={<IconPlusOutlineMedium />} disabled={remoteOff}
          onClick={() => { setSheetOpen(true) }}>{t('pairShort')}</Button>
      </div>
    </header>
    {remoteOff && <p className={card.muted} role="status">{t('remoteOffHint')}</p>}
    {notice !== null && <p className={css.notice} role="status">
      <span className={css.noticeText}>{notice}</span>
      <Button variant="ghost" size="sm" onClick={() => { props.dismiss(); props.dismissSync() }}>{t('dismiss')}</Button>
    </p>}
    {joining !== null && <p className={css.notice} role="status">
      <span className={css.spinner} aria-hidden="true" />
      <span className={css.noticeText}>{t('waitingFor', { device: joining.hostName })}</span>
      <Button variant="ghost" size="sm" onClick={props.cancelJoin}>{t('cancelWaiting')}</Button>
    </p>}

    {pairsState.phase === 'loading' && pairsState.pairs.length === 0 && <p className={card.muted} role="status">{t('loading')}</p>}
    {pairsState.phase === 'failed' && <p className={card.muted} role="status">{t('failed')}</p>}
    {pairsState.phase === 'ready' && pairsState.pairs.length === 0 && discovered.length === 0 && <p className={card.muted}>{t('devicesEmpty')}</p>}

    <ul className={css.list}>
      <DeviceCardBoundary key="self" t={t}>
        <SelfRow
          t={t}
          admin={admin}
          name={pairsState.deviceName}
          open={openId === 'self'}
          onToggle={() => { setOpenId(current => current === 'self' ? null : 'self') }}
        />
      </DeviceCardBoundary>
      {pairsState.pairs.map(pair => <DeviceCardBoundary key={pair.deviceId} t={t}>
        <DeviceRow
          {...props}
          pair={pair}
          adminRow={adminFor(pair)}
          admin={admin}
          syncPair={syncFor(pair.deviceId)}
          sync={sync}
          now={now}
          open={openId === pair.deviceId}
          disabled={remoteOff}
          onToggle={() => { setOpenId(current => current === pair.deviceId ? null : pair.deviceId) }}
          onRename={() => { setRenaming(pair) }}
          onRekey={() => { setRekeying(pair) }}
        />
      </DeviceCardBoundary>)}
      {adminOnly.map(row => <DeviceCardBoundary key={`admin-${row.key}`} t={t}>
        <AdminOnlyRow
          t={t}
          row={row}
          admin={admin}
          open={openId === `admin-${row.key}`}
          onToggle={() => { setOpenId(current => current === `admin-${row.key}` ? null : `admin-${row.key}`) }}
        />
      </DeviceCardBoundary>)}
      {discovered.map(device => <DeviceCardBoundary key={`tailnet-${device.endpoint}`} t={t}>
        <DiscoveredRow
          t={t}
          device={device}
          busy={pairsState.busy || joining !== null || remoteOff}
          onApprove={() => { props.approveTailnet(device.endpoint, device.name) }}
        />
      </DeviceCardBoundary>)}
    </ul>

    <PairSheet {...props} open={sheetOpen} state={pairsState} onClose={() => { setSheetOpen(false) }} />
    <RenameSheet pair={renaming} t={t} onClose={() => { setRenaming(null) }}
      onSave={(name) => { if (renaming !== null) props.rename(renaming.deviceId, name); setRenaming(null) }} />
    <RekeySheet pair={rekeying} t={t} onClose={() => { setRekeying(null) }}
      onConfirm={() => { if (rekeying !== null) props.rekey(rekeying.deviceId); setRekeying(null) }} />
  </section>
}

type RowProps = ConnectionsDevicesProps & {
  pair: ConnectionsPair
  adminRow?: AdminDeviceRow | undefined
  admin: PeerAdminState
  syncPair: ConnectionsSyncPair | undefined
  sync: ConnectionsSyncState
  now: number
  open: boolean
  disabled: boolean
  onToggle: () => void
  onRename: () => void
  onRekey: () => void
}

/** One device: a one-line header that expands into its own settings. */
function DeviceRow(props: RowProps) {
  const { t, pair, syncPair, sync, now, open, onToggle, adminRow, admin } = props
  const online = pairOnline(pair, now)
  const transport = activeTransport(pair)
  const run = syncPair?.runState
  const running = isRunActive(run?.phase) || syncPair?.setup?.phase === 'running'
  const conflicts = (sync.conflicts ?? []).filter(item => item.deviceId === pair.deviceId)
  const pending = (sync.pending ?? []).filter(item => item.deviceId === pair.deviceId)
  const attention = conflicts.length + pending.length
  const seen = pair.lastSeen === undefined ? t('neverSeen') : ago(t, pair.lastSeen, now)
  const remoteOff = pair.remoteOff === true
  const adminInfo = adminRow?.info
  const version = adminInfo?.version ?? ''
  const updateLine = updateLineFor(t, adminInfo?.update)
  const statusLine = remoteOff
    ? t('remoteOffDevice', { device: pair.name })
    : online
      ? `${t(transportKey(transport?.kind ?? 'none'))} · ${seen}`
      : `${t('offline')} · ${pair.lastSeen === undefined ? t('neverSeen') : t('seenAgo', { time: seen })}`
  const meta = [statusLine, version, updateLine].filter(part => part !== '').join(' · ')
  const compat = syncPair?.compat ?? pair.compat
  const release = syncPair?.peerRelease ?? pair.peerRelease
  const pausedCategories = Object.keys(syncPair?.categoryPause ?? {})
    .filter((category): category is ConnectionsSyncCategory => category in CATEGORY_LABEL)
    .map(category => t(CATEGORY_LABEL[category]))
  const compatLine = compat !== undefined && compat !== 'ok' && release !== undefined
    ? compat === 'incompatible'
      ? t('compatIncompatible', { device: pair.name, release })
      : pausedCategories.length > 0
        ? t('compatLine', { device: pair.name, release, categories: pausedCategories.join(', ') })
        : t('compatNewer', { device: pair.name, release })
    : undefined
  const fullError = adminRow?.error?.message ?? adminRow?.lastError ?? pair.lastError ?? ''
  const errorLine = fullError === '' ? '' : oneLine(fullError)
  const active = admin.activity !== null && admin.activity.key === adminRow?.key ? admin.activity : null
  return <li className={css.device} data-open={open ? 'true' : undefined}>
    <div className={css.head}>
      <button type="button" className={css.headButton} aria-expanded={open} onClick={onToggle}>
        <StateDot state={active !== null ? 'ongoing' : remoteOff ? 'warning' : online ? 'done' : 'idle'} size={10} />
        <span className={css.identity}>
          <span className={css.name}>{pair.name}</span>
          <span className={css.meta} title={fullError === '' ? undefined : fullError}>{meta}</span>
          {errorLine !== '' && <span className={css.compatLine} title={fullError}>{errorLine}</span>}
          {compatLine !== undefined && <span className={css.compatLine}>{compatLine}</span>}
        </span>
        {running && <span className={css.spinner} aria-label={t('syncRunningShort')} />}
        {attention > 0 && <Tag tone="warning">{t('attentionCount', { count: String(attention) })}</Tag>}
        {syncPair?.setupNeeded === true && attention === 0 && <Tag tone="info">{t('setupTag')}</Tag>}
        <IconChevronDownOutlineMedium className={open ? css.chevronOpen : css.chevron} />
      </button>
      <DeviceMenu {...props} />
    </div>
    {open && <DeviceBody {...props} conflicts={conflicts} pending={pending} />}
  </li>
}

/** Admin version, update state, full error, and update/restart actions. */
function AdminDetails({ t, row, admin }: { t: T; row: AdminDeviceRow | undefined; admin: PeerAdminState }) {
  if (row === undefined) return null
  const info = row.info
  const update = info?.update
  const active = admin.activity !== null && admin.activity.key === row.key ? admin.activity : null
  const busy = admin.activity !== null
  const error = row.error?.message ?? row.lastError
  const updateLine = updateLineFor(t, update)
  return <div className={css.admin}>
    {info !== undefined && <div className={css.adminInfo}>
      <span className={css.subtle}>{t('adminVersion', { version: info.version })} · {info.channel}{info.commit === '' ? '' : ` · ${info.commit.slice(0, 8)}`}</span>
      {updateLine !== '' && <span className={css.subtle}>{updateLine}</span>}
    </div>}
    {error !== undefined && error !== '' && <p className={css.error} role="alert">{error}</p>}
    {row.error?.hint !== undefined && <p className={css.subtle}>{row.error.hint}</p>}
    <div className={css.adminActions}>
      <Button variant="ghost" size="sm" disabled={busy || !row.online} onClick={() => { void admin.run(row, 'check') }}>{t('adminCheck')}</Button>
      <Button variant="ghost" size="sm" disabled={busy || !row.online || update?.state !== 'available'} onClick={() => { void admin.run(row, 'prepare') }}>{t('adminPrepare')}</Button>
      <Button variant="primary" size="sm" disabled={busy || !row.online || update?.prepared !== true} onClick={() => { void admin.run(row, 'apply') }}>{t('adminApply')}</Button>
      <Button variant="outline" size="sm" disabled={busy || !row.online} onClick={() => { void admin.run(row, 'restart') }}>{t('adminRestart')}</Button>
    </div>
    {active !== null && <p className={css.subtle} role="status">
      {active.error !== undefined
        ? active.error
        : active.phase === 'pending' ? t('adminWorking') : t(active.action === 'apply' ? 'adminWaitingUpdate' : 'adminWaitingRestart')}
      {active.hint === undefined ? '' : ` — ${active.hint}`}
    </p>}
  </div>
}

/** This device, always first in the list. */
function SelfRow({ t, admin, name, open, onToggle }: {
  t: T
  admin: PeerAdminState
  name: string
  open: boolean
  onToggle: () => void
}) {
  const row = admin.dashboard?.self
  const info = row?.info
  const version = info?.version ?? ''
  const updateLine = updateLineFor(t, info?.update)
  const meta = [t('online'), version, updateLine].filter(part => part !== '').join(' · ')
  const active = admin.activity !== null && admin.activity.key === 'self' ? admin.activity : null
  return <li className={css.device} data-open={open ? 'true' : undefined}>
    <div className={css.head}>
      <button type="button" className={css.headButton} aria-expanded={open} onClick={onToggle}>
        <StateDot state={active !== null ? 'ongoing' : 'done'} size={10} />
        <span className={css.identity}>
          <span className={css.name}>{t('adminThisDevice')}{name === '' ? '' : ` (${name})`}</span>
          <span className={css.meta}>{meta}</span>
        </span>
        <IconChevronDownOutlineMedium className={open ? css.chevronOpen : css.chevron} />
      </button>
    </div>
    {open && <div className={css.body}>
      {row === undefined
        ? <p className={css.subtle}>{t('adminUnavailable')}</p>
        : <AdminDetails t={t} row={row} admin={admin} />}
    </div>}
  </li>
}

/** A device the admin dashboard knows but the pair list does not (legacy row). */
function AdminOnlyRow({ t, row, admin, open, onToggle }: {
  t: T
  row: AdminDeviceRow
  admin: PeerAdminState
  open: boolean
  onToggle: () => void
}) {
  const info = row.info
  const version = info?.version ?? ''
  const updateLine = updateLineFor(t, info?.update)
  const statusLine = row.online ? t('online') : t('offline')
  const meta = [statusLine, version, updateLine].filter(part => part !== '').join(' · ')
  const fullError = row.error?.message ?? row.lastError ?? ''
  const errorLine = fullError === '' ? '' : oneLine(fullError)
  const active = admin.activity !== null && admin.activity.key === row.key ? admin.activity : null
  return <li className={css.device} data-open={open ? 'true' : undefined}>
    <div className={css.head}>
      <button type="button" className={css.headButton} aria-expanded={open} onClick={onToggle}>
        <StateDot state={active !== null ? 'ongoing' : row.online ? 'done' : 'idle'} size={10} />
        <span className={css.identity}>
          <span className={css.name}>{row.alias}</span>
          <span className={css.meta} title={fullError === '' ? undefined : fullError}>{meta}</span>
          {errorLine !== '' && <span className={css.compatLine} title={fullError}>{errorLine}</span>}
        </span>
        <IconChevronDownOutlineMedium className={open ? css.chevronOpen : css.chevron} />
      </button>
    </div>
    {open && <div className={css.body}>
      {row.endpoint !== undefined && <p className={css.subtle}>{row.endpoint}</p>}
      <AdminDetails t={t} row={row} admin={admin} />
    </div>}
  </li>
}

/** One harness found on the user's own tailnet, with one Approve button. */
function DiscoveredRow({ t, device, busy, onApprove }: {
  t: T
  device: ConnectionsTailnetDevice
  busy: boolean
  onApprove: () => void
}) {
  return <li className={css.device}>
    <div className={css.head}>
      <div className={css.headStatic}>
        <StateDot state="idle" size={10} />
        <span className={css.identity}>
          <span className={css.name}>{device.name}</span>
          <span className={css.meta}>{device.address}:{String(device.port)} · {t('tailnetFound')}</span>
        </span>
      </div>
      <Button variant="primary" size="sm" disabled={busy} onClick={onApprove}>{t('tailnetApprove')}</Button>
    </div>
  </li>
}

/** Concatenate text blocks from one record payload (user/assistant content). */
function peerText(value: unknown): string {
  if (!Array.isArray(value)) return ''
  return value
    .map(block => (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
      ? String((block as { text?: unknown }).text ?? '')
      : ''))
    .join('')
    .trim()
}

/** One renderable line for a relayed durable record, or undefined to hide it. */
function peerRecordLine(record: ConnectionsPeerRecord): { prefix: string; text: string; tone: string | undefined } | undefined {
  const data = record.data !== null && typeof record.data === 'object' ? record.data as Record<string, unknown> : {}
  if (record.type === 'user/message') {
    const text = peerText(data['content'])
    return text === '' ? undefined : { prefix: '›', text, tone: css.peerLineUser }
  }
  if (record.type === 'assistant/message') {
    const message = data['message'] !== null && typeof data['message'] === 'object' ? data['message'] as Record<string, unknown> : {}
    const text = peerText(message['content'] ?? data['content'])
    return text === '' ? undefined : { prefix: '↳', text, tone: css.peerLineAssistant }
  }
  if (record.type === 'tool/call') {
    const name = typeof data['name'] === 'string' ? data['name'] : 'tool'
    return { prefix: '⚙', text: name, tone: css.peerLineTool }
  }
  if (record.type === 'turn/end') return { prefix: '—', text: 'turn ended', tone: css.peerLineTool }
  return undefined
}

/**
 * Read-only live view of one paired device's Session. It opens the owner-only
 * Host follow route, renders the relayed transcript lines, and stops the
 * request on unmount/close. No input surface exists: the peer owns the turn.
 */
function PeerSessionViewer({ open, deviceId, session, t, onClose }: {
  open: ConnectionsPairsFace['openPeerSession']
  deviceId: string
  session: ConnectionsPeerSession
  t: T
  onClose: () => void
}): ReactNode {
  const [records, setRecords] = useState<readonly ConnectionsPeerRecord[]>([])
  const [phase, setPhase] = useState<'connecting' | 'live' | 'ended' | 'error'>('connecting')
  const [error, setError] = useState<string | undefined>(undefined)
  const body = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    setRecords([])
    setPhase('connecting')
    setError(undefined)
    const stop = open(deviceId, session.sessionId, (frame: ConnectionsPeerFollowFrame) => {
      switch (frame.type) {
        case 'snapshot':
          setRecords(prev => mergePeerRecords(prev, frame.records ?? []))
          setPhase('live')
          break
        case 'event':
          setRecords(prev => mergePeerRecords(prev, [frame.record]))
          break
        case 'state':
          break
        case 'end':
          setPhase('ended')
          break
        case 'error':
          setError(frame.message)
          setPhase('error')
          break
        default:
          break
      }
    })
    return stop
  }, [open, deviceId, session.sessionId])
  useEffect(() => {
    const node = body.current
    if (node !== null) node.scrollTop = node.scrollHeight
  }, [records])
  return <div className={css.peerViewer} data-peer-viewer="">
    <div className={css.peerViewerHead}>
      <StateDot state={phase === 'error' ? 'warning' : phase === 'ended' ? 'idle' : 'ongoing'} size={8} />
      <span className={css.peerSessionTitle} title={session.sessionId}>{session.title ?? session.sessionId}</span>
      <Tag tone="info">{t('peerSessionReadOnly')}</Tag>
      <Button variant="ghost" size="sm" onClick={onClose} className={css.peerViewerClose}>{t('dismiss')}</Button>
    </div>
    <div ref={body} className={css.peerViewerBody} role="log" aria-live="polite">
      {records.length === 0
        ? <p className={css.subtle}>{t('peerSessionsLoading')}</p>
        : records.map((record) => {
          const line = peerRecordLine(record)
          if (line === undefined) return null
          return <div key={record.seq} className={line.tone === undefined ? css.peerLine : `${css.peerLine} ${line.tone}`}>
            <span className={css.peerLinePrefix}>{line.prefix}</span>{line.text}
          </div>
        })}
    </div>
    {error !== undefined && <p className={css.error} role="alert">{error}</p>}
    {phase === 'ended' && <p className={css.subtle}>{t('peerSessionsEmpty')}</p>}
  </div>
}

/** Merge follow records by durable seq, bounded to the newest 500 rows. */
function mergePeerRecords(
  current: readonly ConnectionsPeerRecord[],
  incoming: readonly ConnectionsPeerRecord[],
): readonly ConnectionsPeerRecord[] {
  if (incoming.length === 0) return current
  const bySeq = new Map(current.map(record => [record.seq, record]))
  for (const record of incoming) bySeq.set(record.seq, record)
  return [...bySeq.values()].sort((left, right) => left.seq - right.seq).slice(-500)
}

/** Compact Allow / Ask / Off control for commands and files from this device. */
function ExecModeControl({ t, pair, busy, hostUnreachable, error, onMode }: {
  t: T
  pair: ConnectionsPair
  busy: boolean
  hostUnreachable: boolean
  error: string | undefined
  onMode: (mode: 'allow' | 'ask' | 'off') => void
}) {
  if (pair.execMode === undefined) return null
  const locked = busy || hostUnreachable
  const showError = error !== undefined
  const hint = hostUnreachable
    ? t('execModeHostUnreachable')
    : showError
      ? t('execModeFailed', { error })
      : t('execModeHint')
  return <div className={css.execModeRow}>
    <div className={css.execModeText}>
      <span className={css.execModeLabel}>{t('execModeLabel')}</span>
      <span className={showError ? css.execModeError : css.execModeHint} role={showError ? 'alert' : undefined}>{hint}</span>
    </div>
    <SegmentedControl
      id={`exec-mode-${pair.deviceId}`}
      label={t('execModeLabel')}
      value={pair.execMode}
      disabled={locked}
      options={[
        { value: 'allow', label: t('execModeAllow') },
        { value: 'ask', label: t('execModeAsk') },
        { value: 'off', label: t('execModeOff') },
      ]}
      onChange={onMode}
    />
  </div>
}

/** Everything that belongs to one device. */
function DeviceBody(props: RowProps & { conflicts: readonly ConnectionsSyncConflict[]; pending: readonly ConnectionsSyncPending[] }) {
  const { t, pair, syncPair, sync, now, conflicts, pending, disabled, adminRow, admin } = props
  const [skipSetup, setSkipSetup] = useState(false)
  const [viewerSessionId, setViewerSessionId] = useState<string | null>(null)
  const [peerSessions, setPeerSessions] = useState<
    | { readonly phase: 'idle' | 'loading' }
    | { readonly phase: 'ready'; readonly device: string; readonly access: string; readonly sessions: readonly ConnectionsPeerSession[] }
    | { readonly phase: 'failed' }
  >({ phase: 'idle' })
  const loadPeerSessions = (): void => {
    setPeerSessions({ phase: 'loading' })
    props.peerSessions(pair.deviceId).then(
      (value) => { setPeerSessions({ phase: 'ready', device: value.device, access: value.access, sessions: value.sessions }) },
      () => { setPeerSessions({ phase: 'failed' }) },
    )
  }
  const pairsState = props.usePairs(value => value)
  const execModeError = pairsState.execModeError?.deviceId === pair.deviceId ? pairsState.execModeError.message : undefined
  const execModeControl = <ExecModeControl
    t={t}
    pair={pair}
    busy={pairsState.execModeBusy === pair.deviceId}
    hostUnreachable={pairsState.phase === 'failed'}
    error={execModeError}
    onMode={(mode) => { props.setExecMode(pair.deviceId, mode) }}
  />
  if (syncPair === undefined) {
    return <div className={css.body}>
      <AdminDetails t={t} row={adminRow} admin={admin} />
      {errorText(pair.lastError) !== '' && <p className={css.error} role="alert">{errorText(pair.lastError)}</p>}
      {execModeControl}
      <p className={card.muted}>{sync.phase === 'error' ? t('syncFailed') : t('syncLoading')}</p>
    </div>
  }
  const run = syncPair.runState
  const running = isRunActive(run?.phase)
  const setup = syncPair.setup
  const busy = sync.busy || disabled
  const showSetup = syncPair.setupNeeded === true && !skipSetup && setup?.phase !== 'running'
  return <div className={css.body}>
    <AdminDetails t={t} row={adminRow} admin={admin} />
    {execModeControl}
    {pair.remoteOff === true && <p className={css.subtle} role="status">{t('remoteOffDevice', { device: pair.name })}</p>}
    {pair.remoteOff !== true && !pairOnline(pair, now) && errorText(pair.lastError) !== '' && <p className={css.subtle}>{t('lastErrorLine', { error: errorText(pair.lastError) })}</p>}

    {showSetup && <SetupStep t={t} name={pair.name} busy={busy}
      onPick={(strategy) => { props.setup(pair.deviceId, strategy) }}
      onSkip={() => { setSkipSetup(true) }} />}
    {setup !== undefined && setup.phase === 'running' && <p className={css.status} role="status">
      <span className={css.spinner} aria-hidden="true" />{t('setupRunning', { device: pair.name })}
    </p>}
    {setup?.peerPending === true && setup.phase !== 'running' && <p className={css.subtle}>{t('setupPeerPending', { device: pair.name })}</p>}
    {setup?.phase === 'error' && errorText(setup.lastError) !== '' && <p className={css.error} role="alert">{errorText(setup.lastError)}</p>}
    {syncPair.peerPending === true && <p className={css.subtle} role="status">{t('syncPolicyPeerPending', { device: pair.name })}</p>}
    {syncPair.peerPolicyIssue === 'unsupported' && <p className={css.subtle} role="status">{t('syncPolicyPeerUnsupported', { device: pair.name })}</p>}
    {syncPair.peerPolicyIssue === 'forbidden' && <p className={css.subtle} role="status">{t('syncPolicyPeerForbidden', { device: pair.name })}</p>}

    {!showSetup && <>
      <div className={css.syncLine} role="status" aria-live="polite">
        {running && run !== undefined
          ? <>
            <span className={css.spinner} aria-hidden="true" />
            <span className={css.syncText}>
              {t('syncRunningLine', {
                what: run.category === undefined || !(run.category in CATEGORY_LABEL)
                  ? String(run.phase)
                  : t(CATEGORY_LABEL[run.category]),
                index: String(run.index ?? 0), total: String(run.total ?? 0),
              })}
            </span>
            <Button variant="ghost" size="sm" onClick={() => { props.cancel(pair.deviceId) }}>{t('syncCancel')}</Button>
          </>
          : <>
            <span className={css.syncText}>
              {syncPair.lastSyncAt === undefined ? t('syncNever') : t('syncLastShort', { time: ago(t, syncPair.lastSyncAt, now) })}
              {run?.phase === 'error' && errorText(run.lastError) !== '' && ` · ${errorText(run.lastError)}`}
            </span>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => { props.syncNow(pair.deviceId) }}>{t('syncNow')}</Button>
          </>}
      </div>

      <div className={css.syncLine} role="status" aria-live="polite">
        <span className={css.syncText}>{t('peerSessions')}</span>
        <Button variant="ghost" size="sm" disabled={disabled || peerSessions.phase === 'loading'}
          onClick={peerSessions.phase === 'idle' ? loadPeerSessions : () => { setPeerSessions({ phase: 'idle' }) }}>
          {peerSessions.phase === 'idle' ? t('peerSessions') : t('dismiss')}
        </Button>
      </div>
      {peerSessions.phase === 'loading' && <p className={css.subtle} role="status">{t('peerSessionsLoading')}</p>}
      {peerSessions.phase === 'failed' && <p className={css.error} role="alert">{t('peerSessionsFailed')}</p>}
      {peerSessions.phase === 'ready' && <div className={css.peerSessions} aria-label={t('peerSessions')}>
        {peerSessions.sessions.length === 0
          ? <p className={css.subtle}>{t('peerSessionsEmpty')}</p>
          : <ul className={css.peerSessionList}>
            {peerSessions.sessions.map(session => <li key={session.sessionId} className={css.peerSessionRow}>
              <StateDot state={session.running ? 'ongoing' : session.latch === 'waiting_approval' ? 'warning' : 'idle'} size={8} />
              <span className={css.peerSessionTitle} title={session.sessionId}>{session.title ?? session.sessionId}</span>
              {session.model !== undefined && <span className={css.peerSessionMeta}>{session.model.provider}/{session.model.model}</span>}
              <span className={css.peerSessionMeta}>{session.running ? 'running' : (session.latch ?? 'idle')}</span>
              <Button variant="ghost" size="sm"
                onClick={() => { setViewerSessionId(current => current === session.sessionId ? null : session.sessionId) }}>
                {t('peerSessionOpen')}
              </Button>
            </li>)}
          </ul>}
      </div>}
      {peerSessions.phase === 'ready' && viewerSessionId !== null && (() => {
        const selected = peerSessions.sessions.find(session => session.sessionId === viewerSessionId)
        return selected === undefined ? null : <PeerSessionViewer
          open={props.openPeerSession}
          deviceId={pair.deviceId}
          session={selected}
          t={t}
          onClose={() => { setViewerSessionId(null) }}
        />
      })()}

      {(conflicts.length > 0 || pending.length > 0) && <Attention {...props} busy={disabled} />}

      <BulkMode t={t} pair={syncPair} busy={busy} onMode={(mode) => { props.setModes(syncPair, mode) }} />
      <ul className={css.categories} aria-label={t('syncMatrix')}>
        {CATEGORIES.map(category => <CategoryRow key={category} t={t} category={category} syncPair={syncPair}
          busy={busy} active={running && run?.category === category}
          review={conflicts.filter(item => item.category === category).length + pending.filter(item => item.category === category).length}
          categoryError={run?.categoryErrors?.[category]}
          onMode={(mode) => { props.setMode(syncPair, category, mode) }}
          onGrants={(enabled) => { props.setGrants(syncPair, enabled) }} />)}
      </ul>

      <details className={css.advanced}>
        <summary className={css.advancedSummary}>{t('advanced')}</summary>
        <div className={css.advancedBody}>
          <SwitchRow label={t('syncAutoApply')} hint={t('syncAutoApplyHint')} checked={syncPair.autoApplyDeletions} disabled={busy}
            onChange={(value) => { props.setAutoApply(syncPair, value) }} />
          <SwitchRow label={t('syncAskEdits')} hint={t('syncAskEditsHint')} checked={syncPair.askOnSimultaneousEdits} disabled={busy}
            onChange={(value) => { props.setAskEdits(syncPair, value) }} />
          <div className={css.accessRow}>
            <span className={css.switchLabel}>{t('agentAccess')}</span>
            <span className={css.accessActions}>
              <Button variant={pair.exposure === 'debug' ? 'primary' : 'ghost'} size="sm" disabled={busy}
                onClick={() => { props.setAccess(pair.deviceId, 'full') }}>{t('agentAccessFull')}</Button>
              <Button variant={pair.exposure === 'answer-only' ? 'primary' : 'ghost'} size="sm" disabled={busy}
                onClick={() => { props.setAccess(pair.deviceId, 'answer-only') }}>{t('agentAccessAnswer')}</Button>
            </span>
            <span className={css.accessHint}>{t('agentAccessHint')}</span>
          </div>
          <SwitchRow label={t('debugAccess')} hint={t('debugAccessHint')} checked={pair.debug === true} disabled={busy}
            onChange={(value) => { props.setDebug(pair.deviceId, value) }} />
          <Activity t={t} deviceId={pair.deviceId} undo={props.undo}
            entries={(sync.log ?? []).filter(entry => entry.pairId === undefined || entry.pairId === pair.deviceId)} />
        </div>
      </details>
    </>}
  </div>
}

/** The one-time "where do we start from" step for a fresh pair. */
function SetupStep({ t, name, busy, onPick, onSkip }: {
  t: T
  name: string
  busy: boolean
  onPick: (strategy: ConnectionsSyncSetupStrategy) => void
  onSkip: () => void
}) {
  const options: readonly { strategy: ConnectionsSyncSetupStrategy; title: ConnectionsLocaleKey; hint: ConnectionsLocaleKey }[] = [
    { strategy: 'adopt-theirs', title: 'setupAdoptTheirs', hint: 'setupAdoptHint' },
    { strategy: 'send-mine', title: 'setupSendMine', hint: 'setupSendHint' },
    { strategy: 'merge', title: 'setupMerge', hint: 'setupMergeHint' },
  ]
  return <div className={css.setup}>
    <p className={css.setupTitle}>{t('setupNeeded', { device: name })}</p>
    <p className={css.subtle}>{t('setupBody')}</p>
    <div className={css.setupOptions}>
      {options.map(option => <button key={option.strategy} type="button" className={css.setupOption} disabled={busy}
        onClick={() => { onPick(option.strategy) }}>
        <span className={css.setupOptionTitle}>{t(option.title, { device: name })}</span>
        <span className={css.setupOptionHint}>{t(option.hint, { device: name })}</span>
      </button>)}
    </div>
    <Button variant="ghost" size="sm" onClick={onSkip}>{t('setupManual')}</Button>
  </div>
}

/** Items waiting on a decision for this device. */
type AttentionProps = RowProps & {
  conflicts: readonly ConnectionsSyncConflict[]
  pending: readonly ConnectionsSyncPending[]
  busy: boolean
}

function Attention(props: AttentionProps) {
  const { t, pair, conflicts, pending, busy } = props
  const [all, setAll] = useState(false)
  const rows: ({ kind: 'conflict'; item: ConnectionsSyncConflict } | { kind: 'pending'; item: ConnectionsSyncPending })[] = [
    ...conflicts.map(item => ({ kind: 'conflict' as const, item })),
    ...pending.map(item => ({ kind: 'pending' as const, item })),
  ]
  const shown = all ? rows : rows.slice(0, ATTENTION_PREVIEW)
  return <section className={css.attention} aria-label={t('needsAttention')}>
    <p className={css.attentionTitle}>{t('needsAttention')}</p>
    <ul className={css.attentionList}>
      {shown.map((row) => {
        const working = props.sync.working[row.item.id]
        const error = props.sync.itemErrors[row.item.id]
        const off = busy || working !== undefined
        const action = (label: string, key: string, run: () => void) => <Button variant="ghost" size="sm" disabled={off}
          aria-busy={working === key ? 'true' : undefined} onClick={run}>
          {working === key && <span className={css.spinner} aria-hidden="true" />}{label}
        </Button>
        const label = row.item.category in CATEGORY_LABEL
          ? t(CATEGORY_LABEL[row.item.category])
          : String(row.item.category)
        const detail = row.kind === 'conflict'
          ? `${label} · ${errorText(row.item.summary) || diffSummary(row.item) || t('conflictDiffers', { device: pair.name })}`
          : `${label} · ${t('deletedOn', { device: pair.name })}`
        return <li key={row.item.id} className={css.attentionRow} data-working={working === undefined ? undefined : 'true'}>
          <div className={css.attentionMain}>
            <span className={css.attentionName}>{row.item.itemId}</span>
            <span className={css.attentionDetail}>{working !== undefined
              ? row.kind === 'conflict' ? t('conflictDecidedApplying', { device: pair.name }) : t('applying')
              : detail}</span>
            {error !== undefined && <span className={css.error} role="alert">{error}</span>}
          </div>
          <div className={css.attentionActions}>
            {row.kind === 'conflict'
              ? <>
                {action(t('syncKeepMine'), 'mine', () => { props.resolve(pair.deviceId, row.item.id, 'mine') })}
                {action(t('syncTakeTheirs'), 'theirs', () => { props.resolve(pair.deviceId, row.item.id, 'theirs') })}
                {KEEP_BOTH.has(row.item.category)
                  && action(t('syncKeepBoth'), 'both', () => { props.resolve(pair.deviceId, row.item.id, 'both') })}
              </>
              : <>
                {action(t('deleteHere'), 'apply', () => { props.applyDeletion(pair.deviceId, row.item.id) })}
                {action(t('syncKeep'), 'keep', () => { props.keepDeletion(pair.deviceId, row.item.id) })}
              </>}
          </div>
        </li>
      })}
    </ul>
    {rows.length > ATTENTION_PREVIEW && <Button variant="ghost" size="sm" onClick={() => { setAll(value => !value) }}>
      {all ? t('showLess') : t('showAll', { count: String(rows.length) })}
    </Button>}
  </section>
}

/** A readable one-liner from the field diff when the Host sent no summary. */
function diffSummary(conflict: ConnectionsSyncConflict): string | undefined {
  const first = conflict.diff?.[0]
  if (first === undefined) return undefined
  const show = (value: unknown): string => {
    let text: string
    if (typeof value === 'string') text = value
    else {
      try { text = JSON.stringify(value) ?? '—' } catch { text = '—' }
    }
    return text.length > 40 ? `${text.slice(0, 37)}…` : text
  }
  const more = (conflict.diff?.length ?? 0) > 1 ? ` (+${String((conflict.diff?.length ?? 1) - 1)})` : ''
  return `${first.path}: ${show(first.mine)} ↔ ${show(first.theirs)}${more}`
}

/**
 * One compact control that sets every non-sensitive category at once. Provider
 * keys and standing grants are never turned on in bulk; `off` clears them on
 * both devices (safe direction).
 */
function BulkMode({ t, pair, busy, onMode }: {
  t: T
  pair: ConnectionsSyncPair
  busy: boolean
  onMode: (mode: ConnectionsSyncMode) => void
}) {
  const first = pair.modes?.[CATEGORIES[0] as ConnectionsSyncCategory] ?? 'off'
  const allSame = CATEGORIES.every(category => (pair.modes?.[category] ?? 'off') === first)
  return <>
    <div className={css.bulk}>
      <label className={css.bulkLabel} htmlFor={`bulk-${pair.deviceId}`}>{t('syncAllCategories')}</label>
      <select id={`bulk-${pair.deviceId}`} className={css.select} value={allSame ? first : ''} disabled={busy}
        onChange={(event) => { if (event.target.value !== '') onMode(event.target.value as ConnectionsSyncMode) }}>
        {!allSame && <option value="">{t('syncAllMixed')}</option>}
        {MODES.map(value => <option key={value} value={value}>{t(MODE_LABEL[value])}</option>)}
      </select>
    </div>
    <p className={css.subtle}>{t('syncBulkHint')}</p>
  </>
}

/**
 * One category: label, compact direction select, and a short status.
 *
 * `provider-keys` is the single control for key transfer: any active direction
 * asks for one inline confirmation (never silent) and then turns `withKeys` on
 * together with the mode; `off` clears both immediately. `permissions` keeps
 * its `Include standing permissions` toggle right under the row while active,
 * with one inline confirmation before turning it on, and shows `(rules only)`
 * when the non-grant rules sync without grants.
 */
function CategoryRow({ t, category, syncPair, busy, active, review, categoryError, onMode, onGrants }: {
  t: T
  category: ConnectionsSyncCategory
  syncPair: ConnectionsSyncPair
  busy: boolean
  active: boolean
  review: number
  categoryError?: string | undefined
  onMode: (mode: ConnectionsSyncMode) => void
  onGrants: (enabled: boolean) => void
}) {
  const [confirmMode, setConfirmMode] = useState<ConnectionsSyncMode | null>(null)
  const [confirmGrants, setConfirmGrants] = useState(false)
  const mode = syncPair.modes?.[category] ?? 'off'
  const peer = syncPair.peerModes?.[category] ?? 'off'
  const flow = syncPair.effective?.[category] ?? 'off'
  const paused = syncPair.categoryPause?.[category]
  const rulesOnly = category === 'permissions' && syncPair.withGrants !== true
    && (flow === 'send' || flow === 'receive' || flow === 'both')
  let status: string
  let tone: 'plain' | 'warn' | 'muted' = 'muted'
  if (categoryError !== undefined && categoryError !== '') { status = categoryError; tone = 'warn' }
  else if (paused !== undefined) { status = paused; tone = 'warn' }
  else if (review > 0) { status = t('attentionCount', { count: String(review) }); tone = 'warn' }
  else if (mode === 'off') status = ''
  else if (flow.startsWith('blocked:')) { status = t(FLOW_LABEL[flow]); tone = 'warn' }
  else if (peer === 'off' || flow === 'off') { status = t('peerSideOff'); tone = 'warn' }
  else { status = t(FLOW_LABEL[flow]); tone = 'plain' }
  if (rulesOnly && status !== '') status = `${status} · ${t('syncRulesOnly')}`
  const label = t(CATEGORY_LABEL[category])
  const pick = (next: ConnectionsSyncMode): void => {
    if (category === 'provider-keys' && next !== 'off') {
      setConfirmMode(next)
      return
    }
    setConfirmMode(null)
    onMode(next)
  }
  return <li className={css.category} data-active={active ? 'true' : undefined}>
    <span className={css.categoryLabel}>{label}</span>
    <select className={css.select} aria-label={label} value={mode} disabled={busy || paused !== undefined}
      onChange={(event) => { pick(event.target.value as ConnectionsSyncMode) }}>
      {MODES.map(value => <option key={value} value={value}>{t(MODE_LABEL[value])}</option>)}
    </select>
    <span className={css.categoryStatus} data-tone={tone}>{status}</span>
    {category === 'provider-keys' && confirmMode !== null && <div className={css.categoryExtra}>
      <div className={css.confirmRow} role="group" aria-label={t('syncKeysConfirmTitle')}>
        <span className={css.confirmText}>
          {t('syncKeysConfirmBody', { device: syncPair.name, mode: t(MODE_LABEL[confirmMode]) })}
        </span>
        <span className={css.confirmActions}>
          <Button variant="primary" size="sm" disabled={busy}
            onClick={() => { const next = confirmMode; setConfirmMode(null); onMode(next) }}>{t('syncConfirm')}</Button>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setConfirmMode(null) }}>{t('syncConfirmCancel')}</Button>
        </span>
      </div>
    </div>}
    {category === 'permissions' && mode !== 'off' && <div className={css.categoryExtra}>
      <div className={css.switchRow}>
        <div className={css.switchText}>
          <span className={css.switchLabel}>{t('syncGrantsToggleShort')}</span>
          <span className={css.subtle}>{t('syncGrantsHint')}</span>
        </div>
        <Switch checked={syncPair.withGrants === true} label={t('syncGrantsToggleShort')} disabled={busy}
          onChange={(value) => {
            if (value) { setConfirmGrants(true); return }
            setConfirmGrants(false)
            onGrants(false)
          }} />
      </div>
      {confirmGrants && <div className={css.confirmRow} role="group" aria-label={t('syncGrantsConfirmTitle')}>
        <span className={css.confirmText}>{t('syncGrantsConfirmBody', { device: syncPair.name })}</span>
        <span className={css.confirmActions}>
          <Button variant="primary" size="sm" disabled={busy}
            onClick={() => { setConfirmGrants(false); onGrants(true) }}>{t('syncConfirm')}</Button>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setConfirmGrants(false) }}>{t('syncConfirmCancel')}</Button>
        </span>
      </div>}
    </div>}
  </li>
}

/** A labelled switch with its explanation always visible underneath. */
function SwitchRow({ label, hint, checked, disabled, onChange }: {
  label: string
  hint: string
  checked: boolean
  disabled: boolean
  onChange: (value: boolean) => void
}) {
  return <div className={css.switchRow}>
    <div className={css.switchText}>
      <span className={css.switchLabel}>{label}</span>
      <span className={css.subtle}>{hint}</span>
    </div>
    <Switch checked={checked} label={label} disabled={disabled} onChange={onChange} />
  </div>
}

/** The device's recent sync log, newest first; applied rows offer Undo. */
function Activity({ t, deviceId, entries, undo }: {
  t: T
  deviceId: string
  entries: ConnectionsSyncState['log']
  undo: (deviceId: string, category: ConnectionsSyncCategory, itemId: string) => void
}) {
  const rows = entries.slice(-30).reverse()
  if (rows.length === 0) return null
  return <details className={css.activity}>
    <summary className={css.activitySummary}>{t('syncActivity', { count: String(rows.length) })}</summary>
    <ul className={css.logList}>
      {rows.map((entry, index) => <li key={`${String(entry.at)}-${String(index)}`} className={css.logItem} data-level={entry.level}>
        <span className={css.logTime}>{new Date(entry.at).toLocaleTimeString()}</span>
        <span className={css.logMessage}>{entry.action !== undefined ? `${entry.action} · ` : ''}{entry.message}</span>
        {entry.action === 'applied' && entry.category !== undefined && entry.itemId !== undefined
          && <Button variant="ghost" size="sm" onClick={() => { undo(deviceId, entry.category as ConnectionsSyncCategory, entry.itemId as string) }}>
            {t('undo')}
          </Button>}
      </li>)}
    </ul>
  </details>
}

/** ⋯ menu for one device. */
function DeviceMenu({ t, pair, onRename, onRekey, ...props }: RowProps) {
  const [open, setOpen] = useState(false)
  const [details, setDetails] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  return <>
    <Menu
      open={open}
      anchor={<Button ref={anchor} variant="ghost" size="sm" className={card.iconButton} aria-label={t('more')} title={t('more')}
        aria-haspopup="menu" aria-expanded={open} onClick={() => { setOpen(value => !value) }}><IconEllipsisOutlineMedium /></Button>}
      anchorRef={anchor}
      portal
      align="end"
      onClose={() => { setOpen(false) }}
      items={[
        { id: 'details', label: t('endpointDetails') },
        { id: 'rename', label: t('rename') },
        { id: 'rekey', label: t('rekey') },
        { type: 'separator', id: 'sep' },
        { id: 'remove', label: t('remove'), danger: true },
      ]}
      onSelect={(id) => {
        setOpen(false)
        if (id === 'details') setDetails(true)
        else if (id === 'rename') onRename()
        else if (id === 'rekey') onRekey()
        else if (id === 'remove') props.remove(pair.deviceId)
      }}
    />
    <Sheet open={details} onClose={() => { setDetails(false) }} title={t('endpointDetails')} closeLabel={t('dismiss')}
      description={`${pair.name} · ${shortFingerprint(pair.fingerprint)}`} contentClassName={card.sheetContent ?? ''}>
      <ul className={css.endpoints}>
        {pair.endpoints.map((endpoint) => {
          const reach = pair.reachability?.[endpoint.url]
          return <li key={endpoint.url} className={css.endpoint}>
            <StateDot state={reach === true ? 'done' : reach === false ? 'warning' : 'idle'} size={8} />
            <span className={css.endpointKind}>{t(transportKeyOf(endpoint))}</span>
            <code className={css.endpointUrl} title={endpoint.url}>{endpoint.url}</code>
          </li>
        })}
      </ul>
    </Sheet>
  </>
}

type PairTab = 'show' | 'enter'

/** One pairing dialog: show a code, or enter one and wait for the other side. */
function PairSheet({ t, open, onClose, state, invite, join, cancelJoin }: ConnectionsDevicesProps & {
  open: boolean
  onClose: () => void
  state: ConnectionsPairsState
}) {
  const [tab, setTab] = useState<PairTab>('show')
  const [code, setCode] = useState('')
  const [preview, setPreview] = useState(false)
  const now = useConnectionsClock(open)
  const expiresAt = state.inviteExpiresAt
  const expired = expiresAt !== null && expiresAt <= now
  const waiting = state.joining

  useEffect(() => {
    if (!open || tab !== 'show') return
    if (state.invite === null || expired) invite()
  }, [open, tab])

  const close = (): void => { setCode(''); setPreview(false); onClose() }

  return <>
    <Sheet open={open} onClose={close} title={t('pairSheetTitle')} closeLabel={t('dismiss')} contentClassName={css.pairSheet ?? ''}>
      {waiting !== null
        ? <div className={css.waiting} role="status" aria-live="polite">
          <span className={css.bigSpinner} aria-hidden="true" />
          <p className={css.waitingTitle}>{t('waitingFor', { device: waiting.hostName })}</p>
          <p className={css.subtle}>{t('waitingHint', { fingerprint: shortFingerprint(waiting.fingerprint) })}</p>
          <Button variant="ghost" size="sm" onClick={cancelJoin}>{t('cancelWaiting')}</Button>
        </div>
        : <>
          <div className={css.tabs}>
            <SegmentedControl id="connections-pair-tab" label={t('pairTabs')} value={tab}
              options={[{ value: 'show', label: t('showCode') }, { value: 'enter', label: t('enterCode') }]}
              onChange={(value) => { setTab(value) }} />
          </div>
          {tab === 'show' && <div className={css.pairPane}>
            {state.invite !== null && !expired
              ? <>
                <button type="button" className={css.qrButton} aria-label={t('pairCodeTitle')} onClick={() => { setPreview(true) }}>
                  <QRCodeSVG value={state.invite} size={220} marginSize={2} level="M" bgColor="#ffffff" fgColor="#000000"
                    role="img" aria-label={t('pairCodeTitle')} />
                </button>
                {expiresAt !== null && <p className={css.countdown} role="timer">{t('pairCodeExpires', { time: countdown(expiresAt, now) })}</p>}
                <div className={css.codeRow}>
                  <code className={css.code} title={state.invite}>{state.invite}</code>
                  <ConnectionsCopyButton text={state.invite} label={t('copyCode')} copiedLabel={t('codeCopied')} />
                </div>
                <p className={css.subtle}>{t('showCodeHelp')}</p>
              </>
              : <>
                <p className={css.subtle}>{expired ? t('pairCodeExpired') : t('creating')}</p>
                <Button variant="primary" size="sm" disabled={state.busy} onClick={invite}>{t('createInvite')}</Button>
              </>}
          </div>}
          {tab === 'enter' && <form className={css.pairPane} onSubmit={(event) => {
            event.preventDefault()
            if (code.trim() !== '') { join(code.trim()); setCode('') }
          }}>
            <p className={css.subtle}>{t('enterCodeHelp')}</p>
            <div className={css.enterRow}>
              <Input aria-label={t('joinTitle')} placeholder={t('joinPlaceholder')} value={code}
                onChange={(event) => { setCode(event.target.value) }} />
              <Button type="submit" variant="primary" size="sm" disabled={state.busy || code.trim() === ''}>{t('join')}</Button>
            </div>
            {state.notice?.tone === 'error' && <p className={css.error}>{state.notice.text}</p>}
          </form>}
        </>}
    </Sheet>
    <QrPreview open={preview} value={state.invite ?? ''} title={t('pairCodeTitle')} detail={state.invite ?? ''}
      closeLabel={t('dismiss')} onClose={() => { setPreview(false) }} />
  </>
}

/** Rename one device's local alias. */
function RekeySheet({ pair, t, onClose, onConfirm }: {
  pair: ConnectionsPair | null
  t: T
  onClose: () => void
  onConfirm: () => void
}) {
  return <Sheet open={pair !== null} onClose={onClose} title={t('rekeyConfirmTitle')} closeLabel={t('dismiss')}
    contentClassName={card.sheetContent ?? ''}
    footer={<>
      <Button variant="outline" size="sm" onClick={onClose}>{t('dismiss')}</Button>
      <Button variant="primary" size="sm" onClick={onConfirm}>{t('rekeyConfirm')}</Button>
    </>}>
    <p className={card.muted}>{t('rekeyConfirmBody', { device: pair?.name ?? '' })}</p>
    {pair !== null && <p className={css.subtle}>{pair.name}</p>}
  </Sheet>
}

function RenameSheet({ pair, t, onClose, onSave }: {
  pair: ConnectionsPair | null
  t: T
  onClose: () => void
  onSave: (name: string) => void
}) {
  const [value, setValue] = useState('')
  useEffect(() => { if (pair !== null) setValue(pair.name) }, [pair])
  return <Sheet open={pair !== null} onClose={onClose} title={t('renameTitle')} closeLabel={t('dismiss')}
    contentClassName={card.sheetContent ?? ''}
    footer={<>
      <Button variant="outline" size="sm" onClick={onClose}>{t('dismiss')}</Button>
      <Button variant="primary" size="sm" disabled={value.trim() === ''} onClick={() => { onSave(value.trim()) }}>{t('renameSave')}</Button>
    </>}>
    <Input aria-label={t('renamePrompt')} value={value} onChange={(event) => { setValue(event.target.value) }} />
  </Sheet>
}
