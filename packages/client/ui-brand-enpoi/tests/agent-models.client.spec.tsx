// @vitest-environment jsdom
/**
 * Agent Models tab: the seat list is derived from the settings-backed role
 * registry plus persona-assigned roles, so a user-defined registry role grows
 * the fleet, `seat: false` hides one, and a persona-only row survives.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { fireEvent, render, screen, cleanup, waitFor } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { AgentModelsBody } from '../src/client/AgentModelsBody.tsx'
import { mergeRoleRegistry, type FleetCouncil, type RoleRegistryMap } from '../src/client/role-registry.ts'
import { brandT } from './brand-i18n.client.ts'
import type { PersonaMap } from '../src/client/persona-store.ts'

/** One live model directory face over a single-provider catalog. */
function directoryFace() {
  return {
    available: true,
    directory: createSnapshotStore<ModelDirectoryState>({
      current: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      routable: true,
      groups: [{
        id: 'deepseek-official',
        name: 'DeepSeek',
        models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash' }],
      }],
      failures: [],
      pending: null,
      status: 'ready',
      error: null,
    }),
    load: vi.fn(),
  }
}

function mount(
  registry: RoleRegistryMap,
  personas: PersonaMap = {},
  face: ReturnType<typeof directoryFace> | null = null,
  t: (key: string, params?: Record<string, unknown>) => string = key => key,
  councils: readonly FleetCouncil[] = [],
  keeperChain = 'free',
  summarizer: { provider: string; model: string; chain?: string } | null = null,
  spies: { assignSummarizer?: ReturnType<typeof vi.fn>; clearSummarizer?: ReturnType<typeof vi.fn> } = {},
): void {
  const props = {
    sessionId: 'session-1',
    useTabInfo: () => ({ tab: { actions: { openTab: vi.fn() } } }),
    usePersonaAssignments: (selector: (value: PersonaMap) => unknown) => selector(personas),
    useRoleRegistry: (selector: (value: RoleRegistryMap) => unknown) => selector(registry),
    useCouncilRegistry: (selector: (value: readonly FleetCouncil[]) => unknown) => selector(councils),
    useContextSettings: (selector: (value: unknown) => unknown) => selector({ keeperChain, summarizer }),
    resolveDirectory: () => face,
    ensureCouncils: vi.fn(),
    assignPersona: vi.fn(),
    assignKeeper: vi.fn(),
    assignSummarizer: spies.assignSummarizer ?? vi.fn(),
    clearSummarizer: spies.clearSummarizer ?? vi.fn(),
    clearPersona: vi.fn(),
    t: brandT,
    modelT: t,
  } as unknown as Parameters<typeof AgentModelsBody>[0]
  render(<AgentModelsBody {...props} />)
}

afterEach(() => {
  cleanup()
})

