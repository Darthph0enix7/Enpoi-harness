import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, expect, it } from 'vitest'

const migration = join(dirname(fileURLToPath(import.meta.url)), '001-retire-preset-plugin-refs.mjs')
const roots: string[] = []

function home(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'preset-migration-'))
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

it('drops a retired subpath row, rewrites a renamed package, and leaves live rows alone', () => {
  const preset = [
    'plugins:',
    '  - id: tool-subagent-control',
    "    name: '@deepseek-ai/dsh-tool-subagent-control'",
    '',
    '  - id: tool-subagent-list-agents',
    "    name: '@deepseek-ai/dsh-tool-subagent-control/list-agents'",
    '    # stale recovery row',
    '    disabled: false',
    '',
    '  - id: office',
    "    name: '@deepseek-ai/dsh-office-to-pdf'",
    '    config:',
    '      priority: 1',
    '',
    '  - id: keep',
    "    name: '@deepseek-ai/dsh-tool-subagent'",
    '',
  ].join('\n')
  const patch = [
    '- insert:',
    '    - id: legacy-list',
    "      name: '@deepseek-ai/dsh-tool-subagent-control/list-agents'",
    '      config:',
    '        nested: true',
    '    - id: untouched',
    "      name: '@deepseek-ai/dsh-tool-subagent'",
    '',
  ].join('\n')
  const root = home({
    '.agent-presets/sysadmin/agent.cordis.yml': preset,
    'profiles/web/cordis.patch.yml': patch,
  })

  const first = run(root)
  expect(first.status).toBe(0)
  expect(first.stderr).toContain('3 retired preset plugin reference(s) updated')
  const presetAfter = readFileSync(join(root, '.agent-presets/sysadmin/agent.cordis.yml'), 'utf8')
  expect(presetAfter).not.toContain('list-agents')
  expect(presetAfter).not.toContain('office-to-pdf')
  expect(presetAfter).toContain("name: '@deepseek-ai/dsh-office-kit'")
  expect(presetAfter).toContain('config:\n      priority: 1')
  expect(presetAfter).toContain("name: '@deepseek-ai/dsh-tool-subagent'")
  const patchAfter = readFileSync(join(root, 'profiles/web/cordis.patch.yml'), 'utf8')
  expect(patchAfter).not.toContain('list-agents')
  expect(patchAfter).toContain("name: '@deepseek-ai/dsh-tool-subagent'")

  // Idempotent: a second run finds nothing and leaves both files byte-identical.
  const second = run(root)
  expect(second.status).toBe(0)
  expect(second.stderr).toContain('no retired preset plugin references found')
  expect(readFileSync(join(root, '.agent-presets/sysadmin/agent.cordis.yml'), 'utf8')).toBe(presetAfter)
  expect(readFileSync(join(root, 'profiles/web/cordis.patch.yml'), 'utf8')).toBe(patchAfter)
})

it('does nothing without DSH_HOME', () => {
  const result = spawnSync(process.execPath, [migration], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: '' },
  })
  expect(result.status).toBe(0)
  expect(result.stderr).toContain('DSH_HOME is not set')
})
