/**
 * Deterministic probe generation for the Phase-3 bench.
 *
 * For the 4c2ec141 session the bench auto-generates probes from the recorded
 * log — user directives (verbatim heads), git commits and touched files — and
 * measures how many stay present in the active context plus the deterministic
 * compartments after folds. This is the deterministic recall floor: no judge,
 * no model, only substring presence of facts the fold must never lose.
 */

import { parseCommitFacts } from '@deepseek-ai/dsh-context-engine'
import { streamSessionEvents } from './corpus.ts'
import type { FoldProbe } from './fold-replay.ts'

const COMMIT_RE = /\[[^\]\s]+ ([0-9a-f]{7,40})\]|\bcommit ([0-9a-f]{7,40})\b/gu
const FILE_TOUCH_TOOLS = new Set([
  'write', 'edit', 'multiedit', 'multi_edit', 'apply_patch', 'str_replace_editor',
  'notebook_edit', 'write_file', 'edit_file', 'create_file',
])
const DIRECTIVE_MAX = 200

function firstLine(text: string): string {
  return text.split('\n', 1)[0]?.trim() ?? ''
}

function textOfContent(content: readonly { type: string; text?: string }[]): string {
  return content.map(block => (block.type === 'text' ? block.text ?? '' : '')).join('\n')
}

/** Probe counts per category. */
export interface FoldProbeCounts {
  directives?: number
  commits?: number
  files?: number
}

/** Sample `count` entries evenly across the whole session order. */
function sample<T>(items: readonly T[], count: number): T[] {
  if (items.length <= count) return [...items]
  const out: T[] = []
  for (let index = 0; index < count; index += 1) {
    const pick = items[Math.min(items.length - 1, Math.floor(((index + 0.5) * items.length) / count))]
    if (pick !== undefined) out.push(pick)
  }
  return out
}

/** Extract deterministic probes from one session artifact. */
export function buildDeterministicProbes(path: string, counts: FoldProbeCounts = {}): FoldProbe[] {
  const directives = new Map<string, string>()
  const commits = new Map<string, string>()
  const files = new Map<string, string>()
  for (const event of streamSessionEvents(path)) {
    if (event.type === 'user/message') {
      const source = event.data.source.kind
      // Only genuine user turns are directives; runtime, keeper, job and
      // reminder messages share this transport role but are not directives.
      if (source !== undefined && source !== 'user') continue
      const text = firstLine(textOfContent(event.data.content))
      if (text.length < 12 || text.startsWith('<') || text.startsWith('[')) continue
      const value = text.slice(0, DIRECTIVE_MAX)
      if (!directives.has(value)) directives.set(value, value)
      continue
    }
    if (event.type === 'tool/result') {
      const text = textOfContent(event.data.message.content)
      for (const match of text.matchAll(COMMIT_RE)) {
        const sha = match[1] ?? match[2]
        if (sha !== undefined && !commits.has(sha)) commits.set(sha, sha)
      }
      for (const commit of parseCommitFacts(text, Number(event.seq), 'log')) {
        for (const file of commit.files) files.set(file, file)
      }
      continue
    }
    if (event.type === 'tool/call') {
      if (!FILE_TOUCH_TOOLS.has(event.data.name)) continue
      try {
        const args = JSON.parse(event.data.arguments) as Record<string, unknown>
        const add = (value: unknown): void => {
          if (typeof value === 'string' && value.includes('/')) files.set(value, value)
        }
        for (const key of ['file_path', 'filePath', 'path', 'file']) add(args[key])
        for (const key of ['files', 'file_paths', 'filePaths']) {
          const list = args[key]
          if (Array.isArray(list)) for (const item of list) add(typeof item === 'string' ? item : (item as { path?: unknown })?.path)
        }
        const patch = args['patch'] ?? args['input']
        if (typeof patch === 'string') {
          for (const match of patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gmu)) {
            if (match[1] !== undefined) add(match[1].trim())
          }
        }
      } catch {
        // Non-JSON arguments are ignored.
      }
      continue
    }
  }
  const probes: FoldProbe[] = []
  for (const value of sample([...directives.values()], counts.directives ?? 20)) {
    probes.push({ id: `d${String(probes.length)}`, category: 'directive', value })
  }
  for (const value of sample([...commits.values()], counts.commits ?? 30)) {
    probes.push({ id: `c${String(probes.length)}`, category: 'commit', value })
  }
  for (const value of sample([...files.values()], counts.files ?? 30)) {
    probes.push({ id: `f${String(probes.length)}`, category: 'file', value })
  }
  return probes
}
