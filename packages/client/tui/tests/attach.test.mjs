import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  createTransport, exchangeCookie, parseArgs, promptToken, readAttachRecord, resolveAttach,
} from '../lib/index.js'

function fixtureHome(record) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-tui-attach-'))
  if (record !== undefined) {
    mkdirSync(join(home, 'state'), { recursive: true })
    writeFileSync(join(home, 'state', 'web-url.json'), `${JSON.stringify(record)}\n`)
  }
  return home
}

const liveRecord = {
  url: 'https://127.0.0.1:4443/?token=record-secret',
  host: '127.0.0.1',
  port: 4443,
  pid: process.pid,
  startedAt: '2026-11-29T00:00:00.000Z',
}

test('argv credential paths are removed', () => {
  assert.throws(() => parseArgs(['--token', 'secret']), /not supported/u)
  assert.throws(() => parseArgs(['--token=secret']), /not supported/u)
})

test('explicit targets reject credential queries and embedded credentials', () => {
  const home = fixtureHome(liveRecord)
  assert.throws(() => resolveAttach({ url: 'http://127.0.0.1:1/?token=secret' }, { home }), /must not carry/u)
  assert.throws(() => resolveAttach({ url: 'http://user:pass@127.0.0.1:1/' }, { home }), /must not embed credentials/u)
  assert.throws(() => resolveAttach({ url: 'ftp://127.0.0.1:1/' }, { home }), /unsupported Host scheme/u)
})

test('the record supplies its token; explicit origins never reuse it', () => {
  const home = fixtureHome(liveRecord)
  const record = resolveAttach({}, { home })
  assert.equal(record.origin, 'https://127.0.0.1:4443')
  assert.equal(record.token, 'record-secret')

  const explicitHost = resolveAttach({ host: 'http://127.0.0.1:4443' }, { home })
  assert.equal(explicitHost.origin, 'http://127.0.0.1:4443')
  assert.equal(explicitHost.token, undefined, 'HTTP host must not inherit the HTTPS record token')

  const explicitUrl = resolveAttach({ url: 'https://127.0.0.1:4443/' }, { home })
  assert.equal(explicitUrl.token, undefined)
})

test('default ports normalize to the same origin', () => {
  const home = fixtureHome({ ...liveRecord, url: 'https://127.0.0.1:443/?token=secret' })
  assert.equal(resolveAttach({ url: 'https://127.0.0.1/' }, { home }).origin, 'https://127.0.0.1')
  assert.equal(resolveAttach({ host: '127.0.0.1:80' }, { home }).origin, 'http://127.0.0.1')
})

test('transport pins HTTP to the exact origin and never follows redirects', async () => {
  const attach = { baseUrl: 'http://127.0.0.1:1234/' }
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), cookie: new Headers(init.headers).get('cookie'), redirect: init.redirect })
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const transport = createTransport(attach, 'session=abc', { fetchImpl: fakeFetch })
  await transport.fetch('/api/session/list', { method: 'POST' })
  assert.equal(calls[0].url, 'http://127.0.0.1:1234/api/session/list')
  assert.equal(calls[0].cookie, 'session=abc')
  assert.equal(calls[0].redirect, 'error')

  await assert.rejects(transport.fetch('http://evil.example/api'), /off-origin HTTP/u)
  await assert.rejects(transport.fetch('https://127.0.0.1:1234/api'), /off-origin HTTP/u)
  const mounted = createTransport({ baseUrl: 'http://127.0.0.1:1234/mount/' }, undefined, { fetchImpl: fakeFetch })
  await assert.rejects(mounted.fetch('/other'), /outside the attached Host path/u)
})

test('transport pins WebSocket origin, port, scheme, and path prefix', () => {
  const attach = { baseUrl: 'http://127.0.0.1:1234/mount/' }
  class FakeWebSocket {
    constructor(url, options) { this.url = url; this.options = options }
  }
  const transport = createTransport(attach, 'session=abc', { WebSocketImpl: FakeWebSocket })
  const socket = transport.createWebSocket('ws://127.0.0.1:1234/mount/api/remote.mux')
  assert.equal(socket.url, 'ws://127.0.0.1:1234/mount/api/remote.mux')
  assert.deepEqual(socket.options, { headers: { cookie: 'session=abc' } })
  assert.throws(() => transport.createWebSocket('ws://evil.example/mount/api/remote.mux'), /off-origin WebSocket/u)
  assert.throws(() => transport.createWebSocket('wss://127.0.0.1:1234/mount/api/remote.mux'), /off-origin WebSocket/u)
  assert.throws(() => transport.createWebSocket('ws://127.0.0.1:1234/other/api/remote.mux'), /outside the attached Host path/u)
})

test('token exchange accepts only 303 plus the session cookie', async () => {
  const attach = { baseUrl: 'http://127.0.0.1:1234/', token: 'exchange-secret' }
  const ok = async () => new Response(null, { status: 303, headers: { 'set-cookie': 'client-connection=abc; Path=/; HttpOnly' } })
  assert.equal(await exchangeCookie(attach, { fetchImpl: ok }), 'client-connection=abc')

  await assert.rejects(exchangeCookie(attach, { fetchImpl: async () => new Response('no', { status: 200 }) }), /refused/u)
  await assert.rejects(exchangeCookie(attach, { fetchImpl: async () => new Response(null, { status: 302 }) }), /refused/u)
  await assert.rejects(exchangeCookie(attach, { fetchImpl: async () => new Response(null, { status: 303 }) }), /no session cookie/u)
})

test('token exchange is bounded and sanitizes failures', async () => {
  const attach = { baseUrl: 'http://127.0.0.1:1234/', token: 'exchange-secret' }
  const never = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')), { once: true })
  })
  await assert.rejects(exchangeCookie(attach, { timeoutMs: 25, fetchImpl: never }), error => {
    assert.match(String(error.message), /timed out/u)
    assert.equal(String(error.message).includes('exchange-secret'), false)
    return true
  })
  const leaky = async () => { throw new Error('GET http://127.0.0.1:1234/?token=exchange-secret failed') }
  await assert.rejects(exchangeCookie(attach, { fetchImpl: leaky }), error => {
    assert.equal(String(error.message).includes('exchange-secret'), false)
    assert.equal(String(error.message).includes('token='), false)
    return true
  })
})

test('non-interactive token prompt fails closed', async () => {
  const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: false })
  try {
    await assert.rejects(promptToken(), /interactive terminal/u)
  } finally {
    if (original === undefined) delete process.stdin.isTTY
    else Object.defineProperty(process.stdin, 'isTTY', original)
  }
})

test('an absent or stale record reports a clean failure', () => {
  const empty = fixtureHome(undefined)
  assert.equal(readAttachRecord(empty), undefined)
  assert.throws(() => resolveAttach({}, { home: empty }), /no running Enpoi Web Host/u)
})
