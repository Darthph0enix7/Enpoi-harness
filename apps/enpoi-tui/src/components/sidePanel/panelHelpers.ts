/**
 * Pure helpers shared by the Host side panels (Files / Watchtower / Debug).
 * Kept free of React/ink so the verify script can drive them directly.
 */

/** Workspace-relative child path (`'.'` + `a` → `a`). */
export function joinPath(base: string, name: string): string {
  return base === '.' || base === '' ? name : `${base.replace(/\/+$/u, '')}/${name}`
}

/** Parent of a workspace-relative path; the root's parent is itself (`'.'`). */
export function parentPath(path: string): string {
  const parts = path.split('/').filter(Boolean)
  parts.pop()
  return parts.length === 0 ? '.' : parts.join('/')
}

const LANGUAGES: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  json: 'json', jsonc: 'json', md: 'markdown', markdown: 'markdown',
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp', cs: 'csharp',
  sh: 'bash', bash: 'bash', zsh: 'bash', fish: 'bash', yml: 'yaml', yaml: 'yaml',
  toml: 'ini', ini: 'ini', css: 'css', scss: 'scss', html: 'html', xml: 'xml',
  sql: 'sql', lua: 'lua', php: 'php', swift: 'swift', diff: 'diff', patch: 'diff',
}

/** cli-highlight language id for a file name, or undefined for plain text. */
export function languageOf(name: string): string | undefined {
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : ''
  return LANGUAGES[ext]
}

/** Human byte size for a preview header. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export interface BriefSections {
  goal?: string[]
  docs?: string[]
  invariants?: string[]
  rejected?: string[]
  blockers?: string[]
}

/** First word of a line after markdown/emoji decoration, uppercased. */
function headerWord(line: string): string {
  return line
    .replace(/^[\s>#*\-•\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]+/u, '')
    .trim()
    .split(/\s+/u)[0]
    ?.toUpperCase() ?? ''
}

/**
 * Parse the context keeper's structured prose into the same sections the Web
 * Watchtower parses (goal / docs / decisions-invariants / rejected / blockers).
 */
export function parseBriefSections(text: string): BriefSections {
  const sections: BriefSections = {}
  const buckets: Record<string, string[]> = {}
  let current = ''
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const head = headerWord(trimmed)
    if (head.startsWith('GOAL') || trimmed.startsWith('🎯')) current = 'goal'
    else if (head.startsWith('DOCUMENTATION') || head.startsWith('SPECIFICATION') || trimmed.startsWith('📚')) current = 'docs'
    else if (head.startsWith('INVARIANT') || head.startsWith('DECISION') || trimmed.startsWith('🏛')) current = 'invariants'
    else if (head.startsWith('REJECTED') || head.startsWith('EDGE') || trimmed.startsWith('🚫')) current = 'rejected'
    else if (head.startsWith('BLOCKER') || head.startsWith('OPEN') || trimmed.startsWith('⚡')) current = 'blockers'
    else if (current !== '') (buckets[current] ??= []).push(trimmed.replace(/^[-•]\s*/u, ''))
  }
  if (buckets['goal'] !== undefined) sections.goal = buckets['goal']
  if (buckets['docs'] !== undefined) sections.docs = buckets['docs']
  if (buckets['invariants'] !== undefined) sections.invariants = buckets['invariants']
  if (buckets['rejected'] !== undefined) sections.rejected = buckets['rejected']
  if (buckets['blockers'] !== undefined) sections.blockers = buckets['blockers']
  return sections
}
