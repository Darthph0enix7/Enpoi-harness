/** Compact "This device" card plus the single on-demand QR sheet. */
import { useEffect, useId, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import {
  Button, IconEyeOffOutlineMedium, IconEyeOutlineMedium, IconInfoOutlineMedium,
  IconRefreshOutlineMedium, IconWarningOutlineMedium, Sheet, StateDot, Switch, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConnectionsStatusView } from './connections-model.ts'
import type { RemoteConnectionContentProps } from './slots.ts'
import {
  addressLabel, bestAddress, connectionReach, hasLanAddress, isTokenBearing, maskUrl, reachTone,
} from './connections-ui.ts'
import { ConnectionsIconCopyButton, ConnectionsCopyButton, QrGlyph } from './ConnectionsCopyButton.tsx'
import { QrPreview } from './QrPreview.tsx'
import { PairingRequests } from './PairingRequests.tsx'
import css from './ConnectionsPage.module.css'

/** Renderer-derived section data, localized copy, and actions. */
export type ConnectionsDeviceCardProps = RemoteConnectionContentProps & PropsLocale<'remoteConnection'>

const TAILSCALE_DOWNLOAD = 'https://tailscale.com/download'

/**
 * Present this device in one compact row: reachability chip, remote switch,
 * primary address, and the remaining addresses. QR codes never appear here;
 * they open one sheet on demand.
 */
export function ConnectionsDeviceCard(props: ConnectionsDeviceCardProps) {
  const { t, useConnections, useRemoteConnection, setRemote, reloadConnections } = props
  const status = useConnections(state => state.status)
  const phase = useConnections(state => state.phase)
  const pendingRemote = useConnections(state => state.pendingRemote)
  const restartRequested = useConnections(state => state.restartRequested)
  const deployment = useRemoteConnection(state => state.deployment)
  const [confirming, setConfirming] = useState<boolean | null>(null)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [sheetAddress, setSheetAddress] = useState<string | null>(null)
  const [revealed, setRevealed] = useState(false)

  useEffect(() => {
    // The card is the only status consumer while Settings is open, so it owns
    // the poll. `ConnectionsController.load` diffs the answer, so an unchanged
    // poll no longer re-renders the card or jumps the page scroll.
    reloadConnections()
    const timer = setInterval(reloadConnections, 15_000)
    return () => { clearInterval(timer) }
  }, [reloadConnections])

  const usable = status !== null
  const busy = pendingRemote || restartRequested || phase === 'setting'
  const reach = status === null ? 'local' : connectionReach(status)
  const served = status?.tailscale.served === true
  const servedAddress = status?.addresses.find(address => address.kind === 'tailnet-dns')
  const installed = status?.tailscale.installed === true
  const exposed = status !== null && (status.remote.enabled || hasLanAddress(status))
  const primary = status === null ? undefined : bestAddress(status)
  const primaryUrl = primary?.loginUrl ?? primary?.url ?? ''
  const primaryMasked = isTokenBearing(primaryUrl)
  const others = status === null || primary === undefined
    ? []
    : status.addresses.filter(address => address.url !== primary.url)
  const restartRequired = status?.remote.restartRequired === true
  const restarting = status?.remote.restarting === true

  /** Open the one QR sheet, optionally pre-selecting a row's address. */
  const openSheet = (url?: string): void => {
    setSheetAddress(url ?? null)
    setRevealed(false)
    setSheetOpen(true)
  }

  const confirmSwitch = (): void => {
    if (confirming === null) return
    setRemote(confirming)
    setConfirming(null)
  }

  return <>
    <section className={css.card} aria-label={t('deviceTitle')}>
      {restartRequested && <div className={css.restartOverlay} role="alertdialog" aria-modal="true" aria-label={t('restarting')}>
        <StateDot state="ongoing" />
        <span className={css.restartOverlayText}>{t('restarting')}</span>
      </div>}
      <header className={css.cardHeader}>
        <div className={css.titleRow}>
          <h3 className={css.cardTitle}>{t('deviceTitle')}</h3>
          {usable && <Tag tone={reachTone(reach)} className={css.statusChip}>
            {t(reach === 'lan-tailscale' ? 'statusLanTailscale' : reach === 'tailscale' ? 'statusTailscale' : reach === 'lan' ? 'statusLan' : 'statusLocalOnly')}
          </Tag>}
        </div>
        <div className={css.switchRow}>
          <span className={css.switchLabel}>{t('remoteSwitchLabel')}</span>
          <Switch
            checked={status?.remote.enabled === true}
            label={t('remoteSwitchLabel')}
            disabled={!usable || busy}
            onChange={(next) => { setConfirming(next) }}
          />
          <Button
            variant="ghost"
            size="sm"
            className={css.iconButton}
            aria-label={t('reload')}
            title={t('reload')}
            disabled={phase === 'loading' || busy}
            onClick={reloadConnections}
          ><IconRefreshOutlineMedium /></Button>
        </div>
      </header>
      {usable && <p className={css.switchHint}>{t('lanAccessHint')}</p>}

      {!usable
        ? <p className={css.muted} role="status">{t(phase === 'error' ? 'loadFailed' : 'loading')}</p>
        : <>
          {confirming !== null && <div className={css.confirmRow} role="status">
            <span className={css.confirmText}>{t(confirming ? 'remoteEnableConfirm' : 'remoteDisableConfirm')}</span>
            <div className={css.confirmActions}>
              <Button variant="primary" size="sm" disabled={busy} onClick={confirmSwitch}>{t('restartConfirm')}</Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setConfirming(null) }}>{t('cancel')}</Button>
            </div>
          </div>}
          {restartRequired && confirming === null && <p className={css.inlineNotice} role="status">
            <StateDot state={restarting ? 'ongoing' : 'warning'} />
            {t(restarting ? 'restarting' : 'restartInline')}
          </p>}

          {primary !== undefined && <>
            <div className={css.primaryRow}>
              <div className={css.primaryText}>
                <span className={css.label}>{t('primaryAddress')}</span>
                <code className={css.url} title={primaryMasked && !revealed ? undefined : primaryUrl}>
                  {primaryMasked && !revealed ? maskUrl(primaryUrl) : primaryUrl}
                </code>
              </div>
              <div className={css.rowActions}>
                {primaryMasked && <Button
                  variant="ghost"
                  size="sm"
                  className={css.iconButton}
                  aria-label={revealed ? t('hideToken') : t('revealToken')}
                  title={revealed ? t('hideToken') : t('revealToken')}
                  onClick={() => { setRevealed(value => !value) }}
                >{revealed ? <IconEyeOffOutlineMedium /> : <IconEyeOutlineMedium />}</Button>}
                <ConnectionsCopyButton text={primaryUrl} label={t('copyAddress')} copiedLabel={t('addressCopied')} />
                <Button variant="outline" size="sm" icon={<QrGlyph />} onClick={() => { openSheet(primary.url) }}>
                  {t('showQr')}
                </Button>
              </div>
            </div>

            {others.length > 0 && <details className={css.addressFold}>
              <summary className={css.addressFoldSummary}>{t('otherAddresses')} ({String(others.length)})</summary>
              <ul className={css.addressList} aria-label={t('otherAddresses')}>
                {others.map(address => <li key={address.url} className={css.addressRow}>
                  <span className={css.addressLabel}>{addressLabel(address, t('deviceTitle'))}</span>
                  <code className={css.addressUrl} title={address.url}>{address.url}</code>
                  {!address.reachable && address.kind === 'lan' && <span className={css.afterRestart}>{t('afterRestart')}</span>}
                  <span className={css.rowActions}>
                    <ConnectionsIconCopyButton
                      text={address.loginUrl ?? address.url}
                      label={`${t('copyAddress')}: ${address.label}`}
                      copiedLabel={t('addressCopied')}
                    />
                    <Button
                      variant="ghost"
                      size="sm"
                      className={css.iconButton}
                      aria-label={`${t('showQr')}: ${address.label}`}
                      title={`${t('showQr')}: ${address.label}`}
                      onClick={() => { openSheet(address.url) }}
                    ><QrGlyph /></Button>
                  </span>
                </li>)}
              </ul>
            </details>}
          </>}

          <div className={css.tailscaleRow}>
            <span className={css.addressLabel}>{t('tailscaleTitle')}</span>
            <span className={css.tailscaleState}>{t(served ? 'tailscaleServedState' : 'tailscaleNotServedState')}</span>
            {servedAddress !== undefined
              ? <code className={css.addressUrl} title={servedAddress.url}>{servedAddress.url}</code>
              : <code className={css.tailscaleCmd}>dsh tailscale serve</code>}
          </div>
          {exposed && !served && <p className={css.hint}>
            <span className={css.hintIcon} aria-hidden="true"><IconInfoOutlineMedium /></span>
            {installed
              ? <span className={css.hintText}>{t('lanPlainHttpShort')}</span>
              : <span className={css.hintText}>
                {t('tailscaleInstallHint')}{' '}
                <a className={css.hintLink} href={TAILSCALE_DOWNLOAD} target="_blank" rel="noreferrer">{t('tailscaleInstall')}</a>
              </span>}
          </p>}
          {status.warning === 'lan-plain-http' && !exposed && <p className={css.hint}>
            <span className={css.hintIcon} aria-hidden="true"><IconWarningOutlineMedium /></span>
            <span className={css.hintText}>{t('lanPlainHttpShort')}</span>
          </p>}
        </>}
    </section>

    <QrSheet {...props} open={sheetOpen} initialAddress={sheetAddress}
      status={status} deploymentUrl={deployment?.url ?? null}
      onClose={() => { setSheetOpen(false) }} />
  </>
}

