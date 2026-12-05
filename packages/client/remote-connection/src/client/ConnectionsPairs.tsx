/** Compact paired-device list and the two-tab pair sheet. */
import { useEffect, useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import {
  Button, IconEllipsisOutlineMedium, IconPlusOutlineMedium, Input, Menu, SegmentedControl,
  Sheet, StateDot, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConnectionsPair, ConnectionsPairsFace, ConnectionsPairsState } from './connections-controller.ts'
import { ConnectionsCopyButton } from './ConnectionsCopyButton.tsx'
import { QrPreview } from './QrPreview.tsx'
import { activeTransport, countdown, pairOnline, shortFingerprint, transportKey, transportKeyOf } from './connections-ui.ts'
import { useConnectionsClock } from './use-connections-clock.ts'
import card from './ConnectionsPage.module.css'

type Props = InjectFace<ConnectionsPairsFace> & PropsLocale<'connections'> & { /** Remote switch state; false disables pairing. */ remoteEnabled?: boolean }

type PairTab = 'show' | 'enter'

/** Poll cadence while the panel is mounted so pending joins surface promptly. */
const PAIRS_POLL_MS = 5_000

/**
 * Render paired devices as compact rows and pair through one sheet with a
 * "Show code" / "Enter code" switch.
 */
export function ConnectionsPairs(props: Props) {
  const { t, usePairs, load, invite, join, accept, deny, remove, rename, rekey, dismiss, setPageVisible, remoteEnabled } = props
  const state = usePairs(value => value)
  const pendingNow = useConnectionsClock(state.pending.length > 0)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [tab, setTab] = useState<PairTab>('show')
  const [joinCode, setJoinCode] = useState('')
  const [renaming, setRenaming] = useState<ConnectionsPair | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const opened = useRef(false)

  useEffect(() => {
    setPageVisible(true)
    return () => { setPageVisible(false) }
  }, [setPageVisible])

  useEffect(() => {
    load()
    const timer = setInterval(load, PAIRS_POLL_MS)
    return () => { clearInterval(timer) }
  }, [load])

  // Mint one code when the sheet opens on the Show tab; reuse a live code.
  useEffect(() => {
    if (!sheetOpen) { opened.current = false; return }
    if (opened.current) return
    opened.current = true
    load()
    if (tab === 'show' && (state.invite === null || (state.inviteExpiresAt !== null && state.inviteExpiresAt <= Date.now()))) invite()
  }, [sheetOpen, tab])

  const openSheet = (next: PairTab): void => {
    setTab(next)
    setJoinCode('')
    setSheetOpen(true)
  }

  const startRename = (pair: ConnectionsPair): void => {
    setRenaming(pair)
    setRenameValue(pair.name)
  }

  return <section className={card.card} aria-label={t('title')}>
    <header className={card.cardHeader}>
      <div className={card.titleRow}>
        <h3 className={card.cardTitle}>{t('title')}</h3>
        {state.pairs.length > 0 && <Tag tone="neutral">{String(state.pairs.length)}</Tag>}
      </div>
      <Button variant="primary" size="sm" icon={<IconPlusOutlineMedium />} disabled={state.busy || remoteEnabled === false}
        onClick={() => { openSheet('show') }}>{t('pairDevice')}</Button>
    </header>
    {remoteEnabled === false && <p className={card.muted} role="status">{t('remoteOffHint')}</p>}

    {state.phase === 'loading' && <p className={card.muted} role="status">{t('loading')}</p>}
    {state.phase === 'failed' && <p className={card.muted} role="status">{t('failed')}</p>}
    {state.notice !== null && <p className={state.notice.tone === 'error' ? card.error : card.inlineNotice} role="status">
      {state.notice.text}
      <Button variant="ghost" size="sm" onClick={dismiss}>{t('dismiss')}</Button>
    </p>}

    {state.pending.length > 0 && <div className={card.pendingBanner} role="region" aria-label={t('pending')}>
      <span className={card.pendingName}>{t('pending')}</span>
      {state.pending.map(request => <div className={card.pendingRow} key={request.requestId}>
        <div className={card.pendingText}>
          <div className={card.pendingName}>{t('pendingDetail', {
            name: request.deviceName,
            fingerprint: shortFingerprint(request.fingerprint),
          })}</div>
          <span className={card.pairSeen}>{t('pendingExpires', { time: countdown(request.expiresAt, pendingNow) })}</span>
        </div>
        <div className={card.pendingActions}>
          <Button variant="primary" size="sm" disabled={state.busy}
            onClick={() => { accept(request.requestId) }}>{t('accept')}</Button>
          <Button variant="outline" size="sm" disabled={state.busy}
            onClick={() => { deny(request.requestId) }}>{t('deny')}</Button>
        </div>
      </div>)}
    </div>}

    {state.phase !== 'loading' && state.pairs.length === 0 && <p className={card.muted}>{t('noPairs')}</p>}
    {state.pairs.length > 0 && <ul className={card.pairList} aria-label={t('paired')}>
      {state.pairs.map(pair => <PairRow key={pair.deviceId} pair={pair} t={t} busy={state.busy}
        onRename={() => { startRename(pair) }}
        onRekey={() => { rekey(pair.deviceId) }}
        onRemove={() => { remove(pair.deviceId) }} />)}
    </ul>}

    <PairSheet
      open={sheetOpen}
      onClose={() => { setSheetOpen(false) }}
      tab={tab}
      onTab={setTab}
      t={t}
      state={state}
      joinCode={joinCode}
      onJoinCode={setJoinCode}
      invite={invite}
      join={(token) => { join(token); setJoinCode('') }}
    />

    <RenameSheet
      pair={renaming}
      value={renameValue}
      t={t}
      onChange={setRenameValue}
      onClose={() => { setRenaming(null) }}
      onSave={() => {
        if (renaming !== null && renameValue.trim() !== '') rename(renaming.deviceId, renameValue.trim())
        setRenaming(null)
      }}
    />
  </section>
}

/** One row: status dot, name, short fingerprint, active transport, and the ⋯ menu. */
function PairRow({ pair, t, busy, onRename, onRekey, onRemove }: {
  pair: ConnectionsPair
  t: Props['t']
  busy: boolean
  onRename: () => void
  onRekey: () => void
  onRemove: () => void
}) {
  const online = pairOnline(pair)
  const active = activeTransport(pair)
  const [details, setDetails] = useState(false)
  return <li className={card.pairRow}>
    <StateDot state={online ? 'done' : 'warning'} size={12} />
    <div className={card.pairIdentity}>
      <span className={card.pairName}>{pair.name}</span>
      <span className={card.pairMeta}>
        <code className={card.fingerprint} title={pair.fingerprint}>{shortFingerprint(pair.fingerprint)}</code>
        <span className={card.pairSeen}>
          {pair.lastSeen === undefined ? t('neverSeen') : t('lastSeen', { time: new Date(pair.lastSeen).toLocaleString() })}
        </span>
        <span className={card.transportTag}>{t(transportKey(active?.kind ?? 'none'))}</span>
      </span>
    </div>
    <PairMenu t={t} busy={busy} details={details}
      onDetails={() => { setDetails(value => !value) }}
      onRename={onRename} onRekey={onRekey} onRemove={onRemove} />
    {details && <ul className={card.endpointStatusList} aria-label={t('endpointDetails')}>
      {pair.endpoints.map((endpoint) => {
        const reach = pair.reachability?.[endpoint.url]
        return <li className={card.endpointStatusRow} key={endpoint.url}>
          <StateDot state={reach === true ? 'done' : reach === false ? 'warning' : 'idle'} size={8} />
          <span className={card.endpointStatusKind}>{t(transportKeyOf(endpoint))}</span>
          <code className={card.endpointStatusUrl} title={endpoint.url}>{endpoint.url}</code>
          <span className={card.endpointStatusState}>
            {reach === true ? t('endpointReachable') : reach === false ? t('endpointUnreachable') : t('transportNone')}
          </span>
        </li>
      })}
    </ul>}
  </li>
}

/** Anchored ⋯ menu for one paired row. */
function PairMenu({ t, busy, details, onDetails, onRename, onRekey, onRemove }: {
  t: Props['t']
  busy: boolean
  details: boolean
  onDetails: () => void
  onRename: () => void
  onRekey: () => void
  onRemove: () => void
}) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  return <Menu
    open={open}
    anchor={<Button
      ref={anchor}
      variant="ghost"
      size="sm"
      className={card.iconButton}
      aria-label={t('more')}
      title={t('more')}
      aria-haspopup="menu"
      aria-expanded={open}
      disabled={busy}
      onClick={() => { setOpen(value => !value) }}
    ><IconEllipsisOutlineMedium /></Button>}
    anchorRef={anchor}
    portal
    align="end"
    onClose={() => { setOpen(false) }}
    items={[
      { id: 'details', label: details ? t('dismiss') : t('endpointDetails') },
      { type: 'separator', id: 'sep' },
      { id: 'rename', label: t('rename') },
      { type: 'separator', id: 'sep2' },
      { id: 'rekey', label: t('rekey'), disabled: busy },
      { id: 'remove', label: t('remove'), danger: true, disabled: busy },
    ]}
    onSelect={(id) => {
      setOpen(false)
      if (id === 'details') onDetails()
      else if (id === 'rename') onRename()
      else if (id === 'rekey') onRekey()
      else if (id === 'remove') onRemove()
    }}
  />
}

