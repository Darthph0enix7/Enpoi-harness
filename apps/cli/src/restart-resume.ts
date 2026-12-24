/**
 * Seamless harness restart: durable in-flight-turn snapshots, post-boot
 * continuation, and a bounded drain before shutdown.
 *
 * The web Host already repairs a crash tail (`interruptedTurnClosers`) and the
 * clients already reconnect without a reload. What was missing is the *turn*:
 * a SIGTERM during a model step ended the turn as interrupted, and the agent
 * waited for a human. This module records a durable marker while turns run
 * (session, turn, step, in-flight tool calls, undecided approvals, subagent
 * children), drains the process at a step boundary, and after the next boot
 * resumes every recorded session with a developer note describing exactly what
 * was in flight. `state/restart-resume.json` is the restart handoff; a normal
 * stop with no running turn deletes it, so an ordinary stop resumes nothing.
 *
 * Loop safety: a marker entry carries `autoResumes`, incremented on every boot
 * continuation. Past `restart.maxAutoResumes` (default 2) the session is left
 * interrupted and the marker is cleared. A plugin that owns a session can refuse
 * its continuation through the `agent/restart-continue` event.
 * @module @deepseek-ai/dsh/restart-resume
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { resolveCliHome } from './version-identity.ts'

/** Marker schema version; a different version is treated as malformed. */
export const RESUME_MARKER_VERSION = 1

/** Marker location relative to `$DSH_HOME`. */
export const RESUME_MARKER_RELATIVE = join('state', 'restart-resume.json')

/** How long a SIGTERM drain waits for one in-flight step to settle. */
export const DEFAULT_DRAIN_TIMEOUT_MS = 15_000

/** Continuations allowed for one interrupted turn before the loop guard stops. */
export const DEFAULT_MAX_AUTO_RESUMES = 2

/** Poll cadence for the drain's step-boundary check. */
const DRAIN_POLL_MS = 100

/** One in-flight tool call recorded before shutdown. */
export interface ResumeToolCall {
  /** Tool call identity. */
  readonly callId: string
  /** Tool name when the log recorded one. */
  readonly name?: string
  /** Whether the log recorded `tool/call` (the tool may have started). */
  readonly started: boolean
}

/** One approval asked but not decided before shutdown. */
export interface ResumeApproval {
  /** Durable `approval/asked` identity. */
  readonly id: string
  /** Approval the tool would have needed. */
  readonly toolName: string
  /** Tool call the ask belongs to, when recorded. */
  readonly callId?: string
  /** Ask's human-readable reason, when recorded. */
  readonly reason?: string
}

/** One interrupted session's recorded state. */
export interface ResumeSessionRecord {
  /** Session identity. */
  readonly sessionId: string
  /** Open turn number. */
  readonly turn: number
  /** Last committed step within the open turn. */
  readonly step: number
  /** Calls recorded in the open step with no `tool/result`. */
  readonly inFlightTools: readonly ResumeToolCall[]
  /** Approvals recorded inside the open turn without a decision. */
  readonly pendingApprovals: readonly ResumeApproval[]
  /** Subagent children of this session recorded at snapshot time. */
  readonly children: readonly string[]
  /** Continuations already spent for this interrupted turn. */
  readonly autoResumes: number
  /** Whether the session became a subagent child itself. */
  readonly origin?: 'subagent'
}

/** The durable restart handoff. */
export interface ResumeMarker {
  /** {@link RESUME_MARKER_VERSION}. */
  readonly version: number
  /** Profile whose Host owns the marker. */
  readonly profile: string
  /** Unix epoch ms when the snapshot was written. */
  readonly writtenAt: number
  /** Sessions with an open turn, in registration order. */
  readonly sessions: readonly ResumeSessionRecord[]
}

/** Absolute marker path for one harness home. */
export function resumeMarkerPath(home: string = resolveCliHome()): string {
  return join(home, RESUME_MARKER_RELATIVE)
}

