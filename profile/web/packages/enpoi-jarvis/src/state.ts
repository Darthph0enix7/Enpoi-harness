/**
 * Durable plugin state: the job ledger, request-id replay table, stream seq
 * and the hub's acknowledged cursor. Written atomically (tmp + rename) so an
 * accepted job really survives a restart.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { JobContext, JobLimits, JobState, Priority } from './protocol/types.ts'

export interface StoredJob {
  jobId: string
  fence: number
  state: JobState
  goal: string
  context?: JobContext
  limits?: JobLimits
  route?: string
  priority?: Priority
  /** Scheduling key: jobs sharing it run one after another (not in parallel). */
  serialKey?: string
  acceptedAt: number
  startedAt?: number
  finishedAt?: number
  usage: number
  sessionId?: string
  lastError?: string
}

interface StoredRequest {
  hash: string
  at: number
  response: unknown
}

export interface StateFile {
  version: 1
  seq: number
  ackedSeq: number
  jobs: Record<string, StoredJob>
  requests: Record<string, StoredRequest>
  lastError?: string
}

const MAX_REQUESTS = 1000
const REQUEST_TTL_MS = 24 * 60 * 60 * 1000

function empty(): StateFile {
  return { version: 1, seq: 0, ackedSeq: 0, jobs: {}, requests: {} }
}

/** One persisted state file. */
export class StateStore {
  private state: StateFile
  private writing = Promise.resolve()

  /**
   * @param file - JSON state path.
   * @param now - clock (tests).
   */
  constructor(private readonly file: string, private readonly now: () => number = Date.now) {
    this.state = this.load()
  }

  private load(): StateFile {
    if (!existsSync(this.file)) return empty()
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<StateFile>
      if (parsed.version !== 1 || typeof parsed.seq !== 'number' || typeof parsed.jobs !== 'object' || parsed.jobs === null) return empty()
      return { ...empty(), ...parsed, jobs: { ...parsed.jobs }, requests: { ...(parsed.requests ?? {}) } }
    } catch {
      return empty()
    }
  }

  /** Current in-memory snapshot (mutations go through the methods below). */
  get value(): Readonly<StateFile> {
    return this.state
  }

  /** Load the file again (used before restart reconciliation in tests). */
  reload(): void {
    this.state = this.load()
  }

  /** Persist immediately and wait for the bytes to land. */
  async save(): Promise<void> {
    const bytes = `${JSON.stringify(this.state)}\n`
    const write = async (): Promise<void> => {
      mkdirSync(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, bytes, { mode: 0o600 })
      renameSync(tmp, this.file)
    }
    this.writing = this.writing.then(write, write)
    await this.writing
  }

  /** Raise the event sequence and return the new value. */
  nextSeq(): number {
    this.state.seq += 1
    return this.state.seq
  }

  /** Record the hub acknowledgement; the core drops events <= this seq. */
  ack(seq: number): void {
    this.state.ackedSeq = Math.max(this.state.ackedSeq, seq)
  }

  /** Insert or replace one job record. */
  putJob(job: StoredJob): void {
    this.state.jobs[job.jobId] = job
  }

  /** Read one job record. */
  job(jobId: string): StoredJob | undefined {
    return this.state.jobs[jobId]
  }

  /** Every job record in insertion order. */
  jobs(): StoredJob[] {
    return Object.values(this.state.jobs)
  }

  /** Drop terminal jobs older than the retention window, keeping the ledger bounded. */
  prune(terminalRetentionMs = 7 * 24 * 60 * 60 * 1000): void {
    const cutoff = this.now() - terminalRetentionMs
    for (const job of Object.values(this.state.jobs)) {
      if (job.state === 'done' || job.state === 'failed' || job.state === 'cancelled' || job.state === 'budget' || job.state === 'interrupted') {
        if ((job.startedAt ?? job.acceptedAt) < cutoff) delete this.state.jobs[job.jobId]
      }
    }
  }

  /** Remember one request's response, pruning expired and overflow rows. */
  rememberRequest(requestId: string, hash: string, response: unknown): void {
    const cutoff = this.now() - REQUEST_TTL_MS
    for (const [id, row] of Object.entries(this.state.requests)) {
      if (row.at < cutoff) delete this.state.requests[id]
    }
    const ids = Object.keys(this.state.requests)
    if (!(requestId in this.state.requests) && ids.length >= MAX_REQUESTS) {
      ids.sort((a, b) => (this.state.requests[a]?.at ?? 0) - (this.state.requests[b]?.at ?? 0))
      for (const id of ids.slice(0, ids.length - MAX_REQUESTS + 1)) delete this.state.requests[id]
    }
    this.state.requests[requestId] = { hash, at: this.now(), response }
  }

  /** Read a previous response for replay. */
  remembered(requestId: string): StoredRequest | undefined {
    return this.state.requests[requestId]
  }

  /** Record the last plugin error for status. */
  setLastError(message: string | undefined): void {
    if (message === undefined) delete this.state.lastError
    else this.state.lastError = message
  }
}
