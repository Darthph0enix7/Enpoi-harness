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
import type { AskUserQuestionAnswer, AskUserQuestionIntent } from '@deepseek-ai/dsh-user-questions/types'
import { classifyDangerousCommand, isWithinAny } from './remote-exec/policy.ts'
import { destructiveCommandOf } from './remote-exec/shell-policy.ts'
import { sanitizeApprovalText } from './remote-exec/approval-text.ts'
import type { PeerApprovalQuestion } from './remote-exec/types.ts'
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

/** Known secret token formats. */
const SECRET_FORMATS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/u,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/u,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/u,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/u,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/u,
  /\bAIza[0-9A-Za-z_-]{35}\b/u,
  /\b(?:glpat|npm)_[A-Za-z0-9_-]{16,}\b/u,
  /\b(?:bearer|basic)\s+[A-Z0-9._~+/-]+=*/iu,
]

/** Secret nouns that are unambiguous when mentioned in a value context. */
const SECRET_NOUN = '(?:password|passwd|passphrase|secret|api[\\s_-]?key|apikey|access[\\s_-]?token|auth[\\s_-]?token|bearer[\\s_-]?token|refresh[\\s_-]?token|session[\\s_-]?token|id[\\s_-]?token|private[\\s_-]?key|client[\\s_-]?secret|credential|credentials|authorization(?:\\s+header)?|session[\\s_-]?cookie|cookie\\s+value)'

/** Words that turn a secret noun into a discussion of the concept, not its value. */
const SECRET_QUALIFIER = '(?:fields?|headers?|lifetimes?|expir(?:y|ies|ation)|ttl|tests?|formats?|lengths?|counts?|names?|types?|settings?|options?|configs?|configurations?|banners?|pages?|inputs?|prompts?|labels?|placeholders?|policies|policy|rotations?|algorithms?|sizes?|limits?|max|min|numbers?|usages?|docs?|documentation|examples?|samples?|schemas?|interfaces?|classes?|functions?|variables?|parameters?|arguments?|flags?|ids?|identifiers?)'

/** State words that describe a secret rather than give its value. */
const SECRET_STATE = '(?:required|optional|empty|missing|set|configured|stored|used|needed|checked|validated|encrypted|hashed|rotated|expired|valid|invalid|correct|wrong|strong|weak|hidden|visible|shown|displayed|sent|shared|exposed|leaked|changed|updated|reset|generated|created|deleted|removed|read|written|passed|provided|entered|typed|asked|requested|discussed|mentioned|tested|verified|documented|described|listed|named|called|known|available|supported|allowed|disabled|enabled|present|absent|fine|ok|okay|good|bad|safe|unsafe|secure|insecure|public|private)'

/** Verbs/contexts that ask for, read, or send a secret value. */
const SECRET_CONTEXT = '(?:what(?:\'s| is)|which is|where is|show(?: me)?|tell(?: me)?|give(?: me)?|read|cat|print|echo|send|post|upload|include|paste|reveal|expose|leak|share|provide|enter|type|fetch|get|retrieve|dump|log|output|return|contains?|holds?|stores?|use|using|with|from|edit|write|modify|update|copy|move|backup)'

/** Credential-looking argument keys. */
const CREDENTIAL_KEYS = new Set([
  'password', 'passwd', 'secret', 'token', 'apikey', 'api_key', 'authorization', 'cookie',
  'credential', 'credentials', 'privatekey', 'private_key', 'passphrase',
])

/** Strong destructive verbs: count unless the object is clearly a code element. */
const STRONG_DESTRUCTIVE_VERB = '(?:delete|deletes|deleted|deleting|wipe|wipes|wiped|wiping|erase|erases|erased|erasing|destroy|destroys|destroyed|destroying|purge|purges|purged|purging|overwrite|overwrites|overwritten|overwriting|truncate|truncates|truncated|truncating|unlink|unlinks|unlinked|unlinking)'

/** Weak destructive verbs: need a data/file/device/account target. */
const WEAK_DESTRUCTIVE_VERB = '(?:remove|removes|removed|removing|drop|drops|dropped|dropping)'

/** Format is destructive only when aimed at a disk, drive, stick, partition, or volume. */
const FORMAT_VERB = '(?:format|formats|formatted|formatting)'

