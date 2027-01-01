#!/usr/bin/env node
/**
 * Real-process device-to-device connection scenarios.
 *
 * Run through `run.sh`, which enters an unprivileged user+network namespace
 * (`unshare -rn`) and starts this driver there. The driver builds a small lab:
 * two bridges (10.50.0.0/24 LAN and 100.64.0.0/24 simulated second range), one
 * network namespace per device joined to both bridges, and one real `dsh web`
 * process per device with its own HOME/DSH_HOME and a dummy systemctl/tailscale
 * first in PATH. No live system service, port 3080, ~/.dsh, or real model is
 * touched.
 */
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse as parseYaml, stringify as stringifyYaml } from '../../packages/api/peer/node_modules/yaml/dist/index.js'
import { PeerClient, ensureIdentity, open, seal, requestAad } from '../../packages/api/peer/lib/index.js'
import { WebSocket as NodeWebSocket } from '../../packages/api/peer/node_modules/ws/wrapper.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../..')
const OVERLAY = join(HERE, 'overlay.yml')
const NODE = process.execPath
const TSX_LOADER = join(REPO, 'node_modules/tsx/dist/loader.mjs')
const CLI = join(REPO, 'apps/cli/src/bin.ts')
const TMP_ROOT = process.env.DSH_SCENARIO_TMP ?? '/data/enpoi-merge-20261127/work/w156-conn-tmp/scenarios'
const DUMMY_BIN = join(TMP_ROOT, 'bin')
const DUMMY_LOG = join(TMP_ROOT, 'dummy.log')
const SOAK_MS = Number(process.env.DSH_SOAK_MS ?? '0')

const results = []
function record(scenario, name, ok, detail) {
  results.push({ scenario, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} [${scenario}] ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}
function assert(condition, message) {
  if (!condition) throw new Error(message)
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }
async function waitFor(fn, timeoutMs = 30_000, label = 'condition', intervalMs = 250) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) { last = error }
    await sleep(intervalMs)
  }
  throw new Error(`timeout waiting for ${label}${last === undefined ? '' : `: ${last.message}`}`)
}
function sh(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options })
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${String(result.status)}): ${result.stderr ?? ''}${result.stdout ?? ''}`)
  }
  return result.stdout ?? ''
}
function ip(args) { return sh('ip', args) }
function nsenter(pid, args) { return sh('nsenter', ['-t', String(pid), '-n', ...args]) }

function setupDummyBin() {
  mkdirSync(DUMMY_BIN, { recursive: true })
  for (const name of ['systemctl', 'tailscale']) {
    const path = join(DUMMY_BIN, name)
    writeFileSync(path, `#!/bin/sh\necho "dummy ${name} $*" >> "${DUMMY_LOG}"\nexit 1\n`)
    chmodSync(path, 0o755)
  }
}

class Lab {
  constructor(options = {}) {
    this.devices = new Map()
    this.holders = []
    this.bridges = []
    this.prefix = options.prefix ?? ''
    this.portBase = options.portBase ?? 4100
    this.tmpRoot = options.tmpRoot ?? TMP_ROOT
  }

  setup() {
    rmSync(this.tmpRoot, { recursive: true, force: true })
    mkdirSync(this.tmpRoot, { recursive: true })
    setupDummyBin()
    ip(['link', 'set', 'lo', 'up'])
    for (const [name, cidr] of [[`${this.prefix}br0`, '10.50.0.254/24'], [`${this.prefix}br1`, '100.64.0.254/24']]) {
      ip(['link', 'add', name, 'type', 'bridge'])
      ip(['link', 'set', name, 'up'])
      ip(['addr', 'add', cidr, 'dev', name])
      this.bridges.push(name)
    }
  }

