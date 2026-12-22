/**
 * PRE-CONNECTION FALLBACK heavy-provider manifests.
 *
 * The host's `enpoiHeavy.manifests` reply is the single source of truth for
 * everything the Add Provider and provider-detail surfaces render (see
 * `heavy-manifest-source.ts`): the running profile plugin executes those
 * manifests, so only they can say whether a provider is addable. This table
 * is the small, clearly-labelled fallback the page renders before the first
 * host reply — it mirrors the host table's ids and facts but is never
 * authoritative, and a host reply replaces it wholesale.
 *
 * Every service URL here is loopback: an operator's own server lives in the
 * host's private `$DSH_HOME/heavy-server-overlay.json`, never in this table.
 * A `delivery: 'direct'` entry is the exception by definition: it names the
 * vendor's public endpoint (`https://api.commandcode.ai`), never an operator
 * address, and the URL test pins it to that documented host.
 *
 * @module ui-settings-models/heavy-providers
 */

/** One shell step of an install or teardown run. */
export interface HeavyProviderStep {
  /** Human stage label shown in the progress UI. */
  label: string
  /** Shell command executed by the host's generic step runner. */
  command: string
  /** Working directory override (placeholders allowed). */
  cwd?: string
  /** A failing optional step does not fail the run. */
  optional?: boolean
  /** Relative progress weight (default 1). */
  weight?: number
}

/** One HTTP health probe. */
export interface HeavyProviderHealth {
  url: string
  /** Accepted HTTP statuses; default any 2xx. */
  expectStatus?: readonly number[]
  /** Substring the response body must contain when set. */
  expectBody?: string
  /** Request headers the probe must carry (a vendor gate may need a client identity). */
  headers?: Readonly<Record<string, string>>
  timeoutMs?: number
}

/** What a local install path needs on the machine. */
export type HeavyLocalRuntime = 'vendor-app' | 'docker' | 'podman' | 'node'

/**
 * A structured host prerequisite a local install variant declares, checked by
 * the host preflight instead of inferring a tool from step commands.
 */
export type HeavyLocalRequirement = 'docker' | 'podman' | 'systemd-user'

/** One platform's local install path. */
export interface HeavyPlatformInstall {
  /** Human label override; defaults to the local install label. */
  label?: string
  /** Dependency hints override; defaults to `local.deps`. */
  deps?: readonly string[]
  /** Footprint hint override; defaults to `local.diskHint`. */
  diskHint?: string
  /** Prerequisite this variant needs; defaults to `local.runtime`. */
  runtime?: HeavyLocalRuntime
  /**
   * Why this platform has no supported local install. Present means the path
   * is refused before any step runs and `steps` is empty; the reason is shown
   * verbatim by the host's preflight and install RPC.
   */
  unsupported?: string
  /**
   * Structured host prerequisites the variant needs. The host preflight
   * refuses a path whose requirement the runtime probe cannot satisfy.
   */
  requires?: readonly HeavyLocalRequirement[]
  /** Steps executed in order for this platform. */
  steps: readonly HeavyProviderStep[]
}

/** The platform-keyed local install table; `default` is the fallback. */
export interface HeavyInstallTable {
  default: HeavyPlatformInstall
  linux?: HeavyPlatformInstall
  darwin?: HeavyPlatformInstall
  win32?: HeavyPlatformInstall
}

/** Install path on this device, with platform-keyed variants. */
export interface HeavyLocalInstall {
  label: string
  baseURL: string
  deps: readonly string[]
  diskHint: string
  /** Prerequisite the default variant needs, unless a variant overrides it. */
  runtime?: HeavyLocalRuntime
  /** Dashboard served by the local install (defaults to {@link HeavyProviderManifest.dashboardUrl}). */
  dashboardUrl?: string
  /** Platform-keyed steps; a platform without an entry uses `default`. */
  install: HeavyInstallTable
  health: HeavyProviderHealth
}

/** The platforms with a declared install variant. */
export const HEAVY_PLATFORMS = ['linux', 'darwin', 'win32'] as const

/** A platform key accepted by {@link resolveHeavyInstall}. */
export type HeavyPlatform = (typeof HEAVY_PLATFORMS)[number]

/** One platform's install resolved against the local defaults. */
export interface ResolvedHeavyInstall {
  label: string
  deps: readonly string[]
  diskHint: string
  steps: readonly HeavyProviderStep[]
  /** Why the resolved platform is refused, when its variant declares `unsupported`. */
  unsupported?: string | undefined
}

/**
 * Resolve the install path for one platform (`process.platform` on the host).
 * @param local - the manifest's local install table.
 * @param platform - the platform key; an unknown key uses `default`.
 * @returns the platform variant with the local defaults filled in.
 */
export function resolveHeavyInstall(local: HeavyLocalInstall, platform: string): ResolvedHeavyInstall {
  const variant = platform === 'linux' || platform === 'darwin' || platform === 'win32'
    ? local.install[platform] ?? local.install.default
    : local.install.default
  return {
    label: variant.label ?? local.label,
    deps: variant.deps ?? local.deps,
    diskHint: variant.diskHint ?? local.diskHint,
    steps: variant.steps,
    unsupported: variant.unsupported,
  }
}

/**
 * Dashboard URLs the operator should be able to open: the detected
 * instance's dashboard and the loopback dashboard of a local install (both
 * loopback by default, so they usually deduplicate to one URL).
 * @param manifest - the heavy manifest.
 * @param mode - restrict to one mode; omitted returns both (deduplicated).
 * @returns URLs in display order (detected endpoint first).
 */
export function heavyDashboardUrls(manifest: HeavyProviderManifest, mode?: 'reuse' | 'local'): string[] {
  const localUrl = manifest.local.dashboardUrl ?? manifest.dashboardUrl
  const entries = mode === 'reuse'
    ? [manifest.dashboardUrl]
    : mode === 'local'
      ? [localUrl]
      : [manifest.dashboardUrl, localUrl]
  return [...new Set(entries.filter((url): url is string => url !== undefined && url !== ''))]
}

/** One credential identity a manifest's native pool declares. */
export interface HeavyManifestPoolIdentity {
  /** Stable identity key (pool state file, logs, Keys card). */
  id: string
  /** Credential reference resolved through the credentials service or the launch environment. */
  credentialRef: string
  /** Lower serves first under `priority-sticky`; omission ranks last. */
  priority?: number
  /** Disabled identities are skipped without losing their cooldown state. */
  enabled?: boolean
}

/** A provider-native credential pool a route profile declares. */
export interface HeavyManifestPool {
  /** Selection strategy; defaults to `priority-sticky`. */
  strategy?: 'priority-sticky' | 'balanced'
  /** The route's credential identities (≥ 1, unique ids); secrets never appear here. */
  identities: readonly HeavyManifestPoolIdentity[]
}

/** One heavy provider's complete declaration. */
export interface HeavyProviderManifest {
  id: string
  label: string
  summary: string
  /** llm-pi-ai wire protocol the route declares. */
  protocol: string
  /**
   * pi-ai wire-compatibility switches the created route profile carries, as a
   * record of compat field → boolean. The names are llm-pi-ai's offered
   * vocabulary for this manifest's `protocol`; the host manifest table
   * validates them and the route write stores them.
   */
  compat?: Readonly<Record<string, boolean>>
  /**
   * How an added route reaches its endpoint.
   * - `service` (default): a service instance this device can detect and
   *   health-probe; the manifest's addresses are loopback.
   * - `direct`: the vendor's public endpoint. There is no on-device instance
   *   to detect; status probes the declared vendor health URL directly, reuse
   *   writes the vendor baseURL without model discovery, and the route is
   *   expected to carry its own credential pool.
   */
  delivery?: 'service' | 'direct'
  /**
   * Settings namespace the route profile is written to, addressed by plugin
   * entry id. Defaults to `llm-pi-ai`; a custom-protocol provider names its
   * own adapter plugin's namespace so the profile never lands in a section
   * whose schema cannot parse it.
   */
  settingsNs?: string
  /**
   * Provider-native credential pool written into the route profile. Required
   * to declare one's own `settingsNs`: the pool is that adapter's schema, and
   * an llm-pi-ai route must never declare one (its fronting service owns the
   * keys, or it uses a single unified key).
   */
  pool?: HeavyManifestPool
  /**
   * Route auth. `none` writes `keyless: true` (no credential is ever sent);
   * `unified` stores one shared gateway key under `apiKeyEnv`. A route served
   * by its own adapter may additionally carry a `pool`.
   */
  auth: {
    kind: 'none' | 'unified'
    apiKeyEnv?: string
    keyless: boolean
  }
  /**
   * Request header the route uses for header-based routing affinity. Mirrors
   * the host manifest field; the host adapter writes it into the route.
   */
  sessionHeader?: string
  /**
   * Which source may fill the served catalog when the route lists no models:
   * only `endpoint` is supported, treating the endpoint's discovered listing
   * as authoritative instead of falling back to the installed catalog.
   */
  catalogAuthority?: 'endpoint'
  dashboardUrl?: string
  docsUrl?: string
  /**
   * GitHub releases API feed whose newest release carries this provider's
   * desktop installers; the platform download steps interpolate the same
   * default. Mirrors the host manifest field so a repointed feed stays one
   * value across both tables.
   */
  releasesApi?: string
  /**
   * Optional release source the provider's installer/downloader reads instead
   * of its upstream default: an `https://` releases API URL or an `owner/repo`
   * slug. Deployment-varying; the install step appends `--releases-api` when
   * the effective manifest declares one.
   */
  releaseSource?: string
  /**
   * Port the service listens on by default (detection's first candidate); a
   * `delivery: 'direct'` entry declares the vendor port (443).
   */
  defaultPort: number
  /** Account flows that need a browser; rendered as badges. */
  requiresBrowser: readonly string[]
  /** Operator-facing quirks shown in Add Provider and the detail panel. */
  quirks: readonly string[]
  /**
   * Least-compute option: for `service` delivery an instance already running
   * on THIS device (zero install, retargeted only by the host's private
   * server overlay); for `direct` delivery the vendor endpoint itself.
   */
  reuse: {
    label: string
    baseURL: string
    note: string
    health: HeavyProviderHealth
  }
  /** Install path on this device. */
  local: HeavyLocalInstall
  /** Teardown path; warnings are the explicit confirmations the UI must show. */
  removal: {
    steps: readonly HeavyProviderStep[]
    /** Windows-native replacement teardown steps; absent means `steps` is platform-neutral. */
    win32Steps?: readonly HeavyProviderStep[]
    warnings: readonly string[]
  }
  /**
   * One model id written when discovery returns nothing and the provider
   * accepts it. Omit for a fully-discoverable service: an empty discovery
   * then writes an empty model list instead of fabricating an id the service
   * never advertised.
   */
  fallbackModel?: string
  /** Present when no llm-pi-ai route can exist yet; install is blocked in v1. */
  unsupported?: {
    reason: string
    plannedWith: string
    reuseUrl: string
  }
}

