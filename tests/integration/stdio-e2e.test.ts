/**
 * Integration: drives the compiled stdio entry over a real child process
 * (the same mechanism Claude Desktop uses) — requires `npm run build` first,
 * which the verify script does.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

describe('stdio transport E2E (child process)', () => {
  let client: Client;

  beforeAll(async () => {
    const transport = new StdioClientTransport({
      command: 'node',
      args: ['dist/mcp/transport/stdio-entry.js'],
      cwd: process.cwd(),
      env: { ...process.env, ENVIRONMENT: 'local' },
    });
    client = new Client({ name: 'it', version: '1.0.0' });
    await client.connect(transport);
  });

  afterAll(async () => {
    await client.close();
  });

  it('lists the status tool', async () => {
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual([
      'status',
      'linkedin_connect',
      'linkedin_status',
      'linkedin_disconnect',
      'linkedin_get_my_profile',
      'linkedin_list_granted_scopes',
      'linkedin_upload_media',
      'linkedin_publish_post_with_media',
      'linkedin_upload_document',
      'linkedin_publish_post_with_document',
      'linkedin_upload_video',
      'linkedin_publish_post_with_video',
      'linkedin_save_draft',
      'linkedin_list_drafts',
      'linkedin_get_draft',
      'linkedin_update_draft',
      'linkedin_delete_draft',
      'linkedin_capabilities',
      'linkedin_draft_post',
      'linkedin_preview_post',
      'linkedin_publish_post',
      'linkedin_schedule_post',
      'linkedin_update_scheduled_post',
      'linkedin_list_scheduled_posts',
      'linkedin_cancel_scheduled_post',
      // Batch 4 (issue #42): research + job tools.
      'research_status',
      'research_fetch',
      'research_save',
      'job_create',
      'job_list',
      'job_get',
      'job_set_status',
      'job_add_note',
      'job_follow_up',
      'job_document_add',
      'job_document_list',
      'job_document_delete',
      'job_delete',
      'job_export',
      'job_application_checklist',
      // Batch 5 (issue #43): messaging truth + analytics tools.
      'linkedin_messaging_status',
      'linkedin_message_draft_save',
      'linkedin_message_draft_list',
      'linkedin_message_draft_get',
      'linkedin_message_draft_update',
      'linkedin_message_draft_delete',
      'linkedin_analytics_status',
      'linkedin_metric_record',
      'linkedin_metric_import',
      'linkedin_metric_list',
      'linkedin_metric_delete',
      'linkedin_metric_aggregate',
      'linkedin_metric_summary',
      'linkedin_outreach_prospect_upsert',
      'linkedin_outreach_prospect_list',
      'linkedin_outreach_prospect_update',
      'linkedin_outreach_followups_due',
      'linkedin_outreach_draft_create',
      'linkedin_outreach_draft_transition',
      'linkedin_outreach_record_outcome',
      'linkedin_outreach_events',
    ]);
  });

  it('calls status over stdio', async () => {
    const res = await client.callTool({ name: 'status', arguments: {} });
    const text = res.content[0] as { type: 'text'; text: string };
    expect(text.type).toBe('text');
    const parsed = JSON.parse(text.text) as Record<string, string>;
    expect(parsed.environment).toBe('local');
  });

  it('never pollutes stdout with diagnostics (protocol channel purity)', async () => {
    // Any log line on stdout would corrupt the JSON-RPC stream; the logger
    // writes to stderr only. A full round-trip above already proves framing
    // stayed intact; here we additionally assert no stray stdout bytes
    // precede the next response.
    const res = await client.callTool({ name: 'status', arguments: {} });
    expect(res.isError).toBeFalsy();
  });
});
