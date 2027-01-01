/**
 * Wire and policy types for the native remote-execution service (`peer.exec.*`).
 *
 * Mode A of the peer-to-peer vision: a paired device may use another device's
 * terminal, filesystem, and OS facts as if they were local. Every call is
 * authenticated against the same pairing document the session API uses, and
 * every command is gated by a per-pair policy, a workspace-root path policy,
 * a deny list, and a bounded audit log.
 *
 * @module @deepseek-ai/dsh-api-peer/remote-exec/types
 */

/** How much native execution a pair exposes: none, ask-per-action, or unprompted. */
export type PeerExecMode = 'off' | 'ask' | 'allow'

/**
 * Per-pair native-execution policy, read from the pairing entry's `exec`
 * block (data-driven; a user-owned symmetric pair with no block defaults to
 * `ask`). Unknown fields fail host load in the pairing parser.
 */
export interface PeerExecPolicy {
  /** Mode; defaults to `ask`. */
  readonly mode?: PeerExecMode
  /** Absolute workspace roots a path must resolve inside; empty/absent means the home directory. */
  readonly workspaceRoots?: readonly string[]
  /** Absolute paths that stay unreachable through `peer.exec.fs*` even inside a root. */
  readonly denyPaths?: readonly string[]
  /** Extra `bash`-like patterns always blocked (substring or `/regex/flags`). */
  readonly denyPatterns?: readonly string[]
  /** Optional argv[0] allowlist (tool names on PATH, e.g. `git`, `node`). Empty/absent allows any. */
  readonly allowedTools?: readonly string[]
  /** Let the calling agent answer an `ask` itself through `peer.exec.answer` (in addition to the target UI). */
  readonly forwardAsk?: boolean
  /** Per-call stdout+stderr byte cap; defaults to 1 MiB. */
  readonly maxOutputBytes?: number
  /** Per-call timeout ceiling in milliseconds; defaults to 120000. */
  readonly maxTimeoutMs?: number
}

/** Identity of the authenticated caller, resolved from the pairing document. */
export interface PeerExecCaller {
  /** Pairing alias on this (the serving) host. */
  readonly alias: string
  /** Device name of the caller (its stable device id, for logs/audit). */
  readonly device: string
  /** Human-facing name of the caller (the pair alias), for cards and prose. */
  readonly name: string
  /** Pairing peer device id, when the entry carries one. */
  readonly peerId?: string
}

/** Request for `peer.exec.handshake`: describes the caller's policy without running anything. */
export interface PeerExecHandshakeRequest {
  /** Optional alias hint; the bearer token already selects the pairing. */
  readonly alias?: string
}

/** Handshake facts so a caller can decide what to attempt before running. */
export interface PeerExecHandshakeValue {
  readonly supported: true
  readonly caller: string
  readonly mode: PeerExecMode
  readonly workspaceRoots: readonly string[]
  readonly forwardAsk: boolean
  readonly maxOutputBytes: number
  readonly maxTimeoutMs: number
  readonly capabilities: readonly string[]
  readonly harnessVersion: string
  readonly platform: string
  readonly arch: string
}

/** One `peer.exec.run` invocation. */
export interface PeerExecRunRequest {
  /** Shell command run through the platform shell. */
  readonly command: string
  /** Working directory; defaults to the first workspace root. Must resolve inside a workspace root. */
  readonly cwd?: string
  /** Extra environment variables merged over the host environment. */
  readonly env?: Readonly<Record<string, string>>
  /** Wall-clock timeout in milliseconds, clamped to the policy ceiling. */
  readonly timeoutMs?: number
  /** Data written to the child's stdin, then the stream is closed. */
  readonly stdin?: string
  /** Optional alias hint; the bearer token already selects the pairing. */
  readonly alias?: string
  /** Optional caller-generated idempotency key; echoed in pending() and result(). */
  readonly requestId?: string
  /** Set only after the owner explicitly said yes to this exact action; recorded in the target audit entry. */
  readonly userConfirmed?: boolean
}

/** One streamed frame from `peer.exec.run`. */
export type PeerExecStreamItem =
  | {
    readonly type: 'started'
    readonly pid: number
    readonly cwd: string
    readonly command: string
    /** Executable that runs the command (`/bin/bash`, `/bin/sh`, or `cmd.exe`). */
    readonly shell: string
  }
  | {
    readonly type: 'stdout' | 'stderr'
    readonly data: string
  }
  | {
    readonly type: 'ask'
    readonly askId: string
    readonly kind: 'exec'
    readonly command: string
    readonly cwd: string
    readonly reason: string
  }
  | {
    readonly type: 'exit'
    readonly code: number | null
    readonly signal: string | null
    readonly durationMs: number
    readonly stdoutBytes: number
    readonly stderrBytes: number
    readonly truncated: boolean
    readonly cancelled: boolean
    readonly timedOut: boolean
  }

