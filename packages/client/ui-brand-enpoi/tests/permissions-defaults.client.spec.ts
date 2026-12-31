/**
 * Parity guard for the generated permissions mirror.
 *
 * The client cannot runtime-import the host policy resolver (a different
 * repository/profile package), so the shipped defaults are mirrored into
 * `src/client/permissions-defaults.generated.ts` and this spec fails whenever
 * that mirror drifts from the sources it was generated from:
 *
 *   - host policy defaults/exemptions (`$DSH_HOST_POLICY_FILE` or the profile
 *     bundled with this checkout, `profile/web`; an install without the bundle
 *     falls back to `$DSH_HOME/profiles/web`);
 *   - the fork's child role tables (`packages/subagent/tool-subagent`);
 *   - the shipped preset inventory
 *     (`scripts/tool-inventory/expected-orchestrator.json`).
 *
 * The host repository's `tool-defaults-completeness.spec.ts` verifies the
 * embedded `HOST_DEFAULTS_DIGEST` from the other side, so a host default
 * change fails there until the mirror is regenerated too.
 *
 * When the canonical profile file is absent (a checkout without a profile
 * tree), the source-derived comparisons are skipped and the committed
 * data's internal contract is asserted instead — mirroring the host
 * completeness guard's "when the canonical directory exists" posture.
 */

import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  HOST_DEFAULTS_DIGEST,
  MIRROR_SOURCE_DIGEST,
  OPERATOR_SURFACE,
  READ_ONLY_VETO_TOOLS,
  ROLE_CHILD_DENY,
  SHARED_CHILD_DENY,
  SHARED_CHILD_KEEP,
  SHIPPED_SEAT_TOOL_DENY,
  SHIPPED_SEAT_TOOL_POLICY,
  SHIPPED_TOOL_DEFAULT_EXEMPTIONS,
  SHIPPED_TOOL_DEFAULTS,
  SHIPPED_TOOL_GROUP_CATALOG,
} from '../src/client/permissions-defaults.generated.ts'
import {
  BUILT_ROLE_SURFACE,
  buildPermissionToolRows,
  effectivePolicy,
  KEPT_BY_EVERY_ROLE,
  MAIN_AGENT_IDS,
  POLICY_FAMILIES,
  rowPolicyState,
  shippedPolicyFor,
} from '../src/client/permissions-model.ts'
import { buildMirrorData, buildRepoMirrorData, checkMirror, mirrorPaths } from '../scripts/generate-permissions-mirror.ts'

/**
 * The integrated roster tools the shipped operator inventory advertises.
 * `exit_plan_mode` is deliberately absent: plan-mode registers it with a
 * step-time condition (advertised only while a plan-mode step is active), so
 * the default inventory fixture does not carry it.
 */
const INTEGRATED_TOOLS = [
  'answer_child', 'escalate_to_user', 'board_read', 'board_write',
  'oracle_review', 'council_list', 'memory_save', 'session_search',
  'tool_groups', 'cordis_inspect', 'plugin_manager',
  'settings_describe', 'settings_mutate',
] as const

/** The tools the creator tool group presents to the creator seat alone. */
const CREATOR_ONLY: readonly string[] = ['cordis_inspect', 'plugin_manager', 'settings_describe', 'settings_mutate']

/** The first-party on-demand peer family the host documents as exempt. */
const PEER_TOOLS = ['peer_status', 'peer_sessions', 'peer_models', 'peer_switch_model', 'peer_ask', 'peer_asks', 'peer_answer', 'peer_cancel'] as const

const HOST_PRESENT = existsSync(mirrorPaths().hostPolicy) && existsSync(mirrorPaths().roleSource)

