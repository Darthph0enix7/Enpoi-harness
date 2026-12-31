/** Stick-side model sharing: one compact password prompt with clear states. */
import { useEffect, useId, useState } from 'react'
import { Button, Input, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { SharingStickStateView } from '@deepseek-ai/dsh-llm-shared/types'
import type { StickSharingStickFace } from './stick-sharing-stick-controller.ts'
import css from './StickSharing.module.css'

type Props = InjectFace<StickSharingStickFace> & PropsLocale<'stickSharing'>

function reasonText(t: Props['t'], reason: string): string | undefined {
  switch (reason) {
    case 'finish': return t('reasonFinish')
    case 'unplug': return t('reasonUnplug')
    case 'revoked': return t('reasonRevoked')
    case 'sharing-removed': return t('reasonSharingRemoved')
    case 'password-changed': return t('reasonPasswordChanged')
    case 'link-lost': return t('reasonLinkLost')
    case 'idle': return t('reasonIdle')
    case 'replaced': return t('reasonReplaced')
    case 'server-restart': return t('reasonServerRestart')
    case 'grant-changed': return t('reasonGrantChanged')
    case 'shutdown': return t('reasonShutdown')
    default: return undefined
  }
}

function stateText(t: Props['t'], view: SharingStickStateView): string {
  if (view.active) return t('stickActive')
  if (view.locked) return t('stickLocked')
  if (!view.hasLink && view.endedReason === undefined) return t('stickNoLink')
  if (!view.configured) return t('stickNotConfigured')
  if (view.lastError?.code === 'wrong-password') {
    return t('stickWrongPassword', { triesLeft: String(view.lastError.triesLeft ?? view.triesLeft) })
  }
  if (view.endedReason !== undefined) {
    const reason = reasonText(t, view.endedReason)
    return reason === undefined ? t('stickEndedPlain') : t('stickEnded', { reason })
  }
  if (!view.hasLink) return t('stickNoLink')
  return t('stickDescription')
}

/**
 * Render the stick-side model sharing card.
 * @param props - controller face and locale.
 * @returns the compact password prompt and its states.
 */
export function StickSharingSection(props: Props) {
  const { t, useStickSharingStick, loadSharing, signInSharing, endSharingLease, dismissSharingNotice } = props
  const state = useStickSharingStick(value => value)
  const [password, setPassword] = useState('')
  const titleId = useId()
  const inputId = useId()
  const absent = state.phase === 'absent'

  useEffect(() => {
    loadSharing()
    if (absent) return undefined
    const timer = setInterval(() => { loadSharing() }, 1_000)
    return () => { clearInterval(timer) }
  }, [loadSharing, absent])

  if (absent) return null
  const view = state.view
  const canSignIn = view !== null && !view.active && !view.locked && view.configured && view.hasLink
  const submit = (): void => {
    if (password.length === 0) return
    signInSharing(password)
    setPassword('')
  }
  return <section className={css.section} aria-labelledby={titleId}>
    <header>
      <h3 className={css.sectionTitle} id={titleId}>{t('stickTitle')}</h3>
      <p className={css.muted}>{t('stickDescription')}</p>
    </header>
    {state.phase === 'loading' && view === null && <p className={css.muted} role="status">{t('loading')}</p>}
    {state.phase === 'failed' && <p className={css.muted} role="status">{t('stickFailed', { error: '' })}</p>}
    {view !== null && <div className={css.field}>
      <span className={css.relayState} role="status">
        <StateDot state={view.active ? 'done' : view.locked ? 'warning' : 'idle'} size={8} />
        {stateText(t, view)}
      </span>
      {view.active && <span className={css.rowMeta}>{view.models.length === 0
        ? t('stickModelsEmpty')
        : t('stickActiveModels', { models: view.models.map(model => model.name).join(', ') })}</span>}
      {view.lastError?.code === 'wrong-password' && view.triesLeft > 0 && <span className={css.rowMeta}>
        {t('stickTriesLeft', { triesLeft: String(view.triesLeft) })}
      </span>}
    </div>}
    {view !== null && view.active && <div className={css.actions}>
      <Button variant="outline" size="sm" disabled={state.busy} onClick={endSharingLease}>{t('stickEnd')}</Button>
    </div>}
    {canSignIn && <form className={css.field} onSubmit={(event) => { event.preventDefault(); submit() }}>
      <label className={css.fieldLabel} htmlFor={inputId}>{t('stickPasswordLabel')}</label>
      <Input id={inputId} type="password" autoComplete="off" placeholder={t('stickPasswordPlaceholder')}
        value={password} onChange={(event) => { setPassword(event.target.value) }} />
      <div className={css.actions}>
        <Button type="submit" variant="primary" size="sm" disabled={state.busy || password.length === 0}>
          {state.busy ? t('stickSigningIn') : t('stickSignIn')}
        </Button>
      </div>
    </form>}
    {state.notice !== null && <p className={css.notice} role="status">
      <span className={css.noticeText}>{t('stickFailed', { error: state.notice.detail ?? '' })}</span>
      <Button variant="ghost" size="sm" onClick={dismissSharingNotice}>{t('close')}</Button>
    </p>}
  </section>
}
