/**
 * The Enpoi backend: attach to an already-running Enpoi Host.
 *
 * Unlike the in-tree DSH kernel, this backend composes no agent, provider,
 * session writer or listener of its own. It only resolves the Host attach
 * record, speaks the Host's Connection RPC, and presents the Host-owned
 * session through the neutral Agent Domain. Closing the TUI never stops the
 * Host's turn.
 * @module enpoi/backend
 */

import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { AgentBackend, BackendHost, OpenTarget, PreviewEntry, SessionCatalog, SessionListScope, SessionSummary } from '../../agent/backend.js'
import type { AgentSession } from '../../agent/session.js'
import { ENPOI_BACKEND_ID, ENPOI_BACKEND_LABEL } from './contract.js'
import { writeFileAtomic } from '../shared/atomic-file.js'
import { EnpoiClient, EnpoiTransportError, resolveAttach, resolveAttachSync } from './client.js'
import * as host from './host.js'
import { createEnpoiSession } from './session.js'
import { translateJournalEvent } from './translate.js'

/**
 * Resolve a Session's durable parent when it is subagent-origin. The Host
 * refuses a plain address for a child, so `--resume <child>` must address the
 * parent. Bounded paging keeps a missing/old child from costing an unbounded walk.
 * @param client - connected Host client.
 * @param sessionId - resumed Session identity.
 * @returns the durable parent id, or undefined for an ordinary Session.
 */
async function findParentSessionId(client: EnpoiClient, sessionId: string): Promise<string | undefined> {
  let cursor: string | undefined
  for (let page = 0; page < 10; page += 1) {
    const value = await host.listSessions(client, 200, cursor)
    const items = value?.items ?? []
    const row = items.find(item => item.sessionId === sessionId)
    if (row !== undefined) return row.origin === 'subagent' ? row.parentSessionId : undefined
    cursor = value?.nextCursor
    if (cursor === undefined) return undefined
  }
  return undefined
}

/** One Host list row → the neutral catalog summary. */
function toSummary(row: host.WireSessionSummary): SessionSummary {
  const sessionId = String(row.sessionId ?? '')
  const cwd = typeof row.cwd === 'string' ? row.cwd : ''
  const updatedAt = typeof row.updatedAt === 'number' ? row.updatedAt : 0
  const projectedTitle = row.projections?.values?.['title']
  const title = typeof projectedTitle === 'string' && projectedTitle !== ''
    ? { text: projectedTitle, source: 'auto' as const }
    : { text: cwd !== '' ? basename(cwd) : sessionId, source: 'fallback' as const }
  const kind: SessionSummary['kind'] = row.origin === 'subagent'
    ? { kind: 'subagent', parent: row.parentSessionId, depth: 0 }
    : row.parentSessionId !== undefined
      ? { kind: 'fork', parent: row.parentSessionId }
      : { kind: 'root' }
  return {
    id: sessionId,
    backendId: ENPOI_BACKEND_ID,
    kind,
    title,
    cwd,
    createdAt: updatedAt,
    updatedAt,
    bytes: undefined,
    hasPrompt: row.blank !== true,
    agentPreset: typeof row.agentPreset === 'string' ? row.agentPreset : undefined,
    ...(typeof row.workspaceId === 'string' ? { workspaceId: row.workspaceId } : {}),
    ...(typeof row.workspaceTitle === 'string' ? { workspaceTitle: row.workspaceTitle } : {}),
    ...(Array.isArray(row.peerParticipants) && row.peerParticipants.length > 0
      ? { peerParticipants: row.peerParticipants.filter(device => typeof device === 'string' && device !== '') }
      : {}),
    model: undefined,
    label: undefined,
    branch: undefined,
    childCount: 0,
  }
}

/** Whether a session row belongs to the requested working directory. */
function inScope(row: host.WireSessionSummary, scope: SessionListScope | undefined): boolean {
  if (scope === undefined || scope.allProjects === true || scope.cwd === undefined || scope.cwd === '') return true
  const cwd = typeof row.cwd === 'string' ? row.cwd : ''
  return cwd === scope.cwd || cwd.startsWith(`${scope.cwd.replace(/\/+$/u, '')}/`)
}

/** Read every visible Host session page (bounded) for one attach. */
async function listAll(client: EnpoiClient, onPartial?: (rows: readonly SessionSummary[]) => void): Promise<SessionSummary[]> {
  const rows: SessionSummary[] = []
  let cursor: string | undefined
  for (let page = 0; page < 5; page += 1) {
    const value = await host.listSessions(client, 100, cursor)
    for (const item of value.items) rows.push(toSummary(item))
    onPartial?.([...rows].sort((a, b) => b.updatedAt - a.updatedAt))
    cursor = value.nextCursor
    if (cursor === undefined || cursor === '') break
  }
  return rows.sort((a, b) => b.updatedAt - a.updatedAt)
}

