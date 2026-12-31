/**
 * Caller-side reader for the pairing document (`~/.dsh/pairings.yaml`).
 *
 * The bridge only consumes *caller-role* entries — those carrying an
 * `endpoint` for the device named by `peer` — and addresses them by `alias`
 * (with an optional `remoteSessionId` pinning the target session). The serving
 * host reads the same document with its own stricter parser; this parser is
 * deliberately independent so the caller never imports host code and so a
 * caller-only entry (endpoint without `sessionId`/`create`) is usable here.
 *
 * The YAML subset is parsed locally (no dependency): scalar values, one level
 * of nested mappings (`create:`), and sequences of mappings (`pairings:`),
 * with quote-aware comment stripping. Anything outside that subset fails loud
 * with a line number.
 *
 * @module dsh-enpoi-peer-bridge/pairings
 */

import { readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Create-time session routing the caller forwards to the host.
 *
 * The host applies it to the created Session only (`session.selectModel` with
 * `persistDefault: false`), so pinning a model here changes no deployment
 * default. Provider and model are one route and always travel together.
 */
export interface CallerCreateRouting {
  /** Provider route to pin on the created Session. */
  readonly provider: string
  /** Provider-owned model id to pin on the created Session. */
  readonly model: string
  /** Model-group id the created Session's requests carry. */
  readonly chain?: string
  /** Adapter-owned reasoning effort for the pinned route. */
  readonly reasoningEffort?: string
}

/** One pairing entry; caller-role when it carries an `endpoint`. */
export interface CallerPairing {
  /** Deterministic alias; matches `[A-Za-z0-9._-]+`. */
  readonly alias: string
  /** Device name of the peer this entry calls. */
  readonly peer: string
  /** Base URL of the peer's HTTP surface, e.g. `https://host:8443`. */
  readonly endpoint?: string
  /** Advertised endpoint list in failover order. */
  readonly endpoints?: readonly string[]
  /** Stable peer device id from a symmetric pair entry. */
  readonly pairId?: string
  /** This device's id, the sealed-request selector the peer knows. */
  readonly localPairId?: string
  /**
   * The alias the peer assigned to this device, i.e. the caller identity to
   * present on every outbound `peer.*` call. Absent on legacy pairs; callers
   * fall back to the pair file's own `device` name (this device's connections
   * identity), which is what the peer stored at pairing time.
   */
  readonly remoteAlias?: string
  /**
   * The pair file's top-level `device` name (this device's connections
   * identity), attached while merging the pair directory. Used as the
   * fallback caller alias for a legacy entry.
   */
  readonly localDevice?: string
  /** Base64url AES key sealing plain-HTTP bodies for this pair. */
  readonly sealKey?: string
  /** Host-role control exposure (unused by the caller, kept for shared documents). */
  readonly exposure?: string
  /** Host-role transparency flag (unused by the caller; the host enforces it). */
  readonly debug?: boolean
  /** Plaintext bearer credential sent when dialing `endpoint`; never logged or echoed. */
  readonly outboundToken?: string
  /**
   * Fleet names of the same device whose own entry carries no credential. They
   * keep working as targets and use this pairing's credential.
   */
  readonly otherNames?: readonly string[]
  /** Session on `peer` this bridge addresses; absent falls back to the alias. */
  readonly remoteSessionId?: string
  /** Peer-created session defaults, host-role (unused by the caller). */
  readonly create?: Readonly<Record<string, unknown>>
  /** Validated create-time routing the caller forwards; absent when the pairing pins none. */
  readonly createRouting?: CallerCreateRouting
  /** This host's session exposed to `peer`, host-role (unused by the caller). */
  readonly sessionId?: string
  /** Optional emergency stop for the serving host, host-role. */
  readonly runawayCeiling?: number
}

/** A pairing entry the bridge can actually dial (endpoint present). */
export type DialablePairing = CallerPairing & { readonly endpoint: string }

/** The parsed document: local device identity plus the raw entry list. */
export interface PairingDocument {
  readonly version: number
  readonly device: string
  readonly pairings: readonly CallerPairing[]
}

/** Path used when no explicit override is configured. */
export function defaultPairingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME !== undefined && env.DSH_HOME !== '' ? env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'pairings.yaml')
}

