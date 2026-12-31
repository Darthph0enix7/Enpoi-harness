/**
 * Test a finished stick on the system it is plugged into: every native part
 * does real work, the start script brings the web page up twice, the password
 * gate refuses a wrong password, a chat survives a restart, and nothing stays
 * behind in the PC user's folders.
 *
 * usage: <node> smoke.mjs <stick-dir>
 * On a Mac, run it with a copy of the stick's Node outside the stick: the
 * removal check ejects the stick, and a program cannot rely on running from it.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { windowsQuote } from './windows-quote.mjs'

if (process.argv.length !== 3) throw new Error('usage: smoke.mjs <stick-dir>')
const stick = resolve(process.argv[2])
const windows = process.platform === 'win32'
const target = `${process.platform}-${process.arch}`
const stickNode = join(stick, 'node', target, windows ? 'node.exe' : 'node')
const require = createRequire(join(stick, 'app/lib/main.js'))
const load = async name => import(pathToFileURL(require.resolve(name)).href)
const sleep = ms => new Promise(done => setTimeout(done, ms))
const work = mkdtempSync(join(realpathSync(tmpdir()), 'stick-smoke-'))
const dataDir = join(stick, 'data')
const password = 'stick-smoke-password'
const marker = `STICK-MARKER-${randomUUID()}`
let failed = 0
let cookie
let sessionId
let pageHtml = ''

async function check(name, body) {
  const started = performance.now()
  try {
    let timer
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => { reject(new Error('the check did not end within 4 minutes')) }, 240_000)
    })
    const detail = await Promise.race([body(), limit]).finally(() => { clearTimeout(timer) })
    console.log(`PASS ${name}${detail === undefined ? '' : `: ${detail}`} (${Math.round(performance.now() - started)} ms)`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}: ${error instanceof Error ? error.stack : String(error)}`)
  }
}

function expect(condition, message) {
  if (!condition) throw new Error(message)
}

await check('search tool runs', async () => {
  const { rgPath } = await load('@vscode/ripgrep')
  writeFileSync(join(work, 'note.txt'), 'hello from the stick\n')
  const result = spawnSync(rgPath, ['--no-config', 'stick', work], { encoding: 'utf8' })
  expect(result.status === 0 && result.stdout.includes('hello from the stick'), `${result.error ?? ''} ${result.stderr ?? ''}`)
})

await check('terminal opens', async () => {
  const pty = require('node-pty')
  const [file, args] = windows ? ['cmd.exe', ['/d', '/c', 'echo PTY-OK']] : ['/bin/sh', ['-c', 'echo PTY-OK']]
  const terminal = pty.spawn(file, args, { cols: 80, rows: 24, cwd: work, env: process.env })
  let output = ''
  terminal.onData((data) => { output += data })
  await Promise.race([new Promise(done => terminal.onExit(done)), sleep(20_000)])
  for (let i = 0; i < 20 && !output.includes('PTY-OK'); i++) await sleep(100)
  expect(output.includes('PTY-OK'), `terminal printed ${JSON.stringify(output)}`)
})

await check('images convert', async () => {
  const { default: sharp } = await load('sharp')
  const image = await sharp({ create: { width: 64, height: 64, channels: 3, background: 'red' } }).resize(16).png().toBuffer()
  expect(image.length > 50, 'empty image')
})

await check('system library access loads', async () => { await load('koffi') })

await check('runtime internals load', async () => { await load('node-addon-require-builtin') })

if (!windows) {
  await check('chat files lock on the stick', async () => {
    const { tryLockExclusive } = await load('@deepseek-ai/node-addon-system/flock')
    const path = join(stick, '.lock-test')
    const first = openSync(path, 'w')
    const second = openSync(path, 'r+')
    try {
      await tryLockExclusive(first)
      let refused = false
      try { await tryLockExclusive(second) } catch { refused = true }
      expect(refused, 'a second lock was granted')
    } finally {
      closeSync(first)
      closeSync(second)
      rmSync(path, { force: true })
    }
  })
}

const home = join(work, 'home')
const temp = join(work, 'temp')
const workspace = join(work, 'workspace')
for (const dir of [home, temp, workspace]) mkdirSync(dir)
// On a Mac the run folder sits in /tmp, not in TMPDIR (see defaultTempBase in apps/usb).
const runBase = process.platform === 'darwin' ? '/tmp' : temp
const runFoldersAtStart = new Set(readdirSync(runBase))
// Node then reports every program the stick starts; the result lists them.
const env = { ...process.env, HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp, NODE_DEBUG: 'child_process' }
if (windows) Object.assign(env, { USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local') })
const script = join(stick, { linux: 'start-linux.sh', darwin: 'Start Mac.command', win32: 'Start Windows.cmd' }[process.platform])

/** Programs the harness started, from Node's own debug output. */
function startedPrograms(output) {
  const found = [...output.matchAll(/^CHILD_PROCESS \d+: spawn(?:Sync)? \{[\s\S]*?^\}/gm)].map(([block]) => {
    const file = /\bfile: '([^']*)'/.exec(block)?.[1] ?? '?'
    const args = /\bargs: \[([\s\S]*?)\n? *\],?\n/.exec(block)?.[1] ?? ''
    return `${file} ${args.replace(/\s+/g, ' ').trim()}`.slice(0, 220)
  })
  return [...new Set(found)]
}

/** Hide Node's debug blocks (they list the whole environment) and launch tokens. */
function visibleOutput(output) {
  return output
    .replace(/^CHILD_PROCESS \d+: [\s\S]*?^\}\r?\n/gm, '')
    .replace(/^CHILD_PROCESS .*$/gm, '')
    .replace(/token=[^\s]*/g, 'token=...')
}

/** Launcher phase timings printed by the stick (no secrets). */
function timingsOf(output) {
  return /^Enpoi stick: timings (.+)$/m.exec(output)?.[1] ?? ''
}

/** Processes still running from this stick (Linux /proc scan). */
function stickProcesses(stickDir) {
  if (process.platform !== 'linux') return []
  const needle = join(stickDir, 'app')
  const found = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (pid === process.pid) continue
    try {
      const cmd = readFileSync(`/proc/${name}/cmdline`, 'utf8').replaceAll('\0', ' ')
      if (cmd.includes(needle) && (cmd.includes('main.js') || cmd.includes('attach-client.js') || cmd.includes('dsh-tui') || cmd.includes('start-linux'))) {
        found.push(`${pid} ${cmd.slice(0, 200)}`)
      }
    } catch { /* process exited */ }
  }
  return found
}

async function noStickProcesses(stickDir) {
  await waitFor(() => stickProcesses(stickDir).length === 0, 10_000, 'no stick processes left')
}

function launchWith(args, passwordLines) {
  const child = windows
    ? spawn('cmd.exe', ['/d', '/s', '/c', `"${[script, ...args].map(windowsQuote).join(' ')}"`], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsVerbatimArguments: true })
    : spawn(script, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stdin.on('error', () => {})
  child.stdin.write(`${passwordLines.join('\n')}\n`)
  return child
}

function launch(passwordLines) {
  return launchWith(['--no-open', '--workspace', workspace], passwordLines)
}

/** Spawn the stick start script in a pty so the interactive question and TUI work. */
function startPty(args) {
  const pty = require('node-pty')
  const ptyEnv = { ...env, TERM: 'xterm-256color' }
  delete ptyEnv.NODE_DEBUG
  const ptyArgs = windows ? `/d /s /c "${[script, ...args].map(windowsQuote).join(' ')}"` : args
  const child = pty.spawn(windows ? 'cmd.exe' : script, ptyArgs, { cols: 120, rows: 30, cwd: work, env: ptyEnv })
  let output = ''
  child.onData((data) => { output += data })
  let exited = false
  const exitPromise = new Promise((resolve) => { child.onExit((event) => { exited = true; resolve(event) }) })
  return { child, output: () => output, exited: () => exited, exitPromise }
}

/** Spawn the stick's enpoi attach client in a pty. */
function enpoiPty(args = []) {
  const pty = require('node-pty')
  const ptyEnv = { ...env, TERM: 'xterm-256color' }
  delete ptyEnv.NODE_DEBUG
  const enpoiScript = join(stick, windows ? 'enpoi.cmd' : 'enpoi')
  const ptyArgs = windows ? `/d /s /c "${[enpoiScript, ...args].map(windowsQuote).join(' ')}"` : args
  const child = pty.spawn(windows ? 'cmd.exe' : enpoiScript, ptyArgs, { cols: 120, rows: 30, cwd: work, env: ptyEnv })
  let output = ''
  child.onData((data) => { output += data })
  let exited = false
  const exitPromise = new Promise((resolve) => { child.onExit((event) => { exited = true; resolve(event) }) })
  return { child, output: () => output, exited: () => exited, exitPromise }
}

/** Spawn the stick's enpoi attach client with pipes (non-TTY). */
function enpoiPipes(args = []) {
  const enpoiScript = join(stick, windows ? 'enpoi.cmd' : 'enpoi')
  const child = windows
    ? spawn('cmd.exe', ['/d', '/s', '/c', `"${[enpoiScript, ...args].map(windowsQuote).join(' ')}"`], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsVerbatimArguments: true })
    : spawn(enpoiScript, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stdin.on('error', () => {})
  return child
}