/** The pair sheet: one code shown, one code entered. */
function PairSheet({
  open, onClose, tab, onTab, t, state, joinCode, onJoinCode, invite, join,
}: {
  open: boolean
  onClose: () => void
  tab: PairTab
  onTab: (tab: PairTab) => void
  t: Props['t']
  state: ConnectionsPairsState
  joinCode: string
  onJoinCode: (value: string) => void
  invite: () => void
  join: (token: string) => void
}) {
  const now = useConnectionsClock(open && tab === 'show' && state.invite !== null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const expiresAt = state.inviteExpiresAt
  const expired = expiresAt !== null && expiresAt <= now
  return <>
    <Sheet
      open={open}
      onClose={onClose}
      title={t('pairSheetTitle')}
      closeLabel={t('dismiss')}
      description={t('pairSheetDescription')}
      contentClassName={card.sheetContent ?? ''}
    >
      <div className={card.segmentScroller}>
        <SegmentedControl
          id="connections-pair-tab"
          label={t('pairTabs')}
          value={tab}
          options={[{ value: 'show', label: t('showCode') }, { value: 'enter', label: t('enterCode') }]}
          onChange={(value) => { onTab(value) }}
        />
      </div>

      {tab === 'show' && <div className={card.sheetSection}>
        <p className={card.muted}>{t('showCodeHelp')}</p>
        {state.invite !== null && !expired ? <>
          <div className={card.qrStage}>
            <button type="button" className={card.qrButton} aria-label={t('pairCodeTitle')}
              onClick={() => { setPreviewOpen(true) }}>
              <span className={card.qrFrame}>
                <QRCodeSVG value={state.invite} size={232} marginSize={2} level="M" role="img"
                  aria-label={t('pairCodeTitle')} title={t('pairCodeTitle')}
                  bgColor="#ffffff" fgColor="#000000" />
              </span>
            </button>
            {expiresAt !== null && <p className={card.countdown} role="timer">
              {t('pairCodeExpires', { time: countdown(expiresAt, now) })}
            </p>}
          </div>
          <div className={card.sheetUrlRow}>
            <code className={card.code} title={state.invite}>{state.invite}</code>
            <ConnectionsCopyButton text={state.invite} label={t('copyCode')} copiedLabel={t('codeCopied')} />
          </div>
          <div className={card.sheetActions}>
            <Button variant="outline" size="sm" disabled={state.busy} onClick={invite}>{t('regenerateCode')}</Button>
          </div>
        </> : <div className={card.sheetSection}>
          <p className={card.muted}>{expired ? t('pairCodeExpired') : t('creating')}</p>
          <Button variant="primary" size="sm" disabled={state.busy} onClick={invite}>{t('createInvite')}</Button>
        </div>}
      </div>}

      {tab === 'enter' && <div className={card.sheetSection}>
        <p className={card.muted}>{t('enterCodeHelp')}</p>
        <div className={card.enterRow}>
          <Input
            aria-label={t('joinTitle')}
            placeholder={t('joinPlaceholder')}
            value={joinCode}
            onChange={(event) => { onJoinCode(event.target.value) }}
          />
          <Button variant="primary" size="sm" disabled={state.busy || joinCode.trim() === ''}
            onClick={() => { join(joinCode.trim()) }}>{t('join')}</Button>
        </div>
      </div>}
    </Sheet>
    <QrPreview
      open={previewOpen}
      value={state.invite ?? ''}
      title={t('pairCodeTitle')}
      detail={state.invite ?? ''}
      closeLabel={t('dismiss')}
      onClose={() => { setPreviewOpen(false) }}
    />
  </>
}

/** Rename one device's local alias. */
function RenameSheet({ pair, value, t, onChange, onClose, onSave }: {
  pair: ConnectionsPair | null
  value: string
  t: Props['t']
  onChange: (value: string) => void
  onClose: () => void
  onSave: () => void
}) {
  return <Sheet
    open={pair !== null}
    onClose={onClose}
    title={t('renameTitle')}
    closeLabel={t('dismiss')}
    contentClassName={card.sheetContent ?? ''}
    footer={<>
      <Button variant="outline" size="sm" onClick={onClose}>{t('dismiss')}</Button>
      <Button variant="primary" size="sm" disabled={value.trim() === ''} onClick={onSave}>{t('renameSave')}</Button>
    </>}
  >
    <Input aria-label={t('renamePrompt')} value={value} onChange={(event) => { onChange(event.target.value) }} />
  </Sheet>
}
