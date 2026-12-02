/** Non-DSH backend loading, detection and startup session ownership. */
import type { Context } from '@deepseek-ai/cordis'
import type { AgentBackend, BackendHost, OAuthCredentialSource, OpenTarget, SdkInstallSurface, SdkInstallTarget, SdkInstaller } from '../agent/backend.js'
import type { AgentEvent } from '../agent/events.js'
import type { AgentSession } from '../agent/session.js'
import { formatSessionRef } from '../agent/refs.js'
import { getBackend, listOfferedBackends, loadBackend } from './backend-registry.js'
import type { KernelStatus } from '../components/kernelCatalog.js'
import { reserveMount, reserveNewSession, setSharedSessionMounts } from '../sessionMounts.js'
import { resumeTargetFromArgv } from '../sessionHistory.js'
import { mountFailureText } from '../sessions/resumeFailure.js'
import { getLang } from '../i18n.js'
import { installedTuiVersion } from '../update.js'
import { logForDebugging } from '../utils/debug.js'
import { backendDataDir } from '../utils/paths.js'
import { installExecutor } from './install/executors.js'
import { fileChannelTokens } from '../backends/shared/channel-tokens.js'

/**
 * The install surface of one registered backend (Stage B / B-1): the manifest's
 * recipe with the actions of the executor that recipe names. Undefined when the
 * entry declares no recipe, is not registered, or names an executor this host
 * does not implement — all three are "no install surface", which the picker
 * renders as the dim row's dead-end reason.
 *
 * The manifest says **what** (specifier + pin) and **which executor**; nothing
 * here imports a backend, and nothing is resolved before the user picks a row:
 * the entry behind that row is the one whose recipe gets run (§6 item 12).
 *
 * The id is a plain `string` on purpose, exactly like `getBackend`: membership is
 * half of what this answers, so asking about an id that was never registered is a
 * question with an answer, not a type error.
 */
export function installSurfaceFor(id: string): SdkInstallSurface | undefined {
  const recipe = getBackend(id)?.manifest.install
  if (recipe === undefined) return undefined
  const executor = installExecutor(recipe.executor)
  if (executor === undefined) return undefined
  return {
    ...recipe,
    resolveTarget: (): SdkInstallTarget => executor.resolveTarget(),
    start: (dir: string): SdkInstaller => executor.start(recipe.specifier, dir),
    preflight: (): Promise<boolean> => executor.preflight(),
  }
}

const credentialSources = new Map<string, OAuthCredentialSource>()

/**
 * The host services of one backend. Built per backend (not once for all of
 * them) because `dataDir` is backend-scoped: `<DATA_DIR>/backends/<id>` is the
 * only place a backend has any business writing, and the id is what names it.
 *
 * `locale` is a live read, not a snapshot: `/lang` switches the whole UI at
 * runtime, and a backend's own text follows it string by string (B-3). The
 * language union is restated by `getLang()`'s own return type, so a new
 * shipped language fails to compile here until the domain contract knows it.
 */
export async function createBackendHost(ctx: Context, backendId: string, cwd: string, stderr: (line: string) => void): Promise<BackendHost> {
  const { createOAuthCredentialSource } = await import('./oauth-credential-source.js')
  const appVersion = installedTuiVersion()
  return {
    cwd,
    dataDir: backendDataDir(backendId),
    locale: () => getLang(),
    ...(appVersion === undefined ? {} : { appVersion }),
    debug: message => logForDebugging(message),
    warn: message => ctx.logger.warn(message),
    stderr,
    tokenStore: fileChannelTokens(undefined, message => logForDebugging(message)),
    oauthCredential: provider => {
      let source = credentialSources.get(provider)
      if (source === undefined) {
        source = createOAuthCredentialSource(provider)
        credentialSources.set(provider, source)
      }
      return source
    },
  }
}

/** A stale local last-session marker (id no longer on this Host). */
function isMissingSessionError(error: unknown): boolean {
  // Prefer the RPC's stable code when the transport carried one; the message
  // scan stays as the fallback for wrapped/decorated errors.
  const code = (error as { readonly code?: unknown } | null)?.code
  if (typeof code === 'string' && (code === 'http/404' || /not[-_]?found$/iu.test(code))) return true
  const message = error instanceof Error ? error.message : String(error)
  return /\bHTTP 404\b|\b404\b|no such session|session not found|unknown session/iu.test(message)
}

/**
 * What the channel needs about the startup backend before its session exists,
 * plus `start()`, which opens it (mount claim, open, history); the screen
 * mounts in between.
 *
 * An explicit resume failure rejects `start()`. A stale local last-session
 * marker (the id is gone from this Host) falls back to a fresh session; the
 * launchpad must not open onto a transport error in that case.
 */
