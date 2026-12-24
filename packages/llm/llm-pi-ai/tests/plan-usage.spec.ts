import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { hasVercelCreditsProbe, readTokenPassQuota } from '../src/plan-usage.ts'
import { closeMockServers, mockServer } from './mock-server.ts'

afterEach(async () => {
  vi.unstubAllEnvs()
  await closeMockServers()
})

const CREDITS = {
  balance: '95.50',
  token_pass: {
    granted: '5',
    remaining: '3.75',
    resets_at: '2027-01-01T00:00:00.000Z',
    window: {
      limit: '1',
      used: '0.50',
      started_at: '2026-12-23T12:00:00.000Z',
      resets_at: '2026-12-23T17:00:00.000Z',
    },
  },
  total_used: '4.50',
}

describe('Token Pass credit reads', () => {
  it('maps the active 5-hour window first, else the monthly allowance, and ignores no pass', () => {
    expect(readTokenPassQuota(CREDITS)).toEqual({
      remainingFraction: 0.5,
      resetTime: '2026-12-23T17:00:00.000Z',
      source: 'credits:token-pass-window',
    })
    expect(readTokenPassQuota({
      balance: '95.50',
      token_pass: {
        granted: '5',
        remaining: '3.75',
        resets_at: '2027-01-01T00:00:00.000Z',
        window: null,
      },
    })).toEqual({
      remainingFraction: 0.75,
      resetTime: '2027-01-01T00:00:00.000Z',
      source: 'credits:token-pass',
    })
    // The official sample may omit `granted`: the monthly reset is still usable.
    expect(readTokenPassQuota({
      balance: '95.50',
      token_pass: { remaining: '12.34', resets_at: '2026-12-01T00:00:00.000Z', window: null },
    })).toEqual({
      resetTime: '2026-12-01T00:00:00.000Z',
      source: 'credits:token-pass',
    })
    expect(readTokenPassQuota({ balance: '95.50', token_pass: null })).toBeUndefined()
    expect(readTokenPassQuota({ balance: '95.50' })).toBeUndefined()
    expect(readTokenPassQuota(null)).toBeUndefined()
  })
})

describe('Vercel AI Gateway plan usage in pool status', () => {
  it('recognizes the plain Vercel AI Gateway entry by its address alone', () => {
    expect(hasVercelCreditsProbe({ baseURL: 'https://ai-gateway.vercel.sh/v1' })).toBe(true)
    expect(hasVercelCreditsProbe({ baseURL: 'https://gateway.example.com/v1' })).toBe(false)
  })

  async function harness(url: string, extra: Record<string, unknown> = {}): Promise<Context> {
    vi.stubEnv('PI_TEST_KEY', 'test-key')
    vi.stubEnv('PI_POOL_KEY_A', 'key-a')
    vi.stubEnv('PI_POOL_KEY_B', 'key-b')
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'vercel-token-pass': {
          apiKeyEnv: 'PI_TEST_KEY',
          api: 'openai-completions',
          baseURL: `${url}/v1`,
          compat: { vercelGatewayRouting: { only: ['token-pass'] } },
          models: [{ id: 'zai/glm-5.3' }],
          ...extra,
        },
      },
    })
    return ctx
  }

  it('reads GET /v1/credits token_pass usage into the route status without a pool', async () => {
    const server = await mockServer([{ status: 200, body: JSON.stringify(CREDITS) }])
    const ctx = await harness(server.url)
    const rows = await ctx.llm.poolStatus('llm-pi-ai', 'vercel-token-pass')
    expect(server.paths).toContain('/v1/credits')
    expect(server.headers[0]?.authorization).toBe('Bearer test-key')
    expect(rows).toEqual([{
      id: 'vercel-token-pass',
      credentialRef: 'PI_TEST_KEY',
      cooldownUntil: 0,
      consecutiveFailures: 0,
      state: 'ready',
      quota: {
        remainingFraction: 0.5,
        resetTime: '2026-12-23T17:00:00.000Z',
        source: 'credits:token-pass-window',
      },
    }])
  })

  it('attaches shared plan usage to every configured pool identity', async () => {
    const server = await mockServer([{ status: 200, body: JSON.stringify(CREDITS) }])
    const ctx = await harness(server.url, {
      pool: {
        strategy: 'priority-sticky',
        identities: [
          { id: 'a', credentialRef: 'PI_POOL_KEY_A', priority: 1 },
          { id: 'b', credentialRef: 'PI_POOL_KEY_B', priority: 2 },
        ],
      },
    })
    const rows = await ctx.llm.poolStatus('llm-pi-ai', 'vercel-token-pass')
    expect(rows.map(row => row.id)).toEqual(['a', 'b'])
    expect(rows.every(row => row.quota?.source === 'credits:token-pass-window'
      && row.quota?.remainingFraction === 0.5
      && row.quota?.resetTime === '2026-12-23T17:00:00.000Z')).toBe(true)
    // The probe authenticated with the highest-priority pool identity's key.
    expect(server.headers[0]?.authorization).toBe('Bearer key-a')
  })
})

describe('the binding Token Pass limit', () => {
  const monthly = '2027-01-23T08:00:00.000Z'
  const windowReset = '2026-12-23T19:00:00.000Z'

  it('reports the month and its reset while no 5-hour window is active', () => {
    // Shape of a live reply from an account with an unused pass.
    expect(readTokenPassQuota({
      balance: '5',
      token_pass: {
        granted: '5', remaining: '5', resets_at: monthly,
        window: { limit: '1', resets_at: null, started_at: null, used: '0' },
      },
      total_used: '0.00000114',
    })).toEqual({ remainingFraction: 1, resetTime: monthly, source: 'credits:token-pass' })
  })

  it('reports a used-up month although the 5-hour window still has room', () => {
    expect(readTokenPassQuota({ token_pass: {
      granted: '5', remaining: '0', resets_at: monthly,
      window: { limit: '1', resets_at: windowReset, started_at: '2026-12-23T14:00:00.000Z', used: '0.2' },
    } })).toEqual({ remainingFraction: 0, resetTime: monthly, source: 'credits:token-pass' })
  })

  it('reports the 5-hour window when it is the tighter limit', () => {
    expect(readTokenPassQuota({ token_pass: {
      granted: '5', remaining: '4', resets_at: monthly,
      window: { limit: '1', resets_at: windowReset, started_at: '2026-12-23T14:00:00.000Z', used: '1' },
    } })).toEqual({ remainingFraction: 0, resetTime: windowReset, source: 'credits:token-pass-window' })
  })
})
