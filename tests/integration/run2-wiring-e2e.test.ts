/**
 * Run 2 closure: END-TO-END wiring proof for the Batch 4/5 tools.
 *
 * This is the test that catches the class of bug fixed in this closure:
 * toolContext() once failed to pass the Batch 4/5 stores through, which
 * made every research/job/messaging/metrics tool report 'not-available'
 * in a REAL persistent deployment even with a database configured —
 * while store-level tests stayed green. Here the tools are exercised
 * through the REAL dispatch path: buildPersistentRuntime →
 * createMcpServer → InMemoryTransport → MCP Client.callTool.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { parseConfig } from '../../src/config/config.js';
import { buildPersistentRuntime, createMcpServer } from '../../src/mcp/serverFactory.js';
import type { AppRuntime } from '../../src/mcp/serverFactory.js';

const DIR = mkdtempSync(join(tmpdir(), 'lkm-run2-e2e-'));
const config = parseConfig({
  ENVIRONMENT: 'local',
  OAUTH_PROVIDER: 'mock',
  DATABASE_URL: `sqlite:${join(DIR, 'run2e2e.db')}`,
  // research ON with an allowlisted origin so the truth surfaces:
  RESEARCH_ENABLED: 'true',
  RESEARCH_ALLOWED_ORIGINS: 'docs.example.org',
});

let runtime: AppRuntime;
let client: Client;
let server: ReturnType<typeof createMcpServer>;

interface CallResult {
  readonly isError?: boolean | undefined;
  readonly content: { type: string; text: string }[];
}

async function call(tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = (await client.callTool({ name: tool, arguments: args })) as unknown as CallResult;
  const text = res.content.find((c) => c.type === 'text')?.text ?? '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

beforeAll(async () => {
  runtime = await buildPersistentRuntime(config);
  server = createMcpServer(runtime);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: 'run2-e2e', version: '1.0.0' });
  await client.connect(clientTransport);
});

afterAll(async () => {
  await client.close();
  await server.close();
  await runtime.close();
  rmSync(DIR, { recursive: true, force: true });
});

describe('Run 2 wiring E2E (persistent runtime → real MCP dispatch)', () => {
  it('research_status reports the public-web adapter ENABLED (wiring passes config through)', async () => {
    const r = await call('research_status', {});
    const adapters = (r.adapters as { id: string; enabled: boolean; reason?: string }[]);
    const publicWeb = adapters.find((a) => a.id === 'public-web');
    expect(publicWeb?.enabled).toBe(true);
    expect(r.researchEnabled).toBe(true);
    // user-data adapter always on:
    expect(adapters.find((a) => a.id === 'user-data')?.enabled).toBe(true);
  });

  it('research_fetch is wired to the guarded fetcher: non-allowlisted origin is refused through MCP', async () => {
    const r = await call('research_fetch', { url: 'https://evil.example.net/x', query: 'q' });
    expect(r.isError === undefined || r.isError === true).toBe(true);
    expect(JSON.stringify(r)).toMatch(/url-rejected|outside/);
  });

  it('research_save registers a user-supplied record with provenance through MCP', async () => {
    const r = await call('research_save', { sourceUrl: 'https://docs.example.org/page', title: 'Example Research', notes: 'n' });
    const record = r.record as { provenance?: { dataOrigin?: string; provider?: string } } | undefined;
    expect(record?.provenance?.dataOrigin).toBe('user-supplied');
    expect(record?.provenance?.provider).toBe('user-data');
  });

  it('job lifecycle works end-to-end through MCP: create → get → note → status → document → checklist → export → delete', async () => {
    const created = await call('job_create', {
      title: 'Backend Engineer (E2E)',
      company: 'Example Corp',
      sourceUrl: 'https://boards.example.com/e2e/1',
      provenance: {
        sourceName: 'Example careers', provider: 'user-data',
        sourceUrl: 'https://boards.example.com/e2e/1',
        retrievedAt: new Date().toISOString(),
        dataOrigin: 'user-supplied',
        providerLimitations: 'user-supplied record; not fetched',
      },
    });
    const job = created.job as { id: string; status: string };
    expect(job.status).toBe('saved');

    const noted = await call('job_add_note', { jobId: job.id, note: 'e2e note' });
    expect(((noted.job as { notes: unknown[] }).notes).length).toBe(1);

    const staged = await call('job_set_status', { jobId: job.id, status: 'preparing' });
    expect((staged.job as { status: string }).status).toBe('preparing');

    const doc = await call('job_document_add', { jobId: job.id, kind: 'resume', label: 'E2E resume', content: 'x' });
    expect((doc.document as { label: string }).label).toBe('E2E resume');

    const checklist = await call('job_application_checklist', { jobId: job.id });
    expect((checklist.checklist as unknown[]).length).toBeGreaterThan(3);
    expect(String(checklist.handoff)).toMatch(/does NOT submit/i);

    const exported = await call('job_export', {});
    expect(((exported.jobs as unknown[])).length).toBe(1);
    expect((exported.documents as unknown[]).length).toBe(1);

    const dedup = await call('job_create', { title: 'dup', sourceUrl: 'https://boards.example.com/e2e/1' });
    expect(dedup.error).toMatch(/already exists|duplicate/i);

    const deleted = await call('job_delete', { jobId: job.id });
    expect(deleted.deleted).toBe(true);
  });

  it('messaging: truthful not-available through MCP; drafts work; NO send tool exists', async () => {
    const st = await call('linkedin_messaging_status', {});
    expect(st.messagingAvailable).toBe(false);
    expect(JSON.stringify(st.channels)).toMatch(/no member messaging API/i);
    const d = await call('linkedin_message_draft_save', { recipientHint: 'E2E hint', body: 'Hello (never sent by this system)' });
    const draft = d.draft as { recipientHint: string };
    expect(draft.recipientHint).toBe('E2E hint');
    expect(String(d.note)).toMatch(/NOT send|will NOT send/i);
    // There is no messaging send tool in the catalog at all:
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).not.toContain('linkedin_message_send');
  });

  it('analytics: user-supplied metric through MCP carries provenance; aggregate labeled calculated; status honest', async () => {
    const st = await call('linkedin_analytics_status', {});
    expect(st.liveLinkedInAnalyticsAvailable).toBe(false);
    expect(st.userSuppliedMetricsAvailable).toBe(true);

    const m = await call('linkedin_metric_record', {
      metricKey: 'impressions', value: 42, recordedFor: 'urn:li:share:e2e',
      provenance: { source: 'LinkedIn app (user-reported)' },
    });
    expect((m.metric as { dataOrigin: string }).dataOrigin).toBe('user-supplied');

    const agg = await call('linkedin_metric_aggregate', { metricKey: 'impressions' });
    expect(agg.dataOrigin).toBe('calculated');
    expect(String(agg.note)).toMatch(/CALCULATED from user-supplied/);

    const list = await call('linkedin_metric_list', { metricKey: 'impressions' });
    expect((list.metrics as unknown[]).length).toBe(1);
  });

  it('capabilities catalog through MCP reflects the Run 2 truth in this real persistent runtime', async () => {
    const res = (await client.callTool({ name: 'linkedin_capabilities', arguments: {} })) as unknown as CallResult;
    const parsed = JSON.parse(res.content.find((c) => c.type === 'text')?.text ?? '{}') as { capabilities: { capability: string; status: string }[] };
    const byName = Object.fromEntries(parsed.capabilities.map((x) => [x.capability, x.status]));
    expect(byName['job-tracking']).toBe('available');
    expect(byName['external-research']).toBe('available');
    expect(byName['user-supplied-analytics']).toBe('available');
    expect(byName['messaging-outreach']).toBe('available');
    expect(byName['linkedin-member-analytics']).toBe('not-implemented');
    expect(byName['job-search']).toBe('not-implemented');
  });
});
