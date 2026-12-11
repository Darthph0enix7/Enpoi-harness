/**
 * Deterministic probe generation for the Phase-3 bench.
 *
 * For the 4c2ec141 session the bench auto-generates probes from the recorded
 * log — user directives (verbatim heads), git commits and touched files — and
 * measures how many stay present in the active context plus the deterministic
 * compartments after folds. This is the deterministic recall floor: no judge,
 * no model, only substring presence of facts the fold must never lose.
 */

import { streamSessionEvents } from './corpus.ts'
import type { FoldProbe } from './fold-replay.ts'

const COMMIT_RE = /\[[^\]\s]+ ([0-9a-f]{7,40})\]|\bcommit ([0-9a-f]{7,40})\b/gu
const FILE_RE = /(?:^|\s)([\w./@-]+\.(?:[cm]?[jt]sx?|go|py|rs|java|rb|php|cs|c|cc|cpp|h|hpp|swift|kt))(?:[:]\d+)?/gmu
const DIRECTIVE_MAX = 200

function firstLine(text: string): string {
  return text.split('\n', 1)[0]?.trim() ?? ''
}

function textOfContent(content: readonly { type: string; text?: string }[]): string {
  return content.map(block => (block.type === 'text' ? block.text ?? '' : '')).join('\n')
}

/** Extract deterministic probes from one session artifact. */
export function buildDeterministicProbes(path: string, limit = 40): FoldProbe[] {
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
      for (const match of text.matchAll(FILE_RE)) {
        const file = match[1]
        if (file !== undefined && file.includes('/')) files.set(file, file)
      }
      continue
    }
    if (event.type === 'tool/call') {
      try {
        const args = JSON.parse(event.data.arguments) as Record<string, unknown>
        for (const key of ['file_path', 'filePath', 'path']) {
          const value = args[key]
          if (typeof value === 'string' && value.includes('/')) files.set(value, value)
        }
      } catch {
        // Non-JSON arguments are ignored; file paths also come from output.
      }
      continue
    }
  }
  const probes: FoldProbe[] = []
  const take = Math.max(1, Math.floor(limit / 4))
  for (const value of [...directives.values()].slice(0, limit - 2 * take)) {
    probes.push({ id: `d${String(probes.length)}`, category: 'directive', value })
  }
  for (const value of [...commits.values()].slice(0, take)) {
    probes.push({ id: `c${String(probes.length)}`, category: 'commit', value })
  }
  for (const value of [...files.values()].slice(0, take)) {
    probes.push({ id: `f${String(probes.length)}`, category: 'file', value })
  }
  return probes
}
