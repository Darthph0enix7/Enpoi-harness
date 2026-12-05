/** Connections → Sync: compact per-device matrix, canonical conflicts, activity. */
import { useEffect, useId, useState } from 'react'
import {
  Button, IconChevronDownOutlineMedium, IconPinOutlineMedium, IconRefreshOutlineMedium,
  IconWarningOutlineMedium, SegmentedControl, Switch, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ConnectionsSyncCategory,
  ConnectionsSyncMode,
  ConnectionsSyncPair,
} from '@deepseek-ai/dsh-connections-contract'
import type { ConnectionsSyncFace, ConnectionsSyncState } from './sync-controller.ts'
import type { ConnectionsLocaleKey } from './connections-locales.ts'
import card from './ConnectionsPage.module.css'
import css from './ConnectionsSync.module.css'

type Props = InjectFace<ConnectionsSyncFace> & PropsLocale<'connections'> & { /** Remote switch state; false disables the matrix. */ remoteEnabled?: boolean }

const CATEGORIES: readonly ConnectionsSyncCategory[] = [
  'providers', 'provider-keys', 'search', 'groups', 'catalog', 'default-model',
  'skills', 'plugins', 'mcp', 'roles', 'councils', 'presets', 'tool-groups', 'permissions', 'settings',
]

const MODES: readonly ConnectionsSyncMode[] = ['off', 'send', 'receive', 'both']

const MODE_LABEL: Record<ConnectionsSyncMode, ConnectionsLocaleKey> = {
  off: 'syncModeOff',
  send: 'syncModeSend',
  receive: 'syncModeReceive',
  both: 'syncModeBoth',
}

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

/**
 * Render the selective-sync panel inside the Connections page.
 * @param props - section snapshot hook, locale, and actions.
 * @returns the sync section.
 */
