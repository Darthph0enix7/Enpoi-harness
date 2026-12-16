/**
 * Jarvis prompt migration: the shipped prompt carries no tool-ban prose, and
 * the install migration strips only the verbatim legacy sentence from a live
 * operator prompt (edited variants are logged and left untouched).
 */
import { describe, expect, it } from 'vitest'
import { migrateLegacyJarvisPrompt } from '../src/migration.ts'
import { DEFAULT_JARVIS_PROMPT, LEGACY_JARVIS_TOOL_BAN_SENTENCE } from '../src/prompt.ts'

function setting(value: Record<string, unknown> | undefined, options: { conflictOnce?: boolean } = {}) {
  let doc = value === undefined ? undefined : structuredClone(value)
  let revision = 1
  let conflicts = options.conflictOnce === true ? 1 : 0
  const writes: { ns: string; ops: unknown; revision: number | undefined }[] = []
  return {
    writes,
    current: () => doc,
    settings: {
      describe: () => (doc === undefined ? [] : [{ ns: 'jarvis', revision, value: structuredClone(doc) }]),
      mutate: async (ns: string, ops: readonly { op: 'set' | 'unset'; path: string[]; value?: unknown }[], expected?: number) => {
        if (conflicts > 0) {
          conflicts -= 1
          throw new Error('settings namespace changed since it was read')
        }
        if (expected !== undefined && expected !== revision) throw new Error('settings namespace changed since it was read')
        const next = doc === undefined ? {} : doc
        for (const op of ops) {
          if (op.op === 'set' && op.path.length === 1) next[op.path[0]!] = op.value
          if (op.op === 'unset' && op.path.length === 1) delete next[op.path[0]!]
        }
        doc = next
        revision += 1
        writes.push({ ns, ops, revision: expected })
      },
    },
  }
}

describe('legacy Jarvis tool-ban prompt migration', () => {
  it('ships no tool-ban sentence in the default Jarvis prompt', () => {
    expect(DEFAULT_JARVIS_PROMPT).not.toContain('Never call session_search')
    expect(DEFAULT_JARVIS_PROMPT).not.toContain('list_mcp_resources')
    expect(DEFAULT_JARVIS_PROMPT).not.toContain('compressor_retrieve')
  })

  it('strips the verbatim sentence from the live operator prompt and keeps the rest intact', async () => {
    const prompt = `Use these Jarvis tools first for anything about my calendar. ${LEGACY_JARVIS_TOOL_BAN_SENTENCE} Do not use bash to investigate the harness.`
    const f = setting({ prompt })
    const logs: string[] = []
    expect(await migrateLegacyJarvisPrompt(f.settings, 'jarvis', (level, message) => { logs.push(`${level}:${message}`) })).toBe('stripped')
    expect(f.writes).toHaveLength(1)
    expect(f.writes[0]?.ns).toBe('jarvis')
    expect(f.current()?.prompt).toBe('Use these Jarvis tools first for anything about my calendar. Do not use bash to investigate the harness.')
    expect(logs.some(line => line.startsWith('info:'))).toBe(true)
  })

  it('retries a settings conflict once and still lands the stripped prompt', async () => {
    const prompt = `Prefix ${LEGACY_JARVIS_TOOL_BAN_SENTENCE} Suffix`
    const f = setting({ prompt }, { conflictOnce: true })
    expect(await migrateLegacyJarvisPrompt(f.settings, 'jarvis')).toBe('stripped')
    expect(f.current()?.prompt).toBe('Prefix Suffix')
  })

  it('logs an edited variant and leaves it untouched', async () => {
    const prompt = 'Never call session_search or list_mcp_resources here.'
    const f = setting({ prompt })
    const logs: string[] = []
    expect(await migrateLegacyJarvisPrompt(f.settings, 'jarvis', (level, message) => { logs.push(`${level}:${message}`) })).toBe('drift-logged')
    expect(f.writes).toHaveLength(0)
    expect(f.current()?.prompt).toBe(prompt)
    expect(logs.some(line => line.startsWith('warn:'))).toBe(true)
  })

  it('does nothing without a prompt or a settings service', async () => {
    const f = setting(undefined)
    expect(await migrateLegacyJarvisPrompt(f.settings, 'jarvis')).toBe('unavailable')
    expect(await migrateLegacyJarvisPrompt(undefined, 'jarvis')).toBe('unavailable')
    const clean = setting({ prompt: 'Just a normal prompt.' })
    expect(await migrateLegacyJarvisPrompt(clean.settings, 'jarvis')).toBe('unchanged')
    expect(clean.writes).toHaveLength(0)
  })
})
