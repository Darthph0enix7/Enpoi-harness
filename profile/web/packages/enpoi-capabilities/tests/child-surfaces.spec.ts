/**
 * Child-surface guard: every child role's effective catalog must be disjoint
 * from every execution-time refusal source.
 *
 * The operator principle (2026-10-02, the main-agent seat-hidden tools): a tool
 * that would be refused at execution must not exist in the model's catalog.
 * The main seats get that from the creator tool group plus the seat guard; this
 * spec extends the discipline to every child role and fails when a future tool
 * joins the registry without a role table naming it:
 *
 *   - generic delegation roles (fixer/explorer/librarian/designer) — the
 *     shared floor in `tool-subagent` plus the role deny map;
 *   - the Oracle review child — `ORACLE_TOOL_FILTER` in `enpoi-oracle`;
 *   - evidence research children — `EVIDENCE_CHILD_DENY` in `enpoi-oracle`;
 *   - council seats (roundtable debaters/referee/chair, chorus
 *     debaters/curator, broker) — the council deny tables in
 *     `enpoi-council/core/fiber.ts`.
 *
 * The refusal sources cross-checked here:
 *   1. the creator-only seat guard (`SHIPPED_SEAT_TOOL_DENY` — a child carries
 *      its parent's preset, so the guard resolves the parent seat);
 *   2. the policy resolver's hard denies (the `review_run` reviewer gate);
 *   3. tool-group-only tools (on-demand members not attached for the child's
 *      seat) — the group filter is part of the composed surface, so the guard
 *      checks the composition applies it and no refused member survives;
 *   4. capability-disabled and MCP-world filters — both strip the schema in
 *      the assemble pass, so no shipped fixture can leak them (no shipped tool
 *      is disabled and no fixture carries an MCP row).
 *
 * The keeper has no child catalog: it is a service making direct model
 * requests, never a subagent spawn.
 */

import { writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import { ROLE_CHILD_ALLOW, SHARED_CHILD_DENY, SHARED_CHILD_KEEP, listRoleRegistry } from '@deepseek-ai/dsh-tool-subagent/src/index.ts'
// The workspace source is the implementation this repo is changing; the
// installed profile package is a build artifact and may lag it.
import { childToolFilter } from '../../../../../packages/subagent/tool-subagent/src/index.ts'
import {
  denyNames, preAttachFor, resolveToolGroups, seatOfDescriptorLabel,
  SHIPPED_TOOL_GROUPS,
} from '../../enpoi-tool-groups/src/catalog.ts'
import {
  BROKER_KEPT_TOOLS, COUNCIL_DENIED_TOOLS, COUNCIL_KEPT_TOOLS, DEBATER_DENIED_TOOLS,
} from '../../enpoi-council/src/core/fiber.ts'
import { CHORUS_SPEC } from '../../enpoi-council/src/profiles/chorus.ts'
import { ROUNDTABLE_SPEC } from '../../enpoi-council/src/profiles/roundtable.ts'
import { EVIDENCE_CHILD_DENY, ORACLE_TOOL_FILTER } from '../../enpoi-oracle/src/index.ts'
import { configuredRoleToolDenies, resolvePolicy, reviewerSeatOf, seatToolDenyFor } from '../src/policy.ts'
import creatorInventory from './fixtures/tool-inventory/expected-creator.json'
import orchestratorInventory from './fixtures/tool-inventory/expected-orchestrator.json'
import sysadminInventory from './fixtures/tool-inventory/expected-sysadmin.json'

/** Every main seat a delegated child can inherit as its execution role. */
const PARENT_SEATS = ['orchestrator', 'sysadmin', 'creator'] as const
type ParentSeat = (typeof PARENT_SEATS)[number]

/** Live names that are registration-conditional and may be absent from fixtures. */
const LIVE_CONDITIONAL_TOOLS: readonly string[] = [
  'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  // Registered by plan-mode but advertised only once a plan-mode step is active.
  'exit_plan_mode',
]

/** The first-party registry a child can inherit, from the canonical inventory. */
const REGISTRY: readonly string[] = [...new Set([
  ...orchestratorInventory.tools,
  ...sysadminInventory.tools,
  ...creatorInventory.tools,
  ...SHIPPED_TOOL_GROUPS.flatMap(group => group.members),
  // Registered by enpoi-capabilities whenever a confining executor exists; the
  // preset inventory fixtures are captured without one.
  'review_run',
  // Upstream's Agent Teams board controls are registered only while Team mode
  // is on, so a shipped fixture captured with Team off cannot carry them. They
  // still belong to the child-surface universe (a future fence must name them).
  ...LIVE_CONDITIONAL_TOOLS,
])].sort()

/**
 * Every tool name the merged runtime actually advertised on a root seat
 * (TOOLS.md live `session.requestSnapshot` capture), plus the creator-only
 * `plugin_manager`. This is the rename tripwire: regenerated fixtures that
 * lose one of these names (an upstream rename nobody taught the fences) fail
 * the guard instead of silently shrinking the universe.
 */
const LIVE_OBSERVED_TOOLS: readonly string[] = [
  'ask_user_question', 'bash', 'chorus', 'compressor_retrieve', 'cordis_inspect',
  'council_list', 'council_register', 'create_goal', 'custom_research-fetch',
  'custom_research-verify', 'edit', 'exit_plan_mode', 'fast_report', 'get_goal', 'glob',
  'grep', 'job_kill', 'job_list', 'job_output', 'list_agents', 'mcp', 'memory_confirm',
  'memory_rescind', 'memory_save', 'memory_search', 'oracle_review', 'plugin_manager',
  'present', 'ralph', 'read', 'read_image', 'request_evidence', 'roundtable', 'send_message',
  'session_event_read', 'session_event_search', 'session_search', 'skill', 'subagent',
  'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update', 'todo_write',
  'interrupt_agent',
  'tool_groups', 'update_goal', 'wait_agent', 'web_fetch', 'whiteboard_forget',
  'whiteboard_pin', 'whiteboard_read', 'whiteboard_unpin', 'whiteboard_write',
  'write',
].sort()


/** One child role fixture: how its catalog is composed at spawn. */
interface ChildRoleFixture {
  /** Role id the operator surface names. */
  id: string
  /** The code that owns the surface (for the failure message). */
  source: string
  /** Whether the shared worker floor (`SHARED_CHILD_DENY`) applies. */
  sharedFloor: boolean
  /** The role's own deny list. */
  denies: readonly string[]
  /**
   * The tool-groups seat the spawner's descriptor label resolves to; absent =
   * the parent's mount seat (the generic/oracle/evidence paths).
   */
  seat?: string
  /** The `subagent/descriptor` label/persona the spawner writes. */
  descriptor?: { label?: string; persona?: string }
}

/** The Oracle review child's descriptor (spawned by `oracle_review`). */
const ORACLE_DESCRIPTOR = { label: 'oracle review: child-surfaces guard' }

/** The evidence research child's descriptor (spawned by `request_evidence`). */
const EVIDENCE_DESCRIPTOR = { label: 'evidence request: child-surfaces guard' }

/** The council deny list for one debater/arbiter seat. */
const councilDebaterDeny = DEBATER_DENIED_TOOLS

/** The council broker's deny list (the research surface survives). */
const councilBrokerDeny = COUNCIL_DENIED_TOOLS.filter(name => !(BROKER_KEPT_TOOLS as readonly string[]).includes(name))

/** Roundtable debater fixtures, each with its own persona. */
const ROUNDTABLE_FIXTURES: ChildRoleFixture[] = ROUNDTABLE_SPEC.seats.map(seat => ({
  id: seat.id,
  source: 'enpoi-council/src/profiles/roundtable.ts + core/fiber.ts',
  sharedFloor: false,
  denies: councilDebaterDeny,
  seat: seat.id,
  descriptor: { label: `roundtable seat: ${seat.id}`, persona: seat.persona },
}))

/** Chorus debater fixtures, each with its own persona. */
const CHORUS_FIXTURES: ChildRoleFixture[] = CHORUS_SPEC.seats.map(seat => ({
  id: seat.id,
  source: 'enpoi-council/src/profiles/chorus.ts + core/fiber.ts',
  sharedFloor: false,
  denies: councilDebaterDeny,
  seat: seat.id,
  descriptor: { label: `chorus seat: ${seat.id}`, persona: seat.persona },
}))

/** Every child role fixture the deployment can spawn. */
function childRoleFixtures(): ChildRoleFixture[] {
  const registry = listRoleRegistry(undefined)
  const generic: ChildRoleFixture[] = ['fixer', 'explorer', 'librarian', 'designer'].map(id => ({
    id,
    source: 'tool-subagent/src/index.ts (SHARED_CHILD_DENY + ROLE_CHILD_DENY)',
    sharedFloor: true,
    denies: registry[id]?.deny ?? [],
  }))
  return [
    ...generic,
    {
      id: 'oracle',
      source: 'enpoi-oracle/src/index.ts (ORACLE_TOOL_FILTER)',
      sharedFloor: false,
      denies: ORACLE_TOOL_FILTER.deny,
      descriptor: ORACLE_DESCRIPTOR,
    },
    {
      id: 'evidence-research',
      source: 'enpoi-oracle/src/index.ts (EVIDENCE_CHILD_DENY)',
      sharedFloor: false,
      denies: EVIDENCE_CHILD_DENY,
      descriptor: EVIDENCE_DESCRIPTOR,
    },
    ...ROUNDTABLE_FIXTURES,
    ...CHORUS_FIXTURES,
    {
      id: 'referee',
      source: 'enpoi-council/src/core/referee.ts (DEBATER_DENIED_TOOLS)',
      sharedFloor: false,
      denies: councilDebaterDeny,
      seat: 'referee',
      descriptor: {
        label: 'council referee: child-surfaces guard',
        persona: 'You are the Referee of a high-stakes multi-agent council. You are not a debater.',
      },
    },
    {
      id: 'chair',
      source: 'enpoi-council/src/core/engine.ts (seatDenyList)',
      sharedFloor: false,
      denies: councilDebaterDeny,
      seat: 'chair',
      descriptor: {
        label: 'council chair: child-surfaces guard',
        persona: 'You are the Chair of the Architecture Roundtable council.',
      },
    },
    {
      id: 'curator',
      source: 'enpoi-council/src/core/engine.ts (chorus chair persona)',
      sharedFloor: false,
      denies: councilDebaterDeny,
      seat: 'chair',
      descriptor: {
        label: 'council chair: chorus',
        persona: 'You are the Chair of the Idea Chorus council.',
      },
    },
    {
      id: 'broker',
      source: 'enpoi-council/src/core/broker.ts (COUNCIL_DENIED_TOOLS − BROKER_KEPT_TOOLS)',
      sharedFloor: false,
      denies: councilBrokerDeny,
      seat: 'broker',
      descriptor: {
        label: 'council broker: child-surfaces guard',
        persona: 'You are the Council Evidence Broker — a precision research assistant.',
      },
    },
  ]
}

/** The tool-groups seat one fixture's child resolves to. */
function effectiveSeat(fixture: ChildRoleFixture, parentSeat: ParentSeat): string {
  if (fixture.seat !== undefined) return fixture.seat
  const derived = seatOfDescriptorLabel(fixture.descriptor?.label)
  return derived ?? parentSeat
}

/** Whether the fixture's child passes the reviewer gate (`reviewerSeatOf`). */
function isReviewerChild(fixture: ChildRoleFixture, parentSeat: ParentSeat): boolean {
  return reviewerSeatOf({
    session: {
      header: { agentPreset: parentSeat },
      ownEvents: () => fixture.descriptor === undefined
        ? []
        : [{ type: 'subagent/descriptor', data: fixture.descriptor }],
    },
  })
}

/** One role's composed surface: role tables + the tool-groups presentation filter. */
function composeSurface(
  fixture: ChildRoleFixture,
  parentSeat: ParentSeat,
  registry: readonly string[] = REGISTRY,
): string[] {
  const catalog = resolveToolGroups(undefined)
  const hidden = new Set(denyNames(catalog, new Set(preAttachFor(catalog, effectiveSeat(fixture, parentSeat)))))
  const denied = new Set([
    ...fixture.denies,
    ...(fixture.sharedFloor ? SHARED_CHILD_DENY : []),
  ].filter(name => !(SHARED_CHILD_KEEP as readonly string[]).includes(name)))
  return registry.filter(name => !denied.has(name) && !hidden.has(name))
}

/** One execution-time refusal a composed surface must never contain. */
interface SurfaceLeak {
  role: string
  parentSeat: ParentSeat
  tool: string
  guard: 'seat' | 'policy'
}

/**
 * Cross-check every fixture against the refusal sources. Pure so the guard can
 * prove it fails on an injected future tool.
 * @param fixtures - the child role fixtures.
 * @param registry - the first-party registry the children can inherit.
 * @param seatGuardOverrides - extra seat-guard entries for the fail-proof test.
 * @returns every composed tool a guard would refuse.
 */
function findSurfaceLeaks(
  fixtures: readonly ChildRoleFixture[],
  registry: readonly string[] = REGISTRY,
  seatGuardOverrides?: Readonly<Record<string, readonly string[]>>,
): SurfaceLeak[] {
  const leaks: SurfaceLeak[] = []
  for (const fixture of fixtures) {
    for (const parentSeat of PARENT_SEATS) {
      const composed = composeSurface(fixture, parentSeat, registry)
      const seatGuard = new Set([
        ...seatToolDenyFor(parentSeat, undefined),
        ...(seatGuardOverrides?.[parentSeat] ?? []),
      ])
      const reviewer = isReviewerChild(fixture, parentSeat)
      for (const tool of composed) {
        if (seatGuard.has(tool)) {
          leaks.push({ role: fixture.id, parentSeat, tool, guard: 'seat' })
          continue
        }
        // Mirror `neverRunsTool`: bash has no command here, so its empty-command
        // guard is not a tool-level refusal — only a deny row would refuse it.
        if (tool === 'bash') continue
        if (resolvePolicy({ toolName: tool, agent: parentSeat, config: {}, reviewer }).kind === 'deny') {
          leaks.push({ role: fixture.id, parentSeat, tool, guard: 'policy' })
        }
      }
    }
  }
  return leaks
}

/**
 * Render the per-role surface table for the evidence file: role → surfaced
 * tools (parent orchestrator, the strictest case) → on-demand groups reachable
 * → guard-refused tools the role tables remove.
 * @returns the markdown table.
 */
function buildSurfaceTable(): string {
  const fixtures = childRoleFixtures()
  const catalog = resolveToolGroups(undefined)
  const lines: string[] = [
    '| Role | Source | Surfaced tools (parent `orchestrator`) | Refused removed by the tables | On-demand groups reachable |',
    '|---|---|---|---|---|',
  ]
  for (const fixture of fixtures) {
    const seat = effectiveSeat(fixture, 'orchestrator')
    const attached = new Set(preAttachFor(catalog, seat))
    const groups = SHIPPED_TOOL_GROUPS
      .filter(group => group.mode === 'on-demand' && group.enabled && (group.seats === undefined || group.seats.includes(seat)))
      .map(group => attached.has(group.id) ? `${group.id} (attached)` : `${group.id} (attachable)`)
      .join(', ')
    const surface = composeSurface(fixture, 'orchestrator')
    const reviewer = isReviewerChild(fixture, 'orchestrator')
    const deniedByTables = REGISTRY.filter(name =>
      !surface.includes(name)
      && (seatToolDenyFor('orchestrator', undefined).includes(name)
        || (name !== 'bash'
          && resolvePolicy({ toolName: name, agent: 'orchestrator', config: {}, reviewer }).kind === 'deny')))
    lines.push(`| \`${fixture.id}\` | ${fixture.source} | ${surface.length}: ${surface.join(', ')} | ${deniedByTables.join(', ') || '—'} | ${groups || '—'} |`)
  }
  lines.push('')
  lines.push('Parent-seat execution refusals cross-checked for every row above:')
  lines.push('')
  lines.push('| Parent seat | Seat-guard denies | Reviewer gate denies |')
  lines.push('|---|---|---|')
  for (const seat of PARENT_SEATS) {
    lines.push(`| \`${seat}\` | ${seatToolDenyFor(seat, undefined).join(', ') || '—'} | ${isReviewerChild({ id: 'probe', source: '', sharedFloor: true, denies: [] }, seat) ? '—' : '`review_run`'} |`)
  }
  return `${lines.join('\n')}\n`
}

describe('child surfaces vs execution refusals', () => {
  it('composes no tool any execution guard refuses, for every role and parent seat', () => {
    const leaks = findSurfaceLeaks(childRoleFixtures())
    expect(
      leaks,
      `a composed child catalog names a refused tool:\n${leaks
        .map(leak => `  ${leak.role} (parent ${leak.parentSeat}): ${leak.tool} refused by ${leak.guard}`)
        .join('\n')}`,
    ).toEqual([])
  })

  it('keeps web_search on the production research surfaces (not just a mounted provider)', () => {
    // The 9B captures showed the orchestrator/oracle/explorer without
    // web_search only because the try-it overlay disables `web-search-exa`.
    // The role allowlists and the Oracle deny filter are the production
    // surfaces: an allow entry keeps it, a deny entry must not name it.
    expect(ORACLE_TOOL_FILTER.deny).not.toContain('web_search')
    expect(ORACLE_TOOL_FILTER.deny).not.toContain('web_fetch')
    for (const tool of ['web_search', 'web_fetch', 'custom_research-fetch', 'custom_research-verify']) {
      expect(DEBATER_DENIED_TOOLS, `council seats keep ${tool}`).not.toContain(tool)
    }
  })

  it('keeps the creator trio and review_run out of every worker surface by name', () => {
    const seatGuardTools = ['plugin_manager', 'cordis_inspect', 'settings_describe', 'settings_mutate']
    // The shared worker floor (generic delegation).
    for (const tool of [...seatGuardTools, 'review_run', 'fast_report']) {
      expect(SHARED_CHILD_DENY, `shared floor must name ${tool}`).toContain(tool)
    }
    // The Oracle child keeps review_run (reviewer seat) but never harness authoring.
    for (const tool of [...seatGuardTools, 'fast_report']) expect(ORACLE_TOOL_FILTER.deny).toContain(tool)
    expect(ORACLE_TOOL_FILTER.deny).not.toContain('review_run')
    // The evidence research child is a worker on both counts.
    for (const tool of [...seatGuardTools, 'review_run', 'fast_report']) {
      expect(EVIDENCE_CHILD_DENY, `evidence fence must name ${tool}`).toContain(tool)
    }
    // Every council seat (debaters, arbiters, broker) is fenced from both.
    for (const tool of [...seatGuardTools, 'review_run', 'fast_report']) {
      expect(COUNCIL_DENIED_TOOLS, `council fence must name ${tool}`).toContain(tool)
      expect(councilBrokerDeny, `broker fence must name ${tool}`).toContain(tool)
    }
  })

  it('pins the renamed cordis_inspect and keeps every live tool name in the universe', () => {
    // The fork's pair is gone upstream; the singular name is the one every
    // fence must carry. A stale pair in the universe is itself a defect.
    expect(REGISTRY).toContain('cordis_inspect')
    expect(REGISTRY).not.toContain('cordis_inspect_list')
    expect(REGISTRY).not.toContain('cordis_inspect_query')
    const fixtureNames = new Set([
      ...orchestratorInventory.tools,
      ...sysadminInventory.tools,
      ...creatorInventory.tools,
    ])
    for (const name of LIVE_OBSERVED_TOOLS) {
      if (LIVE_CONDITIONAL_TOOLS.includes(name)) {
        expect(REGISTRY, `conditional live tool ${name} must stay in the universe`).toContain(name)
        continue
      }
      expect(fixtureNames, `${name} disappeared from the regenerated seat fixtures`).toContain(name)
    }
  })

  it('pins the Explorer to its read-only allowlist, not a deny-only floor', () => {
    const allow = (ROLE_CHILD_ALLOW as Readonly<Record<string, readonly string[]>>).explorer
    expect(allow, 'explorer must carry an explicit allowlist').toBeDefined()
    for (const tool of ['bash', 'read', 'glob', 'grep', 'read_image', 'skill', 'memory_search', 'memory_save', 'todo_write']) {
      expect(allow, `explorer lost ${tool}`).toContain(tool)
    }
    for (const tool of ['edit', 'write', 'str_replace_editor', 'council_register', 'request_evidence', 'mcp', 'tool_groups', 'fast_report', 'present', 'job_kill']) {
      expect(allow, `explorer must not hold ${tool}`).not.toContain(tool)
    }
    // Team board controls arrive only through the chosen role surface below.
    for (const tool of LIVE_CONDITIONAL_TOOLS) expect(allow).not.toContain(tool)
  })

  it('cannot re-surface a refused tool through a stored role allowlist', () => {
    const registry = listRoleRegistry(undefined)
    for (const id of ['fixer', 'explorer', 'librarian', 'designer']) {
      const fixture = childRoleFixtures().find(candidate => candidate.id === id)!
      // The allowlist path: allow = the operator's list ∪ keep; deny = shared floor.
      const allowed = new Set([...REGISTRY, ...SHARED_CHILD_KEEP])
      const denied = new Set([
        ...SHARED_CHILD_DENY,
        ...(registry[id]?.deny ?? []),
      ])
      const effective = [...allowed].filter(name => !denied.has(name))
      for (const parentSeat of PARENT_SEATS) {
        const seatGuard = new Set(seatToolDenyFor(parentSeat, undefined))
        const leaked = effective.filter(name =>
          seatGuard.has(name)
          || (name !== 'bash'
            && resolvePolicy({ toolName: name, agent: parentSeat, config: {}, reviewer: isReviewerChild(fixture, parentSeat) }).kind === 'deny'))
        expect(leaked, `${id} allowlist surfaces refused tools for ${parentSeat}`).toEqual([])
      }
    }
  })

  it('fails when a future tool joins the registry under a seat guard without a role fence', () => {
    const future = 'future_manager_tool'
    const registry = [...REGISTRY, future]
    // Without a role fence and without a guard entry the tool is ordinary.
    expect(findSurfaceLeaks(childRoleFixtures(), registry)).toEqual([])
    // Onboarding it into the orchestrator/sysadmin seat guard must fail the
    // guard until every child role table fences it.
    const leaks = findSurfaceLeaks(childRoleFixtures(), registry, {
      orchestrator: [...seatToolDenyFor('orchestrator', undefined), future],
      sysadmin: [...seatToolDenyFor('sysadmin', undefined), future],
    })
    expect(leaks.length).toBeGreaterThan(0)
    expect(leaks.every(leak => leak.tool === future && leak.guard === 'seat')).toBe(true)
  })

  it('keeps tool_groups for worker child roles and fences it from council seats (D42)', () => {
    let councilFenced = 0
    for (const fixture of childRoleFixtures()) {
      if (fixture.denies.includes('tool_groups')) {
        // Council debaters/referee/chair deliberately cannot re-shape their own
        // catalog (D42). The on-demand families stay mountable through the
        // worker roles below, and the second half proves every group is reachable.
        councilFenced += 1
        for (const parentSeat of PARENT_SEATS) {
          expect(composeSurface(fixture, parentSeat), `${fixture.id} must not expose tool_groups`).not.toContain('tool_groups')
        }
        continue
      }
      expect(fixture.denies, `${fixture.id} must keep tool_groups`).not.toContain('tool_groups')
      for (const parentSeat of PARENT_SEATS) {
        expect(composeSurface(fixture, parentSeat), `${fixture.id} lost tool_groups`).toContain('tool_groups')
      }
    }
    expect(councilFenced).toBeGreaterThan(0)
    // Every enabled on-demand group stays visible to at least one seat a child
    // can resolve to, so no family is statically unreachable.
    const catalog = resolveToolGroups(undefined)
    const seats = [...PARENT_SEATS, ...childRoleFixtures().map(fixture => fixture.seat).filter((seat): seat is string => seat !== undefined)]
    for (const group of SHIPPED_TOOL_GROUPS.filter(candidate => candidate.mode === 'on-demand' && candidate.enabled)) {
      const visible = seats.some(seat => group.seats === undefined || group.seats.includes(seat))
      expect(visible, `on-demand group ${group.id} is unreachable for every child seat`).toBe(true)
    }
  })

  it('pins the reviewer gate to the surfaces the reviewer seats keep', () => {
    // The Oracle review child and the roundtable/arbiter personas pass the
    // reviewer gate (`REVIEW_CHILD_PERSONA`); chorus debaters and the broker do
    // not. The council fence names review_run for every council seat anyway, so
    // the catalog never carries it — the fence is stronger than the gate.
    const fixtures = childRoleFixtures()
    const passes = ['oracle', 'referee', 'chair', 'curator', ...ROUNDTABLE_FIXTURES.map(fixture => fixture.id)]
    for (const id of passes) {
      expect(isReviewerChild(fixtures.find(candidate => candidate.id === id)!, 'orchestrator'), `${id} must pass the reviewer gate`).toBe(true)
    }
    for (const fixture of [...CHORUS_FIXTURES, fixtures.find(candidate => candidate.id === 'broker')!]) {
      expect(isReviewerChild(fixture, 'orchestrator'), `${fixture.id} unexpectedly passes the reviewer gate`).toBe(false)
    }
    // Every council fixture still excludes review_run from its composed surface.
    for (const fixture of fixtures.filter(candidate => candidate.source.includes('enpoi-council'))) {
      expect(composeSurface(fixture, 'orchestrator'), `${fixture.id} surfaces review_run`).not.toContain('review_run')
    }
  })

  it('fences the keeper as a service, not a child catalog', () => {
    // The keeper makes direct model requests and owns no subagent spawn path;
    // no role fixture and no deny table names it, so it can never surface as a
    // child tool. This is a documentation pin, not a runtime assertion.
    expect(SHARED_CHILD_DENY).not.toContain('keeper')
    expect(REGISTRY).not.toContain('keeper')
    expect(COUNCIL_KEPT_TOOLS.length).toBeGreaterThan(0)
  })

  it('renders the per-role evidence table when CHILD_SURFACES_TABLE names a path', () => {
    const out = process.env.CHILD_SURFACES_TABLE
    if (out === undefined || out === '') return
    writeFileSync(out, buildSurfaceTable())
    expect(buildSurfaceTable()).toContain('| Role | Source |')
  })
})


describe('trusted role tool denies (spawn filter)', () => {
  const registry = listRoleRegistry(undefined)
  const fixer = registry.fixer
  if (fixer === undefined) throw new Error('fixer role missing')
  const audit = { isKnown: () => true, warn: () => {} }

  it('feeds an explicit operator role tool deny into the child restrict() deny list', () => {
    const document = {
      permissions: { agents: { fixer: { tools: { read: 'deny', bash: 'deny', write: 'allow', [RUN_CODE_NAME]: 'deny' } } } },
    }
    const filter = childToolFilter(undefined, document as never, 'fixer', fixer, audit)
    expect(filter.deny).toContain('read')
    expect(filter.deny).toContain('bash')
    expect(filter.deny).toContain(RUN_CODE_NAME)
    expect(filter.deny).not.toContain('write') // an allow row does not become a deny
  })

  it('keeps the deny backstop when an operator availability allowlist is present', () => {
    const document = {
      permissions: { agents: { fixer: { available: ['read', 'bash'], tools: { read: 'deny' } } } },
    }
    const filter = childToolFilter(undefined, document as never, 'fixer', fixer, audit)
    expect(filter.allow).toContain('read')
    expect(filter.deny).toContain('read') // restrict(): deny wins over allow
  })

  it('returns an explicit run_code deny for Oracle, evidence, and council spawn role ids', () => {
    // The Oracle, evidence research (explorer/librarian), and council seats
    // (debater/referee/chair/broker/curator) merge this helper's result into
    // their child toolFilter; the reserved transport is no longer excluded.
    const roles = ['oracle', 'explorer', 'librarian', 'debater', 'referee', 'chair', 'broker', 'curator']
    const agents = Object.fromEntries(roles.map(role => [role, { tools: { run_code: 'deny' } }]))
    const document = { permissions: { agents } }
    for (const role of roles) expect(configuredRoleToolDenies(document, role)).toEqual(['run_code'])
  })
})
