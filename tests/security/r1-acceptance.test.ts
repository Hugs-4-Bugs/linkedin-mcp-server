/**
 * Run 1 acceptance (issue #44) — acceptance-level hardening tests:
 *  1. Draft cursor consistency under concurrent mutations (§3.3) — a
 *     keyset cursor stays deterministic when rows are inserted/updated
 *     between page fetches; no duplicates, no skipped records beyond the
 *     documented keyset semantics.
 *  2. Draft validation edge inputs (§3.2) — enormous text is rejected
 *     before persistence; MCP error surfaces carry no stack traces.
 *  3. Real media provider redirect policy (§4.2): a signed upload URL
 *     that would REDIRECT is never followed — the transfer fails closed;
 *     policy-violating URLs (http, foreign host, credentials, port,
 *     fragment) are refused BEFORE any fetch; reasons never leak the URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { SqlDraftStore } from '../../src/drafts/draftStore.js';
import { LinkedInRealMediaProvider } from '../../src/auth/linkedin/realMediaProvider.js';

const DIR = mkdtempSync(join(tmpdir(), 'lkm-r1-acc-'));

// ---------------------------------------------------------------------------
// 1 + 2: drafts
// ---------------------------------------------------------------------------
describe('draft cursor consistency under concurrent mutation (#44 §3.3)', () => {
  let store: SqlDraftStore;

  beforeAll(async () => {
    exec = new SqliteExecutor(join(DIR, 'c.db'));
    await applyMigrations(exec);
    store = new SqlDraftStore(exec);
  });

  it('a cursor minted before a later insert still enumerates every pre-existing row exactly once', async () => {
    // 5 rows, timestamps in fixed order:
    for (let i = 0; i < 5; i++) {
      await store.create(
        { tenantId: 'cc', userId: 'cu', text: `r${String(i)}` },
        new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      );
    }
    const page1 = await store.list('cc', 'cu', { limit: 3 });
    expect(page1.drafts.length).toBe(3);
    expect(page1.nextCursor).toBeTruthy();
    // A NEWER row lands between page fetches (newest, sorts before all):
    await store.create({ tenantId: 'cc', userId: 'cu', text: 'newest' }, '2026-12-01T00:00:00.000Z');
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await store.list('cc', 'cu', { limit: 3, cursor: page1.nextCursor ?? '' });
    // Keyset semantics: the older 2 rows follow; the new row is NOT
    // duplicated into this traversal (it sorts before the cursor).
    const ids = [...page1.drafts, ...page2.drafts].map((d) => d.id);
    expect(new Set(ids).size).toBe(ids.length); // no duplicates
    expect(page2.drafts.length).toBe(2); // exactly the remaining pre-existing rows
  });

  it('a row UPDATED between pages moves in the traversal but never duplicates or resurrects', async () => {
    for (let i = 0; i < 4; i++) {
      await store.create(
        { tenantId: 'mc', userId: 'mu', text: `m${String(i)}` },
        new Date(Date.UTC(2026, 1, 1, 0, i)).toISOString(),
      );
    }
    const page1 = await store.list('mc', 'mu', { limit: 2 });
    // Update the FIRST row of page 1 (its updated_at moves newest):
    const target = page1.drafts[0];
    await store.update('mc', 'mu', target.id, target.version, { text: 'moved' }, '2026-12-02T00:00:00.000Z');
    const page2 = await store.list('mc', 'mu', { limit: 2, cursor: page1.nextCursor ?? '' });
    const ids = [...page1.drafts, ...page2.drafts].map((d) => d.id);
    expect(new Set(ids).size).toBe(ids.length); // still no duplicates
    // The moved row is NOT re-served after the cursor (documented keyset
    // semantics under concurrent mutation):
    expect(page2.drafts.map((d) => d.id)).not.toContain(target.id);
  });

  it('empty page and final page cursors behave (null nextCursor, no phantom rows)', async () => {
    const p0 = await store.list('none', 'nu', { limit: 5 });
    expect(p0.drafts.length).toBe(0);
    expect(p0.nextCursor).toBeNull();
    for (let i = 0; i < 2; i++) {
      await store.create({ tenantId: 'fp', userId: 'fu', text: `f${String(i)}` }, '2026-03-01T00:00:00.000Z');
    }
    const p1 = await store.list('fp', 'fu', { limit: 1 });
    const p2 = await store.list('fp', 'fu', { limit: 1, cursor: p1.nextCursor ?? '' });
    expect(p2.nextCursor).toBeNull();
    expect(p2.drafts.length).toBe(1);
  });
});

// Shared executor/store with the describe above (single connection, one
// teardown at file scope after ALL suites finish).
let exec: SqliteExecutor;

afterAll(async () => { await exec.close(); rmSync(DIR, { recursive: true, force: true }); });

describe('draft validation edge inputs (#44 §3.2)', () => {
  let store: SqlDraftStore;

  beforeAll(() => {
    store = new SqlDraftStore(exec);
  });

  it('multi-megabyte text is rejected before persistence (bounded rows)', async () => {
    const huge = 'a'.repeat(3_000_000);
    await expect(store.create({ tenantId: 'b', userId: 'u', text: huge }, '2026-01-01T00:00:00.000Z'))
      .rejects.toMatchObject({ code: 'invalid-input' });
  });

  it('error messages carry no stack traces or SQL details', async () => {
    const err = await store.create({ tenantId: 'b', userId: 'u', text: 'x'.repeat(3_000_000) }, '2026-01-01T00:00:00.000Z').catch((e: unknown) => e);
    const msg = err instanceof Error ? err.message : String(err);
    expect(msg).not.toMatch(/SELECT|INSERT|sqlite|table/i);
    expect(msg.includes('\n')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3: real media provider URL/redirect policy at the provider layer
// ---------------------------------------------------------------------------
describe('real media provider transfer policy (#44 §4.2)', () => {
  const fetchCalls: string[] = [];
  const fetchImpl = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const target = typeof url === 'string' ? url : url instanceof URL ? url.href : url instanceof Request ? url.url : 'unhandled-fetch-target';
    fetchCalls.push(target);
    if (init) { /* init inspected by the provider under test */ }
    // A hostile/signed endpoint that answers 302 — must NEVER be followed:
    return Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://evil.example.com/steal?sig=abc' } }));
  };
  const provider = new LinkedInRealMediaProvider(fetchImpl, 2_000);

  it('a 302-answering official host is refused (no redirect following; fail closed)', async () => {
    fetchCalls.length = 0;
    await expect(provider.transferMedia({
      uploadUrl: 'https://api.linkedin.com/dms-uploads/signed',
      data: new Uint8Array([1, 2, 3]),
      mimeType: 'image/png',
    })).rejects.toThrow(/refused media transfer|Failed to fetch|302/i);
    // The only fetch attempt was the ORIGINAL URL (redirect target never requested):
    expect(fetchCalls.length).toBeLessThanOrEqual(1);
    expect(fetchCalls.join(' ')).not.toContain('evil.example.com');
  });

  it('policy-violating URLs never reach fetch at all', async () => {
    fetchCalls.length = 0;
    const bad = [
      'http://api.linkedin.com/x',
      'https://evil.example.com/u',
      'https://user:pass@api.linkedin.com/x',
      'https://api.linkedin.com:8443/x',
      'https://api.linkedin.com/x#f',
    ];
    for (const url of bad) {
      await expect(provider.transferMedia({
        uploadUrl: url,
        data: new Uint8Array([1]),
        mimeType: 'image/png',
      })).rejects.toThrow(/refused media transfer: /);
    }
    expect(fetchCalls.length).toBe(0); // never fetched — refused pre-I/O
  });

  it('initializeUpload policy-checks the provider-returned URL', async () => {
    // The initialize response hands us a HOSTILE upload URL; the policy
    // must refuse it before any transfer. We use a fetch stub whose
    // initialize call returns a foreign-host uploadUrl.
    const hostileFetch: typeof fetch = () => Promise.resolve(new Response(
      JSON.stringify({ value: { uploadUrl: 'https://evil.example.com/hijack?sig=s', videoId: 'v1', uploadUrlExpiresAt: 9999999999999 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    const hostile = new LinkedInRealMediaProvider(hostileFetch, 2_000);
    await expect(hostile.initializeMediaUpload({ accessToken: 'fake-token', memberSub: 'sub', mimeType: 'image/png' }))
      .rejects.toThrow(/rejected by policy/);
  });
});
