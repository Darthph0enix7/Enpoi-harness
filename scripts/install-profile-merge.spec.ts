import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadCordisYaml } from './cordis-yaml.ts'

/**
 * Behavior guard for the update-time profile merges in `scripts/install.sh`:
 * the additive `cordis.patch.yml` merge (new shipped rows/sections only, never
 * a live row modified or removed, operator-state rows gated) and the
 * package.json dependency union (shipped wins, user-only keys kept, an
 * unparseable manifest aborts instead of being clobbered).
 *
 * The functions are exercised by sourcing install.sh as a library
 * (DSH_INSTALL_LIB_ONLY=1), which defines every helper without running a mode.
 */

const installSh = join(dirname(fileURLToPath(import.meta.url)), 'install.sh')
const repoRoot = join(dirname(installSh), '..')

function extractQuotedList(source: string, name: string): string[] {
  const match = new RegExp(`const ${name} = \\[([\\s\\S]*?)\\]`).exec(source)
  if (match === null) throw new Error(`no ${name} array in source`)
  const body = match[1] ?? ''
  return [...body.matchAll(/'([^']+)'/g)].map(entry => entry[1] ?? '')
}

interface ProfileManifest {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  scripts?: Record<string, string>
}

function parseManifest(path: string): ProfileManifest {
  return JSON.parse(readFileSync(path, 'utf8')) as ProfileManifest
}

let root: string
let counter = 0

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-profile-merge-'))
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

function fixture(name: string, content: string): string {
  counter += 1
  const path = join(root, `${counter}-${name}`)
  writeFileSync(path, content)
  return path
}

function runBash(call: string, shipped: string, live: string, extraEnv: Record<string, string> = {}): { status: number; output: string } {
  const script = ['export DSH_INSTALL_LIB_ONLY=1', '. "$INSTALL_SH" 2>/dev/null', 'VERBOSE=1', call].join('\n')
  const result = spawnSync('bash', ['-c', script], {
    env: { ...process.env, INSTALL_SH: installSh, SHIPPED: shipped, LIVE: live, ...extraEnv },
    encoding: 'utf8',
  })
  return { status: result.status ?? -1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

function runPatchMerge(shipped: string, live: string, extraEnv: Record<string, string> = {}) {
  // The merge's safety net parses its output with the Host's YAML dialect;
  // point it at the repository tree (and this Node) so validation is actually
  // exercised instead of silently skipped.
  return runBash('merge_profile_patch "$SHIPPED" "$LIVE" 2>&1', shipped, live, {
    NODE: process.execPath,
    HARNESS: repoRoot,
    ...extraEnv,
  })
}

function runPackageMerge(shipped: string, live: string) {
  return runBash('NODE="$(command -v node)"\nmerge_profile_package_json "$SHIPPED" "$LIVE" 2>&1', shipped, live)
}

function runPatchedDependenciesMerge(shipped: string, live: string) {
  return runBash('NODE="$(command -v node)"\nmerge_profile_workspace_patched_dependencies "$SHIPPED" "$LIVE" 2>&1', shipped, live)
}

function runEnsurePackagesMerge(shipped: string, live: string) {
  return runBash('NODE="$(command -v node)"\nensure_profile_workspace_packages "$SHIPPED" "$LIVE" 2>&1', shipped, live)
}

const SHIPPED_TEMPLATE = `# shipped template
- id: subagent
  name: "@deepseek-ai/dsh-subagent"
  config:
    maxDepth: 2

- insert:
    - id: preset-orchestrator
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: orchestrator

- id: ui-sidebar-browser
  name: "@deepseek-ai/dsh-ui-sidebar-browser"
  disabled: true

- id: enpoi-orchestration
  name: dsh-enpoi-capabilities
  config:
    parameters:
      keeper:
        structuralDistanceK: 24
    customTools:
      - id: research-verify
        name: Research verify
`

const LIVE_TEMPLATE = `# LIVE OPERATOR EDIT: keep this comment
- id: subagent
  name: "@deepseek-ai/dsh-subagent"
  config:
    maxDepth: 9

- id: ui-settings-models
  name: "@deepseek-ai/dsh-ui-settings-models"
  config:
    hidden: [operator-choice]

- insert:
    - id: preset-orchestrator
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: orchestrator

- id: enpoi-orchestration
  name: dsh-enpoi-capabilities
  config:
    parameters:
      keeper:
        structuralDistanceK: 24
    capabilities:
      operator: true

- id: operator-tail
  name: operator-extension
`

describe('additive profile patch merge', () => {
  it('adds a missing shipped row and section while leaving every live row and edit untouched', () => {
    const shipped = fixture('shipped.patch.yml', SHIPPED_TEMPLATE)
    const live = fixture('cordis.patch.yml', LIVE_TEMPLATE)
    const result = runPatchMerge(shipped, live)
    expect(result.status).toBe(0)
    const merged = readFileSync(live, 'utf8')
    // Missing shipped row and section arrive.
    expect(merged).toContain('\n- id: ui-sidebar-browser\n')
    expect(merged).toContain('    customTools:\n')
    expect(merged).toContain('      - id: research-verify\n')
    // Operator edits and rows survive byte-for-byte.
    expect(merged).toContain('# LIVE OPERATOR EDIT: keep this comment')
    expect(merged).toContain('maxDepth: 9')
    expect(merged).not.toContain('maxDepth: 2')
    expect(merged).toContain('hidden: [operator-choice]')
    expect(merged).toContain('\n- id: operator-tail\n')
    expect(merged).toContain('    capabilities:\n      operator: true\n')
    // A timestamped backup of the pre-merge document exists.
    expect(readdirSync(root).some(name => /cordis\.patch\.yml.*\.backup-\d{8}-\d{6}/.test(name))).toBe(true)
  })

  it('never re-adds the removed tool-workflow row from a shipped template', () => {
    const shipped = fixture('removed-shipped.patch.yml', `- id: tool-workflow
  name: '@deepseek-ai/dsh-tool-workflow'

- insert:
    - id: tool-workflow
      name: '@deepseek-ai/dsh-tool-workflow'

- id: kept-row
  name: operator-extension
`)
    const live = fixture('removed-live.patch.yml', `- id: subagent
  name: "@deepseek-ai/dsh-subagent"
`)
    const result = runPatchMerge(shipped, live)
    expect(result.status).toBe(0)
    const merged = readFileSync(live, 'utf8')
    expect(merged).not.toContain('tool-workflow')
    expect(merged).not.toContain('dsh-tool-workflow')
    expect(merged).toContain('\n- id: kept-row\n')
    expect(result.output).toMatch(/skipped removed row: tool-workflow|skipped removed insert row/)
  })

  it('does not resurrect a removed nested row during shipped-default upgrade', () => {
    const shipped = fixture('removed-nested-shipped.patch.yml', `- insert:
    - id: preset-orchestrator
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        plugins:
          - id: delegation
            config:
              - id: tool-subagent
                name: '@deepseek-ai/dsh-tool-subagent'
              - id: tool-workflow
                name: '@deepseek-ai/dsh-tool-workflow'
`)
    const live = fixture('removed-nested-live.patch.yml', `- insert:
    - id: preset-orchestrator
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        plugins:
          - id: delegation
            config:
              - id: tool-subagent
                name: '@deepseek-ai/dsh-tool-subagent'
`)
    const previous = fixture('removed-nested-previous.patch.yml', `- insert:
    - id: preset-orchestrator
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        plugins:
          - id: delegation
            config:
              - id: tool-subagent
                name: '@deepseek-ai/dsh-tool-subagent'
`)
    const result = runBash('upgrade_profile_shipped_defaults "$SHIPPED" "$LIVE" "$BASELINE" "$PREVIOUS" 2>&1', shipped, live, {
      NODE: process.execPath,
      BASELINE: join(root, 'removed-nested-defaults.json'),
      PREVIOUS: previous,
    })
    expect(result.status).toBe(0)
    expect(result.output).not.toContain('dsh-tool-workflow')
    expect(readFileSync(live, 'utf8')).not.toContain('tool-workflow')
  })

  it('cannot add nested keys to an existing same-id row: the live llm-pi-ai row wins', () => {
    // Verified merge semantics (row-level, by top-level `- id:`): a shipped
    // row whose id already exists in the live patch is skipped whole, so a
    // nested key like providers.opencode-go.sessionHeader is NOT delivered by
    // the profile merge. That is why the routing-affinity key is enforced by
    // the shipped enpoi-provider-sync plugin at boot instead.
    const shipped = fixture('affinity-shipped.patch.yml', `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      opencode-go:
        sessionHeader: x-opencode-session
`)
    const live = fixture('affinity-live.patch.yml', `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      opencode-go:
        displayName: OpenCode Go
        api: openai-completions
        baseURL: https://opencode.ai/zen/go/v1
        apiKeyEnv: OPENCODE_ZEN_KEY
`)
    const result = runPatchMerge(shipped, live)
    expect(result.status).toBe(0)
    const merged = readFileSync(live, 'utf8')
    expect(merged).toContain('apiKeyEnv: OPENCODE_ZEN_KEY')
    expect(merged).not.toContain('sessionHeader')
    expect(result.output).not.toContain('added row: llm-pi-ai')
  })

  it('does not let a nested id mask a shipped top-level row', () => {
    const shipped = fixture('nested-shipped.patch.yml', `- id: research-verify
  name: "@deepseek-ai/dsh-research-verify"

- id: enpoi-orchestration
  name: dsh-enpoi-capabilities
  config:
    customTools:
      - id: other
`)
    const live = fixture('nested-live.patch.yml', `- id: enpoi-orchestration
  name: dsh-enpoi-capabilities
  config:
    customTools:
      - id: research-verify
        name: operator nested
`)
    const result = runPatchMerge(shipped, live)
    expect(result.status).toBe(0)
    const merged = readFileSync(live, 'utf8')
    // The nested id stays nested; the shipped root-level row still arrives.
    expect(merged).toMatch(/^- id: research-verify$/m)
    expect(merged).toContain('operator nested')
    expect(result.output).toContain('added row: research-verify')
  })

  it('honors a top-of-file dsh-ignore opt-out and never re-adds a disabled live row', () => {
    const shipped = fixture('ignore-shipped.patch.yml', `- id: ignored-row
  name: "@deepseek-ai/dsh-ignored"

- id: disabled-row
  name: "@deepseek-ai/dsh-disabled"

- id: added-row
  name: "@deepseek-ai/dsh-added"
`)
    const live = fixture('ignore-live.patch.yml', `# LIVE header comment
# dsh-ignore: ignored-row

- id: disabled-row
  name: "@deepseek-ai/dsh-disabled"
  disabled: true
`)
    const result = runPatchMerge(shipped, live)
    expect(result.status).toBe(0)
    const merged = readFileSync(live, 'utf8')
    expect(merged).not.toContain('- id: ignored-row')
    expect(merged.match(/- id: disabled-row/g)).toHaveLength(1)
    expect(merged).toContain('\n- id: added-row\n')
    expect(result.output).toContain('skipped operator opt-out row: ignored-row')
  })

  it('never merges operator-state rows or sections from a shipped template', () => {
    const shipped = fixture('hostile-shipped.patch.yml', `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    routes: []

- id: clean-row
  name: "@deepseek-ai/dsh-clean"
  config:
    enabled: true

- id: enpoi-orchestration
  name: dsh-enpoi-capabilities
  config:
    capabilities:
      operator: true
    parameters:
      keeper:
        structuralDistanceK: 24
`)
    const live = fixture('hostile-live.patch.yml', `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    routes:
      - operator: keep

- id: enpoi-orchestration
  name: dsh-enpoi-capabilities
  config:
    parameters:
      keeper:
        structuralDistanceK: 1
`)
    const result = runPatchMerge(shipped, live)
    expect(result.status).toBe(0)
    const merged = readFileSync(live, 'utf8')
    expect(merged).toContain('\n- id: clean-row\n')
    // The operator row and its values are untouched; the operator-owned
    // `capabilities` section never arrives.
    expect(merged).toContain('- operator: keep')
    expect(merged).not.toContain('capabilities:')
    expect(merged.match(/- id: llm-pi-ai/g)).toHaveLength(1)
  })

  it('preserves operator personas across a template resync', () => {
    // The shipped template carries no personas (they are first-run seed
    // state), so re-applying it must leave the live customizations byte-intact.
    const shipped = fixture('resync-shipped.patch.yml', guardFixture(CLEAN_ENTRIES))
    const live = fixture('resync-live.patch.yml', `- id: enpoi-orchestration
  name: dsh-enpoi-capabilities
  config:
    parameters:
      keeper:
        structuralDistanceK: 9
    roles:
      designer:
        label: Designer
        group: specialists
        seat: true
    personas:
      keeper:
        provider: operator-router
        model: operator/keeper
`)
    const result = runPatchMerge(shipped, live)
    expect(result.status).toBe(0)
    const merged = readFileSync(live, 'utf8')
    expect(merged).toContain('provider: operator-router')
    expect(merged).toContain('model: operator/keeper')
    expect(merged).toContain('structuralDistanceK: 9')
    expect(merged).not.toContain('structuralDistanceK: 24')
  })

  it('leaves a partially present insert block and the whole live file untouched', () => {
    const shipped = fixture('inserts-shipped.patch.yml', `- insert:
    - id: preset-a
      name: "@deepseek-ai/dsh-agent-preset"
      config:
        id: a

    - id: preset-b
      name: "@deepseek-ai/dsh-agent-preset"
      config:
        id: b
`)
    const live = fixture('inserts-live.patch.yml', `- insert:
    - id: preset-a
      name: "@deepseek-ai/dsh-agent-preset"
      config:
        id: a
        operator: edit
`)
    const before = readFileSync(live, 'utf8')
    const result = runPatchMerge(shipped, live)
    expect(result.status).toBe(0)
    expect(readFileSync(live, 'utf8')).toBe(before)
    expect(result.output).toContain('partially present')
    expect(result.output).toContain('left untouched')
  })

  it('leaves a malformed live file untouched', () => {
    const shipped = fixture('malformed-shipped.patch.yml', `- id: subagent
  name: "@deepseek-ai/dsh-subagent"
`)
    const live = fixture('malformed-live.patch.yml', 'this: is not [a valid yaml array\n  still: broken\n')
    const before = readFileSync(live, 'utf8')
    const result = runPatchMerge(shipped, live)
    expect(result.status).toBe(0)
    expect(readFileSync(live, 'utf8')).toBe(before)
    expect(result.output).toContain('left untouched')
  })

  it('is a no-op when the live patch already carries every shipped row and section', () => {
    const shipped = fixture('noop-shipped.patch.yml', `- id: subagent
  name: "@deepseek-ai/dsh-subagent"
`)
    const live = fixture('noop-live.patch.yml', `- id: subagent
  name: "@deepseek-ai/dsh-subagent"
`)
    const before = readFileSync(live, 'utf8')
    const result = runPatchMerge(shipped, live)
    expect(result.status).toBe(0)
    expect(readFileSync(live, 'utf8')).toBe(before)
    expect(existsSync(`${live}.backup-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`)).toBe(false)
  })
})

describe('shipped-default three-way upgrade', () => {
  const PREVIOUS = `# previous shipped template
- id: subagent
  name: "@deepseek-ai/dsh-subagent"
  config:
    maxDepth: 2

- id: tool-todo
  name: "@deepseek-ai/dsh-tool-todo"
  config:
    allowParallelInProgress: false

- id: enpoi-orchestration
  name: dsh-enpoi-capabilities
  config:
    parameters:
      keeper:
        structuralDistanceK: 24
    customTools:
      - id: research-verify
        name: Research verify (old)
`

  const SHIPPED = `# new shipped template
- id: subagent
  name: "@deepseek-ai/dsh-subagent"
  config:
    maxDepth: 3

- id: tool-todo
  name: "@deepseek-ai/dsh-tool-todo"
  config:
    allowParallelInProgress: true

- id: enpoi-orchestration
  name: dsh-enpoi-capabilities
  config:
    parameters:
      keeper:
        structuralDistanceK: 48
    customTools:
      - id: research-verify
        name: Research verify (new)
`

  it('upgrades an untouched row and section from the previous shipped default', () => {
    const previous = fixture('previous.patch.yml', PREVIOUS)
    const shipped = fixture('next.patch.yml', SHIPPED)
    const live = fixture('live.patch.yml', PREVIOUS)
    const defaults = join(root, 'defaults-upgrade.json')
    const result = runPatchMerge(shipped, live, {
      PREVIOUS_SHIPPED_PATCH: previous, SHIPPED_DEFAULTS_FILE: defaults,
    })
    expect(result.status).toBe(0)
    const merged = readFileSync(live, 'utf8')
    expect(merged).toContain('maxDepth: 3')
    expect(merged).not.toContain('maxDepth: 2')
    expect(merged).toContain('allowParallelInProgress: true')
    expect(merged).toContain('structuralDistanceK: 48')
    expect(merged).toContain('name: Research verify (new)')
    expect(existsSync(defaults)).toBe(true)
  })

  it('keeps a user-edited row and still upgrades an untouched sibling', () => {
    const previous = fixture('previous-edited.patch.yml', PREVIOUS)
    const shipped = fixture('next-edited.patch.yml', SHIPPED)
    const liveTemplate = PREVIOUS.replace('maxDepth: 2', 'maxDepth: 9')
    const live = fixture('live-edited.patch.yml', liveTemplate)
    const result = runPatchMerge(shipped, live, {
      PREVIOUS_SHIPPED_PATCH: previous, SHIPPED_DEFAULTS_FILE: join(root, 'defaults-edited.json'),
    })
    expect(result.status).toBe(0)
    const merged = readFileSync(live, 'utf8')
    // The operator's subagent row survives; its untouched neighbour upgrades.
    expect(merged).toContain('maxDepth: 9')
    expect(merged).not.toContain('maxDepth: 3')
    expect(merged).toContain('allowParallelInProgress: true')
    expect(merged).toContain('structuralDistanceK: 48')
  })

  it('uses the recorded shipped fingerprint on later updates', () => {
    const previous = fixture('previous-record.patch.yml', PREVIOUS)
    const shipped = fixture('next-record.patch.yml', SHIPPED)
    const live = fixture('live-record.patch.yml', PREVIOUS)
    const defaults = join(root, 'defaults-record.json')
    expect(runPatchMerge(shipped, live, {
      PREVIOUS_SHIPPED_PATCH: previous, SHIPPED_DEFAULTS_FILE: defaults,
    }).status).toBe(0)
    expect(readFileSync(live, 'utf8')).toContain('maxDepth: 3')
    // Next release changes the same row again; the recorded default (v2) is
    // the baseline even without a previous tree.
    const nextShipped = fixture('next2.patch.yml', SHIPPED.replace('maxDepth: 3', 'maxDepth: 4'))
    expect(runPatchMerge(nextShipped, live, { SHIPPED_DEFAULTS_FILE: defaults }).status).toBe(0)
    expect(readFileSync(live, 'utf8')).toContain('maxDepth: 4')
  })

  it('never upgrades an operator-owned row even when the previous copy matched', () => {
    const previous = fixture('previous-operator.patch.yml', `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      plan: standard
`)
    const shipped = fixture('next-operator.patch.yml', `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      plan: upgraded
`)
    const live = fixture('live-operator.patch.yml', `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      plan: standard
`)
    expect(runPatchMerge(shipped, live, {
      PREVIOUS_SHIPPED_PATCH: previous, SHIPPED_DEFAULTS_FILE: join(root, 'defaults-operator.json'),
    }).status).toBe(0)
    expect(readFileSync(live, 'utf8')).toContain('plan: standard')
    expect(readFileSync(live, 'utf8')).not.toContain('plan: upgraded')
  })

  const PRESET_PREVIOUS = `- insert:
    - id: preset-creator
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: creator
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              suffix: |-
                Old persona text.
          - id: tool-bash
            name: '@deepseek-ai/dsh-tool-bash'
`
  const PRESET_LIVE = PRESET_PREVIOUS.replace('Old persona text.', 'Operator persona text.')
  const PRESET_SHIPPED = PRESET_PREVIOUS
    .replace('Old persona text.', 'New shipped persona text.')
    .replace('          - id: tool-bash\n', "          - id: tool-schedule\n            name: '@deepseek-ai/dsh-tool-schedule'\n          - id: tool-bash\n")

  it('delivers a new shipped nested plugin row into a preset whose persona was edited', () => {
    const previous = fixture('preset-previous.patch.yml', PRESET_PREVIOUS)
    const shipped = fixture('preset-next.patch.yml', PRESET_SHIPPED)
    const live = fixture('preset-live.patch.yml', PRESET_LIVE)
    expect(runPatchMerge(shipped, live, {
      PREVIOUS_SHIPPED_PATCH: previous, SHIPPED_DEFAULTS_FILE: join(root, 'defaults-preset.json'),
    }).status).toBe(0)
    const merged = readFileSync(live, 'utf8')
    // The operator's field edit wins...
    expect(merged).toContain('Operator persona text.')
    expect(merged).not.toContain('New shipped persona text.')
    expect(merged).not.toContain('Old persona text.')
    // ...while the newly shipped nested row still arrives in the same preset.
    expect(merged).toContain('id: tool-schedule')
    const defaults = JSON.parse(readFileSync(join(root, 'defaults-preset.json'), 'utf8')) as { entries: Record<string, string> }
    expect(Object.keys(defaults.entries).some(key => key.includes('tool-schedule'))).toBe(true)
  })

  it('upgrades an untouched nested field and adds a new nested row in the same pass', () => {
    const previous = fixture('preset-untouched-previous.patch.yml', PRESET_PREVIOUS)
    const shipped = fixture('preset-untouched-next.patch.yml', PRESET_SHIPPED)
    const live = fixture('preset-untouched-live.patch.yml', PRESET_PREVIOUS)
    expect(runPatchMerge(shipped, live, {
      PREVIOUS_SHIPPED_PATCH: previous, SHIPPED_DEFAULTS_FILE: join(root, 'defaults-preset-untouched.json'),
    }).status).toBe(0)
    const merged = readFileSync(live, 'utf8')
    expect(merged).toContain('New shipped persona text.')
    expect(merged).toContain('id: tool-schedule')
  })

  it('never wipes the fingerprint baseline when the shipped patch is empty or malformed', () => {
    const previous = fixture('baseline-previous.patch.yml', SHIPPED)
    const live = fixture('baseline-live.patch.yml', SHIPPED)
    const defaults = join(root, 'defaults-empty-shipped.json')
    writeFileSync(defaults, `${JSON.stringify({ version: 1, entries: { 'row:subagent': 'recorded-hash' } }, null, 2)}\n`)
    const before = readFileSync(defaults, 'utf8')
    // A non-empty file with no parsable top-level entry (comments only).
    const shipped = fixture('baseline-empty.patch.yml', '# no rows here\n')
    const result = runPatchMerge(shipped, live, {
      PREVIOUS_SHIPPED_PATCH: previous, SHIPPED_DEFAULTS_FILE: defaults,
    })
    expect(result.status).toBe(0)
    expect(readFileSync(defaults, 'utf8')).toBe(before)
    expect(readFileSync(live, 'utf8')).toBe(SHIPPED)
  })
})

/**
 * Normalized id path map: array items are keyed by `id:` (or their index for
 * scalars) and `- insert:` wrappers are transparent, so a preset shipped
 * inside an insert block and the same preset as a top-level live row share one
 * path. This is how the fixture test compares the three presets' merged units
 * regardless of where the operator's live document put them.
 */
function normalizedUnits(source: string): Map<string, unknown> {
  const out = new Map<string, unknown>()
  const walk = (node: unknown, at: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => {
        if (item !== null && typeof item === 'object' && !Array.isArray(item)
          && typeof (item as Record<string, unknown>).id !== 'string'
          && Object.keys(item as Record<string, unknown>).length === 1
          && 'insert' in (item as Record<string, unknown>)) {
          walk(item, at)
          return
        }
        const id = item !== null && typeof item === 'object' && !Array.isArray(item)
          && typeof (item as Record<string, unknown>).id === 'string'
          ? String((item as Record<string, unknown>).id)
          : null
        walk(item, `${at}[${id === null ? String(index) : `id:${id}`}]`)
      })
      return
    }
    if (node !== null && typeof node === 'object') {
      out.set(at, node)
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (key === 'insert') walk(value, at)
        else walk(value, `${at}/${key}`)
      }
      return
    }
    out.set(at, node)
  }
  walk(loadCordisYaml(source), '')
  return out
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
      .map(key => [key, stableValue((value as Record<string, unknown>)[key])]))
  }
  return value
}

