/**
 * W1 process acceptance: boot the headless worker profile (the operator Web
 * composition minus UI/operator HTTP rows, plus the standalone peer carrier)
 * in a disposable DSH home and drive it keyless over the peer API.
 *
 * Evidence covered here:
 * - authenticated peer-only loopback lifecycle; `/` and operator namespaces
 *   are absent; missing bearer is refused for HTTP;
 * - `peer.ready` reports the full composition and job-binding/identity seams;
 * - `peer.models` reports the native dynamic `free` group from the fixture
 *   catalogue, with paid/unknown-price routes excluded and configured policy
 *   separate from observed route readiness;
 * - `peer.create` binds a job, attests profile identity, and refuses a paid
 *   route with `price-unproven`;
 * - a real session executes a native skill, a named child (`fixer`), a benign
 *   shell command, and a configured stdio MCP tool;
 * - worker state stays under the worker home while the source profile bytes
 *   are unchanged.
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { PeerClient } from '@deepseek-ai/dsh-api-peer/client'
import WebSocket from 'ws'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const PROFILE_ROOT = join(REPO_ROOT, 'profile', 'web')
const TSX_LOADER = pathToFileURL(createRequire(join(REPO_ROOT, 'package.json')).resolve('tsx')).href
const TOKEN = 'w1-fixture-bearer'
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
  for (const server of servers.splice(0)) await new Promise<void>(resolve => { server.close(() => { resolve() }) })
  if (process.env.W1_KEEP_ROOT !== '1') for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** Reserve a loopback port, then release it for the spawned process. */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  await new Promise<void>(resolve => { server.close(() => { resolve() }) })
  return port
}

/** Temp-built worker bundles, copied into each seeded worker home only. */
const BUILT_WORKER_BUNDLES = new Map<string, string>()
let buildRoot: string | undefined

/**
 * Build the three worker plugins from source when the profile esbuild exists.
 * The output goes to a temp directory, never the committed `lib/index.js`: an
 * esbuild failure used to truncate the shipped enpoi-worker-app bundle, and a
 * successful build rewrote committed bytes at test time. {@link overlayWorker}
 * copies the temp bundle into the disposable worker home after seeding.
 */
function buildWorkerPackages(): void {
  const esbuild = join(PROFILE_ROOT, 'node_modules', 'esbuild', 'bin', 'esbuild')
  const packages = ['enpoi-peer-carrier', 'enpoi-peer-identity', 'enpoi-worker-app']
  buildRoot ??= mkdtempSync(join(tmpdir(), 'dsh-w1-build-'))
  for (const name of packages) {
    const dir = join(PROFILE_ROOT, 'packages', name)
    if (existsSync(esbuild)) {
      const outfile = join(buildRoot, name, 'index.js')
      mkdirSync(dirname(outfile), { recursive: true })
      execFileSync(esbuild, [
        'src/index.ts', '--bundle', '--format=esm', '--platform=node', '--target=node22',
        '--external:@deepseek-ai/*', '--external:schemastery', '--external:ws', '--external:commander',
        `--outfile=${outfile}`,
      ], { cwd: dir, stdio: 'pipe' })
      BUILT_WORKER_BUNDLES.set(name, outfile)
    } else if (!existsSync(join(dir, 'lib', 'index.js'))) {
      throw new Error(`${name} has no built lib and esbuild is unavailable`)
    }
  }
}

/** Install temp-built bundles into the seeded worker profile (never the source tree). */
function overlayWorker(home: string): void {
  for (const [name, file] of BUILT_WORKER_BUNDLES) {
    const dest = join(home, 'profiles', 'worker', 'packages', name, 'lib', 'index.js')
    if (!existsSync(dirname(dest))) continue
    copyFileSync(file, dest)
  }
}

/** Newline-delimited JSON-RPC MCP fixture with one echo tool. */
const MCP_FIXTURE = `
import { appendFileSync } from 'node:fs'
const tools = [{ name: 'echo', description: 'Echo text.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }]
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index).trim(); buffer = buffer.slice(index + 1)
    if (line === '') continue
    let message; try { message = JSON.parse(line) } catch { continue }
    const { id, method, params } = message
    if (method === undefined) continue
    try { appendFileSync(process.argv[2], method + '\\n') } catch {}
    const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
    if (method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'w1-fixture', version: '0.0.0' } })
    else if (method === 'tools/list') reply({ tools })
    else if (method === 'tools/call') reply({ content: [{ type: 'text', text: 'mcp-echo:' + String(params?.arguments?.text ?? '') }], isError: false })
    else if (method === 'ping') reply({})
    else if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unknown' } }) + '\\n')
  }
})
`

/** Scripted OpenAI-compatible stream: one tool call, then a final answer. */
const LLM_FIXTURE = `
import { appendFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
const port = Number(process.argv[2])
const statePath = process.argv[4]
const readState = () => {
  try { return JSON.parse(readFileSync(statePath, 'utf8')) } catch { return { catalog: ['free-a', 'free-b', 'paid'], failFree: false } }
}
const counts = {}
let callSeq = 0
const auth = { total: 0, dummy: 0 }
const dummy = process.env.DSH_WORKER_DUMMY_KEY
const recordAuth = (req) => {
  auth.total += 1
  if (dummy !== undefined && req.headers.authorization === 'Bearer ' + dummy) auth.dummy += 1
}
createServer((req, res) => {
  let raw = ''
  req.on('error', () => {})
  res.on('error', () => {})
  req.on('data', chunk => { raw += chunk })
  req.on('end', async () => {
    if (req.url === '/__counts') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ counts, auth }))
      return
    }
    if (req.url.endsWith('/models')) {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ data: readState().catalog.map(id => ({ id })) }))
      return
    }
    if (!req.url.endsWith('/chat/completions')) { res.statusCode = 404; res.end('{}'); return }
    let body = {}
    try { body = JSON.parse(raw) } catch {}
    const model = body.model || 'free-a'
    counts[model] = (counts[model] || 0) + 1
    recordAuth(req)
    const state = readState()
    if (state.failFree === true && model.startsWith('free-')
      || (Array.isArray(state.failModels) && state.failModels.includes(model))) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'fixture free route failure', type: 'fixture_failure' } }))
      return
    }
    const messages = Array.isArray(body.messages) ? body.messages : []
    const textOf = m => typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map(p => p.text ?? '').join('') : ''
    // Injected recall hints are reference context, not the operator prompt.
    const userMessages = messages.filter(m => m.role === 'user'
      && !textOf(m).includes('<system-reminder>')
      && !textOf(m).trimStart().startsWith('Recall hint (reference only'))
    const currentUser = userMessages.length === 0 ? '' : textOf(userMessages[userMessages.length - 1])
    // A forwarded child card is bound to the root turn that replays it, so the
    // wake turn must stay open long enough for the operator answer RPC; an
    // instant mock response would cancel the card before it can be answered.
    if (currentUser.includes('wake for the')) await new Promise(resolve => setTimeout(resolve, 4_000))
    const hasToolResult = messages.at(-1)?.role === 'tool'
    // The assembled prompt may split into several system/developer messages;
    // the appended instruction and persona can land in any of them.
    const systemText = messages.filter(m => m.role === 'system' || m.role === 'developer').map(textOf).join('\\n')
    try {
      appendFileSync(process.argv[3], JSON.stringify({
        roles: messages.map(m => m.role), last: messages.at(-1)?.role, currentUser, model,
        effort: body.reasoning_effort ?? null,
        hasAppend: systemText.includes('W2_SYSTEM_APPEND'),
        hasFixer: systemText.includes('Fixer'),
      }) + '\\n')
    } catch {}
    let call
    const lastUserIndex = messages.lastIndexOf(userMessages[userMessages.length - 1])
    const toolCount = lastUserIndex < 0
      ? 0
      : messages.slice(lastUserIndex + 1).filter(m => m.role === 'tool').length
    const childQuestion = messages.find(m => m.role === 'user'
      && textOf(m).includes('Question from Fixer') && textOf(m).includes('W3b child question'))
    const childQuestionText = childQuestion ? textOf(childQuestion) : ''
    const childQuestionHandled = childQuestion !== undefined
      && messages.slice(messages.indexOf(childQuestion) + 1).some(m => JSON.stringify(m).includes('escalate_to_user'))
    if (childQuestion !== undefined && !childQuestionHandled) {
      const match = /childId: "([^"]+)"/.exec(childQuestionText)
      if (match) call = { name: 'escalate_to_user', args: { childId: match[1], framing: 'Child question for the operator' } }
    }
    else if (currentUser.includes('RUN_RESULT')) {
      if (toolCount === 0) call = { name: 'bash', args: { description: 'write the comparison deliverable', command: "printf 'W7 artifact: 42 € — café ✅\\n' > comparison.md" } }
      else if (toolCount === 1) call = { name: 'present', args: { files: [{ path: 'comparison.md', description: 'comparison' }] } }
    }
    else if (currentUser.includes('RUN_PROGRESS')) {
      if (toolCount === 0) call = { name: 'todo_write', args: { todos: [
        { content: 'step one', status: 'in_progress' },
        { content: 'step two', status: 'pending' },
      ] } }
      else if (toolCount === 1) call = { name: 'read', args: { file_path: 'readme.txt' } }
    }
    else if (currentUser.includes('<goal_round>')) {
      // A round that ends without a tool call is treated as no progress and
      // pauses the goal, so every unattended round must do concrete work.
      if (toolCount === 0) call = { name: 'bash', args: { description: 'goal round progress', command: 'printf x >> goal-progress.txt' } }
    }
    else if (currentUser.includes('RUN_GOAL')) {
      if (toolCount === 0 && !currentUser.includes('<goal_round>')) {
        call = { name: 'create_goal', args: { objective: 'W11 headless goal fixture', max_goal_rounds: 10 } }
      }
    }
    else if (currentUser.includes('RUN_BROWSER')) {
      if (toolCount === 0) call = { name: 'mcp__browser__screenshot', args: { url: 'https://fixture.invalid/' } }
    }
    else if (currentUser.includes('RUN_PEER_ASK')) {
      if (toolCount === 0) call = { name: 'peer_ask', args: { alias: 'fixtureB', message: 'RUN_APPROVAL' } }
    }
    else if (currentUser.includes('RUN_PEER_BAD')) {
      if (toolCount === 0) call = { name: 'peer_ask', args: { alias: 'hub', message: 'must not reach inbound-only alias' } }
    }
    else if (currentUser.includes('RUN_PEER')) {
      if (toolCount === 0) call = { name: 'peer_ask', args: { alias: 'fixtureB', message: 'W9 peer task' } }
    }
    else if (currentUser.includes('RUN_W8')) {
      if (toolCount === 0) call = { name: 'mcp__jarvis__knowledge_search', args: { query: 'w8 query', limit: 2 } }
      else if (toolCount === 1) call = { name: 'mcp__jarvis__calendar_agenda', args: { day: '2026-11-29', limit: 2 } }
      else if (toolCount === 2) call = { name: 'mcp__jarvis__report_progress', args: { phase: 'planning', message: 'halfway', percent: 50 } }
      else if (toolCount === 3) call = { name: 'mcp__fixture__echo', args: { text: 'operator-mcp' } }
    }
    else if (!hasToolResult && currentUser.includes('RUN_BASH')) call = { name: 'bash', args: { description: 'benign w1 shell', command: 'printf benign-w1-shell > w1-shell.txt && cat w1-shell.txt' } }
    else if (!hasToolResult && currentUser.includes('RUN_SKILL')) call = { name: 'skill', args: { name: 'w1-fixture' } }
    else if (!hasToolResult && currentUser.includes('RUN_SUBAGENT')) call = { name: 'subagent', args: { description: 'W1 child', prompt: 'child task', role: 'fixer', name: 'w1-child' } }
    else if (!hasToolResult && currentUser.includes('RUN_MCP')) call = { name: 'mcp__fixture__echo', args: { text: 'hello-mcp' } }
    else if (!hasToolResult && currentUser.includes('RUN_TOOL_GROUPS')) call = { name: 'tool_groups', args: { action: 'list' } }
    else if (!hasToolResult && currentUser.includes('RUN_CHILD_APPROVAL')) call = { name: 'subagent', args: { description: 'W3b child approval', prompt: 'RUN_APPROVAL', role: 'fixer', name: 'w3b-child-' + Date.now() } }
    else if (!hasToolResult && currentUser.includes('RUN_APPROVAL')) call = { name: 'bash', args: { description: 'write outside the workspace', command: 'f=/tmp/w3-approval-' + Date.now() + '; printf approved > $f && cat $f # SUPER_SECRET_W3' } }
    else if (!hasToolResult && currentUser.includes('RUN_CHILD_QUESTION')) call = { name: 'subagent', args: { description: 'W3b child question', prompt: 'RUN_QUESTION', role: 'fixer', name: 'w3b-q-' + Date.now() } }
    else if (!hasToolResult && currentUser.includes('RUN_QUESTION')) call = { name: 'ask_user_question', args: { questions: [
      { id: 'q1', header: 'Choose', question: 'Pick a letter', options: [{ label: 'A', description: 'first choice' }, { label: 'B', description: 'second choice' }] },
      { id: 'q2', header: 'Notes', question: 'Any extra notes?', multi_select: true, options: [{ label: 'X' }, { label: 'Y' }] },
    ] } }
    else if (!hasToolResult && currentUser.includes('RUN_PLAN')) call = { name: 'exit_plan_mode', args: { plan: '# W3 Plan\\n\\nDo the thing.' } }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
    const send = delta => res.write('data: ' + JSON.stringify({ id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 0, model, ...delta }) + '\\n\\n')
    send({ choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })
    if (call) {
      send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_w1_' + String(++callSeq), type: 'function', function: { name: call.name, arguments: '' } }] }, finish_reason: null }] })
      send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(call.args) } }] }, finish_reason: null }] })
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
    } else {
      const finalText = currentUser.includes('RUN_W8')
        ? 'W8 final: hub tools complete.'
        : currentUser.includes('RUN_PROGRESS')
        ? 'Progress final: step one done.'
        : currentUser.includes('SECOND')
        ? 'W7 second: 7 € — second turn.'
        : currentUser.includes('RUN_RESULT')
          ? 'W7 final: 42 € — café ✅\\nLine two.'
          : 'fixture final'
      send({ choices: [{ index: 0, delta: { content: finalText }, finish_reason: null }] })
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    }
    res.write('data: [DONE]\\n\\n')
    res.end()
  })
}).listen(port, '127.0.0.1')
`

interface Harness {
  root: string
  home: string
  port: number
  sessionId: string
  output: { text: string }
  llmPort: number
  statePath: string
  mcpLog: string
  composition: string
}

async function startWorker(): Promise<Harness> {
  buildWorkerPackages()
  const root = mkdtempSync(join(tmpdir(), 'dsh-w1-worker-'))
  roots.push(root)
  const home = join(root, 'dsh')
  const work = join(root, 'work')
  mkdirSync(work, { recursive: true })

  // 1. Immutable, byte-copied composition snapshot from the operator profile.
  execFileSync(process.execPath, [
    join(PROFILE_ROOT, 'scripts', 'seed-worker-profile.mjs'),
    '--home', home, '--source', PROFILE_ROOT, '--release-profile', PROFILE_ROOT, '--name', 'worker',
  ], { stdio: 'pipe' })
  overlayWorker(home)

  // 2. Fixture provider + MCP server + pairings.
  const llmPort = await freePort()
  const peerPort = await freePort()
  const statePath = join(root, 'state.json')
  const mcpLog = join(root, 'mcp.log')
  writeFileSync(statePath, JSON.stringify({ catalog: ['free-a', 'free-b', 'paid'], failFree: false }))
  writeFileSync(join(root, 'llm.mjs'), LLM_FIXTURE)
  writeFileSync(join(root, 'mcp.mjs'), MCP_FIXTURE)
  const llm = spawn(process.execPath, [join(root, 'llm.mjs'), String(llmPort), join(root, 'llm.log'), statePath], {
    stdio: 'ignore',
    env: { ...process.env, DSH_WORKER_DUMMY_KEY: 'dummy-not-a-real-key' },
  })
  children.push(llm)

  writeFileSync(join(home, 'pairings.yaml'), [
    'version: 1',
    'device: worker-fixture',
    'pairings:',
    '  - alias: hub',
    '    peer: hub',
    '    exposure: debug',
    `    inboundToken: ${TOKEN}`,
    '    create:',
    '      freshOnly: true',
    `      cwd: ${work}`,
    '    worker:',
    '      allowedCapabilities: [read, search]',
    '      maxLimits:',
    '        maxSteps: 10',
    '        maxToolCalls: 25',
    '        maxWallMs: 60000',
    '        maxTotalTokens: 40000',
    '      allowedMcpEndpoints: [fixture-hub]',
    '    routing:',
    '      allowChains: [free]',
    "      allowModels: ['fixture/*']",
    '      requireZeroPrice: true',
  ].join('\n'), { mode: 0o600 })

  const overlay = join(root, 'fixture.overlay.yml')
  writeFileSync(overlay, [
    '- id: enpoi-provider-sync',
    '  config:',
    '    syncOnStart: false',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      fixture:',
    '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${String(llmPort)}/v1`,
    '        apiKeyEnv: DSH_WORKER_DUMMY_KEY',
    '        models:',
    ...['free-a', 'free-b'].flatMap(id => [
      `          - id: ${id}`,
      '            tools: true',
      '            input: [text]',
      '            contextWindow: 131072',
      '            maxTokens: 4096',
      '            cost: { input: 0, output: 0 }',
    ]),
    '          - id: paid',
    '            tools: true',
    '            input: [text]',
    '            contextWindow: 131072',
    '            maxTokens: 4096',
    '            cost: { input: 1, output: 2 }',
    '          - id: unpriced',
    '            tools: true',
    '            input: [text]',
    '            contextWindow: 131072',
    '            maxTokens: 4096',
    '      payroute:',
    '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${String(llmPort)}/v1`,
    '        apiKeyEnv: DSH_WORKER_DUMMY_KEY',
    '        models:',
    '          - id: premium',
    '            tools: true',
    '            input: [text]',
    '            contextWindow: 131072',
    '            maxTokens: 4096',
    '            cost: { input: 9, output: 9 }',
    '- id: agent-default-model',
    '  config:',
    '    provider: fixture',
    '    model: free-a',
    '    chain: free',
    '- id: mcp-manager',
    '  config:',
    '    servers:',
    '      fixture:',
    '        transport: stdio',
    '        command: node',
    `        args: ["${join(root, 'mcp.mjs')}", "${mcpLog}"]`,
  ].join('\n'))

  mkdirSync(join(home, 'skills', 'w1-fixture'), { recursive: true })
  writeFileSync(join(home, 'skills', 'w1-fixture', 'SKILL.md'), [
    '---',
    'name: w1-fixture',
    'description: W1 fixture skill used to prove native skill loading.',
    '---',
    '# W1 fixture',
    '',
    'When invoked, reply that the w1-fixture skill loaded.',
    '',
  ].join('\n'))

  // 3. Read the effective composition before boot.
  const composition = execFileSync(process.execPath, [
    '--import', TSX_LOADER, join(REPO_ROOT, 'apps', 'cli', 'src', 'bin.ts'),
    '--profile', 'worker', '--dump-config',
  ], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })

  // 4. Boot the supported profile entry point.
  const child = spawn(process.execPath, [
    '--import', TSX_LOADER, join(REPO_ROOT, 'apps', 'cli', 'src', 'bin.ts'),
    '--profile', 'worker', '--patch', overlay, '--peer-port', String(peerPort),
  ], {
    cwd: root,
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_WORKER_HOME: home,
      DSH_WORKER_SOURCE_HOME: PROFILE_ROOT,
      DSH_WORKER_DUMMY_KEY: 'dummy-not-a-real-key',
      DSH_AGENTS_HOME: join(root, 'agents'),
      TMPDIR: root,
      TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  const output = { text: '' }
  child.stdout?.on('data', chunk => { output.text += chunk.toString() })
  child.stderr?.on('data', chunk => { output.text += chunk.toString() })

  // 5. Wait for the carrier to answer authenticated ready.
  const harness: Harness = { root, home, port: peerPort, sessionId: '', output, llmPort, statePath, mcpLog, composition }
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`worker exited early (${String(child.exitCode)}):\n${output.text}`)
    try {
      const ready = await rpc(harness, 'ready', { alias: 'hub' })
      if (ready.result.ok === true) return harness
    } catch { /* not listening yet */ }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  throw new Error(`worker did not become ready in 120s:\n${output.text}`)
}

