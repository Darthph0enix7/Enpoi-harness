/**
 * `enpoi` client on the stick: attach a terminal UI to the running harness of
 * this stick, or start the stick in terminal mode when nothing is running.
 *
 * Discovery reads the secret-free record inside the run's temporary folder.
 * The client proves the stick password by deriving the vault data key from
 * `key.json` and answering the host's challenge with an HMAC; the password and
 * the host URL token never touch disk. The TUI's writable roots live in a
 * per-terminal folder inside the run's temporary folder and are removed when
 * the terminal ends.
 * @module @deepseek-ai/dsh-usb/attach-client
 */

import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { attachProof, findAttachRecord, type AttachEndpoint, type FoundAttachRecord } from './attach-protocol.ts'
import { PromptCancelledError, WrongPasswordError } from './vault/errors.ts'
import { normalizePassword, readKeyFile, unwrapDataKey } from './vault/keyfile.ts'
import { readPassword, stopPrompts } from './vault/prompt.ts'
import { terminalStartCommand } from './start-command.ts'
import { prepareTuiHome, resolveTuiBin, tuiEnvironment } from './terminal.ts'

const MAX_PASSWORD_TRIES = 3

function fail(message: string, code = 1): never {
  process.stderr.write(`Enpoi stick: ${message}\n`)
  process.exit(code)
}

/** Start the stick in terminal mode when no instance is running. */
function startTerminal(stickRoot: string, dataDir: string, args: readonly string[]): void {
  const start = terminalStartCommand({ node: process.execPath, stickRoot, dataDir, args })
  const child = spawn(start.command, [...start.args], { stdio: 'inherit' })
  // The terminal sends Ctrl+C to both; wait for the stick to save and end.
  for (const signal of ['SIGINT', 'SIGBREAK'] as const) {
    try { process.on(signal, () => {}) } catch { /* signal not supported */ }
  }
  for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
    try { process.on(signal, () => { child.kill(signal) }) } catch { /* signal not supported */ }
  }
  child.once('error', (error) => { fail(`could not start the stick: ${error.message}`) })
  child.once('exit', (code, signal) => {
    process.exit(code ?? (signal === null ? 1 : 0))
  })
}

/** Connect to the unix socket or named pipe. */
function connectEndpoint(endpoint: AttachEndpoint): Promise<Socket> {
  return new Promise<Socket>((resolveConnect, reject) => {
    const socket = connect(endpoint.kind === 'unix' ? endpoint.path : endpoint.name)
    const onError = (error: Error): void => { reject(error) }
    socket.once('error', onError)
    socket.once('connect', () => {
      socket.off('error', onError)
      resolveConnect(socket)
    })
  })
}

/** Read newline-delimited JSON messages from the socket. */
class LineReader {
  private buffer = ''
  private readonly queue: string[] = []
  private waiter: ((line: string | undefined) => void) | undefined
  private ended = false

  constructor(socket: Socket) {
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      this.buffer += chunk
      for (;;) {
        const newline = this.buffer.indexOf('\n')
        if (newline < 0) break
        const line = this.buffer.slice(0, newline).trim()
        this.buffer = this.buffer.slice(newline + 1)
        if (line !== '') this.push(line)
      }
    })
    const end = (): void => {
      this.ended = true
      this.push(undefined)
    }
    socket.once('close', end)
    socket.once('end', end)
    socket.once('error', end)
  }

  private push(line: string | undefined): void {
    if (this.waiter !== undefined) {
      const waiter = this.waiter
      this.waiter = undefined
      waiter(line)
      return
    }
    if (line !== undefined) this.queue.push(line)
  }

  next(): Promise<string | undefined> {
    const line = this.queue.shift()
    if (line !== undefined) return Promise.resolve(line)
    if (this.ended) return Promise.resolve(undefined)
    return new Promise<string | undefined>((resolveNext) => { this.waiter = resolveNext })
  }
}

interface AttachResult {
  readonly socket: Socket
  readonly url: string
  readonly workspace: string
}

/** Authenticate over the socket and receive the host URL in memory. */
async function authenticate(found: FoundAttachRecord, dataKey: Buffer): Promise<AttachResult> {
  const socket = await connectEndpoint(found.record.endpoint)
  const reader = new LineReader(socket)
  const challenge = await reader.next()
  if (challenge === undefined) {
    socket.destroy()
    throw new Error('the running stick closed the connection')
  }
  let nonce: string | undefined
  try {
    const parsed = JSON.parse(challenge) as { t?: unknown; nonce?: unknown }
    if (parsed.t === 'challenge' && typeof parsed.nonce === 'string') nonce = parsed.nonce
  } catch {
    // Fall through to the error below.
  }
  if (nonce === undefined) {
    socket.destroy()
    throw new Error('the running stick sent an unexpected answer')
  }
  socket.write(`${JSON.stringify({ t: 'auth', proof: attachProof(dataKey, nonce) })}\n`)
  const answer = await reader.next()
  if (answer === undefined) {
    socket.destroy()
    throw new Error('the running stick closed the connection')
  }
  let parsed: { t?: unknown; url?: unknown; workspace?: unknown; error?: unknown; retryAfterMs?: unknown }
  try {
    parsed = JSON.parse(answer) as typeof parsed
  } catch {
    socket.destroy()
    throw new Error('the running stick sent an unexpected answer')
  }
  if (parsed.t === 'ok' && typeof parsed.url === 'string' && parsed.url !== '') {
    return {
      socket,
      url: parsed.url,
      workspace: typeof parsed.workspace === 'string' && parsed.workspace !== '' ? parsed.workspace : found.record.workspace,
    }
  }
  socket.destroy()
  if (parsed.t === 'locked') {
    const seconds = Math.max(1, Math.ceil(Number(parsed.retryAfterMs ?? 0) / 1000))
    throw new Error(`too many wrong attempts; try again in ${String(seconds)} s`)
  }
  if (parsed.t === 'denied') throw new WrongPasswordError()
  throw new Error(typeof parsed.error === 'string' ? parsed.error : 'the running stick refused the attach')
}

