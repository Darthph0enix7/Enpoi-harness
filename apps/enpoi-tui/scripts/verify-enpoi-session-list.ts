/** `/resume` must reach every conversation, however many subagent runs are newer.
 * Real backend and client against a scripted loopback Host; no personal state.
 * Run: node --import tsx/esm scripts/verify-enpoi-session-list.ts */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'

const home = mkdtempSync(join(tmpdir(), 'dsh-tui-session-list-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.DSH_HOME = home

interface Row { sessionId: string; updatedAt: number; running: boolean; blank: boolean; cwd: string; origin?: 'subagent'; parentSessionId?: string; projections?: unknown }
const rows: Row[] = []
let clock = 1_000_000
const add = (id: string, cwd: string, parent?: string): void => {
  clock -= 1
  rows.push({
    sessionId: id, updatedAt: clock, running: false, blank: false, cwd,
    projections: { values: { title: `Title ${id}` } },
    ...(parent === undefined ? {} : { origin: 'subagent' as const, parentSessionId: parent }),
  })
}
// Newest first: a busy workspace and its runs, then the older workspace.
for (let i = 0; i < 100; i += 1) add(`busy-${String(i)}`, '/busy')
for (let i = 0; i < 2400; i += 1) add(`run-${String(i)}`, '/busy', 'busy-0')
for (let i = 0; i < 700; i += 1) add(`old-${String(i)}`, '/old')
add('old-run', '/old', 'old-699')

let filtersKnown = true
let requests = 0
const renames: { sessionId: string; title: string }[] = []
const server = createServer((request, response) => {
  let body = ''
  request.on('data', (chunk: Buffer) => { body += chunk.toString() })
  request.on('end', () => {
    const call = JSON.parse(body === '' ? '{}' : body) as { rpcId?: string; payload?: { args?: { request?: Record<string, unknown> } } }
    const args = call.payload?.args?.request ?? {}
    const path = (request.url ?? '').split('?')[0]
    let value: unknown = {}
    if (path === '/api/session/list') {
      requests += 1
      const limit = Number(args.limit ?? 50)
      const offset = Number(args.cursor ?? 0)
      assert.ok(limit <= 500, 'the Host refuses pages above 500 rows')
      const visible = filtersKnown && args.rootsOnly === true ? rows.filter(row => row.origin !== 'subagent') : rows
      const next = offset + limit
      value = { items: visible.slice(offset, next), ...(next < visible.length ? { nextCursor: String(next) } : {}) }
    } else if (path === '/api/session/fork') value = { sessionId: 'forked' }
    else if (path === '/api/session/rename') { renames.push(args as never); value = { title: args.title, seq: 1 } }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ type: 'server-response', rpcId: call.rpcId, result: { ok: true, value } }))
  })
})
// The client opens its multiplexed stream before the first call.
const sockets = new WebSocketServer({ server })
await new Promise<void>((done) => { server.listen(0, '127.0.0.1', () => { done() }) })
const address = server.address()
process.env.ENPOI_HOST_URL = `http://127.0.0.1:${String(typeof address === 'object' && address !== null ? address.port : 0)}/`

let checks = 0
const check = (name: string, actual: unknown, expected: unknown): void => {
  assert.deepEqual(actual, expected, name)
  checks += 1
  console.log(`PASS ${name}`)
}

try {
  const { enpoiBackend, findParentSessionId } = await import('../src/backends/enpoi/backend.js')
  const { EnpoiClient, resolveAttach } = await import('../src/backends/enpoi/client.js')
  const { forkSessionWithTitle } = await import('../src/backends/enpoi/host.js')
  const catalog = enpoiBackend.catalog!
  for (const [label, known] of [['this Host', true], ['an older Host that ignores the filter', false]] as const) {
    filtersKnown = known
    requests = 0
    const all = await catalog.list({ allProjects: true })
    const used = requests
    check(`${label}: every older conversation is listed`, all.filter(row => row.cwd === '/old' && row.kind.kind === 'root').length, 700)
    check(`${label}: no row is listed twice`, new Set(all.map(row => row.id)).size, all.length)
    check(`${label}: recent subagent runs stay available`, all.some(row => row.kind.kind === 'subagent'), true)
    check(`${label}: rows stay newest first`, all.every((row, i) => i === 0 || all[i - 1]!.updatedAt >= row.updatedAt), true)
    check(`${label}: page count stays small`, used <= (known ? 3 : 8), true)
    check(`${label}: the current directory lists its own conversations`, (await catalog.list({ cwd: '/old' })).filter(row => row.kind.kind === 'root').length, 700)
    check(`${label}: info finds the oldest conversation`, (await catalog.info!('old-699'))?.id, 'old-699')
  }
  const client = await EnpoiClient.connect((await resolveAttach())!)
  try {
    check('an old subagent run still resolves its parent', await findParentSessionId(client, 'old-run'), 'old-699')
    await forkSessionWithTitle(client, 'old-650')
    check('forking an old conversation keeps its title', renames, [{ sessionId: 'forked', title: 'Title old-650 (1)' }])
  } finally { client.dispose() }
  console.log(`ALL PASS session list (${String(checks)} checks)`)
} finally {
  for (const socket of sockets.clients) socket.terminate()
  sockets.close()
  server.closeAllConnections()
  server.close()
  rmSync(home, { recursive: true, force: true })
}
