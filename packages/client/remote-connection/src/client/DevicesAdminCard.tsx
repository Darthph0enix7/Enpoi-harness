/**
 * Connections → Devices → Remote devices: one Tailscale-style list of every
 * paired device (plus this device) with liveness, version comparison, update
 * state, and remote actions. Every device runs the same harness, so this card
 * is served by the local `peerAdmin` namespace on whichever device the browser
 * is open against.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './ConnectionsPage.module.css'

interface AdminDeviceRow {
  readonly key: string
  readonly alias: string
  readonly device: string
  readonly self: boolean
  readonly endpoint?: string
  readonly online: boolean
  readonly lastError?: string
  readonly error?: { readonly code: string; readonly message: string; readonly hint?: string }
  readonly info?: {
    readonly version: string
    readonly channel: string
    readonly commit: string
    readonly uptimeSec: number
    readonly sleepMode: string
    readonly update: {
      readonly service: string
      readonly state: string
      readonly latestVersion?: string
      readonly prepared: boolean
      readonly preparedVersion?: string
      readonly phase?: string
      readonly result?: string
      readonly error?: string
    }
  }
}

interface AdminDashboard {
  readonly self: AdminDeviceRow
  readonly devices: readonly AdminDeviceRow[]
  readonly checkedAt: number
}

type ActionState = {
  readonly key: string
  readonly action: 'check' | 'prepare' | 'apply' | 'restart'
  readonly phase: 'pending' | 'waiting'
  readonly startedAt: number
  readonly note?: string
  readonly error?: string
  readonly hint?: string
}

type AdminReply<T> =
  | { ok: true; value: T }
  | { ok: false; error?: string; hint?: string }

/** Raw owner-authenticated call into the Host `peerAdmin` Remote namespace. */
async function callPeerAdmin<T>(method: string, request?: Record<string, unknown>): Promise<AdminReply<T>> {
  if (typeof fetch !== 'function' || typeof document === 'undefined') return { ok: false, error: 'fetch unavailable' }
  try {
    const url = new URL(`api/peerAdmin/${method}`, document.baseURI)
    const response = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: globalThis.crypto.randomUUID(),
        method: `peerAdmin/${method}`,
        payload: { args: request === undefined ? {} : { request } },
      }),
    })
    if (!response.ok) return { ok: false, error: `HTTP ${String(response.status)}` }
    const body = await response.json() as { result?: { ok?: boolean; value?: T; error?: { code?: string; message?: string } } }
    if (body.result?.ok === true) return { ok: true, value: body.result.value as T }
    return { ok: false, error: body.result?.error?.message ?? 'request failed' }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

type T = PropsLocale<'connections'>['t']

function relativeVersion(deviceVersion: string, selfVersion: string): 'same' | 'older' | 'newer' | 'unknown' {
  if (deviceVersion === '' || selfVersion === '') return 'unknown'
  const parse = (value: string): number[] => value.split(/[^0-9]+/u).filter(part => part !== '').map(Number)
  const a = parse(deviceVersion)
  const b = parse(selfVersion)
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const left = a[index] ?? 0
    const right = b[index] ?? 0
    if (left !== right) return left < right ? 'older' : 'newer'
  }
  return 'same'
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * The remote-devices admin card.
 * @param props - locale binding from the Connections page.
 */