/**
 * The commandcode vendor health probe. The vendor gate serves CLI-shaped
 * clients and may answer a generic client 4xx, so the probe carries the four
 * CLI identity headers (owner: `enpoi-commandcode-provider/src/headers.ts`)
 * and accepts the documented non-2xx statuses; a working route must never
 * read as unreachable.
 */
const COMMANDCODE_HEALTH: HeavyProviderHealth = {
  url: 'https://api.commandcode.ai/',
  timeoutMs: 5000,
  expectStatus: [200, 401, 403, 404, 405],
  headers: {
    'x-command-code-version': '1.54.0',
    'x-cli-environment': 'production',
    'x-project-slug': 'opencode',
    'user-agent': 'cli',
  },
}

/** The commandcode setup step: link and build the provider package (idempotent). */
const COMMANDCODE_INSTALL_STEP: HeavyProviderStep = {
  label: 'Link and build the DSH provider package',
  command: 'node "$DSH_HEAVY_PROFILE_DIR/packages/enpoi-commandcode-provider/scripts/install.mjs" "$DSH_HEAVY_PROFILE_DIR"',
  weight: 3,
}

/** Port Meridian listens on (its documented default); the unit, agent, and health wait render it. */
const MERIDIAN_PORT = 3456

/** launchd label for the Meridian user agent (macOS). */
const MERIDIAN_LAUNCHD_LABEL = 'dev.meridian.proxy'

/** The npm packages the install resolves; the teardown leaves both installed. */
const MERIDIAN_CLAUDE_CLI_PACKAGE = '@anthropic-ai/claude-code'
const MERIDIAN_PACKAGE = '@rynfar/meridian'

/** The Meridian health probe, shared by every platform variant. */
const MERIDIAN_HEALTH: HeavyProviderHealth = { url: `http://127.0.0.1:${MERIDIAN_PORT}/health`, timeoutMs: 5000 }

/** Node + npm preflight: both packages are npm global installs and the SDK needs Node >= 22. */
const MERIDIAN_NODE_STEP: HeavyProviderStep = {
  label: 'Check Node.js and npm',
  command: 'command -v node >/dev/null && command -v npm >/dev/null || { echo "Meridian needs Node.js >= 22 with npm on PATH"; exit 1; }; major="$(node -p \'process.versions.node.split(".")[0]\')"; [ "$major" -ge 22 ] || { echo "Meridian needs Node.js >= 22 (found $(node -v))"; exit 1; }',
}

/** The Claude Code CLI install, skipped when a sufficient version is present. */
const MERIDIAN_CLI_STEP: HeavyProviderStep = {
  label: 'Install the Claude Code CLI when it is missing or older than 2.1.293',
  command: `GLOBAL_BIN="$(npm prefix -g)/bin" && export PATH="$GLOBAL_BIN:$PATH"; have="$(claude --version 2>/dev/null | grep -oE '[0-9]+\\.[0-9]+\\.[0-9]+' | head -1)"; if [ -n "$have" ] && node -e 'const [a,b,c]=process.argv[1].split(".").map(Number); process.exit(a>2||(a===2&&(b>1||(b===1&&c>=293)))?0:1)' "$have"; then echo "Claude Code CLI $have is installed"; else npm install -g ${MERIDIAN_CLAUDE_CLI_PACKAGE}; fi`,
  weight: 2,
}

/** The subscription-login precheck; an API-key session fails before Meridian is installed. */
const MERIDIAN_LOGIN_STEP: HeavyProviderStep = {
  label: 'Require a Claude subscription login',
  command: 'GLOBAL_BIN="$(npm prefix -g)/bin" && export PATH="$GLOBAL_BIN:$PATH"; env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN claude auth status 2>/dev/null | grep -q \'"claude.ai"\' || { echo "the Claude Code CLI is not signed in to a Claude subscription"; echo "run: env -u ANTHROPIC_API_KEY claude auth login --claudeai"; echo "then re-run this install"; exit 1; }',
  weight: 2,
}

/** The Meridian npm install: always `@latest`, so a re-run is the upgrade path. */
const MERIDIAN_INSTALL_STEP: HeavyProviderStep = {
  label: 'Install Meridian',
  command: `npm install -g ${MERIDIAN_PACKAGE}@latest`,
  weight: 2,
}

/** The systemd user unit: `node <dist/cli.js>` plus the npm global bin on PATH. */
const MERIDIAN_SYSTEMD_UNIT_STEP: HeavyProviderStep = {
  label: 'Write the systemd user unit',
  command: `mkdir -p {config}/systemd/user && NODE_BIN="$(command -v node)" && GLOBAL_BIN="$(npm prefix -g)/bin" && ENTRY="$(node -e 'console.log(require("fs").realpathSync(process.argv[1]))' "$(npm root -g)/${MERIDIAN_PACKAGE}/dist/cli.js")" || { echo "could not resolve ${MERIDIAN_PACKAGE}/dist/cli.js under $(npm root -g 2>/dev/null); run the Meridian install step first"; exit 1; }; cat > {config}/systemd/user/meridian.service <<EOF
[Unit]
Description=Meridian — standalone API bridge for the Claude subscription (official Agent SDK)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
# node plus the resolved cli.js: the bin's #!/usr/bin/env node shebang does not resolve here
ExecStart=$NODE_BIN $ENTRY
Restart=on-failure
RestartSec=10s
StandardOutput=journal
StandardError=journal
Environment=HOME=%h
Environment=MERIDIAN_HOST=127.0.0.1
Environment=MERIDIAN_PORT=${MERIDIAN_PORT}
Environment=MERIDIAN_PASSTHROUGH=1
Environment=MERIDIAN_ENFORCE_MAX_TOKENS=1
# the Agent SDK spawns claude, which lives in the npm global bin
Environment=PATH=$GLOBAL_BIN:{home}/.local/bin:/usr/local/bin:/usr/bin:/bin

[Install]
WantedBy=default.target
EOF`,
}

/** Enable the unit through the user manager. */
const MERIDIAN_SYSTEMD_ENABLE_STEP: HeavyProviderStep = {
  label: 'Enable and start the unit',
  command: 'systemctl --user daemon-reload && systemctl --user enable --now meridian.service',
}

/** The launchd agent, written with the resolved node and entry paths. */
const MERIDIAN_LAUNCHD_WRITE_STEP: HeavyProviderStep = {
  label: 'Write the launchd agent',
  command: `mkdir -p {home}/Library/LaunchAgents {home}/Library/Logs && NODE_BIN="$(command -v node)" && GLOBAL_BIN="$(npm prefix -g)/bin" && ENTRY="$(node -e 'console.log(require("fs").realpathSync(process.argv[1]))' "$(npm root -g)/${MERIDIAN_PACKAGE}/dist/cli.js")" || { echo "could not resolve ${MERIDIAN_PACKAGE}/dist/cli.js under $(npm root -g 2>/dev/null); run the Meridian install step first"; exit 1; }; cat > {home}/Library/LaunchAgents/${MERIDIAN_LAUNCHD_LABEL}.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MERIDIAN_LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$ENTRY</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>{home}</string>
    <key>MERIDIAN_HOST</key>
    <string>127.0.0.1</string>
    <key>MERIDIAN_PORT</key>
    <string>${MERIDIAN_PORT}</string>
    <key>MERIDIAN_PASSTHROUGH</key>
    <string>1</string>
    <key>MERIDIAN_ENFORCE_MAX_TOKENS</key>
    <string>1</string>
    <key>PATH</key>
    <string>$GLOBAL_BIN:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>{home}/Library/Logs/meridian.log</string>
  <key>StandardErrorPath</key>
  <string>{home}/Library/Logs/meridian.err.log</string>
</dict>
</plist>
EOF`,
}

/** Bootstrap (or reload) the agent and then force one start. */
const MERIDIAN_LAUNCHD_LOAD_STEP: HeavyProviderStep = {
  label: 'Load and start the agent',
  command: `launchctl bootout gui/$(id -u)/${MERIDIAN_LAUNCHD_LABEL} 2>/dev/null || true; launchctl bootstrap gui/$(id -u) {home}/Library/LaunchAgents/${MERIDIAN_LAUNCHD_LABEL}.plist 2>/dev/null || launchctl load -w {home}/Library/LaunchAgents/${MERIDIAN_LAUNCHD_LABEL}.plist; launchctl kickstart -k gui/$(id -u)/${MERIDIAN_LAUNCHD_LABEL}`,
}

