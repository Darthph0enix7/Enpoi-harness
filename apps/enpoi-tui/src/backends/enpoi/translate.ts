/**
 * Enpoi Host journal → TUI Agent Domain translation.
 *
 * The Host's durable journal and its transient assistant-stream frames use
 * the same vocabulary the in-process DSH translator consumes. This module
 * maps the subset the Enpoi client renders: the transcript, tool cards, turn
 * status, approvals/questions (their waterfalls arrive separately), todos,
 * jobs, model/preset selection, context capacity and compaction. Unknown
 * event types are dropped rather than invented.
 * @module enpoi/translate
 */

import type { AgentEvent, AssistantBlock, ContentBlockView, PermissionOptionView, QuestionItemView, TurnEndReason } from '../../agent/events.js'

/** One whole-list todo entry (structurally the UI's `TodoPanelItem`). */
interface TodoItem { content: string; status: 'pending' | 'in_progress' | 'completed' }

/** Tool names that render as the live subagent row, never a plain card. */
const SUBAGENT_TOOL_NAMES = new Set(['task', 'subagent', 'subagent_fork', 'subagent_claude_code', 'subagent_codex', 'spawn_task', 'spawn_teammate'])
/** The interactive questionnaire tool; its call is suppressed, the record is projected. */
const ASK_USER_TOOL = 'ask_user_question'
/** The whole-list todo writer; the panel is fed by `todo.write`. */
const TODO_TOOL = 'todo_write'

/** Concatenated text blocks. */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content.map(block => (block?.type === 'text' ? String(block.text ?? '') : '')).join('').trim()
}

/** First text block only (the transcript-facing user text). */
function firstTextOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const block = content.find(item => item?.type === 'text')
  return typeof block?.text === 'string' ? block.text.trim() : ''
}

/** Neutral blocks: keep `type` and `text`, drop everything else. */
function blocksOf(content: unknown): ContentBlockView[] {
  if (!Array.isArray(content)) return []
  const out: ContentBlockView[] = []
  for (const block of content) {
    if (typeof block?.type !== 'string') continue
    out.push(typeof block.text === 'string' ? { type: block.type, text: block.text } : { type: block.type })
  }
  return out
}

/** 0.1.7 puts tool output on the message; older logs wrap it in one block. */
function toolResultPayload(message: { content?: unknown[]; isError?: boolean } | undefined): { content: ContentBlockView[]; isError: boolean } {
  const first = Array.isArray(message?.content) ? (message.content[0] as { type?: string; content?: unknown[]; isError?: boolean } | undefined) : undefined
  if (first?.type === 'tool-result') {
    return { content: blocksOf(first.content), isError: first.isError === true }
  }
  return { content: blocksOf(message?.content), isError: message?.isError === true }
}