/** Buffered result of `peer.exec.exec` (a non-streaming run for simple callers). */
export interface PeerExecRunValue {
  readonly command: string
  readonly cwd: string
  /** Shell executable used for this run, so agents know the command dialect. */
  readonly shell: string
  readonly stdout: string
  readonly stderr: string
  readonly code: number | null
  readonly signal: string | null
  readonly durationMs: number
  readonly stdoutBytes: number
  readonly stderrBytes: number
  readonly truncated: boolean
  readonly cancelled: boolean
  readonly timedOut: boolean
}

/** Answer one forwarded `ask` frame; only a policy with `forwardAsk` accepts this. */
export interface PeerExecAnswerRequest {
  readonly askId: string
  readonly outcome: 'allowed-once' | 'rejected'
  readonly alias?: string
}

/** Result of `peer.exec.answer`. */
export interface PeerExecAnswerValue {
  readonly accepted: boolean
  readonly askId: string
}

/** Request for `peer.exec.fsRead`. */
export interface PeerFsReadRequest {
  readonly path: string
  /** Byte offset; defaults to 0. */
  readonly offset?: number
  /** Maximum bytes to read; clamped to the service cap. */
  readonly limit?: number
  /** Text (utf8, default) or a binary-safe base64 payload. */
  readonly encoding?: 'utf8' | 'base64'
  readonly alias?: string
}

/** Result of `peer.exec.fsRead`. */
export interface PeerFsReadValue {
  readonly path: string
  readonly size: number
  readonly offset: number
  readonly bytesRead: number
  readonly truncated: boolean
  readonly encoding: 'utf8' | 'base64'
  readonly content: string
}

/** Request for `peer.exec.fsWrite`. */
export interface PeerFsWriteRequest {
  readonly path: string
  /** UTF-8 text content. Exactly one of `content`/`base64` is required. */
  readonly content?: string
  /** Binary-safe base64 content. */
  readonly base64?: string
  /** Octal file mode for created files; defaults to 0644. */
  readonly mode?: number
  /** Create missing parent directories; defaults to false. */
  readonly createParents?: boolean
  /** Optional SHA-256 (hex) of the file content the caller expects to replace; checked after approval and immediately before writing. */
  readonly expectedSha256?: string
  readonly alias?: string
  /** Optional caller-generated idempotency key; echoed in pending() and result(). */
  readonly requestId?: string
}

/** Result of `peer.exec.fsWrite`. */
export interface PeerFsWriteValue {
  readonly path: string
  readonly bytesWritten: number
  readonly mode: number
  readonly created: boolean
  readonly atomic: boolean
}

/** One entry from `peer.exec.fsList`. */
export interface PeerFsEntry {
  readonly name: string
  readonly path: string
  readonly type: 'file' | 'dir' | 'symlink' | 'other'
  readonly size?: number
  readonly mtimeMs?: number
}

/** Request for `peer.exec.fsList`. */
export interface PeerFsListRequest {
  readonly path: string
  /** Maximum entries; clamped. */
  readonly limit?: number
  /** Include dotfiles; defaults to true. */
  readonly includeHidden?: boolean
  readonly alias?: string
}

/** Result of `peer.exec.fsList`. */
export interface PeerFsListValue {
  readonly path: string
  readonly entries: readonly PeerFsEntry[]
  readonly truncated: boolean
}

/** Request for `peer.exec.fsStat`. */
export interface PeerFsStatRequest {
  readonly path: string
  readonly alias?: string
}

/** Result of `peer.exec.fsStat`. */
export interface PeerFsStatValue {
  readonly path: string
  readonly exists: boolean
  readonly type: 'file' | 'dir' | 'symlink' | 'other' | 'missing'
  readonly size: number
  readonly mode: number
  readonly mtimeMs: number
  readonly atimeMs: number
  readonly ctimeMs: number
  readonly isSymlink: boolean
}

/** Request for `peer.exec.fsGlob`. */
export interface PeerFsGlobRequest {
  readonly pattern: string
  /** Directory the pattern is resolved under; defaults to the first workspace root. */
  readonly cwd?: string
  /** Maximum matches; clamped. */
  readonly limit?: number
  readonly alias?: string
}

/** Result of `peer.exec.fsGlob`. */
export interface PeerFsGlobValue {
  readonly pattern: string
  readonly cwd: string
  readonly matches: readonly string[]
  readonly truncated: boolean
}

