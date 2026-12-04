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
import card from './RemoteConnectionSection.module.css'

type Props = InjectFace<ConnectionsSyncFace> & PropsLocale<'connections'>

const CATEGORIES: readonly ConnectionsSyncCategory[] = [
  'providers', 'provider-keys', 'search', 'groups', 'catalog', 'default-model',
  'skills', 'plugins', 'mcp', 'roles', 'councils', 'presets', 'tool-groups', 'permissions', 'settings',
]

const MODES: readonly ConnectionsSyncMode[] = ['off', 'send', 'receive', 'both']

function categoryLabel(key: ConnectionsSyncCategory): string {
  switch (key) {
    case 'providers': return 'Providers & models'
    case 'provider-keys': return 'Provider keys'
    case 'search': return 'Search & fetch'
    case 'groups': return 'Model groups'
    case 'catalog': return 'Catalog rules'
    case 'default-model': return 'Default model'
    case 'skills': return 'Skills'
    case 'plugins': return 'Plugins & bundles'
    case 'mcp': return 'MCP servers'
    case 'roles': return 'Roles & personas'
    case 'councils': return 'Councils'
    case 'presets': return 'Agent presets'
    case 'tool-groups': return 'Tool groups'
    case 'permissions': return 'Permissions'
    case 'settings': return 'General settings'
  }
}

/** One conflict payload, shortened so a large chain row cannot fill the page. */
function conflictPreview(value: unknown): string {
  const text = JSON.stringify(value, null, 2) ?? 'undefined'
  return text.length <= 1200 ? text : `${text.slice(0, 1200)}\n… (${String(text.length - 1200)} more characters)`
}

/**
 * Render the selective-sync panel inside the Connections page.
 * @param props - section snapshot hook and actions.
 * @returns the sync section.
 */
export function ConnectionsSync(props: Props) {
  const { useSync, load, setMode, setKeys, setGrants, syncNow, unpin, resolve, applyDeletion, keepDeletion, dismiss } = props
  const state = useSync(value => value)
  useEffect(() => { load() }, [load])
  return <section className={card.card} aria-label="Selective sync">
    <header className={card.cardHeader}>
      <h3 className={card.methodTitle}>Sync</h3>
    </header>
    <p className={card.description}>
      Choose per category whether this device sends, receives, or both. Everything defaults to off.
      Device-local pins are never sent or overwritten.
    </p>
    {state.phase === 'loading' && <p className={card.description} role="status">Loading sync state…</p>}
    {state.phase === 'error' && <p className={card.description} role="status">Could not load sync state.</p>}
    {state.notice !== null && <p className={card.description} role="status">
      {state.notice} <Button size="sm" variant="outline" onClick={dismiss}>Dismiss</Button>
    </p>}
    {(state.status?.pairs ?? []).length === 0 && <p className={card.description}>No paired devices yet.</p>}
    {(state.status?.pairs ?? []).map(pair => <div key={pair.deviceId} style={{ marginBottom: 16 }}>
      <h4>{pair.name}</h4>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(140px, 1fr) auto', gap: 6, alignItems: 'center' }}>
        {CATEGORIES.filter(category => category !== 'provider-keys').map(category => <PairMode
          key={category} pair={pair} category={category} busy={state.busy}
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
          Transfer provider keys with this device
        </label>
        {pair.withKeys && <p className={card.description} style={{ gridColumn: '1 / -1' }}>
          Warning: keys travel only nested-encrypted with the pair key. OAuth/rotating credentials may refresh on one
          device and log the other out.
        </p>}
        <label htmlFor={`grants-${pair.deviceId}`} style={{ gridColumn: '1 / -1' }}>
          <input
            id={`grants-${pair.deviceId}`}
            type="checkbox"
            checked={pair.withGrants}
            disabled={state.busy}
            onChange={(event) => { setGrants(pair, event.target.checked) }}
          />{' '}
          Transfer standing permission grants with this device (off by default)
        </label>
      </div>
      <p className={card.description}>
        {pair.lastSyncAt === undefined ? 'Never synced' : `Last sync ${new Date(pair.lastSyncAt).toLocaleString()}`}{' '}
        <Button size="sm" disabled={state.busy} onClick={() => { syncNow(pair.deviceId) }}>Sync now</Button>
      </p>
      <details>
        <summary>Device-local pins</summary>
        {state.pins.length === 0 && <p>No pinned items.</p>}
        {CATEGORIES.map((category) => {
          const pins = state.pins.filter(pin => pin.category === category)
          return pins.length === 0 ? null : <div key={category}>
            <strong>{categoryLabel(category)}</strong>
            <ul>
              {pins.map(pin => <li key={pin.key}>
                <code>{pin.itemId}</code>{' '}
                <Button size="sm" variant="outline" onClick={() => { unpin(pin.category, pin.itemId) }}>Unpin</Button>
              </li>)}
            </ul>
          </div>
        })}
      </details>
    </div>)}

    <h4>Conflicts</h4>
    {state.conflicts.length === 0 && <p>No conflicts.</p>}
    <ul>
      {state.conflicts.map(conflict => <li key={conflict.id}>
        <div>{conflict.category} · <code>{conflict.itemId}</code></div>
        <pre style={{ whiteSpace: 'pre-wrap', margin: '4px 0' }}>{conflictPreview({ mine: conflict.mine, theirs: conflict.theirs })}</pre>
        <Button size="sm" disabled={state.busy} onClick={() => { resolve(conflict.deviceId, conflict.id, 'mine') }}>Keep mine</Button>{' '}
        <Button size="sm" disabled={state.busy} onClick={() => { resolve(conflict.deviceId, conflict.id, 'theirs') }}>Take theirs</Button>{' '}
        {(conflict.category === 'providers' || conflict.category === 'groups') &&
          <Button size="sm" variant="outline" disabled={state.busy} onClick={() => { resolve(conflict.deviceId, conflict.id, 'both') }}>Keep both</Button>}
      </li>)}
    </ul>

    <h4>Pending deletions</h4>
    {state.pending.length === 0 && <p>No pending deletions.</p>}
    <ul>
      {state.pending.map(pending => <li key={pending.id}>
        <div>{pending.category} · <code>{pending.itemId}</code> from {pending.deviceId}</div>
        <Button size="sm" disabled={state.busy} onClick={() => { applyDeletion(pending.deviceId, pending.id) }}>Apply</Button>{' '}
        <Button size="sm" variant="outline" disabled={state.busy} onClick={() => { keepDeletion(pending.deviceId, pending.id) }}>Keep</Button>
      </li>)}
    </ul>

    <details>
      <summary>Sync log (last 50)</summary>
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
  busy: boolean
  onChange: (mode: ConnectionsSyncMode) => void
}) {
  const mode = props.pair.modes[props.category]
  return <>
    <label>{categoryLabel(props.category)}</label>
    <select
      aria-label={`${props.pair.name} ${categoryLabel(props.category)}`}
      value={mode}
      disabled={props.busy}
      onChange={(event) => { props.onChange(event.target.value as ConnectionsSyncMode) }}
    >
      {MODES.map(option => <option key={option} value={option}>{option}</option>)}
    </select>
  </>
}
