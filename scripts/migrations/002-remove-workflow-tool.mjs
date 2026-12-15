#!/usr/bin/env node
/**
 * Update-time migration: remove the retired model-facing workflow tool from
 * existing installs (owner decision 2026-12-15, W80).
 *
 * The tool package `@deepseek-ai/dsh-tool-workflow` is deleted from the fork.
 * Shipped profiles on new installs no longer compose it, but live operator
 * patches and legacy `.agent-presets` copies keep their old `tool-workflow`
 * rows in every preset composition. This migration edits those YAML files
 * textually (the Loader's `!!js` dialect cannot round-trip through a plain
 * YAML parser), removes each matching list item, and backs up each changed
 * file next to itself before writing. Idempotent: a second run finds nothing.
 *
 * Runs from `scripts/install.sh` `run_migrations` with DSH_HOME set; never
 * fails the update closed.
 */

import { copyFileSync, existsSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const home = process.env.DSH_HOME
if (home === undefined || home === '') {
  process.stderr.write('[workflow-removal] DSH_HOME is not set; skipping workflow-tool row removal\n')
  process.exit(0)
}

const RETIRED_IDS = new Set(['tool-workflow'])
const RETIRED_NAMES = new Set(['@deepseek-ai/dsh-tool-workflow'])

/** Directories that never hold live user preset/patch YAML worth rewriting. */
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
    } else if (entry.isFile() && /\.ya?ml$/i.test(entry.name) && !entry.name.includes('.backup-')) {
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

const ID_LINE = /^(\s*)-\s+id:\s*(['"]?)([^\s'"#]+)\2\s*(?:#.*)?$/
const NAME_LINE = /^(\s*)name:\s*(['"]?)(@deepseek-ai\/[^'"\s]+)\2\s*(?:#.*)?$/
const LIST_ITEM = /^(\s*)-\s/

function isWorkflowMatch(line) {
  const id = ID_LINE.exec(line)
  if (id !== null && RETIRED_IDS.has(id[3])) return true
  const name = NAME_LINE.exec(line)
  return name !== null && RETIRED_NAMES.has(name[3])
}

/** Find the enclosing sequence item for line `index`; null when none exists. */
function itemBounds(lines, index) {
  let start = index
  while (start > 0 && !LIST_ITEM.test(lines[start])) start -= 1
  if (!LIST_ITEM.test(lines[start])) return null
  const indent = LIST_ITEM.exec(lines[start])[1].length
  let end = start + 1
  while (end < lines.length) {
    const line = lines[end]
    if (line.trim() === '') { end += 1; continue }
    const lineIndent = /^(\s*)/.exec(line)[1].length
    if (lineIndent <= indent) break
    end += 1
  }
  return { start, end: Math.min(end, lines.length), indent }
}

const changedFiles = []
let removed = 0
let failed = 0
let backupCounter = 0

for (const file of [...new Set(files)]) {
  let original
  try {
    original = readFileSync(file, 'utf8')
  } catch {
    continue
  }
  if (!original.includes('tool-workflow')) continue
  const lines = original.split('\n')
  const remove = new Set()
  let touched = false
  let removedHere = 0

  for (let index = 0; index < lines.length; index += 1) {
    if (remove.has(index) || !isWorkflowMatch(lines[index])) continue
    const bounds = itemBounds(lines, index)
    if (bounds === null) {
      lines[index] = lines[index].replace(/^(\s*)name:/, '$1# retired name:')
      touched = true
      removedHere += 1
      continue
    }
    if (bounds.start < index && !lines[bounds.start].trimStart().startsWith('- id:') && !lines[bounds.start].trimStart().startsWith('- name:')) {
      // A sequence item whose header is not the matched id/name line: only
      // drop it when the whole item is this retired row's plug-in mapping.
      const header = lines[bounds.start]
      if (!isWorkflowMatch(lines[bounds.start]) && !/^\s*-\s*$/.test(header)) continue
    }
    for (let cursor = bounds.start; cursor < bounds.end; cursor += 1) remove.add(cursor)
    touched = true
    removedHere += 1
    index = bounds.end - 1
  }

  if (!touched) continue
  const next = lines.filter((_, index) => !remove.has(index)).join('\n')
  if (next === original) continue

  backupCounter += 1
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '')
  const backup = `${file}.backup-workflow-removal-${stamp}-${process.pid}-${backupCounter}`
  try {
    copyFileSync(file, backup)
    const tmp = `${file}.workflow-removal-${process.pid}.tmp`
    try {
      writeFileSync(tmp, next, { mode: statSync(file).mode })
      renameSync(tmp, file)
    } catch (error) {
      try { unlinkSync(tmp) } catch {}
      throw error
    }
    changedFiles.push(relative(home, file))
    removed += removedHere
    process.stderr.write(`[workflow-removal] ${relative(home, file)}: removed ${removedHere} tool-workflow row(s) (backup: ${relative(home, backup)})\n`)
  } catch (error) {
    failed += 1
    process.stderr.write(`[workflow-removal] could not rewrite ${relative(home, file)}: ${String(error)}\n`)
  }
}

if (removed === 0) {
  process.stderr.write(failed === 0 ? '[workflow-removal] no retired workflow-tool rows found\n' : '[workflow-removal] no retired workflow-tool rows removed\n')
} else {
  process.stderr.write(`[workflow-removal] removed ${removed} retired workflow-tool row(s) in ${changedFiles.length} file(s): ${changedFiles.join(', ')}\n`)
}