/** Request for `peer.exec.fsGrep`. */
export interface PeerFsGrepRequest {
  readonly pattern: string
  /** Directory searched; defaults to the first workspace root. */
  readonly cwd?: string
  /** Optional filename glob filter (e.g. `*.ts`). */
  readonly glob?: string
  readonly ignoreCase?: boolean
  /** Treat `pattern` as a literal string instead of a regular expression. */
  readonly fixed?: boolean
  /** Maximum matching lines; clamped. */
  readonly limit?: number
  readonly alias?: string
}

/** One grep hit. */
export interface PeerFsGrepMatch {
  readonly path: string
  readonly line: number
  readonly column: number
  readonly text: string
}

/** Result of `peer.exec.fsGrep`. */
export interface PeerFsGrepValue {
  readonly pattern: string
  readonly cwd: string
  readonly engine: 'ripgrep' | 'js'
  readonly matches: readonly PeerFsGrepMatch[]
  readonly truncated: boolean
}

/** OS, shell, tool, and harness facts for `peer.exec.sysinfo`. */
export interface PeerSysinfoValue {
  readonly os: string
  readonly platform: NodeJS.Platform
  readonly release: string
  readonly arch: string
  readonly hostname: string
  readonly shell: string
  readonly path: string
  readonly pathTools: Readonly<Record<string, string | false>>
  readonly packageManagers: Readonly<Record<string, string | false>>
  readonly harnessVersion: string
  readonly nodeVersion: string
  readonly home: string
  readonly user: string
  readonly cpus: number
  readonly memoryBytes: number
  readonly uptimeSeconds: number
}

/** Approval seam a deployment (or a test) mounts as `ctx.peerExecApproval`. */
export interface PeerExecApprovalRequest {
  readonly kind: 'exec' | 'write'
  readonly caller: PeerExecCaller
  readonly command?: string
  readonly path?: string
  readonly cwd?: string
  readonly reason: string
  /** Shared ask identity minted by the exec service; the host-wide page keys on it. */
  readonly askId?: string
  /** Creation time of the shared ask, for the host-wide page's list view. */
  readonly createdAt?: number
}

/** Closed outcome of one target-local approval ask. */
export type PeerExecApprovalDecision = 'allowed-once' | 'rejected' | 'unavailable' | 'too-large'

/** Target-local human approval seam. Missing/unavailable fails closed. */
export interface PeerExecApprovalSeam {
  request(request: PeerExecApprovalRequest, signal: AbortSignal): Promise<PeerExecApprovalDecision>
}

/**
 * Optional page-facing approval seam. A host that has a local page (the USB
 * stick) provides this so an `ask` request is visible and answerable without
 * an attached Agent chat. The default seam races it with any Agent cards.
 */
export interface PeerExecApprovalPage {
  request(request: PeerExecApprovalRequest, signal: AbortSignal): Promise<PeerExecApprovalDecision>
  /** True for the USB stick's own page, which keeps its TUI Agent cards. */
  readonly stickPage?: boolean
}


/** One pending exec/write ask the calling device may answer. */
export interface PeerExecPendingAsk {
  readonly askId: string
  readonly kind: 'exec' | 'write'
  readonly command?: string
  readonly path?: string
  readonly cwd?: string
  readonly createdAt: number
  /** Caller-generated idempotency key, when the call supplied one. */
  readonly requestId?: string
}

/** Request for `peer.exec.pending`: list the caller's own pending asks. */
export interface PeerExecPendingRequest {
  readonly alias?: string
}

/** Result of `peer.exec.pending`. */
export interface PeerExecPendingValue {
  readonly asks: readonly PeerExecPendingAsk[]
}

/** Request for `peer.exec.result`: fetch the bounded result of an ask or requestId. */
export interface PeerExecResultRequest {
  readonly askId?: string
  readonly requestId?: string
  readonly alias?: string
}

/** Bounded outcome of one unary exec/write call, bound to its caller. */
export type PeerExecResultValue =
  | { readonly status: 'pending' }
  | { readonly status: 'running' }
  | { readonly status: 'done'; readonly kind: 'exec'; readonly value: PeerExecRunValue }
  | { readonly status: 'done'; readonly kind: 'write'; readonly value: PeerFsWriteValue }
  | {
    readonly status: 'failed'
    readonly error: { readonly code: string; readonly message: string; readonly reason?: string }
  }

/** Who started the chat or sent its current query (mirrors the peer wire view). */
export interface PeerApprovalRequester {
  readonly kind: 'user' | 'agent'
  readonly sessionId?: string
  readonly device?: string
}