/** Parse one marker tolerantly; anything malformed is `undefined`. */
export function parseResumeMarker(raw: string): ResumeMarker | undefined {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  if (candidate.version !== RESUME_MARKER_VERSION) return undefined
  if (typeof candidate.profile !== 'string' || candidate.profile === '') return undefined
  if (typeof candidate.writtenAt !== 'number' || !Number.isFinite(candidate.writtenAt)) return undefined
  if (!Array.isArray(candidate.sessions)) return undefined
  const sessions: ResumeSessionRecord[] = []
  for (const rawSession of candidate.sessions) {
    const session = parseSessionRecord(rawSession)
    if (session !== undefined) sessions.push(session)
  }
  return { version: RESUME_MARKER_VERSION, profile: candidate.profile, writtenAt: candidate.writtenAt, sessions }
}

/** Parse one session record; malformed entries are ignored rather than failing the marker. */
function parseSessionRecord(value: unknown): ResumeSessionRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.sessionId !== 'string' || record.sessionId === '') return undefined
  if (typeof record.turn !== 'number' || !Number.isSafeInteger(record.turn) || record.turn < 0) return undefined
  if (typeof record.step !== 'number' || !Number.isSafeInteger(record.step) || record.step < 0) return undefined
  const tools = Array.isArray(record.inFlightTools)
    ? record.inFlightTools.flatMap((entry): ResumeToolCall[] => {
      if (typeof entry !== 'object' || entry === null) return []
      const call = entry as Record<string, unknown>
      if (typeof call.callId !== 'string' || call.callId === '') return []
      return [{
        callId: call.callId,
        ...(typeof call.name === 'string' && call.name !== '' ? { name: call.name } : {}),
        started: call.started === true,
      }]
    })
    : []
  const approvals = Array.isArray(record.pendingApprovals)
    ? record.pendingApprovals.flatMap((entry): ResumeApproval[] => {
      if (typeof entry !== 'object' || entry === null) return []
      const ask = entry as Record<string, unknown>
      if (typeof ask.id !== 'string' || ask.id === '' || typeof ask.toolName !== 'string' || ask.toolName === '') return []
      return [{
        id: ask.id,
        toolName: ask.toolName,
        ...(typeof ask.callId === 'string' && ask.callId !== '' ? { callId: ask.callId } : {}),
        ...(typeof ask.reason === 'string' && ask.reason !== '' ? { reason: ask.reason } : {}),
      }]
    })
    : []
  const children = Array.isArray(record.children)
    ? record.children.filter((child): child is string => typeof child === 'string' && child !== '')
    : []
  const autoResumes = typeof record.autoResumes === 'number'
    && Number.isSafeInteger(record.autoResumes) && record.autoResumes >= 0
    ? record.autoResumes
    : 0
  return {
    sessionId: record.sessionId,
    turn: record.turn,
    step: record.step,
    inFlightTools: tools,
    pendingApprovals: approvals,
    children,
    autoResumes,
    ...(record.origin === 'subagent' ? { origin: 'subagent' as const } : {}),
  }
}

/** Read the marker without consuming it. */
export function readResumeMarker(home: string = resolveCliHome()): ResumeMarker | undefined {
  let raw: string
  try {
    raw = readFileSync(resumeMarkerPath(home), 'utf8')
  } catch {
    return undefined
  }
  return parseResumeMarker(raw)
}