/** Usage counters copied verbatim (unknown stays distinguishable from 0). */
function usageDelta(usage: unknown): { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined {
  if (usage === null || typeof usage !== 'object') return undefined
  const u = usage as Record<string, unknown>
  const out: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } = {}
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
    if (typeof u[key] === 'number') out[key] = u[key] as number
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/** Map a durable `turn/end` reason onto the neutral union. */
function turnEndReason(reason: unknown): TurnEndReason {
  const record = reason !== null && typeof reason === 'object' ? reason as Record<string, unknown> : undefined
  const kind = typeof record?.kind === 'string' ? record.kind : typeof reason === 'string' ? reason : 'completed'
  switch (kind) {
    case 'completed':
      return { kind: 'completed' }
    case 'aborted':
      return record?.reason === 'disposed' || record?.cause === 'disposed'
        ? { kind: 'aborted', cause: 'disposed' }
        : { kind: 'interrupted' }
    case 'interrupted':
      return { kind: 'interrupted' }
    case 'blocked':
      return { kind: 'blocked', ...(typeof record?.detail === 'string' ? { detail: record.detail } : {}) }
    case 'error': {
      const error = record?.error !== null && typeof record?.error === 'object' ? record.error as Record<string, unknown> : undefined
      const message = typeof error?.message === 'string'
        ? error.message
        : typeof record?.message === 'string' ? record.message : 'turn failed'
      return { kind: 'error', message, ...(typeof error?.code === 'string' ? { category: error.code } : {}) }
    }
    case 'max-tokens':
    case 'forked':
      return { kind: 'other', label: kind }
    default:
      return { kind: 'other', label: kind }
  }
}

/** Whole-list todo snapshot → the panel's items. */
function todoItemsOf(data: unknown): TodoItem[] | undefined {
  if (data === null || typeof data !== 'object') return undefined
  const todos = (data as { todos?: unknown }).todos
  if (!Array.isArray(todos)) return undefined
  const valid = todos.every((item) => {
    if (item === null || typeof item !== 'object') return false
    const candidate = item as { content?: unknown; status?: unknown }
    return typeof candidate.content === 'string'
      && (candidate.status === 'pending' || candidate.status === 'in_progress' || candidate.status === 'completed')
  })
  return valid ? todos as TodoItem[] : undefined
}

/** One call's suppressed-card presentation, or undefined for a plain card. */
function callPresentation(name: string): { card: 'question' | 'subagent' | 'todo' } | undefined {
  const lower = name.toLowerCase()
  if (lower === ASK_USER_TOOL) return { card: 'question' }
  if (SUBAGENT_TOOL_NAMES.has(lower)) return { card: 'subagent' }
  if (lower === TODO_TOOL) return { card: 'todo' }
  return undefined
}

/** One durable journal event → AgentEvent[]. */
export function translateJournalEvent(event: unknown): AgentEvent[] {
  if (event === null || typeof event !== 'object') return []
  const ev = event as { type?: unknown; seq?: unknown; time?: unknown; data?: any }
  const type = typeof ev.type === 'string' ? ev.type : ''
  const seq = typeof ev.seq === 'number' ? ev.seq : 0
  const time = typeof ev.time === 'number' ? ev.time : Date.now()
  const data = ev.data ?? {}
  switch (type) {
    case 'user/message': {
      const sourceKind = typeof data.source?.kind === 'string' ? data.source.kind : ''
      const isUser = sourceKind === 'user' || sourceKind === 'user-rpc'
      const isJobNotice = sourceKind === 'tool-jobs'
      return [{
        type: 'user.message',
        id: typeof data.id === 'string' ? data.id : `seq:${seq}`,
        anchor: String(seq),
        seq,
        time,
        source: isUser ? 'user' : isJobNotice ? 'notification' : 'injected',
        text: isUser ? firstTextOf(data.content) : isJobNotice ? textOf(data.content) : '',
        blocks: blocksOf(data.content),
      }]
    }
    case 'assistant/message': {
      const content = data.message?.content
      return [{
        type: 'assistant.message',
        seq,
        // The Host's durable assistant-message id (not the seq): message
        // feedback addresses THIS value, and the transcript carries it as the
        // row anchor so the thumbs action can name it.
        anchor: typeof data.message?.id === 'string' ? data.message.id : String(seq),
        turn: typeof data.turn === 'number' ? data.turn : 0,
        step: typeof data.step === 'number' ? data.step : 0,
        attemptId: `seq:${seq}`,
        time,
        blocks: blocksOf(content) as AssistantBlock[],
        canonical: Array.isArray(data.stream),
        ...(usageDelta(data.usage) === undefined ? {} : { usage: usageDelta(data.usage) }),
        ...(data.interrupted === true ? { interrupted: true as const } : {}),
      }]
    }
    case 'tool/call': {
      const name = typeof data.name === 'string' ? data.name : 'tool'
      const presentation = callPresentation(name)
      return [{
        type: 'tool.call',
        seq,
        anchor: String(seq),
        turn: typeof data.turn === 'number' ? data.turn : 0,
        step: typeof data.step === 'number' ? data.step : 0,
        callId: typeof data.callId === 'string' ? data.callId : `call:${seq}`,
        name,
        argsJson: typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {}),
        time,
        ...(presentation === undefined ? {} : { presentation }),
      }]
    }
    case 'tool/result': {
      const message = data.message
      const payload = toolResultPayload(message)
      const isError = data.error !== undefined || payload.isError
      const callId = typeof message?.source?.callId === 'string' ? message.source.callId : typeof data.callId === 'string' ? data.callId : `call:${seq}`
      const text = textOf(payload.content)
      return [{
        type: 'tool.result',
        seq,
        turn: typeof data.turn === 'number' ? data.turn : 0,
        step: typeof data.step === 'number' ? data.step : 0,
        callId,
        isError,
        time,
        content: payload.content,
        text,
        ...(isError ? { errorText: text } : {}),
        ...(data.meta === undefined ? {} : { meta: data.meta }),
      }]
    }
    case 'turn/start':
      return [{ type: 'turn.start', turn: typeof data.turn === 'number' ? data.turn : 0, origin: 'user', time }]
    case 'turn/end':
      return [{ type: 'turn.end', turn: typeof data.turn === 'number' ? data.turn : 0, reason: turnEndReason(data.reason), time }]
    case 'step/start':
      return [{ type: 'step.start', turn: typeof data.turn === 'number' ? data.turn : 0, step: typeof data.step === 'number' ? data.step : 0 }]
    case 'step/end':
      return [{ type: 'step.end', turn: typeof data.turn === 'number' ? data.turn : 0, step: typeof data.step === 'number' ? data.step : 0 }]
    case 'session/title':
      return [{ type: 'session.title', title: String(data.title ?? ''), source: data.source?.kind === 'user' ? 'user' : 'auto' }]
    case 'working-directory/change':
      return typeof data.cwd === 'string' && data.cwd !== '' ? [{ type: 'session.cwd', cwd: data.cwd }] : []
    case 'session/color':
      return typeof data.color === 'string' ? [{ type: 'session.color', color: data.color }] : []
    case 'request/context':
      return typeof data.contextWindow === 'number' && data.contextWindow > 0
        ? [{ type: 'context.capacity', contextWindow: data.contextWindow }]
        : []
    case 'request/header': {
      const config = data.header?.config ?? {}
      const model = typeof config.model === 'string' && config.model !== '' ? config.model : undefined
      const provider = typeof config.provider === 'string' && config.provider !== '' ? config.provider : undefined
      const effort = typeof config.reasoningEffort === 'string' ? config.reasoningEffort : undefined
      const chain = typeof config.chain === 'string' && config.chain !== '' ? config.chain : undefined
      return [{ type: 'request.header', model, ...(provider === undefined ? {} : { provider }), effort, ...(chain === undefined ? {} : { chain }) }]
    }
    case 'model/selection': {
      const provider = typeof data.provider === 'string' ? data.provider : undefined
      const model = typeof data.model === 'string' ? data.model : ''
      const effort = typeof data.reasoningEffort === 'string' ? data.reasoningEffort : null
      // Durable selections carry the model-group id when one was chosen; keep
      // it on the event and report the synthetic `chain:<id>` provider so the
      // channel projection/picker keep the group row instead of flipping to
      // the member that happened to answer. `null` is an explicit single pick.
      const chain = typeof data.chain === 'string' && data.chain !== '' ? data.chain : null
      const events: AgentEvent[] = []
      // A group-only selection now stores/sends a blank model plus its chain;
      // it must still switch the label/picker/current selection to the group.
      if (model !== '' || chain !== null) {
        events.push({
          type: 'model.changed',
          model,
          ...(chain !== null ? { provider: `chain:${chain}` } : provider === undefined ? {} : { provider }),
          chain,
          source: 'user',
        })
      }
      events.push({ type: 'effort.changed', effort })
      return events
    }
    case 'agent-preset/selected':
      return typeof data.agentPreset === 'string' && data.agentPreset !== ''
        ? [{ type: 'preset.selected', preset: data.agentPreset }]
        : []
    case 'todo/write': {
      const items = todoItemsOf(data)
      return items === undefined ? [] : [{ type: 'todo.write', items }]
    }
    case 'job/registered': {
      const jobId = typeof data.jobId === 'string' ? data.jobId : ''
      if (jobId === '') return []
      return [{
        type: 'task.start',
        taskId: jobId,
        kind: typeof data.kind === 'string' ? data.kind : 'shell',
        description: typeof data.label === 'string' ? data.label : '',
        background: true,
        time: typeof data.startedAt === 'number' ? data.startedAt : time,
      }]
    }
    case 'job/settled': {
      const jobId = typeof data.jobId === 'string' ? data.jobId : ''
      if (jobId === '') return []
      const status = data.status === 'completed' ? 'completed' : data.status === 'killed' ? 'stopped' : 'failed'
      return [{
        type: 'task.end',
        taskId: jobId,
        status,
        ...(typeof data.detail === 'string' ? { summary: data.detail } : {}),
        time: typeof data.finishedAt === 'number' ? data.finishedAt : time,
      }]
    }
    case 'compaction/start':
      return [{ type: 'compaction.start', trigger: 'auto', cancellable: false, time }]
    case 'compaction/end':
      return [{ type: 'compaction.end', ok: true, time }]
    default:
      return []
  }
}

