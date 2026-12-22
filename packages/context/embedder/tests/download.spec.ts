/** Download manager: resume, integrity, mirror, offline and GC. */

import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import {
  DownloadError,
  downloadModel,
  gcModels,
  modelDirectory,
  sha256File,
  verifyModelFile,
  type DownloadOptions,
} from '../src/download.ts'
import { modelDirectoryName, type ModelManifest } from '../src/catalog.ts'

const PAYLOAD = Buffer.from('The quick brown fox jumps over the lazy dog. '.repeat(64))
const CONFIG = Buffer.from('{"model_type":"test"}')

function digest(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

function manifest(): ModelManifest {
  return {
    id: 'test/model',
    label: 'Test model',
    repo: 'test/model',
    revision: 'abc123',
    tokenizer: [{ path: 'config.json', sha256: digest(CONFIG), bytes: CONFIG.length }],
    artifacts: [{ arch: 'any', quant: 'int8', files: [{ path: 'onnx/model.onnx', sha256: digest(PAYLOAD), bytes: PAYLOAD.length }] }],
    pooling: 'mean',
    normalize: true,
    dims: 4,
    mrl: [],
    prompts: { query: '', doc: '' },
    maxTokens: 32,
    expectedRssMB: 10,
  }
}

interface Served {
  range: string | undefined
  path: string
}

function serve(files: Record<string, Buffer>, requests: Served[]): Promise<{ server: Server; base: string }> {
  return new Promise((resolve) => {
    const server = createServer((request, response) => {
      const url = request.url ?? '/'
      requests.push({ range: request.headers.range, path: url })
      const body = files[url]
      if (body === undefined) {
        response.statusCode = 404
        response.end('missing')
        return
      }
      const header = request.headers.range
      const match = header === undefined ? null : /^bytes=(\d+)-$/.exec(header)
      if (match !== null) {
        const start = Number(match[1])
        response.statusCode = 206
        response.setHeader('Content-Range', `bytes ${start}-${body.length - 1}/${body.length}`)
        response.end(body.subarray(start))
        return
      }
      response.statusCode = 200
      response.end(body)
    })
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve({ server, base: `http://127.0.0.1:${port}` })
    })
  })
}

const homes: string[] = []
const servers: Server[] = []

async function home(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-embedder-download-'))
  homes.push(dir)
  return dir
}

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  for (const dir of homes.splice(0)) await rm(dir, { recursive: true, force: true })
})

function options(root: string, base: string, overrides: Partial<DownloadOptions> = {}): DownloadOptions {
  return { root, manifest: manifest(), variant: manifest().artifacts[0]!, mirror: base, retries: 0, ...overrides }
}

