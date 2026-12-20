/**
 * enpoi-memory — CBDC pipeline: Claim intake → Trust gate → Conflict resolution → state machine.
 *
 * I10: monotonic state machine (tentative → committed → rescinded; tentative →
 * oraclephoned_cancelled absorbing). I11: parent-state gated intake (CAS inside
 * the mutex, per Oracle Q1). All writes use BEGIN IMMEDIATE transactions.
 */
import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { AUTOMATED_ORIGINS, CATEGORIES, KEEPER_ALLOWED, type ClaimRow, type Origin, type State, type Trust } from './db'
import { containsSecret } from './secret-guard'
import { MEMORY_CONFIG_DEFAULTS } from './config'

export interface ClaimInput {
  fact: string
  category: string
  tags?: string
}

export interface IntakeOptions {
  /** Claim producer: 'keeper' | 'worker:<role>' | 'orchestrator' | 'legacy'. */
  origin: Origin
  trust: Trust
  /** Parent turn aborted → force orphaned_cancelled (I11). Must reflect the TRUE parent state. */
  parentAborted?: boolean
  /** Extra provenance JSON. */
  provenance?: string
}

/** Options for one pipeline instance. */
export interface PipelineOptions {
  /** Maximum characters accepted for one fact (default 8 000). */
  factMaxChars?: number
}

export function claimHash(fact: string, category: string): string {
  return createHash('sha256').update(`${fact}::${category}`).digest('hex').slice(0, 12)
}

/** Async mutex: serializes all writes on this DB handle (Oracle Q1 — per-process). */
class Mutex {
  private chain: Promise<unknown> = Promise.resolve()
  run<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.then(() => undefined, () => undefined)
    return run
  }
}

