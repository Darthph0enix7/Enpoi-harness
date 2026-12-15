import { afterEach, describe, expect, it, vi } from 'vitest'
import { JarvisTabController, probeJarvisEnabled } from '../src/client/jarvis-tab.ts'
import { jarvisRpc } from '../src/client/jarvis-api.ts'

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
      probe: async () => enabled,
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

  it('treats a failing probe as disabled and clears the entry', async () => {
    let dispose = 0
    let fail = false
    const controller = new JarvisTabController({
      probe: async () => {
        if (fail) throw new Error('gateway down')
        return true
      },
      register: () => () => { dispose += 1 },
    })
    await controller.sync()
    expect(controller.mounted).toBe(true)
    fail = true
    expect(await controller.sync()).toBe(false)
    expect(dispose).toBe(1)
    expect(controller.mounted).toBe(false)
  })

  it('start() polls and its disposer removes the tab and stops the timer', async () => {
    let enabled = true
    let registrations = 0
    let disposals = 0
    let tick: (() => void) | undefined
    let cleared = 0
    const controller = new JarvisTabController({
      probe: async () => enabled,
      register: () => { registrations += 1; return () => { disposals += 1 } },
      setInterval: (fn) => { tick = fn; return 1 },
      clearInterval: () => { cleared += 1 },
    })
    const stop = controller.start()
    await Promise.resolve()
    await Promise.resolve()
    expect(registrations).toBe(1)
    enabled = false
    tick?.()
    await Promise.resolve()
    await Promise.resolve()
    expect(disposals).toBe(1)
    enabled = true
    stop()
    expect(cleared).toBe(1)
    expect(controller.mounted).toBe(false)
  })
})

describe('probeJarvisEnabled', () => {
  it('probes enpoiJarvis.status through the gateway', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { method: string }
      calls.push(body.method)
      if (url.endsWith('enpoiJarvis.status')) return jsonResponse({ result: { ok: true, value: { enabled: true } } })
      return jsonResponse({ result: { ok: false, error: { code: 'gateway/bad-request', message: 'missing' } } })
    }))
    expect(await probeJarvisEnabled()).toBe(true)
    expect(calls).toEqual(['enpoiJarvis.status'])
  })

  it('returns false when the plugin is disabled or the namespace is absent', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ result: { ok: true, value: { enabled: false } } })))
    expect(await probeJarvisEnabled()).toBe(false)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })))
    expect(await probeJarvisEnabled()).toBe(false)
    const api = await jarvisRpc('status')
    expect(api.ok).toBe(false)
  })
})
