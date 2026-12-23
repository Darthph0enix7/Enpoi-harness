import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  SESSION_FORMAT_VERSION,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import { JsonlSessionPersistence } from '../../../session/session-persistence-jsonl/src/index.ts'

/**
 * Write one real JSONL session log through the persistence layer and reopen it
 * through the same reader the loader uses (including the V5 relationships gate).
 */
export async function writeAndReopenLog(
  id: SessionId,
  events: readonly SessionEvent[],
): Promise<readonly SessionEvent[]> {
  const root = mkdtempSync(join(tmpdir(), 'w137-log-'))
  const ctx = new Context()
  try {
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id,
      createdAt: 1,
      isSeeded: false,
    }
    const handle = await ctx.sessionPersistence.create(header)
    try {
      await handle.append(events)
    } finally {
      await handle.close()
    }
    const reader = await ctx.sessionPersistence.open(id, 'read')
    try {
      return (await reader.read()).events
    } finally {
      await reader.close()
    }
  } finally {
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}
