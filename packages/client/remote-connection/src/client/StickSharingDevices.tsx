/** Owner-side model sharing: password, data-driven default, shared models, locked sticks, and leases. */
import { useEffect, useId, useState } from 'react'
import { Button, Input, SegmentedControl, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  OfferableModelView,
  SharedModelRefView,
  SharingDefaultSelectorView,
  SharingStatusView,
} from '@deepseek-ai/dsh-llm-shared/types'
import type { StickSharingFace, StickSharingNotice, StickSharingState } from './stick-sharing-controller.ts'
import css from './StickSharing.module.css'

type Props = InjectFace<StickSharingFace> & PropsLocale<'stickSharing'>

function noticeText(t: Props['t'], notice: StickSharingNotice): string {
  switch (notice.kind) {
    case 'saved': return t('passwordSaved')
    case 'removed': return t('passwordRemoved')
    case 'default-saved': return t('defaultSaved')
    case 'models-saved': return t('sharedModelsSaved')
    case 'unlocked': return t('unlocked')
    case 'password-too-short': return t('passwordTooShort')
    case 'invalid-selector': return t('defaultFailed', { error: '' })
    case 'invalid-models': return t('sharedModelsFailed', { error: '' })
    case 'failed': return t('passwordFailed', { error: notice.detail ?? '' })
  }
}

function selectorText(t: Props['t'], selector: SharingDefaultSelectorView): string {
  switch (selector.kind) {
    case 'none': return t('defaultCurrentNone')
    case 'family': return t('defaultCurrentFamily', { family: selector.family })
    case 'model': return t('defaultCurrentModel', { provider: selector.provider, model: selector.model })
  }
}

/**
 * Render the owner-side model sharing card.
 * @param props - controller face and locale.
 * @returns the card with password, default, shared models, locked sticks, and leases.
 */
export function StickSharingDevices(props: Props) {
  const { t, useStickSharing, loadSharing, dismissSharingNotice } = props
  const state = useStickSharing(value => value)
  const titleId = useId()

  useEffect(() => {
    loadSharing()
  }, [loadSharing])

  if (state.phase === 'absent') return null
  return <section className={css.section} aria-labelledby={titleId}>
    <header>
      <h3 className={css.sectionTitle} id={titleId}>{t('ownerTitle')}</h3>
      <p className={css.muted}>{t('ownerDescription')}</p>
    </header>
    {state.phase === 'loading' && state.status === null && <p className={css.muted} role="status">{t('loading')}</p>}
    {state.phase === 'failed' && <p className={css.muted} role="status">{t('failed')}</p>}
    {state.notice !== null && <p className={css.notice} role="status">
      <span className={css.noticeText}>{noticeText(t, state.notice)}</span>
      <Button variant="ghost" size="sm" onClick={dismissSharingNotice}>{t('close')}</Button>
    </p>}
    {state.status !== null && <SharingBody {...props} state={state} status={state.status} />}
  </section>
}

function SharingBody(props: Props & { state: StickSharingState; status: SharingStatusView }) {
  const { status } = props
  return <>
    <PasswordSection {...props} status={status} />
    <DefaultSection {...props} status={status} />
    <SharedModelsSection {...props} status={status} />
    <LockedSection {...props} status={status} />
    <LeasesSection {...props} status={status} />
  </>
}

function PasswordSection({
  t, status, state, setSharingPassword, removeSharingPassword,
}: Props & { state: StickSharingState; status: SharingStatusView }) {
  const { busy } = state
  const [editing, setEditing] = useState(false)
  const [password, setPassword] = useState('')
  const inputId = useId()
  const submit = (): void => {
    if (password.length < 8) return
    setSharingPassword(password)
    setPassword('')
    setEditing(false)
  }
  return <section className={css.section} aria-label={t('passwordTitle')}>
    <h4 className={css.sectionTitle}>{t('passwordTitle')}</h4>
    <p className={css.muted}>{status.passwordSet ? t('passwordSet') : t('passwordNotSet')}</p>
    {status.passwordDamaged && <p className={css.error} role="alert">{t('passwordFailed', { error: '' })}</p>}
    {(!status.passwordSet || editing) && <div className={css.field}>
      <label className={css.fieldLabel} htmlFor={inputId}>{t('passwordInput')}</label>
      <Input id={inputId} type="password" autoComplete="off" placeholder={t('passwordPlaceholder')}
        value={password} onChange={(event) => { setPassword(event.target.value) }} />
      <div className={css.actions}>
        <Button variant="primary" size="sm" disabled={busy || password.length < 8} onClick={submit}>
          {t('passwordSetAction')}
        </Button>
        {status.passwordSet && <Button variant="ghost" size="sm" onClick={() => { setEditing(false); setPassword('') }}>{t('cancel')}</Button>}
      </div>
    </div>}
    {status.passwordSet && !editing && <div className={css.actions}>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => { setEditing(true) }}>{t('passwordChangeAction')}</Button>
      <Button variant="ghost" size="sm" disabled={busy} onClick={removeSharingPassword}>{t('passwordRemoveAction')}</Button>
    </div>}
  </section>
}