describe('permissions mirror parity', () => {
  it('matches the canonical sources byte for byte when the deployment profile is present', () => {
    const result = checkMirror()
    if (result.skipped) {
      // No host profile on this machine: the committed mirror still has to be
      // internally coherent (asserted by the suites below).
      expect(existsSync(mirrorPaths().hostPolicy)).toBe(false)
      return
    }
    expect(result.ok, 'the mirror drifted from its sources — regenerate with:\n' +
      '  pnpm exec tsx packages/client/ui-brand-enpoi/scripts/generate-permissions-mirror.ts --write').toBe(true)
  })

  it('matches the harness-owned role tables and preset inventory', () => {
    const repo = buildRepoMirrorData(mirrorPaths())
    expect(SHARED_CHILD_KEEP).toEqual(repo.sharedChildKeep)
    expect(SHARED_CHILD_DENY).toEqual(repo.sharedChildDeny)
    expect(ROLE_CHILD_DENY).toEqual(repo.roleChildDeny)
    expect(OPERATOR_SURFACE).toEqual(repo.operatorSurface)
    expect(KEPT_BY_EVERY_ROLE).toEqual(repo.sharedChildKeep)
  })

  it('embeds digests of the exact payload the canonical sources produce', () => {
    if (!HOST_PRESENT) return
    const { data, hostDefaultsDigest, mirrorSourceDigest } = buildMirrorData(mirrorPaths())
    expect(HOST_DEFAULTS_DIGEST).toBe(hostDefaultsDigest)
    expect(MIRROR_SOURCE_DIGEST).toBe(mirrorSourceDigest)
    expect(SHIPPED_TOOL_DEFAULTS).toEqual(data.shippedToolDefaults)
    expect(SHIPPED_TOOL_DEFAULT_EXEMPTIONS).toEqual(data.shippedToolDefaultExemptions)
    expect(READ_ONLY_VETO_TOOLS).toEqual(data.readOnlyVetoTools)
    expect(SHIPPED_TOOL_GROUP_CATALOG).toEqual(data.toolGroups)
    expect(SHIPPED_SEAT_TOOL_DENY).toEqual(data.seatToolDeny)
    expect(SHIPPED_SEAT_TOOL_POLICY).toEqual(data.seatToolPolicy)
    expect(READ_ONLY_VETO_TOOLS).toEqual(expect.arrayContaining(['peer_switch_model', 'peer_ask', 'peer_answer', 'peer_cancel']))
    for (const readTool of ['peer_status', 'peer_sessions', 'peer_models', 'peer_asks']) {
      expect(READ_ONLY_VETO_TOOLS).not.toContain(readTool)
    }
  })

  it('keeps the exemption list documented and non-overlapping with explicit rows', () => {
    expect(SHIPPED_TOOL_DEFAULT_EXEMPTIONS.map(entry => entry.prefix)).toEqual(
      expect.arrayContaining(['custom_', 'mcp__', 'peer_']),
    )
    for (const exemption of SHIPPED_TOOL_DEFAULT_EXEMPTIONS) {
      expect(exemption.prefix.length, 'exemption prefix must be non-empty').toBeGreaterThan(0)
      expect(exemption.reason.length, `exemption ${exemption.prefix} needs a reason`).toBeGreaterThan(20)
      const explicit = Object.keys(SHIPPED_TOOL_DEFAULTS).filter(tool =>
        tool.startsWith(exemption.prefix) && !(exemption.except ?? []).includes(tool))
      expect(explicit, `an explicit row inside exempted family ${exemption.prefix} is dead code`).toEqual([])
    }
  })
})

describe('shipped defaults drive the client decision', () => {
  it('reads job_kill as ask, the host decision, instead of the stale allow', () => {
    expect(SHIPPED_TOOL_DEFAULTS.job_kill).toBe('ask')
    expect(shippedPolicyFor('job_kill')).toBe('ask')
  })

  it('classifies the integrated roster tools with the host decisions', () => {
    const allow = INTEGRATED_TOOLS.filter(tool => shippedPolicyFor(tool) === 'allow')
    expect([...allow].sort()).toEqual(
      [...INTEGRATED_TOOLS].filter(tool => tool !== 'settings_mutate').sort(),
    )
    expect(shippedPolicyFor('settings_mutate')).toBe('ask')
    expect(shippedPolicyFor('settings_describe')).toBe('allow')
    for (const tool of INTEGRATED_TOOLS) {
      expect(Object.hasOwn(SHIPPED_TOOL_DEFAULTS, tool), `${tool} has no shipped row`).toBe(true)
    }
  })

  it('accounts for the first-party on-demand peer tools through the documented family exemption', () => {
    for (const tool of PEER_TOOLS) {
      expect(Object.hasOwn(SHIPPED_TOOL_DEFAULTS, tool), `${tool} must not carry a hand row`).toBe(false)
      expect(shippedPolicyFor(tool), `${tool} falls through to the ask default`).toBeUndefined()
    }
  })

  it('mirrors SHIPPED_SEAT_TOOL_POLICY so orchestrator shows allow while other seats and global show ask (U-01)', () => {
    for (const tool of PEER_TOOLS) {
      expect(shippedPolicyFor(tool, 'orchestrator'), `orchestrator seat ${tool}`).toBe('allow')
      expect(effectivePolicy({}, 'orchestrator', tool), `orchestrator effective ${tool}`).toBe('allow')
      expect(effectivePolicy({}, undefined, tool), `global effective ${tool}`).toBe('ask')
      for (const seat of MAIN_AGENT_IDS) {
        if (seat === 'orchestrator') continue
        expect(shippedPolicyFor(tool, seat), `${seat} seat ${tool}`).toBeUndefined()
        expect(effectivePolicy({}, seat, tool), `${seat} effective ${tool}`).toBe('ask')
      }
      // Operator global or agent overrides still win over the seat policy.
      expect(effectivePolicy({ tools: { [tool]: 'ask' } }, 'orchestrator', tool)).toBe('ask')
      expect(effectivePolicy({ agents: { orchestrator: { tools: { [tool]: 'deny' } } } }, 'orchestrator', tool)).toBe('deny')
    }
    for (const id of ['sessions_*', 'devices_*']) {
      const family = POLICY_FAMILIES.find(candidate => candidate.id === id)
      expect(family, id).toBeDefined()
      const row = { id: family!.id, name: family!.name, kind: 'family' as const, members: family!.members }
      expect(rowPolicyState({}, 'orchestrator', row).effective, id).toBe('allow')
      expect(rowPolicyState({}, 'creator', row).effective, id).toBe('ask')
      expect(rowPolicyState({}, undefined, row).effective, id).toBe('ask')
    }
  })

  it('keeps live tools of another group out of a family that shares their prefix', () => {
    const live = SHIPPED_TOOL_GROUP_CATALOG
      .filter(group => group.id === 'sessions' || group.id === 'devices')
      .flatMap(group => [...group.members])
    const rows = buildPermissionToolRows(undefined, [], [...live, 'peer_future_tool'])
    const sessions = rows.find(row => row.id === 'sessions_*')!.members ?? []
    const devices = rows.find(row => row.id === 'devices_*')!.members ?? []
    expect(devices).toContain('peer_exec')
    expect(sessions).not.toContain('peer_exec')
    expect(sessions.filter(tool => devices.includes(tool))).toEqual([])
    // A tool no group claims still folds into the family with its prefix.
    expect(sessions).toContain('peer_future_tool')
  })

  it('shows the asking council register as its own row, not behind the allow-classified Councils family', () => {
    const rows = buildPermissionToolRows(undefined, [], ['council_list', 'council_register'])
    const family = rows.find(row => row.id === 'councils_*')!
    expect(family.members).toEqual(['council_list', 'oracle_review', 'request_evidence'])
    const register = rows.find(row => row.id === 'council_register')!
    expect(register.kind).toBe('tool')
    const state = rowPolicyState({}, undefined, register)
    expect(state.effective).toBe('ask')
    expect(state.provenance).toBe('inherit (default)')
  })
})

