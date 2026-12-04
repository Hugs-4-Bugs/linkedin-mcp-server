/**
 * Master assignment steps 12/16 — the durable scheduler worker.
 *
 * Runs INDEPENDENTLY of any AI client session (the whole point: a
 * scheduled post must fire even after ChatGPT/Claude closed). Ties
 * together:
 *   - SqlScheduledPostStore.claimDue (exactly-one-worker claiming)
 *   - publishPostTool via a ToolContext (the FULL safety stack:
 *     duplicate ledger, daily budget, validation, authorization, audit)
 *   - billing entitlement gate (hosted mode): scheduling is a Tier C
 *     autonomous execution — it passes the same gate a manual publish
 *     does, at claim time AND at execution time.
 *
 * No duplicate execution: the claim transition is the idempotency
 * boundary; retries re-enter through claimDue, never by re-submitting.
 * A provider 'unknown outcome' failure (network cut after submission)
 * marks the row ambiguous and is never retried (ADR-016: no auto-retry).
 *
 * Restart and live-instance survival: rows live in SQL; recoverInterrupted()
 * runs at startup and periodically to reclaim stale 'running' leases while
 * converting stale 'publishing' leases to ambiguous (never blind-retry).
 */
import { createLogger } from '../observability/logger.js';
import type { AppRuntime } from '../mcp/serverFactory.js';
import { publishPostTool } from '../tools/publishTools.js';
import type { ToolContext } from '../tools/toolContext.js';
import type { ToolResult } from '../tools/connectionTools.js';
import { currentTenant, runWithTenant } from '../identity/requestTenant.js';
import { SqlScheduledPostStore } from './scheduledPostStore.js';

const log = createLogger('scheduling');

export interface PublishOutcome {
  readonly published: boolean;
  readonly postUrn?: string | undefined;
  readonly error?: string | undefined;
  readonly ambiguous?: boolean | undefined;
}

export interface SchedulerOptions {
  readonly pollMs: number;          // poll interval
  readonly maxAttempts: number;    // bounded retries
  readonly now: () => number;       // injectable clock
  /** Hard cap per scheduled execution; a wedged executor cannot wedge
   * the drain loop. Default 60s (issue #34 F1: previously optional and
   * unset in the production factory — a hung provider call then wedged
   * the single-flight guard and silently halted ALL tenants' queues). */
  readonly executionTimeoutMs?: number;
  /** Periodic stale-lease recovery cadence for already-running instances. */
  readonly recoveryIntervalMs?: number;
  readonly executor: (post: { id: string; tenantId: string; postText: string }) => Promise<PublishOutcome>;
}

/**
 * Build the default executor: runs the REAL publishPostTool under the
 * post's tenant identity, through the runtime's ToolContext — wrapped in
 * the SAME billing gate and audit/metrics wrappers the MCP dispatch
 * uses (issue #22: the scheduler previously called publishPostTool
 * directly and BYPASSED entitlement + quota + audit entirely).
 *
 * Wrappers are injected by the caller (serverFactory) so this module
 * stays import-cycle-free; the fallback (plain run) only applies when
 * no gate is provided (pure in-memory local mode: no billing, and the
 * scheduler itself refuses to run without persistence anyway).
 */
export interface ExecutorWrappers {
  /** Entitlement+quota gate around the tool call (may refuse). */
  gate: (tool: string, fn: () => Promise<ToolResult>) => Promise<ToolResult>;
  /** Audit row + tool-call metric emission (never breaks the call). */
  audited: (tool: string, fn: () => Promise<ToolResult>) => Promise<ToolResult>;
}

export function toolExecutor(
  runtime: AppRuntime,
  wrappers?: ExecutorWrappers,
): SchedulerOptions['executor'] {
  const gate = wrappers?.gate ?? (async (_t, fn) => fn());
  const audited = wrappers?.audited ?? (async (_t, fn) => fn());
  return async (post) => {
    try {
      const ctx = toolContextFromRuntime(runtime);
      const result = await audited('linkedin_publish_post', () => gate('linkedin_publish_post', async () =>
        await publishPostTool(ctx, { text: post.postText, confirm: true })));
      // publishPostTool returns isError results for expected refusals
      // (not-connected, expired, duplicate, budget, entitlement). Those
      // are NOT retryable — the tool layer already decided.
      const text = result.content[0]?.text ?? '{}';
      let payload: { published?: boolean; postUrn?: string; code?: string } = {};
      try { payload = JSON.parse(text) as { published?: boolean; postUrn?: string; code?: string }; } catch { /* non-JSON error text */ }
      const outcome: PublishOutcome = result.isError === true
        ? { published: false, ambiguous: payload.code === 'ambiguous', error: text.slice(0, 200) }
        : { published: payload.published === true, postUrn: payload.postUrn };
      return outcome;
    } catch (err) {
      // A thrown executor error has unknown side-effect timing; classify it
      // as ambiguous rather than risking a duplicate provider write.
      const outcome: PublishOutcome = { published: false, ambiguous: true, error: err instanceof Error ? err.message : String(err) };
      return outcome;
    }
  };
}