/** Ask for the password and derive the data key; three tries. */
async function unlockForAttach(dataDir: string): Promise<Buffer> {
  const keyFile = readKeyFile(dataDir)
  for (let attempt = 1; attempt <= MAX_PASSWORD_TRIES; attempt++) {
    const raw = await readPassword('Password: ')
    const password = normalizePassword(raw)
    raw.fill(0)
    try {
      const dataKey = unwrapDataKey(keyFile, password)
      password.fill(0)
      return dataKey
    } catch (error) {
      password.fill(0)
      if (!(error instanceof WrongPasswordError)) throw error
      process.stderr.write('Wrong password.\n')
    }
  }
  throw new WrongPasswordError()
}

/** Remove the TUI's temporary home. */
function removeTuiTemp(tuiTemp: string): void {
  try { rmSync(tuiTemp, { recursive: true, force: true, maxRetries: 3 }) } catch { /* best effort */ }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      data: { type: 'string' },
      'no-start': { type: 'boolean', default: false },
    },
  })
  const defaultData = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data')
  const dataDir = resolve(values.data ?? defaultData)
  const stickRoot = dirname(dataDir)
  const found = findAttachRecord(dataDir)
  if (found === undefined) {
    if (values['no-start']) fail('no running stick was found')
    startTerminal(stickRoot, dataDir, positionals)
    return
  }
  let dataKey: Buffer
  try {
    dataKey = await unlockForAttach(dataDir)
  } catch (error) {
    if (error instanceof PromptCancelledError) {
      if (error.reason === 'interrupt') process.exit(0)
      fail('no password given')
    }
    if (error instanceof WrongPasswordError) fail('too many wrong attempts')
    throw error
  } finally {
    stopPrompts()
  }
  let result: AttachResult
  try {
    result = await authenticate(found, dataKey)
  } catch (error) {
    dataKey.fill(0)
    if (error instanceof WrongPasswordError) fail('wrong password')
    fail(error instanceof Error ? error.message : String(error))
  }
  dataKey.fill(0)
  const appRoot = join(stickRoot, 'app')
  const tuiBin = resolveTuiBin(appRoot)
  if (tuiBin === undefined) {
    result.socket.destroy()
    fail('the terminal UI is missing from this stick; copy it again')
  }
  const tuiTemp = join(found.tempFolder, `tui-${String(process.pid)}`)
  const env = tuiEnvironment({
    base: process.env,
    hostUrl: result.url,
    tempFolder: tuiTemp,
    workspace: result.workspace,
  })
  prepareTuiHome(env)
  const child = spawn(process.execPath, [tuiBin, ...positionals], { stdio: 'inherit', env })
  let exiting = false
  const finish = (code: number): void => {
    if (exiting) return
    exiting = true
    try { result.socket.destroy() } catch { /* already closed */ }
    const done = (): void => {
      removeTuiTemp(tuiTemp)
      process.exit(code)
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      done()
      return
    }
    // Wait for the TUI to end so a terminal that ignores SIGTERM cannot keep
    // the stick busy after this client exits.
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL') } catch { /* already gone */ }
      }
    }, 2_000)
    timer.unref()
    child.once('exit', () => { clearTimeout(timer); done() })
    try { child.kill('SIGTERM') } catch { clearTimeout(timer); done() }
  }
  const onSignal = (): void => { finish(0) }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
    try { process.on(signal, onSignal) } catch { /* signal not supported */ }
  }
  // The host closes the socket on finish, unplug, or hard kill; end only this terminal.
  result.socket.once('close', () => { finish(0) })
  result.socket.once('error', () => { finish(0) })
  child.once('error', (error) => {
    process.stderr.write(`Enpoi stick: terminal UI failed: ${error.message}\n`)
    finish(1)
  })
  child.once('exit', (code) => { finish(code ?? 0) })
}

try {
  await main()
} catch (error) {
  if (error instanceof PromptCancelledError) {
    process.exit(error.reason === 'interrupt' ? 0 : 1)
  }
  fail(error instanceof Error ? error.message : String(error))
}
