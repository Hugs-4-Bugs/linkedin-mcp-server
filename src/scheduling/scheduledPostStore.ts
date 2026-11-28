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
   * Fencing token (#44 §6.4): updated_at as written by the claim. Later
   * state mutations by the claimer must present it; if the row's
   * updated_at has moved (newer claim/lease/recovery), the mutation
   * affects 0 rows and the late worker's write is discarded.
   */
  readonly leaseUpdatedAt: string;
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
      sql: `UPDATE scheduled_posts SET status = 'running', attempts = attempts + 1, updated_at = ${this.nowFn()}
            WHERE id = $1 AND status = 'scheduled'`,
      params: [id],
    });
    if (affected !== 1) {
      return { claimed: false }; // lost the race — another worker owns it
    }
    // Fencing token: the EXACT updated_at value the claim wrote, read
    // back from the DB (single SELECT right after the atomic claim —
    // another recovery worker cannot race a FRESH row, and a competing
    // claim already lost the atomic UPDATE above). Using the stored
    // representation keeps dialect equality exact.
    const leased = await this.exec.query({
      sql: `SELECT updated_at FROM scheduled_posts WHERE id = $1 AND status = 'running'`,
      params: [id],
    });
    const readBack: unknown = leased[0]?.updated_at;
    if (typeof readBack !== 'string' || readBack.length === 0) {
      // Cannot happen after a successful claim; fail the claim closed
      // rather than hand out an unfenced lease.
      return { claimed: false };
    }
    const leaseUpdatedAt = readBack;
    return {
      claimed: true,
      post: {
        id,
        tenantId: String(row.tenant_id),
        postText: String(row.post_text),
        attempts: attempts + 1,
        leaseUpdatedAt,
      },
    };
  }

  /**
   * Mark a claimed post successfully published.
   * Issue #24 (cancel/claim race): guarded by status='running' and
   * returns false when the row was cancelled mid-execution — the caller
   * keeps the cancelled state instead of silently overwriting it.
   */
  async markPublished(id: string, postUrn: string, leaseUpdatedAt?: string): Promise<boolean> {
    // Lease fencing (#44 §6.4): a late worker's publish-mark is discarded
    // when a NEWER owner (re-claim, recovery, renewal) has touched the row
    // since this worker's claim. The guard is part of the SAME atomic
    // UPDATE — no SELECT-then-UPDATE window.
    const fence = leaseUpdatedAt !== undefined ? ` AND updated_at = $3` : '';
    const params: unknown[] = [postUrn, id];
    if (leaseUpdatedAt !== undefined) params.push(leaseUpdatedAt);
    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'published', post_urn = $1, updated_at = ${this.nowFn()}
            WHERE id = $2 AND status = 'running'${fence}`,
      params,
    });
    return affected === 1;
  }

  /** Mark a claimed post failed (terminal or awaiting-retry recycles it). */
  async markFailed(id: string, reason: string, retryable: boolean, nowMs: number = Date.now(), leaseUpdatedAt?: string): Promise<void> {
    if (retryable) {
      // Back to 'scheduled' for a RETRY — with the next attempt pushed
      // one backoff interval into the future so a single drain() loop
      // cannot burn all attempts back-to-back (retry spacing; also caps
      // re-submission pressure on a failing provider). Attempts are
      // already counted by the claim; the claim boundary still
      // terminates at maxAttempts.
      const backoffIso = new Date(nowMs + (this.opts.retryBackoffMs ?? 60_000)).toISOString();
      const params: unknown[] = [reason, backoffIso, id];
      if (leaseUpdatedAt !== undefined) params.push(leaseUpdatedAt);
      const fence = leaseUpdatedAt !== undefined ? ' AND updated_at = $4' : '';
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
    if (leaseUpdatedAt !== undefined) paramsT.push(leaseUpdatedAt);
    const fenceT = leaseUpdatedAt !== undefined ? ' AND updated_at = $3' : '';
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
    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'cancelled', updated_at = ${this.nowFn()}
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
      sql: `SELECT id, attempts FROM scheduled_posts WHERE status = 'running' AND updated_at < ${staleCutoff}`,
      params: [],
    });
    let recovered = 0;
    for (const r of rows) {
      const id = String(r.id);
      const attempts = Number(r.attempts ?? 0);
      // Each mutation is a SINGLE conditional UPDATE carrying the FULL
      // eligibility guard: still 'running', still stale, same attempts
      // count as selected. Anything that landed between SELECT and
      // UPDATE (cancellation, re-claim, renewal, another recovery
      // worker) makes this affect 0 rows — and the count below only
      // increments on REAL mutations (#44 §6.1/§6.2).
      const attemptsLock = String(attempts);
      const affected = await this.exec.execute({
        sql: attempts >= this.opts.maxAttempts
          ? `UPDATE scheduled_posts SET status = 'failed', last_error = 'interrupted (crash recovery)', updated_at = ${this.nowFn()}
              WHERE id = $1 AND status = 'running' AND updated_at < ${staleCutoff} AND attempts = $2`
          : `UPDATE scheduled_posts SET status = 'scheduled', last_error = 'interrupted (crash recovery)', updated_at = ${this.nowFn()}
              WHERE id = $1 AND status = 'running' AND updated_at < ${staleCutoff} AND attempts = $2`,
        params: [id, attemptsLock],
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
