import { LlmAdapter } from '@deepseek-ai/dsh-llm'

export const name = 'scripted-model'
export const inject = ['llm']

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m && m.role === 'user') {
      const c = m.content
      if (typeof c === 'string') return c
      if (Array.isArray(c)) {
        const parts = c.filter(p => p && p.type === 'text' && typeof p.text === 'string').map(p => p.text)
        if (parts.length > 0) return parts.join(' ')
      }
    }
  }
  return ''
}

class ScriptedAdapter extends LlmAdapter {
  providerInfo(provider) { return { id: provider, name: 'Scripted' } }
  listModels(provider) { return Promise.resolve([{ provider, id: 'scripted-model', name: 'Scripted Model' }]) }
  resolveModel(provider, model) { return Promise.resolve({ provider, id: model, name: model }) }
  async *stream(options) {
    const input = lastUserText(options.messages ?? [])
    const text = `scripted-reply: ${input.slice(0, 200)}`
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter(['scripted'], new ScriptedAdapter())
}
