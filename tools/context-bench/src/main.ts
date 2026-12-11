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
import { replayDigest } from './digest-replay.ts'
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
    + '[--sessions <root>] [--build-corpus] [--limit N] '
    + '[--engine legacy|v2|v2-digest] [--window N]\n',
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
      engine: { type: 'string', default: 'legacy' },
      window: { type: 'string' },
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

  const engine = values.engine ?? 'legacy'
  if (engine !== 'legacy' && engine !== 'v2' && engine !== 'v2-digest') usage()
  const forcedWindow = values.window === undefined ? undefined : Number(values.window)
  if (forcedWindow !== undefined && (!Number.isInteger(forcedWindow) || forcedWindow <= 0)) usage()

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
      const digest = engine === 'v2' || engine === 'v2-digest'
        ? digestResult(path, forcedWindow)
        : undefined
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
        ...digest === undefined ? {} : { digest },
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
  const digestSessions = sessions.filter(session => session.digest !== undefined)
  const digestCurve = digestSessions.flatMap(session => session.digest!.workingSetCurve)
  const digestRequestCount = digestSessions.reduce((total, session) => total + session.digest!.workingSetCurve.length, 0)
  const digestWithinSoft = digestSessions.reduce(
    (total, session) => total + Math.round(session.digest!.withinSoft * session.digest!.workingSetCurve.length),
    0,
  )
  const digestAggregate = digestSessions.length === 0
    ? undefined
    : {
        window: forcedWindow ?? digestSessions[0]!.digest!.window,
        soft: digestSessions[0]!.digest!.soft,
        digestCount: digestSessions.reduce((total, session) => total + session.digest!.digestCount, 0),
        digestedTurns: digestSessions.reduce((total, session) => total + session.digest!.digestedTurns, 0),
        stubBatches: digestSessions.reduce((total, session) => total + session.digest!.stubBatches, 0),
        stubbedResults: digestSessions.reduce((total, session) => total + session.digest!.stubbedResults, 0),
        withinSoft: digestRequestCount === 0 ? 0 : digestWithinSoft / digestRequestCount,
        workingSet: workingSetStats(digestCurve),
        cacheShare: (() => {
          const shared = digestSessions.reduce((total, session) => total + session.digest!.cache.sharedTokens, 0)
          const request = digestSessions.reduce((total, session) => total + session.digest!.cache.requestTokens, 0)
          return request === 0 ? 0 : shared / request
        })(),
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
      ...digestAggregate === undefined ? {} : { digest: digestAggregate },
    },
  }

  const { markdown, json } = reportPaths(reportPath)
  mkdirSync(dirname(markdown), { recursive: true })
  writeFileSync(markdown, renderMarkdown(report))
  writeFileSync(json, `${JSON.stringify(report, null, 2)}\n`)
  const share = (report.aggregate.cache.share * 100).toFixed(1)
  const digestNote = digestAggregate === undefined
    ? ''
    : `, v2: ${String(digestAggregate.digestCount)} digest batches / `
      + `${String(digestAggregate.digestedTurns)} turns, `
      + `${String(digestAggregate.stubBatches)} stub batches / ${String(digestAggregate.stubbedResults)} results, `
      + `${(digestAggregate.withinSoft * 100).toFixed(1)}% <= soft, `
      + `${(digestAggregate.cacheShare * 100).toFixed(1)}% cache`
  process.stderr.write(
    `context-bench: ${sessions.length} sessions, ${report.aggregate.requests} requests, `
    + `${share}% simulated cache share${digestNote} -> ${markdown} + ${json}\n`,
  )
}

/** Run the v2 digest replay for one session artifact. */
function digestResult(path: string, window: number | undefined) {
  const replay = replayDigest(streamSessionEvents(path), window === undefined ? {} : { window })
  const cache = simulateCache(replay.requests)
  const withinSoft = replay.curve.length === 0
    ? 0
    : replay.curve.filter(tokens => tokens <= replay.soft).length / replay.curve.length
  return {
    window: replay.window,
    soft: replay.soft,
    hard: replay.hard,
    digestCount: replay.digestCount,
    digestedTurns: replay.digestedTurns,
    stubBatches: replay.stubBatches,
    stubbedResults: replay.stubbedResults,
    stubTokens: replay.stubTokens,
    withinSoft,
    workingSet: workingSetStats(replay.curve),
    workingSetCurve: replay.curve,
    cache,
    ...replay.route === undefined ? {} : { route: replay.route },
  }
}

main()
