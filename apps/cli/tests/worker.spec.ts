/**
 * Worker command helpers: overlay defaults, inherited browser MCP discovery,
 * and option defaults. The service/install side effects are exercised by the
 * live scratch proof; these specs keep the pure policy deterministic.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { inheritedBrowserMcpIds, parseOptions, renderOverlay } from '../src/worker.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('dsh worker overlay defaults', () => {
  it('disables update-check and provider-sync by default', () => {
    const text = renderOverlay({ disabledPlugins: ['enpoi-update-check', 'enpoi-provider-sync'], enabledPlugins: [] })
    expect(text).toContain('- id: enpoi-update-check')
    expect(text).toContain('    enabled: false')
    expect(text).toContain('- id: enpoi-provider-sync')
    expect(text).toContain('  disabled: true')
  })

  it('keeps a plugin explicitly enabled', () => {
    const text = renderOverlay({
      disabledPlugins: ['enpoi-update-check', 'enpoi-provider-sync', 'some-plugin'],
      enabledPlugins: ['enpoi-provider-sync'],
    })
    expect(text).not.toContain('- id: enpoi-provider-sync')
    expect(text).toContain('- id: some-plugin')
    expect(text).toContain('- id: enpoi-update-check')
  })

  it('finds inherited browser MCP servers in the source composition', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-worker-cmd-'))
    roots.push(root)
    writeFileSync(join(root, 'cordis.patch.yml'), [
      '- id: enpoi-orchestration',
      '  config:',
      '    mcpServers:',
      '      browser-macbook: {}',
      '      plane-mcp: {}',
    ].join('\n'))
    expect(inheritedBrowserMcpIds(root)).toEqual(['browser-macbook'])
  })
})

describe('dsh worker options', () => {
  it('defaults the home, port, alias, and capability policy', () => {
    const { command, options } = parseOptions(['install'])
    expect(command).toBe('install')
    expect(options.home.endsWith('.dsh-worker')).toBe(true)
    expect(options.port).toBe(3290)
    expect(options.alias).toBe('hub')
    expect(options.caps).toEqual(['read', 'search', 'write', 'shell'])
    expect(options.limits.maxSteps).toBe(40)
    expect(options.force).toBe(false)
  })

  it('accepts repeated plugin and MCP toggles plus numeric limits', () => {
    const { options } = parseOptions([
      'install', '--port', '3291', '--disable-plugin', 'a', '--disable-plugin', 'b',
      '--enable-mcp', 'browser-macbook', '--max-steps', '5',
    ])
    expect(options.port).toBe(3291)
    expect(options.disabledPlugins).toEqual(['a', 'b'])
    expect(options.enabledMcp).toEqual(['browser-macbook'])
    expect(options.limits.maxSteps).toBe(5)
  })
})
