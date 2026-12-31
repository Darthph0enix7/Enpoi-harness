/**
 * `dsh stick` — prepare a USB stick folder for enrolment without cards.
 *
 * The command talks to the running owner Host, which registers a one-time
 * enrolment hash with the relay and writes `enrol.json` into the stick folder.
 * The secret is never printed.
 *
 * @module @deepseek-ai/dsh/stick
 */

import { HostDownError, hostRpc } from './connections.ts'

const HELP = `dsh stick — prepare a USB stick folder

Usage:
  dsh stick prepare <folder>   write enrol.json into a stick data folder

The running Host must have a relay address configured and connected. The
one-time secret is written only to enrol.json and is never printed.
`

/**
 * Run the `dsh stick` command.
 * @param args - raw arguments after `stick`.
 * @returns process exit code.
 */
export async function runStick(args: readonly string[]): Promise<number> {
  const [command, ...rest] = args
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(HELP)
    return command === undefined ? 1 : 0
  }
  if (command !== 'prepare') {
    process.stderr.write(`dsh stick: unknown command ${command}\n\n${HELP}`)
    return 1
  }
  const folder = rest[0]
  if (folder === undefined || folder === '' || folder.startsWith('-')) {
    process.stderr.write(`dsh stick prepare: a stick folder is required\n\n${HELP}`)
    return 1
  }
  try {
    const result = await hostRpc<{ readonly path: string; readonly expiresAt: number }>('stickAccess/prepareStick', { folder })
    const until = new Date(result.expiresAt).toISOString()
    process.stdout.write(`Prepared ${result.path} (valid until ${until})\n`)
    return 0
  } catch (error) {
    if (error instanceof HostDownError) {
      process.stderr.write(`dsh stick prepare: ${error.message}\n`)
      return 1
    }
    process.stderr.write(`dsh stick prepare: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}