function DefaultSection({
  t, status, state, loadOfferableModels, setSharingDefault,
}: Props & { state: StickSharingState; status: SharingStatusView }) {
  const { busy, offerable, offerablePhase } = state
  const [kind, setKind] = useState<SharingDefaultSelectorView['kind']>(status.defaultSelector.kind)
  const [family, setFamily] = useState(status.defaultSelector.kind === 'family' ? status.defaultSelector.family : '')
  const [selected, setSelected] = useState<OfferableModelView | null>(null)
  const [search, setSearch] = useState('')
  const familyId = useId()
  const searchId = useId()
  const query = search.trim().toLowerCase()
  const matches = query === ''
    ? offerable
    : offerable.filter(model => `${model.name} ${model.model} ${model.provider}`.toLowerCase().includes(query))
  const shown = matches.slice(0, 20)
  const save = (): void => {
    if (kind === 'none') setSharingDefault({ kind: 'none' })
    else if (kind === 'family') setSharingDefault({ kind: 'family', family: family.trim() })
    else if (selected !== null) setSharingDefault({ kind: 'model', provider: selected.provider, model: selected.model })
  }
  return <section className={css.section} aria-label={t('defaultTitle')}>
    <h4 className={css.sectionTitle}>{t('defaultTitle')}</h4>
    <p className={css.muted}>{t('defaultCurrent', { value: selectorText(t, status.defaultSelector) })}</p>
    <div className={css.field}>
      <span className={css.fieldLabel}>{t('defaultTitle')}</span>
      <SegmentedControl id="stick-sharing-default-kind" label={t('defaultTitle')} value={kind}
        options={[
          { value: 'family', label: t('defaultFamily') },
          { value: 'model', label: t('defaultModel') },
          { value: 'none', label: t('defaultNone') },
        ]}
        onChange={(value) => { setKind(value) }} />
    </div>
    {kind === 'family' && <div className={css.field}>
      <label className={css.fieldLabel} htmlFor={familyId}>{t('defaultFamilyLabel')}</label>
      <Input id={familyId} placeholder={t('defaultFamilyPlaceholder')} value={family}
        onChange={(event) => { setFamily(event.target.value) }} />
    </div>}
    {kind === 'model' && <div className={css.picker} role="group" aria-label={t('defaultModelLabel')}>
      <label className={css.fieldLabel} htmlFor={searchId}>{t('defaultModelLabel')}</label>
      <Input id={searchId} placeholder={t('defaultModelPlaceholder')} value={search}
        onChange={(event) => { setSearch(event.target.value) }} />
      {offerablePhase === 'idle' && <Button variant="ghost" size="sm" onClick={loadOfferableModels}>{t('sharedModelsLoading')}</Button>}
      {offerablePhase === 'loading' && <p className={css.muted} role="status">{t('sharedModelsLoading')}</p>}
      {offerablePhase === 'failed' && <div className={css.actions}>
        <span className={css.error} role="alert">{t('sharedModelsLoadFailed')}</span>
        <Button variant="ghost" size="sm" onClick={loadOfferableModels}>{t('sharedModelsRetry')}</Button>
      </div>}
      {offerablePhase === 'ready' && (shown.length === 0
        ? <p className={css.muted}>{t('sharedModelsNoMatches')}</p>
        : <ul className={css.options}>
          {shown.map((model) => {
            const active = selected !== null && selected.provider === model.provider && selected.model === model.model
            return <li key={`${model.provider}/${model.model}`}>
              <button type="button" className={active ? css.optionActive : css.option} aria-pressed={active}
                onClick={() => { setSelected(model) }}>
                <span className={css.modelName}>{model.name}</span>
                <span className={css.modelMeta}>{model.provider}/{model.model}</span>
              </button>
            </li>
          })}
        </ul>)}
    </div>}
    <div className={css.actions}>
      <Button variant="primary" size="sm" disabled={busy || (kind === 'family' && family.trim() === '') || (kind === 'model' && selected === null)}
        onClick={save}>{t('defaultSave')}</Button>
    </div>
  </section>
}

