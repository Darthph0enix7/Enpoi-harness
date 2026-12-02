/** Deterministic queued-prompt steer: pick the pending item by id, steer it, and inspect placement. */
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import * as gateway from '@deepseek-ai/dsh-api-gateway/client'
import { createTransport, exchangeCookie, parseArgs, resolveAttach } from '../../lib/index.js'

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

const created = await ctx.remote.session.create({})
const sessionId = created.value.sessionId
const prompt = async (text) => {
  const result = await ctx.remote.session.prompt({
    requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }],
  })
  if (result.ok !== true) throw new Error(`prompt failed: ${JSON.stringify(result)}`)
}
const state = async () => {
  const result = await ctx.remote.session.state({ sessionId })
  return result.ok === true ? result.value : undefined
}
const waitFor = async (predicate, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value !== undefined && value !== false) return value
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  throw new Error('timed out waiting for fixture state')
}

await prompt('first slow turn for the steer fixture')
await waitFor(async () => (await state())?.running === true)
await prompt('queued prompt that must be steered by id')
const item = await waitFor(async () => {
  const value = await state()
  return value?.queue?.find(entry => JSON.stringify(entry.content).includes('queued prompt that must be steered by id'))
})
const steered = await ctx.remote.session.updateQueue({
  sessionId,
  itemId: item.id,
  action: { kind: 'steer' },
})
const after = await waitFor(async () => {
  const value = await state()
  return value !== undefined && value.queue.every(entry => entry.id !== item.id) ? value : undefined
})
await waitFor(async () => {
  const value = await ctx.remote.session.executionState({ sessionId })
  return value.ok === true && value.value.latch === 'idle' && value.value.lastTurnEnd !== undefined
}, 60_000)
const events = await ctx.remote.session.events({ address: { kind: 'session', sessionId }, maxMessages: 200 })
const records = (events.value?.records ?? []).map(entry => entry.event)
const userTexts = records.filter(event => event.type === 'user/message').map(event => ({
  seq: event.seq,
  source: event.data?.source?.kind,
  text: (event.data?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join(''),
}))
const turns = records.filter(event => event.type === 'turn/start' || event.type === 'turn/end').map(event => ({
  seq: event.seq, type: event.type, turn: event.data?.turn, reason: typeof event.data?.reason === 'object' ? event.data.reason?.kind : event.data?.reason,
}))
const steeredCount = userTexts.filter(entry => entry.text.includes('queued prompt that must be steered by id')).length
const firstEnd = turns.find(entry => entry.type === 'turn/end')
const steeredEntry = userTexts.find(entry => entry.text.includes('queued prompt that must be steered by id'))
process.stdout.write(`${JSON.stringify({
  sessionId,
  updateQueue: steered,
  queueAfterSteer: after.queue,
  steeredCount,
  steeredEntry,
  firstTurnEnd: firstEnd,
  beforeFirstTurnEnd: steeredEntry !== undefined && firstEnd !== undefined && steeredEntry.seq < firstEnd.seq,
  turns,
  userTexts,
}, null, 2)}\n`)
await ctx.fiber.dispose()
process.exit(0)
