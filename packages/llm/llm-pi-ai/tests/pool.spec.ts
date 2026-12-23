import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CAPACITY_BACKOFF_TIERS_MS,
  classifyFailure,
  classifyPoolFailure,
  CLASS_COOLDOWN_MS,
  PoolEngine,
  parseQuotaHeaders,
  parseResetMs,
  ROTATING_CLASSES,
} from '../src/pool.ts'
import type { PoolClassifierRule } from '../src/pool.ts'

/**
 * Holds renames so one test can keep a write between its temp-file write and
 * its atomic replace, then observe whether a concurrent flush starts a
 * competing write (it must not) or queues behind the held one. Only paths
 * inside the current test's state directory are gated: every engine from an
 * earlier test schedules a debounce save whose timer can fire during this
 * test, and a stray rename from one of those must neither park here nor count
 * as a competing flush. Disabled for every other suite in this file.
 */
const fsGate = vi.hoisted(() => ({
  enabled: false,
  scope: '',
  pending: [] as Array<() => void>,
  /** Temp-file writes that reached `writeFile` inside the scoped directory. */
  writes: [] as string[],
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const gated = (path: unknown): boolean => {
    if (!fsGate.enabled || fsGate.scope === '' || typeof path !== 'string') return false
    return path === fsGate.scope || path.startsWith(`${fsGate.scope}${sep}`)
  }
  return {
    ...actual,
    // The scoped directory already exists, so a resolved mkdir keeps every
    // write between `flush()` and `rename` on the microtask queue; the test
    // can then prove "no second write started" without a wall-clock sleep.
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      if (gated(args[0])) return undefined
      return actual.mkdir(...args)
    },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const path = args[0]
      if (typeof path === 'string' && gated(path)) fsGate.writes.push(path)
      return actual.writeFile(...args)
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (gated(args[1])) await new Promise<void>((resolve) => { fsGate.pending.push(resolve) })
      await actual.rename(...args)
    },
  }
})

let stateDir: string
/** Every engine this test created; drained before its fixture is removed. */
const engines: PoolEngine[] = []

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'pool-spec-'))
  fsGate.scope = stateDir
  fsGate.enabled = false
  fsGate.writes.length = 0
  for (const release of fsGate.pending.splice(0)) release()
  engines.length = 0
})

afterEach(async () => {
  // Drain debounced writes before removing the fixture: a 5ms timer left over
  // from this test would otherwise fire during a later test (and could park in
  // the fs gate) or recreate this state directory after teardown.
  await Promise.all(engines.map(instance => instance.flush().catch(() => {})))
  await rm(stateDir, { recursive: true, force: true })
  fsGate.scope = ''
})

function engine(options: Partial<ConstructorParameters<typeof PoolEngine>[0]> = {}): PoolEngine {
  const instance = new PoolEngine({ stateDir, saveDebounceMs: 5, ...options })
  engines.push(instance)
  return instance
}

interface PersistedFile {
  version: number
  identities: Record<string, Record<string, { cooldownUntil: number; consecutiveFailures: number }>>
}

async function readPersisted(provider: string): Promise<PersistedFile> {
  return JSON.parse(await readFile(join(stateDir, `${provider}.json`), 'utf8')) as PersistedFile
}

describe('parseResetMs', () => {
  it('parses the first resets-in phrase anchored, clamped to [30s,24h]', () => {
    // One contiguous phrase after "resets in" → summed within phrase (4hr 53min = one phrase)
    expect(parseResetMs('Monthly usage limit reached. Resets in 4hr 53min.')).toBe(
      (4 * 3600 + 53 * 60) * 1000,
    )
    // Long windows clamped to 24h
    expect(parseResetMs('Resets in 14 days.')).toBe(24 * 3600_000)
    expect(parseResetMs('resets in 1 week 2 days')).toBe(24 * 3600_000)
    // Single hint, distant numbers ignored (no sum across periods)
    expect(parseResetMs('Resets in 46min. You can make 5 requests per hour.')).toBe(46 * 60_000)
    expect(parseResetMs('Resets in 46min.')).toBe(46 * 60_000)
  })

  it('floors sub-minute resets to 30s and rejects absent/zero hints', () => {
    expect(parseResetMs('Resets in 30sec.')).toBe(30_000)
    expect(parseResetMs('quota exhausted')).toBeUndefined()
    expect(parseResetMs('Resets in 0min.')).toBeUndefined()
  })

  it('parses Command Code shorthand units and sums contiguous pairs', () => {
    // Shorthand d/h/m/w/s beside the full words; contiguous pairs sum.
    expect(parseResetMs('Resets in 3h 25m')).toBe((3 * 3600 + 25 * 60) * 1000)
    expect(parseResetMs('resets in 45m')).toBe(45 * 60_000)
    expect(parseResetMs('Resets in 2h 4m')).toBe((2 * 3600 + 4 * 60) * 1000)
    // A pair above 24h clamps, and a lone week clamps like the full word.
    expect(parseResetMs('Resets in 2d 4h')).toBe(24 * 3600_000)
    expect(parseResetMs('Resets in 1w')).toBe(24 * 3600_000)
    expect(parseResetMs('Resets in 90s')).toBe(90_000)
    // Sub-minute shorthand floors to 30s like every other hint.
    expect(parseResetMs('Resets in 5s')).toBe(30_000)
    // A single letter must end at a word boundary: `m` in "meters" is no unit.
    expect(parseResetMs('Resets in 5 meters')).toBeUndefined()
    expect(parseResetMs('Weekly usage limit reached. Resets in 3h 25m. Try again later.'))
      .toBe((3 * 3600 + 25 * 60) * 1000)
  })
})

