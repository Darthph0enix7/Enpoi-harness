/**
 * Real-composition e2e: a delegated child's approval ask while its root sits
 * between turns.
 *
 * Boots the Web profile (the shipped `profile/web` bundle list and
 * `cordis.patch.yml` over a scratch home) with a scripted model and a single
 * connected owner answer Client over the real Gateway `/api/remote.mux`
 * stream. Two flows are proven against the real composition:
 *
 * - interactive root: the root ends its turn after dispatching a background
 *   child; the child's ask parks AND the normal `approval/request` waterfall
 *   reaches the connected Client while the root is idle; approving over
 *   `$events/result` runs the child's command.
 * - Full-access root (`danger-full-access`): the same idle child ask is
 *   auto-allowed by the root's standing consent — no card is dispatched — and
 *   the command runs without waiting for another root turn.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const DSH_BIN = join(REPO_ROOT, 'apps/cli/lib/bin.js')
const PROFILE_ROOT = join(REPO_ROOT, 'profile', 'web')
const builtArtifactsExist = existsSync(DSH_BIN) && existsSync(join(REPO_ROOT, 'apps/web/dist/index.html'))

const worlds: string[] = []
afterEach(() => {
  for (const world of worlds.splice(0)) rmSync(world, { recursive: true, force: true })
})

/** One text-only Anthropic Messages SSE response. */
function textSse(text: string): string {
  return [
    { type: 'message_start', message: { id: 'm-text', model: 'deepseek-flash', usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

/** One tool-use Anthropic Messages SSE response. */
function toolSse(id: string, name: string, input: Record<string, unknown>): string {
  return [
    { type: 'message_start', message: { id: `m-${id}`, model: 'deepseek-flash', usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

interface FlowState {
  /** Released only after the root's first turn ends, so the ask is born idle. */
  readonly childGate: PromiseWithResolvers<undefined>
  readonly marker: string
}

type RemoteResult<T> = { ok: true; value: T } | { ok: false; error?: { message?: string } }

interface ServerFrame {
  type?: string
  streamId?: string
  value?: {
    type?: string
    clientId?: string
    event?: string
    eventId?: string
    agentId?: string
    request?: Record<string, unknown>
  }
}

interface ApprovalRequestView {
  toolName?: string
  reason?: string
  origin?: { kind?: string; sessionId?: string; rootSessionId?: string; label?: string; depth?: number }
}

function isForwardedCardFor(frame: ServerFrame, sessionId: string): boolean {
  if (frame.type !== 'item' || frame.value?.type !== 'waterfall' || frame.value.event !== 'approval/request') return false
  const request = frame.value.request as ApprovalRequestView | undefined
  return request?.origin?.rootSessionId === sessionId
}

/** Copy the shipped Web profile tree into a scratch home and link its modules. */
function seedProfile(home: string): void {
  const profile = join(home, 'profiles', 'web')
  mkdirSync(join(profile, 'node_modules', '@deepseek-ai'), { recursive: true })
  for (const file of ['package.json', 'cordis.patch.yml', 'compatibility.json']) {
    cpSync(join(PROFILE_ROOT, file), join(profile, file))
  }
  for (const dir of ['packages', 'skills', 'presets', 'patches', 'device-patches', 'scripts']) {
    const source = join(PROFILE_ROOT, dir)
    if (existsSync(source)) cpSync(source, join(profile, dir), { recursive: true })
  }
  writeFileSync(join(profile, 'cordis.yml'), '[]\n')
  for (const entry of readdirSync(join(profile, 'packages'))) {
    symlinkSync(join('..', 'packages', entry), join(profile, 'node_modules', `dsh-${entry}`))
  }
  for (const modulesRoot of [join(REPO_ROOT, 'apps/cli/node_modules'), join(REPO_ROOT, 'node_modules')]) {
    if (!existsSync(modulesRoot)) continue
    const scoped = join(modulesRoot, '@deepseek-ai')
    if (existsSync(scoped)) {
      for (const entry of readdirSync(scoped)) {
        const dest = join(profile, 'node_modules', '@deepseek-ai', entry)
        if (!existsSync(dest)) symlinkSync(join(scoped, entry), dest)
      }
    }
    for (const entry of readdirSync(modulesRoot)) {
      if (entry === '@deepseek-ai') continue
      const dest = join(profile, 'node_modules', entry)
      if (!existsSync(dest)) symlinkSync(join(modulesRoot, entry), dest)
    }
  }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`timed out waiting for ${label}`)
}

describe.skipIf(!builtArtifactsExist)('child approval while the root is idle (real Web profile composition)', () => {
  it('delivers the idle ask card to a connected Client and auto-allows it for a Full-access root', async () => {
    const world = mkdtempSync(join(tmpdir(), 'dsh-child-approval-idle-'))
    worlds.push(world)
    const home = join(world, 'home')
    const workspace = join(world, 'workspace')
    mkdirSync(home)
    mkdirSync(workspace)
    seedProfile(home)

    const flows = new Map<string, FlowState>()
    const requestCount = { titles: 0 }
    const model = createServer((req, res) => {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (chunk: string) => { body += chunk })
      req.on('end', () => {
        let parsed: { messages?: unknown } = {}
        try { parsed = JSON.parse(body) as typeof parsed } catch { /* ignored */ }
        const messages = JSON.stringify(parsed.messages ?? [])
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (messages.includes('Generate the session title from this JSON')) {
          requestCount.titles += 1
          res.end(textSse('Child approval e2e'))
          return
        }
        // The task marker appears first in the caller's own user text; recall
        // hints and system reminders may quote the parent's marker later.
        const rawMessages = Array.isArray(parsed.messages) ? parsed.messages as Array<{ role?: string; content?: unknown }> : []
        const firstUser = rawMessages.find(message => message.role === 'user')
        const taskText = JSON.stringify(firstUser?.content ?? [])
        const rootMatch = /ROOT_TASK:([a-z0-9-]+)/.exec(taskText)
        const childMatch = /CHILD_RUN:([a-z0-9-]+)/.exec(taskText)
        const isChildTask = childMatch !== null && (rootMatch === null || childMatch.index < rootMatch.index)
        const flowId = isChildTask ? childMatch[1] : rootMatch?.[1]
        const flow = flowId === undefined ? undefined : flows.get(flowId)
        if (flow === undefined) {
          res.end(textSse('OK'))
          return
        }
        const hasToolResult = messages.includes('"type":"tool_result"')
        if (!isChildTask) {
          if (hasToolResult) {
            res.end(textSse('ROOT_DONE'))
            return
          }
          res.end(toolSse('call-subagent', 'subagent', {
            description: `Retest ${flowId}`,
            prompt: `CHILD_RUN:${flowId} run the marker command`,
            role: 'fixer',
          }))
          return
        }
        if (!hasToolResult) {
          // Wait until the root's first turn ended, so the child's ask is
          // dispatched while the root genuinely sits between turns.
          void flow.childGate.promise.then(() => {
            res.end(toolSse('call-bash', 'bash', {
              description: 'write the marker',
              command: `python3 -c "open('${flow.marker}','w').write('ok')"`,
            }))
          })
          return
        }
        res.end(textSse('CHILD_DONE'))
      })
    })
    await new Promise<void>((resolve, reject) => {
      model.once('error', reject)
      model.listen(0, '127.0.0.1', () => { resolve() })
    })
    const address = model.address()
    if (address === null || typeof address === 'string') throw new Error('model fixture did not listen')
    const modelUrl = `http://127.0.0.1:${String(address.port)}`
    const overlay = join(world, 'fixture.patch.yml')
    writeFileSync(overlay, [
      '- id: llm-deepseek',
      '  disabled: false',
      '  config:',
      `    baseURL: ${JSON.stringify(modelUrl)}`,
      '    apiKeyEnv: DEEPSEEK_API_KEY',
      '',
    ].join('\n'))

    let host: ChildProcess | undefined
    let socket: WebSocket | undefined
    let output = ''
    try {
      host = spawn(process.execPath, [
        DSH_BIN, '--profile', 'web', '--patch', overlay, '--no-open', '--port', '0',
      ], {
        cwd: world,
        env: {
          ...process.env,
          NODE_OPTIONS: '',
          DSH_HOME: home,
          DSH_AGENTS_HOME: join(world, 'agents'),
          DSH_TELEMETRY_DISABLED: '1',
          DEEPSEEK_API_KEY: 'keyless-child-approval-fixture',
          DEEPSEEK_BASE_URL: modelUrl,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const ready = Promise.withResolvers<string>()
      const receive = (chunk: Buffer): void => {
        output += chunk.toString()
        const url = /dsh web: (http:\/\/[^\s]+)/.exec(output)?.[1]
        if (url !== undefined) ready.resolve(url)
      }
      host.stdout?.on('data', receive)
      host.stderr?.on('data', receive)
      host.once('error', (error) => { ready.reject(error) })
      host.once('close', (code, signal) => {
        ready.reject(new Error(`host exited before readiness: ${JSON.stringify({ code, signal })}\n${output}`))
      })
      const rawUrl = await Promise.race([
        ready.promise,
        new Promise<never>((_, reject) => {
          setTimeout(() => { reject(new Error(`host readiness timed out\n${output}`)) }, 90_000)
        }),
      ])
      const launchUrl = new URL(rawUrl)
      const token = launchUrl.searchParams.get('token')
      if (token === null) throw new Error(`host launch URL carried no token: ${rawUrl}`)
      const origin = launchUrl.origin

      // The connected answer Client: the real browser's /connect exchange
      // with interactions=answer, then one $events stream on the remote mux.
      const connectUrl = new URL('/connect', origin)
      connectUrl.searchParams.set('token', token)
      connectUrl.searchParams.set('interactions', 'answer')
      const connected = await fetch(connectUrl, { redirect: 'manual' })
      const cookie = connected.headers.get('set-cookie')?.split(';', 1)[0]
      if (cookie === undefined) throw new Error(`/connect did not issue a cookie (status ${String(connected.status)})`)

      const remote = async <T>(endpoint: string, args: Record<string, unknown>): Promise<T> => {
        const response = await fetch(new URL(`/api/${endpoint}`, origin), {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: endpoint, payload: { args } }),
        })
        const text = await response.text()
        if (!response.ok) throw new Error(`${endpoint} HTTP ${String(response.status)}: ${text}`)
        const body = JSON.parse(text) as { result: RemoteResult<T> }
        if (!body.result.ok) throw new Error(`${endpoint}: ${body.result.error?.message ?? 'failed'}`)
        return body.result.value
      }

      socket = new WebSocket(`${origin.replace(/^http/, 'ws')}/api/remote.mux`, { headers: { cookie } })
      const frames: ServerFrame[] = []
      socket.on('message', (data) => {
        frames.push(JSON.parse(data.toString()) as ServerFrame)
      })
      await new Promise<void>((resolve, reject) => {
        socket!.once('open', () => { resolve() })
        socket!.once('error', reject)
      })
      socket.send(JSON.stringify({ type: 'open', streamId: 'events', endpoint: '$events', payload: { args: {} } }))
      let clientId: string | undefined
      await waitFor(() => {
        const readyFrame = frames.find(frame => frame.type === 'item' && frame.value?.type === 'ready')
        if (typeof readyFrame?.value?.clientId === 'string') clientId = readyFrame.value.clientId
        return clientId !== undefined
      }, 'Remote event stream ready', 15_000)
      if (clientId === undefined) throw new Error('event stream omitted its Client id')
      await remote<{ ok?: boolean }>('$events/subscribe', { clientId, all: true })

      const runFlow = async (tag: string, options: { readonly fullAccess: boolean }): Promise<void> => {
        const flow: FlowState = {
          childGate: Promise.withResolvers<undefined>(),
          marker: join(workspace, `marker-${tag}.txt`),
        }
        flows.set(tag, flow)
        const created = await remote<{ sessionId: string }>('session/create', { request: { cwd: workspace } })
        const sessionId = created.sessionId
        await remote('session/selectModel', {
          request: { sessionId, provider: 'deepseek-official', model: 'deepseek-flash', persistDefault: false },
        })
        if (options.fullAccess) {
          const selection = await remote<{ currentValue: string }>('permissionPresets/set', {
            request: { sessionId, preset: 'danger-full-access' },
          })
          expect(selection.currentValue).toBe('danger-full-access')
        }
        const firstFrame = frames.length
        await remote('session/prompt', {
          request: {
            requestId: randomUUID(),
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: `ROOT_TASK:${tag} dispatch` }],
          },
        })
        // Root goes idle after dispatching the background child.
        await waitFor(async () => {
          const page = await remote<{ records: Array<{ event?: { type?: string; data?: { turn?: number } } }> }>(
            'session/events',
            { request: { address: { kind: 'session', sessionId }, maxMessages: 300 } },
          )
          return page.records.some(record => record.event?.type === 'turn/end' && record.event.data?.turn === 1)
        }, `root turn end (${tag})`, 75_000)
        flow.childGate.resolve(undefined)

        if (options.fullAccess) {
          await waitFor(() => existsSync(flow.marker), `auto-allowed command (${tag})`, 30_000)
          expect(readFileSync(flow.marker, 'utf8')).toBe('ok')
          const cards = frames.slice(firstFrame).filter(frame => isForwardedCardFor(frame, sessionId))
          expect(cards).toHaveLength(0)
          return
        }

        await waitFor(
          () => frames.slice(firstFrame).some(frame => isForwardedCardFor(frame, sessionId)),
          `forwarded approval card on the connected Client (${tag})`,
          30_000,
        )
        const card = frames.slice(firstFrame).find(frame => isForwardedCardFor(frame, sessionId))
        if (card?.value?.eventId === undefined) throw new Error('approval card frame had no eventId')
        const request = card.value.request as ApprovalRequestView
        expect(request.toolName).toBe('bash')
        expect(request.reason).toContain('python3')
        expect(request.origin).toMatchObject({ kind: 'child', rootSessionId: sessionId })
        expect(typeof request.origin?.sessionId).toBe('string')

        // The Gateway's pending Remote events carry the ask on the idle root.
        const pending = await remote<{ pendingInput?: readonly string[] }>('session/state', { request: { sessionId } })
        expect(pending.pendingInput ?? []).toContain('approval')

        await remote('$events/result', {
          clientId,
          eventId: card.value.eventId,
          outcome: { kind: 'result', value: 'allowed-once' },
        })
        await waitFor(() => existsSync(flow.marker), `approved command (${tag})`, 30_000)
        expect(readFileSync(flow.marker, 'utf8')).toBe('ok')
        await waitFor(async () => {
          const state = await remote<{ pendingInput?: readonly string[] }>('session/state', { request: { sessionId } })
          return !(state.pendingInput ?? []).includes('approval')
        }, `approval withdrawal (${tag})`, 15_000)
      }

      await runFlow('interactive', { fullAccess: false })
      await runFlow('full-access', { fullAccess: true })
    } catch (error) {
      if (output !== '') process.stderr.write(`child-approval-idle host output:\n${output}\n`)
      throw error
    } finally {
      try { socket?.terminate() } catch { /* ignored */ }
      if (host !== undefined && host.exitCode === null && host.signalCode === null) {
        host.kill('SIGTERM')
        await Promise.race([
          new Promise<void>((resolve) => { host!.once('close', () => { resolve() }) }),
          new Promise<void>((resolve) => { setTimeout(() => { host!.kill('SIGKILL'); resolve() }, 5_000) }),
        ])
      }
      model.closeAllConnections()
      await new Promise<void>((resolve) => { model.close(() => { resolve() }) })
    }
  }, 240_000)
})