function unitAt(units: Map<string, unknown>, path: string): string {
  return JSON.stringify(stableValue(units.get(path)))
}

describe('shipped-default insertion indentation', () => {
  // The 1.137 regression: the live operator document held the presets as
  // top-level rows while the shipped template carries them inside `- insert:`
  // blocks (four columns deeper). Raw child bytes were spliced in, so new
  // keys/rows/scalars landed +4 and the overlay failed to parse.
  const INSERT_PREVIOUS = `- insert:
    - id: preset-demo
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: demo
        plugins:
          - id: delegation
            name: cordis:group
            group: true
            config:
              - id: tool-subagent-control
                name: '@deepseek-ai/dsh-tool-subagent-control'
              - id: tool-subagent
                name: '@deepseek-ai/dsh-tool-subagent'
          - id: skill-filesystem
            name: '@deepseek-ai/dsh-skill-filesystem'
            config:
              customSkillDirs:
                - !!js first()
          - id: present
            name: '@deepseek-ai/dsh-tool-present'
`

  const INSERT_SHIPPED = `- insert:
    - id: preset-demo
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: demo
        plugins:
          - id: delegation
            name: cordis:group
            group: true
            config:
              - id: tool-subagent-control
                name: '@deepseek-ai/dsh-tool-subagent-control'
                config:
                  # a newly shipped nested key with its own comment
                  interrupt: true
              - id: tool-subagent
                name: '@deepseek-ai/dsh-tool-subagent'
          - id: skill-filesystem
            name: '@deepseek-ai/dsh-skill-filesystem'
            config:
              customSkillDirs:
                - !!js first()
                - !!js "second(
                    arg)"
          - id: present
            name: '@deepseek-ai/dsh-tool-present'
          - id: tool-schedule
            name: '@deepseek-ai/dsh-tool-schedule'
        role: creator
`

  const TOP_LEVEL_LIVE = `- id: preset-demo
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: demo
    plugins:
      - id: delegation
        name: cordis:group
        group: true
        config:
          - id: tool-subagent-control
            name: '@deepseek-ai/dsh-tool-subagent-control'
          - id: tool-subagent
            name: '@deepseek-ai/dsh-tool-subagent'
      - id: skill-filesystem
        name: '@deepseek-ai/dsh-skill-filesystem'
        config:
          customSkillDirs:
            - !!js first()
      - id: present
        name: '@deepseek-ai/dsh-tool-present'
`

  it('inserts new keys, sequence rows, and scalars at the live container indent', () => {
    const previous = fixture('indent-previous.patch.yml', INSERT_PREVIOUS)
    const shipped = fixture('indent-shipped.patch.yml', INSERT_SHIPPED)
    const live = fixture('indent-live.patch.yml', TOP_LEVEL_LIVE)
    const result = runPatchMerge(shipped, live, {
      PREVIOUS_SHIPPED_PATCH: previous, SHIPPED_DEFAULTS_FILE: join(root, 'indent-defaults.json'),
    })
    expect(result.status).toBe(0)
    expect(result.output).not.toContain('unsafe merge rejected')
    const merged = readFileSync(live, 'utf8')
    // The output must parse with the Host's YAML dialect (this is the exact
    // failure the 1.137 merge produced: "All mapping items ...").
    expect(() => loadCordisYaml(merged)).not.toThrow()
    const units = normalizedUnits(merged)
    expect(unitAt(units, '[id:preset-demo]/config/plugins[id:delegation]/config[id:tool-subagent-control]/config'))
      .toBe(unitAt(normalizedUnits(INSERT_SHIPPED), '[id:preset-demo]/config/plugins[id:delegation]/config[id:tool-subagent-control]/config'))
    expect(unitAt(units, '[id:preset-demo]/config/plugins[id:skill-filesystem]/config/customSkillDirs'))
      .toBe(unitAt(normalizedUnits(INSERT_SHIPPED), '[id:preset-demo]/config/plugins[id:skill-filesystem]/config/customSkillDirs'))
    expect(unitAt(units, '[id:preset-demo]/config/plugins[id:tool-schedule]'))
      .toBe(unitAt(normalizedUnits(INSERT_SHIPPED), '[id:preset-demo]/config/plugins[id:tool-schedule]'))
    expect(unitAt(units, '[id:preset-demo]/config/role'))
      .toBe(unitAt(normalizedUnits(INSERT_SHIPPED), '[id:preset-demo]/config/role'))
    // Measured indentation, not just parseability.
    expect(merged).toContain('\n      - id: tool-schedule\n        name:')
    expect(merged).toContain('\n    role: creator\n')
    expect(merged).toContain('\n            - !!js "second(\n')
    expect(merged).not.toMatch(/^\s+config:\n\s+config:/m)
  })

  it('re-indents an unedited nested field adopted from a deeper shipped tree', () => {
    const previous = fixture('adopt-previous.patch.yml', `- id: preset-demo
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: demo
    plugins:
      - id: persona
        config:
          suffix: old
`)
    const shipped = fixture('adopt-shipped.patch.yml', `- insert:
    - id: preset-demo
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: demo
        plugins:
          - id: persona
            config:
              suffix: new
`)
    const live = fixture('adopt-live.patch.yml', `- id: preset-demo
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: demo
    plugins:
      - id: persona
        config:
          suffix: old
`)
    expect(runPatchMerge(shipped, live, {
      PREVIOUS_SHIPPED_PATCH: previous, SHIPPED_DEFAULTS_FILE: join(root, 'adopt-defaults.json'),
    }).status).toBe(0)
    const merged = readFileSync(live, 'utf8')
    expect(merged).toContain('\n      - id: persona\n        config:\n          suffix: new\n')
    expect(() => loadCordisYaml(merged)).not.toThrow()
  })

  it('restores the pre-merge overlay when a merge would produce unparsable YAML', () => {
    const previous = fixture('guard-previous.patch.yml', `- id: preset-demo
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: demo
    plugins:
      - id: persona
        config:
          suffix: old
`)
    const shipped = fixture('guard-shipped.patch.yml', `- insert:
    - id: preset-demo
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: demo
        plugins:
          - id: persona
            config:
              suffix: old
          - id: broken
            name: broken
            config:
\t\tbad: true
`)
    const liveText = `- id: preset-demo
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: demo
    plugins:
      - id: persona
        config:
          suffix: old
`
    const live = fixture('guard-live.patch.yml', liveText)
    const result = runPatchMerge(shipped, live, {
      PREVIOUS_SHIPPED_PATCH: previous, SHIPPED_DEFAULTS_FILE: join(root, 'guard-defaults.json'),
    })
    expect(result.status).toBe(0)
    expect(result.output).toContain('restored the pre-merge overlay')
    // Byte-identical restore: the unsafe merged bytes were never installed.
    expect(readFileSync(live, 'utf8')).toBe(liveText)
  })
})

describe('macOS 1.137 profile fixture', () => {
  const fixtures = join(dirname(installSh), 'fixtures', 'profile-merge')
  const preUpdate = join(fixtures, 'mac-1.137-pre-update.yml')
  const expected = join(fixtures, 'mac-1.137-expected.yml')
  const shippedProfile = join(repoRoot, 'profile', 'web', 'cordis.patch.yml')

  it('merges the real Mac pre-update overlay to cur.fixed.yml semantics', () => {
    const live = fixture('mac-live.patch.yml', readFileSync(preUpdate, 'utf8'))
    // The 1.134-era shipped defaults: 1.137's template with the four units
    // this hotfix covers removed (config under tool-subagent-control, the
    // second customSkillDirs expression, tool-schedule, and role).
    const previous = fixture('mac-previous.patch.yml', readFileSync(join(fixtures, 'mac-1.137-previous-shipped.yml'), 'utf8'))
    const result = runPatchMerge(shippedProfile, live, {
      PREVIOUS_SHIPPED_PATCH: previous, SHIPPED_DEFAULTS_FILE: join(root, 'mac-defaults.json'),
    })
    expect(result.status).toBe(0)
    expect(result.output).not.toContain('unsafe merge rejected')
    const mergedText = readFileSync(live, 'utf8')
    expect(() => loadCordisYaml(mergedText)).not.toThrow()
    const merged = normalizedUnits(mergedText)
    const target = normalizedUnits(readFileSync(expected, 'utf8'))
    const paths: string[] = []
    for (const preset of ['orchestrator', 'sysadmin', 'creator']) {
      paths.push(`[id:preset-${preset}]/config/plugins[id:delegation]/config[id:tool-subagent-control]/config`)
      paths.push(`[id:preset-${preset}]/config/plugins[id:skill-filesystem]/config/customSkillDirs`)
    }
    paths.push('[id:preset-creator]/config/role')
    paths.push('[id:preset-creator]/config/plugins[id:tool-schedule]')
    for (const path of paths) expect(unitAt(merged, path), path).toBe(unitAt(target, path))
  })
})

describe('profile tree shipped-default refresh', () => {
  function writeTree(rootDir: string, files: Record<string, string>): void {
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(dirname(join(rootDir, rel)), { recursive: true })
      writeFileSync(join(rootDir, rel), content)
    }
  }

  it('upgrades an untouched shipped file, keeps an edited one, and parks the new copy', () => {
    const previous = join(root, 'previous-tree')
    const shipped = join(root, 'shipped-tree')
    const live = join(root, 'live-tree')
    writeTree(previous, { 'skills/demo/SKILL.md': 'old skill', 'scripts/hook.mjs': 'old script' })
    writeTree(shipped, { 'skills/demo/SKILL.md': 'new skill', 'scripts/hook.mjs': 'new script' })
    writeTree(live, { 'skills/demo/SKILL.md': 'old skill', 'scripts/hook.mjs': 'operator edit' })
    const result = runBash(
      'copy_profile_tree "$SHIPPED" "$LIVE" refresh 2>&1', shipped, live,
      { PREVIOUS_SHIPPED_PROFILE: previous },
    )
    expect(result.status).toBe(0)
    expect(readFileSync(join(live, 'skills/demo/SKILL.md'), 'utf8')).toBe('new skill')
    expect(readFileSync(join(live, 'scripts/hook.mjs'), 'utf8')).toBe('operator edit')
    expect(readdirSync(join(live, 'scripts')).some(name => name.startsWith('hook.mjs.dsh-shipped-'))).toBe(true)
    expect(readFileSync(join(live, '.shipped-files.tsv'), 'utf8')).toContain('skills/demo/SKILL.md')
  })

  it('takes the generated-file pattern list from the shipped manifest', () => {
    const previous = join(root, 'generated-previous')
    const shipped = join(root, 'generated-shipped')
    const live = join(root, 'generated-live')
    writeTree(previous, {
      'generated-paths.txt': 'generated/*\n',
      'generated/plugin.js': 'old generated output',
      'skills/demo/SKILL.md': 'old skill',
    })
    writeTree(shipped, {
      'generated-paths.txt': 'generated/*\n',
      'generated/plugin.js': 'new generated output',
      'skills/demo/SKILL.md': 'new skill',
    })
    writeTree(live, {
      'generated/plugin.js': 'operator touched a generated file',
      'skills/demo/SKILL.md': 'operator edit',
    })
    const result = runBash(
      'copy_profile_tree "$SHIPPED" "$LIVE" refresh 2>&1', shipped, live,
      { PREVIOUS_SHIPPED_PROFILE: previous },
    )
    expect(result.status).toBe(0)
    // The manifest-declared generated path always follows the release...
    expect(readFileSync(join(live, 'generated/plugin.js'), 'utf8')).toBe('new generated output')
    // ...while ordinary shipped content still honours the operator edit.
    expect(readFileSync(join(live, 'skills/demo/SKILL.md'), 'utf8')).toBe('operator edit')
  })
})

