#!/usr/bin/env node
/**
 * ENPOI Harness launcher (fork).
 *
 * The Enpoi-only build has one backend, `enpoi`, which attaches to a running
 * Enpoi Host over the Host's Connection RPC. There is no in-process DSH kernel
 * and no `dsh --profile` bootstrap, so this launcher only forwards app
 * arguments to the compiled entry and maps `--resume`/`-c` to the entry's
 * resume environment. Everything else is the entry's job.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const entry = join(here, '..', 'lib', 'types', 'dsh-adapter', 'host-entry.js')
if (!existsSync(entry)) {
  process.stderr.write(`enpoi-tui: compiled entry missing at ${entry}; run \`pnpm compile\` first.\n`)
  process.exit(1)
}

const argv = process.argv.slice(2)
const env = { ...process.env }
const passthrough = []
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index]
  if (arg === '--resume' || arg === '-c' || arg === '--continue') {
    const next = argv[index + 1]
    // A bare --resume means "the backend's last session"; the entry reads it.
    if (next !== undefined && !next.startsWith('-')) {
      env.DSH_TUI_RESUME_SESSION = next
      index += 1
    }
  } else if (arg.startsWith('--resume=')) {
    env.DSH_TUI_RESUME_SESSION = arg.slice('--resume='.length)
  } else if (arg === '--backend' || arg === '--endpoint') {
    // enpoi is the only backend; ignore an explicit selection and its value.
    index += 1
  } else if (arg.startsWith('--backend=') || arg.startsWith('--endpoint=')) {
    // ignore
  } else {
    passthrough.push(arg)
  }
}

const child = spawn(process.execPath, [entry, ...passthrough], { stdio: 'inherit', env })
child.on('error', error => {
  process.stderr.write(`enpoi-tui: cannot start: ${error.message}\n`)
  process.exit(1)
})
child.on('exit', (code, signal) => {
  if (signal !== null) {
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.removeAllListeners(name)
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 0)
})
