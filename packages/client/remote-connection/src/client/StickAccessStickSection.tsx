/** Stick-side USB access section: card, invite import, state, code, ask again, disconnect. */
import { useEffect, useId, useState } from 'react'
import { Button, Input, SegmentedControl, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { StickAccessStickFace, StickAccessStickState, StickFinishStopped } from './stick-access-stick-controller.ts'
import { ConnectionsCopyButton } from './ConnectionsCopyButton.tsx'
import card from './ConnectionsPage.module.css'
import css from './StickAccess.module.css'

type Props = InjectFace<StickAccessStickFace> & PropsLocale<'stickAccess'>

function stateLabel(t: Props['t'], state: StickAccessStickState): string {
  switch (state.view?.state ?? 'disconnected') {
    case 'waiting': return t('stateWaiting')
    case 'approved': return t('stateApproved')
    case 'refused': return t('stateRefused')
    case 'revoked': return t('stateRevoked')
    default: return t('stateDisconnected')
  }
}

function enrolmentLabel(t: Props['t'], value: 'pending' | 'done' | 'failed'): string {
  switch (value) {
    case 'pending': return t('stickEnrolmentPending')
    case 'done': return t('stickEnrolmentDone')
    case 'failed': return t('stickEnrolmentFailed')
  }
}

function relayStateLabel(t: Props['t'], value: string): string {
  switch (value) {
    case 'connecting': return t('stickRelayConnecting')
    case 'signing-in': return t('stickRelaySigningIn')
    case 'ready': return t('stickRelayReady')
    case 'reconnecting': return t('stickRelayReconnecting')
    case 'closed': return t('stickRelayClosed')
    default: return value
  }
}

function stoppedLabel(t: Props['t'], item: StickFinishStopped): string {
  switch (item) {
    case 'agent': return t('stickStoppedAgent')
    case 'commands': return t('stickStoppedCommands')
    case 'terminal': return t('stickStoppedTerminal')
    case 'remote': return t('stickStoppedRemote')
  }
}

function noticeText(t: Props['t'], state: StickAccessStickState): string | undefined {
  const notice = state.notice
  if (notice === null) return undefined
  switch (notice.kind) {
    case 'invalid-invite': return t('stickInvalidInvite')
    case 'mode-failed': return t('stickModeFailed', { error: notice.detail ?? '' })
    case 'failed': return t('stickFailed', { error: notice.detail ?? '' })
  }
}

/**
 * Render the stick-side USB access card.
 * @param props - controller face and locale.
 * @returns the card with card text, invite field, state, and actions.
 */
export function StickAccessStickSection(props: Props) {
  const {
    t, useStickAccessStick, loadStickState, importInvite, askAgain, disconnect,
    dismissNotice, setRemoteMode, stop, finish, cancelFinish,
  } = props
  const state = useStickAccessStick(value => value)
  const [invite, setInvite] = useState('')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const titleId = useId()
  const absent = state.phase === 'absent'

  useEffect(() => {
    loadStickState()
    if (absent) return undefined
    const timer = setInterval(() => { loadStickState() }, 1_000)
    return () => { clearInterval(timer) }
  }, [loadStickState, absent])

  const view = state.view
  const hasInvite = view?.hasInvite === true
  const asking = view?.state === 'waiting' || view?.state === 'approved'
  const notice = noticeText(t, state)
  const dot = view?.state === 'approved' ? 'done' : view?.state === 'waiting' ? 'ongoing' : 'idle'

  if (absent) return null
  return <section className={card.card} aria-labelledby={titleId}>
    <header className={card.cardHeader}>
      <div className={card.titleRow}>
        <h3 className={card.cardTitle} id={titleId}>{t('stickTitle')}</h3>
      </div>
    </header>
    <p className={card.muted}>{t('stickDescription')}</p>

    <div className={css.section}>
      <div className={css.actions}>
        <Button variant="ghost" size="sm" aria-expanded={advancedOpen}
          onClick={() => { setAdvancedOpen(open => !open) }}>{t('stickAdvanced')}</Button>
      </div>
      {advancedOpen && <>
        {view !== null && <div className={css.field}>
          <span className={css.fieldLabel}>{t('stickCard')}</span>
          <code className={css.inviteCode}>{view.card}</code>
          <div className={css.actions}>
            <ConnectionsCopyButton text={view.card} label={t('stickCardCopy')} copiedLabel={t('stickCardCopied')} />
          </div>
        </div>}

        <form className={css.field} onSubmit={(event) => {
          event.preventDefault()
          if (invite.trim() === '') return
          void importInvite(invite.trim())
          setInvite('')
        }}>
          <label className={css.fieldLabel} htmlFor="stick-access-invite">{t('stickInvite')}</label>
          <Input id="stick-access-invite" placeholder={t('stickInvitePlaceholder')} value={invite}
            onChange={(event) => { setInvite(event.target.value) }} />
          <div className={css.actions}>
            <Button type="submit" variant="primary" size="sm" disabled={state.busy || invite.trim() === ''}>{t('stickImport')}</Button>
          </div>
        </form>
      </>}
    </div>

    <div className={css.field}>
      <span className={css.fieldLabel}>{t('stickState')}</span>
      <span className={css.relayState} role="status">
        <StateDot state={dot} size={8} />{stateLabel(t, state)}
      </span>
      {view?.code !== undefined && <span className={css.rowMeta}>{t('stickCode')}: <code className={css.code}>{view.code}</code></span>}
      {view?.ownerName !== undefined && <span className={css.rowMeta}>{t('stickOwner', { name: view.ownerName })}</span>}
      {view?.relayUrl !== undefined && <span className={css.rowMeta}>{t('stickRelay', { url: view.relayUrl })}</span>}
      {view?.enrolment !== undefined && <span className={css.rowMeta} role="status">
        {t('stickEnrolment')}: {enrolmentLabel(t, view.enrolment)}
      </span>}
      {view?.relayState !== undefined && <span className={css.rowMeta} role="status">
        {t('stickRelayState')}: {relayStateLabel(t, view.relayState)}
      </span>}
      {view?.lastError !== undefined && <p className={css.error} role="alert">
        {t('stickLastError', { error: view.lastError })}
      </p>}
      {state.loadError !== undefined && <p className={css.error} role="alert">
        {t('stickLoadError', { error: state.loadError })}
      </p>}
      {!hasInvite && view?.hasEnrolment !== true && <span className={css.muted}>{t('stickNoInvite')}</span>}
    </div>

    {notice !== undefined && <p className={css.notice} role="status">
      <span className={css.noticeText}>{notice}</span>
      <Button variant="ghost" size="sm" onClick={dismissNotice}>{t('close')}</Button>
    </p>}

    {view?.state === 'approved' && <section className={css.section} aria-label={t('stickRemoteTitle')}>
      <h4 className={css.sectionTitle}>{t('stickRemoteTitle')}</h4>
      <p className={css.rowMeta}>{t('stickConnectedDevice', {
        name: view.connectedDevice ?? t('stickConnectedDeviceUnknown'),
      })}</p>
      <div className={css.field}>
        <span className={css.fieldLabel}>{t('stickMode')}</span>
        <SegmentedControl id="stick-access-remote-mode" label={t('stickMode')} value={view.mode}
          disabled={state.busy}
          options={[
            { value: 'allow', label: t('stickModeAllow') },
            { value: 'ask', label: t('stickModeAsk') },
            { value: 'off', label: t('stickModeOff') },
          ]}
          onChange={(value) => { setRemoteMode(value) }} />
      </div>
      {view.mode === 'off' && <p className={css.muted}>{t('stickModeOffNote')}</p>}
      {view.modeNotSaved === true && <p className={css.error} role="alert">{t('stickModeNotSaved')}</p>}
      <p className={css.rowMeta}>{t('stickRunningCommands', { count: String(view.runningCommands) })}</p>
      <div className={css.actions}>
        <Button variant="outline" size="sm" disabled={state.busy} onClick={stop}>{t('stickStop')}</Button>
      </div>
      <p className={css.muted}>{t('stickStopNote')}</p>
    </section>}

    <div className={css.actions}>
      <Button variant="outline" size="sm" disabled={state.busy || (!hasInvite && view?.enrolment !== 'failed') || asking} onClick={askAgain}>{t('stickAskAgain')}</Button>
      <Button variant="ghost" size="sm" disabled={state.busy || (!hasInvite && view?.hasEnrolment !== true)} onClick={disconnect}>{t('stickDisconnect')}</Button>
    </div>

    <section className={css.section} aria-label={t('stickFinishTitle')}>
      <h4 className={css.sectionTitle}>{t('stickFinishTitle')}</h4>
      <p className={css.muted}>{t('stickFinishNote')}</p>
      {state.finished
        ? <p className={css.rowMeta} role="status">
          {state.finishSaved === false ? t('stickFinishDoneUnsaved') : t('stickFinishDone')}
        </p>
        : state.finishBusy
          ? <div className={css.actions}>
            <p className={css.rowMeta} role="alert">{t('stickFinishConfirm')}</p>
            <Button variant="primary" size="sm" disabled={state.finishing}
              onClick={() => { finish({ confirmed: true }) }}>{t('stickFinishConfirmAction')}</Button>
            <Button variant="ghost" size="sm" disabled={state.finishing}
              onClick={cancelFinish}>{t('cancel')}</Button>
          </div>
          : <div className={css.actions}>
            <Button variant="outline" size="sm" disabled={state.busy || state.finishing}
              onClick={() => { finish() }}>{t('stickFinish')}</Button>
          </div>}
      {state.finishPending && <p className={css.rowMeta} role="status">{t('stickFinishStillRunning')}</p>}
      {state.finishError !== undefined && <div className={css.section} role="alert">
        <p className={css.error}>{t('stickFinishFailed', { error: state.finishError })}</p>
        {state.finishStopped.length > 0 && <p className={css.rowMeta} role="status">
          {t('stickFinishStopped', { items: state.finishStopped.map(item => stoppedLabel(t, item)).join(', ') })}
        </p>}
        <div className={css.actions}>
          <Button variant="outline" size="sm" disabled={state.finishing}
            onClick={() => { finish() }}>{t('stickFinishRetry')}</Button>
          <Button variant="ghost" size="sm" disabled={state.finishing}
            onClick={() => { finish({ force: true }) }}>{t('stickFinishEndAnyway')}</Button>
        </div>
      </div>}
    </section>
  </section>
}