async function waitPty(pty, pattern, timeoutMs) {
  const started = performance.now()
  while (!pattern.test(pty.output())) {
    if (pty.exited()) throw new Error(`pty ended early; output:\n${visibleOutput(pty.output())}`)
    if (performance.now() - started > timeoutMs) throw new Error(`pty timed out waiting for ${pattern}; output:\n${visibleOutput(pty.output())}`)
    await sleep(100)
  }
}

async function stop(child, exited) {
  if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
  else child.kill('SIGTERM')
  const code = await Promise.race([exited, sleep(20_000).then(() => 'timeout')])
  if (code === 'timeout') {
    child.kill('SIGKILL')
    throw new Error('did not stop within 20 s')
  }
  if (!windows) expect(code === 0, `stopped with exit code ${code}`)
}

async function rpc(url, cookieValue, endpoint, args) {
  const rpcId = randomUUID()
  const target = new URL(`api/${endpoint}`, url)
  const response = await fetch(target, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieValue },
    body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${endpoint}: HTTP ${response.status}: ${text.slice(0, 200)}`)
  const full = JSON.parse(text)
  if (full.result?.ok !== true) throw new Error(`${endpoint}: ${JSON.stringify(full.result?.error ?? full).slice(0, 300)}`)
  return full.result.value
}

function originOf(url) {
  return new URL(url).origin
}

async function finishRequest(url, cookieValue, body = {}, origin = originOf(url)) {
  const headers = { 'content-type': 'application/json' }
  if (cookieValue !== undefined) headers.cookie = cookieValue
  if (origin !== undefined) headers.origin = origin
  return fetch(new URL('/__enpoi-stick-finish', url), {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

async function startFakeModel() {
  const server = createServer((request, response) => {
    if (request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] }))
      return
    }
    if (request.url === '/v1/chat/completions') {
      // Hang: the agent turn stays running without a real provider.
      request.on('close', () => {})
      return
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    close: () => new Promise((resolve) => {
      server.close(() => { resolve() })
      server.closeAllConnections?.()
    }),
  }
}

async function openTerminal(url, cookieValue, key, sessionId) {
  const response = await fetch(new URL('/enpoi-terminal/api/open', url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieValue },
    body: JSON.stringify({ key, sessionId, cwd: workspace }),
  })
  const body = await response.json()
  expect(response.ok && body.ok === true, `terminal open answered ${response.status}: ${JSON.stringify(body)}`)
  const wsModule = await load('ws')
  const WebSocket = wsModule.WebSocket ?? wsModule.default
  const wsUrl = new URL('/enpoi-terminal/ws', url)
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
  wsUrl.searchParams.set('key', key)
  const socket = new WebSocket(wsUrl, { headers: { cookie: cookieValue } })
  await new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  return { socket, pid: body.value.pid }
}

async function openPage(url) {
  const denied = await fetch(new URL('/', url), { redirect: 'manual' })
  expect(denied.status === 401, `without the token the page answered ${denied.status}`)
  const entry = await fetch(url, { redirect: 'manual' })
  const cookieValue = entry.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  const page = entry.status >= 300 && entry.status < 400
    ? await fetch(new URL(entry.headers.get('location'), url), { headers: { cookie: cookieValue } })
    : entry
  const html = await page.text()
  pageHtml = html
  expect(page.status === 200 && /<script/i.test(html), `page answered ${page.status}: ${html.slice(0, 200)}`)
  const asset = /(?:src|href)="([^"]+\.js)"/.exec(html)?.[1]
  expect(asset !== undefined, 'the page names no script')
  const code = await fetch(new URL(asset, url), { headers: { cookie: cookieValue } })
  expect(code.status === 200, `${asset} answered ${code.status}`)
  return cookieValue
}

/** Launch the stick's own node directly so the smoke harness can inject a machine id. */
function launchDirect(machineId, passwordLines, extraEnv = {}, dataDirOverride = dataDir) {
  const args = [
    join(stick, 'app/lib/main.js'),
    '--data', dataDirOverride,
    '--workspace', workspace,
    '--no-open',
    '--test-machine-id', machineId,
  ]
  const child = spawn(stickNode, args, {
    env: { ...env, DSH_USB_TEST_HARNESS: '1', ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdin.on('error', () => {})
  child.stdin.write(`${passwordLines.join('\n')}\n`)
  return child
}

async function killHard(child, exited) {
  if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
  else child.kill('SIGKILL')
  const code = await Promise.race([exited, sleep(20_000).then(() => 'timeout')])
  if (code === 'timeout') throw new Error('did not end within 20 s')
}

/** Run a program without blocking this script's own timers and requests. */
function run(file, args) {
  return new Promise((done) => {
    const child = spawn(file, args, { stdio: 'ignore' })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      done({ status: 'timeout' })
    }, 60_000)
    child.once('error', () => { clearTimeout(timer); done({ status: null }) })
    child.once('exit', (status) => { clearTimeout(timer); done({ status }) })
  })
}

async function waitFor(check, ms, label) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value !== undefined && value !== false) return value
    if (Date.now() >= deadline) throw new Error(`timeout: ${label}`)
    await sleep(50)
  }
}

/** Total size of the stored chats on the stick; a file may vanish while it is counted. */
function storedChatBytes() {
  let total = 0
  for (const entry of readdirSync(join(dataDir, 'home', 'sessions'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    try { total += statSync(join(entry.parentPath, entry.name)).size } catch { /* replaced meanwhile */ }
  }
  return total
}

/** Wait until the stored chats grew past `before` and then stayed unchanged for two seconds. */
async function chatsSettled(before) {
  const started = performance.now()
  let size = before
  let changedAt
  while (changedAt === undefined || performance.now() - changedAt < 2_000) {
    if (performance.now() - started > 60_000) throw new Error(`the chat was not stored within 60 s (${before} to ${size} bytes)`)
    const next = storedChatBytes()
    if (next !== size) { size = next; changedAt = performance.now() }
    await sleep(50)
  }
  return Math.round(changedAt - started)
}

async function startOwner() {
  const { RelayServer } = await load('@deepseek-ai/dsh-api-relay/server')
  const { PairStore } = await load('@deepseek-ai/dsh-api-peer')
  const { StickAccessOwner } = await load('@deepseek-ai/dsh-api-stick-access')
  const relayDir = join(work, 'relay')
  mkdirSync(relayDir, { recursive: true })
  const server = new RelayServer({
    statePath: join(relayDir, 'relay.json'),
    host: '127.0.0.1',
    port: 0,
    heartbeatIntervalMs: 100,
    idleTimeoutMs: 5000,
    signinTimeoutMs: 1000,
    ticketTtlMs: 1000,
    failedSigninWindowMs: 1000,
    maxFailedSignins: 5,
  })
  const address = await server.listen()
  const relayUrl = `ws://127.0.0.1:${String(address.port)}`
  const connectionsDir = join(relayDir, 'connections')
  const pairStore = new PairStore({
    connectionsDir,
    identityPath: join(connectionsDir, 'identity.json'),
    pairsDir: join(connectionsDir, 'pairs'),
  })
  const identity = pairStore.identity()
  server.addOwner({ deviceId: identity.deviceId, name: identity.name, ed25519Public: identity.keys.ed25519Public })
  const owner = new StickAccessOwner({
    pairStore,
    storeDir: join(relayDir, 'stick-access'),
    relayUrl,
    remoteEnabled: () => true,
    relayClient: { reconnect: { initialMs: 10, maxMs: 50, jitter: 0 }, heartbeatTimeoutMs: 1000, signinTimeoutMs: 500 },
  })
  owner.start()
  await owner.whenRelayReady()
  return {
    owner,
    close: async () => {
      owner.stop()
      await server.close()
    },
  }
}

async function waitForUrl(child, output, started) {
  let url
  while (url === undefined && child.exitCode === null && performance.now() - started < 120_000) {
    await sleep(100)
    url = /^dsh web: (http:\/\/127\.0\.0\.1:\d+\S*)\r?\n/m.exec(typeof output === 'function' ? output() : output)?.[1]
  }
  return url
}

await check('first start shows the web page and stores a chat', async () => {
  const fresh = !existsSync(join(dataDir, 'key.json'))
  const started = performance.now()
  const child = launch(fresh ? [password, password] : [password])
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  let firstOutputAt
  const onData = (data) => {
    if (firstOutputAt === undefined) firstOutputAt = Math.round(performance.now() - started)
    output += data
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  const visible = () => visibleOutput(output)
  try {
    let url
    while (url === undefined && child.exitCode === null && performance.now() - started < 120_000) {
      await sleep(100)
      url = /^dsh web: (http:\/\/127\.0\.0\.1:\d+\S*)\r?\n/m.exec(output)?.[1]
    }
    expect(url !== undefined, `no address; output:\n${visible()}`)
    const ready = Math.round(performance.now() - started)
    cookie = await openPage(url)
    await sleep(2_000)
    expect(child.exitCode === null, `ended by itself; output:\n${visible()}`)
    if (fresh) expect(output.includes('New password'), 'first start did not ask for a new password')
    else expect(!output.includes('New password'), 'later start asked for a new password')
    const created = await rpc(url, cookie, 'session/create', { request: { cwd: workspace } })
    sessionId = created.sessionId
    await rpc(url, cookie, 'session/prompt', {
      request: {
        requestId: randomUUID(),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: `Remember this unique marker: ${marker}. Reply with exactly: OK.` }],
      },
    })
    let found = false
    for (let i = 0; i < 40 && !found; i++) {
      await sleep(500)
      try {
        const history = await rpc(url, cookie, 'session/page', { request: { address: { kind: 'session', sessionId }, maxMessages: 50 } })
        found = JSON.stringify(history).includes(marker)
      } catch {
        // Retry until the prompt is persisted.
      }
    }
    expect(found, 'the chat marker was not stored')
    const programs = startedPrograms(output)
    const timings = timingsOf(output)
    return `prompt after ${firstOutputAt ?? '?'} ms, ready after ${ready} ms${timings === '' ? '' : `, ${timings}`}${programs.length === 0 ? '' : `, started:\n  ${programs.join('\n  ')}\n `}`
  } finally {
    await stop(child, exited)
  }
})