function toolContextFromRuntime(runtime: AppRuntime): ToolContext {
  // The ToolContext derives the tenant from the ALS request context.
  // The scheduler runs OUTSIDE a request: runWithTenant pins the post's
  // tenant for the duration of the execution so every gate (vault,
  // budget, billing) resolves the SAME tenant the post was created for.
  // The scheduler runs outside requests; runWithTenant (in executeOne)
  // pins the post's tenant for each execution, so currentTenant()
  // resolves the post's tenant at fire time. Production never injects
  // a factory — serverFactory constructs the scheduler directly.
  const tenant = currentTenant();
  return {
    config: runtime.config,
    tenant,
    connection: runtime.connection,
    callBudget: runtime.callBudgets.for(`linkedin-calls:${tenant.tenantId}`),
    vault: runtime.vault,
    provider: runtime.provider,
    postOps: runtime.postOps,
    publishBudget: runtime.publishBudgets.for(`publish:${tenant.tenantId}`),
    publishBudgetSql: runtime.publishBudgetSql,
    now: () => Date.now(),
    auditSink: runtime.authStore !== undefined
      ? async (tool, outcome) => { await runtime.authStore?.audit(tenant.tenantId, `tool:${tool}`, `tool-call:${outcome}`); }
      : undefined,
  };
}


/** Reject with a TimeoutError after ms, leaving the underlying promise
 * to its own devices (it is never awaited again by this path). */
function withTimeout<T>(p: Promise<T>, ms: number | undefined, label: string): Promise<T> {
  if (ms === undefined) return p;
  const timeoutErr = new Error(label);
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => { reject(timeoutErr); }, ms);
    t.unref();
    p.then((v) => { clearTimeout(t); resolve(v); }, (e: unknown) => { clearTimeout(t); reject(e instanceof Error ? e : new Error(String(e))); });
  });
}

export class PostScheduler {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = false;
  private drainInFlight: Promise<number> | undefined;
  private readonly store: SqlScheduledPostStore;
  private readonly recoveryIntervalMs: number;
  private lastRecoveryAtMs: number | undefined;

  constructor(
    private readonly storeExec: { exec: import('../storage/sqlExecutor.js').SqlExecutor },
    private readonly opts: SchedulerOptions,
  ) {
    this.store = new SqlScheduledPostStore(storeExec.exec, { maxAttempts: opts.maxAttempts });
    // F1 (#34): materialize the watchdog default here so EVERY wiring
    // (including the production factory, which passes no timeout) gets
    // the cap — withTimeout() previously no-oped on undefined, letting a
    // single hung execution wedge the drain loop's re-entrancy guard.
    this.executionTimeoutMs = opts.executionTimeoutMs ?? 60_000;
    const recoveryIntervalMs = opts.recoveryIntervalMs ?? 30_000;
    this.recoveryIntervalMs = Number.isFinite(recoveryIntervalMs) && recoveryIntervalMs > 0
      ? recoveryIntervalMs
      : 30_000;
  }
  private readonly executionTimeoutMs: number;

  /** Start the worker loop (idempotent). */
  start(): void {
    if (this.stopped || this.timer !== undefined) return;
    const tick = (): void => {
      if (this.stopped) return;
      // Issue #25: a tick error (DB hiccup, pool exhaustion) must NEVER
      // surface as an unhandled rejection — Node >=15 default-terminates
      // the process on those. Log and let the next tick retry.
      void this.drain().catch((err: unknown) => {
        log.error('scheduler tick failed (recoverable)', { error: err instanceof Error ? err.message : String(err) });
      });
    };
    this.timer = setInterval(tick, this.opts.pollMs);
    this.timer.unref(); // never keep the process alive on its own
    log.info('scheduler started', { pollMs: this.opts.pollMs });
  }

  /** Stop future claims and drain the active pass before the DB closes. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    const active = this.drainInFlight;
    if (active !== undefined) {
      try {
        await active;
      } catch (err) {
        log.error('scheduler drain failed during shutdown', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** Recover stale leases: requeue pre-publication crashes; fence publishing as ambiguous. */
  async recover(): Promise<number> {
    const n = await this.store.recoverInterrupted(2 * this.executionTimeoutMs + 30_000);
    this.lastRecoveryAtMs = this.opts.now();
    if (n > 0) log.info('scheduler recovered interrupted posts', { count: n });
    return n;
  }

/** One poll pass: claim due posts until none remain, execute each. */
  drain(): Promise<number> {
    if (this.stopped || this.running) return Promise.resolve(0); // single-flight + shutdown guard
    this.running = true;
    const work = this.drainLoop();
    this.drainInFlight = work;
    return work.finally(() => {
      this.running = false;
      if (this.drainInFlight === work) this.drainInFlight = undefined;
    });
  }