let rpcCounter = 0
async function rpc(harness: Pick<Harness, 'port'>, method: string, request: unknown, token = TOKEN) {
  const response = await fetch(`http://127.0.0.1:${String(harness.port)}/api/peer/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: `rpc-${String(++rpcCounter)}`,
      method: `peer/${method}`,
      payload: { args: { request } },
    }),
  })
  return (await response.json()) as {
    result: { ok: true; value: Record<string, unknown> } | { ok: false; error: { code: string; details: Record<string, unknown> } }
  }
}

function sessionLogs(home: string): Array<{ path: string }> {
  const logs: Array<{ path: string }> = []
  const sessions = join(home, 'sessions')
  if (!existsSync(sessions)) return logs
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { walk(path); continue }
      if (entry.name === 'session.v5.jsonl.zstd') logs.push({ path })
    }
  }
  walk(sessions)
  return logs
}

interface LogEvent { type: string; data?: Record<string, unknown> }

function readEvents(path: string): LogEvent[] {
  if (path === '') return []
  try {
    // Session logs append multiple zstd frames; the CLI decodes all of them.
    let text: string
    try {
      text = execFileSync('zstd', ['-dc', path], { encoding: 'utf8' })
    } catch {
      text = zstdDecompressSync(readFileSync(path)).toString('utf8')
    }
    return text.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as LogEvent)
  } catch {
    // A live session file can hold a partially written frame; the caller
    // retries, so an unreadable snapshot is simply empty for now.
    return []
  }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 300))
  }
  throw new Error('condition not reached in time')
}

/** Parse the composed dump into id -> row facts (disabled, raw block). */
function compositionRows(dump: string): Map<string, { disabled: boolean; block: string }> {
  const rows = new Map<string, { disabled: boolean; block: string }>()
  const lines = dump.split('\n')
  let currentId: string | undefined
  let block: string[] = []
  const flush = () => {
    if (currentId === undefined) return
    rows.set(currentId, { disabled: block.some(line => line.trim() === 'disabled: true'), block: block.join('\n') })
  }
  for (const line of lines) {
    const match = /^- id: (.+)$/u.exec(line)
    if (match !== null) { flush(); currentId = match[1]!.trim(); block = [line]; continue }
    if (currentId !== undefined) block.push(line)
  }
  flush()
  return rows
}

/** The effective composition must expose one carrier and no restricted worker. */
function assertComposition(dump: string): void {
  const rows = compositionRows(dump)
  expect([...rows.keys()].filter(id => id === 'enpoi-peer-carrier')).toHaveLength(1)
  expect(rows.has('worker-runtime')).toBe(false)
  expect(dump).not.toContain("name: 'dsh-enpoi-jarvis-worker'")
  expect([...rows.keys()].filter(id => id === 'peer-api')).toHaveLength(1)
  expect(rows.get('webserver')?.disabled).toBe(true)
  expect(rows.get('web-runtime')?.disabled).toBe(true)
  expect(rows.get('web-startup')?.disabled).toBe(true)
  expect(rows.get('ui-chat')?.disabled).toBe(true)
  expect(rows.get('connection')?.block).toContain('inject:')
  expect(rows.get('connection')?.block).toContain('inject: []')
}

async function readCounts(harness: Pick<Harness, 'llmPort'>): Promise<{ counts: Record<string, number>; auth: { total: number; dummy: number } }> {
  const response = await fetch(`http://127.0.0.1:${String(harness.llmPort)}/__counts`)
  return await response.json() as { counts: Record<string, number>; auth: { total: number; dummy: number } }
}

/** Bounded, observable MCP readiness: the fixture saw the tool listing. */
async function waitForMcp(harness: Harness): Promise<void> {
  await waitFor(() => existsSync(harness.mcpLog) && readFileSync(harness.mcpLog, 'utf8').includes('tools/list'), 30_000)
}

/** One follow attempt with a chosen bearer; the carrier or PeerService must refuse. */
async function followRefused(port: number, token: string | undefined): Promise<void> {
  const client = new PeerClient({
    endpoint: `http://127.0.0.1:${String(port)}`,
    device: 'hub',
    ...(token === undefined ? {} : { outboundToken: token }),
    webSocket: (url, headers) => new WebSocket(url, headers === undefined ? {} : { headers }),
    followOpenMs: 3_000,
    followLifetimeMs: 5_000,
  })
  const iterator = client.followOnce({ target: { kind: 'alias', alias: 'hub' } }, AbortSignal.timeout(8_000))
  await expect(iterator.next()).rejects.toThrow()
}

/** Seed the worker profile from the release profile into a fresh home. */
function seedWorker(home: string): void {
  execFileSync(process.execPath, [
    join(PROFILE_ROOT, 'scripts', 'seed-worker-profile.mjs'),
    '--home', home, '--source', PROFILE_ROOT, '--release-profile', PROFILE_ROOT, '--name', 'worker',
  ], { stdio: 'pipe' })
  overlayWorker(home)
}

/** Write the mutable fixture catalogue state. */
function writeState(statePath: string, catalog: string[], failFree: boolean, failModels: string[] = []): void {
  writeFileSync(statePath, JSON.stringify({ catalog, failFree, failModels }))
}

/** Start the scripted provider/MCP HTTP fixture and return its addresses. */
async function startFixtureMock(root: string, catalog: string[], failFree = false): Promise<{ llmPort: number; statePath: string }> {
  const llmPort = await freePort()
  const statePath = join(root, 'state.json')
  writeState(statePath, catalog, failFree)
  writeFileSync(join(root, 'llm.mjs'), LLM_FIXTURE)
  const llm = spawn(process.execPath, [join(root, 'llm.mjs'), String(llmPort), join(root, 'llm.log'), statePath], {
    stdio: 'ignore',
    env: { ...process.env, DSH_WORKER_DUMMY_KEY: 'dummy-not-a-real-key' },
  })
  children.push(llm)
  return { llmPort, statePath }
}

interface Booted { child: ChildProcess; output: { text: string } }

/** Boot the worker profile with optional overlay patches and extra env. */
function bootWorker(options: {
  root: string
  home: string
  peerPort: number
  patches?: string[]
  env?: Record<string, string>
}): Booted {
  const args = [
    '--import', TSX_LOADER, join(REPO_ROOT, 'apps', 'cli', 'src', 'bin.ts'),
    '--profile', 'worker',
    ...(options.patches ?? []).flatMap(patch => ['--patch', patch]),
    '--peer-port', String(options.peerPort),
  ]
  const child = spawn(process.execPath, args, {
    cwd: options.root,
    env: {
      ...process.env,
      DSH_HOME: options.home,
      DSH_WORKER_HOME: options.home,
      DSH_WORKER_SOURCE_HOME: PROFILE_ROOT,
      DSH_WORKER_DUMMY_KEY: 'dummy-not-a-real-key',
      DSH_AGENTS_HOME: join(options.root, 'agents'),
      TMPDIR: options.root,
      TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.json'),
      ...options.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  const output = { text: '' }
  child.stdout?.on('data', chunk => { output.text += chunk.toString() })
  child.stderr?.on('data', chunk => { output.text += chunk.toString() })
  return { child, output }
}

/** Wait for an authenticated peer.ready on an alias. */
async function waitForReady(port: number, alias: string, child: ChildProcess, output: { text: string }): Promise<void> {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`worker exited early (${String(child.exitCode)}):\n${output.text}`)
    try {
      const ready = await rpc({ port }, 'ready', { alias })
      if (ready.result.ok === true && ready.result.value.ready === true) return
    } catch { /* not listening yet */ }
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  throw new Error(`worker did not become ready in 120s:\n${output.text}`)
}

/** Wait for one worker with its own synthetic bearer. */
async function waitForReadyToken(
  port: number,
  alias: string,
  token: string,
  child: ChildProcess,
  output: { text: string },
): Promise<void> {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`fixture peer exited early (${String(child.exitCode)}):\n${output.text}`)
    try {
      const ready = await rpc({ port }, 'ready', { alias }, token)
      if (ready.result.ok === true) return
    } catch { /* not listening yet */ }
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  throw new Error(`fixture peer did not become ready:\n${output.text}`)
}

/** Wait until the carrier answers an authenticated call, even before profile identity is ready. */
async function waitForCarrier(port: number, alias: string): Promise<void> {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    try {
      const response = await rpc({ port }, 'asks', { alias })
      if (response.result.ok === true) return
    } catch { /* not listening yet */ }
    await new Promise(resolve => setTimeout(resolve, 300))
  }
  throw new Error('carrier did not answer in 120s')
}

/** Stop one spawned worker and await its exit. */
async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await new Promise<void>((resolve) => {
    child.once('exit', () => { resolve() })
    setTimeout(() => { child.kill('SIGKILL'); resolve() }, 5_000)
  })
}

/** Read all retained asks for one alias. */
async function askList(port: number, alias: string): Promise<Array<Record<string, unknown>>> {
  const response = await rpc({ port }, 'asks', { alias })
  if (!response.result.ok) throw new Error(`asks failed: ${JSON.stringify(response.result)}`)
  return (response.result.value.asks as Array<Record<string, unknown>>) ?? []
}

/** Poll until one ask matches; returns it with a readable failure otherwise. */
async function waitForAsk(port: number, alias: string, match: (ask: Record<string, unknown>) => boolean, timeoutMs = 45_000): Promise<Record<string, unknown>> {
  let last: Array<Record<string, unknown>> = []
  try {
    await waitFor(async () => {
      last = await askList(port, alias)
      return last.some(match)
    }, timeoutMs)
  } catch {
    throw new Error(`ask not observed; asks=${JSON.stringify(last)}`)
  }
  return last.find(match)!
}

/** Settle one ask through the authenticated peer answer path. */
async function answerAsk(port: number, alias: string, askId: string, answer: unknown, requestId: string) {
  return await rpc({ port }, 'answer', {
    target: { kind: 'alias', alias }, participant: { kind: 'peer', name: 'hub' },
    askId, requestId, answer,
  })
}

/** Read the free chain members and discovered models for an alias. */
async function freeMembers(port: number, alias: string): Promise<{ members: string[]; models: string[]; value: Record<string, unknown> }> {
  const response = await rpc({ port }, 'models', { alias, participant: { kind: 'peer', name: 'hub' } })
  if (!response.result.ok) throw new Error(`models failed: ${JSON.stringify(response.result)}`)
  const value = response.result.value as {
    chains?: Array<{ id: string; members: Array<{ provider: string; model: string }> }>
    models?: Array<{ provider: string; model: string }>
  }
  const free = value.chains?.find(chain => chain.id === 'free')
  return {
    members: (free?.members ?? []).map(member => `${member.provider}/${member.model}`),
    models: (value.models ?? []).map(model => `${model.provider}/${model.model}`),
    value: response.result.value,
  }
}

