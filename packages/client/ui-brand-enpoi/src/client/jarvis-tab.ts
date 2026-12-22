/**
 * Dynamic Jarvis settings-tab registration.
 *
 * The tab is contributed through the existing `settings.section` slot seam
 * (any client plugin can register one) and exists only while the
 * `enpoi-jarvis` host plugin is mounted and enabled: the controller probes the
 * mounted namespace first (settings.describe) and only then `enpoiJarvis.status`,
 * registering/unregistering the slot entry as the answer changes (enable/disable
 * without a page reload). Polling runs only while the tab is mounted, so an
 * install without Jarvis makes no failing request and no timer ticks.
 */
import { jarvisMounted, jarvisRpc, type JarvisStatusView } from './jarvis-api.ts'

/**
 * Probe whether the Jarvis plugin is currently mounted, enabled and serving.
 * An unmounted plugin is detected through `settings.describe` first, so no
 * request touches the absent `enpoiJarvis` namespace (no 404 in the console).
 * @returns true only when Jarvis is mounted and enabled.
 */
export async function probeJarvisEnabled(): Promise<boolean> {
  if (!(await jarvisMounted())) return false
  const res = await jarvisRpc<JarvisStatusView>('status')
  return res.ok && res.value?.enabled === true
}

/** Dependencies for {@link JarvisTabController}. */
export interface JarvisTabControllerOptions {
  /** Asynchronously decide whether the tab should be mounted. */
  probe: () => Promise<boolean>
  /** Register the settings.section entry; returns its disposer. */
  register: () => () => void
  /** Poll period while the tab is mounted (default 5000 ms). */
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

  constructor(private readonly options: JarvisTabControllerOptions) {}

  /** Whether the tab is currently registered. */
  get mounted(): boolean {
    return this.disposeSlot !== undefined
  }

  /** Schedule polling only while started and mounted. */
  private startTimer(): void {
    if (!this.started || this.disposed || this.timer !== undefined) return
    const schedule = this.options.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms))
    this.timer = schedule(() => { void this.sync() }, this.options.intervalMs ?? 5000)
  }

  /** Stop polling (unmounted or disposed). */
  private stopTimer(): void {
    if (this.timer === undefined) return
    const handle = this.timer
    this.timer = undefined
    const cancel = this.options.clearInterval ?? ((value: unknown) => { clearInterval(value as ReturnType<typeof setInterval>) })
    cancel(handle)
  }

  /**
   * Probe once and register/unregister the tab accordingly. Polling runs only
   * while the tab is mounted; when Jarvis is absent the controller makes no
   * status request and holds no timer, relying on the event-driven syncs
   * (`settings/document-updated`, connection reset) to detect it later.
   * @returns whether the tab is mounted after this probe.
   */
  async sync(): Promise<boolean> {
    if (this.disposed) return false
    const generation = ++this.generation
    let enabled = false
    try {
      enabled = await this.options.probe()
    } catch {
      enabled = false
    }
    if (this.disposed || generation !== this.generation) return this.mounted
    if (enabled && this.disposeSlot === undefined) {
      this.disposeSlot = this.options.register()
    } else if (!enabled && this.disposeSlot !== undefined) {
      const dispose = this.disposeSlot
      this.disposeSlot = undefined
      dispose()
    }
    if (enabled) this.startTimer()
    else this.stopTimer()
    return this.mounted
  }

  /**
   * Start probing immediately; the interval starts only once a probe finds
   * Jarvis mounted and stops again when the tab is removed.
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