/** Bounded health wait: the unit starts the proxy, this waits for /health. */
const MERIDIAN_WAIT_STEP: HeavyProviderStep = {
  label: 'Wait for Meridian',
  command: `for i in {1..30}; do curl -fsS http://127.0.0.1:${MERIDIAN_PORT}/health >/dev/null && exit 0; sleep 2; done; echo "Meridian did not answer /health within 60s — check the user service log (systemctl --user status meridian.service, or launchctl print gui/$(id -u)/dev.meridian.proxy)"; exit 1`,
}

/** Linux (and systemd-like) Meridian provisioning. */
const MERIDIAN_SYSTEMD_STEPS: readonly HeavyProviderStep[] = [
  MERIDIAN_NODE_STEP,
  MERIDIAN_CLI_STEP,
  MERIDIAN_LOGIN_STEP,
  MERIDIAN_INSTALL_STEP,
  MERIDIAN_SYSTEMD_UNIT_STEP,
  MERIDIAN_SYSTEMD_ENABLE_STEP,
  MERIDIAN_WAIT_STEP,
]

/** macOS Meridian provisioning: the same packages behind a LaunchAgent. */
const MERIDIAN_LAUNCHD_STEPS: readonly HeavyProviderStep[] = [
  MERIDIAN_NODE_STEP,
  MERIDIAN_CLI_STEP,
  MERIDIAN_LOGIN_STEP,
  MERIDIAN_INSTALL_STEP,
  MERIDIAN_LAUNCHD_WRITE_STEP,
  MERIDIAN_LAUNCHD_LOAD_STEP,
  MERIDIAN_WAIT_STEP,
]

/**
 * FreeLLMAPI's GitHub releases feed, the shipped default the macOS and Windows
 * desktop-download steps resolve the latest asset from. Kept as one named
 * setting-like constant so an operator or fork repoints it in one place
 * instead of editing shell command strings, and it fills the fallback
 * manifest's `releasesApi` field (pinned to the host manifest table by the
 * client-mirror fixture) so both halves carry the same feed.
 */
export const FREELLMAPI_RELEASES_API = 'https://api.github.com/repos/tashfeenahmed/freellmapi/releases/latest'

/** launchd label for the antigravity user agent (macOS). */
const ANTIGRAVITY_LAUNCHD_LABEL = 'dev.enpoi.antigravity-proxy'

/**
 * The npm install step every antigravity platform shares; the fixed `~/.local`
 * prefix is the path both user-service units name (see the host manifest for
 * the full rationale: system-Node prefixes are not writable and nvm/fnm
 * prefixes are not on the service path).
 */
const ANTIGRAVITY_NPM_STEP: HeavyProviderStep = {
  label: 'Install the proxy package',
  command: 'mkdir -p "{home}/.local/bin" && npm install -g --prefix "{home}/.local" antigravity-claude-proxy',
  weight: 2,
}

/** The antigravity health wait, shared by every platform variant. */
const ANTIGRAVITY_WAIT_STEP: HeavyProviderStep = {
  label: 'Wait for the proxy',
  command: 'for i in {1..30}; do curl -fsS http://127.0.0.1:8082/health >/dev/null && exit 0; sleep 2; done; echo "proxy did not answer within 60s"; exit 1',
}

/** Linux (and systemd-like) antigravity provisioning. */
const ANTIGRAVITY_SYSTEMD_STEPS: readonly HeavyProviderStep[] = [
  ANTIGRAVITY_NPM_STEP,
  {
    label: 'Write the systemd user unit',
    // `start --log` is the package's foreground mode; a bare invocation only
    // prints help. The unit's main process must stay the server.
    command: 'mkdir -p {config}/systemd/user && cat > {config}/systemd/user/antigravity-proxy.service <<\'EOF\'\n[Unit]\nDescription=Antigravity Claude proxy (per-device)\nAfter=network-online.target\n\n[Service]\nEnvironment=PORT=8082\nEnvironment=HOST=127.0.0.1\nEnvironment=PATH={home}/.local/bin:/usr/local/bin:/usr/bin:/bin\nExecStart=/bin/bash -lc \'BIN="{home}/.local/bin/antigravity-claude-proxy"; test -x "$BIN" || BIN="$(command -v antigravity-claude-proxy)"; exec "$BIN" start --log\'\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\nEOF',
  },
  { label: 'Enable and start the unit', command: 'systemctl --user daemon-reload && systemctl --user enable --now antigravity-proxy.service' },
  {
    label: 'Enable lingering (the unit starts without an open login session)',
    command: 'loginctl enable-linger "$(id -un)"',
    optional: true,
  },
  ANTIGRAVITY_WAIT_STEP,
]

/** macOS antigravity provisioning: the same npm package behind a LaunchAgent. */
const ANTIGRAVITY_LAUNCHD_STEPS: readonly HeavyProviderStep[] = [
  ANTIGRAVITY_NPM_STEP,
  {
    label: 'Write the launchd agent',
    command: `mkdir -p {home}/Library/LaunchAgents {home}/Library/Logs && cat > {home}/Library/LaunchAgents/${ANTIGRAVITY_LAUNCHD_LABEL}.plist <<'EOF'\n<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>${ANTIGRAVITY_LAUNCHD_LABEL}</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>/bin/bash</string>\n    <string>-lc</string>\n    <string>BIN="{home}/.local/bin/antigravity-claude-proxy"; test -x "$BIN" || BIN="$(command -v antigravity-claude-proxy)"; exec "$BIN" start --log</string>\n  </array>\n  <key>EnvironmentVariables</key>\n  <dict>\n    <key>PORT</key>\n    <string>8082</string>\n    <key>HOST</key>\n    <string>127.0.0.1</string>\n    <key>PATH</key>\n    <string>/opt/homebrew/bin:/usr/local/bin:{home}/.local/bin:{home}/.nvm/versions/node/current/bin:{home}/Library/Application Support/fnm/aliases/default/bin:{home}/.local/share/fnm/aliases/default/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>\n  </dict>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>\n  <key>StandardOutPath</key>\n  <string>{home}/Library/Logs/antigravity-proxy.log</string>\n  <key>StandardErrorPath</key>\n  <string>{home}/Library/Logs/antigravity-proxy.err.log</string>\n</dict>\n</plist>\nEOF`,
  },
  {
    label: 'Load and start the agent',
    command: `launchctl bootout gui/$(id -u)/${ANTIGRAVITY_LAUNCHD_LABEL} 2>/dev/null || true; launchctl bootstrap gui/$(id -u) {home}/Library/LaunchAgents/${ANTIGRAVITY_LAUNCHD_LABEL}.plist 2>/dev/null || launchctl load -w {home}/Library/LaunchAgents/${ANTIGRAVITY_LAUNCHD_LABEL}.plist`,
  },
  ANTIGRAVITY_WAIT_STEP,
]

/** Port CLIProxyAPI listens on by default. */
const CLIPROXYAPI_PORT = 8317

/** The official CLIProxyAPI documentation site. */
const CLIPROXYAPI_DOCS_URL = 'https://help.router-for.me/'

/** The host-provided installer helper; it owns release verification and the user service. */
const CLIPROXYAPI_HELPER_ENV = '$DSH_HEAVY_HELPER'

/** Installation and removal run the same helper, so platform behaviour never diverges in shell. */
const CLIPROXYAPI_INSTALL_STEP: HeavyProviderStep = {
  label: 'Install CLIProxyAPI (verified release and user service)',
  command: `node "${CLIPROXYAPI_HELPER_ENV}" install --dsh-home "$DSH_HEAVY_DSH_HOME"`,
  weight: 3,
}

const CLIPROXYAPI_REMOVE_STEP: HeavyProviderStep = {
  label: 'Remove the CLIProxyAPI install (stop the service and remove verified files)',
  command: `node "${CLIPROXYAPI_HELPER_ENV}" remove --dsh-home "$DSH_HEAVY_DSH_HOME"`,
  weight: 2,
}

const CLIPROXYAPI_HEALTH: HeavyProviderHealth = {
  url: `http://127.0.0.1:${CLIPROXYAPI_PORT}/healthz`,
  timeoutMs: 5000,
}