export function DevicesAdminCard({ t }: { t: T }) {
  const [dashboard, setDashboard] = useState<AdminDashboard | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [activity, setActivity] = useState<ActionState | null>(null)
  const live = useRef(true)
  const activityRef = useRef<ActionState | null>(null)
  activityRef.current = activity

  const load = useCallback(async (): Promise<AdminDashboard | null> => {
    const reply = await callPeerAdmin<AdminDashboard>('status')
    if (!live.current) return null
    if (!reply.ok) {
      setLoadError(reply.error ?? 'failed')
      return null
    }
    setLoadError(null)
    setDashboard(reply.value)
    return reply.value
  }, [])

  useEffect(() => {
    live.current = true
    void load()
    const timer = setInterval(() => { void load() }, 10_000)
    return () => { live.current = false; clearInterval(timer) }
  }, [load])

  const run = useCallback(async (row: AdminDeviceRow, action: 'check' | 'prepare' | 'apply' | 'restart'): Promise<void> => {
    const beforeVersion = row.info?.version ?? ''
    const beforePrepared = row.info?.update.prepared === true
    setActivity({ key: row.key, action, phase: 'pending', startedAt: Date.now() })
    const method = action === 'restart' ? 'restart' : 'update'
    const request = action === 'restart' ? { device: row.key } : { device: row.key, action }
    const reply = await callPeerAdmin<{
      ok?: boolean
      accepted?: boolean
      scheduled?: boolean
      note?: string
      error?: { code?: string; message?: string; hint?: string }
    }>(method, request)
    if (!live.current) return
    if (!reply.ok) {
      setActivity({ key: row.key, action, phase: 'pending', startedAt: Date.now(), error: reply.error ?? 'request failed' })
      return
    }
    const value = reply.value
    if (value.ok === false) {
      setActivity({ key: row.key, action, phase: 'pending', startedAt: Date.now(), error: value.error?.message ?? 'refused', ...(value.error?.hint === undefined ? {} : { hint: value.error.hint }) })
      return
    }
    if (action === 'check' || action === 'prepare' || (value.accepted === false && action !== 'restart') || (action === 'restart' && value.scheduled === false)) {
      setActivity(null)
      await load()
      return
    }
    // apply/restart: wait for the device to come back at a new version or online again.
    setActivity({ key: row.key, action, phase: 'waiting', startedAt: Date.now(), ...(value.note === undefined ? {} : { note: value.note }) })
    const deadline = Date.now() + 180_000
    let wentDown = false
    while (live.current && Date.now() < deadline) {
      await sleep(2_000)
      const next = await callPeerAdmin<AdminDashboard>('status')
      if (!live.current || !next.ok) continue
      const found = next.value.devices.find(device => device.key === row.key) ?? (row.self ? next.value.self : undefined)
      if (found !== undefined && !found.online) wentDown = true
      const backOnline = found !== undefined && found.online
      const done = action === 'apply'
        ? backOnline && ((found?.info?.version ?? '') !== beforeVersion || (beforePrepared && found?.info?.update.prepared !== true))
        : backOnline && wentDown
      if (done) {
        setActivity(null)
        setDashboard(next.value)
        return
      }
    }
    if (live.current) {
      setActivity({ key: row.key, action, phase: 'waiting', startedAt: Date.now(), error: t('adminTimeout') })
    }
  }, [load, t])

  const selfVersion = dashboard?.self.info?.version ?? ''
  const rows = dashboard === null ? [] : [dashboard.self, ...dashboard.devices]
  useEffect(() => {
    // A self restart tears this page's host down; drop the waiting overlay once
    // the host answers again (the page may also reconnect automatically).
    if (activity?.phase !== 'waiting' || dashboard === null) return
    if (activity.action !== 'restart') return
    const found = activity.key === 'self' ? dashboard.self : dashboard.devices.find(device => device.key === activity.key)
    if (found?.online === true) setActivity(null)
  }, [dashboard, activity])

  return <section className={css.card} aria-label={t('adminTitle')}>
    <header className={css.cardHeader}>
      <div className={css.titleRow}>
        <h3 className={css.cardTitle}>{t('adminTitle')}</h3>
        {rows.length > 0 && <Tag tone="neutral">{String(rows.length)}</Tag>}
      </div>
      <Button variant="ghost" size="sm" onClick={() => { void load() }}>{t('adminRefresh')}</Button>
    </header>
    <p className={css.muted}>{t('adminHint')}</p>
    {loadError !== null && dashboard === null && <p className={css.muted} role="status">{loadError}</p>}
    {dashboard === null && loadError === null && <p className={css.muted} role="status">{t('loading')}</p>}
    {rows.length > 0 && <ul className={css.list}>
      {rows.map((row) => {
        const active = activity !== null && activity.key === row.key ? activity : null
        const busy = active !== null || activity !== null
        const info = row.info
        const relation = info === undefined ? 'unknown' : relativeVersion(info.version, selfVersion)
        const update = info?.update
        const versionLine = info === undefined
          ? ''
          : `${info.version}${row.self ? ` (${t('adminThisDevice')})` : relation === 'same' ? '' : ` · ${t(relation === 'older' ? 'adminOlder' : relation === 'newer' ? 'adminNewer' : 'adminUnknownVersion', { version: selfVersion })}`}`
        const updateLine = update === undefined
          ? ''
          : update.prepared
            ? t('adminUpdatePrepared', { version: update.preparedVersion ?? update.latestVersion ?? '?' })
            : update.state === 'available' && update.latestVersion !== undefined
              ? t('adminUpdateAvailable', { version: update.latestVersion })
              : update.state === 'current'
                ? t('adminUpdateCurrent')
                : update.phase !== undefined && update.phase !== 'success' && update.phase !== 'failed'
                  ? t('adminUpdatePhase', { phase: update.phase })
                  : update.service === 'unavailable'
                    ? t('adminUpdateUnavailable')
                    : update.state === 'unknown' ? t('adminUpdateUnknown') : ''
        const meta = row.online
          ? (updateLine === '' ? t('online') : updateLine)
          : `${t('offline')}${row.error?.message === undefined ? '' : ` · ${row.error.message}`}`
        return <li key={row.key} className={css.device}>
          <div className={css.head}>
            <div className={css.headButton}>
              <StateDot state={active !== null ? 'ongoing' : row.online ? 'done' : 'idle'} size={10} />
              <span className={css.identity}>
                <span className={css.name}>{row.self ? `${t('adminThisDevice')} (${row.alias})` : row.alias}</span>
                <span className={css.meta}>{row.online ? `${meta}${versionLine === '' ? '' : ` · ${versionLine}`}` : meta}</span>
                {row.error?.hint !== undefined && <span className={css.compatLine}>{row.error.hint}</span>}
                {active !== null && <span className={css.meta}>
                  {active.error !== undefined
                    ? active.error
                    : active.phase === 'pending' ? t('adminWorking') : t(active.action === 'apply' ? 'adminWaitingUpdate' : 'adminWaitingRestart')}
                  {active.hint === undefined ? '' : ` — ${active.hint}`}
                </span>}
              </span>
            </div>
          </div>
          <div className={css.rowActions}>
            <Button variant="ghost" size="sm" disabled={busy || !row.online} onClick={() => { void run(row, 'check') }}>{t('adminCheck')}</Button>
            <Button variant="ghost" size="sm" disabled={busy || !row.online || update?.state !== 'available'} onClick={() => { void run(row, 'prepare') }}>{t('adminPrepare')}</Button>
            <Button variant="primary" size="sm" disabled={busy || !row.online || update?.prepared !== true} onClick={() => { void run(row, 'apply') }}>{t('adminApply')}</Button>
            <Button variant="outline" size="sm" disabled={busy || !row.online} onClick={() => { void run(row, 'restart') }}>{t('adminRestart')}</Button>
          </div>
        </li>
      })}
    </ul>}
  </section>
}
