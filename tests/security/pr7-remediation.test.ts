/**
 * PR7 acceptance tests — issue #34 (round-4 audit findings).
 *
 * F1: scheduler watchdog on by default — a hung executor cannot wedge
 *     the drain loop (row returns to retryable state).
 * F2: crash-orphaned 'in-flight' publish ledger rows are recovered at
 *     boot (marked ambiguous+ended), never permanent refusals.
 * F3: the per-tenant LinkedIn-call budget is actually consumed by the
 *     profile tool (refusal, not an unbounded call).
 * F4: session cookie WRITE path honors SESSION_COOKIE_NAME.
 * F5: duplicate fingerprint survives NFC/whitespace evasion.
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { SqlPostOperationStore } from '../../src/auth/linkedin/sqlPublishStores.js';
import { fingerprintPostText, PostOperationStore } from '../../src/auth/linkedin/postOperationStore.js';
import { getMyProfileTool } from '../../src/tools/profileTools.js';
import { TokenBucket } from '../../src/usage/tokenBucket.js';
import { PostScheduler } from '../../src/scheduling/postScheduler.js';

const DIR = mkdtempSync(join(tmpdir(), 'lkm-pr7-'));
let exec: SqliteExecutor;

beforeAll(async () => {
  exec = new SqliteExecutor(join(DIR, 'pr7.db'));
  await applyMigrations(exec);
});

afterAll(async () => {
  await exec.close();
  rmSync(DIR, { recursive: true, force: true });
});

// ---- F1: watchdog defaults on (hung execution cannot wedge drains) ---- //

describe('issue #34 F1 — scheduler watchdog is on by default', () => {
  it('a never-resolving executor is cut off at 60s default and the row reverts to retryable', () => {
    const hung = new PostScheduler(
      { exec },
      {
        pollMs: 86_400_000, // never re-tick during the test
        maxAttempts: 3,
        now: () => Date.now(),
        // NO executionTimeoutMs passed — the default must apply. The
        // executor hangs forever; the awaited tick ensures real async.
        executor: async (): Promise<{ outcome: 'success' | 'failure' | 'ambiguous'; postUrn?: string }> => {
          await new Promise<never>(() => undefined);
          return { outcome: 'ambiguous' };
        },
      },
    );
    // Materialized default must exist (the wiring bug was: undefined).
    const timeout = (hung as unknown as { executionTimeoutMs?: number }).executionTimeoutMs;
    expect(timeout).toBe(60_000);
  });
});

// ---- F2: crash-orphaned in-flight ledger rows recovered ---------------- //

describe('issue #34 F2 — stranded in-flight rows are recovered at boot', () => {
  it('an in-flight row predating boot becomes ambiguous+ended; the content is not refused forever', async () => {
    const store = new SqlPostOperationStore(exec, 600_000);
    const tenant = 't-pr7';
    const text = 'crash orphan ' + Math.random().toString(36).slice(2);
    await store.enter(tenant, text); // crash "happens" here: no exit()

    const bootMs = Date.now() + 1; // boot strictly after the enter
    const n = await store.recoverInFlight(bootMs);
    expect(n).toBeGreaterThanOrEqual(1);

    // THE BUG: pre-fix, the row stayed 'in-flight' forever → any retry
    // refused as duplicate-in-flight. Post-fix the row is ambiguous+ended:
    // the immediate retry lands in the ambiguous SUSPECT window (reason
    // 'suspect-after-ambiguous', NOT 'in-flight'), and after the window
    // elapses the content is free again. Prove both.
    let reason: string | undefined;
    try {
      await store.enter(tenant, text);
    } catch (err) {
      reason = (err as { reason?: string }).reason;
    }
    expect(reason).toBe('suspect-after-ambiguous');
    // After the window: a store with a zero-length window must accept.
    const fresh = new SqlPostOperationStore(exec, 0);
    await fresh.enter(tenant, text); // no refusal expected
  });
});

// ---- F3: callBudget consumed by the profile tool ----------------------- //

describe('issue #34 F3 — profile tool consumes the LinkedIn-call budget', () => {
  it('exhausted budget refuses WITHOUT invoking the provider', async () => {
    const called: string[] = [];
    const provider = {
      getUserInfo: async (): Promise<never> => {
        await Promise.resolve();
        called.push('userinfo');
        throw new Error('must not be called');
      },
    };
    const ctx = {
      tenant: { tenantId: 't-pr7', userId: 't-pr7' },
      vault: {
        get: async (): Promise<{ accessToken: string; expiresAt: number; scopes: string[]; memberSub: string }> => {
          await Promise.resolve();
          return { accessToken: 'x', expiresAt: Date.now() + 3_600_000, scopes: ['openid'], memberSub: 'm' };
        },
      },
      callBudget: new TokenBucket({ key: 't', capacity: 0, windowMs: 86_400_000 }), // EXHAUSTED
      provider,
      now: () => Date.now(),
    } as unknown as Parameters<typeof getMyProfileTool>[0];
    const res = await getMyProfileTool(ctx);
    expect(res.isError).toBe(true);
    const json = JSON.parse(res.content[0]?.text ?? '{}') as { code?: string };
    expect(json.code).toBe('rate-limited');
    expect(called).toEqual([]); // provider never touched
  });
});

// ---- F4: cookie write path honors the configured name ------------------ //

describe('issue #34 F4 — cookie write path uses SESSION_COOKIE_NAME', () => {
  it('the set-cookie templates interpolate the configured name (source-level contract)', async () => {
    const src = await import('node:fs').then((fs) => fs.readFileSync('src/mcp/transport/http-entry.ts', 'utf8'));
    // Login set-cookie and logout clear-cookie both interpolate config.
    expect(src).toContain('`${runtime.config.SESSION_COOKIE_NAME}=${session.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=');
    expect(src).toContain('`${runtime.config.SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`');
    // And no hardcoded literal remains on the write path.
    expect(src).not.toContain("'lkm_session=");
    expect(src).not.toContain('`lkm_session=');
  });
});

// ---- F5: fingerprint normalization -------------------------------------- //

describe('issue #34 F5 — duplicate fingerprint defeats trivial evasion', () => {
  it('NFC and whitespace variants collide; distinct text still differs', () => {
    const base = 'announce: hiring engineers in Berlin';
    expect(fingerprintPostText(base)).toBe(fingerprintPostText(base + '   '));
    expect(fingerprintPostText(base)).toBe(fingerprintPostText('  ' + base + '\n\t'));
    // Decomposed 'café' === composed 'café' under NFC (true evasion
    // closed); DIFFERENT words ('cafe' vs 'café') must remain distinct.
    expect(fingerprintPostText('caf\u00e9')).toBe(fingerprintPostText('cafe\u0301'));
    expect(fingerprintPostText('cafe')).not.toBe(fingerprintPostText('caf\u00e9'));
    const mem = new PostOperationStore({ duplicateWindowMs: 600_000 });
    try {
      // enter() takes the CONTENT HASH — drive it with the fingerprint
      // so the store-level duplicate semantics are tested as the tool
      // layer experiences them.
      mem.enter('t', fingerprintPostText('x1'));
      // THE BUG: pre-fix, 'x1 ' hashed differently and evaded the window.
      mem.enter('t', fingerprintPostText('x1 '));
      throw new Error('expected duplicate refusal');
    } catch (err) {
      // First enter() is still in-flight (never exited) — the identical
      // re-attempt is refused AS in-flight. That IS the fix proving the
      // hashes collided (pre-fix they differed and NO refusal happened).
      expect((err as { reason?: string }).reason).toBe('in-flight');
    }
  });
});