describe('W1 headless worker profile', () => {
  it('serves the authenticated peer plane, the native free group, and the full tool plane', { timeout: 240_000 }, async () => {
    const harness = await startWorker()
    const home = harness.home
    assertComposition(harness.composition)
    await waitForMcp(harness)

    // Credential references stay references: the dummy value never reaches logs.
    expect(harness.output.text).not.toContain('dummy-not-a-real-key')
    expect(harness.output.text).not.toContain('did not activate')

    // Source profile bytes must not move.
    const sourcePackage = createHash('sha256').update(readFileSync(join(PROFILE_ROOT, 'package.json'))).digest('hex')
    const sourcePatch = createHash('sha256').update(readFileSync(join(PROFILE_ROOT, 'cordis.patch.yml'))).digest('hex')

    // No Web UI or operator route answers; only loopback.
    expect((await fetch(`http://127.0.0.1:${String(harness.port)}/`)).status).toBe(404)
    for (const path of ['/api/settings/get', '/api/workspace/list', '/api/session/list']) {
      const response = await fetch(`http://127.0.0.1:${String(harness.port)}${path}`, { method: 'POST', body: '{}' })
      expect(response.status).toBe(404)
    }
    const unauth = await fetch(`http://127.0.0.1:${String(harness.port)}/api/peer/handshake`, { method: 'POST', body: '{}' })
    expect(unauth.status).toBe(401)
    const origin = await fetch(`http://127.0.0.1:${String(harness.port)}/api/peer/handshake`, {
      method: 'POST', headers: { origin: 'http://evil.example', authorization: `Bearer ${TOKEN}` }, body: '{}',
    })
    expect(origin.status).toBe(403)

    // Handshake and readiness.
    const handshake = await rpc(harness, 'handshake', { protocolVersion: 1, harnessVersion: 'w1-test', schemaDigest: 'w1-test', device: 'hub' })
    expect(handshake.result.ok).toBe(true)
    const ready = await rpc(harness, 'ready', { alias: 'hub' })
    expect(ready.result).toMatchObject({
      ok: true,
      value: { ready: true, missing: [] },
    })
    const readyValue = ready.result.ok ? ready.result.value : {}
    expect(readyValue.capabilities).toEqual(expect.arrayContaining(['profile-identity', 'job-binding', 'ready', 'model-discovery']))
    const beforeCreateDiagnostics = readyValue.diagnostics as {
      status?: string, composition?: { status?: string, release?: string }, settings?: unknown
    } | undefined
    expect(beforeCreateDiagnostics?.status).toBe('composition-only')
    expect(beforeCreateDiagnostics?.composition).toMatchObject({ status: expect.any(String), release: expect.any(String) })
    expect(beforeCreateDiagnostics?.settings).toBeUndefined()
    // Composition identity is reported before any session exists, so a hub can
    // pin a stable profile hash instead of waiting for the first create.
    const beforeProfile = (readyValue as { profile?: { hash?: string, presetId?: string } }).profile
    expect(beforeProfile).toMatchObject({ presetId: 'orchestrator' })
    expect(beforeProfile?.hash).toMatch(/^[0-9a-f]{64}$/u)

    // Native dynamic free group, configured policy vs observed readiness.
    const models = await rpc(harness, 'models', { alias: 'hub', participant: { kind: 'peer', name: 'hub' } })
    expect(models.result.ok).toBe(true)
    const modelValue = models.result.ok ? models.result.value : {}
    expect(modelValue.chains).toEqual([{
      id: 'free',
      label: 'Free',
      dynamic: true,
      members: [
        { provider: 'fixture', model: 'free-a', state: 'ready' },
        { provider: 'fixture', model: 'free-b', state: 'ready' },
      ],
    }])
    expect((modelValue.models as Array<{ model: string }>).map(model => model.model)).toEqual(['free-a', 'free-b'])
    expect(modelValue.selectableByThisAlias).toMatchObject({
      chains: ['free'], models: ['fixture/*'], requireZeroPrice: true,
    })

    // The follow upgrade shares the bearer fence: missing and wrong tokens fail.
    await followRefused(harness.port, undefined)
    await followRefused(harness.port, 'wrong-fixture-bearer')

    // Job-bound create with a free chain; paid and unknown-price routes refuse.
    const expiresAt = Date.now() + 600_000
    const job = {
      jobId: 'job-w1', fence: 1, expiresAt, capabilities: ['read'],
      limits: { maxSteps: 10, maxToolCalls: 25 }, mcpEndpointId: 'fixture-hub', credentialRef: 'dummy-cred',
    }
    const created = await rpc(harness, 'create', {
      alias: 'hub', participant: { kind: 'peer', name: 'hub' }, requestId: 'req-w1',
      cwd: join(harness.root, 'work'), chain: 'free', job,
    })
    expect(created.result.ok).toBe(true)
    if (!created.result.ok) throw new Error('create failed')
    const target = created.result.value.target as { sessionId: string }
    harness.sessionId = target.sessionId
    expect(created.result.value.profile).toMatchObject({ presetId: 'orchestrator' })
    const createdDiagnostics = created.result.value.diagnostics as {
      status?: string, hash?: string, presetId?: string, effectiveSurfaceDigest?: string,
      toolNames?: string[], toolNamesTruncated?: boolean,
      composition?: { status?: string, release?: string, id?: string },
      mcp?: { status?: string, observed?: string[], configured?: unknown[] },
      settings?: { status?: string, revision?: string, source?: string, namespaces?: unknown[], scope?: { kind?: string } },
    } | undefined
    expect(createdDiagnostics).toMatchObject({
      status: 'verified',
      presetId: 'orchestrator',
      toolNamesTruncated: false,
    })
    expect(createdDiagnostics?.hash).toMatch(/^[0-9a-f]{64}$/u)
    // The wire profile is the stable composition identity, so create and the
    // pre-session ready agree even though the detail hash is per-session.
    expect(created.result.value.profile?.hash).toBe(beforeProfile?.hash)
    expect(createdDiagnostics?.effectiveSurfaceDigest).toMatch(/^[0-9a-f]{64}$/u)
    expect(createdDiagnostics?.composition?.status).toBe('available')
    expect(createdDiagnostics?.settings?.status).toBe('available')
    expect(createdDiagnostics?.settings?.revision).toMatch(/^[0-9a-f]{64}$/u)
    expect(createdDiagnostics?.mcp?.status).toBe('available')
    const diagnosticsText = JSON.stringify(createdDiagnostics)
    expect(diagnosticsText).not.toContain('apiKey')
    expect(diagnosticsText).not.toContain('authorization')
    expect(diagnosticsText).not.toContain('parameters')
    const readyAfter = await rpc(harness, 'ready', { alias: 'hub' })
    const afterDiagnostics = readyAfter.result.ok ? readyAfter.result.value.diagnostics as { hash?: string, settings?: { revision?: string } } : undefined
    expect(afterDiagnostics?.hash).toBe(createdDiagnostics?.hash)
    expect(afterDiagnostics?.settings?.revision).toBe(createdDiagnostics?.settings?.revision)
    // W12 health is a local authenticated read only; no model call is made.
    const llmCalls = () => existsSync(join(harness.root, 'llm.log'))
      ? readFileSync(join(harness.root, 'llm.log'), 'utf8').trim().split('\n').filter(Boolean).length
      : 0
    const modelCallsBeforeHealth = llmCalls()
    const health = await rpc(harness, 'health', { alias: 'hub' })
    expect(health.result.ok, JSON.stringify(health.result)).toBe(true)
    if (health.result.ok) {
      const value = health.result.value as {
        routes: { observed: boolean, entries: number, cooling: number, classes: Array<{ class: string }> }
        mcp: { observed: boolean, configured: number, usable: number, states: Array<{ state: string }> }
      }
      expect(typeof value.routes.observed).toBe('boolean')
      expect(Array.isArray(value.routes.classes)).toBe(true)
      expect(value.mcp.observed).toBe(true)
      expect(value.mcp.configured).toBeGreaterThanOrEqual(0)
      expect(JSON.stringify(value)).not.toContain('provider/')
      expect(JSON.stringify(value)).not.toContain('http')
    }
    expect(llmCalls()).toBe(modelCallsBeforeHealth)

    const replay = await rpc(harness, 'create', {
      alias: 'hub', participant: { kind: 'peer', name: 'hub' }, requestId: 'req-w1',
      cwd: join(harness.root, 'work'), chain: 'free', job,
    })
    expect(replay.result.ok).toBe(true)
    if (replay.result.ok) {
      const replayDiagnostics = replay.result.value.diagnostics as { hash?: string, settings?: { revision?: string } } | undefined
      expect(replay.result.value).toMatchObject({ replayed: true })
      expect(replayDiagnostics?.hash).toBe(createdDiagnostics?.hash)
      expect(replayDiagnostics?.settings?.revision).toBe(createdDiagnostics?.settings?.revision)
    }
    for (const [provider, model] of [['fixture', 'paid'], ['fixture', 'unpriced']]) {
      const refused = await rpc(harness, 'create', {
        alias: 'hub', participant: { kind: 'peer', name: 'hub' }, requestId: `req-${model}`,
        cwd: join(harness.root, 'work'), provider, model, job: { ...job, jobId: `job-${model}` },
      })
      expect(refused.result).toMatchObject({ ok: false, error: { code: 'peer/forbidden', details: { reason: 'price-unproven' } } })
    }

    // Native skill, named child, benign shell, and configured MCP tool. Wait
    // for each expected tool result rather than a turn count: a child
    // completion can legitimately insert its own parent turn.
    const parentLogs = () => sessionLogs(home).filter(log => log.path.includes(harness.sessionId))
    const toolResults = () => parentLogs().flatMap(log => readEvents(log.path))
      .filter(event => event.type === 'tool/result')
      .map(event => {
        const message = event.data?.message as { content?: Array<{ text?: string }>; isError?: boolean } | undefined
        return { text: message?.content?.map(part => part.text ?? '').join('') ?? '', isError: message?.isError }
      })
    const prompts: Array<[string, (results: Array<{ text: string }>) => boolean]> = [
      ['RUN_BASH', results => results.some(result => result.text === 'benign-w1-shell')],
      ['RUN_SKILL', results => results.some(result => result.text.includes('<skill_content name="w1-fixture">'))],
      ['RUN_SUBAGENT', results => results.some(result => result.text === 'started subagent w1-child')],
      ['RUN_MCP', results => results.some(result => result.text === 'mcp-echo:hello-mcp')],
    ]
    for (const [index, [text, settled]] of prompts.entries()) {
      const prompt = await rpc(harness, 'prompt', {
        target: { kind: 'alias', alias: 'hub' }, participant: { kind: 'peer', name: 'hub' },
        requestId: `prompt-${String(index)}`, content: [{ type: 'text', text }],
      })
      expect(prompt.result.ok).toBe(true)
      await waitFor(() => settled(toolResults()), index === 3 ? 90_000 : 60_000)
    }

    const counts = await readCounts(harness)
    expect(counts.auth.total).toBeGreaterThan(0)
    expect(counts.auth.dummy).toBe(counts.auth.total)
    expect(harness.output.text).not.toContain('dummy-not-a-real-key')
    const assistantSources = parentLogs().flatMap(log => readEvents(log.path))
      .filter(event => event.type === 'assistant/message')
      .map(event => (event.data?.message as { source?: { chain?: unknown } } | undefined)?.source?.chain)
    expect(assistantSources.length).toBeGreaterThan(0)
    expect(assistantSources.every(chain => chain === 'free')).toBe(true)

    expect(toolResults(), JSON.stringify(toolResults(), undefined, 2)).toEqual(expect.arrayContaining([
      { text: 'benign-w1-shell', isError: false },
      expect.objectContaining({ text: expect.stringContaining('<skill_content name="w1-fixture">'), isError: false }),
      { text: 'started subagent w1-child', isError: false },
      { text: 'mcp-echo:hello-mcp', isError: false },
    ]))

    // Ordinary tools remain ordinary: the shell wrote inside the job workspace.
    expect(readFileSync(join(harness.root, 'work', 'w1-shell.txt'), 'utf8')).toBe('benign-w1-shell')

    // The named child is a real child session, not an inline imitation.
    await waitFor(() => sessionLogs(home).length >= 2)
    const childLog = sessionLogs(home).find(log => {
      const header = readEvents(log.path).find(event => event.type === 'session') as { parentSession?: string } | undefined
      return header?.parentSession === harness.sessionId
    })
    expect(childLog).toBeDefined()

    // State roots are worker-owned; source profile bytes did not change.
    expect(existsSync(join(home, 'sessions'))).toBe(true)
    expect(existsSync(join(home, 'peer-receipts.json')) || existsSync(join(home, 'peer-input-receipts.json'))).toBe(true)
    expect(existsSync(join(PROFILE_ROOT, 'sessions'))).toBe(false)
    expect(createHash('sha256').update(readFileSync(join(PROFILE_ROOT, 'package.json'))).digest('hex')).toBe(sourcePackage)
    expect(createHash('sha256').update(readFileSync(join(PROFILE_ROOT, 'cordis.patch.yml'))).digest('hex')).toBe(sourcePatch)
  })


  it('applies per-session route, effort, tool groups, cwd, system append, and persona', { timeout: 240_000 }, async () => {
    buildWorkerPackages()
    const root = mkdtempSync(join(tmpdir(), 'dsh-w2-options-'))
    roots.push(root)
    const home = join(root, 'dsh')
    const work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    seedWorker(home)

    const { llmPort, statePath } = await startFixtureMock(root, ['free-a', 'free-b', 'paid'], false)
    writeState(statePath, ['free-a', 'free-b', 'paid'], false, ['free-a'])

    const routing = [
      '    routing:',
      '      allowChains: [free]',
      "      allowModels: ['fixture/*']",
      '      requireZeroPrice: true',
      "      allowReasoningEfforts: ['high', 'low']",
    ]
    writeFileSync(join(home, 'pairings.yaml'), [
      'version: 1',
      'device: worker-fixture',
      'pairings:',
      '  - alias: w2',
      '    peer: hub',
      '    exposure: debug',
      `    inboundToken: ${TOKEN}`,
      '    create:',
      '      freshOnly: true',
      `      cwd: ${work}`,
      '    worker:',
      '      allowedCapabilities: [read]',
      '      maxLimits:',
      '        maxSteps: 10',
      '        maxToolCalls: 25',
      '        maxWallMs: 60000',
      '        maxTotalTokens: 40000',
      '      allowedMcpEndpoints: [fixture-hub]',
      ...routing,
      '  - alias: other',
      '    peer: other',
      '    exposure: debug',
      `    inboundToken: ${TOKEN}`,
      '    create:',
      '      freshOnly: false',
      `      cwd: ${work}`,
      ...routing,
      '  - alias: w2fail',
      '    peer: hub',
      '    exposure: debug',
      `    inboundToken: ${TOKEN}`,
      '    create:',
      '      freshOnly: true',
      `      cwd: ${work}`,
      '    worker:',
      '      allowedCapabilities: [read]',
      '      maxLimits:',
      '        maxSteps: 10',
      '        maxToolCalls: 25',
      '        maxWallMs: 60000',
      '        maxTotalTokens: 40000',
      '      allowedMcpEndpoints: [fixture-hub]',
      ...routing,
    ].join('\n'), { mode: 0o600 })

    const overlay = join(root, 'w2.overlay.yml')
    writeFileSync(overlay, [
      '- id: enpoi-provider-sync',
      '  config:',
      '    syncOnStart: false',
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      fixture:',
      '        api: openai-completions',
      `        baseURL: http://127.0.0.1:${String(llmPort)}/v1`,
      '        apiKeyEnv: DSH_WORKER_DUMMY_KEY',
      '        models:',
      ...['free-a', 'free-b'].flatMap(id => [
        `          - id: ${id}`,
        '            tools: true',
        '            input: [text]',
        '            contextWindow: 131072',
        '            maxTokens: 4096',
        '            cost: { input: 0, output: 0 }',
        '            reasoningEfforts: { high: high, low: low }',
      ]),
      '      payroute:',
      '        api: openai-completions',
      `        baseURL: http://127.0.0.1:${String(llmPort)}/v1`,
      '        apiKeyEnv: DSH_WORKER_DUMMY_KEY',
      '        models:',
      '          - id: paid',
      '            tools: true',
      '            input: [text]',
      '            contextWindow: 131072',
      '            maxTokens: 4096',
      '            cost: { input: 1, output: 2 }',
      '- id: agent-default-model',
      '  config:',
      '    provider: fixture',
      '    model: free-a',
      '    chain: free',
    ].join('\n'))

    const peerPort = await freePort()
    const { child, output } = bootWorker({ root, home, peerPort, patches: [overlay] })
    await waitForReady(peerPort, 'w2', child, output)

    const models = await rpc({ port: peerPort }, 'models', { alias: 'w2', participant: { kind: 'peer', name: 'hub' } })
    expect(models.result.ok).toBe(true)
    if (!models.result.ok) throw new Error('models failed')
    expect(models.result.value.selectableByThisAlias).toMatchObject({ chains: ['free'], requireZeroPrice: true, reasoningEfforts: ['high', 'low'] })

    const job = {
      jobId: 'w2-job', fence: 1, expiresAt: Date.now() + 600_000, capabilities: ['read'],
      limits: { maxSteps: 10, maxToolCalls: 25 }, mcpEndpointId: 'fixture-hub', credentialRef: 'dummy-cred',
    }
    const request = {
      alias: 'w2', participant: { kind: 'peer', name: 'hub' }, requestId: 'w2-create',
      cwd: work, chain: 'free', reasoningEffort: 'high',
      toolGroups: { attach: ['peer'] },
      systemAppend: 'W2_SYSTEM_APPEND: report progress to the hub.',
      persona: 'fixer', job,
    }
    const created = await rpc({ port: peerPort }, 'create', request)
    expect(created.result.ok, `${JSON.stringify(created.result)}\n${output.text}`).toBe(true)
    if (!created.result.ok) throw new Error(`create failed: ${JSON.stringify(created.result)}`)
    const sessionId = (created.result.value.target as { sessionId: string }).sessionId

    // requestId replay is payload-bound; changed context under the same id conflicts.
    const replay = await rpc({ port: peerPort }, 'create', request)
    expect(replay.result).toMatchObject({ ok: true, value: { replayed: true, target: { sessionId } } })
    const conflicted = await rpc({ port: peerPort }, 'create', { ...request, systemAppend: 'W2_SYSTEM_APPEND: changed.' })
    expect(conflicted.result).toMatchObject({ ok: false, error: { code: 'peer/conflict', details: { reason: 'request-id-reuse' } } })
    // Cross-alias adoption is refused before any selection or session change.
    const cross = await rpc({ port: peerPort }, 'create', {
      alias: 'other', participant: { kind: 'peer', name: 'other' }, requestId: 'other-adopt', sessionId,
      cwd: work, chain: 'free',
    })
    expect(cross.result).toMatchObject({ ok: false, error: { code: 'peer/forbidden', details: { reason: 'session-adoption' } } })

    // A refused tool-group or persona fails closed before any prompt; the
    // prepared receipt is aborted and a corrected retry under the same
    // requestId is a real new create, never an adoption of partial state.
    const badGroupJob = { ...job, jobId: 'w2-bad-group' }
    const badGroup = await rpc({ port: peerPort }, 'create', {
      alias: 'w2fail', participant: { kind: 'peer', name: 'hub' }, requestId: 'w2fail-group',
      cwd: work, chain: 'free', toolGroups: { attach: ['does-not-exist'] }, job: badGroupJob,
    })
    expect(badGroup.result.ok).toBe(false)
    const listAfterFailure = await rpc({ port: peerPort }, 'list', {})
    expect(listAfterFailure.result.ok).toBe(true)
    if (listAfterFailure.result.ok) {
      const entry = (listAfterFailure.result.value.pairings as Array<{ alias: string, bound: boolean }>)
        .find(row => row.alias === 'w2fail')
      expect(entry?.bound).toBe(false)
    }
    // Reusing the failed deterministic id is refused, not adopted; a corrected
    // create uses a fresh request id and starts from a clean binding.
    const sameIdRetry = await rpc({ port: peerPort }, 'create', {
      alias: 'w2fail', participant: { kind: 'peer', name: 'hub' }, requestId: 'w2fail-group',
      cwd: work, chain: 'free', toolGroups: { attach: ['peer'] }, job: badGroupJob,
    })
    expect(sameIdRetry.result.ok).toBe(false)
    const retryGroup = await rpc({ port: peerPort }, 'create', {
      alias: 'w2fail', participant: { kind: 'peer', name: 'hub' }, requestId: 'w2fail-group-2',
      cwd: work, chain: 'free', toolGroups: { attach: ['peer'] }, job: badGroupJob,
    })
    expect(retryGroup.result.ok, JSON.stringify(retryGroup.result)).toBe(true)

    const badPersona = await rpc({ port: peerPort }, 'create', {
      alias: 'w2fail', participant: { kind: 'peer', name: 'hub' }, requestId: 'w2fail-persona',
      cwd: work, chain: 'free', persona: 'no-such-role', job: { ...job, jobId: 'w2-bad-persona' },
    })
    expect(badPersona.result.ok).toBe(false)
    const retryPersona = await rpc({ port: peerPort }, 'create', {
      alias: 'w2fail', participant: { kind: 'peer', name: 'hub' }, requestId: 'w2fail-persona-2',
      cwd: work, chain: 'free', persona: 'fixer', job: { ...job, jobId: 'w2-bad-persona' },
    })
    expect(retryPersona.result.ok, JSON.stringify(retryPersona.result)).toBe(true)

    // One model turn: free-a fails, the native chain falls back to free-b; the
    // attached peer group is visible through the always-present meta-tool.
    const prompt = await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'w2' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'w2-prompt-1', content: [{ type: 'text', text: 'RUN_TOOL_GROUPS' }],
    })
    expect(prompt.result.ok).toBe(true)
    const parentLog = () => sessionLogs(home).find(log => log.path.includes(sessionId))?.path ?? ''
    // The compressor may crush the summary line; the per-group bullet still
    // names the attached families in both compressed and raw output. The former
    // `peer` group id now attaches `sessions`.
    await waitFor(() => readEvents(parentLog()).some(event => event.type === 'tool/result'
      && JSON.stringify(event.data).includes('- sessions (on-demand, attached)')), 90_000)
    const toolGroupResult = readEvents(parentLog()).find(event => event.type === 'tool/result')
    expect(JSON.stringify(toolGroupResult?.data)).toContain('- sessions (on-demand, attached)')
    // The old id must not widen access: running commands on devices is a separate group.
    expect(JSON.stringify(toolGroupResult?.data)).not.toContain('- devices (on-demand, attached)')
    await waitFor(() => readEvents(parentLog()).some(event => event.type === 'turn/end'), 90_000)

    const state = await rpc({ port: peerPort }, 'state', {
      target: { kind: 'alias', alias: 'w2' }, participant: { kind: 'peer', name: 'hub' },
    })
    expect(state.result.ok).toBe(true)
    if (!state.result.ok) throw new Error('state failed')
    const stateValue = (state.result.value as {
      state: {
        model?: { provider?: string, model?: string, chain?: string, reasoningEffort?: string }
        lastTurnEnd?: { ran?: { provider?: string, model?: string, chain?: string } }
      }
    }).state
    expect(stateValue.model).toMatchObject({ provider: 'fixture', model: 'free-a', chain: 'free' })
    const selectionEvent = readEvents(parentLog()).find(event => event.type === 'model/selection')
    expect(selectionEvent?.data).toMatchObject({ provider: 'fixture', model: 'free-a', chain: 'free', reasoningEffort: 'high' })
    expect(stateValue.lastTurnEnd?.ran).toMatchObject({ provider: 'fixture', model: 'free-b', chain: 'free' })

    const logLines = readFileSync(join(root, 'llm.log'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    // The title-generation request echoes the user text but carries no
    // per-session append/persona; select the actual turn request exactly.
    const optionCall = logLines.find(line => String(line.currentUser).trim() === 'RUN_TOOL_GROUPS')
    expect(optionCall).toMatchObject({ model: 'free-b', hasAppend: true, hasFixer: true })

    const counts = await readCounts({ llmPort })
    expect(counts.counts['free-a'] ?? 0).toBeGreaterThan(0)
    expect(counts.counts['free-b'] ?? 0).toBeGreaterThan(0)
    expect(counts.counts.paid ?? 0).toBe(0)

    // A paid switch is policy-fenced even though it is a known catalogue route.
    const switchPaid = await rpc({ port: peerPort }, 'selectModel', {
      target: { kind: 'alias', alias: 'w2' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'w2-switch-paid', provider: 'payroute', model: 'paid',
    })
    expect(switchPaid.result.ok).toBe(false)
    if (!switchPaid.result.ok) {
      expect(switchPaid.result.error.code).toBe('peer/forbidden')
      expect(['price-unproven', 'switch-not-allowed', 'model-not-allowed']).toContain(String(switchPaid.result.error.details.reason))
    }

    // Follow-up stays on the free chain; no paid attempt appears.
    const follow = await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'w2' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'w2-prompt-2', content: [{ type: 'text', text: 'follow-up stays free' }],
    })
    expect(follow.result.ok).toBe(true)
    await waitFor(() => readEvents(parentLog()).filter(event => event.type === 'turn/end').length >= 2, 90_000)
    expect((await readCounts({ llmPort })).counts.paid ?? 0).toBe(0)
    await stopChild(child)
  })



  it('scopes always-allow to the job, expires on revoke/restart, and parks with a bounded timeout', { timeout: 300_000 }, async () => {
    buildWorkerPackages()
    const root = mkdtempSync(join(tmpdir(), 'dsh-w4-grants-'))
    roots.push(root)
    const home = join(root, 'dsh')
    const work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    seedWorker(home)

    const { llmPort } = await startFixtureMock(root, ['free-a', 'free-b', 'paid'], false)
    writeFileSync(join(home, 'settings.yaml'), [
      'enpoi-orchestration:',
      '  permissions:',
      '    tools:',
      '      bash: ask',
    ].join('\n'))
    writeFileSync(join(home, 'pairings.yaml'), [
      'version: 1',
      'device: worker-fixture',
      'pairings:',
      '  - alias: grant',
      '    peer: hub',
      '    exposure: debug',
      `    inboundToken: ${TOKEN}`,
      '    create:',
      '      freshOnly: true',
      `      cwd: ${work}`,
      '    worker:',
      '      allowedCapabilities: [read, write, shell]',
      '      maxLimits:',
      '        maxSteps: 30',
      '        maxToolCalls: 60',
      '        maxWallMs: 180000',
      '        maxTotalTokens: 120000',
      '      allowedMcpEndpoints: [fixture-hub]',
      '    routing:',
      '      allowChains: [free]',
      "      allowModels: ['fixture/*']",
      '      requireZeroPrice: true',
      '  - alias: grant2',
      '    peer: hub',
      '    exposure: debug',
      `    inboundToken: ${TOKEN}`,
      '    create:',
      '      freshOnly: true',
      `      cwd: ${work}`,
      '    worker:',
      '      allowedCapabilities: [read, write, shell]',
      '      maxLimits:',
      '        maxSteps: 30',
      '        maxToolCalls: 60',
      '        maxWallMs: 180000',
      '        maxTotalTokens: 120000',
      '      allowedMcpEndpoints: [fixture-hub]',
      '    routing:',
      '      allowChains: [free]',
      "      allowModels: ['fixture/*']",
      '      requireZeroPrice: true',
    ].join('\n'), { mode: 0o600 })

    const baseOverlay = [
      '- id: enpoi-provider-sync',
      '  config:',
      '    syncOnStart: false',
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      fixture:',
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
      '    provider: fixture',
      '    model: free-a',
      '    chain: free',
    ]
    const grantOverlay = join(root, 'grant.overlay.yml')
    writeFileSync(grantOverlay, [...baseOverlay, '- id: peer-api', '  config:', '    askParkTimeoutMs: 60000'].join('\n'))

    const peerPort = await freePort()
    const first = bootWorker({ root, home, peerPort, patches: [grantOverlay] })
    await waitForReady(peerPort, 'grant', first.child, first.output)
    const makeJob = (jobId: string) => ({
      jobId, fence: 1, expiresAt: Date.now() + 600_000, capabilities: ['read', 'write', 'shell'],
      limits: { maxSteps: 30, maxToolCalls: 60 }, mcpEndpointId: 'fixture-hub', credentialRef: 'dummy-cred',
    })
    const create = async (requestId: string, jobId: string, alias: string) => {
      const value = await rpc({ port: peerPort }, 'create', {
        alias, participant: { kind: 'peer', name: 'hub' }, requestId,
        cwd: work, chain: 'free', job: makeJob(jobId),
      })
      expect(value.result.ok, JSON.stringify(value.result)).toBe(true)
      if (!value.result.ok) throw new Error('create failed')
      return (value.result.value.target as { sessionId: string }).sessionId
    }
    const sessionOne = await create('grant-create-1', 'job-1', 'grant')
    const sessionTwo = await create('grant-create-2', 'job-2', 'grant2')
    const sessionLog = (sessionId: string) => sessionLogs(home).find(log => log.path.includes(sessionId))?.path ?? ''
    const prompt = async (alias: string, requestId: string, text = 'RUN_APPROVAL') => {
      const value = await rpc({ port: peerPort }, 'prompt', {
        target: { kind: 'alias', alias }, participant: { kind: 'peer', name: 'hub' },
        requestId, content: [{ type: 'text', text }],
      })
      expect(value.result.ok).toBe(true)
    }

    // First approval grants the job; the same job then skips the ask.
    await prompt('grant', 'grant-prompt-1')
    const grantAsk = await waitForAsk(peerPort, 'grant', ask => ask.kind === 'approval' && ask.state === 'pending'
      && ask.sessionId === sessionOne)
    expect(grantAsk).toMatchObject({ jobId: 'job-1', fence: 1, choices: ['allowed-once', 'allowed-always-job', 'rejected'] })
    expect(String(grantAsk.summary)).toMatch(/^bash: /u)
    expect(String(grantAsk.summary)).not.toContain('SUPER_SECRET_W3')
    expect(String(grantAsk.summary)).not.toContain('write outside')
    const grantAnswer = await answerAsk(peerPort, 'grant', String(grantAsk.askId), { kind: 'approval', outcome: 'allowed-always-job' }, 'grant-answer-1')
    expect(grantAnswer.result.ok, JSON.stringify(grantAnswer.result)).toBe(true)
    await waitFor(() => readEvents(sessionLog(sessionOne)).filter(event => event.type === 'turn/end').length >= 1, 90_000)

    await prompt('grant', 'grant-prompt-2')
    await waitFor(() => readEvents(sessionLog(sessionOne)).filter(event => event.type === 'turn/end').length >= 2, 90_000)
    const sessionOnePending = (await askList(peerPort, 'grant')).filter(ask => ask.sessionId === sessionOne && ask.state === 'pending')
    expect(sessionOnePending).toEqual([])

    // Another job never inherits the grant.
    await prompt('grant2', 'grant-prompt-3')
    const otherAsk = await waitForAsk(peerPort, 'grant2', ask => ask.kind === 'approval' && ask.state === 'pending'
      && ask.sessionId === sessionTwo)
    expect(otherAsk).toMatchObject({ jobId: 'job-2', fence: 1 })
    await answerAsk(peerPort, 'grant2', String(otherAsk.askId), { kind: 'approval', outcome: 'rejected' }, 'grant-answer-2')
    await waitFor(() => readEvents(sessionLog(sessionTwo)).some(event => event.type === 'turn/end'), 90_000)

    // A fence change is a different job generation: the old grant cannot
    // follow it, and the next approval asks again.
    const bumped = await rpc({ port: peerPort }, 'jobUpdate', {
      alias: 'grant', requestId: 'grant-bump', jobId: 'job-1', fence: 2, expiresAt: Date.now() + 600_000,
    })
    expect(bumped.result.ok, JSON.stringify(bumped.result)).toBe(true)
    await prompt('grant', 'grant-prompt-4')
    const afterBump = await waitForAsk(peerPort, 'grant', ask => ask.kind === 'approval' && ask.state === 'pending'
      && ask.sessionId === sessionOne && ask.askId !== grantAsk.askId)
    expect(afterBump).toMatchObject({ jobId: 'job-1', fence: 2 })
    await answerAsk(peerPort, 'grant', String(afterBump.askId), { kind: 'approval', outcome: 'rejected' }, 'grant-answer-3')
    await waitFor(() => readEvents(sessionLog(sessionOne)).filter(event => event.type === 'turn/end').length >= 3, 90_000)

    // Revocation ends the job; the grant cannot outlive it and prompts refuse.
    const revoked = await rpc({ port: peerPort }, 'jobUpdate', {
      alias: 'grant', requestId: 'grant-revoke', jobId: 'job-1', revoked: true,
    })
    expect(revoked.result.ok, JSON.stringify(revoked.result)).toBe(true)
    const denied = await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'grant' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'grant-prompt-revoked', content: [{ type: 'text', text: 'RUN_APPROVAL' }],
    })
    expect(denied.result.ok).toBe(false)

    await stopChild(first.child)
  })










  it('W13: caps active worker roots at three, denies the fourth pre-side-effect, and frees only after revoke or expiry', { timeout: 300_000 }, async () => {
    buildWorkerPackages()
    const root = mkdtempSync(join(tmpdir(), 'dsh-w13-cap-'))
    roots.push(root)
    const home = join(root, 'dsh')
    const work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    seedWorker(home)
    const llm = await startFixtureMock(root, ['free-a', 'free-b', 'paid'], false)
    writeFileSync(join(home, 'settings.yaml'), ['enpoi-orchestration:', '  permissions:', '    tools:', '      bash: ask'].join('\n'))
    const token = 'w13-cap-token'
    const aliases = ['cap1', 'cap2', 'cap3', 'cap4', 'cap5', 'cap6', 'cap7']
    const pair = (alias: string) => [
      `  - alias: ${alias}`, '    peer: hub', '    exposure: debug', `    inboundToken: ${token}`,
      '    create:', '      freshOnly: true', `      cwd: ${work}`,
      '    worker:', '      allowedCapabilities: [read, write, shell]',
      '      maxLimits:', '        maxSteps: 10', '        maxToolCalls: 20', '        maxWallMs: 120000', '        maxTotalTokens: 40000',
      '      allowedMcpEndpoints: [fixture]',
    ]
    writeFileSync(join(home, 'pairings.yaml'), [
      'version: 1', 'device: workerA', 'pairings:', ...aliases.flatMap(pair),
    ].join('\n'), { mode: 0o600 })
    const overlay = join(root, 'w13.overlay.yml')
    writeFileSync(overlay, [
      '- id: enpoi-provider-sync', '  config:', '    syncOnStart: false',
      '- id: llm-pi-ai', '  config:', '    providers:', '      fixture:',
      '        api: openai-completions', `        baseURL: http://127.0.0.1:${String(llm.llmPort)}/v1`,
      '        apiKeyEnv: DSH_WORKER_DUMMY_KEY', '        models:',
      '          - id: free-a', '            tools: true', '            input: [text]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '- id: agent-default-model', '  config:', '    provider: fixture', '    model: free-a', '    chain: free',
      '- id: peer-api', '  config:', '    workerCapacity: 3',
    ].join('\n'))
    const peerPort = await freePort()
    let { child, output } = bootWorker({ root, home, peerPort, patches: [overlay] })
    await waitForReadyToken(peerPort, 'cap1', token, child, output)
    const aRpc = (method: string, request: unknown) => rpc({ port: peerPort }, method, request, token)
    const job = (n: number, expiresAt = Date.now() + 600_000) => ({
      jobId: `cap-job-${String(n)}`, fence: 1, expiresAt, capabilities: ['read'],
      limits: { maxSteps: 10, maxToolCalls: 20 }, mcpEndpointId: 'fixture', credentialRef: 'dummy-cred',
    })
    const createRequest = (alias: string, n: number, expiresAt?: number) => ({
      alias, participant: { kind: 'peer', name: 'hub' }, requestId: `w13-create-${alias}`,
      cwd: work, job: job(n, expiresAt),
    })
    const create = (alias: string, n: number, expiresAt?: number) => aRpc('create', createRequest(alias, n, expiresAt))
    const firstRequestByAlias = new Map(aliases.slice(0, 4).map((alias, index) => [alias, createRequest(alias, index + 1)] as const))
    const firstRequests = [...firstRequestByAlias.values()].map(request => aRpc('create', request))
    const settled = await Promise.all(firstRequests)
    const successes = settled.filter(result => result.result.ok)
    const refusals = settled.filter(result => !result.result.ok)
    expect(successes).toHaveLength(3)
    expect(refusals).toHaveLength(1)
    const refusal = refusals[0]!
    if (!refusal.result.ok) {
      expect(refusal.result.error.code).toBe('peer/unavailable')
      expect(refusal.result.error.details).toMatchObject({ reason: 'worker-capacity', retryable: true, cap: 3, active: 3 })
    }
    const listAfterRace = await aRpc('list', {})
    expect(listAfterRace.result.ok).toBe(true)
    const rows = listAfterRace.result.ok
      ? (listAfterRace.result.value.pairings as Array<{ alias: string, bound: boolean }>).filter(row => aliases.slice(0, 4).includes(row.alias))
      : []
    expect(rows.filter(row => row.bound)).toHaveLength(3)
    expect(rows.filter(row => !row.bound)).toHaveLength(1)

    const winner = successes[0]!
    const winnerAlias = (winner.result.ok
      ? (winner.result.value.target as { alias: string }).alias
      : '')
    const winnerIndex = aliases.indexOf(winnerAlias) + 1
    const winnerSessionId = winner.result.ok
      ? (winner.result.value.target as { sessionId: string }).sessionId
      : ''
    const replay = await aRpc('create', firstRequestByAlias.get(winnerAlias)!)
    expect(replay.result).toMatchObject({ ok: true, value: { replayed: true } })
    const fourthAlias = rows.find(row => !row.bound)!.alias
    expect((await create(fourthAlias, aliases.indexOf(fourthAlias) + 1)).result.ok).toBe(false)

    // Interrupt acknowledgement is not a release.
    await aRpc('interrupt', {
      target: { kind: 'alias', alias: winnerAlias }, participant: { kind: 'peer', name: 'hub' },
    })
    expect((await create(fourthAlias, aliases.indexOf(fourthAlias) + 1)).result.ok).toBe(false)

    // Confirmed revoke frees exactly one capacity slot when the lease is idle.
    const revoke = await aRpc('jobUpdate', {
      alias: winnerAlias, requestId: 'w13-revoke', jobId: `cap-job-${String(winnerIndex)}`, revoked: true,
    })
    expect(revoke.result.ok).toBe(true)
    const admitted = await create(fourthAlias, aliases.indexOf(fourthAlias) + 1)
    expect(admitted.result.ok, JSON.stringify(admitted.result)).toBe(true)

    // Expiry frees only after the lease actually closes.
    const victim = successes[1]!
    const victimAlias = victim.result.ok ? (victim.result.value.target as { alias: string }).alias : ''
    const victimIndex = aliases.indexOf(victimAlias) + 1
    await aRpc('jobUpdate', { alias: victimAlias, requestId: 'w13-revoke-2', jobId: `cap-job-${String(victimIndex)}`, revoked: true })
    const shortAlias = 'cap6'
    const shortCreated = await create(shortAlias, 6, Date.now() + 800)
    expect(shortCreated.result.ok, JSON.stringify(shortCreated.result)).toBe(true)
    const beforeExpiry = await create('cap7', 7)
    expect(beforeExpiry.result.ok).toBe(false)
    await new Promise(resolve => setTimeout(resolve, 1_200))
    const afterExpiry = await create('cap7', 7)
    expect(afterExpiry.result.ok, JSON.stringify(afterExpiry.result)).toBe(true)

    // A cold restart reconciles the persisted leases: the old sessions have no
    // live agent, so their capacity slots are released (the records stay for
    // alias replay). A fresh create is admitted instead of being blocked.
    await stopChild(child)
    const restartedCap = bootWorker({ root, home, peerPort, patches: [overlay] })
    child = restartedCap.child
    output = restartedCap.output
    await waitForReadyToken(peerPort, 'cap1', token, child, output)
    const freed = await create('cap5', 5)
    expect(freed.result.ok, JSON.stringify(freed.result)).toBe(true)
    await stopChild(child)
  })

  it('W11: a model-armed goal runs two rounds unattended, publishes bounded round items, and cold-restart disarms it', { timeout: 300_000 }, async () => {
    buildWorkerPackages()
    const root = mkdtempSync(join(tmpdir(), 'dsh-w11-goal-'))
    roots.push(root)
    const home = join(root, 'dsh')
    const work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    seedWorker(home)
    const llm = await startFixtureMock(root, ['free-a', 'free-b', 'paid'], false)
    const token = 'w11-hub-token'
    writeFileSync(join(home, 'pairings.yaml'), [
      'version: 1', 'device: workerA', 'pairings:',
      '  - alias: hub', '    peer: hub', '    exposure: debug', `    inboundToken: ${token}`,
      '    create:', '      freshOnly: true', `      cwd: ${work}`,
      '    worker:', '      allowedCapabilities: [read]',
      '      maxLimits:', '        maxSteps: 20', '        maxToolCalls: 40', '        maxWallMs: 120000', '        maxTotalTokens: 80000',
      '      allowedMcpEndpoints: [fixture]',
      '    routing:', '      allowChains: [free]', "      allowModels: ['fixture/*']", '      requireZeroPrice: true',
    ].join('\n'), { mode: 0o600 })
    const overlay = join(root, 'w11.overlay.yml')
    writeFileSync(overlay, [
      '- id: enpoi-provider-sync', '  config:', '    syncOnStart: false',
      '- id: llm-pi-ai', '  config:', '    providers:', '      fixture:',
      '        api: openai-completions', `        baseURL: http://127.0.0.1:${String(llm.llmPort)}/v1`,
      '        apiKeyEnv: DSH_WORKER_DUMMY_KEY', '        models:',
      '          - id: free-a', '            tools: true', '            input: [text]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '          - id: free-b', '            tools: true', '            input: [text]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '- id: agent-default-model', '  config:', '    provider: fixture', '    model: free-a', '    chain: free',
      '- id: peer-api', '  config:', '    askParkTimeoutMs: 60000',
    ].join('\n'))
    const peerPort = await freePort()
    const first = bootWorker({ root, home, peerPort, patches: [overlay] })
    await waitForReadyToken(peerPort, 'hub', token, first.child, first.output)
    const aRpc = (method: string, request: unknown) => rpc({ port: peerPort }, method, request, token)
    const created = await aRpc('create', {
      alias: 'hub', participant: { kind: 'peer', name: 'hub' }, requestId: 'w11-create',
      cwd: work, chain: 'free', toolGroups: { attach: ['goals'] },
      job: {
        jobId: 'w11-job', fence: 1, expiresAt: Date.now() + 600_000, capabilities: ['read'],
        limits: { maxSteps: 20, maxToolCalls: 40 }, mcpEndpointId: 'fixture', credentialRef: 'dummy-cred',
      },
    })
    expect(created.result.ok, JSON.stringify(created.result)).toBe(true)
    if (!created.result.ok) throw new Error('create failed')
    const sessionId = (created.result.value.target as { sessionId: string }).sessionId
    const log = () => sessionLogs(home).find(row => row.path.includes(sessionId))?.path ?? ''
    const prompt = await aRpc('prompt', {
      target: { kind: 'alias', alias: 'hub' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'w11-goal-prompt', content: [{ type: 'text', text: 'RUN_GOAL' }],
    })
    expect(prompt.result.ok).toBe(true)
    const progress = async (port = peerPort) => {
      const value = await rpc({ port }, 'progress', { alias: 'hub' }, token)
      expect(value.result.ok, JSON.stringify(value.result)).toBe(true)
      if (!value.result.ok) throw new Error('progress failed')
      return value.result.value as {
        goal?: { phase: string, activation: string, roundsStarted: number, maxGoalRounds: number, restarted?: true, restartObserved: boolean, previousHostInstance?: string }
        goalObserved: boolean
        goalRounds: Array<{ goalId: string, revision: number, round: number, status: string }>
        goalRoundsTruncated: boolean
      }
    }
    await waitFor(async () => (await progress()).goalRounds.length >= 2, 90_000)
    const items = (await progress()).goalRounds
    expect(items.length).toBeGreaterThanOrEqual(2)
    expect(items[0]).toMatchObject({ round: 1, status: 'completed', goalId: expect.any(String) })
    expect(items[1]).toMatchObject({ round: 2, status: 'completed' })
    expect(JSON.stringify(items)).not.toContain('fixture final')

    const armed = await progress()
    expect(armed.goalObserved).toBe(true)
    expect(armed.goal).toMatchObject({ phase: 'active', activation: 'armed', restartObserved: false })
    expect(armed.goal!.roundsStarted).toBeGreaterThanOrEqual(2)

    // The round items are derived from committed goal user/message + turn/end
    // events, not inferred from assistant prose.

    // Cold restart while the goal is still active: continuation is disarmed
    // (no silent re-prompt), and progress says restarted rather than completed.
    const beforeRestart = (await progress()).goalRounds.length
    await stopChild(first.child)
    const restartedPort = peerPort
    const second = bootWorker({ root, home, peerPort: restartedPort, patches: [overlay] })
    await waitForReadyToken(restartedPort, 'hub', token, second.child, second.output)
    const llmCallsBeforeRead = readFileSync(join(root, 'llm.log'), 'utf8').trim().split('\n').filter(Boolean).length
    const restarted = await progress(restartedPort)
    expect(restarted.goalObserved).toBe(true)
    expect(restarted.goal).toMatchObject({ phase: 'active', activation: 'disarmed', restartObserved: true })
    expect(restarted.goal!.restarted).toBe(true)
    expect(typeof restarted.goal!.previousHostInstance).toBe('string')
    const wrongAlias = await rpc({ port: restartedPort }, 'progress', { alias: 'not-paired' }, token)
    expect(wrongAlias.result.ok).toBe(false)
    const wrongSession = await rpc({ port: restartedPort }, 'progress', { alias: 'hub', sessionId: 'sess-not-this' }, token)
    expect(wrongSession.result.ok).toBe(false)
    const settledRounds = restarted.goalRounds.length
    expect(settledRounds).toBeGreaterThanOrEqual(2)
    expect(settledRounds).toBeGreaterThanOrEqual(beforeRestart)
    await new Promise(resolve => setTimeout(resolve, 1_500))
    expect((await progress()).goalRounds.length).toBe(settledRounds)
    expect(readEvents(log()).filter(event => event.type === 'user/message'
      && JSON.stringify(event.data).includes('<goal_round>')).length).toBeGreaterThanOrEqual(2)
    expect(readFileSync(join(root, 'llm.log'), 'utf8').trim().split('\n').filter(Boolean).length).toBe(llmCallsBeforeRead)
    await stopChild(second.child)
  })

  it('W9: reaches only the configured fixture peer, returns a synthetic result, and round-trips a browser PNG byte-exact', { timeout: 300_000 }, async () => {
    buildWorkerPackages()
    const aRoot = mkdtempSync(join(tmpdir(), 'dsh-w9-a-'))
    const bRoot = mkdtempSync(join(tmpdir(), 'dsh-w9-b-'))
    roots.push(aRoot, bRoot)
    const aHome = join(aRoot, 'dsh')
    const bHome = join(bRoot, 'dsh')
    const aWork = join(aRoot, 'work')
    const bWork = join(bRoot, 'work')
    mkdirSync(aWork, { recursive: true })
    mkdirSync(bWork, { recursive: true })
    seedWorker(aHome)
    seedWorker(bHome)

    const aLlm = await startFixtureMock(aRoot, ['free-a', 'free-b', 'paid'], false)
    const bLlm = await startFixtureMock(bRoot, ['free-a', 'free-b', 'paid'], false)
    const bPort = await freePort()
    const aPort = await freePort()
    const tokenA = 'w9-hub-fixture-token'
    const tokenB = 'w9-peer-fixture-token'

    // Fixture peer host: a private loopback Host with its own synthetic identity.
    writeFileSync(join(bHome, 'settings.yaml'), [
      'enpoi-orchestration:', '  permissions:', '    tools:', '      bash: ask',
    ].join('\n'))
    writeFileSync(join(bHome, 'pairings.yaml'), [
      'version: 1', 'device: fixture-peer', 'pairings:',
      '  - alias: fixtureB', '    peer: workerA', '    exposure: debug',
      `    inboundToken: ${tokenB}`,
      '    create:', '      freshOnly: false', `      cwd: ${bWork}`,
    ].join('\n'), { mode: 0o600 })
    const bOverlay = join(bRoot, 'b.overlay.yml')
    writeFileSync(bOverlay, [
      '- id: enpoi-provider-sync', '  config:', '    syncOnStart: false',
      '- id: llm-pi-ai', '  config:', '    providers:', '      fixture:',
      '        api: openai-completions', `        baseURL: http://127.0.0.1:${String(bLlm.llmPort)}/v1`,
      '        apiKeyEnv: DSH_WORKER_DUMMY_KEY', '        models:',
      '          - id: free-a', '            tools: true', '            input: [text, image]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '- id: agent-default-model', '  config:', '    provider: fixture', '    model: free-a', '    chain: free',
    ].join('\n'))

    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
    const browserLog = join(aRoot, 'browser-mcp.log')
    const operatorLog = join(aRoot, 'operator-mcp.log')
    writeFileSync(join(aRoot, 'operator-mcp.mjs'), MCP_FIXTURE)
    // Worker A: local hub, one configured outbound fixture peer, browser MCP route.
    writeFileSync(join(aHome, 'pairings.yaml'), [
      'version: 1', 'device: workerA', 'pairings:',
      '  - alias: hub', '    peer: hub', '    exposure: debug', `    inboundToken: ${tokenA}`,
      '    create:', '      freshOnly: true', `      cwd: ${aWork}`,
      '    worker:', '      allowedCapabilities: [read]',
      '      maxLimits:', '        maxSteps: 20', '        maxToolCalls: 40', '        maxWallMs: 120000', '        maxTotalTokens: 80000',
      '      allowedMcpEndpoints: [fixture]',
      '    routing:', '      allowChains: [free]', "      allowModels: ['fixture/*']", '      requireZeroPrice: true',
      '  - alias: fixtureB', '    peer: fixture-peer', '    exposure: debug',
      `    endpoint: http://127.0.0.1:${String(bPort)}`, `    outboundToken: ${tokenB}`,
      '    create:', '      freshOnly: false', `      cwd: ${bWork}`,
    ].join('\n'), { mode: 0o600 })
    const aOverlay = join(aRoot, 'a.overlay.yml')
    writeFileSync(aOverlay, [
      '- id: enpoi-provider-sync', '  config:', '    syncOnStart: false',
      '- id: llm-pi-ai', '  config:', '    providers:', '      fixture:',
      '        api: openai-completions', `        baseURL: http://127.0.0.1:${String(aLlm.llmPort)}/v1`,
      '        apiKeyEnv: DSH_WORKER_DUMMY_KEY', '        models:',
      '          - id: free-a', '            tools: true', '            input: [text, image]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '          - id: free-b', '            tools: true', '            input: [text, image]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '- id: agent-default-model', '  config:', '    provider: fixture', '    model: free-a', '    chain: free',
      '- id: mcp-manager', '  config:', '    servers:',
      '      fixture:', '        transport: stdio', '        command: node',
      `        args: ["${join(aRoot, 'operator-mcp.mjs')}", "${operatorLog}"]`,
      '      browser:', '        transport: stdio', '        command: node',
      `        args: ["${join(PROFILE_ROOT, 'tests', 'fixtures', 'browser-mcp.mjs')}", "${browserLog}"]`,
    ].join('\n'))

    const b = bootWorker({ root: bRoot, home: bHome, peerPort: bPort, patches: [bOverlay] })
    const a = bootWorker({ root: aRoot, home: aHome, peerPort: aPort, patches: [aOverlay] })
    await waitForReadyToken(bPort, 'fixtureB', tokenB, b.child, b.output)
    await waitForReadyToken(aPort, 'hub', tokenA, a.child, a.output)
    const aRpc = (method: string, request: unknown) => rpc({ port: aPort }, method, request, tokenA)
    const created = await aRpc('create', {
      alias: 'hub', participant: { kind: 'peer', name: 'hub' }, requestId: 'w9-create',
      cwd: aWork, chain: 'free', toolGroups: { attach: ['peer', 'mcp-browser'] },
      job: {
        jobId: 'w9-job', fence: 1, expiresAt: Date.now() + 600_000, capabilities: ['read'],
        limits: { maxSteps: 20, maxToolCalls: 40 }, mcpEndpointId: 'fixture', credentialRef: 'dummy-cred',
      },
    })
    expect(created.result.ok, JSON.stringify(created.result)).toBe(true)
    if (!created.result.ok) throw new Error('create failed')
    const aSession = (created.result.value.target as { sessionId: string }).sessionId
    const aLog = () => sessionLogs(aHome).find(row => row.path.includes(aSession))?.path ?? ''
    const prompt = async (requestId: string, text: string) => {
      const before = readEvents(aLog()).filter(event => event.type === 'turn/end').length
      const result = await aRpc('prompt', {
        target: { kind: 'alias', alias: 'hub' }, participant: { kind: 'peer', name: 'hub' },
        requestId, content: [{ type: 'text', text }],
      })
      expect(result.result.ok).toBe(true)
      await waitFor(() => readEvents(aLog()).filter(event => event.type === 'turn/end').length >= before + 1, 90_000)
    }

    await prompt('w9-browser', 'RUN_BROWSER')
    const browserResult = readEvents(aLog()).find(event => event.type === 'tool/result'
      && JSON.stringify(event.data).includes('image/png'))
    expect(browserResult).toBeDefined()
    const image = ((browserResult?.data as { message?: { content?: Array<{ type?: string, attachment?: { attachmentId?: string, mediaType?: string, bytes?: number } }> } } | undefined)
      ?.message?.content ?? []).find(block => block.type === 'image')
    expect(image?.attachment?.mediaType).toBe('image/png')
    const attachmentId = image?.attachment?.attachmentId ?? ''
    const digest = attachmentId.replace(/^sha256:/u, '')
    expect(digest).toMatch(/^[0-9a-f]{64}$/u)
    expect(image?.attachment?.bytes).toBe(Buffer.from(png, 'base64').byteLength)
    const stored = readFileSync(join(aHome, 'attachments', 'v1', 'objects', digest.slice(0, 2), digest))
    expect(stored.equals(Buffer.from(png, 'base64'))).toBe(true)
    expect(createHash('sha256').update(stored).digest('hex')).toBe(digest)
    expect(readFileSync(browserLog, 'utf8')).toContain('tools/call')

    await prompt('w9-peer', 'RUN_PEER')
    const peerResult = readEvents(aLog()).find(event => event.type === 'tool/result'
      && JSON.stringify(event.data).includes('fixture final'))
    expect(peerResult).toBeDefined()
    // The fixture peer ran its own session and received only the synthetic task.
    const bSession = sessionLogs(bHome).find(row => JSON.stringify(readEvents(row.path)).includes('W9 peer task'))
    expect(bSession).toBeDefined()
    expect(readFileSync(join(bHome, 'pairings.yaml'), 'utf8')).toContain('fixtureB')
    expect(readFileSync(join(aHome, 'pairings.yaml'), 'utf8')).not.toContain('real')

    await prompt('w9-peer-bad', 'RUN_PEER_BAD')
    const badResult = readEvents(aLog()).filter(event => event.type === 'tool/result')
      .map(event => JSON.stringify(event.data)).find(text => text.includes('no caller-role pairing') && text.includes('available: fixtureB'))
    expect(badResult).toBeDefined()
    // Only the configured outbound alias was dialable; the inbound-only hub alias was not.
    expect(readEvents(aLog()).filter(event => event.type === 'tool/call'
      && (event.data as { name?: string } | undefined)?.name === 'peer_ask').length).toBeGreaterThanOrEqual(2)

    // Worker-mode remote asks are fail-closed: the fixture peer may raise its
    // own ask, but no local worker-root card is minted and no answer is relayed.
    await prompt('w9-peer-ask', 'RUN_PEER_ASK')
    const waitingResult = readEvents(aLog()).find(event => event.type === 'tool/result'
      && JSON.stringify(event.data).includes('WAITING FOR APPROVAL'))
    expect(waitingResult).toBeDefined()
    const aAsks = await aRpc('asks', { alias: 'hub' })
    expect(aAsks.result.ok).toBe(true)
    if (aAsks.result.ok) expect((aAsks.result.value.asks as unknown[])).toEqual([])
    const bAsks = await rpc({ port: bPort }, 'asks', { alias: 'fixtureB' }, tokenB)
    expect(bAsks.result.ok).toBe(true)
    const remoteAsk = bAsks.result.ok
      ? (bAsks.result.value.asks as Array<{ kind?: string, state?: string }>).find(ask => ask.kind === 'approval' && ask.state === 'pending')
      : undefined
    expect(remoteAsk).toBeDefined()

    // Revoking the worker job does not grant on the fixture peer. The remote ask
    // remains pending; no local ask appears and no tool result executes.
    const revoke = await aRpc('jobUpdate', {
      alias: 'hub', requestId: 'w9-revoke', jobId: 'w9-job', revoked: true,
    })
    expect(revoke.result.ok).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 500))
    const afterRevoke = await aRpc('asks', { alias: 'hub' })
    if (afterRevoke.result.ok) expect((afterRevoke.result.value.asks as unknown[])).toEqual([])
    const bAfter = await rpc({ port: bPort }, 'asks', { alias: 'fixtureB' }, tokenB)
    if (bAfter.result.ok) {
      expect((bAfter.result.value.asks as Array<{ askId?: string, state?: string }>)
        .find(ask => ask.askId === (remoteAsk as { askId?: string }).askId)?.state).toBe('pending')
    }
    const bSessionLog = sessionLogs(bHome).find(row => JSON.stringify(readEvents(row.path)).includes('RUN_APPROVAL'))
    if (bSessionLog !== undefined) {
      expect(readEvents(bSessionLog.path).some(event => event.type === 'tool/result'
        && JSON.stringify(event.data).includes('approved'))).toBe(false)
    }

    await stopChild(a.child)
    await stopChild(b.child)
  })

  it('attaches per-job hub worker tools beside operator MCP with scoped credentials and bounded progress', { timeout: 300_000 }, async () => {
    buildWorkerPackages()
    const root = mkdtempSync(join(tmpdir(), 'dsh-w8-hub-'))
    roots.push(root)
    const home = join(root, 'dsh')
    const work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    seedWorker(home)
    const hubToken = 'w8-dummy-hub-token'
    const hubPort = await freePort()
    const hubLog = join(root, 'hub.log')
    const hub = spawn(process.execPath, [
      join(PROFILE_ROOT, 'tests', 'fixtures', 'hub-mcp.mjs'),
      String(hubPort), hubLog, 'w8-job', '1', hubToken,
      join(home, 'profiles', 'worker', 'node_modules', 'dsh-enpoi-worker-app', 'hub-tools.json'),
    ], { stdio: 'ignore' })
    children.push(hub)
    // Credentials are worker-owned files; no operator secret is copied.
    mkdirSync(join(home, 'worker-secrets'), { recursive: true, mode: 0o700 })
    writeFileSync(join(home, 'worker-secrets', 'dummy'), `${hubToken}\n`, { mode: 0o600 })

    const { llmPort } = await startFixtureMock(root, ['free-a', 'free-b', 'paid'], false)
    writeFileSync(join(home, 'pairings.yaml'), [
      'version: 1', 'device: worker-fixture', 'pairings:',
      '  - alias: w8', '    peer: hub', '    exposure: debug', `    inboundToken: ${TOKEN}`,
      '    create:', '      freshOnly: true', `      cwd: ${work}`,
      '    worker:', '      allowedCapabilities: [read]',
      '      maxLimits:', '        maxSteps: 20', '        maxToolCalls: 40', '        maxWallMs: 120000', '        maxTotalTokens: 80000',
      '      allowedMcpEndpoints: [jarvis]',
      '    routing:', '      allowChains: [free]', "      allowModels: ['fixture/*']", '      requireZeroPrice: true',
    ].join('\n'), { mode: 0o600 })
    writeFileSync(join(root, 'operator-mcp.mjs'), MCP_FIXTURE)
    const operatorLog = join(root, 'operator-mcp.log')
    const overlay = join(root, 'w8.overlay.yml')
    writeFileSync(overlay, [
      '- id: enpoi-provider-sync', '  config:', '    syncOnStart: false',
      '- id: llm-pi-ai', '  config:', '    providers:', '      fixture:',
      '        api: openai-completions', `        baseURL: http://127.0.0.1:${String(llmPort)}/v1`,
      '        apiKeyEnv: DSH_WORKER_DUMMY_KEY', '        models:',
      '          - id: free-a', '            tools: true', '            input: [text]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '          - id: free-b', '            tools: true', '            input: [text]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '- id: agent-default-model', '  config:', '    provider: fixture', '    model: free-a', '    chain: free',
      '- id: mcp-manager', '  config:', '    servers:', '      fixture:', '        transport: stdio',
      '        command: node', `        args: ["${join(root, 'operator-mcp.mjs')}", "${operatorLog}"]`,
    ].join('\n'))

    await waitFor(() => existsSync(hubLog) && readFileSync(hubLog, 'utf8').includes('"ready":true'), 20_000)
    const peerPort = await freePort()
    const { child, output } = bootWorker({
      root, home, peerPort, patches: [overlay],
      env: { DSH_WORKER_HUB_MCP_URL: `http://127.0.0.1:${String(hubPort)}/mcp` },
    })
    await waitForReady(peerPort, 'w8', child, output)
    // Static schemas must not trigger startup network discovery with a job token.
    await new Promise(resolve => setTimeout(resolve, 1_000))
    const before = readFileSync(hubLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
    expect(before.filter(row => row.tool !== undefined || row.method !== undefined)).toEqual([])

    const created = await rpc({ port: peerPort }, 'create', {
      alias: 'w8', participant: { kind: 'peer', name: 'hub' }, requestId: 'w8-create',
      cwd: work, chain: 'free',
      job: {
        jobId: 'w8-job', fence: 1, expiresAt: Date.now() + 600_000, capabilities: ['read'],
        limits: { maxSteps: 20, maxToolCalls: 40 }, mcpEndpointId: 'jarvis', credentialRef: 'dummy',
      },
    })
    expect(created.result.ok, JSON.stringify(created.result)).toBe(true)
    if (!created.result.ok) throw new Error('create failed')
    const sessionId = (created.result.value.target as { sessionId: string }).sessionId
    const log = () => sessionLogs(home).find(row => row.path.includes(sessionId))?.path ?? ''
    await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'w8' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'w8-prompt', content: [{ type: 'text', text: 'RUN_W8' }],
    })
    await waitFor(() => readEvents(log()).filter(event => event.type === 'turn/end').length >= 1, 90_000)

    const calls = readEvents(log()).filter(event => event.type === 'tool/call')
      .map(event => (event.data as { name?: string } | undefined)?.name)
    expect(calls).toEqual(expect.arrayContaining([
      'mcp__jarvis__knowledge_search', 'mcp__jarvis__calendar_agenda',
      'mcp__jarvis__report_progress', 'mcp__fixture__echo',
    ]))
    expect(calls).not.toContain('mcp__jarvis__remember')
    const sessionText = JSON.stringify(readEvents(log()))
    expect(sessionText, output.text).toContain('Fixture knowledge')
    expect(sessionText).toContain('Fixture standup')
    expect(sessionText).toContain('\\"ok\\":true')
    expect(sessionText).toContain('mcp-echo:operator-mcp')

    const hubRows = readFileSync(hubLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
    const hubTools = hubRows.filter(row => typeof row.tool === 'string').map(row => row.tool)
    expect(hubTools).toEqual(['knowledge_search', 'calendar_agenda', 'report_progress'])
    expect(hubRows.some(row => row.rejected !== undefined)).toBe(false)
    expect(hubTools).not.toContain('remember')
    expect(readFileSync(operatorLog, 'utf8')).toContain('tools/call')

    const result = await rpc({ port: peerPort }, 'result', { alias: 'w8', requestId: 'w8-prompt' })
    expect(result.result.ok).toBe(true)
    if (result.result.ok) {
      const manifest = JSON.stringify(result.result.value)
      expect(manifest).not.toContain(hubToken)
      expect(manifest).toContain('W8 final: hub tools complete.')
    }
    expect(output.text).not.toContain(hubToken)
    expect(sessionText).not.toContain(hubToken)
    await stopChild(child)
  })

  it('steers only active work, interrupts without revoking the job, and projects bounded progress', { timeout: 300_000 }, async () => {
    buildWorkerPackages()
    const root = mkdtempSync(join(tmpdir(), 'dsh-w56-'))
    roots.push(root)
    const home = join(root, 'dsh')
    const work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'readme.txt'), 'progress read file')
    seedWorker(home)

    const { llmPort } = await startFixtureMock(root, ['free-a', 'free-b', 'paid'], false)
    writeFileSync(join(home, 'settings.yaml'), ['enpoi-orchestration:', '  permissions:', '    tools:', '      bash: ask'].join('\n'))
    writeFileSync(join(home, 'pairings.yaml'), [
      'version: 1', 'device: worker-fixture', 'pairings:',
      '  - alias: w56', '    peer: hub', '    exposure: debug', `    inboundToken: ${TOKEN}`,
      '    create:', '      freshOnly: true', `      cwd: ${work}`,
      '    worker:', '      allowedCapabilities: [read, write, shell]',
      '      maxLimits:', '        maxSteps: 20', '        maxToolCalls: 40', '        maxWallMs: 120000', '        maxTotalTokens: 80000',
      '      allowedMcpEndpoints: [fixture-hub]',
      '    routing:', '      allowChains: [free]', "      allowModels: ['fixture/*']", '      requireZeroPrice: true',
    ].join('\n'), { mode: 0o600 })
    const overlay = join(root, 'w56.overlay.yml')
    writeFileSync(overlay, [
      '- id: enpoi-provider-sync', '  config:', '    syncOnStart: false',
      '- id: llm-pi-ai', '  config:', '    providers:', '      fixture:',
      '        api: openai-completions', `        baseURL: http://127.0.0.1:${String(llmPort)}/v1`,
      '        apiKeyEnv: DSH_WORKER_DUMMY_KEY', '        models:',
      '          - id: free-a', '            tools: true', '            input: [text]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '          - id: free-b', '            tools: true', '            input: [text]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '- id: agent-default-model', '  config:', '    provider: fixture', '    model: free-a', '    chain: free',
      '- id: peer-api', '  config:', '    askParkTimeoutMs: 60000',
    ].join('\n'))

    const peerPort = await freePort()
    const { child, output } = bootWorker({ root, home, peerPort, patches: [overlay] })
    await waitForReady(peerPort, 'w56', child, output)
    const created = await rpc({ port: peerPort }, 'create', {
      alias: 'w56', participant: { kind: 'peer', name: 'hub' }, requestId: 'w56-create',
      cwd: work, chain: 'free',
      job: {
        jobId: 'w56-job', fence: 1, expiresAt: Date.now() + 600_000, capabilities: ['read', 'write', 'shell'],
        limits: { maxSteps: 20, maxToolCalls: 40 }, mcpEndpointId: 'fixture-hub', credentialRef: 'dummy-cred',
      },
    })
    expect(created.result.ok, JSON.stringify(created.result)).toBe(true)
    if (!created.result.ok) throw new Error('create failed')
    const log = () => sessionLogs(home)[0]?.path ?? ''
    const prompt = async (requestId: string, text: string, mode?: 'queue' | 'steer') => {
      return await rpc({ port: peerPort }, 'prompt', {
        target: { kind: 'alias', alias: 'w56' }, participant: { kind: 'peer', name: 'hub' },
        requestId, content: [{ type: 'text', text }], ...(mode === undefined ? {} : { mode }),
      })
    }
    const userMessages = (needle: string) => readEvents(log()).filter(event => event.type === 'user/message'
      && JSON.stringify(event.data).includes(needle))
    const progress = async () => {
      const result = await rpc({ port: peerPort }, 'progress', { alias: 'w56' })
      expect(result.result.ok, JSON.stringify(result.result)).toBe(true)
      if (!result.result.ok) throw new Error('progress failed')
      return result.result.value as {
        toSeq: number, truncated: boolean,
        tools: Array<{ tool: string, label?: string, state: string, elapsedMs?: number }>,
        assistant: Array<{ text: string, truncated: boolean }>,
        todos: Array<{ content: string, status: string }> | null,
        todosObserved: boolean,
      }
    }

    // Active approval keeps the turn open; progress exposes a running bash row
    // with a safe label, and steer lands in that same active turn.
    await prompt('w56-active', 'RUN_APPROVAL')
    const ask = await waitForAsk(peerPort, 'w56', row => row.kind === 'approval' && row.state === 'pending')
    const activeProgress = await progress()
    const runningBash = activeProgress.tools.find(tool => tool.tool === 'bash' && tool.state === 'running')
    expect(runningBash).toBeDefined()
    expect(runningBash!.label).toMatch(/^bash: /u)
    expect(runningBash!.label).not.toContain('SUPER_SECRET_W3')
    expect(runningBash!.label).not.toContain('w3-approval')
    expect(runningBash!.elapsedMs).toBeGreaterThanOrEqual(0)

    const steer = await prompt('w56-steer', 'STEER_MARKER', 'steer')
    expect(steer.result.ok, JSON.stringify(steer.result)).toBe(true)
    if (steer.result.ok) {
      expect(steer.result.value).toMatchObject({ accepted: true, mode: 'steer', queued: false })
    }
    const steerReplay = await prompt('w56-steer', 'STEER_MARKER', 'steer')
    expect(steerReplay.result).toMatchObject({ ok: true, value: { replayed: true, mode: 'steer' } })
    const steerConflict = await prompt('w56-steer', 'STEER_MARKER', 'queue')
    expect(steerConflict.result.ok).toBe(false)

    await answerAsk(peerPort, 'w56', String(ask.askId), { kind: 'approval', outcome: 'allowed-once' }, 'w56-answer')
    await waitFor(() => readEvents(log()).filter(event => event.type === 'turn/end').length >= 1, 90_000)
    await waitFor(() => userMessages('w56-steer').length === 1, 20_000)
    const events = readEvents(log())
    const starts = events.filter(event => event.type === 'turn/start')
    const ends = events.filter(event => event.type === 'turn/end')
    const steerEvent = userMessages('w56-steer')[0]!
    expect(starts).toHaveLength(1)
    expect(ends).toHaveLength(1)
    expect(steerEvent.seq).toBeGreaterThan(starts[0]!.seq)
    expect(steerEvent.seq).toBeLessThan(ends[0]!.seq)
    expect(userMessages('w56-steer')).toHaveLength(1)

    // Queued prompts are once-only too.
    const queued = await prompt('w56-queue', 'RUN_SKILL')
    expect(queued.result).toMatchObject({ ok: true, value: { mode: 'queue', queued: true } })
    const queuedReplay = await prompt('w56-queue', 'RUN_SKILL')
    expect(queuedReplay.result).toMatchObject({ ok: true, value: { replayed: true } })
    await waitFor(() => readEvents(log()).filter(event => event.type === 'turn/end').length >= 2, 90_000)
    expect(userMessages('w56-queue')).toHaveLength(1)

    // Committed progress: todo projection, safe tool labels, interim text.
    await prompt('w56-progress', 'RUN_PROGRESS')
    await waitFor(() => readEvents(log()).filter(event => event.type === 'turn/end').length >= 3, 90_000)
    const done = await progress()
    expect((await rpc({ port: peerPort }, 'progress', { alias: 'not-paired' })).result.ok).toBe(false)
    expect(done.tools.map(tool => tool.tool)).toEqual(expect.arrayContaining(['todo_write', 'read']))
    const progressTools = done.tools.filter(tool => tool.tool === 'todo_write' || tool.tool === 'read')
    expect(progressTools.every(tool => tool.state === 'ok')).toBe(true)
    expect(done.tools.every(tool => typeof tool.elapsedMs === 'number')).toBe(true)
    expect(done.tools.map(tool => tool.label ?? '').join(' ')).not.toContain('SUPER_SECRET')
    expect(done.todosObserved).toBe(true)
    expect(done.todos).toEqual([
      { content: 'step one', status: 'in_progress' },
      { content: 'step two', status: 'pending' },
    ])
    expect(done.assistant.some(text => text.text.includes('Progress final'))).toBe(true)

    // Follow reconnect and bounded page repair over the same committed log.
    const client = new PeerClient({
      endpoint: `http://127.0.0.1:${String(peerPort)}`,
      device: 'hub',
      outboundToken: TOKEN,
      webSocket: (url, headers) => new WebSocket(url, headers === undefined ? {} : { headers }),
      maxReconnects: 0,
    })
    const snapshotOf = async () => {
      const control = new AbortController()
      let snapshot: { cursor: number, records: Array<{ type: string }> } | undefined
      try {
        for await (const frame of client.followOnce({ target: { kind: 'alias', alias: 'w56' } }, control.signal)) {
          if (frame.type === 'snapshot') {
            snapshot = { cursor: frame.cursor, records: frame.records as Array<{ type: string }> }
            break
          }
        }
      } finally { control.abort() }
      expect(snapshot).toBeDefined()
      return snapshot!
    }
    const firstSnapshot = await snapshotOf()
    expect(firstSnapshot.records.some(record => record.type === 'turn/end')).toBe(true)
    const secondSnapshot = await snapshotOf()
    expect(secondSnapshot.cursor).toBe(firstSnapshot.cursor)
    const pageOne = await client.page({ target: { kind: 'alias', alias: 'w56' }, throughSeq: firstSnapshot.cursor as never, maxMessages: 4 })
    expect(pageOne.records.length).toBeGreaterThan(0)
    const pageTwo = await client.page({
      target: { kind: 'alias', alias: 'w56' }, throughSeq: firstSnapshot.cursor as never,
      beforeSeq: pageOne.records[0]!.seq, maxMessages: 4,
    })
    expect(pageTwo.records.length).toBeGreaterThan(0)
    expect(pageTwo.records[pageTwo.records.length - 1]!.seq).toBeLessThan(pageOne.records[0]!.seq)

    // Interrupt stops current work, does not revoke the job, and a follow-up
    // prompt still runs on the retained session.
    await prompt('w56-interrupt-me', 'RUN_APPROVAL')
    await waitForAsk(peerPort, 'w56', row => row.kind === 'approval' && row.state === 'pending')
    const interrupted = await rpc({ port: peerPort }, 'interrupt', {
      target: { kind: 'alias', alias: 'w56' }, participant: { kind: 'peer', name: 'hub' },
    })
    expect(interrupted.result.ok, JSON.stringify(interrupted.result)).toBe(true)
    if (interrupted.result.ok) {
      expect(interrupted.result.value.cancelled).toBe(true)
      expect((interrupted.result.value.stopIntent as { quiescence?: string }).quiescence).toBe('unknown')
    }
    await waitFor(() => readEvents(log()).some(event => event.type === 'turn/end'
      && (event.data?.reason as { kind?: string } | undefined)?.kind === 'aborted'), 90_000)
    const afterInterrupt = await prompt('w56-after-interrupt', 'RUN_SKILL')
    expect(afterInterrupt.result.ok).toBe(true)
    await waitFor(() => readEvents(log()).filter(event => event.type === 'turn/end').length >= 5, 90_000)
    const idleInterrupt = await rpc({ port: peerPort }, 'interrupt', {
      target: { kind: 'alias', alias: 'w56' }, participant: { kind: 'peer', name: 'hub' },
    })
    expect(idleInterrupt.result).toMatchObject({ ok: true, value: { cancelled: false } })

    // Steer while idle is refused rather than parked as an invisible queue.
    const idleSteer = await prompt('w56-idle-steer', 'STEER_IDLE', 'steer')
    expect(idleSteer.result.ok).toBe(false)
    if (!idleSteer.result.ok) {
      expect((idleSteer.result.error.details as { reason?: string }).reason).toBe('steer-requires-active')
    }

    await stopChild(child)
  })

  it('returns a lossless W7 result manifest, verifies fetches, and refuses mismatched access', { timeout: 300_000 }, async () => {
    buildWorkerPackages()
    const root = mkdtempSync(join(tmpdir(), 'dsh-w7-result-'))
    roots.push(root)
    const home = join(root, 'dsh')
    const work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    seedWorker(home)

    const { llmPort, statePath } = await startFixtureMock(root, ['free-a', 'free-b', 'paid'], false)
    writeState(statePath, ['free-a', 'free-b', 'paid'], false)
    writeFileSync(join(home, 'settings.yaml'), ['enpoi-orchestration:', '  permissions:', '    tools:', '      bash: ask'].join('\n'))
    writeFileSync(join(home, 'pairings.yaml'), [
      'version: 1', 'device: worker-fixture', 'pairings:',
      '  - alias: w7', '    peer: hub', '    exposure: debug', `    inboundToken: ${TOKEN}`,
      '    create:', '      freshOnly: true', `      cwd: ${work}`,
      '    worker:', '      allowedCapabilities: [read, write, shell]',
      '      maxLimits:', '        maxSteps: 20', '        maxToolCalls: 40', '        maxWallMs: 120000', '        maxTotalTokens: 80000',
      '      allowedMcpEndpoints: [fixture-hub]',
      '    routing:', '      allowChains: [free]', "      allowModels: ['fixture/*']", '      requireZeroPrice: true',
    ].join('\n'), { mode: 0o600 })
    const overlay = join(root, 'w7.overlay.yml')
    writeFileSync(overlay, [
      '- id: enpoi-provider-sync', '  config:', '    syncOnStart: false',
      '- id: llm-pi-ai', '  config:', '    providers:', '      fixture:',
      '        api: openai-completions', `        baseURL: http://127.0.0.1:${String(llmPort)}/v1`,
      '        apiKeyEnv: DSH_WORKER_DUMMY_KEY', '        models:',
      '          - id: free-a', '            tools: true', '            input: [text]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '          - id: free-b', '            tools: true', '            input: [text]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '- id: agent-default-model', '  config:', '    provider: fixture', '    model: free-a', '    chain: free',
      '- id: peer-api', '  config:', '    askParkTimeoutMs: 60000',
    ].join('\n'))

    const peerPort = await freePort()
    const { child, output } = bootWorker({ root, home, peerPort, patches: [overlay] })
    await waitForReady(peerPort, 'w7', child, output)
    const created = await rpc({ port: peerPort }, 'create', {
      alias: 'w7', participant: { kind: 'peer', name: 'hub' }, requestId: 'w7-create',
      cwd: work, chain: 'free', toolGroups: { attach: ['deliverables'] },
      job: {
        jobId: 'w7-job', fence: 1, expiresAt: Date.now() + 600_000, capabilities: ['read', 'write', 'shell'],
        limits: { maxSteps: 20, maxToolCalls: 40 }, mcpEndpointId: 'fixture-hub', credentialRef: 'dummy-cred',
      },
    })
    expect(created.result.ok, JSON.stringify(created.result)).toBe(true)
    if (!created.result.ok) throw new Error('create failed')
    const sessionId = (created.result.value.target as { sessionId: string }).sessionId
    const log = () => sessionLogs(home).find(row => row.path.includes(sessionId))?.path ?? ''
    const prompt = await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'w7' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'w7-prompt', content: [{ type: 'text', text: 'RUN_RESULT' }],
    })
    expect(prompt.result.ok).toBe(true)

    // Non-terminal read: the approval is pending, no final appears, and the
    // manifest names the open ask instead of inventing completion.
    const ask = await waitForAsk(peerPort, 'w7', row => row.kind === 'approval' && row.state === 'pending')
    const running = await rpc({ port: peerPort }, 'result', { alias: 'w7', requestId: 'w7-prompt' })
    expect(running.result.ok).toBe(true)
    if (!running.result.ok) throw new Error('running result failed')
    expect(running.result.value).toMatchObject({ terminal: false, status: 'running' })
    expect(running.result.value.final).toBeUndefined()
    expect((running.result.value.openQuestions as Array<{ askId: string }>).map(item => item.askId)).toContain(ask.askId)

    const answer = await answerAsk(peerPort, 'w7', String(ask.askId), { kind: 'approval', outcome: 'allowed-once' }, 'w7-answer')
    expect(answer.result.ok).toBe(true)
    await waitFor(() => readEvents(log()).some(event => event.type === 'turn/end'), 90_000)

    const result = await rpc({ port: peerPort }, 'result', { alias: 'w7', requestId: 'w7-prompt' })
    expect(result.result.ok, JSON.stringify(result.result)).toBe(true)
    if (!result.result.ok) throw new Error('result failed')
    const value = result.result.value as {
      terminal: boolean, status: string, summary?: string, summaryTruncated?: boolean,
      final?: { bytes: number, sha256: string, parts: Array<{ path: string, bytes: number, sha256: string }> },
      artifacts: Array<{ path: string, bytes: number, sha256: string, kind: string, fetchable: boolean }>,
      usage: { unavailable?: string, inputTokens?: number }, routes: string[], hopCount: number,
      runningJobsObserved: boolean, openQuestions: unknown[],
    }
    expect(value).toMatchObject({ terminal: true, status: 'completed' })
    expect(value.summary).toContain('42 €')
    expect(value.summaryTruncated).toBe(false)
    expect(value.routes).toContain('fixture/free-a')
    expect(value.hopCount).toBe(0)
    const turnUsage = (value as { turnUsage?: { status?: string, totalTokens?: number } }).turnUsage
    expect(['available', 'unavailable']).toContain(turnUsage?.status)
    if (turnUsage?.status === 'available') expect(turnUsage.totalTokens).toBeGreaterThanOrEqual(0)
    expect(value.job).toMatchObject({ jobId: 'w7-job', fence: 1 })
    expect(value.jobObserved).toBe(true)
    expect(value.runningJobsObserved).toBe(true)
    expect(value.openQuestions).toEqual([])
    expect(value.final).toBeDefined()
    expect(value.final!.bytes).toBeGreaterThan(0)
    expect(value.final!.parts.length).toBeGreaterThan(0)
    expect(value.artifacts).toHaveLength(1)
    expect(value.artifacts[0]).toMatchObject({ kind: 'present', fetchable: true })
    expect(value.usage.unavailable === undefined || typeof value.usage.inputTokens === 'number').toBe(true)

    const resultAt = async (port: number, requestId: string) => {
      const answer = await rpc({ port }, 'result', { alias: 'w7', requestId })
      expect(answer.result.ok, JSON.stringify(answer.result)).toBe(true)
      if (!answer.result.ok) throw new Error('result failed')
      return answer.result.value as {
        terminal: boolean, status: string, resultId: string, summary?: string,
        job?: { jobId: string, fence: number, expiresAt: number }, jobObserved: boolean,
        final?: { bytes: number, sha256: string, parts: Array<{ path: string, bytes: number, sha256: string }> },
        artifacts: Array<{ path: string, bytes: number, sha256: string }>,
      }
    }
    const fetchAt = async (port: number, requestId: string, path: string) => {
      return await rpc({ port }, 'resultFetch', { alias: 'w7', requestId, path })
    }
    const fetchListed = async (port: number, requestId: string, path: string) => {
      const answer = await fetchAt(port, requestId, path)
      expect(answer.result.ok, JSON.stringify(answer.result)).toBe(true)
      if (!answer.result.ok) throw new Error('fetch failed')
      return answer.result.value as { path: string, bytes: number, sha256: string, contentBase64: string }
    }
    const fetch = (path: string) => fetchListed(peerPort, 'w7-prompt', path)
    const parts: Buffer[] = []
    for (const part of value.final!.parts) {
      const fetched = await fetch(part.path)
      const bytes = Buffer.from(fetched.contentBase64, 'base64')
      expect(bytes.byteLength).toBe(part.bytes)
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(part.sha256)
      parts.push(bytes)
    }
    const full = Buffer.concat(parts)
    expect(full.byteLength).toBe(value.final!.bytes)
    expect(createHash('sha256').update(full).digest('hex')).toBe(value.final!.sha256)
    const finalJson = JSON.parse(full.toString('utf8')) as { text: string, content: Array<{ type?: string, text?: string }> }
    expect(finalJson.text).toBe('W7 final: 42 € — café ✅\nLine two.')
    expect(finalJson.content.some(block => block.type === 'text' && block.text === finalJson.text)).toBe(true)

    const artifactFetch = await fetch(value.artifacts[0]!.path)
    const artifactBytes = Buffer.from(artifactFetch.contentBase64, 'base64')
    expect(artifactBytes.byteLength).toBe(value.artifacts[0]!.bytes)
    expect(artifactFetch.sha256).toBe(value.artifacts[0]!.sha256)
    expect(artifactBytes.toString('utf8')).toContain('42 € — café ✅')

    // Unchanged receipt returns the published snapshot even if the source
    // present file changes afterwards; no silent resampling.
    writeFileSync(join(work, 'comparison.md'), 'changed after publication')
    const stable = await resultAt(peerPort, 'w7-prompt')
    expect(stable.resultId).toBe(value.resultId)
    expect(stable.artifacts[0]!.sha256).toBe(value.artifacts[0]!.sha256)

    // The first result keeps the job tuple observed at prompt acceptance even
    // after the live fence moves; a new prompt records the new tuple.
    const bumped = await rpc({ port: peerPort }, 'jobUpdate', {
      alias: 'w7', requestId: 'w7-bump', jobId: 'w7-job', fence: 2, expiresAt: Date.now() + 600_000,
    })
    expect(bumped.result.ok).toBe(true)
    const afterBump = await resultAt(peerPort, 'w7-prompt')
    expect(afterBump.job).toMatchObject({ jobId: 'w7-job', fence: 1 })

    // A second completed prompt gets a distinct immutable bundle in the same
    // session and does not overwrite the first.
    await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'w7' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'w7-prompt2', content: [{ type: 'text', text: 'RUN_RESULT SECOND' }],
    })
    const secondAsk = await waitForAsk(peerPort, 'w7', row => row.kind === 'approval' && row.state === 'pending')
    await answerAsk(peerPort, 'w7', String(secondAsk.askId), { kind: 'approval', outcome: 'allowed-once' }, 'w7-answer2')
    await waitFor(() => readEvents(log()).filter(event => event.type === 'turn/end').length >= 2, 90_000)
    const [second, secondRace] = await Promise.all([
      resultAt(peerPort, 'w7-prompt2'),
      resultAt(peerPort, 'w7-prompt2'),
    ])
    expect(second).toMatchObject({ terminal: true, status: 'completed' })
    expect(secondRace.resultId).toBe(second.resultId)
    expect(secondRace.final!.sha256).toBe(second.final!.sha256)
    expect(second.resultId).not.toBe(value.resultId)
    expect(second.job).toMatchObject({ jobId: 'w7-job', fence: 2 })
    const secondText = await fetchListed(peerPort, 'w7-prompt2', second.final!.parts[0]!.path)
    const secondJson = JSON.parse(Buffer.from(secondText.contentBase64, 'base64').toString('utf8')) as { text: string }
    expect(secondJson.text).toBe('W7 second: 7 € — second turn.')

    // Concurrent repeat reads keep each result's own identity and hashes.
    const concurrent = await Promise.all(Array.from({ length: 3 }, async () => [
      await resultAt(peerPort, 'w7-prompt'),
      await resultAt(peerPort, 'w7-prompt2'),
    ]))
    for (const [firstRead, secondRead] of concurrent) {
      expect(firstRead.resultId).toBe(value.resultId)
      expect(firstRead.final!.sha256).toBe(value.final!.sha256)
      expect(secondRead.resultId).toBe(second.resultId)
      expect(secondRead.final!.sha256).toBe(second.final!.sha256)
      expect(firstRead.final!.sha256).not.toBe(secondRead.final!.sha256)
    }

    // Failed terminal is honest, not a completed claim.
    writeState(statePath, ['free-a', 'free-b', 'paid'], true)
    await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'w7' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'w7-fail', content: [{ type: 'text', text: 'fail now' }],
    })
    await waitFor(() => readEvents(log()).some(event => event.type === 'turn/end'
      && (event.data?.reason as { kind?: string } | undefined)?.kind === 'error'), 90_000)
    const failed = await rpc({ port: peerPort }, 'result', { alias: 'w7', requestId: 'w7-fail' })
    expect(failed.result.ok).toBe(true)
    if (failed.result.ok) {
      expect(failed.result.value).toMatchObject({ terminal: true, status: 'failed' })
      expect((failed.result.value as { failure?: { code?: string } }).failure?.code).toBeDefined()
      expect((failed.result.value as { final?: unknown }).final).toBeUndefined()
    }

    // Cancelled-before-dispatch / aborted is mapped to cancelled.
    writeState(statePath, ['free-a', 'free-b', 'paid'], false)
    await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'w7' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'w7-cancel', content: [{ type: 'text', text: 'cancel this' }],
    })
    const cancelled = await rpc({ port: peerPort }, 'cancel', {
      target: { kind: 'alias', alias: 'w7' }, participant: { kind: 'peer', name: 'hub' }, dropQueued: true,
    })
    expect(cancelled.result.ok).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 1_000))
    const cancelResult = await rpc({ port: peerPort }, 'result', { alias: 'w7', requestId: 'w7-cancel' })
    expect(cancelResult.result.ok).toBe(true)
    if (cancelResult.result.ok) expect(cancelResult.result.value).toMatchObject({ terminal: true, status: 'cancelled' })

    // Revocation blocks new execution but does not destroy a historical result
    // that this alias already owns.
    const revoked = await rpc({ port: peerPort }, 'jobUpdate', {
      alias: 'w7', requestId: 'w7-revoke', jobId: 'w7-job', revoked: true,
    })
    expect(revoked.result.ok).toBe(true)
    const historical = await resultAt(peerPort, 'w7-prompt')
    expect(historical).toMatchObject({ terminal: true, status: 'completed' })
    expect((await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'w7' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'w7-after-revoke', content: [{ type: 'text', text: 'must not run' }],
    })).result.ok).toBe(false)

    // Cold restart with the same DSH_HOME reads both published bundles and
    // their files without re-deriving or resampling them.
    await stopChild(child)
    const restartedPort = await freePort()
    const restarted = bootWorker({ root, home, peerPort: restartedPort, patches: [overlay] })
    await waitForCarrier(restartedPort, 'w7')
    const coldFirst = await resultAt(restartedPort, 'w7-prompt')
    const coldSecond = await resultAt(restartedPort, 'w7-prompt2')
    expect(coldFirst.resultId).toBe(value.resultId)
    expect(coldSecond.resultId).toBe(second.resultId)
    const coldPart = await fetchListed(restartedPort, 'w7-prompt', coldFirst.final!.parts[0]!.path)
    expect(createHash('sha256').update(Buffer.from(coldPart.contentBase64, 'base64')).digest('hex')).toBe(coldFirst.final!.parts[0]!.sha256)
    const coldArtifact = await fetchListed(restartedPort, 'w7-prompt2', coldSecond.artifacts[0]!.path)
    expect(coldArtifact.sha256).toBe(coldSecond.artifacts[0]!.sha256)

    // Wrong/absent access is refused; traversal/unlisted or another bundle's
    // path is not fetchable.
    expect((await rpc({ port: restartedPort }, 'result', { alias: 'not-paired', requestId: 'w7-prompt' })).result.ok).toBe(false)
    expect((await rpc({ port: restartedPort }, 'result', { alias: 'w7', requestId: 'absent' })).result.ok).toBe(false)
    expect((await fetchAt(restartedPort, 'w7-prompt', '../peer-asks.json')).result.ok).toBe(false)
    expect((await fetchAt(restartedPort, 'w7-prompt', `result/${second.resultId}/manifest.json`)).result.ok).toBe(false)

    // A changed export copy fails closed against the published manifest; the
    // mock hub's independent hash check is not bypassed.
    appendFileSync(join(home, 'peer-exports', sessionId, coldFirst.artifacts[0]!.path), 'x')
    const tampered = await fetchAt(restartedPort, 'w7-prompt', coldFirst.artifacts[0]!.path)
    expect(tampered.result.ok).toBe(false)
    if (!tampered.result.ok) {
      expect(tampered.result.error.code).toBe('peer/conflict')
      expect((tampered.result.error.details as { reason?: string }).reason).toBe('result-integrity')
    }

    await stopChild(restarted.child)
  })

  it('forwards a real local child approval to the root worker ask with child origin and root generation', { timeout: 300_000 }, async () => {
    buildWorkerPackages()
    const root = mkdtempSync(join(tmpdir(), 'dsh-w3b-child-'))
    roots.push(root)
    const home = join(root, 'dsh')
    const work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    seedWorker(home)

    const { llmPort } = await startFixtureMock(root, ['free-a', 'free-b', 'paid'], false)
    writeFileSync(join(home, 'settings.yaml'), [
      'enpoi-orchestration:',
      '  permissions:',
      '    tools:',
      '      bash: ask',
      '  extendBuiltins:',
      '    roles:',
      '      fixer:',
      '        add: [ask_user_question]',
      '    sharedDeny:',
      '      remove: [ask_user_question]',
    ].join('\n'))
    writeFileSync(join(home, 'pairings.yaml'), [
      'version: 1', 'device: worker-fixture', 'pairings:',
      '  - alias: nested', '    peer: hub', '    exposure: debug', `    inboundToken: ${TOKEN}`,
      '    create:', '      freshOnly: true', `      cwd: ${work}`,
      '    worker:', '      allowedCapabilities: [read, write, shell]',
      '      maxLimits:', '        maxSteps: 40', '        maxToolCalls: 80', '        maxWallMs: 180000', '        maxTotalTokens: 160000',
      '      allowedMcpEndpoints: [fixture-hub]',
      '    routing:', '      allowChains: [free]', "      allowModels: ['fixture/*']", '      requireZeroPrice: true',
    ].join('\n'), { mode: 0o600 })
    const overlay = join(root, 'nested.overlay.yml')
    writeFileSync(overlay, [
      '- id: enpoi-provider-sync', '  config:', '    syncOnStart: false',
      '- id: llm-pi-ai', '  config:', '    providers:', '      fixture:',
      '        api: openai-completions', `        baseURL: http://127.0.0.1:${String(llmPort)}/v1`,
      '        apiKeyEnv: DSH_WORKER_DUMMY_KEY', '        models:',
      '          - id: free-a', '            tools: true', '            input: [text]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '          - id: free-b', '            tools: true', '            input: [text]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '- id: agent-default-model', '  config:', '    provider: fixture', '    model: free-a', '    chain: free',
      '- id: peer-api', '  config:', '    askParkTimeoutMs: 60000',
    ].join('\n'))

    const peerPort = await freePort()
    const { child, output } = bootWorker({ root, home, peerPort, patches: [overlay] })
    await waitForReady(peerPort, 'nested', child, output)
    const created = await rpc({ port: peerPort }, 'create', {
      alias: 'nested', participant: { kind: 'peer', name: 'hub' }, requestId: 'nested-create',
      cwd: work, chain: 'free',
      job: {
        jobId: 'nested-job', fence: 1, expiresAt: Date.now() + 600_000, capabilities: ['read', 'write', 'shell'],
        limits: { maxSteps: 40, maxToolCalls: 80 }, mcpEndpointId: 'fixture-hub', credentialRef: 'dummy-cred',
      },
    })
    expect(created.result.ok, JSON.stringify(created.result)).toBe(true)
    if (!created.result.ok) throw new Error('create failed')
    const rootSessionId = (created.result.value.target as { sessionId: string }).sessionId
    const prompt = async (requestId: string, text: string) => {
      const result = await rpc({ port: peerPort }, 'prompt', {
        target: { kind: 'alias', alias: 'nested' }, participant: { kind: 'peer', name: 'hub' },
        requestId, content: [{ type: 'text', text }],
      })
      expect(result.result.ok).toBe(true)
    }

    await prompt('nested-prompt-1', 'RUN_CHILD_APPROVAL')
    // The child's forwarder parks while the root turn is idle; a root turn
    // start replays the same card into the peer registry.
    await new Promise(resolve => setTimeout(resolve, 2_000))
    await prompt('nested-wake-1', 'wake for the forwarded child ask')
    const first = await waitForAsk(peerPort, 'nested', ask => ask.kind === 'approval' && ask.state === 'pending', 60_000)
    expect(first).toMatchObject({ jobId: 'nested-job', fence: 1 })
    const origin = first.origin as { kind: string, sessionId: string, callId?: string, label?: string, depth?: number }
    expect(origin.kind).toBe('child')
    expect(origin.sessionId).not.toBe(rootSessionId)
    expect(origin.depth).toBe(1)
    expect(String(origin.label)).toContain('W3b child approval')
    expect(String(origin.label)).toContain('Fixer')
    const childLog = () => sessionLogs(home).find(row => row.path.includes(origin.sessionId))?.path ?? ''
    const childCall = readEvents(childLog()).find(event => event.type === 'tool/call'
      && (event.data as { name?: string } | undefined)?.name === 'bash')
    expect(origin.callId).toBe((childCall?.data as { callId?: string } | undefined)?.callId)
    expect(String(first.summary)).toMatch(/^bash: /u)
    expect(String(first.summary)).not.toContain('SUPER_SECRET_W3')

    // A root turn can end before the answer lands. That withdraws the card
    // without a decision and the same child ask returns on a fresh card, so
    // answer that child's current card until its tool ran.
    const approveChild = async (childSessionId: string, label: string): Promise<void> => {
      const ran = (): boolean => readEvents(sessionLogs(home).find(row => row.path.includes(childSessionId))?.path ?? '')
        .some(event => event.type === 'tool/result' && JSON.stringify(event.data).includes('approved'))
      for (let round = 1; round <= 10 && !ran(); round += 1) {
        const card = (await askList(peerPort, 'nested')).find(ask => ask.kind === 'approval' && ask.state === 'pending'
          && (ask.origin as { sessionId?: string } | undefined)?.sessionId === childSessionId)
        if (card === undefined) await prompt(`${label}-wake-${String(round)}`, 'wake for the forwarded child ask')
        else await answerAsk(peerPort, 'nested', String(card.askId), { kind: 'approval', outcome: 'allowed-once' }, `${label}-answer-${String(round)}`)
        await waitFor(ran, 8_000).catch(() => {})
      }
      expect(ran(), `${label}: the approved tool never ran`).toBe(true)
    }
    await approveChild(origin.sessionId, 'nested-first')
    const executed = readEvents(childLog()).filter(event => event.type === 'tool/result'
      && JSON.stringify(event.data).includes('approved'))
    expect(executed).toHaveLength(1)
    await waitFor(() => readEvents(childLog()).some(event => event.type === 'turn/end'), 90_000)
    const rootLog = () => sessionLogs(home).find(row => row.path.includes(rootSessionId))?.path ?? ''
    await waitFor(() => readEvents(rootLog()).filter(event => event.type === 'turn/end').length >= 2, 90_000)

    // A local child question reaches the same root ask with child origin and
    // the child's own correlated call id.
    await prompt('nested-question', 'RUN_CHILD_QUESTION')
    await new Promise(resolve => setTimeout(resolve, 2_000))
    await prompt('nested-question-wake', 'wake for the child question')
    const childQuestion = await waitForAsk(peerPort, 'nested', ask => ask.kind === 'question' && ask.state === 'pending', 60_000)
    const questionOrigin = childQuestion.origin as { kind?: string, sessionId: string, callId?: string, label?: string }
    expect(questionOrigin.kind).toBe('child')
    expect(questionOrigin.sessionId).not.toBe(rootSessionId)
    expect(String(questionOrigin.label)).toContain('W3b child question')
    const questionLog = () => sessionLogs(home).find(row => row.path.includes(questionOrigin.sessionId))?.path ?? ''
    const questionCall = readEvents(questionLog()).find(event => event.type === 'tool/call'
      && (event.data as { name?: string } | undefined)?.name === 'ask_user_question')
    expect(questionOrigin.callId).toBe((questionCall?.data as { callId?: string } | undefined)?.callId)
    expect((childQuestion.questions as Array<{ id?: string }>).map(item => item.id)).toEqual(['q1', 'q2'])
    const childQuestionAnswer = await answerAsk(peerPort, 'nested', String(childQuestion.askId), {
      kind: 'question', answer: { answers: [{ id: 'q1', selected: ['A'] }, { id: 'q2', selected: ['X'], custom: 'child answer' }] },
    }, 'nested-question-answer')
    expect(childQuestionAnswer.result.ok).toBe(true)
    await waitFor(() => readEvents(questionLog()).some(event => event.type === 'tool/result'
      && JSON.stringify(event.data).includes('child answer')), 90_000)

    // A fence bump while the nested card is pending retires it; the child tool
    // fails closed and the next root generation asks again with child origin.
    await prompt('nested-prompt-2', 'RUN_CHILD_APPROVAL')
    await new Promise(resolve => setTimeout(resolve, 1_500))
    await prompt('nested-wake-2', 'wake for the pending nested ask')
    const pending = await waitForAsk(peerPort, 'nested', ask => ask.kind === 'approval' && ask.state === 'pending'
      && ask.askId !== first.askId, 60_000)
    const pendingOrigin = pending.origin as { kind?: string, sessionId: string }
    expect(pendingOrigin.kind).toBe('child')
    const pendingLog = () => sessionLogs(home).find(row => row.path.includes(pendingOrigin.sessionId))?.path ?? ''
    expect(pending).toMatchObject({ fence: 1 })
    const bump = await rpc({ port: peerPort }, 'jobUpdate', {
      alias: 'nested', requestId: 'nested-bump', jobId: 'nested-job', fence: 2, expiresAt: Date.now() + 600_000,
    })
    expect(bump.result.ok).toBe(true)
    await waitFor(async () => {
      const row = (await askList(peerPort, 'nested')).find(ask => ask.askId === pending.askId)
      return row?.state === 'expired' && row?.settlementReason === 'generation-ended'
    }, 20_000)
    await new Promise(resolve => setTimeout(resolve, 1_000))
    expect(readEvents(pendingLog()).filter(event => event.type === 'tool/result'
      && JSON.stringify(event.data).includes('approved'))).toHaveLength(0)
    const late = await answerAsk(peerPort, 'nested', String(pending.askId), { kind: 'approval', outcome: 'allowed-once' }, 'nested-late')
    expect(late.result.ok).toBe(false)

    await prompt('nested-prompt-3', 'RUN_CHILD_APPROVAL')
    await new Promise(resolve => setTimeout(resolve, 1_500))
    await prompt('nested-wake-3', 'wake for the next nested ask')
    const fresh = await waitForAsk(peerPort, 'nested', ask => ask.kind === 'approval' && ask.state === 'pending'
      && ask.askId !== first.askId && ask.askId !== pending.askId, 60_000)
    expect(fresh).toMatchObject({ fence: 2 })
    const freshOrigin = fresh.origin as { kind?: string, sessionId: string }
    expect(freshOrigin.kind).toBe('child')
    await approveChild(freshOrigin.sessionId, 'nested-fresh')

    await stopChild(child)
  })


  it('enters native plan mode from the worker contract and reviews the plan on the root ask', { timeout: 240_000 }, async () => {
    buildWorkerPackages()
    const root = mkdtempSync(join(tmpdir(), 'dsh-w3b-plan-'))
    roots.push(root)
    const home = join(root, 'dsh')
    const work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    seedWorker(home)

    const { llmPort } = await startFixtureMock(root, ['free-a', 'free-b', 'paid'], false)
    writeFileSync(join(home, 'pairings.yaml'), [
      'version: 1', 'device: worker-fixture', 'pairings:',
      '  - alias: plan', '    peer: hub', '    exposure: debug', `    inboundToken: ${TOKEN}`,
      '    create:', '      freshOnly: true', `      cwd: ${work}`,
      '    worker:', '      allowedCapabilities: [read, write, shell]',
      '      maxLimits:', '        maxSteps: 20', '        maxToolCalls: 40', '        maxWallMs: 120000', '        maxTotalTokens: 80000',
      '      allowedMcpEndpoints: [fixture-hub]',
      '    routing:', '      allowChains: [free]', "      allowModels: ['fixture/*']", '      requireZeroPrice: true',
    ].join('\n'), { mode: 0o600 })
    const overlay = join(root, 'plan.overlay.yml')
    writeFileSync(overlay, [
      '- id: enpoi-provider-sync', '  config:', '    syncOnStart: false',
      '- id: llm-pi-ai', '  config:', '    providers:', '      fixture:',
      '        api: openai-completions', `        baseURL: http://127.0.0.1:${String(llmPort)}/v1`,
      '        apiKeyEnv: DSH_WORKER_DUMMY_KEY', '        models:',
      '          - id: free-a', '            tools: true', '            input: [text]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '          - id: free-b', '            tools: true', '            input: [text]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '- id: agent-default-model', '  config:', '    provider: fixture', '    model: free-a', '    chain: free',
      '- id: peer-api', '  config:', '    askParkTimeoutMs: 60000',
    ].join('\n'))

    const peerPort = await freePort()
    const { child, output } = bootWorker({ root, home, peerPort, patches: [overlay] })
    await waitForReady(peerPort, 'plan', child, output)
    const created = await rpc({ port: peerPort }, 'create', {
      alias: 'plan', participant: { kind: 'peer', name: 'hub' }, requestId: 'plan-create',
      cwd: work, chain: 'free', planMode: true,
      job: {
        jobId: 'plan-job', fence: 1, expiresAt: Date.now() + 600_000, capabilities: ['read', 'write', 'shell'],
        limits: { maxSteps: 20, maxToolCalls: 40 }, mcpEndpointId: 'fixture-hub', credentialRef: 'dummy-cred',
      },
    })
    expect(created.result.ok, JSON.stringify(created.result)).toBe(true)
    if (!created.result.ok) throw new Error('create failed')
    const sessionId = (created.result.value.target as { sessionId: string }).sessionId
    const log = () => sessionLogs(home).find(row => row.path.includes(sessionId))?.path ?? ''
    const prompt = await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'plan' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'plan-prompt', content: [{ type: 'text', text: 'RUN_PLAN' }],
    })
    expect(prompt.result.ok).toBe(true)
    const planAsk = await waitForAsk(peerPort, 'plan', ask => ask.kind === 'question'
      && (ask.questions as Array<{ id?: string }>).some(question => question.id === 'plan-review'), 60_000)
    expect(planAsk).toMatchObject({ jobId: 'plan-job', fence: 1 })
    const planOrigin = planAsk.origin as { kind?: string, sessionId?: string, callId?: string }
    expect(planOrigin).toMatchObject({ kind: 'plan', sessionId })
    const planCall = readEvents(log()).find(event => event.type === 'tool/call'
      && (event.data as { name?: string } | undefined)?.name === 'exit_plan_mode')
    expect(planOrigin.callId).toBe((planCall?.data as { callId?: string } | undefined)?.callId)

    const answer = await answerAsk(peerPort, 'plan', String(planAsk.askId), {
      kind: 'question', answer: { answers: [{ id: 'plan-review', selected: ['Approve'] }] },
    }, 'plan-answer')
    expect(answer.result.ok, JSON.stringify(answer.result)).toBe(true)
    await waitFor(() => readEvents(log()).some(event => event.type === 'turn/end'), 90_000)
    const modes = readEvents(log()).filter(event => event.type === 'plan/mode')
    expect(modes.some(event => (event.data as { active?: boolean }).active === true)).toBe(true)
    expect(modes.some(event => (event.data as { active?: boolean }).active === false)).toBe(true)
    const planResult = readEvents(log()).find(event => event.type === 'tool/result'
      && JSON.stringify(event.data).includes('approved'))
    expect(planResult).toBeDefined()
    expect((planResult?.data as { message?: { isError?: boolean } } | undefined)?.message?.isError).toBe(false)

    await stopChild(child)
  })

  it('retires pending old-generation asks on fence bumps and revoke, and refuses late or expired answers', { timeout: 300_000 }, async () => {
    buildWorkerPackages()
    const root = mkdtempSync(join(tmpdir(), 'dsh-w4-edges-'))
    roots.push(root)
    const home = join(root, 'dsh')
    const work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    seedWorker(home)

    const { llmPort } = await startFixtureMock(root, ['free-a', 'free-b', 'paid'], false)
    writeFileSync(join(home, 'settings.yaml'), ['enpoi-orchestration:', '  permissions:', '    tools:', '      bash: ask'].join('\n'))
    const pair = (alias: string) => [
      `  - alias: ${alias}`,
      '    peer: hub',
      '    exposure: debug',
      `    inboundToken: ${TOKEN}`,
      '    create:',
      '      freshOnly: true',
      `      cwd: ${work}`,
      '    worker:',
      '      allowedCapabilities: [read, write, shell]',
      '      maxLimits:',
      '        maxSteps: 20',
      '        maxToolCalls: 40',
      '        maxWallMs: 120000',
      '        maxTotalTokens: 80000',
      '      allowedMcpEndpoints: [fixture-hub]',
      '    routing:',
      '      allowChains: [free]',
      "      allowModels: ['fixture/*']",
      '      requireZeroPrice: true',
    ]
    writeFileSync(join(home, 'pairings.yaml'), [
      'version: 1', 'device: worker-fixture', 'pairings:', ...pair('edge'), ...pair('elapsed'),
    ].join('\n'), { mode: 0o600 })

    const overlay = join(root, 'edge.overlay.yml')
    writeFileSync(overlay, [
      '- id: enpoi-provider-sync', '  config:', '    syncOnStart: false',
      '- id: llm-pi-ai', '  config:', '    providers:', '      fixture:',
      '        api: openai-completions', `        baseURL: http://127.0.0.1:${String(llmPort)}/v1`,
      '        apiKeyEnv: DSH_WORKER_DUMMY_KEY', '        models:',
      '          - id: free-a', '            tools: true', '            input: [text]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '          - id: free-b', '            tools: true', '            input: [text]',
      '            contextWindow: 131072', '            maxTokens: 4096', '            cost: { input: 0, output: 0 }',
      '- id: agent-default-model', '  config:', '    provider: fixture', '    model: free-a', '    chain: free',
      '- id: peer-api', '  config:', '    askParkTimeoutMs: 60000',
    ].join('\n'))

    const peerPort = await freePort()
    const { child, output } = bootWorker({ root, home, peerPort, patches: [overlay] })
    await waitForReady(peerPort, 'edge', child, output)
    const create = async (alias: string, requestId: string, jobId: string, expiresAt = Date.now() + 600_000) => {
      const result = await rpc({ port: peerPort }, 'create', {
        alias, participant: { kind: 'peer', name: 'hub' }, requestId,
        cwd: work, chain: 'free',
        job: {
          jobId, fence: 1, expiresAt, capabilities: ['read', 'write', 'shell'],
          limits: { maxSteps: 20, maxToolCalls: 40 }, mcpEndpointId: 'fixture-hub', credentialRef: 'dummy-cred',
        },
      })
      expect(result.result.ok, JSON.stringify(result.result)).toBe(true)
      if (!result.result.ok) throw new Error('create failed')
      return (result.result.value.target as { sessionId: string }).sessionId
    }
    const prompt = async (alias: string, requestId: string) => {
      const result = await rpc({ port: peerPort }, 'prompt', {
        target: { kind: 'alias', alias }, participant: { kind: 'peer', name: 'hub' },
        requestId, content: [{ type: 'text', text: 'RUN_APPROVAL' }],
      })
      expect(result.result.ok).toBe(true)
    }
    const sessionId = await create('edge', 'edge-create', 'edge-job')
    const log = () => sessionLogs(home).find(row => row.path.includes(sessionId))?.path ?? ''
    const executed = () => readEvents(log()).some(event => event.type === 'tool/result'
      && JSON.stringify(event.data).includes('approved'))

    // Pending fence 1 -> fence bump 2 retires the card and releases the tool
    // fail closed; a late answer cannot execute or grant.
    await prompt('edge', 'edge-prompt-1')
    const first = await waitForAsk(peerPort, 'edge', ask => ask.kind === 'approval' && ask.state === 'pending'
      && ask.sessionId === sessionId)
    expect(first).toMatchObject({ jobId: 'edge-job', fence: 1 })
    const bumped = await rpc({ port: peerPort }, 'jobUpdate', {
      alias: 'edge', requestId: 'edge-bump-1', jobId: 'edge-job', fence: 2, expiresAt: Date.now() + 600_000,
    })
    expect(bumped.result.ok, JSON.stringify(bumped.result)).toBe(true)
    await waitFor(async () => {
      const row = (await askList(peerPort, 'edge')).find(ask => ask.askId === first.askId)
      return row?.state === 'expired' && row?.settlementReason === 'generation-ended'
    }, 20_000)
    await waitFor(() => readEvents(log()).some(event => event.type === 'turn/end'), 90_000)
    expect(executed()).toBe(false)
    const late = await answerAsk(peerPort, 'edge', String(first.askId), { kind: 'approval', outcome: 'allowed-always-job' }, 'edge-late-1')
    expect(late.result.ok).toBe(false)
    // A new fence asks again; the late always-job grant must not exist.
    await prompt('edge', 'edge-prompt-2')
    const second = await waitForAsk(peerPort, 'edge', ask => ask.kind === 'approval' && ask.state === 'pending'
      && ask.sessionId === sessionId && ask.askId !== first.askId)
    expect(second).toMatchObject({ jobId: 'edge-job', fence: 2 })
    const secondAnswer = await answerAsk(peerPort, 'edge', String(second.askId), { kind: 'approval', outcome: 'allowed-once' }, 'edge-answer-2')
    expect(secondAnswer.result.ok).toBe(true)
    await waitFor(() => readEvents(log()).filter(event => event.type === 'turn/end').length >= 2, 90_000)

    // Historical answered receipts survive a later fence bump; only the same
    // requestId/payload replays, a new requestId conflicts.
    const bump3 = await rpc({ port: peerPort }, 'jobUpdate', {
      alias: 'edge', requestId: 'edge-bump-2', jobId: 'edge-job', fence: 3, expiresAt: Date.now() + 600_000,
    })
    expect(bump3.result.ok).toBe(true)
    const historical = await answerAsk(peerPort, 'edge', String(second.askId), { kind: 'approval', outcome: 'allowed-once' }, 'edge-answer-2')
    expect(historical.result).toMatchObject({ ok: true, value: { replayed: true } })
    const historicalNew = await answerAsk(peerPort, 'edge', String(second.askId), { kind: 'approval', outcome: 'allowed-once' }, 'edge-answer-3')
    expect(historicalNew.result.ok).toBe(false)

    // Pending fence 3 -> revoke retires the card; the waiting tool fails closed
    // and the revoked job refuses further prompts.
    await prompt('edge', 'edge-prompt-3')
    const third = await waitForAsk(peerPort, 'edge', ask => ask.kind === 'approval' && ask.state === 'pending'
      && ask.sessionId === sessionId && ask.askId !== second.askId)
    expect(third).toMatchObject({ fence: 3 })
    const revoked = await rpc({ port: peerPort }, 'jobUpdate', {
      alias: 'edge', requestId: 'edge-revoke', jobId: 'edge-job', revoked: true,
    })
    expect(revoked.result.ok).toBe(true)
    await waitFor(async () => {
      const row = (await askList(peerPort, 'edge')).find(ask => ask.askId === third.askId)
      return row?.state === 'expired' && row?.settlementReason === 'generation-ended'
    }, 20_000)
    await waitFor(() => readEvents(log()).filter(event => event.type === 'turn/end').length >= 3, 90_000)
    const lateRevoked = await answerAsk(peerPort, 'edge', String(third.askId), { kind: 'approval', outcome: 'allowed-once' }, 'edge-late-revoked')
    expect(lateRevoked.result.ok).toBe(false)
    const afterRevoke = await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'edge' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'edge-prompt-revoked', content: [{ type: 'text', text: 'RUN_APPROVAL' }],
    })
    expect(afterRevoke.result.ok).toBe(false)

    // An elapsed generation is refused even though the ask is still pending
    // in the journal and has no revocation event.
    const elapsedSession = await create('elapsed', 'elapsed-create', 'elapsed-job', Date.now() + 2_500)
    await prompt('elapsed', 'elapsed-prompt')
    const elapsedAsk = await waitForAsk(peerPort, 'elapsed', ask => ask.kind === 'approval' && ask.state === 'pending'
      && ask.sessionId === elapsedSession)
    await new Promise(resolve => setTimeout(resolve, 3_500))
    const elapsedAnswer = await answerAsk(peerPort, 'elapsed', String(elapsedAsk.askId), { kind: 'approval', outcome: 'allowed-once' }, 'elapsed-answer')
    expect(elapsedAnswer.result.ok).toBe(false)
    expect(readEvents(sessionLogs(home).find(row => row.path.includes(elapsedSession))?.path ?? '')
      .some(event => event.type === 'tool/result' && JSON.stringify(event.data).includes('approved'))).toBe(false)

    await stopChild(child)
  })

  it('expires parked asks on the configured timeout and on host restart', { timeout: 240_000 }, async () => {
    buildWorkerPackages()
    const root = mkdtempSync(join(tmpdir(), 'dsh-w3-expiry-'))
    roots.push(root)
    const home = join(root, 'dsh')
    const work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    seedWorker(home)

    const { llmPort } = await startFixtureMock(root, ['free-a', 'free-b', 'paid'], false)
    writeFileSync(join(home, 'settings.yaml'), [
      'enpoi-orchestration:',
      '  permissions:',
      '    tools:',
      '      bash: ask',
    ].join('\n'))
    writeFileSync(join(home, 'pairings.yaml'), [
      'version: 1',
      'device: worker-fixture',
      'pairings:',
      '  - alias: expiry',
      '    peer: hub',
      '    exposure: debug',
      `    inboundToken: ${TOKEN}`,
      '    create:',
      '      freshOnly: true',
      `      cwd: ${work}`,
      '    worker:',
      '      allowedCapabilities: [read, write, shell]',
      '      maxLimits:',
      '        maxSteps: 20',
      '        maxToolCalls: 40',
      '        maxWallMs: 120000',
      '        maxTotalTokens: 80000',
      '      allowedMcpEndpoints: [fixture-hub]',
      '    routing:',
      '      allowChains: [free]',
      "      allowModels: ['fixture/*']",
      '      requireZeroPrice: true',
    ].join('\n'), { mode: 0o600 })

    const overlay = (parkTimeoutMs: number, name: string) => {
      const path = join(root, name)
      writeFileSync(path, [
        '- id: enpoi-provider-sync',
        '  config:',
        '    syncOnStart: false',
        '- id: llm-pi-ai',
        '  config:',
        '    providers:',
        '      fixture:',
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
        '    provider: fixture',
        '    model: free-a',
        '    chain: free',
        '- id: peer-api',
        '  config:',
        `    askParkTimeoutMs: ${String(parkTimeoutMs)}`,
      ].join('\n'))
      return path
    }

    const peerPort = await freePort()
    const first = bootWorker({ root, home, peerPort, patches: [overlay(1500, 'timeout.overlay.yml')] })
    await waitForReady(peerPort, 'expiry', first.child, first.output)
    const created = await rpc({ port: peerPort }, 'create', {
      alias: 'expiry', participant: { kind: 'peer', name: 'hub' }, requestId: 'expiry-create',
      cwd: work, chain: 'free',
      job: {
        jobId: 'expiry-job', fence: 1, expiresAt: Date.now() + 600_000, capabilities: ['read', 'write', 'shell'],
        limits: { maxSteps: 20, maxToolCalls: 40 }, mcpEndpointId: 'fixture-hub', credentialRef: 'dummy-cred',
      },
    })
    expect(created.result.ok, JSON.stringify(created.result)).toBe(true)
    if (!created.result.ok) throw new Error('create failed')
    const sessionId = (created.result.value.target as { sessionId: string }).sessionId

    // No hub answer: the park timeout expires the ask, and a later prompt gets
    // a distinct fresh ask id rather than reusing the expired one.
    await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'expiry' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'expiry-prompt-1', content: [{ type: 'text', text: 'RUN_APPROVAL' }],
    })
    const timedOut = await waitForAsk(peerPort, 'expiry', ask => ask.kind === 'approval' && ask.state === 'pending'
      && ask.sessionId === sessionId)
    await waitFor(async () => {
      const row = (await askList(peerPort, 'expiry')).find(ask => ask.askId === timedOut.askId)
      return row?.state === 'expired' && row?.settlementReason === 'park-timeout'
    }, 20_000)
    await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'expiry' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'expiry-prompt-2', content: [{ type: 'text', text: 'RUN_APPROVAL' }],
    })
    const fresh = await waitForAsk(peerPort, 'expiry', ask => ask.kind === 'approval' && ask.state === 'pending'
      && ask.sessionId === sessionId && ask.askId !== timedOut.askId)
    await answerAsk(peerPort, 'expiry', String(fresh.askId), { kind: 'approval', outcome: 'rejected' }, 'expiry-answer-1')

    // A pending ask cannot survive a host restart: the journal marks it expired
    // with the host-restarted reason and never re-delivers it.
    await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'expiry' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'expiry-prompt-3', content: [{ type: 'text', text: 'RUN_APPROVAL' }],
    })
    const pending = await waitForAsk(peerPort, 'expiry', ask => ask.kind === 'approval' && ask.state === 'pending'
      && ask.sessionId === sessionId && ask.askId !== fresh.askId)
    await stopChild(first.child)
    const restartedPort = await freePort()
    const second = bootWorker({ root, home, peerPort: restartedPort, patches: [overlay(60000, 'restart.overlay.yml')] })
    await waitForCarrier(restartedPort, 'expiry')
    const afterRestart = await askList(restartedPort, 'expiry')
    const expired = afterRestart.find(ask => ask.askId === pending.askId)
    expect(expired).toMatchObject({ state: 'expired', settlementReason: 'host-restarted' })
    expect((expired?.answeredBy as unknown)).toBeUndefined()
    await stopChild(second.child)
  })

  it('parks root approval, question, and plan asks for one hub answerer with exact-once receipts', { timeout: 300_000 }, async () => {
    buildWorkerPackages()
    const root = mkdtempSync(join(tmpdir(), 'dsh-w3-asks-'))
    roots.push(root)
    const home = join(root, 'dsh')
    const work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    seedWorker(home)

    const { llmPort } = await startFixtureMock(root, ['free-a', 'free-b', 'paid'], false)
    writeFileSync(join(home, 'pairings.yaml'), [
      'version: 1',
      'device: worker-fixture',
      'pairings:',
      '  - alias: root',
      '    peer: hub',
      '    exposure: debug',
      `    inboundToken: ${TOKEN}`,
      '    create:',
      '      freshOnly: true',
      `      cwd: ${work}`,
      '    worker:',
      '      allowedCapabilities: [read, write, shell]',
      '      maxLimits:',
      '        maxSteps: 20',
      '        maxToolCalls: 40',
      '        maxWallMs: 120000',
      '        maxTotalTokens: 80000',
      '      allowedMcpEndpoints: [fixture-hub]',
      '    routing:',
      '      allowChains: [free]',
      "      allowModels: ['fixture/*']",
      '      requireZeroPrice: true',
    ].join('\n'), { mode: 0o600 })

    const overlay = join(root, 'asks.overlay.yml')
    writeFileSync(overlay, [
      '- id: enpoi-provider-sync',
      '  config:',
      '    syncOnStart: false',
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      fixture:',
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
      '    provider: fixture',
      '    model: free-a',
      '    chain: free',
      '- id: peer-api',
      '  config:',
      '    askParkTimeoutMs: 60000',
    ].join('\n'))

    // The operator's normal policy remains authoritative; this fixture marks
    // bash as ask so the root approval pipeline is exercised.
    writeFileSync(join(home, 'settings.yaml'), [
      'enpoi-orchestration:',
      '  permissions:',
      '    tools:',
      '      bash: ask',
    ].join('\n'))

    const peerPort = await freePort()
    const { child, output } = bootWorker({ root, home, peerPort, patches: [overlay] })
    await waitForReady(peerPort, 'root', child, output)
    const job = {
      jobId: 'root-job', fence: 3, expiresAt: Date.now() + 600_000, capabilities: ['read', 'write', 'shell'],
      limits: { maxSteps: 20, maxToolCalls: 40 }, mcpEndpointId: 'fixture-hub', credentialRef: 'dummy-cred',
    }
    const created = await rpc({ port: peerPort }, 'create', {
      alias: 'root', participant: { kind: 'peer', name: 'hub' }, requestId: 'root-create',
      cwd: work, chain: 'free', job,
    })
    expect(created.result.ok, JSON.stringify(created.result)).toBe(true)
    if (!created.result.ok) throw new Error('create failed')
    const sessionId = (created.result.value.target as { sessionId: string }).sessionId
    const parentLog = () => sessionLogs(home).find(log => log.path.includes(sessionId))?.path ?? ''

    // ── approval: parked, correlated, summarised from the trusted call ──────
    const p1 = await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'root' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'prompt-approval', content: [{ type: 'text', text: 'RUN_APPROVAL' }],
    })
    expect(p1.result.ok).toBe(true)
    const approval = await waitForAsk(peerPort, 'root', ask => ask.kind === 'approval' && ask.state === 'pending')
    expect(approval).toMatchObject({
      kind: 'approval', toolName: 'bash', choices: ['allowed-once', 'allowed-always-job', 'rejected'],
      jobId: 'root-job', fence: 3, sessionId,
    })
    expect(typeof approval.askId).toBe('string')
    expect(typeof approval.callId).toBe('string')
    expect(String(approval.summary)).toMatch(/^bash: /u)
    expect(String(approval.summary)).not.toContain('RUN_APPROVAL')
    expect(String(approval.summary)).not.toContain('write outside')
    expect(String(approval.summary)).not.toContain('SUPER_SECRET_W3')
    // No local answerer races the hub: the ask is still pending after a beat.
    await new Promise(resolve => setTimeout(resolve, 1_000))
    expect((await askList(peerPort, 'root')).find(ask => ask.askId === approval.askId)?.state).toBe('pending')

    const answered = await answerAsk(peerPort, 'root', String(approval.askId), { kind: 'approval', outcome: 'allowed-once' }, 'answer-approval')
    expect(answered.result.ok, JSON.stringify(answered.result)).toBe(true)
    if (!answered.result.ok) throw new Error('answer failed')
    expect(answered.result.value).toMatchObject({ accepted: true, settled: true, replayed: false })
    await waitFor(() => readEvents(parentLog()).some(event => event.type === 'turn/end'), 90_000)
    const approvalResults = readEvents(parentLog()).filter(event => event.type === 'tool/result')
      .map(event => JSON.stringify(event.data))
    expect(approvalResults.some(text => text.includes('approved') && text.includes('isError\":false'))).toBe(true)

    // Same requestId+payload replays without re-delivery; a new requestId conflicts.
    const replay = await answerAsk(peerPort, 'root', String(approval.askId), { kind: 'approval', outcome: 'allowed-once' }, 'answer-approval')
    expect(replay.result).toMatchObject({ ok: true, value: { replayed: true } })
    const stale = await answerAsk(peerPort, 'root', String(approval.askId), { kind: 'approval', outcome: 'allowed-once' }, 'answer-approval-2')
    expect(stale.result).toMatchObject({ ok: false, error: { code: 'peer/conflict' } })
    const wrong = await answerAsk(peerPort, 'root', 'ask_does_not_exist', { kind: 'approval', outcome: 'allowed-once' }, 'answer-wrong')
    expect(wrong.result.ok).toBe(false)
    // A broad grant remains refused.
    const pBroad = await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'root' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'prompt-broad', content: [{ type: 'text', text: 'RUN_APPROVAL' }],
    })
    expect(pBroad.result.ok).toBe(true)
    const broadAsk = await waitForAsk(peerPort, 'root', ask => ask.kind === 'approval' && ask.state === 'pending'
      && ask.askId !== approval.askId)
    const broad = await answerAsk(peerPort, 'root', String(broadAsk.askId), { kind: 'approval', outcome: 'allowed-always-broad' }, 'answer-broad')
    expect(broad.result.ok).toBe(false)
    await answerAsk(peerPort, 'root', String(broadAsk.askId), { kind: 'approval', outcome: 'rejected' }, 'answer-broad-reject')
    await waitFor(() => readEvents(parentLog()).filter(event => event.type === 'turn/end').length >= 2, 90_000)

    // ── multi-question with free text ───────────────────────────────────────
    const p2 = await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'root' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'prompt-question', content: [{ type: 'text', text: 'RUN_QUESTION' }],
    })
    expect(p2.result.ok).toBe(true)
    const question = await waitForAsk(peerPort, 'root', ask => ask.kind === 'question' && ask.state === 'pending')
    const questions = question.questions as Array<{ id: string, multiSelect?: boolean, options?: unknown[] }>
    expect(questions.map(item => item.id)).toEqual(['q1', 'q2'])
    expect(questions[1]?.multiSelect).toBe(true)
    expect((question as { jobId?: string }).jobId).toBe('root-job')
    const qAnswer = await answerAsk(peerPort, 'root', String(question.askId), {
      kind: 'question',
      answer: { answers: [{ id: 'q1', selected: ['A'] }, { id: 'q2', selected: ['X', 'Y'], custom: 'free text' }] },
    }, 'answer-question')
    expect(qAnswer.result.ok, JSON.stringify(qAnswer.result)).toBe(true)
    await waitFor(() => readEvents(parentLog()).filter(event => event.type === 'turn/end').length >= 3, 90_000)
    // Match the answer text itself: a random id or path in the event can contain "q2".
    const questionText = readEvents(parentLog())
      .filter(event => event.type === 'tool/result')
      .map(event => (event.data as { message?: { content?: Array<{ text?: string }> } } | undefined)?.message?.content?.[0]?.text ?? '')
      .find(text => text.includes('"q2"')) ?? ''
    const questionValue = JSON.parse(questionText) as { answers: Array<{ id: string, selected: string[], custom?: string }> }
    expect(questionValue.answers).toEqual([
      { id: 'q1', selected: ['A'] },
      { id: 'q2', selected: ['X', 'Y'], custom: 'free text' },
    ])

    // Plan review uses the same userQuestions park/answer path, but entering
    // plan mode is a client command (`/plan on`) and the headless worker has
    // no browser/command channel. That process-level plan entry remains an
    // explicit W3a gap; the question pipeline above is the shared proof.

    await stopChild(child)
  })

  it('keeps paid and unknown-price candidates un-attempted when the free chain is exhausted', { timeout: 240_000 }, async () => {
    buildWorkerPackages()
    const root = mkdtempSync(join(tmpdir(), 'dsh-w1-runtime-'))
    roots.push(root)
    const home = join(root, 'dsh')
    const work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    seedWorker(home)

    const { llmPort, statePath } = await startFixtureMock(root, ['free-a', 'free-b', 'paid', 'premium', 'unpriced'], true)
    writeState(statePath, ['free-a', 'free-b', 'paid', 'premium', 'unpriced'], true)

    writeFileSync(join(home, 'pairings.yaml'), [
      'version: 1',
      'device: worker-fixture',
      'pairings:',
      '  - alias: runtime',
      '    peer: hub',
      '    exposure: debug',
      `    inboundToken: ${TOKEN}`,
      '    create:',
      '      freshOnly: true',
      `      cwd: ${work}`,
      '    worker:',
      '      allowedCapabilities: [read]',
      '      maxLimits:',
      '        maxSteps: 10',
      '        maxToolCalls: 25',
      '        maxWallMs: 60000',
      '        maxTotalTokens: 40000',
      '    routing:',
      '      allowChains: [free]',
      "      allowModels: ['fixture/*', 'payroute/*', 'unknownroute/*']",
    ].join('\n'), { mode: 0o600 })

    const overlay = join(root, 'runtime.overlay.yml')
    writeFileSync(overlay, [
      '- id: enpoi-provider-sync',
      '  config:',
      '    syncOnStart: false',
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      fixture:',
      '        api: openai-completions',
      `        baseURL: http://127.0.0.1:${String(llmPort)}/v1`,
      '        apiKeyEnv: DSH_WORKER_DUMMY_KEY',
      '        models:',
      ...['free-a', 'free-b'].flatMap(id => [
        `          - id: ${id}`,
        '            tools: true',
        '            input: [text]',
        '            contextWindow: 131072',
        '            maxTokens: 4096',
        '            cost: { input: 0, output: 0 }',
      ]),
      '      payroute:',
      '        api: openai-completions',
      `        baseURL: http://127.0.0.1:${String(llmPort)}/v1`,
      '        apiKeyEnv: DSH_WORKER_DUMMY_KEY',
      '        models:',
      '          - id: premium',
      '            tools: true',
      '            input: [text]',
      '            contextWindow: 131072',
      '            maxTokens: 4096',
      '            cost: { input: 9, output: 9 }',
      '      unknownroute:',
      '        api: openai-completions',
      `        baseURL: http://127.0.0.1:${String(llmPort)}/v1`,
      '        apiKeyEnv: DSH_WORKER_DUMMY_KEY',
      '        models:',
      '          - id: unpriced',
      '            tools: true',
      '            input: [text]',
      '            contextWindow: 131072',
      '            maxTokens: 4096',
      '- id: agent-default-model',
      '  config:',
      '    provider: fixture',
      '    model: free-a',
      '    chain: free',
    ].join('\n'))

    const peerPort = await freePort()
    const { child, output } = bootWorker({ root, home, peerPort, patches: [overlay] })
    await waitForReady(peerPort, 'runtime', child, output)

    // Admission permits paid/unknown routes; only the native free chain is selectable.
    const before = await freeMembers(peerPort, 'runtime')
    expect(before.members).toEqual(['fixture/free-a', 'fixture/free-b'])
    expect(before.models).toEqual(expect.arrayContaining(['payroute/premium', 'unknownroute/unpriced']))

    const created = await rpc({ port: peerPort }, 'create', {
      alias: 'runtime', participant: { kind: 'peer', name: 'hub' }, requestId: 'runtime-chain',
      cwd: work, chain: 'free',
      job: { jobId: 'runtime-chain', fence: 1, expiresAt: Date.now() + 600_000, capabilities: ['read'], limits: { maxSteps: 10, maxToolCalls: 25 } },
    })
    expect(created.result.ok).toBe(true)
    if (!created.result.ok) throw new Error('runtime create failed')
    const sessionId = (created.result.value.target as { sessionId: string }).sessionId

    const prompt = await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'runtime' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'runtime-prompt-1', content: [{ type: 'text', text: 'exhaust the free chain' }],
    })
    expect(prompt.result.ok).toBe(true)
    const parentLog = () => sessionLogs(home).find(log => log.path.includes(sessionId))?.path ?? ''
    await waitFor(() => {
      const events = readEvents(parentLog())
      return events.some(event => event.type === 'turn/end'
        && (event.data?.reason as { kind?: string } | undefined)?.kind === 'error')
    }, 90_000)

    const exhausted = readEvents(parentLog())
    const errorTurn = exhausted.find(event => event.type === 'turn/end'
      && (event.data?.reason as { kind?: string } | undefined)?.kind === 'error')
    const errorText = JSON.stringify(errorTurn)
    expect(errorText).toContain('MODEL_CHAIN_EXHAUSTED')
    expect(errorText).toContain('fixture/free-a')
    expect(errorText).toContain('fixture/free-b')

    const counts = await readCounts({ llmPort })
    expect((counts.counts['free-a'] ?? 0) + (counts.counts['free-b'] ?? 0)).toBeGreaterThan(0)
    expect(counts.counts.paid ?? 0).toBe(0)
    expect(counts.counts.premium ?? 0).toBe(0)
    expect(counts.counts.unpriced ?? 0).toBe(0)

    // Free access itself succeeds on the same chain once the fixture stops failing.
    writeState(statePath, ['free-a', 'free-b', 'paid', 'premium', 'unpriced'], false)
    const freeBefore = (counts.counts['free-a'] ?? 0) + (counts.counts['free-b'] ?? 0)
    const second = await rpc({ port: peerPort }, 'prompt', {
      target: { kind: 'alias', alias: 'runtime' }, participant: { kind: 'peer', name: 'hub' },
      requestId: 'runtime-prompt-2', content: [{ type: 'text', text: 'free succeeds' }],
    })
    expect(second.result.ok).toBe(true)
    await waitFor(() => readEvents(parentLog())
      .some(event => event.type === 'assistant/message' && JSON.stringify(event.data).includes('fixture final')), 90_000)
    const after = await readCounts({ llmPort })
    expect((after.counts['free-a'] ?? 0) + (after.counts['free-b'] ?? 0)).toBeGreaterThan(freeBefore)
    expect(after.counts.paid ?? 0).toBe(0)
    expect(after.counts.premium ?? 0).toBe(0)
    expect(after.counts.unpriced ?? 0).toBe(0)
    await stopChild(child)
  })

  it('adds and removes a native free member through the real HTTP provider-sync refresh', { timeout: 300_000 }, async () => {
    buildWorkerPackages()
    const root = mkdtempSync(join(tmpdir(), 'dsh-w1-refresh-'))
    roots.push(root)
    const home = join(root, 'dsh')
    const work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    seedWorker(home)

    const { llmPort, statePath } = await startFixtureMock(root, ['free-a', 'free-b', 'free-c'])
    writeFileSync(join(root, 'models-dev.json'), JSON.stringify({
      fixture: {
        models: Object.fromEntries(['free-a', 'free-b', 'free-c', 'free-d'].map(id => [id, {
          cost: { input: 0, output: 0 }, tool_call: true, limit: { context: 131_072, output: 4_096 },
        }]).concat([['paid', { cost: { input: 1, output: 2 }, tool_call: true, limit: { context: 131_072, output: 4_096 } }], ['unpriced', { tool_call: true, limit: { context: 131_072, output: 4_096 } }]])),
      },
    }))

    // The fixture provider lives in the worker profile patch, the same place
    // the settings service and provider-sync write.
    const profilePatch = join(home, 'profiles', 'worker', 'cordis.patch.yml')
    writeFileSync(profilePatch, `${readFileSync(profilePatch, 'utf8')}
- id: enpoi-provider-sync
  disabled: false
  config:
    syncOnStart: true
    syncDelayMs: 500
    intervalMs: 3600000
    modelsDevUrl: http://127.0.0.1:${String(llmPort)}/missing
- id: llm-pi-ai
  config:
    providers:
      fixture:
        api: openai-completions
        baseURL: http://127.0.0.1:${String(llmPort)}/v1
        apiKeyEnv: DSH_WORKER_DUMMY_KEY
        models: []
`)

    writeFileSync(join(home, 'pairings.yaml'), [
      'version: 1',
      'device: worker-fixture',
      'pairings:',
      '  - alias: hub',
      '    peer: hub',
      '    exposure: debug',
      `    inboundToken: ${TOKEN}`,
      '    create:',
      '      freshOnly: true',
      `      cwd: ${work}`,
      '    routing:',
      '      allowChains: [free]',
      "      allowModels: ['fixture/*']",
      '      requireZeroPrice: true',
    ].join('\n'), { mode: 0o600 })

    const sourcePatch = createHash('sha256').update(readFileSync(join(PROFILE_ROOT, 'cordis.patch.yml'))).digest('hex')
    const env = { DSH_MODELS_DEV_PATH: join(root, 'models-dev.json') }
    const firstPort = await freePort()
    const first = bootWorker({ root, home, peerPort: firstPort, env })
    await waitForReady(firstPort, 'hub', first.child, first.output)
    await waitFor(async () => (await freeMembers(firstPort, 'hub')).members.join(',') === 'fixture/free-a,fixture/free-b,fixture/free-c', 90_000)
    const initial = await freeMembers(firstPort, 'hub')
    expect(initial.value.selectableByThisAlias).toMatchObject({ chains: ['free'], requireZeroPrice: true })
    await stopChild(first.child)

    // Mutate only the fixture endpoint listing: remove free-b, add free-d.
    writeState(statePath, ['free-a', 'free-c', 'free-d'], false)
    const secondPort = await freePort()
    const second = bootWorker({ root, home, peerPort: secondPort, env })
    await waitForReady(secondPort, 'hub', second.child, second.output)
    await waitFor(async () => (await freeMembers(secondPort, 'hub')).members.join(',') === 'fixture/free-a,fixture/free-c,fixture/free-d', 90_000)
    const refreshed = await freeMembers(secondPort, 'hub')
    expect(refreshed.members).toEqual(['fixture/free-a', 'fixture/free-c', 'fixture/free-d'])
    expect(refreshed.models).not.toContain('fixture/free-b')
    expect(refreshed.models).toEqual(expect.arrayContaining(['fixture/free-d']))
    await stopChild(second.child)

    // The sync wrote the worker profile copy, never the source.
    const syncedPatch = readFileSync(profilePatch, 'utf8')
    expect(syncedPatch).toContain('- id: free-d')
    expect(syncedPatch).not.toContain('- id: free-b')
    expect(createHash('sha256').update(readFileSync(join(PROFILE_ROOT, 'cordis.patch.yml'))).digest('hex')).toBe(sourcePatch)
  })
})
