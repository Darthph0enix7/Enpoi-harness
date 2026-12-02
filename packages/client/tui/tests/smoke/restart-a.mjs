/** First half of the Host-restart fixture: create one durable prompt and record its cursor. */
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import * as gateway from '@deepseek-ai/dsh-api-gateway/client'
import { createTransport, exchangeCookie, parseArgs, resolveAttach } from '../../lib/index.js'

const ctx = new Context()
const attach = resolveAttach(parseArgs([]))
installConnection(ctx, { interactions: 'none', location: { hostname: new URL(attach.baseUrl).hostname }, transport: createTransport(attach, await exchangeCookie(attach)) })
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
await ctx.remote.session.prompt({
  requestId: randomUUID(), sessionId, mode: 'queue',
  content: [{ type: 'text', text: 'restart fixture prompt: keep exactly one durable copy' }],
})
await new Promise(resolve => setTimeout(resolve, 1200))
const events = await ctx.remote.session.events({ address: { kind: 'session', sessionId }, maxMessages: 200 })
const records = (events.value?.records ?? []).map(entry => entry.event)
const lastSeq = records.reduce((max, event) => Math.max(max, event.seq), 0)
process.stdout.write(`${JSON.stringify({ sessionId, lastSeq, eventCount: records.length, userMessages: records.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user').length })}\n`)
await ctx.fiber.dispose()
process.exit(0)