  addDevice(name, index, options = {}) {
    const root = join(this.tmpRoot, name)
    const home = join(root, 'home')
    const dshHome = join(root, 'dsh')
    const work = join(root, 'work')
    mkdirSync(home, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    mkdirSync(work, { recursive: true })
    const repo = options.repo ?? REPO
    const profileDir = join(dshHome, 'profiles', 'web')
    const sourceProfile = join(repo, 'profile', 'web')
    cpSync(sourceProfile, profileDir, {
      recursive: true,
      filter: (src) => !src.endsWith('/node_modules') && !src.endsWith('/cordis.yml'),
    })
    symlinkSync(join(sourceProfile, 'node_modules'), join(profileDir, 'node_modules'))
    // Seed the remote switch in the profile's own settings layer (not a
    // --patch overlay) so connections/setRemote can mutate it like a real
    // install. The overlay only carries the scripted model.
    const profilePatch = join(profileDir, 'cordis.patch.yml')
    writeFileSync(profilePatch, `${readFileSync(profilePatch, 'utf8')}\n- id: connections\n  name: '@deepseek-ai/dsh-host-connections'\n  config:\n    remote:\n      enabled: true\n`)
    const holder = spawn('unshare', ['-n', 'sleep', '100000'], { stdio: 'ignore' })
    this.holders.push(holder)
    const pid = holder.pid
    for (let i = 0; i < 100; i++) {
      try { nsenter(pid, ['true']); break } catch { spawnSync('sleep', ['0.05']) }
    }
    const lanIf = `${this.prefix}lan${index}`
    const tailIf = `${this.prefix}tail${index}`
    for (const [iface, bridge, cidr] of [
      [lanIf, `${this.prefix}br0`, `10.50.0.${index}/24`],
      [tailIf, `${this.prefix}br1`, `100.64.0.${index}/24`],
    ]) {
      const peer = `${iface}-br`
      ip(['link', 'add', iface, 'type', 'veth', 'peer', 'name', peer])
      ip(['link', 'set', iface, 'netns', String(pid)])
      ip(['link', 'set', peer, 'master', bridge])
      ip(['link', 'set', peer, 'up'])
      nsenter(pid, ['ip', 'link', 'set', iface, 'up'])
      nsenter(pid, ['ip', 'addr', 'add', cidr, 'dev', iface])
    }
    nsenter(pid, ['ip', 'link', 'set', 'lo', 'up'])
    const identityPath = join(dshHome, 'connections', 'identity.json')
    const identity = ensureIdentity(identityPath, options.displayName ?? name)
    const device = {
      name,
      index,
      root,
      home,
      dshHome,
      work,
      holderPid: pid,
      lanIf,
      tailIf,
      lan: `10.50.0.${index}`,
      tail: `100.64.0.${index}`,
      port: this.portBase + index,
      identity,
      child: undefined,
      cookie: undefined,
      token: undefined,
      logPath: join(root, 'host.log'),
      repo,
      overlay: options.overlay ?? join(repo, 'scripts', 'peer-scenarios', 'overlay.yml'),
    }
    this.devices.set(name, device)
    return device
  }

  async boot(device) {
    if (device.child !== undefined && device.child.exitCode === null) return
    const env = {
      ...process.env,
      HOME: device.home,
      DSH_HOME: device.dshHome,
      DSH_AGENTS_HOME: join(device.root, 'agents'),
      DEEPSEEK_API_KEY: 'keyless-web-no-call',
      TSX_TSCONFIG_PATH: join(device.repo, 'tsconfig.json'),
      PATH: `${dirname(NODE)}:${DUMMY_BIN}:${process.env.PATH ?? ''}`,
      DUMMY_LOG,
    }
    const args = [
      '-t', String(device.holderPid), '-n',
      'env',
      ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
      NODE, '--import', join(device.repo, 'node_modules/tsx/dist/loader.mjs'), join(device.repo, 'apps/cli/src/bin.ts'), 'web', '--patch', device.overlay, '--no-open', '--port', String(device.port),
    ]
    writeFileSync(device.logPath, '')
    const log = ''
    const child = spawn('nsenter', args, { cwd: device.work, stdio: ['ignore', 'pipe', 'pipe'] })
    device.child = child
    let output = log
    const onData = (chunk) => {
      output += chunk.toString()
      writeFileSync(device.logPath, output)
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    const ready = await waitFor(() => {
      const match = /dsh web: (http:\/\/[^\s]+)/u.exec(output)
      if (match?.[1] !== undefined) return match[1]
      if (child.exitCode !== null) throw new Error(`host ${device.name} exited (${String(child.exitCode)}):\n${output.slice(-4000)}`)
      return undefined
    }, 120_000, `${device.name} ready`, 500)
    const url = new URL(ready)
    device.token = url.searchParams.get('token')
    let response
    try {
      response = await fetch(`http://${device.lan}:${String(device.port)}/?token=${device.token}`, { redirect: 'manual' })
    } catch (error) {
      throw new Error(`auth ${device.name} at ${device.lan}:${device.port} failed: ${error.message}${error.cause?.message === undefined ? '' : ` (${error.cause.message})`}`)
    }
    const setCookie = response.headers.get('set-cookie')
    if (response.status !== 303 || setCookie === null) {
      throw new Error(`auth ${device.name} returned ${String(response.status)}`)
    }
    device.cookie = setCookie.split(';', 1)[0]
  }

  async stop(device) {
    const child = device.child
    if (child === undefined || child.exitCode !== null) return
    child.kill('SIGTERM')
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve() }, 8_000)
      child.once('exit', () => { clearTimeout(timer); resolve() })
    })
    device.child = undefined
    device.cookie = undefined
  }

  async restart(device) {
    await this.stop(device)
    await this.boot(device)
  }

  refreshIdentity(device) {
    device.identity = JSON.parse(readFileSync(join(device.dshHome, 'connections', 'identity.json'), 'utf8'))
    return device.identity
  }

  setProfileRemote(device, enabled) {
    // Append a later id-targeted override instead of parsing/stringifying the
    // whole profile patch: its !!js expressions must stay verbatim.
    const path = join(device.dshHome, 'profiles', 'web', 'cordis.patch.yml')
    const row = `\n- id: connections\n  name: '@deepseek-ai/dsh-host-connections'\n  config:\n    remote:\n      enabled: ${String(enabled)}\n`
    writeFileSync(path, `${readFileSync(path, 'utf8')}${row}`)
  }

  async rpc(device, namespace, method, args) {
    const envelope = {
      type: 'client-request',
      rpcId: `scenario-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      method: `${namespace}/${method}`,
      payload: { args: args === undefined ? {} : { request: args } },
    }
    const url = `http://${device.lan}:${String(device.port)}/api/${namespace}/${method}`
    let response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: device.cookie },
        body: JSON.stringify(envelope),
      })
    } catch (error) {
      throw new Error(`rpc ${namespace}/${method} to ${url} failed: ${error.message}${error.cause?.message === undefined ? '' : ` (${error.cause.message})`}`)
    }
    const text = await response.text()
    let body
    try { body = JSON.parse(text) } catch { throw new Error(`rpc ${namespace}/${method} to ${url} returned HTTP ${response.status}: ${text.slice(0, 200)}`) }
    if (body?.result?.ok !== true) {
      const error = body?.result?.error ?? body
      const err = new Error(`${namespace}/${method} failed: ${JSON.stringify(error)}`)
      err.code = error?.code
      err.details = error?.details
      throw err
    }
    return body.result.value
  }

  async rpcRaw(device, namespace, method, args) {
    const envelope = {
      type: 'client-request',
      rpcId: `scenario-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      method: `${namespace}/${method}`,
      payload: { args },
    }
    const url = `http://${device.lan}:${String(device.port)}/api/${namespace}/${method}`
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: device.cookie },
      body: JSON.stringify(envelope),
    })
    const text = await response.text()
    let body
    try { body = JSON.parse(text) } catch { throw new Error(`rpcRaw ${namespace}/${method} to ${url} returned HTTP ${response.status}: ${text.slice(0, 200)}`) }
    if (body?.result?.ok !== true) {
      const error = body?.result?.error ?? body
      const err = new Error(`${namespace}/${method} failed: ${JSON.stringify(error)}`)
      err.code = error?.code
      err.details = error?.details
      throw err
    }
    return body.result.value
  }

  async pair(a, b) {
    const invite = await this.rpc(a, 'connections.pairs', 'invite')
    const join = await this.rpc(b, 'connections.pairs', 'join', { token: invite.token })
    await this.rpc(a, 'connections.pairs', 'accept', { requestId: join.requestId })
    await waitFor(async () => {
      const list = await this.rpc(b, 'connections.pairs', 'list', {})
      return list.pairs.some(pair => pair.deviceId === a.identity.deviceId)
    }, 30_000, `${b.name} pair entry`)
    await waitFor(async () => {
      const list = await this.rpc(a, 'connections.pairs', 'list', {})
      return list.pairs.some(pair => pair.deviceId === b.identity.deviceId)
    }, 30_000, `${a.name} pair entry`)
    return { invite, join }
  }

  pairFile(device, peerDeviceId) {
    return join(device.dshHome, 'connections', 'pairs', `${peerDeviceId}.yaml`)
  }

  readPair(device, peerDeviceId) {
    const path = this.pairFile(device, peerDeviceId)
    const doc = parseYaml(readFileSync(path, 'utf8'))
    return doc.pairings[0]
  }

  writePair(device, peerDeviceId, mutate) {
    const path = this.pairFile(device, peerDeviceId)
    const doc = parseYaml(readFileSync(path, 'utf8'))
    mutate(doc.pairings[0], doc)
    writeFileSync(path, stringifyYaml(doc), { mode: 0o600 })
    chmodSync(path, 0o600)
  }

  enableExec(device, peerDeviceId, workdir) {
    this.writePair(device, peerDeviceId, (pairing) => {
      pairing.exec = { mode: 'allow', workspaceRoots: [workdir] }
    })
  }

  setExecPolicy(device, peerDeviceId, policy) {
    this.writePair(device, peerDeviceId, (pairing) => {
      pairing.exec = { ...(pairing.exec ?? {}), ...policy }
    })
  }

  async subscribePeerApprovalsEvents(device) {
    const wsUrl = `ws://${device.lan}:${String(device.port)}/api/remote.mux`
    const socket = new NodeWebSocket(wsUrl, { headers: { cookie: device.cookie } })
    const events = []
    let clientId
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error('event socket ready timeout')) }, 10_000)
      socket.on('open', () => {
        socket.send(JSON.stringify({ type: 'open', streamId: 'events', endpoint: '$events', payload: { args: {} } }))
      })
      socket.on('message', (data) => {
        let message
        try { message = JSON.parse(data.toString('utf8')) } catch { return }
        if (message.type !== 'item' || message.streamId !== 'events') return
        const frame = message.value
        if (frame?.type === 'ready') {
          clearTimeout(timer)
          clientId = frame.clientId
          resolve()
        } else if (frame?.type === 'emit' && frame.event === 'peer-approvals/changed') {
          const payload = Array.isArray(frame.args) ? frame.args[0] : undefined
          events.push(payload)
        }
      })
      socket.on('error', (error) => {
        clearTimeout(timer)
        reject(new Error(`event socket error: ${error?.message ?? 'unknown'}`))
      })
    })
    if (typeof clientId === 'string') {
      await this.rpcRaw(device, '$events', 'subscribe', { clientId, all: true }).catch(() => undefined)
    }
    return {
      events,
      close: () => { try { socket.close() } catch { /* already closed */ } },
    }
  }

  client(from, to, options = {}) {
    const pair = this.readPair(from, to.identity.deviceId)
    const endpoints = options.endpoints ?? [`http://${to.lan}:${String(to.port)}`, `http://${to.tail}:${String(to.port)}`]
    return new PeerClient({
      endpoint: endpoints[0],
      endpoints,
      device: from.identity.deviceId,
      peerName: pair.alias,
      outboundToken: pair.outboundToken,
      seal: { pairId: from.identity.deviceId, sealKey: pair.sealKey },
      webSocket: (url, headers) => headers === undefined ? new WebSocket(url) : new WebSocket(url, { headers }),
      ...options,
    })
  }

  async followCollect(client, target, stop, timeoutMs = 20_000) {
    const frames = []
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, timeoutMs)
    try {
      for await (const frame of client.follow({ target }, controller.signal)) {
        frames.push(frame)
        if (stop(frames)) break
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      clearTimeout(timer)
    }
    return frames
  }

  changeAddress(device, iface, oldCidr, newCidr) {
    if (oldCidr !== undefined) nsenter(device.holderPid, ['ip', 'addr', 'del', oldCidr, 'dev', iface])
    if (newCidr !== undefined) nsenter(device.holderPid, ['ip', 'addr', 'add', newCidr, 'dev', iface])
  }

  setLink(iface, up) {
    ip(['link', 'set', iface, up ? 'up' : 'down'])
  }

  async pairList(device) {
    return await this.rpc(device, 'connections.pairs', 'list', {})
  }

  async cleanup() {
    for (const device of this.devices.values()) await this.stop(device)
    for (const holder of this.holders) {
      try { holder.kill('SIGKILL') } catch { /* already gone */ }
    }
    try { rmSync(this.tmpRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

const SCENARIO_ONLY = (process.env.DSH_SCENARIO_ONLY ?? '').split(',').map(part => part.trim()).filter(part => part !== '')
async function scenario(id, fn) {
  if (SCENARIO_ONLY.length > 0 && !SCENARIO_ONLY.includes(id)) return
  try {
    await fn()
  } catch (error) {
    record(id, 'scenario aborted', false, error instanceof Error ? error.message : String(error))
  }
}

async function runMixed(lab) {
  const oldRepo = process.env.DSH_OLD_REPO
  if (oldRepo === undefined) throw new Error('DSH_OLD_REPO is required for mixed mode')
  const a = lab.addDevice('alpha', 1, { displayName: 'alpha' })
  const b = lab.addDevice('beta', 2, { displayName: 'beta', repo: oldRepo })
  await lab.boot(a)
  await lab.boot(b)
  record('5-mixed', 'new and old hosts boot', true, `new=${a.lan}:${a.port} old=${b.lan}:${b.port}`)
  await lab.pair(a, b)
  record('5-mixed', 'new and old pair over plain HTTP', true, 'invite/join/accept')
  lab.enableExec(a, b.identity.deviceId, a.work)
  lab.enableExec(b, a.identity.deviceId, b.work)
  const oldLib = await import(pathToFileURL(join(oldRepo, 'packages/api/peer/lib/index.js')).href)
  const OldPeerClient = oldLib.PeerClient
  const pairA = lab.readPair(a, b.identity.deviceId)
  const pairB = lab.readPair(b, a.identity.deviceId)
  const newToOld = lab.client(a, b)
  const oldToNew = new OldPeerClient({
    endpoint: `http://${a.lan}:${a.port}`,
    endpoints: [`http://${a.tail}:${a.port}`],
    device: b.identity.deviceId,
    peerName: pairB.alias,
    outboundToken: pairB.outboundToken,
    seal: { pairId: b.identity.deviceId, sealKey: pairB.sealKey },
    webSocket: (url, headers) => headers === undefined ? new WebSocket(url) : new WebSocket(url, { headers }),
  })
  for (const [label, client, from, to, pair] of [
    ['new->old', newToOld, a, b, pairA],
    ['old->new', oldToNew, b, a, pairB],
  ]) {
    const alias = pair.remoteAlias
    const participant = { kind: 'peer', name: from.identity.name }
    try {
      const hs = await client.handshake()
      record('5-mixed', `${label} handshake`, hs.hostDevice === to.identity.name, `hostDevice=${hs.hostDevice} protocol=${hs.protocolVersion}`)
    } catch (error) { record('5-mixed', `${label} handshake`, false, `${error.code}: ${error.message}`) }
    try {
      const sessions = await client.sessions({ alias })
      record('5-mixed', `${label} list sessions`, Array.isArray(sessions.sessions), `${sessions.sessions.length} sessions`)
    } catch (error) { record('5-mixed', `${label} list sessions`, false, `${error.code}: ${error.message}`) }
    try {
      const created = await client.create({ alias, participant, requestId: `mixed-${label}-${Date.now()}` })
      const target = { kind: 'session', sessionId: created.target.sessionId }
      const promptRequestId = `mixed-prompt-${label}-${Date.now()}`
      const followPromise = lab.followCollect(client, target, frames => frames.some(f => f.type === 'event' && f.record.type === 'turn/end'), 20_000)
        .then(frames => ({ frames }), error => ({ error }))
      await sleep(500)
      await client.prompt({ target, participant, requestId: promptRequestId, content: [{ type: 'text', text: `mixed ${label}` }] })
      const result = await followPromise
      if ('error' in result) throw result.error
      const turnEnd = result.frames.find(f => f.type === 'event' && f.record.type === 'turn/end')
      record('5-mixed', `${label} prompt and follow`, turnEnd !== undefined, `${result.frames.length} frames`)
    } catch (error) { record('5-mixed', `${label} prompt and follow`, false, `${error.code}: ${error.message}`) }
    try {
      const exec = await client.invokeNamespace('peer.exec', 'exec', { alias, command: 'printf mixed-ok', cwd: to.work })
      record('5-mixed', `${label} exec`, exec.code === 0 && exec.stdout === 'mixed-ok', `code=${exec.code} stdout=${exec.stdout}`)
    } catch (error) { record('5-mixed', `${label} exec`, false, `${error.code}: ${error.message}`) }
  }
}

function readFdSample(pid) {
  const result = { total: 0, sockets: 0, pipes: 0, anon: 0, regularFiles: 0, files: {}, other: 0, socketInodes: [] }
  let entries = []
  try { entries = readdirSync(`/proc/${pid}/fd`) } catch { return result }
  for (const entry of entries) {
    let target
    try { target = readlinkSync(`/proc/${pid}/fd/${entry}`) } catch { continue }
    result.total += 1
    if (target.startsWith('socket:[')) {
      result.sockets += 1
      const inode = target.slice('socket:['.length, -1)
      result.socketInodes.push(inode)
    } else if (target.startsWith('pipe:[')) {
      result.pipes += 1
    } else if (target.startsWith('anon_inode:')) {
      result.anon += 1
    } else if (target.startsWith('/')) {
      result.files[target] = (result.files[target] ?? 0) + 1
      try { if (statSync(target).isFile()) result.regularFiles += 1 } catch { /* vanished */ }
    } else {
      result.other += 1
    }
  }
  return result
}

function readSsSample(pid) {
  const result = { total: 0, byState: {}, byLocalPort: {}, byRemote: {}, byStatePort: {}, inodes: {}, unix: { total: 0, byState: {}, lines: [] }, udp: { total: 0, byState: {}, lines: [] } }
  let output = ''
  try {
    output = sh('nsenter', ['-t', String(pid), '-n', '/usr/bin/ss', '-tanpe'])
  } catch { return result }
  for (const line of output.split('\n').slice(1)) {
    if (line.trim() === '') continue
    const pidMatch = /pid=(\d+)/u.exec(line)
    if (pidMatch === null || Number(pidMatch[1]) !== pid) continue
    const tokens = line.trim().split(/\s+/u)
    const state = tokens[0]
    const local = tokens[3] ?? ''
    const peer = tokens[4] ?? ''
    const localPort = local.slice(local.lastIndexOf(':') + 1)
    const ino = /ino:(\d+)/u.exec(line)?.[1]
    result.total += 1
    result.byState[state] = (result.byState[state] ?? 0) + 1
    result.byLocalPort[localPort] = (result.byLocalPort[localPort] ?? 0) + 1
    result.byRemote[peer] = (result.byRemote[peer] ?? 0) + 1
    const key = `${state}:${localPort}`
    result.byStatePort[key] = (result.byStatePort[key] ?? 0) + 1
    if (ino !== undefined) result.inodes[ino] = { state, local, peer }
  }
  for (const [kind, args] of [['unix', ['-xanpe']], ['udp', ['-uanpe']]]) {
    let extra = ''
    try { extra = sh('nsenter', ['-t', String(pid), '-n', '/usr/bin/ss', ...args]) } catch { continue }
    for (const line of extra.split('\n').slice(1)) {
      if (line.trim() === '') continue
      const pidMatch = /pid=(\d+)/u.exec(line)
      if (pidMatch === null || Number(pidMatch[1]) !== pid) continue
      const state = line.trim().split(/\s+/u)[1] ?? 'UNKNOWN'
      result[kind].total += 1
      result[kind].byState[state] = (result[kind].byState[state] ?? 0) + 1
      if (result[kind].lines.length < 40) result[kind].lines.push(line.trim().slice(0, 300))
    }
  }
  return result
}

function sampleDevice(device) {
  const pid = device.child?.pid
  if (pid === undefined) return undefined
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8')
    const rss = /VmRSS:\s+(\d+)/u.exec(status)?.[1]
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ')
    const cpu = Number(stat[13]) + Number(stat[14])
    const fds = readFdSample(pid)
    const ss = readSsSample(pid)
    const mapped = fds.socketInodes.filter(inode => ss.inodes[inode] !== undefined).length
    const topFiles = Object.entries(fds.files).sort((left, right) => right[1] - left[1]).slice(0, 8)
    const extra = {}
    if (process.env.DSH_SOAK_DIAG === '1') {
      try { extra.children = sh('ps', ['-o', 'pid,ppid,comm,args', '--ppid', String(pid)]).trim().split('\n').slice(1) } catch { extra.children = [] }
      try { extra.lsofUnix = sh('lsof', ['-p', String(pid), '-U']).trim().split('\n').slice(1).slice(0, 40) } catch { extra.lsofUnix = [] }
    }
    return {
      rssKb: Number(rss), cpuTicks: cpu, fds: fds.total,
      fdTypes: { sockets: fds.sockets, pipes: fds.pipes, anon: fds.anon, regularFiles: fds.regularFiles, other: fds.other, topFiles },
      tcp: { total: ss.total, mapped, byState: ss.byState, byLocalPort: ss.byLocalPort, byRemote: ss.byRemote, byStatePort: ss.byStatePort },
      unix: ss.unix, udp: ss.udp,
      ...extra,
    }
  } catch { return undefined }
}

async function runSoak(lab, a, b) {
  const quietMs = Number(process.env.DSH_SOAK_QUIET_MS ?? '0')
  const sampleMs = Number(process.env.DSH_SOAK_SAMPLE_MS ?? '10000')
  const diag = process.env.DSH_SOAK_DIAG === '1'
  const pairA = lab.readPair(a, b.identity.deviceId)
  const alias = pairA.remoteAlias
  const participant = { kind: 'peer', name: a.identity.name }
  const created = await lab.client(a, b).create({ alias, participant, requestId: `s10-create-${Date.now()}` })
  const target = { kind: 'session', sessionId: created.target.sessionId }
  const client = lab.client(a, b, { followIdleMs: 8000 })
  const frames = []
  const controller = new AbortController()
  const followTask = (async () => {
    try {
      for await (const frame of client.follow({ target }, controller.signal)) frames.push(frame)
    } catch { /* aborted */ }
  })()
  const start = Date.now()
  let commands = 0
  let commandFailures = 0
  let prompts = 0
  let promptFailures = 0
  let losses = 0
  const samples = []
  let nextSampleAt = 0
  const takeSample = (phase) => {
    const sample = { at: Date.now() - start, phase, losses, commands, prompts }
    for (const device of [a, b]) {
      const value = sampleDevice(device)
      if (value !== undefined) sample[device.name] = value
    }
    samples.push(sample)
    if (diag) {
      console.log(`SAMPLE ${JSON.stringify(sample)}`)
    } else {
      const compact = { at: sample.at, phase, losses, commands, prompts }
      for (const device of [a, b]) {
        const value = sample[device.name]
        if (value === undefined) continue
        compact[device.name] = {
          fds: value.fds, rssKb: value.rssKb, cpuTicks: value.cpuTicks,
          sockets: value.fdTypes.sockets, pipes: value.fdTypes.pipes, anon: value.fdTypes.anon,
          regularFiles: value.fdTypes.regularFiles,
          tcp: value.tcp.total, estab: value.tcp.byState.ESTAB ?? 0, closeWait: value.tcp.byState['CLOSE-WAIT'] ?? 0,
          byStatePort: value.tcp.byStatePort,
        }
      }
      console.log(`SAMPLE ${JSON.stringify(compact)}`)
    }
  }
  const forcePrompts = Number(process.env.DSH_SOAK_FORCE_PROMPT ?? '0')
  for (let index = 0; index < forcePrompts; index += 1) {
    prompts += 1
    await client.prompt({ target, participant, requestId: `soak-force-${index}-${Date.now()}`, content: [{ type: 'text', text: `soak force ${index}` }] })
    await sleep(5000)
  }
  takeSample('start')
  while (Date.now() - start < SOAK_MS) {
    const which = Math.random() < 0.5 ? 'lan' : 'tail'
    const ifaces = which === 'lan' ? [`${lab.prefix}lan1-br`, `${lab.prefix}lan2-br`] : [`${lab.prefix}tail1-br`, `${lab.prefix}tail2-br`]
    for (const iface of ifaces) lab.setLink(iface, false)
    losses += 1
    await sleep(500 + Math.floor(Math.random() * 1500))
    for (const iface of ifaces) lab.setLink(iface, true)
    await sleep(1000 + Math.floor(Math.random() * 2000))
    if (Math.random() < 0.5) {
      commands += 1
      try {
        const result = await client.invokeNamespace('peer.exec', 'exec', { alias, command: 'printf soak-ok', cwd: b.work })
        if (result.stdout !== 'soak-ok') commandFailures += 1
      } catch { commandFailures += 1 }
    }
    if (Math.random() < 0.25) {
      prompts += 1
      try {
        await client.prompt({ target, participant, requestId: `soak-prompt-${prompts}-${Date.now()}`, content: [{ type: 'text', text: `soak ${prompts}` }] })
      } catch { promptFailures += 1 }
    }
    if (Date.now() - start >= nextSampleAt) {
      takeSample('loss')
      nextSampleAt = Date.now() - start + sampleMs
    }
  }
  // Quiet phase: stop the follow and all traffic, then watch whether the
  // half-open sockets clear on their own.
  controller.abort()
  await followTask
  if (quietMs > 0) {
    const quietStart = Date.now()
    let nextQuietSample = 0
    while (Date.now() - quietStart < quietMs) {
      if (Date.now() - quietStart >= nextQuietSample) {
        takeSample('quiet')
        nextQuietSample = Date.now() - quietStart + sampleMs
      }
      await sleep(Math.min(1000, Math.max(100, sampleMs)))
    }
    takeSample('quiet')
  }
  const events = frames.filter(f => f.type === 'event')
  const seqs = events.map(f => f.record.seq)
  const repeatedEvents = seqs.length - new Set(seqs).size
  const turnEnds = events.filter(f => f.record.type === 'turn/end').length
  record('10', 'soak completed with follow and commands', true, JSON.stringify({
    losses, commands, commandFailures, prompts, promptFailures,
    frames: frames.length, turnEnds, repeatedEvents,
    lostEvents: Math.max(0, prompts - promptFailures - turnEnds),
    samples: samples.length, last: samples.at(-1),
  }))
}

async function runApprovalScenarios(lab, a, b) {
  const pairA = lab.readPair(a, b.identity.deviceId)
  const pairB = lab.readPair(b, a.identity.deviceId)
  const aliasAB = pairA.remoteAlias
  const aliasBA = pairB.remoteAlias
  const clientAB = lab.client(a, b)
  const clientBA = lab.client(b, a)
  const waitHandshake = async (client, mode, forwardAsk) => {
    await waitFor(async () => {
      const hs = await client.invokeNamespace('peer.exec', 'handshake', {})
      return hs.mode === mode && hs.forwardAsk === forwardAsk
    }, 10_000, `handshake ${mode}/${String(forwardAsk)}`, 200)
  }
  const listApprovals = async (device) => (await lab.rpcRaw(device, 'peerApprovals', 'list', {})).approvals ?? []
  const answerApproval = async (device, askId, outcome) => await lab.rpcRaw(device, 'peerApprovals', 'answer', { request: { askId, outcome } })
  const pendingAsks = async (client) => (await client.invokeNamespace('peer.exec', 'pending', {})).asks ?? []

  // 1. Default allow in both directions (own debug pairs with no exec block).
  lab.writePair(a, b.identity.deviceId, (pairing) => { delete pairing.exec })
  lab.writePair(b, a.identity.deviceId, (pairing) => { delete pairing.exec })
  await waitHandshake(clientAB, 'allow', true)
  await waitHandshake(clientBA, 'allow', true)
  const allowAB = await clientAB.invokeNamespace('peer.exec', 'exec', { alias: aliasAB, command: 'printf allow-ab', cwd: b.home })
  const allowBA = await clientBA.invokeNamespace('peer.exec', 'exec', { alias: aliasBA, command: 'printf allow-ba', cwd: a.home })
  record('11', 'default allow in both directions', allowAB.stdout === 'allow-ab' && allowBA.stdout === 'allow-ba', `${allowAB.stdout}/${allowBA.stdout}`)

  // Ask mode with forwarded asks on both sides.
  lab.setExecPolicy(b, a.identity.deviceId, { mode: 'ask', forwardAsk: true, workspaceRoots: [b.work] })
  lab.setExecPolicy(a, b.identity.deviceId, { mode: 'ask', forwardAsk: true, workspaceRoots: [a.work] })
  await waitHandshake(clientAB, 'ask', true)
  await waitHandshake(clientBA, 'ask', true)

  // 2. Ask answered on the target through the real peerApprovals RPC.
  {
    const requestId = `s11-target-${Date.now()}`
    const run = clientAB.invokeNamespace('peer.exec', 'exec', { alias: aliasAB, command: 'printf target-answer', cwd: b.work, requestId })
    const ask = await waitFor(async () => (await listApprovals(b)).find(item => item.kind === 'exec' && item.command === 'printf target-answer'), 10_000, 'target approval list', 200)
    const answered = await answerApproval(b, ask.askId, 'allowed-once')
    const result = await run
    record('11', 'ask answered on the target via peerApprovals', answered.accepted === true && result.stdout === 'target-answer', `ask=${ask.askId} accepted=${String(answered.accepted)}`)
  }

  // 3. Answered from the caller through peer.exec.answer.
  {
    const requestId = `s11-caller-${Date.now()}`
    const run = clientAB.invokeNamespace('peer.exec', 'exec', { alias: aliasAB, command: 'printf caller-answer', cwd: b.work, requestId })
    const ask = await waitFor(async () => (await pendingAsks(clientAB)).find(item => item.requestId === requestId), 10_000, 'caller pending ask', 200)
    const answered = await clientAB.invokeNamespace('peer.exec', 'answer', { askId: ask.askId, outcome: 'allowed-once' })
    const result = await run
    const stillListed = (await listApprovals(b)).some(item => item.askId === ask.askId)
    record('11', 'ask answered from the caller', answered.accepted === true && result.stdout === 'caller-answer' && !stillListed, `ask=${ask.askId}`)
  }

  // 4. Answered by the caller agent and fetched again by requestId.
  {
    const requestId = `s11-agent-${Date.now()}`
    const run = clientAB.invokeNamespace('peer.exec', 'exec', { alias: aliasAB, command: 'printf agent-answer', cwd: b.work, requestId })
    const ask = await waitFor(async () => (await pendingAsks(clientAB)).find(item => item.requestId === requestId), 10_000, 'agent pending ask', 200)
    await clientAB.invokeNamespace('peer.exec', 'answer', { askId: ask.askId, outcome: 'allowed-once' })
    const result = await run
    const stored = await clientAB.invokeNamespace('peer.exec', 'result', { requestId })
    record('11', 'ask answered by the caller agent and result kept by requestId', result.stdout === 'agent-answer' && stored.status === 'done' && stored.value?.stdout === 'agent-answer', `status=${stored.status}`)
  }

  // 5. Refused on the target.
  {
    const requestId = `s11-refuse-${Date.now()}`
    const run = clientAB.invokeNamespace('peer.exec', 'exec', { alias: aliasAB, command: 'printf refused', cwd: b.work, requestId }).then(() => 'ok', error => `error:${error.code}:${error.details?.reason ?? ''}`)
    const ask = await waitFor(async () => (await listApprovals(b)).find(item => item.kind === 'exec' && item.command === 'printf refused'), 10_000, 'refuse approval list', 200)
    const answered = await answerApproval(b, ask.askId, 'rejected')
    const outcome = await run
    record('11', 'ask refused on the target', answered.accepted === true && outcome === 'error:peer/forbidden:exec-denied', outcome)
  }

  // 6. Set to off while waiting.
  {
    const requestId = `s11-off-wait-${Date.now()}`
    const run = clientAB.invokeNamespace('peer.exec', 'exec', { alias: aliasAB, command: 'printf off-wait', cwd: b.work, requestId }).then(() => 'ok', error => `error:${error.code}:${error.details?.reason ?? ''}`)
    const ask = await waitFor(async () => (await listApprovals(b)).find(item => item.kind === 'exec' && item.command === 'printf off-wait'), 10_000, 'off-wait approval list', 200)
    const changed = await lab.rpc(b, 'connections.pairs', 'setExecMode', { deviceId: a.identity.deviceId, mode: 'off' })
    const outcome = await run
    const stillListed = (await listApprovals(b)).some(item => item.askId === ask.askId)
    const newCall = await clientAB.invokeNamespace('peer.exec', 'exec', { alias: aliasAB, command: 'printf nope', cwd: b.work }).then(() => 'ok', error => `error:${error.code}:${error.details?.reason ?? ''}`)
    record('11', 'set to off while waiting refuses the ask and new calls', changed.pair.execMode === 'off' && outcome === 'error:peer/forbidden:exec-off' && !stillListed && newCall === 'error:peer/forbidden:exec-off', `${outcome} / ${newCall}`)
    await lab.rpc(b, 'connections.pairs', 'setExecMode', { deviceId: a.identity.deviceId, mode: 'ask' })
    await waitHandshake(clientAB, 'ask', true)
  }

  // 7. Set to off while running.
  {
    await lab.rpc(b, 'connections.pairs', 'setExecMode', { deviceId: a.identity.deviceId, mode: 'allow' })
    await waitHandshake(clientAB, 'allow', true)
    const marker = join(b.work, 's11-off-running.txt')
    const command = `sh -c 'echo start >> ${marker}; sleep 3; echo done >> ${marker}'`
    const run = clientAB.invokeNamespace('peer.exec', 'exec', { alias: aliasAB, command, cwd: b.work }).then(value => value, error => ({ error }))
    await waitFor(() => existsSync(marker) && readFileSync(marker, 'utf8').includes('start'), 10_000, 'running command started', 100)
    await lab.rpc(b, 'connections.pairs', 'setExecMode', { deviceId: a.identity.deviceId, mode: 'off' })
    const result = await run
    await sleep(500)
    const text = existsSync(marker) ? readFileSync(marker, 'utf8') : ''
    record('11', 'set to off while running stops the command', result?.cancelled === true && !text.includes('done'), `cancelled=${String(result?.cancelled)} marker=${JSON.stringify(text)}`)
    await lab.rpc(b, 'connections.pairs', 'setExecMode', { deviceId: a.identity.deviceId, mode: 'ask' })
    await waitHandshake(clientAB, 'ask', true)
  }

  // 8. Link cut while waiting and then resumed by requestId.
  {
    const requestId = `s11-link-${Date.now()}`
    const run = clientAB.invokeNamespace('peer.exec', 'exec', { alias: aliasAB, command: 'printf link-answer', cwd: b.work, requestId }).then(value => value, error => ({ error }))
    const ask = await waitFor(async () => (await listApprovals(b)).find(item => item.kind === 'exec' && item.command === 'printf link-answer'), 10_000, 'link approval list', 200)
    lab.setLink(`${lab.prefix}lan1-br`, false)
    lab.setLink(`${lab.prefix}tail1-br`, false)
    await sleep(500)
    const answered = await answerApproval(b, ask.askId, 'allowed-once')
    await sleep(500)
    lab.setLink(`${lab.prefix}lan1-br`, true)
    lab.setLink(`${lab.prefix}tail1-br`, true)
    await sleep(1000)
    const stored = await waitFor(async () => {
      try {
        const value = await clientAB.invokeNamespace('peer.exec', 'result', { requestId })
        return value.status === 'done' ? value : undefined
      } catch { return undefined }
    }, 10_000, 'resumed result after link cut', 250)
    const original = await run
    record('11', 'link cut while waiting then resumed by requestId', answered.accepted === true && stored.value?.stdout === 'link-answer', `original=${original?.error?.code ?? original?.stdout ?? 'unknown'} stored=${stored.value?.stdout}`)
  }

  // 9. Two parallel writes with different content.
  {
    const path = join(b.work, 's11-parallel.txt')
    const first = clientAB.invokeNamespace('peer.exec', 'fsWrite', { alias: aliasAB, path, content: 'one', requestId: `s11-write-1-${Date.now()}` })
    const second = clientAB.invokeNamespace('peer.exec', 'fsWrite', { alias: aliasAB, path, content: 'two', requestId: `s11-write-2-${Date.now()}` })
    const asks = await waitFor(async () => {
      const list = (await listApprovals(b)).filter(item => item.kind === 'write' && item.path === path)
      return list.length === 2 ? list : undefined
    }, 10_000, 'two parallel write approvals', 200)
    const distinct = new Set(asks.map(item => item.askId)).size === 2
    for (const ask of asks) await answerApproval(b, ask.askId, 'allowed-once')
    const [w1, w2] = await Promise.all([first, second])
    const content = readFileSync(path, 'utf8')
    record('11', 'two parallel writes with different content get separate asks', distinct && w1.bytesWritten === 3 && w2.bytesWritten === 3 && (content === 'one' || content === 'two'), `asks=${asks.length} content=${content}`)
  }

  // 10. peer-approvals/changed event delivered.
  {
    const subscription = await lab.subscribePeerApprovalsEvents(b)
    try {
      const requestId = `s11-event-${Date.now()}`
      const run = clientAB.invokeNamespace('peer.exec', 'exec', { alias: aliasAB, command: 'printf event-answer', cwd: b.work, requestId })
      const ask = await waitFor(async () => (await listApprovals(b)).find(item => item.kind === 'exec' && item.command === 'printf event-answer'), 10_000, 'event approval list', 200)
      await waitFor(() => subscription.events.some(event => event?.pending >= 1), 5_000, 'peer-approvals/changed pending>=1', 100)
      await answerApproval(b, ask.askId, 'allowed-once')
      await run
      await waitFor(() => subscription.events.some(event => event?.pending === 0), 5_000, 'peer-approvals/changed pending=0', 100)
      record('11', 'peer-approvals/changed event delivered', true, `events=${JSON.stringify(subscription.events)}`)
    } finally {
      subscription.close()
    }
  }

  // 11. Link cut during a running command; caller resumes by requestId.
  {
    await lab.rpc(b, 'connections.pairs', 'setExecMode', { deviceId: a.identity.deviceId, mode: 'allow' })
    await waitHandshake(clientAB, 'allow', true)
    const requestId = `s11-running-link-${Date.now()}`
    const marker = join(b.work, 's11-running-link.txt')
    const command = `sh -c 'echo start >> ${marker}; sleep 2; echo done >> ${marker}; printf running-ok'`
    const run = clientAB.invokeNamespace('peer.exec', 'exec', { alias: aliasAB, command, cwd: b.work, requestId }).then(value => value, error => ({ error }))
    await waitFor(() => existsSync(marker) && readFileSync(marker, 'utf8').includes('start'), 10_000, 'running link command started', 100)
    lab.setLink(`${lab.prefix}lan1-br`, false)
    lab.setLink(`${lab.prefix}tail1-br`, false)
    await sleep(2500)
    lab.setLink(`${lab.prefix}lan1-br`, true)
    lab.setLink(`${lab.prefix}tail1-br`, true)
    await sleep(1000)
    const stored = await waitFor(async () => {
      try {
        const value = await clientAB.invokeNamespace('peer.exec', 'result', { requestId })
        return value.status === 'done' ? value : undefined
      } catch { return undefined }
    }, 10_000, 'running result after link cut', 250)
    const original = await run
    const text = readFileSync(marker, 'utf8')
    const starts = (text.match(/start/g) ?? []).length
    const dones = (text.match(/done/g) ?? []).length
    record('11', 'link cut during a running command resumes by requestId and runs once', stored.value?.stdout === 'running-ok' && starts === 1 && dones === 1, `original=${original?.error?.code ?? original?.stdout ?? 'unknown'} stored=${stored.value?.stdout} marker=${JSON.stringify(text)}`)
  }

  // 12. Same requestId with a different command is refused.
  {
    const requestId = `s11-mismatch-${Date.now()}`
    const first = await clientAB.invokeNamespace('peer.exec', 'exec', { alias: aliasAB, command: 'printf first', cwd: b.work, requestId })
    const second = await clientAB.invokeNamespace('peer.exec', 'exec', { alias: aliasAB, command: 'printf second', cwd: b.work, requestId }).then(() => 'ok', error => `error:${error.code}:${error.details?.reason ?? ''}`)
    const again = await clientAB.invokeNamespace('peer.exec', 'exec', { alias: aliasAB, command: 'printf first', cwd: b.work, requestId })
    record('11', 'same requestId with a different command is refused', first.stdout === 'first' && second === 'error:peer/forbidden:request-id-mismatch' && again.stdout === 'first', `second=${second}`)
  }

  // Restore allow for any later scenarios.
  lab.setExecPolicy(b, a.identity.deviceId, { mode: 'allow', forwardAsk: false, workspaceRoots: [b.work] })
  lab.setExecPolicy(a, b.identity.deviceId, { mode: 'allow', forwardAsk: false, workspaceRoots: [a.work] })
}


async function runSessionApprovalScenarios(lab, a, b) {
  const pairA = lab.readPair(a, b.identity.deviceId)
  const pairB = lab.readPair(b, a.identity.deviceId)
  const aliasBA = pairB.remoteAlias
  const clientBA = lab.client(b, a)
  const listApprovals = async (device) => (await lab.rpcRaw(device, 'peerApprovals', 'list', {})).approvals ?? []
  const answerApproval = async (device, askId, outcome) => await lab.rpcRaw(device, 'peerApprovals', 'answer', { request: { askId, outcome } })
  const participantB = { kind: 'peer', name: b.identity.name }

  // A third owner device paired full-access to A, to prove the card reaches
  // other paired devices and closes there too.
  const c = lab.addDevice('gamma', 3, { displayName: 'gamma' })
  await lab.boot(c)
  await lab.pair(a, c)
  record('12', 'third owner device paired full-access to the chat host', true, `gamma=${c.lan}:${c.port}`)

  const startChat = async (from, to, client, text, label) => {
    const pair = lab.readPair(from, to.identity.deviceId)
    const alias = pair.remoteAlias
    const participant = { kind: 'peer', name: from.identity.name }
    const created = await client.create({ alias, participant, requestId: `s12-create-${label}-${Date.now()}` })
    const target = { kind: 'session', sessionId: created.target.sessionId }
    const followPromise = lab.followCollect(client, target, frames => frames.some(f => f.type === 'event' && f.record.type === 'turn/end'), 30_000)
    await sleep(300)
    await client.prompt({ target, participant, requestId: `s12-prompt-${label}-${Date.now()}`, content: [{ type: 'text', text }] })
    return { target, participant, alias, followPromise, sessionId: created.target.sessionId }
  }
  const waitAsk = async (device, sessionId, label) => await waitFor(async () => {
    const list = await listApprovals(device)
    return list.find(item => item.sessionId === sessionId && item.kind === 'approval')
  }, 15_000, `${label} ask on ${device.name}`, 250)

  // 1. Agent-started chat: the ask reaches the requesting agent and all owner devices.
  {
    const chat = await startChat(b, a, clientBA, 'bash-escalate rm -rf /tmp/peer-scenario-agent-nonexistent', 'agent')
    const askA = await waitAsk(a, chat.sessionId, 'agent')
    record('12', 'agent-started chat ask carries requester, needsUser, and reason',
      askA.requester?.kind === 'agent' && askA.needsUser === true && typeof askA.needsUserReason === 'string'
      && askA.needsUserReason.includes('destructive') && askA.toolName === 'bash',
      JSON.stringify({ requester: askA.requester, needsUser: askA.needsUser, reason: askA.needsUserReason }))
    record('12', 'session ask carries the full command and working folder',
      askA.command === 'rm -rf /tmp/peer-scenario-agent-nonexistent' && typeof askA.cwd === 'string' && askA.cwd.length > 0,
      JSON.stringify({ command: askA.command, cwd: askA.cwd }))
    const askB = await waitFor(async () => (await listApprovals(b)).find(item => item.askId === askA.askId), 15_000, 'ask on requesting host B', 250)
    record('12', 'requesting host B shows the same ask from A', askB.source === 'remote' && askB.host !== undefined && askB.needsUser === true, JSON.stringify({ source: askB.source, host: askB.host }))
    const askC = await waitFor(async () => (await listApprovals(c)).find(item => item.askId === askA.askId), 15_000, 'ask on other owner device C', 250)
    record('12', 'other full-access owner device C shows the same ask', askC.source === 'remote' && askC.needsUser === true, JSON.stringify({ source: askC.source, host: askC.host }))
    record('12', 'command text and folder reach B and C',
      askB.command === 'rm -rf /tmp/peer-scenario-agent-nonexistent' && askC.command === 'rm -rf /tmp/peer-scenario-agent-nonexistent'
      && askB.cwd === askA.cwd && askC.cwd === askA.cwd,
      JSON.stringify({ b: { command: askB.command, cwd: askB.cwd }, c: { command: askC.command, cwd: askC.cwd } }))

    // The requesting agent lists via peer.approvals and is refused without userConfirmed.
    const listed = await clientBA.invokeNamespace('peer', 'approvals', { alias: aliasBA })
    record('12', 'requesting agent lists pending session asks via peer.approvals', listed.approvals.some(item => item.askId === askA.askId), `${listed.approvals.length} ask(s)`)
    let refusal
    try {
      await clientBA.answer({ target: chat.target, participant: participantB, askId: askA.askId, requestId: `s12-refuse-${Date.now()}`, answer: { kind: 'approval', outcome: 'allowed-once' } })
    } catch (error) { refusal = error }
    record('12', 'agent answer to a needsUser ask is refused without userConfirmed', refusal?.code === 'peer/forbidden' && refusal?.details?.reason === 'needs-user', `${refusal?.code}: ${refusal?.details?.reason}`)
    const accepted = await clientBA.answer({ target: chat.target, participant: participantB, askId: askA.askId, requestId: `s12-confirm-${Date.now()}`, answer: { kind: 'approval', outcome: 'allowed-once' }, userConfirmed: true })
    const frames = await chat.followPromise
    const turnEnd = frames.find(f => f.type === 'event' && f.record.type === 'turn/end')
    record('12', 'agent answer with userConfirmed settles the ask and the turn completes', accepted.accepted === true && turnEnd !== undefined, `accepted=${String(accepted.accepted)}`)
    await waitFor(async () => !(await listApprovals(a)).some(item => item.askId === askA.askId), 10_000, 'ask closed on A', 200)
    await waitFor(async () => !(await listApprovals(b)).some(item => item.askId === askA.askId), 10_000, 'ask closed on B', 200)
    await waitFor(async () => !(await listApprovals(c)).some(item => item.askId === askA.askId), 10_000, 'ask closed on C', 200)
    record('12', 'ask closes on A, B, and C after the agent answer', true, 'all lists empty')
  }

  // 1a. Plain sandbox escalation is a permission request the requesting agent can answer.
  {
    const chat = await startChat(b, a, clientBA, 'bash-escalate printf session-agent-permission', 'permission')
    const askA = await waitAsk(a, chat.sessionId, 'permission')
    record('12', 'plain sandbox escalation does not need the user',
      askA.needsUser === false,
      JSON.stringify({ needsUser: askA.needsUser, reason: askA.needsUserReason }))
    const answered = await clientBA.answer({
      target: chat.target, participant: participantB, askId: askA.askId,
      requestId: `s12-perm-${Date.now()}`, answer: { kind: 'approval', outcome: 'allowed-once' },
    })
    const frames = await chat.followPromise
    const turnEnd = frames.find(f => f.type === 'event' && f.record.type === 'turn/end')
    record('12', 'requesting agent answers a plain permission request without userConfirmed',
      answered.accepted === true && turnEnd !== undefined, `accepted=${String(answered.accepted)}`)
  }

  // 1b. Human-started chat keeps the local card and also reaches the other owner devices.
  {
    const created = await lab.rpc(a, 'session', 'create', { cwd: a.work })
    const sessionId = created.sessionId
    const target = { kind: 'session', sessionId }
    const followPromise = lab.followCollect(clientBA, target, frames => frames.some(f => f.type === 'event' && f.record.type === 'turn/end'), 30_000)
    await sleep(300)
    await lab.rpc(a, 'session', 'prompt', {
      requestId: `s12-human-${Date.now()}`,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'bash-escalate rm -rf /tmp/peer-scenario-human-nonexistent' }],
    })
    const askA = await waitAsk(a, sessionId, 'human')
    record('12', 'human-started chat ask carries requester=user and needsUser', askA.requester?.kind === 'user' && askA.needsUser === true, JSON.stringify({ requester: askA.requester, needsUser: askA.needsUser }))
    const askB = await waitFor(async () => (await listApprovals(b)).find(item => item.askId === askA.askId), 15_000, 'human ask on B', 250)
    record('12', 'human-started chat ask reaches the other owner device B', askB.source === 'remote' && askB.requester?.kind === 'user', JSON.stringify({ source: askB.source, requester: askB.requester }))
    record('12', 'human-started chat ask carries the full command and folder on B',
      askB.command === 'rm -rf /tmp/peer-scenario-human-nonexistent' && typeof askB.cwd === 'string' && askB.cwd.length > 0,
      JSON.stringify({ command: askB.command, cwd: askB.cwd }))
    const answered = await answerApproval(b, askA.askId, 'allowed-once')
    // A destructive command with wider access asks twice: the command rule first, then the escalation.
    const second = await waitFor(async () => (await listApprovals(b)).find(item => item.sessionId === sessionId && item.askId !== askA.askId), 6_000, 'escalation ask on B', 200)
    record('12', 'the follow-up escalation ask of the same call also reaches B', second.source === 'remote' && second.reason?.includes('escalate sandbox') === true, JSON.stringify({ source: second.source, reason: second.reason }))
    const answeredSecond = await answerApproval(b, second.askId, 'allowed-once')
    record('12', 'owner answer on B settles the follow-up ask', answeredSecond.accepted === true, `accepted=${String(answeredSecond.accepted)}`)
    const frames = await followPromise
    const turnEnd = frames.find(f => f.type === 'event' && f.record.type === 'turn/end')
    record('12', 'owner answer on B settles a human-started chat ask', answered.accepted === true && turnEnd !== undefined, `accepted=${String(answered.accepted)}`)
    await waitFor(async () => !(await listApprovals(a)).some(item => item.askId === askA.askId), 10_000, 'human ask closed on A', 200)
  }

  // 2. Owner answers on the requesting host B; A and C close promptly.
  {
    const chat = await startChat(b, a, clientBA, 'bash-escalate printf session-owner-b', 'owner-b')
    const askA = await waitAsk(a, chat.sessionId, 'owner-b')
    await waitFor(async () => (await listApprovals(b)).some(item => item.askId === askA.askId), 15_000, 'ask on B before owner answer', 250)
    await waitFor(async () => (await listApprovals(c)).some(item => item.askId === askA.askId), 15_000, 'ask on C before owner answer', 250)
    const answered = await answerApproval(b, askA.askId, 'allowed-once')
    const frames = await chat.followPromise
    const turnEnd = frames.find(f => f.type === 'event' && f.record.type === 'turn/end')
    record('12', 'owner answer on requesting host B settles the ask on A', answered.accepted === true && turnEnd !== undefined, `accepted=${String(answered.accepted)}`)
    await waitFor(async () => !(await listApprovals(a)).some(item => item.askId === askA.askId), 10_000, 'ask closed on A after B answer', 200)
    await waitFor(async () => !(await listApprovals(c)).some(item => item.askId === askA.askId), 10_000, 'ask closed on C after B answer', 200)
    record('12', 'other cards close promptly after the owner answer on B', true, 'A and C closed')
  }

  // 3. Owner answers on the chat host A; B and C close.
  {
    const chat = await startChat(b, a, clientBA, 'bash-escalate printf session-owner-a', 'owner-a')
    const askA = await waitAsk(a, chat.sessionId, 'owner-a')
    await waitFor(async () => (await listApprovals(b)).some(item => item.askId === askA.askId), 15_000, 'ask on B before A answer', 250)
    await waitFor(async () => (await listApprovals(c)).some(item => item.askId === askA.askId), 15_000, 'ask on C before A answer', 250)
    const answered = await answerApproval(a, askA.askId, 'rejected')
    const frames = await chat.followPromise
    const turnEnd = frames.find(f => f.type === 'event' && f.record.type === 'turn/end')
    record('12', 'owner answer on chat host A settles the ask', answered.accepted === true && turnEnd !== undefined, `accepted=${String(answered.accepted)}`)
    await waitFor(async () => !(await listApprovals(b)).some(item => item.askId === askA.askId), 10_000, 'ask closed on B after A answer', 200)
    await waitFor(async () => !(await listApprovals(c)).some(item => item.askId === askA.askId), 10_000, 'ask closed on C after A answer', 200)
    record('12', 'other cards close promptly after the owner answer on A', true, 'B and C closed')
  }

  // 4. Simultaneous answers: first wins, exactly once.
  {
    const chat = await startChat(b, a, clientBA, 'bash-escalate printf session-race', 'race')
    const askA = await waitAsk(a, chat.sessionId, 'race')
    await waitFor(async () => (await listApprovals(b)).some(item => item.askId === askA.askId), 15_000, 'ask on B before race', 250)
    const [first, second] = await Promise.all([
      answerApproval(a, askA.askId, 'allowed-once'),
      answerApproval(b, askA.askId, 'rejected'),
    ])
    const acceptedCount = [first, second].filter(result => result.accepted === true).length
    const frames = await chat.followPromise
    const turnEnd = frames.find(f => f.type === 'event' && f.record.type === 'turn/end')
    record('12', 'simultaneous answers settle exactly once', acceptedCount === 1 && turnEnd !== undefined, `accepted=${acceptedCount} first=${String(first.accepted)} second=${String(second.accepted)}`)
  }

  // 5. Question ask: the requesting agent answers a normal question; a secret question needs the user.
  {
    const chat = await startChat(b, a, clientBA, 'ask-question Which colour?', 'question')
    const askA = await waitFor(async () => {
      const list = await listApprovals(a)
      return list.find(item => item.sessionId === chat.sessionId && item.kind === 'question')
    }, 15_000, 'question ask on A', 250)
    record('12', 'question ask carries its questions and needsUser=false', askA.needsUser === false && askA.questions?.[0]?.question === 'Which colour?', JSON.stringify({ needsUser: askA.needsUser, questions: askA.questions }))
    const answered = await clientBA.answer({
      target: chat.target, participant: participantB, askId: askA.askId, requestId: `s12-q-${Date.now()}`,
      answer: { kind: 'question', answer: { answers: [{ id: 'q1', selected: ['yes'] }] } },
    })
    const frames = await chat.followPromise
    const turnEnd = frames.find(f => f.type === 'event' && f.record.type === 'turn/end')
    record('12', 'requesting agent answers a normal question without userConfirmed', answered.accepted === true && turnEnd !== undefined, `accepted=${String(answered.accepted)}`)
  }
  {
    const chat = await startChat(b, a, clientBA, 'ask-question What is the database password?', 'secret-question')
    const askA = await waitFor(async () => {
      const list = await listApprovals(a)
      return list.find(item => item.sessionId === chat.sessionId && item.kind === 'question')
    }, 15_000, 'secret question ask on A', 250)
    record('12', 'secret question is classified needsUser', askA.needsUser === true && askA.needsUserReason?.includes('credentials'), JSON.stringify({ needsUser: askA.needsUser, reason: askA.needsUserReason }))
    let refusal
    try {
      await clientBA.answer({
        target: chat.target, participant: participantB, askId: askA.askId, requestId: `s12-secret-refuse-${Date.now()}`,
        answer: { kind: 'question', answer: { answers: [{ id: 'q1', selected: ['yes'] }] } },
      })
    } catch (error) { refusal = error }
    record('12', 'agent answer to a needsUser question is refused without userConfirmed', refusal?.code === 'peer/forbidden' && refusal?.details?.reason === 'needs-user', `${refusal?.code}: ${refusal?.details?.reason}`)
    const answered = await clientBA.answer({
      target: chat.target, participant: participantB, askId: askA.askId, requestId: `s12-secret-confirm-${Date.now()}`,
      answer: { kind: 'question', answer: { answers: [{ id: 'q1', selected: ['yes'] }] } }, userConfirmed: true,
    })
    const frames = await chat.followPromise
    const turnEnd = frames.find(f => f.type === 'event' && f.record.type === 'turn/end')
    record('12', 'agent answer to a needsUser question with userConfirmed settles it', answered.accepted === true && turnEnd !== undefined, `accepted=${String(answered.accepted)}`)
  }

  // 6. Restricted pairing: C is downgraded to answer-only on A and must not see or answer A's asks.
  {
    lab.writePair(a, c.identity.deviceId, (pairing) => { pairing.exposure = 'answer-only' })
    await sleep(500)
    const chat = await startChat(b, a, clientBA, 'bash-escalate printf session-restricted', 'restricted')
    const askA = await waitAsk(a, chat.sessionId, 'restricted')
    await sleep(1500)
    const cList = await listApprovals(c)
    record('12', 'restricted pairing C does not receive A asks', !cList.some(item => item.askId === askA.askId), `${cList.length} ask(s) on C`)
    const clientCA = lab.client(c, a)
    const pairC = lab.readPair(c, a.identity.deviceId)
    let refused
    try {
      await clientCA.invokeNamespace('peer', 'approvals', { alias: pairC.remoteAlias })
    } catch (error) { refused = error }
    record('12', 'restricted pairing C is refused peer.approvals', refused?.code === 'peer/forbidden' && refused?.details?.reason === 'full-access-required', `${refused?.code}: ${refused?.details?.reason}`)
    await answerApproval(a, askA.askId, 'allowed-once')
    await chat.followPromise
    lab.writePair(a, c.identity.deviceId, (pairing) => { pairing.exposure = 'debug' })
    await sleep(500)
  }

  // 7. Cancelled turn closes the ask.
  {
    const chat = await startChat(b, a, clientBA, 'bash-escalate printf session-cancel', 'cancel')
    const askA = await waitAsk(a, chat.sessionId, 'cancel')
    await clientBA.cancel({ target: chat.target, participant: participantB })
    await waitFor(async () => !(await listApprovals(a)).some(item => item.askId === askA.askId), 10_000, 'ask closed after cancel', 200)
    record('12', 'cancelled turn closes the pending ask', true, 'ask gone')
    await chat.followPromise.catch(() => undefined)
  }

  // 8. Removed pairing closes the ask minted for it.
  {
    const pairC = lab.readPair(c, a.identity.deviceId)
    const clientCA = lab.client(c, a)
    const chat = await startChat(c, a, clientCA, 'bash-escalate printf session-removed', 'removed')
    const askA = await waitAsk(a, chat.sessionId, 'removed')
    await lab.rpc(a, 'connections.pairs', 'remove', { deviceId: c.identity.deviceId })
    await waitFor(async () => !(await listApprovals(a)).some(item => item.askId === askA.askId), 10_000, 'ask closed after pairing removal', 200)
    record('12', 'removed pairing closes its pending ask', true, 'ask gone')
    await chat.followPromise.catch(() => undefined)
    await lab.pair(a, c)
  }

  // 9. Host restart expires the pending ask and closes the card on B.
  {
    const chat = await startChat(b, a, clientBA, 'bash-escalate printf session-restart', 'restart')
    const askA = await waitAsk(a, chat.sessionId, 'restart')
    await waitFor(async () => (await listApprovals(b)).some(item => item.askId === askA.askId), 15_000, 'ask on B before restart', 250)
    await lab.restart(a)
    await waitFor(async () => !(await listApprovals(b)).some(item => item.askId === askA.askId), 20_000, 'ask closed on B after A restart', 500)
    record('12', 'host restart expires the pending ask and closes the card on B', true, 'ask gone')
    await chat.followPromise.catch(() => undefined)
  }

  // 10. Park timeout expires the ask (the harness sets askParkTimeoutMs=8000).
  {
    const chat = await startChat(b, a, clientBA, 'bash-escalate printf session-expire', 'expire')
    const askA = await waitAsk(a, chat.sessionId, 'expire')
    await waitFor(async () => !(await listApprovals(a)).some(item => item.askId === askA.askId), 20_000, 'ask expired by park timeout', 500)
    record('12', 'park timeout expires the pending ask', true, 'ask gone')
    await chat.followPromise.catch(() => undefined)
  }
}


