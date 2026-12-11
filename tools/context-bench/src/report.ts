/** Report rendering for the context replay bench. */

import type { CorpusBenchReport, SessionBenchResult, WorkingSetStats } from './types.ts'

/** Nearest-rank percentile over an unsorted sample. */
export function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))
  return sorted[rank]!
}

/** Working-set summary for one sample. */
export function workingSetStats(values: readonly number[]): WorkingSetStats {
  return {
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    max: values.length === 0 ? 0 : Math.max(...values),
    total: values.reduce((total, value) => total + value, 0),
  }
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`
}

function countText(breaks: SessionBenchResult['cache']['breaks']): string {
  const parts = Object.entries(breaks)
    .filter(([, count]) => count > 0)
    .map(([cause, count]) => `${cause} ${count}`)
  return parts.length === 0 ? 'none' : parts.join(', ')
}

/** Render the Markdown report. */
export function renderMarkdown(report: CorpusBenchReport): string {
  const lines: string[] = []
  lines.push('# Context bench — legacy derived surfaces')
  lines.push('')
  lines.push(`Generated: ${report.generatedAt}`)
  lines.push('')
  lines.push(`Corpus: \`${report.corpus}\``)
  lines.push('')
  lines.push('## Aggregate')
  lines.push('')
  const aggregate = report.aggregate
  lines.push(`- sessions: ${aggregate.sessions}`)
  lines.push(`- requests: ${aggregate.requests}`)
  lines.push(`- simulated cache share: **${percent(aggregate.cache.share)}** `
    + `(${aggregate.cache.sharedTokens} shared / ${aggregate.cache.requestTokens} request tokens)`)
  lines.push(`- working set p50/p95/max: ${aggregate.workingSet.p50} / ${aggregate.workingSet.p95} / ${aggregate.workingSet.max} tokens`)
  lines.push(`- prefix breaks: ${countText(aggregate.cache.breaks)}`)
  if (aggregate.digest !== undefined) {
    lines.push(`- v2 digest: **${aggregate.digest.digestCount}** batches, ${aggregate.digest.digestedTurns} turns, `
      + `cache share **${percent(aggregate.digest.cacheShare)}**, `
      + `working set p50/p95/max ${aggregate.digest.workingSet.p50} / ${aggregate.digest.workingSet.p95} / ${aggregate.digest.workingSet.max}`)
  }
  lines.push('')
  lines.push('## Per session')
  lines.push('')
  lines.push('| session | requests | cache share | breaks | working set p50 / p95 / max | compactions | v2 digests | v2 cache |')
  lines.push('|---|---:|---:|---|---:|---:|---:|---:|')
  for (const session of report.sessions) {
    lines.push(`| ${session.session} | ${session.requests} | ${percent(session.cache.share)} `
      + `| ${countText(session.cache.breaks)} `
      + `| ${session.workingSet.p50} / ${session.workingSet.p95} / ${session.workingSet.max} `
      + `| ${session.compactionEvents} `
      + `| ${session.digest === undefined ? '—' : `${session.digest.digestCount} / ${session.digest.digestedTurns}`} `
      + `| ${session.digest === undefined ? '—' : percent(session.digest.cache.share)} |`)
    if (session.error !== undefined) lines.push(`| ↳ error | | | ${session.error.replaceAll('|', '/')} | | |`)
  }
  lines.push('')
  lines.push('## Method')
  lines.push('')
  lines.push('- Requests are reconstructed at each recorded `assistant/message` from the canonical surface fold before that answer.')
  lines.push('- Prices use the token-meter fixed heuristic (`estimateMessage` + `estimateToolsTokens`).')
  lines.push('- Simulated share is the longest common serialized prefix between consecutive requests, divided by the current request size.')
  lines.push('- A break is any pair where the previous request is not a strict prefix of the current one; causes are attributed from the events between them.')
  lines.push('- `--engine v2-digest` applies `planDigest`/`turnDigest` at finished-turn boundaries with the resolved v2 budget; '
    + 'the legacy columns on the same row stay available for comparison.')
  lines.push('')
  return lines.join('\n')
}
