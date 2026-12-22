/**
 * Resumable, hash-verified model download manager.
 *
 * Files land in `$DSH_HOME/context/models/embeddings/<id>@<rev>-<quant>/` as
 * `<file>.part`, are fsynced, verified against the pinned SHA-256, then
 * renamed atomically. A mirror only changes the base URL: the pinned revision
 * and hashes still reject a tampered copy.
 *
 * @module @deepseek-ai/dsh-embedder/download
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readdir, rename, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { modelDirectoryName, modelFiles, type ArtifactVariant, type ModelFile, type ModelManifest } from './catalog.ts'
import { acquireLock, LockBusyError } from './lock.ts'

/** Download failure classes the service turns into diagnostics. */
export class DownloadError extends Error {
  override readonly name = 'DownloadError'
  /** Stable machine code. */
  readonly code: string
  /** @param code - stable failure class. @param message - diagnostic. */
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.code = code
  }
}

/** Progress callback for one file. */
export type DownloadProgress = (event: { path: string; received: number; total: number; resumedFrom: number }) => void

/** Inputs to one model download. */
export interface DownloadOptions {
  /** Embeddings root (`…/context/models/embeddings`). */
  root: string
  manifest: ModelManifest
  variant: ArtifactVariant
  /** HF-compatible base URL (default `https://huggingface.co`); a mirror replaces it. */
  mirror?: string | null
  /** Additional attempts after the first failure. */
  retries?: number
  /** Base backoff delay in milliseconds (doubles per attempt). */
  backoffMs?: number
  /** Injectable for tests. */
  fetch?: typeof fetch
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>
  signal?: AbortSignal
  onProgress?: DownloadProgress
}

/** Result of ensuring one model directory is complete. */
export interface DownloadResult {
  dir: string
  files: string[]
  downloaded: number
  skipped: number
}

const DEFAULT_RETRIES = 3
const DEFAULT_BACKOFF_MS = 500

const WINDOWS_TRANSIENT_RENAME_ERRORS: ReadonlySet<string> = new Set(['EACCES', 'EBUSY', 'EPERM'])
const WINDOWS_RENAME_RETRIES = 8
const WINDOWS_RENAME_INITIAL_MS = 20
const WINDOWS_RENAME_MAX_MS = 200

/** Options for {@link renameWithRetry} (injectable for tests). */
export interface RenameRetryOptions {
  platform?: NodeJS.Platform
  renameImpl?: (from: string, to: string) => Promise<void>
  retries?: number
  initialDelayMs?: number
  maxDelayMs?: number
}

/**
 * Rename `from` to `to`, retrying transient Windows interference (a scanner,
 * indexer or open handle briefly refusing the replace with `EPERM`, `EBUSY`
 * or `EACCES`) with bounded exponential backoff. Non-Windows hosts and
 * non-transient errors fail immediately.
 */
export async function renameWithRetry(from: string, to: string, options: RenameRetryOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform
  const renameImpl = options.renameImpl ?? (async (source: string, target: string) => { await rename(source, target) })
  const retries = options.retries ?? WINDOWS_RENAME_RETRIES
  let delay = options.initialDelayMs ?? WINDOWS_RENAME_INITIAL_MS
  const maxDelay = options.maxDelayMs ?? WINDOWS_RENAME_MAX_MS
  for (let attempt = 0;; attempt += 1) {
    try {
      await renameImpl(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code ?? ''
      if (platform !== 'win32' || !WINDOWS_TRANSIENT_RENAME_ERRORS.has(code) || attempt >= retries) throw error
    }
    await defaultSleep(delay)
    delay = Math.min(delay * 2, maxDelay)
  }
}
/** Absolute model directory for one manifest + artifact. */
export function modelDirectory(root: string, manifest: Pick<ModelManifest, 'id' | 'revision'>, variant: Pick<ArtifactVariant, 'quant'>): string {
  return join(root, modelDirectoryName(manifest, variant))
}

/** SHA-256 hex digest of a file, streaming. */
export async function sha256File(path: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', (chunk) => { hash.update(chunk) })
    stream.on('error', (error) => { reject(error) })
    stream.on('end', () => { resolve(hash.digest('hex')) })
  })
}

/** Whether a file exists and exactly matches its pinned size + hash. */
export async function verifyModelFile(path: string, spec: Pick<ModelFile, 'sha256' | 'bytes'>): Promise<boolean> {
  try {
    const info = await stat(path)
    if (info.size !== spec.bytes) return false
    return await sha256File(path) === spec.sha256
  } catch {
    return false
  }
}

