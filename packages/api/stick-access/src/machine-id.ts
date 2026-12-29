/**
 * Stable per-PC machine id, hashed with the stick's device id.
 *
 * The raw OS id never leaves the PC: it is hashed with a domain prefix and the
 * stick's device id, so the reported value cannot be used to track the PC
 * elsewhere. Linux reads `/etc/machine-id`, macOS reads `IOPlatformUUID` from
 * `ioreg`, and Windows reads `MachineGuid` with `reg.exe` (never PowerShell).
 * Every read is asynchronous and bounded; when the id cannot be read the
 * caller gets a clear failure and must ask every time instead of inventing one.
 *
 * @module @deepseek-ai/dsh-api-stick-access/machine-id
 */

import { execFile as execFileCallback } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile as readFileCallback } from 'node:fs/promises'
import { promisify } from 'node:util'

/** Domain prefix mixed into the reported machine id. */
export const MACHINE_ID_DOMAIN = 'enpoi-stick-machine:v1:'

/** Default bound for one OS read, in milliseconds. */
export const MACHINE_ID_TIMEOUT_MS = 2_000

/** Maximum accepted raw machine id length. */
export const MAX_RAW_MACHINE_ID_LENGTH = 256

/** Result of reading the raw OS machine id. */
export type MachineIdResult =
  | { readonly ok: true; readonly raw: string }
  | { readonly ok: false; readonly reason: string }

/** Options passed to the command runner seam. */
export interface MachineIdExecOptions {
  readonly timeout: number
  readonly windowsHide?: boolean
}

/** Command runner seam; defaults to `node:child_process` execFile. */
export type MachineIdExecFile = (
  file: string,
  args: readonly string[],
  options: MachineIdExecOptions,
) => Promise<{ readonly stdout: string }>

/** Machine id provider used by the stick client. */
export type MachineIdProvider = () => Promise<
  { readonly ok: true; readonly machineId: string } | { readonly ok: false; readonly reason: string }
>

/** Injectable OS seams for tests. */
export interface MachineIdDeps {
  /** Platform override; default `process.platform`. */
  readonly platform?: NodeJS.Platform
  /** File reader override; default `node:fs/promises` readFile. */
  readonly readFile?: (path: string) => Promise<string>
  /** Command runner override; default `node:child_process` execFile. */
  readonly execFile?: MachineIdExecFile
  /** Bound for one read; default {@link MACHINE_ID_TIMEOUT_MS}. */
  readonly timeoutMs?: number
}

const execFileAsync = promisify(execFileCallback)

function cleanRaw(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_RAW_MACHINE_ID_LENGTH) return undefined
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return undefined
  return trimmed
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`${label} timed out`)) }, ms)
    timer.unref()
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(String(error))) },
    )
  })
}

async function readLinux(deps: Required<Pick<MachineIdDeps, 'readFile'>>, timeoutMs: number): Promise<MachineIdResult> {
  try {
    const raw = await withTimeout(deps.readFile('/etc/machine-id'), timeoutMs, 'machine-id read')
    const cleaned = cleanRaw(raw)
    return cleaned === undefined
      ? { ok: false, reason: '/etc/machine-id is empty or malformed' }
      : { ok: true, raw: cleaned }
  } catch (error) {
    return { ok: false, reason: `/etc/machine-id could not be read: ${error instanceof Error ? error.message : String(error)}` }
  }
}

