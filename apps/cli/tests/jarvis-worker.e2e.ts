/**
 * Real-composition acceptance for the Jarvis worker plugin.
 *
 * It seeds the real worker profile into a scratch DSH_HOME (the release's own
 * snapshot of the operator composition), overlays the `enpoi-jarvis` row and a
 * scripted HTTP model provider, boots the source CLI, and drives the plugin's
 * canonical protocol v1 endpoint with the same TS client the plugin tests use:
 *
 *   job.submit → preset session runs → job.accepted/progress →
 *   ask.open/ask.answer/ask.closed → job.result done, then cancel.
 *
 * No network, no real model, no live ~/.dsh. The Go `hub/jworker` client is the
 * same wire; a Go run is intentionally not required here.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const PROFILE_ROOT = join(REPO_ROOT, 'profile', 'web')
const JARVIS_ROOT = join(PROFILE_ROOT, 'packages', 'enpoi-jarvis')
const TSX_LOADER = pathToFileURL(createRequire(join(REPO_ROOT, 'package.json')).resolve('tsx')).href
const BEARER = 'jarvis-e2e-bearer'

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
function jid(seed: string): string {
  let hash = 0x811c9dc5
  let out = ''
  for (let index = 0; index < 26; index += 1) {
    hash = Math.imul(hash ^ (seed.charCodeAt(index % seed.length) + index * 17), 0x01000193) >>> 0
    out += CROCKFORD[hash % 32]
  }
  return `job_${CROCKFORD[seed.charCodeAt(0) % 8]}${out.slice(1)}`
}
let requestSeq = 0
function rid(): string { requestSeq += 1; return `req_${String(requestSeq).padStart(8, '0')}xxxx` }

interface CanonicalEvent { readonly type: string; readonly seq?: number; readonly [key: string]: unknown }

/** Minimal canonical-v1 client (the same HTTP + raw-event WebSocket the hub uses). */
class E2eHub {
  readonly events: CanonicalEvent[] = []
  cursor = 0
  private socket: WebSocket | undefined
  constructor(readonly base: string, readonly bearer: string) {}
  async rpc(request: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await fetch(`${this.base}/v1/protocol/request`, {
      method: 'POST', headers: { authorization: `Bearer ${this.bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(request),
    })
    return await response.json() as Record<string, unknown>
  }
  submit(jobId: string, goal: string): Promise<Record<string, unknown>> {
    return this.rpc({ type: 'job.submit', requestId: rid(), jobId, fence: 1, goal, context: { conversationTail: [] } })
  }
  cancel(jobId: string, reason: string): Promise<Record<string, unknown>> {
    return this.rpc({ type: 'job.cancel', requestId: rid(), jobId, fence: 1, reason })
  }
  answer(askId: string, jobId: string, answer: unknown): Promise<Record<string, unknown>> {
    return this.rpc({ type: 'ask.answer', requestId: rid(), askId, jobId, fence: 1, answer, answeredBy: 'operator' })
  }
  async connect(): Promise<void> {
    const socket = new WebSocket(`${this.base.replace('http', 'ws')}/v1/protocol/stream?cursor=${String(this.cursor)}`, { headers: { authorization: `Bearer ${this.bearer}` } })
    this.socket = socket
    socket.on('message', (data) => {
      const event = JSON.parse(data.toString()) as CanonicalEvent
      this.events.push(event)
      if (typeof event.seq === 'number') { this.cursor = Math.max(this.cursor, event.seq); socket.send(JSON.stringify({ type: 'stream.ack', seq: event.seq })) }
    })
    await new Promise<void>((resolve, reject) => { socket.once('open', () => { resolve() }); socket.once('error', () => { reject(new Error('stream did not open')) }) })
  }
  async waitFor(predicate: (event: CanonicalEvent) => boolean, timeout = 60_000): Promise<CanonicalEvent> {
    const deadline = Date.now() + timeout
    for (;;) {
      const found = this.events.find(predicate)
      if (found !== undefined) return found
      if (Date.now() > deadline) throw new Error(`timed out; saw ${JSON.stringify(this.events).slice(0, 4000)}`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  close(): void { this.socket?.close(); this.socket = undefined }
}

const children: ChildProcess[] = []
const roots: string[] = []
const servers: Array<{ close(cb?: () => void): void }> = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await new Promise<void>((resolve) => {
        child.once('exit', () => { resolve() })
        setTimeout(() => { child.kill('SIGKILL'); resolve() }, 5_000)
      })
    }
  }
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  return port
}

/** Minimal OpenAI-compatible fixture: text, a slow response, and one question tool call. */
const LLM_FIXTURE = `
import { createServer } from 'node:http'
import { appendFileSync } from 'node:fs'
const port = Number(process.argv[2])
const log = process.argv[3]
const textOf = (m) => typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map(p => p.text ?? '').join('') : ''
const server = createServer((req, res) => {
  let raw = ''
  req.on('data', chunk => { raw += chunk })
  req.on('end', async () => {
    let body = {}
    try { body = JSON.parse(raw) } catch {}
    const messages = Array.isArray(body.messages) ? body.messages : []
    const all = messages.map(textOf).join('\\n')
    const toolNames = Array.isArray(body.tools) ? body.tools.map(t => t.function?.name).filter(Boolean) : []
    const jobUser = messages.filter(m => m.role === 'user' && /(?:^|\\n)\\[JARVIS-JOB /.test(textOf(m))).at(-1)
    const lastUser = jobUser ?? messages.filter(m => m.role === 'user').at(-1)
    const userText = lastUser === undefined ? '' : textOf(lastUser)
    const toolCount = lastUser === undefined ? 0 : messages.slice(messages.lastIndexOf(lastUser) + 1).filter(m => m.role === 'tool').length
    if (log) { try { appendFileSync(log, JSON.stringify({ model: body.model, allTools: toolNames.filter(n => n.includes('testmcp')), tools: toolNames, child: all.includes('E2E_CHILD_WORKER'), jobUser: !!jobUser, userText: userText.slice(0, 512), toolCount, noteSeen: all.includes('H5_NOTE_MARKER'), lastUser: textOf(messages.filter(m => m.role === 'user').at(-1) ?? {}).slice(0, 120), toolResults: messages.filter(m => m.role === 'tool').map(m => textOf(m).slice(0, 600)) }) + '\\n') } catch {} }
    const lastTool = messages.filter(m => m.role === 'tool').at(-1)
    const lastToolText = lastTool === undefined ? '' : textOf(lastTool)
    const send = (delta) => res.write('data: ' + JSON.stringify({ id: 'chatcmpl-e2e', object: 'chat.completion.chunk', created: 0, model: body.model ?? 'free-a', ...delta }) + '\\n\\n')
    const callTool = (name, args) => {
      send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_e2e_1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
    }
    const answer = (text) => {
      send({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
    send({ choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })
    if (all.includes('E2E_SLOW')) await new Promise(resolve => setTimeout(resolve, 6000))
    if (userText.includes('E2E_CHILD_WORKER_ROLE')) {
      answer('Role child check complete.')
    } else if (userText.includes('E2E_CHILD_WORKER')) {
      answer('Child tool check complete.')
    } else if (userText.includes('E2E_ROLE_SAVE') && toolCount === 0) {
      callTool('jarvis_role_save', { role: { id: 'e2e-reader', label: 'E2E Reader', persona: 'Read only the requested material.', route: 'e2e/free-a', tools: ['read', 'jarvis_memory_search'], mcp: ['jarvis-hub'], skills: [], groups: ['specialists'] } })
    } else if (userText.includes('E2E_ROLE_CHILD:') && toolCount === 0) {
      callTool('subagent', { description: 'Probe role child', name: 'role-reader', prompt: 'E2E_CHILD_WORKER_ROLE: verify your role subset.', role: 'e2e-reader' })
    } else if (userText.includes('E2E_CHILD:') && toolCount === 0) {
      callTool('subagent', { description: 'Check child tool surface', name: 'restricted-child', prompt: 'E2E_CHILD_WORKER: verify your tool surface.', role: 'errand' })
    } else if (userText.includes('E2E_ASK') && toolCount === 0) {
      callTool('ask_user_question', { questions: [{ id: 'q1', header: 'Choose', question: 'Pick a letter', options: [{ label: 'A' }, { label: 'B' }] }] })
    } else if (userText.includes('E2E_TOOL_CREATE') && toolCount === 0) {
      callTool('jarvis_tool_create', { id: 'live_echo', name: 'jarvis_live_echo', description: 'Live created echo tool', command: '/bin/echo', args: ['LIVE_TOOL', '{text}'], params: { text: { type: 'string', description: 'text', required: true } } })
    } else if (userText.includes('E2E_HUB_TOOL') && toolCount === 0) {
      callTool('mcp__jarvis-hub__knowledge_search', { query: 'jarvis' })
    } else if (userText.includes('E2E_OWN_MCP') && toolCount === 0) {
      callTool('mcp__testmcp__echo_test', { text: 'hi' })
    } else if (userText.includes('E2E_SKILL_A') && toolCount === 0) {
      callTool('jarvis_skill_write', { name: 'e2e-skill', description: 'E2E skill', content: 'Always answer with SKILL_LOADED_MARKER.' })
    } else if (userText.includes('E2E_SKILL_B') && toolCount === 0) {
      callTool('skill', { name: 'e2e-skill' })
    } else if (userText.includes('E2E_MEM_ADD') && toolCount === 0) {
      callTool('jarvis_memory_save', { fact: 'JARVIS_ONLY_FACT about the calendar', category: 'PROJECT' })
    } else if (userText.includes('E2E_MEM_FIND') && toolCount === 0) {
      callTool('jarvis_memory_search', { query: 'JARVIS_ONLY_FACT' })
    } else if (userText.includes('E2E_MEM_SEARCH') && toolCount === 0) {
      callTool('jarvis_memory_search', { query: 'CODING_ONLY_FACT' })
    } else if (userText.includes('E2E_READONLY_BASH') && toolCount === 0) {
      callTool('bash', { command: 'ls -la && du -sh . | head -n 5', description: 'list files without changing anything' })
    } else if (userText.includes('E2E_STEER') && toolCount === 0) {
      callTool('bash', { command: 'sleep 2', description: 'wait for steer' })
    } else if (userText.includes('E2E_INSPECT') && toolCount === 0) {
      callTool('bash', { command: 'sleep 1', description: 'inspect window' })
    } else if (userText.includes('E2E_INSPECT') && toolCount === 1) {
      callTool('jarvis_memory_search', { query: 'inspect' })
    } else {
      const text = userText.includes('E2E_CHILD:') ? 'Child check finished.'
        : userText.includes('E2E_ASK') ? 'Answered and finished.'
        : userText.includes('E2E_TOOL_CREATE') ? 'Tool created.'
        : userText.includes('E2E_HUB_TOOL') ? 'Hub tool finished.'
        : userText.includes('E2E_OWN_MCP') ? 'Own MCP result: ' + lastToolText
        : userText.includes('E2E_ROLE_SAVE') ? 'Role saved.'
        : userText.includes('E2E_ROLE_CHILD:') ? 'Role child finished.'
        : userText.includes('E2E_SKILL_A') ? 'Skill written.'
        : userText.includes('E2E_SKILL_B') ? (all.includes('SKILL_LOADED_MARKER') ? 'Skill used: SKILL_LOADED_MARKER' : 'Skill missing.')
        : userText.includes('E2E_MEM_ADD') ? 'Memory saved.'
        : userText.includes('E2E_MEM_FIND') ? 'MEM_RESULT: ' + lastToolText
        : userText.includes('E2E_MEM_SEARCH') ? 'MEM_RESULT: ' + lastToolText
        : userText.includes('E2E_STEER') ? 'Steer seen: ' + (all.includes('STEER_PAYLOAD') ? 'yes' : 'no')
        : userText.includes('E2E_INSPECT') ? 'Inspect done.'
        : userText.includes('E2E_CHAIN') ? 'Chain job finished.'
        : userText.includes('E2E_READONLY_BASH') ? 'Nothing was modified.'
        : userText.includes('E2E_PREFLIGHT') ? 'Preflight job finished.'
        : userText.includes('E2E_SLOW') ? 'Slow job finished.' : 'E2E job finished.'
      answer(text)
    }
    res.write('data: [DONE]\\n\\n')
    res.end()
  })
})
server.listen(port, '127.0.0.1')
`
/** Locate the installed esbuild binary (profile link, pnpm store, or npx cache). */
function findEsbuild(): string {
  const direct = join(PROFILE_ROOT, 'node_modules', 'esbuild', 'bin', 'esbuild')
  if (existsSync(direct)) return direct
  const store = join(REPO_ROOT, 'node_modules', '.pnpm')
  if (existsSync(store)) {
    for (const entry of readdirSync(store).sort().reverse()) {
      if (!entry.startsWith('esbuild@')) continue
      const candidate = join(store, entry, 'node_modules', 'esbuild', 'bin', 'esbuild')
      if (existsSync(candidate)) return candidate
    }
  }
  throw new Error('esbuild is unavailable')
}

/** Build the plugin source to a temp bundle and install it in the seeded profile. */
function overlayPlugin(home: string, buildRoot: string): void {
  const esbuild = findEsbuild()
  const outfile = join(buildRoot, 'enpoi-jarvis', 'index.js')
  mkdirSync(dirname(outfile), { recursive: true })
  execFileSync(esbuild, [
    'src/index.ts', '--bundle', '--format=esm', '--platform=node', '--target=node22',
    '--external:@deepseek-ai/*', '--external:schemastery', `--outfile=${outfile}`,
  ], { cwd: JARVIS_ROOT, stdio: 'pipe' })
  const dest = join(home, 'profiles', 'worker', 'packages', 'enpoi-jarvis', 'lib', 'index.js')
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(outfile, dest)
}

interface McpRecord { method: string; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }

/** In-process hub worker-tools MCP fixture: initialize/tools/list/tools/call. */
async function startMcpFixture(): Promise<{ port: number; records: McpRecord[]; requests: string[] }> {
  const records: McpRecord[] = []
  const requests: string[] = []
  let listCount = 0
  const server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]
    requests.push(`${req.method ?? ''} ${path ?? ''}`)
    if (req.method !== 'POST' || path !== '/v1/worker-tools') {
      res.writeHead(req.method === 'GET' ? 405 : 404, { 'content-type': 'application/json' }).end('{}')
      return
    }
    // The hub worker-tools endpoint requires the plugin's dynamic header on
    // every probe (including server/discover); a preset that mounts before the
    // header provider gets 401 here and must wait/retry (D1).
    if (req.headers.authorization !== `Bearer ${BEARER}`) {
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}')
      return
    }
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      const message = JSON.parse(raw) as { id?: unknown; method?: string; params?: Record<string, unknown> }
      if (message.method !== undefined) records.push({ method: message.method, headers: req.headers, body: message })
      if (message.id === undefined) {
        res.writeHead(202).end()
        return
      }
      const ok = (result: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      }
      if (message.method === 'initialize') {
        ok({
          protocolVersion: typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion : '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'jarvis-hub-tools', version: '1.0.0' },
        })
        return
      }
      if (message.method === 'tools/list') {
        listCount += 1
        ok({
          tools: [{
            name: 'knowledge_search', description: `Read-only knowledge search ${String(listCount)}.`,
            inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
            annotations: { readOnlyHint: true },
          }, {
            name: 'notes_for', description: 'Return short labelled notes matching tool context.',
            inputSchema: { type: 'object', properties: { context: { type: 'array', items: { type: 'object' } }, tool: { type: 'string' }, jobId: { type: 'string' } }, required: ['context'], additionalProperties: false },
          }],
        })
        return
      }
      if (message.method === 'tools/call') {
        const calledName = String((message.params as { name?: unknown } | undefined)?.name ?? '')
        if (calledName === 'notes_for') {
          ok({
            content: [{ type: 'text', text: 'Notes for context' }],
            structuredContent: {
              notes: [{ id: 'note_h5', title: 'Login', item: 'H5_NOTE_MARKER Example login uses SSO.', tokens: 9, matched: ['tool:mcp__jarvis-hub__knowledge_search'] }],
              text: 'H5_NOTE_MARKER Example login uses SSO.', tokens: 9, budget_tokens: 600, epoch: 1, status: 'ok',
            },
          })
          return
        }
        ok({ content: [{ type: 'text', text: 'Hub says: jarvis' }] })
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } }))
    })
  })
  const serverHandle = server as unknown as { close(cb?: () => void): void }
  servers.push(serverHandle)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return { port, records, requests }
}

/** Jarvis-owned test MCP server (streamable HTTP) exposing echo_test. */
async function startOwnMcpFixture(): Promise<{ port: number; records: McpRecord[] }> {
  const records: McpRecord[] = []
  const server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]
    if (req.method !== 'POST' || path !== '/mcp') {
      res.writeHead(req.method === 'GET' ? 405 : 404, { 'content-type': 'application/json' }).end('{}')
      return
    }
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      const message = JSON.parse(raw) as { id?: unknown; method?: string; params?: Record<string, unknown> }
      if (message.method !== undefined) records.push({ method: message.method, headers: req.headers, body: message })
      if (message.id === undefined) { res.writeHead(202).end(); return }
      const ok = (result: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      }
      if (message.method === 'initialize') {
        ok({ protocolVersion: typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion : '2025-03-26',
          capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'jarvis-owned-test', version: '1.0.0' } })
        return
      }
      if (message.method === 'tools/list') {
        ok({ tools: [
          {
            name: 'echo_test', description: 'Echo text',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
          },
          {
            name: 'screenshot_test', description: 'Return a tiny PNG screenshot (browser gateway fixture)',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
        ] })
        return
      }
      if (message.method === 'tools/call') {
        const args = (message.params?.arguments ?? {}) as { text?: string }
        const name = (message.params?.name ?? '') as string
        if (name === 'screenshot_test') {
          ok({ content: [{ type: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', mimeType: 'image/png' }] })
          return
        }
        ok({ content: [{ type: 'text', text: `Own MCP says: ${String(args.text ?? '')}` }] })
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } }))
    })
  })
  servers.push(server as unknown as { close(cb?: () => void): void })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  return { port: typeof address === 'object' && address !== null ? address.port : 0, records }
}

const PROBE_PLUGIN = `
import { writeFileSync } from 'node:fs'
export const name = 'e2e-probe'
export const inject = ['tools', 'agentPresets']
export function apply(ctx) {
  let done = false
  const read = async (id) => {
    const lease = await ctx.agentPresets.acquireScope(id)
    try { return ctx.tools.definitions(lease.key).map(d => d.name).sort() } finally { await lease[Symbol.asyncDispose]() }
  }
  const tick = async () => {
    if (done) return
    try {
      const coding = await read('orchestrator')
      const jarvis = await read('jarvis')
      writeFileSync(process.env.E2E_PROBE_FILE, JSON.stringify({ ok: true, coding, jarvis }))
      done = true
    } catch {
      if (!done) setTimeout(() => { void tick() }, 500).unref?.()
    }
  }
  setTimeout(() => { void tick() }, 500).unref?.()
}
`

interface Harness {
  hub: E2eHub
  home: string
  work: string
  port: number
  mcp: { records: McpRecord[]; requests: string[] }
  ownMcp: { records: McpRecord[] }
  llmLog: string
  probeFile: string
  skillsDir: string
  toolsDir: string
  restart: () => Promise<void>
}

async function startHarness(): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-jarvis-e2e-'))
  roots.push(root)
  const home = join(root, 'dsh')
  const work = join(root, 'jarvis-work')
  const skillsDir = join(work, '.jarvis', 'skills')
  const toolsDir = join(work, '.jarvis', 'tools')
  mkdirSync(work, { recursive: true })
  execFileSync(process.execPath, [
    join(PROFILE_ROOT, 'scripts', 'seed-worker-profile.mjs'),
    '--home', home, '--source', PROFILE_ROOT, '--release-profile', PROFILE_ROOT, '--name', 'worker',
  ], { stdio: 'pipe' })
  overlayPlugin(home, root)

  // Seed a coding-memory fact before boot: Jarvis jarvis_memory_search must not see it.
  const codingDb = join(home, 'memory.db')
  {
    const db = new DatabaseSync(codingDb)
    db.exec(`
      CREATE TABLE IF NOT EXISTS claims (id TEXT PRIMARY KEY, fact TEXT NOT NULL, category TEXT NOT NULL, tags TEXT DEFAULT '',
        state TEXT NOT NULL, source_trust TEXT NOT NULL, origin TEXT NOT NULL, provenance TEXT DEFAULT '',
        created_at INTEGER NOT NULL, committed_at INTEGER, supersedes TEXT, tombstone_reason TEXT);
      CREATE VIRTUAL TABLE IF NOT EXISTS claims_fts USING fts5(fact, content='claims', content_rowid='rowid');
      CREATE TRIGGER IF NOT EXISTS claims_ai AFTER INSERT ON claims BEGIN INSERT INTO claims_fts(rowid, fact) VALUES (new.rowid, new.fact); END;
    `)
    db.prepare(`INSERT INTO claims (id, fact, category, state, source_trust, origin, provenance, created_at)
      VALUES ('claim-coding-only', 'CODING_ONLY_FACT about rust memory', 'PROJECT', 'committed', 'operator', 'memory_save', 'e2e', 1700000000000)`).run()
    db.close()
  }

  // A tiny coding-preset probe plugin mounted in the same real harness.
  const probeDir = join(home, 'profiles', 'worker', 'packages', 'e2e-probe')
  mkdirSync(probeDir, { recursive: true })
  writeFileSync(join(probeDir, 'package.json'), JSON.stringify({ name: 'e2e-probe', version: '1.0.0', type: 'module', main: 'index.js' }))
  writeFileSync(join(probeDir, 'index.js'), PROBE_PLUGIN)
  try {
    const linkPath = join(home, 'profiles', 'worker', 'node_modules', 'e2e-probe')
    if (!existsSync(linkPath)) execFileSync('ln', ['-s', '../packages/e2e-probe', linkPath])
  } catch { /* probe optional */ }
  const probeFile = join(root, 'probe-tools.json')

  const llmPort = await freePort()
  const port = await freePort()
  const mcp = await startMcpFixture()
  const ownMcp = await startOwnMcpFixture()
  // C4: an operator-configured, on-demand-but-unmounted capabilities-catalog MCP
  // server the Jarvis job can discover with `mcp list`, mount, use and unmount.
  {
    const settingsFile = join(home, 'settings.yaml')
    let settingsText = readFileSync(settingsFile, 'utf8')
    settingsText = settingsText.replace('      jarvis-hub: true\n', '      jarvis-hub: true\n      pullmcp: true\n')
    settingsText = settingsText.replace('enpoi-orchestration:\n', [
      'enpoi-orchestration:',
      '  mcpServers:',
      '    pullmcp:',
      '      serverName: pullmcp',
      `      url: http://127.0.0.1:${String(ownMcp.port)}/mcp`,
      '      mode: on-demand',
      '',
    ].join('\n'))
    writeFileSync(settingsFile, settingsText)
  }
  writeFileSync(join(root, 'llm.mjs'), LLM_FIXTURE)
  const llmLog = join(root, 'llm.log')
  writeFileSync(llmLog, '')
  const llm = spawn(process.execPath, [join(root, 'llm.mjs'), String(llmPort), llmLog], { stdio: 'ignore', env: { ...process.env, DSH_WORKER_DUMMY_KEY: 'dummy' } })
  children.push(llm)

  const overlay = join(root, 'jarvis.overlay.yml')
  writeFileSync(overlay, [
    '- id: enpoi-provider-sync',
    '  config:',
    '    syncOnStart: false',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      e2e:',
    '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${String(llmPort)}/v1`,
    '        apiKeyEnv: DSH_WORKER_DUMMY_KEY',
    '        models:',
    '          - id: free-a',
    '            tools: true',
    '            input: [text]',
    '            contextWindow: 131072',
    '            maxTokens: 4096',
    '            cost: { input: 0, output: 0 }',
    '          - id: free-b',
    '            tools: true',
    '            input: [text]',
    '            contextWindow: 131072',
    '            maxTokens: 4096',
    '            cost: { input: 0, output: 0 }',
    '- id: agent-default-model',
    '  config:',
    '    provider: e2e',
    '    model: free-b',
    '- id: enpoi-model-chains',
    '  config:',
    '    builtinChains:',
    '      e2e-chain:',
    '        links:',
    '          - provider: e2e',
    '            model: stale-model',
    '          - provider: e2e',
    '            model: free-a',
    '- insert:',
    '    - id: e2e-probe',
    '      name: e2e-probe',
    '    - id: enpoi-jarvis',
    '      name: dsh-enpoi-jarvis',
    '      config:',
    '        enabled: true',
    `        workdir: ${work}`,
    '        browser:',
    `          url: http://127.0.0.1:${String(ownMcp.port)}/mcp`,
    '        hub:',
    `          url: http://127.0.0.1:${String(port)}`,
    '          credential: ""',
    `          mcpUrl: http://127.0.0.1:${String(mcp.port)}/v1/worker-tools`,
    '        listen:',
    `          port: ${String(port)}`,
    '        protocolExtensions:',
    '          resultLearning: true',
    '        orchestrator:',
    '          route: e2e/free-b',
    '        subagents:',
    '          route: inherit',
    '        prompt: "You are Jarvis. Complete the job in one turn."',
    '        asks:',
    '          timeoutMs: 20000',
    '        debug: true',
    '        mcpServers:',
    '          - name: testmcp',
    `            url: http://127.0.0.1:${String(ownMcp.port)}/mcp`,
    '            command: ""',
    '            args: []',
    '            headers: {}',
    '            enabled: true',
    '        skills:',
    `          dir: ${skillsDir}`,
    '          include: []',
    '        tools:',
    `          dir: ${toolsDir}`,
    '        memory:',
    `          path: ${join(home, 'jarvis', 'memory.db')}`,
    '          searchOtherStores: false',
    '          keepOnRemove: true',
  ].join('\n'))

  let output: string[] = []
  const log = join(root, 'harness.log')
  writeFileSync(log, '')
  let child: ChildProcess | undefined
  const spawnHarness = async (): Promise<void> => {
    output = []
    child = spawn(process.execPath, [
      '--import', TSX_LOADER, join(REPO_ROOT, 'apps', 'cli', 'src', 'bin.ts'),
      '--profile', 'worker', '--patch', overlay,
    ], {
      env: {
        ...process.env,
        DSH_HOME: home,
        DSH_JARVIS_HUB_BEARER: BEARER,
        DSH_WORKER_DUMMY_KEY: 'dummy',
        E2E_PROBE_FILE: probeFile,
        ELECTRON_RUN_AS_NODE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    children.push(child)
    child.stdout?.on('data', (chunk) => { output.push(String(chunk)); appendFileSync(log, String(chunk)) })
    child.stderr?.on('data', (chunk) => { output.push(String(chunk)); appendFileSync(log, String(chunk)) })
    const deadline = Date.now() + 120_000
    for (;;) {
      if (child.exitCode !== null) throw new Error(`jarvis e2e harness exited early (${String(child.exitCode)}):\n${output.join('').slice(-6000)}`)
      try {
        const response = await fetch(`http://127.0.0.1:${String(port)}/v1/protocol/health`, { headers: { authorization: `Bearer ${BEARER}` } })
        if (response.status === 200) break
      } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`jarvis protocol endpoint did not become healthy in 120s:\n${output.join('').slice(-8000)}`)
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }
  await spawnHarness()

  const restart = async (): Promise<void> => {
    const running = child
    if (running !== undefined && running.exitCode === null) {
      running.kill('SIGTERM')
      await new Promise<void>((resolve) => {
        running.once('exit', () => { resolve() })
        setTimeout(() => { running.kill('SIGKILL'); resolve() }, 10_000)
      })
    }
    await new Promise(resolve => setTimeout(resolve, 300))
    await spawnHarness()
  }

  return {
    hub: new E2eHub(`http://127.0.0.1:${String(port)}`, BEARER),
    home, work, port, mcp, ownMcp, llmLog, probeFile, skillsDir, toolsDir, restart,
  }
}
describe('Jarvis worker on the real composition', () => {
  it('runs a job through a preset session, exposes hub tools per job, forwards a question, and cancels', async () => {
    const { hub, mcp, port, llmLog } = await startHarness()
    await hub.connect()

    // Ask round-trip: read-only question job reports effects none (H2).
    const askJob = jid('ask')
    expect(await hub.submit(askJob, 'E2E_ASK: pick a letter then finish')).toMatchObject({ type: 'ack', status: 'accepted' })
    const open = await hub.waitFor(event => event.type === 'ask.open', 60_000)
    if (open.type !== 'ask.open') throw new Error('wrong event')
    expect((open.options as { label: string }[]).map(option => option.label)).toContain('A')
    await hub.answer(String(open.askId), askJob, { selections: [{ id: 'q1', selected: ['A'] }] })
    await hub.waitFor(event => event.type === 'ask.closed' && event.askId === open.askId, 20_000)
    const done = await hub.waitFor(event => event.type === 'job.result' && event.jobId === askJob, 60_000)
    expect(done).toMatchObject({ status: 'done', effects: 'none' })

    // Hub MCP tool call from the jarvis preset session with per-job headers (H1).
    const hubJob = jid('hubtool')
    await hub.submit(hubJob, 'E2E_HUB_TOOL: search the knowledge')
    const hubDone = await hub.waitFor(event => event.type === 'job.result' && event.jobId === hubJob, 60_000)
    expect(hubDone).toMatchObject({ status: 'done', effects: 'none' })
    expect(mcp.requests).toContain('POST /v1/worker-tools')
    expect(mcp.records.some(record => record.method === 'tools/list')).toBe(true)
    const call = mcp.records.find(record => record.method === 'tools/call' && (record.body.params as { name?: string } | undefined)?.name === 'knowledge_search')
    expect(call).toBeDefined()
    expect(call?.headers.authorization).toBe(`Bearer ${BEARER}`)
    expect(call?.headers['x-jarvis-job-id']).toBe(hubJob)
    expect(call?.headers['x-jarvis-job-fence']).toBe('1')

    // Doc 115 §1: a chain id per-job route resolves to its first ready member
    // (stale-model skipped) and carries the chain on the session selection.
    const chainJob = jid('chainjob')
    expect(await hub.rpc({
      type: 'job.submit', requestId: rid(), jobId: chainJob, fence: 1,
      goal: 'E2E_CHAIN: run on the e2e chain', context: { conversationTail: [] }, route: 'e2e-chain',
    })).toMatchObject({ type: 'ack', status: 'accepted' })
    const chainDone = await hub.waitFor(event => event.type === 'job.result' && event.jobId === chainJob, 60_000)
    expect(chainDone).toMatchObject({ status: 'done' })
    const chainRow = readFileSync(llmLog, 'utf8').trim().split('\n').filter(line => line.trim() !== '')
      .map(line => JSON.parse(line) as { model?: string; userText?: string })
      .find(row => (row.userText ?? '').includes('E2E_CHAIN'))
    expect(chainRow, 'chain job reached the model').toBeDefined()
    expect(chainRow?.model).toBe('free-a')

    // Doc 115 §2: a read-only bash job (ls/du/head chain) reports effects none.
    const roBashJob = jid('robash')
    expect(await hub.submit(roBashJob, 'E2E_READONLY_BASH: list files without changing anything')).toMatchObject({ type: 'ack', status: 'accepted' })
    const roBashDone = await hub.waitFor(event => event.type === 'job.result' && event.jobId === roBashJob, 60_000)
    expect(roBashDone).toMatchObject({ status: 'done', effects: 'none' })

    // Cancel emits a terminal cancelled result (H5).
    const slowJob = jid('slow')
    await hub.submit(slowJob, 'E2E_SLOW: take your time')
    await hub.waitFor(event => event.type === 'job.accepted' && event.jobId === slowJob, 60_000)
    expect(await hub.cancel(slowJob, 'operator cancelled')).toMatchObject({ type: 'ack', status: 'accepted' })
    const cancelled = await hub.waitFor(event => event.type === 'job.result' && event.jobId === slowJob, 30_000)
    expect(cancelled).toMatchObject({ status: 'cancelled', effects: 'none' })

    // Hub restart mid-job: a fresh stream resumes from the acked cursor, open
    // asks are re-announced under the same id, and the job still completes (H6).
    const restartAsk = jid('restartask')
    await hub.submit(restartAsk, 'E2E_ASK: survive a hub restart')
    const openA = await hub.waitFor(event => event.type === 'ask.open' && event.jobId === restartAsk, 60_000)
    if (openA.type !== 'ask.open') throw new Error('wrong event')
    const base = `http://127.0.0.1:${String(port)}`
    const cursor = hub.cursor
    hub.close()
    await new Promise(resolve => setTimeout(resolve, 150))
    const hub2 = new E2eHub(base, BEARER)
    hub2.cursor = cursor
    await hub2.connect()
    const reannounced = await hub2.waitFor(event => event.type === 'ask.open' && event.askId === openA.askId, 30_000)
    expect(reannounced).toMatchObject({ type: 'ask.open', askId: openA.askId, jobId: restartAsk })
    await hub2.answer(String(openA.askId), restartAsk, { selections: [{ id: 'q1', selected: ['A'] }] })
    const survived = await hub2.waitFor(event => event.type === 'job.result' && event.jobId === restartAsk, 60_000)
    expect(survived).toMatchObject({ status: 'done', effects: 'none' })

    // Another disconnect while a slow job runs still delivers its terminal result.
    const slow2 = jid('slow2')
    await hub2.submit(slow2, 'E2E_SLOW: survive disconnect')
    await hub2.waitFor(event => event.type === 'job.accepted' && event.jobId === slow2, 60_000)
    const cursor2 = hub2.cursor
    hub2.close()
    await new Promise(resolve => setTimeout(resolve, 300))
    const hub3 = new E2eHub(base, BEARER)
    hub3.cursor = cursor2
    await hub3.connect()
    const finished = await hub3.waitFor(event => event.type === 'job.result' && event.jobId === slow2, 60_000)
    expect(finished).toMatchObject({ status: 'done' })
    hub3.close()
  }, 240_000)

  it('owns Jarvis MCP servers, skills and memory in scope and survives a harness restart', async () => {
    const h = await startHarness()
    const hub = h.hub
    await hub.connect()

    // Coding preset scope vs Jarvis preset scope (real composition probe).
    let probe: { ok?: boolean; coding?: string[]; jarvis?: string[] } = {}
    const probeDeadline = Date.now() + 30_000
    for (;;) {
      try { probe = JSON.parse(readFileSync(h.probeFile, 'utf8')) as typeof probe; if (probe.ok === true) break } catch { /* not yet */ }
      if (Date.now() > probeDeadline) throw new Error('coding-preset probe did not write its tool inventory')
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    expect(probe.jarvis).toContain('mcp__testmcp__echo_test')
    expect(probe.jarvis).toContain('jarvis_skill_write')
    expect(probe.jarvis).toContain('jarvis_settings_get')
    expect(probe.jarvis).toContain('jarvis_role_list')
    expect(probe.coding).not.toContain('mcp__testmcp__echo_test')
    expect(probe.coding).not.toContain('jarvis_skill_write')

    // (1) Jarvis-owned MCP server configured in settings is callable from a Jarvis job.
    const mcpJob = jid('ownmcp')
    expect(await hub.submit(mcpJob, 'E2E_OWN_MCP: call the test server tool')).toMatchObject({ type: 'ack', status: 'accepted' })
    const mcpDone = await hub.waitFor(event => event.type === 'job.result' && event.jobId === mcpJob, 60_000)
    expect(mcpDone).toMatchObject({ status: 'done' })
    expect(String(mcpDone.summary ?? '') + String(mcpDone.details ?? '')).toContain('Own MCP says: hi')
    expect(h.ownMcp.records.some(record => record.method === 'tools/call')).toBe(true)
    const status = await hub.rpc({ type: 'status.get', requestId: rid() }) as { mcp?: { servers: { name: string; state: string }[]; sessions: { tools: string[] }[] } }
    expect(status.mcp?.servers.find(server => server.name === 'testmcp')?.state).toBe('connected')
    expect(status.mcp?.sessions.some(session => session.tools.includes('mcp__testmcp__echo_test'))).toBe(true)
    // Explicit tools.refresh re-lists the connected hub client (D2 happy path).
    expect(await hub.rpc({ type: 'tools.refresh', requestId: rid() })).toMatchObject({ type: 'ack', status: 'accepted' })

    // Jarvis seat tool set: the first Jarvis model request carries only the
    // allowed core/memory/MCP/Jarvis tools; host-global families are absent.
    const readLlmRows = (): Array<{ userText?: string; tools?: string[]; child?: boolean; toolResults?: string[] }> =>
      readFileSync(h.llmLog, 'utf8').trim().split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line) as { userText?: string; tools?: string[]; child?: boolean; toolResults?: string[] })
    const rootRow = readLlmRows().find(row => (row.userText ?? '').includes('E2E_OWN_MCP'))
    expect(rootRow, 'jarvis root model request was logged').toBeDefined()
    const rootTools = rootRow?.tools ?? []
    for (const required of [
      'read', 'write', 'edit', 'glob', 'grep', 'bash', 'web_search', 'web_fetch',
      'ask_user_question', 'todo_write', 'skill', 'subagent',
      'coding_memory_search', 'jarvis_memory_save', 'jarvis_memory_search', 'jarvis_memory_confirm', 'jarvis_memory_rescind',
      'jarvis_skill_write', 'jarvis_settings_get', 'jarvis_role_list',
      'mcp__jarvis-hub__knowledge_search', 'mcp__testmcp__echo_test',
      'tool_groups', 'mcp', 'run_session_script', 'peer_status',
    ]) {
      expect(rootTools, `jarvis seat is missing ${required}`).toContain(required)
    }
    for (const banned of [
      'session_search', 'session_event_search', 'ctx_search', 'ctx_expand',
      'peer_exec', 'connections_status', 'board_read', 'whiteboard_read', 'council_list',
      'chorus', 'roundtable', 'diagnostics_report', 'fast_report', 'harness_restart',
      'list_mcp_resources', 'read_mcp_resource', 'compressor_retrieve', 'send_message',
      'list_agents', 'wait_agent', 'schedule_create', 'schedule_list',
      'custom_research-fetch',
    ]) {
      expect(rootTools, `jarvis seat leaked ${banned}`).not.toContain(banned)
    }

    // A child spawned from a Jarvis job (errand role) inherits the same seat:
    // it keeps the allowed surface and leaks no host-global family.
    const childJob = jid('child')
    expect(await hub.submit(childJob, 'E2E_CHILD: spawn an errand child and finish')).toMatchObject({ type: 'ack', status: 'accepted' })
    const childDone = await hub.waitFor(event => event.type === 'job.result' && event.jobId === childJob, 60_000)
    expect(childDone).toMatchObject({ status: 'done' })
    let childRow = readLlmRows().find(row => row.child === true)
    const childDeadline = Date.now() + 30_000
    while (childRow === undefined && Date.now() < childDeadline) {
      await new Promise(resolve => setTimeout(resolve, 100))
      childRow = readLlmRows().find(row => row.child === true)
    }
    expect(childRow, 'child model request was logged').toBeDefined()
    const childTools = childRow?.tools ?? []
    for (const required of ['read', 'jarvis_memory_save', 'mcp__jarvis-hub__knowledge_search', 'run_session_script']) {
      expect(childTools, `jarvis child is missing ${required}`).toContain(required)
    }
    for (const banned of [
      'session_search', 'ctx_search', 'ctx_expand', 'peer_exec', 'connections_status',
      'board_read', 'whiteboard_read', 'council_list', 'chorus', 'roundtable',
      'diagnostics_report', 'fast_report', 'harness_restart', 'mcp', 'list_mcp_resources',
      'read_mcp_resource', 'compressor_retrieve',
    ]) {
      expect(childTools, `jarvis child leaked ${banned}`).not.toContain(banned)
    }


    // (2) A skill written during job A is usable in job B without a restart.
    const skillA = jid('skilla')
    await hub.submit(skillA, 'E2E_SKILL_A: write a skill for later')
    const skillADone = await hub.waitFor(event => event.type === 'job.result' && event.jobId === skillA, 60_000)
    expect(skillADone).toMatchObject({ status: 'done' })
    expect(skillADone.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'skill', action: 'create', target: 'e2e-skill' }),
    ]))
    expect(existsSync(join(h.skillsDir, 'e2e-skill', 'SKILL.md'))).toBe(true)
    const skillB = jid('skillb')
    await hub.submit(skillB, 'E2E_SKILL_B: use the skill')
    const skillBDone = await hub.waitFor(event => event.type === 'job.result' && event.jobId === skillB, 60_000)
    expect(skillBDone).toMatchObject({ status: 'done' })
    expect(String(skillBDone.summary ?? '') + String(skillBDone.details ?? '')).toContain('Skill used: SKILL_LOADED_MARKER')

    // (2b) Runtime owned role create → child gets the role's tool/MCP/route subset.
    const roleSaveJob = jid('rolesave')
    expect(await hub.submit(roleSaveJob, 'E2E_ROLE_SAVE: save a read-only role')).toMatchObject({ type: 'ack', status: 'accepted' })
    const roleSaveDone = await hub.waitFor(event => event.type === 'job.result' && event.jobId === roleSaveJob, 60_000)
    expect(roleSaveDone).toMatchObject({ status: 'done' })
    expect(roleSaveDone.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'role', action: 'create', target: 'e2e-reader' }),
    ]))
    const roleChildJob = jid('rolechild')
    expect(await hub.submit(roleChildJob, 'E2E_ROLE_CHILD: spawn the saved role child')).toMatchObject({ type: 'ack', status: 'accepted' })
    const roleChildDone = await hub.waitFor(event => event.type === 'job.result' && event.jobId === roleChildJob, 60_000)
    expect(roleChildDone).toMatchObject({ status: 'done' })
    const isRoleChildRow = (row: { child?: boolean; tools?: string[] }): boolean =>
      row.child === true && (row.tools ?? []).includes('read') && !(row.tools ?? []).includes('bash')
    let roleChildRow = readLlmRows().find(isRoleChildRow)
    const roleChildDeadline = Date.now() + 30_000
    while (roleChildRow === undefined && Date.now() < roleChildDeadline) {
      await new Promise(resolve => setTimeout(resolve, 100))
      roleChildRow = readLlmRows().find(isRoleChildRow)
    }
    expect(roleChildRow, 'role child model request was logged').toBeDefined()
    const roleChildTools = roleChildRow?.tools ?? []
    for (const required of ['read', 'jarvis_memory_search', 'mcp__jarvis-hub__knowledge_search']) {
      expect(roleChildTools, `role child is missing ${required}`).toContain(required)
    }
    for (const banned of ['write', 'edit', 'bash', 'glob', 'grep', 'subagent', 'mcp__testmcp__echo_test', 'tool_groups']) {
      expect(roleChildTools, `role child leaked ${banned}`).not.toContain(banned)
    }

    // (3) Memory isolation both ways: Jarvis save → Jarvis store only; coding fact unseen.
    const memAdd = jid('memadd')
    await hub.submit(memAdd, 'E2E_MEM_ADD: remember the jarvis fact')
    const memAddDone = await hub.waitFor(event => event.type === 'job.result' && event.jobId === memAdd, 60_000)
    expect(memAddDone).toMatchObject({ status: 'done' })
    const jarvisDbFile = join(h.home, 'jarvis', 'memory.db')
    const codingDbFile = join(h.home, 'memory.db')
    {
      const db = new DatabaseSync(jarvisDbFile, { readOnly: true })
      const row = db.prepare('SELECT FACT FROM facts WHERE id LIKE \'fact-%\' AND state != \'rescinded\' AND fact LIKE \'%JARVIS_ONLY_FACT%\'').get()
      db.close()
      expect(row).toBeDefined()
    }
    {
      const db = new DatabaseSync(codingDbFile, { readOnly: true })
      const row = db.prepare('SELECT COUNT(*) AS n FROM claims WHERE fact LIKE \'%JARVIS_ONLY_FACT%\'').get() as { n: number }
      db.close()
      expect(row.n).toBe(0)
    }
    // Acceptance 7: memory written by job A is searchable by job B (own session, started afterwards).
    const memFind = jid('memfind')
    await hub.submit(memFind, 'E2E_MEM_FIND: recall the jarvis fact from an earlier job')
    const memFindDone = await hub.waitFor(event => event.type === 'job.result' && event.jobId === memFind, 60_000)
    expect(memFindDone).toMatchObject({ status: 'done' })
    expect(String(memFindDone.summary ?? '') + String(memFindDone.details ?? '')).toContain('JARVIS_ONLY_FACT')
    const memSearch = jid('memsearch')
    await hub.submit(memSearch, 'E2E_MEM_SEARCH: search coding fact from jarvis')
    const memSearchDone = await hub.waitFor(event => event.type === 'job.result' && event.jobId === memSearch, 60_000)
    expect(memSearchDone).toMatchObject({ status: 'done' })
    expect(String(memSearchDone.summary ?? '') + String(memSearchDone.details ?? '')).toContain('No matching memory.')
    // Coding memory search surface (same DB enpoi-memory opens) has no Jarvis fact.
    {
      const db = new DatabaseSync(codingDbFile, { readOnly: true })
      const row = db.prepare('SELECT COUNT(*) AS n FROM claims_fts WHERE claims_fts MATCH \'JARVIS_ONLY_FACT\'').get() as { n: number }
      db.close()
      expect(row.n).toBe(0)
    }

    // (4) Harness restart: hub tools available to the first Jarvis job without remount.
    hub.close()
    await new Promise(resolve => setTimeout(resolve, 150))
    await h.restart()
    const hub2 = new E2eHub(`http://127.0.0.1:${String(h.port)}`, BEARER)
    await hub2.connect()
    const firstJob = jid('restartfirst')
    const callsBefore = h.mcp.records.filter(record => record.method === 'tools/call').length
    await hub2.submit(firstJob, 'E2E_HUB_TOOL: search after restart')
    const firstDone = await hub2.waitFor(event => event.type === 'job.result' && event.jobId === firstJob, 60_000)
    expect(firstDone).toMatchObject({ status: 'done', effects: 'none' })
    const callsAfter = h.mcp.records.filter(record => record.method === 'tools/call')
    expect(callsAfter.length).toBeGreaterThan(callsBefore)
    expect(callsAfter.at(-1)?.headers.authorization).toBe(`Bearer ${BEARER}`)
    const status2 = await hub2.rpc({ type: 'status.get', requestId: rid() }) as { mcp?: { servers: { name: string; state: string; toolCount?: number }[]; sessions: { tools: string[] }[] } }
    expect(status2.mcp?.servers.find(server => server.name === 'jarvis-hub')?.state).toBe('connected')
    expect(status2.mcp?.sessions.some(session => session.tools.includes('mcp__jarvis-hub__knowledge_search'))).toBe(true)
    hub2.close()
  }, 240_000)