export async function prepareBackendStartup(ctx: Context, backend: AgentBackend, input: {
  readonly cwd: string
  readonly stderr: (line: string) => void
  readonly configuredSessionId?: string
  readonly argv: readonly string[]
}) {
  const launch = backend.launch
  if (launch === undefined) throw new Error(`dsh-tui: backend "${backend.id}" does not support startup`)
  // The agent registry knows if this backend's sessions are owned outside the
  // TUI (the Enpoi Host): attach-only, many clients, no writer lease. Selecting
  // it here — before `start()` claims anything — is what makes the launch-time
  // `--resume` and every in-session mount skip the exclusive ledger.
  setSharedSessionMounts(getBackend(backend.id)?.manifest.sharedSessions === true)
  const host = await createBackendHost(ctx, backend.id, input.cwd, input.stderr)
  const prefs = launch.sessionPrefs(host)
  const requested = (input.configuredSessionId ?? resumeTargetFromArgv(input.argv, () => prefs.lastSession()))?.trim()
  const resumeId = requested === undefined || requested === ''
    ? undefined
    : requested.startsWith(`${backend.id}:`) ? requested.slice(backend.id.length + 1) : requested
  // A resume the user asked for (flag/env) must fail loudly when the id is
  // gone. A resume derived from the local last-session marker may instead fall
  // back to a fresh session: a Host reinstall or deletion leaves that marker
  // pointing at nothing, and the first screen should not become an error.
  const explicitResume = input.configuredSessionId !== undefined
    || resumeTargetFromArgv(input.argv, () => undefined) !== undefined
  // The target this backend ACTUALLY opened. A stale local marker that fell
  // back to a fresh session must not keep naming the missing id: the boot's
  // landing decision reads this, and so does the effort-preserve rule below.
  let resumedSessionId = resumeId
  const openFresh = async (): Promise<{ session: AgentSession; initialHistory: readonly AgentEvent[] }> => {
    const session = await backend.open({ kind: 'create', cwd: input.cwd }, host)
    resumedSessionId = session.ref.sessionId
    const { reservation } = await reserveNewSession(formatSessionRef(session.ref))
    reservation.settle()
    return { session, initialHistory: [] }
  }
  const start = async (): Promise<{ session: AgentSession; initialHistory: readonly AgentEvent[] }> => {
    if (resumeId === undefined) return await openFresh()
    const key = formatSessionRef({ backendId: backend.id, sessionId: resumeId })
    const reserved = await reserveMount(key)
    if (!reserved.ok) {
      throw new Error(`dsh-tui: cannot resume ${backend.descriptor.label} session "${resumeId}": ${mountFailureText(reserved)} — ` +
        'two processes driving one session would interleave its transcript. Close that terminal, or drop --resume to start a fresh session.')
    }
    let session: AgentSession
    let initialHistory: readonly AgentEvent[]
    try {
      session = await backend.open({ kind: 'resume', sessionId: resumeId }, host)
      try {
        initialHistory = await session.history()
      } catch (error) {
        await session.dispose().catch(() => undefined)
        throw error
      }
    } catch (error) {
      reserved.reservation.abandon()
      if (!explicitResume && isMissingSessionError(error)) {
        // The local marker outlived the Host's session. Forget it and open a
        // fresh session quietly; no error toast belongs on the launchpad.
        prefs.forget(resumeId)
        try {
          return await openFresh()
        } catch {
          // Fall through to the clear resume error if even a fresh open fails.
        }
      }
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`dsh-tui: cannot resume ${backend.descriptor.label} session "${resumeId}": ${reason} — no fresh session was started instead. ` +
        'Drop --resume to start a fresh session.', { cause: error })
    }
    reserved.reservation.settle()
    prefs.setLastSession(resumeId)
    prefs.touch(resumeId)
    resumedSessionId = session.ref.sessionId
    return { session, initialHistory }
  }
  return {
    // Boot and landing-page state use the target this backend actually opened.
    get resumedSessionId() { return resumedSessionId },
    label: backend.descriptor.label,
    backendId: backend.id,
    catalog: backend.catalog,
    sessionPrefs: prefs,
    start,
    // A submitted user row means the backend has persisted a resumable transcript.
    persisted: (_sessionId: string, rows: readonly { readonly kind: string }[]) => rows.some(row => row.kind === 'user'),
    resumeCommand: (sessionId: string) => launch.resumeCommand(sessionId),
    open: (target: Extract<OpenTarget, { readonly kind: 'create' | 'resume' }>) =>
      backend.open(target, target.kind === 'create' ? { ...host, cwd: target.cwd } : host),
  }
}

/** Resume failures abort boot; history is read before the channel's first paint. */
export async function openBackendStartup(ctx: Context, backend: AgentBackend, input: Parameters<typeof prepareBackendStartup>[2]) {
  const prepared = await prepareBackendStartup(ctx, backend, input)
  const opened = await prepared.start()
  // Read the live target AFTER the open: a stale marker that fell back to a
  // fresh session updated it inside `start()`.
  return { ...prepared, ...opened, resumedSessionId: prepared.resumedSessionId }
}

/**
 * Probe every optional backend once (`dsh` is always available and has no
 * loader). Loading goes through the registry, so a probed backend's pool hook is
 * booked just like an opened one's — a backend that builds its pool in `detect()`
 * (the contract does not forbid it) is then still closed at exit. Failures leave
 * their row unavailable instead of failing the probe.
 */
export async function probeKernels(ctx: Context, cwd: string): Promise<Record<string, KernelStatus>> {
  const statuses: Record<string, KernelStatus> = {}
  for (const entry of listOfferedBackends()) {
    if (entry.load === undefined) continue
    // One host per entry: `dataDir` is backend-scoped, and a probe must not
    // hand a backend a directory that is not its own.
    const host = await createBackendHost(ctx, entry.id, cwd, () => undefined)
    try {
      statuses[entry.id] = await (await loadBackend(entry.id)).detect(host)
    } catch (error) {
      host.debug('dsh-tui: kernel probe failed (' + (error instanceof Error ? error.message : String(error)) + ')')
      statuses[entry.id] = { installed: false }
    }
  }
  return statuses
}
