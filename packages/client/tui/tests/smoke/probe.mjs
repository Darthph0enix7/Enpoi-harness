/** Headless Remote probe used by the TUI smoke; no UI. */
import { Context } from '@deepseek-ai/cordis'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import * as gateway from '@deepseek-ai/dsh-api-gateway/client'
import { createTransport, exchangeCookie, resolveAttach, parseArgs } from '../../lib/index.js'

const options = parseArgs(process.argv.slice(2))
const attach = resolveAttach(options)
const cookie = await exchangeCookie(attach)
const ctx = new Context()
installConnection(ctx, { interactions: 'answer', transport: createTransport(attach, cookie), location: { hostname: new URL(attach.baseUrl).hostname } })
await ctx.plugin(TypertRegistry)
await ctx.plugin({ apply: gateway.apply, inject: gateway.inject })
const session = (await import('@deepseek-ai/dsh-api-session-controller/remote')).default
await ctx.remote.$mount(session)

const connection = ctx.get('connection')
const waitConnected = async () => {
  for (let i = 0; i < 100; i += 1) {
    if (connection.generation.getSnapshot() !== undefined) return
    await new Promise(r => setTimeout(r, 100))
  }
  throw new Error(`not connected: ${connection.state.getSnapshot()} ${connection.state.getDiagnosis() ?? ''}`)
}
await waitConnected()
const out = {}
out.list0 = await ctx.remote.session.list({ limit: 5 })
if (process.argv.includes('--create')) {
  out.create = await ctx.remote.session.create({})
  const id = out.create?.ok ? out.create.value.sessionId : undefined
  if (id !== undefined) {
    out.list1 = await ctx.remote.session.list({ limit: 5 })
    out.catalog = await ctx.remote.session.modelCatalog()
    out.state = await ctx.remote.session.state({ sessionId: id })
    if (process.argv.includes('--prompt')) {
      out.prompt = await ctx.remote.session.prompt({ requestId: crypto.randomUUID(), sessionId: id, mode: 'queue', content: [{ type: 'text', text: 'run a background job and report' }] })
      await new Promise(r => setTimeout(r, 9000))
      out.events = await ctx.remote.session.events({ address: { kind: 'session', sessionId: id }, maxMessages: 80 })
    }
  }
}
process.stdout.write(JSON.stringify(out, (key, value) => typeof value === 'bigint' ? String(value) : value, 2) + '\n')
await ctx.fiber.dispose()
process.exit(0)
