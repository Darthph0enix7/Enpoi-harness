// @vitest-environment jsdom
/**
 * The shared coalesced settings.describe reader (settings-describe.ts):
 * a non-fresh read serves its short-lived cache, but a `fresh` read must
 * bypass both the cache and an in-flight read, and a superseded response must
 * never overwrite the cache a newer answer already filled.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

interface DescribeState {
  revision: number
  value: string
}

/** One settings.describe envelope carrying a single synthetic namespace. */
function describeEnvelope(state: DescribeState): Response {
  return new Response(JSON.stringify({
    result: {
      ok: true,
      value: { namespaces: [{ ns: 'enpoi-orchestration', revision: state.revision, value: { mark: state.value } }] },
    },
  }), { status: 200, headers: { 'content-type': 'application/json', etag: `"r${state.revision}"` } })
}

/** Namespace mark of one shared describe answer. */
function markOf(value: { namespaces: readonly { value?: unknown }[] } | undefined): unknown {
  return (value?.namespaces[0]?.value as { mark?: unknown } | undefined)?.mark
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
  delete (globalThis as { __dshSettingsDescribe?: unknown }).__dshSettingsDescribe
})

describe('shared settings.describe fresh reads', () => {
  it('bypasses the short-lived cache when a caller asks for a fresh answer', async () => {
    const state: DescribeState = { revision: 1, value: 'old' }
    let calls = 0
    const mod = await import('../src/client/settings-describe.ts')
    mod.installSettingsDescribe(async () => {
      calls += 1
      return describeEnvelope(state)
    })

    const first = await mod.readSettingsDescribe()
    expect(markOf(first)).toBe('old')
    expect(calls).toBe(1)

    // The cache still answers a plain repeat read inside FRESH_MS…
    state.revision = 2
    state.value = 'new'
    const cached = await mod.readSettingsDescribe()
    expect(markOf(cached)).toBe('old')
    expect(calls).toBe(1)

    // …but a fresh read goes to the wire even inside the window.
    const fresh = await mod.readSettingsDescribe({ fresh: true })
    expect(markOf(fresh)).toBe('new')
    expect(calls).toBe(2)

    // The fresh answer replaces the cache for later plain reads.
    const after = await mod.readSettingsDescribe()
    expect(markOf(after)).toBe('new')
    expect(calls).toBe(2)
  })

  it('does not join an in-flight read and a slower superseded answer cannot overwrite the cache', async () => {
    const state: DescribeState = { revision: 1, value: 'stale' }
    let calls = 0
    let releaseFirst: (() => void) | undefined
    const mod = await import('../src/client/settings-describe.ts')
    mod.installSettingsDescribe(async () => {
      calls += 1
      const call = calls
      if (call === 1) await new Promise<void>((resolve) => { releaseFirst = resolve })
      return describeEnvelope(call === 1 ? { revision: 1, value: 'stale' } : state)
    })

    // A slow first read is in flight while the write commits.
    const first = mod.readSettingsDescribe({ fresh: true })
    state.revision = 2
    state.value = 'committed'
    const fresh = mod.readSettingsDescribe({ fresh: true })
    await expect(fresh).resolves.toMatchObject({ namespaces: [{ revision: 2 }] })
    expect(markOf(await fresh)).toBe('committed')
    expect(calls).toBe(2)

    // The superseded first request answers afterwards with revision 1.
    releaseFirst?.()
    const late = await first
    expect(markOf(late)).toBe('stale')

    // Its late answer must not have replaced the cache the fresh read filled.
    const after = await mod.readSettingsDescribe()
    expect(markOf(after)).toBe('committed')
    expect(calls).toBe(2)
  })
})
