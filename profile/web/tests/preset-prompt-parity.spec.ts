/**
 * Preset prompt parity — the cache-neutral switch contract for every main agent.
 *
 * The provider prefix cache is keyed by the exact request prefix, and the tool block plus the
 * system prompt sit before the conversation, so any per-preset byte this early rebuilds the
 * whole cached prefix on a switch (measured live: control turn-2 cacheRead 12,288 → treatment 0
 * after an orchestrator→sysadmin switch). Every main-agent preset declaration must therefore
 * assemble identical bytes up to the per-preset doctrine that `dsh-persona` renders LAST
 * (suffix order 10200): a SHARED BASE prefix + a PER-PRESET TAIL suffix, with per-seat tool
 * restrictions enforced at execution (the enpoi-capabilities pre-execute guard) instead of by
 * tool absence — `orchestrator`, `sysadmin`, `creator`, and any preset the authoring flow
 * clones from one of them.
 *
 * This spec reads the active declarations in `cordis.patch.yml` (the source the host mounts),
 * proves every other row/config is identical, and assembles all three prompts through the real
 * `SystemPrompt` registry to prove the shared prefix is byte-identical and only the tail
 * differs. A future edit that puts per-preset text back into the prefix — or ships a new
 * row/config one preset lacks — fails here instead of silently costing cache rebuilds.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt, {
  PERSONA_PREFIX_SECTION,
  PERSONA_SUFFIX_SECTION,
  renderPrompt,
  type PromptSectionOrderName,
} from '@deepseek-ai/dsh-system-prompt'
import { JSON_SCHEMA, Type, load } from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { TOOL_GROUPS_MENU_ORDER } from '../packages/enpoi-tool-groups/src/index.ts'
import { preAttachFor, renderMenuText, resolveToolGroups } from '../packages/enpoi-tool-groups/src/catalog.ts'

interface PresetRow {
  id: string
  name?: string
  disabled?: unknown
  config?: Record<string, unknown>
}
interface PersonaConfig {
  prefix: string
  suffix?: string
}

const JS_TAG = 'tag:yaml.org,2002:js'
const SCHEMA = JSON_SCHEMA.extend(new Type(JS_TAG, {
  kind: 'scalar',
  construct: (value: string) => ({ __js: String(value) }),
  represent: (value: unknown) => String((value as { __js?: unknown } | null)?.__js ?? ''),
}))

const PROFILE = join(dirname(fileURLToPath(import.meta.url)), '..')
const declarations = (load(readFileSync(join(PROFILE, 'cordis.patch.yml'), 'utf8'), { schema: SCHEMA }) as Array<{ insert?: Array<{ id: string; config: { plugins: PresetRow[] } }> }>)
  .flatMap(entry => entry?.insert ?? [])

const rowsOf = (seat: string): PresetRow[] =>
  declarations.find(item => item.id === `preset-${seat}`)!.config.plugins
const personaOf = (seat: string): PersonaConfig =>
  rowsOf(seat).find(row => row.id === 'persona')!.config as unknown as PersonaConfig

/** Every row of a preset, including rows nested in a `cordis:group` config list. */
const allRowsOf = (seat: string): PresetRow[] => {
  const flat: PresetRow[] = []
  const walk = (rows: PresetRow[]): void => {
    for (const row of rows) {
      flat.push(row)
      if (Array.isArray(row.config)) walk(row.config as unknown as PresetRow[])
    }
  }
  walk(rowsOf(seat))
  return flat
}

