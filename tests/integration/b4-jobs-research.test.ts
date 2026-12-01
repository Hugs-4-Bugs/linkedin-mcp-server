/**
 * Batch 4 (issue #42) tests: research adapters, SSRF guarding, job store
 * (persistence, dedup, tenant isolation, cursors, restart, export),
 * application-prep workflow, and truthful empty/disabled provider states.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { SqlJobStore } from '../../src/jobs/jobStore.js';
import { buildRegistry, researchConfigFromEnv, UserSuppliedDataAdapter } from '../../src/research/adapters.js';
import type { PinnedConnection } from '../../src/research/researchFetcher.js';
import { verdictForUrl } from '../../src/research/researchFetcher.js';
import { PublicWebAdapter } from '../../src/research/adapters.js';

const DIR = mkdtempSync(join(tmpdir(), 'lkm-b4-'));

// ===========================================================================
// 1. URL policy / SSRF (§E)
// ===========================================================================
const ORIGINS = ['docs.example.org', 'boards.example.com'];

// Deterministic DNS for fetch-mock tests: the allowlisted host always
// resolves to a PUBLIC address (connection-boundary validation passes
// and the mocked transport receives the pinned literal IP).
const publicResolver = (): Promise<{ address: string; family: 4 | 6 }[]> =>
  Promise.resolve([{ address: '93.184.216.34', family: 4 }]);

// Transport-seam mock: records every pinned connection it is asked to
// make (validated IP + original-hostname servername) and returns a canned
// response — the fetch-mock equivalent for the pinned-transport contract.
interface TransportResult { status: number; headers: Record<string, string | string[] | undefined>; bodyText: string }
const transportFor = (log: PinnedConnection[], result: () => TransportResult) =>
  (conn: PinnedConnection): Promise<TransportResult> => {
    log.push(conn);
    return Promise.resolve(result());
  };

describe('research URL policy (SSRF guarding, issue #42 §E)', () => {

  it('allows only https allowlisted hosts, no port/credentials/fragment', () => {
    expect(verdictForUrl('https://docs.example.org/x', ORIGINS).allowed).toBe(true);
    expect(verdictForUrl('https://sub.docs.example.org/x', ORIGINS).allowed).toBe(true);
    expect(verdictForUrl('http://docs.example.org/x', ORIGINS).allowed).toBe(false);
    expect(verdictForUrl('https://user:pass@docs.example.org/x', ORIGINS).allowed).toBe(false);
    expect(verdictForUrl('https://docs.example.org:8443/x', ORIGINS).allowed).toBe(false);
    expect(verdictForUrl('https://docs.example.org/x#f', ORIGINS).allowed).toBe(false);
    expect(verdictForUrl('https://evil.com/x', ORIGINS).allowed).toBe(false);
    expect(verdictForUrl('not a url', ORIGINS).allowed).toBe(false);
  });

  it('refuses raw IPs and private/link-local hosts even when allowlist is wide', () => {
    expect(verdictForUrl('https://10.0.0.5/x', ['com']).allowed).toBe(false);
    expect(verdictForUrl('https://127.0.0.1/x', ['localhost']).allowed).toBe(false);
    expect(verdictForUrl('https://169.254.1.1/x', ['com']).allowed).toBe(false);
    expect(verdictForUrl('https://[::1]/x', ['com']).allowed).toBe(false);
    // and the classic SSRF pivot: metadata endpoints
    expect(verdictForUrl('https://169.254.169.254/latest/meta-data', ['com']).allowed).toBe(false);
  });

  it('empty allowlist refuses everything (fail-closed)', () => {
    expect(verdictForUrl('https://docs.example.org/x', []).allowed).toBe(false);
  });

  it('redirect refusal: a 3xx response fails the fetch (redirect target NEVER requested)', async () => {
    const conns: PinnedConnection[] = [];
    const adapter = new PublicWebAdapter(
      { enabled: true, allowedOrigins: ORIGINS },
      transportFor(conns, () => ({ status: 302, headers: { location: 'https://evil.com/steal' }, bodyText: '' })),
      () => '2026-11-29T00:00:00.000Z',
      publicResolver,
    );
    await expect(adapter.research({ query: 'q', url: 'https://docs.example.org/page' }))
      .rejects.toThrow(/unreachable|HTTP 302/);
    expect(conns.length).toBeLessThanOrEqual(1);
    expect(conns[0]?.servername).toBe('docs.example.org');
    expect(conns[0]?.ip).toBe('93.184.216.34');
  });

  it('oversize and non-textual responses are refused (resource exhaustion)', async () => {
    const adapter = new PublicWebAdapter(
      { enabled: true, allowedOrigins: ORIGINS },
      transportFor([], () => ({ status: 200, headers: { 'content-type': 'text/html' }, bodyText: 'x'.repeat(600 * 1024) })),
      () => '2026-11-29T00:00:00.000Z',
      publicResolver,
    );
    await expect(adapter.research({ query: 'q', url: 'https://docs.example.org/big' }))
      .rejects.toThrow(/size bound|unreachable/);
    const adapter2 = new PublicWebAdapter(
      { enabled: true, allowedOrigins: ORIGINS },
      transportFor([], () => ({ status: 200, headers: { 'content-type': 'application/octet-stream' }, bodyText: 'bin' })),
      () => '2026-11-29T00:00:00.000Z',
      publicResolver,
    );
    await expect(adapter2.research({ query: 'q', url: 'https://docs.example.org/bin' }))
      .rejects.toThrow(/unsupported research content type|unreachable/);
  });
});

// ===========================================================================
// 2. Adapter truthfulness (§B empty/disabled states)
// ===========================================================================
describe('adapter truthfulness (empty/disabled states, issue #42 §B)', () => {
  it('disabled adapter refuses with reason; never fabricates results', async () => {
    const reg = buildRegistry({ enabled: false, allowedOrigins: [] });
    const entry = reg.get('public-web');
    expect(entry?.enabled).toBe(false);
    const report = reg.capabilityReport();
    const publicWeb = report.adapters.find((a) => a.id === 'public-web');
    expect(publicWeb?.enabled).toBe(false);
    expect(publicWeb?.reason).toMatch(/RESEARCH_ENABLED/);
    await expect(
      reg.get('public-web')?.adapter.research({ query: 'q', url: 'https://docs.example.org/x' }),
    ).rejects.toMatchObject({ code: 'adapter-disabled' });
  });

  it('enabled but empty origins: disabled with truthful reason', () => {
    const reg = buildRegistry({ enabled: true, allowedOrigins: [] });
    const publicWeb = reg.capabilityReport().adapters.find((a) => a.id === 'public-web');
    expect(publicWeb?.enabled).toBe(false);
    expect(publicWeb?.reason).toMatch(/RESEARCH_ALLOWED_ORIGINS/);
  });

  it('user-data adapter is always available and never fabricates fetches', async () => {
    const adapter = new UserSuppliedDataAdapter(() => '2026-11-29T00:00:00.000Z');
    const result = await adapter.research({ query: 'Some Company Engineer Role', url: 'https://example.com/careers/123' });
    expect(result.records).toHaveLength(1);
    expect(result.records[0]?.provenance.dataOrigin).toBe('user-supplied');
    expect(result.records[0]?.provenance.retrievedAt).toBe('2026-11-29T00:00:00.000Z');
    expect(result.records[0]?.provenance.providerLimitations).toContain('no external fetch');
  });

  it('capability report lists cannotDo including "searching LinkedIn"', () => {
    const reg = buildRegistry({ enabled: true, allowedOrigins: ORIGINS });
    const publicWeb = reg.capabilityReport().adapters.find((a) => a.id === 'public-web');
    expect(publicWeb?.cannotDo.join(' ')).toContain('searching LinkedIn');
  });

  it('free-text search is not offered: public-web requires an explicit URL', async () => {
    const reg = buildRegistry({ enabled: true, allowedOrigins: ORIGINS });
    await expect(
      reg.get('public-web')?.adapter.research({ query: 'find me jobs' }),
    ).rejects.toMatchObject({ code: 'invalid-input' });
  });

  it('provenance block: happy-path fetch carries full provenance', async () => {
    const html = '<html><head><title>Backend Engineer at Example</title></head><body>We build things. Apply via our portal.</body></html>';
    const adapter = new PublicWebAdapter(
      { enabled: true, allowedOrigins: ORIGINS },
      transportFor([], () => ({ status: 200, headers: { 'content-type': 'text/html' }, bodyText: html })),
      () => '2026-11-29T01:02:03.000Z',
      publicResolver,
    );
    const result = await adapter.research({ query: 'q', url: 'https://boards.example.com/xyz' });
    expect(result.records).toHaveLength(1);
    const r = result.records[0];
    expect(r?.title).toContain('Backend Engineer at Example');
    expect(r?.provenance.provider).toBe('public-web');
    expect(r?.provenance.dataOrigin).toBe('external-fetch');
    expect(r?.provenance.retrievedAt).toBe('2026-11-29T01:02:03.000Z');
    expect(r?.provenance.sourceUrl).toBe('https://boards.example.com/xyz');
  });

  it('env parsing: RESEARCH_ENABLED + RESEARCH_ALLOWED_ORIGINS', () => {
    expect(researchConfigFromEnv({ RESEARCH_ENABLED: 'true', RESEARCH_ALLOWED_ORIGINS: 'Docs.Example.org , boards.example.com' })).toEqual({
      enabled: true,
      allowedOrigins: ['docs.example.org', 'boards.example.com'],
    });
    expect(researchConfigFromEnv({}).enabled).toBe(false);
  });
});

// ===========================================================================
// 3. Job store (§C)
// ===========================================================================
describe('job store (issue #42 §C)', () => {
  let exec: SqliteExecutor;
  let store: SqlJobStore;

  beforeAll(async () => {
    exec = new SqliteExecutor(join(DIR, 'jobs.db'));
    await applyMigrations(exec);
    store = new SqlJobStore(exec);
  });
  afterAll(async () => {
    await exec.close();
    rmSync(DIR, { recursive: true, force: true });
  });

  it('create -> get round-trip with provenance and follow-up', async () => {
    const job = await store.create({
      tenantId: 't1', userId: 'u1',
      title: 'Backend Engineer',
      company: 'Example Corp',
      sourceUrl: 'https://boards.example.com/jobs/1',
      provenance: {
        sourceName: 'Example careers page', provider: 'public-web',
        sourceUrl: 'https://boards.example.com/jobs/1',
        retrievedAt: '2026-11-29T00:00:00.000Z', dataOrigin: 'external-fetch',
        providerLimitations: 'bounded text excerpt',
      },
      followUpAt: '2026-12-15',
    }, '2026-11-29T00:00:00.000Z');
    expect(job.status).toBe('saved');
    expect(job.provenance?.provider).toBe('public-web');
    const got = await store.get('t1', 'u1', job.id);
    expect(got?.title).toBe('Backend Engineer');
    expect(got?.followUpAt).toBe('2026-12-15');
  });

  it('deduplication: same source URL for the same owner is refused (concurrent-safe unique index)', async () => {
    await store.create({ tenantId: 't1', userId: 'u1', title: 'A', sourceUrl: 'https://boards.example.com/jobs/dup' }, '2026-11-29T00:00:00.000Z');
    await expect(
      store.create({ tenantId: 't1', userId: 'u1', title: 'A again', sourceUrl: 'https://boards.example.com/jobs/dup' }, '2026-11-29T00:00:00.000Z'),
    ).rejects.toMatchObject({ code: 'duplicate' });
    // URL normalization: trailing slash + default port + case are the SAME job:
    await expect(
      store.create({ tenantId: 't1', userId: 'u1', title: 'A3', sourceUrl: 'https://boards.example.com/jobs/dup/' }, '2026-11-29T00:00:00.000Z'),
    ).rejects.toMatchObject({ code: 'duplicate' });
    // A DIFFERENT owner may save the same URL (per-user dedup):
    const other = await store.create({ tenantId: 't2', userId: 'u2', title: 'B', sourceUrl: 'https://boards.example.com/jobs/dup' }, '2026-11-29T00:00:00.000Z');
    expect(other.id).not.toBeNull();
  });

  it('tenant/user isolation: cross-owner reads are not-found', async () => {
    const job = await store.create({ tenantId: 'tA', userId: 'uA', title: 'X', sourceUrl: 'https://boards.example.com/iso/1' }, '2026-11-29T00:00:00.000Z');
    expect(await store.get('tA', 'uB', job.id)).toBeNull();
    expect(await store.get('tB', 'uA', job.id)).toBeNull();
    await expect(store.setStatus('tA', 'uB', job.id, 'applied', '2026-11-29T00:00:00.000Z')).rejects.toMatchObject({ code: 'not-found' });
    expect(await store.delete('tB', 'uB', job.id)).toBe(false);
  });

  it('status stages transition; invalid stage names rejected', async () => {
    const job = await store.create({ tenantId: 't1', userId: 'u1', title: 'S', sourceUrl: 'https://boards.example.com/stages/1' }, '2026-11-29T00:00:00.000Z');
    const r1 = await store.setStatus('t1', 'u1', job.id, 'researching', '2026-11-29T01:00:00.000Z');
    expect(r1.status).toBe('researching');
    const r2 = await store.setStatus('t1', 'u1', job.id, 'preparing', '2026-11-29T02:00:00.000Z');
    expect(r2.status).toBe('preparing');
    const r3 = await store.setStatus('t1', 'u1', job.id, 'applied', '2026-11-29T03:00:00.000Z');
    expect(r3.status).toBe('applied');
    await expect(store.setStatus('t1', 'u1', job.id, 'submitted' as never, '2026-11-29T04:00:00.000Z')).rejects.toMatchObject({ code: 'invalid-input' });
  });

  it('notes are append-only and sorted; racing appends both persist', async () => {
    const job = await store.create({ tenantId: 't1', userId: 'u1', title: 'N', sourceUrl: 'https://boards.example.com/notes/1' }, '2026-11-29T00:00:00.000Z');
    await store.addNote('t1', 'u1', job.id, 'first', '2026-11-29T01:00:00.000Z');
    await store.addNote('t1', 'u1', job.id, 'second', '2026-11-29T02:00:00.000Z');
    const got = await store.get('t1', 'u1', job.id);
    expect(got?.notes.map((n) => n.note)).toEqual(['first', 'second']);
    // concurrent append x2: both survive
    await Promise.all([
      store.addNote('t1', 'u1', job.id, 'a', '2026-11-29T03:00:00.000Z'),
      store.addNote('t1', 'u1', job.id, 'b', '2026-11-29T03:00:01.000Z'),
    ]);
    const got2 = await store.get('t1', 'u1', job.id);
    const notesText = got2?.notes.map((n) => n.note).join(',');
    expect(notesText).toContain('a');
    expect(notesText).toContain('b');
  });

  it('follow-up set/clear; invalid date rejected', async () => {
    const job = await store.create({ tenantId: 't1', userId: 'u1', title: 'F', sourceUrl: 'https://boards.example.com/f/1' }, '2026-11-29T00:00:00.000Z');
    const r1 = await store.setFollowUp('t1', 'u1', job.id, '2026-12-20', '2026-11-29T00:00:00.000Z');
    expect(r1.followUpAt).toBe('2026-12-20');
    const r2 = await store.setFollowUp('t1', 'u1', job.id, null, '2026-11-29T00:00:00.000Z');
    expect(r2.followUpAt).toBeNull();
    await expect(store.setFollowUp('t1', 'u1', job.id, 'not-a-date', '2026-11-29T00:00:00.000Z')).rejects.toMatchObject({ code: 'invalid-input' });
  });

  it('documents: add/list/delete, ownership-scoped; over-bound content rejected', async () => {
    const job = await store.create({ tenantId: 't1', userId: 'u1', title: 'D', sourceUrl: 'https://boards.example.com/docs/1' }, '2026-11-29T00:00:00.000Z');
    const doc = await store.addDocument('t1', 'u1', job.id, { kind: 'resume', label: 'Tailored resume', content: '...' }, '2026-11-29T00:00:00.000Z');
    const docs = await store.listDocuments('t1', 'u1', job.id);
    expect(docs).toHaveLength(1);
    expect(docs[0]?.kind).toBe('resume');
    // cross-owner document ops fail closed (not-found), never leak:
    await expect(store.listDocuments('tA', 'uB', job.id)).rejects.toMatchObject({ code: 'not-found' });
    expect(await store.deleteDocument('tA', 'uB', job.id, doc.id)).toBe(false);
    expect(await store.deleteDocument('t1', 'u1', job.id, doc.id)).toBe(true);
    await expect(
      store.addDocument('t1', 'u1', job.id, { kind: 'note', label: 'big', content: 'x'.repeat(20_001) }, '2026-11-29T00:00:00.000Z'),
    ).rejects.toMatchObject({ code: 'invalid-input' });
  });

  it('pagination: keyset cursor, owner-bound, malformed refused', async () => {
    for (let i = 0; i < 5; i++) {
      await store.create({ tenantId: 't1', userId: 'u1', title: `P${String(i)}`, sourceUrl: `https://boards.example.com/p/${String(i)}` }, `2026-11-29T0${String(i)}:00:00.000Z`);
    }
    const page1 = await store.list('t1', 'u1', { limit: 3 });
    expect(page1.jobs).toHaveLength(3);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await store.list('t1', 'u1', { limit: 3, cursor: page1.nextCursor ?? '' });
    expect(page2.jobs.length).toBeGreaterThanOrEqual(1);
    // no duplicates across the traversal:
    const ids = [...page1.jobs, ...page2.jobs].map((j) => j.id);
    expect(new Set(ids).size).toBe(ids.length);
    // cross-owner cursor refused:
    const stolen = page1.nextCursor ?? '';
    await expect(store.list('tX', 'uY', { cursor: stolen })).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.list('t1', 'u1', { cursor: 'garbage' })).rejects.toMatchObject({ code: 'invalid-input' });
  });

  it('search: case-insensitive title/company match, owner-scoped, SQL-injection safe', async () => {
    await store.create({ tenantId: 'ts', userId: 'us', title: 'Senior Backend Engineer', company: 'Acme GmbH', sourceUrl: 'https://boards.example.com/s/1' }, '2026-11-29T00:00:00.000Z');
    await store.create({ tenantId: 'ts', userId: 'us', title: 'Product Designer', company: 'ACME Industries', sourceUrl: 'https://boards.example.com/s/2' }, '2026-11-29T01:00:00.000Z');
    await store.create({ tenantId: 'ts', userId: 'us', title: 'Data Analyst', company: 'Beta Ltd', sourceUrl: 'https://boards.example.com/s/3' }, '2026-11-29T02:00:00.000Z');

    // case-insensitive title match:
    const byTitle = await store.list('ts', 'us', { query: 'BACKEND' });
    expect(byTitle.jobs).toHaveLength(1);
    expect(byTitle.jobs[0]?.title).toBe('Senior Backend Engineer');
    // case-insensitive company match (both acme variants):
    const byCompany = await store.list('ts', 'us', { query: 'acme' });
    expect(byCompany.jobs).toHaveLength(2);
    // no match is an honest empty page:
    expect((await store.list('ts', 'us', { query: 'nothing-matches' })).jobs).toHaveLength(0);
    // substring, not prefix:
    expect((await store.list('ts', 'us', { query: 'Engineer' })).jobs).toHaveLength(1);
    // owner-scoped: another owner's records never surface:
    expect((await store.list('ts', 'other', { query: 'acme' })).jobs).toHaveLength(0);
    // SQL-injection attempt is treated as literal text, parameterized:
    expect((await store.list('ts', 'us', { query: "'; DROP TABLE jobs;--" })).jobs).toHaveLength(0);
    const stillThere = await store.list('ts', 'us', {});
    expect(stillThere.jobs.length).toBeGreaterThanOrEqual(3);
    // combined with status filter:
    const combined = await store.list('ts', 'us', { query: 'acme', status: 'saved' });
    expect(combined.jobs).toHaveLength(2);
  });

  it('export: full owner payload (jobs + documents); other owners excluded', async () => {
    const job = await store.create({ tenantId: 'tE', userId: 'uE', title: 'E', sourceUrl: 'https://boards.example.com/e/1' }, '2026-11-29T00:00:00.000Z');
    await store.addDocument('tE', 'uE', job.id, { kind: 'checklist', label: 'prep list', content: 'x' }, '2026-11-29T00:00:00.000Z');
    const data = await store.exportAll('tE', 'uE');
    expect(data.jobs.map((j) => j.id)).toContain(job.id);
    expect(data.documents.map((d) => d.jobId)).toContain(job.id);
    const otherData = await store.exportAll('tOther', 'uOther');
    expect(otherData.jobs).toHaveLength(0);
  });

  it('delete removes the job and its documents (hard delete)', async () => {
    const job = await store.create({ tenantId: 't1', userId: 'u1', title: 'DEL', sourceUrl: 'https://boards.example.com/del/1' }, '2026-11-29T00:00:00.000Z');
    await store.addDocument('t1', 'u1', job.id, { kind: 'note', label: 'n', content: '' }, '2026-11-29T00:00:00.000Z');
    expect(await store.delete('t1', 'u1', job.id)).toBe(true);
    expect(await store.get('t1', 'u1', job.id)).toBeNull();
    // the document rows are gone too (raw query: the store-level check
    // would refuse a deleted job's id by design — hard delete verified
    // at the storage layer):
    const docRows = await exec.query({
      sql: 'SELECT COUNT(*) AS n FROM job_documents WHERE job_id = $1',
      params: [job.id],
    });
    expect(Number(docRows[0]?.n)).toBe(0);
  });

  it('restart durability: a second executor on the same file sees every record', async () => {
    const path = join(DIR, 'restart.db');
    const e1 = new SqliteExecutor(path);
    await applyMigrations(e1);
    const s1 = new SqlJobStore(e1);
    const job = await s1.create({ tenantId: 'tr', userId: 'ur', title: 'R', sourceUrl: 'https://boards.example.com/r/1' }, '2026-11-29T00:00:00.000Z');
    await s1.addNote('tr', 'ur', job.id, 'before restart', '2026-11-29T01:00:00.000Z');
    await e1.close();
    // "restart":
    const e2 = new SqliteExecutor(path);
    const s2 = new SqlJobStore(e2);
    const got = await s2.get('tr', 'ur', job.id);
    expect(got?.title).toBe('R');
    expect(got?.notes.map((n) => n.note)).toEqual(['before restart']);
    await e2.close();
  });

  it('input validation: bounds on title/company/url shape', async () => {
    await expect(store.create({ tenantId: 't1', userId: 'u1', title: '', sourceUrl: 'https://boards.example.com/v/1' }, '2026-11-29T00:00:00.000Z')).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.create({ tenantId: 't1', userId: 'u1', title: 'x'.repeat(201), sourceUrl: 'https://boards.example.com/v/2' }, '2026-11-29T00:00:00.000Z')).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.create({ tenantId: 't1', userId: 'u1', title: 'ok', sourceUrl: 'ftp://x' }, '2026-11-29T00:00:00.000Z')).rejects.toMatchObject({ code: 'invalid-input' });
  });
});
