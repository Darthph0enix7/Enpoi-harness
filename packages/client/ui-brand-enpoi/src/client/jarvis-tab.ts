/**
 * Dynamic Jarvis settings-tab registration.
 *
 * The tab is contributed through the existing `settings.section` slot seam
 * (any client plugin can register one) and exists only while the
 * `enpoi-jarvis` host plugin is mounted and enabled: the controller probes the
 * plugin's settings namespace first and only then `enpoiJarvis.status`,
 * registering/unregistering the slot entry as the answer changes (enable/disable
 * without a page reload). Polling stops once Jarvis is known to be absent or
 * switched off, so an install without it makes no failing request and no timer ticks.
 */
import { jarvisConfigured, jarvisRpc, type JarvisProbeState, type JarvisStatusView } from './jarvis-api.ts'

export type { JarvisProbeState } from './jarvis-api.ts'

/**
 * Probe whether the Jarvis plugin is mounted and enabled. An absent or
 * switched-off plugin serves no `enpoiJarvis` namespace, so it is recognised
 * from its settings and never asked. While it is running only the small status
 * call is made; a failed status re-checks the settings.
 * @param running - whether the last clear answer said Jarvis is enabled.
 * @returns the probe result.
 */
export async function probeJarvis(running: boolean): Promise<JarvisProbeState> {
  if (!running) {
    const configured = await jarvisConfigured()
    if (configured !== 'enabled') return configured
  }
  const res = await jarvisRpc<JarvisStatusView>('status')
  if (res.ok) return res.value?.enabled === true ? 'enabled' : 'disabled'
  if (!running) return 'unknown'
  const configured = await jarvisConfigured()
  return configured === 'enabled' ? 'unknown' : configured
}

/** Dependencies for {@link JarvisTabController}. */
export interface JarvisTabControllerOptions {
  /** Probe the Host; receives whether Jarvis was enabled at the last clear answer. */
  probe: (running: boolean) => Promise<JarvisProbeState>
  /** Register the settings.section entry; returns its disposer. */
  register: () => () => void
  /** Poll period while Jarvis is enabled or its state is unknown (default 5000 ms). */
  intervalMs?: number
  /** Timer factory (tests inject a fake). */
  setInterval?: (fn: () => void, ms: number) => unknown
  /** Timer canceller (tests inject a fake). */
  clearInterval?: (handle: unknown) => void
}

/** Keeps the Jarvis settings.section entry in step with plugin enablement. */
export class JarvisTabController {
  private disposeSlot: (() => void) | undefined
  private timer: unknown
  private generation = 0
  private disposed = false
  private started = false
  private running = false

  constructor(private readonly options: JarvisTabControllerOptions) {}

  /** Whether the tab is currently registered. */
  get mounted(): boolean {
    return this.disposeSlot !== undefined
  }

  /** Schedule polling once while started. */
  private startTimer(): void {
    if (!this.started || this.disposed || this.timer !== undefined) return
    const schedule = this.options.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms))
    this.timer = schedule(() => { void this.sync() }, this.options.intervalMs ?? 5000)
  }

  /** Stop polling (Jarvis absent or off, or controller disposed). */
  private stopTimer(): void {
    if (this.timer === undefined) return
    const handle = this.timer
    this.timer = undefined
    const cancel = this.options.clearInterval ?? ((value: unknown) => { clearInterval(value as ReturnType<typeof setInterval>) })
    cancel(handle)
  }

  /**
   * Probe once and register/unregister the tab accordingly. A probe without a
   * clear answer leaves the tab as it is and keeps polling. Once Jarvis is
   * known to be absent or switched off no timer runs; `settings/document-updated` and
   * connection resets detect it later.
   * @returns whether the tab is mounted after this probe.
   */
  async sync(): Promise<boolean> {
    if (this.disposed) return false
    const generation = ++this.generation
    let state: JarvisProbeState = 'unknown'
    try {
      state = await this.options.probe(this.running)
    } catch {
      state = 'unknown'
    }
    if (this.disposed || generation !== this.generation) return this.mounted
    if (state !== 'unknown') this.running = state === 'enabled'
    if (state === 'enabled' && this.disposeSlot === undefined) {
      this.disposeSlot = this.options.register()
    } else if ((state === 'disabled' || state === 'absent') && this.disposeSlot !== undefined) {
      const dispose = this.disposeSlot
      this.disposeSlot = undefined
      dispose()
    }
    if (state === 'disabled' || state === 'absent') this.stopTimer()
    else this.startTimer()
    return this.mounted
  }

  /**
   * Start probing immediately; the interval stops once Jarvis is known to be
   * absent or switched off and starts again when a later sync finds it.
   * @returns a disposer stopping the poll and removing the tab.
   */
  start(): () => void {
    this.disposed = false
    this.started = true
    void this.sync()
    return () => {
      this.disposed = true
      this.started = false
      this.generation += 1
      this.stopTimer()
      const dispose = this.disposeSlot
      this.disposeSlot = undefined
      dispose?.()
    }
  }
}
