/**
 * Owner-facing device dashboard hook for the merged Devices list. The Host
 * `peerAdmin` namespace reports this device plus every paired device with
 * version, update state, and restart actions. The hook is optional: when the
 * face is absent (older Host or a unit test) the list renders without admin
 * data and never fetches.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'

export interface AdminUpdate {
  readonly service: string
  readonly state: string
  readonly latestVersion?: string
  readonly prepared: boolean
  readonly preparedVersion?: string
  readonly phase?: string
  readonly result?: string
  readonly error?: string
}

export interface AdminDeviceRow {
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
    readonly update: AdminUpdate
  }
}

export interface AdminDashboard {
  readonly self: AdminDeviceRow
  readonly devices: readonly AdminDeviceRow[]
  readonly checkedAt: number
}

export type AdminAction = 'check' | 'prepare' | 'apply' | 'restart'

export interface AdminActivity {
  readonly key: string
  readonly action: AdminAction
  readonly phase: 'pending' | 'waiting'
  readonly startedAt: number
  readonly note?: string
  readonly error?: string
  readonly hint?: string
}

export type AdminReply<T> =
  | { ok: true; value: T }
  | { ok: false; error?: string; hint?: string }

/** Owner-authenticated calls into the Host `peerAdmin` Remote namespace. */
export interface PeerAdminFace {
  status: () => Promise<AdminReply<AdminDashboard>>
  update: (request: { device: string; action: 'check' | 'prepare' | 'apply' }) => Promise<AdminReply<{
    ok?: boolean
    accepted?: boolean
    scheduled?: boolean
    note?: string
    error?: { code?: string; message?: string; hint?: string }
  }>>
  restart: (request: { device: string }) => Promise<AdminReply<{
    ok?: boolean
    accepted?: boolean
    scheduled?: boolean
    note?: string
    error?: { code?: string; message?: string; hint?: string }
  }>>
}

type T = PropsLocale<'connections'>['t']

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

/** The production face backed by the Host HTTP seam. */
export function httpPeerAdmin(): PeerAdminFace {
  return {
    status: () => callPeerAdmin<AdminDashboard>('status'),
    update: request => callPeerAdmin('update', request),
    restart: request => callPeerAdmin('restart', request),
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Relative version comparison for the row's version line. */
export function relativeVersion(deviceVersion: string, selfVersion: string): 'same' | 'older' | 'newer' | 'unknown' {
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

/** One short update-state line for a device row. */
export function updateLineFor(t: T, update: AdminUpdate | undefined): string {
  if (update === undefined) return ''
  if (update.prepared) return t('adminUpdatePrepared', { version: update.preparedVersion ?? update.latestVersion ?? '?' })
  if (update.state === 'available' && update.latestVersion !== undefined) return t('adminUpdateAvailable', { version: update.latestVersion })
  if (update.state === 'current') return t('adminUpdateCurrent')
  if (update.phase !== undefined && update.phase !== 'success' && update.phase !== 'failed') return t('adminUpdatePhase', { phase: update.phase })
  if (update.service === 'unavailable') return t('adminUpdateUnavailable')
  if (update.state === 'unknown') return t('adminUpdateUnknown')
  return ''
}

/** Collapse a long error to one short line; the full text stays in details. */
export function oneLine(text: string, max = 120): string {
  const flat = text.replace(/\s+/gu, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export interface PeerAdminState {
  readonly dashboard: AdminDashboard | null
  readonly loadError: string | null
  readonly activity: AdminActivity | null
  readonly refresh: () => void
  readonly run: (row: AdminDeviceRow, action: AdminAction) => Promise<void>
}

const IDLE: PeerAdminState = {
  dashboard: null,
  loadError: null,
  activity: null,
  refresh: () => {},
  run: async () => {},
}

/**
 * Poll the owner dashboard while the Devices list is mounted. Returns an inert
 * state when no face is supplied, so the list works without the admin surface.
 * @param face - admin calls, or undefined to disable.
 * @param t - locale binding for the timeout message.
 * @returns dashboard, activity, and actions.
 */
export function usePeerAdmin(face: PeerAdminFace | undefined, t: T): PeerAdminState {
  const [dashboard, setDashboard] = useState<AdminDashboard | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [activity, setActivity] = useState<AdminActivity | null>(null)
  const live = useRef<boolean>(true)
  const isLive = (): boolean => live.current

  const load = useCallback(async (): Promise<AdminDashboard | null> => {
    if (face === undefined) return null
    const reply = await face.status()
    if (!live.current) return null
    if (!reply.ok) {
      setLoadError(reply.error ?? 'failed')
      return null
    }
    setLoadError(null)
    setDashboard(reply.value)
    return reply.value
  }, [face])

  useEffect(() => {
    if (face === undefined) return
    live.current = true
    void load()
    const timer = setInterval(() => { void load() }, 10_000)
    return () => { live.current = false; clearInterval(timer) }
  }, [face, load])

  const run = useCallback(async (row: AdminDeviceRow, action: AdminAction): Promise<void> => {
    if (face === undefined) return
    const beforeVersion = row.info?.version ?? ''
    const beforePrepared = row.info?.update.prepared === true
    setActivity({ key: row.key, action, phase: 'pending', startedAt: Date.now() })
    const reply = action === 'restart'
      ? await face.restart({ device: row.key })
      : await face.update({ device: row.key, action })
    if (!live.current) return
    if (!reply.ok) {
      setActivity({ key: row.key, action, phase: 'pending', startedAt: Date.now(), error: reply.error ?? 'request failed' })
      return
    }
    const value = reply.value
    if (value.ok === false) {
      setActivity({
        key: row.key, action, phase: 'pending', startedAt: Date.now(),
        error: value.error?.message ?? 'refused',
        ...(value.error?.hint === undefined ? {} : { hint: value.error.hint }),
      })
      return
    }
    if (action === 'check' || action === 'prepare' || (value.accepted === false && action !== 'restart') || (action === 'restart' && value.scheduled === false)) {
      setActivity(null)
      await load()
      return
    }
    setActivity({ key: row.key, action, phase: 'waiting', startedAt: Date.now(), ...(value.note === undefined ? {} : { note: value.note }) })
    const deadline = Date.now() + 180_000
    let wentDown = false
    while (isLive() && Date.now() < deadline) {
      await sleep(2_000)
      const next = await face.status()
      if (!isLive() || !next.ok) continue
      const found = next.value.devices.find(device => device.key === row.key) ?? (row.self ? next.value.self : undefined)
      if (found !== undefined && !found.online) wentDown = true
      const backOnline = found !== undefined && found.online
      const done = action === 'apply'
        ? backOnline && ((found.info?.version ?? '') !== beforeVersion || (beforePrepared && found.info?.update.prepared !== true))
        : backOnline && wentDown
      if (done) {
        setActivity(null)
        setDashboard(next.value)
        return
      }
    }
    if (isLive()) {
      setActivity({ key: row.key, action, phase: 'waiting', startedAt: Date.now(), error: t('adminTimeout') })
    }
  }, [face, load, t])

  useEffect(() => {
    if (activity?.phase !== 'waiting' || dashboard === null) return
    if (activity.action !== 'restart') return
    const found = activity.key === 'self' ? dashboard.self : dashboard.devices.find(device => device.key === activity.key)
    if (found?.online === true) setActivity(null)
  }, [dashboard, activity])

  if (face === undefined) return IDLE
  return { dashboard, loadError, activity, refresh: () => { void load() }, run }
}
