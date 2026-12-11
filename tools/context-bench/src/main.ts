#!/usr/bin/env node
/**
 * `pnpm bench:context` — replay recorded sessions offline and report the
 * working-set curve plus a provider-neutral append-only cache simulation.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  buildCorpus,
  defaultSessionsRoot,
  loadCorpusManifest,
  scanSessionStatsSync,
  streamSessionEvents,
} from './corpus.ts'
import { replayRequests } from './replay.ts'
import { simulateCache } from './cache.ts'
import { workingSetStats, renderMarkdown } from './report.ts'
import type { CacheBreakCause, CorpusBenchReport, SessionBenchResult } from './types.ts'

function emptyBreaks(): Record<CacheBreakCause, number> {
  return {
    compaction: 0,
    'checkpoint replace': 0,
    'tool schema change': 0,
    'system section change': 0,
    other: 0,
  }
}

function usage(): never {
  process.stderr.write(
    'Usage: pnpm bench:context --corpus <dir> --report <out.md|out.json> '
    + '[--sessions <root>] [--build-corpus] [--limit N]\n',
  )
  process.exit(2)
}

function reportPaths(reportPath: string): { markdown: string; json: string } {
  const extension = extname(reportPath)
  if (extension === '.json') {
    return { markdown: reportPath.slice(0, -5) + '.md', json: reportPath }
  }
  if (extension === '.md') {
    return { markdown: reportPath, json: reportPath.slice(0, -3) + '.json' }
  }
  return { markdown: `${reportPath}.md`, json: `${reportPath}.json` }
}

function main(): void {
  const { values } = parseArgs({
    options: {
      corpus: { type: 'string' },
      report: { type: 'string' },
      sessions: { type: 'string' },
      'build-corpus': { type: 'boolean', default: false },
      limit: { type: 'string' },
      phase: { type: 'string' },
    },
    allowPositionals: false,
  })
  const corpusDir = values.corpus === undefined ? undefined : resolve(values.corpus)
  const reportPath = values.report === undefined ? undefined : resolve(values.report)
  if (corpusDir === undefined || reportPath === undefined) usage()

  if (values['build-corpus'] === true) {
    const manifest = buildCorpus({
      sessionsRoot: resolve(values.sessions ?? defaultSessionsRoot()),
      corpusDir,
      longest: 20,
      subagents: 10,
      errors: 5,
    })
    process.stderr.write(`context-bench: wrote ${manifest.entries.length} sessions to ${corpusDir}\n`)
  }

  const manifest = loadCorpusManifest(corpusDir)
  const limit = values.limit === undefined ? manifest.entries.length : Number(values.limit)
  const sessions: SessionBenchResult[] = []
  for (const entry of manifest.entries.slice(0, limit)) {
    try {
      const path = join(corpusDir, entry.file)
      const stats = scanSessionStatsSync(path)
      const requests = replayRequests(streamSessionEvents(path))
      const cache = simulateCache(requests)
      const curve = requests.map(request => request.tokens)
      sessions.push({
        session: entry.file,
        source: entry.source,
        version: entry.version,
        events: stats.events,
        turns: stats.turns,
        requests: requests.length,
        workingSet: workingSetStats(curve),
        workingSetCurve: curve,
        compactionEvents: stats.compactionEvents,
        cache,
      })
    } catch (error: unknown) {
      sessions.push({
        session: entry.file,
        source: entry.source,
        version: entry.version,
        events: entry.events,
        turns: entry.turns,
        requests: 0,
        workingSet: { p50: 0, p95: 0, max: 0, total: 0 },
        workingSetCurve: [],
        compactionEvents: 0,
        cache: {
          sharedTokens: 0,
          requestTokens: 0,
          share: 0,
          pairedRequests: 0,
          breaks: emptyBreaks(),
          breakDetails: [],
        },
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const allCurve = sessions.flatMap(session => session.workingSetCurve)
  const sharedTokens = sessions.reduce((total, session) => total + session.cache.sharedTokens, 0)
  const requestTokens = sessions.reduce((total, session) => total + session.cache.requestTokens, 0)
  const breaks = emptyBreaks()
  for (const session of sessions) {
    for (const cause of Object.keys(breaks) as CacheBreakCause[]) breaks[cause] += session.cache.breaks[cause]
  }
  const report: CorpusBenchReport = {
    generatedAt: new Date().toISOString(),
    corpus: corpusDir,
    sessions,
    aggregate: {
      sessions: sessions.length,
      requests: sessions.reduce((total, session) => total + session.requests, 0),
      workingSet: workingSetStats(allCurve),
      cache: {
        sharedTokens,
        requestTokens,
        share: requestTokens === 0 ? 0 : sharedTokens / requestTokens,
        breaks,
      },
    },
  }

  const { markdown, json } = reportPaths(reportPath)
  mkdirSync(dirname(markdown), { recursive: true })
  writeFileSync(markdown, renderMarkdown(report))
  writeFileSync(json, `${JSON.stringify(report, null, 2)}\n`)
  const share = (report.aggregate.cache.share * 100).toFixed(1)
  process.stderr.write(
    `context-bench: ${sessions.length} sessions, ${report.aggregate.requests} requests, `
    + `${share}% simulated cache share -> ${markdown} + ${json}\n`,
  )
}

main()
