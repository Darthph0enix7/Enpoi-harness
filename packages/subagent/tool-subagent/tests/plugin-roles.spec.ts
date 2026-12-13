import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  listRoleRegistry, PluginRoleRegistry, type OrchestrationSettingsHandle, type PluginRoleDescriptor,
} from '@deepseek-ai/dsh-tool-subagent'

function settings(value: unknown): OrchestrationSettingsHandle {
  return { describe: () => [{ ns: 'enpoi-orchestration', value }] }
}

const errand: PluginRoleDescriptor = {
  id: 'errand', source: 'jarvis', persona: 'Run errands.', group: 'specialists',
}

describe('PluginRoleRegistry', () => {
  it('registers a plugin role into the effective registry with its source', () => {
    const plugins = new PluginRoleRegistry(new Context())
    plugins.register(errand)

    const registry = listRoleRegistry(undefined, undefined, plugins.effective())

    expect(registry['errand']).toMatchObject({
      id: 'errand', persona: 'Run errands.', spawnable: true, seat: true, builtin: false, source: 'plugin:jarvis',
    })
  })

  it('lets an operator entry override the plugin row and own its source', () => {
    const plugins = new PluginRoleRegistry(new Context())
    plugins.register(errand)

    const registry = listRoleRegistry(settings({ roles: { errand: { persona: 'Operator persona', label: 'Errands' } } }), undefined, plugins.effective())

    expect(registry['errand']).toMatchObject({ persona: 'Operator persona', label: 'Errands' })
    expect(registry['errand']?.source).toBeUndefined()
  })

  it('never re-enables a role the operator disabled', () => {
    const plugins = new PluginRoleRegistry(new Context())
    plugins.register(errand)

    const registry = listRoleRegistry(settings({ roles: { errand: { disabled: true } } }), undefined, plugins.effective())

    expect(registry['errand']).toBeUndefined()
  })

  it('honors a plugin spawnable:false descriptor', () => {
    const plugins = new PluginRoleRegistry(new Context())
    plugins.register({ ...errand, spawnable: false })

    expect(listRoleRegistry(undefined, undefined, plugins.effective())['errand']?.spawnable).toBe(false)
  })

  it('restores the previous registration when the latest is disposed', () => {
    const plugins = new PluginRoleRegistry(new Context())
    plugins.register({ ...errand, persona: 'first' })
    const dispose = plugins.register({ ...errand, persona: 'second' })
    expect(listRoleRegistry(undefined, undefined, plugins.effective())['errand']?.persona).toBe('second')

    dispose()

    expect(listRoleRegistry(undefined, undefined, plugins.effective())['errand']?.persona).toBe('first')
  })

  it('removes the role when its only registration is disposed', () => {
    const plugins = new PluginRoleRegistry(new Context())
    const dispose = plugins.register(errand)
    dispose()
    expect(listRoleRegistry(undefined, undefined, plugins.effective())['errand']).toBeUndefined()
  })

  it('rejects a descriptor without a source or persona', () => {
    const plugins = new PluginRoleRegistry(new Context())
    expect(() => plugins.register({ id: 'x', source: '', persona: 'p' })).toThrow(/source/)
    expect(() => plugins.register({ id: 'x', source: 's', persona: ' ' })).toThrow(/persona/)
  })
})