/** One transient assistant-stream frame → AgentEvent[]. */
export function translateStreamFrame(frame: any): AgentEvent[] {
  if (frame === null || typeof frame !== 'object') return []
  const attemptId = typeof frame.attemptId === 'string' ? frame.attemptId : 'attempt'
  if (frame.type === 'start') {
    return [{ type: 'assistant.attempt.start', attemptId, turn: Number(frame.turn ?? 0), step: Number(frame.step ?? 0) }]
  }
  if (frame.type === 'end') {
    const discarded = frame.outcome?.kind === 'abandoned' || frame.outcome?.eventType === 'assistant/attempt'
    return [{ type: 'assistant.attempt.end', attemptId, outcome: discarded ? 'abandoned' : 'committed' }]
  }
  if (frame.type === 'chunk') {
    const chunk = frame.chunk ?? {}
    let delta: Extract<AgentEvent, { type: 'assistant.delta' }>['delta'] = { kind: 'other' }
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') delta = { kind: 'text', text: chunk.text }
    else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') delta = { kind: 'reasoning', text: chunk.text }
    else if (chunk.type === 'tool-call-delta') delta = { kind: 'tool-args', callId: String(chunk.id ?? ''), partialJson: String(chunk.argumentsDelta ?? ''), ...(typeof chunk.name === 'string' ? { name: chunk.name } : {}) }
    return [{ type: 'assistant.delta', attemptId, index: Number(frame.index ?? 0), time: Number(frame.time ?? Date.now()), delta }]
  }
  return []
}

