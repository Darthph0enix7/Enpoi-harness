/**
 * Self-contained GitHub release resolution + verified download for `dsh update`
 * without `--source`. Mirrors `scripts/install.sh`/`scripts/install.ps1`:
 * the latest PUBLISHED release (never the channel head) is the update target,
 * the matching `dsh-harness-<version>-<os>-<arch>.<ext>` asset is verified
 * against its mandatory `.sha256` sidecar and extracted with the same platform
 * archiver (`System32\tar.exe` ZIP64 on Windows). All network and download
 * calls go through injectable seams so unit tests stay offline.
 */
import crypto from 'node:crypto'
import fsDefault from 'node:fs'
import path from 'node:path'
import { extractArchive, verifySha256 } from './adapters/archive.mjs'
import { exists, listDir, mkdirp, readJson, rmWithRetry, writeFileAtomic } from './adapters/fs.mjs'
import { validateTree } from './core.mjs'

export const DEFAULT_GITHUB_REPO = 'Darthph0enix7/enpoi-harness'
export const RELEASE_USER_AGENT = 'dsh-lifecycle-update'

/** Repository/API coordinates resolved from the same env as the installers. */
export function githubConfig(env = process.env) {
  const repo = String(env?.DSH_GITHUB_REPO ?? '').trim() || DEFAULT_GITHUB_REPO
  const githubUrl = (String(env?.DSH_GITHUB_URL ?? '').trim() || `https://github.com/${repo}`).replace(/\/+$/, '')
  const apiBase = /^https:\/\/github\.com(?:\/|$)/i.test(githubUrl) ? 'https://api.github.com' : `${githubUrl}/api/v3`
  return { repo, githubUrl, apiBase }
}

/** Map a Node platform/arch pair to the release asset coordinates. */
export function releaseAssetPlatformArch(options = {}) {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const osName = platform === 'win32' ? 'win32' : platform === 'darwin' ? 'darwin' : 'linux'
  return { os: osName, arch }
}

/** The release archive name for one version/platform/arch. */
export function releaseAssetName(version, options = {}) {
  const { os, arch } = releaseAssetPlatformArch(options)
  return os === 'win32'
    ? `dsh-harness-${version}-win32-${arch}.zip`
    : `dsh-harness-${version}-${os}-${arch}.tar.gz`
}

