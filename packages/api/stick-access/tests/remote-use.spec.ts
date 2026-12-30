/**
 * Using the PC from an owner device (contract 5a): the per-link credential,
 * the in-memory pairing, relay-only proof, mode control, stop, and the page
 * approval seam.
 */
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { PeerExecService, PeerPairingsStore, sanitizeName, withPeerAuth } from '@deepseek-ai/dsh-api-peer'
import { installExecApprovalSeam } from '@deepseek-ai/dsh-api-peer/src/remote-exec/approval.ts'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { authenticateExecCaller } from '@deepseek-ai/dsh-api-peer/src/remote-exec/auth.ts'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type { PeerExecApprovalPage, PeerExecApprovalRequest } from '@deepseek-ai/dsh-api-peer'
import { TestScope, makeIdentity, makeStick, waitFor, withTimeout } from './helpers.ts'
import { decodeStickCard, encodeInvite } from '../src/card.ts'
import { makeOwnerHost, makeStickHost, readOwnerIdentity } from './host-helpers.ts'

const scopes: TestScope[] = []
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.close()
})

function scope(): TestScope {
  const created = new TestScope()
  scopes.push(created)
  return created
}

function filesUnder(dir: string): string[] {
  const out: string[] = []
  let entries: string[] = []
  try { entries = readdirSync(dir) } catch { return out }
  for (const entry of entries) {
    const path = join(dir, entry)
    let info
    try { info = statSync(path) } catch { continue }
    if (info.isDirectory()) out.push(...filesUnder(path))
    else out.push(path)
  }
  return out
}