function downloadUrl(base: string, manifest: Pick<ModelManifest, 'repo' | 'revision'>, path: string): string {
  const root = base.replace(/\/+$/, '')
  return `${root}/${manifest.repo}/resolve/${manifest.revision}/${path}`
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function attemptFile(options: DownloadOptions, spec: ModelFile, fetchImpl: typeof fetch): Promise<'downloaded' | 'skipped'> {
  const dir = modelDirectory(options.root, options.manifest, options.variant)
  const target = join(dir, spec.path)
  const part = `${target}.part`
  await mkdir(dirname(target), { recursive: true })

  if (await verifyModelFile(target, spec)) return 'skipped'
  if (await verifyModelFile(part, spec)) {
    await fsync(part)
    await rm(target, { force: true })
    await renameWithRetry(part, target)
    return 'downloaded'
  }

  let start = 0
  try {
    start = (await stat(part)).size
  } catch {
    start = 0
  }
  if (start > spec.bytes) {
    await rm(part, { force: true })
    start = 0
  }

  const url = downloadUrl(options.mirror?.trim() || 'https://huggingface.co', options.manifest, spec.path)
  const headers: Record<string, string> = {}
  if (start > 0) headers.Range = `bytes=${start}-`
  let response: Response
  try {
    const init: RequestInit = { headers }
    if (options.signal !== undefined) init.signal = options.signal
    response = await fetchImpl(url, init)
  } catch (error) {
    throw new DownloadError('DOWNLOAD_OFFLINE', `cannot reach ${url}`, { cause: error })
  }
  if (response.status === 416 && start > 0) {
    if (await verifyModelFile(part, spec)) {
      await rm(target, { force: true })
      await renameWithRetry(part, target)
      return 'downloaded'
    }
    await rm(part, { force: true })
    throw new DownloadError('DOWNLOAD_RANGE', `server rejected resume for ${spec.path}`)
  }
  if (!response.ok || response.body === null) {
    throw new DownloadError('DOWNLOAD_HTTP', `HTTP ${response.status} for ${url}`)
  }
  // A server without range support answers 200; restart from zero.
  if (start > 0 && response.status !== 206) {
    start = 0
    await truncate(part, 0).catch(() => undefined)
  }

  const total = spec.bytes
  let received = start
  const handle = await open(part, start > 0 ? 'a' : 'w')
  try {
    const reader = response.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      await handle.write(value)
      received += value.byteLength
      options.onProgress?.({ path: spec.path, received, total, resumedFrom: start })
    }
    await handle.sync()
  } finally {
    await handle.close()
  }

  if (received !== spec.bytes) {
    throw new DownloadError('DOWNLOAD_LENGTH', `${spec.path}: expected ${spec.bytes} bytes, received ${received}`)
  }
  if (!await verifyModelFile(part, spec)) {
    await rm(part, { force: true })
    throw new DownloadError('DOWNLOAD_HASH', `${spec.path}: sha256 mismatch; refusing the file`)
  }
  await rm(target, { force: true })
  await renameWithRetry(part, target)
  return 'downloaded'
}

async function fsync(path: string): Promise<void> {
  const handle = await open(path, 'r+')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Ensure every file of one model artifact is present and verified. Retries
 * network failures with exponential backoff; a hash mismatch discards the temp
 * file and never replaces the target.
 */
export async function downloadModel(options: DownloadOptions): Promise<DownloadResult> {
  const fetchImpl = options.fetch ?? fetch
  const sleep = options.sleep ?? defaultSleep
  const retries = options.retries ?? DEFAULT_RETRIES
  const files = modelFiles(options.manifest, options.variant)
  await mkdir(options.root, { recursive: true, mode: 0o700 })
  let lock
  try {
    lock = await acquireLock(join(options.root, '.download.lock'))
  } catch (error) {
    if (error instanceof LockBusyError) {
      throw new DownloadError('DOWNLOAD_BUSY', `another process is downloading this model: ${error.message}`)
    }
    throw error
  }
  try {
    let downloaded = 0
    let skipped = 0
    for (const spec of files) {
      let attempt = 0
      for (;;) {
        try {
          const outcome = await attemptFile(options, spec, fetchImpl)
          if (outcome === 'downloaded') downloaded += 1
          else skipped += 1
          break
        } catch (error) {
          if (error instanceof DownloadError && error.code === 'DOWNLOAD_HASH' && attempt >= retries) throw error
          if (error instanceof DownloadError && error.code === 'DOWNLOAD_OFFLINE' && attempt >= retries) throw error
          if (attempt >= retries) throw error
          attempt += 1
          await sleep((options.backoffMs ?? DEFAULT_BACKOFF_MS) * 2 ** (attempt - 1))
        }
      }
    }
    const dir = modelDirectory(options.root, options.manifest, options.variant)
    // A checksum manifest lets `dsh doctor` prove an installed model is not
    // truncated/tampered without downloading or trusting a fingerprint.
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({
      version: 1,
      id: options.manifest.id,
      revision: options.manifest.revision,
      quant: options.variant.quant,
      files: files.map(file => ({ path: file.path, bytes: file.bytes, sha256: file.sha256 })),
    }, null, 2) + '\n', { mode: 0o600 })
    return {
      dir,
      files: files.map(file => file.path),
      downloaded,
      skipped,
    }
  } finally {
    await lock.release()
  }
}

/** Remove model directories not named in `referenced`; returns the removed directory names. */
export async function gcModels(root: string, referenced: ReadonlySet<string>): Promise<string[]> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const removed: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (referenced.has(entry.name)) continue
    await rm(join(root, entry.name), { recursive: true, force: true })
    removed.push(entry.name)
  }
  return removed
}
