/** Device card, remote switch, Tailscale hint, and the paid Phase 2 placeholders. */
import { useEffect } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { Button, IconWarningOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConnectionsStatusView } from './connections-model.ts'
import type { RemoteConnectionContentProps } from './slots.ts'
import css from './RemoteConnectionSection.module.css'

/** Renderer-derived section data, localized copy, and actions. */
export type ConnectionsDeviceCardProps = RemoteConnectionContentProps & PropsLocale<'remoteConnection'>

/**
 * Present this device's listeners, the remote switch, the Tailscale state, and
 * the "Paired devices" / "Sync" placeholders Phase 2 fills.
 */
export function ConnectionsDeviceCard(props: ConnectionsDeviceCardProps) {
  const { t, useConnections, useRemoteConnection, setRemote, reloadConnections, pairsAvailable } = props
  const status = useConnections(state => state.status)
  const phase = useConnections(state => state.phase)
  const pending = useConnections(state => state.pendingRemote)
  const ticket = useRemoteConnection(state => state.phase === 'pending' ? state.ticket : null)
  const usable = status != null && status.remote != null && status.tailscale != null
  const remote = usable ? status.remote : undefined
  const busy = pending || phase === 'setting'
  // Read on mount and refresh while this page is visible; an unrendered page
  // (for example a benchmark fixture) issues no Connections RPC.
  useEffect(() => {
    reloadConnections()
    const timer = setInterval(reloadConnections, 15_000)
    return () => clearInterval(timer)
  }, [reloadConnections])
  return <section className={css.card} aria-label={t('deviceTitle')}>
    <header className={css.cardHeader}>
      <h3 className={css.methodTitle}>{t('deviceTitle')}</h3>
      <div className={css.cardActions}>
        <Button
          variant={remote?.enabled === true ? 'outline' : 'primary'}
          size="sm"
          disabled={status === null || busy}
          onClick={() => { setRemote(remote?.enabled !== true) }}
        >
          {t(remote?.enabled === true ? 'remoteDisable' : 'remoteEnable')}
        </Button>
        <Button variant="outline" size="sm" disabled={phase === 'loading'} onClick={reloadConnections}>{t('reload')}</Button>
      </div>
    </header>
    {!usable
      ? <p className={css.description} role="status">{t(phase === 'error' ? 'loadFailed' : 'loading')}</p>
      : <>
        <p className={css.description}>{t('deviceDescription')}</p>
        <ul className={css.addressList} aria-label={t('addressesTitle')}>
          {(status.addresses ?? []).map(address => <li key={address.url} className={css.addressRow}>
            <span className={css.addressLabel}>{address.label}</span>
            <code className={css.linkUrl}>{address.loginUrl ?? address.url}</code>
            {ticket !== null && <QRCodeSVG className={css.qr} value={withOrigin(ticket.url, address.url)} size={120} marginSize={2} level="M" role="img" aria-label={`${t('qr')}: ${address.label}`} title={`${t('qr')}: ${address.label}`} />}
          </li>)}
        </ul>
        {remote?.restartRequired === true && <div className={css.caution} role="status">
          <span className={css.cautionIcon} aria-hidden="true"><IconWarningOutlineMedium /></span>
          <div className={css.cautionBody}>
            <p className={css.warning}>{t(remote.restarting ? 'restarting' : 'restartRequired')}</p>
          </div>
        </div>}
        {status.warning === 'lan-plain-http' && <div className={css.caution} role="status">
          <span className={css.cautionIcon} aria-hidden="true"><IconWarningOutlineMedium /></span>
          <div className={css.cautionBody}><p className={css.warning}>{t('lanPlainHttp')}</p></div>
        </div>}
        <TailscaleHint t={t} status={status as ConnectionsStatusView} />
        <div className={css.placeholderSection}>
          <h4 className={css.methodTitle}>{t('pairedDevicesTitle')}</h4>
          <p className={css.description}>{t(pairsAvailable ? 'pairedDevicesReady' : 'pairedDevicesComing')}</p>
        </div>
        <div className={css.placeholderSection}>
          <h4 className={css.methodTitle}>{t('syncTitle')}</h4>
          <p className={css.description}>{t(pairsAvailable ? 'syncReady' : 'syncComing')}</p>
        </div>
      </>}
  </section>
}

function TailscaleHint({ t, status }: { t: ConnectionsDeviceCardProps['t']; status: ConnectionsStatusView }) {
  const ts = status.tailscale
  const state = ts.served
    ? t('tailscaleServed', { url: ts.url ?? '' })
    : ts.installed
      ? t(ts.running ? (ts.loggedIn ? 'tailscaleReady' : 'tailscaleLogin') : 'tailscaleStopped')
      : t('tailscaleMissing')
  return <div className={css.field}>
    <h4 className={css.methodTitle}>{t('tailscaleTitle')}</h4>
    <p className={css.description}>{state}</p>
    {!ts.served && <p className={css.description}>{t('tailscaleHint')}</p>}
  </div>
}

/** Rebase a login ticket URL onto one reachable address, preserving the one-use credential. */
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