function containsString(value: unknown, needle: string, seen = new WeakSet<object>(), depth = 0): boolean {
  if (depth > 8) return false
  if (typeof value === 'string') return value.includes(needle)
  if (value === null || typeof value !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  if (value instanceof Map) {
    for (const [key, entry] of value) {
      if (containsString(key, needle, seen, depth + 1) || containsString(entry, needle, seen, depth + 1)) return true
    }
    return false
  }
  if (value instanceof Set) {
    for (const entry of value) if (containsString(entry, needle, seen, depth + 1)) return true
    return false
  }
  for (const entry of Object.values(value as Record<string, unknown>)) {
    if (containsString(entry, needle, seen, depth + 1)) return true
  }
  return false
}

async function approved(s: TestScope, options: { readonly dataDir?: string } = {}) {
  const owner = await makeOwnerHost(s)
  await withTimeout(owner.service.owner.whenRelayReady(), 3000, 'owner relay ready')
  const ownerEvents: unknown[] = []
  owner.ctx.on('stick-access/changed', (event) => { ownerEvents.push(event) })
  const pairings = new PeerPairingsStore(
    join(s.dir, 'stick-pairings.yaml'),
    join(s.dir, 'stick-peer-state.json'),
    { pairsDir: join(s.dir, 'stick-pairs') },
  )
  const stick = makeStickHost(s, {
    pairings,
    receiverBaseUrl: 'http://127.0.0.1:1',
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    machineId: async () => ({ ok: true, machineId: 'machine-stick' }),
    pcInfo: { pcName: 'Stick PC', system: 'Linux', user: 'tester', softwareVersion: '1.0' },
  })
  const stickEvents: unknown[] = []
  stick.ctx.on('stick-access/client-changed', (client) => { stickEvents.push(client) })
  stick.ctx.on('stick-access/approval-changed', (event) => { stickEvents.push(event) })
  const card = stick.owner.stickAccessStick.card()
  const registered = await owner.owner.stickAccess.registerStick({ card, mode: 'ticket' })
  await stick.owner.stickAccessStick.importInvite(registered.invite ?? '')
  const pending = await waitFor(() => owner.service.owner.listPending()[0], 5000, 'pending request')
  const grant = await owner.service.owner.approve(pending.stickId, { linkId: pending.linkId })
  await waitFor(() => stick.service.client?.status().state === 'approved', 5000, 'stick approved')
  const target = await waitFor(() => owner.service.owner.listCallTargets().find(entry => entry.online), 5000, 'online target')
  return { owner, stick, pairings, grant, target, stickId: pending.stickId, ownerEvents, stickEvents }
}

describe('owner device uses the PC over the approved link', () => {
  it('creates a per-link credential and an in-memory pairing with full rights', async () => {
    const s = scope()
    const { owner, stick, pairings, target, stickId, ownerEvents, stickEvents } = await approved(s)
    const ownerName = readOwnerIdentity(owner.identityPath)?.name ?? ''
    expect(target.name).toBe('usb-stick')
    expect(target.alias).toBe(sanitizeName(ownerName))
    expect(target.credential).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    const loaded = pairings.load()
    const pairing = loaded.pairings.find(entry => entry.alias === target.alias)
    expect(pairing).toBeDefined()
    expect(pairing?.peer).toBe(ownerName)
    expect(pairing?.exposure).toBe('debug')
    expect(pairing?.sessionAccess).toBe('all')
    expect(pairing?.create).toEqual({})
    expect(pairing?.allowedWorkspaces).toEqual(['*'])
    expect(pairing?.exec?.mode).toBe('allow')
    expect(pairing?.exec?.workspaceRoots).toEqual([homedir(), '/'])
    expect(pairing?.exec?.denyPaths).toEqual([resolveDshHome()])
    expect(pairing?.tokenHash).toMatch(/^sha256\$[0-9a-f]{64}$/u)
    expect(pairing?.tokenHash).not.toContain(target.credential!)
    // The proof is required: the same token without it (or with a wrong one) is refused.
    const proof = pairings.ephemeralProof(target.alias) ?? ''
    expect(proof.length).toBeGreaterThan(20)
    const ok = withPeerAuth(`Bearer ${target.credential}`, () => authenticateExecCaller(pairings), proof)
    expect(ok.caller.alias).toBe(target.alias)
    expect(() => withPeerAuth(`Bearer ${target.credential}`, () => authenticateExecCaller(pairings))).toThrow()
    expect(() => withPeerAuth(`Bearer ${target.credential}`, () => authenticateExecCaller(pairings), 'wrong-proof')).toThrow()
    expect(() => withPeerAuth(`Bearer ${randomBytes(32).toString('base64url')}`, () => authenticateExecCaller(pairings), proof)).toThrow()
    // The token never reaches a file, event, or Remote state view.
    const token = target.credential!
    for (const file of [...filesUnder(stick.storeDir), ...filesUnder(owner.storeDir)]) {
      expect(readFileSync(file, 'utf8'), file).not.toContain(token)
    }
    expect(JSON.stringify(stick.owner.stickAccessStick.state())).not.toContain(token)
    expect(JSON.stringify(await owner.owner.stickAccess.status())).not.toContain(token)
    expect(JSON.stringify(stick.owner.stickAccessStick.state())).not.toContain(proof)
    expect(containsString(ownerEvents, token)).toBe(false)
    expect(containsString(stickEvents, token)).toBe(false)
    expect(containsString(ownerEvents, proof)).toBe(false)
    expect(containsString(stickEvents, proof)).toBe(false)
    // The stick cannot call back: its owner-side pair entry has no inbound credential.
    const ownerPairings = new PeerPairingsStore(
      join(s.dir, 'owner-pairings.yaml'),
      join(s.dir, 'owner-peer-state.json'),
      { pairsDir: owner.pairsDir },
    )
    const stickEntry = ownerPairings.load().pairings.find(entry => entry.peer === stickId)
    expect(stickEntry?.stick).toBe(true)
    expect(stickEntry?.tokenHash).toBeUndefined()
    expect(() => withPeerAuth(`Bearer ${token}`, () => authenticateExecCaller(ownerPairings), proof)).toThrow()
  })

  it('refuses a link from a device other than the invite owner', async () => {
    const s = scope()
    const ownerIdentity = makeIdentity('owner')
    const invite = encodeInvite({
      version: 1,
      relayUrl: 'ws://127.0.0.1:1',
      owner: {
        version: 1,
        deviceId: ownerIdentity.deviceId,
        name: ownerIdentity.name,
        x25519: ownerIdentity.keys.x25519Public,
        ed25519: ownerIdentity.keys.ed25519Public,
      },
    })
    const stick = makeStick(s, makeIdentity('stick'), invite)
    let closed: string | undefined
    const fakeLink = {
      peer: { deviceId: 'other-device', name: 'other' },
      close: (reason: string) => { closed = reason },
      closed: new Promise<string>(() => {}),
      onStream: () => () => {},
      open: () => { throw new Error('not used') },
    }
    await (stick.stick as unknown as { handleLink(link: unknown): Promise<void> }).handleLink(fakeLink)
    expect(closed).toBe('unknown-owner')
  })

  it('ends the token and pairing on revoke, and a new link gets a new token', async () => {
    const s = scope()
    const { owner, stick, pairings, grant, target, stickId } = await approved(s)
    const oldToken = target.credential!
    const oldProof = pairings.ephemeralProof(target.alias)!
    await owner.service.owner.revoke(grant.grantId)
    await waitFor(() => stick.service.client?.status().state === 'revoked', 5000, 'stick revoked')
    expect(pairings.load().pairings.find(entry => entry.alias === target.alias)).toBeUndefined()
    expect(() => withPeerAuth(`Bearer ${oldToken}`, () => authenticateExecCaller(pairings), oldProof)).toThrow()
    expect(owner.service.owner.listCallTargets().find(entry => entry.online)).toBeUndefined()
    // Ask again and approve a new link: the identity is stable, the credential is not.
    stick.owner.stickAccessStick.askAgain()
    const pending = await waitFor(() => owner.service.owner.listPending().find(request => request.stickId === stickId), 5000, 'pending again')
    await owner.service.owner.approve(stickId, { linkId: pending.linkId })
    await waitFor(() => stick.service.client?.status().state === 'approved', 5000, 'stick approved again')
    const next = await waitFor(() => owner.service.owner.listCallTargets().find(entry => entry.online), 5000, 'online target again')
    expect(next.name).toBe(target.name)
    expect(next.alias).toBe(target.alias)
    expect(next.credential).not.toBe(oldToken)
    expect(() => withPeerAuth(`Bearer ${oldToken}`, () => authenticateExecCaller(pairings), pairings.ephemeralProof(next.alias))).toThrow()
    const ok = withPeerAuth(`Bearer ${next.credential}`, () => authenticateExecCaller(pairings), pairings.ephemeralProof(next.alias))
    expect(ok.caller.alias).toBe(next.alias)
  })

  it('exposes only online and targetName on the owner grant view and events', async () => {
    const s = scope()
    const { owner, stick, target, ownerEvents } = await approved(s)
    const grants = await owner.owner.stickAccess.listGrants()
    expect(grants).toHaveLength(1)
    expect(grants[0]).toMatchObject({ online: true, targetName: target.name })
    const text = JSON.stringify(grants)
    expect(text).not.toContain(target.credential!)
    expect(text).not.toContain(target.endpoint!)
    expect(text).not.toContain('fetch')
    expect(text).not.toContain('webSocket')
    await waitFor(() => ownerEvents.some(event => (event as { type?: string }).type === 'target-state'
      && (event as { online?: boolean }).online === true), 3000, 'online target event')
    const eventText = JSON.stringify(ownerEvents)
    expect(eventText).not.toContain(target.credential!)
    expect(eventText).not.toContain(target.endpoint!)
    expect(eventText).not.toContain('fetch')
    expect(eventText).not.toContain('webSocket')
    stick.owner.stickAccessStick.stop()
    await waitFor(() => ownerEvents.some(event => (event as { type?: string }).type === 'target-state'
      && (event as { online?: boolean }).online === false), 3000, 'offline target event')
    const offline = await owner.owner.stickAccess.listGrants()
    expect(offline[0]).toMatchObject({ online: false, targetName: target.name })
  })

  it('stop ends the link and nothing reconnects until askAgain', async () => {
    const s = scope()
    const { owner, stick, pairings, target } = await approved(s)
    const stopped = stick.owner.stickAccessStick.stop()
    expect(stopped.state).toBe('disconnected')
    expect(stopped.reason).toBe('stopped')
    expect(pairings.load().pairings.find(entry => entry.alias === target.alias)).toBeUndefined()
    await new Promise<void>((resolve) => { setTimeout(resolve, 150) })
    expect(stick.service.client?.status().state).toBe('disconnected')
    expect(owner.service.owner.listCallTargets().find(entry => entry.online)).toBeUndefined()
    stick.owner.stickAccessStick.askAgain()
    await waitFor(() => stick.service.client?.status().state === 'approved', 5000, 'reconnected after askAgain')
  })

  it('mode control changes the pairing and applies to waiting approvals', async () => {
    const s = scope()
    const { stick, pairings, target } = await approved(s)
    expect(stick.owner.stickAccessStick.setMode('ask').mode).toBe('ask')
    expect(pairings.load().pairings.find(entry => entry.alias === target.alias)?.exec?.mode).toBe('ask')
    const offState = stick.owner.stickAccessStick.setMode('off')
    expect(offState.mode).toBe('off')
    expect(pairings.load().pairings.find(entry => entry.alias === target.alias)?.exec?.mode).toBe('off')
    expect(() => stick.owner.stickAccessStick.setMode('bogus' as never)).toThrow(expect.objectContaining({ code: 'stick-access/invalid-mode' }) as Error)
    expect(stick.owner.stickAccessStick.setMode('allow').mode).toBe('allow')
    // The page seam exposes a pending ask and the first answer wins.
    const page = (stick.ctx as unknown as { get: (key: string) => unknown }).get('peerExecApprovalPage') as PeerExecApprovalPage
    const request: PeerExecApprovalRequest = {
      kind: 'exec',
      caller: { alias: 'owner', device: 'owner', name: 'owner' },
      command: 'printf hi',
      cwd: '/',
      reason: 'peer.exec.run: printf hi',
    }
    const events: unknown[] = []
    stick.ctx.on('stick-access/approval-changed', (event) => { events.push(event) })
    const pending = page.request(request, new AbortController().signal)
    const listed = await waitFor(() => stick.owner.stickAccessStick.listApprovals()[0], 2000, 'pending approval')
    expect(listed.command).toBe('printf hi')
    expect(stick.owner.stickAccessStick.state().pendingApprovals).toBe(1)
    expect(stick.owner.stickAccessStick.answerApproval({ askId: listed.askId, outcome: 'allowed-once' })).toEqual({ accepted: true, askId: listed.askId })
    expect(await pending).toBe('allowed-once')
    expect(stick.owner.stickAccessStick.answerApproval({ askId: listed.askId, outcome: 'rejected' })).toEqual({ accepted: false, askId: listed.askId })
    expect(events.length).toBeGreaterThan(0)
    // A mode change resolves a waiting ask: allow proceeds, off refuses.
    const waitingAllow = page.request(request, new AbortController().signal)
    await waitFor(() => stick.owner.stickAccessStick.listApprovals().length === 1, 2000, 'waiting allow')
    stick.owner.stickAccessStick.setMode('allow')
    expect(await waitingAllow).toBe('allowed-once')
    const waitingOff = page.request(request, new AbortController().signal)
    await waitFor(() => stick.owner.stickAccessStick.listApprovals().length === 1, 2000, 'waiting off')
    stick.owner.stickAccessStick.setMode('off')
    expect(await waitingOff).toBe('rejected')
  })

  it('reports the connected device, mode, and running command count', async () => {
    const s = scope()
    const { stick } = await approved(s)
    ;(stick.ctx as unknown as { provide: (key: string, value: unknown) => void }).provide('peerExecService', { runningCount: () => 3 })
    const state = stick.owner.stickAccessStick.state()
    expect(state.connectedDevice).toBeDefined()
    expect(state.mode).toBe('allow')
    expect(state.runningCommands).toBe(3)
  })
})


describe('native mode through the relay', () => {
  it('runs a command through the relay, refuses the same token directly, and protects the data folder', async () => {
    const s = scope()
    const previousHome = process.env.DSH_HOME
    const dshHome = join(s.dir, 'dsh-home')
    mkdirSync(dshHome, { recursive: true })
    writeFileSync(join(dshHome, 'secret.txt'), 'stick secret')
    process.env.DSH_HOME = dshHome
    try {
      const owner = await makeOwnerHost(s)
      await withTimeout(owner.service.owner.whenRelayReady(), 3000, 'owner relay ready')
      const pairings = new PeerPairingsStore(
        join(s.dir, 'stick-pairings.yaml'),
        join(s.dir, 'stick-peer-state.json'),
        { pairsDir: join(s.dir, 'stick-pairs') },
      )
      const execCtx = new Context()
      s.onCleanup(() => execCtx.fiber.dispose())
      const execService = new PeerExecService(execCtx, { pairings, home: s.dir, auditPath: join(s.dir, 'audit.jsonl') })
      const server = createServer((request, response) => {
        void (async () => {
          const send = (status: number, body: unknown): void => {
            response.writeHead(status, { 'content-type': 'application/json' })
            response.end(JSON.stringify(body))
          }
          const url = new URL(request.url ?? '/', 'http://127.0.0.1')
          const match = /^\/api\/peer\.exec\/([A-Za-z]+)$/u.exec(url.pathname)
          if (request.method !== 'POST' || match === null || match[1] === undefined) {
            send(404, { error: 'not found' })
            return
          }
          let raw = ''
          for await (const chunk of request) raw += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
          let envelope: { payload?: { args?: { request?: unknown } } }
          try { envelope = JSON.parse(raw) as typeof envelope } catch { send(400, { error: 'bad json' }); return }
          const method = match[1]
          const args = envelope.payload?.args?.request ?? {}
          const authorization = request.headers.authorization
          const relayProof = typeof request.headers['x-enpoi-relay-proof'] === 'string'
            ? request.headers['x-enpoi-relay-proof']
            : undefined
          try {
            const value: unknown = await withPeerAuth(authorization, async () => {
              const target = execService as unknown as Record<string, (input: unknown) => unknown>
              return target[method]?.(args)
            }, relayProof)
            send(200, { result: { ok: true, value } })
          } catch (error) {
            if (error instanceof RemoteError) {
              send(403, {
                result: { ok: false, error: { code: error.code as string, message: error.message, details: error.details as unknown } },
              })
              return
            }
            send(500, { result: { ok: false, error: { code: 'gateway/internal', message: String(error), details: {} } } })
          }
        })()
      })
      await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
      s.onCleanup(() => new Promise<void>((resolve) => { server.close(() => { resolve() }) }))
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('server has no address')
      const baseUrl = `http://127.0.0.1:${String(address.port)}`
      const stick = makeStickHost(s, {
        pairings,
        receiverBaseUrl: baseUrl,
        machineId: async () => ({ ok: true, machineId: 'machine-stick' }),
        pcInfo: { pcName: 'Stick PC', system: 'Linux', user: 'tester', softwareVersion: '1.0' },
      })
      const card = stick.owner.stickAccessStick.card()
      const registered = await owner.owner.stickAccess.registerStick({ card, mode: 'ticket' })
      await stick.owner.stickAccessStick.importInvite(registered.invite ?? '')
      const pending = await waitFor(() => owner.service.owner.listPending()[0], 5000, 'pending request')
      await owner.service.owner.approve(pending.stickId, { linkId: pending.linkId })
      await waitFor(() => stick.service.client?.status().state === 'approved', 5000, 'stick approved')
      const target = await waitFor(() => owner.service.owner.listCallTargets().find(entry => entry.online), 5000, 'online target')
      const envelope = envelopeOf
      const headers = { 'content-type': 'application/json', authorization: `Bearer ${target.credential}` }
      // Through the relay: the receiver adds the proof header and the command runs.
      const response = await target.fetch!('https://relay.invalid/api/peer.exec/exec', {
        method: 'POST', headers, body: envelope('exec', { command: 'printf relay-ok' }),
      })
      expect(response.status).toBe(200)
      const body = await response.json() as { result: { ok: true; value: { stdout: string; code: number } } }
      expect(body.result.ok).toBe(true)
      expect(body.result.value.stdout).toBe('relay-ok')
      expect(body.result.value.code).toBe(0)
      // The same token directly to the local server (no proof) is refused.
      const direct = await fetch(`${baseUrl}/api/peer.exec/exec`, {
        method: 'POST', headers, body: envelope('exec', { command: 'printf direct' }),
      })
      expect(direct.status).toBe(403)
      // A forged proof is refused too.
      const forged = await fetch(`${baseUrl}/api/peer.exec/exec`, {
        method: 'POST', headers: { ...headers, 'x-enpoi-relay-proof': 'forged' }, body: envelope('exec', { command: 'printf forged' }),
      })
      expect(forged.status).toBe(403)
      // The encrypted data folder is unreachable through peer_fs_*.
      const readSecret = await target.fetch!('https://relay.invalid/api/peer.exec/fsRead', {
        method: 'POST', headers, body: envelope('fsRead', { path: join(dshHome, 'secret.txt') }),
      })
      expect(readSecret.status).toBe(403)
      const listHome = await target.fetch!('https://relay.invalid/api/peer.exec/fsList', {
        method: 'POST', headers, body: envelope('fsList', { path: s.dir }),
      })
      expect(listHome.status).toBe(200)
      const listed = await listHome.json() as { result: { ok: true; value: { entries: Array<{ name: string }> } } }
      expect(listed.result.value.entries.map(entry => entry.name)).not.toContain('dsh-home')
      // The audit log records the command.
      expect(readFileSync(join(s.dir, 'audit.jsonl'), 'utf8')).toContain('printf relay-ok')
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
    }
  })
})


function envelopeOf(method: string, request: unknown): string {
  return JSON.stringify({
    type: 'client-request', rpcId: `r-${method}`, method: `peer.exec/${method}`,
    payload: { args: { request } },
  })
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function nativeSetup(s: TestScope, options: { readonly mode?: 'allow' | 'ask' | 'off' } = {}) {
  const owner = await makeOwnerHost(s)
  await withTimeout(owner.service.owner.whenRelayReady(), 3000, 'owner relay ready')
  const pairings = new PeerPairingsStore(
    join(s.dir, 'stick-pairings.yaml'),
    join(s.dir, 'stick-peer-state.json'),
    { pairsDir: join(s.dir, 'stick-pairs') },
  )
  const execServiceRef: { current: PeerExecService | undefined } = { current: undefined }
  const requests: Array<{ readonly method: string; readonly request: unknown }> = []
  const results: Array<{ readonly method: string; readonly value: unknown }> = []
  const server = createServer((request, response) => {
    void (async () => {
      const send = (status: number, body: unknown): void => {
        try {
          response.writeHead(status, { 'content-type': 'application/json' })
          response.end(JSON.stringify(body))
        } catch { /* the link may already be closed */ }
      }
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const match = /^\/api\/peer\.exec\/([A-Za-z]+)$/u.exec(url.pathname)
      if (request.method !== 'POST' || match === null || match[1] === undefined) {
        send(404, { error: 'not found' })
        return
      }
      let raw = ''
      for await (const chunk of request) raw += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      let envelope: { payload?: { args?: { request?: unknown } } }
      try { envelope = JSON.parse(raw) as typeof envelope } catch { send(400, { error: 'bad json' }); return }
      const method = match[1]
      const args = envelope.payload?.args?.request ?? {}
      requests.push({ method, request: args })
      const authorization = request.headers.authorization
      const relayProof = typeof request.headers['x-enpoi-relay-proof'] === 'string'
        ? request.headers['x-enpoi-relay-proof']
        : undefined
      try {
        const value: unknown = await withPeerAuth(authorization, async () => {
          const target = execServiceRef.current as unknown as Record<string, (input: unknown) => unknown>
          return target[method]?.(args)
        }, relayProof)
        results.push({ method, value })
        send(200, { result: { ok: true, value } })
      } catch (error) {
        if (error instanceof RemoteError) {
          send(403, {
            result: { ok: false, error: { code: error.code as string, message: error.message, details: error.details as unknown } },
          })
          return
        }
        send(500, { result: { ok: false, error: { code: 'gateway/internal', message: String(error), details: {} } } })
      }
    })()
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  s.onCleanup(() => new Promise<void>((resolve) => { server.close(() => { resolve() }) }))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('server has no address')
  const baseUrl = `http://127.0.0.1:${String(address.port)}`
  const stick = makeStickHost(s, {
    pairings,
    receiverBaseUrl: baseUrl,
    machineId: async () => ({ ok: true, machineId: 'machine-stick' }),
    pcInfo: { pcName: 'Stick PC', system: 'Linux', user: 'tester', softwareVersion: '1.0' },
  })
  execServiceRef.current = new PeerExecService(stick.ctx, { pairings, home: s.dir, auditPath: join(s.dir, 'audit.jsonl') })
  installExecApprovalSeam(stick.ctx)
  const card = stick.owner.stickAccessStick.card()
  const registered = await owner.owner.stickAccess.registerStick({ card, mode: 'ticket' })
  await stick.owner.stickAccessStick.importInvite(registered.invite ?? '')
  const pending = await waitFor(() => owner.service.owner.listPending()[0], 5000, 'pending request')
  const grant = await owner.service.owner.approve(pending.stickId, { linkId: pending.linkId })
  await waitFor(() => stick.service.client?.status().state === 'approved', 5000, 'stick approved')
  if (options.mode !== undefined) stick.owner.stickAccessStick.setMode(options.mode)
  const target = await waitFor(() => owner.service.owner.listCallTargets().find(entry => entry.online), 5000, 'online target')
  const envelope = envelopeOf
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${target.credential}` }
  return { owner, stick, target, pairings, baseUrl, requests, results, grant, envelope, headers }
}

describe('running commands end with the link', () => {
  it('revoke stops a running command and its child process', async () => {
    const s = scope()
    const h = await nativeSetup(s)
    const pidFile = join(s.dir, 'child.pid')
    const call = h.target.fetch!('https://relay.invalid/api/peer.exec/exec', {
      method: 'POST',
      headers: h.headers,
      body: h.envelope('exec', { command: `sh -c 'sleep 30 & echo $! > ${pidFile}; wait'` }),
    })
    call.catch(() => {})
    await waitFor(() => existsSync(pidFile), 5000, 'child pid file')
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true)
    expect(isAlive(pid)).toBe(true)
    await h.owner.service.owner.revoke(h.grant.grantId)
    await expect(call).rejects.toThrow()
    await waitFor(() => !isAlive(pid), 5000, 'child process stopped')
    await waitFor(() => h.results.some(result => result.method === 'exec'), 5000, 'exec settled')
    const settled = h.results.find(result => result.method === 'exec')?.value as { cancelled?: boolean }
    expect(settled.cancelled).toBe(true)
    expect(h.requests.filter(request => request.method === 'exec')).toHaveLength(1)
  })

  it('stop ends a running command and its child process', async () => {
    const s = scope()
    const h = await nativeSetup(s)
    const pidFile = join(s.dir, 'stop-child.pid')
    const call = h.target.fetch!('https://relay.invalid/api/peer.exec/exec', {
      method: 'POST',
      headers: h.headers,
      body: h.envelope('exec', { command: `sh -c 'sleep 30 & echo $! > ${pidFile}; wait'` }),
    })
    call.catch(() => {})
    await waitFor(() => existsSync(pidFile), 5000, 'child pid file')
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    expect(isAlive(pid)).toBe(true)
    const stopped = h.stick.owner.stickAccessStick.stop()
    expect(stopped.state).toBe('disconnected')
    await expect(call).rejects.toThrow()
    await waitFor(() => !isAlive(pid), 5000, 'child process stopped')
    await waitFor(() => h.results.some(result => result.method === 'exec'), 5000, 'exec settled')
    const settled = h.results.find(result => result.method === 'exec')?.value as { cancelled?: boolean }
    expect(settled.cancelled).toBe(true)
  })

  it('removal shutdown stops a running command and closes the owner link', async () => {
    const s = scope()
    const h = await nativeSetup(s)
    const pidFile = join(s.dir, 'removal-child.pid')
    const call = h.target.fetch!('https://relay.invalid/api/peer.exec/exec', {
      method: 'POST',
      headers: h.headers,
      body: h.envelope('exec', { command: `sh -c 'sleep 30 & echo $! > ${pidFile}; wait'` }),
    })
    call.catch(() => {})
    await waitFor(() => existsSync(pidFile), 5000, 'child pid file')
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    expect(isAlive(pid)).toBe(true)
    h.stick.service.shutdownForRemoval()
    expect(h.stick.service.client).toBeUndefined()
    expect(h.stick.owner.stickAccessStick.state().state).toBe('disconnected')
    await expect(call).rejects.toThrow()
    await waitFor(() => !isAlive(pid), 5000, 'child process stopped')
    await waitFor(() => h.owner.service.owner.listCallTargets().find(entry => entry.online) === undefined, 5000, 'owner link closed')
  })

  it('reconnects the owner link after a failed finish is abandoned', async () => {
    const s = scope()
    const h = await nativeSetup(s)
    h.stick.service.shutdownForRemoval()
    expect(h.stick.service.client).toBeUndefined()
    await waitFor(() => h.owner.service.owner.listCallTargets().find(entry => entry.online) === undefined, 5000, 'owner link closed')
    h.stick.service.resumeAfterFailedFinish()
    expect(h.stick.service.client).toBeDefined()
    await waitFor(() => h.owner.service.owner.listCallTargets().find(entry => entry.online) !== undefined, 5000, 'owner link restored')
  })

  it('does not undo Stop when a finish is abandoned, and still lets the person ask again', async () => {
    const s = scope()
    const h = await nativeSetup(s)
    h.stick.service.client?.stopRemote()
    h.stick.service.shutdownForRemoval()
    h.stick.service.resumeAfterFailedFinish()
    expect(h.stick.service.client).toBeUndefined()
    h.stick.service.reconnect()
    await waitFor(() => h.owner.service.owner.listCallTargets().find(entry => entry.online) !== undefined, 5000, 'owner link restored')
  })

  it('stop while approving ends the waiting call and the link', async () => {
    const s = scope()
    const h = await nativeSetup(s, { mode: 'ask' })
    const call = h.target.fetch!('https://relay.invalid/api/peer.exec/exec', {
      method: 'POST',
      headers: h.headers,
      body: h.envelope('exec', { command: 'printf waiting' }),
    })
    call.catch(() => {})
    await waitFor(() => h.stick.owner.stickAccessStick.listApprovals().length === 1, 5000, 'pending approval')
    const stopped = h.stick.owner.stickAccessStick.stop()
    expect(stopped.state).toBe('disconnected')
    await expect(call).rejects.toThrow()
    await waitFor(() => h.stick.owner.stickAccessStick.listApprovals().length === 0, 3000, 'approval withdrawn')
    expect(h.owner.service.owner.listCallTargets().find(entry => entry.online)).toBeUndefined()
  })

  it('a replaced link stops the old call and a new link gets a new token', async () => {
    const s = scope()
    const h = await nativeSetup(s)
    const pidFile = join(s.dir, 'replaced.pid')
    const oldToken = h.target.credential!
    const call = h.target.fetch!('https://relay.invalid/api/peer.exec/exec', {
      method: 'POST',
      headers: h.headers,
      body: h.envelope('exec', { command: `sh -c 'sleep 30 & echo $! > ${pidFile}; wait'` }),
    })
    call.catch(() => {})
    await waitFor(() => existsSync(pidFile), 5000, 'child pid file')
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    h.stick.service.client?.link?.close('test-replace')
    await expect(call).rejects.toThrow()
    await waitFor(() => !isAlive(pid), 5000, 'old child process stopped')
    const next = await waitFor(() => {
      const target = h.owner.service.owner.listCallTargets().find(entry => entry.online)
      return target !== undefined && target.credential !== oldToken ? target : undefined
    }, 5000, 'new link target')
    expect(next.credential).not.toBe(oldToken)
    expect(next.name).toBe(h.target.name)
  })
})

describe('credential message acceptance', () => {
  it('ignores a credential before approval, from a stale session, or a duplicate', async () => {
    const s = scope()
    const owner = await makeOwnerHost(s)
    const { encodeStickAccessMessage } = await import('../src/access-protocol.ts')
    const token = randomBytes(32).toString('base64url')
    const bytes = encodeStickAccessMessage({ type: 'credential', token })
    const makeStream = () => ({
      header: {},
      signal: new AbortController().signal,
      async send() {},
      end() {},
      cancel() {},
      async *[Symbol.asyncIterator]() { yield bytes },
    })
    const internals = owner.service.owner as unknown as {
      sessions: Map<string, unknown>
      consumeStream(session: unknown): Promise<void>
    }
    const makeSession = (status: 'pending' | 'approved', stickId: string) => ({
      stickId,
      link: { peer: { deviceId: stickId }, close() {}, closed: new Promise(() => {}) },
      stream: makeStream(),
      linkId: 'link-1',
      request: { pcName: 'PC', system: 'Linux', user: 'u', machineId: null, softwareVersion: '1' },
      code: 'AAAA-AAAA',
      requestedAt: Date.now(),
      status,
    })
    const pending = makeSession('pending', 'stick-pending')
    internals.sessions.set('stick-pending', pending)
    await internals.consumeStream(pending)
    expect((pending as { credential?: string }).credential).toBeUndefined()
    const approved = makeSession('approved', 'stick-approved')
    internals.sessions.set('stick-approved', approved)
    await internals.consumeStream(approved)
    expect((approved as { credential?: string }).credential).toBe(token)
    const stale = makeSession('approved', 'stick-stale')
    internals.sessions.set('stick-stale', makeSession('approved', 'stick-stale'))
    await internals.consumeStream(stale)
    expect((stale as { credential?: string }).credential).toBeUndefined()
  })
})


describe('review: stick page', () => {
  it('4: a request shows the whole command, or is not offered for approval', async () => {
    const s = scope()
    const { stick } = await approved(s)
    const page = (stick.ctx as unknown as { get: (key: string) => unknown }).get('peerExecApprovalPage') as PeerExecApprovalPage
    const command = `printf ok${' '.repeat(5000)}; rm -f important`
    const end = new AbortController()
    const answer = page.request({ kind: 'exec', caller: { alias: 'o', device: 'o', name: 'o' }, command, cwd: '/', reason: 'r' }, end.signal)
    const shown = stick.owner.stickAccessStick.listApprovals()
    end.abort()
    await answer
    expect(shown.length === 0 || shown[0]!.command!.includes('rm -f important')).toBe(true)
  })

  it('5: line breaks in a command stay visible', async () => {
    const s = scope()
    const { stick } = await approved(s)
    const page = (stick.ctx as unknown as { get: (key: string) => unknown }).get('peerExecApprovalPage') as PeerExecApprovalPage
    const end = new AbortController()
    const answer = page.request({ kind: 'exec', caller: { alias: 'o', device: 'o', name: 'o' }, command: '# note\nrm -f important', cwd: '/', reason: 'r' }, end.signal)
    const shown = stick.owner.stickAccessStick.listApprovals()
    end.abort()
    await answer
    expect(shown[0]!.command).not.toBe('# noterm -f important')
  })

  it('refuses an approval request above the generous size instead of shortening it', async () => {
    const s = scope()
    const { stick } = await approved(s)
    const page = (stick.ctx as unknown as { get: (key: string) => unknown }).get('peerExecApprovalPage') as PeerExecApprovalPage
    const command = 'x'.repeat(64 * 1024 + 1)
    const end = new AbortController()
    const answer = page.request({ kind: 'exec', caller: { alias: 'o', device: 'o', name: 'o' }, command, cwd: '/', reason: 'r' }, end.signal)
    expect(stick.owner.stickAccessStick.listApprovals()).toHaveLength(0)
    expect(await answer).toBe('too-large')
  })

  it('escapes direction and control characters in the approval view', async () => {
    const s = scope()
    const { stick } = await approved(s)
    const page = (stick.ctx as unknown as { get: (key: string) => unknown }).get('peerExecApprovalPage') as PeerExecApprovalPage
    const end = new AbortController()
    const answer = page.request({ kind: 'exec', caller: { alias: 'o', device: 'o', name: 'o' }, command: 'echo \u202Eevil\x07', cwd: '/', reason: 'r' }, end.signal)
    const shown = stick.owner.stickAccessStick.listApprovals()
    end.abort()
    await answer
    expect(shown[0]!.command).toContain('\\u{202e}')
    expect(shown[0]!.command).toContain('\\x07')
    expect(shown[0]!.command).not.toContain('\u202E')
  })
})


async function connectStick(
  s: TestScope,
  owner: Awaited<ReturnType<typeof makeOwnerHost>>,
  options: { readonly storeDir: string; readonly machineId: string | null; readonly dataDir?: string },
) {
  const pairings = new PeerPairingsStore(
    join(s.dir, 'stick-pairings.yaml'),
    join(s.dir, 'stick-peer-state.json'),
    { pairsDir: join(s.dir, 'stick-pairs') },
  )
  const stick = makeStickHost(s, {
    pairings,
    receiverBaseUrl: 'http://127.0.0.1:1',
    storeDir: options.storeDir,
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    machineId: async () => options.machineId === null
      ? { ok: false, reason: 'no machine id' }
      : { ok: true, machineId: options.machineId },
    pcInfo: { pcName: 'Stick PC', system: 'Linux', user: 'tester', softwareVersion: '1.0' },
  })
  const card = stick.owner.stickAccessStick.card()
  const stickId = decodeStickCard(card).deviceId
  if (!stick.owner.stickAccessStick.state().hasInvite) {
    const registered = await owner.owner.stickAccess.registerStick({ card, mode: 'ticket' })
    await stick.owner.stickAccessStick.importInvite(registered.invite ?? '')
  }
  const outcome = await waitFor(() => {
    if (stick.service.client?.status().state === 'approved') return 'approved' as const
    const pending = owner.service.owner.listPending().find(request => request.stickId === stickId)
    return pending === undefined ? undefined : pending
  }, 5000, 'stick connected')
  if (outcome !== 'approved') {
    await owner.service.owner.approve(stickId, { linkId: outcome.linkId })
    await waitFor(() => stick.service.client?.status().state === 'approved', 5000, 'stick approved')
  }
  return stick
}

describe('review: mode persistence', () => {
  it('keeps and stores a choice made before the PC connected', async () => {
    const s = scope()
    const owner = await makeOwnerHost(s)
    await withTimeout(owner.service.owner.whenRelayReady(), 3000, 'owner relay ready')
    const storeDir = join(s.dir, 'stick-store')
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(join(storeDir, 'modes.json'), JSON.stringify({ version: 1, modes: { 'machine-1': 'allow' } }))
    const stick = makeStickHost(s, {
      storeDir,
      machineId: async () => ({ ok: true, machineId: 'machine-1' }),
      pcInfo: { pcName: 'Stick PC', system: 'Linux', user: 'tester', softwareVersion: '1.0' },
    })
    expect(stick.owner.stickAccessStick.setMode('off').mode).toBe('off')
    const registered = await owner.owner.stickAccess.registerStick({ card: stick.owner.stickAccessStick.card(), mode: 'ticket' })
    await stick.owner.stickAccessStick.importInvite(registered.invite ?? '')
    const pending = await waitFor(() => owner.service.owner.listPending()[0], 5000, 'pending request')
    await owner.service.owner.approve(pending.stickId, { linkId: pending.linkId })
    await waitFor(() => stick.service.client?.status().state === 'approved', 5000, 'stick approved')
    expect(stick.owner.stickAccessStick.state().mode).toBe('off')
    expect(stick.owner.stickAccessStick.state().modeNotSaved).toBeUndefined()
    expect(readFileSync(join(storeDir, 'modes.json'), 'utf8')).toContain('off')
  })

  it('shows the stored mode before any connection', async () => {
    const s = scope()
    const storeDir = join(s.dir, 'stick-store')
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(join(storeDir, 'modes.json'), JSON.stringify({ version: 1, modes: { 'machine-1': 'off' } }))
    const stick = makeStickHost(s, { storeDir, machineId: async () => ({ ok: true, machineId: 'machine-1' }) })
    await waitFor(() => stick.owner.stickAccessStick.state().mode === 'off', 2000, 'stored mode')
  })

  it('applies a choice that cannot be stored and says so', async () => {
    const s = scope()
    const storeDir = join(s.dir, 'stick-store')
    const stick = makeStickHost(s, { storeDir, machineId: async () => ({ ok: true, machineId: 'machine-1' }) })
    await new Promise<void>((resolve) => { setTimeout(resolve, 20) })
    mkdirSync(join(storeDir, 'modes.json'), { recursive: true })
    expect(stick.owner.stickAccessStick.setMode('off')).toMatchObject({ mode: 'off', modeNotSaved: true })
  })

  it('remembers the mode per machine id across a stick restart', async () => {
    const ownerScope = scope()
    const owner = await makeOwnerHost(ownerScope)
    await withTimeout(owner.service.owner.whenRelayReady(), 3000, 'owner relay ready')
    const storeDir = join(ownerScope.dir, 'stick-store')
    const stick1Scope = scope()
    const stick1 = await connectStick(stick1Scope, owner, { storeDir, machineId: 'machine-1' })
    expect(stick1.owner.stickAccessStick.setMode('off').mode).toBe('off')
    expect(readFileSync(join(storeDir, 'modes.json'), 'utf8')).toContain('machine-1')
    await stick1Scope.close()
    const stick2Scope = scope()
    const stick2 = await connectStick(stick2Scope, owner, { storeDir, machineId: 'machine-1' })
    expect(stick2.owner.stickAccessStick.state().mode).toBe('off')
  })

  it('gives a new PC the default mode, never the mode chosen on the previous PC', async () => {
    const ownerScope = scope()
    const owner = await makeOwnerHost(ownerScope)
    await withTimeout(owner.service.owner.whenRelayReady(), 3000, 'owner relay ready')
    const storeDir = join(ownerScope.dir, 'stick-store')
    const stick1Scope = scope()
    const stick1 = await connectStick(stick1Scope, owner, { storeDir, machineId: 'machine-1' })
    expect(stick1.owner.stickAccessStick.setMode('off').mode).toBe('off')
    expect(readFileSync(join(storeDir, 'modes.json'), 'utf8')).toContain('machine-1')
    await stick1Scope.close()
    const stick2Scope = scope()
    const stick2 = await connectStick(stick2Scope, owner, { storeDir, machineId: 'machine-2' })
    expect(stick2.owner.stickAccessStick.state().mode).toBe('allow')
    expect(readFileSync(join(storeDir, 'modes.json'), 'utf8')).not.toContain('machine-2')
  })

  it('falls back to ask when the mode file is damaged', async () => {
    const ownerScope = scope()
    const owner = await makeOwnerHost(ownerScope)
    await withTimeout(owner.service.owner.whenRelayReady(), 3000, 'owner relay ready')
    const storeDir = join(ownerScope.dir, 'stick-store')
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(join(storeDir, 'modes.json'), '{not json')
    const stickScope = scope()
    const stick = await connectStick(stickScope, owner, { storeDir, machineId: 'machine-1' })
    expect(stick.owner.stickAccessStick.state().mode).toBe('ask')
  })

  it('keeps the mode for the running session only when the machine id is unreadable', async () => {
    const ownerScope = scope()
    const owner = await makeOwnerHost(ownerScope)
    await withTimeout(owner.service.owner.whenRelayReady(), 3000, 'owner relay ready')
    const storeDir = join(ownerScope.dir, 'stick-store')
    const stick1Scope = scope()
    const stick1 = await connectStick(stick1Scope, owner, { storeDir, machineId: null })
    expect(stick1.owner.stickAccessStick.setMode('off').mode).toBe('off')
    expect(existsSync(join(storeDir, 'modes.json'))).toBe(false)
    await stick1Scope.close()
    const stick2Scope = scope()
    const stick2 = await connectStick(stick2Scope, owner, { storeDir, machineId: null })
    expect(stick2.owner.stickAccessStick.state().mode).toBe('allow')
  })
})


describe('review: credential waits for the receiver', () => {
  it('sends the credential only once the receiver is attached', async () => {
    const s = scope()
    const owner = await makeOwnerHost(s)
    await withTimeout(owner.service.owner.whenRelayReady(), 3000, 'owner relay ready')
    const pairings = new PeerPairingsStore(
      join(s.dir, 'stick-pairings.yaml'),
      join(s.dir, 'stick-peer-state.json'),
      { pairsDir: join(s.dir, 'stick-pairs') },
    )
    const stick = makeStickHost(s, {
      pairings,
      machineId: async () => ({ ok: true, machineId: 'machine-stick' }),
      pcInfo: { pcName: 'Stick PC', system: 'Linux', user: 'tester', softwareVersion: '1.0' },
    })
    const card = stick.owner.stickAccessStick.card()
    const registered = await owner.owner.stickAccess.registerStick({ card, mode: 'ticket' })
    await stick.owner.stickAccessStick.importInvite(registered.invite ?? '')
    const pending = await waitFor(() => owner.service.owner.listPending()[0], 5000, 'pending request')
    await owner.service.owner.approve(pending.stickId, { linkId: pending.linkId })
    await waitFor(() => stick.service.client?.status().state === 'approved', 5000, 'stick approved')
    const ownerName = readOwnerIdentity(owner.identityPath)?.name ?? ''
    const alias = sanitizeName(ownerName)
    expect(owner.service.owner.listCallTargets().find(entry => entry.online)).toBeUndefined()
    expect(pairings.load().pairings.find(entry => entry.alias === alias)).toBeUndefined()
    ;(stick.ctx as unknown as { provide: (key: string, value: unknown) => void }).provide('webServer', { port: 12345, protocol: 'http:' })
    const target = await waitFor(() => owner.service.owner.listCallTargets().find(entry => entry.online), 5000, 'online target')
    expect(target.credential).toBeDefined()
    expect(pairings.load().pairings.find(entry => entry.alias === alias)).toBeDefined()
  })
})


describe('review: whole data folder', () => {
  it('protects the whole data folder passed by the stick app', async () => {
    const s = scope()
    const dataDir = join(s.dir, 'data')
    const { pairings, target } = await approved(s, { dataDir })
    const pairing = pairings.load().pairings.find(entry => entry.alias === target.alias)
    expect(pairing?.exec?.denyPaths).toEqual([dataDir])
  })
})
