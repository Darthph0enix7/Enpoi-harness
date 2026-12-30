/** Sidecar lifecycle, watchdogs and circuit breaker with a fake child. */

import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import {
  CircuitOpenError,
  EmbedRequestTimeoutError,
  SidecarSupervisor,
  createWindowsRssProbe,
  type EmbedderChild,
  type SupervisorOptions,
} from '../src/index.ts'
import type { SidecarReply, SidecarRequest } from '../src/protocol.ts'

interface Behavior {
  crashOnInit?: boolean
  hangEmbed?: boolean
  hangInit?: boolean
}

class FakeChild extends EventEmitter implements EmbedderChild {
  readonly pid = 4242
  readonly sent: SidecarRequest[] = []
  killed = false
  private exited = false

  constructor(private readonly behavior: Behavior = {}) {
    super()
  }

  send = (message: unknown, callback?: (error: Error | null) => void): boolean => {
    const request = message as SidecarRequest
    this.sent.push(request)
    callback?.(null)
    queueMicrotask(() => { this.handle(request) })
    return true
  }

  kill = (): boolean => {
    this.killed = true
    if (!this.exited) {
      this.exited = true
      this.emit('exit', null, 'SIGKILL')
    }
    return true
  }

  private reply(message: SidecarReply): void {
    if (!this.exited) this.emit('message', message)
  }

  private handle(request: SidecarRequest): void {
    if (request.type === 'init') {
      if (this.behavior.crashOnInit === true) {
        this.exited = true
        this.emit('exit', 1, null)
        return
      }
      if (this.behavior.hangInit === true) return
      this.reply({ id: request.id, type: 'ready', coldLoadMs: 1, modelDir: '/tmp/model' })
      return
    }
    if (request.type === 'embed') {
      if (this.behavior.hangEmbed === true) return
      this.reply({
        id: request.id,
        type: 'vectors',
        vectors: request.texts.map((_, index) => ({ values: new Int8Array([index]), scale: 1 / 127 })),
      })
      return
    }
    if (request.type === 'shutdown') {
      this.exited = true
      this.emit('exit', 0, null)
      return
    }
    if (request.type === 'ping') this.reply({ id: request.id, type: 'pong' })
  }
}

function options(overrides: Partial<SupervisorOptions> = {}): SupervisorOptions {
  return {
    entry: '/fake/sidecar.js',
    modelId: 'granite-97m-r2',
    tier: 'standard',
    reason: 'test',
    model: {
      dir: '/tmp/model',
      artifact: 'onnx/model.onnx',
      pooling: 'cls',
      normalize: true,
      dims: 384,
      nativeDims: 384,
      prompts: { query: '', doc: '' },
      maxTokens: 512,
      threads: 2,
      batchSize: 2,
      arena: true,
    },
    idleUnloadSec: 300,
    requestTimeoutMs: 500,
    maxRssMB: 800,
    ...overrides,
  }
}

