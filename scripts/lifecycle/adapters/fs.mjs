/**
 * Filesystem adapter: Windows-safe rename/rm retries, `\\?\` long paths,
 * atomic JSON writes, tree copy/size/prune helpers.
 */
import fsDefault from 'node:fs'
import path from 'node:path'

export const RETRYABLE_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'])

export function isRetryableFsError(error) {
  const code = error && typeof error === 'object' ? error.code : undefined
  return typeof code === 'string' && RETRYABLE_FS_CODES.has(code)
}

/** Tiny synchronous sleep (works on every platform, no busy spin). */
export function sleepSync(ms) {
  if (!(ms > 0)) return
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // Fall back to a bounded loop when SharedArrayBuffer is unavailable.
    const until = Date.now() + ms
    while (Date.now() < until) { /* spin */ }
  }
}

/** Convert a path to the Windows extended-length form when it is long/absolute. */
export function longPath(input, platform = process.platform, threshold = 240) {
  if (platform !== 'win32') return input
  if (typeof input !== 'string' || input === '') return input
  if (input.startsWith('\\\\?\\') || input.startsWith('\\\\.\\')) return input
  const normalized = input.replaceAll('/', '\\')
  if (normalized.length < threshold && !normalized.includes(' ')) return input
  if (normalized.startsWith('\\\\')) return `\\\\?\\UNC\\${normalized.slice(2)}`
  if (/^[A-Za-z]:\\/.test(normalized)) return `\\\\?\\${normalized}`
  return input
}

/** Apply the Windows extended-length prefix when the target platform needs it. */
function lp(target, options = {}) {
  return longPath(target, options.platform ?? process.platform)
}

function defaultSleep(ms) { sleepSync(ms) }

/**
 * Retry a synchronous filesystem operation on Windows-transient lock errors.
 * Other errors (and the final attempt) throw unchanged.
 */
export function withRetry(operation, options = {}) {
  const attempts = options.attempts ?? 6
  const delayMs = options.delayMs ?? 25
  const sleep = options.sleep ?? defaultSleep
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return operation()
    } catch (error) {
      lastError = error
      if (attempt >= attempts || !isRetryableFsError(error)) throw error
      sleep(delayMs * attempt)
    }
  }
  throw lastError
}

export function renameWithRetry(from, to, options = {}) {
  const fs = options.fs ?? fsDefault
  return withRetry(() => fs.renameSync(lp(from, options), lp(to, options)), options)
}

export function rmWithRetry(target, options = {}) {
  const fs = options.fs ?? fsDefault
  const recursive = options.recursive !== false
  return withRetry(() => fs.rmSync(lp(target, options), { recursive, force: true, maxRetries: 0 }), options)
}

export function mkdirp(dir, options = {}) {
  const fs = options.fs ?? fsDefault
  fs.mkdirSync(lp(dir, options), { recursive: true })
  return dir
}

export function exists(target, options = {}) {
  const fs = options.fs ?? fsDefault
  try {
    fs.lstatSync(lp(target, options))
    return true
  } catch {
    return false
  }
}

export function readJson(target, options = {}) {
  const fs = options.fs ?? fsDefault
  try {
    return JSON.parse(fs.readFileSync(lp(target, options), 'utf8'))
  } catch {
    return undefined
  }
}

/** Write a file atomically: temp sibling + rename (retried on Windows locks). */
export function writeFileAtomic(target, data, options = {}) {
  const fs = options.fs ?? fsDefault
  const dir = path.dirname(target)
  mkdirp(dir, { fs })
  const temporary = `${target}.tmp-${options.pid ?? process.pid}`
  fs.writeFileSync(lp(temporary, options), data)
  try {
    renameWithRetry(temporary, target, options)
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }) } catch { /* best effort */ }
    throw error
  }
  return target
}

