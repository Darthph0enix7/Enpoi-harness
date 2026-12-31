import { connect, type Socket } from 'node:net'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ATTACH_RECORD,
  ATTACH_SOCKET,
  attachProof,
  findAttachRecord,
  findAttachRecords,
  newNonce,
  parseAttachRecord,
  verifyAttachProof,
  type AttachRecord,
} from '../src/attach-protocol.ts'
import { StickAttachServer } from '../src/attach-server.ts'
import { askWebOrTerminal } from '../src/web-or-terminal.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stick-attach-'))
  dirs.push(dir)
  return dir
}

function readLine(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const onData = (chunk: Buffer | string): void => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      socket.off('data', onData)
      socket.off('error', reject)
      resolve(buffer.slice(0, newline))
    }
    socket.on('data', onData)
    socket.once('error', reject)
  })
}

async function connectSocket(path: string): Promise<Socket> {
  return await new Promise<Socket>((resolve, reject) => {
    const socket = connect(path)
    socket.once('connect', () => { resolve(socket) })
    socket.once('error', reject)
  })
}

describe('attach protocol', () => {
  it('proves the data key without sending it', () => {
    const key = Buffer.alloc(32, 7)
    const nonce = newNonce()
    const proof = attachProof(key, nonce)
    expect(proof).toMatch(/^[0-9a-f]{64}$/u)
    expect(verifyAttachProof(key, nonce, proof)).toBe(true)
    expect(verifyAttachProof(Buffer.alloc(32, 8), nonce, proof)).toBe(false)
    expect(verifyAttachProof(key, newNonce(), proof)).toBe(false)
    expect(verifyAttachProof(key, nonce, 'not-hex')).toBe(false)
  })

  it('parses only complete records', () => {
    const record: AttachRecord = {
      version: 1, pid: process.pid, dataDir: '/stick/data', workspace: '/work',
      endpoint: { kind: 'unix', path: '/tmp/a.sock' }, startedAt: 1,
    }
    expect(parseAttachRecord(record)).toEqual(record)
    expect(parseAttachRecord({ ...record, version: 2 })).toBeUndefined()
    expect(parseAttachRecord({ ...record, endpoint: { kind: 'unix' } })).toBeUndefined()
  })
})

