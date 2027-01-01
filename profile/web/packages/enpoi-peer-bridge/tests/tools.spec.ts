import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import type { PeerExecutionState, PeerPendingAsk, PeerWebSocket } from '../src/peer-client.ts'
import { registerTools } from '../src/index.ts'
import { FakeSocket, rpcResponse, SNAPSHOT } from './helpers.ts'
import { exerciseToolOutput, outputViolations } from '../../../tests/tool-output-schema.ts'
import { withLosslessOutput } from './lossless-output.ts'

const PAIRING_DOC = [
  'version: 1',
  'device: serverlocal',
  'pairings:',
  '  - alias: scratch',
  '    peer: serverlocal',
  '    exposure: debug',
  '    endpoint: https://serverlocal.pike-acrux.ts.net:8443',
  '    create:',
  '      cwd: /tmp/scratch-work',
  '',
].join('\n')

/** The same pairing with a create-time route, as the live loopback pairing pins it. */
const ROUTED_PAIRING_DOC = [
  'version: 1',
  'device: serverlocal',
  'pairings:',
  '  - alias: scratch',
  '    peer: serverlocal',
  '    exposure: debug',
  '    endpoint: https://serverlocal.pike-acrux.ts.net:8443',
  '    create:',
  '      cwd: /tmp/scratch-work',
  '      provider: antigravity',
  '      model: gemini-3.8-flash-tiered',
  '      chain: loopback',
  '      reasoningEffort: high',
  '',
].join('\n')

interface HostOptions {
  readonly answerError?: string
  readonly answerReason?: string
  readonly retainedAsks?: readonly Record<string, unknown>[]
  readonly stopIntent?: Record<string, unknown>
  readonly ask?: PeerPendingAsk | null
  /** Multiple pending asks for one follow (overrides `ask`). */
  readonly asks?: readonly PeerPendingAsk[]
  /** Remove these ask ids from the remote state after the first ask frame. */
  readonly settleAskRemotelyIds?: readonly string[]
  readonly withApproval?: boolean
  readonly networkFail?: boolean
  /** Force the remote debug read to refuse with this structured error. */
  readonly debugFail?: { readonly code: string; readonly message: string; readonly reason?: string }
  /** Halt the first follow at the gated ask, then replay the same turn to terminal on later follows. */
  readonly resumeFlow?: boolean
  /** Latch the ask state frame carries (default waiting_approval, which returns early). */
  readonly askLatch?: PeerExecutionState['latch']
  /** Hold the local approval card open until settled manually or its signal aborts. */
  readonly holdApproval?: boolean
  /** Hold the local question card open until its signal aborts. */
  readonly holdQuestion?: boolean
  /** Emit a second state frame, after the ask frame, whose pendingAsks is empty. */
  readonly settleAskRemotely?: boolean
  /** Stop the scripted follow after the prompt event, leaving the stream open. */
  readonly holdFollow?: boolean
  /** Worker-mode fail-closed remote ask surfacing/answering. */
  readonly remoteApprovals?: boolean
  /** Local user-questions answerer; absent from the context when `withQuestions: false`. */
  readonly withQuestions?: boolean
  /** Make the local question answerer refuse, mirroring an unattended/closed UI. */
  readonly questionRefusal?: boolean
  /** Answer the local user-questions request resolves with. */
  readonly questionAnswer?: { readonly answers: readonly { readonly id: string; readonly selected: readonly string[] }[] }
  /** Prepend a completed third-party turn 1 before our admitted prompt in turn 2. */
  readonly prelude?: boolean
  /** Stop the script after the prelude, before our prompt ever starts a turn. */
  readonly stopAfterPrelude?: boolean
  /** Stop the script after our admitted user/message, leaving our turn terminal open. */
  readonly thirdPartyOnly?: boolean
  /** Replay seqs 10-12 in a reconnect snapshot after the first terminal. */
  readonly replay?: boolean
  /** Start a follow-up turn carrying this text after the first terminal. */
  readonly secondTurn?: string
  /** Start a later turn opened by another operator's prompt, carrying this answer text. */
  readonly foreignPrompt?: string
  /** Start a later continuation turn that produces no assistant text and ends in error. */
  readonly silentSecondTurn?: boolean
  /** End our own turn in error after committing its assistant text. */
  readonly ourTurnError?: boolean
  /** End our own turn as cancelled after committing its assistant text. */
  readonly ourTurnCancelled?: boolean
  /** Skip the trailing settled state frame, leaving the last follow state busy. */
  readonly noFinalState?: boolean
  /** Quiet window override for the follow's settle clock. */
  readonly settleMs?: number
  /** Reachability probe interval (0 disables); absent keeps the plugin default. */
  readonly probeIntervalMs?: number
  /** Make every `state` call throw this many ms after the follow socket opens (host dies). */
  readonly probeDownAfterMs?: number
  /** Latch the unary `peer.state` read reports (default idle). */
  readonly stateLatch?: string
  /** Live descendants the unary `peer.state` read reports (default 0). */
  readonly stateDescendants?: number
  /** Throw a transport error after removing the ask (the remote applied it). */
  readonly answerTransportLost?: boolean
  /** Throw a transport error without removing the ask (the remote never saw it). */
  readonly answerTransportFail?: boolean
  /** Throw a transport error on cancel; `peer.state` reports the configured latch. */
  readonly cancelTransportFail?: boolean
  /** Report `peer/not-paired` from `peer.state` until `create` binds the session. */
  readonly unbound?: boolean
  /** Pairing document override (defaults to {@link PAIRING_DOC}). */
  readonly pairingDoc?: string
  /** Capabilities the scripted host advertises (default just `state-latch`). */
  readonly capabilities?: readonly string[]
  /** Store the host-rewritten durable rpcId (`peer.prompt:"<alias>":<id>`) instead of the raw id. */
  readonly hostPrefixedRpcId?: boolean
  /** Emit one complete settled snapshot carrying our turn, then close the generation with a gap. */
  readonly coldSettled?: boolean
  /** Fail `peer.create` with this peer error instead of binding. */
  readonly createFailure?: { readonly code: string; readonly message: string }
  readonly lostInput?: 'create' | 'prompt'
  readonly inputReceipt?: Record<string, unknown>
  readonly promptFailure?: { readonly code: string; readonly message: string; readonly details: { readonly reason: string } }
  /** Report this latch from a `peer/selectModel` call (a busy session). */
  readonly switchBusy?: boolean
  /** Pending exec asks reported by `peer.exec.pending`. */
  readonly execPending?: readonly Record<string, unknown>[]
  /** Result reported by `peer.exec.result`; absent means not-found (not an exec ask). */
  readonly execResult?: Record<string, unknown>
  /** Refuse `peer.exec.answer` with this error. */
  readonly execAnswerError?: { readonly code: string; readonly message: string; readonly reason?: string }
  /** Capture interim notices delivered into the calling agent's session. */
  readonly deliverNotice?: (agent: unknown, text: string) => boolean
  /** Simulate bridge unload by aborting this signal. */
  readonly bridgeSignal?: AbortSignal
}

interface RegisteredTool {
  readonly name: string
  readonly description: string
  readonly execute: (args: unknown, exec: Record<string, unknown>) => Promise<Record<string, unknown>>
  readonly output: {
    readonly schema: unknown
    readonly render: (args: unknown, value: unknown) => { type: string; text: string }[]
  }
}

