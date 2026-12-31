/**
 * Commander adapter for the `dsh` command line.
 *
 * The launcher parses only what it owns — which profile to boot, which extra
 * patch overlays to apply, and the config dumps — and hands **everything after
 * its own flags** to the booted tree verbatim, where injected app plugins parse
 * their own flag families and print their own `--help` (see
 * `@deepseek-ai/dsh-cmdline`). Launcher flags therefore come first: the first
 * token this parser does not recognize starts the inner arguments, so
 * `dsh --profile tui --resume abc` boots the tui profile with `--resume abc`,
 * and `dsh --profile web -h` prints the web app's help, not this one's.
 *
 * `dsh <name>` abbreviates `dsh --profile <name>`; `plugin` manages a profile's
 * plugin dependencies by forwarding to pnpm.
 * @module @deepseek-ai/dsh/args
 */

import { Command, CommanderError, InvalidArgumentError } from 'commander'

/** Boot a named profile and hand it the invocation's inner arguments. */
interface ProfileInvocation {
  mode: 'profile'
  profile: string
  /** Shipped template that replaces the named profile. */
  fromDefaultProfile?: string | undefined
  /** Extra patch-list overlays applied after the profile's own layer, in argv order. */
  patches: string[]
  /** Everything after the launcher's own flags, verbatim, for injected app plugins. */
  args: string[]
}

/** Print a composed profile tree and exit without booting. */
interface DumpConfigInvocation {
  mode: 'dump-config'
  profile: string
  /** Shipped template that replaces the named profile. */
  fromDefaultProfile?: string | undefined
  /** Omit the profile's user layer and --patch overlays; print bundle layers only. */
  defaultOnly: boolean
  patches: string[]
}

/** Print declared plugin schemas without mounting the profile. */
interface DumpConfigSchemaInvocation {
  mode: 'dump-config-schema'
  profile: string
  /** Shipped template that replaces the named profile. */
  fromDefaultProfile?: string | undefined
  patches: string[]
}

/** Manage a profile's plugins: forward `args` to pnpm inside the profile directory. */
interface PluginInvocation {
  mode: 'plugin'
  profile: string
  /** Raw pnpm arguments, verbatim. */
  args: string[]
}

/** Safe service restart (fork): schedule after the current turn, detached now, or cancel. */
interface RestartInvocation {
  mode: 'restart'
  /** Raw `dsh restart` arguments, verbatim; parsed by the restart command itself. */
  args: string[]
}

/** Background web service management (fork): install, uninstall, start, stop, restart, status, logs. */
interface ServiceInvocation {
  mode: 'service'
  /** Raw `dsh service` arguments, verbatim; parsed by the service command itself. */
  args: string[]
}

/** Headless worker service management (fork): install, status, reseed, restart, uninstall, reconcile. */
interface WorkerInvocation {
  mode: 'worker'
  /** Raw `dsh worker` arguments, verbatim; parsed by the worker command itself. */
  args: string[]
}

/** Tailnet exposure management (fork): status, serve, stop, restart/repair, url. */
interface TailscaleInvocation {
  mode: 'tailscale'
  /** Raw `dsh tailscale` arguments, verbatim; parsed by the tailscale command itself. */
  args: string[]
}

/** Connections remote switch (fork): on, off, status. */
interface RemoteInvocation {
  mode: 'remote'
  /** Raw `dsh remote` arguments, verbatim; parsed by the remote command itself. */
  args: string[]
}

/** Symmetric device pairing management (Connections Phase 2). */
interface ConnectionsInvocation {
  mode: 'connections'
  /** Raw `dsh connections` arguments, verbatim; parsed by the command itself. */
  args: string[]
}

/** USB stick enrolment preparation (fork): prepare a stick folder. */
interface StickInvocation {
  mode: 'stick'
  /** Raw `dsh stick` arguments, verbatim; parsed by the command itself. */
  args: string[]
}

/** Context embedding-model management (fork): status, fetch, remove. */
interface ContextInvocation {
  mode: 'context'
  /** Raw `dsh context` arguments, verbatim; parsed by the command itself. */
  args: string[]
}

