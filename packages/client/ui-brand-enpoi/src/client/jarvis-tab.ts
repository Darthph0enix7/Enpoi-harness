/**
 * Dynamic Jarvis settings-tab registration.
 *
 * The tab is contributed through the existing `settings.section` slot seam
 * (any client plugin can register one) and exists only while the
 * `enpoi-jarvis` host plugin is enabled: the controller probes
 * `enpoiJarvis.status` and registers/unregisters the slot entry as the answer
 * changes (enable/disable without a page reload).
 */
import { jarvisRpc, type JarvisStatusView } from './jarvis-api.ts'

/** Probe whether the Jarvis plugin is currently enabled and serving. */
export async function probeJarvisEnabled(): Promise<boolean> {
  const res = await jarvisRpc<JarvisStatusView>('status')
  return res.ok && res.value?.enabled === true
}

/** Dependencies for {@link JarvisTabController}. */
export interface JarvisTabControllerOptions {
  /** Asynchronously decide whether the tab should be mounted. */
  probe: () => Promise<boolean>
  /** Register the settings.section entry; returns its disposer. */
  register: () => () => void
  /** Poll period while the page is open (default 5000 ms). */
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

  constructor(private readonly options: JarvisTabControllerOptions) {}

  /** Whether the tab is currently registered. */
  get mounted(): boolean {
    return this.disposeSlot !== undefined
  }

  /**
   * Probe once and register/unregister the tab accordingly.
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
    return this.mounted
  }

  /**
   * Start probing immediately and on the interval.
   * @returns a disposer stopping the poll and removing the tab.
   */
  start(): () => void {
    this.disposed = false
    void this.sync()
    const schedule = this.options.setInterval ?? ((fn, ms) => setInterval(fn, ms))
    const cancel = this.options.clearInterval ?? ((handle) => { clearInterval(handle as ReturnType<typeof setInterval>) })
    this.timer = schedule(() => { void this.sync() }, this.options.intervalMs ?? 5000)
    return () => {
      this.disposed = true
      cancel(this.timer)
      this.timer = undefined
      const dispose = this.disposeSlot
      this.disposeSlot = undefined
      dispose?.()
    }
  }
}
