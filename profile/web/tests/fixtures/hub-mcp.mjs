/**
 * Keyless loopback Streamable-HTTP MCP fixture for W8.
 *
 * Returns the release-owned static roster byte-for-byte (no SDK-generated
 * schema drift), validates the job/fence bearer on every request, exposes no
 * `remember`, bounds `report_progress`, and logs tool names (never the bearer).
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..', '..')
const rosterPath = process.argv[7] ?? join(repoRoot, 'profile', 'web', 'packages', 'enpoi-worker-app', 'hub-tools.json')
const roster = JSON.parse(readFileSync(rosterPath, 'utf8'))

const port = Number(process.argv[2])
const logPath = process.argv[3]
const jobId = process.argv[4]
const fence = process.argv[5]
const bearer = process.argv[6]
const log = (entry) => { try { appendFileSync(logPath, `${JSON.stringify(entry)}\n`) } catch {} }

const sessions = new Map()
let sequence = 0
const toolNames = new Set(roster.tools.map(tool => tool.name))

const http = createServer((req, res) => {
  void (async () => {
    const authorization = req.headers.authorization
    const requestJob = req.headers['x-jarvis-job-id']
    const requestFence = req.headers['x-jarvis-job-fence']
    const sessionId = req.headers['mcp-session-id']?.toString()
    if (req.method !== 'POST') { log({ rejected: 'method', method: req.method ?? null }); res.writeHead(405).end(); return }
    if (authorization !== `Bearer ${bearer}` || requestJob !== jobId || requestFence !== fence) {
      log({ rejected: 'headers', hasAuthorization: authorization !== undefined,
        jobMatches: requestJob === jobId, fenceMatches: requestFence === fence })
      res.writeHead(401).end('authorization required')
      return
    }
    let raw = ''
    for await (const chunk of req) raw += String(chunk)
    let message
    try { message = JSON.parse(raw) } catch { res.writeHead(400).end(); return }
    if (message.method === undefined) { res.writeHead(202).end(); return }
    log({ method: message.method })
    if (message.method === 'initialize') {
      const id = `protocol-${++sequence}`
      sessions.set(id, { job: jobId, fence })
      res.setHeader('mcp-session-id', id)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        jsonrpc: '2.0', id: message.id,
        result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'jarvis-hub-fixture', version: '1.0.0' } },
      }))
      return
    }
    if (sessionId === undefined || sessions.get(sessionId)?.job !== jobId) {
      log({ rejected: 'session', method: message.method })
      res.writeHead(401).end('session required')
      return
    }
    if (message.id === undefined) { res.writeHead(202).end(); return }
    const reply = (result) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    }
    const fail = (text) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        jsonrpc: '2.0', id: message.id,
        result: { content: [{ type: 'text', text }], isError: true },
      }))
    }
    if (message.method === 'tools/list') {
      reply({ tools: roster.tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })) })
      return
    }
    if (message.method === 'tools/call') {
      const name = message.params?.name
      const args = message.params?.arguments ?? {}
      if (!toolNames.has(name)) { fail(`unknown tool ${String(name)}`); return }
      if (name === 'knowledge_search') {
        log({ tool: name, queryLength: String(args.query ?? '').length })
        reply({ content: [{ type: 'text', text: JSON.stringify([{ title: 'Fixture knowledge', snippet: `hit:${String(args.query ?? '')}` }]) }], isError: false })
        return
      }
      if (name === 'knowledge_facts') {
        log({ tool: name, queryLength: String(args.query ?? '').length })
        reply({ content: [{ type: 'text', text: JSON.stringify([{ fact: 'fixture fact', confidence: 'confirmed' }]) }], isError: false })
        return
      }
      if (name === 'calendar_agenda') {
        log({ tool: name, day: args.day ?? null })
        reply({ content: [{ type: 'text', text: JSON.stringify([{ at: '09:00', title: 'Fixture standup' }]) }], isError: false })
        return
      }
      if (name === 'report_progress') {
        if (typeof args.message !== 'string' || args.message.length === 0 || args.message.length > 512
          || (args.phase !== undefined && (typeof args.phase !== 'string' || args.phase.length === 0 || args.phase.length > 32))
          || (args.percent !== undefined && (!Number.isInteger(args.percent) || args.percent < 0 || args.percent > 100))) {
          log({ tool: name, rejected: 'payload' })
          fail('invalid progress payload')
          return
        }
        log({ tool: name, phase: args.phase ?? null, percent: args.percent ?? null, messageLength: args.message.length })
        reply({ content: [{ type: 'text', text: JSON.stringify({ ok: true, jobId, fence: Number(fence), phase: args.phase ?? null, percent: args.percent ?? null }) }], isError: false })
        return
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unsupported' },
    }))
  })().catch((error) => {
    log({ rejected: 'handler', error: error instanceof Error ? error.message : String(error) })
    if (!res.headersSent) res.writeHead(500).end('handler error')
  })
})
http.listen(port, '127.0.0.1', () => log({ ready: true, port }))
const close = () => http.close(() => process.exit(0))
process.on('SIGTERM', close)
process.on('SIGINT', close)