describe('classifyFailure', () => {
  it('maps the failure vocabulary onto pool decisions', () => {
    expect(classifyFailure('401 Unauthorized: invalid api key')).toBe('AUTH')
    expect(classifyFailure('402 payment required: insufficient credits')).toBe('AUTH')
    // The stream mapper replaces the raw envelope with the provider's own
    // `CODE: message` pair on AUTH failures; the pool must still classify it.
    expect(classifyFailure('PAID_MODEL_AUTH_REQUIRED: You need to sign in to use this model.')).toBe('AUTH')
    expect(classifyFailure('INVALID_TOKEN: Your authentication token is invalid. Please sign in again.')).toBe('AUTH')
    expect(classifyFailure('authentication_error: invalid x-api-key')).toBe('AUTH')
    expect(classifyFailure('429 rate limit exceeded, too many requests')).toBe('QUOTA')
    expect(classifyFailure('RESOURCE_EXHAUSTED quota exhausted for project')).toBe('QUOTA')
    expect(classifyFailure('529 model capacity exhausted, server is busy')).toBe('CAPACITY')
    expect(classifyFailure('503 overloaded')).toBe('CAPACITY')
    expect(classifyFailure('400 invalid_request_error: max_tokens above limit')).toBe('INVALID_REQUEST')
    expect(classifyFailure('terminated before headers')).toBe('UPSTREAM')
    // Context-overflow wording without a literal status code is request-level:
    // rotating identities or cooling a healthy key cannot shrink the payload.
    expect(classifyFailure('prompt is too long for this model')).toBe('INVALID_REQUEST')
    expect(classifyFailure("This model's maximum context length is 32768 tokens, however you requested 41000 tokens"))
      .toBe('INVALID_REQUEST')
    expect(ROTATING_CLASSES.has(classifyFailure('prompt is too long for this model'))).toBe(false)
    expect(CLASS_COOLDOWN_MS[classifyFailure('prompt is too long for this model')]).toBe(0)
  })

  it('lets transient gateway model rejections win over everything else', () => {
    expect(classifyFailure(
      '400 The supported API model names are: a, b, but you passed  deepseek-v4-flash.',
    )).toBe('GATEWAY_OUTAGE')
    expect(classifyFailure('model is unavailable right now')).toBe('GATEWAY_OUTAGE')
    // Even quota-flavoured text naming an unavailable model must not rotate keys.
    expect(ROTATING_CLASSES.has(classifyFailure('model is unavailable after 429'))).toBe(false)
  })

  it('classifies the OpenCode free-tier client gate as a non-rotating POLICY failure', () => {
    const body = '403 {"type":"FreeTierError","message":"OpenCode\'s free tier can only be used from within OpenCode"}'
    expect(classifyFailure(body)).toBe('POLICY')
    // Policy, not credential: no rotation and no cooldown on a healthy key.
    expect(ROTATING_CLASSES.has('POLICY')).toBe(false)
    expect(CLASS_COOLDOWN_MS.POLICY).toBe(0)
    expect(classifyFailure('free tier can only be used from within OpenCode')).toBe('POLICY')
    // A generic free-tier mention must not hijack a real auth failure.
    expect(classifyFailure('401 Unauthorized: invalid api key on the free tier route')).toBe('AUTH')
  })

  it('trusts a structured POLICY_REFUSAL over misleading prose and status', () => {
    // The stream mapper preserves the provider's own explanation and HTTP
    // status beside a content-policy stop. That text may contain transient,
    // auth, capacity, or quota vocabulary, and the status may be 500, but the
    // refusal is still the request's answer: no rotation and no cooldown.
    const misleading = [
      '500 Internal Server Error',
      '401 Unauthorized: invalid api key',
      '403 Forbidden',
      '429 rate limit exceeded, too many requests',
      '503 overloaded, server is busy',
      'RESOURCE_EXHAUSTED quota exhausted for project',
      'network socket terminated',
    ]
    for (const message of misleading) {
      for (const status of [500, 401, 429, 503, undefined]) {
        const facts = status === undefined ? { code: 'POLICY_REFUSAL' } : { code: 'POLICY_REFUSAL', status }
        expect(classifyFailure(message, facts)).toBe('REFUSAL')
      }
    }
    expect(ROTATING_CLASSES.has('REFUSAL')).toBe(false)
    expect(CLASS_COOLDOWN_MS.REFUSAL).toBe(0)
  })

  it('records a structured POLICY_REFUSAL without cooling the identity', () => {
    const e = engine()
    const message = '429 rate limit exceeded, too many requests'
    const failureClass = classifyFailure(message, { code: 'POLICY_REFUSAL', status: 500 })
    expect(e.recordFailure('p', 'k', 'm', failureClass, message, 500))
      .toEqual({ failureClass: 'REFUSAL', cooldownUntil: 0 })
    // The identity stays healthy, so it is still offered in priority order.
    expect(e.cooldownRemaining('p', 'k', 'm')).toBe(0)
    expect(e.orderFor('p', [{ id: 'a', priority: 1 }, { id: 'b', priority: 2 }], 'm').map(i => i.id))
      .toEqual(['a', 'b'])
  })

  it('leaves message-only and non-refusal structured classification unchanged', () => {
    expect(classifyFailure('429 rate limit exceeded, too many requests')).toBe('QUOTA')
    expect(classifyFailure('429 rate limit exceeded, too many requests', {})).toBe('QUOTA')
    expect(classifyFailure('503 overloaded')).toBe('CAPACITY')
    expect(classifyFailure('401 Unauthorized: invalid api key')).toBe('AUTH')
    expect(classifyFailure('prompt is too long for this model')).toBe('INVALID_REQUEST')
    expect(classifyFailure('model is unavailable after 429')).toBe('GATEWAY_OUTAGE')
    // Status alone never decides a class, and unrelated structured codes do
    // not override the prose ordering.
    expect(classifyFailure('unknown failure', { status: 401 })).toBe('UPSTREAM')
    expect(classifyFailure('unknown failure', { status: 503 })).toBe('UPSTREAM')
    expect(classifyFailure('429 rate limit exceeded', { code: 'SERVER', status: 500 })).toBe('QUOTA')
    expect(classifyFailure('403 An active OpenCode Go subscription is required to use Go models.',
      { code: 'ENTITLEMENT_GATED', status: 403 })).toBe('ENTITLEMENT')
    expect(classifyFailure('400 invalid_request_error: max_tokens above limit',
      { code: 'INVALID_REQUEST', status: 400 })).toBe('INVALID_REQUEST')
    expect(classifyFailure('free tier can only be used from within OpenCode', { status: 403 })).toBe('POLICY')
  })

  it('classifies subscription/entitlement gates as a rotating ENTITLEMENT class', () => {
    // The live OpenCode Go message that previously churned a healthy identity.
    const observed = '403 An active OpenCode Go subscription is required to use Go models.'
    expect(classifyFailure(observed)).toBe('ENTITLEMENT')
    // Identity-specific: the pool rotates to an entitled identity, and the
    // gated one cools long enough to stop the churn.
    expect(ROTATING_CLASSES.has(classifyFailure(observed))).toBe(true)
    expect(CLASS_COOLDOWN_MS.ENTITLEMENT).toBe(6 * 3600_000)
    expect(classifyFailure('Your plan does not include this model.')).toBe('ENTITLEMENT')
    expect(classifyFailure('You are not entitled to use this model')).toBe('ENTITLEMENT')
    expect(classifyFailure('Upgrade your plan to access it')).toBe('ENTITLEMENT')
    // Payment vocabulary stays AUTH; a bare 403 stays AUTH; the route-wide
    // free-tier client gate stays the terminal POLICY class.
    expect(classifyFailure('402 payment required: insufficient credits')).toBe('AUTH')
    expect(classifyFailure('403 Forbidden')).toBe('AUTH')
    expect(classifyFailure('free tier can only be used from within OpenCode')).toBe('POLICY')
  })
})

