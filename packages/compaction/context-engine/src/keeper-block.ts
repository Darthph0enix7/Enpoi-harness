/**
 * Keeper block renderer (L3, D3 §4 M3).
 *
 * The block is rebuilt from durable ledger rows plus the latest narrative
 * (the newest compartment's summary). Sections follow D3 exactly: vision,
 * current state, active directives, recent decisions, open items and an index.
 * Rendering is deterministic and bounded by the `keeper` budget: low-value
 * rows are dropped oldest-first, then long values are clipped.
 *
 * @module @deepseek-ai/dsh-context-engine/keeper-block
 */

/** Structural subset of a ledger row used by the renderer. */
export interface KeeperBlockLedgerRow {
  id: string
  kind: string
  status: string
  createdAt: string
  subject?: string
  data?: Record<string, unknown>
  seqs?: readonly number[]
}

/** Narrative carried from the latest compartment or Keeper output. */
export interface KeeperNarrative {
  title?: string
  summary?: readonly string[]
  vision?: readonly string[]
}

/** Input for {@link renderKeeperBlock}. */
export interface KeeperBlockInput {
  ledger: readonly KeeperBlockLedgerRow[]
  narrative?: KeeperNarrative
  /** `context.budget.keeper` token budget. */
  budget: number
  /** Optional clip override for one entry (default 400 chars). */
  entryMaxChars?: number
}

/** Result of rendering one Keeper block. */
export interface KeeperBlock {
  markdown: string
  tokens: number
  budget: number
  truncated: boolean
  counts: {
    vision: number
    directives: number
    decisions: number
    changes: number
    fixes: number
    openItems: number
  }
}

interface Section {
  heading: string
  lines: string[]
  priority: number
}

function dateOf(row: KeeperBlockLedgerRow): string {
  return row.createdAt.slice(0, 10)
}

function textOf(row: KeeperBlockLedgerRow, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = row.data?.[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return row.subject
}

function byNewest(a: KeeperBlockLedgerRow, b: KeeperBlockLedgerRow): number {
  return b.createdAt.localeCompare(a.createdAt)
}

function clip(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text
}

/** Render one Keeper block within the token budget. */
export function renderKeeperBlock(input: KeeperBlockInput): KeeperBlock {
  const budget = Math.max(0, Math.floor(input.budget))
  const entryMax = Math.max(40, input.entryMaxChars ?? 400)
  const ledger = input.ledger
  const vision = ledger.filter(row => row.kind === 'vision').sort(byNewest)
  const directives = ledger
    .filter(row => row.kind === 'directive' && row.status !== 'superseded')
    .sort(byNewest)
  const decisions = ledger.filter(row => row.kind === 'decision').sort(byNewest)
  const changes = ledger.filter(row => row.kind === 'change')
  const fixes = ledger.filter(row => row.kind === 'fix')
  const openItems = ledger.filter(row => row.kind === 'openItem' && row.status !== 'done').sort(byNewest)
  const counts = {
    vision: vision.length,
    directives: directives.length,
    decisions: decisions.length,
    changes: changes.length,
    fixes: fixes.length,
    openItems: openItems.length,
  }

  const sections: Section[] = []
  const visionLines = [
    ...(input.narrative?.vision ?? []),
    ...vision.map(row => `${dateOf(row)}: ${clip(textOf(row, ['statement', 'quote']) ?? row.id, entryMax)}`),
  ]
  sections.push({ heading: '## Project vision & goals', lines: dedupe(visionLines).slice(0, 8), priority: 5 })

  const stateLines = (input.narrative?.summary ?? []).map(line => `- ${clip(line, entryMax)}`).slice(0, 6)
  sections.push({ heading: '## Current state', lines: stateLines, priority: 1 })

  const directiveLines = directives.map((row) => {
    const text = textOf(row, ['quote', 'statement', 'what']) ?? row.id
    return `- ${dateOf(row)} · ${clip(text, entryMax)}`
  })
  sections.push({ heading: '## Active user directives', lines: directiveLines.slice(0, 12), priority: 0 })

  const decisionLines = decisions.map((row) => {
    const text = textOf(row, ['what', 'statement']) ?? row.id
    const supersedes = typeof row.data?.['supersedes'] === 'string' ? ` (supersedes ${row.data['supersedes']})` : ''
    return `- ${dateOf(row)} · ${clip(text, entryMax)}${supersedes}`
  })
  sections.push({ heading: '## Recent decisions', lines: decisionLines.slice(0, 10), priority: 2 })

  const openLines = openItems.map(row => `- ${dateOf(row)} · ${clip(textOf(row, ['what', 'statement']) ?? row.id, entryMax)}`)
  sections.push({ heading: '## Open items', lines: openLines.slice(0, 10), priority: 3 })

  const indexLines = [
    `${String(counts.decisions)} decisions · ${String(counts.changes)} changes · `
      + `${String(counts.fixes)} fixes · ${String(counts.openItems)} open items — ledger_get / ctx_search`,
  ]
  sections.push({ heading: '## Index', lines: indexLines, priority: 4 })

  const rendered = () => sections
    .filter(section => section.lines.length > 0 || section.heading === '## Index')
    .map(section => [section.heading, ...section.lines].join('\n'))
    .join('\n\n')
  let truncated = false
  let markdown = rendered()
  // Drop lines from the lowest priority (highest number) sections first.
  const dropOrder = [...sections].sort((a, b) => b.priority - a.priority)
  while (tokenCount(markdown) > budget && dropOrder.length > 0) {
    let dropped = false
    for (const section of dropOrder) {
      if (section.heading === '## Index') continue
      if (section.lines.length > 0) {
        section.lines.pop()
        dropped = true
        truncated = true
        break
      }
    }
    if (!dropped) break
    markdown = rendered()
  }
  // Final hard clip if the headings alone overflow.
  if (tokenCount(markdown) > budget && budget > 0) {
    markdown = clip(markdown, Math.max(0, budget * 4))
    truncated = true
  }
  return { markdown, tokens: tokenCount(markdown), budget, truncated, counts }
}

function dedupe(lines: readonly string[]): string[] {
  return [...new Set(lines)]
}

function tokenCount(text: string): number {
  return Math.ceil(text.length / 4)
}
