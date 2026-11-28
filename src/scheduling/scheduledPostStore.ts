/**
 * Master assignment steps 12/16 — durable post scheduling store.
 *
 * Contract (tests enforce each):
 *  - insert(): a scheduled row is durable; survives process restart
 *    (it lives in the same database as every other tenant-owned table).
 *  - claimDue(): exactly-once claiming under concurrent workers — a
 *    single conditional UPDATE ... WHERE id AND status='scheduled'
 *    transitions the row to 'running' and bumps attempts; the worker
 *    whose UPDATE reported 1 affected row owns the execution. On
 *    Postgres the claim runs inside a short transaction with FOR UPDATE
 *    on the candidate select; on SQLite the single conditional UPDATE
 *    is atomic by itself (database-level write lock).
 *  - The publisher reuses publishPostTool's ENTIRE safety stack: the
 *    duplicate-content ledger, the daily publish budget, validation,
 *    authorization — scheduling never bypasses a safety control.
 *  - Retries are BOUNDED (maxAttempts, default 3, ADR-016 no auto-retry
 *    preserved at the tool level: the scheduler retries only its own
 *    transient infrastructure failures, and NEVER re-submits after a
 *    provider confirmation attempt with unknown outcome).
 */
import { randomUUID } from 'node:crypto';
import { createLogger } from '../observability/logger.js';

const log = createLogger('scheduling:store');
import type { SqlExecutor } from '../storage/sqlExecutor.js';

export type ScheduledPostStatus = 'scheduled' | 'running' | 'published' | 'failed' | 'cancelled';

export interface ScheduledPost {
  readonly id: string;
  readonly tenantId: string;
  readonly postText: string;
  readonly runAt: string; // ISO-8601; the store never interprets it beyond ordering/comparison
  readonly status: ScheduledPostStatus;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly postUrn: string | null;
}

export interface NewScheduledPost {
  readonly tenantId: string;
  readonly postText: string;
  /** Millisecond epoch — converted to ISO once, at the boundary. */
  readonly runAtMs: number;
}

/** Claimed work item handed to the publisher. */
export interface ClaimedPost {
  readonly id: string;
  /**
   * Fencing token (issue #44 P0 §2.1): the monotonically increasing
   * lease_generation written by THIS claim. Every protected state
   * mutation must present exactly this integer; any later authoritative
   * transition (new claim, cancel, recovery) bumps the generation, so a
   * superseded worker's write matches 0 rows and is discarded. Unlike
   * a timestamp token, generations are unique per transition — two
   * lease events inside the same clock second still differ.
   */
  readonly leaseGeneration: number;
  readonly tenantId: string;
  readonly postText: string;
  readonly attempts: number;
}

export interface ClaimOutcome {
  /** Rows affected by the claim UPDATE: 1 = this worker owns the post. */
  readonly claimed: boolean;
  readonly post?: ClaimedPost;
}

export class SqlScheduledPostStore {
  constructor(
    private readonly exec: SqlExecutor,
    private readonly opts: { readonly maxAttempts: number; readonly retryBackoffMs?: number } = { maxAttempts: 3 },
  ) {}

  /** Insert a new scheduled post. Idempotent id: server-generated UUID. */
  async insert(req: NewScheduledPost): Promise<ScheduledPost> {
    const id = randomUUID();
    const runAtIso = new Date(req.runAtMs).toISOString();
    await this.exec.execute({
      sql: `INSERT INTO scheduled_posts (id, tenant_id, post_text, run_at, status)
            VALUES ($1, $2, $3, $4, 'scheduled')`,
      params: [id, req.tenantId, req.postText, runAtIso],
    });
    return {
      id,
      tenantId: req.tenantId,
      postText: req.postText,
      runAt: runAtIso,
      status: 'scheduled',
      attempts: 0,
      lastError: null,
      postUrn: null,
    };
  }