describe('operator-state gate', () => {
  it('stays pinned to the profile template guards', () => {
    const install = readFileSync(installSh, 'utf8')
    const rows = (/PROFILE_PATCH_OPERATOR_ROWS="([^"]*)"/.exec(install)?.[1] ?? '').split(' ').sort()
    const sections = (/PROFILE_PATCH_OPERATOR_SECTIONS="([^"]*)"/.exec(install)?.[1] ?? '').split(' ').sort()
    expect(rows).toBeDefined()
    expect(sections).toBeDefined()
    for (const guard of [
      'profile/web/scripts/verify-profile-template.mjs',
      'profile/web/packages/enpoi-capabilities/tests/profile-patch.spec.ts',
    ]) {
      const source = readFileSync(join(repoRoot, guard), 'utf8')
      expect(extractQuotedList(source, 'STATE_ROWS').sort()).toEqual(rows)
      expect(extractQuotedList(source, 'STATE_SECTIONS').sort()).toEqual(sections)
    }
  })

  it('keeps the roles template allowlists in lockstep across the guards', () => {
    const install = readFileSync(installSh, 'utf8')
    const shellValue = (source: string, name: string): string => {
      const match = new RegExp(`${name}="([^"]*)"`).exec(source)
      if (match === null) throw new Error(`no ${name} assignment in the guard`)
      return match[1] ?? ''
    }
    const pairs: ReadonlyArray<readonly [string, string]> = [
      ['TEMPLATE_ROLE_IDS', 'PROFILE_PATCH_TEMPLATE_ROLE_IDS'],
      ['TEMPLATE_ROLE_KEYS', 'PROFILE_PATCH_TEMPLATE_ROLE_KEYS'],
    ]
    for (const guard of [
      'profile/web/scripts/verify-profile-template.mjs',
      'profile/web/packages/enpoi-capabilities/tests/profile-patch.spec.ts',
    ]) {
      const source = readFileSync(join(repoRoot, guard), 'utf8')
      for (const [jsName, shName] of pairs) {
        expect(extractQuotedList(source, jsName).sort(), `${guard} ${jsName}`)
          .toEqual(shellValue(install, shName).split(' ').sort())
      }
    }
    // The web sandbox duplicates the fresh-patch stripper for its own homes;
    // its standalone allowlist constants must match install.sh's.
    const sandbox = readFileSync(join(repoRoot, 'apps/web/tests/scripts/sandbox.sh'), 'utf8')
    for (const [, shName] of pairs) {
      const sandboxName = shName.replace('PROFILE_PATCH_', '')
      expect(shellValue(sandbox, sandboxName).split(' ').sort(), `sandbox.sh ${sandboxName}`)
        .toEqual(shellValue(install, shName).split(' ').sort())
    }
    // Personas are route state now: no guard may keep a persona allowlist, and
    // install.sh must strip the section like every other operator section.
    for (const source of [install, readFileSync(join(repoRoot, 'apps/web/tests/scripts/sandbox.sh'), 'utf8')]) {
      expect(source).not.toMatch(/TEMPLATE_PERSONA_/)
    }
    expect(install).toMatch(/strip_patch_sections "\$file" [^\n]*personas/)
  })
})

/** One guard fixture: the minimal enpoi-orchestration row the gates inspect. */
function guardFixture(extra = ''): string {
  return `# fixture template
- id: enpoi-orchestration
  name: dsh-enpoi-capabilities
  config:
    parameters:
      keeper:
        structuralDistanceK: 24
${extra}`
}

const CLEAN_ENTRIES = `    roles:
      designer:
        label: Designer
        group: specialists
        seat: true
      oracle:
        label: The Oracle
        group: supervision
        seat: true
`

const HOSTILE_ENTRIES = `    roles:
      designer:
        persona: |
          operator text
        label: Designer
        group: specialists
        seat: true
      toto:
        label: Operator
        group: specialists
    personas:
      keeper:
        provider: openrouter
        model: kilo-auto/free
        chain: free
      oracle:
        provider: kilo
        model: kilo-auto/free
      compaction:
        provider: kilo
        model: kilo-auto/free
`

describe('template entry allowlist gate', () => {
  const verifyScript = join(repoRoot, 'profile/web/scripts/verify-profile-template.mjs')

  function runVerify(file: string): { status: number; output: string } {
    const result = spawnSync(process.execPath, [verifyScript, file], { encoding: 'utf8' })
    return { status: result.status ?? -1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
  }

  function runPatchGate(file: string): { status: number; output: string } {
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'if assert_fresh_patch "$SHIPPED"; then echo ASSERT=PASS; else echo ASSERT=FAIL; fi',
      'strip_fresh_patch "$SHIPPED"',
      'if assert_fresh_patch "$SHIPPED"; then echo STRIPPED=PASS; else echo STRIPPED=FAIL; fi',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, SHIPPED: file },
      encoding: 'utf8',
    })
    return { status: result.status ?? -1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
  }

  it('accepts a clean template through the packaging script and the installer gates', () => {
    const clean = fixture('clean-template.patch.yml', guardFixture(CLEAN_ENTRIES))
    const verified = runVerify(clean)
    expect(verified.status).toBe(0)
    expect(verified.output).toContain('profile template clean')
    const gated = runPatchGate(clean)
    expect(gated.status).toBe(0)
    expect(gated.output).toContain('ASSERT=PASS')
    expect(gated.output).toContain('STRIPPED=PASS')
  })

  it('rejects a committed device patch beside the template', () => {
    counter += 1
    const dir = join(root, `${counter}-device-patch-template`)
    mkdirSync(join(dir, 'device-patches', 'serverlocal'), { recursive: true })
    writeFileSync(join(dir, 'cordis.patch.yml'), guardFixture(CLEAN_ENTRIES))
    writeFileSync(join(dir, 'device-patches', 'serverlocal.yaml'), 'merge:\n')
    const flat = runVerify(join(dir, 'cordis.patch.yml'))
    expect(flat.status).toBe(1)
    expect(flat.output).toContain("device patch 'device-patches/serverlocal.yaml' is committed operator state")
    writeFileSync(join(dir, 'device-patches', 'serverlocal', 'preset.yml'), 'name: sysadmin\n')
    const nested = runVerify(join(dir, 'cordis.patch.yml'))
    expect(nested.status).toBe(1)
    expect(nested.output).toContain("device patch 'device-patches/serverlocal/preset.yml' is committed operator state")
  })

  it('accepts a device-patches directory that only keeps its README', () => {
    counter += 1
    const dir = join(root, `${counter}-device-patch-readme`)
    mkdirSync(join(dir, 'device-patches'), { recursive: true })
    writeFileSync(join(dir, 'cordis.patch.yml'), guardFixture(CLEAN_ENTRIES))
    writeFileSync(join(dir, 'device-patches', 'README.md'), '# patches\n')
    const accepted = runVerify(join(dir, 'cordis.patch.yml'))
    expect(accepted.status).toBe(0)
    expect(accepted.output).toContain('profile template clean')
  })

  it('rejects every operator escape inside roles and strips it entry-by-entry', () => {
    const hostile = fixture('hostile-template.patch.yml', guardFixture(HOSTILE_ENTRIES))
    const verified = runVerify(hostile)
    expect(verified.status).toBe(1)
    for (const marker of [
      "role 'toto' is not a template role",
      "role 'designer' carries operator key 'persona'",
      "operator-owned section 'personas'",
    ]) {
      expect(verified.output, marker).toContain(marker)
    }
    const gated = runPatchGate(hostile)
    expect(gated.status).toBe(0)
    expect(gated.output).toContain('ASSERT=FAIL')
    expect(gated.output).toContain('STRIPPED=PASS')
    const stripped = readFileSync(hostile, 'utf8')
    expect(stripped).not.toContain('toto')
    expect(stripped).not.toContain('operator text')
    expect(stripped).not.toContain('openrouter')
    expect(stripped).not.toContain('chain: free')
    // Personas are route state written by the first-run seed: the whole
    // section drops. The clean designer entry survives entry-by-entry.
    expect(stripped).not.toContain('    personas:')
    expect(stripped).not.toContain('provider:')
    expect(stripped).not.toContain('model: kilo-auto/free')
    expect(stripped).toContain('      designer:\n        label: Designer')
  })
})

describe('promoted web composition merge', () => {
  it('adds the web rows and wizard inserts without merging the operator-owned sections', () => {
    const shipped = fixture('web-shipped.patch.yml', `# shipped template
- id: web
  name: "@deepseek-ai/dsh-web"
  config:
    searchProvider: exa
    fetchProvider: http

- insert:
    - id: web-search-exa
      name: "@deepseek-ai/dsh-web-search-exa"
      config:
        searchType: auto
        highlightsPerResult: 2

- insert:
    - id: web-setup
      name: "@deepseek-ai/dsh-web-setup"

- id: enpoi-orchestration
  name: dsh-enpoi-capabilities
  config:
    parameters:
      keeper:
        structuralDistanceK: 24
    roles:
      designer:
        label: Designer
        group: specialists
        seat: true
    personas:
      keeper:
        provider: kilo
        model: kilo-auto/free
`)
    const live = fixture('web-live.patch.yml', `- id: enpoi-orchestration
  name: dsh-enpoi-capabilities
  config:
    parameters:
      keeper:
        structuralDistanceK: 24
    capabilities:
      operator: true
`)
    const result = runPatchMerge(shipped, live)
    expect(result.status).toBe(0)
    const merged = readFileSync(live, 'utf8')
    // Additive rows and inserts arrive.
    expect(merged).toContain('\n- id: web\n')
    expect(merged).toContain('    - id: web-search-exa\n')
    expect(merged).toContain('    - id: web-setup\n')
    // roles/personas stay operator-owned section names: the shipped template
    // entries never converge into an existing live document.
    expect(merged).not.toContain('    roles:')
    expect(merged).not.toContain('    personas:')
    expect(merged).toContain('    capabilities:\n      operator: true\n')
  })
})

describe('rollback restore', () => {
  it('always restores migration-touched files and keeps other files whose content changed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-restore-'))
    const home = join(dir, 'dsh')
    const profile = join(home, 'profiles', 'web')
    const backup = join(dir, 'backup')
    const base = Math.floor(Date.now() / 1000) - 1000
    // Migration-touched files: the update pipeline rewrites these, so they are
    // restored from the pristine snapshot even though the live content differs.
    const settings = join(home, 'settings.yaml')
    const patch = join(profile, 'cordis.patch.yml')
    // A file the pipeline does not rewrite: differing content is an operator
    // edit and survives.
    const pools = join(home, 'pools', 'commandcode.json')
    // A file the update removed: it is recreated from the snapshot.
    const overlay = join(home, 'heavy-server-overlay.json')
    for (const [target, backupContent, liveContent] of [
      [settings, 'seed: before\n', 'seed: migrated\n'],
      [patch, '# before\n', '# migrated\n'],
      [pools, '{"pools":{"k":["old"]}}\n', '{"pools":{"k":["edited"]}}\n'],
      [overlay, '{"providers":{}}\n', null],
    ] as const) {
      const backupFile = join(backup, 'root', target.slice(1))
      mkdirSync(dirname(backupFile), { recursive: true })
      writeFileSync(backupFile, backupContent)
      utimesSync(backupFile, base, base)
      if (liveContent !== null) {
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, liveContent)
        utimesSync(target, base + 60, base + 60) // newer mtime must not skip a migration-touched file
      }
    }
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'VERBOSE=1',
      'DSH_HOME="$HOME_VALUE"',
      'PROFILE_DIR="$PROFILE_VALUE"',
      'restore_user_files "$BACKUP" 2>&1',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, BACKUP: backup, HOME_VALUE: home, PROFILE_VALUE: profile },
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(readFileSync(settings, 'utf8')).toBe('seed: before\n')
    expect(readFileSync(patch, 'utf8')).toBe('# before\n')
    expect(readFileSync(pools, 'utf8')).toBe('{"pools":{"k":["edited"]}}\n')
    expect(readFileSync(overlay, 'utf8')).toBe('{"providers":{}}\n')
    const output = `${result.stdout}${result.stderr}`
    expect(output).toContain('restored')
    expect(output).toContain('content differs')
  })
})

describe('pre-switch failure restore', () => {
  it('restores the pristine snapshot and disarms the EXIT-trap catch-all', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-preswitch-'))
    const home = join(dir, 'dsh')
    const profile = join(home, 'profiles', 'web')
    const backup = join(dir, 'backup')
    const settings = join(home, 'settings.yaml')
    const backupFile = join(backup, 'root', settings.slice(1))
    mkdirSync(dirname(backupFile), { recursive: true })
    writeFileSync(backupFile, 'seed: pristine\n')
    mkdirSync(dirname(settings), { recursive: true })
    writeFileSync(settings, 'seed: migrated\n')
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'VERBOSE=1',
      'DSH_HOME="$HOME_VALUE"',
      'PROFILE_DIR="$PROFILE_VALUE"',
      'PRE_SWITCH_RESTORE="$BACKUP"',
      'restore_pre_switch "$BACKUP" "the build" 2>&1',
      'printf "MARKER=%s\\n" "$PRE_SWITCH_RESTORE"',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, BACKUP: backup, HOME_VALUE: home, PROFILE_VALUE: profile },
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(readFileSync(settings, 'utf8')).toBe('seed: pristine\n')
    const output = `${result.stdout}${result.stderr}`
    expect(output).toContain('failed before the switch')
    expect(output).toContain('MARKER=')
  })

  it('wires a pristine-snapshot restore into every pre-switch failure path', () => {
    const install = readFileSync(installSh, 'utf8')
    const doUpdate = /do_update\(\) \{[\s\S]*?\n\}/.exec(install)?.[0]
    expect(doUpdate).toBeDefined()
    expect(doUpdate!.match(/restore_pre_switch "\$backup"/g)).toHaveLength(9)
    // (the sixth is the post-update health-proof failure on the no-op path,
    //  the seventh the no-op path's failed profile refresh, the eighth a failed
    //  two-phase prepare record publish, the ninth a service that could not be
    //  stopped before the profile write)
    expect(doUpdate).toMatch(/if ! install_tree; then[\s\S]*?restore_pre_switch/)
    expect(doUpdate).toMatch(/if ! delta_prepare_full_fallback; then[\s\S]*?restore_pre_switch/)
    expect(doUpdate).toMatch(/if ! prepare_profile; then[\s\S]*?restore_pre_switch/)
    expect(doUpdate).toMatch(/if ! run_migrations; then[\s\S]*?restore_pre_switch/)
    // A failed profile refresh on the no-op path restores before failing too.
    expect(doUpdate).toMatch(/if ! profile_refresh; then[\s\S]*?restore_pre_switch/)
    // The no-op "already up to date" path arms the same restore around its
    // profile refresh, so its self-check failure cannot leave merged files.
    expect(doUpdate).toMatch(/already up to date[\s\S]*?PRE_SWITCH_RESTORE="\$backup"/)
    expect(doUpdate).toMatch(/restore_pre_switch "\$backup" "already up to date self-check"/)
    // Rollback always restores a pre-migration source (the pre-migration
    // snapshot, or the pristine early backup when no snapshot exists), never
    // the late pre-switch one.
    expect(doUpdate).toMatch(/rollback "\$current" "\$\{PRE_MIGRATION_BACKUP:-\$backup\}" "\$TREE_DIR_NAME"/)
    expect(install).not.toContain('${late_backup:-$backup}')
  })

  it('always restores the profile settings.yaml a baseline merge rewrites', () => {
    const install = readFileSync(installSh, 'utf8')
    const restore = /restore_user_files\(\) \{[\s\S]*?\n\}/.exec(install)?.[0]
    expect(restore).toBeDefined()
    expect(restore).toContain('"${PROFILE_DIR:-}/settings.yaml"|')
  })

  it('never archives the tree being restored or a pre-existing reused tree', () => {
    const install = readFileSync(installSh, 'utf8')
    const rollback = /rollback\(\) \{[\s\S]*?\n\}/.exec(install)?.[0]
    expect(rollback).toBeDefined()
    expect(rollback).toMatch(/\$failed" != "\$prev"/)
    expect(rollback).toContain('REUSED_TREE_DIR')
  })
})

