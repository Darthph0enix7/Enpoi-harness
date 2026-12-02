#!/usr/bin/env node
/**
 * Update-time migration: retire plugin references that 0.1.x presets and
 * patches still carry but 0.2.x no longer exports.
 *
 * Presets and patch files are user data; the profile merge deliberately never
 * rewrites them. An enabled preset row whose package/subpath vanished makes the
 * whole preset fail to mount, and every `session/create` that selects it fails.
 * This migration rewrites those rows in place (or drops a row that has no
 * replacement) using the table below, which is the audited diff between the
 * 0.1.7-enpoi.2.134 tree and this release.
 *
 * The edit is textual: the files use the Loader's `!!js` YAML dialect, which a
 * plain YAML parser cannot round-trip. Only the exact retired specifier is
 * touched, so unrelated user edits survive byte-for-byte outside the removed
 * row. Idempotent: a second run finds nothing.
 *
 * Runs from `scripts/install.sh` `run_migrations` with DSH_HOME in the
 * environment and never fails the update closed.
 */

import { existsSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const home = process.env.DSH_HOME
if (home === undefined || home === '') {
  process.stderr.write('[preset-migration] DSH_HOME is not set; skipping retired-plugin rewrite\n')
  process.exit(0)
}

/**
 * Retired plugin specifier -> replacement. `null` drops the enclosing list
 * item; a string rewrites only the specifier and keeps the row (and its id).
 * Every entry was verified against the 0.1.7-enpoi.2.134 → 0.2.3 export diff
 * and the shipped upgrade guides.
 */
const RETIRED = [
  {
    ref: '@deepseek-ai/dsh-tool-subagent-control/list-agents',
    replacement: null,
    reason: 'list_agents is registered by @deepseek-ai/dsh-tool-subagent-control itself',
  },
  {
    ref: '@deepseek-ai/dsh-workflow-worker-thread',
    replacement: null,
    reason: 'the worker-thread workflow provider is superseded by @deepseek-ai/dsh-workflow-ptc',
  },
  {
    ref: '@deepseek-ai/dsh-office-to-pdf',
    replacement: '@deepseek-ai/dsh-office-kit',
    reason: 'the Office provider moved to @deepseek-ai/dsh-office-kit',
  },
  {
    ref: '@deepseek-ai/dsh-experimental-agent-team',
    replacement: '@deepseek-ai/dsh-agent-team',
    reason: 'the Agent Team service left the experimental package',
  },
  {
    ref: '@deepseek-ai/dsh-experimental-tool-agent-team',
    replacement: '@deepseek-ai/dsh-tool-agent-team',
    reason: 'the Agent Team tools left the experimental package',
  },
  {
    ref: '@deepseek-ai/dsh-experimental-client-ui-agent-team',
    replacement: '@deepseek-ai/dsh-client-ui-agent-team',
    reason: 'the Agent Team UI left the experimental package',
  },
  {
    ref: '@deepseek-ai/dsh-experimental-agent-team-profile',
    replacement: null,
    reason: 'the retired bundle selection has no row replacement; base/web supply its plugins',
  },
  {
    ref: '@deepseek-ai/dsh-experimental-ptc-runtime-python',
    replacement: null,
    reason: 'the Python PTC runtime was removed (v0.2.2-rc.2 python-ptc-removal)',
  },
  {
    ref: '@deepseek-ai/dsh-api-account-controller',
    replacement: null,
    reason: 'the API account controller was folded into the gateway',
  },
  {
    ref: '@deepseek-ai/dsh-client-ui-settings-plugin-inventory',
    replacement: null,
    reason: 'the plugin inventory page was folded into the plugin manager',
  },
  {
    ref: '@deepseek-ai/dsh-client-ui-settings-plugins',
    replacement: null,
    reason: 'the plugins settings page was folded into the plugin manager',
  },
  {
    ref: '@deepseek-ai/dsh-deepseek-account-platform',
    replacement: null,
    reason: 'the account platform package was removed',
  },
  {
    ref: '@deepseek-ai/dsh-web-search-perplexity',
    replacement: null,
    reason: 'the Perplexity web-search provider was removed',
  },
  {
    ref: '@deepseek-ai/dsh-subagent-in-process-driver',
    replacement: null,
    reason: 'the in-process driver was replaced by the spawn/fork in-process packages',
  },
  {
    ref: '@deepseek-ai/dsh-invariants',
    replacement: null,
    reason: 'the invariants package was removed from the composition',
  },
]

const BY_REF = new Map(RETIRED.map(entry => [entry.ref, entry]))

/** Directories that never hold user preset/patch YAML worth rewriting. */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.cache', 'cache', 'harness', 'logs', 'diagnostics', 'backups',
  'file-history', 'trash', 'dsh-compressor', '.pnpm-store', 'runtime', 'sessions', 'state',
])
const SKIP_PREFIX = ['.backup-', 'web.backup-', 'web.0.1.6']

