/**
 * Run 1 (issue #44) — cursor security + retention operationality tests
 * (B1 §4.4/§4.6) and media input-bound/URL-policy tests (B2 §5.1/§5.2).
 * Deterministic; no timing-based assertions.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { SqlDraftStore, DraftError } from '../../src/drafts/draftStore.js';
import { RetentionSweeper, DEFAULT_RETENTION_POLICY } from '../../src/storage/retention.js';
import { validateUploadUrl, validateEncodedLength, MEDIA_MAX_BASE64_LENGTH } from '../../src/auth/linkedin/mediaProvider.js';

const DIR = mkdtempSync(join(tmpdir(), 'lkm-r1-b1b2-'));
let exec: SqliteExecutor;
let store: SqlDraftStore;

beforeAll(async () => {
  exec = new SqliteExecutor(join(DIR, 'cur.db'));
  await applyMigrations(exec);
  store = new SqlDraftStore(exec);
});

afterAll(async () => {
  await exec.close();
  rmSync(DIR, { recursive: true, force: true });
});

describe('cursor security (#44 §4.4)', () => {
  it('cross-owner cursor reuse is rejected (bound to tenant+user)', async () => {
    // u1 needs TWO rows so a limit-1 page actually mints a cursor.
    await store.create({ tenantId: 't1', userId: 'u1', text: 'a' }, '2026-11-28T10:00:00.000Z');
    await store.create({ tenantId: 't1', userId: 'u1', text: 'a2' }, '2026-11-28T10:05:00.000Z');
    await store.create({ tenantId: 't1', userId: 'u2', text: 'b' }, '2026-11-28T10:01:00.000Z');
    const page1 = await store.list('t1', 'u1', { limit: 1 });
    expect(page1.nextCursor).toBeTruthy();
    const cursor = page1.nextCursor ?? '';
    // SAME tenant, DIFFERENT user:
    await expect(store.list('t1', 'u2', { limit: 1, cursor })).rejects.toMatchObject({ code: 'invalid-input' });
    // Different tenant entirely:
    await expect(store.list('t9', 'u1', { limit: 1, cursor })).rejects.toMatchObject({ code: 'invalid-input' });
  });

  it('malformed/forged cursors are rejected BEFORE any query effect', async () => {
    await store.create({ tenantId: 't2', userId: 'u9', text: 'x' }, '2026-11-28T10:02:00.000Z');
    const junk = [
      'garbage',                          // no version tag
      'd1:####not-base64####',            // bad base64url
      'd1:' + Buffer.from('only-two\u0001fields', 'utf8').toString('base64url'), // wrong shape
      'd1:' + Buffer.from('t2\u0001u9\u0001not-a-date\u0001' + 'z'.repeat(24), 'utf8').toString('base64url'), // bad timestamp
      'd1:' + Buffer.from('t2\u0001u9\u00012026-11-28T10:00:00.000Z\u0001not-an-id', 'utf8').toString('base64url'), // bad id
      'd1:' + Buffer.from('t2\u0001u9\u0001\u0001', 'utf8').toString('base64url'), // empty fields
    ];
    for (const j of junk) {
      await expect(store.list('t2', 'u9', { limit: 5, cursor: j })).rejects.toMatchObject({ code: 'invalid-input' });
    }
  });

  it('pagination remains deterministic and complete with the new codec', async () => {
    for (let i = 0; i < 12; i++) {
      await store.create(
        { tenantId: 'pc', userId: 'pu', text: `c${String(i)}` },
        new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      );
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let p = 0; p < 5; p++) {
      const page = await store.list('pc', 'pu', { limit: 5, ...(cursor !== undefined ? { cursor } : {}) });
      seen.push(...page.drafts.map((d) => d.id));
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    expect(seen.length).toBe(12);
    expect(new Set(seen).size).toBe(12); // no duplicates across pages
  });

  it('old raw-format cursors are rejected (no silent legacy acceptance)', async () => {
    await store.create({ tenantId: 't3', userId: 'u3', text: 'legacy' }, '2026-11-28T10:03:00.000Z');
    const raw = '2026-11-28T10:03:00.000Z\x00abc';
    await expect(store.list('t3', 'u3', { limit: 5, cursor: raw })).rejects.toMatchObject({ code: 'invalid-input' });
  });
});

describe('retention is operational (#44 §4.6)', () => {
  it('drafts past the retention horizon are hard-deleted; fresh ones untouched', async () => {
    const db = new SqliteExecutor(join(DIR, 'ret.db'));
    await applyMigrations(db);
    const st = new SqlDraftStore(db);
    const old = await st.create({ tenantId: 'rt', userId: 'ru', text: 'old draft' }, '2000-01-01T00:00:00.000Z');
    const fresh = await st.create({ tenantId: 'rt', userId: 'ru', text: 'fresh draft' }, '2999-01-01T00:00:00.000Z');
    const sweeper = new RetentionSweeper(db, { ...DEFAULT_RETENTION_POLICY, draftRetentionMs: 90 * 86_400_000 });
    const report = await sweeper.sweep(new Date('2026-11-28T00:00:00.000Z').getTime());
    expect(report.deleted.drafts).toBe(1); // only the expired one
    await expect(st.get('rt', 'ru', old.id)).rejects.toMatchObject({ code: 'not-found' });
    const kept = await st.get('rt', 'ru', fresh.id);
    expect(kept.text).toBe('fresh draft');
    await db.close();
  });

  it('sweep is deterministic: repeated sweeps delete nothing new', async () => {
    const db = new SqliteExecutor(join(DIR, 'ret2.db'));
    await applyMigrations(db);
    const st = new SqlDraftStore(db);
    await st.create({ tenantId: 'rt', userId: 'ru', text: 'old' }, '2000-01-01T00:00:00.000Z');
    const sweeper = new RetentionSweeper(db, { ...DEFAULT_RETENTION_POLICY, draftRetentionMs: 90 * 86_400_000 });
    const r1 = await sweeper.sweep(Date.now());
    const r2 = await sweeper.sweep(Date.now());
    expect(r1.deleted.drafts).toBe(1);
    expect(r2.deleted.drafts).toBe(0);
    await db.close();
  });
});

describe('media input bounds BEFORE decode (#44 §5.1)', () => {
  it('encoded length beyond the cap is refused without allocation', () => {
    const v = validateEncodedLength(MEDIA_MAX_BASE64_LENGTH + 1);
    expect(v.ok).toBe(false);
    const ok = validateEncodedLength(1_000);
    expect(ok.ok).toBe(true);
  });

  it('boundary values: minimum 4 and the exact cap pass; one past the cap fails', () => {
    expect(validateEncodedLength(4).ok).toBe(true);
    expect(validateEncodedLength(MEDIA_MAX_BASE64_LENGTH).ok).toBe(true);
    expect(validateEncodedLength(MEDIA_MAX_BASE64_LENGTH + 1).ok).toBe(false);
    expect(validateEncodedLength(3).ok).toBe(false);
    expect(validateEncodedLength(0).ok).toBe(false);
  });
});

describe('upload-URL strict policy (#44 §5.2)', () => {
  it('official LinkedIn/LICDN hosts are allowed', () => {
    expect(validateUploadUrl('https://api.linkedin.com/dms-uploads/abc').allowed).toBe(true);
    expect(validateUploadUrl('https://video-uploads.linkedin.com/x').allowed).toBe(true);
    expect(validateUploadUrl('https://media.licdn.com/dms/xyz?sig=1').allowed).toBe(true);
    expect(validateUploadUrl('https://www.linkedin.com/upload').allowed).toBe(true);
  });

  it('http scheme, non-allowlisted host, embedded credentials, ports, fragments all refused', () => {
    expect(validateUploadUrl('http://api.linkedin.com/x').allowed).toBe(false); // not https
    expect(validateUploadUrl('https://evil.example.com/upload').allowed).toBe(false); // foreign host
    expect(validateUploadUrl('https://evil.example.com/looks-linked-in').allowed).toBe(false); // phishing path
    expect(validateUploadUrl('https://user:pass@api.linkedin.com/x').allowed).toBe(false); // credentials
    expect(validateUploadUrl('https://api.linkedin.com:8443/x').allowed).toBe(false); // non-default port
    expect(validateUploadUrl('https://api.linkedin.com/x#frag').allowed).toBe(false); // fragment
    expect(validateUploadUrl('not a url').allowed).toBe(false);
    expect(validateUploadUrl('https://linkedin.com.evil.example/x').allowed).toBe(false); // suffix spoof
  });

  it('rejection reasons never echo the URL or host (no signature leak)', () => {
    const r = validateUploadUrl('https://secret-target.example.com/signed-params?sig=deadbeef');
    expect(r.allowed).toBe(false);
    const reason = r.reason ?? '';
    expect(reason).not.toContain('secret-target');
    expect(reason).not.toContain('deadbeef');
  });
});

describe('DraftError contract (regression)', () => {
  it('typed codes remain distinguishable', () => {
    expect(new DraftError('x', 'invalid-input').code).toBe('invalid-input');
    expect(new DraftError('x', 'not-found').code).toBe('not-found');
  });
});
