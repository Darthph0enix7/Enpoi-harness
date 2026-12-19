/** TUI settings section: registered through the seam, covers every setting, disposed with the plugin. */
import { expect, it } from 'vitest'
import { buildJarvisTuiSection, registerJarvisTuiSection } from '../src/tui-section.ts'

it('builds a Jarvis page exposing every jarvis setting with zh/en copy', () => {
  const section = buildJarvisTuiSection('enpoi-jarvis')
  expect(section.ns).toBe('enpoi-jarvis')
  expect(section.title).toBe('Jarvis')
  expect(section.page).toMatchObject({ id: 'jarvis', title: 'Jarvis' })
  expect(section.descriptions).toEqual({ zh: 'Jarvis', en: 'Jarvis' })
  const paths = section.fields.map(field => field.path.join('.'))
  for (const expected of [
    'enabled', 'workdir', 'hub.url', 'hub.credential', 'hub.mcpUrl', 'listen.port', 'browser.url',
    'orchestrator.route', 'subagents.route', 'subagents.roles', 'hubRouteOverride', 'allowedRoutes',
    'jobs.maxConcurrent', 'limits.defaultTokens', 'limits.maxTokens', 'limits.maxConcurrentSubagents', 'asks.timeoutMs',
    'fullAccess', 'debug', 'visibility.hideSessions', 'resume.afterRestart', 'guard.shellTimeoutMs',
    'effects.readOnlyTools', 'effects.readOnlyCommands', 'memory.path', 'memory.searchOtherStores', 'memory.keepOnRemove',
    'skills.dir', 'skills.include', 'tools.dir', 'mcpServers', 'roles', 'prompt',
  ]) {
    expect(paths, expected).toContain(expected)
  }
  expect(section.fields.every(field => field.descriptions?.zh !== undefined && field.descriptions.en !== undefined)).toBe(true)
  const groups = new Set(section.groups?.map(group => group.id))
  for (const field of section.fields) {
    if (field.group !== undefined) expect(groups.has(field.group), field.path.join('.')).toBe(true)
  }
  const mcp = section.fields.find(field => field.path.join('.') === 'mcpServers')!
  expect(mcp.format?.([{ name: 'a', url: 'http://x' }])).toContain('"name":"a"')
  expect(mcp.parse?.('[{"name":"a"}]')).toEqual({ kind: 'set', value: [{ name: 'a' }] })
  expect(mcp.parse?.('not json')).toBeUndefined()
  const allowed = section.fields.find(field => field.path.join('.') === 'allowedRoutes')!
  expect(allowed.format?.(['a', 'b'])).toBe('a, b')
  expect(allowed.parse?.('a, b,')).toEqual({ kind: 'set', value: ['a', 'b'] })
})

it('registers through tuiSettingsSections and removes the section when the plugin disposes', () => {
  const registered = new Map<string, unknown>()
  let disposer: (() => void) | undefined
  const ctx = {
    get: (name: string) => name === 'tuiSettingsSections' ? {
      register: (section: { ns: string }) => {
        registered.set(section.ns, section)
        disposer = () => { registered.delete(section.ns) }
        return disposer
      },
    } : undefined,
  }
  const dispose = registerJarvisTuiSection(ctx, 'enpoi-jarvis')
  expect(registered.has('enpoi-jarvis')).toBe(true)
  dispose()
  expect(registered.has('enpoi-jarvis')).toBe(false)
  // No TUI service mounted (web profile): harmless no-op.
  const noop = registerJarvisTuiSection({ get: () => undefined }, 'enpoi-jarvis')
  expect(() => noop()).not.toThrow()
  // A service that refuses the namespace never breaks plugin activation.
  const throwing = registerJarvisTuiSection({ get: () => ({ register: () => { throw new Error('dup') } }) }, 'enpoi-jarvis')
  expect(() => throwing()).not.toThrow()
})
