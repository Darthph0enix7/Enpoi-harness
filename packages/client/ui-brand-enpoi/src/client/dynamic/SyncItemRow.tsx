/**
 * SyncItemRow — inline cross-device state for one settings item.
 *
 * The Sync section is the overview, but a pending peer deletion or an open
 * first-contact conflict belongs on the page that owns the item: the Skills
 * panel for a skill, the MCP panel for a server, the Models page for a
 * provider. This component reads the same `connections/sync.pending` /
 * `connections/sync.conflicts` rows the Sync section uses and renders the
 * action inline. It polls every 4 s while mounted; the action writes go
 * through the owner-authenticated `client-request` envelope the rest of the
 * client uses.
 */
import { useEffect, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { sameJsonValue } from '@deepseek-ai/dsh-client-store'

/** One pending deletion row. */
interface PendingRow {
  id: string
  deviceId: string
  category: string
  itemId: string
  reason?: string
}

/** One open conflict row. */
interface ConflictRow {
  id: string
  deviceId: string
  category: string
  itemId: string
  reason?: string
  diff?: readonly { path: string; mine: unknown; theirs: unknown }[]
}

/** Props of {@link SyncItemRow}. */
export interface SyncItemRowProps {
  /** Sync category that owns the item (`skills`, `mcp`, `providers`, …). */
  category: string
  /** The item id inside that category. */
  itemId: string
  /** Called after an Apply/Keep/resolve so the owning panel can reload. */
  onChanged?: () => void
}

let rpcSeq = 0

/** One owner-envelope read of a `connections/sync.*` method. */
async function readRows<T>(method: string): Promise<readonly T[]> {
  rpcSeq += 1
  try {
    const res = await fetch(`/api/${method}`, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method,
        rpcId: `sync-item-${rpcSeq}`,
        payload: { args: { request: {} } },
      }),
    })
    if (!res.ok) return []
    const json = await res.json() as { result?: { ok?: boolean; value?: readonly T[] } }
    return json.result?.ok === true && Array.isArray(json.result.value) ? json.result.value : []
  } catch {
    // No Host/route mounted (unit tests, offline page): render nothing.
    return []
  }
}

/** One owner-envelope write returning the updated status (or an error). */
async function writeSync(method: string, request: Record<string, unknown>): Promise<boolean> {
  rpcSeq += 1
  try {
    const res = await fetch(`/api/${method}`, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method,
        rpcId: `sync-item-${rpcSeq}`,
        payload: { args: { request } },
      }),
    })
    if (!res.ok) return false
    const json = await res.json() as { result?: { ok?: boolean } }
    return json.result?.ok === true
  } catch {
    return false
  }
}

const rowButton = (tone: 'warn' | 'info' | 'plain'): CSSProperties => ({
  minHeight: '22px',
  padding: '0 7px',
  borderRadius: '5px',
  fontSize: '9.5px',
  cursor: 'pointer',
  background: tone === 'warn' ? 'rgba(251, 191, 36, 0.14)' : tone === 'info' ? 'rgba(103, 220, 231, 0.14)' : 'rgba(255, 255, 255, 0.04)',
  border: `1px solid ${tone === 'warn' ? 'rgba(251, 191, 36, 0.4)' : tone === 'info' ? 'rgba(103, 220, 231, 0.4)' : 'rgba(255, 255, 255, 0.12)'}`,
  color: tone === 'warn' ? '#fbbf24' : tone === 'info' ? '#67dce7' : '#cbd5e1',
})

/** Inline pending-deletion and conflict actions for one settings item. */
export function SyncItemRow({ category, itemId, onChanged }: SyncItemRowProps): ReactNode {
  const [pending, setPending] = useState<readonly PendingRow[]>([])
  const [conflicts, setConflicts] = useState<readonly ConflictRow[]>([])

  useEffect(() => {
    let live = true
    const load = async (): Promise<void> => {
      const [pendingRows, conflictRows] = await Promise.all([
        readRows<PendingRow>('connections/sync.pending'),
        readRows<ConflictRow>('connections/sync.conflicts'),
      ])
      if (!live) return
      const nextPending = pendingRows.filter(row => row.category === category && row.itemId === itemId)
      const nextConflicts = conflictRows.filter(row => row.category === category && row.itemId === itemId)
      // The 4 s poll returns the same rows almost always; keeping the previous
      // array reference when nothing moved stops an idle panel from re-rendering.
      setPending(previous => sameJsonValue(previous, nextPending) ? previous : nextPending)
      setConflicts(previous => sameJsonValue(previous, nextConflicts) ? previous : nextConflicts)
    }
    void load()
    const timer = setInterval(() => { void load() }, 4_000)
    return () => { live = false; clearInterval(timer) }
  }, [category, itemId])

  if (pending.length === 0 && conflicts.length === 0) return null

  const refresh = async (): Promise<void> => {
    const [pendingRows, conflictRows] = await Promise.all([
      readRows<PendingRow>('connections/sync.pending'),
      readRows<ConflictRow>('connections/sync.conflicts'),
    ])
    const nextPending = pendingRows.filter(row => row.category === category && row.itemId === itemId)
    const nextConflicts = conflictRows.filter(row => row.category === category && row.itemId === itemId)
    setPending(previous => sameJsonValue(previous, nextPending) ? previous : nextPending)
    setConflicts(previous => sameJsonValue(previous, nextConflicts) ? previous : nextConflicts)
    onChanged?.()
  }

  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', marginTop: '3px' }} data-sync-item-row={`${category}:${itemId}`}>
      {pending.map(row => (
        <span key={`p:${row.id}`} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
          <span title={row.reason === undefined ? 'Deleted on the paired device' : `Deleted on the paired device (${row.reason})`} style={{ fontSize: '9.5px', color: '#fbbf24', whiteSpace: 'nowrap' }}>
            deleted on peer
          </span>
          <button type="button" style={rowButton('warn')} onClick={() => { void writeSync('connections/sync.applyDeletion', { deviceId: row.deviceId, id: row.id }).then(refresh) }}>
            Apply
          </button>
          <button type="button" style={rowButton('plain')} onClick={() => { void writeSync('connections/sync.keepDeletion', { deviceId: row.deviceId, id: row.id }).then(refresh) }}>
            Keep
          </button>
        </span>
      ))}
      {conflicts.map(row => (
        <span key={`c:${row.id}`} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
          <span
            title={(row.diff ?? []).map(d => `${d.path}: ${JSON.stringify(d.mine)} → ${JSON.stringify(d.theirs)}`).join('\n') || 'Contents differ on the paired device'}
            style={{ fontSize: '9.5px', color: '#67dce7', whiteSpace: 'nowrap' }}
          >
            {row.reason === 'first-contact' ? 'differs on first contact' : 'differs on peer'}
          </span>
          <button type="button" style={rowButton('info')} onClick={() => { void writeSync('connections/sync.resolve', { deviceId: row.deviceId, id: row.id, choice: 'theirs' }).then(refresh) }}>
            Take theirs
          </button>
          <button type="button" style={rowButton('plain')} onClick={() => { void writeSync('connections/sync.resolve', { deviceId: row.deviceId, id: row.id, choice: 'mine' }).then(refresh) }}>
            Keep mine
          </button>
        </span>
      ))}
    </div>
  )
}