describe('PoolEngine ordering', () => {
  it('serves healthy identities in priority order', () => {
    const e = engine()
    const order = e.orderFor('p', [
      { id: 'c', priority: 3 },
      { id: 'a', priority: 1 },
      { id: 'b', priority: 2 },
    ], 'm')
    expect(order.map(identity => identity.id)).toEqual(['a', 'b', 'c'])
  })

  it('rotates round-robin among healthy identities under balanced without touching cooling order', () => {
    const e = engine()
    const identities = [
      { id: 'a', priority: 1 },
      { id: 'b', priority: 2 },
      { id: 'c', priority: 3 },
    ]
    // Each call advances the per-model cursor; the healthy set stays priority-sorted underneath.
    expect(e.orderFor('p', identities, 'm', 'balanced').map(identity => identity.id)).toEqual(['a', 'b', 'c'])
    expect(e.orderFor('p', identities, 'm', 'balanced').map(identity => identity.id)).toEqual(['b', 'c', 'a'])
    expect(e.orderFor('p', identities, 'm', 'balanced').map(identity => identity.id)).toEqual(['c', 'a', 'b'])
    expect(e.orderFor('p', identities, 'm', 'balanced').map(identity => identity.id)).toEqual(['a', 'b', 'c'])
    // Cursors are per model.
    expect(e.orderFor('p', identities, 'other', 'balanced').map(identity => identity.id)).toEqual(['a', 'b', 'c'])
    // Sticky ordering is unaffected by the balanced calls above.
    expect(e.orderFor('p', identities, 'm').map(identity => identity.id)).toEqual(['a', 'b', 'c'])
    // A cooling identity drops out of rotation and re-enters when it recovers.
    e.recordFailure('p', 'b', 'm', 'QUOTA', 'Resets in 10min.')
    expect(e.orderFor('p', identities, 'm', 'balanced').map(identity => identity.id)).toEqual(['c', 'a'])
  })

  it('skips disabled and cooling identities, then probes soonest-expiry first when all cool', () => {
    let now = 1_000_000
    const e = engine({ now: () => now })
    const identities = [
      { id: 'a', priority: 1 },
      { id: 'b', priority: 2 },
      { id: 'dead', priority: 0, enabled: false },
    ]
    e.recordFailure('p', 'a', 'm', 'QUOTA', 'Resets in 10min.')
    e.recordFailure('p', 'b', 'm', 'AUTH', '401 invalid api key')
    // Everything cooling → optimistic probe order by soonest expiry
    // ('a' resets in 10min, ahead of 'b''s 15min auth cooldown).
    expect(e.orderFor('p', identities, 'm').map(identity => identity.id)).toEqual(['a', 'b'])
    now += 11 * 60_000
    // 'a' recovered; sticky priority resumes.
    expect(e.orderFor('p', identities, 'm').map(identity => identity.id)).toEqual(['a'])
  })

  it('applies class cooldowns and lets a parsed reset extend QUOTA', () => {
    const now = 5_000_000
    const e = engine({ now: () => now })
    e.recordFailure('p', 'k', 'm', 'CAPACITY', '503 overloaded')
    expect(e.cooldownRemaining('p', 'k', 'm')).toBe(CLASS_COOLDOWN_MS.CAPACITY)
    e.recordSuccess('p', 'k', 'm')
    expect(e.cooldownRemaining('p', 'k', 'm')).toBe(0)

    e.recordFailure('p', 'k', 'm', 'QUOTA', 'limit reached. Resets in 90min.')
    expect(e.cooldownRemaining('p', 'k', 'm')).toBe(90 * 60_000)
    e.recordFailure('p', 'k', 'm', 'QUOTA', 'plain quota body without hint')
    expect(e.cooldownRemaining('p', 'k', 'm')).toBe(CLASS_COOLDOWN_MS.QUOTA)

    // Non-rotating classes never cool down.
    e.recordFailure('p', 'k', 'm', 'GATEWAY_OUTAGE', 'supported api model names are...')
    expect(e.cooldownRemaining('p', 'k', 'm')).toBe(0)
  })

  it('ignores a non-finite quota reset hint instead of poisoning the cooldown clock', () => {
    const now = 5_000_000
    const e = engine({ now: () => now })
    const recorded = e.recordFailure('p', 'k', 'm', 'QUOTA', 'quota exhausted', 429, {
      category: 'quota',
      resetHintMs: Number.NaN,
    })
    expect(Number.isFinite(recorded.cooldownUntil)).toBe(true)
    expect(recorded.cooldownUntil).toBe(now + CLASS_COOLDOWN_MS.QUOTA)
    expect(e.cooldownRemaining('p', 'k', 'm')).toBe(CLASS_COOLDOWN_MS.QUOTA)
    const infinite = e.recordFailure('p', 'k2', 'm', 'QUOTA', 'quota exhausted', 429, {
      category: 'quota',
      resetHintMs: Number.POSITIVE_INFINITY,
    })
    expect(infinite.cooldownUntil).toBe(now + CLASS_COOLDOWN_MS.QUOTA)
  })

  it('tracks consecutive failures across records until a success clears them', () => {
    const e = engine()
    e.recordFailure('p', 'k', 'm', 'UPSTREAM', 'terminated')
    e.recordFailure('p', 'k', 'm', 'UPSTREAM', 'terminated')
    expect(e.snapshot('p').k?.m?.consecutiveFailures).toBe(2)
    e.recordSuccess('p', 'k', 'm')
    expect(e.snapshot('p').k?.m?.consecutiveFailures).toBe(0)
  })
})