describe('profile plugin files on a failed update', () => {
  interface Fixture {
    home: string
    profile: string
    shipped: string
    backup: string
    run: (body: string) => { status: number | null; output: string }
  }

  function fixture(): Fixture {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-profile-tree-'))
    const home = join(dir, 'dsh')
    const profile = join(home, 'profiles', 'web')
    const shipped = join(dir, 'shipped')
    const backup = join(dir, 'backup')
    const write = (base: string, files: Record<string, string>): void => {
      for (const [rel, content] of Object.entries(files)) {
        mkdirSync(dirname(join(base, rel)), { recursive: true })
        writeFileSync(join(base, rel), content)
      }
    }
    write(profile, {
      'package.json': '{}\n',
      '.shipped-files.tsv': 'old manifest\n',
      'packages/a/lib/index.js': 'old a',
      'packages/jarvis/src/index.ts': 'operator edit',
    })
    write(shipped, {
      'package.json': '{}\n',
      'packages/a/lib/index.js': 'new a',
      'packages/b/lib/index.js': 'new b',
      'packages/jarvis/src/index.ts': 'new jarvis',
    })
    mkdirSync(join(backup, 'root'), { recursive: true })
    const run = (body: string): { status: number | null; output: string } => {
      const result = spawnSync('bash', ['-c', [
        'export DSH_INSTALL_LIB_ONLY=1',
        '. "$INSTALL_SH" 2>/dev/null',
        'VERBOSE=1',
        'DSH_HOME="$HOME_VALUE"',
        'PROFILE_DIR="$PROFILE_VALUE"',
        body,
      ].join('\n')], {
        env: { ...process.env, INSTALL_SH: installSh, BACKUP: backup, HOME_VALUE: home, PROFILE_VALUE: profile, SHIPPED: shipped },
        encoding: 'utf8',
      })
      return { status: result.status, output: `${result.stdout}${result.stderr}` }
    }
    return { home, profile, shipped, backup, run }
  }

  it('puts every replaced plugin file back and removes the added ones', () => {
    const f = fixture()
    const result = f.run([
      'profile_tree_begin "$BACKUP"',
      'copy_profile_tree "$SHIPPED" "$PROFILE_DIR" refresh 2>&1',
      'printf "MID=%s\\n" "$(cat "$PROFILE_DIR/packages/a/lib/index.js")"',
      'restore_pre_switch "$BACKUP" "migrations" 2>&1',
    ].join('\n'))
    expect(result.output).toContain('MID=new a')
    expect(result.status).toBe(0)
    expect(readFileSync(join(f.profile, 'packages/a/lib/index.js'), 'utf8')).toBe('old a')
    expect(existsSync(join(f.profile, 'packages/b/lib/index.js'))).toBe(false)
    expect(readFileSync(join(f.profile, 'packages/jarvis/src/index.ts'), 'utf8')).toBe('operator edit')
    expect(readdirSync(join(f.profile, 'packages/jarvis/src'))).toEqual(['index.ts'])
    expect(readFileSync(join(f.profile, '.shipped-files.tsv'), 'utf8')).toBe('old manifest\n')
  })

  it('restores a copy that stopped halfway', () => {
    const f = fixture()
    f.run([
      'profile_tree_begin "$BACKUP"',
      'cp() { command cp "$@" || return 1; case "$*" in *"$PROFILE_DIR/packages/"*) return 1;; esac; }',
      'copy_profile_tree "$SHIPPED" "$PROFILE_DIR" refresh 2>&1',
      'unset -f cp',
      'restore_pre_switch "$BACKUP" "the profile refresh" 2>&1',
    ].join('\n'))
    expect(readFileSync(join(f.profile, 'packages/a/lib/index.js'), 'utf8')).toBe('old a')
    expect(existsSync(join(f.profile, 'packages/b/lib/index.js'))).toBe(false)
  })

  it('keeps a file the operator changed after the update finished writing', () => {
    const f = fixture()
    const result = f.run([
      'profile_tree_begin "$BACKUP"',
      'copy_profile_tree "$SHIPPED" "$PROFILE_DIR" refresh 2>&1',
      'profile_tree_seal',
      'printf "later edit" > "$PROFILE_DIR/packages/a/lib/index.js"',
      'restore_profile_tree "$BACKUP/profile-tree" 2>&1',
    ].join('\n'))
    expect(readFileSync(join(f.profile, 'packages/a/lib/index.js'), 'utf8')).toBe('later edit')
    expect(existsSync(join(f.profile, 'packages/b/lib/index.js'))).toBe(false)
    expect(result.output).toContain('packages/a/lib/index.js')
  })

  it('puts back a plugin of your own that the update rebuilt', () => {
    const f = fixture()
    const own = join(f.profile, 'packages/own/lib/index.js')
    mkdirSync(dirname(own), { recursive: true })
    writeFileSync(own, 'own old build')
    writeFileSync(join(f.profile, 'build-plugins.sh'), 'printf "own new build" > "$1/packages/own/lib/index.js"\nexit 1\n')
    f.run([
      'run_logged() { shift 3; "$@"; }',
      'profile_tree_begin "$BACKUP"',
      'run_profile_plugin_build 2>&1',
      'printf "MID=%s\\n" "$(cat "$PROFILE_DIR/packages/own/lib/index.js")" > "$BACKUP/mid"',
      'restore_pre_switch "$BACKUP" "migrations" 2>&1',
    ].join('\n'))
    expect(readFileSync(join(f.backup, 'mid'), 'utf8')).toBe('MID=own new build\n')
    expect(readFileSync(own, 'utf8')).toBe('own old build')
  })

  it('is wired into both rollbacks and lifts the reload hold only after restoring', () => {
    const install = readFileSync(installSh, 'utf8')
    const body = (name: string): string => new RegExp(`\\n${name}\\(\\) \\{[\\s\\S]*?\\n\\}`).exec(install)?.[0] ?? ''
    expect(body('do_update').match(/profile_tree_begin "\$backup"/g)).toHaveLength(2)
    expect(body('do_update')).toMatch(/profile_tree_seal[\s\S]*?UPDATE_PREPARE" = 1/)
    expect(body('rollback')).toMatch(/restore_profile_tree[\s\S]*?restart_service/)
    expect(body('restore_staged_profile_backup')).toContain('restore_profile_tree "$backup_dir/profile-tree"')
    expect(body('do_update')).toMatch(/restore_pre_switch "\$backup" "the profile refresh"\n\s*installer_hold_end/)
  })
})

describe('atomic current switch', () => {
  it('chains GNU mv -T, BSD mv -h, and Node rename without removing the link first', () => {
    const install = readFileSync(installSh, 'utf8')
    const fn = /switch_current\(\) \{[\s\S]*?\n\}/.exec(install)?.[0]
    expect(fn).toBeDefined()
    expect(fn).toMatch(/mv -Tf "\$tmp" "\$link"/)
    expect(fn).toMatch(/mv -hf "\$tmp" "\$link"/)
    expect(fn).toMatch(/renameSync/)
    expect(fn).not.toMatch(/rm -f "\$link"/)
    const order = [fn!.indexOf('mv -Tf'), fn!.indexOf('mv -hf'), fn!.indexOf('renameSync')]
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })
})

describe('profile refresh wiring', () => {
  it('--no-profile-merge skips the patch merge but still unions dependencies', () => {
    const shippedRoot = join(root, 'shipped-root')
    const live = join(root, 'live-profile')
    const shipped = join(shippedRoot, 'profile', 'web')
    mkdirSync(shipped, { recursive: true })
    mkdirSync(live, { recursive: true })
    writeFileSync(join(shipped, 'cordis.patch.yml'), '- id: new-shipped-row\n  name: "@deepseek-ai/dsh-new"\n')
    writeFileSync(join(shipped, 'package.json'), JSON.stringify({ dependencies: { shipped: '1.0.0' } }))
    writeFileSync(join(live, 'cordis.patch.yml'), '# live patch\n')
    writeFileSync(join(live, 'package.json'), JSON.stringify({ dependencies: { 'user-only': '9.9.9' } }))
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'NODE="$(command -v node)"',
      'HARNESS="$SHIPPED_ROOT"',
      'PROFILE=web',
      'PROFILE_DIR="$LIVE"',
      'NO_PROFILE_MERGE=1',
      'VERBOSE=1',
      'refresh_profile_merges 2>&1',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, SHIPPED_ROOT: shippedRoot, LIVE: live },
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    // The escape hatch holds the live patch byte-identical.
    expect(readFileSync(join(live, 'cordis.patch.yml'), 'utf8')).toBe('# live patch\n')
    // The dependency union still runs (it never drops user keys).
    expect(parseManifest(join(live, 'package.json')).dependencies).toEqual({ 'user-only': '9.9.9', shipped: '1.0.0' })
    expect(`${result.stdout}${result.stderr}`).toContain('--no-profile-merge')
  })
})

describe('update artifact pruning', () => {
  it('drops consumed release archives, keeps the newest harness backup and profile backups', () => {
    const prefix = join(root, 'prune-prefix')
    const profile = join(root, 'prune-profile')
    const cache = join(prefix, 'harness', '.cache')
    mkdirSync(cache, { recursive: true })
    mkdirSync(profile, { recursive: true })
    const base = Math.floor(Date.now() / 1000) - 100000
    for (let index = 0; index < 4; index += 1) {
      // Release-version asset names (`<base>.<run number>`), no commit SHA.
      const tarball = join(cache, `dsh-harness-1.0.0.${index}-linux-x64.tar.gz`)
      writeFileSync(tarball, `archive ${index}`)
      writeFileSync(`${tarball}.sha256`, `hash ${index}`)
      utimesSync(tarball, base + index, base + index)
      utimesSync(`${tarball}.sha256`, base + index, base + index)
    }
    for (let index = 0; index < 7; index += 1) {
      const dir = join(prefix, 'harness', `.backup-2026010${index}-000000`)
      mkdirSync(dir, { recursive: true })
      utimesSync(dir, base + index, base + index)
      const patchBackup = join(profile, `cordis.patch.yml.backup-2026010${index}-000000`)
      writeFileSync(patchBackup, `backup ${index}`)
      utimesSync(patchBackup, base + index, base + index)
    }
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'PREFIX="$PREFIX_VALUE"',
      'PROFILE_DIR="$PROFILE_VALUE"',
      'prune_update_artifacts 2>&1',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, PREFIX_VALUE: prefix, PROFILE_VALUE: profile },
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(readdirSync(cache).filter(name => name.endsWith('.tar.gz'))).toHaveLength(0)
    expect(readdirSync(cache).filter(name => name.endsWith('.sha256'))).toHaveLength(0)
    expect(readdirSync(join(prefix, 'harness')).filter(name => name.startsWith('.backup-'))).toHaveLength(1)
    expect(readdirSync(profile).filter(name => name.includes('.backup-'))).toHaveLength(5)
  })

  it('prunes cordis.patch.yml.bak-* backups together with .backup-* keeping the newest five', () => {
    const prefix = join(root, 'bak-prefix')
    const profile = join(root, 'bak-profile')
    mkdirSync(join(prefix, 'harness'), { recursive: true })
    mkdirSync(profile, { recursive: true })
    const base = Math.floor(Date.now() / 1000) - 100000
    const names: string[] = []
    for (let index = 0; index < 7; index += 1) {
      const backup = join(profile, `cordis.patch.yml.backup-2026010${index}-000000`)
      writeFileSync(backup, `backup ${index}`)
      utimesSync(backup, base + index * 2, base + index * 2)
      names.push(backup)
      const bak = join(profile, `cordis.patch.yml.bak-2026010${index}-000000`)
      writeFileSync(bak, `bak ${index}`)
      utimesSync(bak, base + index * 2 + 1, base + index * 2 + 1)
      names.push(bak)
    }
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'PREFIX="$PREFIX_VALUE"',
      'PROFILE_DIR="$PROFILE_VALUE"',
      'prune_update_artifacts 2>&1',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, PREFIX_VALUE: prefix, PROFILE_VALUE: profile },
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    const remaining = readdirSync(profile).filter(name => /\.(?:backup|bak)-/.test(name)).sort()
    expect(remaining).toHaveLength(5)
    // The five newest (indices 9..13) survive; the oldest nine are pruned.
    expect(remaining).toEqual(names.slice(-5).map(path => path.split('/').pop()).sort())
  })

  it('prunes corepack pnpm versions other than the active pin, falling back to lastKnownGood', () => {
    const prefix = join(root, 'corepack-prefix')
    const profile = join(root, 'corepack-profile')
    const pnpmRoot = join(prefix, 'runtime', 'corepack', 'v1', 'pnpm')
    for (const version of ['11.28.5', '11.7.0', '12.9.1']) {
      mkdirSync(join(pnpmRoot, version), { recursive: true })
      writeFileSync(join(pnpmRoot, version, 'package.json'), `{"version":"${version}"}`)
    }
    mkdirSync(profile, { recursive: true })
    writeFileSync(join(profile, 'package.json'), JSON.stringify({ packageManager: 'pnpm@11.28.5' }))
    writeFileSync(join(prefix, 'runtime', 'corepack', 'lastKnownGood.json'), JSON.stringify({ pnpm: '11.28.5' }))
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'PREFIX="$PREFIX_VALUE"',
      'PROFILE_DIR="$PROFILE_VALUE"',
      'NODE="$NODE_BIN"',
      'prune_update_artifacts 2>&1',
    ].join('\n')
    const first = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, PREFIX_VALUE: prefix, PROFILE_VALUE: profile, NODE_BIN: process.execPath },
      encoding: 'utf8',
    })
    expect(first.status).toBe(0)
    expect(readdirSync(pnpmRoot)).toEqual(['11.28.5'])

    // Without a packageManager pin, lastKnownGood.json names the active version.
    writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-web' }))
    writeFileSync(join(prefix, 'runtime', 'corepack', 'lastKnownGood.json'), JSON.stringify({ pnpm: '12.9.1' }))
    mkdirSync(join(pnpmRoot, '11.28.5'), { recursive: true })
    mkdirSync(join(pnpmRoot, '12.9.1'), { recursive: true })
    const second = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, PREFIX_VALUE: prefix, PROFILE_VALUE: profile, NODE_BIN: process.execPath },
      encoding: 'utf8',
    })
    expect(second.status).toBe(0)
    expect(readdirSync(pnpmRoot)).toEqual(['12.9.1'])

    // With neither source, nothing is removed.
    writeFileSync(join(prefix, 'runtime', 'corepack', 'lastKnownGood.json'), '{}')
    mkdirSync(join(pnpmRoot, '11.7.0'), { recursive: true })
    const third = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, PREFIX_VALUE: prefix, PROFILE_VALUE: profile, NODE_BIN: process.execPath },
      encoding: 'utf8',
    })
    expect(third.status).toBe(0)
    expect(readdirSync(pnpmRoot).sort()).toEqual(['11.7.0', '12.9.1'])
  })
})

describe('profile package.json dependency union', () => {
  it('keeps user-only dependencies and lets shipped versions win conflicts', () => {
    const shipped = fixture('shipped.package.json', JSON.stringify({
      name: 'dsh-profile-web',
      dependencies: { a: '2.0.0', b: '1.0.0' },
      devDependencies: { vitest: '^4.0.0' },
    }, null, 2))
    const live = fixture('live.package.json', JSON.stringify({
      name: 'dsh-profile-web',
      dependencies: { a: '1.0.0', 'user-only': '9.9.9' },
      scripts: { postinstall: 'node scripts/dsh-rebrand.mjs' },
    }, null, 2))
    const result = runPackageMerge(shipped, live)
    expect(result.status).toBe(0)
    const merged = parseManifest(live)
    expect(merged.dependencies).toEqual({ a: '2.0.0', 'user-only': '9.9.9', b: '1.0.0' })
    expect(merged.devDependencies).toEqual({ vitest: '^4.0.0' })
    expect(merged.scripts).toEqual({ postinstall: 'node scripts/dsh-rebrand.mjs' })
    // Re-running a merged manifest is a no-op.
    const before = readFileSync(live, 'utf8')
    const second = runPackageMerge(shipped, live)
    expect(second.status).toBe(0)
    expect(readFileSync(live, 'utf8')).toBe(before)
  })

  it('aborts instead of clobbering an unparseable live manifest', () => {
    const shipped = fixture('broken-shipped.package.json', JSON.stringify({ dependencies: { 'shipped-dep': '1.0.0' } }))
    const live = fixture('broken-live.package.json', '{"dependencies": ')
    const before = readFileSync(live, 'utf8')
    const result = runPackageMerge(shipped, live)
    expect(result.status).toBe(1)
    expect(readFileSync(live, 'utf8')).toBe(before)
    expect(result.output).toContain('refusing to overwrite')
    expect(result.output).toContain('shipped-dep')
  })
})

describe('profile package.json dsh.profile.bundles union', () => {
  it('appends missing template bundles, keeps operator order and custom entries, and names them in the log', () => {
    const shipped = fixture('bundles-shipped.package.json', JSON.stringify({
      name: 'dsh-profile-web',
      dependencies: { 'dsh-enpoi-update-check': '0.2.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-enpoi-update-check', 'dsh-enpoi-new'] } },
    }, null, 2))
    const liveBefore = {
      name: 'dsh-profile-web',
      dependencies: { 'dsh-enpoi-update-check': '0.2.0', 'user-only': '1.0.0' },
      dsh: { profile: { bundles: ['custom-op-bundle', '@deepseek-ai/dsh-base'], other: 1 }, extra: true },
      scripts: { postinstall: 'node scripts/x.mjs' },
    }
    const live = fixture('bundles-live.package.json', JSON.stringify(liveBefore, null, 2))
    const result = runPackageMerge(shipped, live)
    expect(result.status).toBe(0)
    const merged = parseManifest(live) as ProfileManifest & { dsh?: { profile?: { bundles?: string[]; other?: number }; extra?: boolean } }
    // The operator's list order and custom entry are untouched; both missing
    // template entries are appended after the live list.
    expect(merged.dsh?.profile?.bundles).toEqual([
      'custom-op-bundle',
      '@deepseek-ai/dsh-base',
      'dsh-enpoi-update-check',
      'dsh-enpoi-new',
    ])
    expect(merged.dsh?.profile?.other).toBe(1)
    expect(merged.dsh?.extra).toBe(true)
    expect(merged.scripts).toEqual({ postinstall: 'node scripts/x.mjs' })
    // The merge log names what was added (the device defect was invisible).
    expect(result.output).toContain('2 bundle(s) added')
    expect(result.output).toContain('bundles:dsh-enpoi-update-check,dsh-enpoi-new')
    // Idempotent across repeated refreshes: no duplicates, byte-identical.
    const after = readFileSync(live, 'utf8')
    const second = runPackageMerge(shipped, live)
    expect(second.status).toBe(0)
    expect(readFileSync(live, 'utf8')).toBe(after)
    expect(second.output).toContain('already carries every shipped dependency and bundle')
  })

  it('adopts the template list when the live manifest has none', () => {
    const shipped = fixture('bundles-adopt-shipped.package.json', JSON.stringify({
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-enpoi-update-check'] } },
    }, null, 2))
    const live = fixture('bundles-adopt-live.package.json', JSON.stringify({
      name: 'dsh-profile-web',
      dependencies: { 'user-only': '1.0.0' },
    }, null, 2))
    const result = runPackageMerge(shipped, live)
    expect(result.status).toBe(0)
    const merged = parseManifest(live) as ProfileManifest & { dsh?: { profile?: { bundles?: string[] } } }
    expect(merged.dsh?.profile?.bundles).toEqual(['@deepseek-ai/dsh-base', 'dsh-enpoi-update-check'])
    expect(result.output).toContain('2 bundle(s) adopted')
    expect(result.output).toContain('bundles:adopted(2)')
    // Adoption is idempotent too.
    const after = readFileSync(live, 'utf8')
    const second = runPackageMerge(shipped, live)
    expect(second.status).toBe(0)
    expect(readFileSync(live, 'utf8')).toBe(after)
  })

  it('keeps an operator dsh object with other keys and does not duplicate adopted entries', () => {
    const shipped = fixture('bundles-merge-dsh-shipped.package.json', JSON.stringify({
      dsh: { profile: { bundles: ['dsh-enpoi-update-check'] } },
    }, null, 2))
    const live = fixture('bundles-merge-dsh-live.package.json', JSON.stringify({
      name: 'dsh-profile-web',
      dsh: { profile: { bundles: ['dsh-enpoi-update-check'] }, operatorNote: 'keep me' },
    }, null, 2))
    const result = runPackageMerge(shipped, live)
    // Already carries the shipped bundle: the live list stays as-is.
    expect(result.status).toBe(0)
    const merged = JSON.parse(readFileSync(live, 'utf8')) as { dsh: { profile: { bundles: string[] }; operatorNote: string } }
    expect(merged.dsh.profile.bundles).toEqual(['dsh-enpoi-update-check'])
    expect(merged.dsh.operatorNote).toBe('keep me')
    // A second run is a no-op.
    const after = readFileSync(live, 'utf8')
    const second = runPackageMerge(shipped, live)
    expect(second.status).toBe(0)
    expect(readFileSync(live, 'utf8')).toBe(after)
    expect(second.output).toContain('already carries every shipped dependency and bundle')
  })

  it('never clobbers a live bundles value that is not an array, and reports it', () => {
    const shipped = fixture('bundles-bad-shipped.package.json', JSON.stringify({
      dependencies: { 'shipped-dep': '1.0.0' },
      dsh: { profile: { bundles: ['dsh-enpoi-update-check'] } },
    }, null, 2))
    const live = fixture('bundles-bad-live.package.json', JSON.stringify({
      name: 'dsh-profile-web',
      dsh: { profile: { bundles: 'operator-owned' } },
    }, null, 2))
    const result = runPackageMerge(shipped, live)
    expect(result.status).toBe(0)
    const merged = parseManifest(live) as ProfileManifest & { dsh?: { profile?: { bundles?: unknown } } }
    expect(merged.dsh?.profile?.bundles).toBe('operator-owned')
    expect(merged.dependencies?.['shipped-dep']).toBe('1.0.0')
    // The gap is reported even though nothing else changed.
    expect(result.output).toContain('bundles:kept (live dsh.profile.bundles is not an array)')
  })
})

