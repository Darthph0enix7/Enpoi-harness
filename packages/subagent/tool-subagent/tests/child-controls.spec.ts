/**
 * Jarvis-tree role controls: plugin role route/tools/MCP/skills and the
 * per-dispatch narrowing arguments. Narrowing never widens the role surface.
 */
import { describe, expect, it } from 'vitest'
import type { SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import { PluginRoleRegistry } from '../src/plugin-roles.ts'
import { applyChildControls, parseChildControls, type ResolvedRole } from '../src/index.ts'
import { callSubagent, setup, text } from './harness.ts'

async function setupWithRole(register: (registry: PluginRoleRegistry) => void, onStart: (request: SubagentStartRequest) => void) {
  let seen: SubagentStartRequest | undefined
  const ctx = await setup({ provider: 'mock', childControls: true, extraTools: ['mcp__testmcp__echo', 'mcp__other__echo'] }, {
    onStart: (request) => { seen = request; onStart(request) },
  })
  const registry = new PluginRoleRegistry(ctx)
  register(registry)
  return { ctx, seen: () => seen }
}

describe('per-role plugin descriptors', () => {
  it('passes the role tool/MCP/skill subset and route to the child request', async () => {
    const { ctx, seen } = await setupWithRole((registry) => {
      registry.register({
        id: 'scout',
        source: 'jarvis',
        label: 'Scout',
        persona: 'Read the page.',
        tools: { available: ['read', 'bash'] },
        route: { provider: 'alpha', model: 'child-model' },
        mcp: ['testmcp'],
        skills: ['harness-authoring'],
      })
    }, () => {})
    const result = await callSubagent(ctx, { role: 'scout', description: 'Scout the page', prompt: 'Read it.' })
    expect(result.isError).toBe(false)
    const request = seen()
    expect(request).toBeDefined()
    expect(request?.agentOptions).toMatchObject({ provider: 'alpha', model: 'child-model' })
    expect(request?.toolFilter?.allow).toContain('read')
    expect(request?.toolFilter?.deny).toContain('mcp__other__echo')
    expect(request?.toolFilter?.allow).not.toContain('mcp__other__echo')
    expect(request?.skillFilter).toEqual(['harness-authoring'])
  })
})

describe('per-dispatch child narrowing', () => {
  it('parses only non-empty string arrays', () => {
    expect(parseChildControls({ tools: ['read', 'read'], skills: ['a'], mcp: [] })).toEqual({ tools: ['read'], skills: ['a'] })
    expect(() => parseChildControls({ tools: 'read' })).toThrow(/array/u)
  })

  it('narrows tools, MCP and skills to a subset of the role and never widens', async () => {
    const { ctx, seen } = await setupWithRole((registry) => {
      registry.register({
        id: 'scout',
        source: 'jarvis',
        persona: 'Read the page.',
        tools: { available: ['read', 'bash'] },
        mcp: ['testmcp'],
        skills: ['harness-authoring'],
      })
    }, () => {})
    const narrowed = await callSubagent(ctx, {
      role: 'scout', description: 'Read only', prompt: 'Read.',
      tools: ['read'], mcp: ['testmcp'], skills: ['harness-authoring'],
    })
    expect(narrowed.isError).toBe(false)
    const request = seen()
    expect(request?.toolFilter?.allow).toContain('read')
    expect(request?.toolFilter?.allow).not.toContain('bash')
    expect(request?.toolFilter?.allow).not.toContain('mcp__other__echo')
    expect(request?.skillFilter).toEqual(['harness-authoring'])

    const widenedTool = await callSubagent(ctx, { role: 'scout', description: 'Write', prompt: 'Write.', tools: ['write'] })
    expect(widenedTool.isError).toBe(true)
    expect(text(widenedTool)).toMatch(/cannot widen/iu)

    const widenedMcp = await callSubagent(ctx, { role: 'scout', description: 'Other MCP', prompt: 'Call.', mcp: ['other'] })
    expect(widenedMcp.isError).toBe(true)
    expect(text(widenedMcp)).toMatch(/cannot widen/iu)

    const widenedSkill = await callSubagent(ctx, { role: 'scout', description: 'Other skill', prompt: 'Use.', skills: ['other-skill'] })
    expect(widenedSkill.isError).toBe(true)
    expect(text(widenedSkill)).toMatch(/cannot widen/iu)
  })

  it('rejects a dispatch tool outside a deny-only role surface', () => {
    const role: ResolvedRole = {
      id: 'errand', seat: true, builtin: false, spawnable: true,
      deny: ['write'], persona: 'Run errands.',
    }
    const base = { deny: ['subagent', 'write'] }
    expect(() => applyChildControls(base, 'errand', role, { tools: ['write'] }, ['read', 'write'])).toThrow(/cannot widen/u)
    const ok = applyChildControls(base, 'errand', role, { tools: ['read'] }, ['read', 'write'])
    expect(ok.toolFilter.allow).toEqual(['read'])
  })
})
