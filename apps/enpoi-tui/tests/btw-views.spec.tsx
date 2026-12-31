/** btw views: real key events through the panel, full-screen scene and overlay. */
import React from 'react'
import { PassThrough, Writable } from 'node:stream'
import { Terminal as XTerm } from '@xterm/headless'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, ThemeProvider, AlternateScreen, useInput } from '../src/ui.js'
import { BtwPanelAdapter } from '../src/components/sidePanel/btw/BtwPanelAdapter.js'
import { BtwThreadScene } from '../src/components/sidePanel/btw/BtwThreadScene.js'
import { BtwPanelFallback } from '../src/components/BtwPanel.js'
import { btwThreads, type BtwAskFacade } from '../src/components/sidePanel/btw/threads.js'
import { SidePanelRuntimeContext, PanelContext } from '../src/components/sidePanel/SidePanelRuntimeContext.js'
import { panelStore } from '../src/components/sidePanel/PanelStore.js'
import { registerBuiltinPanels } from '../src/components/sidePanel/builtinPanels.js'
import {
  BTW_POLL_MS,
  btwComposerHints,
  btwCycleThread,
  btwListHints,
  btwOverlayHint,
  btwStopActive,
  useBtwPolling,
} from '../src/components/sidePanel/btw/useBtwThread.js'
import { fitKeyHints } from '../src/components/keyHints.js'
import { setLang, t } from '../src/i18n.js'
import type { ChannelUi } from '../src/adapter/channel/ui-policy.js'
import type { PanelKeyHandler, SidePanelRuntime } from '../src/components/sidePanel/types.js'

setLang('zh')

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const ESC = String.fromCharCode(27)
const CTRL_C = String.fromCharCode(3)

interface FakeCall {
  readonly question: string
  readonly options: NonNullable<Parameters<BtwAskFacade>[1]>
  readonly resolve: (result: Awaited<ReturnType<BtwAskFacade>>) => void
}

function fakeAsk(): { readonly calls: FakeCall[]; readonly ask: BtwAskFacade } {
  const calls: FakeCall[] = []
  const ask: BtwAskFacade = (question, options) => new Promise((resolve) => {
    calls.push({ question, options: options ?? {}, resolve })
  })
  return { calls, ask }
}

function makeChannel(ask: ReturnType<typeof fakeAsk>) {
  const notices: string[] = []
  const stops: string[] = []
  const closes: string[] = []
  const attached: { id: string; source: 'panel'; sourceId: string; title: string; content: string; chars: number; truncated: boolean }[] = []
  let hostThreads: Awaited<ReturnType<ChannelUi['sideChatThreads']>> = []
  let listModelsCalls = 0
  const channel = {
    agentId: 'probe-session',
    sessionId: 'probe-session',
    provider: 'prov',
    model: 'model-x',
    version: 0,
    rows: [],
    status: 'idle' as const,
    working: false,
    notifications: [],
    notices,
    attachedContexts: attached,
    sideQuestion: ask.ask,
    sideChatThreads: async () => hostThreads,
    sideChatStop: async (id: string) => { stops.push(id); return true },
    sideChatClose: async (id: string) => { closes.push(id); return true },
    listModels: async () => { listModelsCalls += 1; return [] },
    listProviders: async () => [],
    listEfforts: async () => [],
    notify(text: string) { notices.push(text) },
    attachContext(entry: { source: 'panel'; sourceId: string; title: string; content: string }) {
      attached.push({ id: 'ctx-' + String(attached.length + 1), ...entry, chars: entry.content.length, truncated: false })
    },
    detachContext(id: string) {
      const at = attached.findIndex(entry => entry.id === id)
      if (at >= 0) attached.splice(at, 1)
    },
    subscribe() { return () => {} },
  }
  return {
    channel: channel as unknown as ChannelUi,
    notices,
    stops,
    closes,
    setHostThreads: (threads: Awaited<ReturnType<ChannelUi['sideChatThreads']>>) => { hostThreads = threads },
    listModelsCalls: () => listModelsCalls,
  }
}

