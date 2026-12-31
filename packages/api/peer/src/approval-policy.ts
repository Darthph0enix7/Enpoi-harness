/**
 * Who asked for a chat's current turn, and whether a permission request or
 * question from that chat really needs the user.
 *
 * The classification reuses the existing danger and permission vocabulary
 * (`classifyDangerousCommand`, workspace roots, sandbox escalation) instead of
 * a hardcoded per-tool list. The owner can extend or narrow it through the
 * `needsUser` peer config.
 *
 * @module @deepseek-ai/dsh-api-peer/approval-policy
 */

import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { classifyDangerousCommand, isWithinAny } from './remote-exec/policy.ts'
import type { PeerPairing, PeerRequester } from './types.ts'

/** Owner-configurable policy deciding which requests need the user. */
export interface NeedsUserPolicy {
  /** Master switch; false disables every category (default true). */
  readonly enabled?: boolean
  /** Per-category switches; omitted categories default to true. */
  readonly categories?: {
    /** Destructive commands and deletions. */
    readonly destructive?: boolean
    /** Access outside the session workspace / allowed roots, or sandbox escalation. */
    readonly outsideWorkspace?: boolean
    /** Credentials, secrets, keys, and tokens. */
    readonly credentials?: boolean
    /** USB stick approvals. */
    readonly stick?: boolean
  }
  /** Extra tool names that always need the user. */
  readonly tools?: string[]
  /** Extra substring or `/regex/flags` patterns that always need the user. */
  readonly patterns?: string[]
}

/** One question item as the classifier reads it. */
export interface NeedsUserQuestion {
  readonly id?: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly multiSelect?: boolean
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly intent?: { readonly kind?: string }
}

/** Input to {@link classifyNeedsUser}. */
export interface NeedsUserInput {
  readonly kind: 'approval' | 'question'
  readonly toolName?: string
  readonly reason?: string
  readonly arguments?: unknown
  readonly questions?: readonly NeedsUserQuestion[]
  readonly cwd?: string
  readonly allowedRoots?: readonly string[]
  readonly stick?: boolean
  readonly policy?: NeedsUserPolicy
}

/** Classification result carried on every forwarded request. */
export interface NeedsUserDecision {
  readonly needsUser: boolean
  readonly reason?: string
}

/** Path-like tool names whose path argument is checked against the allowed area. */
const PATH_TOOLS = new Set([
  'read', 'write', 'edit', 'apply_patch', 'glob', 'grep',
  'peer_fs_read', 'peer_fs_write', 'peer_fs_edit', 'peer_fs_list', 'peer_fs_stat', 'peer_fs_grep',
  'peer.exec.fsRead', 'peer.exec.fsWrite', 'peer.exec.fsList', 'peer.exec.fsStat', 'peer.exec.fsGlob', 'peer.exec.fsGrep',
])

/** Shell-like tool names whose command is checked by the danger classifier. */
const SHELL_TOOLS = new Set(['bash', 'shell', 'exec', 'peer_exec', 'peer.exec.run', 'peer.exec.exec'])

/** Credential-looking path segments (case-insensitive). */
const CREDENTIAL_PATH = new RegExp([
  '(?:^|[/\\\\])(?:',
  '\\.ssh|\\.aws|\\.gnupg|\\.kube|\\.docker|\\.config[/\\\\]gcloud|',
  '\\.netrc|\\.pgpass|\\.npmrc|\\.pypirc|\\.git-credentials|\\.env(?:\\.[^/\\\\]*)?|',
  'id_rsa|id_ed25519|id_ecdsa|credentials|secrets?|keychain|login\\.keychain|shadow|passwd',
  ')(?:[/\\\\]|$)',
].join(''), 'iu')

/** Credential-looking words in free text. */
const CREDENTIAL_TEXT = new RegExp([
  '\\b(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential|',
  'private[_-]?key|bearer|passphrase)\\b|\\.env\\b',
].join(''), 'iu')