describe('role-surface mirror', () => {
  it('takes the shared operator surface from the host preset inventory', () => {
    // The generated inventory is the orchestrator's default advertised
    // surface; the seat's own catalog groups (here the root-only tuning
    // family) extend it as attachable tools.
    const seatOwned = SHIPPED_TOOL_GROUP_CATALOG
      .filter(group => group.enabled && [...(group.seats ?? []), ...group.preAttach].includes('orchestrator'))
      .flatMap(group => group.members)
    const expectedOrchestrator = [...new Set([...OPERATOR_SURFACE, ...seatOwned])]
    expect(BUILT_ROLE_SURFACE.orchestrator).toEqual(expectedOrchestrator)
    expect(BUILT_ROLE_SURFACE.sysadmin).toEqual(expectedOrchestrator)
    for (const tool of INTEGRATED_TOOLS) {
      if (CREATOR_ONLY.includes(tool)) continue
      expect(OPERATOR_SURFACE, `${tool} missing from the shared operator surface`).toContain(tool)
    }
    for (const tool of CREATOR_ONLY) {
      expect(OPERATOR_SURFACE, `${tool} leaked into the shared operator surface`).not.toContain(tool)
    }
  })

  it('extends the creator seat with the creator tool group and keeps the seat deny absent from every seat', () => {
    // The creator-only group pre-attaches to the creator alone: the creator
    // surface is the shared inventory plus the three harness-authoring tools.
    for (const tool of CREATOR_ONLY) {
      expect(BUILT_ROLE_SURFACE.creator, `${tool} missing from the creator surface`).toContain(tool)
      expect(BUILT_ROLE_SURFACE.orchestrator).not.toContain(tool)
      expect(BUILT_ROLE_SURFACE.sysadmin).not.toContain(tool)
    }
    // The creator surface is the shared inventory plus every enabled catalog
    // group the creator owns (seats OR preAttach), minus its seat deny. The
    // Connections group joined that set, so derive it from the catalog instead
    // of a hand-maintained extra count.
    const creatorOwned = SHIPPED_TOOL_GROUP_CATALOG
      .filter(group => group.enabled && [...(group.seats ?? []), ...group.preAttach].includes('creator'))
      .flatMap(group => group.members)
    const expectedCreator = new Set([...OPERATOR_SURFACE, ...creatorOwned])
    const creatorDenied: readonly string[] = SHIPPED_SEAT_TOOL_DENY.creator ?? []
    for (const denied of creatorDenied) expectedCreator.delete(denied)
    expect([...(BUILT_ROLE_SURFACE.creator ?? [])].sort()).toEqual([...expectedCreator].sort())
    // The seat guard is the execution backstop; a shipped surface never names
    // a tool its own seat denies.
    for (const [seat, denied] of Object.entries(SHIPPED_SEAT_TOOL_DENY)) {
      for (const tool of denied) {
        expect(BUILT_ROLE_SURFACE[seat], `${seat} surfaces its own denied ${tool}`).not.toContain(tool)
      }
    }
  })

  it('derives the policy families from the shipped tool-group catalog', () => {
    const groups = new Map(SHIPPED_TOOL_GROUP_CATALOG.map(group => [group.id, group]))
    for (const family of POLICY_FAMILIES) {
      const group = groups.get(family.id.replace(/_?\*$/, ''))
      expect(group, `${family.id} names no catalog group`).toBeDefined()
      expect(family.name).toBe(group?.label)
      for (const member of family.members) {
        expect(group?.members, `${family.id} member ${member} is not in ${group?.id}`).toContain(member)
        for (const other of family.members) {
          expect(shippedPolicyFor(other) ?? 'ask', `${family.id} folds mixed policies`).toBe(shippedPolicyFor(member) ?? 'ask')
        }
      }
      for (const excluded of family.exclude ?? []) {
        // Either this group's own differing-policy tool, or another group's
        // tool that happens to share the family prefix.
        const foreign = SHIPPED_TOOL_GROUP_CATALOG.some(other => other.id !== group?.id && other.members.includes(excluded))
        expect(group?.members.includes(excluded) === true || (foreign && family.prefix !== undefined && excluded.startsWith(family.prefix)),
          `${family.id} excludes an unrelated tool ${excluded}`).toBe(true)
        expect(family.members).not.toContain(excluded)
      }
    }
  })

  it('derives the whiteboard keep list from the host table', () => {
    expect(KEPT_BY_EVERY_ROLE).toEqual(SHARED_CHILD_KEEP)
    expect(SHARED_CHILD_KEEP.length).toBeGreaterThan(0)
  })

  it('never surfaces a tool the host hard-denies for a child role', () => {
    for (const [role, surface] of Object.entries(BUILT_ROLE_SURFACE)) {
      if (MAIN_AGENT_IDS.includes(role)) continue
      const denied = new Set([
        ...SHARED_CHILD_DENY.filter(name => !((role === 'oracle' || role === 'librarian') && name === 'subagent')),
        ...(ROLE_CHILD_DENY[role] ?? []),
      ].filter(name => !SHARED_CHILD_KEEP.includes(name)))
      const promised = surface.filter(name => denied.has(name))
      expect(promised, `${role} surfaces host-denied tools`).toEqual([])
    }
  })

  it('never surfaces a tool the creator-only seat guard refuses to a child parent', () => {
    // A delegated child carries its parent's preset, so every main seat is a
    // possible execution role for every child surface. The seat guard is the
    // refusal source the child tables must not fight: orchestrator and sysadmin
    // deny the harness-authoring trio to their children.
    const parentSeats = Object.keys(SHIPPED_SEAT_TOOL_DENY)
    for (const [role, surface] of Object.entries(BUILT_ROLE_SURFACE)) {
      const seats = MAIN_AGENT_IDS.includes(role) ? [role] : parentSeats
      for (const seat of seats) {
        const denied = SHIPPED_SEAT_TOOL_DENY[seat] ?? []
        const promised = surface.filter(name => denied.includes(name))
        expect(promised, `${role} surfaces tools seat ${seat} refuses`).toEqual([])
      }
    }
  })

  it('never surfaces review_run outside the reviewer seats', () => {
    // `review_run` is allow for the reviewer/oracle seats and a named deny for
    // every other role (host `REVIEW_ROLES` in
    // `profiles/web/packages/enpoi-capabilities/src/policy.ts`). The shipped
    // surfaces stay conservative: no role fixture carries it today, and a
    // non-reviewer fixture that ever adds it fails here.
    const reviewerRoles = new Set(['oracle', 'reviewer', 'critic', 'referee', 'chair', 'skeptic', 'architect', 'pragmatist'])
    for (const [role, surface] of Object.entries(BUILT_ROLE_SURFACE)) {
      if (reviewerRoles.has(role)) continue
      expect(surface, `${role} surfaces reviewer-exec`).not.toContain('review_run')
    }
  })

  it('never surfaces a member of a seat-restricted tool group to another seat', () => {
    // The creator group is the only `seats`-restricted family: its three tools
    // are the creator's own surface and stay absent from every other role.
    for (const [role, surface] of Object.entries(BUILT_ROLE_SURFACE)) {
      for (const group of SHIPPED_TOOL_GROUP_CATALOG) {
        if (group.seats === undefined || group.seats.includes(role)) continue
        const promised = surface.filter(name => group.members.includes(name))
        expect(promised, `${role} surfaces ${group.id}-restricted tools`).toEqual([])
      }
    }
  })
})