/** One question item shown on an owner approval card. */
export interface PeerApprovalQuestion {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly multiSelect?: boolean
  readonly options?: readonly {
    readonly label: string
    readonly description?: string
    /** Stable option id used to map a redacted label back to the original option. */
    readonly optionId?: string
  }[]
  readonly intent?: import('@deepseek-ai/dsh-user-questions/types').AskUserQuestionIntent
}

/** One pending approval shown on the host-wide approvals page. */
export interface PeerApprovalView {
  readonly askId: string
  readonly kind: 'exec' | 'write' | 'approval' | 'question'
  readonly caller: string
  readonly command?: string
  readonly path?: string
  readonly cwd?: string
  readonly createdAt: number
  /** Chat that raised a session ask (absent for exec/write asks). */
  readonly sessionId?: string
  /** Device running the chat (host name for local asks, remote host for aggregated asks). */
  readonly device?: string
  /** Who started the chat or sent its current query. */
  readonly requester?: PeerApprovalRequester
  /** True when this request really needs the user (destructive, outside area, credentials, stick). */
  readonly needsUser?: boolean
  /** Human-readable reason for the request. */
  readonly reason?: string
  /** Short reason the request needs the user, when `needsUser` is true. */
  readonly needsUserReason?: string
  /** Tool the approval is about (session approval asks). */
  readonly toolName?: string
  /** Short redacted summary derived from the trusted tool-call log. */
  readonly summary?: string
  /** Questions for a session question ask. */
  readonly questions?: readonly PeerApprovalQuestion[]
  /** `local` for asks on this host, `remote` for asks aggregated from a paired host. */
  readonly source?: 'local' | 'remote'
  /** Paired host display name for an aggregated remote ask. */
  readonly host?: string
  /** Paired host device id for an aggregated remote ask. */
  readonly deviceId?: string
  /** True when the owning host could not be reached and this is the last known card. */
  readonly offline?: boolean
}

/** Per-host outcome of aggregating pending asks from one full-access paired host. */
export interface PeerApprovalHostResult {
  readonly deviceId: string
  readonly host: string
  /** `answered`: authoritative list; `offline`: keep cached cards; `unsupported`/`refused`: drop them. */
  readonly outcome: 'answered' | 'offline' | 'unsupported' | 'refused'
  /** Authoritative pending asks when `outcome` is `answered`. */
  readonly approvals?: readonly PeerApprovalView[]
}

/** Result of `peerApprovals.list`. */
export interface PeerApprovalsListValue {
  readonly approvals: readonly PeerApprovalView[]
}

/** One structured question answer item on the owner approval wire. */
export interface PeerApprovalAnswerItem {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

/** Request for `peerApprovals.answer`. */
export interface PeerApprovalAnswerRequest {
  readonly askId: string
  readonly outcome?: 'allowed-once' | 'rejected'
  readonly answers?: { readonly answers: readonly PeerApprovalAnswerItem[] }
}

/** Result of `peerApprovals.answer`. */
export interface PeerApprovalAnswerValue {
  readonly accepted: boolean
  readonly askId: string
  /** Why an answer was not accepted: unreachable, refused, or already settled. */
  readonly reason?: 'unreachable' | 'refused' | 'already-settled'
}

/** One pending session ask as the owner approval service reads it. */
export interface SessionAskRecord {
  readonly askId: string
  readonly kind: 'approval' | 'question'
  readonly sessionId: string
  readonly alias: string
  readonly device: string
  readonly createdAt: number
  readonly toolName?: string
  readonly reason?: string
  readonly command?: string
  readonly path?: string
  readonly cwd?: string
  readonly summary?: string
  readonly questions?: readonly PeerApprovalQuestion[]
  readonly needsUser?: boolean
  readonly needsUserReason?: string
  readonly requester?: PeerApprovalRequester
}

/** Source of pending session asks and owner answers (the host ask registry). */
export interface SessionAskSource {
  pendingAll(): readonly SessionAskRecord[]
  answerByOwner(askId: string, answer: import('../types.ts').PeerAnswer, actor: import('../types.ts').PeerActor): boolean
  onChange(listener: () => void): () => void
}

/** Source of pending asks aggregated from the owner's full-access paired hosts. */
export interface RemoteApprovalSource {
  /** Whether any paired device is a full-access owner device worth watching. */
  hasFullAccessPairs?(): boolean
  listPeerApprovals(): Promise<readonly PeerApprovalHostResult[]>
  answerPeerApproval(request: PeerApprovalAnswerRequest & {
    readonly sessionId?: string
    readonly deviceId?: string
    readonly host?: string
  }): Promise<PeerApprovalAnswerValue>
}