function tagFromLocation(location, baseUrl) {
  if (typeof location !== 'string' || location === '') return undefined
  try {
    const resolved = new URL(location, baseUrl)
    const match = /\/releases\/tag\/([^/?#]+)/.exec(resolved.pathname)
    return match ? decodeURIComponent(match[1]) : undefined
  } catch {
    return undefined
  }
}

async function responseText(response) {
  if (typeof response?.text === 'function') return await response.text()
  if (typeof response?.arrayBuffer === 'function') return Buffer.from(await response.arrayBuffer()).toString('utf8')
  return ''
}

async function responseJson(response) {
  if (typeof response?.json === 'function') return await response.json()
  return JSON.parse(await responseText(response))
}

/**
 * Resolve the newest published release tag (`v<version>`). A `DSH_RELEASE_TAG`
 * pin wins (fixtures/bisecting, same as install.sh); otherwise the
 * `/releases/latest` redirect is used (anonymous, outside the API rate limit,
 * excludes draft/prerelease), with the releases API as a fallback.
 */
export async function resolveLatestReleaseTag(options = {}) {
  const env = options.env ?? process.env
  if (options.releaseTag !== undefined && String(options.releaseTag).trim() !== '') {
    return { ok: true, tag: String(options.releaseTag).trim(), source: 'option' }
  }
  const pinned = String(env?.DSH_RELEASE_TAG ?? '').trim()
  if (pinned !== '') return { ok: true, tag: pinned, source: 'env' }
  const { repo, githubUrl, apiBase } = githubConfig(env)
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'update: no fetch implementation is available to resolve the latest release' }
  let firstError
  try {
    const response = await fetchImpl(`${githubUrl}/releases/latest`, {
      redirect: 'manual',
      headers: { 'User-Agent': RELEASE_USER_AGENT },
    })
    const location = response?.headers?.get?.('location') ?? response?.headers?.get?.('Location')
    const tag = tagFromLocation(location, githubUrl) ?? tagFromLocation(response?.url, githubUrl)
    if (tag !== undefined) return { ok: true, tag, source: 'redirect' }
    if (response && response.ok === false && response.status !== 302 && response.status !== 301) {
      firstError = `latest release redirect answered HTTP ${String(response.status)}`
    }
  } catch (error) {
    firstError = error instanceof Error ? error.message : String(error)
  }
  try {
    const response = await fetchImpl(`${apiBase}/repos/${repo}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': RELEASE_USER_AGENT },
    })
    if (response && response.ok === true) {
      const payload = await responseJson(response)
      const tag = typeof payload?.tag_name === 'string' ? payload.tag_name.trim() : ''
      if (tag !== '') return { ok: true, tag, source: 'api', release: payload }
    } else if (response && response.status !== undefined) {
      firstError = `releases API answered HTTP ${String(response.status)}`
    }
  } catch (error) {
    firstError = error instanceof Error ? error.message : String(error)
  }
  return { ok: false, error: `update: could not resolve the latest published release${firstError ? ` (${firstError})` : ''}` }
}

/** Parse the first digest line of a harness `.sha256` sidecar; invalid/empty is undefined. */
export function parseReleaseSidecar(text) {
  const line = String(text ?? '').split(/\r?\n/).map(value => value.trim()).find(value => value !== '')
  if (line === undefined) return undefined
  const token = line.split(/\s+/)[0] ?? ''
  if (!/^[a-fA-F0-9]{64}$/.test(token)) return undefined
  return token.toLowerCase()
}

async function* responseChunks(response) {
  const body = response?.body
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        if (value !== undefined) yield Buffer.from(value)
      }
    } finally {
      try { reader.releaseLock() } catch { /* best effort */ }
    }
  }
  if (body && typeof body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of body) yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    return
  }
  if (typeof response?.arrayBuffer === 'function') {
    yield Buffer.from(await response.arrayBuffer())
    return
  }
  yield Buffer.from(await responseText(response), 'utf8')
}

/** Stream a release asset to disk while hashing it (no whole-archive buffer in memory). */
export function defaultDownload(url, destination, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('no fetch implementation is available to download the release asset')
  const fsImpl = options.fs ?? fsDefault
  const cryptoImpl = options.crypto ?? crypto
  return (async () => {
    const response = await fetchImpl(url, { headers: { 'User-Agent': RELEASE_USER_AGENT } })
    if (!response || response.ok === false) {
      throw new Error(`download failed: HTTP ${String(response?.status ?? 'unknown')} for ${url}`)
    }
    mkdirp(path.dirname(destination), { fs: fsImpl })
    const hash = cryptoImpl.createHash('sha256')
    let fd
    let bytes = 0
    try {
      fd = fsImpl.openSync(destination, 'w')
      for await (const chunk of responseChunks(response)) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        hash.update(buffer)
        bytes += buffer.length
        let offset = 0
        while (offset < buffer.length) {
          offset += fsImpl.writeSync(fd, buffer, offset, buffer.length - offset)
        }
      }
    } catch (error) {
      if (fd !== undefined) { try { fsImpl.closeSync(fd) } catch { /* best effort */ } fd = undefined }
      try { fsImpl.rmSync(destination, { force: true }) } catch { /* best effort */ }
      throw error
    } finally {
      if (fd !== undefined) { try { fsImpl.closeSync(fd) } catch { /* best effort */ } }
    }
    return { sha256: hash.digest('hex'), bytes }
  })()
}

function locateTreeRoot(extractDir, fsImpl) {
  if (exists(path.join(extractDir, 'package.json'), { fs: fsImpl })) return extractDir
  const dirs = listDir(extractDir, { fs: fsImpl }).filter(entry => entry.isDirectory)
  for (const dir of dirs) {
    if (exists(path.join(dir.path, 'package.json'), { fs: fsImpl })) return dir.path
  }
  return undefined
}

/**
 * Resolve, download, verify, extract and validate the latest release tree.
 * Returns `{ ok, sourceTree, version, tag, asset, archivePath, sha256, cleanup }`
 * or `{ ok:false, error }`; a missing/invalid/mismatched `.sha256` fails closed
 * before extraction. Caller owns `cleanup()` after staging the tree.
 */
export async function resolveReleaseSource(ctx, options = {}) {
  const fsImpl = ctx.fs ?? fsDefault
  const env = options.env ?? ctx.env ?? process.env
  const resolved = await resolveLatestReleaseTag({
    ...options,
    env,
    fetchImpl: options.fetchImpl ?? ctx.fetchImpl,
  })
  if (!resolved.ok) return resolved
  const tag = resolved.tag
  const version = tag.startsWith('v') ? tag.slice(1) : tag
  if (typeof version !== 'string' || version === '' || version.includes('/') || version.includes('\\') || version.startsWith('.')) {
    return { ok: false, error: `update: invalid release tag ${JSON.stringify(tag)}` }
  }
  const { githubUrl } = githubConfig(env)
  const asset = releaseAssetName(version, {
    platform: options.platform ?? ctx.platform,
    arch: options.arch ?? ctx.arch,
  })
  const cacheDir = path.join(ctx.prefix, 'harness', '.cache')
  mkdirp(cacheDir, { fs: fsImpl })
  const archivePath = path.join(cacheDir, asset)
  const shaPath = `${archivePath}.sha256`
  const url = `${githubUrl}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`
  const fetchImpl = options.fetchImpl ?? ctx.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'update: no fetch implementation is available for the release checksum' }

  let sidecarText
  try {
    const response = await fetchImpl(`${url}.sha256`, { headers: { 'User-Agent': RELEASE_USER_AGENT } })
    if (!response || response.ok === false) {
      return { ok: false, error: `update: release asset ${asset} has no usable .sha256 sidecar (HTTP ${String(response?.status ?? 'unknown')}); refusing unverified download` }
    }
    sidecarText = await responseText(response)
  } catch (error) {
    return { ok: false, error: `update: could not fetch checksum for ${asset}: ${error instanceof Error ? error.message : String(error)}` }
  }
  const expected = parseReleaseSidecar(sidecarText)
  if (expected === undefined) {
    return { ok: false, error: `update: release asset ${asset} has no usable .sha256 sidecar; refusing unverified download` }
  }
  writeFileAtomic(shaPath, `${expected}  ${asset}\n`, { fs: fsImpl })

  let haveArchive = false
  if (exists(archivePath, { fs: fsImpl })) {
    const cached = verifySha256(archivePath, expected, { fs: fsImpl })
    if (cached.ok) haveArchive = true
    else {
      try { fsImpl.rmSync(archivePath, { force: true }) } catch { /* best effort */ }
    }
  }
  if (!haveArchive) {
    const temporary = `${archivePath}.download-${String(options.pid ?? ctx.pid ?? process.pid)}`
    try { fsImpl.rmSync(temporary, { force: true }) } catch { /* absent */ }
    const downloadImpl = options.downloadImpl ?? ((targetUrl, destination) => defaultDownload(targetUrl, destination, {
      fetchImpl,
      fs: fsImpl,
    }))
    let downloadResult
    try {
      downloadResult = await downloadImpl(url, temporary, { fetchImpl, fs: fsImpl })
    } catch (error) {
      try { fsImpl.rmSync(temporary, { force: true }) } catch { /* best effort */ }
      return { ok: false, error: `update: could not download ${asset}: ${error instanceof Error ? error.message : String(error)}` }
    }
    const streamedSha = typeof downloadResult?.sha256 === 'string' ? downloadResult.sha256.toLowerCase() : undefined
    const verifiedDownload = streamedSha !== undefined
      ? { ok: streamedSha === expected.toLowerCase(), expected, actual: streamedSha }
      : verifySha256(temporary, expected, { fs: fsImpl })
    if (!verifiedDownload.ok) {
      try { fsImpl.rmSync(temporary, { force: true }) } catch { /* best effort */ }
      return { ok: false, error: `update: checksum mismatch for ${asset} (expected ${expected}, got ${verifiedDownload.actual ?? 'unreadable'}); refusing unverified archive` }
    }
    try {
      fsImpl.renameSync(temporary, archivePath)
    } catch (error) {
      try { fsImpl.rmSync(temporary, { force: true }) } catch { /* best effort */ }
      return { ok: false, error: `update: could not store downloaded ${asset}: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  const verified = verifySha256(archivePath, expected, { fs: fsImpl })
  if (!verified.ok) {
    return { ok: false, error: `update: checksum mismatch for ${asset} (expected ${expected}, got ${verified.actual ?? 'unreadable'}); refusing unverified archive` }
  }

  const extractDir = path.join(cacheDir, `.extract-${String(options.pid ?? ctx.pid ?? process.pid)}-${tag.replace(/[^A-Za-z0-9._-]/g, '_')}`)
  try { if (exists(extractDir, { fs: fsImpl })) rmWithRetry(extractDir, { fs: fsImpl }) } catch { /* best effort */ }
  const extracted = extractArchive(archivePath, extractDir, {
    ...(options.archive ?? {}),
    platform: options.platform ?? ctx.platform,
  })
  if (!extracted.ok) {
    try { rmWithRetry(extractDir, { fs: fsImpl }) } catch { /* best effort */ }
    return { ok: false, error: `update: could not extract ${asset}: ${extracted.error ?? 'archive extraction failed'}` }
  }
  const cleanup = () => { try { rmWithRetry(extractDir, { fs: fsImpl }) } catch { /* best effort */ } }
  const root = locateTreeRoot(extractDir, fsImpl)
  if (root === undefined) {
    cleanup()
    return { ok: false, error: `update: release archive ${asset} did not contain a harness tree` }
  }
  const valid = validateTree(root, { fs: fsImpl, requireMarker: false })
  if (!valid.ok) {
    cleanup()
    const missing = Object.entries(valid.checks).filter(([, ok]) => !ok).map(([name]) => name).join(', ')
    return { ok: false, error: `update: release archive ${asset} tree is incomplete (${missing})` }
  }
  const treeVersion = readJson(path.join(root, 'package.json'), { fs: fsImpl })?.version
  return {
    ok: true,
    tag,
    version,
    treeVersion: typeof treeVersion === 'string' ? treeVersion : undefined,
    asset,
    archivePath,
    shaPath,
    sha256: expected,
    sourceTree: root,
    extractDir,
    cleanup,
  }
}

export { verifySha256 }
