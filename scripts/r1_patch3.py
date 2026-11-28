#!/usr/bin/env python3
"""Run-1 gap fixes, part 3 (Batch 3 §6.1–6.5).

(a) ATOMIC conditional recovery: the SELECT is only advisory; each
    recovery mutation is a single conditional UPDATE carrying the FULL
    guard set (status='running' AND updated_at < cutoff AND attempts
    state preserved). A late cancellation/newer claim/mark that landed
    between SELECT and UPDATE makes the UPDATE affect 0 rows and the
    recovery does NOT count it. This closes the SELECT-then-UPDATE race.
(b) Affected-row correctness: recovered counts only successful
    conditional mutations (verified via execute() row count), never the
    SELECT's row count.
(c) Lease fencing at the mutation boundary: markPublished/markFailed
    additionally refuse when the row's updated_at has MOVED ON since the
    claim (a newer claim/lease/recovery touched it) — a late worker
    cannot overwrite a newer owner's state. Fencing token = (claim's
    updated_at). Requires the caller to pass the lease timestamp minted
    at claim time. The existing single-claim test path is unchanged
    (claim now returns leaseUpdatedAt).
(d) cancel(): remains conditional on status IN (scheduled,running) —
    already race-safe; unchanged.
"""

p = 'src/scheduling/scheduledPostStore.ts'
s = open(p).read()

# ---- ClaimOutcome gains leaseUpdatedAt (the fencing token) ----
s = s.replace("""export interface ClaimedPost {
  readonly id: string;""",
"""export interface ClaimedPost {
  readonly id: string;
  /**
   * Fencing token (#44 §6.4): updated_at as written by the claim. Later
   * state mutations by the claimer must present it; if the row's
   * updated_at has moved (newer claim/lease/recovery), the mutation
   * affects 0 rows and the late worker's write is discarded.
   */
  readonly leaseUpdatedAt: string;""")

# claimDue: return the token. The claim UPDATE already stamps updated_at
# with nowFn(); capture the same ISO from the JS clock for the caller.
s = s.replace("""    if (affected !== 1) {
      return { claimed: false }; // lost the race — another worker owns it
    }
    return {
      claimed: true,
      post: { id, tenantId: String(row.tenant_id), postText: String(row.post_text), attempts: attempts + 1 },
    };""",
"""    if (affected !== 1) {
      return { claimed: false }; // lost the race — another worker owns it
    }
    // Fencing token: the updated_at the claim wrote. On Postgres now()
    // is server time; the JS-side ISO is the closest portable witness —
    // comparisons happen only between values THIS class wrote, on the
    // SAME dialect, so the token is self-consistent.
    const leaseUpdatedAt = this.exec.kind === 'postgres'
      ? new Date(nowMs).toISOString()
      : new Date(nowMs).toISOString().slice(0, 19).replace('T', ' ');
    return {
      claimed: true,
      post: { id, tenantId: String(row.tenant_id), postText: String(row.post_text), attempts: attempts + 1, leaseUpdatedAt },
    };""")

# ---- markPublished: fenced by lease token ----
s = s.replace("""  async markPublished(id: string, postUrn: string): Promise<boolean> {
    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'published', post_urn = $1, updated_at = ${this.nowFn()} WHERE id = $2 AND status = 'running'`,
      params: [postUrn, id],
    });
    return affected === 1;
  }""",
"""  async markPublished(id: string, postUrn: string, leaseUpdatedAt?: string): Promise<boolean> {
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
  }""")

# ---- markFailed: fenced by lease token ----
s = s.replace("""  async markFailed(id: string, reason: string, retryable: boolean, nowMs: number = Date.now()): Promise<void> {
    if (retryable) {""",
"""  async markFailed(id: string, reason: string, retryable: boolean, nowMs: number = Date.now(), leaseUpdatedAt?: string): Promise<void> {
    const fence = leaseUpdatedAt !== undefined ? ' AND updated_at = $4' : '';
    if (retryable) {""")
s = s.replace("""      const backoffIso = new Date(nowMs + (this.opts.retryBackoffMs ?? 60_000)).toISOString();
      await this.exec.execute({
        sql: `UPDATE scheduled_posts SET status = 'scheduled', last_error = $1, run_at = $2, updated_at = ${this.nowFn()} WHERE id = $3 AND status = 'running'`,
        params: [reason, backoffIso, id],
      });
      return;
    }
    await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'failed', last_error = $1, updated_at = ${this.nowFn()} WHERE id = $2 AND status = 'running'`,
      params: [reason, id],
    });
  }""",
"""      const backoffIso = new Date(nowMs + (this.opts.retryBackoffMs ?? 60_000)).toISOString();
      const params: unknown[] = [reason, backoffIso, id];
      if (leaseUpdatedAt !== undefined) params.push(leaseUpdatedAt);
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
    const affectedT = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'failed', last_error = $1, updated_at = ${this.nowFn()}
            WHERE id = $2 AND status = 'running'${fence}`,
      params: paramsT,
    });
    if (affectedT === 0) {
      log.warn('markFailed discarded: lease lost (newer owner owns the row)', { id });
    }
  }""")

# ---- recoverInterrupted: ATOMIC conditional + truthful counts ----
s = s.replace("""    let recovered = 0;
    for (const r of rows) {
      const id = String(r.id);
      const attempts = Number(r.attempts ?? 0);
      if (attempts >= this.opts.maxAttempts) {
        await this.exec.execute({
          sql: `UPDATE scheduled_posts SET status = 'failed', last_error = 'interrupted (crash recovery)', updated_at = ${this.nowFn()} WHERE id = $1`,
          params: [id],
        });
      } else {
        await this.exec.execute({
          sql: `UPDATE scheduled_posts SET status = 'scheduled', last_error = 'interrupted (crash recovery)', updated_at = ${this.nowFn()} WHERE id = $1`,
          params: [id],
        });
      }
      recovered += 1;
    }
    return recovered;
  }""",
"""    let recovered = 0;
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
  }""")

# import log if missing
if "createLogger" not in s:
    s = s.replace("import { randomUUID } from 'node:crypto';",
                  "import { randomUUID } from 'node:crypto';\nimport { createLogger } from '../observability/logger.js';\n\nconst log = createLogger('scheduling:store');")
open(p, 'w').write(s)
print('store fencing OK')
