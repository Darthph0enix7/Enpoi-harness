#!/usr/bin/env node
/**
 * Live-shaped boot check (smooth-upgrade gate).
 *
 * Copies the operator's LIVE profile config + settings + relevant state
 * (read-only; credentials and secrets are never copied or are redacted) into a
 * scratch `DSH_HOME`, overlays this checkout's BUILT profile packages, and boots
 * the built harness (`apps/cli/lib/bin.js`) with Jarvis ENABLED twice:
 *
 *   1. hub reachable — a loopback stub hub answers the configured hub MCP URL;
 *   2. hub unreachable — nothing listens on the hub URL.
 *
 * It asserts, in both modes: a `dsh web: http://…` readiness line, the
 * `/api/remote.mux` WebSocket accepting a real connection, the Jarvis protocol
 * endpoint answering `/v1/protocol/health`, no unhandled rejections in the host
 * log, and no settings-import rejection lines. Mode 1 also runs a drain →
 * start restart cycle on the same scratch home and checks the Session list is
 * kept.
 *
 * It also runs the legacy settings / tool-group alias migration against the
 * copied live settings and reports the per-seat effective tool groups before
 * and after (must be identical — nothing lost).
 *
 * Nothing here writes to the live home; the live home is only read.
 *
 * Usage: node scripts/live-shaped-boot-check.mjs [--keep] [--live-home DIR]
 *                                               [--scratch DIR] [--timeout MS]
 * Exit 0 = all assertions passed.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_BIN = join(REPO_ROOT, 'apps', 'cli', 'lib', 'bin.js')
const PROFILE_SRC = join(REPO_ROOT, 'profile', 'web')
const require = createRequire(join(REPO_ROOT, 'apps', 'cli', 'package.json'))
const WebSocket = require('ws')
const YAML = require('yaml')

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}
const KEEP = flag('--keep')
const MIGRATION_ONLY = flag('--migration-only')
const LIVE_HOME = resolve(option('--live-home', join(homedir(), '.dsh')))
const TIMEOUT_MS = Number(option('--timeout', '120000'))
const BOOT_BEARER = 'boot-check-bearer'

const failures = []
const notes = []
const check = (condition, message) => {
  if (condition) {
    process.stdout.write(`  ok   ${message}\n`)
  } else {
    process.stdout.write(`  FAIL ${message}\n`)
    failures.push(message)
  }
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolvePort(port))
    })
  })
}

/** Redact obvious secret-shaped strings from copied text files. */
function redact(text) {
  return text
    .replace(/sk-[A-Za-z0-9_-]{12,}/gu, 'REDACTED')
    .replace(/gh[pousr]_[A-Za-z0-9]{16,}/gu, 'REDACTED')
    .replace(/xox[abpr]-[A-Za-z0-9-]{10,}/gu, 'REDACTED')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{12,}/giu, '$1REDACTED')
}

function copyRedacted(source, destination) {
  const text = readFileSync(source, 'utf8')
  mkdirSync(dirname(destination), { recursive: true })
  writeFileSync(destination, redact(text))
}

/** Copy the scratch profile from the built release checkout and overlay live config/state. */
function seedLiveShapedHome(scratch) {
  const home = join(scratch, 'home')
  const profile = join(home, 'profiles', 'web')
  mkdirSync(home, { recursive: true })
  // The release profile carries this checkout's built plugin bundles + node_modules links.
  cpSync(PROFILE_SRC, profile, { recursive: true, verbatimSymlinks: true })
  // Resolve the checkout-relative @deepseek-ai/vendor symlinks inside the copied profile.
  for (const [link, target] of [['packages', 'packages'], ['vendor', 'vendor'], ['node_modules', 'node_modules']]) {
    const dest = join(home, link)
    if (!existsSync(dest)) symlinkSync(join(REPO_ROOT, target), dest)
  }
  // Overlay the operator's live profile configuration (redacted).
  for (const file of ['cordis.patch.yml', 'settings.yaml', 'fresh-settings.yaml']) {
    const source = join(LIVE_HOME, 'profiles', 'web', file)
    if (existsSync(source)) copyRedacted(source, join(profile, file))
  }
  // Top-level live settings documents (never credentials, never backups/tmp reports).
  for (const entry of readdirSync(LIVE_HOME)) {
    if (!entry.startsWith('settings.')) continue
    if (/\.backup|\.bak|\.tmp/u.test(entry)) continue
    if (!/^settings\.yaml(\.imported|\.imported\.rejected\.json)?$/u.test(entry)) continue
    const source = join(LIVE_HOME, entry)
    if (!existsSync(source)) continue
    if (entry.endsWith('.json')) cpSync(source, join(home, entry))
    else copyRedacted(source, join(home, entry))
  }
  // Relevant live state for the boot/restart check.
  for (const dir of ['sessions', 'jarvis']) {
    const source = join(LIVE_HOME, dir)
    if (existsSync(source)) cpSync(source, join(home, dir), { recursive: true, verbatimSymlinks: true })
  }
  for (const file of ['pairings.yaml', 'system-profile.json', 'memory.db', 'peer-state.json']) {
    const source = join(LIVE_HOME, file)
    if (existsSync(source)) copyRedacted(source, join(home, file))
  }
  return { home, profile }
}