await check('wrong password is refused', async () => {
  expect(existsSync(join(dataDir, 'key.json')), 'no key file after the first start')
  const child = launch(['wrong-password', 'wrong-password', 'wrong-password', ''])
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  if (windows) {
    // The start script asks for a key only once the harness itself has ended; the input is still open here.
    for (let i = 0; i < 300 && !/too many wrong attempts[\s\S]*\. \. \./.test(output); i++) await sleep(100)
    const asked = /too many wrong attempts[\s\S]*\. \. \./.test(output)
    if (!asked) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
    expect(asked, `the harness did not end; output:\n${visibleOutput(output)}`)
    child.stdin.end('\r\n')
  }
  const code = await Promise.race([exited, sleep(30_000).then(() => 'timeout')])
  if (code === 'timeout') {
    if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
    else child.kill('SIGKILL')
    throw new Error(`wrong password did not exit; output:\n${visibleOutput(output)}`)
  }
  expect(output.includes('Wrong password'), `no wrong-password message; output:\n${visibleOutput(output)}`)
  expect(output.includes('too many wrong attempts'), `no give-up message; output:\n${visibleOutput(output)}`)
  if (!windows) expect(code === 1, `wrong password exited with ${code}`)
  return `exit ${code}`
})

await check('second start shows the web page and opens the chat', async () => {
  const started = performance.now()
  const child = launch([password])
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  let firstOutputAt
  const onData = (data) => {
    if (firstOutputAt === undefined) firstOutputAt = Math.round(performance.now() - started)
    output += data
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  const visible = () => visibleOutput(output)
  try {
    let url
    while (url === undefined && child.exitCode === null && performance.now() - started < 120_000) {
      await sleep(100)
      url = /^dsh web: (http:\/\/127\.0\.0\.1:\d+\S*)\r?\n/m.exec(output)?.[1]
    }
    expect(url !== undefined, `no address; output:\n${visible()}`)
    const ready = Math.round(performance.now() - started)
    expect(!output.includes('New password'), 'second start asked for a new password')
    const cookieValue = await openPage(url)
    await sleep(2_000)
    expect(child.exitCode === null, `ended by itself; output:\n${visible()}`)
    const history = await rpc(url, cookieValue, 'session/page', { request: { address: { kind: 'session', sessionId }, maxMessages: 50 } })
    expect(JSON.stringify(history).includes(marker), 'the chat did not open with its content')
    const list = await rpc(url, cookieValue, 'session/list', { request: { limit: 10 } })
    expect(JSON.stringify(list).includes(sessionId), 'the chat is missing from the session list')
    const programs = startedPrograms(output)
    const timings = timingsOf(output)
    return `prompt after ${firstOutputAt ?? '?'} ms, ready after ${ready} ms${timings === '' ? '' : `, ${timings}`}${programs.length === 0 ? '' : `, started:\n  ${programs.join('\n  ')}\n `}`
  } finally {
    await stop(child, exited)
  }
})

await check('slim profile starts with free models and no removed pages', async () => {
  const child = launch([password])
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  try {
    const started = performance.now()
    const url = await waitForUrl(child, () => output, started)
    expect(url !== undefined, `stick did not start; output:\n${visibleOutput(output)}`)
    const cookieValue = await openPage(url)
    const removed = [
      'ui-settings-models', 'ui-agent-preset', 'ui-plugin-manager', 'mcp-manager',
      'ui-settings-shell', 'ui-settings-agent-loop', 'ui-settings-subagent',
      'ui-settings-web-search', 'ui-entry-customization', 'ui-sidebar-browser',
    ]
    for (const name of removed) expect(!pageHtml.includes(name), `removed page still in the boot graph: ${name}`)
    for (const name of ['ui-chat', 'ui-sidebar-files', 'ui-brand-enpoi', 'remote-connection', 'ui-subagent', 'ui-model-selection']) {
      expect(pageHtml.includes(name), `kept page missing from the boot graph: ${name}`)
    }
    const general = await rpc(url, cookieValue, 'settings/describeNamespace', { ns: 'ui-settings-general' })
    expect(general?.value?.onboardingCompleted === '2026-10-03.1', `onboarding marker was ${JSON.stringify(general?.value?.onboardingCompleted)}`)
    expect(pageHtml.slice(0, pageHtml.indexOf('</head>')).includes('__enpoiStick = true'), 'the page head does not say it runs on the stick')
    const catalog = await waitFor(async () => {
      try {
        const value = await rpc(url, cookieValue, 'session/modelCatalog', {})
        const groups = value?.groups ?? []
        const free = groups.flatMap(group => (group.models ?? []).map(model => ({ provider: group.id, ...model })))
          .filter(model => String(model.id).endsWith(':free') || model.cost?.input === 0)
        return free.length > 0 ? { value, free } : undefined
      } catch {
        return undefined
      }
    }, 30_000, 'free model listed')
    expect(catalog.free.some(model => model.provider === 'kilo'), `no free Kilo model in ${JSON.stringify(catalog.free).slice(0, 300)}`)
    const selection = catalog.value.default ?? {}
    expect(selection.chain === 'free' || String(selection.model ?? '').endsWith(':free'), `default model is not free: ${JSON.stringify(selection)}`)
    return `free models: ${catalog.free.length}, default ${JSON.stringify(selection)}`
  } finally {
    await stop(child, exited)
  }
})

await check('PC B after an abrupt end opens the chat and inherits no approval', async () => {
  const owner = await startOwner()
  const secret = `STICK-SECRET-${randomUUID()}`
  const relayMarker = `STICK-RELAY-${randomUUID()}`
  let childA
  let childB
  let exitedA
  let exitedB
  try {
    // PC A: approve, choose a non-default mode, store a key and a chat.
    childA = launchDirect('machine-A', [password])
    exitedA = new Promise(done => childA.once('exit', done))
    let outputA = ''
    childA.stdout.on('data', (data) => { outputA += data })
    childA.stderr.on('data', (data) => { outputA += data })
    const startedA = performance.now()
    const urlA = await waitForUrl(childA, () => outputA, startedA)
    expect(urlA !== undefined, `PC A did not start; output:\n${visibleOutput(outputA)}`)
    const cookieA = await openPage(urlA)
    const card = await rpc(urlA, cookieA, 'stickAccessStick/card', {})
    const registered = await owner.owner.registerStick(card, { mode: 'ticket' })
    expect(registered.invite !== undefined, 'owner did not return an invite')
    await rpc(urlA, cookieA, 'stickAccessStick/importInvite', { invite: registered.invite })
    const pendingA = await waitFor(() => owner.owner.listPending()[0], 10_000, 'PC A pending')
    expect(pendingA.machineId === 'machine-A', `PC A machine id was ${String(pendingA.machineId)}`)
    const grantA = await owner.owner.approve(pendingA.stickId, { linkId: pendingA.linkId })
    await waitFor(async () => (await rpc(urlA, cookieA, 'stickAccessStick/state', {})).state === 'approved', 10_000, 'PC A approved')
    const off = await rpc(urlA, cookieA, 'stickAccessStick/setMode', { mode: 'off' })
    expect(off.mode === 'off', `PC A mode was ${String(off.mode)}`)
    await rpc(urlA, cookieA, 'credentials/set', { ref: 'ENPOI_TEST_KEY', value: secret })
    expect(existsSync(join(dataDir, 'home', '.credentials.yaml')), 'credential file is not in the encrypted folder')
    expect(!readFileSync(join(dataDir, 'home', '.credentials.yaml')).includes(Buffer.from(secret)), 'credential is plaintext on the stick')
    expect(!existsSync(join(home, '.credentials.yaml')), 'credential was written to the PC home')
    const created = await rpc(urlA, cookieA, 'session/create', { request: { cwd: workspace } })
    const relaySessionId = created.sessionId
    const bytesBefore = storedChatBytes()
    await rpc(urlA, cookieA, 'session/prompt', {
      request: {
        requestId: randomUUID(),
        sessionId: relaySessionId,
        mode: 'queue',
        content: [{ type: 'text', text: `Remember this unique marker: ${relayMarker}. Reply with exactly: OK.` }],
      },
    })
    await waitFor(async () => {
      try {
        const history = await rpc(urlA, cookieA, 'session/page', { request: { address: { kind: 'session', sessionId: relaySessionId }, maxMessages: 50 } })
        return JSON.stringify(history).includes(relayMarker)
      } catch {
        return false
      }
    }, 20_000, 'PC A chat stored')
    // The page answers from memory; a slow stick needs longer to store the message.
    const storedAfter = await chatsSettled(bytesBefore)

    // Abrupt end: no graceful shutdown, as when the stick is pulled.
    await killHard(childA, exitedA)
    childA = undefined

    // PC B: same stick, another machine id. It must ask again.
    childB = launchDirect('machine-B', [password])
    exitedB = new Promise(done => childB.once('exit', done))
    let outputB = ''
    childB.stdout.on('data', (data) => { outputB += data })
    childB.stderr.on('data', (data) => { outputB += data })
    const startedB = performance.now()
    const urlB = await waitForUrl(childB, () => outputB, startedB)
    expect(urlB !== undefined, `PC B did not start; output:\n${visibleOutput(outputB)}`)
    const cookieB = await openPage(urlB)
    const stateB = await waitFor(async () => {
      const state = await rpc(urlB, cookieB, 'stickAccessStick/state', {})
      return state.state === 'waiting' ? state : undefined
    }, 10_000, 'PC B waiting')
    expect(stateB.state === 'waiting', `PC B state was ${String(stateB.state)}`)
    expect(stateB.grant === undefined, 'PC B inherited a grant')
    expect(stateB.connectedDevice === undefined, 'PC B inherited a connected device')
    expect(stateB.mode === 'allow', `PC B mode was ${String(stateB.mode)}`)
    const pendingB = await waitFor(() => owner.owner.listPending().find(request => request.machineId === 'machine-B'), 10_000, 'PC B pending')
    expect(pendingB.stickId === pendingA.stickId, 'PC B pending names another stick')
    expect(owner.owner.listGrants().length === 1, `owner has ${owner.owner.listGrants().length} grants`)
    expect(owner.owner.listGrants()[0]?.grantId === grantA.grantId, 'PC A grant changed')
    expect(owner.owner.listGrants()[0]?.machineId === 'machine-A', 'PC A grant machine id changed')

    // The old chat opens and its content is readable on PC B.
    const historyB = await rpc(urlB, cookieB, 'session/page', { request: { address: { kind: 'session', sessionId: relaySessionId }, maxMessages: 50 } })
    expect(JSON.stringify(historyB).includes(relayMarker), `the chat from PC A did not open on PC B; last write after ${storedAfter} ms; ${JSON.stringify(historyB).slice(0, 600)}`)
    const listB = await rpc(urlB, cookieB, 'session/list', { request: { limit: 10 } })
    expect(JSON.stringify(listB).includes(relaySessionId), 'the chat from PC A is missing from the list on PC B')
    // A key added on the stick is stored encrypted and works on PC B.
    const described = await rpc(urlB, cookieB, 'credentials/describe', { refs: ['ENPOI_TEST_KEY'] })
    expect(described.ENPOI_TEST_KEY?.configured === true, 'the key added on PC A is not available on PC B')
    return `PC A grant ${grantA.grantId.slice(0, 8)}, PC B waiting with mode ${stateB.mode}, chat stored after ${storedAfter} ms`
  } finally {
    if (childA !== undefined) await killHard(childA, exitedA).catch(() => {})
    if (childB !== undefined) await stop(childB, exitedB).catch(() => {})
    await owner.close()
  }
})

await check('a prepared stick folder enrols once and deletes enrol.json', async () => {
  const owner = await startOwner()
  const enrolPath = join(dataDir, 'enrol.json')
  const invitePath = join(dataDir, 'home', 'stick-access', 'invite.txt')
  rmSync(enrolPath, { force: true })
  rmSync(invitePath, { force: true })
  let child
  let exited
  let second
  let exitedSecond
  try {
    const prepared = await owner.owner.prepareStick(dataDir)
    expect(prepared.path === enrolPath, `prepareStick wrote ${prepared.path}`)
    expect(existsSync(enrolPath), 'enrol.json was not written')
    // exFAT stores no permissions, so compare with what this disk gives a private file.
    const probePath = join(dataDir, 'mode-probe')
    writeFileSync(probePath, '', { mode: 0o600 })
    const privateMode = statSync(probePath).mode & 0o777
    rmSync(probePath)
    expect((statSync(enrolPath).mode & 0o777) === privateMode, `enrol.json mode was ${(statSync(enrolPath).mode & 0o777).toString(8)}, expected ${privateMode.toString(8)}`)
    const enrolText = readFileSync(enrolPath, 'utf8')
    const secret = JSON.parse(enrolText).secret
    expect(typeof secret === 'string' && secret.length > 20, 'enrol.json has no secret')

    child = launchDirect('machine-enrol', [password])
    exited = new Promise(done => child.once('exit', done))
    let output = ''
    child.stdout.on('data', (data) => { output += data })
    child.stderr.on('data', (data) => { output += data })
    const url = await waitForUrl(child, () => output, performance.now())
    expect(url !== undefined, `enrolment stick did not start; output:\n${visibleOutput(output)}`)
    const cookieValue = await openPage(url)
    const pending = await waitFor(() => owner.owner.listPending().find(request => request.machineId === 'machine-enrol'), 15_000, 'enrolment pending')
    await owner.owner.approve(pending.stickId, { linkId: pending.linkId })
    const state = await waitFor(async () => {
      const current = await rpc(url, cookieValue, 'stickAccessStick/state', {})
      return current.state === 'approved' ? current : undefined
    }, 15_000, 'enrolment approved')
    expect(state.enrolment === 'done', `enrolment state was ${String(state.enrolment)}`)
    expect(state.hasEnrolment === true, 'stick did not report its enrolment')
    expect(state.lastError === undefined, `stick reported ${String(state.lastError)}`)
    expect(!existsSync(enrolPath), 'enrol.json was not deleted after enrolment')
    expect(existsSync(invitePath), 'the invite was not saved after enrolment')
    const storeText = readFileSync(join(work, 'relay', 'stick-access', 'enrolments.json'), 'utf8')
    expect(!storeText.includes(secret), 'the owner still stores the enrolment secret')
    const relayText = readFileSync(join(work, 'relay', 'relay.json'), 'utf8')
    expect(!relayText.includes(secret), 'the relay stores the enrolment secret')
    expect(relayText.includes('usedEnrolments'), 'the relay did not record the used enrolment')
    await stop(child, exited)
    child = undefined

    // A second stick with the same enrol.json is refused and reported.
    const secondDir = join(work, 'stick-two')
    mkdirSync(secondDir, { recursive: true })
    writeFileSync(join(secondDir, 'enrol.json'), enrolText)
    second = launchDirect('machine-two', [password, password], {}, secondDir)
    exitedSecond = new Promise(done => second.once('exit', done))
    let outputSecond = ''
    second.stdout.on('data', (data) => { outputSecond += data })
    second.stderr.on('data', (data) => { outputSecond += data })
    const urlSecond = await waitForUrl(second, () => outputSecond, performance.now())
    expect(urlSecond !== undefined, `second stick did not start; output:\n${visibleOutput(outputSecond)}`)
    const cookieSecond = await openPage(urlSecond)
    const failed = await waitFor(async () => {
      const current = await rpc(urlSecond, cookieSecond, 'stickAccessStick/state', {})
      return current.enrolment === 'failed' ? current : undefined
    }, 15_000, 'second enrolment refused')
    expect(String(failed.lastError).includes('enrol-used'), `second stick error was ${String(failed.lastError)}`)
    await waitFor(() => owner.owner.lastEnrolError !== undefined, 5_000, 'owner reuse report')
    expect(String(owner.owner.lastEnrolError).includes('second use refused'), `owner report was ${String(owner.owner.lastEnrolError)}`)
    return `enrolled ${pending.stickId.slice(0, 8)}, second use refused`
  } finally {
    if (child !== undefined) await stop(child, exited).catch(() => {})
    if (second !== undefined) await stop(second, exitedSecond).catch(() => {})
    await owner.close()
  }
})

await check('terminal UI starts and exits cleanly', async () => {
  const pty = require('node-pty')
  const args = ['--terminal', '--workspace', workspace]
  const ptyEnv = { ...env, TERM: 'xterm-256color' }
  delete ptyEnv.NODE_DEBUG
  const ptyArgs = windows ? `/d /s /c "${[script, ...args].map(windowsQuote).join(' ')}"` : args
  const child = pty.spawn(windows ? 'cmd.exe' : script, ptyArgs, { cols: 120, rows: 30, cwd: work, env: ptyEnv })
  let output = ''
  child.onData((data) => { output += data })
  let exited = false
  const exitPromise = new Promise((resolve) => { child.onExit((event) => { exited = true; resolve(event) }) })
  const started = performance.now()
  const waitFor = async (pattern, timeoutMs) => {
    while (!pattern.test(output)) {
      if (exited) throw new Error(`terminal UI ended early; output:\n${visibleOutput(output)}`)
      if (performance.now() - started > timeoutMs) throw new Error(`terminal UI timed out waiting for ${pattern}; output:\n${visibleOutput(output)}`)
      await sleep(100)
    }
  }
  try {
    await waitFor(/Password:/, 60_000)
    await sleep(100)
    child.write(`${password}\r`)
    await waitFor(/Say something|Sessions/, 60_000)
    const ready = Math.round(performance.now() - started)
    expect(!output.includes('Welcome to ENPOI Harness') && !output.includes('Step 1 of'), `the first-run wizard appeared; output:\n${visibleOutput(output)}`)
    await sleep(1_000)
    child.write('\x03')
    await sleep(500)
    child.write('\x03')
    let result = await Promise.race([exitPromise, sleep(15_000).then(() => 'timeout')])
    if (result === 'timeout') {
      child.write('\x03')
      await sleep(500)
      child.write('\x03')
      result = await Promise.race([exitPromise, sleep(10_000).then(() => 'timeout')])
    }
    expect(result !== 'timeout', `terminal UI did not exit; output:\n${visibleOutput(output)}`)
    if (!windows) expect(result.exitCode === 0, `terminal UI exited with ${result.exitCode}`)
    const left = [home, temp, workspace].flatMap(dir => readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(entry => !entry.isDirectory()).map(entry => join(entry.parentPath, entry.name)))
    expect(left.length === 0, `terminal UI left files:\n${left.slice(0, 20).join('\n')}`)
    const timings = timingsOf(output)
    return `ready after ${ready} ms${timings === '' ? '' : `, ${timings}`}`
  } finally {
    if (!exited) {
      if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
      else child.kill()
    }
  }
})

await check('a hard kill leaves no temporary files on the PC', async () => {
  const before = new Set(readdirSync(runBase))
  const child = launch([password])
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  try {
    for (let i = 0; i < 1200 && !/^dsh web: /m.test(output) && child.exitCode === null; i++) await sleep(100)
    // The folder name carries the harness's own process id; the start script may be its parent.
    const folder = readdirSync(runBase).find(name => !before.has(name) && /^enpoi-stick-\d+-/.test(name))
    expect(folder !== undefined, `no temporary folder; output:\n${visibleOutput(output)}`)
    writeFileSync(join(runBase, folder, 'left-over.txt'), marker)
    process.kill(Number(/^enpoi-stick-(\d+)-/.exec(folder)[1]), 'SIGKILL')
    const killed = performance.now()
    while (existsSync(join(runBase, folder)) && performance.now() - killed < 15_000) await sleep(100)
    expect(!existsSync(join(runBase, folder)), 'the temporary folder is still there after 15 s')
    await noStickProcesses(stick)
    return `deleted after ${Math.round(performance.now() - killed)} ms`
  } finally {
    if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
    else child.kill('SIGKILL')
    await Promise.race([exited, sleep(10_000)])
  }
})

await check('data is on the stick', () => {
  expect(existsSync(join(dataDir, 'key.json')), 'no key file in the data folder')
  expect(existsSync(join(dataDir, 'home/profiles/usb/package.json')), 'no profile in the data folder')
})

await check('no plaintext in the data folder', () => {
  const needles = [
    Buffer.from(marker),
    Buffer.from(workspace),
    Buffer.from('"type":"session'),
    Buffer.from(password),
  ]
  const hits = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile()) {
        const body = readFileSync(path)
        for (const needle of needles) if (body.includes(needle)) hits.push(`${path}: ${needle.toString()}`)
      }
    }
  }
  walk(dataDir)
  expect(hits.length === 0, `plaintext found:\n${hits.slice(0, 20).join('\n')}`)
  // A project folder name spells out the path of the folder the chat worked in.
  const projects = readdirSync(join(dataDir, 'home/sessions'), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
  expect(projects.length > 0, 'no chat folder on the stick')
  const readable = projects.filter(name => !/^[0-9a-f]{64}$/.test(name))
  expect(readable.length === 0, `readable folder names: ${readable.join(', ')}`)
})