/** One parse failure with its source line. */
export class PairingDocumentError extends Error {
  /** Line number (1-based) the failure points at; 0 when the document is empty. */
  readonly line: number

  /**
   * @param message - human-readable failure.
   * @param line - source line, 1-based.
   */
  constructor(message: string, line: number) {
    super(line > 0 ? `${message} (line ${String(line)})` : message)
    this.name = 'PairingDocumentError'
    this.line = line
  }
}

interface SourceLine {
  readonly indent: number
  readonly text: string
  readonly line: number
}

/**
 * Read caller-role entries from a pairing document.
 * @param raw - document text.
 * @param path - source path for diagnostics only.
 * @returns the parsed document with every entry (host and caller role).
 * @throws {@link PairingDocumentError} on malformed YAML or schema violations.
 */
export function parsePairingDocument(raw: string, path: string): PairingDocument {
  const lines = significantLines(raw)
  if (lines.length === 0) throw new PairingDocumentError(`peer pairings ${path} is empty`, 0)
  const [document, next] = parseBlock(lines, 0, lines[0]!.indent)
  if (next !== lines.length) {
    throw new PairingDocumentError(`peer pairings ${path} has trailing content`, lines[next]!.line)
  }
  if (!isRecord(document)) throw new PairingDocumentError(`peer pairings ${path} must be a mapping`, 1)
  if (document.version !== 1) throw new PairingDocumentError(`peer pairings ${path} must declare version: 1`, 1)
  const device = requireNonEmptyString(document.device, `${path}: device`)
  const rawList = document.pairings
  if (!Array.isArray(rawList)) throw new PairingDocumentError(`peer pairings ${path} must declare a pairings list`, 1)
  const pairings: CallerPairing[] = []
  for (const [index, entry] of rawList.entries()) {
    if (!isRecord(entry)) throw new PairingDocumentError(`${path}: pairings[${index}] must be a mapping`, 1)
    pairings.push(parseEntry(entry, `${path}#pairings[${index}]`))
  }
  return { version: 1, device, pairings }
}

