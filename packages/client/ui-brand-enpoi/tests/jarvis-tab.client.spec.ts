import { afterEach, describe, expect, it, vi } from 'vitest'
import { JarvisTabController, probeJarvis, type JarvisProbeState } from '../src/client/jarvis-tab.ts'

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('JarvisTabController', () => {
  it('registers the settings tab while enabled and removes it when disabled', async () => {
    let enabled = true
    let registrations = 0
    let disposals = 0
    const controller = new JarvisTabController({
      probe: async () => enabled ? 'enabled' : 'absent',
      register: () => {
        registrations += 1
        return () => { disposals += 1 }
      },
    })
    expect(await controller.sync()).toBe(true)
    expect(registrations).toBe(1)
    expect(controller.mounted).toBe(true)
    // A second enabled probe does not duplicate the entry.
    expect(await controller.sync()).toBe(true)
    expect(registrations).toBe(1)
    // Disabling removes the tab.
    enabled = false
    expect(await controller.sync()).toBe(false)
    expect(disposals).toBe(1)
    expect(controller.mounted).toBe(false)
    // Re-enabling contributes one fresh entry.
    enabled = true
    expect(await controller.sync()).toBe(true)
    expect(registrations).toBe(2)
    expect(controller.mounted).toBe(true)
  })

  it('keeps the tab and keeps polling when a probe cannot tell', async () => {
    let state: JarvisProbeState = 'enabled'
    let disposals = 0
    let cleared = 0
    const controller = new JarvisTabController({
      probe: async () => {
        if (state === 'unknown') throw new Error('gateway down')
        return state
      },
      register: () => () => { disposals += 1 },
      setInterval: () => 1,
      clearInterval: () => { cleared += 1 },
    })
    const stop = controller.start()
    await controller.sync()
    expect(controller.mounted).toBe(true)
    state = 'unknown'
    expect(await controller.sync()).toBe(true)
    expect(disposals).toBe(0)
    expect(cleared).toBe(0)
    state = 'absent'
    expect(await controller.sync()).toBe(false)
    expect(disposals).toBe(1)
    expect(cleared).toBe(1)
    stop()
  })

  it('stops polling while Jarvis is switched off and resumes when it is enabled', async () => {
    let state: JarvisProbeState = 'disabled'
    let intervals = 0
    const controller = new JarvisTabController({
      probe: async () => state,
      register: () => () => {},
      setInterval: () => { intervals += 1; return 1 },
      clearInterval: () => {},
    })
    const stop = controller.start()
    expect(await controller.sync()).toBe(false)
    expect(intervals).toBe(0)
    state = 'enabled'
    expect(await controller.sync()).toBe(true)
    expect(intervals).toBe(1)
    stop()
  })

  it('start() polls while mounted and its disposer removes the tab and stops the timer', async () => {
    let enabled = true
    let registrations = 0
    let disposals = 0
    let tick: (() => void) | undefined
    let cleared = 0
    const controller = new JarvisTabController({
      probe: async () => enabled ? 'enabled' : 'absent',
      register: () => { registrations += 1; return () => { disposals += 1 } },
      setInterval: (fn) => { tick = fn; return 1 },
      clearInterval: () => { cleared += 1 },
    })
    const stop = controller.start()
    await Promise.resolve()
    await Promise.resolve()
    expect(registrations).toBe(1)
    expect(tick).toBeDefined()
    enabled = false
    tick?.()
    await Promise.resolve()
    await Promise.resolve()
    expect(disposals).toBe(1)
    expect(cleared).toBe(1)
    const afterClear = cleared
    stop()
    expect(cleared).toBe(afterClear)
    expect(controller.mounted).toBe(false)
  })

  it('does not poll while Jarvis is not mounted, and starts polling when it appears', async () => {
    let mounted = false
    let intervals = 0
    let cleared = 0
    let tick: (() => void) | undefined
    const controller = new JarvisTabController({
      probe: async () => mounted ? 'enabled' : 'absent',
      register: () => () => {},
      setInterval: (fn) => { intervals += 1; tick = fn; return 1 },
      clearInterval: () => { cleared += 1 },
    })
    const stop = controller.start()
    await Promise.resolve()
    await Promise.resolve()
    expect(intervals).toBe(0)
    expect(tick).toBeUndefined()
    expect(controller.mounted).toBe(false)
    mounted = true
    expect(await controller.sync()).toBe(true)
    expect(intervals).toBe(1)
    expect(tick).toBeDefined()
    tick?.()
    await Promise.resolve()
    await Promise.resolve()
    stop()
    expect(cleared).toBe(1)
  })
})

describe('probeJarvis', () => {
  /** Answer namespace reads from `present` and status from `status`; record every method. */
  function host(present: readonly string[], status: () => Response, enabled = true): string[] {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { method: string; payload: { args: { ns?: string } } }
      calls.push(body.method)
      if (body.method === 'settings.describeNamespace') {
        const ns = body.payload.args.ns ?? ''
        return jsonResponse({ result: { ok: true, ...present.includes(ns) ? { value: { ns, value: { enabled } } } : {} } })
      }
      return status()
    }))
    return calls
  }
  const answer = (enabled: boolean) => () => jsonResponse({ result: { ok: true, value: { enabled } } })
  const missing = () => new Response('not found', { status: 404 })

  it('never calls enpoiJarvis.status or reads all settings when Jarvis is absent', async () => {
    const calls = host([], missing)
    expect(await probeJarvis(false)).toBe('absent')
    expect(new Set(calls)).toEqual(new Set(['settings.describeNamespace']))
  })

  it('reads the status once the namespace is described, under either entry id', async () => {
    for (const id of ['enpoi-jarvis', 'jarvis']) {
      const calls = host([id], answer(true))
      expect(await probeJarvis(false)).toBe('enabled')
      expect(calls.at(-1)).toBe('enpoiJarvis.status')
    }
  })

  it('polls only the status while Jarvis is known to be mounted', async () => {
    const calls = host(['enpoi-jarvis'], answer(false))
    expect(await probeJarvis(true)).toBe('disabled')
    expect(calls).toEqual(['enpoiJarvis.status'])
  })

  it('never requests the status when Jarvis was started switched off', async () => {
    const calls = host(['enpoi-jarvis'], missing, false)
    expect(await probeJarvis(false)).toBe('disabled')
    expect(new Set(calls)).toEqual(new Set(['settings.describeNamespace']))
  })

  it('reports absent when a mounted Jarvis is removed', async () => {
    host([], missing)
    expect(await probeJarvis(true)).toBe('absent')
  })

  it('reports unknown for transport and status failures', async () => {
    host(['enpoi-jarvis'], missing)
    expect(await probeJarvis(true)).toBe('unknown')
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    expect(await probeJarvis(false)).toBe('unknown')
    expect(await probeJarvis(true)).toBe('unknown')
  })
})