await check('nothing stays on the PC', () => {
  const left = [home, temp, workspace].flatMap(dir => readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => !entry.isDirectory()).map(entry => join(entry.parentPath, entry.name)))
  expect(left.length === 0, `left behind:\n${left.slice(0, 30).join('\n')}`)
  const folders = [...new Set([...readdirSync(temp), ...readdirSync(runBase).filter(name => /^enpoi-stick-\d+-/.test(name) && !runFoldersAtStart.has(name))])]
  // Windows ends the process without letting it clean up; the next start removes that folder.
  expect(folders.length <= (windows ? 1 : 0), `temporary folders left: ${folders.join(', ')}`)
})

await check('a short stick hiccup does not end the session', async () => {
  const before = new Set(readdirSync(runBase))
  const child = launch([password])
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  let movedKey
  try {
    const started = performance.now()
    const url = await waitForUrl(child, () => output, started)
    expect(url !== undefined, `stick did not start; output:\n${visibleOutput(output)}`)
    const cookieValue = await openPage(url)
    const folder = await waitFor(() => readdirSync(runBase).find(name => !before.has(name) && /^enpoi-stick-\d+-/.test(name)), 10_000, 'temporary folder')
    movedKey = join(dataDir, 'key.json.hiccup')
    renameSync(join(dataDir, 'key.json'), movedKey)
    await sleep(1_200)
    renameSync(movedKey, join(dataDir, 'key.json'))
    movedKey = undefined
    await sleep(2_500)
    expect(child.exitCode === null, `the session ended after a short hiccup; output:\n${visibleOutput(output)}`)
    const state = await rpc(url, cookieValue, 'stickAccessStick/state', {})
    expect(state.state !== undefined, 'the stick state is unavailable after the hiccup')
    await stop(child, exited)
    // On Windows stop() also ends the shell that deletes the folder; the next start removes it.
    if (!windows) await waitFor(() => !existsSync(join(runBase, folder)), 10_000, 'temporary folder removed')
    await noStickProcesses(stick)
    return 'session stayed alive'
  } finally {
    if (movedKey !== undefined) renameSync(movedKey, join(dataDir, 'key.json'))
    if (child.exitCode === null) {
      if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
      else child.kill('SIGKILL')
      await Promise.race([exited, sleep(10_000)])
    }
  }
})

