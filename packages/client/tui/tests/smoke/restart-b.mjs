/** Second half: reconnect with afterSeq, accept resume or full replacement, assert no loss/duplicate. */
import { Context } from '@deepseek-ai/cordis'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import * as gateway from '@deepseek-ai/dsh-api-gateway/client'
import { createTransport, exchangeCookie, parseArgs, resolveAttach } from '../../lib/index.js'

const sessionId = process.argv.find(value => value.startsWith('--sid='))?.slice(6)
const afterSeq = Number(process.argv.find(value => value.startsWith('--after='))?.slice(8))
if (sessionId === undefined || !Number.isFinite(afterSeq)) throw new Error('need --sid and --after')
const ctx = new Context()
const attach = resolveAttach(parseArgs([]))
installConnection(ctx, { interactions: 'answer', location: { hostname: new URL(attach.baseUrl).hostname }, transport: createTransport(attach, await exchangeCookie(attach)) })
await ctx.plugin(TypertRegistry)
await ctx.plugin({ apply: gateway.apply, inject: gateway.inject })
await ctx.remote.$mount((await import('@deepseek-ai/dsh-api-session-controller/remote')).default)
const connection = ctx.get('connection')
for (let index = 0; index < 100; index += 1) {
  if (connection.generation.getSnapshot() !== undefined) break
  await new Promise(resolve => setTimeout(resolve, 100))
}
const follow = ctx.remote.session.follow({ address: { kind: 'session', sessionId }, maxMessages: 100, assistantStream: true, afterSeq })
const frames = []
const iterator = follow[Symbol.asyncIterator]()
const deadline = Date.now() + 4000
while (Date.now() < deadline) {
  const next = await Promise.race([iterator.next(), new Promise(resolve => setTimeout(() => resolve({ done: true, timeout: true }), 500))])
  if (next.timeout === true) continue
  if (next.done === true) break
  frames.push(next.value)
}
follow.dispose()
const snapshot = frames.find(frame => frame?.type === 'snapshot')
const events = await ctx.remote.session.events({ address: { kind: 'session', sessionId }, maxMessages: 300 })
const records = (events.value?.records ?? []).map(entry => entry.event)
const seqs = records.map(event => event.seq)
const duplicates = seqs.filter((seq, index) => seqs.indexOf(seq) !== index)
const userMessages = records.filter(event => event.type === 'user/message' && (event.data?.source?.kind === 'user' || event.data?.source?.kind === 'user-rpc'))
process.stdout.write(`${JSON.stringify({
  sessionId,
  afterSeq,
  snapshot: snapshot === undefined ? null : {
    resumedFromSeq: snapshot.resumedFromSeq,
    cursor: snapshot.cursor,
    recordCount: snapshot.records?.length ?? 0,
    firstRecordSeq: snapshot.records?.[0]?.event?.seq,
    hasMore: snapshot.hasMore,
  },
  frameTypes: frames.map(frame => frame?.type),
  eventCount: records.length,
  lastSeq: seqs.reduce((max, seq) => Math.max(max, seq), 0),
  duplicates,
  userMessages: userMessages.map(event => ({ seq: event.seq, text: (event.data?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('') })),
}, null, 2)}\n`)
await ctx.fiber.dispose()
process.exit(0)