/** The heavy providers v1 ships (the pre-connection fallback). */
export const FALLBACK_HEAVY_PROVIDER_MANIFESTS: readonly HeavyProviderManifest[] = [
  {
    id: 'freellmapi',
    label: 'FreeLLMAPI',
    summary: 'Self-hosted free-tier gateway: ~30 providers behind one OpenAI-compatible endpoint.',
    protocol: 'openai-completions',
    auth: { kind: 'unified', apiKeyEnv: 'FREELLMAPI_API_KEY', keyless: false },
    dashboardUrl: 'http://127.0.0.1:3002',
    docsUrl: 'https://freellmapi.co',
    releasesApi: FREELLMAPI_RELEASES_API,
    defaultPort: 3002,
    // Browser badges belong only to account flows that cannot complete without
    // a browser (antigravity's Google OAuth); FreeLLMAPI's dashboard steps are
    // ordinary quirks, not an operator-blocking browser requirement.
    requiresBrowser: [],
    quirks: [
      'Local install dependencies: Linux uses Docker/Podman compose; macOS/Windows use the vendor desktop app (no Docker needed there)',
      'First-run setup code and password-reset code appear only in `docker compose logs`; upstream provider keys are added on the web dashboard',
      'Unified key is the only client auth — never expose this port beyond the local machine',
      'Losing ENCRYPTION_KEY (in ~/freellmapi/.env) makes every stored upstream key unrecoverable',
      'The free-tier catalog is a monthly snapshot; /v1/models can list models no key serves',
      'A missing bind-mounted JSON file is created as a directory by Docker → boot loop',
      'Windows: the desktop-app install steps run through native PowerShell (powershell.exe or pwsh); no Git Bash is required',
    ],
    reuse: {
      label: 'Use a detected instance',
      baseURL: 'http://127.0.0.1:3002/v1',
      note: 'Zero install: uses a FreeLLMAPI instance already running on this device.',
      health: { url: 'http://127.0.0.1:3002/api/ping', timeoutMs: 5000 },
    },
    local: {
      label: 'Install locally (Docker or Podman)',
      baseURL: 'http://127.0.0.1:3002/v1',
      deps: ['Docker Engine or Podman, with Compose'],
      diskHint: '~700 MB disk (536 MB image), ~84 MB RAM idle, no GPU',
      dashboardUrl: 'http://127.0.0.1:3002',
      runtime: 'docker',
      install: {
        // Unknown platforms fall back to the manual Docker Compose path.
        default: {
          steps: [
            // Re-running the install keeps an existing clone. A non-git
            // directory is replaced only when it holds no `.env` (that file
            // carries ENCRYPTION_KEY, whose loss makes stored keys
            // unrecoverable).
            { label: 'Clone FreeLLMAPI', command: 'if [ -d "{home}/freellmapi" ] && [ ! -d "{home}/freellmapi/.git" ]; then if [ -f "{home}/freellmapi/.env" ]; then echo "Existing {home}/freellmapi/.env found without .git; refusing to wipe it — move the directory aside, then retry" >&2; exit 1; fi; rm -rf "{home}/freellmapi" 2>/dev/null || true; fi; test -d "{home}/freellmapi/.git" || git clone --depth 1 https://github.com/tashfeenahmed/freellmapi "{home}/freellmapi"', weight: 2 },
            {
              label: 'Generate ENCRYPTION_KEY',
              // PORT is the HOST port (compose maps ${PORT}:3001); keep it at
              // 3002 so the local route's baseURL resolves. An existing .env
              // is kept only when its ENCRYPTION_KEY is non-empty: an empty
              // key makes every stored upstream key unrecoverable.
              command: 'if [ ! -f "{home}/freellmapi/.env" ] || ! grep -qE \'^ENCRYPTION_KEY=.+\' "{home}/freellmapi/.env"; then printf "ENCRYPTION_KEY=%s\\nPORT=3002\\nHOST_BIND=127.0.0.1\\n" "$(openssl rand -hex 32)" > "{home}/freellmapi/.env"; fi',
            },
            {
              label: 'Start the stack',
              // Docker or Podman: preflight offers Podman as the substitute,
              // so the step must resolve whichever engine exists. A Podman
              // without its compose plugin has to fail here, not midway
              // through `up`.
              command: 'ENGINE="$(command -v docker || command -v podman)"; test -n "$ENGINE" || { echo "neither docker nor podman is installed"; exit 1; }; "$ENGINE" compose version >/dev/null 2>&1 || { echo "podman compose plugin missing (need podman-compose)"; exit 1; }; "$ENGINE" compose up -d',
              cwd: '{home}/freellmapi',
            },
            {
              label: 'Wait for the gateway',
              command: 'for i in {1..60}; do curl -fsS http://127.0.0.1:3002/api/ping >/dev/null && exit 0; sleep 2; done; echo "gateway did not answer within 120s"; exit 1',
            },
          ],
        },
        // No linux override: the vendor one-liner is Docker-only, while
        // preflight accepts Podman as the substitute runtime, so Linux uses
        // the same engine-aware compose path as every other platform.
        // macOS prefers the vendor desktop app: no Docker Desktop overhead.
        darwin: {
          label: 'Install locally (vendor desktop app, no Docker)',
          deps: ['macOS 11+'],
          diskHint: '~250 MB app; data in ~/Library/Application Support/FreeLLMAPI',
          runtime: 'vendor-app',
          steps: [
            {
              label: 'Download the latest .dmg',
              // Apple Silicon and Intel ship separate disk images; picking by
              // `uname -m` keeps the install correct on both. The asset name
              // ends `-<arch>.dmg`, so the pattern must carry that hyphen (a
              // `"arm64` pattern can never match). A re-run keeps the image
              // already in ~/Downloads.
              command: 'arch="$(uname -m)"; test "$arch" = arm64 || arch=x64; url="$(curl -fsSL ' + FREELLMAPI_RELEASES_API + ' | grep -oE \'"browser_download_url": *"[^"]+-\'"$arch"\'\\.dmg"\' | head -1 | cut -d\'"\' -f4)"; test -n "$url" || { echo "no FreeLLMAPI $arch .dmg in the latest release"; exit 1; }; mkdir -p "{home}/Downloads"; test -f "{home}/Downloads/FreeLLMAPI.dmg" || curl -fsSL -o "{home}/Downloads/FreeLLMAPI.dmg" "$url"',
              weight: 2,
            },
            {
              label: 'Install the app from the disk image',
              // A per-run mount point is detached and removed even when the
              // copy fails, so a hung volume never blocks the next attempt.
              command: 'MOUNT="/tmp/freellmapi-dmg-$$"; mkdir -p "$MOUNT"; hdiutil attach "{home}/Downloads/FreeLLMAPI.dmg" -nobrowse -quiet -mountpoint "$MOUNT" && cp -R "$MOUNT"/*.app /Applications/; status=$?; hdiutil detach "$MOUNT" -quiet >/dev/null 2>&1 || true; rmdir "$MOUNT" 2>/dev/null || true; exit $status',
            },
            {
              label: 'Pin the desktop app to port 3002',
              command: 'mkdir -p "{home}/Library/Application Support/FreeLLMAPI" && printf \'{"port":3002}\\n\' > "{home}/Library/Application Support/FreeLLMAPI/config.json"',
            },
            { label: 'Launch FreeLLMAPI', command: 'open -a FreeLLMAPI' },
            {
              label: 'Wait for the gateway',
              command: 'for i in {1..60}; do curl -fsS http://127.0.0.1:3002/api/ping >/dev/null && exit 0; sleep 2; done; echo "gateway did not answer within 120s"; exit 1',
            },
          ],
        },
        // Windows only ships a desktop app (no Docker path in the vendor docs).
        // Steps are native PowerShell, executed through `powershell.exe` (or a
        // configured `pwsh.exe`); no Git Bash or /bin/bash is assumed.
        win32: {
          label: 'Install locally (vendor desktop app, no Docker)',
          deps: ['Windows 10+', 'PowerShell (powershell.exe or pwsh)'],
          diskHint: '~250 MB app; data in %APPDATA%\\FreeLLMAPI',
          runtime: 'vendor-app',
          steps: [
            {
              label: 'Download the latest installer',
              // The release feed is parsed in PowerShell; an empty asset match
              // fails the step before any download is attempted.
              command: "$ErrorActionPreference='Stop'; $dir=Join-Path $env:USERPROFILE 'Downloads'; New-Item -ItemType Directory -Force -Path $dir | Out-Null; $rel=Invoke-RestMethod -Uri '"
                + FREELLMAPI_RELEASES_API
                + "' -UseBasicParsing; $asset=$rel.assets | Where-Object { $_.name -like '*.exe' } | Select-Object -First 1; if (-not $asset) { Write-Output 'no .exe in the latest release'; exit 1 }; Invoke-WebRequest -Uri $asset.browser_download_url -OutFile (Join-Path $dir 'FreeLLMAPI-Setup.exe') -UseBasicParsing",
              weight: 2,
            },
            {
              label: 'Install silently',
              command: "Start-Process -FilePath (Join-Path $env:USERPROFILE 'Downloads\\FreeLLMAPI-Setup.exe') -ArgumentList '/S' -Wait",
            },
            {
              label: 'Pin the desktop app to port 3002',
              command: "$appDir=Join-Path $env:APPDATA 'FreeLLMAPI'; New-Item -ItemType Directory -Force -Path $appDir | Out-Null; Set-Content -Path (Join-Path $appDir 'config.json') -Value '{\"port\":3002}' -Encoding ascii",
            },
            {
              label: 'Launch FreeLLMAPI',
              command: "Start-Process -FilePath (Join-Path $env:LOCALAPPDATA 'Programs\\FreeLLMAPI\\FreeLLMAPI.exe')",
            },
            {
              label: 'Wait for the gateway',
              command: "$ok=$false; for ($i=0; $i -lt 60; $i++) { try { $r=Invoke-WebRequest -Uri 'http://127.0.0.1:3002/api/ping' -UseBasicParsing -TimeoutSec 2; if ($r.StatusCode -ge 200 -and $r.StatusCode -lt 300) { $ok=$true; break } } catch {}; Start-Sleep -Seconds 2 }; if (-not $ok) { Write-Output 'gateway did not answer within 120s'; exit 1 }; exit 0",
            },
          ],
        },
      },
      health: { url: 'http://127.0.0.1:3002/api/ping', timeoutMs: 5000 },
    },
    removal: {
      steps: [
        // Resolve the engine the same way the install did; every step is
        // fail-soft so a machine that moved to another engine still cleans up.
        { label: 'Stop the stack and drop its volume', command: 'ENGINE="$(command -v docker || command -v podman)"; test -n "$ENGINE" && "$ENGINE" compose down -v', cwd: '{home}/freellmapi', optional: true },
        { label: 'Remove the container image', command: 'ENGINE="$(command -v docker || command -v podman)"; test -n "$ENGINE" && "$ENGINE" image rm ghcr.io/tashfeenahmed/freellmapi:latest', optional: true },
        { label: 'Remove the clone directory', command: 'rm -rf "{home}/freellmapi"' },
        // The vendor desktop-app leftovers are platform-guarded: each step
        // exits cleanly on the platforms it does not own and never fails a
        // teardown.
        {
          label: 'Remove the macOS desktop app and its data',
          optional: true,
          command: 'test "$(uname -s)" = Darwin || exit 0; pkill -f FreeLLMAPI 2>/dev/null || true; hdiutil detach "/tmp/freellmapi-dmg" >/dev/null 2>&1 || true; rm -rf /Applications/FreeLLMAPI.app "{home}/Library/Application Support/FreeLLMAPI" "{home}/Downloads/FreeLLMAPI.dmg" /tmp/freellmapi-dmg',
        },
        {
          label: 'Remove the Windows desktop app and its data',
          optional: true,
          command: 'case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) ;; *) exit 0;; esac; taskkill //F //IM FreeLLMAPI.exe 2>/dev/null || true; rm -rf "$APPDATA/FreeLLMAPI" "$LOCALAPPDATA/Programs/FreeLLMAPI" "$HOME/Downloads/FreeLLMAPI-Setup.exe"',
        },
      ],
      win32Steps: [
        {
          label: 'Stop the FreeLLMAPI desktop app',
          optional: true,
          command: 'Get-Process -Name FreeLLMAPI -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue; exit 0',
        },
        {
          label: 'Remove the Windows desktop app and its data',
          command: "$paths = @((Join-Path $env:APPDATA 'FreeLLMAPI'), (Join-Path $env:LOCALAPPDATA 'Programs\\FreeLLMAPI'), (Join-Path $env:USERPROFILE 'Downloads\\FreeLLMAPI-Setup.exe')); foreach ($p in $paths) { Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction SilentlyContinue }; exit 0",
        },
      ],
      warnings: [
        '`docker compose down -v` deletes volume freellmapi_freellmapi-data — every upstream key and the unified key die with it',
        '~/freellmapi/.env holds ENCRYPTION_KEY; back it up if the volume data is kept anywhere',
      ],
    },
    fallbackModel: 'auto',
  },
  {
    id: 'antigravity',
    label: 'Antigravity Proxy',
    summary: 'Multi-account Anthropic-compatible proxy for Google Antigravity OAuth accounts.',
    protocol: 'anthropic-messages',
    // The proxy needs no client key: the route is keyless, and it MUST NOT
    // declare a DSH pool — the proxy runs its own sticky one.
    auth: { kind: 'none', keyless: true },
    dashboardUrl: 'http://127.0.0.1:8082',
    docsUrl: 'https://www.npmjs.com/package/antigravity-claude-proxy',
    defaultPort: 8082,
    requiresBrowser: [
      'Adding a Google account is an OAuth flow that opens a browser and waits on a localhost callback — on a headless host the printed URL must be opened from a machine that can reach the callback (e.g. over an SSH port-forward); it cannot be automated',
    ],
    quirks: [
      'Local install dependencies: native npm package (Node.js >= 18) behind a systemd or launchd user service on Linux/macOS; Docker is never required. Windows has no supported local install — run the package manually or use a proxy running elsewhere',
      'Linux: the systemd user unit runs the proxy through /bin/bash -lc with PATH ~/.local/bin:/usr/local/bin:/usr/bin:/bin; the package installs under ~/.local/bin, and a Node.js reachable only from an nvm/fnm shell configuration is not found — keep it reachable from a login shell or one of those directories',
      'macOS: the launchd agent runs the proxy through /bin/bash -lc with PATH /opt/homebrew/bin:/usr/local/bin:~/.local/bin plus the common nvm/fnm node directories; the package installs under ~/.local/bin, and a Node.js reachable only from a fish/zsh/nvm/fnm shell configuration is not found — keep it reachable from a login bash profile or one of those directories',
      'The proxy runs its own sticky account pool with cooldowns — DSH key pooling MUST stay off for this route',
      'The console at :8082 has no auth (webuiPassword empty) — trusted networks only',
      'Quotas are per-account/per-model weekly windows; "RESOURCE_EXHAUSTED … resets after 46h" is normal',
      'Other tools on this device may consume the same proxy — removing the service breaks them too',
    ],
    reuse: {
      label: 'Use a detected instance',
      baseURL: 'http://127.0.0.1:8082',
      note: 'Zero install: uses the proxy instance already running on this device and its configured account pool.',
      health: { url: 'http://127.0.0.1:8082/health', timeoutMs: 5000 },
    },
    local: {
      label: 'Install locally (npm + user service)',
      baseURL: 'http://127.0.0.1:8082',
      deps: ['Node.js >= 18', 'A reachable systemd user session (systemctl --user) on the default path'],
      diskHint: '~23 MB install, ~78–150 MB RAM, no GPU',
      dashboardUrl: 'http://127.0.0.1:8082',
      runtime: 'node',
      install: {
        // The npm package is cross-platform; the user-service wrapper is not.
        // Linux (and systemd-like hosts) keeps the systemd unit; macOS gets the
        // launchd equivalent; Windows has no POSIX user service to install.
        default: { label: 'Install locally (npm + systemd user unit)', steps: ANTIGRAVITY_SYSTEMD_STEPS },
        linux: { label: 'Install locally (npm + systemd user unit)', steps: ANTIGRAVITY_SYSTEMD_STEPS },
        darwin: {
          label: 'Install locally (npm + launchd agent)',
          deps: ['Node.js >= 18', 'macOS 11+ (launchd)'],
          diskHint: '~23 MB install, ~78–150 MB RAM, no GPU; logs in ~/Library/Logs',
          steps: ANTIGRAVITY_LAUNCHD_STEPS,
        },
        win32: {
          label: 'Not supported on Windows',
          unsupported: 'The antigravity proxy local install needs a POSIX user service (systemd or launchd) to keep the proxy running; this profile has no supported Windows provisioning path. Install the npm package and run `antigravity-claude-proxy` yourself, or run the proxy on another machine and add it as a custom route.',
          steps: [],
        },
      },
      health: { url: 'http://127.0.0.1:8082/health', timeoutMs: 5000 },
    },
    removal: {
      // Platform-neutral on purpose: the same teardown runs on Linux and macOS
      // and touches whichever user-service file the platform used.
      steps: [
        {
          label: 'Stop and disable the user service',
          optional: true,
          command: `if command -v systemctl >/dev/null 2>&1; then systemctl --user disable --now antigravity-proxy.service 2>/dev/null || true; fi; if command -v launchctl >/dev/null 2>&1; then launchctl bootout gui/$(id -u)/${ANTIGRAVITY_LAUNCHD_LABEL} 2>/dev/null || true; fi; if command -v antigravity-claude-proxy >/dev/null 2>&1; then antigravity-claude-proxy stop >/dev/null 2>&1 || true; fi`,
        },
        {
          label: 'Remove the user service file',
          optional: true,
          command: `rm -f {config}/systemd/user/antigravity-proxy.service {home}/Library/LaunchAgents/${ANTIGRAVITY_LAUNCHD_LABEL}.plist; if command -v systemctl >/dev/null 2>&1; then systemctl --user daemon-reload 2>/dev/null || true; fi`,
        },
        // The package may live in `~/.local` (the install's prefix) or in any
        // version-manager/system prefix a previous setup used; every prefix is
        // swept, fail-soft (see the host manifest).
        {
          label: 'Uninstall the package from every npm prefix',
          optional: true,
          command: 'PKG=antigravity-claude-proxy; strip_prefix() { p="$1"; [ -n "$p" ] || return 0; if command -v npm >/dev/null 2>&1; then npm uninstall -g --prefix "$p" "$PKG" >/dev/null 2>&1 || true; fi; rm -rf "$p/lib/node_modules/$PKG" "$p/bin/$PKG" 2>/dev/null || true; if [ -L "$p/bin/acc" ]; then case "$(readlink "$p/bin/acc" 2>/dev/null)" in *"$PKG"*) rm -f "$p/bin/acc" 2>/dev/null || true;; esac; fi; for stage in "$p"/lib/node_modules/."$PKG"-*; do if [ -e "$stage" ]; then rm -rf "$stage" 2>/dev/null || true; fi; done; if [ -d "$p/lib/node_modules/$PKG" ] || [ -e "$p/bin/$PKG" ]; then echo "warning: $p still holds $PKG; remove it manually (system prefixes may need sudo): rm -rf $p/lib/node_modules/$PKG $p/bin/$PKG $p/bin/acc"; fi; }; strip_prefix "{home}/.local"; strip_prefix "{home}/.npm-global"; if command -v npm >/dev/null 2>&1; then strip_prefix "$(npm prefix -g 2>/dev/null)"; fi; for prefix in "{home}/.nvm/versions/node"/* "{home}/.local/share/nvm/versions/node"/* "{home}/.local/share/fnm/aliases/default" "{home}/Library/Application Support/fnm/aliases/default" "/opt/homebrew"; do if [ -d "$prefix" ]; then strip_prefix "$prefix"; fi; done; for prefix in "/usr/local" "/usr"; do if [ -d "$prefix/lib/node_modules/$PKG" ] || [ -e "$prefix/bin/$PKG" ]; then strip_prefix "$prefix"; fi; done; exit 0',
        },
        {
          label: 'Remove the macOS agent logs',
          optional: true,
          command: 'test "$(uname -s)" = Darwin || exit 0; rm -rf "{home}/Library/Logs/antigravity-proxy"*; exit 0',
        },
        { label: 'Remove the config directory (accounts.json OAuth tokens, usage history, presets)', command: 'rm -rf {config}/antigravity-proxy' },
        {
          label: 'Remove npm npx cache residue',
          optional: true,
          command: 'rm -rf "{home}/.npm/_npx"/*/node_modules/antigravity-claude-proxy 2>/dev/null || true; exit 0',
        },
      ],
      win32Steps: [
        {
          label: 'Remove the config directory (accounts.json OAuth tokens, usage history, presets)',
          command: 'Remove-Item -LiteralPath "{config}\\antigravity-proxy" -Recurse -Force -ErrorAction SilentlyContinue; exit 0',
        },
        {
          label: 'Remove npm npx cache residue',
          optional: true,
          command: 'Remove-Item -Path "{home}\\.npm\\_npx\\*\\node_modules\\antigravity-claude-proxy" -Recurse -Force -ErrorAction SilentlyContinue; exit 0',
        },
      ],
      warnings: [
        'Any other tool configured against the same proxy stops working when the service is removed',
        'If a dotfiles/config repository manages the service file (systemd unit or launchd plist), remove it there too or the next sync resurrects it',
        'The proxy state directory ~/.config/antigravity-proxy is deleted in full: accounts.json (every Google OAuth refresh token), usage-history.json, config.json, claude-presets.json, and server-presets.json are unrecoverable afterwards — back them up first if the accounts are shared elsewhere',
        "The Google Antigravity app's own database (~/.config/Antigravity) is only read by the proxy and is never touched by this removal",
        'loginctl lingering is left enabled — it is a per-user setting this teardown does not own',
        "npm's shared content-addressed cache (~/.npm/_cacache) still holds the downloaded tarball; it is shared with other packages, holds no account data, and is left in place",
        'DSH route, credential, pool state, discovered cache, and chain links are removed separately by this teardown',
      ],
    },
    // No fallbackModel: discovery is the only model source for this service.
    // An operator who has not added a Google account yet gets a route with an
    // empty model list, never a fabricated id the proxy never advertised.
  },
  {
    id: 'commandcode',
    label: 'Command Code',
    summary: 'Command Code\'s CLI-shaped API at api.commandcode.ai, served by the DSH provider package and its native multi-key pool — no proxy.',
    protocol: 'commandcode/alpha-generate',
    // The vendor is reached directly. The route profile carries its own key
    // pool: identities and priorities live in this route's settings namespace
    // (commandcode-provider) and the secrets live in the credentials store
    // (Settings → Models Keys card) or the environment. The provider package
    // injects the four CLI headers and rotates identities itself; the
    // standalone keypool proxy is not involved.
    auth: { kind: 'unified', apiKeyEnv: 'COMMANDCODE_KEY_1', keyless: false },
    delivery: 'direct',
    docsUrl: 'https://commandcode.ai',
    defaultPort: 443,
    // Served by `dsh-enpoi-commandcode-provider` (ctx.llm.registerAdapter), not
    // llm-pi-ai: the CLI-shaped protocol has no llm-pi-ai entry, so the route
    // profile must never be written into the llm-pi-ai schema.
    settingsNs: 'commandcode-provider',
    // The route is pooled from its first request: an anonymous request cannot
    // pass the vendor gate, so the shipped starter identity gives the Keys
    // card its first key slot and a credential-less request fails with the
    // MISSING_CREDENTIAL action instead of falling back to keyless.
    pool: {
      strategy: 'priority-sticky',
      identities: [{ id: 'key-1', credentialRef: 'COMMANDCODE_KEY_1', priority: 1 }],
    },
    // Browser badges belong only to account flows that cannot complete without
    // a browser (antigravity's Google OAuth); the vendor dashboard is an
    // ordinary quirk here, not an operator-blocking browser requirement.
    requiresBrowser: [],
    quirks: [
      'Local install dependencies: Node.js 22 (the setup step links and builds the provider package); Docker is never required, and no proxy or user service runs — the route talks to the vendor directly',
      'The vendor endpoint rejects generic HTTP clients ("Proxy use detected") — the provider package injects the four CLI headers itself; no proxy is required',
      'Keys are managed as pool identities on the Settings → Models Keys card: the route ships one starter identity (COMMANDCODE_KEY_1) and rotates identities in priority order',
      'The vendor account and quota dashboard live at commandcode.ai (browser)',
      'DSH speaks this protocol through the dsh-enpoi-commandcode-provider adapter; llm-pi-ai cannot declare it',
      'Migration: scripts/import-keypool-keys.mjs turns the old keypool pools.json commandcode keys into a settings pool block; it reads the old file but never prints key material',
      'An existing route still pointed at a loopback keypool keeps working until it is switched: set its baseURL to https://api.commandcode.ai, add the imported pool identities, then retire the proxy',
      'The provider package owns the request sanitizer (embedded-base64 scrub, 200k text cap, 413 strip-oldest retry) — clients must not duplicate it',
      'Quota is per key and real: the native pool rotates on exhaustion, and a QUOTA failure ("weekly usage limit" / "insufficient credits") appears only when every pooled identity is spent — a normal state, not a routing defect',
      'A route whose identities resolve no credential fails with MISSING_CREDENTIAL naming the Keys card; there is no anonymous fallback',
    ],
    reuse: {
      label: 'Use the vendor endpoint now',
      baseURL: 'https://api.commandcode.ai',
      note: 'Writes the route at the vendor endpoint after confirming it answers; run the local setup first when the provider package is not linked yet.',
      health: COMMANDCODE_HEALTH,
    },
    local: {
      label: 'Link the provider package, then use the vendor endpoint',
      baseURL: 'https://api.commandcode.ai',
      deps: ['Node.js 22'],
      diskHint: '~5 MB provider package; no local service, no GPU',
      runtime: 'node',
      install: {
        // The setup is one shared, idempotent step; there is no service to
        // wrap and no proxy to deploy on any platform.
        default: { steps: [COMMANDCODE_INSTALL_STEP] },
        linux: { steps: [COMMANDCODE_INSTALL_STEP] },
        darwin: { steps: [COMMANDCODE_INSTALL_STEP] },
        win32: {
          label: 'Not supported on Windows',
          unsupported: 'The provider-package setup step runs through /bin/bash, which this profile does not provide on Windows. Link the package manually: from the profile root (normally ~/.dsh/profiles/web) run `node packages/enpoi-commandcode-provider/scripts/install.mjs .`, or run the harness on Linux/macOS.',
          steps: [],
        },
      },
      health: COMMANDCODE_HEALTH,
    },
    removal: {
      // No local service exists: the vendor endpoint needs no teardown and the
      // provider package is part of the shipped profile.
      steps: [],
      warnings: [
        'Removal drops only DSH state — the route, its COMMANDCODE_KEY_1 credential reference, its pool state, and its cache entry; no local service exists to stop',
        'Vendor keys stored under other pool identities (for example COMMANDCODE_KEY_2) are not deleted by removal — delete them on the Keys card',
        'Vendor account state and quota live at commandcode.ai and are never touched',
      ],
    },
    fallbackModel: 'deepseek/deepseek-v4.1-flash',
  },
  {
    id: 'meridian',
    label: 'Claude Code (Meridian)',
    summary: 'Local proxy that serves the operator\'s Claude subscription through the official Agent SDK as an Anthropic Messages-compatible endpoint.',
    protocol: 'anthropic-messages',
    // Budget-style thinking is accepted with its budget ignored; adaptive
    // thinking plus an effort level is the shape that answers with reasoning
    // blocks, so the route declares the compat switch that emits it.
    compat: { forceAdaptiveThinking: true },
    // A service instance on this device: detection and the health probe use
    // the loopback endpoint; an operator's own host belongs in the private
    // server overlay.
    delivery: 'service',
    // Loopback-gated as shipped and its own credential is the CLI login, so
    // the route is keyless: no stored or ambient key reaches the wire.
    auth: { kind: 'none', keyless: true },
    dashboardUrl: `http://127.0.0.1:${MERIDIAN_PORT}`,
    docsUrl: `https://www.npmjs.com/package/${MERIDIAN_PACKAGE}`,
    defaultPort: MERIDIAN_PORT,
    requiresBrowser: [
      'Signing the Claude Code CLI in to the subscription (`claude auth login --claudeai`) is a browser flow that writes the CLI login store; on a headless host the printed URL must be opened on a machine with a browser',
    ],
    quirks: [
      'Local install dependencies: Node.js >= 22 and npm (both packages are global npm installs behind a systemd or launchd user service); Docker is never required, and Windows has no supported local install — run the process manually or point the route at a proxy running elsewhere',
      'The @anthropic-ai/claude-code CLI must be installed and signed in to a Claude subscription (`claude auth login --claudeai`); ANTHROPIC_API_KEY must be unset during that login or the CLI can authenticate against API billing instead',
      'ExecStart must be `node <resolved>/dist/cli.js`, never the `meridian` bin: its `#!/usr/bin/env node` shebang does not resolve under systemd',
      'The unit PATH must contain the npm global bin (where `claude` lives), or the Agent SDK cannot spawn the CLI',
      'The model catalog ships inside each Meridian release: /v1/models answers from the build, not from a live CLI query, but an unknown model id still passes through to the SDK',
      'Thinking: budget-style `thinking: {type:"enabled", budget_tokens}` is accepted but its budget is ignored; adaptive thinking plus an effort level (`output_config.effort`) is the working shape, so this route is created with the llm-pi-ai compat switch `forceAdaptiveThinking`',
      'MERIDIAN_ENFORCE_MAX_TOKENS=1 is set here, so a harness that relies on max_tokens gets a hard budget',
      'x-session-affinity is optional and only matters for append-only clients; a request without it runs a fresh SDK session with the history packed into the system prompt',
      'Billing draws from the operator\'s own Claude subscription usage windows (like `claude -p`) — Meridian drives the official CLI/SDK and never reads or replays OAuth tokens',
    ],
    reuse: {
      label: 'Use a detected instance',
      baseURL: `http://127.0.0.1:${MERIDIAN_PORT}`,
      note: 'Zero install: uses a Meridian proxy already running on this device and its Claude subscription login.',
      health: MERIDIAN_HEALTH,
    },
    local: {
      label: 'Install locally (npm + user service)',
      baseURL: `http://127.0.0.1:${MERIDIAN_PORT}`,
      deps: ['Node.js >= 22', 'A reachable systemd user session (systemctl --user) on the default path'],
      diskHint: 'Two global npm packages and one Node process; no GPU, no Docker',
      dashboardUrl: `http://127.0.0.1:${MERIDIAN_PORT}`,
      runtime: 'node',
      install: {
        default: { steps: MERIDIAN_SYSTEMD_STEPS },
        linux: { label: 'Install locally (npm + systemd user unit)', steps: MERIDIAN_SYSTEMD_STEPS },
        darwin: {
          label: 'Install locally (npm + launchd agent)',
          deps: ['Node.js >= 22', 'macOS 11+ (launchd)'],
          diskHint: 'Two global npm packages and one Node process; no GPU, no Docker; logs in ~/Library/Logs',
          steps: MERIDIAN_LAUNCHD_STEPS,
        },
        win32: {
          label: 'Not supported on Windows',
          unsupported: `The Meridian local install needs a POSIX user service (systemd or launchd) to keep the proxy running; this profile has no supported Windows provisioning path. Install Node.js 22, run \`npm install -g ${MERIDIAN_CLAUDE_CLI_PACKAGE}\` and sign in with \`env -u ANTHROPIC_API_KEY claude auth login --claudeai\`, then \`npm install -g ${MERIDIAN_PACKAGE}\` and start \`node <npm root -g>/${MERIDIAN_PACKAGE}/dist/cli.js\` yourself with MERIDIAN_HOST=127.0.0.1, MERIDIAN_PORT=${MERIDIAN_PORT}, MERIDIAN_PASSTHROUGH=1 and MERIDIAN_ENFORCE_MAX_TOKENS=1 — or point the route at a Meridian proxy running elsewhere.`,
          steps: [],
        },
      },
      health: MERIDIAN_HEALTH,
    },
    removal: {
      steps: [
        {
          label: 'Stop and disable the user service',
          optional: true,
          command: `if command -v systemctl >/dev/null 2>&1; then systemctl --user disable --now meridian.service 2>/dev/null || true; fi; if command -v launchctl >/dev/null 2>&1; then launchctl bootout gui/$(id -u)/${MERIDIAN_LAUNCHD_LABEL} 2>/dev/null || true; fi`,
        },
        {
          label: 'Remove the user service file',
          optional: true,
          command: `rm -f {config}/systemd/user/meridian.service {home}/Library/LaunchAgents/${MERIDIAN_LAUNCHD_LABEL}.plist; if command -v systemctl >/dev/null 2>&1; then systemctl --user daemon-reload 2>/dev/null || true; fi`,
        },
        {
          label: 'Remove the macOS agent logs',
          optional: true,
          command: 'test "$(uname -s)" = Darwin || exit 0; rm -f "{home}/Library/Logs/meridian.log" "{home}/Library/Logs/meridian.err.log"; exit 0',
        },
        {
          label: `Leave the global npm packages installed (${MERIDIAN_PACKAGE} and ${MERIDIAN_CLAUDE_CLI_PACKAGE} are not uninstalled)`,
          optional: true,
          command: `echo "Meridian and the Claude Code CLI stay installed; remove them yourself with: npm uninstall -g ${MERIDIAN_PACKAGE} ${MERIDIAN_CLAUDE_CLI_PACKAGE}"`,
        },
      ],
      win32Steps: [
        {
          label: `Leave the global npm packages installed (${MERIDIAN_PACKAGE} and ${MERIDIAN_CLAUDE_CLI_PACKAGE} are not uninstalled)`,
          optional: true,
          command: `Write-Output "Meridian and the Claude Code CLI stay installed; remove them yourself with: npm uninstall -g ${MERIDIAN_PACKAGE} ${MERIDIAN_CLAUDE_CLI_PACKAGE}"; exit 0`,
        },
      ],
      warnings: [
        'Meridian and the Claude Code CLI stay installed as npm global packages — uninstall them yourself when no other tool uses them',
        '~/.config/meridian (profiles, settings, model pricing) and ~/.cache/meridian (sessions) are left in place; they hold no credentials, but delete them by hand if the install is not coming back',
        'The Claude CLI login store (~/.claude) belongs to the CLI and is never touched by this removal',
        'Any other tool pointed at the proxy stops working when the service is removed',
        'If a dotfiles/config repository manages the unit file (systemd unit or launchd plist), remove it there too or the next sync resurrects it',
        'Turns already served drew from the Claude subscription usage windows and are not refunded',
      ],
    },
    // No fallbackModel: /v1/models is the catalog shipped in the release, so
    // discovery is the only model source and nothing is fabricated.
  },
  {
    id: 'cliproxyapi',
    label: 'CLIProxyAPI',
    summary: 'Optional multi-account subscription gateway: one OpenAI-compatible endpoint in front of the CLI accounts you configure in its dashboard.',
    protocol: 'openai-completions',
    delivery: 'service',
    // The endpoint's listing is authoritative: the gateway's channels decide
    // which models exist, and an empty successful listing is not backfilled
    // from the installed catalog.
    catalogAuthority: 'endpoint',
    // The gateway's account-affinity route keys sessions by this header.
    sessionHeader: 'x-session-id',
    // Anonymous routing is the shipped default; an operator may store the
    // optional gateway key under CLIPROXYAPI_API_KEY, but no key is required
    // for a local instance that accepts unauthenticated clients.
    auth: { kind: 'unified', apiKeyEnv: 'CLIPROXYAPI_API_KEY', keyless: true },
    dashboardUrl: `http://127.0.0.1:${CLIPROXYAPI_PORT}/management.html`,
    docsUrl: CLIPROXYAPI_DOCS_URL,
    defaultPort: CLIPROXYAPI_PORT,
    requiresBrowser: [
      'Adding upstream accounts happens in the local management dashboard; provider OAuth or device-code sign-in can require a browser or a phone confirmation and is never performed by the installer',
    ],
    quirks: [
      'Local install dependencies: Node.js >= 22 (the harness ships Node); Docker is never required. The profile helper downloads the verified CLIProxyAPI release and writes a systemd or launchd user service — no Go toolchain, npm compile, or curl step, and its Node built-in downloader needs no external tar',
      'The model catalog comes from the configured inference endpoint (/v1/models); this manifest hardcodes no model, declares catalogAuthority "endpoint", and never substitutes a fabricated fallback',
      'Model capabilities vary by upstream account/channel and by endpoint metadata; no native media capability is declared until the core native-media schema defines it',
      'The management key is separate from the optional client API key and stays in config.yaml with mode 0600; the installer prints neither key',
      'Upstream accounts are managed in the /management.html dashboard; the local installer never signs in or auto-authenticates an account, and opening the dashboard is a local handoff rather than an automatic login',
      'Remote management is a policy decision: the dashboard and management API are loopback by default, and exposing them beyond loopback requires an explicit tunnel and authentication you configure',
      'The route declaration sets the x-session-id request header for account affinity; affinity is not a cache-hit guarantee and accounts can still switch on quota or rate-limit responses',
      'The verified binary is about 75 MB; RAM use is not measured here. Removing the local install retains config.yaml, bootstrap.json, and the auths directory under $DSH_HOME/providers/cliproxyapi',
      'Windows has no supported local install; detected-instance reuse, a custom route, or an instance running on another machine still works',
    ],
    reuse: {
      label: 'Use a detected instance',
      baseURL: `http://127.0.0.1:${CLIPROXYAPI_PORT}/v1`,
      note: 'Zero install: uses a CLIProxyAPI instance already running on this device. The client API key is optional and the dashboard is not signed in automatically.',
      health: CLIPROXYAPI_HEALTH,
    },
    local: {
      label: 'Install locally (verified release + user service)',
      baseURL: `http://127.0.0.1:${CLIPROXYAPI_PORT}/v1`,
      deps: ['Node.js >= 22', 'A reachable systemd user session (systemctl --user) on Linux'],
      diskHint: '~75 MB binary; RAM use not measured',
      dashboardUrl: `http://127.0.0.1:${CLIPROXYAPI_PORT}/management.html`,
      runtime: 'node',
      install: {
        default: { steps: [CLIPROXYAPI_INSTALL_STEP] },
        linux: {
          label: 'Install locally (verified release + systemd user unit)',
          requires: ['systemd-user'],
          steps: [CLIPROXYAPI_INSTALL_STEP],
        },
        darwin: {
          label: 'Install locally (verified release + launchd agent)',
          deps: ['Node.js >= 22', 'macOS 11+ (launchd)'],
          diskHint: '~75 MB binary; RAM use not measured',
          steps: [CLIPROXYAPI_INSTALL_STEP],
        },
        win32: {
          label: 'Not supported on Windows',
          unsupported: 'CLIProxyAPI has no supported Windows local install: its installer helper manages a verified Linux/macOS release behind a POSIX user service. Run CLIProxyAPI yourself, or add an instance running on another machine with "Use a detected instance" or as a custom route.',
          steps: [],
        },
      },
      health: CLIPROXYAPI_HEALTH,
    },
    removal: {
      steps: [CLIPROXYAPI_REMOVE_STEP],
      // No supported Windows local install exists, so the POSIX helper never runs there.
      win32Steps: [],
      warnings: [
        'Removal stops the receipt-owned user service and removes the verified binary plus the receipt-owned unit; config.yaml (management key, mode 0600), bootstrap.json, and the auths directory (upstream account credentials) stay under $DSH_HOME/providers/cliproxyapi and must be deleted by hand to remove them',
        'Any other harness or client pointed at the same CLIProxyAPI instance stops working when the service is removed',
        'Upstream account state and quota live in CLIProxyAPI and are never touched beyond the local service and binary',
        'A modified binary or unit makes the installer refuse removal; restore the receipt-owned file or remove it manually after confirming its origin',
      ],
    },
    // No fallbackModel: the endpoint's /v1/models listing is the only model
    // source, so an empty listing writes no fabricated id.
  },
]