describe('profile patchedDependencies union', () => {
  const SHIPPED_WORKSPACE = `packages:
  - .

nodeLinker: hoisted

autoInstallPeers: false

allowBuilds:
  esbuild: true

patchedDependencies:
  dsh-compressor@0.1.0: patches/dsh-compressor@0.1.0.patch
  dsh-fast@0.2.14: patches/dsh-fast@0.2.14.patch
`

  it('adds the shipped declaration to an old workspace that has none', () => {
    const shipped = fixture('shipped.pnpm-workspace.yaml', SHIPPED_WORKSPACE)
    const liveBefore = `packages:
  - .

nodeLinker: hoisted

autoInstallPeers: false

allowBuilds:
  node-pty: true
`
    const live = fixture('live-old.pnpm-workspace.yaml', liveBefore)
    const result = runPatchedDependenciesMerge(shipped, live)
    expect(result.status).toBe(0)
    const merged = readFileSync(live, 'utf8')
    // Everything outside the appended block is byte-identical; no duplicate keys.
    expect(merged.startsWith(liveBefore)).toBe(true)
    expect(merged).toContain('patchedDependencies:\n  dsh-compressor@0.1.0: patches/dsh-compressor@0.1.0.patch\n  dsh-fast@0.2.14: patches/dsh-fast@0.2.14.patch')
    expect(merged.match(/dsh-compressor@0\.1\.0:/g)).toHaveLength(1)
    expect(result.output).toContain('added 2 patchedDependencies entries')
    // Idempotent: a second merge is a no-op and the file stays byte-identical.
    const after = readFileSync(live, 'utf8')
    const second = runPatchedDependenciesMerge(shipped, live)
    expect(second.status).toBe(0)
    expect(readFileSync(live, 'utf8')).toBe(after)
  })

  it('keeps user-only entries and lets shipped values win conflicts', () => {
    const shipped = fixture('shipped2.pnpm-workspace.yaml', SHIPPED_WORKSPACE)
    const liveBefore = `packages:
  - .

patchedDependencies:
  user-patch@1.0.0: patches/user.patch
  dsh-fast@0.2.14: patches/OLD-fast.patch

onlyBuiltDependencies:
  - esbuild
`
    const live = fixture('live2.pnpm-workspace.yaml', liveBefore)
    const result = runPatchedDependenciesMerge(shipped, live)
    expect(result.status).toBe(0)
    const merged = readFileSync(live, 'utf8')
    expect(merged).toContain('user-patch@1.0.0: patches/user.patch')
    expect(merged).toContain('dsh-fast@0.2.14: patches/dsh-fast@0.2.14.patch')
    expect(merged).not.toContain('OLD-fast.patch')
    expect(merged).toContain('dsh-compressor@0.1.0: patches/dsh-compressor@0.1.0.patch')
    // The block after the mapping is untouched.
    expect(merged).toContain('onlyBuiltDependencies:\n  - esbuild')
    expect(result.output).toContain('1 added, 1 updated, 1 user-only kept')
  })

  it('is a no-op when the live workspace already carries every shipped entry', () => {
    const shipped = fixture('shipped3.pnpm-workspace.yaml', SHIPPED_WORKSPACE)
    const live = fixture('live3.pnpm-workspace.yaml', SHIPPED_WORKSPACE)
    const before = readFileSync(live, 'utf8')
    const result = runPatchedDependenciesMerge(shipped, live)
    expect(result.status).toBe(0)
    expect(readFileSync(live, 'utf8')).toBe(before)
    expect(result.output).toContain('already carries every shipped patchedDependencies entry')
  })

  it('a patchedDependencies-only merge forces the profile install', () => {
    const home = mkdtempSync(join(root, 'profile-install-'))
    const profileDir = join(home, 'profiles', 'web')
    mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
    const manifest = '{"name":"dsh-profile-web"}'
    const lock = "lockfileVersion: '9.0'\n"
    const workspace = 'packages:\n  - .\n\npatchedDependencies:\n  dsh-fast@0.2.14: patches/dsh-fast@0.2.14.patch\n'
    writeFileSync(join(profileDir, 'package.json'), manifest)
    writeFileSync(join(profileDir, 'pnpm-lock.yaml'), lock)
    writeFileSync(join(profileDir, 'pnpm-workspace.yaml'), workspace)
    // The recorded hash is what the installer must recompute over the same
    // inputs; this fixture pins the workspace file as one of them.
    writeFileSync(join(profileDir, '.pnpm-deps.hash'), `${createHash('sha256').update(manifest + lock + workspace).digest('hex')}\n`)
    const marker = join(home, 'pnpm-ran')
    const fakePnpm = join(home, 'pnpm')
    writeFileSync(fakePnpm, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`)
    chmodSync(fakePnpm, 0o755)
    const run = () => spawnSync('bash', ['-c', [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'VERBOSE=1',
      `LOG_FILE='${join(home, 'install.log')}'`,
      `DSH_HOME='${home}'`,
      'PROFILE=web',
      'PROFILE_SOURCE=https://profile.invalid/web',
      `PNPM='${fakePnpm}'`,
      'profile_install',
    ].join('\n')], { env: { ...process.env, INSTALL_SH: installSh }, encoding: 'utf8' })
    try {
      const untouched = run()
      expect(untouched.status).toBe(0)
      expect(existsSync(marker)).toBe(false)
      writeFileSync(join(profileDir, 'pnpm-workspace.yaml'), `${workspace}  '@linxin666/dsh-client-ui-skin-center@0.3.21': patches/@linxin666__dsh-client-ui-skin-center@0.3.21.patch\n`)
      const merged = run()
      expect(merged.status).toBe(0)
      expect(existsSync(marker)).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})


describe('profile workspace packages union', () => {
  const SHIPPED = `packages:
  - .
  - packages/*

nodeLinker: hoisted
`

  it('adds the shipped packages glob to a live workspace that lost it', () => {
    const shipped = fixture('shipped-pkgs.pnpm-workspace.yaml', SHIPPED)
    const live = fixture('live-pkgs.pnpm-workspace.yaml', `packages:
  - .

nodeLinker: hoisted

onlyBuiltDependencies:
  - esbuild
`)
    const result = runEnsurePackagesMerge(shipped, live)
    expect(result.status).toBe(0)
    const merged = readFileSync(live, 'utf8')
    // The missing glob is added under `packages:`; everything else is untouched.
    expect(merged).toContain('packages:\n  - .\n  - packages/*')
    expect(merged).toContain('onlyBuiltDependencies:\n  - esbuild')
    expect(result.output).toContain('added packages glob: packages/*')
    // Idempotent.
    const after = readFileSync(live, 'utf8')
    const second = runEnsurePackagesMerge(shipped, live)
    expect(second.status).toBe(0)
    expect(readFileSync(live, 'utf8')).toBe(after)
  })

  it('keeps user-only globs and does not duplicate a present glob', () => {
    const shipped = fixture('shipped-pkgs2.pnpm-workspace.yaml', SHIPPED)
    const liveBefore = `packages:
  - .
  - packages/*
  - local-tools/*
`
    const live = fixture('live-pkgs2.pnpm-workspace.yaml', liveBefore)
    const result = runEnsurePackagesMerge(shipped, live)
    expect(result.status).toBe(0)
    expect(readFileSync(live, 'utf8')).toBe(liveBefore)
    expect(result.output).not.toContain('added packages')
  })
})

describe('peer CLI distribution', () => {
  const peerScript = join(repoRoot, 'scripts', 'dsh-peer.mjs')

  it('ships a self-contained caller-side script with every command', () => {
    const peer = readFileSync(peerScript, 'utf8')
    expect(peer.startsWith('#!/usr/bin/env node\n')).toBe(true)
    const imports = [...peer.matchAll(/^import .* from '([^']+)'/gmu)].map(match => match[1] ?? '')
    expect(imports.length).toBeGreaterThan(0)
    expect(imports.every(specifier => specifier.startsWith('node:'))).toBe(true)
    for (const command of ['handshake', 'status', 'list', 'ask', 'follow', 'asks', 'answer', 'cancel']) {
      expect(peer).toContain(`${command}: command`)
    }
  })

  it('install seeds dsh-peer and update refreshes it, honoring the recorded bin dir', () => {
    const install = readFileSync(installSh, 'utf8')
    const doInstall = /do_install\(\) \{[\s\S]*?\n\}/.exec(install)?.[0]
    const doUpdate = /do_update\(\) \{[\s\S]*?\n\}/.exec(install)?.[0]
    expect(doInstall).toBeDefined()
    expect(doUpdate).toBeDefined()
    // Install seeds it; both update paths (full and already-current) refresh it.
    expect(doInstall!.match(/write_peer_cli/g) ?? []).toHaveLength(1)
    expect(doInstall).toMatch(/write_peer_cli \|\| warn/)
    expect(doUpdate!.match(/write_peer_cli/g) ?? []).toHaveLength(2)
    // The recorded binDir resolution comes first, exactly like the shim.
    const binResolve = doUpdate!.indexOf('recorded_bin="$(json_field "$state" binDir)"')
    expect(doUpdate).toContain('"$BIN_DIR_EXPLICIT" = 0')
    expect(binResolve).toBeGreaterThanOrEqual(0)
    expect(doUpdate!.indexOf('write_peer_cli')).toBeGreaterThan(binResolve)
    // The seeder writes into the resolved BIN_DIR from the harness tree and is fail-soft.
    const fn = /write_peer_cli\(\) \{[\s\S]*?\n\}/.exec(install)?.[0]
    expect(fn).toBeDefined()
    expect(fn).toContain('scripts/dsh-peer.mjs')
    expect(fn).toContain('"$BIN_DIR/dsh-peer"')
    expect(fn).toContain('chmod 755')
    expect(fn).not.toMatch(/\bdie\b/)
  })

  it('seeds the script with mode 755 and fails soft when the source is absent', () => {
    const harness = join(root, 'peer-harness')
    const bin = join(root, 'peer-bin')
    mkdirSync(join(harness, 'scripts'), { recursive: true })
    writeFileSync(join(harness, 'scripts', 'dsh-peer.mjs'), '#!/usr/bin/env node\nconsole.log("peer")\n')
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'HARNESS="$HARNESS_VALUE"',
      'BIN_DIR="$BIN_VALUE"',
      'write_peer_cli',
      'printf "RC=%s\\n" "$?"',
    ].join('\n')
    const seeded = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, HARNESS_VALUE: harness, BIN_VALUE: bin },
      encoding: 'utf8',
    })
    expect(seeded.status).toBe(0)
    const target = join(bin, 'dsh-peer')
    expect(readFileSync(target, 'utf8')).toBe('#!/usr/bin/env node\nconsole.log("peer")\n')
    expect(statSync(target).mode & 0o777).toBe(0o755)
    // A harness tree without the script is a warning at the call site, not a failure.
    const missing = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, HARNESS_VALUE: join(root, 'peer-harness-empty'), BIN_VALUE: join(root, 'peer-bin-empty') },
      encoding: 'utf8',
    })
    expect(missing.status).toBe(0)
    expect(`${missing.stdout}${missing.stderr}`).toContain('RC=1')
    expect(existsSync(join(root, 'peer-bin-empty', 'dsh-peer'))).toBe(false)
  })

  it('fish ds.fish carries a peer function delegating to the installed CLI', () => {
    const fish = readFileSync(join(repoRoot, 'profile/web/fish/ds.fish'), 'utf8')
    const block = /case "peer"[\s\S]*?case "/.exec(fish)?.[0] ?? ''
    expect(block).toContain('command -v dsh-peer')
    expect(block).toContain('$bin_dir/dsh-peer')
    expect(block).toContain('$HOME/.local/bin/dsh-peer')
    expect(block).toMatch(/command \$peer_bin \$subargs/)
    expect(block).toContain('re-run the installer')
  })
})

describe('fish function refresh', () => {
  function runSeedProfileHome(stage: string, home: string): { status: number; output: string } {
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'VERBOSE=1',
      'DSH_HOME="$HOME/.dsh"',
      'PROFILE_DIR="$DSH_HOME/profiles/web"',
      'seed_profile_home "$STAGE" 2>&1',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: {
        ...process.env,
        INSTALL_SH: installSh,
        STAGE: stage,
        HOME: home,
        XDG_CONFIG_HOME: join(home, '.config'),
      },
      encoding: 'utf8',
    })
    return { status: result.status ?? -1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
  }

  function fishStage(name: string, fn: string, completion: string): string {
    const dir = join(root, name)
    mkdirSync(join(dir, 'fish', 'completions'), { recursive: true })
    writeFileSync(join(dir, 'fish', 'ds.fish'), fn)
    writeFileSync(join(dir, 'fish', 'completions', 'ds.fish'), completion)
    return dir
  }

  function fishHome(): { home: string; fn: string; comp: string } {
    const home = mkdtempSync(join(root, 'fish-home-'))
    const fish = join(home, '.config', 'fish')
    mkdirSync(fish, { recursive: true })
    return { home, fn: join(fish, 'functions', 'ds.fish'), comp: join(fish, 'completions', 'ds.fish') }
  }

  it('seeds both files and records the shipped hash on a fresh install', () => {
    const { home, fn, comp } = fishHome()
    const result = runSeedProfileHome(fishStage('seed-stage', 'function ds-v1\nend\n', 'complete -c ds -a v1\n'), home)
    expect(result.status).toBe(0)
    expect(readFileSync(fn, 'utf8')).toBe('function ds-v1\nend\n')
    expect(readFileSync(comp, 'utf8')).toBe('complete -c ds -a v1\n')
    expect(result.output).toContain('seeded')
    for (const target of [fn, comp]) {
      const record = readFileSync(`${target}.dsh-seeded`, 'utf8').trim().split('\n')
      expect(record).toHaveLength(2)
      expect(record[0]).toMatch(/^[0-9a-f]{64}$/)
      expect(record[1]).toBe(record[0])
    }
  })

  it('refreshes an untouched seeded copy on the next install/update', () => {
    const { home, fn, comp } = fishHome()
    runSeedProfileHome(fishStage('refresh-stage-v1', 'function ds-v1\nend\n', 'complete -c ds -a v1\n'), home)
    const result = runSeedProfileHome(fishStage('refresh-stage-v2', 'function ds-v2\nend\n', 'complete -c ds -a v2\n'), home)
    expect(result.status).toBe(0)
    expect(readFileSync(fn, 'utf8')).toBe('function ds-v2\nend\n')
    expect(readFileSync(comp, 'utf8')).toBe('complete -c ds -a v2\n')
    expect(result.output).toContain('refreshed')
    // The record now points at the refreshed shipped copy.
    const record = readFileSync(`${fn}.dsh-seeded`, 'utf8').trim().split('\n')
    expect(record[0]).toBe(record[1])
  })

  it('keeps a locally edited copy, parks the shipped update beside it, and warns once', () => {
    const { home, fn, comp } = fishHome()
    runSeedProfileHome(fishStage('drift-stage-v1', 'function ds-v1\nend\n', 'complete -c ds -a v1\n'), home)
    writeFileSync(fn, 'function ds-local\nend\n')
    const drift = runSeedProfileHome(fishStage('drift-stage-v2', 'function ds-v2\nend\n', 'complete -c ds -a v2\n'), home)
    expect(drift.status).toBe(0)
    // The local edit is preserved byte-identical, the shipped update is parked
    // beside it, and the notice names the profile tree copy.
    expect(readFileSync(fn, 'utf8')).toBe('function ds-local\nend\n')
    expect(drift.output).toContain('local edits')
    expect(drift.output).toContain(join(home, '.dsh', 'profiles', 'web', 'fish', 'ds.fish'))
    const backups = readdirSync(dirname(fn)).filter(name => name.startsWith('ds.fish.dsh-shipped-'))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(dirname(fn), backups[0]!), 'utf8')).toBe('function ds-v2\nend\n')
    // The untouched completions file refreshes alongside the kept function.
    expect(readFileSync(comp, 'utf8')).toBe('complete -c ds -a v2\n')
    // The same local edit against the same shipped copy does not warn again.
    const again = runSeedProfileHome(fishStage('drift-stage-v2', 'function ds-v2\nend\n', 'complete -c ds -a v2\n'), home)
    expect(again.output).not.toContain('local edits')
  })

  it('routes both fish files through the refresh helper on the install and update paths', () => {
    const install = readFileSync(installSh, 'utf8')
    const seedProfileHome = /seed_profile_home\(\) \{[\s\S]*?\n\}/.exec(install)?.[0]
    expect(seedProfileHome).toBeDefined()
    expect(seedProfileHome!.match(/refresh_seeded_fish/g) ?? []).toHaveLength(2)
    expect(seedProfileHome!).toContain('"$stage/fish/ds.fish"')
    expect(seedProfileHome!).toContain('"$stage/fish/completions/ds.fish"')
    // Install, the already-current update path, and the full update path all
    // reach seed_profile_home through prepare_profile.
    expect(/do_install\(\) \{[\s\S]*?\n\}/.exec(install)?.[0]).toMatch(/prepare_profile/)
    const doUpdate = /do_update\(\) \{[\s\S]*?\n\}/.exec(install)?.[0]
    expect(doUpdate!.match(/prepare_profile/g) ?? []).toHaveLength(2)
  })
})

describe('download resilience', () => {
  it('resumes partial prebuilt downloads and aborts stalled transfers', () => {
    const install = readFileSync(installSh, 'utf8')
    const window = /Downloading prebuilt harness[\s\S]{0,700}/.exec(install)?.[0] ?? ''
    expect(window).toContain('-C -')
    expect(window).toContain('--speed-time 60')
    expect(window).toContain('--retry-all-errors')
    // A killed attempt keeps its partial so the next run resumes it.
    expect(install).not.toContain('rm -f "$asset_file.download"')
    // The stall-aware options also guard the source-archive fetch.
    expect(install).toMatch(/Downloading release archive"[\s\S]{0,200}--speed-time 60/)
  })

  it('wires the parallel chunk engine with chunk preservation and checksum gating', () => {
    const install = readFileSync(installSh, 'utf8')
    expect(install).toContain('resolve_fast_downloader')
    expect(install).toContain('write_fast_downloader')
    // Parallel engine runs before single-stream curl fallback
    const prebuiltBlock = /stage_prebuilt\(\) \{[\s\S]*?\n\}/.exec(install)?.[0] ?? ''
    expect(prebuiltBlock).toContain('Fetching prebuilt release ($OS-$ARCH, parallel)')
    expect(prebuiltBlock).toContain('resolve_fast_downloader')
    // User abort exits 130 cleanly with chunks preserved rather than falling back to source build
    expect(prebuiltBlock).toContain('exit 130')
    // Falls back to single-stream curl on Range refusal
    expect(prebuiltBlock).toContain('falling back to single-stream curl')
  })

  it('drops the failed parallel attempt\'s progress state before the curl fallback', () => {
    const install = readFileSync(installSh, 'utf8')
    const fallback = /if \[ "\$dl_ok" = 0 \]; then[\s\S]{0,800}?curl -fsSL/.exec(install)?.[0] ?? ''
    expect(fallback).toContain('rm -f "$asset_file.progress"')
    expect(fallback).toContain('rm -rf "$asset_file.chunks"')
  })
})

/**
 * The release/versioning scheme: one GitHub Release per build, tagged
 * `v<package version>.<N>` where N is one more than the existing
 * `v<base>.*` release count, holding exactly the three
 * platform tarballs plus their `.sha256` sidecars and a `SHA256SUMS` manifest.
 * Asset names carry the release tag and never a commit SHA; the installer
 * resolves the newest published release and accepts the tree's base version.
 */
describe('release-based prebuilt resolution', () => {
  const workflow = [
    readFileSync(join(repoRoot, '.github', 'workflows', 'harness-release.yml'), 'utf8'),
    readFileSync(join(repoRoot, '.github', 'workflows', 'harness-release-build.yml'), 'utf8'),
  ].join('\n')

  it('names releases and assets with the version, never a commit SHA', () => {
    const install = readFileSync(installSh, 'utf8')
    // Installer: release tag -> version -> SHA-free asset.
    expect(install).toContain('tag="$(latest_release_tag)"')
    expect(install).toContain('version="${tag#v}"')
    expect(install).toContain('asset="dsh-harness-$version-$OS-$ARCH.tar.gz"')
    expect(install).toContain('url="$DSH_GITHUB_URL/releases/download/$tag/$asset"')
    expect(install).not.toMatch(/dsh-harness-\$version-\$TARGET_COMMIT/)
    expect(install).not.toMatch(/asset="[^"]*\$TARGET_COMMIT/)
    expect(install).not.toMatch(/releases\/download\/v\$version/)

    // Workflow: release version = package version + highest existing release
    // number + 1 (drafts included, never a count); a commit that already has a
    // release reuses its exact tag.
    // The choice itself is unit-tested in scripts/ci/release-candidate.spec.ts.
    expect(workflow).toContain('node scripts/ci/release-candidate.mjs choose-version')
    expect(workflow).toContain('--base "$BASE" --commit "$GITHUB_SHA"')
    expect(workflow).toContain('--releases "$RUNNER_TEMP/releases.json" --tags "$RUNNER_TEMP/tags.txt"')
    expect(workflow).toContain('ASSET="dsh-harness-$VERSION-${{ matrix.os }}-${{ matrix.arch }}.tar.gz"')
    expect(workflow).not.toMatch(/ASSET=.*COMMIT/)
    expect(workflow).not.toMatch(/TOP=.*COMMIT/)
  })

  it('smoke-boots the pruned stage and packs exactly that tree', () => {
    // Staging and pruning run before the smoke, so the boot gate covers the
    // bytes the tarball ships; the prune categories themselves are pinned by
    // scripts/prune-release-tree.spec.ts.
    expect(workflow).toContain('bash "$GITHUB_WORKSPACE/scripts/prune-release-tree.sh" "$STAGE/$TOP"')
    expect(workflow).toContain('ROOT="${{ steps.stage.outputs.tree }}"')
    expect(workflow).toContain('--import "$GITHUB_WORKSPACE/apps/cli/tests/fixtures/web-browser-open/register.mjs"')
    expect(workflow).toContain('tar -czf "$ASSET" -C "$STAGE" "$TOP"')
    // A no-op or partial prune must fail the release, not ship the weight.
    expect(workflow).toContain('test ! -e "$STAGE/$TOP/.agents/notes"')
    expect(workflow).toContain("test -z \"$(find \"$STAGE/$TOP\" -name '*.map' -print -quit)\"")
  })

  it('publishes exactly one release per commit through a draft that only publish flips', () => {
    // One trigger branch: stable and beta are pushed with the same commit, so
    // the stable run is the single build and beta resolves the same stream.
    expect(workflow).toMatch(/push:\n\s+branches:\n\s+- stable\n/)
    expect(workflow).not.toMatch(/branches:\n\s+- stable\n\s+- beta/)
    // Duplicate suppression runs before any build starts, and only a complete
    // new-style release (SHA256SUMS present) suppresses the run.
    expect(workflow).toContain('if [ "$CHOOSE_ACTION" = "skip" ]; then')
    expect(workflow).toContain("needs.prepare.outputs.skip != 'true'")
    const chooser = readFileSync(join(dirname(installSh), 'ci', 'release-candidate.mjs'), 'utf8')
    expect(chooser).toContain("'SHA256SUMS'")
    // Draft until every platform (the matrix) landed; publish owns SHA256SUMS.
    expect(workflow).toContain('gh release create "$TAG" --draft')
    expect(workflow).toContain('gh release edit "$TAG" --draft=false')
    expect(workflow).toContain("gh release download \"$TAG\" --pattern '*.sha256'")
    expect(workflow).toContain('SHA256SUMS')
    // The installer skips drafts twice over: /releases/latest excludes them.
    expect(readFileSync(installSh, 'utf8')).toContain('/releases/latest')
  })

  it('accepts both the release version and its base in the staged-version check', () => {
    const install = readFileSync(installSh, 'utf8')
    expect(install).toContain('base="$(release_base_version "$version")"')
    expect(install).toContain('if [ "$staged_version" != "$version" ] && [ "$staged_version" != "$base" ]; then')
  })

  it('derives the tree base version from the release tag', () => {
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'printf "A=%s\\n" "$(release_base_version 0.1.7-enpoi.2.42)"',
      'printf "B=%s\\n" "$(release_base_version 0.2.0.42)"',
      'printf "C=%s\\n" "$(release_base_version 1.2.3-rc.4)"',
      'printf "D=%s\\n" "$(release_base_version 1.2.3)"',
      'printf "E=%s\\n" "$(release_base_version 42)"',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh },
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('A=0.1.7-enpoi.2')
    // A standard (hyphen-free) versioning scheme strips the run number too:
    // this was the P0 regression that forced a source build for 0.2.0.42.
    expect(result.stdout).toContain('B=0.2.0')
    // A numeric prerelease tail strips one component; the staged check also
    // accepts the tag's own version, so a base ending in a number still passes.
    expect(result.stdout).toContain('C=1.2.3-rc')
    // A base-shaped input strips its last numeric segment; the staged check's
    // equality clause covers the real release-tag case either way.
    expect(result.stdout).toContain('D=1.2')
    expect(result.stdout).toContain('E=42')
  })

  it('orders four-part versions by numeric segment (the 0.2.0.41/0.2.0.42 regression)', () => {
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'lt() { if ver_lt "$1" "$2"; then echo "lt"; else echo "ge"; fi }',
      'printf "A=%s\n" "$(lt 0.2.0.41 0.2.0.42)"',
      'printf "B=%s\n" "$(lt 0.2.0.42 0.2.0.41)"',
      'printf "C=%s\n" "$(lt 0.1.7-enpoi.2.9 0.1.7-enpoi.2.10)"',
      'printf "D=%s\n" "$(lt 0.2.0 0.2.0.42)"',
      'printf "E=%s\n" "$(lt 1.2.3-rc.2 1.2.3-rc.10)"',
      'printf "F=%s\n" "$(lt 1.2.3-rc.1 1.2.3)"',
      'printf "G=%s\n" "$(lt 1.2.3 1.2.3)"',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh },
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('A=lt')
    expect(result.stdout).toContain('B=ge')
    expect(result.stdout).toContain('C=lt')
    expect(result.stdout).toContain('D=lt')
    expect(result.stdout).toContain('E=lt')
    expect(result.stdout).toContain('F=lt')
    expect(result.stdout).toContain('G=ge')
  })

  it('compares the update no-op against the newest published release, not the channel head', () => {
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'DSH_RELEASE_TAG=v0.1.7-enpoi.2.112',
      // The head is ahead of the release; it must not change the no-op answer.
      'TARGET_COMMIT=eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      'printf "A=%s\n" "$(latest_release_is_installed 0.1.7-enpoi.2.112)"',
      'printf "B=[%s]\n" "$(latest_release_is_installed 0.1.7-enpoi.2.109)"',
      'printf "C=%s\n" "$(prepare_target_probe)"',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh },
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('A=v0.1.7-enpoi.2.112')
    expect(result.stdout).toContain('B=[]')
    expect(result.stdout).toContain('C=0.1.7-enpoi.2.112')
  })

  it('stages the newest release, verifies it, and accepts the tree base version', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-release-'))
    try {
      const prefix = join(dir, 'prefix')
      const tarball = join(dir, 'asset.tar.gz')
      const releaseVersion = '0.1.7-enpoi.2.42'
      const treeTop = join(dir, 'stage-tree', `dsh-harness-${releaseVersion}`)
      mkdirSync(treeTop, { recursive: true })
      writeFileSync(join(treeTop, 'package.json'), JSON.stringify({ name: 'dsh-harness', version: '0.1.7-enpoi.2' }))
      writeFileSync(join(treeTop, 'MARKER'), 'prebuilt\n')
      expect(spawnSync('tar', ['-czf', tarball, '-C', join(dir, 'stage-tree'), `dsh-harness-${releaseVersion}`]).status).toBe(0)
      const sha = createHash('sha256').update(readFileSync(tarball)).digest('hex')
      const shaFile = join(dir, 'asset.sha256')
      writeFileSync(shaFile, `${sha}  dsh-harness-${releaseVersion}-linux-x64.tar.gz\n`)

      // Stub curl serves the /releases/latest redirect, the probe headers, the
      // tarball, and the sidecar; stub git resolves the release tag's commit.
      const bin = join(dir, 'bin')
      mkdirSync(bin)
      writeFileSync(join(bin, 'curl'), `#!/bin/sh
out=""; url=""; want_redirect=0; want_headers=0
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2;;
    -w) case "$2" in *redirect_url*) want_redirect=1;; esac; shift 2;;
    -D) [ "$2" = "-" ] && want_headers=1; shift 2;;
    -C|--retry|--retry-delay|--connect-timeout|--speed-limit|--speed-time|--max-time|--range) shift 2;;
    -*) shift;;
    *) url="$1"; shift;;
  esac
done
case "$url" in
  */releases/latest)
    [ "$want_redirect" = 1 ] && printf '%s\\n' "$FAKE_RELEASE_URL"
    exit 0;;
  *.sha256) cp "$FAKE_SHA_FILE" "$out"; exit 0;;
  *.tar.gz)
    if [ "$want_headers" = 1 ]; then printf 'content-range: bytes 0-0/1\\n%s' "\${FAKE_PROBE_STATUS:-200}"; exit 0; fi
    cp "$FAKE_TARBALL" "$out"; exit 0;;
esac
exit 1
`, { mode: 0o755 })
      writeFileSync(join(bin, 'git'), `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    refs/heads/*) exit 0;;
    refs/tags/*)
      printf '%s\\t%s\\n' "2222222222222222222222222222222222222222" "$arg"
      exit 0;;
  esac
done
exit 0
`, { mode: 0o755 })

      const script = [
        'export DSH_INSTALL_LIB_ONLY=1',
        '. "$INSTALL_SH" 2>/dev/null',
        'NODE="$(command -v node)"',
        'PREFIX="$PREFIX_VALUE"',
        'OS=linux',
        'ARCH=x64',
        'CHANNEL=stable',
        'DSH_GITHUB_URL=https://github.com/example/repo',
        'LOG_FILE=/dev/null',
        'PATH="$STUB_BIN:$PATH"',
        'stage_prebuilt; rc=$?',
        'printf "RC=%s VERSION=%s PREBUILT=%s COMMIT=%s BASE=%s\\n" "$rc" "$VERSION" "$PREBUILT" "$RELEASE_COMMIT" "$(NODE="$NODE" read_version "$STAGED/package.json" 2>/dev/null || true)"',
      ].join('\n')
      const env = {
        ...process.env,
        INSTALL_SH: installSh,
        PREFIX_VALUE: prefix,
        STUB_BIN: bin,
        FAKE_RELEASE_URL: `https://github.com/example/repo/releases/tag/v${releaseVersion}`,
        FAKE_TARBALL: tarball,
        FAKE_SHA_FILE: shaFile,
        FAKE_PROBE_STATUS: '200',
      }
      const result = spawnSync('bash', ['-c', script], { env, encoding: 'utf8' })
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('RC=0')
      expect(result.stdout).toContain(`VERSION=${releaseVersion}`)
      expect(result.stdout).toContain('PREBUILT=1')
      // The recorded commit is the release tag's own commit.
      expect(result.stdout).toContain('COMMIT=2222222222222222222222222222222222222222')
      // The tree keeps the base version and the check accepted it.
      expect(result.stdout).toContain('BASE=0.1.7-enpoi.2')
      // The verified tarball and sidecar stay cached under the release name.
      expect(existsSync(join(prefix, 'harness', '.cache', `dsh-harness-${releaseVersion}-linux-x64.tar.gz`))).toBe(true)
      expect(existsSync(join(prefix, 'harness', '.cache', `dsh-harness-${releaseVersion}-linux-x64.tar.gz.sha256`))).toBe(true)

      // A release without this platform's asset reads as a normal fallback:
      // the 404 probe returns before any download, leaving no partial file.
      const fallbackPrefix = join(dir, 'prefix-missing-asset')
      const missing = spawnSync('bash', ['-c', script], {
        env: { ...env, PREFIX_VALUE: fallbackPrefix, FAKE_PROBE_STATUS: '404' },
        encoding: 'utf8',
      })
      expect(missing.status).toBe(0)
      expect(missing.stdout).toContain('RC=1')
      expect(missing.stdout).toContain('PREBUILT=0')
      expect(existsSync(join(fallbackPrefix, 'harness', '.cache', `dsh-harness-${releaseVersion}-linux-x64.tar.gz.download`))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('leaves neither the top .progress nor the .chunks dir when the parallel engine falls back', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-release-fallback-'))
    try {
      const prefix = join(dir, 'prefix')
      const tarball = join(dir, 'asset.tar.gz')
      const releaseVersion = '0.1.7-enpoi.2.43'
      const treeTop = join(dir, 'stage-tree', `dsh-harness-${releaseVersion}`)
      mkdirSync(treeTop, { recursive: true })
      writeFileSync(join(treeTop, 'package.json'), JSON.stringify({ name: 'dsh-harness', version: '0.1.7-enpoi.2' }))
      expect(spawnSync('tar', ['-czf', tarball, '-C', join(dir, 'stage-tree'), `dsh-harness-${releaseVersion}`]).status).toBe(0)
      const sha = createHash('sha256').update(readFileSync(tarball)).digest('hex')
      const shaFile = join(dir, 'asset.sha256')
      writeFileSync(shaFile, `${sha}  dsh-harness-${releaseVersion}-linux-x64.tar.gz\n`)

      const bin = join(dir, 'bin')
      mkdirSync(bin)
      writeFileSync(join(bin, 'curl'), `#!/bin/sh
out=""; url=""; want_redirect=0; want_headers=0
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2;;
    -w) case "$2" in *redirect_url*) want_redirect=1;; esac; shift 2;;
    -D) [ "$2" = "-" ] && want_headers=1; shift 2;;
    -C|--retry|--retry-delay|--connect-timeout|--speed-limit|--speed-time|--max-time|--range) shift 2;;
    -*) shift;;
    *) url="$1"; shift;;
  esac
done
case "$url" in
  */releases/latest)
    [ "$want_redirect" = 1 ] && printf '%s\\n' "$FAKE_RELEASE_URL"
    exit 0;;
  *.sha256) cp "$FAKE_SHA_FILE" "$out"; exit 0;;
  *.tar.gz)
    if [ "$want_headers" = 1 ]; then printf 'content-range: bytes 0-0/1\\n200'; exit 0; fi
    cp "$FAKE_TARBALL" "$out"; exit 0;;
esac
exit 1
`, { mode: 0o755 })
      writeFileSync(join(bin, 'git'), `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    refs/tags/*)
      printf '%s\\t%s\\n' "3333333333333333333333333333333333333333" "$arg"
      exit 0;;
  esac
done
exit 0
`, { mode: 0o755 })

      // The parallel engine fails after creating both side channels (the top
      // .progress, and .chunks/ with its .progress, manifest, and parts), as
      // a real mid-download network failure does.
      const fakeDl = join(dir, 'fake-download.mjs')
      const dlLog = join(dir, 'fake-dl.log')
      writeFileSync(fakeDl, `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
const asset = process.argv[3]
appendFileSync(process.env.FAKE_DL_LOG, 'ran\\n')
mkdirSync(\`\${asset}.chunks\`, { recursive: true })
writeFileSync(\`\${asset}.chunks/.progress\`, 'stale\\n')
writeFileSync(\`\${asset}.chunks/manifest.json\`, '{}\\n')
writeFileSync(\`\${asset}.chunks/part-0\`, 'partial\\n')
writeFileSync(\`\${asset}.progress\`, 'stale-top\\n')
process.exit(1)
`)

      const script = [
        'export DSH_INSTALL_LIB_ONLY=1',
        '. "$INSTALL_SH" 2>/dev/null',
        'NODE="$(command -v node)"',
        'PREFIX="$PREFIX_VALUE"',
        'OS=linux',
        'ARCH=x64',
        'CHANNEL=stable',
        'DSH_GITHUB_URL=https://github.com/example/repo',
        'LOG_FILE=/dev/null',
        'PATH="$STUB_BIN:$PATH"',
        'resolve_fast_downloader() { printf "%s\\n" "$FAKE_DL"; }',
        'stage_prebuilt; rc=$?',
        'printf "RC=%s\\n" "$rc"',
      ].join('\n')
      const result = spawnSync('bash', ['-c', script], {
        env: {
          ...process.env,
          INSTALL_SH: installSh,
          PREFIX_VALUE: prefix,
          STUB_BIN: bin,
          FAKE_RELEASE_URL: `https://github.com/example/repo/releases/tag/v${releaseVersion}`,
          FAKE_TARBALL: tarball,
          FAKE_SHA_FILE: shaFile,
          FAKE_DL: fakeDl,
          FAKE_DL_LOG: dlLog,
        },
        encoding: 'utf8',
      })
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('RC=0')
      // The parallel rung ran (and failed) before the curl fallback delivered.
      expect(readFileSync(dlLog, 'utf8')).toContain('ran')
      const asset = join(prefix, 'harness', '.cache', `dsh-harness-${releaseVersion}-linux-x64.tar.gz`)
      expect(existsSync(asset)).toBe(true)
      expect(existsSync(`${asset}.progress`)).toBe(false)
      expect(existsSync(`${asset}.chunks`)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('tailnet peer exposure', () => {
  const GENERATED_UNIT = `# Generated by dsh service install; edits are overwritten only with --force.
[Unit]
Description=Enpoi Harness Web (dsh web)
After=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/node /opt/dsh/apps/cli/lib/bin.js web --foreground --host 127.0.0.1 --port 3080 --no-open --trusted-host 127.0.0.1:3080
Restart=always

[Install]
WantedBy=default.target
`

  const GENERATED_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <!-- Generated by dsh service install -->
  <key>Label</key><string>com.enpoi.dsh-web</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/node</string>
    <string>/opt/dsh/apps/cli/lib/bin.js</string>
    <string>web</string>
    <string>--foreground</string>
    <string>--host</string>
    <string>127.0.0.1</string>
    <string>--port</string>
    <string>3080</string>
    <string>--no-open</string>
  </array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
`

  /** A stub bin dir with the commands the Linux exposure path dispatches to. */
  function stubDirectory(): string {
    const bin = join(root, `tailnet-bin-${String(counter++)}`)
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'socat'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    writeFileSync(join(bin, 'hostname'), "#!/bin/sh\nprintf 'testhost\\n'\n", { mode: 0o755 })
    // No tailscale on the test host: the FQDN must come from the stub in the
    // one test that provides it, never from the machine running the suite.
    writeFileSync(join(bin, 'tailscale'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    writeFileSync(join(bin, 'systemctl'), [
      '#!/bin/sh',
      'printf \'%s\\n\' "$*" >> "$SYSTEMCTL_LOG"',
      'case "$*" in',
      '  *"cat "*) exit 0;;',
      '  *"is-active --quiet "*) exit 1;;',
      '  *) exit 0;;',
      'esac',
      '',
    ].join('\n'), { mode: 0o755 })
    return bin
  }

  function unitHome(unitContent: string): { home: string; unitPath: string } {
    const home = join(root, `tailnet-home-${String(counter++)}`)
    const dir = join(home, '.config', 'systemd', 'user')
    mkdirSync(dir, { recursive: true })
    const unitPath = join(dir, 'dsh-web.service')
    writeFileSync(unitPath, unitContent)
    return { home, unitPath }
  }

  function runExpose(home: string, stubBin: string, extraEnv: Record<string, string>): { status: number; output: string } {
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'VERBOSE=1',
      'OS=linux',
      'SERVICE_UNIT=dsh-web.service',
      'LOG_FILE=/dev/null',
      'PATH="$STUB_BIN:$PATH"',
      'ensure_tailnet_exposure 2>&1',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, HOME: home, STUB_BIN: stubBin, ...extraEnv },
      encoding: 'utf8',
    })
    return { status: result.status ?? -1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
  }

  it('derives the tailnet IPv4 from interface lines and honors DSH_TAILNET_IP', () => {
    const result = spawnSync('bash', ['-c', [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'printf "A=%s\\n" "$(printf "10.0.0.5\\n192.168.1.7\\n127.0.0.1\\n100.63.9.9\\n100.101.102.103/32\\n100.127.255.254\\n" | tailnet_ipv4_from_lines)"',
      'printf "B=%s\\n" "$(printf "100.64.0.0/10\\n100.128.0.1\\n" | tailnet_ipv4_from_lines)"',
    ].join('\n')], { env: { ...process.env, INSTALL_SH: installSh }, encoding: 'utf8' })
    expect(result.status).toBe(0)
    // 10/8, 192.168/16, 127/8, 100.63.* and 100.128.* are outside 100.64.0.0/10.
    expect(result.stdout).toContain('A=100.101.102.103')
    expect(result.stdout).toContain('B=100.64.0.0')
    expect(result.stdout).not.toContain('100.128.0.1')

    // The ip(8) interface list is the Linux source; the override always wins.
    const bin = stubDirectory()
    writeFileSync(join(bin, 'tailscale'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    writeFileSync(join(bin, 'ip'), [
      '#!/bin/sh',
      "printf '1: lo    inet 127.0.0.1/8 scope host lo\\n2: tailscale0    inet 100.101.102.103/32 scope global tailscale0\\n3: eth0    inet 192.168.1.7/24 scope global eth0\\n'",
      '',
    ].join('\n'), { mode: 0o755 })
    const derived = spawnSync('bash', ['-c', [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'OS=linux',
      'PATH="$STUB_BIN:$PATH"',
      'printf "IP=%s\\n" "$(tailnet_ipv4)"',
      'printf "OVERRIDE=%s\\n" "$(DSH_TAILNET_IP=100.90.10.20 tailnet_ipv4)"',
    ].join('\n')], { env: { ...process.env, INSTALL_SH: installSh, STUB_BIN: bin }, encoding: 'utf8' })
    expect(derived.status).toBe(0)
    expect(derived.stdout).toContain('IP=100.101.102.103')
    expect(derived.stdout).toContain('OVERRIDE=100.90.10.20')
  })

  it('adds the trusted hosts and the forwarder once; a re-run is a no-op', () => {
    const { home, unitPath } = unitHome(GENERATED_UNIT)
    const bin = stubDirectory()
    const env = { DSH_TAILNET_IP: '100.101.102.103', SYSTEMCTL_LOG: join(home, 'systemctl.log') }
    const first = runExpose(home, bin, env)
    expect(first.status).toBe(0)
    const afterFirst = readFileSync(unitPath, 'utf8')
    expect(afterFirst).toContain('--trusted-host 100.101.102.103:3080')
    expect(afterFirst).toContain('--trusted-host testhost:3080')
    // Operator flags and the CLI's own trusted host survive byte-for-byte.
    expect(afterFirst).toContain('--no-open')
    expect(afterFirst).toContain('--trusted-host 127.0.0.1:3080')
    expect(afterFirst.match(/--trusted-host 100\.101\.102\.103:3080/g)).toHaveLength(1)
    expect(afterFirst.match(/--trusted-host testhost:3080/g)).toHaveLength(1)
    // The bare host/IP flags let the shared Host/Origin fence see an authority
    // without an explicit port (the 2026-12 tailnet bypass fix).
    expect(afterFirst.match(/--trusted-host 100\.101\.102\.103(?!:)/g)).toHaveLength(1)
    expect(afterFirst.match(/--trusted-host testhost(?!:)/g)).toHaveLength(1)
    const forwarder = join(home, '.config', 'systemd', 'user', 'dsh-tailnet.service')
    const forwarderText = readFileSync(forwarder, 'utf8')
    expect(forwarderText).toContain('ExecStart=')
    expect(forwarderText).toContain('TCP-LISTEN:3080,bind=100.101.102.103,fork,reuseaddr TCP:127.0.0.1:3080')
    expect(forwarderText).toContain('Requires=dsh-web.service')
    expect(forwarderText).toContain('WantedBy=default.target')
    expect(first.output).toContain('added trusted hosts to dsh-web.service')
    expect(first.output).toContain('installed (dsh-tailnet.service)')
    expect(first.output).toContain('tailnet: 100.101.102.103:3080 -> 127.0.0.1:3080')
    const systemctl = readFileSync(env.SYSTEMCTL_LOG, 'utf8')
    expect(systemctl).toContain('--user enable dsh-tailnet.service')
    expect(systemctl).toContain('--user restart dsh-tailnet.service')

    const second = runExpose(home, bin, env)
    expect(second.status).toBe(0)
    const afterSecond = readFileSync(unitPath, 'utf8')
    expect(afterSecond).toBe(afterFirst)
    expect(afterSecond.match(/--trusted-host/g)).toHaveLength(5)
    expect(second.output).toContain('already trusts')
    expect(second.output).toContain('already current (dsh-tailnet.service)')
    expect(readFileSync(forwarder, 'utf8')).toBe(forwarderText)
    expect(forwarderText.match(/TCP-LISTEN:3080/g)).toHaveLength(1)
  })

  it('claims the tailnet HTTPS port and trusts its MagicDNS FQDN', () => {
    const { home, unitPath } = unitHome(GENERATED_UNIT)
    const bin = stubDirectory()
    const tailscaleLog = join(home, 'tailscale.log')
    writeFileSync(join(bin, 'tailscale'), [
      '#!/bin/sh',
      'printf \'%s\\n\' "$*" >> "$TAILSCALE_LOG"',
      'case "$*" in',
      '  "ip -4") printf \'100.101.102.103\\n\';;',
      '  "status --json") printf \'{"Self":{"DNSName":"testhost.tail1234.ts.net."}}\\n\';;',
      'esac',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 })
    const result = runExpose(home, bin, {
      SYSTEMCTL_LOG: join(home, 'systemctl.log'),
      TAILSCALE_LOG: tailscaleLog,
      DSH_TAILNET_PORT: '9443',
    })
    expect(result.status).toBe(0)
    const unitText = readFileSync(unitPath, 'utf8')
    expect(unitText).toContain('--trusted-host 100.101.102.103:3080')
    expect(unitText).toContain('--trusted-host testhost.tail1234.ts.net:9443')
    const forwarder = readFileSync(join(home, '.config', 'systemd', 'user', 'dsh-tailnet.service'), 'utf8')
    // The claim re-takes our own or an unmapped port on every start and
    // tolerates a missing or logged-out tailscale: `off`, then the `--bg`
    // HTTPS mapping, guarded so another service's mapping is never removed.
    expect(forwarder).toContain('serve status')
    expect(forwarder).toContain(`"${join(bin, 'tailscale')}" serve --https=9443 off`)
    expect(forwarder).toContain(`"${join(bin, 'tailscale')}" serve --bg --https=9443 http://127.0.0.1:3080`)
    const calls = readFileSync(tailscaleLog, 'utf8')
    expect(calls).toContain('serve --https=9443 off')
    expect(calls).toContain('serve --bg --https=9443 http://127.0.0.1:3080')
    expect(result.output).toContain('claimed HTTPS :9443')
  })

  it('never removes a tailnet HTTPS mapping owned by another service', () => {
    const { home } = unitHome(GENERATED_UNIT)
    const bin = stubDirectory()
    const tailscaleLog = join(home, 'tailscale.log')
    writeFileSync(join(bin, 'tailscale'), [
      '#!/bin/sh',
      'printf \'%s\\n\' "$*" >> "$TAILSCALE_LOG"',
      'case "$*" in',
      '  "ip -4") printf \'100.101.102.103\\n\';;',
      '  "status --json") printf \'{"Self":{"DNSName":"testhost.tail1234.ts.net."}}\\n\';;',
      '  "serve status") printf \'https://testhost.tail1234.ts.net:9443 -> http://127.0.0.1:9999\\n\';;',
      'esac',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 })
    const result = runExpose(home, bin, {
      SYSTEMCTL_LOG: join(home, 'systemctl.log'),
      TAILSCALE_LOG: tailscaleLog,
      DSH_TAILNET_PORT: '9443',
    })
    expect(result.status).toBe(0)
    expect(result.output).toContain('already served to another service')
    const calls = readFileSync(tailscaleLog, 'utf8')
    expect(calls).not.toContain('serve --https=9443 off')
    expect(calls).not.toContain('serve --bg --https=9443')
  })

  it('reports an operator-managed unit with the exact flags instead of rewriting it', () => {
    const custom = [
      '[Unit]',
      'Description=Hand-managed web',
      '',
      '[Service]',
      'ExecStart=/opt/custom/node web --host 127.0.0.1 --port 3080',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n')
    const { home, unitPath } = unitHome(custom)
    const bin = stubDirectory()
    const result = runExpose(home, bin, { DSH_TAILNET_IP: '100.101.102.103', SYSTEMCTL_LOG: join(home, 'systemctl.log') })
    expect(result.status).toBe(0)
    expect(result.output).toContain('operator-managed')
    expect(result.output).toContain('--trusted-host 100.101.102.103:3080 --trusted-host testhost:3080')
    expect(result.output).toContain('manual flags needed')
    expect(readFileSync(unitPath, 'utf8')).toBe(custom)
    // The forwarder still installs: it requires the unit by name.
    expect(existsSync(join(home, '.config', 'systemd', 'user', 'dsh-tailnet.service'))).toBe(true)
  })

  it('reports an operator-managed unit that already carries the trusted hosts', () => {
    const custom = [
      '[Unit]',
      'Description=Hand-managed web',
      '',
      '[Service]',
      'ExecStart=/opt/custom/node web --host 127.0.0.1 --port 3080 --trusted-host 100.101.102.103:3080 --trusted-host testhost:3080 --trusted-host 100.101.102.103 --trusted-host testhost',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n')
    const { home, unitPath } = unitHome(custom)
    const bin = stubDirectory()
    const result = runExpose(home, bin, { DSH_TAILNET_IP: '100.101.102.103', SYSTEMCTL_LOG: join(home, 'systemctl.log') })
    expect(result.status).toBe(0)
    expect(result.output).toContain('already configured')
    expect(result.output).not.toContain('manual flags needed')
    expect(readFileSync(unitPath, 'utf8')).toBe(custom)
  })

  it('skips the forwarder with the package hint when socat is unavailable', () => {
    const { home, unitPath } = unitHome(GENERATED_UNIT)
    const bin = join(root, `tailnet-nosocat-${String(counter++)}`)
    mkdirSync(bin, { recursive: true })
    // A PATH with no socat: link only the utilities this path dispatches to.
    for (const tool of ['bash', 'date', 'grep', 'sed', 'awk', 'head', 'cmp', 'mv', 'rm', 'cat', 'dirname', 'mkdir', 'hostname', 'uname']) {
      const found = (spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout ?? '').trim()
      if (found !== '' && found.startsWith('/')) symlinkSync(found, join(bin, tool))
    }
    writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const bashPath = join(bin, 'bash')
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'VERBOSE=1',
      'OS=linux',
      'SERVICE_UNIT=dsh-web.service',
      'LOG_FILE=/dev/null',
      'DSH_TAILNET_IP=100.101.102.103',
      'ensure_tailnet_exposure 2>&1',
    ].join('\n')
    const result = spawnSync(bashPath, ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, HOME: home, PATH: bin },
      encoding: 'utf8',
    })
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
    expect(result.status).toBe(0)
    expect(output).toContain('socat is not installed')
    expect(output).toContain('sudo apt install socat')
    expect(output).toContain('skipped (socat not installed)')
    expect(existsSync(join(home, '.config', 'systemd', 'user', 'dsh-tailnet.service'))).toBe(false)
    // The trusted-host patch still ran before the forwarder was skipped.
    expect(readFileSync(unitPath, 'utf8')).toContain('--trusted-host 100.101.102.103:3080')
  })

  it('does nothing with --no-tailnet / DSH_NO_TAILNET=1', () => {
    const { home, unitPath } = unitHome(GENERATED_UNIT)
    const bin = stubDirectory()
    const before = readFileSync(unitPath, 'utf8')
    const result = runExpose(home, bin, { DSH_TAILNET_IP: '100.101.102.103', DSH_NO_TAILNET: '1', SYSTEMCTL_LOG: join(home, 'systemctl.log') })
    expect(result.status).toBe(0)
    expect(result.output).toContain('skipped (DSH_NO_TAILNET=1 or --no-tailnet)')
    expect(readFileSync(unitPath, 'utf8')).toBe(before)
    expect(existsSync(join(home, '.config', 'systemd', 'user', 'dsh-tailnet.service'))).toBe(false)
  })

  it('persists --no-tailnet in install-state and keeps it across an update', () => {
    const home = join(root, `tailnet-optout-${String(counter++)}`)
    const prefix = join(home, 'prefix')
    mkdirSync(join(prefix, 'harness'), { recursive: true })
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'PREFIX="$PREFIX_DIR"',
      'VERSION=1.0.0',
      'TREE_DIR_NAME=1.0.0',
      'BUILD_COMMIT=abc',
      'CHANNEL=stable',
      'REF=stable',
      'SOURCE=prebuilt',
      'SOURCE_URL=',
      'PROFILE=web',
      'PROFILE_SOURCE=',
      'PROFILE_REF=',
      'PROFILE_REF_DERIVED=0',
      'BIN_DIR="$PREFIX_DIR/bin"',
      'DSH_HOME="$HOME_DIR"',
      'NODE="$NODE_BIN"',
      'NODE_ORIGIN=managed',
      'PNPM=',
      'SERVICE_UNIT=',
      'SERVICE_INSTALL=0',
      'DSH_WEB_PORT=3080',
      'CONTEXT_EMBEDDINGS_JSON=',
      'NO_TAILNET=1',
      'write_state',
      'NO_TAILNET=0',
      'write_state',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, PREFIX_DIR: prefix, HOME_DIR: join(home, 'dshhome'), NODE_BIN: process.execPath },
      encoding: 'utf8',
    })
    expect(result.status, result.stderr).toBe(0)
    const state = JSON.parse(readFileSync(join(prefix, 'harness', 'install-state.json'), 'utf8')) as {
      tailnet?: { enabled?: boolean; auto?: boolean }
    }
    expect(state.tailnet).toMatchObject({ enabled: false, auto: false })
  })

  it('changes nothing when tailscale serve status cannot be read', () => {
    const { home } = unitHome(GENERATED_UNIT)
    const bin = stubDirectory()
    const tailscaleLog = join(home, 'tailscale.log')
    writeFileSync(join(bin, 'tailscale'), [
      '#!/bin/sh',
      'printf \'%s\\n\' "$*" >> "$TAILSCALE_LOG"',
      'case "$*" in',
      '  "ip -4") printf \'100.101.102.103\\n\';;',
      '  "status --json") printf \'{"Self":{"DNSName":"testhost.tail1234.ts.net."}}\\n\';;',
      '  "serve status") exit 1;;',
      'esac',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 })
    const result = runExpose(home, bin, {
      SYSTEMCTL_LOG: join(home, 'systemctl.log'),
      TAILSCALE_LOG: tailscaleLog,
      DSH_TAILNET_PORT: '9443',
    })
    expect(result.status).toBe(0)
    expect(result.output).toMatch(/could not read tailscale serve status/iu)
    const calls = readFileSync(tailscaleLog, 'utf8')
    expect(calls).not.toContain('serve --https=9443 off')
    expect(calls).not.toContain('serve --bg --https=9443')
  })

  it('quotes and escapes the shared ExecStartPost paths for systemd', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-unit-'))
    const spaced = join(dir, 'Life cycle 100% $x')
    mkdirSync(spaced, { recursive: true })
    const cli = join(spaced, 'cli.mjs')
    writeFileSync(cli, '')
    try {
      const script = [
        'export DSH_INSTALL_LIB_ONLY=1',
        '. "$INSTALL_SH" 2>/dev/null',
        `render_tailnet_unit '100.64.0.1' '/usr/bin/socat' 'dsh-web.service' '9443' '/opt/Tail scale/tailscale' '/opt/Node 100%/node$bin' '${cli}'`,
      ].join('\n')
      const result = spawnSync('bash', ['-c', script], {
        env: { ...process.env, INSTALL_SH: installSh },
        encoding: 'utf8',
      })
      expect(result.status, result.stderr).toBe(0)
      const escapedCli = cli.replaceAll('%', () => '%%').replaceAll('$', () => '$$')
      expect(result.stdout).toContain(`ExecStartPost=-"/opt/Node 100%%/node$$bin" "${escapedCli}" tailscale claim --port 9443 --web-port 3080 --binary "/opt/Tail scale/tailscale"`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('uses the shared lifecycle claim when node and the tree are available', () => {
    const home = join(root, `tailnet-shared-${String(counter++)}`)
    mkdirSync(home, { recursive: true })
    const bin = stubDirectory()
    const tailscaleLog = join(home, 'tailscale.log')
    writeFileSync(join(bin, 'tailscale'), [
      '#!/bin/sh',
      'printf \'%s\\n\' "$*" >> "$TAILSCALE_LOG"',
      'case "$*" in',
      '  "ip -4") printf \'100.101.102.103\\n\';;',
      '  "status --json") printf \'{"Self":{"DNSName":"testhost.tail1234.ts.net."}}\\n\';;',
      '  "serve status --json") printf \'{"TCP":{},"Web":{}}\\n\';;',
      '  "serve status") printf \'\';;',
      'esac',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 })
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'VERBOSE=1',
      'OS=linux',
      'LOG_FILE=/dev/null',
      'PATH="$STUB_BIN:$PATH"',
      'claim_tailnet_https 9443 "$STUB_BIN/tailscale" 2>&1',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: {
        ...process.env,
        INSTALL_SH: installSh,
        HOME: home,
        STUB_BIN: bin,
        TAILSCALE_LOG: tailscaleLog,
        NODE: process.execPath,
        HARNESS: repoRoot,
      },
      encoding: 'utf8',
    })
    expect(result.status, result.stderr).toBe(0)
    expect(`${result.stdout ?? ''}${result.stderr ?? ''}`).toContain('claimed HTTPS :9443')
    expect(readFileSync(tailscaleLog, 'utf8')).toContain('serve --bg --https=9443 http://127.0.0.1:3080')
  })

  it('leaves a foreign macOS TCP serve entry untouched', () => {
    const home = join(root, `tailnet-mac-tcp-${String(counter++)}`)
    const agents = join(home, 'Library', 'LaunchAgents')
    mkdirSync(agents, { recursive: true })
    const plistPath = join(agents, 'com.enpoi.dsh-web.plist')
    writeFileSync(plistPath, GENERATED_PLIST)
    const bin = join(root, `tailnet-mac-tcp-bin-${String(counter++)}`)
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'hostname'), "#!/bin/sh\nprintf 'testmac\\n'\n", { mode: 0o755 })
    const tailscaleLog = join(home, 'tailscale.log')
    writeFileSync(join(bin, 'tailscale'), [
      '#!/bin/sh',
      'printf \'%s\\n\' "$*" >> "$TAILSCALE_LOG"',
      'case "$*" in',
      '  "serve status") printf \'https://testmac.tail1234.ts.net:3080 -> http://127.0.0.1:9999\\n\';;',
      'esac',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 })
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'VERBOSE=1',
      'OS=darwin',
      'SERVICE_UNIT=com.enpoi.dsh-web',
      'LOG_FILE=/dev/null',
      'PATH="$STUB_BIN:$PATH"',
      'ensure_tailnet_exposure 2>&1',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, HOME: home, STUB_BIN: bin, DSH_TAILNET_IP: '100.90.10.20', TAILSCALE_LOG: tailscaleLog },
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(`${result.stdout ?? ''}${result.stderr ?? ''}`).toContain('TCP :3080 is already served to another service')
    expect(readFileSync(tailscaleLog, 'utf8')).not.toContain('serve --bg --tcp=3080')
  })

  it('accepts --no-tailnet and reports that install/update never configure the tailnet', () => {
    const home = join(root, `tailnet-dry-${String(counter++)}`)
    mkdirSync(home, { recursive: true })
    const disabled = spawnSync('bash', [installSh, '--dry-run', '--no-tailnet'], {
      env: { ...process.env, HOME: home, DSH_TAILNET_IP: '100.101.102.103' },
      encoding: 'utf8',
    })
    expect(disabled.status).toBe(0)
    expect(disabled.stdout).toContain('tailnet:   not configured by install/update')
    expect(disabled.stdout).toContain('dsh tailscale serve')
    const planned = spawnSync('bash', [installSh, '--dry-run'], {
      env: { ...process.env, HOME: home, DSH_TAILNET_IP: '100.101.102.103' },
      encoding: 'utf8',
    })
    expect(planned.status).toBe(0)
    expect(planned.stdout).toContain('tailnet:   not configured by install/update')
    expect(planned.stdout).not.toContain('would expose')
  })

  it('wires macOS peer exposure through tailscale serve and the launchd plist', () => {
    const home = join(root, `tailnet-mac-${String(counter++)}`)
    const agents = join(home, 'Library', 'LaunchAgents')
    mkdirSync(agents, { recursive: true })
    const plistPath = join(agents, 'com.enpoi.dsh-web.plist')
    writeFileSync(plistPath, GENERATED_PLIST)
    const bin = join(root, `tailnet-mac-bin-${String(counter++)}`)
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'hostname'), "#!/bin/sh\nprintf 'testmac\\n'\n", { mode: 0o755 })
    const tailscaleLog = join(home, 'tailscale.log')
    writeFileSync(join(bin, 'tailscale'), [
      '#!/bin/sh',
      'printf \'%s\\n\' "$*" >> "$TAILSCALE_LOG"',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 })
    const launchctlLog = join(home, 'launchctl.log')
    // Model launchd teardown: once bootout has run, the job is gone (print
    // fails) so the reload's bounded wait exits immediately instead of
    // sleeping out its full window.
    writeFileSync(join(bin, 'launchctl'), [
      '#!/bin/sh',
      'printf \'%s\\n\' "$*" >> "$LAUNCHCTL_LOG"',
      'case "$1" in',
      '  print) if [ -f "$LAUNCHCTL_LOG.bootout" ]; then exit 1; fi; exit 0;;',
      '  bootout) : > "$LAUNCHCTL_LOG.bootout"; exit 0;;',
      'esac',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 })
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'VERBOSE=1',
      'OS=darwin',
      'SERVICE_UNIT=com.enpoi.dsh-web',
      'LOG_FILE=/dev/null',
      'PATH="$STUB_BIN:$PATH"',
      'ensure_tailnet_exposure 2>&1',
    ].join('\n')
    const env = {
      ...process.env,
      INSTALL_SH: installSh,
      HOME: home,
      STUB_BIN: bin,
      DSH_TAILNET_IP: '100.90.10.20',
      TAILSCALE_LOG: tailscaleLog,
      LAUNCHCTL_LOG: launchctlLog,
    }
    const first = spawnSync('bash', ['-c', script], { env, encoding: 'utf8' })
    const firstOutput = `${first.stdout ?? ''}${first.stderr ?? ''}`
    expect(first.status).toBe(0)
    expect(readFileSync(tailscaleLog, 'utf8')).toContain('serve --bg --tcp=3080 tcp://127.0.0.1:3080')
    expect(firstOutput).toContain('tailscale serve')
    expect(firstOutput).toContain('added trusted hosts to com.enpoi.dsh-web')
    const patched = readFileSync(plistPath, 'utf8')
    expect(patched.match(/<string>--trusted-host<\/string>/g)).toHaveLength(4)
    expect(patched.match(/<string>100\.90\.10\.20:3080<\/string>/g)).toHaveLength(1)
    expect(patched.match(/<string>testmac:3080<\/string>/g)).toHaveLength(1)
    expect(patched.match(/<string>100\.90\.10\.20<\/string>/g)).toHaveLength(1)
    expect(patched.match(/<string>testmac<\/string>/g)).toHaveLength(1)
    // The generated ProgramArguments survive, and the agent is reloaded.
    expect(patched).toContain('<string>--no-open</string>')
    expect(readFileSync(launchctlLog, 'utf8')).toContain('bootstrap')

    const second = spawnSync('bash', ['-c', script], { env, encoding: 'utf8' })
    expect(second.status).toBe(0)
    const afterSecond = readFileSync(plistPath, 'utf8')
    expect(afterSecond).toBe(patched)
    expect(afterSecond.match(/<string>--trusted-host<\/string>/g)).toHaveLength(4)
    expect(`${second.stdout ?? ''}${second.stderr ?? ''}`).toContain('already trusts')
  })

  it('leaves a foreign launchd plist untouched and names the flags', () => {
    const home = join(root, `tailnet-mac-custom-${String(counter++)}`)
    const agents = join(home, 'Library', 'LaunchAgents')
    mkdirSync(agents, { recursive: true })
    const custom = GENERATED_PLIST.replace('  <!-- Generated by dsh service install -->\n', '')
    const plistPath = join(agents, 'com.enpoi.dsh-web.plist')
    writeFileSync(plistPath, custom)
    const bin = join(root, `tailnet-mac-custom-bin-${String(counter++)}`)
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'hostname'), "#!/bin/sh\nprintf 'testmac\\n'\n", { mode: 0o755 })
    writeFileSync(join(bin, 'tailscale'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'VERBOSE=1',
      'OS=darwin',
      'SERVICE_UNIT=com.enpoi.dsh-web',
      'LOG_FILE=/dev/null',
      'PATH="$STUB_BIN:$PATH"',
      'ensure_tailnet_exposure 2>&1',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, HOME: home, STUB_BIN: bin, DSH_TAILNET_IP: '100.90.10.20' },
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(`${result.stdout ?? ''}${result.stderr ?? ''}`).toContain('operator-managed')
    expect(readFileSync(plistPath, 'utf8')).toBe(custom)
  })

  it('adds nothing when the host has no tailnet interface', () => {
    const { home, unitPath } = unitHome(GENERATED_UNIT)
    const bin = stubDirectory()
    writeFileSync(join(bin, 'tailscale'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    writeFileSync(join(bin, 'ip'), [
      '#!/bin/sh',
      "printf '1: lo    inet 127.0.0.1/8 scope host lo\\n2: eth0    inet 192.168.1.7/24 scope global eth0\\n3: docker0    inet 172.17.0.1/16 scope global docker0\\n'",
      '',
    ].join('\n'), { mode: 0o755 })
    writeFileSync(join(bin, 'ifconfig'), [
      '#!/bin/sh',
      "printf 'eth0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500\\n        inet 192.168.1.7  netmask 255.255.255.0  broadcast 192.168.1.255\\n'",
      '',
    ].join('\n'), { mode: 0o755 })
    const before = readFileSync(unitPath, 'utf8')
    const result = runExpose(home, bin, { SYSTEMCTL_LOG: join(home, 'systemctl.log') })
    expect(result.status).toBe(0)
    expect(result.output).toContain('no 100.64.0.0/10 interface')
    expect(readFileSync(unitPath, 'utf8')).toBe(before)
    expect(existsSync(join(home, '.config', 'systemd', 'user', 'dsh-tailnet.service'))).toBe(false)
  })

  it('is no longer wired into install or either update path and parses under bash -n', () => {
    const install = readFileSync(installSh, 'utf8')
    // The legacy helpers stay reachable for operator-managed cleanup, but the
    // default install/update flow never calls them.
    expect(install.match(/\n\s*ensure_tailnet_exposure$/gm)).toBeNull()
    expect(install).toMatch(/if ! ensure_service; then[\s\S]*?write_state \|\| warn "could not record the service unit/)
    expect(install).toMatch(/ensure_service\n    step "switch/)
    const syntax = spawnSync('bash', ['-n', installSh], { encoding: 'utf8' })
    expect(syntax.status).toBe(0)
  })
})

describe('tailnet forwarder uninstall', () => {
  function runUninstallForwarder(home: string, bin: string): { status: number; output: string } {
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'VERBOSE=1',
      'OS=linux',
      'LOG_FILE=/dev/null',
      'PATH="$STUB_BIN:$PATH"',
      'uninstall_tailnet_forwarder 2>&1',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, HOME: home, STUB_BIN: bin, SYSTEMCTL_LOG: join(home, 'systemctl.log') },
      encoding: 'utf8',
    })
    return { status: result.status ?? -1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
  }

  it('removes an installer-generated forwarder and leaves an operator-managed one', () => {
    const home = join(root, `tailnet-uninstall-${String(counter++)}`)
    const bin = join(root, `tailnet-uninstall-bin-${String(counter++)}`)
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'systemctl'), [
      '#!/bin/sh',
      'printf \'%s\\n\' "$*" >> "$SYSTEMCTL_LOG"',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 })
    const dir = join(home, '.config', 'systemd', 'user')
    mkdirSync(dir, { recursive: true })
    const generated = join(dir, 'dsh-tailnet.service')
    writeFileSync(generated, '# Generated by dsh installer (tailnet peer exposure); re-run install/update to refresh.\n[Unit]\nDescription=forwarder\n')
    const removed = runUninstallForwarder(home, bin)
    expect(removed.status).toBe(0)
    expect(existsSync(generated)).toBe(false)
    const systemctl = readFileSync(join(home, 'systemctl.log'), 'utf8')
    expect(systemctl).toContain('--user stop dsh-tailnet.service')
    expect(systemctl).toContain('--user disable dsh-tailnet.service')

    const foreign = join(dir, 'dsh-tailnet.service')
    writeFileSync(foreign, '[Unit]\nDescription=hand-written\n')
    const kept = runUninstallForwarder(home, bin)
    expect(kept.status).toBe(0)
    expect(existsSync(foreign)).toBe(true)
  })
})

