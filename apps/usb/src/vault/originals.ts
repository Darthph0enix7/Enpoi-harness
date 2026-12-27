/**
 * Original `node:fs` and `node:fs/promises` bindings captured before the vault
 * layer patches the builtins. Every internal vault operation uses these so it
 * can never recurse through its own patched functions.
 * @module @deepseek-ai/dsh-usb/vault/originals
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'

/** Shallow copy of the CJS `node:fs` exports taken at module load. */
export const origFs = { ...fs } as typeof fs

/** Shallow copy of the `node:fs/promises` exports taken at module load. */
export const origFsp = { ...fsp } as typeof fsp

/** The promises object shared by `fs.promises` and `node:fs/promises`. */
export const origPromises = fs.promises
