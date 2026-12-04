/** Connections → Sync: per-pair category matrix, keys, pins, conflicts, pending. */
import { useEffect } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ConnectionsSyncCategory,
  ConnectionsSyncMode,
  ConnectionsSyncPair,
} from '@deepseek-ai/dsh-connections-contract'
import type { ConnectionsSyncFace } from './sync-controller.ts'
import type { ConnectionsLocaleKey } from './connections-locales.ts'
import card from './RemoteConnectionSection.module.css'

type Props = InjectFace<ConnectionsSyncFace> & PropsLocale<'connections'>

const CATEGORIES: readonly ConnectionsSyncCategory[] = [
  'providers', 'provider-keys', 'search', 'groups', 'catalog', 'default-model',
  'skills', 'plugins', 'mcp', 'roles', 'councils', 'presets', 'tool-groups', 'permissions', 'settings',
]

const MODES: readonly ConnectionsSyncMode[] = ['off', 'send', 'receive', 'both']

const CATEGORY_LABEL: Record<ConnectionsSyncCategory, ConnectionsLocaleKey> = {
  providers: 'syncCategoryProviders',
  'provider-keys': 'syncCategoryKeys',
  search: 'syncCategorySearch',
  groups: 'syncCategoryGroups',
  catalog: 'syncCategoryCatalog',
  'default-model': 'syncCategoryDefault',
  skills: 'syncCategorySkills',
  plugins: 'syncCategoryPlugins',
  mcp: 'syncCategoryMcp',
  roles: 'syncCategoryRoles',
  councils: 'syncCategoryCouncils',
  presets: 'syncCategoryPresets',
  'tool-groups': 'syncCategoryToolGroups',
  permissions: 'syncCategoryPermissions',
  settings: 'syncCategorySettings',
}

/** One conflict payload, shortened so a large chain row cannot fill the page. */
function conflictPreview(value: unknown): string {
  const text = JSON.stringify(value, null, 2) ?? 'undefined'
  return text.length <= 1200 ? text : `${text.slice(0, 1200)}\n… (${String(text.length - 1200)} more characters)`
}

/**
 * Render the selective-sync panel inside the Connections page.
 * @param props - section snapshot hook, locale, and actions.
 * @returns the sync section.
 */