describe('PoolEngine persistence', () => {
  it('writes atomic per-provider state and restores cooldowns in a new engine', async () => {
    const first = engine()
    first.recordFailure('myroute', 'key-1', 'model-a', 'QUOTA', 'Resets in 2hr.')
    await first.flush()
    const raw = await readPersisted('myroute')
    expect(raw.version).toBe(1)
    expect(raw.identities['key-1']?.['model-a']?.cooldownUntil).toBeGreaterThan(0)

    const second = engine()
    await second.hydrate('myroute')
    expect(second.cooldownRemaining('myroute', 'key-1', 'model-a')).toBeGreaterThan(119 * 60_000)
  })

  it('serializes concurrent flushes for one provider so both deltas persist', async () => {
    const e = engine()
    fsGate.enabled = true
    try {
      e.recordFailure('route', 'a', 'm', 'AUTH', '401')
      const first = e.flush()
      await vi.waitFor(() => { expect(fsGate.pending).toHaveLength(1) })
      expect(fsGate.writes).toHaveLength(1)
      // The second flush starts while the first write sits between its temp
      // file and its rename: it must queue behind that write instead of
      // racing it, or the older snapshot can rename last and drop the delta.
      e.recordFailure('route', 'b', 'm', 'AUTH', '401')
      const second = e.flush()
      // Draining microtasks covers the whole write path up to the held rename
      // (mkdir is mocked as already resolved), so a competing write would have
      // reached `writeFile` by now. No wall-clock wait is involved.
      for (let turn = 0; turn < 20; turn++) await Promise.resolve()
      expect(fsGate.writes).toHaveLength(1)
      expect(fsGate.pending).toHaveLength(1)
      fsGate.pending.shift()?.()
      await vi.waitFor(() => { expect(fsGate.pending).toHaveLength(1) })
      expect(fsGate.writes).toHaveLength(2)
      fsGate.pending.shift()?.()
      await Promise.all([first, second])
    } finally {
      fsGate.enabled = false
      for (const release of fsGate.pending.splice(0)) release()
    }
    const persisted = await readPersisted('route')
    expect(persisted.identities.a?.m?.cooldownUntil).toBeGreaterThan(0)
    expect(persisted.identities.b?.m?.cooldownUntil).toBeGreaterThan(0)
  })

  it('waits for a write the debounce timer already started', async () => {
    const e = engine()
    fsGate.enabled = true
    try {
      e.recordFailure('route', 'a', 'm', 'AUTH', '401')
      // The 5ms debounce fires on its own; that write clears #dirty before it
      // parks at rename — the state where flush() used to resolve early.
      await vi.waitFor(() => { expect(fsGate.pending).toHaveLength(1) })
      expect(fsGate.writes).toHaveLength(1)
      let flushed = false
      const barrier = e.flush().then(() => { flushed = true })
      for (let turn = 0; turn < 20; turn++) await Promise.resolve()
      expect(flushed).toBe(false)
      fsGate.pending.shift()?.()
      await barrier
      expect(flushed).toBe(true)
    } finally {
      fsGate.enabled = false
      for (const release of fsGate.pending.splice(0)) release()
    }
    const persisted = await readPersisted('route')
    expect(persisted.identities.a?.m?.cooldownUntil).toBeGreaterThan(0)
  })

  it('persists a mutation that lands during an in-flight write before resolving', async () => {
    const e = engine()
    fsGate.enabled = true
    try {
      e.recordFailure('route', 'a', 'm', 'AUTH', '401')
      const first = e.flush()
      await vi.waitFor(() => { expect(fsGate.pending).toHaveLength(1) })
      e.recordFailure('route', 'b', 'm', 'AUTH', '401')
      let flushed = false
      const barrier = e.flush().then(() => { flushed = true })
      // The delta queues behind the held write instead of starting a second
      // one; the barrier must not resolve until that queued write lands.
      for (let turn = 0; turn < 20; turn++) await Promise.resolve()
      expect(fsGate.writes).toHaveLength(1)
      expect(flushed).toBe(false)
      fsGate.pending.shift()?.()
      await vi.waitFor(() => { expect(fsGate.pending).toHaveLength(1) })
      expect(fsGate.writes).toHaveLength(2)
      expect(flushed).toBe(false)
      fsGate.pending.shift()?.()
      await Promise.all([first, barrier])
    } finally {
      fsGate.enabled = false
      for (const release of fsGate.pending.splice(0)) release()
    }
    const persisted = await readPersisted('route')
    expect(persisted.identities.a?.m?.cooldownUntil).toBeGreaterThan(0)
    expect(persisted.identities.b?.m?.cooldownUntil).toBeGreaterThan(0)
  })

  it('waits for concurrent writes to every dirty provider', async () => {
    const e = engine()
    fsGate.enabled = true
    try {
      e.recordFailure('one', 'a', 'm', 'AUTH', '401')
      e.recordFailure('two', 'b', 'm', 'AUTH', '401')
      let flushed = false
      const barrier = e.flush().then(() => { flushed = true })
      await vi.waitFor(() => { expect(fsGate.pending).toHaveLength(2) })
      expect(fsGate.writes).toHaveLength(2)
      for (let turn = 0; turn < 20; turn++) await Promise.resolve()
      expect(flushed).toBe(false)
      // One provider has landed; the other write still holds the barrier.
      fsGate.pending.shift()?.()
      expect(flushed).toBe(false)
      fsGate.pending.shift()?.()
      await barrier
      expect(flushed).toBe(true)
    } finally {
      fsGate.enabled = false
      for (const release of fsGate.pending.splice(0)) release()
    }
    const first = await readPersisted('one')
    const second = await readPersisted('two')
    expect(first.identities.a?.m?.cooldownUntil).toBeGreaterThan(0)
    expect(second.identities.b?.m?.cooldownUntil).toBeGreaterThan(0)
  })

  it('resolves on an idle engine without writing', async () => {
    const e = engine()
    await e.flush()
    expect(fsGate.writes).toHaveLength(0)
    expect(await readdir(stateDir)).toEqual([])
  })

  it('starts clean from corrupt or unknown-shaped files', async () => {
    await writeFile(join(stateDir, 'broken.json'), '{not json', 'utf8')
    const e = engine()
    await e.hydrate('broken')
    expect(e.snapshot('broken')).toEqual({})
    await writeFile(join(stateDir, 'weird.json'), JSON.stringify({ version: 9, identities: {} }), 'utf8')
    const e2 = engine()
    await e2.hydrate('weird')
    expect(e2.snapshot('weird')).toEqual({})
  })

  it('sanitizes hand-edited entries instead of trusting them', async () => {
    await writeFile(join(stateDir, 'hand.json'), JSON.stringify({
      version: 1,
      identities: {
        k: { m: { cooldownUntil: 'soon', consecutiveFailures: -5, lastError: 42, extra: true } },
        __proto__: { pollute: {} },
      },
    }), 'utf8')
    const e = engine()
    await e.hydrate('hand')
    const snapshot = e.snapshot('hand')
    expect(snapshot.k?.m?.cooldownUntil).toBe(0)
    expect(snapshot.k?.m?.consecutiveFailures).toBe(0)
    expect(snapshot.k?.m?.lastError).toBeUndefined()
  })

  it('merges disk routing state when a failure lands before hydration finishes', async () => {
    await writeFile(join(stateDir, 'early.json'), JSON.stringify({
      version: 1,
      identities: { k: { m: { cooldownUntil: 9_999_999, consecutiveFailures: 3 } } },
    }), 'utf8')
    const e = engine({ now: () => 1_000_000 })
    // First touch records a failure while the async read is still in flight.
    e.recordFailure('early', 'b', 'm2', 'QUOTA', 'Resets in 10min.')
    await e.hydrate('early')
    // Disk state for the untouched identity/model survives the merge...
    expect(e.cooldownRemaining('early', 'k', 'm')).toBeGreaterThan(0)
    expect(e.snapshot('early').k?.m?.consecutiveFailures).toBe(3)
    // ...and the early in-memory failure stays authoritative for its own key.
    expect(e.snapshot('early').b?.m2?.consecutiveFailures).toBe(1)
    await e.flush()
    const persisted = await readPersisted('early')
    expect(persisted.identities.k?.m?.cooldownUntil).toBeGreaterThan(0)
    expect(persisted.identities.b?.m2?.consecutiveFailures).toBe(1)
  })
})

