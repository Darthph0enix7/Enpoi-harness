/**
 * Boot migration for the Jarvis prompt: strip the legacy tool-ban sentence
 * from the operator's live Jarvis prompt when it matches the shipped text
 * verbatim. Any edited variant is left untouched and logged.
 */
import { LEGACY_JARVIS_TOOL_BAN_SENTENCE } from './prompt.ts'

/** Narrow settings-service face used by the migration. */
export interface JarvisPromptMigrationSettings {
  describe?: (options?: { redactSecrets?: boolean }) => readonly { ns: string; revision?: number; value?: unknown }[]
  mutate?: (ns: string, ops: readonly { op: 'set' | 'unset'; path: string[]; value?: unknown }[], revision?: number) => Promise<void>
}

/** Outcome of one migration attempt. */
export type JarvisPromptMigrationResult = 'unchanged' | 'stripped' | 'drift-logged' | 'unavailable'

/** Loose detector for a hand-edited variant of the legacy tool-ban sentence. */
const LEGACY_TOOL_BAN_HINT = /Never call session_search|session_\* tool|list_mcp_resources/u

/**
 * Strip the legacy tool-ban sentence from the live operator Jarvis prompt.
 * Only the verbatim shipped sentence is removed; a variant is logged and left
 * alone so operator-authored prompt text is never rewritten by guesswork.
 * @param settings - the settings service handle (optional).
 * @param namespace - the Jarvis plugin settings namespace (profile entry id).
 * @param log - structured log sink.
 * @returns what the migration did.
 */
export async function migrateLegacyJarvisPrompt(
  settings: JarvisPromptMigrationSettings | undefined,
  namespace: string,
  log: (level: 'info' | 'warn', message: string) => void = () => {},
): Promise<JarvisPromptMigrationResult> {
  if (settings?.describe === undefined || settings.mutate === undefined) return 'unavailable'
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const descriptor = settings.describe().find(row => row.ns === namespace)
      if (descriptor === undefined) return 'unavailable'
      const value = descriptor.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'unchanged'
      const prompt = (value as { prompt?: unknown }).prompt
      if (typeof prompt !== 'string' || prompt.trim() === '') return 'unchanged'
      if (!prompt.includes(LEGACY_JARVIS_TOOL_BAN_SENTENCE)) {
        if (LEGACY_TOOL_BAN_HINT.test(prompt)) {
          log('warn', 'enpoi-jarvis: operator prompt still carries edited tool-ban prose; left untouched (not the verbatim shipped sentence)')
          return 'drift-logged'
        }
        return 'unchanged'
      }
      const trailing = `${LEGACY_JARVIS_TOOL_BAN_SENTENCE} `
      const stripped = (prompt.includes(trailing)
        ? prompt.replace(trailing, '')
        : prompt.replace(LEGACY_JARVIS_TOOL_BAN_SENTENCE, ''))
        .replace(/[ \t]{2,}/gu, ' ')
        .trim()
      await settings.mutate(namespace, [{ op: 'set', path: ['prompt'], value: stripped }], descriptor.revision)
      log('info', 'enpoi-jarvis: removed the legacy tool-ban sentence from the operator Jarvis prompt')
      return 'stripped'
    } catch {
      // A concurrent settings write moved the revision; retry from a fresh read.
    }
  }
  log('warn', 'enpoi-jarvis: prompt migration skipped after repeated settings conflicts')
  return 'unavailable'
}

/**
 * Rewrite legacy Jarvis memory tool names in a stored operator prompt to the
 * renamed `jarvis_memory_*` tools. Only the exact legacy identifiers are
 * rewritten; every other word of the prompt is untouched. A prompt with no
 * legacy reference answers `unchanged` and writes nothing.
 */
export async function migrateLegacyJarvisMemoryPrompt(
  settings: JarvisPromptMigrationSettings | undefined,
  namespace: string,
  log: (level: 'info' | 'warn', message: string) => void = () => {},
): Promise<'unchanged' | 'rewritten' | 'unavailable'> {
  if (settings?.describe === undefined || settings.mutate === undefined) return 'unavailable'
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const descriptor = settings.describe().find(row => row.ns === namespace)
      if (descriptor === undefined) return 'unavailable'
      const value = descriptor.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'unchanged'
      const prompt = (value as { prompt?: unknown }).prompt
      if (typeof prompt !== 'string' || prompt.trim() === '') return 'unchanged'
      const rewritten = prompt.replace(/(?<!jarvis_)\bmemory_(save|search|get|confirm|rescind)\b/gu, 'jarvis_memory_$1')
      if (rewritten === prompt) return 'unchanged'
      await settings.mutate(namespace, [{ op: 'set', path: ['prompt'], value: rewritten }], descriptor.revision)
      log('info', 'enpoi-jarvis: updated legacy memory_* tool names in the operator Jarvis prompt to jarvis_memory_*')
      return 'rewritten'
    } catch {
      // A concurrent settings write moved the revision; retry from a fresh read.
    }
  }
  log('warn', 'enpoi-jarvis: memory prompt migration skipped after repeated settings conflicts')
  return 'unavailable'
}
