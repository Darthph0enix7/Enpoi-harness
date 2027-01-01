import { describe, expect, it } from 'vitest'
import { summarizeApprovalArguments } from '../src/registry.ts'

/**
 * Approval summaries are a bounded, per-tool allowlist over trusted tool-call
 * arguments. They never use the model description, and credential values are
 * redacted before rendering.
 */
describe('approval summary', () => {
  it('names only the bash program; the full redacted command has its own field', () => {
    const summary = summarizeApprovalArguments('bash', {
      description: 'model-controlled prose with SUPER_SECRET_DESCRIPTION',
      command: 'TOKEN=SUPER_SECRET_VALUE printf approved > /tmp/x',
      nested: { apiKey: 'SUPER_SECRET_NESTED' },
    })
    expect(summary).toBe('bash: command omitted')
    expect(summarizeApprovalArguments('bash', { command: 'rm -rf /tmp/x # SUPER_SECRET' })).toBe('bash: rm')
    expect(summary).not.toContain('SUPER_SECRET_VALUE')
    expect(summary).not.toContain('SUPER_SECRET_DESCRIPTION')
    expect(summary).not.toContain('SUPER_SECRET_NESTED')
  })

  it('renders a path field but redacts credential-looking path fragments', () => {
    expect(summarizeApprovalArguments('write', { path: '/tmp/ok.txt', token: 'SUPER_SECRET' })).toBe('write: path=/tmp/ok.txt')
    expect(summarizeApprovalArguments('edit', { file_path: '/tmp/token=SUPER_SECRET/x' })).toBe('edit: path=/tmp/token=[redacted]')
    expect(summarizeApprovalArguments('read', { path: { nested: 'SUPER_SECRET' } })).toBeUndefined()
  })

  it('strips URL userinfo, query, and fragment from web_fetch', () => {
    const summary = summarizeApprovalArguments('web_fetch', {
      url: 'https://user:SUPER_SECRET@example.com/private?token=SUPER_SECRET#SUPER_SECRET',
    })
    expect(summary).toBe('web_fetch: example.com/private')
    expect(summary).not.toContain('SUPER_SECRET')
  })

  it('omits MCP arguments and unknown tools', () => {
    expect(summarizeApprovalArguments('mcp__fixture__echo', { text: 'SUPER_SECRET' })).toBe('mcp: mcp__fixture__echo')
    expect(summarizeApprovalArguments('unknown_tool', { secret: 'SUPER_SECRET' })).toBeUndefined()
    expect(summarizeApprovalArguments('web_search', { query: 'SUPER_SECRET' })).toBe('web_search: query omitted')
  })

  it('bounds freeform values and redacts bearer-style strings', () => {
    const summary = summarizeApprovalArguments('grep', { pattern: 'Authorization: Bearer SUPER_SECRET_TOKEN_VALUE' })
    expect(summary).toContain('grep: pattern=')
    expect(summary).toContain('[redacted]')
    expect(summary).not.toContain('SUPER_SECRET_TOKEN_VALUE')
    expect(String(summary).length).toBeLessThanOrEqual(160)
  })
})