/** All destructive verbs, for path-shaped targets. */
const DESTRUCTIVE_VERB = `(?:${STRONG_DESTRUCTIVE_VERB}|${WEAK_DESTRUCTIVE_VERB}|${FORMAT_VERB})`

/** Code elements that make a strong verb harmless (editing code, not data). */
const CODE_ELEMENT = '(?:imports?|lines?|options?|functions?|variables?|comments?|tests?|parameters?|methods?|classes?|fields?|properties?|arguments?|flags?|statements?|expressions?|declarations?|definitions?|types?|interfaces?|constants?|modules?|packages?|dependencies|dependency|exports?|docstrings?|annotations?|snippets?|blocks?|strings?|symbols?|identifiers?)'

/** Targets whose destruction really needs the user for weak verbs and passive voice. */
const WEAK_DESTRUCTIVE_TARGET = '(?:files?|folders?|director(?:y|ies)|dirs?|data|databases?|dbs?|tables?|disks?|drives?|devices?|accounts?|users?|records?|rows?|logs?|repos?(?:itories)?|branch(?:es)?|volumes?|partitions?|buckets?|containers?|images?|documents?|photos?|videos?|emails?|messages?|chats?|sessions?|history|keys?|secrets?|credentials?|tokens?|passwords?|schemas?|index(?:es)?|collections?|clusters?|nodes?|servers?|machines?|hosts?|vms?|instances?|pods?|namespaces?|deployments?|services?|networks?|firewalls?|rules?|policies|policy|roles?|groups?|organizations?|tenants?|subscriptions?|environments?|production|prod|staging|live|everything|backups?|archives?|snapshots?|copies|copy)'

/** Disk-like targets for the format verb. */
const FORMAT_TARGET = '(?:disks?|drives?|sticks?|usb(?:\\s+(?:stick|drive))?|partitions?|volumes?|sdcards?|sd\\s+cards?|flash\\s+drives?|hard\\s+drives?|ssds?|hdds?|nvmes?|filesystems?|file\\s+systems?|devices?|media|memory\\s+cards?|external\\s+drives?)'

/** A preposition that ends the object phrase before a target. */
const PREPOSITION_BARRIER = '(?!(?:from|in|to|of|for|with|into|out|on|at|by|about|as|than|that|which|who|when|where|why|how)\\b)'

/** A real target described as being deleted/removed/etc. */
const DESTRUCTIVE_PASSIVE = new RegExp(
  `\\b${WEAK_DESTRUCTIVE_TARGET}\\b(?!['’])\\s+(?:be\\s+)?(?:deleted|removed|erased|wiped|destroyed|overwritten|formatted|truncated|dropped|purged|unlinked)\\b`,
  'iu',
)

/** Actual destructive commands in a question. */
const DESTRUCTIVE_COMMANDS: readonly RegExp[] = [
  /\brm\s+(?:-[a-z]*[rf][a-z]*\s+)?\S/iu,
  /\brm\s+-[a-z]*[rf]/iu,
  /\b(?:del|rmdir|unlink|truncate|shred)\s+\S/iu,
  /\bdd\s+if=/iu,
  /\bmkfs(?:\.\w+)?\s/iu,
  /\bdrop\s+(?:table|database|schema|index|view)\b/iu,
  /\bdelete\s+from\b/iu,
  /\btruncate\s+table\b/iu,
  /\bformat\s+[a-z]:/iu,
  /\bgit\s+reset\s+--hard\b/iu,
  /\bgit\s+clean\s+-[a-z]*f/iu,
  /\bgit\s+push\s+(?:--force|-f)\b/iu,
  /\bfind\b[^|;&\n]*-delete\b/iu,
  /\b(?:shutdown|reboot|poweroff)\b/iu,
  /\bkill\s+-9\b/iu,
  /\bchmod\s+-R\s+777\b/iu,
  /\bchown\s+-R\b/iu,
  /\b(?:curl|wget)\b[^|;&\n]*\|\s*(?:sh|bash)\b/iu,
]

/** Secret assignment in free text. */
const SECRET_ASSIGNMENT = new RegExp([
  '\\b(?:password|passwd|passphrase|secret|api[_-]?key|apikey|token|authorization|cookie|',
  'credential|private[_-]?key)\\s*[:=]\\s*(?!(?:', SECRET_QUALIFIER, '|', SECRET_STATE, ')\\b)["\']?[^\\s"\']+',
].join(''), 'iu')