/** Read and parse a pairing document from disk. */
export function readPairingDocument(path: string): PairingDocument {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    // Devices paired from the UI only have files in the pair directory; the
    // fleet document is optional. Any other read failure still fails loud.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      // No fleet document is a normal state: a host with no paired device has
      // no pairings.yaml. Pair-directory entries still merge in; otherwise the
      // document is empty and every caller sees "no caller-role pairing".
      const merged = mergePairDirectory({ version: 1, device: '', pairings: [] }, dirname(path))
      const device = merged.pairings.find(entry => entry.localDevice !== undefined)?.localDevice
      return { ...merged, device: device ?? '' }
    }
    throw new PairingDocumentError(
      `peer pairings ${path} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      0,
    )
  }
  const stripped = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  return mergePairDirectory(parsePairingDocument(stripped, path), dirname(path))
}

/**
 * Merge user-owned pair entries over the fleet document. The pair directory
 * sits beside `pairings.yaml` and is never written by the generator.
 * @param document - fleet document (or an empty shape when absent).
 * @param baseDir - directory containing `pairings.yaml` and `connections/pairs`.
 * @returns the document plus pair entries; pair entries win by alias.
 */
function mergePairDirectory(document: PairingDocument, baseDir: string): PairingDocument {
  const dir = process.env.DSH_CONNECTIONS_PAIRS_DIR ?? join(baseDir, 'connections', 'pairs')
  let files: string[] = []
  try {
    files = readdirSync(dir).filter(name => name.endsWith('.yaml') && !name.startsWith('.')).sort()
  } catch {
    return document
  }
  // Addresses live in the state file beside the pair directory, never in the
  // pair file. Legacy pair files that still carry endpoints keep working.
  const stateEndpoints = readStateEndpoints(join(dirname(dir), 'invites.json'))
  const entries: CallerPairing[] = []
  for (const file of files) {
    try {
      const raw = readFileSync(join(dir, file), 'utf8')
      const parsed = parsePairingDocument(raw, join(dir, file))
      // A symmetric pair file records the local identity name in its own
      // `device` field; it is the fallback caller alias for a legacy entry.
      entries.push(...parsed.pairings.map((entry) => {
        const deviceId = entry.pairId ?? entry.peer
        const endpoints = stateEndpoints.get(deviceId) ?? entry.endpoints
        const endpoint = endpoints?.[0] ?? entry.endpoint
        return {
          ...entry,
          localDevice: parsed.device,
          ...(endpoints === undefined ? {} : { endpoints }),
          ...(endpoint === undefined ? {} : { endpoint }),
        }
      }))
    } catch (error) {
      // One unreadable pair file must not take the other devices down, but the
      // device it names would silently lose its credential, so say so once.
      warnSkippedPair(join(dir, file), error)
    }
  }
  if (entries.length === 0) return document
  const pairAliases = new Set(entries.map(entry => entry.alias))
  const pairPeers = new Set(entries.map(entry => entry.peer))
  const fleet: CallerPairing[] = []
  const otherNames = new Map<CallerPairing, string[]>()
  for (const entry of document.pairings) {
    if (pairAliases.has(entry.alias) || pairPeers.has(entry.peer)) continue
    const owner = credentialedPairOf(entry, entries)
    if (owner === undefined) fleet.push(entry)
    else otherNames.set(owner, [...otherNames.get(owner) ?? [], entry.alias])
  }
  const pairs = entries.map((entry) => {
    const names = otherNames.get(entry)
    return names === undefined ? entry : { ...entry, otherNames: names }
  })
  return { ...document, pairings: [...fleet, ...pairs] }
}

/** Read per-device endpoint URLs from the connections state file. */
function readStateEndpoints(path: string): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, readonly string[]>()
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      meta?: Record<string, { endpoints?: Array<{ url?: unknown }>; activeTransport?: { url?: unknown } }>
    }
    for (const [deviceId, meta] of Object.entries(parsed.meta ?? {})) {
      if (!Array.isArray(meta.endpoints)) continue
      const urls = meta.endpoints
        .map(endpoint => endpoint?.url)
        .filter((url): url is string => typeof url === 'string' && /^https?:\/\//u.test(url))
      const confirmed = urls.find(url => url === meta.activeTransport?.url)
      if (urls.length > 0) out.set(deviceId, confirmed === undefined ? urls : [confirmed, ...urls.filter(url => url !== confirmed)])
    }
  } catch {
    // No state file yet: legacy pair files still carry their own endpoints.
  }
  return out
}

const warnedPairs = new Set<string>()

/** Report a skipped pair file once per file and reason; the reason never quotes the file's values. */
function warnSkippedPair(path: string, error: unknown): void {
  const reason = error instanceof PairingDocumentError ? `line ${String(error.line)}` : 'unreadable'
  const key = `${path}:${reason}`
  if (warnedPairs.has(key)) return
  warnedPairs.add(key)
  console.warn(`[enpoi-peer-bridge] skipped pair file ${path} (${reason}); its device cannot be called`)
}

/**
 * The one pair entry that reaches the same machine as a fleet entry without a
 * credential. The paired device refuses calls without its credential, so the
 * fleet name has to use the pair. Several matches answer none.
 */
function credentialedPairOf(fleet: CallerPairing, pairs: readonly CallerPairing[]): CallerPairing | undefined {
  if (fleet.outboundToken !== undefined || fleet.remoteSessionId !== undefined) return undefined
  const hosts = remoteHostsOf(fleet)
  const matches = pairs.filter(pair => pair.outboundToken !== undefined && [...remoteHostsOf(pair)].some(host => hosts.has(host)))
  return matches.length === 1 ? matches[0] : undefined
}

/** Hosts an entry can be dialed at, without loopback, which names no device. */
function remoteHostsOf(entry: CallerPairing): ReadonlySet<string> {
  const hosts = new Set<string>()
  for (const url of [...entry.endpoints ?? [], ...entry.endpoint === undefined ? [] : [entry.endpoint]]) {
    if (URL.canParse(url) && !isLoopbackUrl(url)) hosts.add(new URL(url).hostname)
  }
  return hosts
}

/**
 * Caller-role entries only: those with a dialable URL. A pair entry carries an
 * ordered `endpoints` list; the first URL is the initial dial target and the
 * caller falls through the rest on `peer/target-unreachable`.
 */
export function callerPairings(document: PairingDocument): readonly DialablePairing[] {
  const out: DialablePairing[] = []
  for (const pairing of document.pairings) {
    const endpoints = withoutLoopbackFallback(pairing.endpoints)
    const endpoint = endpoints?.[0] ?? pairing.endpoint
    if (endpoint === undefined) continue
    out.push({ ...pairing, ...(endpoints === undefined ? {} : { endpoints }), endpoint })
  }
  return out
}

/**
 * Drop loopback addresses when the device has a real one. A peer advertises its
 * own loopback address, which on this device is this device, so falling back to
 * it would answer an offline peer's call with a local sign-in failure.
 */
function withoutLoopbackFallback(endpoints: readonly string[] | undefined): readonly string[] | undefined {
  if (endpoints === undefined) return undefined
  const remote = endpoints.filter(url => !isLoopbackUrl(url))
  return remote.length === 0 ? endpoints : remote
}

function isLoopbackUrl(url: string): boolean {
  if (!URL.canParse(url)) return false
  const host = new URL(url).hostname
  return host === 'localhost' || host === '[::1]' || host.startsWith('127.')
}

/**
 * Describe the dialable caller-role entries for an unknown-alias failure.
 *
 * A caller-role alias names the pairing, not the target host: the same alias
 * string appears in both devices' pairing documents, so each entry is reported
 * with the peer device it targets.
 * @param callers - caller-role entries from the document.
 * @returns the `available: alias → peer` summary, or why no entry is dialable.
 */
export function describeCallerPairings(callers: readonly DialablePairing[]): string {
  return callers.length === 0
    ? 'no caller-role entries (an entry needs `endpoint` and `peer`)'
    : `available: ${callers.map(pairing => `${pairing.alias} → ${pairing.peer}`).join(', ')}`
}

/**
 * Resolve one alias among the caller-role entries.
 * @param document - parsed pairing document.
 * @param alias - requested alias.
 * @returns the resolved entry.
 * @throws {@link PairingDocumentError} naming the available aliases and their target devices.
 */
export function resolveCallerPairing(document: PairingDocument, alias: string): DialablePairing {
  const callers = callerPairings(document)
  const exact = callers.find(pairing => pairing.alias === alias)
  if (exact !== undefined) return exact
  const renamed = callers.find(pairing => pairing.otherNames?.includes(alias) === true)
  if (renamed !== undefined) return renamed
  // Device-name targeting: an agent may name the paired device instead of the
  // alias (`my-desktop` rather than `laptop-server`). A device name is
  // accepted only when exactly one caller-role entry targets it, so an
  // ambiguous name fails loud instead of picking one of N devices.
  const needle = alias.toLowerCase()
  const byDevice = callers.filter(pairing => pairing.peer.toLowerCase() === needle)
  if (byDevice.length === 1) return byDevice[0]!
  if (byDevice.length > 1) {
    throw new PairingDocumentError(
      `device ${JSON.stringify(alias)} is paired through ${String(byDevice.length)} aliases (${byDevice.map(pairing => pairing.alias).join(', ')}); name the alias`,
      0,
    )
  }
  throw new PairingDocumentError(
    `no caller-role pairing with alias or device ${JSON.stringify(alias)}; ${describeCallerPairings(callers)}`,
    0,
  )
}

/** Load + resolve in one call; the bridge's only document entry point. */
export function loadCallerPairing(path: string, alias: string): { readonly document: PairingDocument; readonly pairing: DialablePairing } {
  const document = readPairingDocument(path)
  return { document, pairing: resolveCallerPairing(document, alias) }
}

/**
 * The caller identity the peer recognizes for this device.
 *
 * `pairing.alias` is this device's name for the peer and is only used to look
 * the entry up locally. A symmetric pair stores a different alias on each side,
 * so every outbound `peer.*` call must address the peer's own name for us:
 * `remoteAlias` when the handshake persisted it, else the pair file's `device`
 * name (this device's connections identity, what the peer sanitized at pairing
 * time) as a legacy fallback, and only then the local alias for fleet entries.
 * @param pairing - the resolved caller-role pairing.
 * @returns the alias to send in the request.
 */
export function dialAlias(pairing: CallerPairing): string {
  if (pairing.remoteAlias !== undefined && pairing.remoteAlias !== '') return pairing.remoteAlias
  const local = pairing.localDevice
  if (local !== undefined && ALIAS_PATTERN.test(local)) return local
  return pairing.alias
}

// ── YAML subset ──────────────────────────────────────────────────────────────

const ALIAS_PATTERN = /^[A-Za-z0-9._-]+$/

function parseEntry(entry: Record<string, unknown>, subject: string): CallerPairing {
  if (Object.hasOwn(entry, 'token')) {
    throw new PairingDocumentError(
      `${subject}: ambiguous key "token" is not allowed; use "tokenHash" or "inboundToken" for inbound auth, or "outboundToken" for outbound calls`,
      1,
    )
  }
  const alias = requireNonEmptyString(entry.alias, `${subject}: alias`)
  if (!ALIAS_PATTERN.test(alias)) {
    throw new PairingDocumentError(`${subject}: alias must match [A-Za-z0-9._-]+ (received ${JSON.stringify(alias)})`, 1)
  }
  const peer = requireNonEmptyString(entry.peer, `${subject}: peer`)
  const endpoint = typeof entry.endpoint === 'string' && entry.endpoint !== '' ? entry.endpoint : undefined
  if (endpoint !== undefined && !/^https?:\/\//u.test(endpoint)) {
    throw new PairingDocumentError(`${subject}: endpoint must be an http(s) URL (received ${JSON.stringify(endpoint)})`, 1)
  }
  const endpoints = Array.isArray(entry.endpoints)
    ? entry.endpoints.map((value, index) => {
      if (typeof value !== 'string' || !/^https?:\/\//u.test(value)) {
        throw new PairingDocumentError(`${subject}: endpoints[${String(index)}] must be an http(s) URL`, 1)
      }
      return value
    })
    : undefined
  const pairId = typeof entry.pairId === 'string' && entry.pairId !== '' ? entry.pairId : undefined
  const localPairId = typeof entry.localPairId === 'string' && entry.localPairId !== '' ? entry.localPairId : undefined
  const sealKey = typeof entry.sealKey === 'string' && entry.sealKey !== '' ? entry.sealKey : undefined
  const optionalString = (key: string): string | undefined => {
    const value = entry[key]
    if (value === undefined || value === null) return undefined
    if (typeof value !== 'string' || value === '') {
      throw new PairingDocumentError(`${subject}: ${key} must be a non-empty string when present`, 1)
    }
    return value
  }
  const create = entry.create === undefined || entry.create === null
    ? undefined
    : isRecord(entry.create)
      ? entry.create
      : (() => { throw new PairingDocumentError(`${subject}: create must be a mapping`, 1) })()
  const createRouting = parseCreateRouting(create, subject)
  const runawayCeiling = entry.runawayCeiling === undefined || entry.runawayCeiling === null
    ? undefined
    : typeof entry.runawayCeiling === 'number' && Number.isFinite(entry.runawayCeiling) && entry.runawayCeiling > 0
      ? entry.runawayCeiling
      : (() => { throw new PairingDocumentError(`${subject}: runawayCeiling must be a positive number`, 1) })()
  const exposure = optionalString('exposure')
  if (exposure !== undefined && exposure !== 'answer-only' && exposure !== 'debug' && exposure !== 'full') {
    throw new PairingDocumentError(`${subject}: exposure must be answer-only, debug, or full (received ${JSON.stringify(exposure)})`, 1)
  }
  const debug = entry.debug === undefined || entry.debug === null
    ? undefined
    : typeof entry.debug === 'boolean'
      ? entry.debug
      : (() => { throw new PairingDocumentError(`${subject}: debug must be a boolean when present`, 1) })()
  const outboundToken = optionalString('outboundToken')
  const remoteSessionId = optionalString('remoteSessionId')
  const remoteAlias = optionalString('remoteAlias')
  if (remoteAlias !== undefined && !ALIAS_PATTERN.test(remoteAlias)) {
    throw new PairingDocumentError(`${subject}: remoteAlias must match [A-Za-z0-9._-]+ (received ${JSON.stringify(remoteAlias)})`, 1)
  }
  const sessionId = optionalString('sessionId')
  return {
    alias,
    peer,
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(endpoints === undefined ? {} : { endpoints }),
    ...(pairId === undefined ? {} : { pairId }),
    ...(localPairId === undefined ? {} : { localPairId }),
    ...(remoteAlias === undefined ? {} : { remoteAlias }),
    ...(sealKey === undefined ? {} : { sealKey }),
    ...(exposure === undefined ? {} : { exposure }),
    ...(debug === undefined ? {} : { debug }),
    ...(outboundToken === undefined ? {} : { outboundToken }),
    ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(create === undefined ? {} : { create }),
    ...(createRouting === undefined ? {} : { createRouting }),
    ...(runawayCeiling === undefined ? {} : { runawayCeiling }),
  }
}

/**
 * Read the optional create-time routing a caller forwards to the host.
 *
 * Provider and model are one route and must appear together; a lone half is a
 * malformed pairing. Chain and reasoning effort qualify that route, so they
 * are forwarded only when the pair is present.
 * @param create - the entry's `create` mapping, when present.
 * @param subject - diagnostic subject naming the entry.
 * @returns the routing to forward, or undefined when the pairing pins none.
 * @throws {@link PairingDocumentError} when only one of create.provider/create.model is present.
 */
function parseCreateRouting(
  create: Readonly<Record<string, unknown>> | undefined,
  subject: string,
): CallerCreateRouting | undefined {
  if (create === undefined) return undefined
  const provider = createField(create, 'provider', subject)
  const model = createField(create, 'model', subject)
  if (provider === undefined && model === undefined) return undefined
  if (provider === undefined || model === undefined) {
    throw new PairingDocumentError(`${subject}: create.provider and create.model must be provided together`, 1)
  }
  const chain = createField(create, 'chain', subject)
  const reasoningEffort = createField(create, 'reasoningEffort', subject)
  return {
    provider,
    model,
    ...(chain === undefined ? {} : { chain }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

/** Read one optional non-empty string from the entry's create mapping. */
function createField(create: Readonly<Record<string, unknown>>, key: string, subject: string): string | undefined {
  const value = create[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value === '') {
    throw new PairingDocumentError(`${subject}: create.${key} must be a non-empty string when present`, 1)
  }
  return value
}

function requireNonEmptyString(value: unknown, subject: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new PairingDocumentError(`${subject} must be a non-empty string`, 1)
  }
  return value
}

function significantLines(raw: string): SourceLine[] {
  const out: SourceLine[] = []
  const rows = raw.split(/\r?\n/u)
  for (const [index, row] of rows.entries()) {
    const text = stripComment(row)
    if (text.trim() === '') continue
    out.push({
      indent: text.length - text.trimStart().length,
      text: text.trim(),
      line: index + 1,
    })
  }
  return out
}

/** Remove a comment not inside quotes; `#` only starts a comment after whitespace or at line start. */
function stripComment(raw: string): string {
  let quote: '"' | "'" | undefined
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]!
    if (quote !== undefined) {
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '#' && (index === 0 || /\s/u.test(raw[index - 1]!))) return raw.slice(0, index)
  }
  return raw
}