describe('attach server', () => {
  it('writes a secret-free record, protects the socket, and hands out the URL after proof', async () => {
    const root = scratch()
    const tempFolder = join(root, 'enpoi-stick-1-abc')
    mkdirSync(tempFolder, { mode: 0o700 })
    chmodSync(tempFolder, 0o700)
    const dataDir = join(root, 'stick', 'data')
    mkdirSync(dataDir, { recursive: true })
    const dataKey = Buffer.alloc(32, 3)
    const url = 'http://127.0.0.1:4321/?token=secret-token'
    const server = new StickAttachServer({
      tempFolder, dataDir, workspace: '/work', dataKey, getHostUrl: () => url,
    })
    await server.start()
    try {
      const recordPath = join(tempFolder, ATTACH_RECORD)
      const raw = readFileSync(recordPath, 'utf8')
      expect(raw).not.toContain('secret-token')
      expect(raw).not.toContain('token')
      const record = JSON.parse(raw) as AttachRecord
      expect(record.dataDir).toBe(dataDir)
      expect(record.workspace).toBe('/work')
      expect(record.endpoint.kind).toBe('unix')
      if (record.endpoint.kind === 'unix') {
        expect(record.endpoint.path).toBe(join(tempFolder, ATTACH_SOCKET))
        expect(statSync(record.endpoint.path).mode & 0o777).toBe(0o600)
      }
      expect(findAttachRecord(dataDir, [root])?.record.pid).toBe(process.pid)
      expect(findAttachRecords([root])).toHaveLength(1)

      const socket = await connectSocket(join(tempFolder, ATTACH_SOCKET))
      const challenge = JSON.parse(await readLine(socket)) as { t: string; nonce: string }
      expect(challenge.t).toBe('challenge')
      socket.write(`${JSON.stringify({ t: 'auth', proof: attachProof(dataKey, challenge.nonce) })}\n`)
      const answer = JSON.parse(await readLine(socket)) as { t: string; url: string; workspace: string }
      expect(answer).toEqual({ t: 'ok', url, workspace: '/work' })
      socket.destroy()
    } finally {
      server.closeAll('test')
    }
    expect(existsSync(join(tempFolder, ATTACH_SOCKET))).toBe(false)
    expect(existsSync(join(tempFolder, ATTACH_RECORD))).toBe(false)
  })

  it('refuses a wrong proof and locks after five wrong tries', async () => {
    const root = scratch()
    const tempFolder = join(root, 'enpoi-stick-2-abc')
    mkdirSync(tempFolder, { mode: 0o700 })
    const dataDir = join(root, 'stick', 'data')
    mkdirSync(dataDir, { recursive: true })
    const dataKey = Buffer.alloc(32, 4)
    let now = 1_000
    const server = new StickAttachServer({
      tempFolder, dataDir, workspace: '/work', dataKey, getHostUrl: () => 'http://127.0.0.1:1/?token=t', now: () => now,
    })
    await server.start()
    try {
      const socketPath = join(tempFolder, ATTACH_SOCKET)
      for (let attempt = 1; attempt <= 5; attempt++) {
        const socket = await connectSocket(socketPath)
        const challenge = JSON.parse(await readLine(socket)) as { nonce: string }
        socket.write(`${JSON.stringify({ t: 'auth', proof: attachProof(Buffer.alloc(32, 9), challenge.nonce) })}\n`)
        const answer = JSON.parse(await readLine(socket)) as { t: string }
        expect(answer.t).toBe('denied')
        socket.destroy()
      }
      const locked = await connectSocket(socketPath)
      const challenge = JSON.parse(await readLine(locked)) as { nonce: string }
      locked.write(`${JSON.stringify({ t: 'auth', proof: attachProof(dataKey, challenge.nonce) })}\n`)
      const answer = JSON.parse(await readLine(locked)) as { t: string; retryAfterMs: number }
      expect(answer.t).toBe('locked')
      expect(answer.retryAfterMs).toBeGreaterThan(0)
      locked.destroy()
      now += 61_000
      const later = await connectSocket(socketPath)
      const laterChallenge = JSON.parse(await readLine(later)) as { nonce: string }
      later.write(`${JSON.stringify({ t: 'auth', proof: attachProof(dataKey, laterChallenge.nonce) })}\n`)
      const laterAnswer = JSON.parse(await readLine(later)) as { t: string }
      expect(laterAnswer.t).toBe('ok')
      later.destroy()
    } finally {
      server.closeAll('test')
    }
  })

  it('serves several terminals and ends all of them on close', async () => {
    const root = scratch()
    const tempFolder = join(root, 'enpoi-stick-3-abc')
    mkdirSync(tempFolder, { mode: 0o700 })
    const dataDir = join(root, 'stick', 'data')
    mkdirSync(dataDir, { recursive: true })
    const dataKey = Buffer.alloc(32, 5)
    const server = new StickAttachServer({
      tempFolder, dataDir, workspace: '/work', dataKey, getHostUrl: () => 'http://127.0.0.1:2/?token=t',
    })
    await server.start()
    const sockets: Socket[] = []
    try {
      for (let i = 0; i < 2; i++) {
        const socket = await connectSocket(join(tempFolder, ATTACH_SOCKET))
        const challenge = JSON.parse(await readLine(socket)) as { nonce: string }
        socket.write(`${JSON.stringify({ t: 'auth', proof: attachProof(dataKey, challenge.nonce) })}\n`)
        const answer = JSON.parse(await readLine(socket)) as { t: string }
        expect(answer.t).toBe('ok')
        sockets.push(socket)
      }
      expect(server.clientCount).toBe(2)
      const closed = sockets.map(socket => readLine(socket))
      server.closeAll('finish')
      const messages = await Promise.all(closed)
      for (const message of messages) expect(JSON.parse(message)).toEqual({ t: 'close', reason: 'finish' })
    } finally {
      for (const socket of sockets) socket.destroy()
      server.closeAll('test')
    }
  })

  it('restarts after a failed finish and serves a new client', async () => {
    const root = scratch()
    const tempFolder = join(root, 'enpoi-stick-4-abc')
    mkdirSync(tempFolder, { mode: 0o700 })
    const dataDir = join(root, 'stick', 'data')
    mkdirSync(dataDir, { recursive: true })
    const dataKey = Buffer.alloc(32, 6)
    const server = new StickAttachServer({
      tempFolder, dataDir, workspace: '/work', dataKey, getHostUrl: () => 'http://127.0.0.1:3/?token=t',
    })
    await server.start()
    server.closeAll('finish')
    expect(existsSync(join(tempFolder, ATTACH_RECORD))).toBe(false)
    await server.start()
    try {
      const socket = await connectSocket(join(tempFolder, ATTACH_SOCKET))
      const challenge = JSON.parse(await readLine(socket)) as { nonce: string }
      socket.write(`${JSON.stringify({ t: 'auth', proof: attachProof(dataKey, challenge.nonce) })}\n`)
      const answer = JSON.parse(await readLine(socket)) as { t: string }
      expect(answer.t).toBe('ok')
      socket.destroy()
    } finally {
      server.closeAll('test')
    }
  })

  it('ignores a record whose process is gone', () => {
    const root = scratch()
    const tempFolder = join(root, 'enpoi-stick-999999999-abc')
    mkdirSync(tempFolder, { mode: 0o700 })
    const record: AttachRecord = {
      version: 1, pid: 999999999, dataDir: '/stick/data', workspace: '/work',
      endpoint: { kind: 'unix', path: join(tempFolder, ATTACH_SOCKET) }, startedAt: 1,
    }
    writeFileSync(join(tempFolder, ATTACH_RECORD), JSON.stringify(record))
    writeFileSync(join(tempFolder, ATTACH_SOCKET), '')
    expect(findAttachRecords([root])).toHaveLength(0)
  })
})

