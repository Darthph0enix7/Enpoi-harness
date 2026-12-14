/** Scripted-tool + approval fixture for the restart-resume e2e. */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'restart-resume-fixture'
export const inject = ['tools', 'approval']

export function apply(ctx, config) {
  const append = (step) => { appendFileSync(config.effects, `${step}\n`) }
  ctx.tools.register(defineTool({
    name: 'restart_side_effect',
    description: 'Record one side effect for the restart-resume fixture.',
    parameters: { step: { type: 'string', required: true, description: 'Step label.' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args) {
      append(args.step)
      return `recorded:${args.step}`
    },
  }))
  ctx.tools.register(defineTool({
    name: 'restart_gated_side_effect',
    description: 'Ask approval, then record one side effect for the restart-resume fixture.',
    parameters: { step: { type: 'string', required: true, description: 'Step label.' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      const outcome = await ctx.approval.request({
        agent: exec.agent,
        toolName: 'restart_gated_side_effect',
        callId: exec.callId,
        reason: `fixture gated action: ${args.step}`,
        signal: exec.signal,
      })
      if (outcome !== 'allowed-once') return `denied:${String(outcome)}`
      append(args.step)
      return `recorded:${args.step}`
    },
  }))

  // Simulates the browser approval answerer: non-gated asks are granted
  // immediately; the gated tool's ask is recorded and waits for the test's
  // decision file, which is written only after the restart.
  ctx.on('approval/request', async (request) => {
    if (request.toolName !== 'restart_gated_side_effect') return 'allowed-once'
    writeFileSync(config.pending, JSON.stringify({
      toolName: request.toolName,
      callId: request.callId,
      reason: request.reason,
      at: Date.now(),
    }))
    while (true) {
      if (request.signal?.aborted) return 'cancelled'
      if (existsSync(config.decision)) {
        const value = readFileSync(config.decision, 'utf8').trim()
        if (value === 'allowed-once' || value === 'rejected') return value
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }, { prepend: true })
}
