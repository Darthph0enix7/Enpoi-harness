/**
 * Fork: a real Host restart in the middle of a Jarvis job.
 *
 * The plugin reports the job as interrupted at the next start, so the harness
 * must not continue that job's session, and a new job must run normally.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const DSH_BIN = join(REPO_ROOT, 'apps/cli/lib/bin.js')
const PLUGIN = join(REPO_ROOT, 'profile/web/packages/enpoi-jarvis/lib/index.js')
const BEARER = 'jarvis-restart-fixture'
const builtArtifactsExist = [DSH_BIN, PLUGIN, join(REPO_ROOT, 'apps/web/dist/index.html')].every(file => existsSync(file))

interface ServerProcess {
  readonly child: ChildProcess
  readonly url: Promise<string>
  readonly closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  logs(): string
}

class RestartableHost {
  private child: ChildProcess | undefined
  private output = ''
  readonly port: number
  constructor(
    private readonly world: string,
    private readonly modelUrl: string,
    private readonly patch: string,
    port = 0,
  ) { this.port = port }

  start(): ServerProcess {
    if (this.child !== undefined) throw new Error('host already running')
    this.output = ''
    const ready = Promise.withResolvers<string>()
    const child = spawn(process.execPath, [
      DSH_BIN, '--profile', 'web', '--patch', this.patch,
      '--no-open', '--port', String(this.port),
    ], {
      cwd: this.world,
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        DSH_HOME: join(this.world, 'home'),
        DSH_AGENTS_HOME: join(this.world, 'agents'),
        DSH_TELEMETRY_DISABLED: '1',
        DEEPSEEK_API_KEY: 'keyless-restart-resume-fixture',
        DEEPSEEK_BASE_URL: this.modelUrl,
        DSH_JARVIS_HUB_BEARER: BEARER,
        DSH_RESTART_AUTO_RESUME: 'true',
        DSH_RESTART_MAX_AUTO_RESUMES: '2',
        DSH_RESTART_DRAIN_TIMEOUT_MS: '400',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    this.child = child
    const receive = (chunk: Buffer): void => {
      this.output += chunk.toString()
      const url = /dsh web: (http:\/\/[^\s]+)/u.exec(this.output)?.[1]
      if (url !== undefined) ready.resolve(url)
    }
    child.stdout?.on('data', receive)
    child.stderr?.on('data', receive)
    child.once('error', (error) => { ready.reject(error) })
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('close', (code, signal) => {
        ready.reject(new Error(`host exited before readiness: ${JSON.stringify({ code, signal })}\n${this.output}`))
        resolve({ code, signal })
      })
    })
    const timer = setTimeout(() => { ready.reject(new Error(`host readiness timed out\n${this.output}`)) }, 60_000)
    this.child = child
    return {
      child,
      url: ready.promise.finally(() => { clearTimeout(timer) }),
      closed,
      logs: () => this.output,
    }
  }

  async stop(proc: ServerProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (proc.child.exitCode === null && proc.child.signalCode === null) proc.child.kill('SIGTERM')
    const timer = setTimeout(() => { proc.child.kill('SIGKILL') }, 15_000)
    try {
      return await proc.closed
    } finally {
      clearTimeout(timer)
      this.child = undefined
    }
  }
}

function sse(events: readonly Record<string, unknown>[]): string {
  return events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

function toolUseResponse(id: string, name: string, input: Record<string, unknown>): string {
  return sse([
    { type: 'message_start', message: { id: `m-${id}`, model: 'deepseek-v4-flash', usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ])
}

function textResponse(text: string): string {
  return sse([
    { type: 'message_start', message: { id: 'm-final', model: 'deepseek-v4-flash', usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ])
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => { setTimeout(resolve, 50) })
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function freePort(): Promise<number> {
  const server = createNetServer()
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  if (address === null || typeof address === 'string') throw new Error('no free port')
  return address.port
}

const worlds: string[] = []
afterEach(() => {
  for (const world of worlds.splice(0)) rmSync(world, { recursive: true, force: true })
})

describe.skipIf(!builtArtifactsExist || process.platform === 'win32')('Jarvis job across a real restart', () => {
  it('leaves the interrupted job session stopped and runs the next job', async () => {
    const world = mkdtempSync(join(tmpdir(), 'dsh-jarvis-restart-e2e-'))
    worlds.push(world)
    const home = join(world, 'home')
    mkdirSync(home)
    const listenPort = await freePort()
    // Nothing listens here: the fixture must never reach a real hub or browser.
    const deadUrl = `http://127.0.0.1:${String(await freePort())}`
    const patch = join(world, 'fixture.patch.yml')
    writeFileSync(patch, [
      '- insert:',
      '    - id: enpoi-jarvis',
      `      name: ${PLUGIN}`,
      '      config:',
      `        workdir: ${JSON.stringify(join(world, 'jarvis'))}`,
      '        fullAccess: true',
      `        listen: { port: ${String(listenPort)} }`,
      `        hub: { url: ${JSON.stringify(deadUrl)} }`,
      `        browser: { url: ${JSON.stringify(`${deadUrl}/mcp`)} }`,
      "        orchestrator: { route: 'deepseek-official/deepseek-flash' }",
      '',
    ].join('\n'))

    const jobRequests: string[] = []
    const model = createServer((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => { body += chunk })
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        let system: unknown
        try { system = (JSON.parse(body) as { system?: unknown }).system } catch { /* not a model request */ }
        if (!body.includes('[JARVIS-JOB') || JSON.stringify(system ?? '').startsWith('"Create a concise title')) {
          response.end(textResponse('Side request'))
          return
        }
        jobRequests.push(body)
        response.end(jobRequests.length === 1
          ? toolUseResponse('call-long', 'bash', { command: 'sleep 90', description: 'Long harmless step', timeout: 120_000 })
          : textResponse('SECOND_JOB_DONE'))
      })
    })
    await new Promise<void>((resolve) => { model.listen(0, '127.0.0.1', resolve) })
    const address = model.address()
    if (address === null || typeof address === 'string') throw new Error('model fixture did not listen')
    const modelUrl = `http://127.0.0.1:${String(address.port)}`

    const stateFile = join(home, 'jarvis', 'state.json')
    type Job = { state: string; sessionId?: string }
    const jobOf = (jobId: string): Job | undefined => {
      try { return (JSON.parse(readFileSync(stateFile, 'utf8')) as { jobs: Record<string, Job> }).jobs[jobId] } catch { return undefined }
    }
    const submit = async (jobId: string, goal: string): Promise<void> => {
      await waitFor(async () => {
        try {
          const response = await fetch(`http://127.0.0.1:${String(listenPort)}/v1/protocol/request`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${BEARER}` },
            body: JSON.stringify({
              type: 'job.submit', jobId, fence: 1, requestId: `req_${randomUUID().replaceAll('-', '')}`, goal, context: { conversationTail: [] },
            }),
          })
          return response.ok
        } catch { return false }
      }, `submit ${jobId}`)
    }
    const firstJob = 'job_01ARZ3NDEKTSV4RRFFQ69G5FAV'
    const secondJob = 'job_01ARZ3NDEKTSV4RRFFQ69G5FAW'
    let current: ServerProcess | undefined
    const host = new RestartableHost(world, modelUrl, patch)
    try {
      current = host.start()
      await current.url
      await submit(firstJob, 'Run one long step.')
      await waitFor(() => jobRequests.length === 1 && jobOf(firstJob)?.state === 'running', 'running job').catch((error: unknown) => {
        throw new Error(`${String(error)}\n${JSON.stringify(jobOf(firstJob))}\n${current?.logs().slice(-6000) ?? ''}`)
      })
      const sessionId = jobOf(firstJob)?.sessionId
      if (sessionId === undefined) throw new Error('the running job has no session')
      await new Promise((resolve) => { setTimeout(resolve, 500) })
      await host.stop(current)
      const marker = readFileSync(join(home, 'state', 'restart-resume.json'), 'utf8')
      expect(marker).toContain(sessionId)

      current = host.start()
      await current.url
      await waitFor(() => jobOf(firstJob)?.state === 'interrupted', 'interrupted job')
      const logs = (): string => current?.logs() ?? ''
      await waitFor(() => logs().includes('restart-resume: '), 'continuation decision')
      // A continued session would reach the model within this time.
      await new Promise((resolve) => { setTimeout(resolve, 4000) })
      expect(logs()).toContain(`restart-resume: session ${sessionId} was not continued`)
      expect(logs()).not.toContain('restart-resume: continued session')
      expect(jobRequests).toHaveLength(1)

      await submit(secondJob, 'Answer briefly.')
      await waitFor(() => jobOf(secondJob)?.state === 'done', 'second job')
      expect(jobOf(secondJob)?.sessionId).not.toBe(sessionId)
    } finally {
      if (current !== undefined) await host.stop(current).catch(() => undefined)
      model.closeAllConnections()
      await new Promise<void>((resolve) => { model.close(() => { resolve() }) })
    }
  }, 240_000)
})