export function writeJsonAtomic(target, value, options = {}) {
  return writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`, options)
}

/** Sorted directory listing with mtimes; absent directory yields []. */
export function listDir(dir, options = {}) {
  const fs = options.fs ?? fsDefault
  let names
  try {
    names = fs.readdirSync(lp(dir, options))
  } catch {
    return []
  }
  const entries = []
  for (const name of names) {
    const full = path.join(dir, name)
    try {
      const stat = fs.lstatSync(lp(full, options))
      entries.push({
        name,
        path: full,
        mtimeMs: stat.mtimeMs,
        isDirectory: stat.isDirectory() && !stat.isSymbolicLink(),
        isFile: stat.isFile(),
        isSymbolicLink: stat.isSymbolicLink(),
      })
    } catch {
      // Entry vanished between readdir and lstat.
    }
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name))
}

/** Recursive byte size of a tree (symlinks counted as zero, absent = 0). */
export function dirSize(target, options = {}) {
  const fs = options.fs ?? fsDefault
  let total = 0
  const stack = [target]
  while (stack.length > 0) {
    const current = stack.pop()
    let stat
    try { stat = fs.lstatSync(lp(current, options)) } catch { continue }
    if (stat.isSymbolicLink()) continue
    if (stat.isDirectory()) {
      let names = []
      try { names = fs.readdirSync(lp(current, options)) } catch { continue }
      for (const name of names) stack.push(path.join(current, name))
    } else if (stat.isFile()) {
      total += stat.size
    }
  }
  return total
}

/**
 * Copy a directory tree. `dereference` resolves symlinks into real copies
 * (required for symlink-free Windows bundles). Skips broken links when
 * `skipBrokenLinks` is set.
 */
export function copyTree(source, destination, options = {}) {
  const fs = options.fs ?? fsDefault
  const dereference = options.dereference === true
  const skipBrokenLinks = options.skipBrokenLinks !== false
  const seen = options._seen ?? new Set()
  let stat
  try {
    stat = dereference ? fs.statSync(lp(source, options)) : fs.lstatSync(lp(source, options))
  } catch (error) {
    if (skipBrokenLinks && error && (error.code === 'ENOENT' || error.code === 'ELOOP')) return { skipped: [source] }
    throw error
  }
  if (stat.isSymbolicLink() && !dereference) {
    const target = fs.readlinkSync(lp(source, options))
    mkdirp(path.dirname(destination), { fs, platform: options.platform })
    rmWithRetry(destination, { fs, platform: options.platform })
    try {
      fs.symlinkSync(target, lp(destination, options), stat.isDirectory?.() ? 'dir' : 'file')
    } catch {
      fs.symlinkSync(target, lp(destination, options))
    }
    return { skipped: [] }
  }
  if (stat.isDirectory()) {
    const real = dereference ? fs.realpathSync(lp(source, options)) : path.resolve(source)
    if (seen.has(real)) throw new Error(`copyTree: symlink cycle at ${source}`)
    seen.add(real)
    mkdirp(destination, { fs, platform: options.platform })
    let names = []
    try { names = fs.readdirSync(lp(source, options)) } catch { names = [] }
    const skipped = []
    for (const name of names) {
      const result = copyTree(path.join(source, name), path.join(destination, name), { ...options, _seen: seen })
      skipped.push(...(result?.skipped ?? []))
    }
    seen.delete(real)
    return { skipped }
  }
  mkdirp(path.dirname(destination), { fs, platform: options.platform })
  fs.copyFileSync(lp(source, options), lp(destination, options))
  return { skipped: [] }
}

/** Prune a stopped tree; retries transient Windows locks and records failures. */
export function pruneStoppedTree(target, options = {}) {
  const fs = options.fs ?? fsDefault
  if (!exists(target, { fs })) return { removed: true, error: undefined }
  try {
    rmWithRetry(target, { fs, ...options })
    return { removed: true, error: undefined }
  } catch (error) {
    return { removed: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export { fsDefault as fs }
