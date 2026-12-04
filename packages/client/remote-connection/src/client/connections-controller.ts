/** Paired-device state and actions for the Connections panel. */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'

/** One advertised address. */
export interface ConnectionsEndpoint {
  readonly url: string
  readonly kind: string
}

/** One paired device (no secrets). */
export interface ConnectionsPair {
  readonly deviceId: string
  readonly name: string
  readonly alias: string
  readonly fingerprint: string
  readonly endpoints: readonly ConnectionsEndpoint[]
  readonly lastSeen?: number
  readonly createdAt: number
}

/** One join request awaiting confirmation. */
export interface ConnectionsPending {
  readonly requestId: string
  readonly deviceId: string
  readonly deviceName: string
  readonly fingerprint: string
  readonly endpoints: readonly ConnectionsEndpoint[]
  readonly expiresAt: number
}

/** Snapshot rendered by the panel. */
export interface ConnectionsState {
  phase: 'loading' | 'ready' | 'failed'
  deviceId: string
  deviceName: string
  fingerprint: string
  endpoints: readonly ConnectionsEndpoint[]
  pairs: readonly ConnectionsPair[]
  pending: readonly ConnectionsPending[]
  invite: string | null
  inviteExpiresAt: number | null
  notice: { text: string; tone: 'success' | 'error' } | null
  busy: boolean
}

/** Injection face shared with the panel and any p1-owned Connections page. */
export interface ConnectionsPairsFace {
  readonly hooks: { readonly connections: SnapshotStore<ConnectionsState> }
  load: () => void
  invite: () => void
  join: (token: string) => void
  accept: (requestId: string) => void
  deny: (requestId: string) => void
  remove: (deviceId: string) => void
  rename: (deviceId: string, name: string) => void
  rekey: (deviceId: string) => void
  dismiss: () => void
}

const EMPTY: ConnectionsState = {
  phase: 'loading', deviceId: '', deviceName: '', fingerprint: '', endpoints: [], pairs: [], pending: [],
  invite: null, inviteExpiresAt: null, notice: null, busy: false,
}

/** Owns one fetch of `connections/pairs.*` and its mutations. */
export class ConnectionsPairsController {
  readonly store = createSnapshotStore<ConnectionsState>(EMPTY)

  /** The page's own authenticated fetch; no extra transport is installed. */
  constructor(private readonly fetchImpl: typeof fetch = globalThis.fetch) {}

  /** Stable actions bound to the panel. */
  inject(): ConnectionsPairsFace {
    return {
      hooks: { connections: this.store },
      load: () => { void this.load() },
      invite: () => { void this.inviteNow() },
      join: (token) => { void this.joinNow(token) },
      accept: (requestId) => { void this.settle(requestId, true) },
      deny: (requestId) => { void this.settle(requestId, false) },
      remove: (deviceId) => { void this.removeNow(deviceId) },
      rename: (deviceId, name) => { void this.renameNow(deviceId, name) },
      rekey: (deviceId) => { void this.rekeyNow(deviceId) },
      dismiss: () => { this.store.update((state) => { state.notice = null }) },
    }
  }

  private async inviteNow(): Promise<void> {
    await this.run(async () => {
      const value = await this.call<{ token: string; expiresAt: number }>('connections/pairs.invite', {})
      this.store.update((state) => {
        state.invite = value.token
        state.inviteExpiresAt = value.expiresAt
        state.notice = null
      })
    })
  }

  private async joinNow(token: string): Promise<void> {
    await this.run(async () => {
      const value = await this.call<{ hostName: string; hostFingerprint: string }>('connections/pairs.join', { token })
      this.setNotice(`Asked ${value.hostName} (${value.hostFingerprint}) to pair. Accept it on that device.`, 'success')
      await this.refresh()
    })
  }

  private async settle(requestId: string, accept: boolean): Promise<void> {
    await this.run(async () => {
      await this.call(accept ? 'connections/pairs.accept' : 'connections/pairs.deny', { requestId })
      this.setNotice(accept ? 'Device accepted.' : 'Request denied.', 'success')
      await this.refresh()
    })
  }

  private async removeNow(deviceId: string): Promise<void> {
    await this.run(async () => {
      await this.call('connections/pairs.remove', { deviceId })
      this.setNotice('Device removed locally.', 'success')
      await this.refresh()
    })
  }

  private async renameNow(deviceId: string, name: string): Promise<void> {
    await this.run(async () => {
      await this.call('connections/pairs.rename', { deviceId, name })
      this.setNotice('Device renamed.', 'success')
      await this.refresh()
    })
  }

  private async rekeyNow(deviceId: string): Promise<void> {
    await this.run(async () => {
      await this.call('connections/pairs.rekey', { deviceId })
      this.setNotice('Key rotated and sent to the peer.', 'success')
      await this.refresh()
    })
  }

  /** Fetch identity, pairs, and pending requests. */
  async load(): Promise<void> {
    try {
      await this.refresh()
    } catch (error) {
      this.store.update((state) => { state.phase = 'failed'; state.notice = { text: errorText(error), tone: 'error' } })
    }
  }

  private async refresh(): Promise<void> {
    const base = await this.call<Omit<ConnectionsState, 'phase' | 'invite' | 'inviteExpiresAt' | 'notice' | 'busy'>>(
      'connections/pairs.list', {},
    )
    const pending = await this.call<readonly ConnectionsPending[]>('connections/pairs.pending', {})
    this.store.update((state) => { Object.assign(state, base); state.pending = pending; state.phase = 'ready' })
  }

  private async run(action: () => Promise<void>): Promise<void> {
    this.store.update((state) => { state.busy = true; state.notice = null })
    try {
      await action()
    } catch (error) {
      this.setNotice(errorText(error), 'error')
    } finally {
      this.store.update((state) => { state.busy = false })
    }
  }

  private setNotice(text: string, tone: 'success' | 'error'): void {
    this.store.update((state) => { state.notice = { text, tone } })
  }

  private async call<T>(endpoint: string, payload: Record<string, unknown>): Promise<T> {
    const base = typeof document === 'undefined' ? 'http://localhost/' : document.baseURI
    const url = new URL(`api/${endpoint}`, base)
    const response = await this.fetchImpl(url, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: globalThis.crypto.randomUUID(),
        method: endpoint,
        payload,
      }),
    })
    if (!response.ok) throw new Error(`Connections request failed (HTTP ${String(response.status)})`)
    const body = await response.json() as {
      result?: { ok: true; value: T } | { ok: false; error: { message?: string } }
    }
    if (body.result === undefined) throw new Error('Connections request returned no result')
    if (!body.result.ok) throw new Error(body.result.error.message ?? 'Connections request failed')
    return body.result.value
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
