import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi, afterEach } from 'vitest'
import { apply, DEFAULT_MODELS_DEV_URL, STARTUP_CATALOG_RETRY_MS } from '../src/index.ts'

/**
 * Fresh-machine startup retry: when the first sync pass cannot refresh the
 * online models.dev catalogue (no local cache yet, one transient network
 * failure), the free group would stay at its seed member for a whole hour.
 * The startup chain retries on a short backoff instead.
 */

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(process.env, 'DSH_MODELS_DEV_PATH')
})

function mount(): { cleanups: Array<() => void> } {
  const cleanups: Array<() => void> = []
  const ctx = {
    logger: () => ({ debug: () => {}, info: () => {}, warn: () => {} }),
    get: (service: string) => service === 'settings'
      ? { describe: () => [], mutate: async () => {} }
      : undefined,
    effect: (callback: () => (() => void) | void) => {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => { cleanup?.() }
    },
    // The plugin subscribes to a refresh event; a harness ctx provides the seam.
    on: () => () => {},
    emit: () => {},
  }
  apply(ctx as never, {
    intervalMs: { get: () => 3_600_000 },
    syncOnStart: { get: () => true },
    syncDelayMs: { get: () => 0 },
    endpoints: { get: () => ({}) },
    capacityDefaults: { get: () => ({}) },
    sessionHeaders: { get: () => ({}) },
    modelsDevUrl: { get: () => DEFAULT_MODELS_DEV_URL },
    routeProviderMap: { get: () => ({}) },
    pinnedModels: { get: () => ({}) },
    endpointGraceMs: { get: () => 14 * 24 * 60 * 60 * 1000 },
    catalogFreshMs: { get: () => 48 * 60 * 60 * 1000 },
    metadataSources: { get: () => ({}) },
  })
  return { cleanups }
}

describe('enpoi-provider-sync startup catalogue retry', () => {
  it('retries a failed first online refresh on the short backoff schedule', async () => {
    vi.useFakeTimers()
    process.env.DSH_MODELS_DEV_PATH = join(mkdtempSync(join(tmpdir(), 'dsh-catalog-retry-')), 'models.json')
    const fetched: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      fetched.push(String(input))
      return { ok: false, status: 503, json: async () => ({}) } as Response
    })
    const { cleanups } = mount()
    try {
      // apply() warms the catalogue once; the first scheduled pass (syncDelayMs
      // 0) then fails the online refresh.
      await vi.advanceTimersByTimeAsync(0)
      expect(fetched).toHaveLength(2)

      await vi.advanceTimersByTimeAsync(STARTUP_CATALOG_RETRY_MS[0]!)
      expect(fetched).toHaveLength(3)
      await vi.advanceTimersByTimeAsync(STARTUP_CATALOG_RETRY_MS[1]!)
      expect(fetched).toHaveLength(4)
      await vi.advanceTimersByTimeAsync(STARTUP_CATALOG_RETRY_MS[2]!)
      expect(fetched).toHaveLength(5)

      // The short schedule is exhausted: the next attempt is the hourly pass,
      // not another retry.
      await vi.advanceTimersByTimeAsync(600_000 - 1)
      expect(fetched).toHaveLength(5)
      await vi.advanceTimersByTimeAsync(3_600_000 - 600_000 + 1)
      expect(fetched).toHaveLength(6)
    } finally {
      for (const cleanup of cleanups) cleanup()
      rmSync(join(process.env.DSH_MODELS_DEV_PATH ?? '', '..'), { recursive: true, force: true })
    }
  })

  it('returns to the hourly cadence after a successful startup refresh', async () => {
    vi.useFakeTimers()
    const directory = mkdtempSync(join(tmpdir(), 'dsh-catalog-retry-'))
    process.env.DSH_MODELS_DEV_PATH = join(directory, 'models.json')
    const fetched: string[] = []
    // The refresh only accepts a payload that looks like the real catalogue.
    const catalogue = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [`p${String(index)}`, { id: `p${String(index)}`, models: {} }]),
    )
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      fetched.push(String(input))
      return { ok: true, status: 200, json: async () => catalogue } as Response
    })
    const { cleanups } = mount()
    try {
      await vi.advanceTimersByTimeAsync(0)
      // One warm-up refresh at apply() plus the successful startup pass.
      expect(fetched).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(STARTUP_CATALOG_RETRY_MS[0]! - 1)
      expect(fetched).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(3_600_000)
      expect(fetched).toHaveLength(3)
    } finally {
      for (const cleanup of cleanups) cleanup()
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