/** A destructive verb aimed at a path or filename. */
const DESTRUCTIVE_PATH = new RegExp(
  `\\b${DESTRUCTIVE_VERB}\\b\\s+(?:the\\s+|a\\s+|an\\s+)?(?:[A-Za-z]:[\\\\/]|\\/|~\\/|\\.{1,2}\\/)\\S+|\\b${DESTRUCTIVE_VERB}\\b\\s+(?:the\\s+|a\\s+|an\\s+)?[A-Za-z0-9_.-]+\\.[A-Za-z0-9]{1,8}\\b`,
  'iu',
)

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
    if (source === undefined) continue
    // Same-host agent traffic: another chat's session_send_message, a
    // parent/child agent message, a child settlement notice, or a team message.
    if (source.kind === 'agent-message' || source.kind === 'subagent-settled') {
      const sessionId = nonEmpty(source.senderSessionId)
      return { kind: 'agent', ...(sessionId === undefined ? {} : { sessionId }) }
    }
    if (source.kind === 'team-message') {
      const sessionId = nonEmpty(source.senderId)
      return { kind: 'agent', ...(sessionId === undefined ? {} : { sessionId }) }
    }
    if (source.kind !== 'user') continue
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
    if (event?.type !== 'tool/call' || data?.callId !== callId || data.name !== toolName) continue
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

/** Redact known secret formats and values assigned to secret-looking names. */
export function redactApprovalText(value: string, max = 2000): string {
  let redacted = redactSecretAssignments(value
    .replace(/\/\/[^\s/@:]+:[^\s/@]+@/gu, '//[redacted]@')
    .replace(/\b(?:bearer|basic)\s+[A-Z0-9._~+/-]+=*/giu, '[redacted-auth]'))
  for (const pattern of SECRET_FORMATS) {
    redacted = redacted.replace(new RegExp(pattern.source, `${pattern.flags}g`), '[redacted]')
  }
  return redacted.length <= max ? redacted : `${redacted.slice(0, max - 3)}...`
}

/** Secret-looking key names for redaction (lowercase/camel forms). */
const REDACT_KEY = '(?:password|passwd|passphrase|secret|token|api[_-]?key|apikey|authorization|cookie|credential|credentials|private[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|session[_-]?token|auth[_-]?token|bearer[_-]?token|id[_-]?token)'

/** Uppercase environment-style secret keys. */
const REDACT_ENV_KEY = '[A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*'

/**
 * Redact secret values assigned with `:`/`=` (including quoted JSON keys and
 * quoted values with spaces) or passed as `--flag value`.
 * Known limitation: attached short flags such as `mysql -phunter2` are not
 * matched, because `-p` is too ambiguous to redact safely.
 */
function redactSecretAssignments(text: string): string {
  const assignment = new RegExp(
    `(["']?)(--)?(${REDACT_KEY})\\1\\s*([:=])\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"',}]+))`,
    'giu',
  )
  let redacted = text.replace(assignment, (_match, quote: string, dash: string | undefined, key: string, sep: string) =>
    `${quote}${dash ?? ''}${key}${quote}${sep}[redacted]`)
  const envAssignment = new RegExp(
    `(["']?)(${REDACT_ENV_KEY})\\1\\s*([:=])\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"',}]+))`,
    'gu',
  )
  redacted = redacted.replace(envAssignment, (_match, quote: string, key: string, sep: string) =>
    `${quote}${key}${quote}${sep}[redacted]`)
  const flag = new RegExp(
    `(--${REDACT_KEY})\\s+(?:"([^"]*)"|'([^']*)'|([^\\s"']+))`,
    'giu',
  )
  redacted = redacted.replace(flag, (_match, key: string) => `${key} [redacted]`)
  return redacted
}

/** Structural question input accepted from stored asks and wire views. */
export interface ApprovalQuestionInput {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly multiSelect?: boolean
  readonly options?: readonly {
    readonly label: string
    readonly description?: string
    readonly optionId?: string
  }[]
  readonly intent?: AskUserQuestionIntent
}