describe('parseQuotaHeaders', () => {
  it('extracts remainingFraction and resetTime from rate limit headers', () => {
    const headers = {
      'x-ratelimit-remaining-requests': '25',
      'x-ratelimit-limit-requests': '100',
      'x-ratelimit-reset-requests': '46s',
    }
    const quota = parseQuotaHeaders(headers)
    expect(quota).toEqual({
      remainingFraction: 0.25,
      resetTime: '46s',
      source: 'headers',
    })
  })

  it('handles Anthropic rate limit headers', () => {
    const headers = {
      'anthropic-ratelimit-tokens-remaining': '8000',
      'anthropic-ratelimit-tokens-limit': '10000',
      'anthropic-ratelimit-tokens-reset': '2026-08-23T12:00:00Z',
    }
    const quota = parseQuotaHeaders(headers)
    expect(quota?.remainingFraction).toBe(0.8)
    expect(quota?.resetTime).toBe('2026-08-23T12:00:00Z')
  })

  it('returns undefined when no quota headers are present', () => {
    expect(parseQuotaHeaders({})).toBeUndefined()
  })
})

describe('quota persistence', () => {
  it('round-trips well-typed quota state and drops malformed fields on load', async () => {
    const now = 10_000_000
    const e = engine({ now: () => now })
    e.recordQuota('route', 'id', 'm', { remainingFraction: 0.4, resetTime: '2026-08-23T12:00:00Z', source: 'headers' })
    await e.flush()
    const reopened = engine({ now: () => now })
    await reopened.hydrate('route')
    expect(reopened.snapshot('route')['id']?.['m']?.quota).toEqual({
      remainingFraction: 0.4,
      resetTime: '2026-08-23T12:00:00Z',
      source: 'headers',
    })

    await writeFile(join(stateDir, 'other.json'), JSON.stringify({
      version: 1,
      identities: {
        id: { m: { cooldownUntil: 0, consecutiveFailures: 0, quota: { remainingFraction: '0.4', resetTime: 12, source: 7 } } },
      },
    }))
    const sanitized = engine()
    await sanitized.hydrate('other')
    expect(sanitized.snapshot('other')['id']?.['m']?.quota).toEqual({ resetTime: 12 })
  })
})

