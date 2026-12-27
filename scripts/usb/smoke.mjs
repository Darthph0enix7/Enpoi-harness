/**
 * Test a finished stick on the system it is plugged into: every native part
 * does real work, the start script brings the web page up twice, and nothing
 * stays behind in the PC user's folders.
 *
 * usage: <stick>/node/<target>/node smoke.mjs <stick-dir>
 */
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

if (process.argv.length !== 3) throw new Error('usage: smoke.mjs <stick-dir>')
const stick = resolve(process.argv[2])
const windows = process.platform === 'win32'
const target = `${process.platform}-${process.arch}`
const require = createRequire(join(stick, 'app/lib/main.js'))
const load = async name => import(pathToFileURL(require.resolve(name)).href)
const sleep = ms => new Promise(done => setTimeout(done, ms))
const work = mkdtempSync(join(realpathSync(tmpdir()), 'stick-smoke-'))
let failed = 0

async function check(name, body) {
  const started = performance.now()
  try {
    const detail = await body()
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

function launch() {
  const args = ['--no-open', '--workspace', workspace]
  return windows
    ? spawn('cmd.exe', ['/d', '/s', '/c', `"${[script, ...args].map(part => `"${part}"`).join(' ')}"`], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: true })
    : spawn(script, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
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

for (const round of ['first', 'second']) {
  await check(`${round} start shows the web page`, async () => {
    const started = performance.now()
    const child = launch()
    const exited = new Promise(done => child.once('exit', done))
    let output = ''
    child.stdout.on('data', (data) => { output += data })
    child.stderr.on('data', (data) => { output += data })
    // Node's debug blocks list the whole environment, so they never reach a message.
    const visible = () => output.replace(/^CHILD_PROCESS \d+: [\s\S]*?^\}\r?\n/gm, '').replace(/^CHILD_PROCESS .*$/gm, '').replace(/token=[^\s]*/g, 'token=...')
    try {
      let url
      while (url === undefined && child.exitCode === null && performance.now() - started < 120_000) {
        await sleep(100)
        url = /^dsh web: (http:\/\/127\.0\.0\.1:\d+\S*)\r?\n/m.exec(output)?.[1]
      }
      expect(url !== undefined, `no address; output:\n${visible()}`)
      const ready = Math.round(performance.now() - started)
      const denied = await fetch(new URL('/', url), { redirect: 'manual' })
      expect(denied.status === 401, `without the token the page answered ${denied.status}`)
      const entry = await fetch(url, { redirect: 'manual' })
      const cookie = entry.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
      const page = entry.status >= 300 && entry.status < 400
        ? await fetch(new URL(entry.headers.get('location'), url), { headers: { cookie } })
        : entry
      const html = await page.text()
      expect(page.status === 200 && /<script/i.test(html), `page answered ${page.status}: ${html.slice(0, 200)}`)
      const asset = /(?:src|href)="([^"]+\.js)"/.exec(html)?.[1]
      expect(asset !== undefined, 'the page names no script')
      const code = await fetch(new URL(asset, url), { headers: { cookie } })
      expect(code.status === 200, `${asset} answered ${code.status}`)
      await sleep(2_000)
      expect(child.exitCode === null, `ended by itself; output:\n${visible()}`)
      const programs = startedPrograms(output)
      return `ready after ${ready} ms${programs.length === 0 ? '' : `, started:\n  ${programs.join('\n  ')}\n `}`
    } finally {
      await stop(child, exited)
    }
  })
}

await check('data is on the stick', () => {
  expect(existsSync(join(stick, 'data/home/profiles/usb/package.json')), 'no profile in the data folder')
})

await check('nothing stays on the PC', () => {
  const left = [home, temp, workspace].flatMap(dir => readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => !entry.isDirectory()).map(entry => join(entry.parentPath, entry.name)))
    // Windows writes this cache itself whenever any program starts PowerShell; it holds no user data.
    .filter(path => !/[\\/]Microsoft[\\/]Windows[\\/]PowerShell[\\/]StartupProfileData-/.test(path))
  expect(left.length === 0, `left behind:\n${left.slice(0, 30).join('\n')}`)
  const folders = readdirSync(temp)
  // Windows ends the process without letting it clean up; the next start removes that folder.
  expect(folders.length <= (windows ? 1 : 0), `temporary folders left: ${folders.join(', ')}`)
})

rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
console.log(failed === 0 ? `${target}: all checks passed` : `${target}: ${failed} failed`)
// The Windows terminal keeps a helper thread alive after its program has ended.
process.exit(failed === 0 ? 0 : 1)