/** The resolved `dsh` invocation. Help, version, and errors exit inside {@link parseDshArgs}. */
export type DshInvocation =
  | ProfileInvocation
  | DumpConfigInvocation
  | DumpConfigSchemaInvocation
  | PluginInvocation
  | RestartInvocation
  | ServiceInvocation
  | WorkerInvocation
  | TailscaleInvocation
  | RemoteInvocation
  | ConnectionsInvocation
  | StickInvocation
  | ContextInvocation

/** Launcher flags for profile boot and configuration dumps. */
interface BootOptions {
  patch?: string[]
  dumpConfig?: boolean
  dumpDefaultConfig?: boolean
  dumpConfigSchema?: boolean
  fromDefaultProfile?: string
}

/**
 * Repeatable single-value collector: `--patch a.yml --patch b.yml`. Never
 * variadic — a variadic `--patch` would swallow the inner arguments.
 */
const collect = (value: string, previous: string[] = []): string[] => [...previous, value]

function selectProfile(value: string, previous?: string): string {
  if (previous !== undefined) throw new InvalidArgumentError('select a profile only once')
  return value
}

function rejectElectronProfile(program: Command, profile: string): void {
  if (profile.toLowerCase() === 'desktop') {
    program.error('error: profile "desktop" is managed exclusively by the Electron application')
  }
}

/**
 * The launcher's own command overview, printed by `dsh -h`, `dsh --help`, and
 * `dsh help`. Every listed command is implemented by this release; the
 * advanced section is deliberately short because the profile apps print their
 * own help (`dsh web --help`).
 */
export const LAUNCHER_HELP = `Usage: dsh [command] [options] [app-args...]

Open the terminal UI when run with no command. Commands:

  tui                   open the terminal UI (default for a bare \`dsh\`)
  web                   attach to the Web UI, or start/open it (\`dsh web --help\` for options)
  headless <task...>    answer one task, print the result, and exit
  <profile>             boot another profile (e.g. sdk, acp, rescue); \`--profile <name>\`
  update                update this install to the newest published release
  doctor                print system diagnostics
  repair [--check]      verify the install and fix safe breaks
  uninstall [--purge]   remove the install (keeps data unless --purge)
  clean                 remove failed builds and temporary staging files
  service <command>     manage the background Web service (install, uninstall,
                        start, stop, restart, status, logs); \`dsh service help\`
  worker <command>      manage a headless peer worker (install, status, reseed,
                        restart, uninstall, reconcile); \`dsh worker help\`
  restart <command>     restart the Web service safely (--after-turn, --now, --cancel)
  tailscale <command>   expose the Web UI over the tailnet: status (default),
  remote <command>      Connections remote switch: on, off, status
                        serve [--port N], stop, restart, repair, url
  stick prepare <folder> prepare a USB stick folder for enrolment (writes enrol.json)
  connections <command> pair devices: status, invite, join <code>, pending,
                        accept <id>, deny <id>, list, remove <device>, rename <device> <name>, rekey <device>
  context models <cmd>  inspect/fetch/remove local embedding models: status, fetch, remove
  plugin --profile <name> <pnpm args...>
                        manage a profile's plugin dependencies
  -V, --version         print the version
  -h, --help            print this help

Advanced:
  --profile <name>                 profile under $DSH_HOME/profiles to boot
  --from-default-profile <name>    recreate a profile from a shipped template
  --patch <path>                   extra patch-list overlay (repeatable)
  --dump-config | --dump-default-config | --dump-config-schema
                                   print a profile tree or schema without booting

Environment:
  DSH_HOME              harness home (default: $HOME/.dsh)
  DSH_TAILNET_PORT      tailnet HTTPS port owned by \`dsh tailscale serve\` (default 8443)

Examples:
  dsh                                   open the terminal UI
  dsh web                               attach to (or start and open) the Web UI
  dsh headless "run the tests"          one task, then exit
  dsh tui --resume <session>            arguments after launcher flags reach the app
  dsh web --help                        the web app's own flags and help
  dsh tailscale serve                   expose the Web UI on this tailnet
  dsh service install                   install + start the background web service
  dsh worker install                    install + start a headless peer worker
  dsh update                            update to the newest published release
`