function parseBlock(lines: readonly SourceLine[], start: number, indent: number): [unknown, number] {
  const first = lines[start]
  if (first === undefined) return [null, start]
  if (first.indent < indent) return [null, start]
  if (isSequenceLine(first.text)) return parseSequence(lines, start, first.indent)
  return parseMapping(lines, start, first.indent)
}

function isSequenceLine(text: string): boolean {
  return text === '-' || text.startsWith('- ')
}

function parseMapping(
  lines: readonly SourceLine[],
  start: number,
  indent: number,
  firstPair?: { readonly text: string; readonly line: number },
): [Record<string, unknown>, number] {
  const out: Record<string, unknown> = {}
  let index = start
  let pending = firstPair
  while (true) {
    let text: string
    let line: number
    if (pending !== undefined) {
      text = pending.text
      line = pending.line
      pending = undefined
    } else {
      const current = lines[index]
      if (current === undefined || current.indent !== indent || isSequenceLine(current.text)) break
      text = current.text
      line = current.line
      index += 1
    }
    const colon = findColon(text)
    if (colon < 0) throw new PairingDocumentError(`expected "key: value"`, line)
    const key = unquote(text.slice(0, colon).trim())
    const rest = text.slice(colon + 1).trim()
    if (rest === '' || rest === '|' || rest === '>') {
      const next = lines[index]
      if (next !== undefined && next.indent > indent) {
        const [value, consumed] = parseBlock(lines, index, next.indent)
        out[key] = value
        index = consumed
      } else {
        out[key] = null
      }
    } else {
      out[key] = parseScalar(rest, line)
    }
  }
  return [out, index]
}