describe('PoolEngine identitiesStatus & resetCooldown', () => {
  it('reports identity status across all models and resets cooldowns cleanly', () => {
    const now = 10_000_000
    const e = engine({ now: () => now })
    e.recordFailure('myroute', 'id-1', 'm1', 'QUOTA', 'Resets in 30min.')
    e.recordQuota('myroute', 'id-1', 'm1', { remainingFraction: 0.1, resetTime: '30m' })

    const status = e.identitiesStatus('myroute', [
      { id: 'id-1', credentialRef: 'KEY_1', priority: 1, enabled: true },
      { id: 'id-2', credentialRef: 'KEY_2', priority: 2, enabled: true },
    ])

    expect(status[0]?.id).toBe('id-1')
    expect(status[0]?.cooldownUntil).toBeGreaterThan(now)
    expect(status[0]?.consecutiveFailures).toBe(1)
    expect(status[0]?.quota?.remainingFraction).toBe(0.1)
    expect(status[1]?.id).toBe('id-2')
    expect(status[1]?.cooldownUntil).toBe(0)

    // Reset cooldown
    e.resetCooldown('myroute', 'id-1')
    const postReset = e.identitiesStatus('myroute', [
      { id: 'id-1', credentialRef: 'KEY_1' },
    ])
    expect(postReset[0]?.cooldownUntil).toBe(0)
    expect(postReset[0]?.consecutiveFailures).toBe(0)
  })
})

describe('capacity backoff tiers', () => {
  it('expose progressive delays and honour abort during backoff', async () => {
    expect(CAPACITY_BACKOFF_TIERS_MS.length).toBeGreaterThanOrEqual(3)
    const e = engine()
    const controller = new AbortController()
    const pending = e.backoff(60_000, controller.signal)
    controller.abort(new Error('caller went away'))
    await expect(pending).rejects.toThrow('caller went away')
  })
})


