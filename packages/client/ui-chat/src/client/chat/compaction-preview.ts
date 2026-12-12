/** Session-bound Markdown previews for manual and automatic compaction rows. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionAddress } from '@deepseek-ai/dsh-api-session-controller/types'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { NS } from '../locale.ts'
import type { CompactionRowInjected } from './CompactionItem.tsx'

/** Bind summary reads to the requesting row and the document viewer lifetime.
 * @param ctx - Chat plugin context.
 * @returns the preview action and availability hook for a Session.
 */
export function compactionRows(ctx: Context): (sessionId: SessionId) => CompactionRowInjected {
  const compactionPreview = createSnapshotStore(false)
  const t = ctx.locale.bind(NS)
  let lifetime: AbortController | undefined
  ctx.inject(['documentPreviews'], scope => scope.effect(() => {
    const controller = new AbortController()
    lifetime = controller
    compactionPreview.set(true)
    return () => {
      controller.abort()
      lifetime = undefined
      compactionPreview.set(false)
    }
  }))
  type SummaryRead = { ok: true; text?: string } | { ok: false; cancelled: boolean }
  const readSummary = async (sessionId: SessionId, summarySeq: number, signal: AbortSignal): Promise<SummaryRead> => {
    if (lifetime === undefined) return { ok: false, cancelled: true }
    const child = ctx.sessions.subagentAddress(sessionId)
    const address: SessionAddress = child === undefined ? { kind: 'session', sessionId } : { kind: 'subagent', ...child }
    const active = AbortSignal.any([signal, lifetime.signal])
    if (active.aborted) return { ok: false, cancelled: true }
    try {
      const result = await ctx.remote.session.events({ address, throughSeq: summarySeq, maxMessages: 1 }, active)
      if (active.aborted) return { ok: false, cancelled: true }
      if (!result.ok) return { ok: false, cancelled: false }
      const event = result.value.records.find(entry => entry.event.seq === summarySeq)?.event
      if (event === undefined) return { ok: true }
      const text = summaryText(event)
      return text === undefined ? { ok: true } : { ok: true, text }
    } catch {
      return { ok: false, cancelled: active.aborted }
    }
  }
  return sessionId => ({
    hooks: { compactionPreview },
    // Lazy body: the view node carries only the header facts, so the reader
    // pulls the compartment + Keeper block when the operator expands the card.
    async readCompactionBody(summarySeq, signal) {
      const read = await readSummary(sessionId, summarySeq, signal)
      return read.ok ? read.text : undefined
    },
    async openCompaction(summarySeq, signal) {
      if (lifetime === undefined) return null
      const child = ctx.sessions.subagentAddress(sessionId)
      const address: SessionAddress = child === undefined ? { kind: 'session', sessionId } : { kind: 'subagent', ...child }
      const read = await readSummary(sessionId, summarySeq, signal)
      if (!read.ok) return read.cancelled ? null : t('message.compaction.readFailed')
      if (read.text === undefined) return t('message.compaction.notFound')
      const text = read.text
      const identity = address.kind === 'session' ? [address.sessionId] : [address.parentSessionId, address.childSessionId, address.mode]
      ctx.sidebarRight.openContent('compaction-summary', { summaryMarkdown: text }, {
        key: JSON.stringify([...identity, summarySeq]),
      })
      return null
    },
  })
}

/** Extract text only from a valid summary event returned by the history API.
 * @param event - Wire event with untrusted JSON data.
 * @returns Markdown, or undefined for unrelated, empty or malformed content.
 */
function summaryText(event: { readonly type: string; readonly data: unknown }): string | undefined {
  if (event.type !== 'compaction/summary') return undefined
  const data = event.data
  if (typeof data !== 'object' || data === null || !('summary' in data) || !Array.isArray(data.summary)) return undefined
  const text: string[] = []
  const blocks: readonly unknown[] = data.summary
  for (const block of blocks) {
    if (typeof block !== 'object' || block === null || !('type' in block)) return undefined
    if (block.type !== 'text') continue
    if (!('text' in block) || typeof block.text !== 'string') return undefined
    text.push(block.text)
  }
  const markdown = text.join('')
  return markdown.trim() === '' ? undefined : markdown
}