export function ConnectionsSync(props: Props) {
  const { t, useSync, load, setMode, setKeys, setGrants, syncNow, unpin, resolve, applyDeletion, keepDeletion, dismiss, remoteEnabled } = props
  const state = useSync(value => value)
  useEffect(() => { load() }, [load])

  const categoryLabel = (category: ConnectionsSyncCategory): string => t(CATEGORY_LABEL[category])
  const pairs = state.status?.pairs ?? []
  const remoteOff = remoteEnabled === false
  const ready = !remoteOff && state.phase === 'ready' && state.status !== null
  const conflicts = state.conflicts
  const pending = state.pending
  const activity = (state.log ?? []).slice(-50).reverse()
  const deviceName = (deviceId: string): string => pairs.find(pair => pair.deviceId === deviceId)?.name ?? deviceId

  return <section className={card.card} aria-label={t('syncTitle')}>
    <header className={card.cardHeader}>
      <div className={card.titleRow}>
        <h3 className={card.cardTitle}>{t('syncTitle')}</h3>
        {ready && pairs.length > 1 && <Tag tone="neutral">{String(pairs.length)}</Tag>}
      </div>
    </header>
    <p className={card.muted}>{t('syncFlowHint')}</p>
    {remoteOff && <p className={card.muted} role="status">{t('remoteOffHint')}</p>}

    {state.phase === 'loading' && state.status === null && <p className={card.muted} role="status">{t('syncLoading')}</p>}
    {state.phase === 'error' && <p className={card.muted} role="status">{t('syncFailed')}</p>}
    {state.notice !== null && <p className={card.inlineNotice} role="status">
      {state.notice}
      <Button variant="ghost" size="sm" onClick={dismiss}>{t('syncDismiss')}</Button>
    </p>}

    {ready && pairs.length === 0 && <p className={card.muted}>{t('syncNoPairs')}</p>}

    {ready && pairs.length > 0 && <div className={css.body}>
      {pairs.map((pair, index) => <DeviceBlock
        key={pair.deviceId}
        pair={pair}
        index={index}
        count={pairs.length}
        state={state}
        t={t}
        categoryLabel={categoryLabel}
        onMode={(category, mode) => { setMode(pair, category, mode) }}
        onKeys={(enabled) => { setKeys(pair, enabled) }}
        onGrants={(enabled) => { setGrants(pair, enabled) }}
        onSyncNow={() => { syncNow(pair.deviceId) }}
        onUnpin={(category, itemId) => { unpin(category, itemId) }}
      />)}

      {conflicts.length === 0 && pending.length === 0
        ? <p className={card.muted}>{t('syncAllClear')}</p>
        : <>
          {conflicts.length > 0 && <section className={css.group} aria-label={t('syncConflicts')}>
            <h4 className={css.groupTitle}>{t('syncConflicts')}<Tag tone="neutral">{String(conflicts.length)}</Tag></h4>
            <ul className={css.itemList}>
              {conflicts.map(conflict => <li className={css.item} key={conflict.id}>
                <div className={css.itemMain}>
                  <code className={css.itemId}>{conflict.itemId}</code>
                  <span className={css.itemMeta}>
                    {categoryLabel(conflict.category)} · {t('syncFrom', { device: deviceName(conflict.deviceId) })}
                  </span>
                </div>
                <div className={css.itemActions}>
                  <Button size="sm" disabled={state.busy} onClick={() => { resolve(conflict.deviceId, conflict.id, 'mine') }}>
                    {t('syncKeepMine')}
                  </Button>
                  <Button variant="outline" size="sm" disabled={state.busy} onClick={() => { resolve(conflict.deviceId, conflict.id, 'theirs') }}>
                    {t('syncTakeTheirs')}
                  </Button>
                  {(conflict.category === 'providers' || conflict.category === 'groups') &&
                    <Button variant="outline" size="sm" disabled={state.busy} onClick={() => { resolve(conflict.deviceId, conflict.id, 'both') }}>
                      {t('syncKeepBoth')}
                    </Button>}
                </div>
              </li>)}
            </ul>
          </section>}

          {pending.length > 0 && <section className={css.group} aria-label={t('syncPending')}>
            <h4 className={css.groupTitle}>{t('syncPending')}<Tag tone="neutral">{String(pending.length)}</Tag></h4>
            <ul className={css.itemList}>
              {pending.map(deletion => <li className={css.item} key={deletion.id}>
                <div className={css.itemMain}>
                  <code className={css.itemId}>{deletion.itemId}</code>
                  <span className={css.itemMeta}>
                    {categoryLabel(deletion.category)} · {t('syncFrom', { device: deviceName(deletion.deviceId) })}
                  </span>
                </div>
                <div className={css.itemActions}>
                  <Button size="sm" disabled={state.busy} onClick={() => { applyDeletion(deletion.deviceId, deletion.id) }}>
                    {t('syncApply')}
                  </Button>
                  <Button variant="outline" size="sm" disabled={state.busy} onClick={() => { keepDeletion(deletion.deviceId, deletion.id) }}>
                    {t('syncKeep')}
                  </Button>
                </div>
              </li>)}
            </ul>
          </section>}
        </>}

      {activity.length > 0 && <details className={css.activity}>
        <summary className={css.activitySummary}>{t('syncActivity', { count: String(activity.length) })}</summary>
        <ul className={css.logList}>
          {activity.map((entry, index) => <li className={css.logItem} data-level={entry.level} key={`${String(entry.at)}-${String(index)}`}>
            <span className={css.logTime}>{new Date(entry.at).toLocaleTimeString()}</span>
            <span className={css.logLevel}>{entry.level}</span>
            <span className={css.logMessage}>{entry.message}</span>
          </li>)}
        </ul>
      </details>}
    </div>}
  </section>
}