describe('pool classifier live wording and structured scope', () => {
  const subscriptionEnded = "permission_error: The OpenCode Go subscription for this API key's workspace has ended."
    + ' An owner or admin can get it back at https://opencode.ai/console/wrk_01'

  it('maps live subscription-ended and expired-key strings to long rotating classes', () => {
    const subscription = classifyPoolFailure(subscriptionEnded)
    expect(subscription).toMatchObject({
      failureClass: 'SUBSCRIPTION',
      category: 'subscription',
      scope: 'key',
    })
    expect(ROTATING_CLASSES.has(subscription.failureClass)).toBe(true)
    expect(CLASS_COOLDOWN_MS.SUBSCRIPTION).toBe(6 * 3600_000)

    for (const message of [
      'api_key_expired: This API key has expired. Please create a new API key.',
      'This API key has expired',
      'invalid_grant: refresh token revoked',
      'permission_error: credential expired',
    ]) {
      const result = classifyPoolFailure(message)
      expect(result).toMatchObject({ failureClass: 'AUTH_DEAD', category: 'auth', scope: 'key' })
      expect(ROTATING_CLASSES.has(result.failureClass)).toBe(true)
    }
    // permission_error with subscription wording is a subscription failure.
    expect(classifyPoolFailure('permission_error: subscription expired')).toMatchObject({
      failureClass: 'SUBSCRIPTION',
      category: 'subscription',
      scope: 'key',
    })
  })

  it('honors a parsed reset window for quota and for a generic 429 rate limit, and uses 30s without one', () => {
    const quota = classifyPoolFailure('Quota exhausted for this billing period. Resets in 2hr 30min.')
    expect(quota).toMatchObject({ failureClass: 'QUOTA', category: 'quota', scope: 'key' })
    expect(quota.resetHintMs).toBe((2 * 3600 + 30 * 60) * 1000)

    const rate = classifyPoolFailure('429 rate limit exceeded. Resets in 46min.')
    expect(rate).toMatchObject({ failureClass: 'QUOTA', category: 'rate_limit', scope: 'key' })

    // A generic 429 honors its parsed reset window too (clamped to [30s, 24h]).
    const e = engine({ now: () => 1_000 })
    const recorded = e.recordFailure(
      'p', 'k', 'm', 'QUOTA', '429 rate limit exceeded. Resets in 46min.', 429,
      { category: 'rate_limit', ...rate.resetHintMs === undefined ? {} : { resetHintMs: rate.resetHintMs } },
    )
    expect(recorded.cooldownUntil).toBe(1_000 + 46 * 60_000)
    expect(e.cooldownRemaining('p', 'k', 'm')).toBe(46 * 60_000)
    const plain = e.recordFailure(
      'p', 'k', 'm', 'QUOTA', '429 too many requests', 429,
      { category: 'rate_limit' },
    )
    expect(plain.cooldownUntil).toBe(1_000 + CLASS_COOLDOWN_MS.QUOTA)

    // Quota with a reset honors the parsed window.
    const q = classifyPoolFailure('Quota exhausted. Resets in 3h.')
    const qe = engine({ now: () => 2_000 })
    const qRecorded = qe.recordFailure(
      'p', 'k', 'm', 'QUOTA', 'Quota exhausted. Resets in 3h.', 429,
      { category: 'quota', ...q.resetHintMs === undefined ? {} : { resetHintMs: q.resetHintMs } },
    )
    expect(qRecorded.cooldownUntil).toBe(2_000 + 3 * 3600_000)
  })

  it('honors a Retry-After header hint supplied for a 429 rate limit', () => {
    const e = engine({ now: () => 10_000 })
    const recorded = e.recordFailure('p', 'k', 'm', 'QUOTA', '429 rate limited', 429, {
      category: 'rate_limit',
      resetHintMs: 120_000,
    })
    expect(recorded.cooldownUntil).toBe(130_000)
    expect(e.cooldownRemaining('p', 'k', 'm')).toBe(120_000)
  })

  it('classifies a bare connection error as transient transport, never a quota window', () => {
    const connection = classifyPoolFailure('Connection error.')
    expect(connection).toMatchObject({ failureClass: 'UPSTREAM', category: 'stream_closed', scope: 'key' })
    expect(connection.resetHintMs).toBeUndefined()
    expect(ROTATING_CLASSES.has(connection.failureClass)).toBe(true)
  })

  it('maps model-scope errors to a non-rotating model scope', () => {
    for (const message of [
      '410: {"type":"ModelDeprecated","message":"Model muse-ember-1.1-free has been deprecated. Use muse-ember-1.1 instead."}',
      '410 Gone',
      'This model is not available in your region.',
      'unknown model definitely-not-real',
      'The requested model was not found',
    ]) {
      const result = classifyPoolFailure(message)
      expect(result.category).toBe('model_unavailable')
      expect(result.scope).toBe('model')
      expect(ROTATING_CLASSES.has(result.failureClass)).toBe(false)
      expect(CLASS_COOLDOWN_MS[result.failureClass]).toBe(0)
    }
    // Existing gateway transient-model wording stays GATEWAY_OUTAGE, also model-scoped.
    expect(classifyPoolFailure('The supported API model names are: a, b')).toMatchObject({
      failureClass: 'GATEWAY_OUTAGE',
      category: 'model_unavailable',
      scope: 'model',
    })
  })

  it('classifies 5xx/gateway failures as short-rotating provider_5xx', () => {
    expect(classifyPoolFailure('500 Internal Server Error')).toMatchObject({
      failureClass: 'UPSTREAM',
      category: 'provider_5xx',
      scope: 'provider',
    })
    expect(classifyPoolFailure('503 Service Unavailable')).toMatchObject({
      failureClass: 'CAPACITY',
      category: 'provider_5xx',
      scope: 'provider',
    })
    expect(classifyPoolFailure('timeout waiting for upstream')).toMatchObject({
      failureClass: 'UPSTREAM',
      category: 'timeout',
      scope: 'key',
    })
  })

  it('accepts a settings-overridden pattern table', () => {
    const rules: PoolClassifierRule[] = [{
      id: 'custom-quota',
      category: 'quota',
      scope: 'key',
      failureClass: 'QUOTA',
      patterns: ['workspace credit exhausted'],
    }]
    expect(classifyFailure('workspace credit exhausted on key', undefined, rules)).toBe('QUOTA')
    expect(classifyFailure('service overloaded', undefined, rules)).toBe('UPSTREAM')
  })
})