/** Print the launcher help to a sink. */
export function printLauncherHelp(stdout: { write: (chunk: string) => unknown }): void {
  stdout.write(LAUNCHER_HELP)
}

/**
 * Resolve a boot or dump invocation from the launcher flags and the leftover
 * inner arguments.
 * @param program - the command whose options were parsed.
 * @param profile - the profile these flags boot.
 * @param options - the launcher flags commander collected.
 * @param args - the leftover arguments, in argv order.
 * @returns the resolved invocation.
 */
function resolveBoot(program: Command, profile: string, options: BootOptions, args: string[]): DshInvocation {
  const patches = options.patch ?? []
  if (patches.includes('')) program.error('error: --patch needs a path')
  if (options.fromDefaultProfile === '') program.error('error: --from-default-profile needs a name')
  const dumps = [options.dumpConfig, options.dumpDefaultConfig, options.dumpConfigSchema].filter(Boolean)
  if (dumps.length === 0) {
    return { mode: 'profile', profile, fromDefaultProfile: options.fromDefaultProfile, patches, args }
  }
  if (dumps.length > 1) {
    program.error('error: --dump-config, --dump-default-config, and --dump-config-schema are mutually exclusive')
  }
  // The dump is boot-free: it never runs app command-line providers, so it
  // cannot show what those flags would decide, and printing a tree that differs
  // from the same invocation's boot would mislead.
  if (args.length > 0) {
    program.error(`error: config dumps take no app arguments, got ${args.map(argument => JSON.stringify(argument)).join(' ')}`)
  }
  if (options.dumpConfigSchema === true) {
    return { mode: 'dump-config-schema', profile, fromDefaultProfile: options.fromDefaultProfile, patches }
  }
  const defaultOnly = options.dumpDefaultConfig === true
  if (defaultOnly && patches.length > 0) {
    program.error('error: --dump-default-config prints the bundle layers and takes no --patch')
  }
  return { mode: 'dump-config', profile, fromDefaultProfile: options.fromDefaultProfile, defaultOnly, patches }
}

/**
 * Resolve argv into one invocation, or print and exit for help, version, or an
 * error.
 * @param argv - arguments after the Node binary and script.
 * @param version - version string printed by `--version`.
 * @param manageDesktopProfile - permit Desktop's installed carrier to manage its reserved profile's plugins.
 * @returns the resolved invocation.
 */