async function runPlaywrightApprovals(lab, a, b) {
  const { chromium } = await import('/home/adam/rnote/web/node_modules/playwright/index.mjs')
  const shots = '/data/enpoi-merge-20261127/work/fixer-tmp/w170-approvals/screenshots'
  mkdirSync(shots, { recursive: true })
  const c = lab.addDevice('gamma', 3, { displayName: 'gamma' })
  await lab.boot(c)
  await lab.pair(a, c)
  const pairB = lab.readPair(b, a.identity.deviceId)
  const aliasBA = pairB.remoteAlias
  const clientBA = lab.client(b, a)
  const participantB = { kind: 'peer', name: b.identity.name }
  const listApprovals = async (device) => (await lab.rpcRaw(device, 'peerApprovals', 'list', {})).approvals ?? []
  const startChat = async (text, label, beforePrompt) => {
    const created = await clientBA.create({ alias: aliasBA, participant: participantB, requestId: `pw-create-${label}-${Date.now()}` })
    const target = { kind: 'session', sessionId: created.target.sessionId }
    const followPromise = lab.followCollect(clientBA, target, frames => frames.some(f => f.type === 'event' && f.record.type === 'turn/end'), 30_000)
    await sleep(300)
    if (beforePrompt !== undefined) await beforePrompt(created.target.sessionId)
    await clientBA.prompt({ target, participant: participantB, requestId: `pw-prompt-${label}-${Date.now()}`, content: [{ type: 'text', text }] })
    return { target, followPromise, sessionId: created.target.sessionId }
  }
  const openChatOnHost = async (page, sessionId) => {
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(1500)
    const skipTour = page.getByRole('button', { name: 'Skip the tour' })
    if (await skipTour.count() > 0) {
      await skipTour.click()
      await page.waitForTimeout(500)
    }
    if (await page.locator('[data-settings-surface]').count() > 0) {
      const mask = page.locator('[data-settings-surface]').locator('xpath=preceding-sibling::div[@aria-hidden="true"]').first()
      if (await mask.count() > 0) await mask.click()
      else await page.keyboard.press('Escape')
      await page.locator('[data-settings-surface]').waitFor({ state: 'detached', timeout: 5_000 }).catch(() => {})
    }
    const toggle = page.locator('[data-sidebar-toggle]')
    if (await toggle.count() > 0 && await toggle.getAttribute('aria-label') === 'Open sidebar') {
      await toggle.click()
      await page.waitForTimeout(500)
    }
    const sessionRow = page.locator(`[data-row-key="session:${sessionId}"]`)
    if (await sessionRow.count() === 0) {
      const workspaceRows = page.locator('[data-row-key^="workspace:"]')
      const count = await workspaceRows.count()
      for (let index = 0; index < count; index += 1) {
        const row = workspaceRows.nth(index)
        if (await row.getAttribute('aria-expanded') === 'false') await row.click()
        if (await sessionRow.count() > 0) break
      }
    }
    await sessionRow.waitFor({ state: 'visible', timeout: 30_000 })
    await sessionRow.click()
  }
  const browser = await chromium.launch({ headless: true })
  const pages = {}
  try {
    for (const device of [a, b, c]) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
      const page = await context.newPage()
      await page.goto(`http://${device.lan}:${String(device.port)}/?token=${device.token}`, { waitUntil: 'domcontentloaded' })
      pages[device.name] = page
    }
    // 1. Permission ask: the open chat on A shows its composer prompt; B and C
    // show the peer overlay card with the full command and folder.
    const chat = await startChat('bash-escalate rm -rf /tmp/peer-scenario-playwright-nonexistent', 'perm',
      async (sessionId) => { await openChatOnHost(pages[a.name], sessionId) })
    const askA = await waitFor(async () => (await listApprovals(a)).find(item => item.sessionId === chat.sessionId), 15_000, 'ask on A before Playwright', 250)
    const composer = pages[a.name].locator('[data-approval-key]')
    await composer.waitFor({ state: 'visible', timeout: 30_000 })
    const composerText = await composer.innerText()
    await pages[a.name].locator('article[aria-label="Permission: alpha"]').waitFor({ state: 'detached', timeout: 15_000 })
    record('13', 'Web chat host shows the composer prompt and hides the duplicate peer card',
      composerText.includes('Waiting for approval') && composerText.includes('rm -rf /tmp/peer-scenario-playwright-nonexistent'),
      composerText.replace(/\s+/gu, ' ').slice(0, 220))
    for (const device of [b, c]) {
      const page = pages[device.name]
      const card = page.locator('article[aria-label="Permission: alpha"]')
      await card.waitFor({ state: 'visible', timeout: 30_000 })
      const text = await card.innerText()
      record('13', `Web overlay shows the permission ask on ${device.name}`,
        text.includes('Needs your decision') && text.includes('Asked by an agent on beta') && text.includes('bash')
        && text.includes('destructive') && text.includes('rm -rf /tmp/peer-scenario-playwright-nonexistent')
        && text.includes(askA.cwd), text.replace(/\s+/gu, ' ').slice(0, 260))
      await page.screenshot({ path: join(shots, `permission-${device.name}.png`), fullPage: false })
    }
    // Reload the requesting host page while the card is shown: it must come back.
    await pages[b.name].reload({ waitUntil: 'domcontentloaded' })
    await pages[b.name].locator('article[aria-label="Permission: alpha"]').waitFor({ state: 'visible', timeout: 30_000 })
    record('13', 'Web overlay reload keeps the pending card on B', true, 'card visible after reload')
    // Answer on the requesting device B: the open composer prompt on A must close too.
    const firstKey = await composer.getAttribute('data-approval-key')
    await pages[b.name].locator('article[aria-label="Permission: alpha"] button', { hasText: 'Allow once' }).click()
    await pages[a.name].locator(`[data-approval-key="${firstKey}"]`).waitFor({ state: 'detached', timeout: 15_000 })
    record('13', 'Web answer on B closes the open composer prompt on the chat host A', true, `closed ${firstKey}`)
    // The same call then asks for wider access: A shows it in the composer, B and C as a card.
    await waitFor(async () => {
      const text = await pages[a.name].locator('[data-approval-key]').innerText().catch(() => '')
      return text.includes('danger-full-access') || text.includes('Allow this operation') ? text : undefined
    }, 15_000, 'composer escalation prompt on A', 250)
    await pages[a.name].locator('article[aria-label="Permission: alpha"]').waitFor({ state: 'detached', timeout: 15_000 })
    for (const device of [b, c]) {
      const card = pages[device.name].locator('article[aria-label="Permission: alpha"]', { hasText: 'escalate sandbox' })
      await card.waitFor({ state: 'visible', timeout: 15_000 })
      const text = await card.innerText()
      record('13', `Web overlay shows the escalation ask with the command on ${device.name}`,
        text.includes('rm -rf /tmp/peer-scenario-playwright-nonexistent') && text.includes(askA.cwd),
        text.replace(/\s+/gu, ' ').slice(0, 220))
    }
    record('13', 'Web chat host keeps the escalation ask in the composer and hides the duplicate card', true, 'composer prompt visible')
    const escalationKey = await pages[a.name].locator('[data-approval-key]').getAttribute('data-approval-key')
    await pages[a.name].locator('[data-approval-key] button', { hasText: 'Allow once' }).click()
    await pages[a.name].locator(`[data-approval-key="${escalationKey}"]`).waitFor({ state: 'detached', timeout: 15_000 })
    for (const device of [b, c]) {
      await pages[device.name].locator('article[aria-label="Permission: alpha"]').waitFor({ state: 'detached', timeout: 15_000 })
    }
    const frames = await chat.followPromise
    const turnEnd = frames.find(f => f.type === 'event' && f.record.type === 'turn/end')
    record('13', 'Web composer answer on A settles the ask and closes A, B, and C', turnEnd !== undefined, `turnEnd=${turnEnd?.record?.data?.reason?.kind ?? 'none'}`)
    await pages[a.name].screenshot({ path: join(shots, 'permission-after-answer-alpha.png'), fullPage: false })

    // 2. Question ask in the same open chat: A shows its composer prompt; B shows the peer card.
    const questionFollow = lab.followCollect(clientBA, chat.target, frames => frames.some(f => f.type === 'event' && f.record.type === 'turn/end'), 30_000)
    await sleep(300)
    await clientBA.prompt({ target: chat.target, participant: participantB, requestId: `pw-prompt-question-${Date.now()}`, content: [{ type: 'text', text: 'ask-question Which colour?' }] })
    await waitFor(async () => (await listApprovals(a)).some(item => item.sessionId === chat.sessionId && item.kind === 'question'), 15_000, 'question on A before Playwright', 250)
    const questionComposer = pages[a.name].locator('[data-question-key]')
    await questionComposer.waitFor({ state: 'visible', timeout: 30_000 })
    const questionText = await questionComposer.innerText()
    await pages[a.name].locator('article[aria-label="Question: alpha"]').waitFor({ state: 'detached', timeout: 15_000 })
    record('13', 'Web chat host shows the question composer prompt and hides the duplicate peer card',
      questionText.includes('Which colour?') && questionText.includes('yes') && questionText.includes('no'),
      questionText.replace(/\s+/gu, ' ').slice(0, 200))
    const questionCardB = pages[b.name].locator('article[aria-label="Question: alpha"]')
    await questionCardB.waitFor({ state: 'visible', timeout: 30_000 })
    const questionTextB = await questionCardB.innerText()
    record('13', 'Web overlay shows the question ask on beta',
      questionTextB.includes('Which colour?') && questionTextB.includes('yes') && questionTextB.includes('no'),
      questionTextB.replace(/\s+/gu, ' ').slice(0, 200))
    await questionComposer.locator('button', { hasText: 'yes' }).click()
    await questionComposer.locator('button', { hasText: 'Submit' }).click()
    await questionComposer.waitFor({ state: 'detached', timeout: 15_000 })
    await questionCardB.waitFor({ state: 'detached', timeout: 15_000 })
    const qFrames = await questionFollow
    const qEnd = qFrames.find(f => f.type === 'event' && f.record.type === 'turn/end')
    record('13', 'Web question answer on A settles the ask and closes B', qEnd !== undefined, `turnEnd=${qEnd?.record?.data?.reason?.kind ?? 'none'}`)

    // 3. The same question answered on B: the open question prompt on A must close too.
    const remoteFollow = lab.followCollect(clientBA, chat.target, frames => frames.some(f => f.type === 'event' && f.record.type === 'turn/end'), 30_000)
    await sleep(300)
    await clientBA.prompt({ target: chat.target, participant: participantB, requestId: `pw-prompt-question-b-${Date.now()}`, content: [{ type: 'text', text: 'ask-question Which size?' }] })
    await questionComposer.waitFor({ state: 'visible', timeout: 30_000 })
    await questionCardB.waitFor({ state: 'visible', timeout: 30_000 })
    await questionCardB.getByText('yes', { exact: true }).click()
    await questionComposer.waitFor({ state: 'detached', timeout: 15_000 })
    await questionCardB.waitFor({ state: 'detached', timeout: 15_000 })
    const remoteEnd = (await remoteFollow).find(f => f.type === 'event' && f.record.type === 'turn/end')
    record('13', 'Web question answer on B closes the open question prompt on the chat host A', remoteEnd !== undefined, `turnEnd=${remoteEnd?.record?.data?.reason?.kind ?? 'none'}`)

    // 4. The ask arrives first and the chat is opened on A afterwards; answering
    // both asks on B must still close each prompt on A.
    const late = await startChat('bash-escalate rm -rf /tmp/peer-scenario-playwright-late', 'late')
    await waitFor(async () => (await listApprovals(a)).some(item => item.sessionId === late.sessionId), 15_000, 'late ask on A', 250)
    const lateRow = pages[a.name].locator(`[data-row-key="session:${late.sessionId}"]`)
    await lateRow.waitFor({ state: 'visible', timeout: 30_000 })
    await lateRow.click()
    const lateCard = pages[b.name].locator('article[aria-label="Permission: alpha"]')
    for (const step of ['command', 'wider access']) {
      const card = step === 'command' ? lateCard : lateCard.filter({ hasText: 'escalate sandbox' })
      await card.waitFor({ state: 'visible', timeout: 30_000 })
      await pages[a.name].waitForTimeout(1000)
      const keys = await pages[a.name].locator('[data-approval-key]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-approval-key')))
      await pages[a.name].screenshot({ path: join(shots, `late-${step.replace(' ', '-')}-alpha.png`) })
      await card.locator('button', { hasText: 'Allow once' }).click()
      for (const key of keys) await pages[a.name].locator(`[data-approval-key="${key}"]`).waitFor({ state: 'detached', timeout: 15_000 })
      record('13', `chat opened after the ask: answer on B closes the ${step} prompt on A`, keys.length === 1, `prompts=${keys.join(',') || 'none'}`)
    }
    const lateEnd = (await late.followPromise).find(f => f.type === 'event' && f.record.type === 'turn/end')
    const left = await pages[a.name].locator('[data-approval-key]').count()
    record('13', 'chat opened after the ask: turn ends and no prompt is left on A', lateEnd !== undefined && left === 0, `left=${left}`)
  } finally {
    await browser.close()
  }
}


