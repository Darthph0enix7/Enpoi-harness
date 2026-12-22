/**
 * Jarvis preset-scoped runtime: memory tools over the Jarvis store, isolation
 * from the coding store, searchOtherStores (read-only), the skill helper and
 * the assistant-authored tools manifest loader.
 */
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { JarvisMemory, searchOtherMemoryStore } from '../src/memory.ts'
import {
  registerPresetMemoryTools,
  registerPresetSkillTool,
  registerPresetToolsDir,
  resolveJarvisMemoryPath,
} from '../src/preset.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fakePresetContext(shellOutput = 'hello from jarvis tool\n') {
  const tools = new Map<string, { name: string; execute: (args: Record<string, unknown>, exec?: unknown) => Promise<unknown> }>()
  const listeners = new Map<string, ((...args: unknown[]) => unknown)[]>()
  const emitted: { event: string; args: unknown[] }[] = []
  const shell = {
    resolve: (request: Record<string, unknown>) => request,
    execute: async () => ({
      result: async () => ({ exitCode: 0, signal: null, timedOut: false, stdout: { text: shellOutput }, stderr: { text: '' } }),
    }),
  }
  const ctx = {
    get: (name: string) => {
      if (name === 'shell') return shell
      return undefined
    },
    tools: {
      register: (definition: { name: string; execute: (args: Record<string, unknown>, exec?: unknown) => Promise<unknown> }) => {
        tools.set(definition.name, definition)
        return () => { tools.delete(definition.name) }
      },
    },
    on: (event: string, listener: (...args: unknown[]) => unknown) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => { listeners.set(event, (listeners.get(event) ?? []).filter(row => row !== listener)) }
    },
    emit: (event: string, ...args: unknown[]) => { emitted.push({ event, args }) },
    effect: () => () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  return { ctx: ctx as never, tools, emitted }
}