function createHarness(options: HostOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'peer-bridge-tools-'))
  const pairingsPath = join(dir, 'pairings.yaml')
  const noticesPath = join(dir, 'peer-bridge', 'asks.jsonl')
  writeFileSync(pairingsPath, options.pairingDoc ?? PAIRING_DOC)

  const calls: Array<{ method: string; args: Record<string, unknown>; headers: Record<string, string> }> = []
  const captured = { requestId: undefined as string | undefined }
  let boundNow = options.unbound !== true
  let inputLost = false
  // The scripted remote: state reads report the asks currently pending, and a
  // successful answer removes its ask, so a later confirming read agrees with
  // the state frames the socket already emitted.
  let pendingAsksNow: PeerPendingAsk[] = options.asks !== undefined
    ? [...options.asks]
    : options.ask === undefined || options.ask === null ? [] : [options.ask]
  // Reachability-probe control: probeDown makes every `state` call throw once
  // the follow socket has opened; probeCalls counts `state` calls made while
  // following (the watchdog's probes).
  let probeDown = false
  let followStarted = false
  let probeCalls = 0
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (options.networkFail === true) throw new Error('econnrefused')
    const url = String(input)
    const body = JSON.parse(String(init?.body)) as { rpcId: string; payload: { args: { request: Record<string, unknown> } } }
    const args = body.payload.args.request
    const headers = (init?.headers ?? {}) as Record<string, string>
    const ok = (value: unknown): Response => rpcResponse(value)
    const fail = (code: string, message: string): Response => rpcResponse({ code, message }, false)
    if (url.includes('/api/peer.exec/')) {
      const execMethod = url.split('/api/peer.exec/')[1]!
      calls.push({ method: `peer.exec/${execMethod}`, args, headers })
      switch (execMethod) {
        case 'pending':
          return ok({ asks: options.execPending ?? [] })
        case 'result':
          return options.execResult === undefined
            ? fail('peer/not-found', 'no exec ask')
            : ok(options.execResult)
        case 'answer':
          if (options.execAnswerError !== undefined) {
            return rpcResponse({
              code: options.execAnswerError.code,
              message: options.execAnswerError.message,
              details: options.execAnswerError.reason === undefined ? {} : { reason: options.execAnswerError.reason },
            }, false)
          }
          return ok({ accepted: true, askId: args.askId })
        default:
          return fail('gateway/lookup-not-found', `no ${execMethod}`)
      }
    }
    const method = url.split('/api/peer/')[1]!
    calls.push({ method, args, headers })
    switch (method) {
      case 'handshake':
        return ok({
          protocolVersion: 1,
          harnessVersion: '0.1.6-alpha.2',
          schemaDigest: '',
          instanceId: 'boot-1',
          hostDevice: 'serverlocal',
          capabilities: options.capabilities ?? ['state-latch'],
          pairings: [],
        })
      case 'models':
        return ok({
          chains: [{
            id: 'free',
            dynamic: true,
            members: [
              { provider: 'antigravity', model: 'a', state: 'ready' },
              { provider: 'antigravity', model: 'b', state: 'cooldown', cooldownUntil: 1_700_000_000_000 },
              { provider: 'antigravity', model: 'c', state: 'deprecated' },
            ],
          }],
          models: [{
            provider: 'antigravity', model: 'a', tools: true, vision: 'unknown', contextWindow: 1_000_000,
            zeroPrice: true, gated: false, trainsOnData: 'no', reasoningEfforts: ['high', 'low'],
          }],
          nextCursor: 'more',
          selectableByThisAlias: {
            chains: ['free'], models: ['antigravity/*'], reasoningEfforts: ['high'],
            requireZeroPrice: true, requireNoTraining: false, requireTools: false, allowSwitch: 'idle-only',
          },
        })
      case 'selectModel':
        if (options.switchBusy === true) return fail('peer/conflict', 'the session is running')
        return ok({
          accepted: true,
          selected: { provider: String(args.provider), model: String(args.model), ...(typeof args.chain === 'string' ? { chain: args.chain } : {}), ...(typeof args.reasoningEffort === 'string' ? { reasoningEffort: args.reasoningEffort } : {}) },
          previous: { provider: 'antigravity', model: 'old' },
          replayed: args.requestId === 'sw-replay',
        })
      case 'transcript':
        return ok({
          target: { device: 'serverlocal', sessionId: String(args.target && typeof args.target === 'object' && 'sessionId' in args.target ? (args.target as { sessionId: string }).sessionId : 'sess-1'), exposure: 'debug', alias: 'scratch' },
          status: 'idle',
          latch: 'idle',
          lastAssistantText: 'remote answer text',
          messages: [
            { role: 'user', text: 'run it', turn: 1, time: 4 },
            { role: 'assistant', text: 'remote answer text', turn: 1, time: 5 },
          ],
          hasMore: false,
        })
      case 'archive':
        return ok({ target: { device: 'serverlocal', sessionId: 'sess-1' }, archived: true, stopped: false })
      case 'state':
        if (followStarted) probeCalls += 1
        if (probeDown) throw new Error('econnrefused')
        if (!boundNow) return fail('peer/not-paired', 'no session bound')
        return ok({
          target: { device: 'serverlocal', sessionId: 'sess-1', exposure: 'debug', alias: 'scratch' },
          state: {
            latch: options.stateLatch ?? 'idle', since: 0, source: 'host-latch',
            activeDescendants: options.stateDescendants ?? 0, descendantsExact: true,
            pendingAsks: pendingAsksNow,
            model: { provider: 'antigravity', model: 'gemini-3.8-flash-tiered' },
            lastTurnEnd: { turn: 0, reason: 'completed', at: 0 },
            stopIntent: options.stopIntent,
          },
          cursor: 0,
        })
      case 'create':
        if (options.createFailure !== undefined) return fail(options.createFailure.code, options.createFailure.message)
        boundNow = true
        if (options.lostInput === 'create' && !inputLost) { inputLost = true; throw new Error('private transport detail') }
        return ok({
          target: { device: 'serverlocal', sessionId: 'sess-1', exposure: 'debug', alias: 'scratch' },
          created: true,
        })
      case 'attach':
        boundNow = true
        return ok({
          target: { device: 'serverlocal', sessionId: String(args.sessionId), exposure: 'debug', alias: 'scratch' },
          session: {
            sessionId: String(args.sessionId), running: false, lastActivity: 1_700_000_000_000,
            shared: false, bound: true, participants: [],
          },
        })
      case 'sessions':
        return ok({
          device: 'serverlocal',
          access: 'all',
          sessions: [{
            sessionId: 'sess-9', title: 'Human work', agentPreset: 'general',
            model: { provider: 'antigravity', model: 'gemini-3.8-flash-tiered' },
            cwd: '/work', running: false, lastActivity: 1_700_000_000_000,
            shared: false, bound: false, participants: [{ kind: 'human', name: 'adam' }],
          }],
        })
      case 'share':
        return ok({ sessionId: String(args.sessionId), shared: args.shared === true })
      case 'list':
        return ok({
          hostDevice: 'serverlocal',
          pairings: [{
            alias: 'scratch',
            peer: 'serverlocal',
            exposure: 'debug',
            bound: true,
            sessionId: 'sess-1',
            latch: 'idle',
            lastActivity: 1_700_000_000_000,
            summary: 'idle · no asks',
          }],
        })
      case 'prompt':
        captured.requestId = typeof args.requestId === 'string' ? args.requestId : undefined
        if (options.promptFailure !== undefined) return rpcResponse(options.promptFailure, false)
        if (options.lostInput === 'prompt' && !inputLost) { inputLost = true; return new Response('{') }
        return ok({ accepted: true, queued: true, hopCount: 1 })
      case 'receipt':
        return ok(options.inputReceipt ?? { found: false, replayedAcrossRestart: false, disposition: 'unknown' })
      case 'asks':
        return ok({ instanceId: 'boot-1', asks: options.retainedAsks ?? [] })
      case 'answer':
        if (typeof args.requestId !== 'string') return fail('gateway/bad-request', 'answer requires a requestId')
        if (options.answerTransportFail === true) throw new Error('econnrefused')
        if (options.answerTransportLost === true) {
          pendingAsksNow = pendingAsksNow.filter(ask => ask.askId !== args.askId)
          throw new Error('econnrefused')
        }
        if (options.answerError !== undefined) return rpcResponse({ code: options.answerError, message: options.answerReason === undefined ? 'already settled' : 'private detail', details: { reason: options.answerReason } }, false)
        pendingAsksNow = pendingAsksNow.filter(ask => ask.askId !== args.askId)
        return ok({ accepted: true, settled: true, replayed: calls.filter(call => call.method === 'answer' && call.args.requestId === args.requestId).length > 1, payloadHash: 'answer-hash', instanceId: 'boot-1' })
      case 'cancel':
        if (options.cancelTransportFail === true) throw new Error('econnrefused')
        return ok({ accepted: true, cancelled: true })
      case 'debugDigest':
        if (options.debugFail !== undefined) {
          return rpcResponse({
            code: options.debugFail.code,
            message: options.debugFail.message,
            details: options.debugFail.reason === undefined ? {} : { reason: options.debugFail.reason },
          }, false)
        }
        return ok({ target: { device: 'serverlocal', sessionId: 'sess-1', exposure: 'debug', debug: true, alias: 'scratch' }, digest: {} })
      default:
        return fail('peer/not-paired', `no ${method}`)
    }
  }) as unknown as typeof fetch

  const admissionRpcId = (): string => options.hostPrefixedRpcId === true
    ? `peer.prompt:"scratch":${captured.requestId ?? ''}`
    : String(captured.requestId)
  let followGen = 0
  const socketFactory = (): PeerWebSocket => new FakeSocket((socket, streamId) => {
    followGen += 1
    followStarted = true
    if (options.probeDownAfterMs !== undefined) {
      setTimeout(() => { probeDown = true }, options.probeDownAfterMs)
    }
    const ourTurn = options.prelude === true ? 2 : 1
    const settled: PeerExecutionState = {
      latch: 'idle', since: 20, source: 'host-latch', activeDescendants: 0,
      descendantsExact: true, pendingAsks: [],
    }
    if (options.coldSettled === true) {
      // A target that already finished: the host's opening snapshot is the
      // whole history (admission, answer, terminal) and the generation closes.
      socket.frame(streamId, {
        ...SNAPSHOT,
        cursor: 12,
        state: settled,
        records: [
          { seq: 10, time: 4, type: 'user/message', data: { source: { kind: 'user', rpcId: admissionRpcId() }, content: [{ type: 'text', text: 'run it' }] } },
          { seq: 11, time: 5, type: 'assistant/message', data: { turn: ourTurn, message: { content: [{ type: 'text', text: 'remote answer text' }] } } },
          { seq: 12, time: 6, type: 'turn/end', data: { turn: ourTurn, reason: { kind: 'completed' } } },
        ],
      })
      socket.frame(streamId, { type: 'gap', fromSeq: 13, toSeq: null, reason: 'upstream-closed', resync: 'refollow-and-page' })
      return
    }
    if (options.resumeFlow === true && followGen > 1) {
      // The resume generation: the same turn replays from its admission to its
      // terminal. No turn/start is replayed, so attribution must come from the
      // resumed requestId (or the seeded floor when the window cut it).
      socket.frame(streamId, {
        ...SNAPSHOT,
        state: {
          latch: 'running', since: 1, source: 'host-latch', activeDescendants: 0,
          descendantsExact: true, pendingAsks: [],
        },
      })
      socket.frame(streamId, {
        type: 'event',
        record: { seq: 10, time: 4, type: 'user/message', data: { source: { kind: 'user', rpcId: admissionRpcId() }, content: [{ type: 'text', text: 'run it' }] } },
        cursor: 10,
      })
      socket.frame(streamId, {
        type: 'event',
        record: { seq: 11, time: 5, type: 'assistant/message', data: { turn: ourTurn, message: { content: [{ type: 'text', text: 'remote answer text' }] } } },
        cursor: 11,
      })
      socket.frame(streamId, {
        type: 'event',
        record: { seq: 12, time: 6, type: 'turn/end', data: { turn: ourTurn, reason: { kind: 'completed' } } },
        cursor: 12,
      })
      pendingAsksNow = []
      socket.frame(streamId, { type: 'state', state: settled, cursor: 20 })
      return
    }
    socket.frame(streamId, SNAPSHOT)
    if (pendingAsksNow.length > 0) {
      socket.frame(streamId, {
        type: 'state',
        state: {
          latch: options.askLatch ?? 'waiting_approval', since: 1, source: 'host-latch', activeDescendants: 0,
          descendantsExact: true, pendingAsks: pendingAsksNow,
        },
        cursor: 1,
      })
      if (options.resumeFlow === true) return
      if (options.settleAskRemotely === true) {
        setTimeout(() => {
          pendingAsksNow = []
          socket.frame(streamId, {
            type: 'state',
            state: {
              latch: 'running', since: 2, source: 'host-latch', activeDescendants: 0,
              descendantsExact: true, pendingAsks: [],
            },
            cursor: 2,
          })
        }, 10)
      } else if (options.settleAskRemotelyIds !== undefined) {
        setTimeout(() => {
          pendingAsksNow = pendingAsksNow.filter(ask => !options.settleAskRemotelyIds!.includes(ask.askId))
          socket.frame(streamId, {
            type: 'state',
            state: {
              latch: 'running', since: 2, source: 'host-latch', activeDescendants: 0,
              descendantsExact: true, pendingAsks: pendingAsksNow,
            },
            cursor: 2,
          })
        }, 10)
      }
    }
    if (options.prelude === true) {
      socket.frame(streamId, {
        type: 'event',
        record: { seq: 6, time: 1, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'third party answer' }] } } },
        cursor: 6,
      })
      socket.frame(streamId, {
        type: 'event',
        record: { seq: 7, time: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        cursor: 7,
      })
    }
    if (options.stopAfterPrelude === true) return
    socket.frame(streamId, {
      type: 'event',
      record: { seq: 9, time: 3, type: 'turn/start', data: { turn: ourTurn } },
      cursor: 9,
    })
    socket.frame(streamId, {
      type: 'event',
      record: { seq: 10, time: 4, type: 'user/message', data: { source: { kind: 'user', rpcId: admissionRpcId() }, content: [{ type: 'text', text: 'run it' }] } },
      cursor: 10,
    })
    if (options.holdFollow === true || options.thirdPartyOnly === true) return
    socket.frame(streamId, {
      type: 'event',
      record: { seq: 11, time: 5, type: 'assistant/message', data: { turn: ourTurn, message: { content: [{ type: 'text', text: 'remote answer text' }] } } },
      cursor: 11,
    })
    socket.frame(streamId, {
      type: 'event',
      record: { seq: 12, time: 6, type: 'turn/end', data: { turn: ourTurn, reason: { kind: options.ourTurnError === true ? 'error' : options.ourTurnCancelled === true ? 'cancelled' : 'completed' } } },
      cursor: 12,
    })
    if (options.replay === true) {
      socket.frame(streamId, {
        ...SNAPSHOT,
        cursor: 12,
        state: settled,
        records: [
          { seq: 10, time: 4, type: 'user/message', data: { source: { kind: 'user', rpcId: admissionRpcId() }, content: [{ type: 'text', text: 'run it' }] } },
          { seq: 11, time: 5, type: 'assistant/message', data: { turn: ourTurn, message: { content: [{ type: 'text', text: 'remote answer text' }] } } },
          { seq: 12, time: 6, type: 'turn/end', data: { turn: ourTurn, reason: { kind: 'completed' } } },
        ],
      })
    }
    if (options.secondTurn !== undefined) {
      socket.frame(streamId, {
        type: 'state',
        state: {
          latch: 'idle', since: 13, source: 'host-latch', activeDescendants: 1,
          descendantsExact: true, pendingAsks: [],
        },
        cursor: 13,
      })
      socket.frame(streamId, {
        type: 'event',
        record: { seq: 14, time: 7, type: 'turn/start', data: { turn: ourTurn + 1 } },
        cursor: 14,
      })
      socket.frame(streamId, {
        type: 'event',
        record: { seq: 15, time: 8, type: 'assistant/message', data: { turn: ourTurn + 1, message: { content: [{ type: 'text', text: options.secondTurn }] } } },
        cursor: 15,
      })
      socket.frame(streamId, {
        type: 'event',
        record: { seq: 16, time: 9, type: 'turn/end', data: { turn: ourTurn + 1, reason: { kind: 'completed' } } },
        cursor: 16,
      })
    }
    if (options.foreignPrompt !== undefined) {
      socket.frame(streamId, {
        type: 'state',
        state: {
          latch: 'running', since: 13, source: 'host-latch', activeDescendants: 0,
          descendantsExact: true, pendingAsks: [],
        },
        cursor: 13,
      })
      socket.frame(streamId, {
        type: 'event',
        record: { seq: 14, time: 7, type: 'turn/start', data: { turn: ourTurn + 1 } },
        cursor: 14,
      })
      socket.frame(streamId, {
        type: 'event',
        record: { seq: 15, time: 8, type: 'user/message', data: { source: { kind: 'user', rpcId: 'peer-bridge-other' }, content: [{ type: 'text', text: 'their prompt' }] } },
        cursor: 15,
      })
      socket.frame(streamId, {
        type: 'event',
        record: { seq: 16, time: 9, type: 'assistant/message', data: { turn: ourTurn + 1, message: { content: [{ type: 'text', text: options.foreignPrompt }] } } },
        cursor: 16,
      })
      socket.frame(streamId, {
        type: 'event',
        record: { seq: 17, time: 10, type: 'turn/end', data: { turn: ourTurn + 1, reason: { kind: 'completed' } } },
        cursor: 17,
      })
    }
    if (options.silentSecondTurn === true) {
      socket.frame(streamId, {
        type: 'event',
        record: { seq: 14, time: 7, type: 'turn/start', data: { turn: ourTurn + 1 } },
        cursor: 14,
      })
      socket.frame(streamId, {
        type: 'event',
        record: { seq: 16, time: 9, type: 'turn/end', data: { turn: ourTurn + 1, reason: { kind: 'error' } } },
        cursor: 16,
      })
    }
    if (options.noFinalState !== true) {
      pendingAsksNow = []
      socket.frame(streamId, { type: 'state', state: settled, cursor: 20 })
    }
  })

  const tools = new Map<string, RegisteredTool>()
  const approvalCalls: unknown[] = []
  let approvalDecision = 'allowed-once'
  let settleHeld: ((outcome: string) => void) | undefined
  const approval = {
    request: (request: Record<string, unknown>): Promise<string> => {
      approvalCalls.push(request)
      const signal = request.signal as AbortSignal | undefined
      if (options.holdApproval !== true) return Promise.resolve(approvalDecision)
      // Mirror the real service: a held card resolves cancelled on abort.
      return new Promise<string>(resolve => {
        settleHeld = resolve
        if (signal?.aborted === true) { resolve('cancelled'); return }
        signal?.addEventListener('abort', () => { resolve('cancelled') }, { once: true })
      })
    },
  }
  const questionCalls: Array<Record<string, unknown>> = []
  const userQuestions = {
    ask: (request: Record<string, unknown>): Promise<unknown> => {
      questionCalls.push(request)
      if (options.questionRefusal === true) return Promise.reject(new Error('no user-questions answerer accepted the request'))
      if (options.holdQuestion === true) {
        const signal = request.signal as AbortSignal | undefined
        return new Promise((_resolve, reject) => {
          const abort = (): void => { reject(new Error('ask_user_question was aborted before the user answered')) }
          if (signal?.aborted === true) { abort(); return }
          signal?.addEventListener('abort', abort, { once: true })
        })
      }
      return Promise.resolve(options.questionAnswer ?? { answers: [{ id: 'colour', selected: ['blue'] }] })
    },
  }
  const ctx = {
    tools: {
      register: (definition: RegisteredTool) => {
        tools.set(definition.name, withLosslessOutput(definition))
        return () => {}
      },
    },
    get: (name: string) => {
      if (name === 'approval' && options.withApproval !== false) return approval
      if (name === 'userQuestions' && options.withQuestions !== false) return userQuestions
      return undefined
    },
    logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
  } as unknown as Context

  registerTools(ctx, {
    pairingsPath,
    noticesPath,
    settleMs: options.settleMs ?? 20,
    ...(options.probeIntervalMs === undefined ? {} : { probeIntervalMs: options.probeIntervalMs }),
    ...(options.remoteApprovals === false ? { remoteApprovals: false } : {}),
  }, {
    fetch: fetchImpl,
    webSocket: socketFactory,
    ...(options.deliverNotice === undefined ? {} : { deliverNotice: options.deliverNotice }),
    ...(options.bridgeSignal === undefined ? {} : { bridgeSignal: options.bridgeSignal }),
  })
  const execController = new AbortController()
  return {
    tools,
    calls,
    approvalCalls,
    questionCalls,
    noticesPath,
    dir,
    probeCalls: () => probeCalls,
    setApprovalDecision: (value: string) => { approvalDecision = value },
    settleApproval: (outcome: string) => { settleHeld?.(outcome) },
    abortExec: () => { execController.abort() },
    exec: { signal: execController.signal, agent: {} },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise(resolve => setTimeout(resolve, 1))
  }
}