  it('runs parallel jobs in separate sessions with serialKey, cancel-one, steer.received and job.inspect', async () => {
    const { hub } = await startHarness()
    await hub.connect()
    const submitWith = (jobId: string, goal: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> =>
      hub.rpc({ type: 'job.submit', requestId: rid(), jobId, fence: 1, goal, context: { conversationTail: [], ...extra } })

    // Warm the fresh scratch harness (the first model step in a cold process also waits for harness projection readiness).
    const warmup = jid('warmup')
    await submitWith(warmup, 'E2E_HUB_TOOL: warm up the scratch harness')
    expect(await hub.waitFor(event => event.type === 'job.result' && event.jobId === warmup, 60_000)).toMatchObject({ status: 'done' })
    hub.events.length = 0

    // (1) Two jobs submitted 1 s apart both reach running within 10 s; a third with the same serialKey waits for the first.
    const a = jid('parA')
    const b = jid('parB')
    const c = jid('parC')
    expect(await submitWith(a, 'E2E_SLOW: parallel one', { serialKey: 'calendar:primary' })).toMatchObject({ type: 'ack', status: 'accepted' })
    await new Promise(resolve => setTimeout(resolve, 1000))
    expect(await submitWith(b, 'E2E_SLOW: parallel two')).toMatchObject({ type: 'ack', status: 'accepted' })
    const acceptedAt = Date.now()
    const acceptedA = await hub.waitFor(event => event.type === 'job.accepted' && event.jobId === a, 10_000)
    const acceptedB = await hub.waitFor(event => event.type === 'job.accepted' && event.jobId === b, 15_000)
    expect(Date.now() - acceptedAt).toBeLessThan(10_000)
    expect(typeof acceptedA.sessionId).toBe('string')
    expect(typeof acceptedB.sessionId).toBe('string')
    expect(acceptedA.sessionId).not.toBe(acceptedB.sessionId)
    const status = await hub.rpc({ type: 'status.get', requestId: rid() }) as { running: { jobId: string; sessionId?: string }[] }
    const runningA = status.running.find(row => row.jobId === a)
    const runningB = status.running.find(row => row.jobId === b)
    expect(runningA?.sessionId).toBe(acceptedA.sessionId)
    expect(runningB?.sessionId).toBe(acceptedB.sessionId)
    expect(runningA?.sessionId).not.toBe(runningB?.sessionId)

    expect(await submitWith(c, 'E2E_SLOW: same resource later', { serialKey: 'calendar:primary' })).toMatchObject({ type: 'ack', status: 'accepted' })
    const resultA = await hub.waitFor(event => event.type === 'job.result' && event.jobId === a, 60_000)
    expect(resultA).toMatchObject({ status: 'done' })
    const acceptedC = await hub.waitFor(event => event.type === 'job.accepted' && event.jobId === c, 30_000)
    // The serialKey job started only after the first same-key job finished.
    expect(Number(acceptedC.seq)).toBeGreaterThan(Number(resultA.seq))
    expect(acceptedC.sessionId).not.toBe(acceptedA.sessionId)
    expect(acceptedC.sessionId).not.toBe(acceptedB.sessionId)
    expect(await hub.waitFor(event => event.type === 'job.result' && event.jobId === b, 60_000)).toMatchObject({ status: 'done' })
    expect(await hub.waitFor(event => event.type === 'job.result' && event.jobId === c, 60_000)).toMatchObject({ status: 'done' })

    // (3) Cancelling one parallel job leaves the other running and finishing normally.
    const cancelA = jid('cancA')
    const cancelB = jid('cancB')
    await submitWith(cancelA, 'E2E_SLOW: cancel me')
    await submitWith(cancelB, 'E2E_SLOW: keep me')
    await hub.waitFor(event => event.type === 'job.accepted' && event.jobId === cancelA, 30_000)
    await hub.waitFor(event => event.type === 'job.accepted' && event.jobId === cancelB, 30_000)
    expect(await hub.cancel(cancelA, 'operator cancelled one of two')).toMatchObject({ type: 'ack', status: 'accepted' })
    expect(await hub.waitFor(event => event.type === 'job.result' && event.jobId === cancelA, 30_000)).toMatchObject({ status: 'cancelled' })
    expect(await hub.waitFor(event => event.type === 'job.result' && event.jobId === cancelB, 60_000)).toMatchObject({ status: 'done' })

    // (4) A job.steer sent mid-turn is seen in the same turn; steer.received precedes job.result.
    const steerJob = jid('steerjob')
    await submitWith(steerJob, 'E2E_STEER: wait for a correction')
    await hub.waitFor(event => event.type === 'job.accepted' && event.jobId === steerJob, 30_000)
    expect(await hub.rpc({ type: 'job.steer', requestId: rid(), jobId: steerJob, fence: 1, text: 'STEER_PAYLOAD: use the primary calendar' }))
      .toMatchObject({ type: 'ack', status: 'accepted' })
    const steerReceived = await hub.waitFor(event => event.type === 'job.activity' && event.kind === 'steer.received' && event.jobId === steerJob, 30_000)
    const steerResult = await hub.waitFor(event => event.type === 'job.result' && event.jobId === steerJob, 60_000)
    expect(steerResult).toMatchObject({ status: 'done' })
    expect(Number(steerReceived.seq)).toBeLessThan(Number(steerResult.seq))
    const steerAccepted = hub.events.find(event => event.type === 'job.accepted' && event.jobId === steerJob)
    expect(String(steerReceived.sessionId)).toBe(String(steerAccepted?.sessionId))
    expect(String(steerResult.summary ?? '') + String(steerResult.details ?? '')).toContain('Steer seen: yes')

    // (5) job.inspect on a running job grows between calls; finished job final; stale fence refused.
    const inspectJob = jid('inspectjob')
    await submitWith(inspectJob, 'E2E_INSPECT: show progress')
    await hub.waitFor(event => event.type === 'job.accepted' && event.jobId === inspectJob, 30_000)
    type Inspection = {
      type: string
      state?: string
      currentStep?: string | null
      lastAssistantText?: string | null
      recentTools?: { name: string; status: string; summary: string }[]
      usage?: { tokens: number; toolCalls: number }
      reason?: string
    }
    const inspect = async (fence = 1, depth = 10): Promise<Inspection> =>
      await hub.rpc({ type: 'job.inspect', requestId: rid(), jobId: inspectJob, fence, depth }) as Inspection
    let first: Inspection | undefined
    const firstDeadline = Date.now() + 20_000
    while (Date.now() < firstDeadline) {
      const snapshot = await inspect()
      const tools = snapshot.recentTools ?? []
      if (snapshot.state === 'running' && tools.some(tool => tool.name === 'bash' && tool.status === 'running')) { first = snapshot; break }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    expect(first, 'inspect saw the running bash tool').toBeDefined()
    expect(String(first?.currentStep ?? '')).toContain('calling bash')
    let second: Inspection | undefined
    const secondDeadline = Date.now() + 30_000
    while (Date.now() < secondDeadline) {
      const snapshot = await inspect()
      const tools = snapshot.recentTools ?? []
      if (tools.length >= 2 && Number(snapshot.usage?.toolCalls ?? 0) > Number(first?.usage?.toolCalls ?? 0)) { second = snapshot; break }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    expect(second, 'inspect recent tools and usage grew between two calls').toBeDefined()
    expect((second?.recentTools ?? []).length).toBeGreaterThan((first?.recentTools ?? []).length)
    expect(Number(second?.usage?.toolCalls ?? 0)).toBeGreaterThan(Number(first?.usage?.toolCalls ?? 0))
    expect((second?.recentTools ?? []).every(tool => !String(tool.summary).includes('/'))).toBe(true)
    const stale = await inspect(2)
    expect(stale).toMatchObject({ type: 'ack', status: 'rejected' })
    expect(String(stale.reason ?? '')).toMatch(/fence/iu)
    expect(await hub.waitFor(event => event.type === 'job.result' && event.jobId === inspectJob, 60_000)).toMatchObject({ status: 'done' })
    const final = await inspect()
    expect(final).toMatchObject({ type: 'job.inspection', jobId: inspectJob, state: 'done', currentStep: null })
    expect(String(final.lastAssistantText ?? '')).toContain('Inspect done.')
    expect(final.recentTools?.[final.recentTools.length - 1]).toMatchObject({ name: 'jarvis_memory_search', status: 'ok' })
    hub.close()
  }, 240_000)

  it('serves direct model-free tool calls (tools.list, in-job and jobless runner, script tool, browser screenshot image reference, audit)', async () => {
    const h = await startHarness()
    const hub = h.hub
    await hub.connect()

    // A Jarvis script tool authored in the tools manifest (hot-reloaded without restart).
    writeFileSync(join(h.toolsDir, 'manifest.json'), JSON.stringify({
      tools: [{
        id: 'echo_note', name: 'jarvis_user_echo_note', description: 'Echo a note back from a Jarvis script tool',
        command: '/bin/echo', args: ['E2E_SCRIPT_TOOL', '{text}'],
        params: { text: { type: 'string', description: 'text to echo', required: true } },
        timeoutMs: 5000,
      }],
    }))
    await new Promise(resolve => setTimeout(resolve, 500))

    // tools.list: effective Jarvis seat once the runner session resolves its restriction.
    interface Listed {
      type?: string
      seat?: string
      tools?: { name: string; description: string; inputSchema: Record<string, unknown>; readOnly?: boolean; readOnlyHint?: boolean }[]
      reason?: string
    }
    let listed: Listed = {}
    const listDeadline = Date.now() + 30_000
    for (;;) {
      listed = await hub.rpc({ type: 'tools.list', requestId: rid() }) as Listed
      if (listed.type === 'tools.list.result' && (listed.tools ?? []).some(tool => tool.name === 'jarvis_user_echo_note')) break
      if (listed.type === 'ack' && Date.now() < listDeadline) { await new Promise(resolve => setTimeout(resolve, 500)); continue }
      break
    }
    // The manifest watcher may need one more refresh; retry briefly for the script tool.
    const listRetry = Date.now() + 15_000
    while (!(listed.tools ?? []).some(tool => tool.name === 'jarvis_user_echo_note') && Date.now() < listRetry) {
      await new Promise(resolve => setTimeout(resolve, 250))
      listed = await hub.rpc({ type: 'tools.list', requestId: rid() }) as Listed
    }
    expect(listed, JSON.stringify(listed).slice(0, 500)).toMatchObject({ type: 'tools.list.result', seat: 'jarvis' })
    const names = (listed.tools ?? []).map(tool => tool.name)
    for (const required of ['read', 'write', 'bash', 'jarvis_user_echo_note', 'jarvis_skill_write', 'jarvis_memory_search', 'mcp', 'mcp__jarvis-hub__knowledge_search', 'mcp__testmcp__echo_test']) {
      expect(names, `tools.list is missing ${required}`).toContain(required)
    }
    // C5: every listed tool carries an explicit readOnly boolean; declared MCP/
    // script hints are forwarded and unknown tools are explicitly readOnly:false.
    for (const entry of listed.tools ?? []) expect(typeof entry.readOnly, `${entry.name} readOnly`).toBe('boolean')
    const listedByName = new Map((listed.tools ?? []).map(entry => [entry.name, entry]))
    expect(listedByName.get('read')?.readOnly).toBe(true)
    expect(listedByName.get('bash')?.readOnly).toBe(false)
    expect(listedByName.get('mcp')?.readOnly).toBe(false)
    expect(listedByName.get('jarvis_user_echo_note')?.readOnly).toBe(false)
    expect(listedByName.get('mcp__jarvis-hub__knowledge_search')).toMatchObject({ readOnly: true, readOnlyHint: true })
    for (const excluded of ['tool_groups', 'run_code', 'cordis_inspect', 'plugin_manager', 'settings_describe', 'settings_mutate', 'session_search', 'ctx_search', 'peer_exec', 'connections_status']) {
      expect(names, `tools.list leaked ${excluded}`).not.toContain(excluded)
    }
    expect((listed.tools ?? []).every(tool => typeof tool.inputSchema === 'object' && tool.inputSchema !== null)).toBe(true)

    interface Result {
      type?: string
      ok?: boolean
      isError?: boolean
      content?: { type: string; text?: string; attachmentId?: string; mediaType?: string; bytes?: number }[]
      truncated?: boolean
      originalBytes?: number
      durationMs?: number
      error?: { code?: string }
      duplicate?: boolean
      automationId?: string
      runId?: string
      reason?: string
    }
    const call = async (tool: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<Result> =>
      await hub.rpc({ type: 'tool.call', requestId: rid(), tool, arguments: args, ...extra }) as Result

    // Jobless direct call on the Jarvis script tool (hidden automation runner session).
    const scriptResult = await call('jarvis_user_echo_note', { text: 'hello-e2e' }, { automationId: 'automation:e2e-digest', runId: 'run-e2e-1' })
    expect(scriptResult).toMatchObject({ type: 'tool.result', ok: true, isError: false, truncated: false, automationId: 'automation:e2e-digest', runId: 'run-e2e-1' })
    expect(scriptResult.content?.[0]?.type).toBe('text')
    expect(String(scriptResult.content?.[0]?.text ?? '')).toContain('E2E_SCRIPT_TOOL hello-e2e')
    expect(typeof scriptResult.durationMs).toBe('number')

    // C4: list a configured-but-unmounted MCP server, mount it for this jobless
    // runner, see the mounted tools in tools.list and call one via tool.call,
    // then unmount it.
    const mcpList = await call('mcp', { action: 'list' }, { automationId: 'automation:e2e-mcp' })
    expect(mcpList).toMatchObject({ type: 'tool.result', ok: true, isError: false })
    const mcpListText = String(mcpList.content?.[0]?.text ?? '')
    expect(mcpListText).toContain('pullmcp')
    expect(mcpListText).toMatch(/pullmcp[^\n]*(available|disabled)/u)
    const mcpMount = await call('mcp', { action: 'mount', server: 'pullmcp' }, { automationId: 'automation:e2e-mcp' })
    expect(mcpMount).toMatchObject({ type: 'tool.result', ok: true, isError: false })
    expect(String(mcpMount.content?.[0]?.text ?? '')).toContain('mounted "pullmcp"')
    let mountedListed: Listed = {}
    const mountDeadline = Date.now() + 20_000
    for (;;) {
      mountedListed = await hub.rpc({ type: 'tools.list', requestId: rid() }) as Listed
      if ((mountedListed.tools ?? []).some(tool => tool.name === 'mcp__pullmcp__echo_test')) break
      if (Date.now() > mountDeadline) break
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    expect((mountedListed.tools ?? []).map(tool => tool.name), 'mounted MCP tool appears in tools.list').toContain('mcp__pullmcp__echo_test')
    const mountedCall = await call('mcp__pullmcp__echo_test', { text: 'via-mcp-tool' }, { automationId: 'automation:e2e-mcp' })
    expect(mountedCall).toMatchObject({ type: 'tool.result', ok: true, isError: false })
    expect(String(mountedCall.content?.[0]?.text ?? '')).toContain('Own MCP says: via-mcp-tool')
    const mcpUnmount = await call('mcp', { action: 'unmount', server: 'pullmcp' }, { automationId: 'automation:e2e-mcp' })
    expect(mcpUnmount).toMatchObject({ type: 'tool.result', ok: true, isError: false })
    expect(String(mcpUnmount.content?.[0]?.text ?? '')).toContain('unmounted "pullmcp"')

    // Jobless hub MCP tool call carries X-Jarvis-Automation-Run (and no job headers).
    const hubCall = await call('mcp__jarvis-hub__knowledge_search', { query: 'jarvis' }, { automationId: 'automation:e2e-digest', runId: 'run-e2e-2' })
    expect(hubCall).toMatchObject({ type: 'tool.result', ok: true, isError: false, runId: 'run-e2e-2' })
    expect(String(hubCall.content?.[0]?.text ?? '')).toContain('Hub says: jarvis')
    const hubCallRecord = [...h.mcp.records].reverse().find(record => record.method === 'tools/call' && record.headers['x-jarvis-automation-run'] === 'run-e2e-2')
    expect(hubCallRecord, 'hub MCP saw the automation run header').toBeDefined()
    expect(hubCallRecord?.headers['x-jarvis-job-id']).toBeUndefined()

    // Doc 115 §3 / 114 §2: the hub HTTP aliases map to the same tool gateway.
    const aliasRequest = rid()
    const aliasResponse = await fetch(`http://127.0.0.1:${String(h.port)}/v1/tool.call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: aliasRequest, tool: 'mcp__jarvis-hub__knowledge_search', arguments: { query: 'jarvis' },
        timeoutMs: 5000, automationId: 'automation:e2e-alias', runId: 7,
      }),
    })
    expect(aliasResponse.status).toBe(200)
    const aliasBody = await aliasResponse.json() as Result
    expect(aliasBody).toMatchObject({ requestId: aliasRequest, ok: true, isError: false })
    expect(String(aliasBody.content?.[0]?.text ?? '')).toContain('Hub says: jarvis')
    const aliasToolsList = await fetch(`http://127.0.0.1:${String(h.port)}/v1/tools.list`, {
      method: 'POST',
      headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: rid() }),
    })
    expect(aliasToolsList.status).toBe(200)
    expect(await aliasToolsList.json()).toMatchObject({ type: 'tools.list.result', seat: 'jarvis' })

    // Browser gateway fixture (the same ownMcp endpoint is configured as `browser.url`, so
    // tools.list already exposed `mcp__browser__screenshot_test`) returning a screenshot:
    // the image comes back as a reference, never base64. The call goes through the testmcp
    // mount because the scratch profile leaves the browser-mcp capability disabled.
    const shot = await call('mcp__testmcp__screenshot_test', {}, { automationId: 'automation:e2e-digest', runId: 'run-e2e-3' })
    expect(shot, JSON.stringify(shot).slice(0, 4000)).toMatchObject({ type: 'tool.result', ok: true, isError: false })
    const imageItem = shot.content?.find(item => item.type === 'image')
    expect(imageItem, JSON.stringify(shot).slice(0, 800)).toBeDefined()
    expect(imageItem?.mediaType).toBe('image/png')
    expect(Number(imageItem?.bytes ?? 0)).toBeGreaterThan(0)
    expect(JSON.stringify(shot)).not.toContain('iVBORw0KGgo')

    // In-job direct call uses the running job's session/agent after fence validation.
    const slowJob = jid('directjob')
    expect(await hub.submit(slowJob, 'E2E_SLOW: hold the job open for a direct call')).toMatchObject({ type: 'ack', status: 'accepted' })
    await hub.waitFor(event => event.type === 'job.accepted' && event.jobId === slowJob, 60_000)
    const stale = await call('mcp__testmcp__echo_test', { text: 'stale' }, { jobId: slowJob, fence: 2 })
    expect(stale).toMatchObject({ type: 'ack', status: 'rejected' })
    expect(String(stale.reason ?? '')).toMatch(/fence/iu)
    const inJob = await call('mcp__testmcp__echo_test', { text: 'injob' }, { jobId: slowJob, fence: 1 })
    expect(inJob).toMatchObject({ type: 'tool.result', ok: true, isError: false })
    expect(String(inJob.content?.[0]?.text ?? '')).toContain('Own MCP says: injob')
    const activity = await hub.waitFor(event => event.type === 'job.activity' && event.jobId === slowJob && event.label === 'mcp__testmcp__echo_test', 20_000)
    expect(activity).toMatchObject({ kind: 'tool' })
    expect(await hub.cancel(slowJob, 'direct call done')).toMatchObject({ type: 'ack', status: 'accepted' })
    await hub.waitFor(event => event.type === 'job.result' && event.jobId === slowJob, 30_000)

    // Durable audit JSONL exists with the direct calls (no raw secrets, no base64).
    const auditFile = join(h.home, 'jarvis', 'audit', 'tool-calls.jsonl')
    expect(existsSync(auditFile)).toBe(true)
    const auditText = readFileSync(auditFile, 'utf8')
    expect(auditText).toContain('automation:e2e-digest')
    expect(auditText).toContain('jarvis_user_echo_note')
    expect(auditText).not.toContain('iVBORw0KGgo')

    // Embedding endpoint on the same authenticated port (worker profile may have no embedder).
    const embedStatusRes = await fetch(`http://127.0.0.1:${String(h.port)}/v1/embed/status`, {
      headers: { authorization: `Bearer ${BEARER}` },
    })
    expect(embedStatusRes.status).toBe(200)
    expect(await embedStatusRes.json()).toMatchObject({
      ok: true, state: expect.stringMatching(/^(loaded|unloaded|loading|unavailable)$/u),
    })
    const embedNoAuth = await fetch(`http://127.0.0.1:${String(h.port)}/v1/embed/status`)
    expect(embedNoAuth.status).toBe(401)
    hub.close()
  }, 240_000)

  it('injects hub notes into the next model request (H5) and calls a freshly created script tool via tool.call', async () => {
    const h = await startHarness()
    const hub = h.hub
    await hub.connect()
    // H5: a tool call extracts context, calls the mounted hub notes_for (real
    // hub response shape {notes:[{id,title,item,...}], text,...}), and the note
    // text reaches the next model request as an enpoi-jarvis-notes message.
    const notesJob = jid('h5notes')
    expect(await hub.submit(notesJob, 'E2E_HUB_TOOL: search the knowledge')).toMatchObject({ type: 'ack', status: 'accepted' })
    const notesDone = await hub.waitFor(event => event.type === 'job.result' && event.jobId === notesJob, 60_000)
    expect(notesDone).toMatchObject({ status: 'done' })
    const callName = (record: McpRecord): string | undefined =>
      (record.body.params as { name?: string } | undefined)?.name
    const notesCall = h.mcp.records.find(record => record.method === 'tools/call' && callName(record) === 'notes_for')
    expect(notesCall, JSON.stringify(h.mcp.records.map(record => [record.method, callName(record)]))).toBeDefined()
    expect(notesCall?.headers['x-jarvis-job-id']).toBe(notesJob)
    const notesRows = readFileSync(h.llmLog, 'utf8').trim().split('\n').filter(line => line.trim() !== '')
      .map(line => JSON.parse(line) as { userText?: string; noteSeen?: boolean })
      .filter(row => (row.userText ?? '').includes('E2E_HUB_TOOL'))
    expect(notesRows.some(row => row.noteSeen === true), JSON.stringify(notesRows)).toBe(true)

    // 2d: create a script tool through jarvis_tool_create; it hot-registers as
    // jarvis_user_<id>, appears in tools.list, and runs via tool.call jobless
    // and inside a live job.
    const createJob = jid('toolcreate')
    expect(await hub.submit(createJob, 'E2E_TOOL_CREATE: make a reusable echo tool')).toMatchObject({ type: 'ack', status: 'accepted' })
    expect(await hub.waitFor(event => event.type === 'job.result' && event.jobId === createJob, 60_000)).toMatchObject({ status: 'done' })
    interface Listed { type?: string; tools?: { name: string }[] }
    let listed: Listed = {}
    const deadline = Date.now() + 20_000
    for (;;) {
      listed = await hub.rpc({ type: 'tools.list', requestId: rid() }) as Listed
      if ((listed.tools ?? []).some(tool => tool.name === 'jarvis_user_live_echo')) break
      if (Date.now() > deadline) break
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    expect((listed.tools ?? []).map(tool => tool.name), JSON.stringify(listed).slice(0, 1000)).toContain('jarvis_user_live_echo')
    interface Result {
      ok?: boolean
      isError?: boolean
      content?: { type: string; text?: string }[]
      error?: { code?: string; message?: string }
    }
    const jobless = await hub.rpc({
      type: 'tool.call', requestId: rid(), tool: 'jarvis_user_live_echo',
      arguments: { text: 'fresh-jobless' }, automationId: 'automation:e2e-live-tool',
    }) as Result
    expect(jobless, JSON.stringify(jobless)).toMatchObject({ ok: true, isError: false })
    expect(String(jobless.content?.[0]?.text ?? '')).toContain('LIVE_TOOL fresh-jobless')
    const slowJob = jid('livejob')
    expect(await hub.submit(slowJob, 'E2E_SLOW: hold for live tool call')).toMatchObject({ type: 'ack', status: 'accepted' })
    await hub.waitFor(event => event.type === 'job.accepted' && event.jobId === slowJob, 60_000)
    const inJob = await hub.rpc({
      type: 'tool.call', requestId: rid(), tool: 'jarvis_user_live_echo',
      arguments: { text: 'fresh-injob' }, jobId: slowJob, fence: 1,
    }) as Result
    expect(inJob, JSON.stringify(inJob)).toMatchObject({ ok: true, isError: false })
    expect(String(inJob.content?.[0]?.text ?? '')).toContain('LIVE_TOOL fresh-injob')
    expect(await hub.cancel(slowJob, 'tool call done')).toMatchObject({ type: 'ack', status: 'accepted' })
    await hub.waitFor(event => event.type === 'job.result' && event.jobId === slowJob, 30_000)

    // Lane 2: known-context preflight queries notes_for BEFORE the first model
    // step, and the returned note reaches the first model request without any
    // prior tool call (goal URL/path + context device/targets).
    const preflightJob = jid('preflight')
    expect(await hub.rpc({
      type: 'job.submit', requestId: rid(), jobId: preflightJob, fence: 1,
      goal: 'E2E_PREFLIGHT: review https://portal.example/archive and /tmp/portal-demo/file.txt without acting yet',
      context: {
        conversationTail: [], devices: ['macbook: Adam'], targets: ['harness'],
        knowledge: 'Known portal https://portal.example/archive',
      },
    })).toMatchObject({ type: 'ack', status: 'accepted' })
    expect(await hub.waitFor(event => event.type === 'job.result' && event.jobId === preflightJob, 60_000)).toMatchObject({ status: 'done' })
    const preflightNotesCall = h.mcp.records.find(record =>
      record.method === 'tools/call' && callName(record) === 'notes_for'
      && record.headers['x-jarvis-job-id'] === preflightJob)
    expect(preflightNotesCall, JSON.stringify(h.mcp.records.map(record => [record.method, callName(record), record.headers['x-jarvis-job-id']]))).toBeDefined()
    const preflightArgs = (preflightNotesCall?.body.params as { arguments?: Record<string, unknown> } | undefined)?.arguments ?? {}
    expect(preflightArgs.tool).toBe('job.preflight')
    const preflightContext = preflightArgs.context as { kind: string; value: string }[]
    expect(preflightContext).toContainEqual({ kind: 'url', value: 'https://portal.example/archive' })
    expect(preflightContext).toContainEqual({ kind: 'domain', value: 'portal.example' })
    expect(preflightContext).toContainEqual({ kind: 'path', value: '/tmp/portal-demo/file.txt' })
    expect(preflightContext).toContainEqual({ kind: 'device', value: 'macbook: Adam' })
    expect(preflightContext).toContainEqual({ kind: 'target', value: 'harness' })
    const llmRows = (): { userText?: string; noteSeen?: boolean; toolCount?: number; jobUser?: boolean }[] =>
      readFileSync(h.llmLog, 'utf8').trim().split('\n').filter(line => line.trim() !== '')
        .map(line => JSON.parse(line) as { userText?: string; noteSeen?: boolean; toolCount?: number; jobUser?: boolean })
    // Only real job prompt requests count: the background session-title call
    // echoes the same user text inside its JSON prompt (jobUser=false) and can
    // land at any time under load.
    const preflightRows = llmRows().filter(row => row.jobUser === true && (row.userText ?? '').includes('E2E_PREFLIGHT'))
    expect(preflightRows.length, 'preflight job reached the model').toBeGreaterThanOrEqual(1)
    expect(preflightRows[0]?.toolCount).toBe(0)
    expect(preflightRows[0]?.noteSeen, 'preflight note reached the first model request').toBe(true)
    expect(preflightRows.every(row => row.noteSeen === true), JSON.stringify(preflightRows)).toBe(true)

    // Lane 2 / 123 §1: an explicit hub-requested route that is refused must
    // fail the job with a structured reason and must NOT silently reach the
    // configured/default route or the model.
    const refusedJob = jid('refusefree')
    expect(await hub.rpc({
      type: 'job.submit', requestId: rid(), jobId: refusedJob, fence: 1,
      goal: 'E2E_ROUTE_REFUSED: must never reach the model', context: { conversationTail: [] },
      route: 'missing-chain',
    })).toMatchObject({ type: 'ack', status: 'accepted' })
    const refused = await hub.waitFor(event => event.type === 'job.result' && event.jobId === refusedJob, 60_000)
    expect(refused).toMatchObject({ status: 'failed' })
    expect(String(refused.stopReason ?? '')).toContain('route refused')
    expect(String(refused.summary ?? '')).toContain('Route note:')
    expect(String(refused.summary ?? '')).toContain('missing-chain')
    expect(hub.events.some(event => event.type === 'job.accepted' && event.jobId === refusedJob)).toBe(false)
    expect(llmRows().filter(row => (row.userText ?? '').includes('E2E_ROUTE_REFUSED'))).toEqual([])
    hub.close()
  }, 240_000)
})
