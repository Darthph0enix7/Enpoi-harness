/**
 * Fork: real built Host restart mid-turn.
 *
 * Boots the Web profile twice on one scratch home with a scripted model:
 * a completed side-effect tool runs, then a gated tool parks on approval and
 * the first Host receives SIGTERM. The second Host must auto-continue the
 * interrupted turn (developer note), re-ask the parked approval (answerable
 * after boot), and never repeat the completed side effect.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const DSH_BIN = join(REPO_ROOT, 'apps/cli/lib/bin.js')
const FIXTURE = fileURLToPath(new URL('./fixtures/restart-resume-plugin.mjs', import.meta.url))
const builtArtifactsExist = existsSync(DSH_BIN) && existsSync(join(REPO_ROOT, 'apps/web/dist/index.html'))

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

async function hostRpc(url: string): Promise<<T>(endpoint: string, args: object) => Promise<T>> {
  const authenticated = await fetch(url, { redirect: 'manual' })
  const cookie = authenticated.headers.get('set-cookie')?.split(';', 1)[0]
  if (cookie === undefined) throw new Error('server did not issue an authentication cookie')
  return async <T>(endpoint: string, args: object): Promise<T> => {
    const response = await fetch(new URL(`/api/${endpoint}`, url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: endpoint, payload: { args } }),
    })
    const result = await response.json() as { result: { ok: boolean; value: T; error?: { message: string } } }
    if (!result.result.ok) throw new Error(`${endpoint}: ${String(result.result.error?.message)}`)
    return result.result.value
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

const worlds: string[] = []
afterEach(() => {
  for (const world of worlds.splice(0)) rmSync(world, { recursive: true, force: true })
})

describe.skipIf(!builtArtifactsExist)('restart-resume e2e', () => {
  it('continues a mid-turn session after a real Host restart and re-asks a parked approval', async () => {
    const world = mkdtempSync(join(tmpdir(), 'dsh-restart-resume-e2e-'))
    worlds.push(world)
    const home = join(world, 'home')
    const workspace = join(world, 'workspace')
    mkdirSync(home)
    mkdirSync(workspace)
    const effects = join(world, 'effects.txt')
    const pending = join(world, 'approval-pending.json')
    const decision = join(world, 'approval-decision.txt')
    writeFileSync(effects, '')
    const patch = join(world, 'fixture.patch.yml')
    writeFileSync(patch, [
      '- insert:',
      '    - id: restart-resume-fixture',
      `      name: ${FIXTURE}`,
      '      config:',
      `        effects: ${JSON.stringify(effects)}`,
      `        pending: ${JSON.stringify(pending)}`,
      `        decision: ${JSON.stringify(decision)}`,
      '',
    ].join('\n'))

    const modelRequests: Array<{ body: string }> = []
    const model = createServer((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => { body += chunk })
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        let parsed: { system?: unknown; messages?: unknown[] } = {}
        try { parsed = JSON.parse(body) as typeof parsed } catch { /* ignore */ }
        if (typeof parsed.system === 'string'
          && parsed.system.startsWith('Create a concise title for an AI coding-assistant session')) {
          response.end(textResponse('Restart resume test'))
          return
        }
        modelRequests.push({ body })
        const turn = modelRequests.length
        if (turn === 1) {
          response.end(toolUseResponse('call-side', 'restart_side_effect', { step: 'completed-before-restart' }))
        } else if (turn === 2) {
          response.end(toolUseResponse('call-gated-1', 'restart_gated_side_effect', { step: 'after-restart-approval' }))
        } else if (turn === 3) {
          response.end(toolUseResponse('call-gated-2', 'restart_gated_side_effect', { step: 'after-restart-approval' }))
        } else {
          response.end(textResponse('RESTART_RESUME_DONE'))
        }
      })
    })
    await new Promise<void>((resolve, reject) => {
      model.once('error', reject)
      model.listen(0, '127.0.0.1', resolve)
    })
    const address = model.address()
    if (address === null || typeof address === 'string') throw new Error('model fixture did not listen')
    const modelUrl = `http://127.0.0.1:${String(address.port)}`
    let first: ServerProcess | undefined
    let second: ServerProcess | undefined
    const host = new RestartableHost(world, modelUrl, patch)
    try {
      first = host.start()
      const url = await first.url
      const port = Number(new URL(url).port)
      const rpc = await hostRpc(url)
      const created = await rpc<{ sessionId: string }>('session/create', { request: { cwd: workspace } })
      const sessionId = created.sessionId
      // Pin the scripted endpoint's provider route (the scratch
      // profile has no user model default).
      await rpc('session/selectModel', {
        request: { sessionId, provider: 'deepseek-official', model: 'deepseek-flash', persistDefault: false },
      })
      await rpc('session/prompt', {
        request: {
          requestId: randomUUID(),
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: 'Run the restart-resume fixture scenario.' }],
        },
      })

      // The completed tool ran, then the gated tool parked on approval.
      await waitFor(() => readFileSync(effects, 'utf8') === 'completed-before-restart\n', 'completed side effect')
      await waitFor(() => existsSync(pending), 'parked approval before restart')
      const firstPending = JSON.parse(readFileSync(pending, 'utf8')) as { callId?: string; toolName: string }
      expect(firstPending.toolName).toBe('restart_gated_side_effect')
      expect(modelRequests).toHaveLength(2)

      const exited = await host.stop(first)
      first = undefined
      expect(exited.code).toBe(0)
      // Durable handoff written before shutdown; the marker names the open turn,
      // the in-flight tool, and the parked approval.
      const resumeMarkerPath = join(home, 'state', 'restart-resume.json')
      await waitFor(() => existsSync(resumeMarkerPath), 'resume marker')
      const persisted = JSON.parse(readFileSync(resumeMarkerPath, 'utf8')) as {
        sessions: Array<{ sessionId: string; pendingApprovals: Array<{ toolName: string }>; inFlightTools: unknown[] }>
      }
      const persistedSession = persisted.sessions.find(entry => entry.sessionId === sessionId)
      expect(persistedSession).toBeDefined()
      expect(persistedSession?.pendingApprovals.some(ask => ask.toolName === 'restart_gated_side_effect')).toBe(true)

      // Boot the second Host on the same port and scratch home. It must resume
      // the interrupted turn on its own, before any client prompt.
      unlinkSync(pending)
      const replacement = new RestartableHost(world, modelUrl, patch, port)
      second = replacement.start()
      const url2 = await second.url
      await waitFor(() => modelRequests.length >= 3, 'auto-resumed model request')
      const resumedPrompt = modelRequests[2]?.body ?? ''
      expect(resumedPrompt).toContain('harness restart note')
      expect(resumedPrompt).toContain('call-gated-1')
      await waitFor(() => existsSync(pending), 're-asked approval after restart')
      const secondPending = JSON.parse(readFileSync(pending, 'utf8')) as { callId?: string; toolName: string }
      expect(secondPending.toolName).toBe('restart_gated_side_effect')
      expect(secondPending.callId).not.toBe(firstPending.callId)

      // Answer the parked ask after restart; the gated tool executes once.
      writeFileSync(decision, 'allowed-once')
      await waitFor(() => modelRequests.length >= 4, 'final model request')
      const rpc2 = await hostRpc(url2)
      await waitFor(async () => {
        try {
          const state = await rpc2<{ latch: string; lastTurnEnd?: { reason: string }; pendingAsks: unknown[] }>('session/executionState', { request: { sessionId } })
          return state.latch === 'idle' && state.lastTurnEnd?.reason === 'completed' && state.pendingAsks.length === 0
        } catch {
          return false
        }
      }, 'resumed turn completion')

      // No duplicate side effect: one line for the pre-restart completed tool,
      // one for the post-restart approved tool.
      expect(readFileSync(effects, 'utf8')).toBe('completed-before-restart\nafter-restart-approval\n')
      type PageRecord = {
        event?: { type: string; data?: { content?: Array<{ text?: string }> }; source?: { kind?: string } }
      }
      const page = await rpc2<{ records: PageRecord[] }>(
        'session/events', { request: { address: { kind: 'session', sessionId }, maxMessages: 500 } },
      )
      const serialized = JSON.stringify(page.records)
      expect(serialized).toContain('harness restart note')
      const decisions = page.records.filter(record => record.event?.type === 'approval/decided')
      expect(decisions.some(record => JSON.stringify(record).includes('allowed-once'))).toBe(true)
    } finally {
      if (first !== undefined) await host.stop(first).catch(() => undefined)
      if (second !== undefined) {
        if (second.child.exitCode === null && second.child.signalCode === null) second.child.kill('SIGTERM')
        await Promise.race([second.closed, new Promise(resolve => setTimeout(resolve, 5_000))])
        if (second.child.exitCode === null && second.child.signalCode === null) second.child.kill('SIGKILL')
      }
      await new Promise<void>((resolve, reject) => {
        model.close((error) => { if (error) reject(error); else resolve() })
        model.closeAllConnections()
      })
    }
  }, 180_000)
})