await check('finish action ends cleanly, tells the page, and refuses remote, unauthenticated, or cross-origin calls', async () => {
  const before = new Set(readdirSync(runBase))
  const child = launch([password])
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  try {
    const started = performance.now()
    const url = await waitForUrl(child, () => output, started)
    expect(url !== undefined, `stick did not start; output:\n${visibleOutput(output)}`)
    const cookieValue = await openPage(url)
    const folder = await waitFor(() => readdirSync(runBase).find(name => !before.has(name) && /^enpoi-stick-\d+-/.test(name)), 10_000, 'temporary folder')
    const finishUrl = new URL('/__enpoi-stick-finish', url)
    const anonymous = await fetch(finishUrl, { method: 'POST', headers: { origin: originOf(url) } })
    expect(anonymous.status === 401, `finish without a cookie answered ${anonymous.status}`)
    const relay = await fetch(finishUrl, { method: 'POST', headers: { cookie: cookieValue, origin: originOf(url), 'x-enpoi-relay-proof': 'test' } })
    expect(relay.status === 403, `finish from a relay request answered ${relay.status}`)
    const crossOrigin = await finishRequest(url, cookieValue, {}, 'http://127.0.0.1:1')
    expect(crossOrigin.status === 403, `finish from another origin answered ${crossOrigin.status}`)
    const response = await finishRequest(url, cookieValue)
    const body = await response.json()
    expect(response.status === 200 && body.ok === true, `finish answered ${response.status}: ${JSON.stringify(body)}`)
    expect(body.saved === true, `finish did not report saved: ${JSON.stringify(body)}`)
    expect(typeof body.message === 'string' && body.message.includes('finishing'), `finish message was ${JSON.stringify(body.message)}`)
    const code = await Promise.race([exited, sleep(15_000).then(() => 'timeout')])
    expect(code === 0, `finish exited with ${String(code)}`)
    await waitFor(() => !existsSync(join(runBase, folder)), 10_000, 'temporary folder removed')
    await noStickProcesses(stick)
    return `exit ${String(code)}, page told: ${body.message}`
  } finally {
    if (child.exitCode === null) {
      if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
      else child.kill('SIGKILL')
      await Promise.race([exited, sleep(10_000)])
    }
  }
})

await check('Ctrl+C and closing the terminal end cleanly', async () => {
  if (windows) return 'skipped on Windows: taskkill /F cannot test a console close'
  for (const signal of ['SIGINT', 'SIGHUP']) {
    const before = new Set(readdirSync(runBase))
    const child = launch([password])
    const exited = new Promise(done => child.once('exit', done))
    let output = ''
    child.stdout.on('data', (data) => { output += data })
    child.stderr.on('data', (data) => { output += data })
    try {
      const started = performance.now()
      const url = await waitForUrl(child, () => output, started)
      expect(url !== undefined, `stick did not start; output:\n${visibleOutput(output)}`)
      await openPage(url)
      const folder = await waitFor(() => readdirSync(runBase).find(name => !before.has(name) && /^enpoi-stick-\d+-/.test(name)), 10_000, 'temporary folder')
      if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
      else child.kill(signal)
      const code = await Promise.race([exited, sleep(15_000).then(() => 'timeout')])
      expect(code === 0, `${signal} exited with ${String(code)}`)
      await waitFor(() => !existsSync(join(runBase, folder)), 10_000, 'temporary folder removed')
      await noStickProcesses(stick)
    } finally {
      if (child.exitCode === null) {
        if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
        else child.kill('SIGKILL')
        await Promise.race([exited, sleep(10_000)])
      }
    }
  }
  return 'SIGINT and SIGHUP exited 0'
})