async function readMac(deps: Required<Pick<MachineIdDeps, 'execFile'>>, timeoutMs: number): Promise<MachineIdResult> {
  try {
    const { stdout } = await withTimeout(
      deps.execFile('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { timeout: timeoutMs }),
      timeoutMs,
      'ioreg read',
    )
    const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/u.exec(stdout)
    const cleaned = match?.[1] === undefined ? undefined : cleanRaw(match[1])
    return cleaned === undefined
      ? { ok: false, reason: 'IOPlatformUUID was not found in ioreg output' }
      : { ok: true, raw: cleaned }
  } catch (error) {
    return { ok: false, reason: `ioreg could not be read: ${error instanceof Error ? error.message : String(error)}` }
  }
}

async function readWindows(deps: Required<Pick<MachineIdDeps, 'execFile'>>, timeoutMs: number): Promise<MachineIdResult> {
  try {
    const { stdout } = await withTimeout(
      deps.execFile('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
        timeout: timeoutMs,
        windowsHide: true,
      }),
      timeoutMs,
      'reg.exe read',
    )
    const match = /MachineGuid\s+REG_SZ\s+(\S+)/u.exec(stdout)
    const cleaned = match?.[1] === undefined ? undefined : cleanRaw(match[1])
    return cleaned === undefined
      ? { ok: false, reason: 'MachineGuid was not found in reg.exe output' }
      : { ok: true, raw: cleaned }
  } catch (error) {
    return { ok: false, reason: `reg.exe could not be read: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * Read the raw OS machine id with a bounded timeout.
 * @param deps - optional platform, file, command, and timeout overrides.
 * @returns the raw id or a clear failure reason.
 */
export async function readMachineId(deps: MachineIdDeps = {}): Promise<MachineIdResult> {
  const platform = deps.platform ?? process.platform
  const timeoutMs = deps.timeoutMs ?? MACHINE_ID_TIMEOUT_MS
  const readFile = deps.readFile ?? (async (path: string) => await readFileCallback(path, 'utf8'))
  const execFile: MachineIdExecFile = deps.execFile ?? (async (file, args, options) => {
    const result = await execFileAsync(file, [...args], {
      encoding: 'utf8',
      timeout: options.timeout,
      windowsHide: options.windowsHide === true,
    })
    return { stdout: result.stdout }
  })
  if (platform === 'linux') return await readLinux({ readFile }, timeoutMs)
  if (platform === 'darwin') return await readMac({ execFile }, timeoutMs)
  if (platform === 'win32') return await readWindows({ execFile }, timeoutMs)
  return { ok: false, reason: `machine id is not supported on ${platform}` }
}

/**
 * Hash a raw machine id with the stick's device id.
 * @param raw - raw OS machine id.
 * @param stickId - stick device id.
 * @returns base64url SHA-256 digest bound to the stick.
 */
export function hashMachineId(raw: string, stickId: string): string {
  return createHash('sha256').update(`${MACHINE_ID_DOMAIN}${stickId}:${raw}`, 'utf8').digest('base64url')
}

/**
 * Environment variable carrying a test-only machine id. The USB launcher
 * deletes every `DSH_`/`ENPOI_` variable at start and sets this one only when
 * the smoke harness explicitly passes `--test-machine-id`; the stick's start
 * scripts clear the harness switch, so a normal start cannot use it.
 */
export const TEST_MACHINE_ID_ENV = 'DSH_STICK_TEST_MACHINE_ID'

/**
 * Default machine id provider for the stick service. A test-only override is
 * honoured only when the launcher placed it in the environment; otherwise the
 * OS id is read again on every start and never cached on the stick.
 * @param stickId - stick device id.
 * @param deps - optional OS seams.
 * @returns the provider.
 */
export function machineIdProvider(stickId: string, deps: MachineIdDeps = {}): MachineIdProvider {
  const override = process.env[TEST_MACHINE_ID_ENV]
  if (override !== undefined && override !== '') {
    return () => Promise.resolve({ ok: true, machineId: override })
  }
  return async () => await resolveMachineId(stickId, deps)
}

/**
 * Read and hash the machine id for one stick.
 * @param stickId - stick device id.
 * @param deps - optional OS seams.
 * @returns the hashed id or a clear failure reason.
 */
export async function resolveMachineId(
  stickId: string,
  deps: MachineIdDeps = {},
): Promise<{ readonly ok: true; readonly machineId: string } | { readonly ok: false; readonly reason: string }> {
  const result = await readMachineId(deps)
  if (!result.ok) return result
  return { ok: true, machineId: hashMachineId(result.raw, stickId) }
}
