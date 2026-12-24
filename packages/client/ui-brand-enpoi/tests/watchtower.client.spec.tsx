// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { WatchtowerView, type WatchtowerViewProps } from '../src/client/WatchtowerView.tsx'
import { TheMarkTaskCard } from '../src/client/TheMarkTaskCard.tsx'
import { TheMarkTaskCardAdapter } from '../src/client/TheMarkTaskCardAdapter.tsx'
import { useDisclosure } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/use-disclosure.ts'
import { brandT } from './brand-i18n.client.ts'
import type { ToolResultNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'

describe('Enpoi Harness UI — Watchtower & TheMarkTaskCard', () => {
  afterEach(() => {
    cleanup()
  })

  it('renders the keeper brief sections from live projection data only (UI-1, zero hardcoding)', () => {
    const mockProjections: Record<string, unknown> = {
      livingBrief: {
        asOfSeq: 42,
        freshness: 'live',
        prose: {
          text: [
            '🎯 ACTIVE GOAL & CORE TRAJECTORY:',
            '- Ship the Phase 5 minimal Watchtower.',
            '',
            '📚 DOCUMENTATION & SPECIFICATIONS:',
            '- ~/dsh-migration/39-phase5-ui-experience-plan.md',
            '',
            '🏛 ARCHITECTURAL INVARIANTS:',
            '- Sandbox: workspace-write; approvals ask.',
            '- Skills load explicitly.',
            '',
            '🚫 REJECTED APPROACHES:',
            '- No docked headers over composer.',
            '',
            '⚡ BLOCKERS:',
            '- None open.',
          ].join('\n'),
        },
        filesTouched: ['/home/adam/plan.md'],
      },
      oracleScorecard: { status: 'approved' },
      councilState: { status: 'consensus' },
      memoryLedger: { committedCount: 43 },
    }

    render(
      <WatchtowerView t={brandT}
        sessionId="session-test-123"
        useSession={selector => selector({ displayTitle: 'Test Session', sessionId: 'session-test-123' })}
        useProjection={<T,>(key: string): T => mockProjections[key] as T}
      />,
    )

    expect(screen.getByText('Ship the Phase 5 minimal Watchtower.')).toBeTruthy()
    expect(screen.getByText('~/dsh-migration/39-phase5-ui-experience-plan.md')).toBeTruthy()
    expect(screen.getByText('Sandbox: workspace-write; approvals ask.')).toBeTruthy()
    expect(screen.getByText('No docked headers over composer.')).toBeTruthy()
    expect(screen.getByText('None open.')).toBeTruthy()
    expect(screen.getByText('43')).toBeTruthy()
  })

  it('shows the idle keeper empty state when no brief exists — never invented copy', () => {
    render(
      <WatchtowerView t={brandT}
        sessionId="session-test-123"
        useSession={selector => selector({ displayTitle: 'Fresh', sessionId: 'session-test-123' })}
        useProjection={<T,>(): T => undefined as T}
      />,
    )
    expect(screen.getByText(/keeper idle/i)).toBeTruthy()
  })

  it('renders the v2 Keeper block, source, route and compartments — never the legacy brief', async () => {
    const mockProjections: Record<string, unknown> = {
      liveBrief: undefined,
      livingBrief: {
        asOfSeq: 7,
        freshness: 'stale',
        prose: { text: '🎯 LEGACY-GOAL:\n- old prose' },
      },
      keeperBlock: {
        block: { version: 5, text: '## Current state\n- KEEPER-BLOCK', createdAt: Date.parse('2026-12-13T10:00:00.000Z'), source: 'keeper' },
        route: 'opencode-go/deepseek-v4.1-flash',
        compartments: [{
          id: 'c1', title: 'Fold one', tier: 'keeper', deterministic: false,
          seqFrom: 10, seqTo: 19, createdAt: Date.parse('2026-12-13T10:01:00.000Z'),
          route: 'opencode-go/deepseek-v4.1-flash', body: 'COMPARTMENT-BODY',
        }],
      },
    }
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('enpoiWhiteboard/read')) {
        return { ok: true, json: async () => ({ result: { ok: true, value: { ok: true, text: '', version: 0, tokens: 0, budget: 0, overBudget: false, migrated: false, updatedAt: 0 } } }) }
      }
      return {
        ok: true,
        json: async () => ({
          result: {
            ok: true,
            value: { namespaces: [{ ns: 'enpoi-orchestration', value: { parameters: { context: { engine: 'v2' } } } }] },
          },
        }),
      }
    }))
    render(
      <WatchtowerView t={brandT}
        sessionId="session-test-123"
        useSession={selector => selector({ displayTitle: 'V2 Session', sessionId: 'session-test-123' })}
        useProjection={<T,>(key: string): T => mockProjections[key] as T}
      />,
    )
    await vi.waitFor(() => { expect(screen.getByText('KEEPER-BLOCK')).toBeTruthy() })
    expect(screen.getByText('v2')).toBeTruthy()
    expect(screen.getByText('source keeper')).toBeTruthy()
    expect(screen.getByText('route opencode-go/deepseek-v4.1-flash')).toBeTruthy()
    expect(screen.getByText(/Compartments · 1/)).toBeTruthy()
    expect(screen.getByText(/Fold one/)).toBeTruthy()
    expect(screen.queryByText('LEGACY-GOAL:')).toBeNull()
    vi.unstubAllGlobals()
  })

  it('falls back to a direct projections read when the cached list lacks keeperBlock', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('session/projections')) {
        return {
          ok: true,
          json: async () => ({
            result: {
              ok: true,
              value: {
                kind: 'sequenced',
                values: {
                  keeperBlock: {
                    block: { version: 2, text: '## Current state\n- FALLBACK-KEEPER', createdAt: 1, source: 'deterministic' },
                    compartments: [],
                  },
                },
              },
            },
          }),
        }
      }
      if (url.includes('enpoiWhiteboard/read')) {
        return { ok: true, json: async () => ({ result: { ok: true, value: { ok: true, text: '', version: 0, tokens: 0, budget: 0, overBudget: false, migrated: false, updatedAt: 0 } } }) }
      }
      return {
        ok: true,
        json: async () => ({
          result: { ok: true, value: { namespaces: [{ ns: 'enpoi-orchestration', value: { parameters: { context: { engine: 'v2' } } } }] } },
        }),
      }
    }))
    render(
      <WatchtowerView t={brandT}
        sessionId="session-persisted-1"
        useSession={selector => selector({ displayTitle: 'Persisted', sessionId: 'session-persisted-1' })}
        useProjection={<T,>(): T => undefined as T}
      />,
    )
    await vi.waitFor(() => { expect(screen.getByText('FALLBACK-KEEPER')).toBeTruthy() })
    expect(screen.getByText('source deterministic')).toBeTruthy()
    vi.unstubAllGlobals()
  })

  it('falls back to a direct projections read for livingBrief as well as keeperBlock', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('session/projections')) {
        return {
          ok: true,
          json: async () => ({
            result: {
              ok: true,
              value: {
                kind: 'sequenced',
                values: {
                  keeperBlock: {
                    block: { version: 3, text: '## Current state\n- FALLBACK-KEEPER-AND-BRIEF', createdAt: 1, source: 'keeper' },
                    compartments: [],
                  },
                  livingBrief: {
                    asOfSeq: 42,
                    freshness: 'live',
                    prose: { text: 'GOAL:\n- fallback prose goal' },
                    decisions: [{ text: 'fallback decision' }],
                    blockers: [{ text: 'fallback blocker' }],
                    filesTouched: ['src/fallback.ts'],
                  },
                },
              },
            },
          }),
        }
      }
      if (url.includes('enpoiWhiteboard/read')) {
        return { ok: true, json: async () => ({ result: { ok: true, value: { ok: true, text: '', version: 0, tokens: 0, budget: 0, overBudget: false, migrated: false, updatedAt: 0 } } }) }
      }
      return {
        ok: true,
        json: async () => ({
          result: { ok: true, value: { namespaces: [{ ns: 'enpoi-orchestration', value: { parameters: { context: { engine: 'v2' } } } }] } },
        }),
      }
    }))
    render(
      <WatchtowerView t={brandT}
        sessionId="session-persisted-brief"
        useSession={selector => selector({ displayTitle: 'Persisted Brief', sessionId: 'session-persisted-brief' })}
        useProjection={(() => undefined) as NonNullable<WatchtowerViewProps['useProjection']>}
      />,
    )
    await vi.waitFor(() => { expect(screen.getByText('FALLBACK-KEEPER-AND-BRIEF')).toBeTruthy() })
    expect(screen.getByText('· seq 42')).toBeTruthy()
    expect(screen.getByText(/Keeper · Live/)).toBeTruthy()
    vi.unstubAllGlobals()
  })

  it('reads the project board through the host Remote under the Watchtower', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('enpoiWhiteboard/read')) {
        return { ok: true, json: async () => ({ result: { ok: true, value: { ok: true, text: '# Board\n- HOST-BOARD', version: 3, updatedAt: 9, tokens: 4, budget: 600, overBudget: false, migrated: true } } }) }
      }
      return {
        ok: true,
        json: async () => ({
          result: { ok: true, value: { namespaces: [{ ns: 'enpoi-orchestration', value: {} }] } },
        }),
      }
    }))
    render(
      <WatchtowerView t={brandT}
        sessionId="child-session-1"
        useSession={selector => selector({ displayTitle: 'Child', sessionId: 'child-session-1' })}
        useSessions={selector => selector({ byId: { 'child-session-1': { parentId: 'parent-session-1' } } })}
        useProjection={<T,>(): T => undefined as T}
      />,
    )
    await vi.waitFor(() => { expect(screen.getByText('HOST-BOARD')).toBeTruthy() })
    expect(screen.getByText('v3')).toBeTruthy()
    expect(screen.getByText('migrated from legacy entries')).toBeTruthy()
    vi.unstubAllGlobals()
  })

  it('TheMarkTaskCard freezes calligraphy on interrupt/park (UI-4)', () => {
    const { rerender } = render(
      <TheMarkTaskCard t={brandT}
        taskId="task-1"
        persona="Fixer"
        title="Refactor auth module"
        status="running"
        currentTool="ast_grep_search"
      />,
    )

    expect(screen.getByText(/Executing: ast_grep_search/i)).toBeTruthy()

    rerender(
      <TheMarkTaskCard t={brandT}
        taskId="task-1"
        persona="Fixer"
        title="Refactor auth module"
        status="interrupted"
      />,
    )

    expect(screen.getByText(/\[Interrupted at: ast_grep_search\]/i)).toBeTruthy()
  })

  it('TheMarkTaskCard renders model pill, sub-tools activity timeline, expandable output, and calls onOpenSession', () => {
    const onOpen = vi.fn()
    render(
      <TheMarkTaskCard t={brandT}
        taskId="task-2"
        persona="📚 Librarian"
        title="Research WebSockets vs SSE"
        model="antigravity/gemini-3.7-flash-tiered"
        status="settled"
        durationMs={2400}
        childSessionId="session-child-abc-123"
        subTools={['web_search', 'read']}
        outputSummary="WebSockets provide full-duplex communication over a single TCP connection."
        onOpenSession={onOpen}
      />,
    )

    expect(screen.getByText('Librarian')).toBeTruthy()
    expect(screen.getByText('Research WebSockets vs SSE')).toBeTruthy()
    expect(screen.getByText('gemini-3.7-flash-tiered')).toBeTruthy()
    expect(screen.getByText('⏱️ 2.4s')).toBeTruthy()

    // Click header to expand
    fireEvent.click(screen.getByText('Research WebSockets vs SSE'))

    expect(screen.getByText(/Tools Executed \(2\)/i)).toBeTruthy()
    expect(screen.getByText('web_search')).toBeTruthy()
    expect(screen.getByText('read')).toBeTruthy()

    expect(screen.getByText('Output & Findings')).toBeTruthy()
    expect(screen.getByText(/WebSockets provide full-duplex/i)).toBeTruthy()

    const openBtn = screen.getByText(/Open Subagent Session/i)
    fireEvent.click(openBtn)
    expect(onOpen).toHaveBeenCalledWith('session-child-abc-123')
  })

  it('TheMarkTaskCardAdapter adapts subagent tool calls into custom in-chat card with sub-tools', () => {
    const openSession = vi.fn()
    const mockBlock: ToolResultNode = {
      kind: 'tool-result',
      callId: 'call-sub-1',
      callTime: 1000,
      time: 2500,
      isError: false,
      name: 'subagent',
      args: PartialArguments.fromText(JSON.stringify({
        description: 'Explore codebase architecture',
        prompt: 'You are the Explorer. Map the repository directory structure.',
      })),
      call: {
        name: 'subagent',
        argsRaw: JSON.stringify({
          description: 'Explore codebase architecture',
          prompt: 'You are the Explorer. Map the repository directory structure.',
        }),
      },
      subCalls: [
        {
          kind: 'tool-result',
          callId: 'call-sub-child-1',
          callTime: 1100,
          time: 1500,
          isError: false,
          name: 'grep',
          args: PartialArguments.fromText('{"pattern":"class"}'),
          call: { name: 'grep', argsRaw: '{"pattern":"class"}' },
          content: [],
          subCalls: [],
          seq: 10,
        },
      ],
      content: [{ type: 'text', text: 'Started subagent session-child-999\nRepository mapped successfully.' }],
      seq: 12,
    }

    render(
      <TheMarkTaskCardAdapter t={brandT}
        callId="call-sub-1"
        toolName="subagent"
        phase="result"
        useDisclosure={useDisclosure}
        block={mockBlock}
        openFile={vi.fn()}
        loadImage={vi.fn(() => Promise.resolve('blob:test')) as unknown as Parameters<typeof TheMarkTaskCardAdapter>[0]['loadImage']}
        openSession={openSession}
      />,
    )

    expect(screen.getByText('Explorer')).toBeTruthy()
    expect(screen.getByText('Explore codebase architecture')).toBeTruthy()

    // Expand
    fireEvent.click(screen.getByText('Explore codebase architecture'))
    expect(screen.getByText('grep')).toBeTruthy()
    expect(screen.getByText(/Repository mapped successfully/i)).toBeTruthy()

    const openBtn = screen.getByText(/Open Subagent Session/i)
    fireEvent.click(openBtn)
    expect(openSession).toHaveBeenCalledWith('session-child-999')
  })
})