function SharedModelsSection({
  t, status, state, loadOfferableModels, setSharedModels,
}: Props & { state: StickSharingState; status: SharingStatusView }) {
  const { busy, offerable, offerablePhase } = state
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const searchId = useId()
  const explicit = status.sharedModels
  const resolved = status.resolvedModels
  const query = search.trim().toLowerCase()
  const matches = query === ''
    ? offerable
    : offerable.filter(model => `${model.name} ${model.model} ${model.provider}`.toLowerCase().includes(query))
  const shown = matches.slice(0, 20)
  const add = (model: OfferableModelView): void => {
    const next: SharedModelRefView[] = [...explicit, { provider: model.provider, model: model.model }]
    setSharedModels(next)
    setOpen(false)
    setSearch('')
  }
  const remove = (ref: SharedModelRefView): void => {
    setSharedModels(explicit.filter(entry => !(entry.provider === ref.provider && entry.model === ref.model)))
  }
  return <section className={css.section} aria-label={t('sharedModelsTitle')}>
    <h4 className={css.sectionTitle}>{t('sharedModelsTitle')}</h4>
    <p className={css.muted}>{resolved.length === 0
      ? t('sharedModelsEmpty')
      : t('sharedModelsResolved', { models: resolved.map(model => model.id).join(', ') })}</p>
    {explicit.length > 0 && <ul className={css.list}>
      {explicit.map(ref => <li className={css.row} key={`${ref.provider}/${ref.model}`}>
        <span className={css.rowTitle}>{ref.provider}/{ref.model}</span>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => { remove(ref) }}>{t('sharedModelsRemove')}</Button>
      </li>)}
    </ul>}
    {!open
      ? <div className={css.actions}>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => { setOpen(true); loadOfferableModels() }}>{t('sharedModelsAdd')}</Button>
      </div>
      : <div className={css.picker} role="group" aria-label={t('sharedModelsAdd')}>
        <label className={css.fieldLabel} htmlFor={searchId}>{t('sharedModelsSearch')}</label>
        <Input id={searchId} placeholder={t('defaultModelPlaceholder')} value={search}
          onChange={(event) => { setSearch(event.target.value) }} />
        {offerablePhase === 'loading' && <p className={css.muted} role="status">{t('sharedModelsLoading')}</p>}
        {offerablePhase === 'failed' && <div className={css.actions}>
          <span className={css.error} role="alert">{t('sharedModelsLoadFailed')}</span>
          <Button variant="ghost" size="sm" onClick={loadOfferableModels}>{t('sharedModelsRetry')}</Button>
        </div>}
        {offerablePhase === 'ready' && (shown.length === 0
          ? <p className={css.muted}>{t('sharedModelsNoMatches')}</p>
          : <ul className={css.options}>
            {shown.map(model => <li key={`${model.provider}/${model.model}`}>
              <button type="button" className={css.option} onClick={() => { add(model) }}>
                <span className={css.modelName}>{model.name}</span>
                <span className={css.modelMeta}>{model.provider}/{model.model}</span>
              </button>
            </li>)}
          </ul>)}
        <div className={css.actions}>
          <Button variant="ghost" size="sm" onClick={() => { setOpen(false); setSearch('') }}>{t('cancel')}</Button>
        </div>
      </div>}
  </section>
}

function LockedSection({ t, status, state, unlockStickSharing }: Props & { state: StickSharingState; status: SharingStatusView }) {
  const { busy } = state
  return <section className={css.section} aria-label={t('lockedTitle')}>
    <h4 className={css.sectionTitle}>{t('lockedTitle')}</h4>
    {status.lockedSticks.length === 0
      ? <p className={css.muted}>{t('lockedEmpty')}</p>
      : <ul className={css.list}>
        {status.lockedSticks.map(entry => <li className={css.row} key={entry.stickId}>
          <span className={css.rowMain}>
            <span className={css.rowTitle}>{t('lockedStick', { stickId: entry.stickId })}</span>
            <span className={css.rowMeta}>{t('lockedTries', { tries: String(entry.tries) })}</span>
          </span>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => { unlockStickSharing(entry.stickId) }}>{t('unlock')}</Button>
        </li>)}
      </ul>}
  </section>
}

function LeasesSection({ t, status }: Props & { state: StickSharingState; status: SharingStatusView }) {
  return <section className={css.section} aria-label={t('leasesTitle')}>
    <h4 className={css.sectionTitle}>{t('leasesTitle')}</h4>
    {status.leases.length === 0
      ? <p className={css.muted}>{t('leasesEmpty')}</p>
      : <ul className={css.list}>
        {status.leases.map(lease => <li className={css.rowMain} key={lease.leaseId}>
          <span className={css.rowTitle}>{t('leaseStick', { stickId: lease.stickId.slice(0, 8) })}</span>
          <span className={css.rowMeta}>{t('leaseModels', { models: lease.models.join(', ') })}</span>
          <span className={css.relayState}>
            <StateDot state={lease.linkLost ? 'warning' : 'done'} size={8} />
            {lease.linkLost ? t('leaseLinkLost') : lease.taskRunning ? t('leaseTaskRunning') : t('leaseActive')}
          </span>
        </li>)}
      </ul>}
  </section>
}