/** Atomically write the marker (temp file + rename); an empty session list removes it. */
export function writeResumeMarker(marker: ResumeMarker, home: string = resolveCliHome()): string | undefined {
  const path = resumeMarkerPath(home)
  if (marker.sessions.length === 0) {
    clearResumeMarker(home)
    return undefined
  }
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${String(process.pid)}.tmp`
  writeFileSync(temporary, JSON.stringify(marker, undefined, 2) + '\n')
  renameSync(temporary, path)
  return path
}

/** Remove the marker; `false` when none was present. */
export function clearResumeMarker(home: string = resolveCliHome()): boolean {
  try {
    unlinkSync(resumeMarkerPath(home))
    return true
  } catch {
    return false
  }
}

/** Whether the marker file exists (diagnostics/tests). */
export function hasResumeMarker(home: string = resolveCliHome()): boolean {
  return existsSync(resumeMarkerPath(home))
}

/** Settings resolved for the restart-resume controller. */
export interface RestartResumeSettings {
  /** Continue interrupted turns after boot. Default true. */
  readonly autoResume: boolean
  /** Maximum automatic continuations for one interrupted turn. Default 2. */
  readonly maxAutoResumes: number
  /** SIGTERM drain bound in ms. Default 15000. */
  readonly drainTimeoutMs: number
}

/**
 * Resolve `restart.*` settings from the `restart` settings namespace when a
 * profile exposes one, then from `DSH_RESTART_*` environment overrides, then
 * from shipped defaults. No hard-coded provider/model values are involved.
 */
export function resolveRestartSettings(
  ctx: Context,
  env: Record<string, string | undefined> = process.env,
): RestartResumeSettings {
  let value: Record<string, unknown> | undefined
  try {
    const settings = ctx.get('settings') as { describe?: () => readonly { ns: string; value: unknown }[] } | undefined
    const descriptor = settings?.describe?.().find(row => row.ns === 'restart')
    const candidate = descriptor?.value
    if (typeof candidate === 'object' && candidate !== null) value = candidate as Record<string, unknown>
  } catch { /* settings is optional on headless surfaces */ }
  const bool = (raw: unknown, fallback: boolean): boolean => {
    if (typeof raw === 'boolean') return raw
    if (typeof raw === 'string') {
      if (raw === 'true' || raw === '1') return true
      if (raw === 'false' || raw === '0') return false
    }
    return fallback
  }
  const count = (raw: unknown, fallback: number): number => {
    const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback
  }
  const ms = (raw: unknown, fallback: number): number => {
    const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
  }
  return {
    autoResume: bool(env.DSH_RESTART_AUTO_RESUME, bool(value?.autoResume, true)),
    maxAutoResumes: count(env.DSH_RESTART_MAX_AUTO_RESUMES, count(value?.maxAutoResumes, DEFAULT_MAX_AUTO_RESUMES)),
    drainTimeoutMs: ms(env.DSH_RESTART_DRAIN_TIMEOUT_MS, ms(value?.drainTimeoutMs, DEFAULT_DRAIN_TIMEOUT_MS)),
  }
}

/**
 * Fold one session log's open turn into a resume record. Reads the committed
 * prefix and returns `undefined` for a balanced log (no open turn).
 */
export function resumeRecordOf(session: Session): ResumeSessionRecord | undefined {
  const events: SessionEvent[] = []
  const count = Number(session.seq)
  for (let index = 0; index < count; index += 1) {
    const event = session.eventAt(SessionSeq(index))
    if (event !== undefined) events.push(event)
  }
  let openTurnIndex = -1
  let turn = 0
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'turn/end') return undefined
    if (event?.type === 'turn/start') {
      openTurnIndex = index
      turn = event.data.turn
      break
    }
  }
  if (openTurnIndex === -1) return undefined
  let step = 0
  const pending = new Map<string, ResumeToolCall>()
  const asked = new Map<string, ResumeApproval>()
  const decided = new Set<string>()
  for (let index = openTurnIndex; index < events.length; index += 1) {
    const event = events[index]
    if (event === undefined) continue
    switch (event.type) {
      case 'step/start':
        step = event.data.step
        pending.clear()
        break
      case 'step/end':
        pending.clear()
        break
      case 'assistant/message':
        for (const block of event.data.message.content) {
          if (block.type === 'tool-call') pending.set(block.id, { callId: block.id, started: false })
        }
        break
      case 'tool/call':
        pending.set(event.data.callId, {
          callId: event.data.callId, name: event.data.name, started: true,
        })
        break
      case 'tool/result':
        pending.delete(event.data.message.source.callId)
        break
      case 'approval/asked':
        asked.set(event.data.id, {
          id: event.data.id,
          toolName: event.data.toolName,
          ...(event.data.callId === undefined ? {} : { callId: event.data.callId }),
          ...(event.data.reason === undefined ? {} : { reason: event.data.reason }),
        })
        break
      case 'approval/decided':
        decided.add(event.data.id)
        break
      default:
        break
    }
  }
  const pendingApprovals = [...asked.values()].filter(ask => !decided.has(ask.id))
  return {
    sessionId: String(session.id),
    turn,
    step,
    inFlightTools: [...pending.values()],
    pendingApprovals,
    children: [],
    autoResumes: 0,
    ...(session.header.origin === 'subagent' ? { origin: 'subagent' as const } : {}),
  }
}

/** One live-agent registry view used by the controller. */
interface LiveAgents {
  list(): readonly Agent[]
  get(id: string): Agent | undefined
}

/** The Session Controller face the boot resume needs. */
interface ResolveAgentFace {
  resolveAgent(sessionId: string): Promise<{ agent: Agent } | { error: { message: string } }>
}

/** Options for {@link installRestartResume}. */
export interface RestartResumeOptions {
  /** Profile whose marker this surface owns. */
  readonly profile: string
  /** Harness home override. */
  readonly home?: string
  /** Settings override (tests). */
  readonly settings?: RestartResumeSettings
  /** Log sink; defaults to console. */
  readonly log?: (message: string) => void
  /** Clock override. */
  readonly now?: () => number
}

/** The installed controller: snapshot, drain, and stop. */
export interface RestartResumeController {
  /** Write the current snapshot synchronously (also invoked by the event hook). */
  persist(): void
  /** Wait (bounded) until every running turn reaches a step boundary. */
  drain(timeoutMs?: number): Promise<boolean>
  /** Remove listeners. */
  stop(): void
}

/** Build the developer note for one resumed session. */
export function restartNote(record: ResumeSessionRecord, children: readonly ResumeSessionRecord[]): string {
  const lines = [
    `[harness restart note — developer] The harness restarted at turn ${String(record.turn)}, step ${String(record.step)} while this turn was running.`,
    'Continue this turn from where it left off. Do not repeat a tool call whose result is already recorded.',
  ]
  for (const tool of record.inFlightTools) {
    lines.push(tool.started
      ? `Tool call ${tool.callId}${tool.name === undefined ? '' : ` (${tool.name})`} was in flight and its result is unknown — re-check external state before repeating any side effect.`
      : `Tool call ${tool.callId}${tool.name === undefined ? '' : ` (${tool.name})`} was recorded but had not started — retry it if still needed.`)
  }
  for (const ask of record.pendingApprovals) {
    lines.push(`Approval ${ask.id} for tool ${ask.toolName}${ask.callId === undefined ? '' : ` (call ${ask.callId})`} was pending before the restart and was not granted — request it again if the action is still needed.`)
  }
  for (const child of children) {
    lines.push(`Subagent child ${child.sessionId} was running at restart (turn ${String(child.turn)}, step ${String(child.step)}); its own session continues separately.`)
  }
  return lines.join(' ')
}

/**
 * Install the restart-resume controller on a booted web tree.
 *
 * The marker is maintained synchronously on every turn/step/tool/approval
 * event, so it is already current before any signal handler runs. The boot
 * continuation is deferred through `ctx.inject` so it starts only after the
 * Session Controller has resumed the durable Session and appended crash
 * closers.
 */
export function installRestartResume(ctx: Context, options: RestartResumeOptions): RestartResumeController {
  const home = options.home ?? resolveCliHome()
  const now = options.now ?? Date.now
  const log = options.log ?? ((message: string) => { console.log(message) })
  const settings = options.settings ?? resolveRestartSettings(ctx)
  const resumeCounts = new Map<string, number>()
  let stopped = false
  // Read the boot handoff before any live snapshot can overwrite it: an idle
  // Host at startup has no running turns, and its first persist would delete
  // the marker before the deferred continuation ran.
  let bootMarker: ResumeMarker | undefined
  try {
    bootMarker = readResumeMarker(home)
  } catch {
    bootMarker = undefined
  }

  const liveAgents = (): readonly Agent[] => {
    try {
      const registry = ctx.get('agents') as unknown as LiveAgents | undefined
      return registry?.list() ?? []
    } catch {
      return []
    }
  }

  const snapshot = (): ResumeMarker => {
    const agents = liveAgents()
    const records: ResumeSessionRecord[] = []
    for (const agent of agents) {
      if (agent.status !== 'running') continue
      const base = resumeRecordOf(agent.session)
      if (base === undefined) continue
      const children = agents
        .filter(child => child.session.header.parentSession === agent.session.id)
        .map(child => String(child.id))
      records.push({
        ...base,
        children,
        autoResumes: resumeCounts.get(String(agent.id)) ?? base.autoResumes,
      })
    }
    return { version: RESUME_MARKER_VERSION, profile: options.profile, writtenAt: now(), sessions: records }
  }

  const persist = (): void => {
    if (stopped) return
    try {
      writeResumeMarker(snapshot(), home)
    } catch (error) {
      log(`restart-resume: could not persist ${resumeMarkerPath(home)}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const bootContinuation = async (): Promise<void> => {
    const marker = bootMarker
    bootMarker = undefined
    if (marker === undefined) {
      persist()
      return
    }
    if (marker.profile !== options.profile) {
      persist()
      return
    }
    // Consume once: a second boot must never replay the same continuation.
    clearResumeMarker(home)
    if (!settings.autoResume) {
      log(`restart-resume: ${String(marker.sessions.length)} interrupted session(s) recorded, auto-resume disabled`)
      persist()
      return
    }
    const controller = ctx.get('sessionController') as unknown as ResolveAgentFace | undefined
    const agents = ctx.get('agents') as unknown as LiveAgents | undefined
    if (controller === undefined || agents === undefined) {
      log('restart-resume: session controller is unavailable; interrupted sessions were not resumed')
      persist()
      return
    }
    for (const record of marker.sessions) {
      if (record.origin === 'subagent') {
        // Subagent identity belongs to subagent routing; its parent note names
        // the child and the child's own marker entry resumes when reachable.
        continue
      }
      const spent = Math.max(record.autoResumes, resumeCounts.get(record.sessionId) ?? 0)
      if (spent >= settings.maxAutoResumes) {
        log(`restart-resume: session ${record.sessionId} reached the ${String(settings.maxAutoResumes)}-continuation guard; left interrupted`)
        continue
      }
      let refusal: string | undefined
      try {
        refusal = ctx.bail('agent/restart-continue', { sessionId: record.sessionId, turn: record.turn, step: record.step })
      } catch (error) {
        log(`restart-resume: continuation check for ${record.sessionId} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (typeof refusal === 'string') {
        log(`restart-resume: session ${record.sessionId} was not continued: ${refusal}`)
        continue
      }
      let agent = agents.get(record.sessionId)
      if (agent === undefined) {
        try {
          const resolved = await controller.resolveAgent(record.sessionId)
          if ('error' in resolved) {
            log(`restart-resume: could not resume ${record.sessionId}: ${resolved.error.message}`)
            continue
          }
          agent = resolved.agent
        } catch (error) {
          log(`restart-resume: could not resume ${record.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
          continue
        }
      }
      const next = spent + 1
      resumeCounts.set(record.sessionId, next)
      const children = marker.sessions.filter(child => child.sessionId !== record.sessionId && child.origin === 'subagent')
      try {
        // `steer` inserts at next-step with a wake: the note runs before any
        // queued next-turn prompts, so preserved input keeps its FIFO order
        // after the resumed continuation.
        agent.steer(createUserMessage({
          content: [{ type: 'text', text: restartNote(record, children) }],
          source: { kind: 'user', authority: 'derived' },
        }))
        log(`restart-resume: continued session ${record.sessionId} (turn ${String(record.turn)}, step ${String(record.step)}, attempt ${String(next)}/${String(settings.maxAutoResumes)})`)
      } catch (error) {
        log(`restart-resume: session ${record.sessionId} rejected the continuation: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // The just-resumed sessions are running again; snapshot their next marker
    // with the incremented attempt so a crash during continuation is bounded.
    persist()
  }

  const onEvent = (session: Session, event: SessionEvent): void => {
    switch (event.type) {
      case 'turn/start':
        if (!resumeCounts.has(String(session.id))) resumeCounts.set(String(session.id), 0)
        persist()
        break
      case 'turn/end':
        resumeCounts.delete(String(session.id))
        persist()
        break
      case 'step/start':
      case 'step/end':
      case 'assistant/message':
      case 'tool/call':
      case 'tool/result':
      case 'approval/asked':
      case 'approval/decided':
        persist()
        break
      default:
        break
    }
  }
  const offEvent = ctx.on('session/event', onEvent)
  const hasOpenStep = (agent: Agent): boolean => {
    const session = agent.session
    for (let index = Number(session.seq) - 1; index >= 0; index -= 1) {
      const event = session.eventAt(SessionSeq(index))
      if (event === undefined) continue
      if (event.type === 'step/end' || event.type === 'turn/end') return false
      if (event.type === 'step/start') return true
    }
    return false
  }
  const drain = async (timeoutMs: number = settings.drainTimeoutMs): Promise<boolean> => {
    const deadline = now() + timeoutMs
    while (now() < deadline) {
      const running = liveAgents().filter(agent => agent.status === 'running')
      if (running.length === 0) return true
      if (running.every(agent => !hasOpenStep(agent))) return true
      await new Promise<void>((resolve) => { setTimeout(resolve, DRAIN_POLL_MS) })
    }
    return liveAgents().every(agent => agent.status !== 'running' || !hasOpenStep(agent))
  }
  const stop = (): void => {
    if (stopped) return
    stopped = true
    try { offEvent() } catch { /* listener already gone */ }
  }
  ctx.effect(() => stop, 'restart-resume')

  // Boot continuation is deferred until the Session Controller is mounted and
  // this tree is active; a fresh boot with no marker costs one file read.
  ctx.inject(['sessionController', 'agents'], () => {
    void bootContinuation().catch((error: unknown) => {
      log(`restart-resume: boot continuation failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    return undefined
  })
  if (bootMarker === undefined) persist()
  return { persist, drain, stop }
}

/**
 * Record a resume marker for every currently running session synchronously,
 * for a caller that is about to fire a detached immediate restart
 * (`harness_restart now`). Returns the marker that was written.
 */
export function snapshotForImmediateRestart(
  ctx: Context,
  options: { profile: string; home?: string; now?: () => number },
): ResumeMarker {
  const home = options.home ?? resolveCliHome()
  const now = options.now ?? Date.now
  const agents = (() => {
    try {
      return (ctx.get('agents') as unknown as LiveAgents | undefined)?.list() ?? []
    } catch {
      return []
    }
  })()
  const records: ResumeSessionRecord[] = []
  for (const agent of agents) {
    if (agent.status !== 'running') continue
    const record = resumeRecordOf(agent.session)
    if (record === undefined) continue
    records.push({
      ...record,
      children: agents
        .filter(child => child.session.header.parentSession === agent.session.id)
        .map(child => String(child.id)),
    })
  }
  const marker: ResumeMarker = {
    version: RESUME_MARKER_VERSION,
    profile: options.profile,
    writtenAt: now(),
    sessions: records,
  }
  try {
    writeResumeMarker(marker, home)
  } catch { /* the restart still proceeds; the marker is best-effort here */ }
  return marker
}
