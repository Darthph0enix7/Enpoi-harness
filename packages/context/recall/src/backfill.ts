/**
 * Resumable project-history backfill for the recall index (D3 §7.1, D4 2a).
 *
 * On the first v2 activation for a project, existing history is indexed in the
 * background: operator messages, agent reports, legacy compaction summaries,
 * board and ledger events, and durable memory facts. The pass is chunked,
 * yields between batches, pauses while a turn streams, resumes from a cursor in
 * `context.db` after a kill, and never blocks session open (the plugin starts
 * it fire-and-forget). FTS rows are written immediately; vectors drain through
 * the normal durable queue only when the embedder pressure gates allow it.
 *
 * @module @deepseek-ai/dsh-context-recall/backfill
 */

import type { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { DatabaseSync as Sqlite } from 'node:sqlite'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ContextStore } from '@deepseek-ai/dsh-context-store'
import { chunksForBoard, chunksForEvent, chunksForMemoryFact } from './documents.ts'
import type { RecallChunk } from './documents.ts'
import type { RecallIndex } from './indexer.ts'

/** Progress shown in the Settings status line. */
export interface BackfillStatus {
  readonly running: boolean
  readonly paused: boolean
  readonly projectId: string
  readonly sessionsTotal: number
  readonly sessionsDone: number
  readonly eventsDone: number
  readonly eventsTotal: number
  /** Human string, e.g. `indexing 1,234/5,000`. */
  readonly message: string
}

/** One session the runner may backfill. */
export interface BackfillSession {
  readonly id: string
  /** Session cwd, used to resolve its project. */
  readonly cwd?: string | undefined
}

/** Injected host surface (tests drive it directly). */
export interface BackfillOptions {
  readonly store: ContextStore
  readonly index: RecallIndex
  readonly projectId: string
  /** Enumerate stored sessions. */
  readonly listSessions: () => Promise<readonly BackfillSession[]>
  /** Read one session's raw event log (live or cold). */
  readonly readEvents: (sessionId: string) => Promise<readonly SessionEvent[]>
  /** Resolve whether a session belongs to this project. */
  readonly belongs: (session: BackfillSession) => Promise<boolean> | boolean
  /** Heuristic chunk size. */
  readonly chunkTokens: number
  /** Events indexed per batch (default 250). */
  readonly batchEvents?: number
  /** Yield delay between batches in milliseconds (default 0). */
  readonly pauseMs?: number
  /** Whether vectors may drain now; FTS always runs. Defaults to true. */
  readonly vectorsAllowed?: () => Promise<boolean>
  /** Absolute `$DSH_HOME/memory.db` for durable memory facts. */
  readonly memoryDbPath?: () => string | undefined
  /** Per-batch progress sink (tests). */
  readonly onProgress?: (status: BackfillStatus) => void
  /** Clock (tests). */
  readonly now?: () => Date
}

interface StateRow {
  session_id: string
  cursor: number
  total: number
  done: number
}

const BOARD_SESSION = '#board'
const MEMORY_SESSION = '#memory'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Read one backfill cursor row. */
function readState(db: DatabaseSync, projectId: string, sessionId: string): StateRow | undefined {
  return db.prepare(
    'SELECT session_id, cursor, total, done FROM backfill_state WHERE project_id = ? AND session_id = ?',
  ).get(projectId, sessionId) as StateRow | undefined
}

/** Persist one backfill cursor (idempotent upsert). */
function writeState(
  db: DatabaseSync,
  projectId: string,
  sessionId: string,
  cursor: number,
  total: number,
  done: boolean,
  now: Date,
): void {
  db.prepare(`
    INSERT INTO backfill_state (project_id, session_id, cursor, total, done, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, session_id) DO UPDATE SET
      cursor = excluded.cursor,
      total = excluded.total,
      done = excluded.done,
      updated_at = excluded.updated_at
  `).run(projectId, sessionId, cursor, total, done ? 1 : 0, now.toISOString())
}

/** Aggregate progress for one project. */
export function backfillStatus(
  store: ContextStore,
  projectId: string,
  running = false,
  paused = false,
): BackfillStatus {
  const row = store.db.prepare(`
    SELECT COUNT(*) AS sessions_total,
           COALESCE(SUM(CASE WHEN done = 1 THEN 1 ELSE 0 END), 0) AS sessions_done,
           COALESCE(SUM(MIN(cursor, total)), 0) AS events_done,
           COALESCE(SUM(total), 0) AS events_total
    FROM backfill_state
    WHERE project_id = ? AND session_id NOT LIKE '#%'
  `).get(projectId) as {
    sessions_total: number
    sessions_done: number
    events_done: number
    events_total: number
  }
  const sessionsTotal = row.sessions_total
  const sessionsDone = row.sessions_done
  const eventsDone = row.events_done
  const eventsTotal = row.events_total
  const format = (value: number): string => value.toLocaleString('en-US')
  return {
    running,
    paused,
    projectId,
    sessionsTotal,
    sessionsDone,
    eventsDone,
    eventsTotal,
    message: running
      ? `indexing ${format(eventsDone)}/${format(eventsTotal)}`
      : sessionsTotal > 0 && sessionsDone === sessionsTotal
        ? `indexed ${format(eventsDone)} events`
        : 'backfill idle',
  }
}

