import { Context } from '@deepseek-ai/cordis'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import * as gateway from '@deepseek-ai/dsh-api-gateway/client'
import { createTransport, exchangeCookie, resolveAttach, parseArgs } from '../../lib/index.js'
const ctx = new Context()
const attach = resolveAttach(parseArgs(process.argv.slice(2)))
installConnection(ctx, { interactions: 'none', transport: createTransport(attach, await exchangeCookie(attach)), location: { hostname: new URL(attach.baseUrl).hostname } })
await ctx.plugin(TypertRegistry)
await ctx.plugin({ apply: gateway.apply, inject: gateway.inject })
await ctx.remote.$mount((await import('@deepseek-ai/dsh-api-settings-controller/remote')).default)
for (let i=0;i<100;i+=1){ if (ctx.get('connection').generation.getSnapshot()!==undefined) break; await new Promise(r=>setTimeout(r,100)) }
const out = await ctx.remote.settings.describeArtifact('modelChains.resolved', undefined)
const ns = await ctx.remote.settings.describeNamespace('enpoi-orchestration')
process.stdout.write(JSON.stringify({ artifact: out, ns: { value: ns?.value?.value, base: ns?.value?.base } }, null, 2).slice(0, 6000) + '\n')
await ctx.fiber.dispose(); process.exit(0)