function makeCodingStore(file: string, fact: string): void {
  mkdirSync(join(file, '..'), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE claims (id TEXT PRIMARY KEY, fact TEXT NOT NULL, category TEXT NOT NULL, tags TEXT DEFAULT '',
      state TEXT NOT NULL, source_trust TEXT NOT NULL, origin TEXT NOT NULL, provenance TEXT DEFAULT '',
      created_at INTEGER NOT NULL, committed_at INTEGER, supersedes TEXT, tombstone_reason TEXT);
    CREATE VIRTUAL TABLE claims_fts USING fts5(fact, content='claims', content_rowid='rowid');
    CREATE TRIGGER claims_ai AFTER INSERT ON claims BEGIN
      INSERT INTO claims_fts(rowid, fact) VALUES (new.rowid, new.fact);
    END;
  `)
  db.prepare(`INSERT INTO claims (id, fact, category, state, source_trust, origin, created_at) VALUES ('claim-1', ?, 'PROJECT', 'committed', 'operator', 'memory_save', 1700000000000)`).run(fact)
  db.close()
}

describe('Jarvis preset memory tools', () => {
  it('stores and searches only in the Jarvis store and keeps coding facts separate', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jarvis-preset-memory-'))
    roots.push(root)
    const jarvisFile = join(root, 'jarvis', 'memory.db')
    const codingFile = join(root, 'memory.db')
    makeCodingStore(codingFile, 'coding fact about kubernetes pods')
    const memory = new JarvisMemory(jarvisFile)
    const { ctx, tools } = fakePresetContext()
    registerPresetMemoryTools(ctx, memory, { searchOtherStores: false })
    const previous = process.env.DSH_MEMORY_DB
    process.env.DSH_MEMORY_DB = codingFile
    try {
      expect([...tools.keys()]).toEqual(['jarvis_memory_save', 'jarvis_memory_search', 'jarvis_memory_get', 'jarvis_memory_confirm', 'jarvis_memory_rescind', 'coding_memory_search'])
      const saved = await tools.get('jarvis_memory_save')!.execute({ fact: 'jarvis fact about the calendar feed', category: 'PROJECT' }) as { saved: boolean; id: string }
      expect(saved.saved).toBe(true)
      const local = await tools.get('jarvis_memory_search')!.execute({ query: 'calendar' }) as { facts: { fact: string }[] }
      expect(local.facts.map(row => row.fact)).toEqual(['jarvis fact about the calendar feed'])
      const codingInJarvis = await tools.get('jarvis_memory_search')!.execute({ query: 'kubernetes' }) as { facts: unknown[] }
      expect(codingInJarvis.facts).toEqual([])
      // The single read-only coding search tool sees the coding store and labels it.
      const coding = await tools.get('coding_memory_search')!.execute({ query: 'kubernetes' }) as { facts: { origin: string; fact: string }[] }
      expect(coding.facts).toHaveLength(1)
      expect(coding.facts[0]?.origin).toBe('coding:memory_save')
      expect(coding.facts[0]?.fact).toContain('kubernetes')
      // Coding store never sees the Jarvis fact.
      expect(searchOtherMemoryStore(codingFile, 'calendar')).toEqual([])
      // Rescind hides the Jarvis fact.
      // Batch get expands saved facts and reports unknown ids.
      const full = await tools.get('jarvis_memory_get')!.execute({ ids: [saved.id, 'missing-id'] }) as { facts: { id: string; fact: string }[]; missing?: string[] }
      expect(full.facts.map(row => row.id)).toEqual([saved.id])
      expect(full.facts[0]?.fact).toContain('calendar feed')
      expect(full.missing).toEqual(['missing-id'])
      await tools.get('jarvis_memory_rescind')!.execute({ id: saved.id })
      expect((await tools.get('jarvis_memory_search')!.execute({ query: 'calendar' }) as { facts: unknown[] }).facts).toEqual([])
      // The Jarvis file is its own database, not the coding file.
      expect(existsSync(jarvisFile)).toBe(true)
      expect(jarvisFile).not.toBe(codingFile)
    } finally {
      if (previous === undefined) delete process.env.DSH_MEMORY_DB
      else process.env.DSH_MEMORY_DB = previous
    }
    memory.close()
  })

  it('keeps the deprecated searchOtherStores flag from merging coding facts into Jarvis search', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jarvis-preset-other-'))
    roots.push(root)
    const codingFile = join(root, 'memory.db')
    makeCodingStore(codingFile, 'coding fact about kubernetes pods')
    const memory = new JarvisMemory(join(root, 'jarvis', 'memory.db'))
    memory.add({ fact: 'jarvis fact about the operator', category: 'PROJECT' })
    const { ctx, tools } = fakePresetContext()
    registerPresetMemoryTools(ctx, memory, { searchOtherStores: true })
    const previous = process.env.DSH_MEMORY_DB
    process.env.DSH_MEMORY_DB = codingFile
    try {
      const result = await tools.get('jarvis_memory_search')!.execute({ query: 'kubernetes' }) as { facts: unknown[] }
      expect(result.facts).toEqual([])
      const coding = await tools.get('coding_memory_search')!.execute({ query: 'kubernetes' }) as { facts: { origin: string; fact: string }[] }
      expect(coding.facts).toHaveLength(1)
      expect(coding.facts[0]?.origin).toBe('coding:memory_save')
    } finally {
      if (previous === undefined) delete process.env.DSH_MEMORY_DB
      else process.env.DSH_MEMORY_DB = previous
    }
    memory.close()
  })

  it('resolves a configured memory path and falls back to the default', () => {
    expect(resolveJarvisMemoryPath('')).toContain(join('jarvis', 'memory.db'))
    expect(resolveJarvisMemoryPath('~/custom/jarvis.db')).toMatch(/\/custom\/jarvis\.db$/u)
  })
})

describe('Jarvis preset skill helper', () => {
  it('writes a skill directory with frontmatter and invalidates the catalog event', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jarvis-preset-skill-'))
    roots.push(root)
    const skillsDir = join(root, 'skills')
    const { ctx, tools, emitted } = fakePresetContext()
    registerPresetSkillTool(ctx, skillsDir)
    const result = await tools.get('jarvis_skill_write')!.execute({ name: 'daily-brief', description: 'Build the daily brief', content: 'Body line.' }) as { path: string }
    expect(result.path).toBe(join(skillsDir, 'daily-brief', 'SKILL.md'))
    const text = readFileSync(result.path, 'utf8')
    expect(text).toContain('name: daily-brief')
    expect(text).toContain('Body line.')
    expect(emitted.some(row => row.event === 'fs/observed')).toBe(true)
    await expect(tools.get('jarvis_skill_write')!.execute({ name: '../escape', description: 'x', content: 'y' })).rejects.toThrow(/kebab-case/u)
  })
})

describe('Jarvis assistant-authored tools directory', () => {
  it('registers script tools from manifest.json, executes them, and reloads on change', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jarvis-preset-tools-'))
    roots.push(root)
    const toolsDir = join(root, 'tools')
    mkdirSync(toolsDir, { recursive: true })
    writeFileSync(join(toolsDir, 'manifest.json'), JSON.stringify([{
      id: 'echo', description: 'Echo a name', command: 'bash', args: ['-c', 'echo {who}'],
      params: { who: { type: 'string', description: 'Name', required: true } },
    }]))
    const { ctx, tools } = fakePresetContext('hello-output\n')
    const dir = registerPresetToolsDir(ctx, toolsDir)
    expect(dir.list().map(row => row.name)).toEqual(['jarvis_user_echo'])
    expect(tools.has('jarvis_user_echo')).toBe(true)
    const value = await tools.get('jarvis_user_echo')!.execute({ who: 'operator' }) as { command: string; stdout: string; error: string }
    expect(value.command).toContain("echo 'operator'")
    expect(value.stdout).toContain('hello-output')
    expect(value.error).toBe('')
    // Adding a manifest entry live-registers the new tool.
    writeFileSync(join(toolsDir, 'manifest.json'), JSON.stringify([
      { id: 'echo', description: 'Echo a name', command: 'bash', args: ['-c', 'echo {who}'], params: { who: { type: 'string', required: true } } },
      { id: 'ping', description: 'Ping', command: 'bash', args: ['-c', 'echo pong'] },
    ]))
    dir.reload()
    expect(dir.list().map(row => row.name).sort()).toEqual(['jarvis_user_echo', 'jarvis_user_ping'])
    dir.dispose()
    expect(tools.has('jarvis_user_echo')).toBe(false)
  })
})

describe('Jarvis Windows path and dialect helpers', () => {
  it('expands ~\\ home paths and checks win32 containment case-insensitively', async () => {
    const { expandHomePath, isPathWithin, jarvisShellDialect, quoteShellValue, renderJarvisTemplate, defaultJarvisToolCommand } = await import('../src/preset.ts')
    const { homedir } = await import('node:os')
    const { join } = await import('node:path')
    expect(expandHomePath('~/a')).toBe(join(homedir(), 'a'))
    expect(expandHomePath('~\\a')).toBe(join(homedir(), 'a'))
    expect(isPathWithin('C:\\work\\root', 'C:\\Work\\ROOT\\sub\\file.txt', 'win32')).toBe(true)
    expect(isPathWithin('C:\\work\\root', 'C:\\work\\root2\\file.txt', 'win32')).toBe(false)
    expect(isPathWithin('/srv/app', '/srv/app2/x', 'linux')).toBe(false)
    expect(isPathWithin('/srv/app', '/srv/app/sub/x', 'linux')).toBe(true)
    expect(jarvisShellDialect('pwsh')).toBe('pwsh')
    expect(jarvisShellDialect('powershell.exe')).toBe('pwsh')
    expect(jarvisShellDialect('bash')).toBe('bash')
    expect(jarvisShellDialect('git', 'win32')).toBe('pwsh')
    expect(quoteShellValue("it's", 'pwsh')).toBe("'it''s'")
    expect(quoteShellValue("it's", 'bash')).toBe("'it'\\''s'")
    expect(renderJarvisTemplate('Write-Output {who}', { who: "it's" }, 'pwsh')).toBe("Write-Output 'it''s'")
    expect(defaultJarvisToolCommand('win32')).toBe('pwsh')
    expect(defaultJarvisToolCommand('linux')).toBe('bash')
  })

  it('uses pwsh template quoting when a manifest tool targets pwsh', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jarvis-preset-pwsh-'))
    roots.push(root)
    const toolsDir = join(root, 'tools')
    mkdirSync(toolsDir, { recursive: true })
    writeFileSync(join(toolsDir, 'manifest.json'), JSON.stringify([{
      id: 'echo_ps', description: 'Echo via pwsh', command: 'pwsh',
      args: ['-NoProfile', '-Command', 'Write-Output {who}'],
      params: { who: { type: 'string', required: true } },
    }]))
    const { ctx, tools } = fakePresetContext('out\n')
    const dir = registerPresetToolsDir(ctx, toolsDir)
    expect(dir.list().map(row => row.name)).toEqual(['jarvis_user_echo_ps'])
    const value = await tools.get('jarvis_user_echo_ps')!.execute({ who: "it's me" }) as { command: string; error: string }
    expect(value.error).toBe('')
    expect(value.command).toContain("Write-Output 'it''s me'")
    expect(value.command).not.toContain("'\\''")
    dir.dispose()
  })
})