/** Resolve one route id against the fallback table (pre-connection only). */
export function fallbackHeavyManifest(id: string): HeavyProviderManifest | undefined {
  return FALLBACK_HEAVY_PROVIDER_MANIFESTS.find(manifest => manifest.id === id)
}

/** The heavy preset ids, excluded from the provider-sync endpoint set. */
export const HEAVY_PRESET_IDS: ReadonlySet<string> = new Set(FALLBACK_HEAVY_PROVIDER_MANIFESTS.map(manifest => manifest.id))

/** GitHub `owner/repo` or an https releases API URL. */
function validReleaseSource(value: string): boolean {
  if (/^https:\/\//.test(value)) {
    try {
      const parsed = new URL(value)
      return parsed.protocol === 'https:' && parsed.hostname !== ''
    } catch {
      return false
    }
  }
  return /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(value)
}

/** Whether a wire value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Structural validation of ONE manifest entry (unit-tested; mirrors the host
 * plugin's own check so a drifted table fails fast). Runtime-safe for wire
 * input: every nested read is guarded, so an unknown payload yields problems
 * instead of throwing.
 * @param value - the candidate manifest (typed table entry or wire value).
 * @returns one message per problem; empty means the entry is complete.
 */
export function heavyManifestProblems(value: unknown): string[] {
  if (!isRecord(value)) return ['entry is not a manifest object']
  const id = typeof value.id === 'string' && value.id !== '' ? value.id : undefined
  const where = `manifest "${id ?? '?'}"`
  const problems: string[] = []
  if (id === undefined) problems.push(`${where}: id is empty`)
  for (const field of ['label', 'summary', 'protocol'] as const) {
    if (typeof value[field] !== 'string' || value[field].trim() === '') problems.push(`${where}: ${field} is empty`)
  }
  if (value.sessionHeader !== undefined && (typeof value.sessionHeader !== 'string' || value.sessionHeader.trim() === '')) {
    problems.push(`${where}: sessionHeader must be a non-empty header name`)
  }
  if (value.catalogAuthority !== undefined && value.catalogAuthority !== 'endpoint') {
    problems.push(`${where}: catalogAuthority must be "endpoint" when declared`)
  }
  if (value.releaseSource !== undefined && (typeof value.releaseSource !== 'string' || !validReleaseSource(value.releaseSource))) {
    problems.push(`${where}: releaseSource must be an https URL or an "owner/repo" slug`)
  }
  if (!Number.isInteger(value.defaultPort) || (value.defaultPort as number) < 1 || (value.defaultPort as number) > 65_535) {
    problems.push(`${where}: defaultPort must be a TCP port`)
  }
  const reuse = isRecord(value.reuse) ? value.reuse : undefined
  const reuseHealth = reuse !== undefined && isRecord(reuse.health) ? reuse.health : undefined
  if (value.unsupported === undefined && (typeof reuse?.baseURL !== 'string' || reuse.baseURL === '')) {
    problems.push(`${where}: reuse.baseURL is empty`)
  }
  if (typeof reuseHealth?.url !== 'string' || reuseHealth.url === '') problems.push(`${where}: reuse.health.url is empty`)
  const local = isRecord(value.local) ? value.local : undefined
  const install = local !== undefined && isRecord(local.install) ? local.install : undefined
  const variantAt = (key: string): Record<string, unknown> | undefined => {
    const variant = install?.[key]
    return isRecord(variant) ? variant : undefined
  }
  const variants = [variantAt('default'), variantAt('linux'), variantAt('darwin'), variantAt('win32')]
  if (value.unsupported === undefined) {
    if (!Array.isArray(variants[0]?.steps) || variants[0].steps.length === 0) {
      problems.push(`${where}: local.install.default is empty`)
    }
    if (typeof local?.baseURL !== 'string' || local.baseURL === '') problems.push(`${where}: local.baseURL is empty`)
    const localHealth = local !== undefined && isRecord(local.health) ? local.health : undefined
    if (typeof localHealth?.url !== 'string' || localHealth.url === '') problems.push(`${where}: local.health.url is empty`)
  }
  for (const [index, variant] of variants.entries()) {
    if (variant === undefined) continue
    if (variant.unsupported !== undefined && (typeof variant.unsupported !== 'string' || variant.unsupported.trim() === '')) {
      problems.push(`${where}: platform install variant ${String(index)} declares an empty unsupported reason`)
    }
    if (variant.requires !== undefined && (!Array.isArray(variant.requires)
      || variant.requires.some(requirement => requirement !== 'docker' && requirement !== 'podman' && requirement !== 'systemd-user'))) {
      problems.push(`${where}: platform install variant ${String(index)} declares an unknown requirement`)
    }
    if ((!Array.isArray(variant.steps) || variant.steps.length === 0)
      && variant.unsupported === undefined && value.unsupported === undefined) {
      problems.push(`${where}: platform install variant ${String(index)} has no steps`)
    }
  }
  const removal = isRecord(value.removal) ? value.removal : undefined
  if (!Array.isArray(removal?.warnings) || removal.warnings.length === 0) problems.push(`${where}: removal.warnings is empty`)
  const auth = isRecord(value.auth) ? value.auth : undefined
  if (auth?.kind !== 'none' && (typeof auth?.apiKeyEnv !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(auth.apiKeyEnv))) {
    problems.push(`${where}: apiKeyEnv must be an uppercase credential reference`)
  }
  const pool = isRecord(value.pool) ? value.pool : undefined
  // A direct vendor route has no gatekeeper in front of it: without a pool or
  // a key reference it can only send the anonymous request the vendor rejects,
  // so the declaration itself is broken.
  if (value.delivery === 'direct' && value.unsupported === undefined && pool === undefined && auth?.kind === 'none') {
    problems.push(`${where}: a direct route must declare a key pool or a non-keyless auth kind`)
  }
  if (pool !== undefined) {
    // An llm-pi-ai route must never declare a DSH pool: its fronting service
    // owns the keys (antigravity) or it uses one unified key (freellmapi). A
    // provider served by its own adapter owns its own pool schema, and that
    // namespace is exactly what settingsNs names.
    if (value.settingsNs === undefined) {
      problems.push(`${where}: a key pool needs its own settingsNs; llm-pi-ai routes must not declare one`)
    }
    const identities = Array.isArray(pool.identities) ? pool.identities : undefined
    if (identities === undefined || identities.length === 0) {
      problems.push(`${where}: the key pool declares no identities`)
    } else {
      const identityIds = new Set<string>()
      for (const entry of identities) {
        if (!isRecord(entry)) {
          problems.push(`${where}: a key-pool identity is not an object`)
          continue
        }
        const identityId = typeof entry.id === 'string' && entry.id !== '' ? entry.id : undefined
        if (identityId === undefined) problems.push(`${where}: a key-pool identity has an empty id`)
        if (identityId !== undefined && identityIds.has(identityId)) {
          problems.push(`${where}: key-pool identity id "${identityId}" is duplicated`)
        }
        if (identityId !== undefined) identityIds.add(identityId)
        if (typeof entry.credentialRef !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(entry.credentialRef)) {
          problems.push(`${where}: key-pool identity "${identityId ?? '?'}" credentialRef must be an uppercase credential reference`)
        }
        if (entry.priority !== undefined && (!Number.isSafeInteger(entry.priority) || (entry.priority as number) < 0)) {
          problems.push(`${where}: key-pool identity "${identityId ?? '?'}" priority must be a non-negative integer`)
        }
        if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
          problems.push(`${where}: key-pool identity "${identityId ?? '?'}" enabled must be a boolean`)
        }
      }
    }
  }
  return problems
}

/**
 * Structural validation of a manifest table (unit-tested; mirrors the host
 * plugin's own check so a drifted table fails fast).
 * @param manifests - table to check, defaulting to the shipped one.
 * @returns one message per problem; empty means every manifest is complete.
 */
export function heavyProviderProblems(manifests: readonly HeavyProviderManifest[] = FALLBACK_HEAVY_PROVIDER_MANIFESTS): string[] {
  const problems: string[] = []
  const seen = new Set<string>()
  for (const manifest of manifests) {
    problems.push(...heavyManifestProblems(manifest))
    if (manifest.id !== '' && seen.has(manifest.id)) problems.push(`manifest "${manifest.id}": duplicate id`)
    seen.add(manifest.id)
  }
  return problems
}
