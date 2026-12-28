/** Owner-side USB sticks: relay address, stick list, waiting requests, approved PCs, and add dialog. */
import { useEffect, useId, useState } from 'react'
import {
  Button, IconChevronDownOutlineMedium, IconPlusOutlineMedium, Input, SegmentedControl, Sheet, StateDot, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { GrantView, PendingRequestView, StickView } from '@deepseek-ai/dsh-api-stick-access/types'
import type { StickAccessFace, StickAccessNotice, StickAccessState } from './stick-access-controller.ts'
import { ConnectionsCopyButton } from './ConnectionsCopyButton.tsx'
import card from './ConnectionsPage.module.css'
import css from './StickAccess.module.css'

type Props = InjectFace<StickAccessFace> & PropsLocale<'stickAccess'>

function noticeText(t: Props['t'], notice: StickAccessNotice): string {
  switch (notice.kind) {
    case 'stale': return t('staleRequest')
    case 'failed': return t('actionFailed', { error: notice.detail ?? '' })
    case 'saved': return t('relaySaved')
    case 'invalid-relay': return t('relayInvalid')
    case 'invalid-invite': return t('stickInvalidInvite')
    case 'blocked': return t('blocked')
    case 'revoked': return t('revoked')
    case 'approved': return t('approved')
    case 'refused': return t('refused')
  }
}

function relayStateText(t: Props['t'], state: StickAccessState): string {
  const status = state.status
  if (status === null) return ''
  if (status.relayUrl === '') return t('relayEmpty')
  if (status.relayReady) return t('relayReady')
  if (status.relayActive) return t('relayActive')
  return t('relayOff')
}

/**
 * Render the owner-side USB sticks card.
 * @param props - controller face and locale.
 * @returns the card with relay settings, stick rows, and the add dialog.
 */
export function StickAccessDevices(props: Props) {
  const { t, useStickAccess, loadSticks, setSticksVisible, setRelayUrl, dismissNotice } = props
  const state = useStickAccess(value => value)
  const [openId, setOpenId] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [blockingId, setBlockingId] = useState<string | null>(null)
  const [relayInput, setRelayInput] = useState('')
  const [relayDirty, setRelayDirty] = useState(false)
  const titleId = useId()

  useEffect(() => {
    loadSticks()
    setSticksVisible(true)
    return () => { setSticksVisible(false) }
  }, [loadSticks, setSticksVisible])

  useEffect(() => {
    if (!relayDirty && state.status !== null) setRelayInput(state.status.relayUrl)
  }, [state.status?.relayUrl, relayDirty])

  const relayText = relayStateText(t, state)
  const relayDot = state.status?.relayReady ? 'done' : state.status?.relayActive ? 'ongoing' : 'idle'

  if (state.phase === 'absent') return null
  return <section className={card.card} aria-labelledby={titleId}>
    <header className={card.cardHeader}>
      <div className={card.titleRow}>
        <h3 className={card.cardTitle} id={titleId}>{t('title')}</h3>
        {state.sticks.length > 0 && <Tag tone="neutral">{String(state.sticks.length)}</Tag>}
      </div>
      <Button variant="primary" size="sm" icon={<IconPlusOutlineMedium />} disabled={state.busy}
        onClick={() => { setAddOpen(true) }}>{t('add')}</Button>
    </header>
    <p className={card.muted}>{t('description')}</p>

    <div className={css.relayRow}>
      <Input className={css.relayInput ?? ''} aria-label={t('relayTitle')} placeholder={t('relayPlaceholder')}
        value={relayInput} onChange={(event) => { setRelayInput(event.target.value); setRelayDirty(true) }} />
      <Button variant="outline" size="sm" disabled={state.busy}
        onClick={() => { setRelayUrl(relayInput.trim()); setRelayDirty(false) }}>{t('relaySave')}</Button>
    </div>
    {relayText !== '' && <p className={css.relayState} role="status">
      <StateDot state={relayDot} size={8} />{relayText}
    </p>}

    {state.notice !== null && <p className={css.notice} role="status">
      <span className={css.noticeText}>{noticeText(t, state.notice)}</span>
      <Button variant="ghost" size="sm" onClick={dismissNotice}>{t('close')}</Button>
    </p>}

    {state.phase === 'loading' && state.sticks.length === 0 && <p className={card.muted} role="status">{t('loading')}</p>}
    {state.phase === 'failed' && <p className={card.muted} role="status">{t('failed')}</p>}
    {state.phase === 'ready' && state.sticks.length === 0 && <p className={card.muted}>{t('empty')}</p>}

    {state.sticks.length > 0 && <ul className={css.list}>
      {state.sticks.map(stick => <StickRow
        key={stick.deviceId}
        {...props}
        stick={stick}
        pending={state.pending.filter(row => row.stickId === stick.deviceId)}
        grants={state.grants.filter(grant => grant.stickId === stick.deviceId)}
        open={openId === stick.deviceId}
        busy={state.busy}
        blocking={blockingId === stick.deviceId}
        onToggle={() => { setOpenId(current => current === stick.deviceId ? null : stick.deviceId) }}
        onBlock={() => { setBlockingId(stick.deviceId) }}
        onCancelBlock={() => { setBlockingId(null) }}
        onConfirmBlock={() => { props.block(stick.deviceId); setBlockingId(null) }}
      />)}
    </ul>}

    <AddStickSheet {...props} open={addOpen} onClose={() => { setAddOpen(false) }} />
  </section>
}

type RowProps = Props & {
  stick: StickView
  pending: readonly PendingRequestView[]
  grants: readonly GrantView[]
  open: boolean
  busy: boolean
  blocking: boolean
  onToggle: () => void
  onBlock: () => void
  onCancelBlock: () => void
  onConfirmBlock: () => void
}

function StickRow(props: RowProps) {
  const { t, stick, pending, grants, open, busy, blocking, onToggle, onBlock, onCancelBlock, onConfirmBlock } = props
  const dot = pending.length > 0 ? 'warning' : grants.length > 0 ? 'done' : 'idle'
  return <li className={css.stick} data-open={open ? 'true' : undefined}>
    <div className={css.head}>
      <button type="button" className={css.headButton} aria-expanded={open} onClick={onToggle}>
        <StateDot state={dot} size={10} />
        <span className={css.identity}>
          <span className={css.name}>{stick.name}</span>
          <span className={css.meta}>{t('stickFingerprint', { fingerprint: stick.fingerprint })}</span>
        </span>
        {pending.length > 0 && <Tag tone="warning">{String(pending.length)}</Tag>}
        {grants.length > 0 && <Tag tone="neutral">{String(grants.length)}</Tag>}
        <IconChevronDownOutlineMedium className={open ? css.chevronOpen : css.chevron} />
      </button>
    </div>
    {open && <div className={css.body}>
      <div className={css.field}>
        <span className={css.fieldLabel}>{t('stickDeviceId')}</span>
        <span className={css.code}>{stick.deviceId}</span>
      </div>
      <p className={css.muted}>{t('stickAdded', { time: new Date(stick.addedAt).toLocaleString() })}</p>

      <section className={css.section} aria-label={t('pendingTitle')}>
        <h4 className={css.sectionTitle}>{t('pendingTitle')}</h4>
        {pending.length === 0 && <p className={css.muted}>{t('pendingEmpty')}</p>}
        {pending.map(request => <div className={css.pendingRow} key={request.linkId}>
          <div className={css.rowMain}>
            <span className={css.reported}>{t('reportedByPc')}</span>
            <span className={css.rowTitle}>{request.pcName}</span>
            <span className={css.rowMeta}>{t('system')}: {request.system} · {t('user')}: {request.user}</span>
            <span className={css.rowMeta}>{t('softwareVersion')}: {request.softwareVersion}</span>
            <span className={css.rowMeta}>{t('machineId')}: {request.machineId ?? '—'}</span>
            {request.machineId === null && <span className={css.rowMeta}>{t('machineIdMissing')}</span>}
            <span className={css.rowMeta}>{t('code')}: <code className={css.code}>{request.code}</code></span>
          </div>
          <div className={css.actions}>
            <Button variant="primary" size="sm" disabled={busy}
              onClick={() => { props.approve(request.stickId, request.linkId) }}>{t('approve')}</Button>
            <Button variant="ghost" size="sm" disabled={busy}
              onClick={() => { props.refuse(request.stickId, request.linkId) }}>{t('refuse')}</Button>
          </div>
        </div>)}
      </section>

      <section className={css.section} aria-label={t('approvedTitle')}>
        <h4 className={css.sectionTitle}>{t('approvedTitle')}</h4>
        {grants.length === 0 && <p className={css.muted}>{t('approvedEmpty')}</p>}
        {grants.map(grant => <div className={css.grantRow} key={grant.grantId}>
          <div className={css.rowMain}>
            <span className={css.rowTitle}>{grant.machineId ?? t('machineIdMissing')}</span>
            <span className={css.rowMeta}>{grant.expiresAt === null
              ? t('noExpiry')
              : t('expires', { time: new Date(grant.expiresAt).toLocaleString() })}</span>
          </div>
          <div className={css.actions}>
            <Button variant="ghost" size="sm" disabled={busy}
              onClick={() => { props.revoke(grant.grantId) }}>{t('revoke')}</Button>
          </div>
        </div>)}
      </section>

      {blocking
        ? <div className={css.confirm} role="alertdialog" aria-label={t('block')}>
          <span className={css.confirmText}>{t('blockConfirm')}</span>
          <div className={css.confirmActions}>
            <Button variant="ghost" size="sm" onClick={onCancelBlock}>{t('cancel')}</Button>
            <Button variant="primary" size="sm" disabled={busy} onClick={onConfirmBlock}>{t('blockConfirmAction')}</Button>
          </div>
        </div>
        : <div className={css.actions}>
          <Button variant="ghost" size="sm" disabled={busy} onClick={onBlock}>{t('block')}</Button>
        </div>}
    </div>}
  </li>
}

function AddStickSheet({ t, useStickAccess, registerStick, clearInvite, ...props }: Props & {
  open: boolean
  onClose: () => void
}) {
  const state = useStickAccess(value => value)
  const [cardText, setCardText] = useState('')
  const [mode, setMode] = useState<'ticket' | 'add'>('ticket')
  const close = (): void => { clearInvite(); setCardText(''); props.onClose() }
  const invite = state.invite?.invite
  return <Sheet open={props.open} onClose={close} title={t('addTitle')} closeLabel={t('close')}>
    <div className={css.dialogBody}>
      {invite !== undefined
        ? <div className={css.invite}>
          <h4 className={css.sectionTitle}>{t('inviteTitle')}</h4>
          <p className={css.muted}>{t('inviteHelp')}</p>
          <code className={css.inviteCode}>{invite}</code>
          <div className={css.actions}>
            <ConnectionsCopyButton text={invite} label={t('copyInvite')} copiedLabel={t('inviteCopied')} />
            <Button variant="ghost" size="sm" onClick={close}>{t('close')}</Button>
          </div>
        </div>
        : <form className={css.dialogBody} onSubmit={(event) => {
          event.preventDefault()
          if (cardText.trim() !== '') registerStick(cardText.trim(), mode)
        }}>
          <div className={css.field}>
            <label className={css.fieldLabel} htmlFor="stick-access-card">{t('addCardLabel')}</label>
            <Input id="stick-access-card" placeholder={t('addCardPlaceholder')} value={cardText}
              onChange={(event) => { setCardText(event.target.value) }} />
          </div>
          <div className={css.field}>
            <span className={css.fieldLabel}>{t('addMode')}</span>
            <SegmentedControl id="stick-access-mode" label={t('addMode')} value={mode}
              options={[{ value: 'ticket', label: t('addModeTicket') }, { value: 'add', label: t('addModeAdd') }]}
              onChange={(value) => { setMode(value) }} />
          </div>
          {state.notice !== null && (state.notice.kind === 'failed' || state.notice.kind === 'invalid-invite')
            && <p className={css.error} role="alert">{noticeText(t, state.notice)}</p>}
          <div className={css.actions}>
            <Button type="submit" variant="primary" size="sm" disabled={state.busy || cardText.trim() === ''}>{t('addSubmit')}</Button>
            <Button variant="ghost" size="sm" onClick={close}>{t('cancel')}</Button>
          </div>
        </form>}
    </div>
  </Sheet>
}
