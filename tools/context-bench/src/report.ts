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
  lines.push('# Context bench — legacy + v2 (digest + L5 stub + Phase-3 folds) replay')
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
    lines.push(`- v2 window: ${aggregate.digest.window} · soft ${aggregate.digest.soft} · `
      + `requests ≤ soft **${percent(aggregate.digest.withinSoft)}**`)
    lines.push(`- v2 digest: **${aggregate.digest.digestCount}** batches / ${aggregate.digest.digestedTurns} turns · `
      + `L5 stubs: **${aggregate.digest.stubBatches}** batches / ${aggregate.digest.stubbedResults} results`)
    lines.push(`- v2 working set p50/p95/max: ${aggregate.digest.workingSet.p50} / ${aggregate.digest.workingSet.p95} / ${aggregate.digest.workingSet.max} tokens · `
      + `cache share **${percent(aggregate.digest.cacheShare)}**`)
  }
  if (aggregate.fold !== undefined) {
    const fold = aggregate.fold
    lines.push(`- v2-fold window: ${fold.window} · soft ${fold.soft} · hard ${fold.hard} · `
      + `requests ≤ soft **${percent(fold.withinSoft)}**, ≤ hard **${percent(fold.withinHard)}**`)
    lines.push(`- v2-fold folds: **${fold.foldCount}** · compartments ${fold.deterministicCompartments} deterministic`
      + `${fold.keeperCompartments > 0 ? ` / ${fold.keeperCompartments} keeper` : ''} · `
      + `${fold.compartmentTokens} compartment tokens`)
    lines.push(`- v2-fold working set p50/p95/max: ${fold.workingSet.p50} / ${fold.workingSet.p95} / ${fold.workingSet.max} tokens · `
      + `cache share **${percent(fold.cacheShare)}**`)
    if (fold.probeRecall !== undefined) {
      const recall = fold.probeRecall
      lines.push(`- deterministic recall floor (4c2ec141): **${recall.present}/${recall.total}** probes present · `
        + `directives ${recall.byCategory.directive.present}/${recall.byCategory.directive.total} · `
        + `commits ${recall.byCategory.commit.present}/${recall.byCategory.commit.total} · `
        + `files ${recall.byCategory.file.present}/${recall.byCategory.file.total}`)
    }
  }
  lines.push('')
  lines.push('## Per session')
  lines.push('')
  lines.push('| session | req | legacy cache | legacy WS p50/p95/max | v2 WS p50/p95/max | v2 ≤ soft | v2 cache | digests | stubs | folds | fold WS p50/p95/max | fold ≤ soft/hard |')
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
  for (const session of report.sessions) {
    const digest = session.digest
    lines.push(`| ${session.session} | ${session.requests} | ${percent(session.cache.share)} `
      + `| ${session.workingSet.p50} / ${session.workingSet.p95} / ${session.workingSet.max} `
      + `| ${digest === undefined ? '—' : `${digest.workingSet.p50} / ${digest.workingSet.p95} / ${digest.workingSet.max}`} `
      + `| ${digest === undefined ? '—' : percent(digest.withinSoft)} `
      + `| ${digest === undefined ? '—' : percent(digest.cache.share)} `
      + `| ${digest === undefined ? '—' : `${digest.digestCount}/${digest.digestedTurns}`} `
      + `| ${digest === undefined ? '—' : `${digest.stubBatches}/${digest.stubbedResults}`} `
      + `| ${session.fold === undefined ? '—' : String(session.fold.foldCount)} `
      + `| ${session.fold === undefined ? '—' : `${session.fold.workingSet.p50} / ${session.fold.workingSet.p95} / ${session.fold.workingSet.max}`} `
      + `| ${session.fold === undefined ? '—' : `${percent(session.fold.withinSoft)} / ${percent(session.fold.withinHard)}`} |`)
    if (session.error !== undefined) lines.push(`| ↳ error | | | | | | | | ${session.error.replaceAll('|', '/')} |`)
  }
  lines.push('')
  lines.push('## Method')
  lines.push('')
  lines.push('- Requests are reconstructed at each recorded `assistant/message` from the canonical surface fold before that answer.')
  lines.push('- Prices use the token-meter fixed heuristic (`estimateMessage` + `estimateToolsTokens`).')
  lines.push('- Simulated share is the longest common serialized prefix between consecutive requests, divided by the current request size.')
  lines.push('- A break is any pair where the previous request is not a strict prefix of the current one; causes are attributed from the events between them.')
  lines.push('- `--engine v2-fold` adds Phase-3 deterministic folds on top of digests and L5 stubs: when the working set '
    + 'crosses soft it prepares the oldest L4 span (`planFold`), holds it until a turn end / hold timeout / hard limit, then '
    + 'chunks it for a 64k Keeper member and replaces it with deterministic compartments (facts appendix included). Old '
    + 'compartments are tier-merged back under the L2 budget. A recorded Keeper fixture (`--keeper`) can stand in.')
  lines.push('- `--engine v2` (alias `v2-digest`) applies `planDigest`/`turnDigest` at finished-turn boundaries and '
    + '`planTailStub` on the visible L5 surface at every request, with the resolved v2 budget. A digest is an overlay: '
    + 'the underlying nodes stay in the fold so later recorded replacements still resolve. The legacy columns on the '
    + 'same row stay available for comparison.')
  lines.push('')
  return lines.join('\n')
}