export function makePipeline(db: DatabaseSync, options: PipelineOptions = {}) {
  const mutex = new Mutex()
  const requestedCap = options.factMaxChars
  const factCap = typeof requestedCap === 'number' && Number.isFinite(requestedCap) && requestedCap >= 100
    ? Math.floor(requestedCap)
    : MEMORY_CONFIG_DEFAULTS.factMaxChars

  function txn(fn: () => void): void {
    db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* already rolled back */ }
      throw err
    }
  }

  function get(id: string): ClaimRow | undefined {
    return db.prepare('SELECT * FROM claims WHERE id = ?').get(id) as ClaimRow | undefined
  }

  function stateOf(id: string): State | undefined {
    return get(id)?.state
  }

  /**
   * Stage 1+2+3: intake claims from any source with the trust gate + living-owner
   * rule. Every origin passes the secret guard first: a credential-shaped fact is
   * skipped, never stored, and never fails the caller.
   */
  async function intake(claims: ClaimInput[], opts: IntakeOptions): Promise<ClaimRow[]> {
    return mutex.run(() => {
      const inserted: ClaimRow[] = []
      txn(() => {
        for (const c of claims) {
          const fact = String(c.fact ?? '').trim()
          if (fact.length === 0 || fact.length > factCap) continue
          if (containsSecret(fact)) continue
          let category = String(c.category ?? 'PROJECT').toUpperCase()
          if (!(CATEGORIES as readonly string[]).includes(category)) category = 'PROJECT'

          // A3.4 category boundaries: automated producers (keeper, compaction)
          // never write RULES/CONSTRAINTS/NAMING — only operator/memory_save
          // claims carry that authority.
          if (AUTOMATED_ORIGINS.has(opts.origin) && !KEEPER_ALLOWED.has(category)) category = 'PROJECT'

          const hash = claimHash(fact, category)
          const existing = db.prepare('SELECT * FROM claims WHERE id = ?').get(`claim-${hash}`) as ClaimRow | undefined

          if (existing !== undefined) {
            if (existing.state === 'rescinded') {
              // A re-observed rescinded fact stays rescinded (tombstone is absorbing).
              continue
            }
            if (opts.trust === 'operator' && existing.state !== 'committed') {
              // Oracle fix 2: operator authority promotes tentative/orphaned claims.
              db.prepare(`UPDATE claims SET state = 'committed', source_trust = 'operator', origin = ?, committed_at = ? WHERE id = ?`)
                .run(opts.origin, Date.now(), existing.id)
              inserted.push(get(existing.id)!)
              continue
            }
            if (existing.state === 'orphaned_cancelled' && opts.trust === 'verified_execution' && opts.parentAborted !== true) {
              // Oracle fix 2: re-observed by a successful run → revive (orphaned is
              // NOT a tombstone; only rescinded is).
              db.prepare(`UPDATE claims SET state = 'committed', source_trust = ?, origin = ?, committed_at = ? WHERE id = ?`)
                .run(opts.trust, opts.origin, Date.now(), existing.id)
              inserted.push(get(existing.id)!)
              continue
            }
            continue
          }

          // A3.4 origin precedence: an operator fact owns its fact text in ANY
          // category — keeper/worker claims can never overwrite or duplicate it.
          const owner = db.prepare(
            `SELECT id FROM claims WHERE fact = ? AND state = 'committed' AND source_trust = 'operator' LIMIT 1`,
          ).get(fact) as { id: string } | undefined
          if (owner !== undefined && opts.trust !== 'operator') {
            continue
          }

          const state: State = opts.parentAborted
            ? 'orphaned_cancelled'
            : opts.trust === 'untrusted_external'
              ? 'tentative'
              : 'committed'
          const now = Date.now()
          db.prepare(
            `INSERT INTO claims (id, fact, category, tags, state, source_trust, origin, provenance, created_at, committed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            `claim-${hash}`, fact, category, c.tags ?? '', state,
            opts.trust === 'verified_execution' || opts.trust === 'operator' ? opts.trust : 'untrusted_external',
            opts.origin, opts.provenance ?? '', now,
            state === 'committed' ? now : null,
          )
          inserted.push(get(`claim-${hash}`)!)
        }
      })
      return inserted
    })
  }

  /** tentative → committed (unless already terminal). */
  async function graduate(id: string): Promise<ClaimRow | null> {
    return mutex.run(() => {
      let out: ClaimRow | null = null
      txn(() => {
        const row = get(id)
        if (row === undefined || row.state !== 'tentative') return
        db.prepare(`UPDATE claims SET state = 'committed', committed_at = ? WHERE id = ?`).run(Date.now(), id)
        out = get(id) ?? null
      })
      return out
    })
  }

  /**
   * Explicit confirmation of a tentative claim. The state transition and the
   * `operator` trust label commit in one transaction; non-tentative rows are
   * left untouched, including committed untrusted history.
   */
  async function confirm(id: string): Promise<ClaimRow | null> {
    return mutex.run(() => {
      let out: ClaimRow | null = null
      txn(() => {
        const row = get(id)
        if (row === undefined || row.state !== 'tentative') return
        db.prepare(`UPDATE claims SET state = 'committed', source_trust = 'operator', committed_at = ? WHERE id = ?`)
          .run(Date.now(), id)
        out = get(id) ?? null
      })
      return out
    })
  }

  /** Any → rescinded (tombstone, absorbing). Future injections blocked. */
  async function rescind(id: string, reason?: string): Promise<boolean> {
    return mutex.run(() => {
      let changed = false
      txn(() => {
        const row = get(id)
        if (row === undefined) return
        db.prepare(`UPDATE claims SET state = 'rescinded', tombstone_reason = ? WHERE id = ?`)
          .run(reason ?? '', id)
        changed = true
      })
      return changed
    })
  }

  /**
   * Boot/HMR reconciliation (A4.1/doc 35): leftover tentative claims from an
   * unfinished run become orphaned_cancelled. A tentative claim survives only
   * when its source record carries a producer-settlement proof:
   * - compaction: `source: 'compaction'` plus a non-empty `compactionId`,
   *   written after the matching clean `compaction/end`;
   * - keeper: `source: 'keeper'`, non-blank `sessionId`, non-negative integer
   *   `batchBasedOnSeq`, and JSON `settled: true`, written after model
   *   settlement and the live ownership check.
   * - child `memory_save` under `worker[:<role>]`: `source: 'memory_save'`, a
   *   non-blank `sessionId`, and JSON `settled: true`. The tool call wrote the
   *   row before returning; a root `memory_save` is committed and cannot reach
   *   this branch. The recorded `parentSessionId`/`callId` are attribution,
   *   not proof.
   * This is a structural source-record check, not authentication. Rescinded and
   * already-orphaned rows are never touched.
   */
  async function reconcileBoot(): Promise<number> {
    return mutex.run(() => {
      let n = 0
      txn(() => {
        const res = db.prepare(`
          UPDATE claims SET state = 'orphaned_cancelled'
          WHERE state = 'tentative'
            AND CASE
              WHEN json_valid(provenance) THEN
                COALESCE(
                  json_type(provenance) = 'object'
                  AND (
                    (
                      origin = 'compaction'
                      AND json_type(provenance, '$.source') = 'text'
                      AND json_extract(provenance, '$.source') = 'compaction'
                      AND json_type(provenance, '$.compactionId') = 'text'
                      AND length(trim(
                        json_extract(provenance, '$.compactionId'),
                        char(9) || char(10) || char(11) || char(12) || char(13) || ' '
                      )) > 0
                    )
                    OR
                    (
                      origin = 'keeper'
                      AND json_type(provenance, '$.source') = 'text'
                      AND json_extract(provenance, '$.source') = 'keeper'
                      AND json_type(provenance, '$.sessionId') = 'text'
                      AND length(trim(
                        json_extract(provenance, '$.sessionId'),
                        char(9) || char(10) || char(11) || char(12) || char(13) || ' '
                      )) > 0
                      AND json_type(provenance, '$.batchBasedOnSeq') = 'integer'
                      AND json_extract(provenance, '$.batchBasedOnSeq') >= 0
                      AND json_type(provenance, '$.settled') = 'true'
                    )
                    OR
                    (
                      (origin = 'worker' OR substr(origin, 1, 7) = 'worker:')
                      AND json_type(provenance, '$.source') = 'text'
                      AND json_extract(provenance, '$.source') = 'memory_save'
                      AND json_type(provenance, '$.sessionId') = 'text'
                      AND length(trim(
                        json_extract(provenance, '$.sessionId'),
                        char(9) || char(10) || char(11) || char(12) || char(13) || ' '
                      )) > 0
                      AND json_type(provenance, '$.settled') = 'true'
                    )
                  ),
                  0
                )
              ELSE 0
            END = 0
        `).run()
        n = Number(res?.changes ?? 0)
      })
      return n
    })
  }

  function list(filter?: { category?: string; state?: State }): ClaimRow[] {
    if (filter?.category !== undefined && filter?.state !== undefined) {
      return db.prepare(`SELECT * FROM claims WHERE category = ? AND state = ? ORDER BY created_at DESC, rowid DESC`).all(filter.category, filter.state) as unknown as ClaimRow[]
    }
    if (filter?.category !== undefined) {
      return db.prepare(`SELECT * FROM claims WHERE category = ? ORDER BY created_at DESC, rowid DESC`).all(filter.category) as unknown as ClaimRow[]
    }
    if (filter?.state !== undefined) {
      return db.prepare(`SELECT * FROM claims WHERE state = ? ORDER BY created_at DESC, rowid DESC`).all(filter.state) as unknown as ClaimRow[]
    }
    return db.prepare(`SELECT * FROM claims ORDER BY created_at DESC, rowid DESC LIMIT 200`).all() as unknown as ClaimRow[]
  }

  return { intake, graduate, confirm, rescind, reconcileBoot, list, get, stateOf }
}

export type Pipeline = ReturnType<typeof makePipeline>