describe('preset prompt parity (cache-neutral switch contract)', () => {
  it('declares identical rows across every main agent; only persona text and the seat label differ', () => {
    const seats = ['orchestrator', 'sysadmin', 'creator'] as const
    const rows = Object.fromEntries(seats.map(seat => [seat, rowsOf(seat)])) as Record<typeof seats[number], PresetRow[]>
    const reference = rows.orchestrator
    // The creator owns host automation tasks (`schedule_*`); that row is the
    // one intentional per-seat tool row. Every other seat must match the
    // reference byte-for-byte, which keeps the provider cache prefix intact.
    const seatSpecific = new Set(['tool-schedule'])
    const comparable = (list: PresetRow[]): Array<[string, string | undefined, unknown]> => list
      .filter(row => !seatSpecific.has(row.id))
      .map(row => [row.id, row.name, row.disabled])
    for (const seat of seats) {
      expect(comparable(rows[seat]), `${seat} row list`)
        .toEqual(comparable(reference))
      expect(rows[seat].some(row => row.id === 'tool-schedule'), `${seat} tool-schedule`)
        .toBe(seat === 'creator')

      const referenceConfig = new Map(reference.map(row => [row.id, JSON.stringify(row.config ?? null)]))
      const differing = rows[seat]
        .filter(row => !seatSpecific.has(row.id))
        .filter(row => referenceConfig.get(row.id) !== JSON.stringify(row.config ?? null))
        .map(row => row.id)
      // `persona` carries the per-preset doctrine (the tail); `enpoi-orchestration`
      // carries the seat id, which only resolves group pre-attach and menu
      // visibility — the shipped catalog pre-attaches the creator trio to the
      // creator seat alone.
      expect(differing, `${seat} differing configs`)
        .toEqual(seat === 'orchestrator'
          ? []
          : seat === 'creator'
            // The creator additionally mounts `creator-skills/`.
            ? ['persona', 'skill-filesystem', 'enpoi-orchestration']
            : ['persona', 'enpoi-orchestration'])
    }

    // The canonical surface mounts the harness-authoring rows and the oracle row
    // on EVERY main agent: the tool array must not differ, so restrictions are
    // enforced at execution by the enpoi-capabilities pre-execute guard.
    for (const seat of seats) {
      for (const id of ['tool-plugin-manager', 'tool-cordis', 'enpoi-oracle', 'enpoi-debug']) {
        expect(allRowsOf(seat).find(row => row.id === id), `${seat} must mount ${id}`).toBeDefined()
      }
    }

    // Recovery continuation is on in every cache-paired preset: ONE control row
    // registers send_message, list_agents and wait_agent from its root export
    // (there is no `./list-agents` subpath). The operator seats keep
    // interrupt_agent enabled; children are still denied it by SHARED_CHILD_DENY.
    for (const seat of seats) {
      const rows = allRowsOf(seat)
      const control = rows.find(item => item.id === 'tool-subagent-control')
      expect(control, `${seat} must declare tool-subagent-control`).toBeDefined()
      expect(control!.name, `${seat} control row`).toBe('@deepseek-ai/dsh-tool-subagent-control')
      expect(control!.disabled, `${seat} control row must be enabled`).not.toBe(true)
      expect((control!.config as { interrupt?: unknown } | undefined)?.interrupt, `${seat} interrupt_agent`).toBe(true)
      expect(rows.find(item => item.id === 'tool-subagent-list-agents'), `${seat} must not declare a list-agents row`).toBeUndefined()
    }

    // `enpoi-orchestration` differs only by the seat label, and the seat only resolves group
    // pre-attach and menu visibility: the shipped catalog pre-attaches the creator trio to
    // the creator seat alone, and the orchestrator/sysadmin menus are byte-identical because
    // both hide the creator family.
    const catalog = resolveToolGroups(undefined)
    const orchestratorAttach = preAttachFor(catalog, 'orchestrator')
    expect(orchestratorAttach).toEqual([])
    expect(orchestratorAttach).toEqual(preAttachFor(catalog, 'sysadmin'))
    expect(preAttachFor(catalog, 'creator')).toEqual(['creator'])
    const menu = (seat: string): string => renderMenuText(catalog, new Set(preAttachFor(catalog, seat)), [], seat)
    expect(menu('orchestrator')).toBe(menu('sysadmin'))
    expect(menu('orchestrator')).toContain('sessions')
    expect(menu('orchestrator')).toContain('devices')
    // Awareness for the seat-hidden family: notice for every seat, attach state only for the owner.
    expect(menu('orchestrator')).toContain('Creator-seat-only family')
    expect(menu('creator')).toContain('(4 tools, attached)')
  })

  it('teaches the project briefing and recall doctrine; no removed legacy phrases', () => {
    for (const seat of ['orchestrator', 'sysadmin', 'creator'] as const) {
      const persona = personaOf(seat)
      const text = `${persona.prefix}\n${persona.suffix ?? ''}`
      expect(text, `${seat} mentions the project briefing`).toMatch(/project briefing/i)
      expect(text, `${seat} points at ctx_search`).toContain('ctx_search')
      expect(text, `${seat} keeps board tools`).toMatch(/board_(read|write)/)
    }
    // Every delegated role persona carries the same read-only briefing/recall
    // doctrine; the child persona is complete on its own, so this is the only
    // place a subagent can learn about the briefing and ctx_search.
    const subagentSource = readFileSync(join(PROFILE, '..', '..', 'packages/subagent/tool-subagent/src/index.ts'), 'utf8')
    expect(subagentSource).toContain('ROLE_CONTEXT_GUIDE')
    expect(subagentSource).toMatch(/project briefing/i)
    expect(subagentSource).toContain('ctx_search')
    for (const banned of [
      'one free-form Markdown text every child inherits',
      'Draft a technical plan on the whiteboard',
      'pinned board entries',
      'Living Brief',
    ]) {
      expect(subagentSource, `subagent prompt must not contain: ${banned}`).not.toContain(banned)
    }
    expect(personaOf('orchestrator').suffix).not.toContain('one free-form Markdown text every child inherits')
  })

  it('mounts the profile skills dir on every fleet preset', () => {
    // The shipped tier skills are canonical in the profile's own `skills/`
    // dir; every fleet preset must scan it (custom rank precedes the user
    // root), or a preset silently falls back to whatever `$DSH_HOME/skills`
    // happens to hold.
    const customDirs = (seat: string): unknown => {
      const row = allRowsOf(seat).find(item => item.id === 'skill-filesystem')
      expect(row, `${seat} must declare skill-filesystem`).toBeDefined()
      return (row!.config as { customSkillDirs?: unknown } | undefined)?.customSkillDirs
    }
    const creatorDirs = customDirs('creator') as unknown[]
    expect(creatorDirs).toBeDefined()
    // The creator additionally scans `creator-skills/` (the harness-authoring
    // skills it owns); the shared tier/agent-preset roots must be identical on
    // every fleet preset.
    const sharedDirs = creatorDirs.filter(entry => !JSON.stringify(entry).includes('creator-skills'))
    for (const seat of ['orchestrator', 'sysadmin'] as const) {
      expect(customDirs(seat), `${seat} must mount the profile skills dir`).toEqual(sharedDirs)
    }
    expect(creatorDirs.length).toBe(sharedDirs.length + 1)
  })

  it('keeps identity and doctrine in the tail; the prefix is the shared base', () => {
    const seats = ['orchestrator', 'sysadmin', 'creator'] as const
    const personas = Object.fromEntries(seats.map(seat => [seat, personaOf(seat)])) as Record<typeof seats[number], PersonaConfig>
    const orchestrator = personas.orchestrator
    for (const seat of seats) {
      expect(personas[seat].prefix, `${seat} prefix must be the shared base`).toBe(orchestrator.prefix)
    }
    expect(orchestrator.prefix.length).toBeGreaterThan(512)
    expect(orchestrator.prefix).toContain('## Tooling')
    expect(orchestrator.prefix).toContain('## Verification & Ambiguity')
    expect(orchestrator.prefix).toContain('## Communication')

    expect(orchestrator.suffix).toContain('Master Orchestrator')
    expect(orchestrator.suffix).toContain('## Delegation Doctrine')
    expect(orchestrator.suffix).toContain('## Fleet')
    expect(personas.sysadmin.suffix).toContain('You are Sysadmin')
    expect(personas.sysadmin.suffix).toContain('verify service state before and after every action')
    expect(personas.creator.suffix).toContain('You are the Creator')
    expect(personas.creator.suffix).toContain('## Knowledge base')
    expect(orchestrator.suffix).not.toBe(personas.sysadmin.suffix)
    expect(orchestrator.suffix).not.toBe(personas.creator.suffix)

    for (const seat of seats) {
      expect(personas[seat].prefix).not.toContain('Master Orchestrator')
      expect(personas[seat].prefix).not.toContain('You are Sysadmin')
      expect(personas[seat].prefix).not.toContain('You are the Creator')
    }
  })

  it('assembles identical shared prefixes and only the suffix tail differs', async () => {
    const ctx = new Context()
    // Scope keys are identities, not value objects: create each once and reuse it for the
    // scope registration and for the assembly that must see it.
    const keys = {
      orchestrator: { id: 'parity-orchestrator' },
      sysadmin: { id: 'parity-sysadmin' },
      creator: { id: 'parity-creator' },
    } as const
    const seats = ['orchestrator', 'sysadmin', 'creator'] as const
    const scopes: Array<{ dispose: () => Promise<void> }> = []
    try {
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt)
      // Injecting `systemPrompt` is how a context registers prompt sections (`ctx.systemPrompt`
      // is guarded); the sentinels land on the global layer and the personas on their scopes.
      await ctx.plugin({
        name: 'parity-setup',
        inject: ['systemPrompt'],
        apply(pluginCtx: Context): void {
          const section = (name: string, order: PromptSectionOrderName | number, text: string): void => {
            pluginCtx.systemPrompt.section({
              name,
              order: typeof order === 'number' ? order : pluginCtx.systemPrompt.getSectionOrder(order),
              text,
            })
          }
          // Stand-ins for the composition's first-party sections, at the real orders.
          section('plan:policy', 'PLAN_POLICY', 'plan sentinel')
          section('tool:bash', 'TOOL_BASH', 'bash sentinel')
          section('tool:subagent', 'TOOL_SUBAGENT', 'subagent sentinel')
          section('tool:computer-use', 'TOOL_COMPUTER_USE', 'computer sentinel')
          section('mcp:servers', 'MCP_SERVERS', 'mcp sentinel')
          section('tool-groups:menu', TOOL_GROUPS_MENU_ORDER, 'menu sentinel')

          for (const seat of seats) {
            const persona = personaOf(seat)
            const scope = createScope(pluginCtx, keys[seat])
            scopes.push(scope)
            scope.ctx.systemPrompt.section({
              name: PERSONA_PREFIX_SECTION,
              order: scope.ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
              text: persona.prefix,
            })
            scope.ctx.systemPrompt.section({
              name: PERSONA_SUFFIX_SECTION,
              order: scope.ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX'),
              text: persona.suffix ?? '',
            })
          }
        },
      } as never)

      const sharedPrefixes = seats.map(seat => {
        const assembly = ctx.systemPrompt.assemble({ scope: keys[seat] })
        return assembly
      })
      const assemblies = await Promise.all(sharedPrefixes)
      const prompts = assemblies.map((assembly, index) => {
        expect(assembly.sections.at(-1)?.name).toBe(PERSONA_SUFFIX_SECTION)
        const prompt = renderPrompt(assembly)
        const persona = personaOf(seats[index])
        expect(prompt.endsWith(persona.suffix ?? '')).toBe(true)
        return { prompt, suffix: persona.suffix ?? '' }
      })
      const base = prompts[0].prompt.slice(0, prompts[0].prompt.length - prompts[0].suffix.length)
      for (const { prompt, suffix } of prompts) {
        expect(prompt.slice(0, prompt.length - suffix.length)).toBe(base)
      }
      expect(base).toContain(personaOf('orchestrator').prefix)
      expect(base).toContain('menu sentinel')
      for (const marker of ['Master Orchestrator', 'You are Sysadmin', 'You are the Creator']) {
        expect(base).not.toContain(marker)
      }
    } finally {
      for (const scope of scopes) await scope.dispose()
      await ctx.fiber.dispose()
    }
  })
})
