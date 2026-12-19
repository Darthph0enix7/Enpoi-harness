/**
 * Real-composition e2e: a delegated child's first model request carries the
 * project briefing board the root wrote.
 *
 * Boots the shipped Web profile over a scratch home with a scripted model: the
 * root reads/writes the board through the real `board_write` tool, then calls
 * the real `subagent` tool. The child's first request must contain the board
 * text in the `project:briefing` system section (the live regression dropped
 * it because the whiteboard plugin's one-shot `ctx.get('subagents')` ran
 * before the subagent service was active).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const DSH_BIN = join(REPO_ROOT, 'apps/cli/lib/bin.js')
const PROFILE_ROOT = join(REPO_ROOT, 'profile', 'web')
const builtArtifactsExist = existsSync(DSH_BIN) && existsSync(join(REPO_ROOT, 'apps/web/dist/index.html'))

const BOARD_CANARY = 'BRIEFING-CANARY-9421'
const worlds: string[] = []
afterEach(() => {
  for (const world of worlds.splice(0)) rmSync(world, { recursive: true, force: true })
})

function textSse(text: string): string {
  return [
    { type: 'message_start', message: { id: 'm-text', model: 'deepseek-flash', usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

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

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`timed out waiting for ${label}`)
}

describe.skipIf(!builtArtifactsExist)('child project briefing (real Web profile composition)', () => {
  it('delivers the root board to a child spawned through the real subagent tool', async () => {
    const world = mkdtempSync(join(tmpdir(), 'dsh-child-briefing-'))
    worlds.push(world)
    const home = join(world, 'home')
    const workspace = join(world, 'workspace')
    mkdirSync(home)
    mkdirSync(workspace)
    seedProfile(home)

    const childBodies: string[] = []
    let rootSpawnedChild = false
    const model = createServer((req, res) => {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (chunk: string) => { body += chunk })
      req.on('end', () => {
        let messagesText = ''
        try {
          const parsed = JSON.parse(body) as { messages?: unknown }
          messagesText = JSON.stringify(parsed.messages ?? [])
        } catch { /* ignored */ }
        const isChild = messagesText.includes('CHILD_TASK:briefing-e2e')
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (messagesText.includes('Generate the session title from this JSON')) {
          res.end(textSse('Child briefing e2e'))
          return
        }
        if (isChild) {
          childBodies.push(body)
          res.end(textSse('CHILD_DONE'))
          return
        }
        if (messagesText.includes('ROOT_TASK:briefing-e2e')) {
          const hasToolResult = messagesText.includes('"type":"tool_result"')
          if (!hasToolResult) {
            res.end(toolSse('call-board-write', 'board_write', {
              text: `# Project briefing board\nVision: one hub.\nBRIEFING-${BOARD_CANARY}`,
              baseVersion: 0,
            }))
            return
          }
          if (!rootSpawnedChild) {
            rootSpawnedChild = true
            res.end(toolSse('call-subagent', 'subagent', {
              description: 'fixer: briefing e2e child',
              prompt: 'CHILD_TASK:briefing-e2e report what the project briefing says.',
              role: 'fixer',
            }))
            return
          }
          res.end(textSse('ROOT_DONE'))
          return
        }
        res.end(textSse('OK'))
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
          DEEPSEEK_API_KEY: 'keyless-child-briefing-fixture',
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
      const connectUrl = new URL('/connect', origin)
      connectUrl.searchParams.set('token', token)
      connectUrl.searchParams.set('interactions', 'answer')
      const connected = await fetch(connectUrl, { redirect: 'manual' })
      const cookie = connected.headers.get('set-cookie')?.split(';', 1)[0]
      if (cookie === undefined) throw new Error(`/connect did not issue a cookie (status ${String(connected.status)})`)

      type RemoteResult<T> = { ok: true; value: T } | { ok: false; error?: { message?: string } }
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

      const created = await remote<{ sessionId: string }>('session/create', { request: { cwd: workspace } })
      await remote('session/selectModel', {
        request: { sessionId: created.sessionId, provider: 'deepseek-official', model: 'deepseek-flash', persistDefault: false },
      })
      await remote('permissionPresets/set', {
        request: { sessionId: created.sessionId, preset: 'danger-full-access' },
      })
      await remote('session/prompt', {
        request: {
          requestId: randomUUID(),
          sessionId: created.sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: 'ROOT_TASK:briefing-e2e write the board and delegate a child' }],
        },
      })
      await waitFor(() => childBodies.length > 0, 'child first model request')

      const childBody = childBodies[0]!
      expect(childBody).toContain('## Project briefing')
      expect(childBody).toContain(`BRIEFING-${BOARD_CANARY}`)
      expect(childBody).toContain('Vision: one hub.')
    } catch (error) {
      if (output !== '') process.stderr.write(`child-briefing-e2e host output:\n${output.slice(-12000)}\n`)
      throw error
    } finally {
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