/** Patch the copied live patch to scratch ports (Jarvis listen + hub URL). */
function patchLiveConfig(profile, { jarvisPort, hubBase }) {
  const path = join(profile, 'cordis.patch.yml')
  let text = readFileSync(path, 'utf8')
  text = text.replace(/url:\s*'?http:\/\/127\.0\.0\.1:7700\/?v1\/worker-tools'?/gu, `mcpUrl: '${hubBase}/v1/worker-tools'`)
  text = text.replace(/mcpUrl:\s*'?http:\/\/127\.0\.0\.1:7700\/v1\/worker-tools'?/gu, `mcpUrl: '${hubBase}/v1/worker-tools'`)
  text = text.replace(/url:\s*'?http:\/\/127\.0\.0\.1:7700'?/gu, `url: '${hubBase}'`)
  text = text.replace(/port:\s*3291\b/gu, `port: ${String(jarvisPort)}`)
  writeFileSync(path, text)
}

/** Minimal loopback hub stub: worker-tools MCP JSON-RPC (initialize/tools/list/tools/call). */
async function startStubHub(port) {
  const calls = []
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    if (req.method !== 'POST' || path !== '/v1/worker-tools') {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}')
      return
    }
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      let message
      try { message = JSON.parse(raw) } catch { res.writeHead(400).end('{}'); return }
      const method = message?.method
      if (method !== undefined) calls.push(method)
      if (message?.id === undefined) { res.writeHead(202).end(); return }
      const ok = result => {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      }
      if (method === 'initialize') {
        ok({
          protocolVersion: typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion : '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'boot-check-stub-hub', version: '1.0.0' },
        })
        return
      }
      if (method === 'tools/list') {
        ok({
          tools: [
            { name: 'notes_for', description: 'Return short labelled notes.', inputSchema: { type: 'object', properties: { context: { type: 'array', items: { type: 'object' } }, tool: { type: 'string' }, jobId: { type: 'string' } }, required: ['context'], additionalProperties: false } },
            { name: 'knowledge_search', description: 'Read-only knowledge search.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false }, annotations: { readOnlyHint: true } },
          ],
        })
        return
      }
      if (method === 'tools/call') {
        ok({ content: [{ type: 'text', text: 'boot-check stub hub: no notes' }], structuredContent: { notes: [] } })
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } }))
    })
  })
  await new Promise((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolveListen())
  })
  return { server, calls, close: () => new Promise(done => server.close(() => done())) }
}

/** Auth cookie exchange + host RPC over the real HTTP API. */
async function authenticate(launchUrl) {
  const authenticated = await fetch(launchUrl, { redirect: 'manual' })
  const cookie = authenticated.headers.get('set-cookie')?.split(';', 1)[0]
  if (cookie === undefined) throw new Error(`host did not issue a cookie (${String(authenticated.status)})`)
  const origin = new URL(launchUrl).origin
  return {
    origin,
    cookie,
    rpc: async (endpoint, payload) => {
      const response = await fetch(new URL(`/api/${endpoint}`, origin), {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: endpoint, payload: { args: payload } }),
      })
      const body = await response.json()
      if (body?.result?.ok !== true) throw new Error(`${endpoint}: ${String(body?.result?.error?.message ?? 'failed')}`)
      return body.result.value
    },
  }
}

