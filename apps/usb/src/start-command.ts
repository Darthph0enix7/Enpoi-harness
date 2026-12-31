/**
 * The command `enpoi` runs when no stick instance is running yet.
 * @module @deepseek-ai/dsh-usb/start-command
 */

import { join } from 'node:path'

/** A program and its arguments, run without a shell. */
export interface StartCommand {
  readonly command: string
  readonly args: readonly string[]
}

/**
 * Start the launcher itself instead of the start script: the Windows script
 * name contains a space, and a shell would also reinterpret the arguments.
 * @param options - node binary, stick root, data folder, and terminal arguments.
 * @returns the command that starts the stick in terminal mode.
 */
export function terminalStartCommand(options: {
  readonly node: string
  readonly stickRoot: string
  readonly dataDir: string
  readonly args: readonly string[]
}): StartCommand {
  return {
    command: options.node,
    args: [
      join(options.stickRoot, 'app', 'lib', 'main.js'),
      '--data', options.dataDir, '--terminal', '--', ...options.args,
    ],
  }
}
