/** The Connections page: pending joins above one compact device card. */
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { RemoteConnectionContentProps } from './slots.ts'
import { ConnectionsDeviceCard } from './ConnectionsDeviceCard.tsx'
import { shortFingerprint } from './connections-ui.ts'
import css from './ConnectionsPage.module.css'

/**
 * Compose the pending-join banner with the compact device card. Paired
 * devices and the Sync seat are rendered by the settings shell below this
 * content, so this component never stacks a second wall of cards.
 */
export function ConnectionsPanel(props: RemoteConnectionContentProps & PropsLocale<'remoteConnection'>) {
  const remoteOff = props.useConnections(state => state.status?.remote.enabled === false)
  return <div className={css.page}>
    {remoteOff && <p className={css.remoteOffBanner} role="status">{props.t('remoteOffHint')}</p>}
    <PendingJoins {...props} />
    <ConnectionsDeviceCard {...props} />
  </div>
}

/** Inline accept/deny banner for joins waiting on this device. */
function PendingJoins({ t, usePairs, accept, deny }: Pick<RemoteConnectionContentProps, 'usePairs' | 'accept' | 'deny'> & PropsLocale<'remoteConnection'>) {
  const pending = usePairs(state => state.pending)
  if (pending.length === 0) return null
  return <section className={css.pendingBanner} aria-label={t('pendingTitle')}>
    {pending.map(request => <div className={css.pendingRow} key={request.requestId}>
      <div className={css.pendingText}>
        <span className={css.pendingName}>{t('pendingWants', {
          name: request.deviceName,
          fingerprint: shortFingerprint(request.fingerprint),
        })}</span>
      </div>
      <div className={css.pendingActions}>
        <Button variant="primary" size="sm" onClick={() => { accept(request.requestId) }}>{t('accept')}</Button>
        <Button variant="ghost" size="sm" onClick={() => { deny(request.requestId) }}>{t('deny')}</Button>
      </div>
    </div>)}
  </section>
}