describe('serverlocal quarantine', () => {
  it('ships no serverlocal systemd units in profile/web', () => {
    expect(existsSync(join(repoRoot, 'profile', 'web', 'systemd'))).toBe(false)
    expect(existsSync(join(repoRoot, 'docs', 'serverlocal', 'systemd', 'dsh-web.service'))).toBe(true)
  })

  it('copy_profile_tree ignores systemd and docs/serverlocal in seed mode', () => {
    const src = join(root, `quarantine-src-${String(counter++)}`)
    const dst = join(root, `quarantine-dst-${String(counter++)}`)
    mkdirSync(join(src, 'systemd'), { recursive: true })
    mkdirSync(join(src, 'docs', 'serverlocal'), { recursive: true })
    mkdirSync(join(src, 'fish'), { recursive: true })
    mkdirSync(join(src, 'packages', 'demo'), { recursive: true })
    writeFileSync(join(src, 'systemd', 'dsh-web.service'), '[Service]\nExecStart=/home/adam/node bin.js\n')
    writeFileSync(join(src, 'docs', 'serverlocal', 'notes.md'), 'operator only\n')
    writeFileSync(join(src, 'fish', 'ds.fish'), 'function ds; end\n')
    writeFileSync(join(src, 'packages', 'demo', 'index.js'), 'export {}\n')
    writeFileSync(join(src, 'README.md'), '# profile\n')
    // Deliberately do not pre-create dst: seed mode must create it and still
    // write the shipped-file hash record.
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'copy_profile_tree "$SRC" "$DST" seed',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, SRC: src, DST: dst },
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(existsSync(join(dst, 'README.md'))).toBe(true)
    expect(existsSync(join(dst, 'fish', 'ds.fish'))).toBe(true)
    expect(existsSync(join(dst, 'packages', 'demo', 'index.js'))).toBe(true)
    expect(existsSync(join(dst, 'systemd'))).toBe(false)
    expect(existsSync(join(dst, 'docs', 'serverlocal'))).toBe(false)
    // The record is the baseline that lets a later update upgrade untouched
    // shipped files while keeping operator edits (D49).
    expect(readFileSync(join(dst, '.shipped-files.tsv'), 'utf8')).toContain('\tREADME.md')
  })
})