const APPROVAL_ASK: PeerPendingAsk = {
  kind: 'approval',
  askId: 'ask-1',
  toolName: 'bash',
  reason: 'bash rule "rm" requires approval',
  since: 1,
}

const QUESTION_ASK: PeerPendingAsk = {
  kind: 'question',
  askId: 'ask-q1',
  since: 2,
  questions: [{
    id: 'colour',
    question: 'Pick a colour',
    options: [{ label: 'red' }, { label: 'blue' }],
  }],
}

describe('enpoi-peer-bridge tools', () => {
  it('sends one stable answer ID and reports a same-ID replay', async () => {
    const { tools, exec, calls, noticesPath } = createHarness()
    const tool = tools.get('peer_answer')!
    const args = { alias: 'scratch', askId: 'ask-1', outcome: 'rejected' }
    const first = await tool.execute(args, exec)
    expect(first).toMatchObject({ ok: true, settled: true, requestId: expect.any(String), replayed: false })
    expect(await tool.execute(args, exec)).toMatchObject({ settled: true, requestId: first.requestId, replayed: true })
    expect(calls.filter(call => call.method === 'answer').map(call => call.args.requestId)).toEqual([first.requestId, first.requestId])
    expect(readFileSync(join(noticesPath, '..', 'answer-requests', String(first.requestId).replace('peer-bridge-answer-', '')), 'utf8').trim()).toBe(first.requestId)
  })

  it('replays a retained, already answered question even though it is not pending', async () => {
    const { tools, exec, calls } = createHarness({ capabilities: ['durable-asks', 'ask-idempotent-answer'], retainedAsks: [{ ...QUESTION_ASK, sessionId: 'sess-1', state: 'answered' }] })
    const args = { alias: 'scratch', askId: 'ask-q1', requestId: 'accepted-answer', answers: [{ id: 'colour', selected: ['red'] }] }
    const tool = tools.get('peer_answer')!
    await tool.execute(args, exec)
    expect(await tool.execute(args, exec)).toMatchObject({ settled: true, replayed: true, requestId: 'accepted-answer' })
    expect(calls.filter(call => call.method === 'answer').at(-1)?.args).toMatchObject({ target: { kind: 'session', sessionId: 'sess-1' }, requestId: 'accepted-answer' })
  })

  it.each(['request-id-reuse', 'ask-already-settled', 'stale-generation', 'ask-expired', 'ask-not-found', 'ask-store-unavailable', 'ask-write-failed'])('renders a non-secret refusal for %s', async (reason) => {
    const { tools, exec, calls } = createHarness({ answerError: 'peer/conflict', answerReason: reason })
    const result = await tools.get('peer_answer')!.execute({ alias: 'scratch', askId: 'ask-1', outcome: 'rejected' }, exec)
    expect(result).toMatchObject({ ok: false, settled: false, error: { message: expect.any(String) } })
    expect(JSON.stringify(result)).not.toContain('private detail')
    if (reason === 'stale-generation' || reason === 'ask-expired') expect(result.note).toContain('no longer answerable')
    expect(calls.filter(call => call.method === 'answer')).toHaveLength(1)
  })

  it('lists who answered an ask and drops fields the tool does not declare', async () => {
    const { tools, exec } = createHarness({
      capabilities: ['durable-asks'],
      retainedAsks: [{
        ...APPROVAL_ASK, state: 'answered', sessionId: 'sess-1',
        answeredBy: {
          requestId: 'r-1', payloadHash: 'h-1', userConfirmed: true, later: 'field',
          actor: { kind: 'peer', name: 'serverlocal', device: 'serverlocal', sessionId: 'caller-chat', hopCount: 1 },
        },
      }],
    })
    const listed = await tools.get('peer_asks')!.execute({ alias: 'scratch' }, exec)
    expect((listed.asks as Record<string, unknown>[])[0]?.answeredBy).toEqual({
      requestId: 'r-1', payloadHash: 'h-1', userConfirmed: true,
      actor: { kind: 'peer', name: 'serverlocal', device: 'serverlocal' },
    })
  })

  it('lists expired durable asks and labels stop observation as not proof', async () => {
    const stopIntent = { keepInbox: true, turnState: 'idle', activeDescendants: 0, descendantsExact: true, quiescence: 'observed' }
    const { tools, exec, calls } = createHarness({ capabilities: ['durable-asks', 'stop-intent'], retainedAsks: [{ ...APPROVAL_ASK, state: 'expired', settlementReason: 'host-restarted', sessionId: 'sess-1' }], stopIntent })
    const listed = await tools.get('peer_asks')!.execute({ alias: 'scratch' }, exec)
    expect(listed).toMatchObject({ instanceId: 'boot-1', asks: [{ state: 'expired', settlementReason: 'host-restarted' }] })
    expect(calls.some(call => call.method === 'asks')).toBe(true)
    expect(tools.get('peer_asks')!.output.render({}, listed)[0]?.text).toContain('expired')
    const status = await tools.get('peer_status')!.execute({ alias: 'scratch' }, exec)
    expect(status.stopIntent).toEqual(stopIntent)
    expect(tools.get('peer_status')!.output.render({}, status)[0]?.text).toContain('not proof')
  })
  it('peer_sessions discovers remote sessions by device and passes the query through', async () => {
    const harness = createHarness({ capabilities: ['state-latch', 'session-discovery'] })
    const result = await harness.tools.get('peer_sessions')!.execute({ device: 'serverlocal', query: 'human' }, harness.exec)
    expect(result).toMatchObject({ ok: true, access: 'all' })
    const rows = result.sessions as Record<string, unknown>[]
    expect(rows[0]).toMatchObject({ sessionId: 'sess-9', title: 'Human work', agentPreset: 'general', cwd: '/work' })
    expect(harness.calls.find(call => call.method === 'sessions')!.args).toMatchObject({ alias: 'scratch', query: 'human' })
    expect(harness.tools.get('peer_sessions')!.output.render({}, result)[0]!.text).toContain('Human work')
  })

  it('peer_find narrows the discovery listing to running Sessions', async () => {
    const harness = createHarness({ capabilities: ['state-latch', 'session-discovery'] })
    const idle = await harness.tools.get('peer_find')!.execute({ device: 'serverlocal', running: true }, harness.exec)
    expect(idle).toMatchObject({ ok: true, access: 'all', sessions: [] })
    const any = await harness.tools.get('peer_find')!.execute({ device: 'serverlocal', query: 'human' }, harness.exec)
    expect(any.sessions as unknown[]).toHaveLength(1)
    expect(harness.calls.filter(call => call.method === 'sessions').at(-1)!.args).toMatchObject({ alias: 'scratch', query: 'human' })
    expect(harness.tools.get('peer_find')!.output.render({}, any)[0]!.text).toContain('Human work')
  })

  it('peer_create creates a remote Session with cwd, preset, and route without prompting', async () => {
    const harness = createHarness({ capabilities: ['state-latch', 'session-create'] })
    const result = await harness.tools.get('peer_create')!.execute({
      device: 'serverlocal', cwd: '/work', preset: 'reviewer', provider: 'antigravity', model: 'gemini-3.8-flash-tiered',
    }, harness.exec)
    expect(result).toMatchObject({ ok: true, sessionId: 'sess-1', created: true })
    const create = harness.calls.find(call => call.method === 'create')!
    expect(create.args).toMatchObject({
      alias: 'scratch', cwd: '/work', agentPreset: 'reviewer', provider: 'antigravity', model: 'gemini-3.8-flash-tiered',
    })
    expect(harness.calls.some(call => call.method === 'prompt')).toBe(false)
    expect(harness.tools.get('peer_create')!.output.render({}, result)[0]!.text).toContain('created sess-1')
  })

  it('peer_ask attaches a discovered session before prompting it', async () => {
    const harness = createHarness({ capabilities: ['state-latch', 'session-attach'] })
    await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', sessionId: 'sess-9', message: 'continue' }, harness.exec)
    expect(harness.calls.find(call => call.method === 'attach')!.args).toMatchObject({ alias: 'scratch', sessionId: 'sess-9' })
    expect(harness.calls.some(call => call.method === 'prompt')).toBe(true)
  })

  it('peer_ask creates a session with a caller-chosen preset', async () => {
    const harness = createHarness({ unbound: true, capabilities: ['state-latch', 'session-create'] })
    await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'hi', preset: 'reviewer' }, harness.exec)
    expect(harness.calls.find(call => call.method === 'create')!.args).toMatchObject({ agentPreset: 'reviewer' })
  })

  it('peer_ask maps worker-parity cwd and limits.maxTotalTokens into create', async () => {
    const harness = createHarness({ unbound: true, capabilities: ['state-latch', 'session-create', 'token-ceiling'] })
    await harness.tools.get('peer_ask')!.execute({
      alias: 'scratch', message: 'hi', cwd: '/work/target', limits: { maxTotalTokens: 1200 },
    }, harness.exec)
    expect(harness.calls.find(call => call.method === 'create')!.args).toMatchObject({
      cwd: '/work/target', maxTotalTokens: 1200,
    })
  })

  it('peer_ask refuses a worker-only limit on an ordinary host', async () => {
    const harness = createHarness({ unbound: true, capabilities: ['state-latch', 'session-create'] })
    const result = await harness.tools.get('peer_ask')!.execute({
      alias: 'scratch', message: 'hi', limits: { maxSteps: 4 },
    }, harness.exec)
    expect(result).toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
  })

  it('registers the bridge tools with model-facing descriptions and renders', () => {
    const harness = createHarness()
    expect([...harness.tools.keys()]).toEqual([
      'peer_debug',
      'peer_exec', 'peer_fs_read', 'peer_fs_write', 'peer_fs_edit', 'peer_fs_list', 'peer_fs_stat', 'peer_fs_grep', 'peer_sysinfo',
      'peer_device_info', 'peer_update', 'peer_restart',
      'device_list', 'device_pending', 'device_approve', 'device_refuse', 'device_revoke',
      'device_sharing_get', 'device_sharing_set', 'device_mode_set',
      'peer_status', 'peer_sessions', 'peer_find', 'peer_create', 'peer_read', 'peer_peek', 'peer_rename', 'peer_archive',
      'peer_models', 'peer_switch_model',
      'peer_settings_get', 'peer_settings_set', 'peer_providers',
      'peer_ask', 'peer_asks', 'peer_answer', 'peer_dispatch', 'peer_result', 'peer_cancel',
    ])
    for (const tool of harness.tools.values()) {
      expect(tool.description.length).toBeGreaterThan(40)
      expect(typeof tool.output.render).toBe('function')
    }
  })

  it('new peer tool results conform to their shipped output schemas', async () => {
    const harness = createHarness({ capabilities: ['state-latch', 'transcript-tail', 'session-archive', 'session-discovery'] })
    const samples: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: 'peer_read', args: { alias: 'scratch', limit: 5 } },
      { name: 'peer_read', args: {} },
      { name: 'peer_archive', args: { alias: 'scratch' } },
      { name: 'peer_archive', args: {} },
      { name: 'peer_status', args: { alias: 'scratch' } },
      { name: 'peer_status', args: {} },
    ]
    for (const sample of samples) {
      const tool = harness.tools.get(sample.name)!
      await exerciseToolOutput(tool as never, sample.args, harness.exec, JSON.stringify(sample))
    }
    const failing = createHarness({ networkFail: true })
    for (const [name, args] of [
      ['peer_read', { alias: 'scratch' }],
      ['peer_archive', { alias: 'scratch' }],
      ['peer_status', { alias: 'scratch' }],
    ] as const) {
      const tool = failing.tools.get(name)!
      const value = await exerciseToolOutput(tool as never, args, failing.exec, `${name} failure`)
      expect(outputViolations(tool as never, value)).toEqual([])
    }
  })

  it('peer_debug surfaces the owner switch instruction when debug access is off', async () => {
    const harness = createHarness({
      debugFail: {
        code: 'peer/forbidden',
        message: 'debug access is off on "scratch"; enable it under Connections → scratch → Advanced',
        reason: 'debug-disabled',
      },
    })
    const result = await harness.tools.get('peer_debug')!.execute({ alias: 'scratch', what: 'digest' }, harness.exec) as {
      ok: boolean
      error: { code: string; message: string; hint?: string }
    }
    expect(result.ok).toBe(false)
    expect(result.error.code).toBe('peer/forbidden')
    expect(result.error.message).toBe('debug access is off on "scratch"; enable it under Connections → scratch → Advanced')
    expect(result.error.hint).toContain('Connections → device → Advanced')
  })

  it('peer_status reports host identity, latch, model, and pending asks', async () => {
    const harness = createHarness()
    const result = await harness.tools.get('peer_status')!.execute({ alias: 'scratch' }, harness.exec)
    expect(result).toMatchObject({
      ok: true,
      alias: 'scratch',
      sessionId: 'sess-1',
      bound: true,
      latch: 'idle',
      model: 'antigravity/gemini-3.8-flash-tiered',
    })
    expect((result.host as Record<string, unknown>).device).toBe('serverlocal')
    expect(result.host).toMatchObject({ instanceId: 'boot-1' })
    expect(result.identity).toMatchObject({
      role: 'worker', workerHost: 'serverlocal', targetAlias: 'scratch', targetDevice: 'serverlocal',
      source: 'peer.handshake', hubOwner: 'hub', operatorOwner: 'hub',
    })
    expect(result.snapshot).toMatchObject({
      identity: { source: 'peer.handshake' },
      dynamic: { online: true },
      freshness: { source: expect.arrayContaining(['peer.handshake']), stale: false },
      redaction: { homeAlias: '~', secretsIncluded: false, envIncluded: false },
    })
  })

  it.each(['queued', 'claimed', 'cancelled_before_dispatch', 'terminal', 'unknown'])('reports a lost prompt reply with receipt disposition %s', async disposition => {
    const { tools, exec, calls } = createHarness({ lostInput: 'prompt', inputReceipt: { found: true, kind: 'prompt', disposition, sessionId: 'sess-1' } })
    const tool = tools.get('peer_ask')!
    const result = await tool.execute({ alias: 'scratch', message: 'same' }, exec)
    expect(result).toMatchObject({ ok: false, disposition, requestId: expect.any(String) })
    expect(calls.filter(call => call.method === 'receipt')).toEqual([
      expect.objectContaining({ args: { alias: 'scratch', kind: 'prompt', requestId: result.requestId } }),
    ])
    expect(calls.filter(call => call.method === 'prompt')).toHaveLength(1)
    await tool.execute({ alias: 'scratch', message: 'same', requestId: result.requestId }, exec)
    expect(calls.filter(call => call.method === 'prompt').map(call => call.args.requestId)).toEqual([result.requestId, result.requestId])
  })

  it('uses separate stable IDs and checks the create receipt without prompting after a lost reply', async () => {
    const { tools, exec, calls } = createHarness({ unbound: true, lostInput: 'create', inputReceipt: { found: true, kind: 'create', disposition: 'created', sessionId: 'sess-1' } })
    const result = await tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'same' }, exec)
    expect(result).toMatchObject({ ok: false, disposition: 'created', requestId: expect.any(String), createRequestId: expect.any(String) })
    expect(result.createRequestId).not.toBe(result.requestId)
    expect(calls.map(call => call.method)).toEqual(['handshake', 'state', 'create', 'receipt'])
    expect(calls[2]!.args.requestId).toBe(result.createRequestId)
    expect(calls[3]!.args).toEqual({ alias: 'scratch', kind: 'create', requestId: result.createRequestId })
  })

  it('derives the same prompt ID when the same local tool call is delivered again', async () => {
    const { tools, exec, calls } = createHarness()
    const tool = tools.get('peer_ask')!
    const args = { alias: 'scratch', message: 'same' }
    await tool.execute(args, { ...exec, callId: 'call-1', agent: { session: { id: 'local-session' } } })
    await tool.execute(args, { ...exec, callId: 'call-1', agent: { session: { id: 'local-session' } } })
    await tool.execute(args, { ...exec, callId: 'call-1', agent: { session: { id: 'other-session' } } })
    const ids = calls.filter(call => call.method === 'prompt').map(call => call.args.requestId)
    expect(ids[0]).toBe(ids[1])
    expect(ids[2]).not.toBe(ids[0])
  })

  it.each([
    ['peer/conflict', 'request-id-reuse', /different payload/u],
    ['peer/unavailable', 'receipt-write-failed', /could not persist/u],
    ['peer/unavailable', 'receipt-store-unavailable', /receipt store/u],
  ])('sanitizes %s (%s)', async (code, reason, message) => {
    const { tools, exec } = createHarness({ promptFailure: { code, message: 'private remote detail', details: { reason } } })
    const result = await tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'same' }, exec)
    expect(result.error).toMatchObject({ code, message: expect.stringMatching(message) })
    expect(JSON.stringify(result)).not.toContain('private remote detail')
  })

  it('peer_status surfaces peer/target-unreachable naming the endpoint', async () => {
    const harness = createHarness({ networkFail: true })
    const result = await harness.tools.get('peer_status')!.execute({ alias: 'scratch' }, harness.exec)
    expect(result.ok).toBe(false)
    const error = result.error as Record<string, unknown>
    expect(error.code).toBe('device_offline')
    expect(error.reason).toBe('peer/target-unreachable')
    expect(String(error.message)).toContain('https://serverlocal.pike-acrux.ts.net:8443')
    expect(String(error.hint)).toContain('caller owns backoff')
    expect(result.identity).toMatchObject({ targetAlias: 'scratch', source: 'peer.handshake' })
    expect(result.snapshot).toMatchObject({ dynamic: { online: false } })
  })

  it('peer_ask prompts, follows, and returns the remote answer', async () => {
    const harness = createHarness()
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'do the thing' }, harness.exec)
    expect(result).toMatchObject({ ok: true, alias: 'scratch', admitted: true, turn: 1, terminal: 'completed', answer: 'remote answer text' })
    expect(harness.calls.find(call => call.method === 'prompt')!.args).toMatchObject({
      participant: { kind: 'peer', name: 'serverlocal', device: 'serverlocal' },
      content: [{ type: 'text', text: 'do the thing' }],
      hopCount: 0,
    })
  })

  it('peer_ask settles when the host stored its prefixed prompt rpcId', async () => {
    const harness = createHarness({ hostPrefixedRpcId: true })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'do the thing' }, harness.exec)
    expect(result).toMatchObject({ ok: true, turn: 1, terminal: 'completed', answer: 'remote answer text' })
  })

  it('peer_ask returns the answer when the settled target closes after the opening snapshot', async () => {
    const harness = createHarness({ hostPrefixedRpcId: true, coldSettled: true })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'do the thing' }, harness.exec)
    expect(result).toMatchObject({ ok: true, settled: true, turn: 1, terminal: 'completed', answer: 'remote answer text' })
  })

  it('peer_ask forwards the pairing create routing to the host verbatim', async () => {
    const harness = createHarness({ unbound: true, pairingDoc: ROUTED_PAIRING_DOC })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'hi' }, harness.exec)
    expect(result).toMatchObject({ ok: true, created: true })
    expect(harness.calls.find(call => call.method === 'create')!.args).toMatchObject({
      alias: 'scratch',
      provider: 'antigravity',
      model: 'gemini-3.8-flash-tiered',
      chain: 'loopback',
      reasoningEffort: 'high',
    })
  })

  it('peer_ask sends no create routing fields when the pairing pins none', async () => {
    const harness = createHarness({ unbound: true })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'hi' }, harness.exec)
    expect(result).toMatchObject({ ok: true, created: true })
    const args = harness.calls.find(call => call.method === 'create')!.args
    expect(args).not.toHaveProperty('provider')
    expect(args).not.toHaveProperty('model')
    expect(args).not.toHaveProperty('chain')
    expect(args).not.toHaveProperty('reasoningEffort')
  })

  it('returns early on waiting_approval with the structured asks and relays the local decision', async () => {
    const harness = createHarness({ ask: APPROVAL_ASK })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'rm the dir' }, harness.exec)
    expect(result).toMatchObject({
      ok: false,
      pending: true,
      status: 'waiting_approval',
      settled: false,
      alias: 'scratch',
      sessionId: 'sess-1',
      admitted: true,
      latch: 'waiting_approval',
    })
    expect(String(result.requestId)).toContain('peer-bridge-')
    expect(result.pendingAsks).toEqual([{
      askId: 'ask-1',
      kind: 'approval',
      toolName: 'bash',
      reason: 'bash rule "rm" requires approval',
      questions: [],
      since: 1,
    }])
    // The local card still surfaced; its immediate decision relayed before the
    // early return finished.
    expect(harness.approvalCalls).toHaveLength(1)
    const request = harness.approvalCalls[0] as Record<string, unknown>
    expect(request.toolName).toBe('bash')
    expect(String(request.reason)).toContain('remote ask on scratch')
    expect(String(request.reason)).toContain('bash rule "rm" requires approval')
    const answerCall = harness.calls.find(call => call.method === 'answer')
    expect(answerCall!.args).toMatchObject({ answer: { kind: 'approval', outcome: 'allowed-once' } })
    expect((result.asks as string[])[0]).toContain('relay=settled')
    const rendered = harness.tools.get('peer_ask')!.output.render({}, result)[0]!.text
    expect(rendered).toContain('WAITING FOR APPROVAL')
    expect(rendered).toContain(`resume: ${JSON.stringify(String(result.requestId))}`)
  })

  it('keeps the local card answerable after the early return and withdraws it when peer_answer settles', async () => {
    const harness = createHarness({ ask: APPROVAL_ASK, holdApproval: true })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'rm the dir' }, harness.exec)
    expect(result).toMatchObject({ ok: false, pending: true, status: 'waiting_approval' })
    expect(harness.approvalCalls).toHaveLength(1)
    const signal = (harness.approvalCalls[0] as { signal: AbortSignal }).signal
    // The agent was told first; the local card stays open for the user.
    expect(signal.aborted).toBe(false)
    // The agent answers via peer_answer; the local card is withdrawn immediately.
    const answered = await harness.tools.get('peer_answer')!.execute({ alias: 'scratch', askId: 'ask-1', outcome: 'rejected' }, harness.exec)
    expect(answered).toMatchObject({ ok: true, settled: true })
    expect(signal.aborted).toBe(true)
    expect(harness.calls.filter(call => call.method === 'answer')).toHaveLength(1)
  })

  it('resumes the same followed turn to terminal after peer_answer, without re-prompting', async () => {
    // withApproval false models the non-interactive caller: the ask is left for
    // peer_answer instead of a local card.
    const harness = createHarness({ ask: APPROVAL_ASK, resumeFlow: true, withApproval: false })
    const first = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'rm the dir' }, harness.exec)
    expect(first).toMatchObject({ ok: false, pending: true, status: 'waiting_approval', admitted: true })
    expect((first.asks as string[])[0]).toContain('decision=unsurfaced')
    const requestId = String(first.requestId)

    const answered = await harness.tools.get('peer_answer')!.execute({ alias: 'scratch', askId: 'ask-1', outcome: 'rejected' }, harness.exec)
    expect(answered).toMatchObject({ ok: true, settled: true })
    expect((harness.calls.find(call => call.method === 'answer')!.args.answer as Record<string, unknown>).outcome).toBe('rejected')

    const second = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', resume: requestId }, harness.exec)
    expect(second).toMatchObject({
      ok: true,
      resumed: true,
      admitted: false,
      settled: true,
      turn: 1,
      terminal: 'completed',
      answer: 'remote answer text',
    })
    // Resume never sends the message again.
    expect(harness.calls.filter(call => call.method === 'prompt')).toHaveLength(1)
  })

  it('rejects a resume that also carries a message, and a blank resume', async () => {
    const harness = createHarness()
    const withMessage = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', resume: 'peer-bridge-x', message: 'hi' }, harness.exec)
    expect(withMessage.ok).toBe(false)
    expect(String((withMessage.error as Record<string, unknown>).message)).toContain('drop message')
    const blank = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', resume: '' }, harness.exec)
    expect(blank.ok).toBe(false)
    expect(String((blank.error as Record<string, unknown>).message)).toContain('requestId')
    // Neither malformed call reached the wire.
    expect(harness.calls).toHaveLength(0)
  })

  it('dismisses a local approval card when the remote ask settles elsewhere', async () => {
    // askLatch running keeps the follow alive past the ask frame so the
    // remote-side settle (not the early return) is what withdraws the card.
    const harness = createHarness({ ask: APPROVAL_ASK, askLatch: 'running', holdApproval: true, holdFollow: true, settleAskRemotely: true })
    const pending = harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'rm the dir' }, harness.exec)
    await waitFor(() => harness.approvalCalls.length === 1)
    const request = harness.approvalCalls[0] as { signal: AbortSignal }
    expect(request.signal.aborted).toBe(false)
    await waitFor(() => request.signal.aborted)
    // The remote settle must withdraw the card, never relay a blind answer.
    expect(harness.calls.filter(call => call.method === 'answer')).toHaveLength(0)
    harness.abortExec()
    const result = await pending
    const askLine = (result.asks as string[])[0]!
    expect(askLine).toContain('decision=cancelled')
    expect(askLine).toContain('settled elsewhere')
  })

  it('dismisses a local question card when the remote ask settles elsewhere', async () => {
    const harness = createHarness({ ask: QUESTION_ASK, askLatch: 'running', holdQuestion: true, holdFollow: true, settleAskRemotely: true })
    const pending = harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'ask me something' }, harness.exec)
    await waitFor(() => harness.questionCalls.length === 1)
    const request = harness.questionCalls[0] as { signal: AbortSignal }
    expect(request.signal.aborted).toBe(false)
    await waitFor(() => request.signal.aborted)
    expect(harness.calls.filter(call => call.method === 'answer')).toHaveLength(0)
    harness.abortExec()
    const result = await pending
    const askLine = (result.asks as string[])[0]!
    expect(askLine).toContain('decision=cancelled')
    expect(askLine).toContain('settled elsewhere')
  })

  it('peer_sessions lists caller pairings with bound remoteSessionId and latch summary', async () => {
    const harness = createHarness()
    const result = await harness.tools.get('peer_sessions')!.execute({}, harness.exec)
    expect(result).toMatchObject({ ok: true, device: 'serverlocal' })
    const sessions = result.sessions as Record<string, unknown>[]
    // No filter covers this host (self) plus every paired device.
    expect(sessions.map(row => row.alias)).toEqual(['self', 'scratch'])
    const scratch = sessions.find(row => row.alias === 'scratch')!
    expect(scratch).toMatchObject({
      alias: 'scratch',
      peer: 'serverlocal',
      endpoint: 'https://serverlocal.pike-acrux.ts.net:8443',
      remoteSessionId: 'sess-1',
      exposure: 'debug',
      bound: true,
      latch: 'idle',
      summary: 'idle · no asks',
    })
    const rendered = harness.tools.get('peer_sessions')!.output.render({}, result)[0]!.text
    expect(rendered).toContain('session sess-1')
    expect(rendered).toContain('latch=idle')
    expect(rendered).toContain('idle · no asks')
  })

  it('peer_sessions reports an unreachable host per row and filters by alias', async () => {
    const failing = createHarness({ networkFail: true })
    const result = await failing.tools.get('peer_sessions')!.execute({}, failing.exec)
    expect(result.ok).toBe(true)
    const rows = result.sessions as Record<string, unknown>[]
    const row = rows.find(candidate => candidate.alias === 'scratch')!
    expect((row.error as Record<string, unknown>).code).toBe('device_offline')
    expect(failing.tools.get('peer_sessions')!.output.render({}, result)[0]!.text).toContain('unreachable')
    const missing = await failing.tools.get('peer_sessions')!.execute({ alias: 'nope' }, failing.exec)
    expect(missing.ok).toBe(false)
    expect(String((missing.error as Record<string, unknown>).message))
      .toContain('no caller-role pairing with alias or device "nope"; available: scratch → serverlocal')
  })

  it('leaves a local ask answerable while a non-approval follow stays open, then relays the answer', async () => {
    // askLatch running: latch alone does not trigger the early return, the card
    // stays linked to the open follow, and the operator's decision relays.
    const harness = createHarness({ ask: APPROVAL_ASK, askLatch: 'running', holdApproval: true, holdFollow: true })
    const pending = harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'rm the dir' }, harness.exec)
    await waitFor(() => harness.approvalCalls.length === 1)
    const request = harness.approvalCalls[0] as { signal: AbortSignal }
    expect(request.signal.aborted).toBe(false)
    harness.settleApproval('allowed-once')
    await waitFor(() => harness.calls.some(call => call.method === 'answer'))
    expect(harness.calls.find(call => call.method === 'answer')!.args).toMatchObject({
      answer: { kind: 'approval', outcome: 'allowed-once' },
    })
    harness.abortExec()
    const result = await pending
    expect(result.pending).toBe(true)
    expect((result.asks as string[])[0]).toContain('relay=settled')
  })

  it('relays a local rejection as rejected', async () => {
    const harness = createHarness({ ask: APPROVAL_ASK })
    harness.setApprovalDecision('rejected')
    await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'rm the dir' }, harness.exec)
    expect(harness.calls.find(call => call.method === 'answer')!.args).toMatchObject({ answer: { kind: 'approval', outcome: 'rejected' } })
  })

  it('reports peer/conflict instead of retrying when another participant answered', async () => {
    const harness = createHarness({ ask: APPROVAL_ASK, answerError: 'peer/conflict' })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'rm the dir' }, harness.exec)
    const askLine = (result.asks as string[])[0]!
    expect(askLine).toContain('relay=conflict')
    expect(askLine).toContain('not retried')
    expect(harness.calls.filter(call => call.method === 'answer')).toHaveLength(1)
  })

  it('records a durable notice and leaves the ask answerable when the approval service is absent', async () => {
    const harness = createHarness({ ask: APPROVAL_ASK, withApproval: false })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'rm the dir' }, harness.exec)
    expect((result.asks as string[])[0]).toContain('decision=unsurfaced')
    expect(harness.calls.filter(call => call.method === 'answer')).toHaveLength(0)
    expect(existsSync(harness.noticesPath)).toBe(true)
    const notice = readFileSync(harness.noticesPath, 'utf8')
    expect(notice).toContain('"askId":"ask-1"')
    expect(notice).toContain('local approval service unavailable')
  })

  it('requires an alias on peer_asks, peer_cancel, and peer_switch_model', async () => {
    const harness = createHarness()
    for (const name of ['peer_asks', 'peer_cancel', 'peer_switch_model']) {
      await expect(harness.tools.get(name)!.execute({}, harness.exec)).rejects.toThrow('alias must be a non-empty string')
    }
  })

  it('withdraws only the paused card whose ask settled elsewhere', async () => {
    const second = { ...APPROVAL_ASK, askId: 'ask-2', reason: 'bash rule "mv" requires approval' }
    const harness = createHarness({ asks: [APPROVAL_ASK, second], holdApproval: true, settleAskRemotelyIds: ['ask-1'], noFinalState: true })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'rm the dir' }, harness.exec)
    expect(result).toMatchObject({ status: 'waiting_approval' })
    expect(harness.approvalCalls).toHaveLength(2)
    const firstSignal = (harness.approvalCalls[0] as { signal: AbortSignal }).signal
    const secondSignal = (harness.approvalCalls[1] as { signal: AbortSignal }).signal
    await waitFor(() => firstSignal.aborted, 3000)
    expect(firstSignal.aborted).toBe(true)
    expect(secondSignal.aborted).toBe(false)
  })

  it('keeps a paused approval card after the tool signal aborts and withdraws it on bridge unload', async () => {
    const bridge = new AbortController()
    const harness = createHarness({ ask: APPROVAL_ASK, holdApproval: true, bridgeSignal: bridge.signal })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'rm the dir' }, harness.exec)
    expect(result).toMatchObject({ status: 'waiting_approval' })
    const signal = (harness.approvalCalls[0] as { signal: AbortSignal }).signal
    expect(signal.aborted).toBe(false)
    harness.abortExec()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(signal.aborted).toBe(false)
    bridge.abort()
    await waitFor(() => signal.aborted, 2000)
    expect(signal.aborted).toBe(true)
  })

  it('keeps a paused question card after the tool signal aborts and withdraws it on bridge unload', async () => {
    const bridge = new AbortController()
    const harness = createHarness({ ask: QUESTION_ASK, holdQuestion: true, bridgeSignal: bridge.signal })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'ask me something' }, harness.exec)
    expect(result).toMatchObject({ status: 'waiting_approval' })
    const signal = (harness.questionCalls[0] as { signal: AbortSignal }).signal
    expect(signal.aborted).toBe(false)
    harness.abortExec()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(signal.aborted).toBe(false)
    bridge.abort()
    await waitFor(() => signal.aborted, 2000)
    expect(signal.aborted).toBe(true)
  })

  it('withdraws a paused local card when the ask settles elsewhere', async () => {
    const harness = createHarness({ ask: APPROVAL_ASK, holdApproval: true, settleAskRemotely: true })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'rm the dir' }, harness.exec)
    expect(result).toMatchObject({ status: 'waiting_approval' })
    const signal = (harness.approvalCalls[0] as { signal: AbortSignal }).signal
    expect(signal.aborted).toBe(false)
    await waitFor(() => signal.aborted, 3000)
    expect(signal.aborted).toBe(true)
  })

  it('aborts a paused local card when the bridge unloads', async () => {
    const bridge = new AbortController()
    const harness = createHarness({ ask: APPROVAL_ASK, holdApproval: true, bridgeSignal: bridge.signal })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'rm the dir' }, harness.exec)
    expect(result).toMatchObject({ status: 'waiting_approval' })
    const signal = (harness.approvalCalls[0] as { signal: AbortSignal }).signal
    expect(signal.aborted).toBe(false)
    bridge.abort()
    await waitFor(() => signal.aborted, 2000)
    expect(signal.aborted).toBe(true)
  })

  it('tells the calling agent about a dispatch ask before the local card blocks', async () => {
    const notices: string[] = []
    const harness = createHarness({
      ask: APPROVAL_ASK,
      holdApproval: true,
      deliverNotice: (_agent, text) => { notices.push(text); return true },
    })
    const dispatched = await harness.tools.get('peer_dispatch')!.execute({ device: 'scratch', task: 'rm the dir' }, harness.exec)
    expect(dispatched).toMatchObject({ ok: true })
    await waitFor(() => notices.some(text => text.includes('ask-1')))
    expect(notices.some(text => text.includes('peer_answer'))).toBe(true)
    expect(harness.approvalCalls).toHaveLength(1)
    expect((harness.approvalCalls[0] as { signal: AbortSignal }).signal.aborted).toBe(false)
  })

  it('peer_answer settles an exec ask through peer.exec.answer', async () => {
    const harness = createHarness({
      execPending: [{ askId: 'exec-1', kind: 'exec', command: 'ls', createdAt: 1 }],
      execResult: { status: 'pending' },
    })
    // The agent that wants to run the command cannot approve it by itself.
    const own = await harness.tools.get('peer_answer')!.execute(
      { alias: 'scratch', askId: 'exec-1', outcome: 'allowed-once' }, harness.exec,
    )
    expect(own).toMatchObject({ ok: false, settled: false, error: { code: 'peer/forbidden' } })
    expect(harness.calls.some(call => call.method === 'peer.exec/answer')).toBe(false)
    const result = await harness.tools.get('peer_answer')!.execute(
      { alias: 'scratch', askId: 'exec-1', outcome: 'allowed-once', userConfirmed: true }, harness.exec,
    )
    expect(result).toMatchObject({ ok: true, alias: 'scratch', askId: 'exec-1', settled: true, confirmation: 'confirmed' })
    expect(harness.calls.some(call => call.method === 'peer.exec/answer' && call.args.askId === 'exec-1')).toBe(true)
  })

  it('peer_answer rejects an exec ask without a user confirmation', async () => {
    const harness = createHarness({
      execPending: [{ askId: 'exec-1', kind: 'exec', command: 'ls', createdAt: 1 }],
      execResult: { status: 'pending' },
    })
    const result = await harness.tools.get('peer_answer')!.execute(
      { alias: 'scratch', askId: 'exec-1', outcome: 'rejected' }, harness.exec,
    )
    expect(result).toMatchObject({ ok: true, settled: true })
    expect(harness.calls.some(call => call.method === 'peer.exec/answer' && call.args.outcome === 'rejected')).toBe(true)
  })

  it('peer_answer tells the agent when the user already answered an exec ask', async () => {
    const harness = createHarness({
      execPending: [],
      execResult: { status: 'done', kind: 'exec', value: { stdout: 'ok', code: 0 } },
    })
    const result = await harness.tools.get('peer_answer')!.execute(
      { alias: 'scratch', askId: 'exec-1', outcome: 'allowed-once' }, harness.exec,
    )
    expect(result).toMatchObject({ ok: true, alreadyAnswered: true, settled: true })
    expect(String(result.note)).toContain('already answered')
    expect(harness.calls.some(call => call.method === 'peer.exec/answer')).toBe(false)
  })

  it('passes the user confirmation to a host that supports it and never to an older one', async () => {
    const args = { alias: 'scratch', askId: 'ask-1', outcome: 'allowed-once', userConfirmed: true }
    const current = createHarness({ capabilities: ['ask-idempotent-answer', 'session-approvals'] })
    await current.tools.get('peer_answer')!.execute(args, current.exec)
    expect(current.calls.find(call => call.method === 'answer')!.args.userConfirmed).toBe(true)
    const older = createHarness({ capabilities: ['ask-idempotent-answer'] })
    await older.tools.get('peer_answer')!.execute(args, older.exec)
    expect(older.calls.find(call => call.method === 'answer')!.args).not.toHaveProperty('userConfirmed')
    const unconfirmed = createHarness({ capabilities: ['ask-idempotent-answer', 'session-approvals'] })
    await unconfirmed.tools.get('peer_answer')!.execute({ ...args, userConfirmed: false }, unconfirmed.exec)
    expect(unconfirmed.calls.find(call => call.method === 'answer')!.args).not.toHaveProperty('userConfirmed')
  })

  it('tells the agent to ask its user when the host refuses a needs-user ask', async () => {
    const harness = createHarness({ answerError: 'peer/forbidden', answerReason: 'needs-user' })
    const result = await harness.tools.get('peer_answer')!.execute({ alias: 'scratch', askId: 'ask-1', outcome: 'allowed-once' }, harness.exec)
    expect(result).toMatchObject({ ok: false, settled: false })
    expect(String(result.note)).toContain('userConfirmed: true')
  })

  it('peer_answer reports conflicts and settles approvals', async () => {
    const harness = createHarness()
    const settled = await harness.tools.get('peer_answer')!.execute({ alias: 'scratch', askId: 'ask-1', outcome: 'allowed-once' }, harness.exec)
    expect(settled).toMatchObject({ ok: true, settled: true })
    const conflicting = createHarness({ answerError: 'peer/conflict' })
    const failed = await conflicting.tools.get('peer_answer')!.execute({ alias: 'scratch', askId: 'ask-1', outcome: 'rejected' }, conflicting.exec)
    expect(failed.ok).toBe(false)
    expect(String(failed.note)).toContain('peer/conflict')
    expect(failed.settled).toBe(false)
  })

  it('peer_cancel reports the remote turn state', async () => {
    const harness = createHarness()
    const result = await harness.tools.get('peer_cancel')!.execute({ alias: 'scratch' }, harness.exec)
    expect(result).toMatchObject({ ok: true, cancelled: true })
  })

  it('peer_asks lists pending remote asks', async () => {
    const harness = createHarness()
    const result = await harness.tools.get('peer_asks')!.execute({ alias: 'scratch' }, harness.exec)
    expect(result).toMatchObject({ ok: true, alias: 'scratch', latch: 'idle', asks: [] })
  })

  it('surfaces a remote question locally, relays the selected label, and returns it as a pending ask', async () => {
    const harness = createHarness({ ask: QUESTION_ASK })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'ask me something' }, harness.exec)
    expect(result).toMatchObject({ ok: false, pending: true, status: 'waiting_approval' })
    expect(result.pendingAsks).toEqual([{
      askId: 'ask-q1',
      kind: 'question',
      toolName: '',
      reason: '',
      questions: [{ id: 'colour', question: 'Pick a colour', multiSelect: false, options: ['red', 'blue'] }],
      since: 2,
    }])
    expect(harness.questionCalls).toHaveLength(1)
    const request = harness.questionCalls[0] as { questions: Array<Record<string, unknown>> }
    expect(request.questions[0]).toMatchObject({ id: 'colour', question: 'Pick a colour', options: [{ label: 'red' }, { label: 'blue' }] })
    const answerCall = harness.calls.find(call => call.method === 'answer')
    expect(answerCall!.args).toMatchObject({
      askId: 'ask-q1',
      answer: { kind: 'question', answer: { answers: [{ id: 'colour', selected: ['blue'] }] } },
    })
    const askLine = (result.asks as string[])[0]!
    expect(askLine).toContain('selected=blue')
    expect(askLine).toContain('relay=settled')
  })

  it('records a durable notice with the options and never auto-answers when no local answerer accepts', async () => {
    const harness = createHarness({ ask: QUESTION_ASK, questionRefusal: true })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'ask me something' }, harness.exec)
    expect(harness.questionCalls).toHaveLength(1)
    expect(harness.calls.filter(call => call.method === 'answer')).toHaveLength(0)
    const askLine = (result.asks as string[])[0]!
    expect(askLine).toContain('decision=unsurfaced')
    expect(askLine).toContain('options: red, blue')
    const notice = readFileSync(harness.noticesPath, 'utf8')
    expect(notice).toContain('"askId":"ask-q1"')
    expect(notice).toContain('"question":"Pick a colour"')
    expect(notice).toContain('local question answerer declined')
  })

  it('peer_answer rejects a malformed question selection with the reason and sends nothing', async () => {
    const harness = createHarness({ ask: QUESTION_ASK })
    const result = await harness.tools.get('peer_answer')!.execute({
      alias: 'scratch',
      askId: 'ask-q1',
      answers: [{ id: 'colour', selected: ['green'] }],
    }, harness.exec)
    expect(result.ok).toBe(false)
    const error = result.error as Record<string, unknown>
    expect(error.code).toBe('gateway/bad-request')
    expect(String(error.message)).toContain('"green" is not an option of question "colour"')
    expect(harness.calls.filter(call => call.method === 'answer')).toHaveLength(0)
  })

  it('peer_answer answers a question ask with validated labels', async () => {
    const harness = createHarness({ ask: QUESTION_ASK })
    const result = await harness.tools.get('peer_answer')!.execute({
      alias: 'scratch',
      askId: 'ask-q1',
      answers: [{ id: 'colour', selected: ['red'] }],
    }, harness.exec)
    expect(result).toMatchObject({ ok: true, settled: true, note: 'question settled; the first answer won' })
    expect(harness.calls.find(call => call.method === 'answer')!.args).toMatchObject({
      answer: { kind: 'question', answer: { answers: [{ id: 'colour', selected: ['red'] }] } },
    })
  })

  it('peer_asks exposes question ids and option labels', async () => {
    const harness = createHarness({ ask: QUESTION_ASK })
    const result = await harness.tools.get('peer_asks')!.execute({ alias: 'scratch' }, harness.exec)
    expect(result).toMatchObject({
      ok: true,
      asks: [{ askId: 'ask-q1', kind: 'question', questions: [{ id: 'colour', question: 'Pick a colour', options: ['red', 'blue'] }] }],
    })
    const rendered = harness.tools.get('peer_asks')!.output.render({}, result)[0]!.text
    expect(rendered).toContain('options: red, blue')
  })

  it('folds a reconnect snapshot replay without doubling the answer', async () => {
    const harness = createHarness({ replay: true })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'do the thing' }, harness.exec)
    expect(result).toMatchObject({ ok: true, settled: true, turn: 1, terminal: 'completed' })
    expect(result.answer).toBe('remote answer text')
  })

  it('keeps following past the first terminal while descendants are live', async () => {
    const harness = createHarness({ secondTurn: 'FINAL SUMMARY: children settled' })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'fan out' }, harness.exec)
    expect(result).toMatchObject({ ok: true, settled: true, turn: 2, terminal: 'completed' })
    expect(result.answer).toBe('FINAL SUMMARY: children settled')
  })

  it('reports a terminal that arrived while the session was still busy as pending', async () => {
    const harness = createHarness({ secondTurn: 'too late', noFinalState: true })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'fan out', waitMs: 40 }, harness.exec)
    expect(result).toMatchObject({ ok: false, pending: true, settled: false, turn: 2, terminal: 'completed' })
    expect(String(result.note)).toContain('live descendant')
  })

  it('ignores a third-party turn that ended before our prompt was admitted', async () => {
    const harness = createHarness({ prelude: true, thirdPartyOnly: true })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'ours', waitMs: 40 }, harness.exec)
    expect(result.pending).toBe(true)
    expect(result.answer).toBe('')
    expect(result.turn).toBeUndefined()
    expect(result.terminal).toBeUndefined()
  })

  it('reports a host-accepted prompt as admitted before any turn of ours starts', async () => {
    const harness = createHarness({ prelude: true, stopAfterPrelude: true })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'ours', waitMs: 40 }, harness.exec)
    expect(result).toMatchObject({ ok: false, pending: true, admitted: true })
    expect(result.terminal).toBeUndefined()
    expect(result.answer).toBe('')
  })

  it("keeps our turn's answer when a different operator's prompt opens a later turn", async () => {
    const harness = createHarness({ foreignPrompt: 'their answer' })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'ours' }, harness.exec)
    expect(result).toMatchObject({ ok: true, settled: true, superseded: true, turn: 1, terminal: 'completed' })
    expect(result.answer).toBe('remote answer text')
    const rendered = harness.tools.get('peer_ask')!.output.render({}, result)[0]!.text
    expect(rendered).toContain('different operator')
  })

  it("does not report an earlier turn's answer under a later turn's terminal", async () => {
    const harness = createHarness({ silentSecondTurn: true })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'ours' }, harness.exec)
    expect(result).toMatchObject({ ok: false, settled: true, turn: 2, terminal: 'error' })
    expect(result.answer).toBe('')
  })

  it('keeps the answer committed by a turn that ended in error', async () => {
    const harness = createHarness({ ourTurnError: true })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'ours' }, harness.exec)
    expect(result).toMatchObject({ ok: false, settled: true, turn: 1, terminal: 'error' })
    expect(result.answer).toBe('remote answer text')
  })

  it('renders a cancelled settled turn informatively instead of an empty failure', async () => {
    const harness = createHarness({ ourTurnCancelled: true })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'ours' }, harness.exec)
    expect(result).toMatchObject({ ok: false, settled: true, turn: 1, terminal: 'cancelled' })
    // The text committed before the cancellation is still returned.
    expect(result.answer).toBe('remote answer text')
    const rendered = harness.tools.get('peer_ask')!.output.render({}, result)[0]!.text
    expect(rendered).toContain('REMOTE TURN CANCELLED on scratch (session sess-1, turn 1).')
    expect(rendered).toContain('remote answer text')
    expect(rendered).not.toContain('peer_ask failed')
    expect(rendered).not.toContain('unknown')
  })

  it('renders a target-unreachable peer_ask once, without doubling the prefix', async () => {
    const harness = createHarness({ networkFail: true })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'hi' }, harness.exec)
    expect(result.ok).toBe(false)
    const rendered = harness.tools.get('peer_ask')!.output.render({}, result)[0]!.text
    expect(rendered.match(/REMOTE TARGET UNREACHABLE/g)).toHaveLength(1)
    expect(rendered).toContain('https://serverlocal.pike-acrux.ts.net:8443')
    // The structured message keeps the loud prefix for non-render consumers.
    expect(String((result.error as Record<string, unknown>).message)).toContain('REMOTE TARGET UNREACHABLE:')
  })

  it('fast-fails with host_unreachable when the host stops answering mid-follow', async () => {
    const harness = createHarness({ holdFollow: true, probeIntervalMs: 25, probeDownAfterMs: 10 })
    const started = Date.now()
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'do the thing', waitMs: 5000 }, harness.exec)
    const elapsed = Date.now() - started
    expect(result).toMatchObject({
      ok: false,
      pending: true,
      status: 'host_unreachable',
      settled: false,
      alias: 'scratch',
      sessionId: 'sess-1',
      admitted: true,
    })
    expect(result.resumed).toBeUndefined()
    expect(String(result.requestId)).toContain('peer-bridge-')
    // Last observed follow position is reported, not dropped.
    expect(result.cursor).toBeGreaterThanOrEqual(10)
    expect(typeof result.latch).toBe('string')
    expect(String(result.note)).toContain('may be asleep')
    expect(String(result.note)).toContain('NOT cancelled')
    // Fast-fail, long before waitMs, and without cancelling the remote turn.
    expect(elapsed).toBeLessThan(1000)
    expect(harness.probeCalls()).toBeGreaterThanOrEqual(1)
    expect(harness.calls.filter(call => call.method === 'cancel')).toHaveLength(0)
    const rendered = harness.tools.get('peer_ask')!.output.render({}, result)[0]!.text
    expect(rendered).toContain('REMOTE TARGET WENT SILENT')
    expect(rendered).toContain('session sess-1')
    expect(rendered).toContain(`resume: ${JSON.stringify(String(result.requestId))}`)
  })

  it('preserves the pending ask record when the host dies mid-follow', async () => {
    const harness = createHarness({
      ask: APPROVAL_ASK, askLatch: 'running', holdApproval: true, holdFollow: true,
      probeIntervalMs: 25, probeDownAfterMs: 10,
    })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'rm the dir', waitMs: 5000 }, harness.exec)
    expect(result.status).toBe('host_unreachable')
    expect(result.pendingAsks).toEqual([{
      askId: 'ask-1',
      kind: 'approval',
      toolName: 'bash',
      reason: 'bash rule "rm" requires approval',
      questions: [],
      since: 1,
    }])
    expect((result.asks as string[])[0]).toContain('ask-1')
    // The ask is left answerable: never auto-answered, never mislabeled.
    expect(harness.calls.filter(call => call.method === 'answer')).toHaveLength(0)
  })

  it('keeps waiting when the host is reachable but the turn is silent', async () => {
    const harness = createHarness({ holdFollow: true, probeIntervalMs: 25 })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'do the thing', waitMs: 200 }, harness.exec)
    expect(result).toMatchObject({ ok: false, pending: true, alias: 'scratch' })
    // No host_unreachable: a reachable host is never abandoned mid-generation.
    expect(result.status).toBeUndefined()
    expect(String(result.note)).toContain('no terminal within 200ms')
    expect(harness.probeCalls()).toBeGreaterThanOrEqual(2)
  })

  it('probeIntervalMs 0 disables the reachability probe', async () => {
    const harness = createHarness({ holdFollow: true, probeIntervalMs: 0 })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'do the thing', waitMs: 120 }, harness.exec)
    expect(result).toMatchObject({ ok: false, pending: true })
    expect(result.status).toBeUndefined()
    expect(harness.probeCalls()).toBe(0)
  })

  it('confirms a settled quiet window against a fresh state read', async () => {
    const harness = createHarness({ stateLatch: 'running', stateDescendants: 1 })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'do the thing' }, harness.exec)
    expect(result).toMatchObject({ ok: false, pending: true, settled: false, turn: 1, terminal: 'completed' })
    expect(String(result.note)).toContain('live descendant')
  })

  it('does not confirm a lost answer reply just because the ask disappeared', async () => {
    const harness = createHarness({ ask: APPROVAL_ASK, answerTransportLost: true })
    const result = await harness.tools.get('peer_answer')!.execute({ alias: 'scratch', askId: 'ask-1', outcome: 'allowed-once' }, harness.exec)
    expect(result).toMatchObject({ ok: false, settled: false, confirmation: 'lost' })
    expect(String(result.note)).toContain('no longer pending')
  })

  it('keeps a transport failure when the confirming read still shows the ask', async () => {
    const harness = createHarness({ ask: APPROVAL_ASK, answerTransportFail: true })
    const result = await harness.tools.get('peer_answer')!.execute({ alias: 'scratch', askId: 'ask-1', outcome: 'allowed-once' }, harness.exec)
    expect(result.ok).toBe(false)
    expect((result.error as Record<string, unknown>).code).toBe('peer/target-unreachable')
  })

  it('reports a cancel whose confirmation was lost when no turn is running', async () => {
    const harness = createHarness({ cancelTransportFail: true })
    const result = await harness.tools.get('peer_cancel')!.execute({ alias: 'scratch' }, harness.exec)
    expect(result).toMatchObject({ ok: true, cancelled: false, confirmation: 'lost' })
    expect(String(result.note)).toContain('no active turn')
  })

  it('fails loud on an unknown alias', async () => {
    const harness = createHarness()
    await expect(harness.tools.get('peer_status')!.execute({ alias: 'nope' }, harness.exec))
      .rejects.toThrowError('no caller-role pairing with alias or device "nope"; available: scratch → serverlocal')
  })

  it('peer_ask names the available aliases and their targets for an unknown alias', async () => {
    // The fleet convention resolves one alias both directions: asking for the
    // target host name is the confusion this listing prevents.
    const harness = createHarness()
    await expect(harness.tools.get('peer_ask')!.execute({ alias: 'ghost-device', message: 'hi' }, harness.exec))
      .rejects.toThrowError('no caller-role pairing with alias or device "ghost-device"; available: scratch → serverlocal')
  })

  it('states in the peer_status and peer_ask descriptions that the alias names the pairing, not the host', () => {
    const harness = createHarness()
    for (const name of ['peer_status', 'peer_ask']) {
      const description = harness.tools.get(name)!.description
      expect(description).toContain('The alias names the pairing (the member device in the fleet convention)')
      expect(description).toContain('it is NOT the target host name')
    }
  })

  it('documents the waiting_approval early return and the resume flow in the peer_ask description', () => {
    const description = createHarness().tools.get('peer_ask')!.description
    expect(description).toContain('waiting_approval')
    expect(description).toContain('peer_asks/peer_answer')
    expect(description).toContain('resume set to the returned requestId')
    expect(description).toContain('host_unreachable')
  })

  it('peer_models refuses a host without model discovery with a clear upgrade message', async () => {
    const harness = createHarness()
    const result = await harness.tools.get('peer_models')!.execute({ alias: 'scratch' }, harness.exec)
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'peer/capability-missing', message: 'host does not advertise model-discovery; upgrade the host' },
    })
    expect(harness.calls.some(call => call.method === 'models')).toBe(false)
  })

  it('peer_models forwards the filter, cursor, and limit and reports chain states and policy', async () => {
    const harness = createHarness({ capabilities: ['state-latch', 'model-discovery'] })
    const result = await harness.tools.get('peer_models')!.execute(
      { alias: 'scratch', cursor: 'c1', limit: 5, zeroPrice: true, tools: true },
      harness.exec,
    )
    expect(result).toMatchObject({ ok: true, alias: 'scratch', nextCursor: 'more' })
    expect(harness.calls.find(call => call.method === 'models')!.args).toMatchObject({
      alias: 'scratch',
      participant: { kind: 'peer', name: 'serverlocal', device: 'serverlocal' },
      filter: { zeroPrice: true, tools: true },
      cursor: 'c1',
      limit: 5,
    })
    const rendered = harness.tools.get('peer_models')!.output.render({}, result)[0]!.text
    expect(rendered).toContain('antigravity/b cooldown until')
    expect(rendered).toContain('antigravity/c deprecated')
    expect(rendered).toContain('free routes only')
    expect(rendered).toContain('more routes available')
  })

  it('peer_models rejects malformed arguments without calling the host', async () => {
    const harness = createHarness({ capabilities: ['model-discovery'] })
    const badLimit = await harness.tools.get('peer_models')!.execute({ alias: 'scratch', limit: -1 }, harness.exec)
    expect(badLimit).toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    const badFilter = await harness.tools.get('peer_models')!.execute({ alias: 'scratch', tools: 'yes' }, harness.exec)
    expect(badFilter.ok).toBe(false)
    expect(harness.calls.some(call => call.method === 'models')).toBe(false)
  })

  it('peer_switch_model refuses a host without model switching with a clear upgrade message', async () => {
    const harness = createHarness()
    const result = await harness.tools.get('peer_switch_model')!.execute({ alias: 'scratch', provider: 'antigravity', model: 'a' }, harness.exec)
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'peer/capability-missing', message: 'host does not advertise model-switch; upgrade the host' },
    })
    expect(harness.calls.some(call => call.method === 'selectModel')).toBe(false)
  })

  it('peer_switch_model switches a route with a generated requestId and reports previous and replay', async () => {
    const harness = createHarness({ capabilities: ['model-switch'] })
    const result = await harness.tools.get('peer_switch_model')!.execute(
      { alias: 'scratch', provider: 'antigravity', model: 'a', reasoningEffort: 'high' },
      harness.exec,
    )
    expect(result).toMatchObject({
      ok: true,
      alias: 'scratch',
      selection: { provider: 'antigravity', model: 'a', reasoningEffort: 'high' },
      previous: { provider: 'antigravity', model: 'old' },
      replayed: false,
    })
    expect(String(result.requestId)).toMatch(/^peer-bridge-/u)
    expect(harness.calls.find(call => call.method === 'selectModel')!.args).toMatchObject({
      target: { kind: 'alias', alias: 'scratch' },
      participant: { kind: 'peer', name: 'serverlocal', device: 'serverlocal' },
      requestId: result.requestId,
      provider: 'antigravity',
      model: 'a',
      reasoningEffort: 'high',
    })
    const rendered = harness.tools.get('peer_switch_model')!.output.render({}, result)[0]!.text
    expect(rendered).toContain('switched scratch to antigravity/a')
    expect(rendered).toContain('previous route antigravity/old')
  })

  it('peer_switch_model switches by chain and reuses a supplied requestId', async () => {
    const harness = createHarness({ capabilities: ['model-switch'] })
    const result = await harness.tools.get('peer_switch_model')!.execute(
      { alias: 'scratch', chain: 'free', requestId: 'sw-replay' },
      harness.exec,
    )
    expect(result).toMatchObject({ ok: true, requestId: 'sw-replay', replayed: true })
    expect(harness.calls.find(call => call.method === 'selectModel')!.args).toMatchObject({
      requestId: 'sw-replay', provider: '', model: '', chain: 'free',
    })
  })

  it('peer_switch_model reports a busy session conflict verbatim', async () => {
    const harness = createHarness({ capabilities: ['model-switch'], switchBusy: true })
    const result = await harness.tools.get('peer_switch_model')!.execute({ alias: 'scratch', provider: 'p', model: 'm' }, harness.exec)
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/conflict', message: 'the session is running' } })
  })

  it('peer_switch_model validates provider/model pairing and requires a route or chain', async () => {
    const harness = createHarness({ capabilities: ['model-switch'] })
    const lone = await harness.tools.get('peer_switch_model')!.execute({ alias: 'scratch', provider: 'p' }, harness.exec)
    expect(String((lone.error as Record<string, unknown>).message)).toBe('peer_switch_model needs provider and model together')
    const none = await harness.tools.get('peer_switch_model')!.execute({ alias: 'scratch' }, harness.exec)
    expect(String((none.error as Record<string, unknown>).message)).toBe('peer_switch_model needs provider+model or a chain')
    expect(harness.calls.some(call => call.method === 'selectModel')).toBe(false)
  })

  it('peer_ask forwards model options and a token ceiling on create, replacing the pairing route', async () => {
    const harness = createHarness({ unbound: true, pairingDoc: ROUTED_PAIRING_DOC })
    const result = await harness.tools.get('peer_ask')!.execute(
      { alias: 'scratch', message: 'hi', chain: 'free', reasoningEffort: 'low', maxTotalTokens: 5000 },
      harness.exec,
    )
    expect(result).toMatchObject({ ok: true, created: true })
    const create = harness.calls.find(call => call.method === 'create')!.args
    expect(create).toMatchObject({ chain: 'free', reasoningEffort: 'low', maxTotalTokens: 5000 })
    // The named chain replaced the pairing's pinned provider/model route.
    expect(create).not.toHaveProperty('provider')
    expect(create).not.toHaveProperty('model')
  })

  it('peer_ask refuses model options on an already bound session and points at peer_switch_model', async () => {
    const harness = createHarness()
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'hi', provider: 'p', model: 'm' }, harness.exec)
    expect(result.ok).toBe(false)
    expect(String((result.error as Record<string, unknown>).message)).toContain('use peer_switch_model')
    expect(harness.calls.some(call => call.method === 'create')).toBe(false)
    expect(harness.calls.some(call => call.method === 'prompt')).toBe(false)
  })

  it('peer_models rejects an empty cursor and a non-boolean zeroPrice', async () => {
    const harness = createHarness({ capabilities: ['model-discovery'] })
    const cursor = await harness.tools.get('peer_models')!.execute({ alias: 'scratch', cursor: '  ' }, harness.exec)
    expect(String((cursor.error as Record<string, unknown>).message)).toBe('cursor must be a non-empty string')
    const zero = await harness.tools.get('peer_models')!.execute({ alias: 'scratch', zeroPrice: 1 }, harness.exec)
    expect(String((zero.error as Record<string, unknown>).message)).toBe('zeroPrice must be a boolean')
    expect(harness.calls.some(call => call.method === 'models')).toBe(false)
  })

  it('peer_switch_model rejects a blank route, an effort without a route, and renders a replay', async () => {
    const harness = createHarness({ capabilities: ['model-switch'] })
    const blank = await harness.tools.get('peer_switch_model')!.execute({ alias: 'scratch', provider: ' ', model: 'm' }, harness.exec)
    expect(String((blank.error as Record<string, unknown>).message)).toBe('provider must be a non-empty string')
    const effort = await harness.tools.get('peer_switch_model')!.execute({ alias: 'scratch', reasoningEffort: 'high' }, harness.exec)
    expect(String((effort.error as Record<string, unknown>).message)).toBe('peer_switch_model needs provider+model or a chain')
    const replayed = await harness.tools.get('peer_switch_model')!.execute(
      { alias: 'scratch', chain: 'free', requestId: 'sw-replay' },
      harness.exec,
    )
    const rendered = harness.tools.get('peer_switch_model')!.output.render({}, replayed)[0]!.text
    expect(rendered).toContain('this exact switch was already applied')
  })

  it('peer_ask rejects create-time options that name no route', async () => {
    const harness = createHarness({ unbound: true })
    const effort = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'hi', reasoningEffort: 'high' }, harness.exec)
    expect(String((effort.error as Record<string, unknown>).message)).toBe('a reasoning effort needs provider+model or a chain to apply to')
    const lone = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'hi', provider: 'p' }, harness.exec)
    expect(String((lone.error as Record<string, unknown>).message)).toBe('peer_ask needs provider and model together')
    const ceiling = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'hi', maxTotalTokens: 0 }, harness.exec)
    expect(String((ceiling.error as Record<string, unknown>).message)).toBe('maxTotalTokens must be a positive integer')
    expect(harness.calls.some(call => call.method === 'create')).toBe(false)
  })

  it('peer_ask refuses create-time options on a resume', async () => {
    const harness = createHarness()
    const result = await harness.tools.get('peer_ask')!.execute(
      { alias: 'scratch', resume: 'peer-bridge-prior', chain: 'free' },
      harness.exec,
    )
    expect(result.ok).toBe(false)
    expect(String((result.error as Record<string, unknown>).message)).toContain('resume cannot change the model')
    expect(harness.calls.some(call => call.method === 'prompt')).toBe(false)
  })

  it('peer_ask surfaces a host routing refusal verbatim', async () => {
    const harness = createHarness({
      unbound: true,
      createFailure: { code: 'peer/forbidden', message: 'routing policy refused the requested model (model-not-allowed)' },
    })
    const result = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'hi', provider: 'p', model: 'm' }, harness.exec)
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'peer/forbidden', message: 'routing policy refused the requested model (model-not-allowed)' },
    })
  })

  it('sends outboundToken as Authorization bearer and never leaks it in tool output or errors', async () => {
    const secret = 'outbound-bearer-secret-999'
    const doc = [
      'version: 1',
      'device: serverlocal',
      'pairings:',
      '  - alias: scratch',
      '    peer: serverlocal',
      '    exposure: debug',
      '    endpoint: https://serverlocal.pike-acrux.ts.net:8443',
      '    tokenHash: sha256$0000000000000000000000000000000000000000000000000000000000000000',
      `    outboundToken: ${secret}`,
      '    create:',
      '      cwd: /tmp/scratch-work',
      '      allowAgentPresets: [standard]',
      '',
    ].join('\n')
    const harness = createHarness({ pairingDoc: doc })
    const status = await harness.tools.get('peer_status')!.execute({ alias: 'scratch' }, harness.exec)
    expect(status.ok).toBe(true)
    expect(harness.calls[0]!.headers.authorization).toBe(`Bearer ${secret}`)
    const statusRendered = harness.tools.get('peer_status')!.output.render({}, status)[0]!.text
    expect(JSON.stringify(status)).not.toContain(secret)
    expect(statusRendered).not.toContain(secret)

    const sessions = await harness.tools.get('peer_sessions')!.execute({ alias: 'scratch' }, harness.exec)
    expect(sessions.ok).toBe(true)
    expect(harness.calls.at(-1)!.headers.authorization).toBe(`Bearer ${secret}`)
    const sessionsRendered = harness.tools.get('peer_sessions')!.output.render({}, sessions)[0]!.text
    expect(JSON.stringify(sessions)).not.toContain(secret)
    expect(sessionsRendered).not.toContain(secret)

    const failing = createHarness({ pairingDoc: doc, networkFail: true })
    const failedStatus = await failing.tools.get('peer_status')!.execute({ alias: 'scratch' }, failing.exec)
    expect(failedStatus.ok).toBe(false)
    expect(JSON.stringify(failedStatus)).not.toContain(secret)
    expect(failing.tools.get('peer_status')!.output.render({}, failedStatus)[0]!.text).not.toContain(secret)
  })

})