function parseSequence(lines: readonly SourceLine[], start: number, indent: number): [unknown[], number] {
  const out: unknown[] = []
  let index = start
  while (index < lines.length) {
    const current = lines[index]!
    if (current.indent !== indent || !isSequenceLine(current.text)) break
    const rest = current.text.slice(1).trim()
    index += 1
    if (rest === '') {
      const next = lines[index]
      if (next !== undefined && next.indent > indent) {
        const [value, consumed] = parseBlock(lines, index, next.indent)
        out.push(value)
        index = consumed
      } else {
        out.push(null)
      }
      continue
    }
    const colon = findColon(rest)
    if (colon < 0) {
      out.push(parseScalar(rest, current.line))
      continue
    }
    // `- key: value` opens a mapping whose continuation lines sit deeper.
    const next = lines[index]
    const childIndent = next !== undefined && next.indent > indent ? next.indent : indent + 2
    const [value, consumed] = parseMapping(lines, index, childIndent, { text: rest, line: current.line })
    out.push(value)
    index = consumed
  }
  return [out, index]
}

/** Index of the colon ending a mapping key: YAML needs whitespace or the line end after it, so a URL is a scalar. */
function findColon(text: string): number {
  let quote: '"' | "'" | undefined
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (quote !== undefined) {
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === ':' && (index + 1 === text.length || /\s/u.test(text[index + 1]!))) return index
  }
  return -1
}