/** One paired device: a compact header and the 15-row direction matrix. */
function DeviceBlock({
  pair, index, count, state, t, categoryLabel, onMode, onKeys, onGrants, onSyncNow, onUnpin,
}: {
  pair: ConnectionsSyncPair
  index: number
  count: number
  state: ConnectionsSyncState
  t: Props['t']
  categoryLabel: (category: ConnectionsSyncCategory) => string
  onMode: (category: ConnectionsSyncCategory, mode: ConnectionsSyncMode) => void
  onKeys: (enabled: boolean) => void
  onGrants: (enabled: boolean) => void
  onSyncNow: () => void
  onUnpin: (category: ConnectionsSyncCategory, itemId: string) => void
}) {
  const baseId = useId()
  const [open, setOpen] = useState<boolean | null>(null)
  const [openPins, setOpenPins] = useState<ReadonlySet<ConnectionsSyncCategory>>(new Set())
  const expanded = open ?? (count === 1 || index === 0)
  const collapsible = count > 1
  const lastSync = pair.lastSyncAt === undefined
    ? t('syncNever')
    : t('syncLast', { time: new Date(pair.lastSyncAt).toLocaleString() })
  const modeOptions = MODES.map(mode => ({ value: mode, label: t(MODE_LABEL[mode]) }))

  const togglePins = (category: ConnectionsSyncCategory): void => {
    setOpenPins((current) => {
      const next = new Set(current)
      if (next.has(category)) next.delete(category)
      else next.add(category)
      return next
    })
  }

  return <div className={css.device}>
    <div className={css.deviceHead}>
      <div className={css.deviceIdentity}>
        {collapsible
          ? <button
            type="button"
            className={css.deviceToggle}
            aria-expanded={expanded}
            aria-label={pair.name}
            onClick={() => { setOpen(!expanded) }}
          >
            <IconChevronDownOutlineMedium className={expanded ? css.chevronOpen : css.chevron} />
            <span className={css.name}>{pair.name}</span>
          </button>
          : <span className={css.name}>{pair.name}</span>}
        <span className={css.deviceMeta}>{lastSync}</span>
      </div>
      <div className={css.deviceControls}>
        <Button
          variant="ghost"
          size="sm"
          className={card.iconButton}
          aria-label={t('syncNow')}
          title={t('syncNow')}
          disabled={state.busy}
          onClick={onSyncNow}
        ><IconRefreshOutlineMedium /></Button>
        <span className={css.toggle}>
          {t('syncWithKeys')}
          <Switch
            checked={pair.withKeys}
            label={t('syncKeysToggle')}
            title={t('syncKeysWarning')}
            disabled={state.busy}
            onChange={onKeys}
          />
          {pair.withKeys && <span className={css.warnMark} title={t('syncKeysWarning')} aria-hidden="true">
            <IconWarningOutlineMedium />
          </span>}
        </span>
        <span className={css.toggle}>
          {t('syncWithGrants')}
          <Switch
            checked={pair.withGrants}
            label={t('syncGrantsToggle')}
            title={t('syncGrantsToggle')}
            disabled={state.busy}
            onChange={onGrants}
          />
        </span>
      </div>
    </div>

    {expanded && <ul className={css.matrix} aria-label={`${pair.name} ${t('syncMatrix')}`}>
      {CATEGORIES.map((category) => {
        const pins = state.pins.filter(pin => pin.category === category)
        const pinsOpen = openPins.has(category)
        return <li className={css.rowGroup} key={category}>
          <div className={css.row}>
            <span className={css.rowLabel}>{categoryLabel(category)}</span>
            <div className={css.rowControl}>
              <SegmentedControl
                id={`${baseId}-${category}`}
                label={`${pair.name} ${categoryLabel(category)}`}
                value={pair.modes[category]}
                options={modeOptions}
                disabled={state.busy}
                className={css.modeControl}
                onChange={(mode) => { onMode(category, mode) }}
              />
            </div>
            <div className={css.rowPins}>
              {pins.length > 0 && <button
                type="button"
                className={css.pinChip}
                aria-expanded={pinsOpen}
                aria-label={t('syncPinsCount', { count: String(pins.length) })}
                title={t('syncPins')}
                onClick={() => { togglePins(category) }}
              >
                <IconPinOutlineMedium />{pins.length}
              </button>}
            </div>
          </div>
          {pinsOpen && <div className={css.pinPanel}>
            <ul className={css.pinList} aria-label={`${categoryLabel(category)} ${t('syncPins')}`}>
              {pins.map(pin => <li className={css.pinItem} key={pin.key}>
                <code className={css.pinId} title={pin.itemId}>{pin.itemId}</code>
                <Button variant="outline" size="sm" onClick={() => { onUnpin(pin.category, pin.itemId) }}>
                  {t('syncUnpin')}
                </Button>
              </li>)}
            </ul>
          </div>}
        </li>
      })}
    </ul>}
  </div>
}