/** Build the options one approval prompt offers (matches the Web card). */
export function approvalOptions(broadAllow: unknown): PermissionOptionView[] {
  const label = broadAllow !== null && typeof broadAllow === 'object' && typeof (broadAllow as { label?: unknown }).label === 'string'
    ? (broadAllow as { label: string }).label
    : undefined
  return [
    { id: 'allow-once', kind: 'allow-once' },
    { id: 'allow-always', kind: 'allow-always' },
    ...(label === undefined ? [] : [{ id: 'allow-always-broad', kind: 'allow-always' as const, label }]),
    { id: 'reject', kind: 'reject' },
  ]
}

/** Map a wire question item onto the neutral question view. */
export function questionView(question: any): QuestionItemView {
  const intent = question?.intent
  const planReview = intent?.kind === 'plan-review' && typeof intent.approve === 'string'
    ? { kind: 'plan-review' as const, approve: intent.approve, ...(typeof intent.decline === 'string' ? { decline: intent.decline } : {}) }
    : undefined
  const options = Array.isArray(question?.options)
    ? question.options.flatMap((option: any) => typeof option?.label === 'string'
      ? [{ label: option.label, ...(typeof option.description === 'string' ? { description: option.description } : {}) }]
      : [])
    : []
  return {
    question: typeof question?.question === 'string' ? question.question : '',
    ...(typeof question?.header === 'string' ? { header: question.header } : {}),
    ...(typeof question?.detail === 'string' ? { detail: question.detail } : {}),
    options,
    ...(question?.multiSelect === true ? { multiSelect: true } : {}),
    ...(planReview === undefined ? {} : { intent: planReview }),
  }
}