await check('Ctrl+C with a failing flush retries within the limit and ends non-zero', async () => {
  if (windows) return 'skipped on Windows: no SIGINT console delivery'
  const child = launchDirect('machine-signal-failflush', [password], { DSH_USB_TEST_FAIL_FLUSH: '1' })
  const exited = new Promise(done => child.once('exit', (code, signal) => done({ code, signal })))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  try {
    const started = performance.now()
    const url = await waitForUrl(child, () => output, started)
    expect(url !== undefined, `stick did not start; output:\n${visibleOutput(output)}`)
    await openPage(url)
    child.kill('SIGINT')
    const result = await Promise.race([exited, sleep(15_000).then(() => 'timeout')])
    expect(result !== 'timeout', `the program did not end after Ctrl+C with a failing flush; output:\n${visibleOutput(output)}`)
    expect(result.code !== 0 && result.code !== null, `Ctrl+C with a failing flush exited with ${JSON.stringify(result)}`)
    expect(output.includes('saving failed') && output.includes('ending anyway'), `missing clear message; output:\n${visibleOutput(output)}`)
    return `exit ${String(result.code)}`
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGKILL')
      await Promise.race([exited, sleep(10_000)])
    }
  }
})

await check('a second Ctrl+C during start ends the program', async () => {
  if (windows) return 'skipped on Windows: no SIGINT console delivery'
  const before = new Set(readdirSync(runBase))
  const child = launchDirect('machine-double-int', [password])
  const exited = new Promise(done => child.once('exit', (code, signal) => done({ code, signal })))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  try {
    // The folder appears right after the signal handlers are in place.
    await waitFor(() => readdirSync(runBase).some(name => !before.has(name) && /^enpoi-stick-\d+-/.test(name)), 60_000, 'temporary folder')
    // Signals that arrive while the start blocks the program merge into one,
    // so keep pressing like a user would.
    let ended = false
    void exited.then(() => { ended = true })
    const pressed = performance.now()
    while (!ended && performance.now() - pressed < 20_000) {
      child.kill('SIGINT')
      await sleep(100)
    }
    const result = await Promise.race([exited, sleep(1_000).then(() => 'timeout')])
    expect(result !== 'timeout', `the program did not end after two Ctrl+C presses; output:\n${visibleOutput(output)}`)
    expect(result.code === 130, `double Ctrl+C exited with ${JSON.stringify(result)}`)
    return `exit ${String(result.code)}`
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGKILL')
      await Promise.race([exited, sleep(10_000)])
    }
  }
})

await check('finish during a running terminal command asks first and ends it', async () => {
  const before = new Set(readdirSync(runBase))
  const child = launchDirect('machine-term', [password])
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  let terminal
  try {
    const started = performance.now()
    const url = await waitForUrl(child, () => output, started)
    expect(url !== undefined, `stick did not start; output:\n${visibleOutput(output)}`)
    const cookieValue = await openPage(url)
    const folder = await waitFor(() => readdirSync(runBase).find(name => !before.has(name) && /^enpoi-stick-\d+-/.test(name)), 10_000, 'temporary folder')
    terminal = await openTerminal(url, cookieValue, 'smoke:term', 'smoke-session')
    terminal.socket.send(JSON.stringify({ t: 'input', data: 'sleep 30\n' }))
    await sleep(500)
    const busy = await finishRequest(url, cookieValue)
    const busyBody = await busy.json()
    expect(busy.status === 409 && busyBody.busy === true, `finish with a running terminal answered ${busy.status}: ${JSON.stringify(busyBody)}`)
    const response = await finishRequest(url, cookieValue, { confirmed: true })
    const body = await response.json()
    expect(response.status === 200 && body.ok === true, `finish answered ${response.status}: ${JSON.stringify(body)}`)
    const code = await Promise.race([exited, sleep(15_000).then(() => 'timeout')])
    expect(code === 0, `finish exited with ${String(code)}`)
    await waitFor(() => !existsSync(join(runBase, folder)), 10_000, 'temporary folder removed')
    await noStickProcesses(stick)
    return `busy ${String(busyBody.reason)}, exit ${String(code)}`
  } finally {
    try { terminal?.socket.close() } catch { /* already closed */ }
    if (child.exitCode === null) {
      if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
      else child.kill('SIGKILL')
      await Promise.race([exited, sleep(10_000)])
    }
  }
})

await check('finish during a running agent turn asks first and cancels it', async () => {
  const fake = await startFakeModel()
  const before = new Set(readdirSync(runBase))
  const child = launchDirect('machine-agent', [password])
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  try {
    const started = performance.now()
    const url = await waitForUrl(child, () => output, started)
    expect(url !== undefined, `stick did not start; output:\n${visibleOutput(output)}`)
    const cookieValue = await openPage(url)
    const folder = await waitFor(() => readdirSync(runBase).find(name => !before.has(name) && /^enpoi-stick-\d+-/.test(name)), 10_000, 'temporary folder')
    await rpc(url, cookieValue, 'settings/update', {
      ns: 'llm-pi-ai',
      patch: {
        providers: {
          fake: {
            displayName: 'Fake',
            api: 'openai-completions',
            baseURL: `${fake.url}/v1`,
            keyless: true,
            models: [{ id: 'fake-model', contextWindow: 128000, maxTokens: 8192 }],
          },
        },
      },
    })
    const created = await rpc(url, cookieValue, 'session/create', { request: { cwd: workspace } })
    const sessionId = created.sessionId
    await waitFor(async () => {
      try {
        await rpc(url, cookieValue, 'session/selectModel', { request: { sessionId, provider: 'fake', model: 'fake-model' } })
        return true
      } catch {
        return false
      }
    }, 10_000, 'fake model selected')
    await rpc(url, cookieValue, 'session/prompt', {
      request: {
        requestId: randomUUID(),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: 'hang' }],
      },
    })
    await waitFor(async () => {
      const list = await rpc(url, cookieValue, 'session/list', { request: { limit: 10 } })
      return JSON.stringify(list).includes('"running":true') ? true : undefined
    }, 10_000, 'agent turn running')
    const busy = await finishRequest(url, cookieValue)
    const busyBody = await busy.json()
    expect(busy.status === 409 && busyBody.busy === true, `finish with a running agent answered ${busy.status}: ${JSON.stringify(busyBody)}`)
    const response = await finishRequest(url, cookieValue, { confirmed: true })
    const body = await response.json()
    expect(response.status === 200 && body.ok === true, `finish answered ${response.status}: ${JSON.stringify(body)}`)
    const code = await Promise.race([exited, sleep(15_000).then(() => 'timeout')])
    expect(code === 0, `finish exited with ${String(code)}`)
    await waitFor(() => !existsSync(join(runBase, folder)), 10_000, 'temporary folder removed')
    await noStickProcesses(stick)
    return `busy ${String(busyBody.reason)}, exit ${String(code)}`
  } finally {
    await fake.close()
    if (child.exitCode === null) {
      if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
      else child.kill('SIGKILL')
      await Promise.race([exited, sleep(10_000)])
    }
  }
})

await check('finish with a failing flush keeps the program usable and offers end anyway', async () => {
  const before = new Set(readdirSync(runBase))
  const child = launchDirect('machine-failflush', [password], { DSH_USB_TEST_FAIL_FLUSH: '1' })
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  try {
    const started = performance.now()
    const url = await waitForUrl(child, () => output, started)
    expect(url !== undefined, `stick did not start; output:\n${visibleOutput(output)}`)
    const cookieValue = await openPage(url)
    const folder = await waitFor(() => readdirSync(runBase).find(name => !before.has(name) && /^enpoi-stick-\d+-/.test(name)), 10_000, 'temporary folder')
    const failed = await finishRequest(url, cookieValue)
    const failedBody = await failed.json()
    expect(failed.status === 500 && failedBody.ok === false && failedBody.retry === true, `failed flush answered ${failed.status}: ${JSON.stringify(failedBody)}`)
    await sleep(500)
    expect(child.exitCode === null, 'the program exited after a failed flush')
    const status = await fetch(new URL('/__enpoi-stick-status', url), { headers: { cookie: cookieValue } })
    expect(status.ok, `status route unavailable after a failed flush: ${status.status}`)
    expect(existsSync(join(runBase, folder, 'attach.json')), 'attach record was not restored after a failed finish')
    const forced = await finishRequest(url, cookieValue, { force: true })
    const forcedBody = await forced.json()
    expect(forced.status === 200 && forcedBody.ok === true && forcedBody.saved === false, `forced finish answered ${forced.status}: ${JSON.stringify(forcedBody)}`)
    const code = await Promise.race([exited, sleep(15_000).then(() => 'timeout')])
    expect(code === 0, `forced finish exited with ${String(code)}`)
    await waitFor(() => !existsSync(join(runBase, folder)), 10_000, 'temporary folder removed')
    await noStickProcesses(stick)
    return `failed flush kept the program alive, forced exit ${String(code)}`
  } finally {
    if (child.exitCode === null) {
      if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
      else child.kill('SIGKILL')
      await Promise.race([exited, sleep(10_000)])
    }
  }
})

