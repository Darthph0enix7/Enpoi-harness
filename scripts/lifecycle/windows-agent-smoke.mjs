#!/usr/bin/env node
/**
 * Windows agent / policy / memory smoke (run by scripts/lifecycle/windows-smoke.mjs
 * against the real extracted release tree).
 *
 * Exercises, directly in Node on Windows:
 *   1. The bundled `enpoi-capabilities` permission policy (`resolvePolicy`) and
 *      forwarding rails (`railHitOf`) on the Windows shell tool `pwsh`:
 *        - Get-ChildItem $env:USERPROFILE\Desktop  -> allow
 *        - Format-Table                            -> allow
 *        - Remove-Item -Recurse C:\temp\x          -> ask
 *        - format C:                               -> ask
 *        - iwr https://x -Method GET               -> no rail
 *        - iwr https://x -Method POST -Body a      -> exfiltration rail
 *   2. The bundled `enpoi-memory` SQLite store: open (`node:sqlite` + WAL /
 *      DELETE fallback), schema + FTS5 creation, write, read, close, reopen.
 *
 * The shipped profile bundles are self-contained ESM with bare imports
 * (`dsh-enpoi-contracts`, `@deepseek-ai/*`) that resolve upward from the tree
 * `node_modules`. `resolvePolicy` / `railHitOf` are internal to the bundle's
 * module scope (not re-exported by its public index), so the check copies the
 * exact shipped lib/index.js into a scratch dir with an appended export line
 * and bridges `dsh-enpoi-contracts` (a profile workspace package the release
 * does not install into profile/web/node_modules). Everything is removed again.
 *
 * Usage: node scripts/lifecycle/windows-agent-smoke.mjs --tree <tree> --home <dsh-home>
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--tree' || token === '--home') {
      options[token.slice(2)] = argv[index + 1]
      index += 1
    }
  }
  return options
}

function fail(message) {
  throw new Error(`windows-agent-smoke: ${message}`)
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) fail(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

/** Bridge the profile workspace package `dsh-enpoi-contracts` into the scratch node_modules. */
function bridgeContracts(tree, scratch) {
  const source = path.join(tree, 'profile', 'web', 'packages', 'enpoi-contracts')
  if (!fs.existsSync(path.join(source, 'package.json'))) fail(`missing profile package ${source}`)
  const target = path.join(scratch, 'node_modules', 'dsh-enpoi-contracts')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.cpSync(source, target, { recursive: true })
}

/** Build a scratch ESM copy of a shipped bundle with extra internal exports appended. */
function bundleWithExports(sourceFile, targetFile, names, scratch) {
  const parts = []
  for (const file of sourceFile) {
    const text = fs.readFileSync(file, 'utf8')
    for (const name of names) {
      if (!new RegExp(`\\bfunction\\s+${name}\\s*\\(`, 'u').test(text)) {
        fail(`bundle ${file} has no top-level function ${name}; cannot exercise it`)
      }
    }
    parts.push(text)
  }
  fs.mkdirSync(path.dirname(targetFile), { recursive: true })
  fs.writeFileSync(targetFile, `${parts.join('\n')}\nexport { ${names.join(', ')} };\n`)
}

async function policyChecks(tree, scratch) {
  const lib = path.join(tree, 'profile', 'web', 'packages', 'enpoi-capabilities', 'lib', 'index.js')
  if (!fs.existsSync(lib)) fail(`missing capabilities bundle ${lib}`)
  const wrapper = path.join(scratch, 'capabilities.mjs')
  bundleWithExports([lib], wrapper, ['resolvePolicy', 'railHitOf'], scratch)
  const bundle = await import(pathToFileURL(wrapper).href)
  const { resolvePolicy, railHitOf } = bundle
  if (typeof resolvePolicy !== 'function' || typeof railHitOf !== 'function') {
    fail('capabilities bundle did not expose resolvePolicy/railHitOf')
  }
  const config = {}
  const decide = (command) => resolvePolicy({ toolName: 'pwsh', command, config })
  const cases = [
    ['Get-ChildItem $env:USERPROFILE\\Desktop', 'allow'],
    ['Format-Table', 'allow'],
    ['Remove-Item -Recurse C:\\temp\\x', 'ask'],
    ['format C:', 'ask'],
  ]
  for (const [command, expected] of cases) {
    const decision = decide(command)
    if (decision.kind !== expected) {
      fail(`resolvePolicy(pwsh, ${JSON.stringify(command)}): expected ${expected}, got ${JSON.stringify(decision)}`)
    }
    console.log(`windows-agent-smoke: policy pwsh "${command}" -> ${decision.kind} (${decision.source})`)
  }

  // `evaluateToolCall` is the one public policy-adjacent export; prove it loads too.
  if (typeof bundle.evaluateToolCall !== 'function') fail('capabilities bundle did not export evaluateToolCall')

  const cwd = process.env.USERPROFILE ?? 'C:\\Users\\smoke'
  const getRail = (command) => railHitOf({ toolName: 'pwsh', args: { command }, cwd })
  const getRailOut = getRail('iwr https://x -Method GET')
  if (getRailOut !== undefined) {
    fail(`railHitOf(iwr GET): expected no rail, got ${JSON.stringify(getRailOut)}`)
  }
  console.log('windows-agent-smoke: rail iwr GET -> none')
  const postRailOut = getRail('iwr https://x -Method POST -Body a')
  if (postRailOut?.rail !== 'exfiltration') {
    fail(`railHitOf(iwr POST): expected exfiltration, got ${JSON.stringify(postRailOut)}`)
  }
  console.log(`windows-agent-smoke: rail iwr POST -> ${postRailOut.rail}`)
}