describe('SidecarSupervisor', () => {
  it('starts lazily, batches, and reports ready', async () => {
    const child = new FakeChild()
    const supervisor = new SidecarSupervisor(options({ spawn: () => child }))
    expect(supervisor.isReady()).toBe(false)
    const vectors = await supervisor.embed(['a', 'b', 'c', 'd', 'e'], 'doc')
    expect(vectors).toHaveLength(5)
    expect(supervisor.isReady()).toBe(true)
    expect(supervisor.status()).toMatchObject({ state: 'ready', pid: 4242, modelId: 'granite-97m-r2' })
    expect(child.sent.filter(request => request.type === 'embed')).toHaveLength(3)
    supervisor.dispose()
    expect(child.killed).toBe(true)
  })

  it('does not start for an empty batch', async () => {
    const supervisor = new SidecarSupervisor(options({ spawn: () => new FakeChild() }))
    expect(await supervisor.embed([], 'query')).toEqual([])
    expect(supervisor.status().state).toBe('off')
  })

  it('opens the circuit after three crashes in the window', async () => {
    const supervisor = new SidecarSupervisor(options({ spawn: () => new FakeChild({ crashOnInit: true }), now: () => 1000 }))
    for (let attempt = 0; attempt < 3; attempt += 1) await expect(supervisor.ensureStarted()).rejects.toThrow()
    expect(supervisor.status()).toMatchObject({ state: 'circuit-open', crashCount: 3 })
    await expect(supervisor.ensureStarted()).rejects.toBeInstanceOf(CircuitOpenError)
  })

  it('times out a hung request and resets the child', async () => {
    const child = new FakeChild({ hangEmbed: true })
    const supervisor = new SidecarSupervisor(options({ spawn: () => child, requestTimeoutMs: 20 }))
    await expect(supervisor.embed(['a'], 'doc')).rejects.toBeInstanceOf(EmbedRequestTimeoutError)
    expect(child.killed).toBe(true)
    expect(supervisor.status().state).toBe('off')
  })

  it('kills a child over the RSS ceiling', async () => {
    const child = new FakeChild()
    const supervisor = new SidecarSupervisor(options({ spawn: () => child, readRss: () => 5000, maxRssMB: 800 }))
    await supervisor.ensureStarted()
    await supervisor.checkNow()
    expect(child.killed).toBe(true)
    expect(supervisor.status().state).toBe('off')
    expect(supervisor.status().lastError).toContain('rss ceiling')
  })

  it('kills a child pinned above 90% CPU for over a minute', async () => {
    const child = new FakeChild()
    let now = 0
    let ticks = 0
    const supervisor = new SidecarSupervisor(options({
      spawn: () => child,
      now: () => now,
      readRss: () => 10,
      readCpuTicks: () => ticks,
    }))
    await supervisor.ensureStarted()
    await supervisor.checkNow()
    now = 1000
    ticks = 2000
    await supervisor.checkNow()
    now = 62_000
    ticks = 20_000
    await supervisor.checkNow()
    expect(child.killed).toBe(true)
    expect(supervisor.status().lastError).toContain('CPU watchdog')
  })

  it('suppresses the CPU watchdog while indexing', async () => {
    const child = new FakeChild()
    let now = 0
    let ticks = 0
    const supervisor = new SidecarSupervisor(options({ spawn: () => child, now: () => now, readRss: () => 10, readCpuTicks: () => ticks }))
    await supervisor.ensureStarted()
    supervisor.setIndexing(true)
    expect(supervisor.status().state).toBe('indexing')
    await supervisor.checkNow()
    now = 1000
    ticks = 2000
    await supervisor.checkNow()
    now = 62_000
    ticks = 20_000
    await supervisor.checkNow()
    expect(child.killed).toBe(false)
    expect(supervisor.status().state).toBe('indexing')
  })

  it('unloads after the idle window', async () => {
    const child = new FakeChild()
    let now = 0
    const supervisor = new SidecarSupervisor(options({ spawn: () => child, now: () => now, readRss: () => 10, idleUnloadSec: 0.5 }))
    await supervisor.ensureStarted()
    now = 1000
    await supervisor.checkNow()
    expect(child.killed).toBe(true)
    expect(supervisor.status().state).toBe('off')
  })

  it('unloads early when the host is under RAM pressure', async () => {
    const child = new FakeChild()
    const logs: string[] = []
    const supervisor = new SidecarSupervisor(options({
      spawn: () => child,
      now: () => 0,
      readRss: () => 10,
      idleUnloadSec: 0,
      expectedRssMB: 820,
      pressureUnloadTicks: 1,
      readPressure: async () => ({ availableMB: 600 }),
      logger: line => logs.push(line),
    }))
    await supervisor.ensureStarted()
    await supervisor.checkNow()
    expect(child.killed).toBe(true)
    expect(supervisor.status().state).toBe('off')
    expect(logs.join('\n')).toContain('RAM pressure')
  })

  it('requires consecutive low-RAM ticks before an early unload', async () => {
    const child = new FakeChild()
    const supervisor = new SidecarSupervisor(options({
      spawn: () => child,
      now: () => 0,
      readRss: () => 10,
      idleUnloadSec: 0,
      expectedRssMB: 820,
      pressureUnloadTicks: 3,
      readPressure: async () => ({ availableMB: 600 }),
    }))
    await supervisor.ensureStarted()
    await supervisor.checkNow()
    await supervisor.checkNow()
    expect(child.killed).toBe(false)
    expect(supervisor.status().state).toBe('ready')
    await supervisor.checkNow()
    expect(child.killed).toBe(true)
    expect(supervisor.status().state).toBe('off')
  })

  it('resets the low-RAM counter when a later sample recovers', async () => {
    const child = new FakeChild()
    let available = 600
    const supervisor = new SidecarSupervisor(options({
      spawn: () => child,
      now: () => 0,
      readRss: () => 10,
      idleUnloadSec: 0,
      expectedRssMB: 820,
      pressureUnloadTicks: 3,
      readPressure: async () => ({ availableMB: available }),
    }))
    await supervisor.ensureStarted()
    await supervisor.checkNow()
    await supervisor.checkNow()
    available = 8000
    await supervisor.checkNow()
    available = 600
    await supervisor.checkNow()
    await supervisor.checkNow()
    expect(child.killed).toBe(false)
    await supervisor.checkNow()
    expect(child.killed).toBe(true)
  })

  it('keeps the sidecar warm when RAM is sufficient', async () => {
    const child = new FakeChild()
    const supervisor = new SidecarSupervisor(options({
      spawn: () => child,
      now: () => 0,
      readRss: () => 10,
      idleUnloadSec: 0,
      expectedRssMB: 820,
      readPressure: async () => ({ availableMB: 8000 }),
    }))
    await supervisor.ensureStarted()
    await supervisor.checkNow()
    expect(child.killed).toBe(false)
    expect(supervisor.status().state).toBe('ready')
  })

  it('captures a sidecar error reply', async () => {
    const child = new FakeChild()
    child.send = (message, callback) => {
      const request = message as SidecarRequest
      child.sent.push(request)
      callback?.(null)
      queueMicrotask(() => {
        if (request.type === 'init') child.emit('message', { id: request.id, type: 'ready', coldLoadMs: 1, modelDir: '/x' })
        else child.emit('message', { id: request.id, type: 'error', message: 'boom', code: 'E_TEST' })
      })
      return true
    }
    const supervisor = new SidecarSupervisor(options({ spawn: () => child }))
    await expect(supervisor.embed(['a'], 'doc')).rejects.toThrow('boom')
  })

  it('stops every child whose model load is answered with an error, then opens the circuit', async () => {
    const children: FakeChild[] = []
    const supervisor = new SidecarSupervisor(options({
      now: () => 1000,
      spawn: () => {
        const child = new FakeChild()
        child.send = (message, callback) => {
          const request = message as SidecarRequest
          callback?.(null)
          queueMicrotask(() => { child.emit('message', { id: request.id, type: 'error', message: 'model missing', code: 'ENOENT' }) })
          return true
        }
        children.push(child)
        return child
      },
    }))
    for (let attempt = 0; attempt < 3; attempt += 1) await expect(supervisor.ensureStarted()).rejects.toThrow('model missing')
    expect(children.map(child => child.killed)).toEqual([true, true, true])
    expect(supervisor.status()).toMatchObject({ state: 'circuit-open', crashCount: 3 })
    await expect(supervisor.ensureStarted()).rejects.toBeInstanceOf(CircuitOpenError)
    expect(children).toHaveLength(3)
  })

  it('ignores the late exit of a stopped child after its replacement started', async () => {
    const first = new FakeChild()
    const second = new FakeChild()
    // A real process exits some time after the signal, not inside kill().
    first.kill = () => { first.killed = true; return true }
    const send = first.send
    first.send = (message, callback) => (message as SidecarRequest).type === 'shutdown' ? true : send(message, callback)
    const queue = [first, second]
    const supervisor = new SidecarSupervisor(options({ spawn: () => queue.shift()! }))
    await supervisor.ensureStarted()
    supervisor.unload()
    expect(first.killed).toBe(true)
    expect(supervisor.isReady()).toBe(false)
    await supervisor.ensureStarted()
    first.emit('exit', null, 'SIGKILL')
    expect(supervisor.isReady()).toBe(true)
    expect(supervisor.status()).toMatchObject({ state: 'ready', crashCount: 0 })
    supervisor.dispose()
    expect(second.killed).toBe(true)
  })
})

