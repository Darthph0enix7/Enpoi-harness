import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { expect } from 'vitest'

/**
 * Assert that damage keeps the intact events readable and names its cause.
 * @param ctx - context with the persistence backend mounted.
 * @param id - damaged stored Session.
 * @param reason - loader refusal the notice must carry.
 */
export async function expectReadOnlyPrefix(ctx: Context, id: SessionId, reason: string | RegExp): Promise<void> {
  const handle = await ctx.sessionPersistence.open(id, 'read')
  try {
    const { events } = await handle.read()
    const notice = (await ctx.sessionPersistence.stat(id))?.repairNotice?.truncatedAt
    expect(notice?.reason).toMatch(reason)
    expect(events.length).toBeGreaterThan(0)
    expect(events).toHaveLength(notice!.seq)
  } finally {
    await handle.close()
  }
}
