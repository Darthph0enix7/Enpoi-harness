import { LlmAdapter } from '@deepseek-ai/dsh-llm'

export const name = 'scripted-model'
export const inject = ['llm']

function textOf(m) {
  if (!m || m.role !== 'user') return ''
  const c = m.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    const parts = c.filter(p => p && p.type === 'text' && typeof p.text === 'string').map(p => p.text)
    if (parts.length > 0) return parts.join(' ')
  }
  return ''
}

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const text = textOf(messages[i])
    if (text !== '') return text
  }
  return ''
}

function markerText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const text = textOf(messages[i])
    if (/^(?:bash-escalate|ask-question|bash)\s/u.test(text)) return text
  }
  return lastUserText(messages)
}

function lastRole(messages) {
  const last = messages[messages.length - 1]
  return last && typeof last === 'object' ? last.role : undefined
}

function toolCall(callId, name, args) {
  const argumentsText = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: argumentsText },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: argumentsText } },
    { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

function textReply(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

class ScriptedAdapter extends LlmAdapter {
  providerInfo(provider) { return { id: provider, name: 'Scripted' } }
  listModels(provider) { return Promise.resolve([{ provider, id: 'scripted-model', name: 'Scripted Model' }]) }
  resolveModel(provider, model) { return Promise.resolve({ provider, id: model, name: model }) }
  async *stream(options) {
    const messages = options.messages ?? []
    // A side chat wraps the question in session context; use the question alone.
    const wrapped = lastUserText(messages)
    const marker = wrapped.lastIndexOf('## Question')
    const sideQuestion = marker < 0 ? '' : wrapped.slice(marker + '## Question'.length).trim()
    const input = sideQuestion === '' ? markerText(messages) : sideQuestion
    // After a tool result, finish with a short text so the turn can settle.
    if (lastRole(messages) === 'tool') {
      for (const chunk of textReply(`scripted-reply: tool done for ${input.slice(0, 120)}`)) yield chunk
      return
    }
    const escalate = /^bash-escalate\s+([\s\S]+)$/u.exec(input)
    if (escalate !== null) {
      for (const chunk of toolCall(`call-${Date.now()}`, 'bash', {
        command: escalate[1],
        description: 'scenario command',
        sandbox_permissions: 'danger-full-access',
        justification: 'scenario needs wider access',
      })) yield chunk
      return
    }
    const question = /^ask-question\s+([\s\S]+)$/u.exec(input)
    if (question !== null) {
      for (const chunk of toolCall(`call-${Date.now()}`, 'ask_user_question', {
        questions: [{
          id: 'q1',
          question: question[1],
          options: [{ label: 'yes' }, { label: 'no' }],
        }],
      })) yield chunk
      return
    }
    const slow = /^slow\s+([\s\S]+)$/u.exec(input)
    if (slow !== null) {
      await new Promise(resolve => setTimeout(resolve, 12000))
      for (const chunk of textReply(`scripted-slow: ${slow[1].slice(0, 120)}`)) yield chunk
      return
    }
    const bash = /^bash\s+([\s\S]+)$/u.exec(input)
    if (bash !== null) {
      for (const chunk of toolCall(`call-${Date.now()}`, 'bash', { command: bash[1], description: 'scenario command' })) yield chunk
      return
    }
    for (const chunk of textReply(`scripted-reply: ${input.slice(0, 200)}`)) yield chunk
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter(['scripted'], new ScriptedAdapter())
}