describe('AgentModelsBody — dynamic fleet', () => {
  it('groups the shipped registry seats by their registry group', () => {
    mount(mergeRoleRegistry(undefined))

    expect(screen.getByText('BACKGROUND & SUPERVISION')).toBeTruthy()
    expect(screen.getByText('SPECIALIST WORKERS')).toBeTruthy()
    expect(screen.getByText('The Oracle')).toBeTruthy()
    expect(screen.getByText('Designer')).toBeTruthy()
    expect(screen.queryByText('COUNCIL')).toBeNull()
    // 5 registry seats + the always-rendered designated keeper and compaction seats.
    expect(screen.getByText('7 seats')).toBeTruthy()
    expect(screen.getByText('Context Keeper')).toBeTruthy()
  })

  it('grows with a user-defined registry role, hides seat:false, and keeps persona-only rows', () => {
    const registry = mergeRoleRegistry({
      muse: { label: 'The Muse', group: 'council', seat: true },
      ghost: { label: 'Ghost', group: 'specialists', seat: false },
    })
    mount(registry, { keeper: null, 'my-role': null })

    expect(screen.getByText('COUNCIL')).toBeTruthy()
    expect(screen.getByText('The Muse')).toBeTruthy()
    // seat: false hides the seat while the role itself stays registered.
    expect(screen.queryByText('Ghost')).toBeNull()
    // Persona-assigned ids with no registry entry keep their shipped rows.
    expect(screen.getByText('Context Keeper')).toBeTruthy()
    // An unknown persona-assigned id is title-cased into a seat.
    expect(screen.getByText('My Role')).toBeTruthy()
    // 5 registry seats + muse + keeper + my-role + the designated compaction seat.
    expect(screen.getByText('9 seats')).toBeTruthy()
  })

  it('renders one group per live council under its own label, arbiters shared', () => {
    const councils: FleetCouncil[] = [
      {
        id: 'roundtable',
        label: 'Architecture Roundtable',
        seats: [
          { id: 'skeptic', label: 'Skeptic' },
          { id: 'architect', label: 'Architect' },
          { id: 'pragmatist', label: 'Pragmatist' },
        ],
        arbiters: ['referee', 'chair'],
      },
      {
        id: 'chorus',
        label: 'Idea Chorus',
        seats: [
          { id: 'visionary', label: 'Visionary' },
          { id: 'experiencer', label: 'Experiencer' },
          { id: 'integrator', label: 'Integrator' },
        ],
        arbiters: ['referee', 'chair'],
      },
    ]
    mount(mergeRoleRegistry(undefined), { referee: null, chair: null }, null, undefined, councils)

    expect(screen.getByText('Architecture Roundtable')).toBeTruthy()
    expect(screen.getByText('Idea Chorus')).toBeTruthy()
    expect(screen.getByText('COUNCIL')).toBeTruthy()
    expect(screen.getByText('Skeptic')).toBeTruthy()
    expect(screen.getByText('Integrator')).toBeTruthy()
    // Arbiters serve both councils but render once each, in the shared group.
    expect(screen.getAllByText('Referee')).toHaveLength(1)
    expect(screen.getAllByText('Chair')).toHaveLength(1)
    // 5 registry seats + 6 council seats + 2 arbiters + the designated keeper/compaction seats.
    expect(screen.getByText('15 seats')).toBeTruthy()
  })

  it('renders a seat two councils list once and skips a council with zero seats', () => {
    const councils: FleetCouncil[] = [
      { id: 'alpha', label: 'Alpha Council', seats: [{ id: 'shared-seat', label: 'Shared Seat' }] },
      { id: 'beta', label: 'Beta Council', seats: [{ id: 'shared-seat', label: 'Shared Seat' }] },
      { id: 'empty', label: 'Empty Council', seats: [], arbiters: [] },
    ]
    mount(mergeRoleRegistry(undefined), { 'stray-seat': null }, directoryFace(), undefined, councils)

    expect(screen.getAllByText('Shared Seat')).toHaveLength(1)
    // The duplicate row is still a real assignment row with its picker.
    expect(screen.getAllByRole('button', { name: 'Inherit' }).length).toBeGreaterThan(0)
    expect(screen.queryByText('Empty Council')).toBeNull()
    // A persona-only seat no council or registry claims lands in Ungrouped.
    expect(screen.getByText('UNGROUPED')).toBeTruthy()
    expect(screen.getByText('Stray Seat')).toBeTruthy()
  })

  it('keeps every cleared seat row and labels the unassigned state', async () => {
    // Explicit nulls are the cleared (inherit) state — the row must stay.
    mount(mergeRoleRegistry(undefined), { oracle: null, fixer: null, keeper: null }, directoryFace())

    expect(screen.getByText('The Oracle')).toBeTruthy()
    expect(screen.getByText('Fixer')).toBeTruthy()
    expect(screen.getByText('Context Keeper')).toBeTruthy()
    // The compaction seat is always rendered, assigned or not.
    expect(screen.getByText('CTX Summarizer')).toBeTruthy()
    // Cleared registry rows + the always-rendered compaction row show the
    // explicit inherit placeholder (5 registry seats + compaction).
    expect(screen.getAllByRole('button', { name: 'Inherit' }).length).toBe(6)
    // The keeper shows a neutral placeholder until the group registry resolves,
    // then the canonical Keeper chain (its real setting), not personas.
    expect(await screen.findByRole('button', { name: /free/i })).toBeTruthy()
  })

  it('keeps the summarizer route rationale in an accessible disclosure', () => {
    mount(mergeRoleRegistry(undefined), { keeper: null }, directoryFace())
    expect(screen.queryByText(/context summarizer/)).toBeNull()
    fireEvent.click(screen.getByText('Why the summarizer route matters'))
    expect(screen.getByText(/context summarizer/)).toBeTruthy()
  })

  it('labels the keeper built-in default exactly', async () => {
    mount(mergeRoleRegistry(undefined), { keeper: null }, directoryFace())

    expect(await screen.findByRole('button', { name: /free/i })).toBeTruthy()
    // Every other unassigned seat keeps the inherit label.
    expect(screen.getAllByRole('button', { name: 'Inherit' }).length).toBe(6)
  })

  it('renders the embedded picker through the injected model translator, not raw keys', async () => {
    const CHAINS = {
      stable: {
        id: 'stable',
        label: 'Stable',
        links: [
          { provider: 'antigravity', model: 'gemini-3.8-flash-tiered' },
          { provider: 'opencode-go', model: 'mimo-v2.5' },
        ],
        members: [
          { provider: 'antigravity', model: 'gemini-3.8-flash-tiered' },
          { provider: 'opencode-go', model: 'mimo-v2.5' },
        ],
      },
    }
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { method: string }
      if (body.method === 'enpoiRoles.list') {
        return new Response(JSON.stringify({ result: { ok: true, value: { roles: [] } } }), { status: 200 })
      }
      // The picker reads the host's resolved-group projection through the
      // settings artifact channel, not the raw `chains` document.
      return new Response(JSON.stringify({
        result: { ok: true, value: { revision: 1, changed: true, value: CHAINS } },
      }), { status: 200 })
    }))
    const translations: Record<string, string> = {
      'trigger.fallback': 'Select model',
      'menu.aria': 'Model and reasoning effort',
      'group.groups': 'Groups',
      'group.model': '{count} model',
      'group.models': '{count} models',
      'effort.providerDefault': 'Default',
    }
    const t = vi.fn((key: string, params?: Record<string, unknown>) => {
      const template = translations[key] ?? key
      return params === undefined
        ? template
        : template.replace(/\{(\w+)\}/g, (_match, name: string) => name in params ? String(params[name]) : _match)
    })
    try {
      mount(mergeRoleRegistry(undefined), {}, directoryFace(), t)
      // Unassigned seats show the override placeholder; the first row's picker
      // is the embedded ModelSelect under test.
      fireEvent.click(screen.getAllByRole('button', { name: 'Inherit' })[0]!)

      // The Groups title and the per-chain "n models" subtitle come from the
      // model namespace the composition binds, never from the raw key.
      expect(await screen.findByText('Groups')).toBeTruthy()
      expect(await screen.findByText('Stable')).toBeTruthy()
      await waitFor(() => { expect(screen.getByText('2 models')).toBeTruthy() })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reads the canonical Keeper chain instead of a personas.keeper duplicate', () => {
    mount(mergeRoleRegistry(undefined), {}, directoryFace(), undefined, [], 'openai/gpt-5.2')

    // The keeper row shows the Context settings value; no inherit fallback.
    expect(screen.getByRole('button', { name: 'openai/gpt-5.2' })).toBeTruthy()
  })

  it('reads the summariser from the same Context store Settings → Context writes', () => {
    const clearSummarizer = vi.fn()
    // The persona map is empty: the only source of the route is the Context
    // settings view (personas.compaction), so a match proves one canonical store.
    mount(mergeRoleRegistry(undefined), {}, directoryFace(), undefined, [], 'free', {
      provider: 'local',
      model: 'qwen3-32b',
      chain: 'free',
    }, { clearSummarizer })

    expect(screen.getByTitle('CTX Summarizer — assigned: local/qwen3-32b')).toBeTruthy()
    fireEvent.click(screen.getByTitle('Reset CTX Summarizer to Inherit (no explicit model)'))
    expect(clearSummarizer).toHaveBeenCalledTimes(1)
  })
})