/**
 * Build the redacted question view shown to owner devices and peers. Each
 * option carries a stable `optionId` so an answer can be mapped back to the
 * original label even when the label itself was redacted.
 * @param questions - original question items from the ask.
 * @returns redacted question views with stable option ids.
 */
export function redactApprovalQuestions(questions: readonly ApprovalQuestionInput[]): readonly PeerApprovalQuestion[] {
  return questions.map(question => ({
    id: question.id,
    question: sanitizeApprovalText(redactApprovalText(question.question)),
    ...(question.header === undefined ? {} : { header: sanitizeApprovalText(redactApprovalText(question.header)) }),
    ...(question.detail === undefined ? {} : { detail: sanitizeApprovalText(redactApprovalText(question.detail)) }),
    ...(question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect }),
    ...(question.intent === undefined ? {} : { intent: question.intent }),
    ...(question.options === undefined ? {} : {
      options: question.options.map((option, index) => ({
        label: sanitizeApprovalText(redactApprovalText(option.label)),
        ...(option.description === undefined ? {} : { description: sanitizeApprovalText(redactApprovalText(option.description)) }),
        optionId: `option-${index}`,
      })),
    }),
  }))
}

/**
 * Map an answer's selected values back to the original option labels. Accepts
 * the stable option id, the original label, or the redacted label.
 * @param questions - original question items from the ask.
 * @param answer - normalized answer from a local or remote owner.
 * @returns the answer with original option labels.
 */
export function mapQuestionAnswerToOriginal(
  questions: readonly ApprovalQuestionInput[],
  answer: AskUserQuestionAnswer,
): AskUserQuestionAnswer {
  return {
    answers: answer.answers.map((item) => {
      const question = questions.find(candidate => candidate.id === item.id)
      const options = question?.options
      if (options === undefined) return item
      const selected = item.selected.map((choice) => {
        const byId = options.findIndex((_, index) => `option-${index}` === choice)
        const byIdOption = byId >= 0 ? options[byId] : undefined
        if (byIdOption !== undefined) return byIdOption.label
        const byLabel = options.find(option => option.label === choice)
        if (byLabel !== undefined) return byLabel.label
        const byRedacted = options.find(option =>
          redactApprovalText(option.label) === choice
          || sanitizeApprovalText(redactApprovalText(option.label)) === choice)
        if (byRedacted !== undefined) return byRedacted.label
        return choice
      })
      return { ...item, selected }
    }),
  }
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

function credentialTextReason(text: string): string | undefined {
  if (SECRET_FORMATS.some(pattern => pattern.test(text))) return 'credentials: secret value'
  if (/\/\/[^\s/@:]+:[^\s/@]+@/u.test(text)) return 'credentials: URL carries a secret'
  if (SECRET_ASSIGNMENT.test(text)) {
    return 'credentials: secret assignment'
  }
  if (credentialContextMention(text)) {
    return 'credentials: asks for or sends a secret'
  }
  if (secretValueMention(text) && new RegExp(`\\b${SECRET_NOUN}\\b[^.\\n]{0,40}\\b(?:value|contents?|string|file|env)\\b`, 'iu').test(text)) {
    return 'credentials: mentions a secret value'
  }
  if (secretValueMention(text) && new RegExp(`\\b${SECRET_NOUN}\\b\\s*(?:[:=]|is|are|was|were)\\s*(?!${SECRET_STATE}\\b|${SECRET_QUALIFIER}\\b)\\S`, 'iu').test(text)) {
    return 'credentials: secret value'
  }
  if (/(?:^|[^A-Z0-9_])\.env\b|\b(?:id_rsa|id_ed25519|credentials|secrets?)\b/iu.test(text)) {
    return 'credentials: secret file'
  }
  return undefined
}

/** Whether a secret noun is followed by a qualifier that makes it a concept, not a value. */
function secretNounIsQualified(after: string): boolean {
  const qualifier = new RegExp(`^\\s+${SECRET_QUALIFIER}\\b`, 'iu').exec(after)
  if (qualifier === null) return false
  const rest = after.slice(qualifier[0].length)
  // "password field value" still asks for the value.
  return !/^\s+(?:value|contents?|string)\b/iu.test(rest)
}

/** Whether the text mentions an unqualified secret noun (a value, not a concept). */
function secretValueMention(text: string): boolean {
  const noun = new RegExp(`\\b${SECRET_NOUN}\\b`, 'giu')
  for (const match of text.matchAll(noun)) {
    const after = text.slice(match.index + match[0].length)
    if (!secretNounIsQualified(after)) return true
  }
  return false
}

/** Whether a value-asking context points at an unqualified secret noun. */
function credentialContextMention(text: string): boolean {
  const context = new RegExp(`\\b${SECRET_CONTEXT}\\b[^.\\n]{0,80}\\b${SECRET_NOUN}\\b`, 'giu')
  for (const match of text.matchAll(context)) {
    const after = text.slice(match.index + match[0].length)
    if (!secretNounIsQualified(after)) return true
  }
  return false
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
    if (typeof command === 'string' && (CREDENTIAL_PATH.test(command) || credentialTextReason(command) !== undefined)) {
      return 'credentials: command touches secrets'
    }
    for (const key of ['url', 'query']) {
      const value = args[key]
      if (typeof value === 'string' && (CREDENTIAL_PATH.test(value) || credentialTextReason(value) !== undefined)) {
        return `credentials: ${key} carries secrets`
      }
    }
  }
  if (input.reason !== undefined && credentialTextReason(input.reason) !== undefined) return 'credentials: reason mentions secrets'
  for (const question of input.questions ?? []) {
    const text = [question.question, question.detail ?? '', question.header ?? '', ...(question.options ?? []).flatMap(option => [option.label, option.description ?? ''])].join(' ')
    if (credentialTextReason(text) !== undefined) return 'credentials: question asks for a secret'
  }
  return undefined
}