async function bootHost(world, home) {
  const port = await freePort()
  const output = []
  const child = spawn(process.execPath, [DSH_BIN, '--profile', 'web', '--no-open', '--port', String(port)], {
    cwd: world,
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      DSH_HOME: home,
      DSH_AGENTS_HOME: join(world, 'agents'),
      DSH_TELEMETRY_DISABLED: '1',
      DSH_WORKER_DUMMY_KEY: 'boot-check-dummy',
      DEEPSEEK_API_KEY: 'boot-check-dummy',
      DEEPSEEK_BASE_URL: 'http://127.0.0.1:9',
      DSH_JARVIS_HUB_BEARER: BOOT_BEARER,
      HOME: join(world, 'userhome'),
      XDG_CONFIG_HOME: join(world, 'userhome', '.config'),
      XDG_CACHE_HOME: join(world, 'userhome', '.cache'),
      XDG_DATA_HOME: join(world, 'userhome', '.local', 'share'),
      XDG_STATE_HOME: join(world, 'userhome', '.local', 'state'),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  let settled = false
  let url
  const closed = new Promise(resolveClose => {
    child.once('close', (code, signal) => resolveClose({ code, signal }))
  })
  const ready = new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`boot readiness timed out after ${String(TIMEOUT_MS)} ms\n${output.join('')}`)), TIMEOUT_MS)
    const receive = chunk => {
      output.push(chunk.toString())
      const text = output.join('')
      const match = /dsh web: (http:\/\/[^\s]+)/u.exec(text)
      if (match !== null && !settled) {
        settled = true
        url = match[1]
        clearTimeout(timer)
        resolveReady(url)
      }
    }
    child.stdout?.on('data', receive)
    child.stderr?.on('data', receive)
    child.once('error', error => { clearTimeout(timer); rejectReady(error) })
    child.once('exit', (code, signal) => {
      if (!settled) { clearTimeout(timer); rejectReady(new Error(`host exited before readiness (${String(code)}/${String(signal)})\n${output.join('')}`)) }
    })
  })
  return {
    child,
    logs: () => output.join(''),
    ready,
    closed,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      const timer = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL') }, 20_000)
      try {
        return await closed
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

function assertBootHealth(label, logs) {
  const rejection = /(UnhandledPromiseRejection|unhandledRejection|Unhandled rejection|ERR_UNHANDLED_REJECTION)/u.test(logs)
  check(!rejection, `${label}: no unhandled rejections in host log`)
  const settingsReject = /(settings: .*was not imported|settings: \d+ legacy entr\(ies\) were not imported|settings\.yaml\.imported\.rejected)/u.test(logs)
  check(!settingsReject, `${label}: no settings import rejections in host log`)
}

async function assertRemoteMux(label, url) {
  const auth = await authenticate(url)
  const wsUrl = new URL('/api/remote.mux', auth.origin)
  wsUrl.protocol = 'ws:'
  const connected = await new Promise((resolveConnect) => {
    const socket = new WebSocket(wsUrl, { headers: { cookie: auth.cookie }, handshakeTimeout: 10_000 })
    const timer = setTimeout(() => { try { socket.terminate() } catch {} ; resolveConnect(false) }, 10_000)
    socket.once('open', () => { clearTimeout(timer); socket.close(); resolveConnect(true) })
    socket.once('error', () => { clearTimeout(timer); resolveConnect(false) })
  })
  check(connected, `${label}: /api/remote.mux WebSocket reachable`)
  return auth
}

async function assertJarvisEndpoint(label, port) {
  let status = 0
  let body
  try {
    const response = await fetch(`http://127.0.0.1:${String(port)}/v1/protocol/health`, {
      headers: { authorization: `Bearer ${BOOT_BEARER}` },
    })
    status = response.status
    body = await response.json()
  } catch (error) {
    notes.push(`${label}: jarvis health fetch failed: ${String(error)}`)
  }
  check(status === 200 && body?.ok === true && body?.protocolVersion === '1', `${label}: Jarvis endpoint answers /v1/protocol/health on port ${String(port)}`)
}

async function runBootMode(mode, { stub }) {
  const scratch = mkdtempSync(join(tmpdir(), `dsh-live-boot-${mode}-`))
  let host
  try {
    mkdirSync(join(scratch, 'userhome'), { recursive: true })
    const { home, profile } = seedLiveShapedHome(scratch)
    const jarvisPort = await freePort()
    const hubPort = await freePort()
    const hubBase = `http://127.0.0.1:${String(hubPort)}`
    patchLiveConfig(profile, { jarvisPort, hubBase })
    const hub = stub ? await startStubHub(hubPort) : undefined
    const world = join(scratch, 'world')
    mkdirSync(world, { recursive: true })
    process.stdout.write(`\n[${mode}] booting built harness (jarvis :${String(jarvisPort)}, hub ${hubBase}${stub ? ' stub' : ' unreachable'})\n`)
    host = await bootHost(world, home)
    const url = await host.ready
    check(/^http:\/\//u.test(url), `${mode}: dsh web: http:// readiness line`)
    const auth = await assertRemoteMux(mode, url)
    await assertJarvisEndpoint(mode, jarvisPort)
    const listBefore = await auth.rpc('session/list', { request: { limit: 100 } })
    check(Array.isArray(listBefore?.items) && listBefore.items.length > 0, `${mode}: copied live sessions listed (${String(listBefore?.items?.length ?? 0)})`)
    if (stub) {
      check(hub.calls.includes('initialize') || hub.calls.includes('tools/list'), `${mode}: stub hub received MCP traffic (${hub.calls.slice(0, 4).join(', ') || 'none'})`)
    }
    assertBootHealth(mode, host.logs())
    if (stub) {
      // Drain → start restart cycle keeps sessions.
      const exited = await host.stop()
      host = undefined
      check(exited.code === 0, `${mode}: drain stop exited cleanly (code ${String(exited.code)})`)
      host = await bootHost(world, home)
      const url2 = await host.ready
      const auth2 = await authenticate(url2)
      const listAfter = await auth2.rpc('session/list', { request: { limit: 100 } })
      const beforeIds = new Set((listBefore.items ?? []).map(item => item.sessionId))
      const afterIds = new Set((listAfter.items ?? []).map(item => item.sessionId))
      const missing = [...beforeIds].filter(id => !afterIds.has(id))
      check(missing.length === 0, `${mode}: restart keeps sessions (${String(beforeIds.size)} before, ${String(afterIds.size)} after, missing ${String(missing.length)})`)
      await assertJarvisEndpoint(`${mode}/restart`, jarvisPort)
      assertBootHealth(`${mode}/restart`, host.logs())
      if (hub !== undefined) await hub.close()
    } else if (hub !== undefined) {
      await hub.close()
    }
  } finally {
    if (host !== undefined) await host.stop().catch(() => {})
    if (!KEEP) rmSync(scratch, { recursive: true, force: true })
    else process.stdout.write(`  kept ${scratch}\n`)
  }
}

/** Legacy settings / tool-group alias migration against copied live settings. */
async function runSettingsMigration() {
  process.stdout.write('\n[settings-migration] W104 legacy group alias migration on copied live settings\n')
  const livePatch = join(LIVE_HOME, 'profiles', 'web', 'cordis.patch.yml')
  if (!existsSync(livePatch)) {
    check(false, 'live cordis.patch.yml exists')
    return
  }
  const bundle = await import(pathToFileURL(join(PROFILE_SRC, 'packages', 'enpoi-tool-groups', 'lib', 'index.js')).href)
  const { resolveToolGroups, SHIPPED_TOOL_GROUPS, LEGACY_GROUP_ALIASES, expandLegacyGroupIds } = bundle
  const document = YAML.parse(redact(readFileSync(livePatch, 'utf8')), { logLevel: 'silent' })
  // Find the enpoi-orchestration document (the object carrying toolGroups/permissions).
  const candidates = []
  const walk = (node, depth) => {
    if (node === null || typeof node !== 'object' || depth > 8) return
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1); return }
    if ('toolGroups' in node || 'permissions' in node || 'capabilities' in node) candidates.push(node)
    for (const value of Object.values(node)) walk(value, depth + 1)
  }
  walk(document, 0)
  const target = candidates.find(node => node.toolGroups !== undefined) ?? candidates[0]
  check(target !== undefined, 'found live enpoi-orchestration settings document')
  if (target === undefined) return
  const shippedIds = new Set(SHIPPED_TOOL_GROUPS.map(group => group.id))
  const seatNames = [...new Set([
    'orchestrator', 'sysadmin', 'creator', 'jarvis',
    ...Object.keys(target.toolGroups?.seats ?? {}),
  ])]
  const effective = (doc) => {
    const resolved = resolveToolGroups(doc, {})
    const seats = {}
    for (const seat of seatNames) {
      const policy = resolved.seatPolicies.get(seat)
      const preAttach = [...new Set(expandLegacyGroupIds(doc.toolGroups?.seats?.[seat]?.preAttach ?? resolved.seats.get(seat) ?? []))]
      const rows = resolved.groups.map(group => ({
        id: group.id,
        enabled: group.enabled,
        mode: group.mode,
        seats: group.seats ?? null,
        preAttach: group.preAttach,
        members: [...group.members].sort(),
      }))
      seats[seat] = {
        preAttach: preAttach.sort(),
        policy: policy === undefined ? null : { unlisted: policy.unlisted, groups: Object.fromEntries(Object.entries(policy.groups).sort(([a], [b]) => a.localeCompare(b))) },
        rows,
      }
    }
    return seats
  }
  const before = effective(target)
  // Apply the W104 legacy alias migration in place: rename legacy override
  // keys to their current ids, expand legacy preAttach/seat group keys.
  const migrated = JSON.parse(JSON.stringify(target))
  const groups = migrated.toolGroups?.groups ?? {}
  for (const [oldId, targets] of Object.entries(LEGACY_GROUP_ALIASES)) {
    if (!(oldId in groups)) continue
    if (shippedIds.has(oldId)) continue
    const value = groups[oldId]
    delete groups[oldId]
    for (const current of targets) if (!(current in groups)) groups[current] = value
  }
  const seats = migrated.toolGroups?.seats ?? {}
  for (const seat of Object.values(seats)) {
    if (Array.isArray(seat.preAttach)) seat.preAttach = [...new Set(expandLegacyGroupIds(seat.preAttach))]
    if (seat.groups !== null && typeof seat.groups === 'object') {
      const next = {}
      for (const [id, value] of Object.entries(seat.groups)) {
        const targets = shippedIds.has(id) ? [id] : id === 'automation' ? ['automation', 'automation-write'] : (LEGACY_GROUP_ALIASES[id] ?? [id])
        for (const current of targets) if (!(current in next)) next[current] = value
      }
      seat.groups = next
    }
  }
  const after = effective(migrated)
  const beforeJson = JSON.stringify(before)
  const afterJson = JSON.stringify(after)
  check(beforeJson === afterJson, 'effective tool groups per seat identical before/after legacy alias migration')
  if (beforeJson !== afterJson) {
    for (const seat of seatNames) {
      if (JSON.stringify(before[seat]) !== JSON.stringify(after[seat])) notes.push(`seat ${seat} differs:\n  before ${JSON.stringify(before[seat])}\n  after  ${JSON.stringify(after[seat])}`)
    }
  }
  const legacyKeys = Object.keys(target.toolGroups?.groups ?? {}).filter(id => !shippedIds.has(id) && LEGACY_GROUP_ALIASES[id] !== undefined)
  const migratedKeys = Object.keys(groups)
  process.stdout.write(`  live legacy group override keys: ${JSON.stringify(legacyKeys)} → migrated keys: ${JSON.stringify(migratedKeys)}\n`)
  process.stdout.write(`  seats checked: ${seatNames.join(', ')}\n`)
  for (const seat of seatNames) {
    process.stdout.write(`  seat ${seat}: preAttach=${JSON.stringify(before[seat].preAttach)} groups=${String(before[seat].rows.filter(row => row.enabled).length)} enabled\n`)
  }
}

async function main() {
  process.stdout.write(`live-shaped boot check: repo=${REPO_ROOT} live=${LIVE_HOME}\n`)
  check(existsSync(DSH_BIN), 'built CLI exists (apps/cli/lib/bin.js)')
  check(existsSync(join(REPO_ROOT, 'apps', 'web', 'dist', 'index.html')), 'built web client exists (apps/web/dist/index.html)')
  if (failures.length > 0) process.exit(1)
  check(existsSync(join(LIVE_HOME, 'profiles', 'web', 'cordis.patch.yml')), 'live profile config exists')
  await runSettingsMigration()
  if (MIGRATION_ONLY) {
    if (failures.length > 0) { process.stdout.write(`\nsettings migration FAILED\n`); process.exit(1) }
    process.stdout.write('\nsettings migration OK\n')
    return
  }
  await runBootMode('hub-reachable', { stub: true })
  await runBootMode('hub-unreachable', { stub: false })
  if (notes.length > 0) {
    process.stdout.write('\nnotes:\n')
    for (const line of notes) process.stdout.write(`  ${line}\n`)
  }
  if (failures.length > 0) {
    process.stdout.write(`\nlive-shaped boot check FAILED (${String(failures.length)}):\n`)
    for (const line of failures) process.stdout.write(`  - ${line}\n`)
    process.exit(1)
  }
  process.stdout.write('\nlive-shaped boot check OK\n')
}

await main()
