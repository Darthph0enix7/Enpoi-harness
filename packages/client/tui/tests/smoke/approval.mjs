/**
 * Approval fixture: exactly one allowed-once grant, a wrong (rogue) answer,
 * and a late answer after the bounded wait. The bash fixture appends a marker
 * only when the escalation is granted, so the file proves execution.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import * as gateway from '@deepseek-ai/dsh-api-gateway/client'
import {
  createScope, createTransport, exchangeCookie, parseArgs, resolveAttach, scopeOf,
} from '../../lib/index.js'

const mode = process.argv.find(value => value.startsWith('--mode='))?.slice(7) ?? 'once'
if (!['once', 'wrong', 'late'].includes(mode)) throw new Error(`unknown mode ${mode}`)

const ctx = new Context()
const attach = resolveAttach(parseArgs([]))
installConnection(ctx, {
  interactions: 'answer',
  location: { hostname: new URL(attach.baseUrl).hostname },
  transport: createTransport(attach, await exchangeCookie(attach)),
})
await ctx.plugin(TypertRegistry)
await ctx.plugin({ apply: gateway.apply, inject: gateway.inject })
await ctx.remote.$mount((await import('@deepseek-ai/dsh-api-session-controller/remote')).default)
const connection = ctx.get('connection')
for (let index = 0; index < 100; index += 1) {
  if (connection.generation.getSnapshot() !== undefined) break
  await new Promise(resolve => setTimeout(resolve, 100))
}

const scopes = new Map()
ctx.typert.contexts.registerClient('agent', {
  identity: candidate => scopeOf(candidate),
  resolve: (sessionId) => {
    let handle = scopes.get(sessionId)
    if (handle === undefined) {
      handle = createScope(ctx, sessionId)
      scopes.set(sessionId, handle)
    }
    return handle.ctx
  },
})

let approvals = 0
let activeSession
try {
  ctx.remote.$on('approval/request', function (request, next) {
    approvals += 1
    const turnIndex = approvals
    if (turnIndex === 1) {
      if (mode === 'wrong') return 'rogue'
      if (mode === 'late') {
        // Cancel the turn while the ask is pending: the Host resolves the ask
        // through its request signal, and this late grant must be discarded.
        setTimeout(() => {
          if (activeSession !== undefined) void ctx.remote.session.cancel({ sessionId: activeSession, intent: 'stop-all' })
        }, 300)
        return new Promise(resolve => setTimeout(() => resolve('allowed-once'), 1_500))
      }
      return 'allowed-once'
    }
    return 'rejected'
  })
} catch (error) {
  process.stderr.write(`approval listener: ${String(error)}\n`)
}

const created = await ctx.remote.session.create({})
if (created.ok !== true) throw new Error(`create failed: ${JSON.stringify(created)}`)
const sessionId = created.value.sessionId
activeSession = sessionId
const prompt = await ctx.remote.session.prompt({
  requestId: randomUUID(),
  sessionId,
  mode: 'queue',
  content: [{ type: 'text', text: 'request the wider sandbox for the fixture command' }],
})
if (prompt.ok !== true) throw new Error(`prompt failed: ${JSON.stringify(prompt)}`)

let execution
const deadline = Date.now() + 25_000
while (Date.now() < deadline) {
  const state = await ctx.remote.session.executionState({ sessionId })
  if (state.ok === true && state.value.lastTurnEnd !== undefined && state.value.latch === 'idle') {
    execution = state.value
    break
  }
  await new Promise(resolve => setTimeout(resolve, 300))
}
const events = await ctx.remote.session.events({ address: { kind: 'session', sessionId }, maxMessages: 200 })
const approvalEvents = (events.value?.records ?? [])
  .map(entry => entry.event)
  .filter(event => event.type.startsWith('approval/') || event.type === 'tool/call' || event.type === 'tool/result' || event.type === 'turn/end')
  .map(event => ({
    type: event.type,
    outcome: event.data?.outcome,
    tool: event.data?.name ?? event.data?.toolName,
    isError: event.data?.message?.isError,
    reason: event.data?.error?.reason ?? event.data?.reason,
    turnReason: typeof event.data?.reason === 'object' ? event.data.reason?.kind : event.data?.reason,
  }))
const marker = join(process.cwd(), 'approval-marker')
const markerText = existsSync(marker) ? readFileSync(marker, 'utf8') : ''
process.stdout.write(`${JSON.stringify({
  mode,
  sessionId,
  approvals,
  markerLines: markerText === '' ? 0 : markerText.trim().split('\n').length,
  latch: execution?.latch,
  lastTurnEnd: execution?.lastTurnEnd,
  approvalEvents,
}, null, 2)}\n`)
await ctx.fiber.dispose()
process.exit(0)
