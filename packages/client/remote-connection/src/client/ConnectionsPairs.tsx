/** Paired devices, invite/join, and pending confirmations for the Connections page. */
import { useEffect, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConnectionsPairsFace } from './connections-controller.ts'
import card from './RemoteConnectionSection.module.css'

type Props = InjectFace<ConnectionsPairsFace> & PropsLocale<'connections'>

/**
 * Render the symmetric-pair management panel. It is registered into the
 * Remote connection extensions seat today and into the p1 Connections slot
 * (`settings.connections.pairs`) when that page is present.
 * @param props - snapshot hook, actions, and localized copy.
 * @returns the paired-device panel.
 */
export function ConnectionsPairs(props: Props) {
  const { t, useConnections, load, invite, join, accept, deny, remove, rename, rekey, dismiss } = props
  const state = useConnections(value => value)
  const [joinCode, setJoinCode] = useState('')
  const [renaming, setRenaming] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  useEffect(() => { load() }, [load])
  return <section className={card.card} aria-label={t('title')}>
    <header className={card.cardHeader}>
      <h3 className={card.methodTitle}>{t('title')}</h3>
    </header>
    <p className={card.description}>{t('description')}</p>
    {state.phase === 'loading' && <p className={card.description} role="status">{t('loading')}</p>}
    {state.phase === 'failed' && <p className={card.description} role="status">{t('failed')}</p>}
    {state.notice !== null && <p className={card.description} role="status">
      {state.notice.text} <Button size="sm" variant="outline" onClick={dismiss}>{t('dismiss')}</Button>
    </p>}
    <dl className={card.description}>
      <dt>{t('thisDevice')}</dt>
      <dd>{state.deviceName} · {state.deviceId}</dd>
      <dt>{t('endpoints')}</dt>
      <dd>{state.endpoints.map(endpoint => endpoint.url).join(', ') || '—'}</dd>
    </dl>
    <div>
      <Button size="sm" disabled={state.busy} onClick={invite}>{t('createInvite')}</Button>
      {state.invite !== null && <div role="status">
        <p>{t('inviteLabel')}: <code>{state.invite}</code></p>
        {state.inviteExpiresAt !== null && <p>{t('inviteExpires', { time: new Date(state.inviteExpiresAt).toLocaleTimeString() })}</p>}
      </div>}
    </div>
    <div>
      <h4>{t('joinTitle')}</h4>
      <input
        aria-label={t('joinTitle')}
        placeholder={t('joinPlaceholder')}
        value={joinCode}
        onChange={(event) => { setJoinCode(event.target.value) }}
      />
      <Button size="sm" disabled={state.busy || joinCode.trim() === ''}
        onClick={() => { join(joinCode.trim()); setJoinCode('') }}>{t('join')}</Button>
    </div>
    <h4>{t('pending')}</h4>
    {state.pending.length === 0 && <p>{t('noPending')}</p>}
    <ul>
      {state.pending.map(request => <li key={request.requestId}>
        <span>{t('pendingDetail', { name: request.deviceName, fingerprint: request.fingerprint })}</span>{' '}
        <Button size="sm" disabled={state.busy} onClick={() => { accept(request.requestId) }}>{t('accept')}</Button>{' '}
        <Button size="sm" variant="outline" disabled={state.busy} onClick={() => { deny(request.requestId) }}>{t('deny')}</Button>
      </li>)}
    </ul>
    <h4>{t('paired')}</h4>
    {state.pairs.length === 0 && <p>{t('noPairs')}</p>}
    <ul>
      {state.pairs.map(pair => <li key={pair.deviceId}>
        <span>{t('pairDetail', { alias: pair.alias, fingerprint: pair.fingerprint || '—' })}</span>{' '}
        {pair.lastSeen === undefined ? <span>{t('neverSeen')}</span>
          : <span>{t('lastSeen', { time: new Date(pair.lastSeen).toLocaleString() })}</span>}{' '}
        <Button size="sm" variant="outline" disabled={state.busy} onClick={() => {
          setRenaming(pair.deviceId)
          setRenameValue(pair.name)
        }}>{t('rename')}</Button>{' '}
        <Button size="sm" variant="outline" disabled={state.busy} onClick={() => { rekey(pair.deviceId) }} title={t('rekeyHint')}>{t('rekey')}</Button>{' '}
        <Button size="sm" variant="outline" disabled={state.busy} onClick={() => { remove(pair.deviceId) }}>{t('remove')}</Button>
        {renaming === pair.deviceId && <div>
          <input aria-label={t('renamePrompt')} value={renameValue} onChange={(event) => { setRenameValue(event.target.value) }} />
          <Button size="sm" disabled={renameValue.trim() === ''} onClick={() => {
            rename(pair.deviceId, renameValue.trim())
            setRenaming(null)
          }}>{t('rename')}</Button>
        </div>}
      </li>)}
    </ul>
  </section>
}
