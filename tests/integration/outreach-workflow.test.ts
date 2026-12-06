import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { SqlOutreachStore } from '../../src/outreach/outreachStore.js';

const DIR = mkdtempSync(join(tmpdir(), 'lkm-outreach-'));
let exec: SqliteExecutor;
let store: SqlOutreachStore;

beforeAll(async () => {
  exec = new SqliteExecutor(join(DIR, 'outreach.db'));
  await applyMigrations(exec);
  store = new SqlOutreachStore(exec);
});
afterAll(async () => {
  await exec.close();
  rmSync(DIR, { recursive: true, force: true });
});

const NOW = '2026-12-03T10:00:00.000Z';
const prospect = (overrides: Partial<Parameters<typeof store.upsertProspect>[0]> = {}) => ({
  tenantId: 'tenant-a', userId: 'user-a', companyName: 'Acme Ltd',
  website: 'https://www.acme.example/', sourceUrl: 'https://research.example/acme',
  sourceName: 'Public website research', retrievedAt: NOW, ...overrides,
});

describe('prospect outreach workflow', () => {
  it('deduplicates by normalized website within tenant/user and preserves pipeline state on refresh', async () => {
    const first = await store.upsertProspect(prospect(), NOW);
    expect(first.created).toBe(true);
    await store.updateProspect('tenant-a', 'user-a', first.prospect.id, {
      stage: 'qualified', qualificationScore: 82, notes: 'Strong fit', nextFollowUpAt: '2026-12-04T10:00:00.000Z',
    }, NOW);
    const refreshed = await store.upsertProspect(prospect({
      companyName: 'Acme Limited', website: 'https://acme.example',
      sourceUrl: 'https://research.example/acme-updated',
    }), '2026-12-03T11:00:00.000Z');
    expect(refreshed.created).toBe(false);
    expect(refreshed.prospect.id).toBe(first.prospect.id);
    expect(refreshed.prospect.stage).toBe('qualified');
    expect(refreshed.prospect.qualificationScore).toBe(82);
    expect(refreshed.prospect.sourceUrl).toBe('https://research.example/acme-updated');
  });

  it('deduplication is isolated by tenant and user', async () => {
    const a = await store.upsertProspect(prospect(), NOW);
    const b = await store.upsertProspect(prospect({ tenantId: 'tenant-b' }), NOW);
    const c = await store.upsertProspect(prospect({ userId: 'user-b' }), NOW);
    expect(new Set([a.prospect.id, b.prospect.id, c.prospect.id]).size).toBe(3);
    expect(await store.listProspects('tenant-b', 'user-a')).toHaveLength(1);
    expect(await store.listProspects('tenant-b', 'other-user')).toHaveLength(0);
  });

  it('rejects non-http URLs and invalid provenance before persisting', async () => {
    await expect(store.upsertProspect(prospect({ website: 'file:///etc/passwd' }), NOW)).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.upsertProspect(prospect({ sourceUrl: 'javascript:alert(1)' }), NOW)).rejects.toMatchObject({ code: 'invalid-input' });
    expect(await store.listProspects('tenant-a', 'user-a')).toHaveLength(1);
  });

  it('rejects LinkedIn-owned source URLs and LinkedIn member provenance for prospecting', async () => {
    const before = await store.listProspects('tenant-a', 'user-a');
    await expect(store.upsertProspect(prospect({
      website: 'https://www.linkedin.com/company/acme',
    }), NOW)).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.upsertProspect(prospect({
      sourceUrl: 'https://www.linkedin.com/in/example-member',
    }), NOW)).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.upsertProspect(prospect({
      sourceName: 'LinkedIn member profile',
    }), NOW)).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.upsertProspect(prospect({
      companyName: 'urn:li:person:abc123',
    }), NOW)).rejects.toMatchObject({ code: 'invalid-input' });
    expect(await store.listProspects('tenant-a', 'user-a')).toHaveLength(before.length);
  });

  it('rejects LinkedIn member URLs and person URNs in prospect notes, draft bodies and outcome notes', async () => {
    const row = await store.upsertProspect(prospect({ website: 'https://independent-company.example' }), NOW);
    await expect(store.updateProspect('tenant-a', 'user-a', row.prospect.id, {
      stage: 'qualified',
      qualificationScore: 70,
      notes: 'Copied from linkedin.com/in/member-profile',
      nextFollowUpAt: null,
    }, NOW)).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.createDraft({
      tenantId: 'tenant-a',
      userId: 'user-a',
      prospectId: row.prospect.id,
      channel: 'email',
      body: 'Hello. Context: urn:li:person:abc123',
    }, NOW)).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.recordOutcome(
      'tenant-a', 'user-a', row.prospect.id, 'replied',
      'Reply from urn:li:person:abc123', NOW,
    )).rejects.toMatchObject({ code: 'invalid-input' });
  });

  it('lists due follow-ups and excludes closed outcomes', async () => {
    const row = await store.upsertProspect(prospect({ website: 'https://due.example' }), NOW);
    await store.updateProspect('tenant-a', 'user-a', row.prospect.id, {
      stage: 'qualified', qualificationScore: 90, notes: '', nextFollowUpAt: '2026-12-03T09:00:00.000Z',
    }, NOW);
    const due = await store.listDueFollowUps('tenant-a', 'user-a', NOW);
    expect(due.map(x => x.id)).toContain(row.prospect.id);
    await store.recordOutcome('tenant-a', 'user-a', row.prospect.id, 'lost', 'No budget', NOW);
    expect((await store.listDueFollowUps('tenant-a', 'user-a', NOW)).map(x => x.id)).not.toContain(row.prospect.id);
  });

  it('requires ordered review → approval → manual handoff and enforces optimistic versions', async () => {
    const row = await store.upsertProspect(prospect({ website: 'https://draft.example' }), NOW);
    const draft = await store.createDraft({
      tenantId: 'tenant-a', userId: 'user-a', prospectId: row.prospect.id,
      channel: 'linkedin-manual', body: 'Hello Acme, I noticed your recent expansion.',
    }, NOW);
    await expect(store.transitionDraft('tenant-a', 'user-a', draft.id, 1, 'approved', NOW)).rejects.toMatchObject({ code: 'conflict' });
    const reviewed = await store.transitionDraft('tenant-a', 'user-a', draft.id, 1, 'reviewed', NOW);
    expect(reviewed.version).toBe(2);
    await expect(store.transitionDraft('tenant-a', 'user-a', draft.id, 1, 'approved', NOW)).rejects.toMatchObject({ code: 'conflict' });
    const approved = await store.transitionDraft('tenant-a', 'user-a', draft.id, 2, 'approved', NOW);
    const handed = await store.transitionDraft('tenant-a', 'user-a', draft.id, approved.version, 'handed_off', NOW);
    expect(handed.status).toBe('handed_off');
    expect(handed.version).toBe(4);
    expect((await store.listEvents('tenant-a', 'user-a', row.prospect.id)).map(e => e.eventType)).toContain('outreach-draft-handed_off');
  });

  it('prevents cross-user access to drafts and workflow history', async () => {
    const row = await store.upsertProspect(prospect({ website: 'https://private.example' }), NOW);
    const draft = await store.createDraft({
      tenantId: 'tenant-a', userId: 'user-a', prospectId: row.prospect.id, channel: 'email', subject: 'Intro', body: 'Hello',
    }, NOW);
    await expect(store.transitionDraft('tenant-a', 'intruder', draft.id, 1, 'reviewed', NOW)).rejects.toMatchObject({ code: 'not-found' });
    await expect(store.listEvents('tenant-a', 'intruder', row.prospect.id)).rejects.toMatchObject({ code: 'not-found' });
  });
});