async function memoryChecks(tree, home, scratch) {
  const lib = path.join(tree, 'profile', 'web', 'packages', 'enpoi-memory', 'lib', 'index.js')
  if (!fs.existsSync(lib)) fail(`missing memory bundle ${lib}`)
  // Copy verbatim: the bundle resolves dsh-enpoi-contracts from the scratch
  // node_modules and @deepseek-ai/* upward from tree/node_modules.
  const wrapper = path.join(scratch, 'memory.mjs')
  fs.writeFileSync(wrapper, fs.readFileSync(lib, 'utf8'))
  process.env.DSH_HOME = home
  const memory = await import(pathToFileURL(wrapper).href)
  if (typeof memory.openMemoryDb !== 'function') fail('memory bundle did not export openMemoryDb')
  const dbFile = path.join(home, 'memory.db')
  const db = memory.openMemoryDb()
  try {
    if (!fs.existsSync(dbFile)) fail(`openMemoryDb did not create ${dbFile}`)
    let journal = 'unknown'
    try {
      const row = db.prepare('PRAGMA journal_mode').get()
      journal = String(row?.journal_mode ?? 'unknown').toLowerCase()
    } catch (error) {
      fail(`PRAGMA journal_mode failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (journal !== 'wal' && journal !== 'delete') fail(`unexpected journal_mode ${journal}`)
    const fts = db.prepare("SELECT name FROM sqlite_master WHERE name = 'claims_fts'").get()
    if (fts?.name !== 'claims_fts') fail('FTS5 claims_fts table was not created (node:sqlite FTS5 missing?)')
    const fact = 'windows smoke memory fact'
    db.prepare('INSERT INTO claims (id, fact, category, state, source_trust, origin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('smoke-1', fact, 'PROJECT', 'committed', 'operator', 'windows-smoke', Date.now())
    const row = db.prepare('SELECT fact, category, state FROM claims WHERE id = ?').get('smoke-1')
    assertEqual(row?.fact, fact, 'memory read-back fact')
    assertEqual(row?.category, 'PROJECT', 'memory read-back category')
    const indexed = db.prepare('SELECT count(*) AS n FROM claims_fts').get()
    if (Number(indexed?.n ?? 0) < 1) fail('FTS trigger did not index the inserted claim')
    console.log(`windows-agent-smoke: memory SQLite ok (journal_mode=${journal}, FTS5 indexed=${String(indexed.n)} row(s))`)
  } finally {
    try { db.close() } catch { /* already closed */ }
  }
  // Reopen: the write survived close (durable DB on a real Windows path).
  const reopened = memory.openMemoryDb()
  try {
    const row = reopened.prepare('SELECT fact FROM claims WHERE id = ?').get('smoke-1')
    assertEqual(row?.fact, 'windows smoke memory fact', 'reopened memory read-back')
  } finally {
    try { reopened.close() } catch { /* already closed */ }
  }
  console.log('windows-agent-smoke: memory SQLite reopen read-back ok')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.tree || !args.home) {
    process.stderr.write('usage: windows-agent-smoke.mjs --tree <tree> --home <dsh-home>\n')
    return 2
  }
  const tree = path.resolve(args.tree)
  const home = path.resolve(args.home)
  const scratch = path.join(tree, '.windows-agent-smoke')
  fs.rmSync(scratch, { recursive: true, force: true })
  try {
    fs.mkdirSync(scratch, { recursive: true })
    bridgeContracts(tree, scratch)
    await policyChecks(tree, scratch)
    await memoryChecks(tree, home, scratch)
    console.log('windows-agent-smoke: ALL PASS')
    return 0
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

main().then(code => { process.exitCode = code }, (error) => {
  process.stderr.write(`windows-agent-smoke: FAIL: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exitCode = 1
})