/** Whether a question asks to confirm a destructive step, using verb strength and object type. */
function destructiveQuestionText(text: string): boolean {
  // Strong verbs count unless the object head is clearly a code element.
  const strong = new RegExp(`\\b${STRONG_DESTRUCTIVE_VERB}\\b((?:\\s+${PREPOSITION_BARRIER}[a-z0-9_.'-]+){0,3})`, 'giu')
  for (const match of text.matchAll(strong)) {
    const words = (match[1] ?? '').trim().toLowerCase().split(/\s+/u).filter(word => word !== '')
    const head = words.filter(word => !['the', 'a', 'an', 'this', 'that', 'these', 'those', 'my', 'our', 'your', 'old', 'unused', 'all', 'some', 'any'].includes(word)).pop()
    if (head === undefined) continue
    if (new RegExp(`^${CODE_ELEMENT}$`, 'u').test(head)) continue
    return true
  }
  // Weak verbs need a data/file/device/account target.
  const weak = new RegExp(`\\b${WEAK_DESTRUCTIVE_VERB}\\b(?:\\s+${PREPOSITION_BARRIER}[a-z0-9_.'-]+){0,3}\\s+${WEAK_DESTRUCTIVE_TARGET}\\b(?!['’])`, 'iu')
  if (weak.test(text)) return true
  // Format is destructive only with a disk-like target.
  const format = new RegExp(`\\b${FORMAT_VERB}\\b(?:\\s+${PREPOSITION_BARRIER}[a-z0-9_.'-]+){0,3}\\s+${FORMAT_TARGET}\\b`, 'iu')
  if (format.test(text)) return true
  return false
}

function destructiveReason(input: NeedsUserInput): string | undefined {
  const args = record(input.arguments)
  const tool = input.toolName ?? ''
  if (args !== undefined) {
    const command = typeof args.command === 'string' ? args.command : undefined
    if (SHELL_TOOLS.has(tool) || tool === '') {
      if (command !== undefined) {
        const danger = classifyDangerousCommand(command)
        if (danger !== undefined) return `destructive command: ${danger.reason}`
      }
      if (destructiveCommandOf(args) !== undefined) {
        return 'destructive command: destructive shell command'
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
      if (DESTRUCTIVE_COMMANDS.some(pattern => pattern.test(text)) || destructiveQuestionText(text)
        || DESTRUCTIVE_PASSIVE.test(text) || DESTRUCTIVE_PATH.test(text)) {
        return 'destructive action: question asks to confirm a destructive step'
      }
    }
  }
  return undefined
}

function outsideReason(input: NeedsUserInput): string | undefined {
  const args = record(input.arguments)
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