describe('dead-key hygiene', () => {
  const subscriptionEnded = "permission_error: The OpenCode Go subscription for this API key's workspace has ended."

  it('exponentially backs off repeated same-class subscription failures and logs one dead row', () => {
    let now = 1_000_000
    const logs: string[] = []
    const e = engine({
      now: () => now,
      log: (message) => { logs.push(message) },
      cooldownOverrides: { SUBSCRIPTION: 6 * 3600_000 },
      deadBackoffMaxMs: 24 * 3600_000,
    })
    const first = e.recordFailure('p', 'k', 'm', 'SUBSCRIPTION', subscriptionEnded, 403, { category: 'subscription' })
    expect(first.cooldownUntil).toBe(now + 6 * 3600_000)
    const status = e.identitiesStatus('p', [{ id: 'k', credentialRef: 'KEY_K' }])
    expect(status[0]).toMatchObject({
      state: 'dead',
      stateDetail: 'subscription ended',
      deadSince: now,
    })
    expect(status[0]?.cooldownUntil).toBe(first.cooldownUntil)

    now += 1_000
    const second = e.recordFailure('p', 'k', 'm', 'SUBSCRIPTION', subscriptionEnded, 403, { category: 'subscription' })
    expect(second.cooldownUntil).toBe(now + 12 * 3600_000)
    now += 1_000
    const third = e.recordFailure('p', 'k', 'm', 'SUBSCRIPTION', subscriptionEnded, 403, { category: 'subscription' })
    expect(third.cooldownUntil).toBe(now + 24 * 3600_000)
    now += 1_000
    const capped = e.recordFailure('p', 'k', 'm', 'SUBSCRIPTION', subscriptionEnded, 403, { category: 'subscription' })
    expect(capped.cooldownUntil).toBe(now + 24 * 3600_000)
    expect(logs.filter(line => line.includes('is dead')).length).toBe(1)

    // A different class resets the same-class streak.
    e.recordFailure('p', 'other', 'm', 'QUOTA', 'Resets in 1min.')
    e.recordSuccess('p', 'k', 'm')
    expect(e.identitiesStatus('p', [{ id: 'k', credentialRef: 'KEY_K' }])[0]).toMatchObject({ state: 'ready' })
    const afterRecovery = e.recordFailure('p', 'k', 'm', 'SUBSCRIPTION', subscriptionEnded, 403, { category: 'subscription' })
    expect(afterRecovery.cooldownUntil).toBe(now + 6 * 3600_000)
  })

  it('never probes a dead identity while a live sibling exists, even when the sibling is cooling', () => {
    const now = 5_000_000
    const e = engine({ now: () => now })
    e.recordFailure('p', 'dead', 'm', 'SUBSCRIPTION', subscriptionEnded, 403, { category: 'subscription' })
    e.recordFailure('p', 'live', 'm', 'QUOTA', 'Resets in 1min.', 429)
    const order = e.orderFor('p', [
      { id: 'dead', priority: 1 },
      { id: 'live', priority: 2 },
    ], 'm')
    expect(order.map(identity => identity.id)).toEqual(['live'])
    // When every remaining identity is dead the pool still probes them.
    const allDead = e.orderFor('p', [{ id: 'dead', priority: 1 }], 'm')
    expect(allDead.map(identity => identity.id)).toEqual(['dead'])
  })
})

describe('plan allowance failures', () => {
  it('cools a key whose plan allowance is used up instead of calling it unauthorized', () => {
    expect(classifyFailure('403 Your Vercel Token Pass credits are used up until your next billing cycle.', { status: 403 })).toBe('QUOTA')
    expect(classifyFailure('429 Your Vercel Token Pass 5-hour limit is used up.', { status: 429 })).toBe('QUOTA')
    expect(classifyFailure('403 This request requires an active Vercel Token Pass.', { status: 403 })).toBe('ENTITLEMENT')
  })

  it('cools monthly plan exhaustion for the long billing-period window and clears it on success', () => {
    const now = 10_000_000
    const e = engine({ now: () => now })
    const message = '403 Your Vercel Token Pass credits are used up until your next billing cycle.'
    const recorded = e.recordFailure('p', 'k', 'm', 'QUOTA', message, 403, { category: 'quota' })
    expect(recorded.cooldownUntil).toBe(now + 6 * 3600_000)
    expect(e.cooldownRemaining('p', 'k', 'm')).toBe(6 * 3600_000)
    e.recordSuccess('p', 'k', 'm')
    expect(e.cooldownRemaining('p', 'k', 'm')).toBe(0)
  })

  it('parses a UTC reset instant from a 5-hour limit message when no header hint was supplied', () => {
    const target = new Date(Date.now() + 2 * 60 * 60_000)
    target.setUTCSeconds(0, 0)
    const message = `Your Vercel Token Pass 5-hour limit is used up. Resets at ${target.toISOString()}`
    const parsed = parseResetMs(message)
    expect(parsed).toBeDefined()
    expect(parsed!).toBeGreaterThan(60 * 60_000)
    expect(parsed!).toBeLessThanOrEqual(3 * 60 * 60_000)
  })

  it('keeps entitlement wording distinct from monthly quota wording', () => {
    expect(classifyFailure('403 This API key is scoped to Vercel Token Pass and can only be used with Token Pass models.', { status: 403 })).toBe('ENTITLEMENT')
    expect(classifyFailure('403 Your Vercel Token Pass credits are used up until your next billing cycle.', { status: 403 })).toBe('QUOTA')
  })
})