  private async drainLoop(): Promise<number> {
    let executed = 0;
    // Startup recovery alone is insufficient in a multi-instance service:
    // another live instance must eventually reclaim a worker that crashes
    // AFTER this process has already booted. Recovery is conditional and
    // lease-fenced in the store, so concurrent instances can safely race.
    const now = this.opts.now();
    if (this.lastRecoveryAtMs === undefined || now - this.lastRecoveryAtMs >= this.recoveryIntervalMs) {
      await this.recover();
    }
    for (let i = 0; i < 100; i++) { // hard bound per tick
      if (this.stopped) break;
      const claim = await this.store.claimDue(this.opts.now());
      if (!claim.claimed || claim.post === undefined) break;
      // A claim already returned by the DB is treated as in-flight work:
      // stop() waits for this pass (or its bounded execution timeout) before
      // allowing the runtime to close the persistence connection.
      executed += 1;
      await this.executeOne(claim.post.id, claim.post.tenantId, claim.post.postText, claim.post.leaseGeneration);
    }
    return executed;
  }

  private async executeOne(id: string, tenantId: string, postText: string, leaseGeneration: number): Promise<void> {
    // Atomic publication boundary: this conditional transition wins
    // against cancellation/recovery. If cancellation wins first, the
    // worker never calls the provider. Once 'publishing' wins, cancellation
    // is refused; if the process dies after submission may have started,
    // recovery marks the row ambiguous and never blindly re-publishes.
    if (!(await this.store.beginPublication(id, leaseGeneration))) {
      log.warn('lease lost before publication: skipping provider call', { id, tenant: tenantId, generation: leaseGeneration });
      return;
    }
    let outcome: PublishOutcome;
    let retryable = false;
    try {
      const execution = runWithTenant({ tenantId, userId: tenantId }, async () => this.opts.executor({ id, tenantId, postText }));
      // Issue #29 (watchdog): a wedged executor (hung provider call,
      // stuck socket) must not wedge the drain loop forever — bound each
      // execution with a hard timeout. A timeout is ambiguous and is never
      // retried because the provider may already have accepted the write.
      outcome = await withTimeout(execution, this.executionTimeoutMs, 'scheduled execution timed out');
    } catch (err) {
      // Watchdog timeout is an UNCERTAIN outcome, not a cancellation:
      // the underlying execution may still complete on LinkedIn. The
      // A watchdog timeout is ambiguous because the provider may still
      // complete the request. A non-timeout executor rejection is a
      // pre-provider infrastructure failure (the production toolExecutor
      // converts uncertain provider failures into explicit ambiguous results).
      const message = err instanceof Error ? err.message : String(err);
      const timedOut = err instanceof Error && err.message === 'scheduled execution timed out';
      retryable = !timedOut;
      outcome = {
        published: false,
        ambiguous: timedOut,
        error: timedOut
          ? 'execution timed out after the provider may have accepted the post; outcome unknown, not retried (verify manually)'
          : message,
      } satisfies PublishOutcome;
    }
    if (outcome.published) {
      // The store guard requires status='publishing' and the exact lease
      // generation. Cancellation cannot win after this boundary; a newer
      // authoritative transition still prevents a stale worker write.
      // Issue #25: store errors after a successful publish degrade to a
      // log line, never an unhandled rejection; the post DID go out.
      // Fenced by the claim's lease timestamp: a late worker whose
      // lease was superseded cannot overwrite the newer state (#44 §6.4).
      const won = await this.store.markPublished(id, outcome.postUrn ?? 'unknown-urn', leaseGeneration).catch(() => null);
      if (won === null) {
        log.error('markPublished failed (post was published; row state stale)', { id, tenant: tenantId });
        return;
      }
      if (won) {
        log.info('scheduled post published', { id, tenant: tenantId });
      }
      return;
    }
    try {
      if (outcome.ambiguous === true) {
        const marked = await this.store.markAmbiguous(id, outcome.error ?? 'provider outcome unknown; verify manually', leaseGeneration);
        if (!marked) log.warn('markAmbiguous discarded: lease lost or state already transitioned', { id, tenant: tenantId });
      } else {
        await this.store.markFailed(id, outcome.error ?? 'publish refused', retryable, this.opts.now(), leaseGeneration);
      }
    } catch (err) {
      // A failed state write leaves the row in 'publishing'; restart
      // recovery will conservatively mark it ambiguous, never requeue it.
      log.error('scheduled result persistence failed; restart recovery will reconcile', {
        id, tenant: tenantId, error: err instanceof Error ? err.message : String(err),
      });
    }
    log.warn('scheduled post not published', { id, tenant: tenantId, retryable, ambiguous: outcome.ambiguous === true, error: outcome.error?.slice(0, 120) });
  }
}

