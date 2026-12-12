/** Sidecar lifecycle, watchdogs and circuit breaker with a fake child. */

import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import {
  CircuitOpenError,
  EmbedRequestTimeoutError,
  SidecarSupervisor,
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
})