function shouldSkipDir(name) {
  return SKIP_DIRS.has(name) || SKIP_PREFIX.some(prefix => name.startsWith(prefix))
}

function collect(dir, out) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!shouldSkipDir(entry.name)) collect(path, out)
    } else if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) {
      out.push(path)
    }
  }
}

const files = []
for (const candidate of [join(home, '.agent-presets'), join(home, 'profiles')]) {
  if (existsSync(candidate)) collect(candidate, files)
}
for (const candidate of ['cordis.patch.yml', 'cordis.yml', 'cordis.yaml']) {
  const path = join(home, candidate)
  if (existsSync(path)) files.push(path)
}

const NAME_LINE = /name:\s*(['"]?)(@deepseek-ai\/[^'"\s]+)\1/
const LIST_ITEM = /^(\s*)-\s/
const changedFiles = []
let rewritten = 0
let dropped = 0

for (const file of [...new Set(files)]) {
  let original
  try {
    original = readFileSync(file, 'utf8')
  } catch {
    continue
  }
  if (!original.includes('@deepseek-ai/')) continue
  const lines = original.split('\n')
  const remove = new Set()
  let touched = false

  for (let index = 0; index < lines.length; index += 1) {
    const match = NAME_LINE.exec(lines[index])
    if (match === null) continue
    const entry = BY_REF.get(match[2])
    if (entry === undefined) continue

    if (entry.replacement !== null) {
      lines[index] = lines[index].replace(entry.ref, entry.replacement)
      touched = true
      rewritten += 1
      process.stderr.write(`[preset-migration] ${relative(home, file)}: ${entry.ref} -> ${entry.replacement} (${entry.reason})\n`)
      continue
    }

    // Find the list item that owns this name line; a Cordis composition row is
    // always a YAML sequence entry (`- id: ...`). If the dash is on the name
    // line itself, that line is the start.
    let start = index
    while (start > 0 && !LIST_ITEM.test(lines[start])) start -= 1
    if (!LIST_ITEM.test(lines[start])) {
      // No sequence item to remove (hand-written mapping). Comment the ref out
      // rather than delete a key that other fields may share.
      lines[index] = lines[index].replace('name:', '# retired name:')
      touched = true
      dropped += 1
      process.stderr.write(`[preset-migration] ${relative(home, file)}: retired ${entry.ref} (${entry.reason})\n`)
      continue
    }

    const indent = LIST_ITEM.exec(lines[start])[1].length
    let end = start + 1
    while (end < lines.length) {
      const line = lines[end]
      if (line.trim() === '') {
        end += 1
        continue
      }
      const lineIndent = /^(\s*)/.exec(line)[1].length
      if (lineIndent <= indent) break
      end += 1
    }
    for (let cursor = start; cursor < end; cursor += 1) remove.add(cursor)
    touched = true
    dropped += 1
    process.stderr.write(`[preset-migration] ${relative(home, file)}: dropped ${entry.ref} (${entry.reason})\n`)
    index = end - 1
  }

  if (!touched) continue
  const next = lines.filter((_, index) => !remove.has(index)).join('\n')
  if (next === original) continue
  const tmp = `${file}.preset-migration-${process.pid}.tmp`
  try {
    writeFileSync(tmp, next, { mode: statSync(file).mode })
    renameSync(tmp, file)
    changedFiles.push(relative(home, file))
  } catch (error) {
    try { unlinkSync(tmp) } catch {}
    process.stderr.write(`[preset-migration] could not rewrite ${relative(home, file)}: ${String(error)}\n`)
  }
}

const total = rewritten + dropped
if (total === 0) {
  process.stderr.write('[preset-migration] no retired preset plugin references found\n')
} else {
  process.stderr.write(
    `[preset-migration] ${total} retired preset plugin reference(s) updated (${rewritten} rewritten, ${dropped} dropped) in ${changedFiles.length} file(s): ${changedFiles.join(', ')}\n`,
  )
}
