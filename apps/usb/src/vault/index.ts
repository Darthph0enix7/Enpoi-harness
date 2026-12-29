/**
 * Vault startup: password flow, key file, and layer installation.
 * @module @deepseek-ai/dsh-usb/vault
 */

import { randomBytes } from 'node:crypto'
import { join, resolve } from 'node:path'
import { origFs } from './originals.ts'
import { PromptCancelledError, VaultKeyError, WrongPasswordError } from './errors.ts'
import {
  createKeyFile,
  keyFilePath,
  readKeyFile,
  writeKeyFile,
} from './keyfile.ts'
import { promptNewPassword, promptUnlock, stopPrompts } from './prompt.ts'
import { closeVaultLayer, installVault } from './fslayer.ts'

/** Result of a successful vault unlock. */
export interface UnlockedVault {
  /** 32-byte data key; zeroed on process exit. */
  readonly dataKey: Buffer
  /** Canonical path of `<data>/home`. */
  readonly homeRoot: string
  /** Whether the filesystem folds case. */
  readonly caseInsensitive: boolean
  /** Remove the layer (used by tests). */
  readonly uninstall: () => void
  /** Close the vault so every later read and write below home fails. */
  readonly close: () => void
  /** Zero the in-memory data key immediately (used when the stick is pulled). */
  readonly zeroKey: () => void
}

function probeCaseInsensitive(dataDir: string): boolean {
  if (process.platform === 'win32' || process.platform === 'darwin') return true
  try {
    origFs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    const name = `VaultCaseProbe-${randomBytes(4).toString('hex')}`
    const lower = name.toLowerCase()
    if (lower === name) return false
    const probe = join(dataDir, name)
    origFs.writeFileSync(probe, '')
    try {
      const a = origFs.statSync(probe, { bigint: true })
      const b = origFs.statSync(join(dataDir, lower), { bigint: true })
      return a.dev === b.dev && a.ino === b.ino
    } finally {
      try { origFs.rmSync(probe, { force: true }) } catch { /* ignore */ }
    }
  } catch {
    return false
  }
}

function homeHasData(home: string): boolean {
  try {
    return origFs.readdirSync(home).length > 0
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/**
 * Unlock or create the vault for a data folder and install the fs layer.
 * @param dataDir - the stick's data folder.
 * @returns the unlocked vault.
 */
export async function unlockVault(dataDir: string): Promise<UnlockedVault> {
  const data = resolve(dataDir)
  const home = join(data, 'home')
  const keyPath = keyFilePath(data)
  let dataKey: Buffer | undefined
  try {
    if (origFs.existsSync(keyPath)) {
      const keyFile = readKeyFile(data)
      dataKey = await promptUnlock(keyFile)
    } else {
      if (homeHasData(home)) {
        throw new VaultKeyError(
          'This data folder already contains data but has no key file. '
          + 'Refusing to create a new key over existing data. '
          + 'If this folder came from an older build without encryption, move it away or use a new data folder.',
        )
      }
      const password = await promptNewPassword()
      try {
        const created = randomBytes(32)
        const keyFile = createKeyFile(password, created)
        writeKeyFile(data, keyFile)
        dataKey = created
      } finally {
        password.fill(0)
      }
    }
  } finally {
    stopPrompts()
  }
  origFs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const homeRoot = origFs.realpathSync(home)
  const caseInsensitive = probeCaseInsensitive(data)
  const key = dataKey
  const uninstall = installVault({ dataKey: key, homeRoot, caseInsensitive })
  const close = (): void => { closeVaultLayer() }
  const zeroKey = (): void => { key.fill(0) }
  process.once('exit', () => { close(); zeroKey() })
  return { dataKey: key, homeRoot, caseInsensitive, uninstall, close, zeroKey }
}

/**
 * Change the vault password, rewriting only the key file.
 * @param dataDir - the stick's data folder.
 */
export async function changeVaultPassword(dataDir: string): Promise<void> {
  const data = resolve(dataDir)
  const keyFile = readKeyFile(data)
  const dataKey = await promptUnlock(keyFile, 'Current password: ')
  try {
    const newPassword = await promptNewPassword()
    try {
      const next = createKeyFile(newPassword, dataKey)
      writeKeyFile(data, next)
    } finally {
      newPassword.fill(0)
    }
  } finally {
    dataKey.fill(0)
    stopPrompts()
  }
}

export { PromptCancelledError, VaultKeyError, WrongPasswordError }
