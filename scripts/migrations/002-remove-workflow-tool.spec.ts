import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, expect, it } from 'vitest'

const migration = join(dirname(fileURLToPath(import.meta.url)), '002-remove-workflow-tool.mjs')
const roots: string[] = []

function home(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'workflow-removal-'))
  roots.push(root)
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  return root
}

function run(root: string): { status: number | null; stderr: string } {
  const result = spawnSync(process.execPath, [migration], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: root },
  })
  return { status: result.status, stderr: result.stderr ?? '' }
}

afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('removes tool-workflow rows from live presets and .agent-presets, backs up first, and is idempotent', () => {
  const patch = [
    '- insert:',
    '    - id: preset-orchestrator',
    "      name: '@deepseek-ai/dsh-agent-preset'",
    '      config:',
    '        plugins:',
    '          - id: delegation',
    '            name: cordis:group',
    '            group: true',
    '            isolate:',
    '              workflowEngine: true',
    '            config:',
    '              - id: tool-subagent',
    "                name: '@deepseek-ai/dsh-tool-subagent'",
    '              - id: workflow-ptc',
    "                name: '@deepseek-ai/dsh-workflow-ptc'",
    '                config:',
    '                  provider: spawn',
    '              - id: tool-workflow',
    "                name: '@deepseek-ai/dsh-tool-workflow'",
    '              - id: tool-ralph',
    "                name: '@deepseek-ai/dsh-tool-ralph'",
    '',
    '- id: tool-workflow',
    "  name: '@deepseek-ai/dsh-tool-workflow'",
    '  disabled: true',
    '',
  ].join('\n')
  const preset = [
    'plugins:',
    '  - id: tool-subagent',
    "    name: '@deepseek-ai/dsh-tool-subagent'",
    '',
    '  - id: tool-workflow',
    "    name: '@deepseek-ai/dsh-tool-workflow'",
    '    config:',
    '      toolName: workflow',
    '',
    '  - id: tool-ralph',
    "    name: '@deepseek-ai/dsh-tool-ralph'",
    '',
  ].join('\n')
  const root = home({
    'profiles/web/cordis.patch.yml': patch,
    '.agent-presets/sysadmin/agent.cordis.yml': preset,
  })

  const first = run(root)
  expect(first.status).toBe(0)
  expect(first.stderr).toContain('removed 3 retired workflow-tool row(s) in 2 file(s)')
  const patchAfter = readFileSync(join(root, 'profiles/web/cordis.patch.yml'), 'utf8')
  expect(patchAfter).not.toContain('tool-workflow')
  expect(patchAfter).not.toContain('dsh-tool-workflow')
  // Sibling rows, their config, and the still-used workflow engine survive.
  expect(patchAfter).toContain("name: '@deepseek-ai/dsh-tool-subagent'")
  expect(patchAfter).toContain("name: '@deepseek-ai/dsh-workflow-ptc'")
  expect(patchAfter).toContain('provider: spawn')
  expect(patchAfter).toContain("name: '@deepseek-ai/dsh-tool-ralph'")
  expect(patchAfter).toContain('workflowEngine: true')
  const presetAfter = readFileSync(join(root, '.agent-presets/sysadmin/agent.cordis.yml'), 'utf8')
  expect(presetAfter).not.toContain('tool-workflow')
  expect(presetAfter).toContain("name: '@deepseek-ai/dsh-tool-subagent'")
  expect(presetAfter).toContain("name: '@deepseek-ai/dsh-tool-ralph'")
  expect(presetAfter).not.toContain('config:\n      toolName: workflow')

  const backups = readdirSync(join(root, 'profiles/web')).filter(name => name.startsWith('cordis.patch.yml.backup-workflow-removal-'))
  expect(backups).toHaveLength(1)
  expect(readFileSync(join(root, 'profiles/web', backups[0]!), 'utf8')).toBe(patch)
  const presetBackups = readdirSync(join(root, '.agent-presets/sysadmin')).filter(name => name.startsWith('agent.cordis.yml.backup-workflow-removal-'))
  expect(presetBackups).toHaveLength(1)
  expect(readFileSync(join(root, '.agent-presets/sysadmin', presetBackups[0]!), 'utf8')).toBe(preset)

  const second = run(root)
  expect(second.status).toBe(0)
  expect(second.stderr).toContain('no retired workflow-tool rows found')
  expect(readFileSync(join(root, 'profiles/web/cordis.patch.yml'), 'utf8')).toBe(patchAfter)
  expect(readFileSync(join(root, '.agent-presets/sysadmin/agent.cordis.yml'), 'utf8')).toBe(presetAfter)
  expect(readdirSync(join(root, 'profiles/web')).filter(name => name.startsWith('cordis.patch.yml.backup-workflow-removal-'))).toHaveLength(1)
})

it('does nothing without DSH_HOME', () => {
  const result = spawnSync(process.execPath, [migration], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: '' },
  })
  expect(result.status).toBe(0)
  expect(result.stderr).toContain('DSH_HOME is not set')
})
