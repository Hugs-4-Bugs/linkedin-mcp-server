/**
 * Batch 1 (issue #39) — persistent drafts: SQLite integration.
 *
 * Real database (file-backed SQLite, real migrations) — no store mocks.
 * Covers: CRUD, ownership isolation (tenant AND user), pagination,
 * optimistic version conflicts, restart persistence, malformed input,
 * and the never-publishes contract at the tool layer.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { buildRegistry } from '../../src/research/adapters.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { SqlDraftStore, DraftError } from '../../src/drafts/draftStore.js';
import {
  saveDraftToolAsync,
  listDraftsTool,
  getDraftTool,
  updateDraftTool,
  deleteDraftTool,
  capabilitiesTool,
} from '../../src/tools/draftTools.js';
import type { ToolContext } from '../../src/tools/toolContext.js';
import { TokenBucket } from '../../src/usage/tokenBucket.js';

const DIR = mkdtempSync(join(tmpdir(), 'lkm-b1-'));
let exec: SqliteExecutor;
let store: SqlDraftStore;

const T = { tenantId: 't1', userId: 'u1' };
const OTHER_USER = { tenantId: 't1', userId: 'u2' };
const OTHER_TENANT = { tenantId: 't2', userId: 'u1' };

beforeAll(async () => {
  exec = new SqliteExecutor(join(DIR, 'drafts.db'));
  await applyMigrations(exec);
  store = new SqlDraftStore(exec);
});

afterAll(async () => {
  await exec.close();
  rmSync(DIR, { recursive: true, force: true });
});

function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    tenant: T,
    config: { OAUTH_PROVIDER: 'linkedin', LINKEDIN_MEDIA_ENABLED: false } as ToolContext['config'],
    drafts: store,
    vault: { get: async () => { await Promise.resolve(); return undefined; } },
    callBudget: new TokenBucket({ key: 'k', capacity: 10, windowMs: 86_400_000 }),
    publishBudget: new TokenBucket({ key: 'k', capacity: 10, windowMs: 86_400_000 }),
    now: () => Date.now(),
    ...over,
  } as unknown as ToolContext;
}

describe('migration m4 + CRUD (SQLite)', () => {
  it('migration 4 applies idempotently and creates the drafts table+index', async () => {
    const ran = await applyMigrations(exec);
    expect(ran).not.toContain('m4:persistent drafts'); // already applied in beforeAll
    const rows = await exec.query({
      sql: `SELECT name FROM sqlite_master WHERE type='table' AND name='drafts'`,
      params: [],
    });
    expect(rows.length).toBe(1);
  });

  it('create → get roundtrip; version starts at 1; timestamps ISO', async () => {
    const row = await store.create({ tenantId: T.tenantId, userId: T.userId, text: 'hello world', title: 'first' }, '2026-11-28T10:00:00.000Z');
    const got = await store.get(T.tenantId, T.userId, row.id);
    expect(got.text).toBe('hello world');
    expect(got.title).toBe('first');
    expect(got.version).toBe(1);
    expect(got.createdAt).toBe('2026-11-28T10:00:00.000Z');
  });

  it('stale delete cannot remove a draft after another session updated it', async () => {
    const row = await store.create({ tenantId: T.tenantId, userId: T.userId, text: 'original' }, '2026-11-28T10:01:30.000Z');
    const updated = await store.update(T.tenantId, T.userId, row.id, 1, { text: 'newer edit' }, '2026-11-28T10:02:00.000Z');
    await expect(store.delete(T.tenantId, T.userId, row.id, 1)).rejects.toMatchObject({ code: 'version-conflict' });
    await expect(store.get(T.tenantId, T.userId, row.id)).resolves.toMatchObject({ text: 'newer edit', version: 2 });
    await store.delete(T.tenantId, T.userId, row.id, updated.version);
    await expect(store.get(T.tenantId, T.userId, row.id)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('update bumps version; delete then get is not-found', async () => {
    const row = await store.create({ tenantId: T.tenantId, userId: T.userId, text: 'v1' }, '2026-11-28T10:01:00.000Z');
    const upd = await store.update(T.tenantId, T.userId, row.id, 1, { text: 'v2' }, '2026-11-28T10:02:00.000Z');
    expect(upd.version).toBe(2);
    expect(upd.text).toBe('v2');
    await store.delete(T.tenantId, T.userId, row.id, upd.version);
    await expect(store.get(T.tenantId, T.userId, row.id)).rejects.toMatchObject({ code: 'not-found' });
  });
});

describe('tenant/user isolation (storage boundary)', () => {
  it('get by another USER in the same tenant → not-found', async () => {
    const row = await store.create({ tenantId: T.tenantId, userId: T.userId, text: 'private' }, '2026-11-28T10:03:00.000Z');
    await expect(store.get(OTHER_USER.tenantId, OTHER_USER.userId, row.id)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('get by same user in ANOTHER TENANT → not-found', async () => {
    const row = await store.create({ tenantId: T.tenantId, userId: T.userId, text: 'tenant data' }, '2026-11-28T10:04:00.000Z');
    await expect(store.get(OTHER_TENANT.tenantId, OTHER_TENANT.userId, row.id)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('update/delete by foreign user: no effect (guarded WHERE)', async () => {
    const row = await store.create({ tenantId: T.tenantId, userId: T.userId, text: 'mine' }, '2026-11-28T10:05:00.000Z');
    await expect(
      store.update(OTHER_USER.tenantId, OTHER_USER.userId, row.id, 1, { text: 'hijack' }, '2026-11-28T10:06:00.000Z'),
    ).rejects.toMatchObject({ code: 'not-found' });
    await expect(store.delete(OTHER_TENANT.tenantId, OTHER_TENANT.userId, row.id, 1)).rejects.toMatchObject({ code: 'not-found' });
    const mine = await store.get(T.tenantId, T.userId, row.id);
    expect(mine.text).toBe('mine');
  });

  it('list only returns own rows', async () => {
    await store.create({ tenantId: T.tenantId, userId: T.userId, text: 'u1-draft' }, '2026-11-28T10:07:00.000Z');
    await store.create({ tenantId: T.tenantId, userId: OTHER_USER.userId, text: 'u2-draft' }, '2026-11-28T10:08:00.000Z');
    const page = await store.list(T.tenantId, T.userId, {});
    expect(page.drafts.every((d) => d.userId === T.userId)).toBe(true);
    const page2 = await store.list(T.tenantId, OTHER_USER.userId, {});
    expect(page2.drafts.every((d) => d.userId === OTHER_USER.userId)).toBe(true);
  });
});

describe('optimistic concurrency', () => {
  it('stale version → typed version-conflict; concurrent winner advances version once', async () => {
    const row = await store.create({ tenantId: T.tenantId, userId: T.userId, text: 'shared' }, '2026-11-28T10:09:00.000Z');
    // Session A updates first.
    const a = await store.update(T.tenantId, T.userId, row.id, 1, { text: 'A-edit' }, '2026-11-28T10:10:00.000Z');
    expect(a.version).toBe(2);
    // Session B still holds version 1 → conflict, NOT silent overwrite.
    await expect(
      store.update(T.tenantId, T.userId, row.id, 1, { text: 'B-edit' }, '2026-11-28T10:11:00.000Z'),
    ).rejects.toMatchObject({ code: 'version-conflict' });
    const final = await store.get(T.tenantId, T.userId, row.id);
    expect(final.text).toBe('A-edit');
    expect(final.version).toBe(2);
  });

  it('update with neither text nor title → invalid-input', async () => {
    const row = await store.create({ tenantId: T.tenantId, userId: T.userId, text: 'x' }, '2026-11-28T10:12:00.000Z');
    await expect(store.update(T.tenantId, T.userId, row.id, 1, {}, '2026-11-28T10:13:00.000Z')).rejects.toMatchObject({
      code: 'invalid-input',
    });
  });
});

describe('keyset pagination', () => {
  it('pages strictly by (updated_at, id) descending with a stable cursor', async () => {
    for (let i = 0; i < 25; i++) {
      await store.create(
        { tenantId: 'page-t', userId: 'page-u', text: `p${String(i)}` },
        new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      );
    }
    const p1 = await store.list('page-t', 'page-u', { limit: 10 });
    expect(p1.drafts.length).toBe(10);
    expect(p1.nextCursor).toBeTruthy();
    const p2 = await store.list('page-t', 'page-u', { limit: 10, cursor: p1.nextCursor ?? '' });
    expect(p2.drafts.length).toBe(10);
    // Newest first, no overlap between pages.
    expect(p1.drafts[0]?.updatedAt >= (p2.drafts[0]?.updatedAt ?? '')).toBe(true);
    const ids1 = new Set(p1.drafts.map((d) => d.id));
    expect(p2.drafts.some((d) => ids1.has(d.id))).toBe(false);
    const p3 = await store.list('page-t', 'page-u', { limit: 10, cursor: p2.nextCursor ?? '' });
    expect(p3.drafts.length).toBe(5); // 25 total
    expect(p3.nextCursor).toBeNull();
  });

  it('rejects tampered and forged cursor signatures before querying another page', async () => {
    const rows = await Promise.all(Array.from({ length: 3 }, (_, i) =>
      store.create({ tenantId: 'signed-page-t', userId: 'signed-page-u', text: `s${String(i)}` }, `2026-11-29T10:0${String(i)}:00.000Z`),
    ));
    expect(rows).toHaveLength(3);
    const page = await store.list('signed-page-t', 'signed-page-u', { limit: 1 });
    expect(page.nextCursor).toBeTruthy();
    const cursor = page.nextCursor ?? '';
    const tampered = cursor.slice(0, -1) + (cursor.endsWith('A') ? 'B' : 'A');
    await expect(store.list('signed-page-t', 'signed-page-u', { limit: 1, cursor: tampered }))
      .rejects.toMatchObject({ code: 'invalid-input' });
    // A structurally valid cursor for the same owner but with a forged tuple is still rejected.
    const forgedPayload = Buffer.from(`signed-page-t\\u0001signed-page-u\\u00012026-11-29T10:00:00.000Z\\u0001${rows[0]?.id ?? ''}`, 'utf8').toString('base64url');
    const forged = `d2:${forgedPayload}.${'A'.repeat(43)}`;
    await expect(store.list('signed-page-t', 'signed-page-u', { limit: 1, cursor: forged }))
      .rejects.toMatchObject({ code: 'invalid-input' });
  });

  it('limit bounds: 0/101/non-integer rejected; malformed cursor rejected', async () => {
    await expect(store.list('page-t', 'page-u', { limit: 0 })).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.list('page-t', 'page-u', { limit: 101 })).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.list('page-t', 'page-u', { limit: 1.5 })).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.list('page-t', 'page-u', { cursor: 'garbage' })).rejects.toMatchObject({ code: 'invalid-input' });
  });
});

describe('restart persistence', () => {
  it('drafts survive executor close/reopen (same file)', async () => {
    const row = await store.create({ tenantId: T.tenantId, userId: T.userId, text: 'durable' }, '2026-11-28T10:14:00.000Z');
    await exec.close();
    const exec2 = new SqliteExecutor(join(DIR, 'drafts.db'));
    await applyMigrations(exec2);
    const store2 = new SqlDraftStore(exec2);
    const got = await store2.get(T.tenantId, T.userId, row.id);
    expect(got.text).toBe('durable');
    await exec2.close();
    exec = new SqliteExecutor(join(DIR, 'drafts.db')); // restore for other suites
    store = new SqlDraftStore(exec);
  });
});

describe('MCP tool layer (fail-closed, never publishes)', () => {
  it('save → list → get → update → delete happy path through tools', async () => {
    const c = ctx();
    const saved = await saveDraftToolAsync(c, { text: 'tool-made draft', title: 'T' });
    expect(saved.isError).toBeFalsy();
    const draft = (saved.structuredContent as { draft: { draftId: string } }).draft;
    const got = await getDraftTool(c, { draftId: draft.draftId });
    expect((got.structuredContent as { draft: { text: string } }).draft.text).toBe('tool-made draft');
    const upd = await updateDraftTool(c, { draftId: draft.draftId, expectedVersion: 1, text: 'edited' });
    expect((upd.structuredContent as { updated: boolean }).updated).toBe(true);
    const updatedDraft = (upd.structuredContent as { draft: { version: number } }).draft;
    const del = await deleteDraftTool(c, { draftId: draft.draftId, expectedVersion: updatedDraft.version });
    expect((del.structuredContent as { deleted: boolean }).deleted).toBe(true);
  });

  it('validation failures: blank/oversized text refused, never stored', async () => {
    // Fresh tenant so earlier suites' rows cannot mask the count.
    const c = ctx({ tenant: { tenantId: 'vf-t', userId: 'vf-u' } });
    const blank = await saveDraftToolAsync(c, { text: '' });
    expect(blank.isError).toBe(true);
    const big = await saveDraftToolAsync(c, { text: 'x'.repeat(3001) });
    expect(big.isError).toBe(true);
    const page = await listDraftsTool(c, {});
    const body = JSON.parse(page.content[0]?.text ?? '{}') as { drafts: unknown[] };
    expect(body.drafts.length).toBe(0);
  });

  it('cross-user draft fetch via TOOL is not-found (isolation at tool layer)', async () => {
    const c1 = ctx();
    const saved = await saveDraftToolAsync(c1, { text: 'iso' });
    const draft = (saved.structuredContent as { draft: { draftId: string } }).draft;
    const c2 = ctx({ tenant: OTHER_USER });
    const res = await getDraftTool(c2, { draftId: draft.draftId });
    expect(res.isError).toBe(true);
    const body = JSON.parse(res.content[0]?.text ?? '{}') as { code: string };
    expect(body.code).toBe('not-found');
  });

  it('local memory mode (no drafts store) → every draft tool fails closed', async () => {
    const c = ctx({ drafts: undefined });
    for (const r of [
      await saveDraftToolAsync(c, { text: 'x' }),
      await listDraftsTool(c, {}),
      await getDraftTool(c, { draftId: 'any' }),
      await updateDraftTool(c, { draftId: 'any', expectedVersion: 1, text: 'x' }),
      await deleteDraftTool(c, { draftId: 'any', expectedVersion: 1 }),
    ]) {
      expect(r.isError).toBe(true);
      const body = JSON.parse(r.content[0]?.text ?? '{}') as { code: string };
      expect(body.code).toBe('not-available');
    }
  });
});

describe('capability catalog (fail-closed)', () => {
  it('unconnected: publishing requires-connection; media/jobs honestly not-implemented', async () => {
    const res = await capabilitiesTool(ctx());
    const caps = (res.structuredContent as { capabilities: { capability: string; status: string }[] }).capabilities;
    const byName = Object.fromEntries(caps.map((x) => [x.capability, x.status]));
    expect(byName['text-post-publishing']).toBe('requires-connection');
    expect(['disabled', 'not-implemented']).toContain(byName['image-post-publishing']);
    expect(byName['video-post-publishing']).toBe('disabled');
    expect(byName['job-search']).toBe('not-implemented');
    // messaging-outreach: DRAFTS are the implemented capability; this
    // b1 fixture carries no messagingDrafts store, so the truthful state
    // is disabled-with-reason (never silently available):
    expect(byName['messaging-outreach']).toBe('disabled');
    // the store is absent in this ctx (b1 fixture has no messagingDrafts):
    // user-supplied-analytics + job-tracking + external-research report
    // disabled with a reason, never silently 'available':
    expect(byName['job-tracking']).toBe('disabled');
    expect(byName['external-research']).toBe('disabled');
    expect(byName['user-supplied-analytics']).toBe('disabled');
    expect(byName['linkedin-member-analytics']).toBe('not-implemented');
    expect(byName['persistent-drafts']).toBe('available'); // store present in this ctx
  });

  it('connected with w_member_social: publishing becomes available; scope-missing stays requires-scope', async () => {
    const c = ctx({
      vault: {
        get: async () => { await Promise.resolve(); return { accessToken: 'a', expiresAt: Date.now() + 3_600_000, scopes: ['openid', 'w_member_social'], memberSub: 'm' }; },
      } as unknown as ToolContext['vault'],
    });
    const res = await capabilitiesTool(c);
    const caps = (res.structuredContent as { capabilities: { capability: string; status: string }[] }).capabilities;
    const byName = Object.fromEntries(caps.map((x) => [x.capability, x.status]));
    expect(byName['text-post-publishing']).toBe('available');

    const cNoWrite = ctx({
      vault: {
        get: async () => { await Promise.resolve(); return { accessToken: 'a', expiresAt: Date.now() + 3_600_000, scopes: ['openid'], memberSub: 'm' }; },
      } as unknown as ToolContext['vault'],
    });
    const res2 = await capabilitiesTool(cNoWrite);
    const caps2 = (res2.structuredContent as { capabilities: { capability: string; status: string }[] }).capabilities;
    expect(Object.fromEntries(caps2.map((x) => [x.capability, x.status]))['text-post-publishing']).toBe('requires-scope');
  });

  it('Run 2 wiring: with stores on ctx, the catalog reports job-tracking/external-research/user-supplied-analytics/messaging-drafts available', async () => {
    // The b1 fixture normally runs bare; this case mirrors what
    // buildPersistentRuntime + toolContext() produce in a real deployment
    // (the wiring fixed in Run 2 closure: toolContext now passes the
    // Batch 4/5 stores through).
    const c = ctx({
      research: { registry: buildRegistry({ enabled: true, allowedOrigins: ['docs.example.org'] }), config: { enabled: true, allowedOrigins: ['docs.example.org'] } },
      messagingDrafts: {} as ToolContext['messagingDrafts'],
      metrics: {} as ToolContext['metrics'],
      jobs: {} as ToolContext['jobs'],
    });
    const res = await capabilitiesTool(c);
    const caps = (res.structuredContent as { capabilities: { capability: string; status: string; detail: string }[] }).capabilities;
    const byName = Object.fromEntries(caps.map((x) => [x.capability, x.status]));
    expect(byName['job-tracking']).toBe('available');
    expect(byName['external-research']).toBe('available');
    expect(byName['user-supplied-analytics']).toBe('available');
    expect(byName['messaging-outreach']).toBe('available');
    // still truthful about the hard externals:
    expect(byName['linkedin-member-analytics']).toBe('not-implemented');
    expect(byName['job-search']).toBe('not-implemented');
  });

  it('no entry is ever available without implementation evidence: media stays unavailable with reason', async () => {
    const res = await capabilitiesTool(ctx());
    const caps = (res.structuredContent as { capabilities: { capability: string; status: string; detail: string }[] }).capabilities;
    const media = caps.filter((x) => x.capability.includes('post-publishing') && x.capability !== 'text-post-publishing');
    for (const m of media) {
      expect(['not-implemented', 'unavailable', 'disabled', 'requires-scope', 'requires-connection']).toContain(m.status);
      expect(m.detail.length).toBeGreaterThan(10);
    }
  });
});

describe('DraftError surface', () => {
  it('typed codes: not-found vs version-conflict are distinguishable', () => {
    const nf = new DraftError('x', 'not-found');
    const vc = new DraftError('y', 'version-conflict');
    expect(nf.code).not.toBe(vc.code);
    expect(nf).toBeInstanceOf(DraftError);
  });
});


describe('store-level malformed input rejection (#44 §3.2)', () => {
  it('rejects blank text, caller-supplied malformed ids, invalid versions and empty cursors', async () => {
    const now = '2026-12-01T00:00:00.000Z';
    await expect(store.create({
      tenantId: 'bounds-tenant',
      userId: 'bounds-user',
      text: '   ',
    }, now)).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.create({
      tenantId: 'bounds-tenant',
      userId: 'bounds-user',
      text: 'valid text',
    }, now, 'not-a-draft-id')).rejects.toMatchObject({ code: 'invalid-input' });

    const row = await store.create({
      tenantId: 'bounds-tenant',
      userId: 'bounds-user',
      text: 'valid text',
    }, now);
    await expect(store.update('bounds-tenant', 'bounds-user', 'bad-id', 1, { text: 'next' }, now))
      .rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.update('bounds-tenant', 'bounds-user', row.id, 0, { text: 'next' }, now))
      .rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.update('bounds-tenant', 'bounds-user', row.id, 1, { text: '   ' }, now))
      .rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.list('bounds-tenant', 'bounds-user', { cursor: '' }))
      .rejects.toMatchObject({ code: 'invalid-input' });
  });
});


describe('owner-bound pagination cursors', () => {
  it('rejects a signed cursor when reused by another tenant or user', async () => {
    await store.create({ tenantId: 'cursor-owner-tenant', userId: 'cursor-owner-user', text: 'first' }, '2026-12-01T00:00:00.000Z');
    await store.create({ tenantId: 'cursor-owner-tenant', userId: 'cursor-owner-user', text: 'second' }, '2026-12-01T00:01:00.000Z');
    const page = await store.list('cursor-owner-tenant', 'cursor-owner-user', { limit: 1 });
    const cursor = page.nextCursor;
    expect(cursor).toBeTruthy();
    await expect(store.list('other-tenant', 'cursor-owner-user', { limit: 1, cursor: cursor ?? undefined }))
      .rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.list('cursor-owner-tenant', 'other-user', { limit: 1, cursor: cursor ?? undefined }))
      .rejects.toMatchObject({ code: 'invalid-input' });
  });
});