export function parseDshArgs(argv: readonly string[], version: string, manageDesktopProfile = false): DshInvocation {
  const first = argv[0]
  // Fork: a bare `dsh` opens the terminal UI (equivalent to `dsh tui`). The
  // caller decides whether a non-TTY invocation should print help instead.
  if (argv.length === 0) {
    return { mode: 'profile', profile: 'tui', patches: [], args: [] }
  }
  let resolved: DshInvocation | undefined
  // Annotated, not inferred: the actions below call back into `program`, and an
  // inferred type would be circular through its own chain.
  const program: Command = new Command()
  program
    .name('dsh')
    .version(version, '-V, --version', 'output the version number')
    .usage('[command] [options] [app-args...]')
    .description('dsh: boot an Enpoi Harness profile — an ordered stack of plugin-bundle patch layers under your own overrides.')
    .exitOverride()
    // The launcher's flags come first and end at the first token it does not
    // know; everything from there on belongs to the booted app, including
    // its -h. `dsh -h` with no profile still prints this help, below.
    .helpOption(false)
    .helpCommand(false)
    .allowUnknownOption()
    .passThroughOptions()
    .enablePositionalOptions()
    .argument('[args...]', 'arguments for the booted profile\'s app (see: dsh --profile <name> --help)')
    .option('--profile <name>', 'the profile under $DSH_HOME/profiles to boot', selectProfile)
    .option('--from-default-profile <name>', 'replace a custom profile with a fresh copy of a shipped profile template')
    .option('--patch <path>', 'extra patch-list overlay applied after the profile layer (repeatable)', collect)
    .option('--dump-config', 'print the composed profile tree and exit')
    .option('--dump-config-schema', 'print JSON Schema for profile entries and patches without mounting')
    .option('--dump-default-config', 'print the profile tree without its user layer or --patch overlays and exit')
    .action((args: string[], options: BootOptions & { profile?: string }) => {
      // With the app owning -h, the launcher's own help is what a bare
      // `dsh -h` (no profile to hand it to) must print.
      if (options.profile === undefined) {
        program.error('error: --profile <name> is required')
      }
      const profile = options.profile
      if (profile === '') program.error('error: --profile needs a name')
      rejectElectronProfile(program, profile)
      resolved = resolveBoot(program, profile, options, args)
    })

  // Fork: a clean top-level command overview for `dsh help` / `dsh -h` / `dsh --help`.
  if (first === 'help' || first === '-h' || first === '--help') {
    printLauncherHelp(process.stdout)
    return process.exit(0)
  }

  if (first === 'plugin') {
    const plugin = program.command('plugin').description('manage a profile\'s plugins by forwarding the remaining arguments to pnpm in the profile directory')
    plugin
      // Commander copies the launcher's disabled help option into subcommands. The
      // forwarder restores its own help and stops reading options at forwarded pnpm input.
      .helpOption('-h, --help', 'show this help')
      .passThroughOptions()
      .requiredOption('--profile <name>', 'the profile whose plugins to manage (initialized on first use)', selectProfile)
      .allowUnknownOption()
      .argument('[args...]', 'pnpm arguments, forwarded verbatim (add <pkg>, remove <pkg>, why <pkg>, ...)')
      .action((args: string[], options: { profile: string }) => {
        if (options.profile === '') program.error('error: --profile needs a name')
        if (!manageDesktopProfile) rejectElectronProfile(plugin, options.profile)
        if (args.length === 0) program.error('error: plugin needs pnpm arguments to forward (e.g. add <package>)')
        resolved = { mode: 'plugin', profile: options.profile.toLowerCase() === 'desktop' ? 'desktop' : options.profile, args }
      })
  }

  // Fork: the safe restart command never boots a profile and owns its own
  // parser (help, flag errors, and the marker lifecycle).
  if (first === 'restart') return { mode: 'restart', args: argv.slice(1) }

  // Fork: service management never boots a profile either; the command owns
  // its parser, its per-platform unit templates, and its exit code.
  if (first === 'service') return { mode: 'service', args: argv.slice(1) }

  // Fork: worker service management never boots a profile either.
  if (first === 'worker') return { mode: 'worker', args: argv.slice(1) }

  // Fork: tailnet exposure is managed explicitly, never by install/update.
  if (first === 'tailscale') return { mode: 'tailscale', args: argv.slice(1) }

  // Fork: the Connections remote switch is a plain command too.
  if (first === 'remote') return { mode: 'remote', args: argv.slice(1) }

  // Fork: symmetric device pairing; never boots a profile.
  if (first === 'connections') return { mode: 'connections', args: argv.slice(1) }
  // Fork: USB stick enrolment preparation never boots a profile.
  if (first === 'stick') return { mode: 'stick', args: argv.slice(1) }

  // Fork: embedding-model management never boots a profile.
  if (first === 'context') return { mode: 'context', args: argv.slice(1) }

  try {
    const expanded = first !== undefined && !first.startsWith('-') && first !== 'plugin'
      ? ['--profile', ...argv]
      : argv
    program.parse(expanded, { from: 'user' })
  } catch (error) {
    return process.exit(error instanceof CommanderError ? error.exitCode : 1)
  }
  /* v8 ignore next -- an action resolves or Commander throws */
  if (resolved === undefined) throw new Error('dsh: no invocation resolved')
  return resolved
}