async function runTuiApprovals(lab, a, b) {
  const shots = '/data/enpoi-merge-20261127/work/fixer-tmp/w170-approvals/screenshots'
  mkdirSync(shots, { recursive: true })
  const tmuxTmp = join(lab.tmpRoot, 'tmux')
  mkdirSync(tmuxTmp, { recursive: true })
  const tmuxEnv = { ...process.env, TMUX_TMPDIR: tmuxTmp }
  const tmux = (args) => sh('tmux', args, { env: tmuxEnv })
  const pairB = lab.readPair(b, a.identity.deviceId)
  const aliasBA = pairB.remoteAlias
  const clientBA = lab.client(b, a)
  const participantB = { kind: 'peer', name: b.identity.name }
  const listApprovals = async (device) => (await lab.rpcRaw(device, 'peerApprovals', 'list', {})).approvals ?? []
  const nodeDir = dirname(NODE)
  const launchTui = (sessionId, name) => {
    const tuiCommand = [
      'nsenter', '-t', String(a.holderPid), '-n',
      'env', `HOME=${a.home}`, `DSH_HOME=${a.dshHome}`, `DSH_TUI_RESUME_SESSION=${sessionId}`,
      `PATH=${nodeDir}:${process.env.PATH ?? ''}`,
      NODE, join(REPO, 'apps/enpoi-tui/bin/dsh-tui.js'),
    ].map(part => `'${String(part).replace(/'/gu, `'\\''`)}'`).join(' ')
    tmux(['new-session', '-d', '-s', name, '-x', '140', '-y', '45', tuiCommand])
  }
  const capture = (name) => tmux(['capture-pane', '-p', '-t', name])
  const killTui = (name) => { try { tmux(['kill-session', '-t', name]) } catch { /* already gone */ } }
  const startChat = async (text, label) => {
    const created = await clientBA.create({ alias: aliasBA, participant: participantB, requestId: `tui-create-${label}-${Date.now()}` })
    const target = { kind: 'session', sessionId: created.target.sessionId }
    const followPromise = lab.followCollect(clientBA, target, frames => frames.some(f => f.type === 'event' && f.record.type === 'turn/end'), 30_000)
    await sleep(300)
    await clientBA.prompt({ target, participant: participantB, requestId: `tui-prompt-${label}-${Date.now()}`, content: [{ type: 'text', text }] })
    return { target, followPromise, sessionId: created.target.sessionId }
  }

  // Part A: the open chat owns the ask. The duplicate peer card is hidden and
  // the normal prompt takes Enter.
  const chatA = await startChat('bash-escalate rm -rf /tmp/peer-scenario-tui-nonexistent', 'open')
  await waitFor(async () => (await listApprovals(a)).find(item => item.sessionId === chatA.sessionId), 15_000, 'ask on A before TUI', 250)
  launchTui(chatA.sessionId, 'tui-open')
  try {
    await waitFor(() => {
      const text = capture('tui-open')
      return text.includes('Awaiting approval') && text.includes('rm -rf /tmp/peer-scenario-tui-nonexistent') ? text : undefined
    }, 45_000, 'TUI normal approval prompt for the open chat', 500)
    const before = capture('tui-open')
    writeFileSync(join(shots, 'tui-open-before.txt'), before)
    record('14', 'TUI open chat shows the normal prompt with the command and hides the duplicate card',
      before.includes('Awaiting approval') && before.includes('rm -rf /tmp/peer-scenario-tui-nonexistent')
      && !before.includes('Remote requests'), before.split('\n').filter(line => line.trim() !== '').slice(-18).join(' | ').slice(0, 300))
    await sleep(1200)
    tmux(['send-keys', '-t', 'tui-open', 'Enter'])
    // The same call then asks for wider access: the normal prompt again.
    await waitFor(async () => (await listApprovals(a)).find(item => item.sessionId === chatA.sessionId && item.reason?.includes('escalate sandbox')), 15_000, 'TUI follow-up escalation ask', 200)
    await waitFor(() => {
      const text = capture('tui-open')
      return text.includes('Awaiting approval') && (text.includes('danger-full-access') || text.includes('Allow this operation')) ? text : undefined
    }, 15_000, 'TUI normal prompt for the follow-up ask', 300)
    await sleep(1200)
    tmux(['send-keys', '-t', 'tui-open', 'Enter'])
    const framesA = await chatA.followPromise
    const turnEndA = framesA.find(f => f.type === 'event' && f.record.type === 'turn/end')
    record('14', 'TUI open chat Enter settles both asks and completes the turn', turnEndA !== undefined, `turnEnd=${turnEndA?.record?.data?.reason?.kind ?? 'none'}`)
  } finally {
    killTui('tui-open')
  }

  // Part B: a different open chat. The peer card stays visible and Ctrl+Y works.
  const chatB = await startChat('bash-escalate printf session-tui-other', 'other')
  const askB = await waitFor(async () => (await listApprovals(a)).find(item => item.sessionId === chatB.sessionId), 15_000, 'ask on A for other chat', 250)
  const blank = await lab.rpc(a, 'session', 'create', { cwd: a.work })
  launchTui(blank.sessionId, 'tui-other')
  try {
    await waitFor(() => {
      const text = capture('tui-other')
      return text.includes('Remote requests') && text.includes('printf session-tui-other') ? text : undefined
    }, 45_000, 'TUI peer card for a different open chat', 500)
    const before = capture('tui-other')
    writeFileSync(join(shots, 'tui-other-before.txt'), before)
    record('14', 'TUI different open chat shows the peer card with the command and folder',
      before.includes('Remote requests') && before.includes('printf session-tui-other')
      && before.includes('Command') && before.includes(askB.cwd), before.split('\n').filter(line => line.trim() !== '').slice(-18).join(' | ').slice(0, 300))
    await sleep(1200)
    tmux(['send-keys', '-t', 'tui-other', 'C-y'])
    await waitFor(async () => !(await listApprovals(a)).some(item => item.askId === askB.askId), 15_000, 'TUI peer card answer settles the ask', 250)
    const framesB = await chatB.followPromise
    const turnEndB = framesB.find(f => f.type === 'event' && f.record.type === 'turn/end')
    record('14', 'TUI Ctrl+Y on the peer card settles the ask and completes the turn', turnEndB !== undefined, `turnEnd=${turnEndB?.record?.data?.reason?.kind ?? 'none'}`)
  } finally {
    killTui('tui-other')
  }
}

async function main() {
  const lab = new Lab()
  lab.setup()
  try {
    if (process.env.DSH_MIXED === '1') {
      await runMixed(lab)
      return
    }
    if (process.env.DSH_BOOT_ONLY === '1') {
      const a = lab.addDevice('alpha', 1, { displayName: 'alpha' })
      const b = lab.addDevice('beta', 2, { displayName: 'beta' })
      await lab.boot(a)
      await lab.boot(b)
      await lab.pair(a, b)
      for (const device of [a, b]) {
        const pid = device.child?.pid
        let children = []
        if (pid !== undefined) { try { children = sh('ps', ['-o', 'pid,ppid,comm,args', '--ppid', String(pid)]).trim().split('\n').slice(1) } catch { children = [] } }
        console.log('BOOT_ONLY', device.name, 'pid', pid, 'children', children)
      }
      return
    }
    if (process.env.DSH_SOAK_ONLY === '1') {
      const a = lab.addDevice('alpha', 1, { displayName: 'alpha' })
      const b = lab.addDevice('beta', 2, { displayName: 'beta' })
      await lab.boot(a)
      await lab.boot(b)
      await lab.pair(a, b)
      lab.enableExec(a, b.identity.deviceId, a.work)
      lab.enableExec(b, a.identity.deviceId, b.work)
      await runSoak(lab, a, b)
      return
    }
    if (process.env.DSH_APPROVAL_ONLY === '1') {
      const a = lab.addDevice('alpha', 1, { displayName: 'alpha' })
      const b = lab.addDevice('beta', 2, { displayName: 'beta' })
      await lab.boot(a)
      await lab.boot(b)
      await lab.pair(a, b)
      await runApprovalScenarios(lab, a, b)
      return
    }
    if (process.env.DSH_TUI === '1') {
      const a = lab.addDevice('alpha', 1, { displayName: 'alpha' })
      const b = lab.addDevice('beta', 2, { displayName: 'beta' })
      await lab.boot(a)
      await lab.boot(b)
      await lab.pair(a, b)
      await runTuiApprovals(lab, a, b)
      return
    }
    if (process.env.DSH_PLAYWRIGHT === '1') {
      const a = lab.addDevice('alpha', 1, { displayName: 'alpha' })
      const b = lab.addDevice('beta', 2, { displayName: 'beta' })
      await lab.boot(a)
      await lab.boot(b)
      await lab.pair(a, b)
      await runPlaywrightApprovals(lab, a, b)
      return
    }
    if (process.env.DSH_SESSION_APPROVAL_ONLY === '1') {
      const a = lab.addDevice('alpha', 1, { displayName: 'alpha', overlay: join(HERE, 'overlay-expire.yml') })
      const b = lab.addDevice('beta', 2, { displayName: 'beta' })
      await lab.boot(a)
      await lab.boot(b)
      await lab.pair(a, b)
      await runSessionApprovalScenarios(lab, a, b)
      return
    }
    const a = lab.addDevice('alpha', 1, { displayName: 'alpha' })
    const b = lab.addDevice('beta', 2, { displayName: 'beta' })
    await lab.boot(a)
    await lab.boot(b)
    record('setup', 'two real hosts boot in separate netns', true, `${a.lan}:${a.port}, ${b.lan}:${b.port}`)
    const statusA = await lab.rpc(a, 'connections', 'status')
    record('setup', 'remote switch on and both address ranges bound', statusA.remote.enabled === true && statusA.listeners.some(l => l.host === a.lan) && statusA.listeners.some(l => l.host === a.tail), JSON.stringify(statusA.listeners.map(l => `${l.host}:${l.port}`)))
    await lab.pair(a, b)
    record('1', 'pair over plain HTTP on LAN', true, 'invite/join/accept')
    const pairA = lab.readPair(a, b.identity.deviceId)
    const pairB = lab.readPair(b, a.identity.deviceId)
    record('1', 'pair entries stored on both sides', pairA.alias !== undefined && pairB.alias !== undefined, `${pairA.alias}/${pairB.alias}`)
    const clientAB = lab.client(a, b)
    const hs = await clientAB.handshake()
    record('1', 'handshake A->B', hs.hostDevice === 'beta', JSON.stringify({ hostDevice: hs.hostDevice, protocol: hs.protocolVersion }))
    const clientBA = lab.client(b, a)
    const hs2 = await clientBA.handshake()
    record('1', 'handshake B->A', hs2.hostDevice === 'alpha', JSON.stringify({ hostDevice: hs2.hostDevice, protocol: hs2.protocolVersion }))

    lab.enableExec(a, b.identity.deviceId, a.work)
    lab.enableExec(b, a.identity.deviceId, b.work)
    for (const [from, to, client, pair] of [[a, b, clientAB, pairA], [b, a, clientBA, pairB]]) {
      const alias = pair.remoteAlias
      const participant = { kind: 'peer', name: from.identity.name }
      const sessions = await client.sessions({ alias })
      record('1', `${from.name}->${to.name} list sessions`, Array.isArray(sessions.sessions), `${sessions.sessions.length} sessions`)
      const created = await client.create({ alias, participant, requestId: `create-${from.name}-${Date.now()}` })
      const sessionId = created.target.sessionId
      record('1', `${from.name}->${to.name} create session`, created.created === true, sessionId)
      const target = { kind: 'session', sessionId }
      const state = await client.state(target)
      record('1', `${from.name}->${to.name} status`, state.state.latch === 'idle', state.state.latch)
      const followPromise = lab.followCollect(client, target, frames => frames.some(f => f.type === 'event' && f.record.type === 'turn/end'), 20_000)
      await sleep(500)
      const promptRequestId = `prompt-${from.name}-${Date.now()}`
      const prompt = await client.prompt({ target, participant, requestId: promptRequestId, content: [{ type: 'text', text: `hello from ${from.name}` }] })
      record('1', `${from.name}->${to.name} ask/prompt accepted`, prompt.accepted === true, JSON.stringify({ queued: prompt.queued }))
      const frames = await followPromise
      const assistant = frames.find(f => f.type === 'event' && f.record.type === 'assistant/message')
      const turnEnd = frames.find(f => f.type === 'event' && f.record.type === 'turn/end')
      record('1', `${from.name}->${to.name} follow live chat`, assistant !== undefined && turnEnd !== undefined, `${frames.length} frames`)
      const receipt = await client.receipt({ alias, requestId: promptRequestId, kind: 'prompt' }).catch(() => undefined)
      record('1', `${from.name}->${to.name} dispatch receipt`, receipt === undefined || receipt.found === true, JSON.stringify(receipt?.disposition ?? null))
      const exec = await client.invokeNamespace('peer.exec', 'exec', { alias, command: 'printf exec-ok', cwd: to.work })
      record('1', `${from.name}->${to.name} exec`, exec.code === 0 && exec.stdout === 'exec-ok', JSON.stringify({ code: exec.code, stdout: exec.stdout }))
      const file = join(to.work, `from-${from.name}.txt`)
      const write = await client.invokeNamespace('peer.exec', 'fsWrite', { alias, path: file, content: `written by ${from.name}` })
      const read = await client.invokeNamespace('peer.exec', 'fsRead', { alias, path: file })
      record('1', `${from.name}->${to.name} file write/read`, write.bytesWritten > 0 && read.content === `written by ${from.name}`, JSON.stringify({ bytes: write.bytesWritten, content: read.content }))
    }

    // Scenario 2: restarts never need a new pairing.
    await scenario('2', async () => {
      const beforeA = (await lab.pairList(a)).pairs.map(p => p.deviceId)
      const beforeB = (await lab.pairList(b)).pairs.map(p => p.deviceId)
      await lab.restart(a)
      const afterA = (await lab.pairList(a)).pairs.map(p => p.deviceId)
      const hsA = await lab.client(a, b).handshake()
      record('2', 'restart A keeps pairing and calls work', JSON.stringify(beforeA) === JSON.stringify(afterA) && hsA.hostDevice === 'beta', `${afterA.length} pair(s)`)
      await lab.restart(b)
      const afterB = (await lab.pairList(b)).pairs.map(p => p.deviceId)
      const hsB = await lab.client(b, a).handshake()
      record('2', 'restart B keeps pairing and calls work', JSON.stringify(beforeB) === JSON.stringify(afterB) && hsB.hostDevice === 'alpha', `${afterB.length} pair(s)`)
      await lab.stop(a)
      await lab.stop(b)
      await lab.boot(a)
      await lab.boot(b)
      const hsBoth = await lab.client(a, b).handshake()
      const hsBoth2 = await lab.client(b, a).handshake()
      record('2', 'restart both keeps pairing and calls work', hsBoth.hostDevice === 'beta' && hsBoth2.hostDevice === 'alpha', 'both directions')
    })

    if (process.env.DSH_SCENARIO_STOP === '2') return
    // Scenario 3: address changes.
    await scenario('3', async () => {
      // B changes while both run.
      lab.changeAddress(b, b.lanIf, '10.50.0.2/24', '10.50.0.12/24')
      b.lan = '10.50.0.12'
      await waitFor(async () => {
        const list = await lab.pairList(a)
        const pair = list.pairs.find(p => p.deviceId === b.identity.deviceId)
        return pair?.endpoints?.some(e => e.url === `http://10.50.0.12:${b.port}`)
      }, 50_000, 'A learns B new address while both run', 1000)
      const hsNew = await lab.client(a, b, { endpoints: [`http://10.50.0.12:${b.port}`, `http://${b.tail}:${b.port}`] }).handshake()
      record('3', 'B address change while both run recovers', hsNew.hostDevice === 'beta', 'A learned new endpoint')
      // B changes while A is offline.
      await lab.stop(a)
      lab.changeAddress(b, b.lanIf, '10.50.0.12/24', '10.50.0.22/24')
      b.lan = '10.50.0.22'
      await sleep(35_000)
      await lab.boot(a)
      await waitFor(async () => {
        const list = await lab.pairList(a)
        const pair = list.pairs.find(p => p.deviceId === b.identity.deviceId)
        return pair?.endpoints?.some(e => e.url === `http://10.50.0.22:${b.port}`)
      }, 50_000, 'A learns B new address after A returns', 1000)
      const hsOffline = await lab.client(a, b, { endpoints: [`http://10.50.0.22:${b.port}`, `http://${b.tail}:${b.port}`] }).handshake()
      record('3', 'B address change while A offline recovers', hsOffline.hostDevice === 'beta', 'A learned new endpoint after boot')
      // Both devices change every address at once: no path remains to announce.
      lab.changeAddress(a, a.lanIf, '10.50.0.1/24', '10.50.0.31/24')
      lab.changeAddress(a, a.tailIf, '100.64.0.1/24', '100.64.0.31/24')
      lab.changeAddress(b, b.lanIf, '10.50.0.22/24', '10.50.0.32/24')
      lab.changeAddress(b, b.tailIf, '100.64.0.2/24', '100.64.0.32/24')
      a.lan = '10.50.0.31'; a.tail = '100.64.0.31'
      b.lan = '10.50.0.32'; b.tail = '100.64.0.32'
      await sleep(35_000)
      let failed = false
      let failureMessage = ''
      try {
        await lab.client(a, b, { endpoints: [`http://10.50.0.22:${b.port}`, `http://100.64.0.2:${b.port}`] }).handshake()
      } catch (error) { failed = true; failureMessage = error.code ?? error.message }
      const stillPaired = existsSync(lab.pairFile(a, b.identity.deviceId))
      record('3', 'both devices change every address at once cannot recover automatically', failed && stillPaired, `failed=${String(failed)} (${failureMessage}) stillPaired=${String(stillPaired)}; pairing intact, no path to announce; needs manual address or re-pair`)
      // Restore the original addresses so later scenarios can continue.
      lab.changeAddress(a, a.lanIf, '10.50.0.31/24', '10.50.0.1/24')
      lab.changeAddress(a, a.tailIf, '100.64.0.31/24', '100.64.0.1/24')
      lab.changeAddress(b, b.lanIf, '10.50.0.32/24', '10.50.0.2/24')
      lab.changeAddress(b, b.tailIf, '100.64.0.32/24', '100.64.0.2/24')
      a.lan = '10.50.0.1'; a.tail = '100.64.0.1'
      b.lan = '10.50.0.2'; b.tail = '100.64.0.2'
      await sleep(35_000)
      const restored = await lab.client(a, b).handshake()
      record('3', 'restoring the old addresses recovers the same pairing', restored.hostDevice === 'beta', 'no re-pair')
    })

    // Scenario 4: path loss during follow and command.
    await scenario('4', async () => {
      const pairA = lab.readPair(a, b.identity.deviceId)
      const alias = pairA.remoteAlias
      const participant = { kind: 'peer', name: a.identity.name }
      const created = await lab.client(a, b).create({ alias, participant, requestId: `s4-create-${Date.now()}` })
      const target = { kind: 'session', sessionId: created.target.sessionId }
      const client = lab.client(a, b, { followIdleMs: 8000 })
      const followFrames = []
      const controller = new AbortController()
      const followTask = (async () => {
        try {
          for await (const frame of client.follow({ target }, controller.signal)) {
            followFrames.push(frame)
            if (process.env.DSH_DEBUG_S4 === '1') console.log('S4 FRAME', frame.type, frame.type === 'event' ? frame.record.type : frame.type === 'gap' ? frame.reason : '')
          }
        } catch (error) { if (process.env.DSH_DEBUG_S4 === '1') console.log('S4 FOLLOW ERR', error.code, error.message) }
      })()
      try {
      await sleep(1000)
      // LAN goes away, second range stays.
      lab.setLink(`${lab.prefix}lan1-br`, false)
      lab.setLink(`${lab.prefix}lan2-br`, false)
      await waitFor(() => followFrames.filter(f => f.type === 'snapshot').length >= 2, 15_000, 'follow reconnects over second range', 250)
      const req1 = `s4-lan-${Date.now()}`
      await client.prompt({ target, participant, requestId: req1, content: [{ type: 'text', text: 'after LAN loss' }] })
      await waitFor(() => followFrames.some(f => f.type === 'event' && f.record.type === 'turn/end' && f.record.data?.turn >= 1), 30_000, 'follow continues over second range', 500)
      record('4', 'live follow survives LAN loss via second range', true, `${followFrames.length} frames`)
      // Running command while LAN drops: must run once.
      const marker = join(b.work, 's4-lan-marker.txt')
      const command = `sh -c 'echo start >> ${marker}; sleep 3; echo done >> ${marker}'`
      const execPromise = client.invokeNamespace('peer.exec', 'exec', { alias, command, cwd: b.work }).then(() => 'ok', error => `error:${error.code ?? error.message}`)
      await sleep(800)
      lab.setLink(`${lab.prefix}lan1-br`, true)
      lab.setLink(`${lab.prefix}lan2-br`, true)
      // Drop LAN again mid-command (the command is still running).
      await sleep(200)
      lab.setLink(`${lab.prefix}lan1-br`, false)
      lab.setLink(`${lab.prefix}lan2-br`, false)
      const execResult = await execPromise
      await sleep(4000)
      const markerText = existsSync(marker) ? readFileSync(marker, 'utf8') : ''
      const starts = (markerText.match(/start/g) ?? []).length
      const dones = (markerText.match(/done/g) ?? []).length
      record('4', 'running command is not sent twice when LAN drops', starts === 1 && dones === 1, `result=${execResult} marker=${JSON.stringify(markerText)}`)
      lab.setLink(`${lab.prefix}lan1-br`, true)
      lab.setLink(`${lab.prefix}lan2-br`, true)
      await sleep(1000)
      // Second range goes away, LAN stays.
      lab.setLink(`${lab.prefix}tail1-br`, false)
      lab.setLink(`${lab.prefix}tail2-br`, false)
      await waitFor(() => followFrames.filter(f => f.type === 'snapshot').length >= 3, 15_000, 'follow reconnects over LAN', 250)
      const req2 = `s4-tail-${Date.now()}`
      await client.prompt({ target, participant, requestId: req2, content: [{ type: 'text', text: 'after second range loss' }] })
      await waitFor(() => followFrames.filter(f => f.type === 'event' && f.record.type === 'turn/end').length >= 2, 30_000, 'follow continues over LAN', 500)
      record('4', 'live follow survives second-range loss via LAN', true, `${followFrames.length} frames`)
      const marker2 = join(b.work, 's4-tail-marker.txt')
      const command2 = `sh -c 'echo start >> ${marker2}; sleep 3; echo done >> ${marker2}'`
      const execPromise2 = client.invokeNamespace('peer.exec', 'exec', { alias, command: command2, cwd: b.work }).then(() => 'ok', error => `error:${error.code ?? error.message}`)
      await sleep(800)
      lab.setLink(`${lab.prefix}tail1-br`, true)
      lab.setLink(`${lab.prefix}tail2-br`, true)
      await sleep(200)
      lab.setLink(`${lab.prefix}tail1-br`, false)
      lab.setLink(`${lab.prefix}tail2-br`, false)
      const execResult2 = await execPromise2
      await sleep(4000)
      const markerText2 = existsSync(marker2) ? readFileSync(marker2, 'utf8') : ''
      const starts2 = (markerText2.match(/start/g) ?? []).length
      const dones2 = (markerText2.match(/done/g) ?? []).length
      record('4', 'running command is not sent twice when second range drops', starts2 === 1 && dones2 === 1, `result=${execResult2} marker=${JSON.stringify(markerText2)}`)
      lab.setLink(`${lab.prefix}tail1-br`, true)
      lab.setLink(`${lab.prefix}tail2-br`, true)
      } finally {
        for (const iface of [`${lab.prefix}lan1-br`, `${lab.prefix}lan2-br`, `${lab.prefix}tail1-br`, `${lab.prefix}tail2-br`]) lab.setLink(iface, true)
        controller.abort()
        await followTask
      }
    })

    // Scenario 5: protocol range mismatch (mixed-version worktree is run separately).
    await scenario('5', async () => {
      const pairA = lab.readPair(a, b.identity.deviceId)
      const alias = pairA.remoteAlias
      const pairForSkew = lab.readPair(a, b.identity.deviceId)
      const makeSkewClient = (protocol) => lab.client(a, b, {
        fetch: async (url, init) => {
          if (typeof init?.body === 'string' && String(url).endsWith('/api/peer/handshake')) {
            const aad = requestAad('POST', '/api/peer/handshake', a.identity.deviceId)
            const envelope = JSON.parse(init.body)
            const plaintext = open(pairForSkew.sealKey, envelope, aad)
            const body = JSON.parse(plaintext.toString('utf8'))
            const request = body.envelope?.payload?.args?.request
            if (request !== undefined) {
              request.protocolVersion = protocol
              request.minProtocolVersion = protocol
              request.maxProtocolVersion = protocol
            }
            const resealed = seal(pairForSkew.sealKey, JSON.stringify(body), aad)
            init = { ...init, body: JSON.stringify(resealed) }
            if (process.env.DSH_DEBUG_SKEW === '1') console.log('DEBUG skew sealed', protocol, String(url))
          }
          const response = await fetch(url, init)
          if (process.env.DSH_DEBUG_SKEW === '1') console.log('DEBUG skew response', protocol, response.status)
          return response
        },
      })
      let tooNew
      try { await makeSkewClient(9).handshake() } catch (error) { tooNew = error }
      record('5', 'non-overlapping range names the host to update', tooNew?.code === 'peer/version-skew' && /Update beta/u.test(tooNew.message), `${tooNew?.code}: ${tooNew?.message}`)
      let tooOld
      try { await makeSkewClient(0).handshake() } catch (error) { tooOld = error }
      record('5', 'non-overlapping range names the caller to update', tooOld?.code === 'peer/version-skew' && tooOld.message.includes(a.identity.deviceId), `${tooOld?.code}: ${tooOld?.message}`)
      const after = await lab.client(a, b).handshake()
      record('5', 'pairing survives a protocol mismatch', after.hostDevice === 'beta', 'normal handshake works again')
    })

    // Scenario 6: key reset, offline removal, re-pair, wipe and re-pair.
    await scenario('6', async () => {
      // Key reset on B: delete B's identity keys, keep pair files. Recreate
      // the identity under the same display name so the device keeps its name.
      const oldBId = b.identity.deviceId
      await lab.stop(b)
      rmSync(join(b.dshHome, 'connections', 'identity.json'), { force: true })
      ensureIdentity(join(b.dshHome, 'connections', 'identity.json'), 'beta')
      await lab.boot(b)
      let resetResult
      try {
        const hs = await lab.client(a, b).handshake()
        resetResult = `still works: ${hs.hostDevice}`
      } catch (error) {
        resetResult = `refused: ${error.code ?? error.message}`
      }
      record('6', 'key reset on B requires a new pairing', resetResult.startsWith('refused'), resetResult)
      // Removal on A while B is offline, then B comes back.
      await lab.stop(b)
      const removed = await lab.rpc(a, 'connections.pairs', 'remove', { deviceId: oldBId })
      record('6', 'remove on A while B offline succeeds locally', removed.removed === true, 'removal note queued')
      await lab.boot(b)
      lab.refreshIdentity(b)
      await waitFor(async () => {
        const list = await lab.pairList(b)
        return !list.pairs.some(p => p.deviceId === a.identity.deviceId)
      }, 50_000, 'B learns removal when it returns', 1000).catch(() => undefined)
      const bPairs = (await lab.pairList(b)).pairs
      record('6', 'B removes its stale pair after coming back', !bPairs.some(p => p.deviceId === a.identity.deviceId), `${bPairs.length} pair(s) left`)
      // Pair the same two devices again after removal.
      await lab.pair(a, b)
      const again = await lab.client(a, b).handshake()
      record('6', 'pairing the same devices again after removal works', again.hostDevice === 'beta', `hostDevice=${again.hostDevice}`)
      // Wipe B completely and pair again under the same name.
      await lab.stop(b)
      rmSync(join(b.dshHome, 'connections'), { recursive: true, force: true })
      ensureIdentity(join(b.dshHome, 'connections', 'identity.json'), 'beta')
      await lab.boot(b)
      lab.refreshIdentity(b)
      await lab.pair(a, b)
      const wiped = await lab.client(a, b).handshake()
      const aPairs = (await lab.pairList(a)).pairs
      record('6', 'wiping B and pairing again under the same name works', wiped.hostDevice === 'beta', `A pairs: ${aPairs.map(p => `${p.alias}:${p.deviceId.slice(0, 8)}`).join(',')}`)
    })

    // Scenario 7: three devices, two with the same display name.
    await scenario('7', async () => {
      const c = lab.addDevice('gamma', 3, { displayName: 'beta' })
      await lab.boot(c)
      await lab.pair(a, c)
      await lab.pair(b, c)
      const aPairs = (await lab.pairList(a)).pairs
      const aliases = aPairs.map(p => p.alias)
      record('7', 'three devices with duplicate display names get unique aliases', new Set(aliases).size === aliases.length && aliases.length >= 2, aliases.join(','))
      const hsAC = await lab.client(a, c).handshake()
      const hsBC = await lab.client(b, c).handshake()
      const hsCA = await lab.client(c, a).handshake()
      record('7', 'all three devices call each other', hsAC.hostDevice === 'beta' && hsBC.hostDevice === 'beta' && hsCA.hostDevice === 'alpha', 'A<->C and B<->C')
    })

    // Scenario 8: old data with a loopback-only pairing.
    await scenario('8', async () => {
      const d = lab.addDevice('delta', 4, { displayName: 'delta' })
      const e = lab.addDevice('epsilon', 5, { displayName: 'epsilon' })
      await lab.boot(d)
      await lab.boot(e)
      await lab.pair(d, e)
      await lab.stop(d)
      await lab.stop(e)
      // Replace D's pair file with the old format carrying only loopback:3080.
      const dPairPath = lab.pairFile(d, e.identity.deviceId)
      const oldDoc = parseYaml(readFileSync(dPairPath, 'utf8'))
      oldDoc.pairings[0].endpoint = 'http://127.0.0.1:3080'
      oldDoc.pairings[0].endpoints = [{ url: 'http://127.0.0.1:3080', kind: 'loopback' }]
      writeFileSync(dPairPath, stringifyYaml(oldDoc), { mode: 0o600 })
      // Also seed the old meta endpoint list in invites.json.
      const invitesPath = join(d.dshHome, 'connections', 'invites.json')
      if (existsSync(invitesPath)) {
        const invites = JSON.parse(readFileSync(invitesPath, 'utf8'))
        const meta = invites.meta?.[e.identity.deviceId]
        if (meta !== undefined) {
          meta.endpoints = [{ url: 'http://127.0.0.1:3080', kind: 'loopback' }]
          writeFileSync(invitesPath, JSON.stringify(invites, null, 2), { mode: 0o600 })
        }
      }
      await lab.boot(d)
      await lab.boot(e)
      const list = await lab.pairList(d)
      const pair = list.pairs.find(p => p.deviceId === e.identity.deviceId)
      const endpoints = pair?.endpoints?.map(entry => entry.url) ?? []
      record('8', 'loopback is not stored as a remote device address', !endpoints.some(url => url.includes('127.0.0.1')), JSON.stringify(endpoints))
      let callResult
      try {
        const stored = pair?.endpoints?.map(entry => entry.url) ?? []
        if (stored.length === 0) {
          callResult = 'refused: no usable endpoint (pairing needed)'
        } else {
          const hs = await lab.client(d, e, { endpoints: stored }).handshake()
          callResult = `works: ${hs.hostDevice}`
        }
      } catch (error) {
        callResult = `refused: ${error.code ?? error.message}`
      }
      record('8', 'old loopback-only pairing does not call itself and says pairing is needed', callResult.startsWith('refused'), callResult)
    })

    // Scenario 9: remote switch off on B, including a forged Host header.
    await scenario('9', async () => {
      const view = await lab.rpcRaw(b, 'settings', 'describeNamespace', { ns: 'connections' })
      await lab.rpcRaw(b, 'settings', 'mutate', {
        ns: 'connections',
        ops: [{ op: 'set', path: ['remote', 'enabled'], value: false }],
        expectedRevision: view?.revision,
      })
      const pairA = lab.readPair(a, b.identity.deviceId)
      const alias = pairA.remoteAlias
      let offError
      try {
        await lab.client(a, b).handshake()
      } catch (error) { offError = error }
      record('9', 'remote off refuses a sealed peer call', offError?.code === 'peer/remote-off' || offError?.code === 'peer/target-unreachable', `${offError?.code}: ${offError?.message}`)
      let execError
      try {
        await lab.client(a, b).invokeNamespace('peer.exec', 'exec', { alias, command: 'printf nope', cwd: b.work })
      } catch (error) { execError = error }
      record('9', 'remote off refuses exec', execError?.code === 'peer/remote-off' || execError?.code === 'peer/target-unreachable', `${execError?.code}: ${execError?.message}`)
      // Forged Host: localhost from a remote socket must not bypass the gate.
      // With the LAN listener closed the request is refused at the transport;
      // the gate's 403 peer/remote-off response is covered by the unit test.
      let forgedStatus = 'connection-refused'
      let forgedCode = ''
      try {
        const forged = await fetch(`http://${b.lan}:${String(b.port)}/api/peer/handshake`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', host: 'localhost' },
          body: JSON.stringify({ type: 'client-request', rpcId: 'forged', method: 'peer/handshake', payload: { args: { request: {} } } }),
        })
        forgedStatus = `HTTP ${forged.status}`
        const forgedBody = await forged.json().catch(() => ({}))
        forgedCode = forgedBody.code ?? ''
      } catch (error) {
        forgedStatus = `refused: ${error.cause?.code ?? error.message}`
      }
      record('9', 'forged Host: localhost does not bypass remote off', forgedStatus === 'connection-refused' || forgedStatus.startsWith('refused') || (forgedStatus === 'HTTP 403' && forgedCode === 'peer/remote-off'), `${forgedStatus} ${forgedCode}`)
      lab.setProfileRemote(b, true)
      await lab.restart(b)
      const back = await lab.client(a, b).handshake()
      record('9', 'remote on again restores calls without re-pairing', back.hostDevice === 'beta', 'handshake works after restart')
    })

    // Scenario 11: native-exec approvals through the real peerApprovals RPC.
    await scenario('11', async () => {
      await runApprovalScenarios(lab, a, b)
    })

    // Scenario 12: session asks routed to the requesting agent and all owner devices.
    await scenario('12', async () => {
      await runSessionApprovalScenarios(lab, a, b)
    })

    // Scenario 6-online: removing a device while the other side is online must
    // remove it there too, through the sealed revoke, without waiting for a
    // probe cycle or a restart.
    await scenario('6-online', async () => {
      const before = (await lab.pairList(b)).pairs.some(p => p.deviceId === a.identity.deviceId)
      record('6-online', 'B lists A before removal', before, 'paired')
      const startedAt = Date.now()
      const removed = await lab.rpc(a, 'connections.pairs', 'remove', { deviceId: b.identity.deviceId })
      record('6-online', 'remove on A succeeds locally', removed.removed === true, 'removed')
      let elapsed = -1
      try {
        await waitFor(async () => {
          const list = await lab.pairList(b)
          return !list.pairs.some(p => p.deviceId === a.identity.deviceId)
        }, 10_000, 'B drops A after online removal', 250)
        elapsed = Date.now() - startedAt
      } catch { /* recorded below */ }
      const bPairs = (await lab.pairList(b)).pairs
      record('6-online', 'B removes A within 10 s of online removal', !bPairs.some(p => p.deviceId === a.identity.deviceId), `elapsed=${String(elapsed)}ms pairs=${bPairs.length}`)
      const invites = JSON.parse(readFileSync(join(a.dshHome, 'connections', 'invites.json'), 'utf8'))
      record('6-online', 'A clears its removal note after the revoke is acknowledged', invites.removed?.[b.identity.deviceId] === undefined, JSON.stringify(Object.keys(invites.removed ?? {})))
      await lab.pair(a, b)
    })

  } finally {
    await lab.cleanup()
  }
  const failed = results.filter(r => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