describe('downloadModel', () => {
  it('downloads every file and verifies the hash', async () => {
    const requests: Served[] = []
    const { server, base } = await serve({ '/test/model/resolve/abc123/config.json': CONFIG, '/test/model/resolve/abc123/onnx/model.onnx': PAYLOAD }, requests)
    servers.push(server)
    const root = await home()
    const result = await downloadModel(options(root, base))
    expect(result).toMatchObject({ downloaded: 2, skipped: 0 })
    const dir = modelDirectory(root, manifest(), manifest().artifacts[0]!)
    expect(await readFile(join(dir, 'onnx/model.onnx'))).toEqual(PAYLOAD)
    expect(await verifyModelFile(join(dir, 'onnx/model.onnx'), { sha256: digest(PAYLOAD), bytes: PAYLOAD.length })).toBe(true)
    expect(requests).toHaveLength(2)
  })

  it('resumes a partial file with a Range request', async () => {
    const requests: Served[] = []
    const { server, base } = await serve({ '/test/model/resolve/abc123/config.json': CONFIG, '/test/model/resolve/abc123/onnx/model.onnx': PAYLOAD }, requests)
    servers.push(server)
    const root = await home()
    const dir = modelDirectory(root, manifest(), manifest().artifacts[0]!)
    await mkdir(join(dir, 'onnx'), { recursive: true })
    await writeFile(join(dir, 'onnx/model.onnx.part'), PAYLOAD.subarray(0, 64))
    const result = await downloadModel(options(root, base))
    expect(result.downloaded).toBe(2)
    expect(await readFile(join(dir, 'onnx/model.onnx'))).toEqual(PAYLOAD)
    expect(requests.some(request => request.path.endsWith('onnx/model.onnx') && request.range === 'bytes=64-')).toBe(true)
  })

  it('refuses a corrupted body when the hash does not match', async () => {
    const corrupted = Buffer.alloc(PAYLOAD.length, 7)
    const requests: Served[] = []
    const { server, base } = await serve({ '/test/model/resolve/abc123/config.json': CONFIG, '/test/model/resolve/abc123/onnx/model.onnx': corrupted }, requests)
    servers.push(server)
    const root = await home()
    await expect(downloadModel(options(root, base))).rejects.toMatchObject({ code: 'DOWNLOAD_HASH' })
    const dir = modelDirectory(root, manifest(), manifest().artifacts[0]!)
    await expect(readFile(join(dir, 'onnx/model.onnx'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(dir, 'onnx/model.onnx.part'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('treats a missing mirror as an offline error', async () => {
    const root = await home()
    const failing = (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch
    await expect(downloadModel(options(root, 'http://127.0.0.1:1', { fetch: failing }))).rejects.toBeInstanceOf(DownloadError)
  })

  it('skips verification work when the model is already complete (offline safe)', async () => {
    const root = await home()
    const dir = modelDirectory(root, manifest(), manifest().artifacts[0]!)
    await mkdir(join(dir, 'onnx'), { recursive: true })
    await writeFile(join(dir, 'config.json'), CONFIG)
    await writeFile(join(dir, 'onnx/model.onnx'), PAYLOAD)
    let called = 0
    const fetchImpl = (() => { called += 1; throw new Error('must not fetch') }) as unknown as typeof fetch
    const result = await downloadModel(options(root, 'http://127.0.0.1:1', { fetch: fetchImpl }))
    expect(result).toMatchObject({ downloaded: 0, skipped: 2 })
    expect(called).toBe(0)
  })

  it('uses the mirror base for every URL', async () => {
    const requests: Served[] = []
    const { server, base } = await serve({
      '/mirror/test/model/resolve/abc123/config.json': CONFIG,
      '/mirror/test/model/resolve/abc123/onnx/model.onnx': PAYLOAD,
    }, requests)
    servers.push(server)
    const root = await home()
    await downloadModel(options(root, `${base}/mirror`))
    expect(requests.every(request => request.path.startsWith('/mirror/test/model/resolve/abc123'))).toBe(true)
  })

  it('retries a transient failure with backoff', async () => {
    const root = await home()
    let attempts = 0
    const flaky = (async (input: string | URL | Request) => {
      attempts += 1
      if (attempts <= 2) throw new Error('transient')
      const url = input instanceof Request ? input.url : String(input)
      const body = url.endsWith('config.json') ? CONFIG : PAYLOAD
      return new Response(body, { status: 200 })
    })
    const result = await downloadModel(options(root, 'http://mirror.invalid', { fetch: flaky, retries: 3, backoffMs: 1 }))
    expect(result.downloaded).toBe(2)
    expect(attempts).toBe(4)
  })
})

describe('model directory and GC', () => {
  it('flattens repo ids and keeps only referenced directories', async () => {
    const root = await home()
    expect(modelDirectoryName(manifest(), manifest().artifacts[0]!)).toBe('test__model@abc123-int8')
    expect(sha256File).toBeTypeOf('function')
    const keep = modelDirectoryName(manifest(), manifest().artifacts[0]!)
    await mkdir(join(root, keep), { recursive: true })
    await mkdir(join(root, 'stale@rev-q4'), { recursive: true })
    await rm(join(root, keep), { recursive: true, force: true })
    await mkdir(join(root, keep), { recursive: true })
    const removed = await gcModels(root, new Set([keep]))
    expect(removed).toEqual(['stale@rev-q4'])
    expect((await readdir(root)).sort()).toEqual([keep])
  })
})

describe('renameWithRetry', () => {
  it('retries transient Windows rename errors and succeeds', async () => {
    const { renameWithRetry } = await import('../src/download.ts')
    let attempts = 0
    await renameWithRetry('a', 'b', {
      platform: 'win32',
      initialDelayMs: 1,
      maxDelayMs: 2,
      renameImpl: async () => {
        attempts += 1
        if (attempts < 3) {
          const error = new Error('busy') as NodeJS.ErrnoException
          error.code = attempts === 1 ? 'EPERM' : 'EBUSY'
          throw error
        }
      },
    })
    expect(attempts).toBe(3)
  })

  it('does not retry non-transient errors or non-Windows hosts', async () => {
    const { renameWithRetry } = await import('../src/download.ts')
    let attempts = 0
    const impl = async (): Promise<void> => {
      attempts += 1
      const error = new Error('nope') as NodeJS.ErrnoException
      error.code = 'EPERM'
      throw error
    }
    await expect(renameWithRetry('a', 'b', { platform: 'win32', retries: 1, initialDelayMs: 1, renameImpl: impl })).rejects.toThrow('nope')
    expect(attempts).toBe(2)
    attempts = 0
    await expect(renameWithRetry('a', 'b', { platform: 'linux', renameImpl: impl })).rejects.toThrow('nope')
    expect(attempts).toBe(1)
  })
})