describe('worker-mode remote ask refusal', () => {
  it('surfaces no local card and refuses peer_answer without an end-to-end binding', async () => {
    const harness = createHarness({ ask: APPROVAL_ASK, remoteApprovals: false })
    const ask = await harness.tools.get('peer_ask')!.execute({ alias: 'scratch', message: 'worker unbound ask' }, harness.exec)
    expect(ask).toMatchObject({ ok: false, pending: true, status: 'waiting_approval' })
    expect(harness.approvalCalls).toEqual([])
    expect(harness.calls.filter(call => call.method === 'answer')).toEqual([])
    const answer = await harness.tools.get('peer_answer')!.execute({ alias: 'scratch', askId: 'ask-1', outcome: 'allowed-once' }, harness.exec)
    expect(answer).toMatchObject({ ok: false, error: { code: 'peer/forbidden' } })
    expect(harness.calls.filter(call => call.method === 'answer')).toEqual([])
  })
})

describe('userConfirmed schema', () => {
  it('declares userConfirmed on peer_settings_set', () => {
    const harness = createHarness()
    const tool = harness.tools.get('peer_settings_set') as unknown as { parameters?: { properties?: Record<string, unknown> } }
    expect(tool.parameters?.properties?.userConfirmed).toMatchObject({ type: 'boolean' })
  })
})
