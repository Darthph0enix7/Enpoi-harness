/** Read-only smoke inspector: list sessions and dump one session's durable log. */
import { Context } from '@deepseek-ai/cordis'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import * as gateway from '@deepseek-ai/dsh-api-gateway/client'
import { createTransport, exchangeCookie, resolveAttach, parseArgs } from '../../lib/index.js'

const options = parseArgs(process.argv.slice(2))
const sessionArg = process.argv.find(arg => arg.startsWith('--sid='))?.slice(6)
const attach = resolveAttach(options)
const cookie = await exchangeCookie(attach)
const ctx = new Context()
installConnection(ctx, { interactions: 'none', transport: createTransport(attach, cookie), location: { hostname: new URL(attach.baseUrl).hostname } })
await ctx.plugin(TypertRegistry)
await ctx.plugin({ apply: gateway.apply, inject: gateway.inject })
const session = (await import('@deepseek-ai/dsh-api-session-controller/remote')).default
await ctx.remote.$mount(session)
const connection = ctx.get('connection')
for (let i = 0; i < 100; i += 1) {
  if (connection.generation.getSnapshot() !== undefined) break
  await new Promise(r => setTimeout(r, 100))
}
const list = await ctx.remote.session.list({ limit: 50 })
const id = sessionArg ?? list.value?.items?.[0]?.sessionId
const out = { list }
if (id !== undefined) {
  out.state = await ctx.remote.session.state({ sessionId: id })
  out.execution = await ctx.remote.session.executionState({ sessionId: id })
  const events = await ctx.remote.session.events({ address: { kind: 'session', sessionId: id }, maxMessages: 400 })
  out.sessionId = id
  out.eventCount = events.value?.records?.length
  out.events = (events.value?.records ?? []).map(entry => ({
    type: entry.event.type, seq: entry.event.seq,
    source: entry.event.data?.source?.kind,
    name: entry.event.data?.name,
    text: entry.event.type === 'user/message' ? (entry.event.data.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('').slice(0, 160) : undefined,
    assistant: entry.event.type === 'assistant/message' ? (entry.event.data.message?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('').slice(0, 240) : undefined,
    turn: entry.event.data?.turn,
  }))
  out.userMessages = out.events.filter(e => e.type === 'user/message' && (e.source === 'user' || e.source === 'user-rpc'))
}
process.stdout.write(JSON.stringify(out, null, 2) + '\n')
await ctx.fiber.dispose()
process.exit(0)