await check('finish while the stick stalls is bounded and keeps the program usable', async () => {
  const before = new Set(readdirSync(runBase))
  const child = launchDirect('machine-stall', [password], { DSH_USB_TEST_HANG_FLUSH: '1' })
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  try {
    const started = performance.now()
    const url = await waitForUrl(child, () => output, started)
    expect(url !== undefined, `stick did not start; output:\n${visibleOutput(output)}`)
    const cookieValue = await openPage(url)
    const folder = await waitFor(() => readdirSync(runBase).find(name => !before.has(name) && /^enpoi-stick-\d+-/.test(name)), 10_000, 'temporary folder')
    const finishStarted = performance.now()
    const failed = await finishRequest(url, cookieValue)
    const elapsed = Math.round(performance.now() - finishStarted)
    const failedBody = await failed.json()
    expect(failed.status === 500 && failedBody.ok === false, `stalled flush answered ${failed.status}: ${JSON.stringify(failedBody)}`)
    expect(elapsed < 5000, `finish took ${elapsed} ms`)
    expect(child.exitCode === null, 'the program exited after a stalled flush')
    const forced = await finishRequest(url, cookieValue, { force: true })
    const forcedBody = await forced.json()
    expect(forced.status === 200 && forcedBody.ok === true, `forced finish answered ${forced.status}: ${JSON.stringify(forcedBody)}`)
    const code = await Promise.race([exited, sleep(15_000).then(() => 'timeout')])
    expect(code === 0, `forced finish exited with ${String(code)}`)
    await waitFor(() => !existsSync(join(runBase, folder)), 10_000, 'temporary folder removed')
    await noStickProcesses(stick)
    return `bounded in ${elapsed} ms, forced exit ${String(code)}`
  } finally {
    if (child.exitCode === null) {
      if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
      else child.kill('SIGKILL')
      await Promise.race([exited, sleep(10_000)])
    }
  }
})

await check('removal during finish still ends the process and cleans the temp folder', async () => {
  const before = new Set(readdirSync(runBase))
  const child = launchDirect('machine-removefinish', [password], { DSH_USB_TEST_HANG_FLUSH: '1' })
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  let moved
  let movedKey
  try {
    const started = performance.now()
    const url = await waitForUrl(child, () => output, started)
    expect(url !== undefined, `stick did not start; output:\n${visibleOutput(output)}`)
    const cookieValue = await openPage(url)
    const folder = await waitFor(() => readdirSync(runBase).find(name => !before.has(name) && /^enpoi-stick-\d+-/.test(name)), 10_000, 'temporary folder')
    const finishPromise = finishRequest(url, cookieValue).catch(() => undefined)
    await sleep(200)
    try {
      renameSync(dataDir, `${dataDir}.removed-during-finish`)
      moved = `${dataDir}.removed-during-finish`
    } catch {
      // Windows refuses to move a folder with open files; losing the key file counts as a removal too.
      renameSync(join(dataDir, 'key.json'), join(dataDir, 'key.json.removed'))
      movedKey = join(dataDir, 'key.json.removed')
    }
    const code = await Promise.race([exited, sleep(15_000).then(() => 'timeout')])
    expect(code !== 'timeout', 'the process did not end after removal during finish')
    await finishPromise
    await waitFor(() => !existsSync(join(runBase, folder)), 10_000, 'temporary folder removed')
    await noStickProcesses(stick)
    return `ended with ${String(code)}`
  } finally {
    if (moved !== undefined) {
      rmSync(dataDir, { recursive: true, force: true })
      renameSync(moved, dataDir)
    }
    if (movedKey !== undefined) renameSync(movedKey, join(dataDir, 'key.json'))
    if (child.exitCode === null) {
      if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
      else child.kill('SIGKILL')
      await Promise.race([exited, sleep(10_000)])
    }
  }
})

await check('a 10 s stick stall does not end the session', async () => {
  const child = launchDirect('machine-stall10', [password], { DSH_USB_TEST_STALL_MS: '10000' })
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  try {
    const started = performance.now()
    const url = await waitForUrl(child, () => output, started)
    expect(url !== undefined, `stick did not start; output:\n${visibleOutput(output)}`)
    const cookieValue = await openPage(url)
    await sleep(10_500)
    expect(child.exitCode === null, `the session ended after a 10 s stall; output:\n${visibleOutput(output)}`)
    const status = await fetch(new URL('/__enpoi-stick-status', url), { headers: { cookie: cookieValue } })
    expect(status.ok, `status route unavailable after a 10 s stall: ${status.status}`)
    await stop(child, exited)
    await noStickProcesses(stick)
    return 'session stayed alive'
  } finally {
    if (child.exitCode === null) {
      if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
      else child.kill('SIGKILL')
      await Promise.race([exited, sleep(10_000)])
    }
  }
})


await check('start asks web or terminal, defaults to web after 5 s, and skips the question without a TTY', async () => {
  let waited = 0
  const pty = startPty(['--workspace', workspace])
  try {
    await waitPty(pty, /Password:/, 60_000)
    pty.child.write(`${password}\r`)
    await waitPty(pty, /web or terminal\?/i, 30_000)
    const askedAt = performance.now()
    await waitPty(pty, /dsh web: http:\/\/127\.0\.0\.1:\d+/, 30_000)
    waited = Math.round(performance.now() - askedAt)
    expect(waited >= 4000, `web was chosen after ${waited} ms, before the 5 s default`)
    pty.child.kill()
    await Promise.race([pty.exitPromise, sleep(10_000)])
  } finally {
    if (!pty.exited()) { try { pty.child.kill() } catch { /* gone */ } }
  }
  const ptyTerminal = startPty(['--workspace', workspace])
  try {
    await waitPty(ptyTerminal, /Password:/, 60_000)
    ptyTerminal.child.write(`${password}\r`)
    await waitPty(ptyTerminal, /web or terminal\?/i, 30_000)
    ptyTerminal.child.write('t')
    await waitPty(ptyTerminal, /Say something|Sessions/, 60_000)
    expect(!ptyTerminal.output().includes('Welcome to ENPOI Harness') && !ptyTerminal.output().includes('Step 1 of'), `the first-run wizard appeared; output:\n${visibleOutput(ptyTerminal.output())}`)
    await sleep(1_000)
    ptyTerminal.child.write('\x03')
    await sleep(500)
    ptyTerminal.child.write('\x03')
    let result = await Promise.race([ptyTerminal.exitPromise, sleep(15_000).then(() => 'timeout')])
    if (result === 'timeout') {
      ptyTerminal.child.write('\x03')
      await sleep(500)
      ptyTerminal.child.write('\x03')
      result = await Promise.race([ptyTerminal.exitPromise, sleep(10_000).then(() => 'timeout')])
    }
    expect(result !== 'timeout', `terminal choice did not exit; output:\n${visibleOutput(ptyTerminal.output())}`)
  } finally {
    if (!ptyTerminal.exited()) { try { ptyTerminal.child.kill() } catch { /* gone */ } }
  }
  const child = launchWith(['--workspace', workspace], [password])
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  try {
    const started = performance.now()
    const url = await waitForUrl(child, () => output, started)
    expect(url !== undefined, `non-TTY start did not reach the web page; output:\n${visibleOutput(output)}`)
    expect(!output.includes('Web or terminal?'), `non-TTY start asked the question; output:\n${visibleOutput(output)}`)
    await stop(child, exited)
    return `web after ${waited} ms, terminal choice worked, no question without a TTY`
  } finally {
    if (child.exitCode === null) {
      if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
      else child.kill('SIGKILL')
      await Promise.race([exited, sleep(10_000)])
    }
  }
})

await check('attach from a second process, wrong password refused, second terminal, finish ends both', async () => {
  const before = new Set(readdirSync(runBase))
  const child = launch([password])
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  let first
  let second
  try {
    const started = performance.now()
    const url = await waitForUrl(child, () => output, started)
    expect(url !== undefined, `stick did not start; output:\n${visibleOutput(output)}`)
    const cookieValue = await openPage(url)
    const folder = await waitFor(() => readdirSync(runBase).find(name => !before.has(name) && /^enpoi-stick-\d+-/.test(name)), 10_000, 'temporary folder')
    const wrong = enpoiPipes()
    let wrongOutput = ''
    wrong.stdout.on('data', (data) => { wrongOutput += data })
    wrong.stderr.on('data', (data) => { wrongOutput += data })
    wrong.stdin.write('wrong-password\nwrong-password\nwrong-password\n')
    const wrongCode = await Promise.race([new Promise(done => wrong.once('exit', done)), sleep(30_000).then(() => 'timeout')])
    expect(wrongCode === 1, `wrong attach password exited with ${String(wrongCode)}; output:\n${visibleOutput(wrongOutput)}`)
    expect(wrongOutput.includes('Wrong password'), `no wrong-password message; output:\n${visibleOutput(wrongOutput)}`)
    first = enpoiPty()
    await waitPty(first, /Password:/, 30_000)
    first.child.write(`${password}\r`)
    await waitPty(first, /ENPOI Harness|Connected|Sessions/, 60_000)
    second = enpoiPty()
    await waitPty(second, /Password:/, 30_000)
    second.child.write(`${password}\r`)
    await waitPty(second, /ENPOI Harness|Connected|Sessions/, 60_000)
    const response = await finishRequest(url, cookieValue)
    const body = await response.json()
    expect(response.status === 200 && body.ok === true, `finish answered ${response.status}: ${JSON.stringify(body)}`)
    const code = await Promise.race([exited, sleep(15_000).then(() => 'timeout')])
    expect(code === 0, `finish exited with ${String(code)}`)
    const firstExit = await Promise.race([first.exitPromise, sleep(15_000).then(() => 'timeout')])
    const secondExit = await Promise.race([second.exitPromise, sleep(15_000).then(() => 'timeout')])
    expect(firstExit !== 'timeout' && secondExit !== 'timeout', 'attached terminals did not end on finish')
    await waitFor(() => !existsSync(join(runBase, folder)), 10_000, 'temporary folder removed')
    await noStickProcesses(stick)
    return 'wrong password refused, two terminals attached and ended on finish'
  } finally {
    for (const pty of [first, second]) {
      if (pty !== undefined && !pty.exited()) { try { pty.child.kill() } catch { /* gone */ } }
    }
    if (child.exitCode === null) {
      if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
      else child.kill('SIGKILL')
      await Promise.race([exited, sleep(10_000)])
    }
  }
})

