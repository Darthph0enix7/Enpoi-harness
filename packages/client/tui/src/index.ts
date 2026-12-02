/**
 * The `dsh tui` profile plugin.
 *
 * One entry owns the whole client lifecycle: resolve the existing Host, exchange
 * its launch token once for an owner browser-session Cookie, install the shipped
 * Client Connection service, mount the generated session/settings/userQuestion
 * Remote contributions, and start the terminal presentation. It composes no
 * agent, provider, session writer, job runner, or listener.
 * @module @deepseek-ai/dsh-client-tui
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type { TypertDisposer } from '@deepseek-ai/dsh-typert-protocol'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import { TuiApp } from './app.ts'
import {
  createTransport, exchangeCookie, parseArgs, promptToken, readAttachRecord, resolveAttach,
} from './attach.ts'
import type { ResolvedAttach, TuiOptions } from './attach.ts'

export const name = '@deepseek-ai/dsh-client-tui'
export const inject = ['typert']

const HELP = `dsh tui — attach a keyboard-first terminal client to a running Enpoi Web Host

Usage:
  dsh tui                      attach using this DSH_HOME's serving record
  dsh tui --url <url>          tokenless explicit Host URL
  dsh tui --host host:port     tokenless explicit Host authority
  dsh tui --token-prompt       read one token from the interactive terminal
  dsh tui --session <id>       open an existing session immediately
  dsh tui --history <n>        initial transcript window (default 60)
  dsh tui --no-color           disable ANSI color

Credentials are never accepted on argv. The local attach record supplies its
own token; --url/--host are for an authority the Host already trusts, or pair
them with --token-prompt.

Keys: ? help · Ctrl+L sessions · Ctrl+F search · Ctrl+N new · Ctrl+Y model
      Ctrl+U queue · Ctrl+T transcript pager · Ctrl+O older · Ctrl+R reconnect
      Ctrl+C stop (asks) · Ctrl+Q queue/steer mode · Esc cancel input · Ctrl+D quit
`

/** Parse inner arguments without letting launcher flags become TUI options. */
function innerArgs(): string[] {
  const argv = process.argv.slice(2)
  const filtered: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined) break
    if (token === '--profile') { index += 1; continue }
    if (token.startsWith('--profile=')) continue
    if (token === '--patch' || token === '--from-default-profile') { index += 1; continue }
    if (token.startsWith('--patch=') || token.startsWith('--from-default-profile=')) continue
    filtered.push(token)
  }
  return filtered
}

/**
 * Resolve, attach, mount remotes, and start the terminal.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export async function apply(ctx: Context): Promise<void> {
  let options: TuiOptions
  try {
    options = parseArgs(innerArgs())
  } catch (error) {
    process.stderr.write(`dsh tui: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
  if (options.help) {
    process.stdout.write(HELP)
    process.exit(0)
  }
  if (!process.stdin.isTTY || ! process.stdout.isTTY) {
    process.stderr.write('dsh tui: requires an interactive terminal (stdin and stdout must be TTYs)\n')
    process.exit(1)
  }

  let attach: ResolvedAttach
  let cookie: string | undefined
  try {
    attach = resolveAttach(options)
    attach = { ...attach, session: options.session, history: options.history, color: options.color }
    if (attach.needsTokenPrompt) attach.token = await promptToken()
    cookie = await exchangeCookie(attach)
  } catch (error) {
    process.stderr.write(`dsh tui: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }

  const url = new URL(attach.baseUrl)
  installConnection(ctx, {
    interactions: 'answer',
    location: { hostname: url.hostname },
    transport: createTransport(attach, cookie),
  })

  // The Gateway Client applies once `connection` exists. Mount the generated
  // Remote contributions through its service, then hand the presentation a
  // scope that statically injects the namespace services it reads.
  ctx.inject(['remote'], (remoteScope) => {
    void startPresentation(remoteScope, attach)
  })
}

/**
 * Mount the selected generated Remote contributions and start the app.
 * @param {import('@deepseek-ai/cordis').Context} remoteScope
 * @param {object} attach
 * @param {object} options
 */
async function startPresentation(remoteScope: Context, attach: ResolvedAttach): Promise<void> {
  try {
    const [session, settings, questions] = await Promise.all([
      import('@deepseek-ai/dsh-api-session-controller/remote'),
      import('@deepseek-ai/dsh-api-settings-controller/remote'),
      import('@deepseek-ai/dsh-user-questions/remote'),
    ])
    const contributions = [session.default, settings.default, questions.default]
    const disposers: TypertDisposer[] = []
    for (const contribution of contributions) disposers.push(await remoteScope.remote.$mount(contribution))
    remoteScope.effect(() => async () => {
      for (const dispose of disposers.reverse()) await dispose()
    }, 'dsh-client-tui: generated remotes')

    remoteScope.inject(
      ['remote', 'connection', 'typert', 'remote.session', 'remote.settings', 'remote.userQuestions'],
      (ui) => {
        const app = new TuiApp(ui, attach)
        ui.effect(() => () => { app.dispose() }, 'dsh-client-tui: terminal lifecycle')
        try {
          app.start()
        } catch (error: unknown) {
          app.dispose()
          process.stderr.write(`dsh tui: ${error instanceof Error ? error.message : String(error)}\n`)
          process.exit(1)
        }
      },
    )
  } catch (error) {
    process.stderr.write(`dsh tui: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}

export { createScope, scopeOf } from './scope.ts'
export { createTransport, exchangeCookie, parseArgs, promptToken, readAttachRecord, resolveAttach }