/** Credential-looking argument keys. */
const CREDENTIAL_KEYS = new Set([
  'password', 'passwd', 'secret', 'token', 'apikey', 'api_key', 'authorization', 'cookie',
  'credential', 'credentials', 'privatekey', 'private_key', 'passphrase',
])

/** Destructive words in a question or reason. */
const DESTRUCTIVE_TEXT = /\b(?:delete|remove|erase|wipe|destroy|overwrite|format|drop\s+table|truncate|rm\s+-rf)\b/iu

/**
 * Whether a pairing is one of the owner's own full-access devices: a
 * user-owned symmetric pair at full-control exposure with all-session access,
 * never a USB stick, worker, or restricted pairing.
 * @param pairing - pairing entry to test.
 * @returns true only for a full-access owner device.
 */
export function isFullAccessPairing(pairing: PeerPairing): boolean {
  return pairing.stick !== true
    && pairing.worker === undefined
    && pairing.exposure === 'debug'
    && pairing.localPairId !== undefined
    && (pairing.sessionAccess ?? 'all') === 'all'
}

/**
 * Read who started the chat or sent its current query from the session log.
 * The last `user/message` with a peer participant is an agent request; any
 * other user message (or no message yet) is the user.
 * @param session - session whose durable log is read.
 * @returns the requester view carried on forwarded requests.
 */
export function requesterOf(session: {
  readonly ownEvents?: () => readonly { readonly type?: string; readonly data?: unknown }[]
} | undefined): PeerRequester {
  const events = session?.ownEvents?.() ?? []
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'user/message') continue
    const data = event.data as Record<string, unknown> | undefined
    const source = data?.source as Record<string, unknown> | undefined
    if (source?.kind !== 'user') continue
    const participant = source.participant as Record<string, unknown> | undefined
    if (participant?.kind === 'peer') {
      const device = nonEmpty(participant.label) ?? nonEmpty(participant.device) ?? nonEmpty(participant.name)
      const sessionId = nonEmpty(participant.sessionId)
      return {
        kind: 'agent',
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(device === undefined ? {} : { device }),
      }
    }
    return { kind: 'user' }
  }
  return { kind: 'user' }
}

/**
 * Read the parsed arguments of one trusted tool call from the session log.
 * @param session - session that owns the tool call.
 * @param callId - exact tool call id.
 * @param toolName - tool name the call must match.
 * @returns parsed arguments, or undefined when the call is absent or malformed.
 */
export function toolCallArguments(
  session: { readonly ownEvents?: () => readonly { readonly type?: string; readonly data?: unknown }[] } | undefined,
  callId: string | undefined,
  toolName: string,
): unknown {
  if (session === undefined || callId === undefined || callId === '') return undefined
  const events = session.ownEvents?.() ?? []
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    const data = event?.data as Record<string, unknown> | undefined
    if (event?.type !== 'tool/call' || data?.callId !== callId || data?.name !== toolName) continue
    const raw = data.arguments
    if (typeof raw !== 'string') return undefined
    try { return JSON.parse(raw) } catch { return undefined }
  }
  return undefined
}

/**
 * Classify whether one forwarded request really needs the user.
 * @param input - ask kind, tool, arguments, questions, workspace, and policy.
 * @returns `needsUser` and a short human reason when true.
 */