const catalog: SessionCatalog = {
  async list(scope, onPartial) {
    const attach = await resolveAttach()
    if (attach === undefined) return []
    const client = await EnpoiClient.connect(attach)
    try {
      const rows = await listAll(client, onPartial)
      return rows.filter(row => inScope({ sessionId: row.id, updatedAt: row.updatedAt, running: false, blank: !row.hasPrompt, cwd: row.cwd }, scope))
    } finally {
      client.dispose()
    }
  },
  snapshotKey() {
    const attach = resolveAttachSync()
    if (attach === undefined) return undefined
    try { return `enpoi:${new URL(attach.baseUrl).origin}` } catch { return undefined }
  },
  async info(sessionId) {
    const attach = await resolveAttach()
    if (attach === undefined) return undefined
    const client = await EnpoiClient.connect(attach)
    try {
      const rows = await listAll(client)
      return rows.find(row => row.id === sessionId)
    } finally {
      client.dispose()
    }
  },
  async preview(sessionId) {
    const attach = await resolveAttach()
    if (attach === undefined) return []
    const client = await EnpoiClient.connect(attach)
    try {
      const page = await host.readEvents(client, sessionId, 10)
      const entries: PreviewEntry[] = []
      for (const record of page.records ?? []) {
        if (record.type !== 'event') continue
        for (const event of translateJournalEvent(record.event)) {
          if (event.type === 'user.message' && event.source === 'user' && event.text !== '') {
            entries.push({ role: 'user', text: event.text, at: event.time })
          } else if (event.type === 'assistant.message') {
            const text = event.blocks.filter(block => block.type === 'text').map(block => block.text ?? '').join('').trim()
            if (text !== '') entries.push({ role: 'assistant', text, at: event.time })
          }
        }
      }
      return entries.slice(-6)
    } finally {
      client.dispose()
    }
  },
  async rename(sessionId, title) {
    const attach = await resolveAttach()
    if (attach === undefined) throw new EnpoiTransportError('no running Enpoi Host found — start it with `dsh service start` (or set ENPOI_HOST_URL)')
    const client = await EnpoiClient.connect(attach)
    try {
      await host.renameSession(client, sessionId, title)
    } finally {
      client.dispose()
    }
  },
  async delete(sessionId) {
    const attach = await resolveAttach()
    if (attach === undefined) throw new EnpoiTransportError('no running Enpoi Host found — start it with `dsh service start` (or set ENPOI_HOST_URL)')
    const client = await EnpoiClient.connect(attach)
    try {
      await host.deleteSession(client, sessionId)
    } finally {
      client.dispose()
    }
  },
}

/** The Enpoi backend entry point. */
export const enpoiBackend: AgentBackend = {
  id: ENPOI_BACKEND_ID,
  descriptor: { label: ENPOI_BACKEND_LABEL },
  async detect() {
    const attach = await resolveAttach()
    if (attach === undefined) {
      return {
        installed: false,
        hint: 'Start an Enpoi Host with `dsh service start` (it writes state/web-url.json under $DSH_HOME) or set ENPOI_HOST_URL.',
      }
    }
    return { installed: true, auth: 'ok', ...(attach.source === 'env' ? { version: 'explicit' } : {}) }
  },
  async open(target: OpenTarget, hostFacilities: BackendHost): Promise<AgentSession> {
    const attach = await resolveAttach()
    if (attach === undefined) {
      throw new EnpoiTransportError('no running Enpoi Host found — start it with `dsh service start` (or set ENPOI_HOST_URL)')
    }
    const client = await EnpoiClient.connect(attach)
    try {
      let sessionId: string
      let cwd: string
      let parentSessionId: string | undefined
      let agentPreset: string | undefined
      if (target.kind === 'resume') {
        sessionId = target.sessionId
        cwd = target.cwd ?? hostFacilities.cwd
        // A subagent-origin Session is only addressable through its durable
        // parent. Resolve it from the Host catalog so a child opens read-only
        // instead of being refused as a plain session address.
        parentSessionId = await findParentSessionId(client, sessionId)
      } else {
        const created = await host.createSession(client, target.cwd)
        sessionId = String(created?.sessionId ?? '')
        if (sessionId === '') throw new Error('Enpoi Host returned no session id')
        // The Host reports the preset it composed for the new session; without
        // it the footer chip stays hidden until the first event arrives.
        agentPreset = typeof created?.agentPreset === 'string' && created.agentPreset !== '' ? created.agentPreset : undefined
        cwd = target.cwd
      }
      return createEnpoiSession({
        client,
        sessionId,
        cwd,
        ...(parentSessionId === undefined ? {} : { parentSessionId }),
        ...(agentPreset === undefined ? {} : { agentPreset }),
      })
    } catch (error) {
      client.dispose()
      throw error
    }
  },
  catalog,
  launch: {
    sessionPrefs: hostFacilities => sessionPrefs(hostFacilities.dataDir),
    resumeCommand: sessionId => `dsh-tui --backend enpoi --resume ${sessionId}`,
  },
}

/** A tiny file-backed last-session store under the backend's own data dir. */
function sessionPrefs(dataDir: string | undefined) {
  const file = dataDir === undefined ? undefined : join(dataDir, 'sessions.json')
  const load = (): { lastSession?: string } => {
    if (file === undefined) return {}
    try { return JSON.parse(readFileSync(file, 'utf8')) as { lastSession?: string } } catch { return {} }
  }
  const save = (value: { lastSession?: string }): void => {
    if (file === undefined) return
    try { writeFileAtomic(dataDir as string, 'sessions.json', JSON.stringify(value)) } catch { /* memory only */ }
  }
  let state = load()
  return {
    lastSession: (): string | undefined => state.lastSession,
    setLastSession: (sessionId: string): void => { state = { ...state, lastSession: sessionId }; save(state) },
    touch: (sessionId: string): void => { state = { ...state, lastSession: sessionId }; save(state) },
    forget: (sessionId: string): void => { if (state.lastSession === sessionId) { state = {}; save(state) } },
  }
}
