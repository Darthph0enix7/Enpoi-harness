#!/usr/bin/env node
/**
 * End-to-end latency of one `git --version` through the built
 * LocalSubprocessRuntime (the bash-tool path), including the platform
 * containment bootstrap. Reports the median of N runs.
 *
 * Run against the built tree (never tsx):
 *   pnpm build:lib   # or at least packages/subprocess/subprocess-local
 *   node scripts/bench-subprocess-spawn.mjs [runs]
 */

import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'

// Resolve built workspace packages from the provider that consumes them, so
// this script runs from the repo root without diffing the vitest resolver.
const require = createRequire(new URL('../packages/subprocess/subprocess-local/package.json', import.meta.url))
const { Context } = require('@deepseek-ai/cordis')
const LocalSubprocessRuntime = (await import(require.resolve('@deepseek-ai/dsh-subprocess-local'))).default

const runs = Number(process.argv[2] ?? 20)
const warmups = 3

const spec = {
  argv: ['git', '--version'],
  cwd: process.cwd(),
  stdio: {
    stdin: 'ignore',
    stdout: { maxBytes: 64_000, spill: { maxBytes: 1024 * 1024 } },
    stderr: { maxBytes: 64_000, spill: { maxBytes: 1024 * 1024 } },
  },
  graceMs: 200,
}

const ctx = new Context()
const fiber = await ctx.plugin(LocalSubprocessRuntime)

async function once() {
  const start = performance.now()
  const handle = ctx.subprocess.spawn(spec)
  const outcome = await handle.done
  await handle.waitForExit()
  const elapsed = performance.now() - start
  if (outcome.exitCode !== 0) {
    throw new Error(`git --version exited ${String(outcome.exitCode)}/${String(outcome.signal)}`)
  }
  return elapsed
}

try {
  for (let i = 0; i < warmups; i += 1) await once()
  const samples = []
  for (let i = 0; i < runs; i += 1) samples.push(await once())
  samples.sort((a, b) => a - b)
  const median = samples[Math.floor(samples.length / 2)]
  const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length
  const p90 = samples[Math.min(samples.length - 1, Math.ceil(samples.length * 0.9) - 1)]
  console.log(JSON.stringify({
    command: 'git --version',
    runs,
    medianMs: Number(median.toFixed(2)),
    meanMs: Number(mean.toFixed(2)),
    p90Ms: Number(p90.toFixed(2)),
    minMs: Number(samples[0].toFixed(2)),
    maxMs: Number(samples.at(-1).toFixed(2)),
  }, null, 2))
} finally {
  await fiber.dispose()
}