export function classifyNeedsUser(input: NeedsUserInput): NeedsUserDecision {
  const policy = input.policy
  if (policy?.enabled === false) return { needsUser: false }
  const categories = policy?.categories ?? {}
  const destructive = categories.destructive !== false
  const outsideWorkspace = categories.outsideWorkspace !== false
  const credentials = categories.credentials !== false
  const stick = categories.stick !== false

  if (stick && input.stick === true) {
    return { needsUser: true, reason: 'USB stick approval' }
  }
  if (input.toolName !== undefined && policy?.tools?.includes(input.toolName) === true) {
    return { needsUser: true, reason: `tool ${input.toolName} is configured to need the user` }
  }
  const text = searchableText(input)
  if (policy?.patterns !== undefined) {
    for (const pattern of policy.patterns) {
      if (matchesPattern(text, pattern)) {
        return { needsUser: true, reason: `matches configured pattern ${JSON.stringify(pattern)}` }
      }
    }
  }
  if (credentials) {
    const credential = credentialReason(input)
    if (credential !== undefined) return { needsUser: true, reason: credential }
  }
  if (destructive) {
    const danger = destructiveReason(input)
    if (danger !== undefined) return { needsUser: true, reason: danger }
  }
  if (outsideWorkspace) {
    const outside = outsideReason(input)
    if (outside !== undefined) return { needsUser: true, reason: outside }
  }
  if (input.kind === 'question') {
    const question = questionReason(input)
    if (question !== undefined) return { needsUser: true, reason: question }
  }
  return { needsUser: false }
}