function parseScalar(text: string, line: number): unknown {
  if (text === 'null' || text === '~') return null
  if (text === 'true') return true
  if (text === 'false') return false
  // Empty flow collections are the one flow form the shared documents use.
  if (text === '[]') return []
  if (text === '{}') return {}
  if (/^-?\d+$/u.test(text)) return Number.parseInt(text, 10)
  if (/^-?\d+\.\d+$/u.test(text)) return Number.parseFloat(text)
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return unquote(text)
  }
  if (text.startsWith('"') || text.startsWith("'")) {
    throw new PairingDocumentError('unterminated quoted scalar', line)
  }
  return text
}

function unquote(text: string): string {
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    const inner = text.slice(1, -1)
    // Windows path spellings (drive-qualified `C:\...` or a leading UNC
    // backslash): keep single backslashes literal so `"C:\new\app"` and
    // `"C:\temp\foo"` are not corrupted into newline/tab characters. Doubled
    // backslashes (proper YAML/JSON escaping from the generator) collapse.
    if (/^(?:[A-Za-z]:[\\/]|\\)/u.test(inner)) {
      return inner.replace(/\\\\/gu, '\\').replace(/\\"/gu, '"')
    }
    return inner.replace(/\\(["\\ntr])/gu, (_match, escape: string) => {
      if (escape === 'n') return '\n'
      if (escape === 't') return '\t'
      if (escape === 'r') return '\r'
      return escape
    })
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/gu, "'")
  }
  return text
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
