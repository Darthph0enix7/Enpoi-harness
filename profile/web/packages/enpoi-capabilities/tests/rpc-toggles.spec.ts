/**
 * The `enpoiCapabilities` drawer toggles: the list reads the same
 * `enpoi-orchestration.capabilities` document the Web drawer renders, and the
 * write is a revision-fenced `settings.mutate` op with a protected-id guard.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { EnpoiCapabilitiesService } from '../src/rpc.js'
import { PROTECTED_CAPABILITIES, TOGGLE_PROTECTED_CAPABILITIES } from '../src/types.js'

function harness() {
  const ctx = new Context()
  let revision = 1
  let capabilities: { tools: Record<string, boolean>; skills: Record<string, boolean>; mcp: Record<string, boolean> } = {
    tools: { read: true, bash: true, edit: true },
    skills: {},
    mcp: {},
  }
  const mutate = async (
    _ns: string,
    ops: Array<{ path: string[]; value?: unknown }>,
    expectedRevision?: number,
  ): Promise<void> => {
    if (expectedRevision !== undefined && expectedRevision !== revision) {
      throw Object.assign(new Error('stale revision'), { code: 'SETTINGS_CONFLICT' })
    }
    for (const op of ops) {
      const [, kind, id] = op.path
      if (kind === 'tools' || kind === 'skills' || kind === 'mcp') capabilities[kind][id as string] = op.value as boolean
    }
    revision += 1
  }
  ctx.provide('settings', {
    describe: () => [{ ns: 'enpoi-orchestration', revision, value: { capabilities } }],
    mutate,
  } as never)
  const service = new EnpoiCapabilitiesService(ctx)
  return { ctx, service, capabilities: () => capabilities, revision: () => revision }
}

describe('EnpoiCapabilitiesService toggles', () => {
  it('lists the global capability maps with the fencing revision', async () => {
    const { service, ctx } = harness()
    try {
      await expect(service.capabilityToggles()).resolves.toEqual({
        capabilities: { tools: { read: true, bash: true, edit: true }, skills: {}, mcp: {} },
        revision: 1,
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('protects the shell from the global toggle while leaving permission denial intact', () => {
    expect(PROTECTED_CAPABILITIES.has('bash')).toBe(false)
    expect(TOGGLE_PROTECTED_CAPABILITIES.has('bash')).toBe(true)
    expect(TOGGLE_PROTECTED_CAPABILITIES.has('read')).toBe(true)
  })

  it('writes a toggle through the revision fence and refuses to disable a protected id', async () => {
    const { service, ctx, capabilities } = harness()
    try {
      const written = await service.setCapabilityToggle('tools', 'edit', false, 1)
      expect(written).toMatchObject({ ok: true, revision: 2 })
      expect(capabilities().tools.edit).toBe(false)

      await expect(service.setCapabilityToggle('tools', 'read', false)).rejects.toMatchObject({
        code: 'capability/protected',
        details: { kind: 'tools', id: 'read' },
      })
      await expect(service.setCapabilityToggle('tools', 'bash', false)).rejects.toMatchObject({
        code: 'capability/protected',
        details: { kind: 'tools', id: 'bash' },
      })
      expect(capabilities().tools.read).toBe(true)
      expect(capabilities().tools.bash).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('retries a stale revision instead of clobbering a concurrent write', async () => {
    const { service, ctx, capabilities } = harness()
    try {
      const written = await service.setCapabilityToggle('skills', 'tier1-workflow', false, 0)
      expect(written).toMatchObject({ ok: true })
      expect(capabilities().skills['tier1-workflow']).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
