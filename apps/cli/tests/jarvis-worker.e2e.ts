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
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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
    if (log) { try { appendFileSync(log, JSON.stringify({ model: body.model, toolsOffered: Array.isArray(body.tools) ? body.tools.map(t => t.function?.name).filter(n => String(n).includes('jarvis-hub')) : null, lastUser: textOf(messages.filter(m => m.role === 'user').at(-1) ?? {}).slice(0, 300), roles: messages.map(m => m.role), tools: messages.filter(m => m.role === 'tool').map(m => textOf(m).slice(0, 300)) }) + '\\n') } catch {} }
    const jobUser = messages.filter(m => m.role === 'user' && textOf(m).includes('[JARVIS-JOB')).at(-1)
    const lastUser = jobUser ?? messages.filter(m => m.role === 'user').at(-1)
    const userText = lastUser === undefined ? '' : textOf(lastUser)
    const toolCount = lastUser === undefined ? 0 : messages.slice(messages.lastIndexOf(lastUser) + 1).filter(m => m.role === 'tool').length
    const send = (delta) => res.write('data: ' + JSON.stringify({ id: 'chatcmpl-e2e', object: 'chat.completion.chunk', created: 0, model: body.model ?? 'free-a', ...delta }) + '\\n\\n')
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
    send({ choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })
    if (all.includes('E2E_SLOW')) await new Promise(resolve => setTimeout(resolve, 6000))
    if (userText.includes('E2E_ASK') && toolCount === 0) {
      send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_e2e_1', type: 'function', function: { name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ id: 'q1', header: 'Choose', question: 'Pick a letter', options: [{ label: 'A' }, { label: 'B' }] }] }) } }] }, finish_reason: null }] })
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
    } else if (userText.includes('E2E_HUB_TOOL') && toolCount === 0) {
      send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_e2e_hub', type: 'function', function: { name: 'mcp__jarvis-hub__knowledge_search', arguments: JSON.stringify({ query: 'jarvis' }) } }] }, finish_reason: null }] })
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
    } else {
      const text = userText.includes('E2E_ASK') ? 'Answered and finished.' : userText.includes('E2E_HUB_TOOL') ? 'Hub tool finished.' : userText.includes('E2E_SLOW') ? 'Slow job finished.' : 'E2E job finished.'
      send({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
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
          }],
        })
        return
      }
      if (message.method === 'tools/call') {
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

async function startHarness(): Promise<{ hub: E2eHub; home: string; port: number; mcp: { records: McpRecord[]; requests: string[] } }> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-jarvis-e2e-'))
  roots.push(root)
  const home = join(root, 'dsh')
  const work = join(root, 'jarvis-work')
  mkdirSync(work, { recursive: true })
  execFileSync(process.execPath, [
    join(PROFILE_ROOT, 'scripts', 'seed-worker-profile.mjs'),
    '--home', home, '--source', PROFILE_ROOT, '--release-profile', PROFILE_ROOT, '--name', 'worker',
  ], { stdio: 'pipe' })
  overlayPlugin(home, root)

  const llmPort = await freePort()
  const port = await freePort()
  const mcp = await startMcpFixture()
  writeFileSync(join(root, 'llm.mjs'), LLM_FIXTURE)
  const llmLog = '/tmp/opencode/w73-e2e-llm.log'
  try { writeFileSync(llmLog, '') } catch { /* best effort */ }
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
    '- id: agent-default-model',
    '  config:',
    '    provider: e2e',
    '    model: free-a',
    '- insert:',
    '    - id: enpoi-jarvis',
    '      name: dsh-enpoi-jarvis',
    '      config:',
    '        enabled: true',
    `        workdir: ${work}`,
    '        hub:',
    `          url: http://127.0.0.1:${String(port)}`,
    '          credential: ""',
    `          mcpUrl: http://127.0.0.1:${String(mcp.port)}/v1/worker-tools`,
    '        listen:',
    `          port: ${String(port)}`,
    '        orchestrator:',
    '          route: e2e/free-a',
    '        subagents:',
    '          route: inherit',
    '        prompt: "You are Jarvis. Complete the job in one turn."',
    '        asks:',
    '          timeoutMs: 20000',
    '        debug: true',
  ].join('\n'))

  const child = spawn(process.execPath, [
    '--import', TSX_LOADER, join(REPO_ROOT, 'apps', 'cli', 'src', 'bin.ts'),
    '--profile', 'worker', '--patch', overlay,
  ], {
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_JARVIS_HUB_BEARER: BEARER,
      DSH_WORKER_DUMMY_KEY: 'dummy',
      ELECTRON_RUN_AS_NODE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  const output: string[] = []
  const log = '/tmp/opencode/w73-e2e-harness.log'
  try { writeFileSync(log, '') } catch { /* best effort */ }
  child.stdout?.on('data', (chunk) => { output.push(String(chunk)); try { appendFileSync(log, String(chunk)) } catch { /* ignore */ } })
  child.stderr?.on('data', (chunk) => { output.push(String(chunk)); try { appendFileSync(log, String(chunk)) } catch { /* ignore */ } })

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
  return { hub: new E2eHub(`http://127.0.0.1:${String(port)}`, BEARER), home, port, mcp }
}

describe('Jarvis worker on the real composition', () => {
  it('runs a job through a preset session, exposes hub tools per job, forwards a question, and cancels', async () => {
    const { hub, mcp, port } = await startHarness()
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
    const call = mcp.records.find(record => record.method === 'tools/call')
    expect(call).toBeDefined()
    expect(call?.headers.authorization).toBe(`Bearer ${BEARER}`)
    expect(call?.headers['x-jarvis-job-id']).toBe(hubJob)
    expect(call?.headers['x-jarvis-job-fence']).toBe('1')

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
})