export function ConnectionsSync(props: Props) {
  const { t, useSync, load, setMode, setKeys, setGrants, syncNow, unpin, resolve, applyDeletion, keepDeletion, dismiss } = props
  const state = useSync(value => value)
  useEffect(() => { load() }, [load])
  const categoryLabel = (category: ConnectionsSyncCategory): string => t(CATEGORY_LABEL[category])
  return <section className={card.card} aria-label={t('syncTitle')}>
    <header className={card.cardHeader}>
      <h3 className={card.methodTitle}>{t('syncTitle')}</h3>
    </header>
    <p className={card.description}>{t('syncDescription')}</p>
    {state.phase === 'loading' && <p className={card.description} role="status">{t('syncLoading')}</p>}
    {state.phase === 'error' && <p className={card.description} role="status">{t('syncFailed')}</p>}
    {state.notice !== null && <p className={card.description} role="status">
      {state.notice} <Button size="sm" variant="outline" onClick={dismiss}>{t('syncDismiss')}</Button>
    </p>}
    {(state.status?.pairs ?? []).length === 0 && <p className={card.description}>{t('syncNoPairs')}</p>}
    {(state.status?.pairs ?? []).map(pair => <div key={pair.deviceId} style={{ marginBottom: 16 }}>
      <h4>{pair.name}</h4>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(140px, 1fr) auto', gap: 6, alignItems: 'center' }}>
        {CATEGORIES.filter(category => category !== 'provider-keys').map(category => <PairMode
          key={category} pair={pair} category={category} busy={state.busy} label={categoryLabel(category)}
          onChange={(mode) => { setMode(pair, category, mode) }}
        />)}
        <label htmlFor={`keys-${pair.deviceId}`} style={{ gridColumn: '1 / -1' }}>
          <input
            id={`keys-${pair.deviceId}`}
            type="checkbox"
            checked={pair.withKeys}
            disabled={state.busy}
            onChange={(event) => { setKeys(pair, event.target.checked) }}
          />{' '}
          {t('syncKeysToggle')}
        </label>
        {pair.withKeys && <p className={card.description} style={{ gridColumn: '1 / -1' }}>{t('syncKeysWarning')}</p>}
        <label htmlFor={`grants-${pair.deviceId}`} style={{ gridColumn: '1 / -1' }}>
          <input
            id={`grants-${pair.deviceId}`}
            type="checkbox"
            checked={pair.withGrants}
            disabled={state.busy}
            onChange={(event) => { setGrants(pair, event.target.checked) }}
          />{' '}
          {t('syncGrantsToggle')}
        </label>
      </div>
      <p className={card.description}>
        {pair.lastSyncAt === undefined ? t('syncNever') : t('syncLast', { time: new Date(pair.lastSyncAt).toLocaleString() })}{' '}
        <Button size="sm" disabled={state.busy} onClick={() => { syncNow(pair.deviceId) }}>{t('syncNow')}</Button>
      </p>
      <details>
        <summary>{t('syncPins')}</summary>
        {state.pins.length === 0 && <p>{t('syncNoPins')}</p>}
        {CATEGORIES.map((category) => {
          const pins = state.pins.filter(pin => pin.category === category)
          return pins.length === 0 ? null : <div key={category}>
            <strong>{categoryLabel(category)}</strong>
            <ul>
              {pins.map(pin => <li key={pin.key}>
                <code>{pin.itemId}</code>{' '}
                <Button size="sm" variant="outline" onClick={() => { unpin(pin.category, pin.itemId) }}>{t('syncUnpin')}</Button>
              </li>)}
            </ul>
          </div>
        })}
      </details>
    </div>)}

    <h4>{t('syncConflicts')}</h4>
    {state.conflicts.length === 0 && <p>{t('syncNoConflicts')}</p>}
    <ul>
      {state.conflicts.map(conflict => <li key={conflict.id}>
        <div>{categoryLabel(conflict.category)} · <code>{conflict.itemId}</code></div>
        <pre style={{ whiteSpace: 'pre-wrap', margin: '4px 0' }}>{conflictPreview({ mine: conflict.mine, theirs: conflict.theirs })}</pre>
        <Button size="sm" disabled={state.busy} onClick={() => { resolve(conflict.deviceId, conflict.id, 'mine') }}>{t('syncKeepMine')}</Button>{' '}
        <Button size="sm" disabled={state.busy} onClick={() => { resolve(conflict.deviceId, conflict.id, 'theirs') }}>{t('syncTakeTheirs')}</Button>{' '}
        {(conflict.category === 'providers' || conflict.category === 'groups') &&
          <Button size="sm" variant="outline" disabled={state.busy} onClick={() => { resolve(conflict.deviceId, conflict.id, 'both') }}>{t('syncKeepBoth')}</Button>}
      </li>)}
    </ul>

    <h4>{t('syncPending')}</h4>
    {state.pending.length === 0 && <p>{t('syncNoPending')}</p>}
    <ul>
      {state.pending.map(pending => <li key={pending.id}>
        <div>{categoryLabel(pending.category)} · <code>{pending.itemId}</code> {t('syncFrom', { device: pending.deviceId })}</div>
        <Button size="sm" disabled={state.busy} onClick={() => { applyDeletion(pending.deviceId, pending.id) }}>{t('syncApply')}</Button>{' '}
        <Button size="sm" variant="outline" disabled={state.busy} onClick={() => { keepDeletion(pending.deviceId, pending.id) }}>{t('syncKeep')}</Button>
      </li>)}
    </ul>

    <details>
      <summary>{t('syncLog')}</summary>
      <ul>
        {(state.log ?? []).slice(-50).reverse().map((entry, index) => <li key={`${String(entry.at)}-${String(index)}`}>
          {new Date(entry.at).toLocaleTimeString()} · {entry.level} · {entry.message}
        </li>)}
      </ul>
    </details>
  </section>
}

function PairMode(props: {
  pair: ConnectionsSyncPair
  category: ConnectionsSyncCategory
  label: string
  busy: boolean
  onChange: (mode: ConnectionsSyncMode) => void
}) {
  const mode = props.pair.modes[props.category]
  return <>
    <label>{props.label}</label>
    <select
      aria-label={`${props.pair.name} ${props.label}`}
      value={mode}
      disabled={props.busy}
      onChange={(event) => { props.onChange(event.target.value as ConnectionsSyncMode) }}
    >
      {MODES.map(option => <option key={option} value={option}>{option}</option>)}
    </select>
  </>
}