/** One background backfill pass for one project. */
export class ProjectBackfill {
  private running = false
  private paused = false
  private stopped = false

  constructor(private readonly options: BackfillOptions) {}

  /** Current progress snapshot. */
  status(): BackfillStatus {
    return backfillStatus(this.options.store, this.options.projectId, this.running, this.paused)
  }

  /** Pause at the next batch boundary (a streaming turn). */
  setPaused(paused: boolean): void {
    this.paused = paused
  }

  /** Stop after the current batch; a later {@link start} resumes from the cursor. */
  stop(): void {
    this.stopped = true
  }

  private async waitTurn(): Promise<void> {
    while (this.paused && !this.stopped) await sleep(this.options.pauseMs ?? 25)
    if ((this.options.pauseMs ?? 0) > 0) await sleep(this.options.pauseMs ?? 0)
  }

  private emit(): void {
    try {
      this.options.onProgress?.(this.status())
    } catch {
      // A progress sink never fails the pass.
    }
  }

  private async canEmbed(): Promise<boolean> {
    try {
      return this.options.vectorsAllowed === undefined ? true : await this.options.vectorsAllowed()
    } catch {
      return false
    }
  }

  /** Run (or resume) the pass. Concurrent calls share one run. */
  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    this.stopped = false
    const db = this.options.store.db
    const now = this.options.now ?? (() => new Date())
    const batch = Math.max(1, this.options.batchEvents ?? 250)
    try {
      // Wait for the derived search map before the first batch so a large
      // existing database never falls back to per-document FTS scans.
      await this.options.store.whenSearchMapReady()
      const sessions = await this.options.listSessions()
      for (const session of sessions) {
        if (this.stopped) return
        if (!(await this.options.belongs(session))) continue
        const state = readState(db, this.options.projectId, session.id)
        if (state?.done === 1 && state.cursor >= state.total) continue
        const events = await this.options.readEvents(session.id)
        let cursor = state?.cursor ?? 0
        if (cursor > events.length) cursor = 0
        writeState(db, this.options.projectId, session.id, cursor, events.length, false, now())
        while (cursor < events.length) {
          if (this.stopped) return
          await this.waitTurn()
          const slice = events.slice(cursor, cursor + batch)
          const chunks = slice.flatMap(event =>
            chunksForEvent(this.options.projectId, session.id, event, this.options.chunkTokens))
          if (chunks.length > 0) await this.options.index.addChunks(chunks)
          cursor += slice.length
          const finished = cursor >= events.length
          writeState(db, this.options.projectId, session.id, cursor, events.length, finished, now())
          this.emit()
          if (await this.canEmbed()) await this.options.index.flush()
        }
      }
      if (this.stopped) return
      await this.indexBoard(now)
      await this.indexMemory(now)
    } finally {
      this.running = false
      this.emit()
    }
  }

  private async indexBoard(now: () => Date): Promise<void> {
    const state = readState(this.options.store.db, this.options.projectId, BOARD_SESSION)
    if (state?.done === 1) return
    type BoardRow = { id: string; session_id: string; version: number; text: string; author: string; created_at: string }
    const rows = this.options.store.db.prepare(
      'SELECT id, session_id, version, text, author, created_at FROM board_versions WHERE project_id = ?',
    ).all(this.options.projectId) as unknown as BoardRow[]
    const chunks: RecallChunk[] = rows.flatMap(row => chunksForBoard(this.options.projectId, {
      id: row.id,
      projectId: this.options.projectId,
      sessionId: row.session_id,
      version: row.version,
      text: row.text,
      author: row.author,
      createdAt: row.created_at,
    }, this.options.chunkTokens))
    if (chunks.length > 0) await this.options.index.addChunks(chunks)
    writeState(this.options.store.db, this.options.projectId, BOARD_SESSION, rows.length, rows.length, true, now())
  }

  private async indexMemory(now: () => Date): Promise<void> {
    const state = readState(this.options.store.db, this.options.projectId, MEMORY_SESSION)
    if (state?.done === 1) return
    const path = this.options.memoryDbPath?.()
    if (path === undefined || !existsSync(path)) {
      writeState(this.options.store.db, this.options.projectId, MEMORY_SESSION, 0, 0, true, now())
      return
    }
    let db: Sqlite | undefined
    try {
      db = new Sqlite(path, { readOnly: true })
      const rows = db.prepare(
        "SELECT id, fact, created_at FROM claims WHERE state = 'committed'",
      ).all() as Array<{ id: string; fact: string; created_at: number }>
      const chunks = rows.flatMap(row => chunksForMemoryFact(
        this.options.projectId,
        MEMORY_SESSION,
        row.id,
        row.fact,
        new Date(row.created_at).toISOString(),
        this.options.chunkTokens,
      ))
      if (chunks.length > 0) await this.options.index.addChunks(chunks)
      writeState(this.options.store.db, this.options.projectId, MEMORY_SESSION, rows.length, rows.length, true, now())
    } catch {
      // A missing/permission-denied memory db is not a recall failure.
    } finally {
      try {
        db?.close()
      } catch {
        // Read-only handle already closed.
      }
    }
  }
}