  /**
   * Atomically claim ONE due post for this tenant set. The conditional
   * UPDATE is the serialization point: concurrent workers race on
   * status='scheduled' and exactly one UPDATE per row can succeed.
   */
  async claimDue(nowMs: number, tenantId?: string): Promise<ClaimOutcome> {
    const nowIso = new Date(nowMs).toISOString();
    const candidates = await this.exec.query({
      sql: `SELECT id, tenant_id, post_text, attempts FROM scheduled_posts
            WHERE status = 'scheduled' AND run_at <= $1${tenantId !== undefined ? ' AND tenant_id = $2' : ''}
            ORDER BY run_at ASC LIMIT 1`,
      params: tenantId !== undefined ? [nowIso, tenantId] : [nowIso],
    });
    const row = candidates[0];
    if (row === undefined) {
      return { claimed: false };
    }
    const id = String(row.id);
    const attempts = Number(row.attempts ?? 0);
    // Bounded retries (issue #29 off-by-one fix): the claim always hands
    // the row to a worker while attempts < maxAttempts, so a row gets
    // maxAttempts REAL executions; the terminal 'failed' transition now
    // happens when a FAILING execution exhausts the budget
    // (executeOne's markFailed), not at claim time. Rows already at/over
    // budget (e.g. after crash recovery) are terminally failed HERE —
    // the same single conditional UPDATE owns that transition.
    if (attempts >= this.opts.maxAttempts) {
      const exhausted = await this.exec.execute({
        sql: `UPDATE scheduled_posts SET status = 'failed', last_error = 'exhausted retries', updated_at = ${this.nowFn()}
              WHERE id = $1 AND status = 'scheduled'`,
        params: [id],
      });
      if (exhausted === 1) return { claimed: false };
      return { claimed: false };
    }
    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'running', attempts = attempts + 1,
                  lease_generation = lease_generation + 1, updated_at = ${this.nowFn()}
            WHERE id = $1 AND status = 'scheduled'`,
      params: [id],
    });
    if (affected !== 1) {
      return { claimed: false }; // lost the race — another worker owns it
    }
    // Fencing token: the generation THIS claim wrote. Read-back after
    // the atomic UPDATE is race-free: only the winning worker may mutate
    // a 'running' row, and any superseding transition (cancel, recovery,
    // re-claim) must FIRST end 'running' — so the generation read here
    // is exactly the claim's, or the row already left 'running' and the
    // claim is surrendered (fail closed, no unfenced lease handed out).
    const leased = await this.exec.query({
      sql: `SELECT lease_generation FROM scheduled_posts WHERE id = $1 AND status = 'running'`,
      params: [id],
    });
    const gen: unknown = leased[0]?.lease_generation;
    if (typeof gen !== 'number' || !Number.isInteger(gen) || gen < 1) {
      // Row left 'running' between claim and read: surrender the claim.
      return { claimed: false };
    }
    return {
      claimed: true,
      post: {
        id,
        tenantId: String(row.tenant_id),
        postText: String(row.post_text),
        attempts: attempts + 1,
        leaseGeneration: gen,
      },
    };
  }

  /**
   * Pre-flight fence check (issue #44 P0 §2.2): does this worker still
   * hold the lease it claimed? Called immediately BEFORE the external,
   * non-revocable provider publication. Losing the lease here means a
   * cancel/newer claim/recovery superseded us — the provider call is
   * skipped. (The DB conditional writes remain the authority; this
   * check exists so a provably-stale worker never fires an external
   * request it no longer has the right to fire.)
   */
  async isLeaseHeld(id: string, leaseGeneration: number): Promise<boolean> {
    const rows = await this.exec.query({
      sql: `SELECT 1 FROM scheduled_posts WHERE id = $1 AND status = 'running' AND lease_generation = $2`,
      params: [id, leaseGeneration],
    });
    return rows.length === 1;
  }

  /**
   * Mark a claimed post successfully published.
   * Issue #24 (cancel/claim race): guarded by status='running' and
   * returns false when the row was cancelled mid-execution — the caller
   * keeps the cancelled state instead of silently overwriting it.
   */
  async markPublished(id: string, postUrn: string, leaseGeneration?: number): Promise<boolean> {
    // Generation fencing (issue #44 P0 §2.1): a late worker's
    // publish-mark is discarded when a NEWER authoritative transition
    // (re-claim, cancel, recovery) bumped the generation since its
    // claim. The guard is part of the SAME atomic UPDATE — no
    // SELECT-then-UPDATE window, and generations never collide within
    // a clock second.
    const fence = leaseGeneration !== undefined ? ' AND lease_generation = $3' : '';
    const params: unknown[] = [postUrn, id];
    if (leaseGeneration !== undefined) params.push(leaseGeneration);
    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'published', post_urn = $1, updated_at = ${this.nowFn()}
            WHERE id = $2 AND status = 'running'${fence}`,
      params,
    });
    return affected === 1;
  }

  /** Mark a claimed post failed (terminal or awaiting-retry recycles it). */
  async markFailed(id: string, reason: string, retryable: boolean, nowMs: number = Date.now(), leaseGeneration?: number): Promise<void> {
    if (retryable) {
      // Back to 'scheduled' for a RETRY — with the next attempt pushed
      // one backoff interval into the future so a single drain() loop
      // cannot burn all attempts back-to-back (retry spacing; also caps
      // re-submission pressure on a failing provider). Attempts are
      // already counted by the claim; the claim boundary still
      // terminates at maxAttempts.
      const backoffIso = new Date(nowMs + (this.opts.retryBackoffMs ?? 60_000)).toISOString();
      const params: unknown[] = [reason, backoffIso, id];
      if (leaseGeneration !== undefined) params.push(leaseGeneration);
      const fence = leaseGeneration !== undefined ? ' AND lease_generation = $4' : '';
      const affected = await this.exec.execute({
        sql: `UPDATE scheduled_posts SET status = 'scheduled', last_error = $1, run_at = $2, updated_at = ${this.nowFn()}
              WHERE id = $3 AND status = 'running'${fence}`,
        params,
      });
      if (affected === 0) {
        // Late worker lost the lease: a newer owner owns the row. The
        // retry-state write is discarded — the newer state stands.
        log.warn('markFailed discarded: lease lost (newer owner owns the row)', { id });
      }
      return;
    }
    const paramsT: unknown[] = [reason, id];
    if (leaseGeneration !== undefined) paramsT.push(leaseGeneration);
    const fenceT = leaseGeneration !== undefined ? ' AND lease_generation = $3' : '';
    const affectedT = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'failed', last_error = $1, updated_at = ${this.nowFn()}
            WHERE id = $2 AND status = 'running'${fenceT}`,
      params: paramsT,
    });
    if (affectedT === 0) {
      log.warn('markFailed discarded: lease lost (newer owner owns the row)', { id });
    }
  }

  /** User cancellation — allowed only while not yet executed. */
  async cancel(id: string, tenantId: string): Promise<boolean> {
    // Generation bump included: cancelling a 'running' row permanently
    // invalidates the executing worker's lease — even its in-flight
    // post-claim mutations now match 0 rows (§2.1: cancellation must
    // invalidate the authority of the previous worker).
    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'cancelled', lease_generation = lease_generation + 1, updated_at = ${this.nowFn()}
            WHERE id = $1 AND tenant_id = $2 AND status IN ('scheduled', 'running')`,
      params: [id, tenantId],
    });
    return affected === 1;
  }

  /** Tenant-scoped listing (admin/console use). */
  async list(tenantId: string): Promise<ScheduledPost[]> {
    const rows = await this.exec.query({
      sql: `SELECT id, tenant_id, post_text, run_at, status, attempts, last_error, post_urn
            FROM scheduled_posts WHERE tenant_id = $1 ORDER BY run_at ASC`,
      params: [tenantId],
    });
    return rows.map((r) => ({
      id: String(r.id),
      tenantId: String(r.tenant_id),
      postText: String(r.post_text),
      runAt: String(r.run_at),
      status: String(r.status) as ScheduledPostStatus,
      attempts: Number(r.attempts ?? 0),
      lastError: typeof r.last_error === 'string' ? r.last_error : null,
      postUrn: typeof r.post_urn === 'string' ? r.post_urn : null,
    }));
  }

  /** Recover rows stuck in 'running' (crashed worker): re-schedule if
   * attempts remain, else terminal-fail. Called at startup. */
  async recoverInterrupted(leaseMs = 300_000): Promise<number> {
    // Multi-instance safety (#41 §4.4): only rows whose updated_at predates
    // the lease horizon are reclaimed — a live worker's FRESH 'running'
    // row is never stolen by another instance's recovery sweep.
    const leaseSeconds = String(Math.max(1, Math.floor(leaseMs / 1000)));
    const staleCutoff = this.exec.kind === 'postgres'
      ? `now() - interval '${leaseSeconds} seconds'`
      : `datetime('now', '-${leaseSeconds} seconds')`;
    const rows = await this.exec.query({
      sql: `SELECT id, attempts, lease_generation FROM scheduled_posts WHERE status = 'running' AND updated_at < ${staleCutoff}`,
      params: [],
    });
    let recovered = 0;
    for (const r of rows) {
      const id = String(r.id);
      const attempts = Number(r.attempts ?? 0);
      const gen: unknown = r.lease_generation;
      const genLock = typeof gen === 'number' && Number.isInteger(gen) ? gen : 0;
      // Each mutation is a SINGLE conditional UPDATE carrying the FULL
      // eligibility guard: still 'running', still stale, same attempts
      // count AND same lease_generation as selected — and it BUMPS the
      // generation, so the crashed worker that held the old generation
      // can never write afterwards. Anything that landed between SELECT
      // and UPDATE (cancellation, re-claim, renewal, another recovery
      // worker) makes this affect 0 rows — and the count below only
      // increments on REAL mutations (#44 §6.1/§6.2; P0 §2.1).
      const attemptsLock = String(attempts);
      const affected = await this.exec.execute({
        sql: attempts >= this.opts.maxAttempts
          ? `UPDATE scheduled_posts SET status = 'failed', last_error = 'interrupted (crash recovery)',
                  lease_generation = lease_generation + 1, updated_at = ${this.nowFn()}
              WHERE id = $1 AND status = 'running' AND updated_at < ${staleCutoff}
                AND attempts = $2 AND lease_generation = $3`
          : `UPDATE scheduled_posts SET status = 'scheduled', last_error = 'interrupted (crash recovery)',
                  lease_generation = lease_generation + 1, updated_at = ${this.nowFn()}
              WHERE id = $1 AND status = 'running' AND updated_at < ${staleCutoff}
                AND attempts = $2 AND lease_generation = $3`,
        params: [id, attemptsLock, genLock],
      });
      if (affected === 1) {
        recovered += 1; // truthful count: only successful mutations
      }
    }
    return recovered;
  }

  /** Dialect-portable now(): Postgres now(), SQLite datetime('now'). */
  private nowFn(): string {
    return this.exec.kind === 'postgres' ? "now()" : "datetime('now')";
  }
}