/** Redact likely credential material from a short freeform string. */
export function redactApprovalText(value: string, max = 2000): string {
  const redacted = value
    .replace(/\/\/[^\s/@:]+:[^\s/@]+@/gu, '//[redacted]@')
    .replace(/\b(?:bearer|basic)\s+[A-Z0-9._~+/-]+=*/giu, '[redacted-auth]')
    .replace(/\b(password|passwd|token|secret|api[_-]?key|authorization|cookie|credential|passphrase)\s*[:=]\s*["']?[^\s"']+/giu, '$1=[redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/gu, '[redacted]')
  return redacted.length <= max ? redacted : `${redacted.slice(0, max - 3)}...`
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function searchableText(input: NeedsUserInput): string {
  const parts: string[] = []
  if (input.reason !== undefined) parts.push(input.reason)
  if (input.arguments !== undefined) {
    try { parts.push(JSON.stringify(input.arguments)) } catch { /* ignore */ }
  }
  for (const question of input.questions ?? []) {
    parts.push(question.question)
    if (question.detail !== undefined) parts.push(question.detail)
    if (question.header !== undefined) parts.push(question.header)
    for (const option of question.options ?? []) {
      parts.push(option.label)
      if (option.description !== undefined) parts.push(option.description)
    }
  }
  return parts.join('\n')
}

function matchesPattern(text: string, pattern: string): boolean {
  if (typeof pattern !== 'string' || pattern.length === 0) return false
  if (pattern.startsWith('/') && pattern.length >= 3) {
    const last = pattern.lastIndexOf('/')
    if (last > 0) {
      const flags = pattern.slice(last + 1)
      if (/^[gimsuy]*$/u.test(flags)) {
        try { return new RegExp(pattern.slice(1, last), flags).test(text) } catch { /* fall through */ }
      }
    }
  }
  return text.includes(pattern)
}

function credentialReason(input: NeedsUserInput): string | undefined {
  const args = record(input.arguments)
  if (args !== undefined) {
    for (const key of Object.keys(args)) {
      if (CREDENTIAL_KEYS.has(key.toLowerCase())) return `credentials: argument ${key}`
    }
    for (const key of ['path', 'file_path', 'target', 'cwd']) {
      const value = args[key]
      if (typeof value === 'string' && CREDENTIAL_PATH.test(value)) return `credentials: path ${value}`
    }
    const command = args.command
    if (typeof command === 'string' && (CREDENTIAL_PATH.test(command) || CREDENTIAL_TEXT.test(command))) {
      return 'credentials: command touches secrets'
    }
    for (const key of ['url', 'query']) {
      const value = args[key]
      if (typeof value === 'string' && (CREDENTIAL_PATH.test(value) || CREDENTIAL_TEXT.test(value)
        || /\/\/[^\s/@:]+:[^\s/@]+@/u.test(value))) {
        return `credentials: ${key} carries secrets`
      }
    }
  }
  if (input.reason !== undefined && CREDENTIAL_TEXT.test(input.reason)) return 'credentials: reason mentions secrets'
  for (const question of input.questions ?? []) {
    const text = [question.question, question.detail ?? '', question.header ?? '', ...(question.options ?? []).flatMap(option => [option.label, option.description ?? ''])].join(' ')
    if (CREDENTIAL_TEXT.test(text)) return 'credentials: question asks for a secret'
  }
  return undefined
}

function destructiveReason(input: NeedsUserInput): string | undefined {
  const args = record(input.arguments)
  const tool = input.toolName ?? ''
  if (args !== undefined) {
    const command = typeof args.command === 'string' ? args.command : undefined
    if (command !== undefined && (SHELL_TOOLS.has(tool) || tool === '')) {
      const danger = classifyDangerousCommand(command)
      if (danger !== undefined) return `destructive command: ${danger.reason}`
      if (/\brm\b|\brmdir\b|\bdel\b|\berase\b|\bremove-item\b|\btruncate\b|\bshred\b/iu.test(command)) {
        return 'destructive command: deletion'
      }
    }
    if (tool === 'apply_patch' && typeof args.patch === 'string' && /\*\*\* Delete File:/u.test(args.patch)) {
      return 'destructive action: deletes a file'
    }
    if (tool === 'write' || tool === 'peer_fs_write' || tool === 'peer.exec.fsWrite') {
      if (args.content === '') return 'destructive action: empties a file'
    }
  }
  if (input.kind === 'question') {
    for (const question of input.questions ?? []) {
      const text = [question.question, question.detail ?? '', ...(question.options ?? []).map(option => option.label)].join(' ')
      if (DESTRUCTIVE_TEXT.test(text)) return 'destructive action: question asks to confirm a destructive step'
    }
  }
  return undefined
}

function outsideReason(input: NeedsUserInput): string | undefined {
  const args = record(input.arguments)
  if (args !== undefined) {
    const escalation = args.sandbox_permissions
    if (typeof escalation === 'string' && escalation !== '') {
      return `access outside the allowed area: sandbox escalation to ${escalation}`
    }
  }
  const tool = input.toolName ?? ''
  if (args === undefined) return undefined
  const roots = allowedRootsOf(input)
  if (roots === undefined) return undefined
  const base = input.cwd ?? roots[0]
  const check = (rawPath: string): string | undefined => {
    if (rawPath === '') return undefined
    const absolute = isAbsolute(rawPath) ? rawPath : resolve(base ?? homedir(), rawPath)
    return isWithinAny(absolute, roots) ? undefined : `access outside the allowed area: ${rawPath}`
  }
  if (PATH_TOOLS.has(tool)) {
    const rawPath = typeof args.path === 'string' ? args.path
      : typeof args.file_path === 'string' ? args.file_path
        : typeof args.target === 'string' ? args.target
          : undefined
    if (rawPath !== undefined) {
      const outside = check(rawPath)
      if (outside !== undefined) return outside
    }
  }
  for (const key of ['cwd', 'workdir']) {
    const value = args[key]
    if (typeof value === 'string') {
      const outside = check(value)
      if (outside !== undefined) return outside
    }
  }
  return undefined
}

function allowedRootsOf(input: NeedsUserInput): readonly string[] | undefined {
  const configured = input.allowedRoots
  if (configured !== undefined) {
    if (configured.includes('*')) return undefined
    const expanded = configured.map(expandHome).filter(root => root !== '')
    if (expanded.length > 0) return expanded
  }
  if (input.cwd !== undefined && input.cwd !== '') return [expandHome(input.cwd)]
  return undefined
}

function expandHome(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return resolve(homedir(), value.slice(2))
  return value
}

function questionReason(input: NeedsUserInput): string | undefined {
  for (const question of input.questions ?? []) {
    if (question.intent?.kind === 'plan-review') return 'plan review needs the user'
  }
  return undefined
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}
