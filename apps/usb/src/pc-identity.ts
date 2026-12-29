/**
 * Stable per-PC identity for the stick's lock records. It is derived from the
 * operating system's machine id (never the hostname, which can change while a
 * process runs and can be shared by two PCs), hashed with a domain prefix so
 * the raw id never appears in a lock file. When the OS id cannot be read the
 * hostname is the fallback.
 * @module @deepseek-ai/dsh-usb/pc-identity
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Environment variable carrying the stick's explicit PC identity. */
export const STICK_PC_IDENTITY_ENV = 'DSH_STICK_PC_IDENTITY'

/** Domain prefix mixed into the identity. */
export const PC_IDENTITY_DOMAIN = 'enpoi-stick-pc:v1:'

/** Default bound for one OS read, in milliseconds. */
export const PC_IDENTITY_TIMEOUT_MS = 2_000

async function rawMachineId(platform: NodeJS.Platform, timeoutMs: number): Promise<string | undefined> {
  try {
    if (platform === 'linux') {
      const raw = (await readFile('/etc/machine-id', 'utf8')).trim()
      return raw === '' ? undefined : raw
    }
    if (platform === 'darwin') {
      const { stdout } = await execFileAsync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
        encoding: 'utf8',
        timeout: timeoutMs,
      })
      return /"IOPlatformUUID"\s*=\s*"([^"]+)"/u.exec(stdout)?.[1]
    }
    if (platform === 'win32') {
      const { stdout } = await execFileAsync('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
      })
      return /MachineGuid\s+REG_SZ\s+(\S+)/u.exec(stdout)?.[1]
    }
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Read the stable per-PC identity used in the stick's lock records.
 * @param platform - platform override for tests.
 * @param timeoutMs - bound for the OS read.
 * @returns a base64url identity safe for a lock record.
 */
export async function readPcIdentity(
  platform: NodeJS.Platform = process.platform,
  timeoutMs = PC_IDENTITY_TIMEOUT_MS,
): Promise<string> {
  const raw = await rawMachineId(platform, timeoutMs)
  const basis = raw !== undefined && raw !== '' ? raw : `host:${hostname()}`
  return createHash('sha256').update(`${PC_IDENTITY_DOMAIN}${basis}`, 'utf8').digest('base64url')
}
