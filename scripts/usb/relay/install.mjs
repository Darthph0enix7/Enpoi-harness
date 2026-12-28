/**
 * Install or update the relay as its own user service, independent of the
 * harness: the built command and `ws`, its only dependency. Keeps the existing
 * state file with its known devices. Build the relay package first.
 *
 * usage: node scripts/usb/relay/install.mjs
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const target = join(homedir(), '.local/share/dsh-relay')
const units = join(homedir(), '.config/systemd/user')

mkdirSync(target, { recursive: true, mode: 0o700 })
mkdirSync(units, { recursive: true })
const relay = join(root, 'packages/api/relay')
const next = join(target, 'app.next')
const app = join(target, 'app')
rmSync(next, { recursive: true, force: true })
mkdirSync(join(next, 'node_modules'), { recursive: true })
copyFileSync(join(relay, 'lib/bin.js'), join(next, 'relay.mjs'))
cpSync(realpathSync(join(relay, 'node_modules/ws')), join(next, 'node_modules/ws'), { recursive: true })
run(process.execPath, [join(next, 'relay.mjs'), '--help'], 'ignore')
rmSync(app, { recursive: true, force: true })
renameSync(next, app)
copyFileSync(join(here, 'dsh-relay.service'), join(units, 'dsh-relay.service'))
run('systemctl', ['--user', 'daemon-reload'])
run('systemctl', ['--user', 'enable', 'dsh-relay.service'])
run('systemctl', ['--user', 'restart', 'dsh-relay.service'])

function run(command, args, stdio = 'inherit') {
  const result = spawnSync(command, args, { stdio })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${String(result.status)}`)
}