describe('Node engine floor', () => {
  it('accepts ^24.22.3 || >=26.13.1 and rejects 22.x and 25.x', () => {
    const shell = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'mkstub() { d="$(mktemp -d)"; printf "#!/bin/sh\\necho v%s\\n" "$1" > "$d/node"; chmod +x "$d/node"; printf "%s" "$d/node"; }',
      'for v in 22.22.2 24.22.0 24.22.3 25.0.0 26.13.0 26.13.1 27.0.0; do',
      '  b="$(mkstub "$v")"',
      '  if node_supported "$b"; then printf "%s ok\\n" "$v"; else printf "%s no\\n" "$v"; fi',
      'done',
    ].join('\n')
    const result = spawnSync('bash', ['-c', shell], { env: { ...process.env, INSTALL_SH: installSh }, encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(result.stdout.trim().split('\n')).toEqual([
      '22.22.2 no',
      '24.22.0 no',
      '24.22.3 ok',
      '25.0.0 no',
      '26.13.0 no',
      '26.13.1 ok',
      '27.0.0 ok',
    ])
  })
})

describe('retired capabilities (data-driven)', () => {
  it('forces a retired live row to disabled: true without touching its neighbours', () => {
    const shipped = join(root, `retire-shipped-${String(counter++)}`)
    mkdirSync(shipped, { recursive: true })
    writeFileSync(join(shipped, 'retired-capabilities.txt'), '# D41 office\nskill-office\n')
    const live = join(root, `retire-live-${String(counter++)}.yml`)
    writeFileSync(live, [
      '- id: office-to-pdf',
      '  name: "@deepseek-ai/dsh-office-to-pdf"',
      '',
      '- id: skill-office',
      '  name: "@deepseek-ai/dsh-skill-office"',
      '  disabled: false',
      '  config:',
      '    pythonEnvironment: user',
      '',
      '- id: workspace-dependencies',
      '  disabled: false',
      '',
    ].join('\n'))
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'retire_profile_patch_rows "$SHIPPED" "$LIVE"',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, SHIPPED: shipped, LIVE: live },
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    const after = readFileSync(live, 'utf8')
    // skill-office is disabled, keeps its config, and loses the old false flag.
    expect(after).toMatch(/- id: skill-office\n  disabled: true\n  name: "@deepseek-ai\/dsh-skill-office"/)
    expect(after).toContain('    pythonEnvironment: user')
    expect(after).not.toContain('- id: skill-office\n  name: "@deepseek-ai/dsh-skill-office"\n  disabled: false')
    // office-to-pdf is unrelated and stays composed/enabled.
    expect(after).toContain('- id: office-to-pdf')
    expect(after).not.toMatch(/- id: office-to-pdf\n  disabled: true/)
    // A non-listed row is untouched.
    expect(after).toMatch(/- id: workspace-dependencies\n  disabled: false/)
  })

  it('is a no-op when the retired list is absent', () => {
    const shipped = join(root, `retire-none-${String(counter++)}`)
    mkdirSync(shipped, { recursive: true })
    const live = join(root, `retire-none-live-${String(counter++)}.yml`)
    const before = '- id: skill-office\n  disabled: false\n'
    writeFileSync(live, before)
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'retire_profile_patch_rows "$SHIPPED" "$LIVE"',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, INSTALL_SH: installSh, SHIPPED: shipped, LIVE: live },
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(readFileSync(live, 'utf8')).toBe(before)
  })
})