/** One QR, one segmented address picker, and the folded browser sign-in. */
function QrSheet({
  open, onClose, initialAddress, status, deploymentUrl, t, create, cancel, useRemoteConnection,
  useLoginLink, copyLink, useResource, useApproval, decide, dismiss,
}: ConnectionsDeviceCardProps & {
  open: boolean
  initialAddress: string | null
  status: ConnectionsStatusView | null
  deploymentUrl: string | null
  onClose: () => void
}) {
  const remote = useRemoteConnection(state => state)
  const link = useLoginLink(state => state)
  const pairingAvailable = useApproval(state => state.available)
  const [selectedUrl, setSelectedUrl] = useState<string | null>(initialAddress)
  const [linkRevealed, setLinkRevealed] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const signInRequests = useResource<'device-pairing'>('dsh-resource://device-pairing/requests?retry=0')
  const pendingSignIns = signInRequests.status === 'live' && (signInRequests.value?.requests.length ?? 0) > 0
  const headingId = useId()
  const reachable = status === null ? [] : status.addresses.filter(address => address.reachable)
  const pool = reachable.length > 0 ? reachable : (status?.addresses ?? [])
  // The picker's value must be one of `pool`; a primary MagicDNS row that is
  // not in the reachable pool would leave every tab unselected and slide the
  // indicator off its track (the 2.4 "Show QR" misalignment).
  const selected = pool.find(address => address.url === selectedUrl) ?? pool[0] ?? bestAddress(status ?? EMPTY_STATUS())
  const ticket = remote.phase === 'pending' ? remote.ticket : null
  useEffect(() => {
    if (open) setSelectedUrl(initialAddress)
  }, [open, initialAddress])
  useEffect(() => {
    setLinkRevealed(false)
  }, [selectedUrl])
  const loginUrl = link.url
  const loginToken = loginUrl !== null && isTokenBearing(loginUrl)
  const qrValue = ticket !== null && selected !== undefined
    ? withOrigin(ticket.url, selected.url)
    : selected?.url ?? ''
  const signInAvailable = deploymentUrl !== null && remote.deployment?.availability === 'available'
  const busy = remote.phase === 'creating' || remote.phase === 'cancelling'
  const regenerate = ticket !== null || remote.retainDetails || remote.phase === 'used' || remote.phase === 'expired' || remote.phase === 'replaced'

  return <>
    <Sheet
      open={open}
      onClose={onClose}
      title={t('qrSheetTitle')}
      closeLabel={t('close')}
      description={t('qrSheetDescription')}
      contentClassName={css.sheetContent ?? ''}
    >
      {pool.length > 1 && <label className={css.addressPicker}>
        <span className={css.label}>{t('qrAddressLabel')}</span>
        <select className={css.addressSelect} value={selected?.url ?? ''}
          onChange={(event) => { setSelectedUrl(event.target.value) }}>
          {pool.map(address => <option key={address.url} value={address.url}>
            {addressLabel(address, t('deviceTitle'))} · {address.host}
          </option>)}
        </select>
      </label>}

      <div className={css.qrStage}>
        {qrValue === ''
          ? <p className={css.muted}>{t('loading')}</p>
          : <button type="button" className={css.qrButton}
            aria-label={`${t('qr')}: ${selected === undefined ? '' : addressLabel(selected, t('deviceTitle'))}`}
            onClick={() => { setPreviewOpen(true) }}>
            <span className={css.qrFrame}>
              <QRCodeSVG value={qrValue} size={264} marginSize={2} level="M" role="img"
                aria-label={`${t('qr')}: ${selected === undefined ? '' : addressLabel(selected, t('deviceTitle'))}`}
                title={`${t('qr')}: ${selected === undefined ? '' : addressLabel(selected, t('deviceTitle'))}`}
                bgColor="#ffffff" fgColor="#000000" />
            </span>
          </button>}
        {ticket !== null && <p className={css.countdown} role="timer">{t('qrSignInActive')} · {t('qrSignInExpires', { time: `${String(remote.remainingSeconds)}s` })}</p>}
        {remote.phase === 'creating' && <p className={css.muted} role="status"><StateDot state="ongoing" /> {t('creating')}</p>}
      </div>


      <section className={css.sheetSection} aria-labelledby={`${headingId}-signin`}>
        <div className={css.sheetSectionHead}>
          <h3 id={`${headingId}-signin`} className={css.sheetSectionTitle}>{t('qrSignInTitle')}</h3>
          {ticket !== null && <Button variant="outline" size="sm" disabled={busy} onClick={cancel}>{t('qrSignInCancel')}</Button>}
          {ticket === null && signInAvailable && <Button variant="primary" size="sm" disabled={busy} onClick={create}>
            {t(regenerate ? 'qrSignInRegenerate' : 'qrSignInCreate')}
          </Button>}
        </div>
        <p className={css.muted}>{signInAvailable ? t('qrSignInDescription') : t('qrSignInUnavailable')}</p>
        {remote.deployment?.loginUrlAllowed === true && <div className={css.sheetUrlRow}>
          <code className={css.sheetUrl}>{loginUrl === null ? t('loading') : loginToken && !linkRevealed ? maskUrl(loginUrl) : loginUrl}</code>
          {loginToken && <Button
            variant="ghost"
            size="sm"
            className={css.iconButton}
            aria-label={linkRevealed ? t('hideToken') : t('revealToken')}
            title={linkRevealed ? t('hideToken') : t('revealToken')}
            onClick={() => { setLinkRevealed(value => !value) }}
          >{linkRevealed ? <IconEyeOffOutlineMedium /> : <IconEyeOutlineMedium />}</Button>}
          <Button variant="outline" size="sm" disabled={link.phase === 'copying'} onClick={copyLink}>{t('copyLink')}</Button>
        </div>}
        {link.copied && <p className={css.hint}>
          <span className={css.hintIcon} aria-hidden="true"><IconWarningOutlineMedium /></span>
          <span className={css.hintText}>{t('linkWarning')}</span>
        </p>}
        {remote.phase === 'used' && <p className={css.inlineNotice} role="status">{t('qrSignInUsed')}</p>}
        {remote.phase === 'expired' && <p className={css.inlineNotice} role="status">{t('qrSignInExpired')}</p>}
        {remote.phase === 'replaced' && <p className={css.inlineNotice} role="status">{t('qrSignInReplaced')}</p>}
        {remote.error !== null && <p className={css.error} role="alert">{t(remote.error)}</p>}
        {pairingAvailable && pendingSignIns && <PairingRequests
          {...{ t, useResource, useApproval, decide, dismiss }} />}
      </section>
    </Sheet>
    <QrPreview
      open={previewOpen}
      value={qrValue}
      title={`${t('qr')}: ${selected === undefined ? '' : addressLabel(selected, t('deviceTitle'))}`}
      detail={selected === undefined ? qrValue : `${addressLabel(selected, t('deviceTitle'))} · ${qrValue}`}
      closeLabel={t('close')}
      onClose={() => { setPreviewOpen(false) }}
    />
  </>
}

/** Empty status for the one render before the first read lands. */
function EMPTY_STATUS(): ConnectionsStatusView {
  return {
    remote: { enabled: false, applied: false, restartRequired: false, restarting: false },
    listeners: [], lan: { addresses: [] },
    tailscale: { installed: false, running: false, loggedIn: false, ips: [], served: false },
    addresses: [], updatedAt: 0,
  }
}

/** Rebase a login ticket URL onto one reachable address, preserving the credential. */
function withOrigin(ticketUrl: string, addressUrl: string): string {
  try {
    const ticket = new URL(ticketUrl)
    const address = new URL(addressUrl)
    ticket.protocol = address.protocol
    ticket.hostname = address.hostname
    ticket.port = address.port
    return ticket.href
  } catch {
    return ticketUrl
  }
}