await check('attach ends on simulated unplug and leaves nothing on the PC', async () => {
  const before = new Set(readdirSync(runBase))
  // Not through the start script: on Windows it pauses after an error so the message stays readable.
  const child = launchDirect('machine-attach-unplug', [password])
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  let pty
  let movedDir
  let movedKey
  try {
    const started = performance.now()
    const url = await waitForUrl(child, () => output, started)
    expect(url !== undefined, `stick did not start; output:\n${visibleOutput(output)}`)
    await openPage(url)
    const folder = await waitFor(() => readdirSync(runBase).find(name => !before.has(name) && /^enpoi-stick-\d+-/.test(name)), 10_000, 'temporary folder')
    pty = enpoiPty()
    await waitPty(pty, /Password:/, 30_000)
    pty.child.write(`${password}\r`)
    await waitPty(pty, /ENPOI Harness|Connected|Sessions/, 60_000)
    try {
      renameSync(dataDir, `${dataDir}.removed-attach`)
      movedDir = `${dataDir}.removed-attach`
    } catch {
      // Windows refuses to move a folder with open files; losing the key file counts as a removal too.
      renameSync(join(dataDir, 'key.json'), join(dataDir, 'key.json.removed'))
      movedKey = join(dataDir, 'key.json.removed')
    }
    const ptyExit = await Promise.race([pty.exitPromise, sleep(20_000).then(() => 'timeout')])
    expect(ptyExit !== 'timeout', 'attached terminal did not end on unplug')
    const code = await Promise.race([exited, sleep(15_000).then(() => 'timeout')])
    expect(code !== 'timeout', 'stick did not end on unplug')
    await waitFor(() => !existsSync(join(runBase, folder)), 10_000, 'temporary folder removed')
    await noStickProcesses(stick)
    return 'attached terminal ended on unplug'
  } finally {
    if (movedDir !== undefined) {
      rmSync(dataDir, { recursive: true, force: true })
      renameSync(movedDir, dataDir)
    }
    if (movedKey !== undefined) renameSync(movedKey, join(dataDir, 'key.json'))
    if (pty !== undefined && !pty.exited()) { try { pty.child.kill() } catch { /* gone */ } }
    if (child.exitCode === null) {
      if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
      else child.kill('SIGKILL')
      await Promise.race([exited, sleep(10_000)])
    }
  }
})

// Last on purpose: this ejects the real disk on a Mac, and afterwards the native
// parts this test loaded from it (such as node-pty) can crash the test itself.
await check('a pulled stick ends the process, cleans the PC temp folder, and tells the page', async () => {
  const before = new Set(readdirSync(runBase))
  const child = launch([password])
  const exited = new Promise(done => child.once('exit', done))
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  let movedDir
  let movedKey
  let detached = false
  try {
    const started = performance.now()
    const url = await waitForUrl(child, () => output, started)
    expect(url !== undefined, `stick did not start; output:\n${visibleOutput(output)}`)
    const cookieValue = await openPage(url)
    const folder = await waitFor(() => readdirSync(runBase).find(name => !before.has(name) && /^enpoi-stick-\d+-/.test(name)), 10_000, 'temporary folder')
    // Ask from before the removal on: the page is told only for a short time,
    // and detaching a volume can take longer than that.
    const pulledAt = performance.now()
    const seen = []
    let polling = true
    const statusSeen = (async () => {
      while (polling) {
        let note
        try {
          const response = await fetch(new URL('/__enpoi-stick-status', url), { headers: { cookie: cookieValue }, signal: AbortSignal.timeout(1000) })
          const body = response.ok ? await response.json() : undefined
          if (body?.removed === true) return body
          note = `status ${response.status}`
        } catch (error) {
          note = String(error.cause?.code ?? error.message)
        }
        if (seen.at(-1)?.note !== note) seen.push({ at: Math.round(performance.now() - pulledAt), note })
        await sleep(100)
      }
      return undefined
    })()
    void exited.then((code) => { seen.push({ at: Math.round(performance.now() - pulledAt), note: `exit ${String(code)}` }) })
    // Prefer a real volume detach where the runner allows it; otherwise move
    // the data folder (or its key file) away to simulate the loss.
    if (process.env.STICK_REMOVABLE === '1' && process.platform === 'darwin') {
      const result = await run('hdiutil', ['detach', '-force', stick])
      detached = result.status === 0
      seen.push({ at: Math.round(performance.now() - pulledAt), note: `hdiutil ended with ${String(result.status)}` })
    } else if (process.env.STICK_REMOVABLE === '1' && windows && process.env.STICK_VHD !== undefined) {
      const script = join(work, 'detach.txt')
      writeFileSync(script, `select vdisk file="${process.env.STICK_VHD}"\ndetach vdisk\n`)
      const result = await run('diskpart', ['/s', script])
      detached = result.status === 0
      seen.push({ at: Math.round(performance.now() - pulledAt), note: `diskpart ended with ${String(result.status)}` })
    }
    if (!detached) {
      try {
        renameSync(dataDir, `${dataDir}.removed`)
        movedDir = `${dataDir}.removed`
      } catch {
        renameSync(join(dataDir, 'key.json'), join(dataDir, 'key.json.removed'))
        movedKey = join(dataDir, 'key.json.removed')
      }
    }
    // The page polls the in-memory status route; it must say the stick was removed.
    // A Mac can freeze a program that runs from an ejected volume. The guard
    // shell then ends it, and the page sees the server disappear instead.
    const frozenMac = detached && process.platform === 'darwin'
    const status = await Promise.race([statusSeen, exited.then(() => sleep(500)), sleep(frozenMac ? 30_000 : 10_000)])
    polling = false
    expect(status?.removed === true || (frozenMac && child.signalCode === 'SIGKILL'), `the page was not told about the removal; ${JSON.stringify(seen)}; output:\n${visibleOutput(output)}`)
    const code = await Promise.race([exited, sleep(15_000).then(() => 'timeout')])
    expect(code !== 'timeout', 'the process did not end after the stick was removed')
    await waitFor(() => !existsSync(join(runBase, folder)), 10_000, 'temporary folder removed')
    await noStickProcesses(stick)
    return `ended with ${String(code ?? child.signalCode)}, page ${status?.removed === true ? 'told' : 'sees the program end'}, temp folder removed${detached ? ', real volume detached' : ', simulated by moving the data folder'}`
  } finally {
    if (movedDir !== undefined) {
      rmSync(dataDir, { recursive: true, force: true })
      renameSync(movedDir, dataDir)
    }
    if (movedKey !== undefined) renameSync(movedKey, join(dataDir, 'key.json'))
    if (detached && process.platform === 'darwin' && process.env.STICK_IMAGE !== undefined) {
      const attached = await run('hdiutil', ['attach', process.env.STICK_IMAGE])
      console.log(`attached the stick again: ${String(attached.status)}, data folder ${existsSync(dataDir) ? 'present' : 'missing'}`)
    }
    if (detached && windows && process.env.STICK_VHD !== undefined) {
      const script = join(work, 'attach.txt')
      writeFileSync(script, `select vdisk file="${process.env.STICK_VHD}"\nattach vdisk\nassign letter=U\n`)
      spawnSync('diskpart', ['/s', script], { encoding: 'utf8' })
    }
    if (child.exitCode === null) {
      if (windows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
      else child.kill('SIGKILL')
      await Promise.race([exited, sleep(10_000)])
    }
  }
})

// The clean-up shells may hold their folder for a few more seconds on Windows.
rmSync(work, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 })
console.log(failed === 0 ? `${target}: all checks passed` : `${target}: ${failed} failed`)
if (process.env.STICK_RESULT !== undefined) writeFileSync(process.env.STICK_RESULT, failed === 0 ? 'passed' : 'failed')
// On Windows a normal exit can hang after the terminal checks, so the test ends
// itself hard there and the result file decides.
if (windows && process.env.STICK_RESULT !== undefined) process.kill(process.pid, 'SIGKILL')
// A leftover program must not keep a failed run waiting.
process.exit(failed === 0 ? 0 : 1)