describe('SidecarSupervisor crash diagnostics and half-open circuit (doc 120 A4)', () => {
  it('keeps lastCrashReason separate from the circuit message and warns every exit/kill', async () => {
    const logs: string[] = []
    const supervisor = new SidecarSupervisor(options({
      spawn: () => new FakeChild({ crashOnInit: true }),
      now: () => 5000,
      logger: line => logs.push(line),
    }))
    for (let attempt = 0; attempt < 3; attempt += 1) await expect(supervisor.ensureStarted()).rejects.toThrow()
    const status = supervisor.status()
    expect(status).toMatchObject({ state: 'circuit-open', crashCount: 3 })
    expect(status.lastError).toContain('circuit open after 3 crashes')
    expect(status.lastCrashReason).toContain('sidecar exited')
    expect(status.circuitOpenUntil).toBe(status.circuitUntil)
    expect(logs.some(line => line.includes('crash'))).toBe(true)
    expect(logs.some(line => line.includes('sidecar exit'))).toBe(true)
    expect(logs.some(line => line.includes('circuit open'))).toBe(true)
  })

  it('exposes watchdog crash reasons separately', async () => {
    const rss = new SidecarSupervisor(options({
      spawn: () => new FakeChild(), readRss: () => 5000, maxRssMB: 800, logger: () => {},
    }))
    await rss.ensureStarted()
    await rss.checkNow()
    expect(rss.status().lastCrashReason).toContain('rss ceiling')
  })

  it('becomes half-open after the cooldown and closes again on a successful trial', async () => {
    let now = 0
    let spawns = 0
    const supervisor = new SidecarSupervisor(options({
      spawn: () => {
        spawns += 1
        return new FakeChild(spawns <= 3 ? { crashOnInit: true } : {})
      },
      now: () => now,
      logger: () => {},
    }))
    for (let attempt = 0; attempt < 3; attempt += 1) await expect(supervisor.ensureStarted()).rejects.toThrow()
    expect(supervisor.status().state).toBe('circuit-open')
    expect(supervisor.status().circuitOpenUntil).toBeGreaterThan(now)
    // During the cooldown a request still fails fast.
    await expect(supervisor.ensureStarted()).rejects.toBeInstanceOf(CircuitOpenError)
    // Past the cooldown the circuit reports off (half-open) and a trial may start.
    now = supervisor.status().circuitOpenUntil ?? 0
    expect(supervisor.status().state).toBe('off')
    expect(supervisor.status().circuitOpenUntil).toBeUndefined()
    await supervisor.ensureStarted()
    expect(supervisor.status()).toMatchObject({ state: 'ready', crashCount: 0 })
    expect(supervisor.status().circuitOpenUntil).toBeUndefined()
  })

  it('ref-counts nested setIndexing calls for batch embedding', async () => {
    const supervisor = new SidecarSupervisor(options({ spawn: () => new FakeChild() }))
    await supervisor.ensureStarted()
    supervisor.setIndexing(true)
    supervisor.setIndexing(true)
    expect(supervisor.status().state).toBe('indexing')
    supervisor.setIndexing(false)
    expect(supervisor.status().state).toBe('indexing')
    supervisor.setIndexing(false)
    expect(supervisor.status().state).toBe('ready')
  })
})

describe('createWindowsRssProbe', () => {
  it('caches within the interval, refreshes after it, and bounds timeouts/errors', async () => {
    let calls = 0
    let now = 0
    const probe = createWindowsRssProbe(async () => {
      calls += 1
      return String(1024 * 1024 * 256)
    }, { minIntervalMs: 5000, now: () => now })
    await expect(probe(99)).resolves.toBe(256)
    await expect(probe(99)).resolves.toBe(256)
    expect(calls).toBe(1)
    now = 5000
    await expect(probe(99)).resolves.toBe(256)
    expect(calls).toBe(2)

    const hanging = createWindowsRssProbe(() => new Promise<string>(() => {}), { timeoutMs: 15 })
    await expect(hanging(7)).resolves.toBeUndefined()
    const failing = createWindowsRssProbe(async () => { throw new Error('nope') }, {})
    await expect(failing(8)).resolves.toBeUndefined()
  })
})