class FakeStdout extends Writable {
  columns: number
  rows: number
  isTTY = true
  term: XTerm
  frames: string[] = []
  constructor(term: XTerm, cols: number, rows: number) {
    super()
    this.term = term
    this.columns = cols
    this.rows = rows
  }
  _write(chunk: unknown, _e: BufferEncoding, cb: () => void) {
    this.frames.push(String(chunk))
    this.term.write(String(chunk), () => { cb() })
  }
}
class FakeStderr extends Writable {
  isTTY = true
  _write(_c: unknown, _e: BufferEncoding, cb: () => void) { cb() }
}
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode() { return this }
  ref() { return this }
  unref() { return this }
}

interface Frame {
  readonly lines: () => string[]
  readonly write: (text: string) => Promise<void>
  readonly unmount: () => Promise<void>
}

async function mount(cols: number, rows: number, tree: React.ReactNode): Promise<Frame> {
  const term = new XTerm({ cols, rows, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(term, cols, rows)
  const stdin = new FakeStdin()
  const app = await render(
    <AlternateScreen><ThemeProvider theme="dark">{tree}</ThemeProvider></AlternateScreen>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: new FakeStderr() as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  )
  const lines = (): string[] => {
    const buf = term.buffer.active
    const out: string[] = []
    for (let y = 0; y < rows; y += 1) out.push(buf.getLine(y)?.translateToString(false) ?? '')
    return out
  }
  await delay(120)
  return {
    lines,
    write: async (text: string) => { stdin.write(text); await delay(80) },
    unmount: async () => { app.unmount() },
  }
}

function KeyRecorder({ mainKeys }: { readonly mainKeys: string[] }): React.ReactNode {
  useInput((input, key) => {
    mainKeys.push(key.ctrl && input === 'c' ? 'ctrl+c' : input)
  })
  return null
}

function PanelHarness({
  channel,
  mainKeys,
  width = 80,
  height = 20,
}: {
  readonly channel: ChannelUi
  readonly mainKeys: string[]
  readonly width?: number
  readonly height?: number
}): React.ReactNode {
  const runtime = React.useMemo<SidePanelRuntime>(() => {
    const handlers = new Map<string, { handler: PanelKeyHandler; enabled: boolean }>()
    return {
      registerInput(panelId, handler, enabled) {
        handlers.set(panelId, { handler, enabled })
        return () => {
          if (handlers.get(panelId)?.handler === handler) handlers.delete(panelId)
        }
      },
      dispatchKey(panelId, input, key) {
        const entry = handlers.get(panelId)
        if (entry === undefined || !entry.enabled) return false
        return entry.handler(input, key) === true
      },
    }
  }, [])
  useInput((input, key) => {
    const consumed = runtime.dispatchKey('btw', input, key)
    if (!consumed) mainKeys.push(key.ctrl && input === 'c' ? 'ctrl+c' : input)
  })
  return (
    <SidePanelRuntimeContext.Provider value={{ runtime, channel }}>
      <PanelContext.Provider value={{ panelId: 'btw' }}>
        <BtwPanelAdapter width={width} height={height} focused visible mode="split" />
      </PanelContext.Provider>
    </SidePanelRuntimeContext.Provider>
  )
}

function SceneHarness({
  channel,
  mainKeys,
  onClose,
}: {
  readonly channel: ChannelUi
  readonly mainKeys: string[]
  readonly onClose: () => void
}): React.ReactNode {
  return (
    <>
      <BtwThreadScene channel={channel} onClose={onClose} />
      <KeyRecorder mainKeys={mainKeys} />
    </>
  )
}

function OverlayLive({
  channel,
  mainKeys,
  callbacks,
}: {
  readonly channel: ChannelUi
  readonly mainKeys: string[]
  readonly callbacks: {
    readonly onClose: () => void
    readonly onCopy: (answer: string) => void
    readonly onStop?: () => void
    readonly onNewTopic?: () => void
    readonly onCycleThread?: () => void
    readonly onCloseThread?: () => void
  }
}): React.ReactNode {
  const thread = React.useSyncExternalStore(btwThreads.subscribe, () => btwThreads.get(channel.agentId))
  return (
    <>
      <BtwPanelFallback thread={thread} channel={channel} {...callbacks} />
      <KeyRecorder mainKeys={mainKeys} />
    </>
  )
}

function PollProbe({
  channel,
  visible,
  needsRefresh,
  intervalMs,
}: {
  readonly channel: ChannelUi
  readonly visible: boolean
  readonly needsRefresh: boolean
  readonly intervalMs: number
}): React.ReactNode {
  useBtwPolling({ sessionId: SESSION, channel, visible, needsRefresh, intervalMs })
  return null
}

const SESSION = 'probe-session'

beforeEach(() => {
  btwThreads.resetForTest()
  registerBuiltinPanels()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('btw views', () => {
  it('Ctrl+C stops only the shown thread in the panel list and composer layers and is consumed', async () => {
    const ask = fakeAsk()
    const { channel, stops } = makeChannel(ask)
    const mainKeys: string[] = []
    const frame = await mount(80, 20, <PanelHarness channel={channel} mainKeys={mainKeys} />)
    btwThreads.submit(SESSION, 'q1', ask.ask, { hostThreads: true })
    await delay(80)
    await frame.write(CTRL_C)
    expect(ask.calls[0].options.signal?.aborted).toBe(true)
    expect(btwThreads.get(SESSION)?.turns[0]?.phase).toBe('cancelled')
    expect(stops).toEqual([])
    expect(mainKeys).not.toContain('ctrl+c')
    // Composer layer: Enter focuses, Ctrl+C stops the next ask.
    btwThreads.submit(SESSION, 'q2', ask.ask, { hostThreads: true })
    await delay(80)
    await frame.write('\r')
    await frame.write(CTRL_C)
    expect(ask.calls[1].options.signal?.aborted).toBe(true)
    expect(btwThreads.get(SESSION)?.turns[1]?.phase).toBe('cancelled')
    expect(mainKeys).not.toContain('ctrl+c')
    // With nothing running, composer Ctrl+C falls through as before.
    await frame.write(CTRL_C)
    expect(mainKeys).toContain('ctrl+c')
    await frame.unmount()
  })

  it('Ctrl+C stops a host-running turn through sideChatStop in the panel', async () => {
    const ask = fakeAsk()
    const { channel, stops } = makeChannel(ask)
    const mainKeys: string[] = []
    const frame = await mount(80, 20, <PanelHarness channel={channel} mainKeys={mainKeys} />)
    btwThreads.switchThread(SESSION, {
      threadId: 'host-1',
      question: 'host q',
      running: true,
      turns: [{ question: 'host q', truncated: false, time: 1, running: true }],
    })
    await delay(80)
    await frame.write(CTRL_C)
    expect(stops).toEqual(['host-1'])
    expect(btwThreads.get(SESSION)?.turns[0]?.phase).toBe('cancelled')
    expect(mainKeys).not.toContain('ctrl+c')
    await frame.unmount()
  })

  it('shows snapshot.refusal, keeps the draft and puts the caret at its end after a late host busy', async () => {
    const ask = fakeAsk()
    const { channel } = makeChannel(ask)
    const mainKeys: string[] = []
    const frame = await mount(80, 20, <PanelHarness channel={channel} mainKeys={mainKeys} />)
    btwThreads.setDraft(SESSION, 'ask me')
    await delay(60)
    await frame.write('\r')
    await frame.write('\r')
    expect(ask.calls).toHaveLength(1)
    ask.calls[0].resolve({ answer: null, error: 'That thread is already running.', errorCode: 'side-chat/busy' })
    await delay(120)
    expect(btwThreads.get(SESSION)?.draft).toBe('ask me')
    expect(btwThreads.get(SESSION)?.refusal?.reason).toBe('busy')
    expect(frame.lines().join('\n')).toContain(t('btw-refusal-busy'))
    await frame.write('x')
    expect(btwThreads.get(SESSION)?.draft).toBe('ask mex')
    await frame.unmount()
  })

  it('full screen gets n, t, x, m and Ctrl+C with the same meaning as the panel', async () => {
    const ask = fakeAsk()
    const { channel, closes, listModelsCalls } = makeChannel(ask)
    const mainKeys: string[] = []
    let closed = 0
    const frame = await mount(80, 24, <SceneHarness channel={channel} mainKeys={mainKeys} onClose={() => { closed += 1 }} />)
    btwThreads.setModel(SESSION, 'prov', 'model-x')
    btwThreads.submit(SESSION, 'q1', ask.ask, { hostThreads: true })
    await delay(80)
    expect(frame.lines().join('\n')).toContain('prov/model-x')
    expect(frame.lines().join('\n')).toContain(t('btw-hint-stop'))
    await frame.write(CTRL_C)
    expect(ask.calls[0].options.signal?.aborted).toBe(true)
    expect(mainKeys).not.toContain('ctrl+c')
    // Esc leaves the composer; Ctrl+C with nothing running falls through.
    await frame.write(ESC)
    expect(frame.lines().join('\n')).toContain(t('btw-hint-new'))
    await frame.write(CTRL_C)
    expect(mainKeys).toContain('ctrl+c')
    // n = new topic
    const beforeNew = btwThreads.get(SESSION)?.threadId
    await frame.write('n')
    expect(btwThreads.get(SESSION)?.threadId).not.toBe(beforeNew)
    // t = cycle (local-only thread included)
    const secondId = btwThreads.get(SESSION)?.threadId
    btwThreads.submit(SESSION, 'q2', ask.ask, { hostThreads: true })
    await delay(60)
    await frame.write('t')
    await delay(120)
    expect(btwThreads.get(SESSION)?.threadId).not.toBe(secondId)
    // x = close shown thread
    const beforeClose = btwThreads.get(SESSION)?.threadId
    await frame.write('x')
    await delay(80)
    expect(closes).toContain(beforeClose)
    // m = model picker
    await frame.write('m')
    await delay(120)
    expect(listModelsCalls()).toBeGreaterThan(0)
    expect(mainKeys).not.toContain('m')
    await frame.unmount()
  })

  it('overlay binds only the keys it advertises and shows refusal', async () => {
    const ask = fakeAsk()
    const { channel } = makeChannel(ask)
    const mainKeys: string[] = []
    const calls = { close: 0, copy: [] as string[], stop: 0, newTopic: 0, cycle: 0, closeThread: 0 }
    const frame = await mount(80, 24, (
      <OverlayLive
        channel={channel}
        mainKeys={mainKeys}
        callbacks={{
          onClose: () => { calls.close += 1 },
          onCopy: (answer) => { calls.copy.push(answer) },
          onStop: () => { calls.stop += 1 },
          onNewTopic: () => { calls.newTopic += 1 },
          onCycleThread: () => { calls.cycle += 1 },
          onCloseThread: () => { calls.closeThread += 1 },
        }}
      />
    ))
    btwThreads.setModel(SESSION, 'prov', 'model-x')
    btwThreads.submit(SESSION, 'q1', ask.ask, { hostThreads: true })
    ask.calls[0].resolve({ answer: 'a1', threadId: btwThreads.get(SESSION)?.threadId })
    await delay(80)
    btwThreads.submit(SESSION, 'q2', ask.ask, { hostThreads: true })
    await delay(80)
    btwThreads.submit(SESSION, 'q3', ask.ask, { hostThreads: true })
    await delay(80)
    const screen = frame.lines().join('\n')
    expect(screen).toContain(t('btw-refusal-busy'))
    expect(screen).toContain('prov/model-x')
    expect(screen).toContain(t('btw-hint-stop'))
    expect(screen).toContain(t('btw-hint-new'))
    expect(screen).toContain(t('btw-hint-thread'))
    expect(screen).not.toContain(t('btw-hint-model'))
    await frame.write(CTRL_C)
    expect(calls.stop).toBe(1)
    expect(mainKeys).not.toContain('ctrl+c')
    await frame.write('n')
    expect(calls.newTopic).toBe(1)
    await frame.write('t')
    expect(calls.cycle).toBe(1)
    await frame.write('x')
    expect(calls.closeThread).toBe(1)
    await frame.write('c')
    expect(calls.copy).toEqual(['a1'])
    await frame.write(ESC)
    expect(calls.close).toBe(1)
    await frame.unmount()
  })

  it('overlay hint omits keys whose callbacks are absent', () => {
    const hint = btwOverlayHint({ busy: true, canStop: false, canNew: false, canCycle: false, canCloseThread: false })
    expect(hint).not.toContain(t('btw-hint-stop'))
    expect(hint).not.toContain(t('btw-hint-new'))
    expect(hint).not.toContain(t('btw-hint-thread'))
    expect(hint).toContain(t('btw-hint-copy'))
  })

  it('footer hints list the panel commands and fit 80 columns', () => {
    const list = fitKeyHints(btwListHints(false, true), 80)
    for (const key of ['n', 't', 'x', 'm', 's', 'c']) expect(list).toContain(key)
    expect(list.length).toBeLessThanOrEqual(80)
    const composer = fitKeyHints(btwComposerHints(true), 80)
    expect(composer).toContain('Esc')
    expect(composer).toContain('Ctrl+C')
    expect(composer.length).toBeLessThanOrEqual(80)
  })

  it('header shows the next model and the model that answered', async () => {
    const ask = fakeAsk()
    const { channel } = makeChannel(ask)
    const mainKeys: string[] = []
    const frame = await mount(80, 20, <PanelHarness channel={channel} mainKeys={mainKeys} height={20} />)
    btwThreads.setModel(SESSION, 'prov', 'model-x')
    btwThreads.submit(SESSION, 'q1', ask.ask, { hostThreads: true })
    await delay(80)
    const headerScreen = frame.lines().join('\n')
    expect(headerScreen).toContain('prov/model-x')
    expect(headerScreen).toContain(t('btw-thread-new'))
    expect(headerScreen).toContain(t('btw-input-placeholder'))
    ask.calls[0].resolve({ answer: 'a1', threadId: btwThreads.get(SESSION)?.threadId, provider: 'real-prov', model: 'real-model' })
    await delay(120)
    expect(frame.lines().join('\n')).toContain('prov/model-x → real-prov/real-model')
    await frame.unmount()
  })

  it('cycles local-only threads with position and running mark, and ignores a closed thread from an old list', async () => {
    const ask = fakeAsk()
    const { channel, setHostThreads, notices } = makeChannel(ask)
    btwThreads.submit(SESSION, 'q1', ask.ask, { hostThreads: true })
    const firstId = btwThreads.get(SESSION)?.threadId
    ask.calls[0].resolve({ answer: 'a1', threadId: firstId })
    await delay(20)
    btwThreads.newTopic(SESSION)
    btwThreads.submit(SESSION, 'q2', ask.ask, { hostThreads: true })
    const secondId = btwThreads.get(SESSION)?.threadId
    setHostThreads([{ threadId: firstId, sessionId: SESSION, question: 'q1', running: false, truncated: false, createdAt: 1, updatedAt: 1, turns: [] }])
    btwThreads.showThread(SESSION, firstId)
    const info = await btwCycleThread(SESSION, channel)
    expect(info).toEqual({ position: 2, total: 2, running: true })
    expect(btwThreads.get(SESSION)?.threadId).toBe(secondId)
    expect(notices.some(text => text.includes('2/2') && text.includes('●'))).toBe(true)
    // Close the shown thread, then an older list response still naming it must not bring it back.
    btwThreads.closeThread(SESSION, () => {})
    setHostThreads([{ threadId: secondId, sessionId: SESSION, question: 'q2', running: false, truncated: false, createdAt: 2, updatedAt: 2, turns: [] }])
    await btwCycleThread(SESSION, channel)
    expect(btwThreads.get(SESSION)?.threadId).not.toBe(secondId)
  })

  it('panel footer advertises list commands and composer Esc/Ctrl+C', async () => {
    const ask = fakeAsk()
    const { channel } = makeChannel(ask)
    const mainKeys: string[] = []
    const frame = await mount(80, 20, <PanelHarness channel={channel} mainKeys={mainKeys} />)
    btwThreads.submit(SESSION, 'q1', ask.ask, { hostThreads: true })
    await delay(80)
    const listKeys = (panelStore.get('btw')?.hints ?? []).map(hint => hint.keys)
    for (const key of ['n', 't', 'x', 'm', 's', 'c']) expect(listKeys).toContain(key)
    await frame.write('\r')
    const composerKeys = (panelStore.get('btw')?.hints ?? []).map(hint => hint.keys)
    expect(composerKeys).toContain('Esc')
    expect(composerKeys).toContain('Ctrl+C')
    await frame.unmount()
  })

  it('polls sideChatThreads while visible and needsRefresh, never overlapping, and survives failures', async () => {
    expect(BTW_POLL_MS).toBe(1500)
    const ask = fakeAsk()
    const { channel } = makeChannel(ask)
    let calls = 0
    let pending: { resolve: (threads: Awaited<ReturnType<ChannelUi['sideChatThreads']>>) => void; reject: (error: unknown) => void } | undefined
    channel.sideChatThreads = () => {
      calls += 1
      return new Promise((resolve, reject) => { pending = { resolve, reject } })
    }
    const frame = await mount(80, 20, <PollProbe channel={channel} visible needsRefresh intervalMs={20} />)
    await delay(60)
    expect(calls).toBe(1)
    // Still in flight: the next tick must not overlap.
    await delay(60)
    expect(calls).toBe(1)
    pending?.resolve([])
    await delay(60)
    expect(calls).toBe(2)
    // A failed call must not end polling.
    pending?.reject(new Error('boom'))
    await delay(60)
    expect(calls).toBe(3)
    pending?.resolve([])
    await frame.unmount()
    const afterUnmount = calls
    await delay(60)
    expect(calls).toBe(afterUnmount)
  })

  it('ignores a second t press while the first cycle request is in flight', async () => {
    const ask = fakeAsk()
    const { channel, notices } = makeChannel(ask)
    btwThreads.submit(SESSION, 'q1', ask.ask, { hostThreads: true })
    const firstId = btwThreads.get(SESSION)?.threadId
    ask.calls[0].resolve({ answer: 'a1', threadId: firstId })
    await delay(20)
    btwThreads.newTopic(SESSION)
    btwThreads.submit(SESSION, 'q2', ask.ask, { hostThreads: true })
    let resolveThreads: ((threads: Awaited<ReturnType<ChannelUi['sideChatThreads']>>) => void) | undefined
    channel.sideChatThreads = () => new Promise((resolve) => { resolveThreads = resolve })
    const first = btwCycleThread(SESSION, channel)
    const second = btwCycleThread(SESSION, channel)
    await expect(second).resolves.toBeUndefined()
    resolveThreads?.([])
    const info = await first
    expect(info).toEqual({ position: 1, total: 2, running: false })
    expect(btwThreads.get(SESSION)?.threadId).toBe(firstId)
    expect(notices.filter(text => text.includes('/2'))).toHaveLength(1)
  })

  it('btwStopActive aborts a local ask and calls sideChatStop only for a host-running turn', async () => {
    const ask = fakeAsk()
    const { channel, stops } = makeChannel(ask)
    btwThreads.submit(SESSION, 'q1', ask.ask, { hostThreads: true })
    expect(btwStopActive(SESSION, channel)).toBe(true)
    expect(ask.calls[0].options.signal?.aborted).toBe(true)
    expect(stops).toEqual([])
    btwThreads.switchThread(SESSION, {
      threadId: 'host-2',
      question: 'host q',
      running: true,
      turns: [{ question: 'host q', truncated: false, time: 1, running: true }],
    })
    expect(btwStopActive(SESSION, channel)).toBe(true)
    expect(stops).toEqual(['host-2'])
  })
})