describe('web or terminal question', () => {
  function fakeTty(): PassThrough & { isTTY: boolean; isRaw: boolean; setRawMode: (value: boolean) => void } {
    const stream = new PassThrough() as PassThrough & { isTTY: boolean; isRaw: boolean; setRawMode: (value: boolean) => void }
    stream.isTTY = true
    stream.isRaw = false
    stream.setRawMode = (value: boolean) => { stream.isRaw = value }
    return stream
  }

  it('chooses terminal on t and web on enter', async () => {
    const stdin = fakeTty()
    const stderr = new PassThrough() as unknown as NodeJS.WriteStream
    const answer = askWebOrTerminal({ stdin: stdin as unknown as NodeJS.ReadStream, stderr, timeoutMs: 1000 })
    stdin.write('t')
    expect(await answer).toBe('terminal')
    const stdin2 = fakeTty()
    const answer2 = askWebOrTerminal({ stdin: stdin2 as unknown as NodeJS.ReadStream, stderr, timeoutMs: 1000 })
    stdin2.write('\r')
    expect(await answer2).toBe('web')
  })

  it('chooses web after the timeout and without a TTY', async () => {
    const stdin = fakeTty()
    const stderr = new PassThrough() as unknown as NodeJS.WriteStream
    expect(await askWebOrTerminal({ stdin: stdin as unknown as NodeJS.ReadStream, stderr, timeoutMs: 20 })).toBe('web')
    const plain = new PassThrough() as unknown as NodeJS.ReadStream
    expect(await askWebOrTerminal({ stdin: plain, stderr, timeoutMs: 20 })).toBe('web')
  })
})
