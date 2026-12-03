/**
 * Messaging + analytics tools (issue #43 / Batch 5).
 *
 * MESSAGING: truthful status + local DRAFTS only. There is no send tool,
 * no inbox tool, no reply tool — the integration has no LinkedIn
 * messaging API (docs/batch5-api-feasibility.md), and faking one is the
 * exact anti-pattern this batch exists to prevent. Drafts are user-owned
 * records for compose/review/handoff (the user sends manually via
 * LinkedIn's own UI when they choose).
 *
 * ANALYTICS: record/list user-supplied metrics with provenance; compute
 * aggregates explicitly labeled as CALCULATED (never actual LinkedIn-
 * reported numbers). A capability gate reports the true state of live
 * LinkedIn analytics: not available without the approved Community
 * Management product (r_member_postAnalytics / r_member_profileAnalytics)
 * AND configured credentials — neither exists in this deployment.
 */
import { z } from 'zod';
import type { ToolContext } from './toolContext.js';
import type { ToolResult } from './connectionTools.js';
import { AnalyticsError } from '../analytics/analyticsStore.js';

// ---- schemas ---- //

export const MessagingStatusInputSchema = z.object({}).strict();

export const MessagingDraftSaveInputSchema = z.object({
  recipientHint: z.string().min(1).max(200),
  body: z.string().min(1).max(3000),
}).strict();
export type MessagingDraftSaveInput = z.infer<typeof MessagingDraftSaveInputSchema>;

export const MessagingDraftListInputSchema = z.object({
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().max(128).optional(),
}).strict();
export type MessagingDraftListInput = z.infer<typeof MessagingDraftListInputSchema>;

export const MessagingDraftGetInputSchema = z.object({
  draftId: z.string().min(1).max(64),
}).strict();

export const MessagingDraftUpdateInputSchema = z.object({
  draftId: z.string().min(1).max(64),
  recipientHint: z.string().min(1).max(200).optional(),
  body: z.string().min(1).max(3000).optional(),
  /** Optimistic concurrency: the version the caller last saw. A stale
   * version yields 'conflict' instead of silently clobbering a newer
   * edit. Omit to edit unconditionally (last-writer-wins). */
  expectedVersion: z.number().int().min(1).optional(),
}).strict();
export type MessagingDraftUpdateInput = z.infer<typeof MessagingDraftUpdateInputSchema>;

export const MessagingDraftDeleteInputSchema = z.object({
  draftId: z.string().min(1).max(64),
}).strict();

export const AnalyticsStatusInputSchema = z.object({}).strict();

export const MetricRecordInputSchema = z.object({
  metricKey: z.string().min(1).max(100),
  value: z.number(),
  recordedFor: z.string().min(1).max(200),
  provenance: z.object({
    source: z.string().min(1).max(200),
    sourceUrl: z.string().max(2048).optional(),
    note: z.string().max(500).optional(),
  }),
}).strict();
export type MetricRecordInput = z.infer<typeof MetricRecordInputSchema>;

export const MetricBatchImportInputSchema = z.object({
  metrics: z.array(z.object({
    metricKey: z.string().min(1).max(100),
    value: z.number().finite().min(-1_000_000_000_000).max(1_000_000_000_000),
    recordedFor: z.string().min(1).max(200),
  }).strict()).min(1).max(100),
  provenance: z.object({
    source: z.string().trim().min(1).max(200),
    sourceUrl: z.string().url().max(2048).optional(),
    note: z.string().max(500).optional(),
  }).strict(),
}).strict();
export type MetricBatchImportInput = z.infer<typeof MetricBatchImportInputSchema>;

export const MetricListInputSchema = z.object({
  metricKey: z.string().min(1).max(100).optional(),
  limit: z.number().int().min(1).max(100).optional(),
}).strict();

export const MetricDeleteInputSchema = z.object({ metricId: z.string().min(1).max(64) }).strict();

export const MetricAggregateInputSchema = z.object({
  metricKey: z.string().min(1).max(100),
}).strict();

export const MetricSummaryInputSchema = z.object({
  metricKey: z.string().min(1).max(100),
  /** Window start (inclusive), ISO-8601. */
  from: z.string().min(10).max(40),
  /** Window end (exclusive), ISO-8601; must be > from. */
  to: z.string().min(10).max(40),
}).strict();
export type MetricSummaryInput = z.infer<typeof MetricSummaryInputSchema>;

// ---- tool specs ---- //

export const MESSAGING_STATUS_TOOL_SPEC = {
  name: 'linkedin_messaging_status',
  title: 'Messaging capability status (truthful)',
  description:
    'Reports the TRUE messaging capability state: LinkedIn offers no member messaging API to this integration, so no send/reply/inbox tools exist. Also shows what an authorized future integration would provide. Never simulates sending.',
  inputSchema: MessagingStatusInputSchema,
  policy: { requiredScopes: [], effects: 'read' as const, confirmation: 'none' as const, audit: true },
};

export const MESSAGING_DRAFT_SAVE_TOOL_SPEC = {
  name: 'linkedin_message_draft_save',
  title: 'Save a message draft (local)',
  description:
    'Saves a user-owned outreach/message DRAFT locally for review and manual handoff. The draft is NEVER sent by this system — there is no messaging API; the user reviews and sends via LinkedIn\'s own UI if they choose. Supports compose-review-handoff workflow only.',
  inputSchema: MessagingDraftSaveInputSchema,
  policy: { requiredScopes: [], effects: 'write' as const, confirmation: 'none' as const, audit: true },
};

export const MESSAGING_DRAFT_LIST_TOOL_SPEC = {
  name: 'linkedin_message_draft_list',
  title: 'List message drafts (local)',
  description:
    'Lists the user\'s local message drafts (keyset pagination; newest first) for review and manual handoff. Each draft carries its version and updatedAt so staleness is visible.',
  inputSchema: MessagingDraftListInputSchema,
  policy: { requiredScopes: [], effects: 'read' as const, confirmation: 'none' as const, audit: true },
};

export const MESSAGING_DRAFT_GET_TOOL_SPEC = {
  name: 'linkedin_message_draft_get',
  title: 'Get one message draft (local)',
  description:
    'Returns one local message draft by id (owner-scoped: other users\' ids are not-found), including its version and timestamps.',
  inputSchema: MessagingDraftGetInputSchema,
  policy: { requiredScopes: [], effects: 'read' as const, confirmation: 'none' as const, audit: true },
};

export const MESSAGING_DRAFT_UPDATE_TOOL_SPEC = {
  name: 'linkedin_message_draft_update',
  title: 'Edit a message draft (versioned)',
  description:
    'Edits a local message draft: recipientHint/body replace, version +1, updatedAt set. Optional expectedVersion gives optimistic concurrency (stale version -> conflict, never a silent clobber). The draft is still NEVER sent by this system.',
  inputSchema: MessagingDraftUpdateInputSchema,
  policy: { requiredScopes: [], effects: 'write' as const, confirmation: 'none' as const, audit: true },
};

export const MESSAGING_DRAFT_DELETE_TOOL_SPEC = {
  name: 'linkedin_message_draft_delete',
  title: 'Delete a message draft (local)',
  description:
    'Deletes one local message draft (owner-scoped). This only removes the local preparation record — nothing was ever sent.',
  inputSchema: MessagingDraftDeleteInputSchema,
  policy: { requiredScopes: [], effects: 'write' as const, confirmation: 'none' as const, audit: true },
};

export const ANALYTICS_STATUS_TOOL_SPEC = {
  name: 'linkedin_analytics_status',
  title: 'Analytics capability status (truthful)',
  description:
    'Reports the TRUE analytics state: live LinkedIn member/post analytics require the approved Community Management API product (r_member_postAnalytics / r_member_profileAnalytics) which this integration does not have. User-supplied metric recording with provenance IS available.',
  inputSchema: AnalyticsStatusInputSchema,
  policy: { requiredScopes: [], effects: 'read' as const, confirmation: 'none' as const, audit: true },
};

export const METRIC_RECORD_TOOL_SPEC = {
  name: 'linkedin_metric_record',
  title: 'Record a user-supplied metric',
  description:
    'Records a metric the user supplies/reports (e.g. impressions of their post seen in the LinkedIn app) with full provenance (source, date, optional URL). Stored as user-supplied data — never presented as an actual API-reported number.',
  inputSchema: MetricRecordInputSchema,
  policy: { requiredScopes: [], effects: 'write' as const, confirmation: 'none' as const, audit: true },
};

export const METRIC_BATCH_IMPORT_TOOL_SPEC = {
  name: 'linkedin_metric_import',
  title: 'Import a batch of user-supplied metrics',
  description: 'Atomically imports 1–100 metrics supplied by the user with shared source provenance. Imported rows are labeled user-supplied, never LinkedIn API-reported. No live LinkedIn analytics endpoint is called.',
  inputSchema: MetricBatchImportInputSchema,
  policy: { requiredScopes: [], effects: 'write' as const, confirmation: 'none' as const, audit: true },
};

export const METRIC_LIST_TOOL_SPEC = {
  name: 'linkedin_metric_list',
  title: 'List recorded metrics',
  description: 'Lists the user\'s recorded metrics with their provenance and data-origin labels (user-supplied vs calculated).',
  inputSchema: MetricListInputSchema,
  policy: { requiredScopes: [], effects: 'read' as const, confirmation: 'none' as const, audit: true },
};

export const METRIC_DELETE_TOOL_SPEC = {
  name: 'linkedin_metric_delete',
  title: 'Delete a recorded metric',
  description: 'Deletes one user-supplied metric record.',
  inputSchema: MetricDeleteInputSchema,
  policy: { requiredScopes: [], effects: 'write' as const, confirmation: 'none' as const, audit: true },
};

export const METRIC_AGGREGATE_TOOL_SPEC = {
  name: 'linkedin_metric_aggregate',
  title: 'Aggregate a recorded metric (calculated)',
  description: 'Sums the user\'s recorded values for a metric. The result is a CALCULATED aggregate over user-supplied data — never an actual LinkedIn-reported number.',
  inputSchema: MetricAggregateInputSchema,
  policy: { requiredScopes: [], effects: 'read' as const, confirmation: 'none' as const, audit: true },
};

export const METRIC_SUMMARY_TOOL_SPEC = {
  name: 'linkedin_metric_summary',
  title: 'Summarize a recorded metric over a period (calculated)',
  description:
    'Sums a recorded metric over [from, to) and over the equally-sized previous window, returning both sums, counts and the delta — structured period reporting over user-supplied data. All numbers are CALCULATED from user-supplied records, never actual LinkedIn-reported values.',
  inputSchema: MetricSummaryInputSchema,
  policy: { requiredScopes: [], effects: 'read' as const, confirmation: 'none' as const, audit: true },
};

// ---- helpers ---- //

function ok(payload: object): ToolResult {
  return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }], isError: false };
}

function fail(message: string, code: string): ToolResult {
  return { content: [{ type: 'text' as const, text: JSON.stringify({ error: message, code }) }], isError: true };
}

// ---- messaging tools ---- //

export function messagingStatusTool(ctx: ToolContext): ToolResult {
  const registry = ctx.messaging;
  if (registry === undefined) {
    return ok({
      messagingAvailable: false,
      channels: [],
      reason: 'messaging framework not initialized (persistence required)',
    });
  }
  return ok(registry.capabilityReport());
}

export async function messagingDraftSaveTool(ctx: ToolContext, input: MessagingDraftSaveInput): Promise<ToolResult> {
  const drafts = ctx.messagingDrafts;
  if (drafts === undefined) {
    return fail('messaging drafts require a persistent database (DATABASE_URL)', 'not-available');
  }
  try {
    const draft = await drafts.create(
      { tenantId: ctx.tenant.tenantId, userId: ctx.tenant.userId, recipientHint: input.recipientHint, body: input.body },
      new Date().toISOString(),
    );
    return ok({
      draft,
      note: 'Draft saved locally. This system will NOT send it: LinkedIn offers no messaging API to this integration. Review it, then send manually via LinkedIn\'s own UI if you choose.',
    });
  } catch (err) {
    if (err instanceof Error && 'code' in err) {
      return fail(err.message, String((err as { code?: unknown }).code));
    }
    return fail('messaging draft save failed', 'unexpected');
  }
}

export async function messagingDraftListTool(ctx: ToolContext, input: MessagingDraftListInput): Promise<ToolResult> {
  const drafts = ctx.messagingDrafts;
  if (drafts === undefined) {
    return fail('messaging drafts require a persistent database (DATABASE_URL)', 'not-available');
  }
  try {
    const page = await drafts.list(ctx.tenant.tenantId, ctx.tenant.userId, {
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    });
    return ok({
      drafts: page.drafts,
      nextCursor: page.nextCursor,
      note: 'Local preparation drafts only. Nothing here was or will be sent by this system.',
    });
  } catch (err) {
    if (err instanceof Error && 'code' in err) {
      return fail(err.message, String((err as { code?: unknown }).code));
    }
    return fail('messaging draft list failed', 'unexpected');
  }
}

export async function messagingDraftGetTool(ctx: ToolContext, input: { draftId: string }): Promise<ToolResult> {
  const drafts = ctx.messagingDrafts;
  if (drafts === undefined) {
    return fail('messaging drafts require a persistent database (DATABASE_URL)', 'not-available');
  }
  try {
    const draft = await drafts.get(ctx.tenant.tenantId, ctx.tenant.userId, input.draftId);
    return ok({ draft, note: 'Local draft — never sent by this system.' });
  } catch (err) {
    if (err instanceof Error && 'code' in err) {
      return fail(err.message, String((err as { code?: unknown }).code));
    }
    return fail('messaging draft get failed', 'unexpected');
  }
}

export async function messagingDraftUpdateTool(ctx: ToolContext, input: MessagingDraftUpdateInput): Promise<ToolResult> {
  const drafts = ctx.messagingDrafts;
  if (drafts === undefined) {
    return fail('messaging drafts require a persistent database (DATABASE_URL)', 'not-available');
  }
  try {
    const draft = await drafts.update(
      ctx.tenant.tenantId,
      ctx.tenant.userId,
      input.draftId,
      {
        ...(input.recipientHint !== undefined ? { recipientHint: input.recipientHint } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
      },
      input.expectedVersion,
      new Date().toISOString(),
    );
    return ok({
      draft,
      note: 'Draft updated locally (versioned). This system will NOT send it: LinkedIn offers no messaging API to this integration.',
    });
  } catch (err) {
    if (err instanceof Error && 'code' in err) {
      return fail(err.message, String((err as { code?: unknown }).code));
    }
    return fail('messaging draft update failed', 'unexpected');
  }
}

export async function messagingDraftDeleteTool(ctx: ToolContext, input: { draftId: string }): Promise<ToolResult> {
  const drafts = ctx.messagingDrafts;
  if (drafts === undefined) {
    return fail('messaging drafts require a persistent database (DATABASE_URL)', 'not-available');
  }
  try {
    const deleted = await drafts.delete(ctx.tenant.tenantId, ctx.tenant.userId, input.draftId);
    if (!deleted) return fail('Draft not found.', 'not-found');
    return ok({ deleted: true, note: 'Local draft removed — nothing was ever sent.' });
  } catch (err) {
    if (err instanceof Error && 'code' in err) {
      return fail(err.message, String((err as { code?: unknown }).code));
    }
    return fail('messaging draft delete failed', 'unexpected');
  }
}

// ---- analytics tools ---- //

export function analyticsStatusTool(ctx: ToolContext): ToolResult {
  const hasStore = ctx.metrics !== undefined;
  // Live API gate truth: the approved product + credentials do not exist
  // in this deployment (docs/batch5-api-feasibility.md). Report that.
  const liveApiAvailable = false;
  return ok({
    userSuppliedMetricsAvailable: hasStore,
    liveLinkedInAnalyticsAvailable: liveApiAvailable,
    liveApiReason: hasStore
      ? 'Live member/post analytics require the LinkedIn Community Management API product (permissions r_member_postAnalytics / r_member_profileAnalytics) on an approved app plus configured credentials; neither exists for this integration. Recorded metrics are user-supplied with provenance.'
      : 'Analytics storage requires a persistent database (DATABASE_URL); this runtime is in-memory.',
    officialDocs: 'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/members/post-statistics',
    dataOriginPolicy: 'Recorded metrics are user-supplied data with provenance; aggregates are labeled calculated. LinkedIn member social-activity data may not be stored beyond 48h under the Marketing API terms, so no live API metrics are durably cached.',
  });
}

export async function metricRecordTool(ctx: ToolContext, input: MetricRecordInput): Promise<ToolResult> {
  const store = ctx.metrics;
  if (store === undefined) {
    return fail('analytics storage requires a persistent database (DATABASE_URL)', 'not-available');
  }
  try {
    const metric = await store.record(
      {
        tenantId: ctx.tenant.tenantId,
        userId: ctx.tenant.userId,
        metricKey: input.metricKey,
        value: input.value,
        recordedFor: input.recordedFor,
        dataOrigin: 'user-supplied',
        provenance: { source: input.provenance.source, sourceUrl: input.provenance.sourceUrl, note: input.provenance.note, importedAt: new Date().toISOString() },
      },
      new Date().toISOString(),
    );
    return ok({ metric });
  } catch (err) {
    if (err instanceof AnalyticsError) return fail(err.message, err.code);
    return fail('metric record failed', 'unexpected');
  }
}

export async function metricImportTool(ctx: ToolContext, input: MetricBatchImportInput): Promise<ToolResult> {
  const store = ctx.metrics;
  if (store === undefined) return fail('analytics storage requires a persistent database (DATABASE_URL)', 'not-available');
  try {
    const importedAt = new Date().toISOString();
    const rows = await store.recordBatch(input.metrics.map((metric) => ({
      tenantId: ctx.tenant.tenantId,
      userId: ctx.tenant.userId,
      metricKey: metric.metricKey,
      value: metric.value,
      recordedFor: metric.recordedFor,
      dataOrigin: 'user-supplied' as const,
      provenance: { ...input.provenance, importedAt },
    })), importedAt);
    return ok({
      imported: rows.length,
      metrics: rows,
      dataOrigin: 'user-supplied',
      note: 'Imported values are user-supplied records with provenance, not verified LinkedIn API measurements.',
    });
  } catch (err) {
    if (err instanceof AnalyticsError) return fail(err.message, err.code);
    return fail('metric import failed', 'unexpected');
  }
}

export async function metricListTool(ctx: ToolContext, input: z.infer<typeof MetricListInputSchema>): Promise<ToolResult> {
  const store = ctx.metrics;
  if (store === undefined) {
    return fail('analytics storage requires a persistent database (DATABASE_URL)', 'not-available');
  }
  try {
    const filter: { limit?: number; metricKey?: string } = {};
    if (input.limit !== undefined) filter.limit = input.limit;
    if (input.metricKey !== undefined) filter.metricKey = input.metricKey;
    const { metrics } = await store.list(ctx.tenant.tenantId, ctx.tenant.userId, filter);
    return ok({ metrics });
  } catch (err) {
    if (err instanceof AnalyticsError) return fail(err.message, err.code);
    return fail('metric list failed', 'unexpected');
  }
}

export async function metricDeleteTool(ctx: ToolContext, input: z.infer<typeof MetricDeleteInputSchema>): Promise<ToolResult> {
  const store = ctx.metrics;
  if (store === undefined) {
    return fail('analytics storage requires a persistent database (DATABASE_URL)', 'not-available');
  }
  try {
    const deleted = await store.delete(ctx.tenant.tenantId, ctx.tenant.userId, input.metricId);
    if (!deleted) return fail('Metric not found.', 'not-found');
    return ok({ deleted: true });
  } catch (err) {
    if (err instanceof AnalyticsError) return fail(err.message, err.code);
    return fail('metric delete failed', 'unexpected');
  }
}

export async function metricAggregateTool(ctx: ToolContext, input: z.infer<typeof MetricAggregateInputSchema>): Promise<ToolResult> {
  const store = ctx.metrics;
  if (store === undefined) {
    return fail('analytics storage requires a persistent database (DATABASE_URL)', 'not-available');
  }
  try {
    const { sum, count } = await store.aggregate(ctx.tenant.tenantId, ctx.tenant.userId, input.metricKey);
    return ok({
      metricKey: input.metricKey,
      sum,
      count,
      dataOrigin: 'calculated',
      note: 'This aggregate is CALCULATED from user-supplied records. It is not an actual LinkedIn-reported number.',
    });
  } catch (err) {
    if (err instanceof AnalyticsError) return fail(err.message, err.code);
    return fail('metric aggregate failed', 'unexpected');
  }
}

export async function metricSummaryTool(ctx: ToolContext, input: MetricSummaryInput): Promise<ToolResult> {
  const store = ctx.metrics;
  if (store === undefined) {
    return fail('analytics storage requires a persistent database (DATABASE_URL)', 'not-available');
  }
  try {
    const s = await store.summary(ctx.tenant.tenantId, ctx.tenant.userId, input.metricKey, input.from, input.to);
    return ok({
      metricKey: input.metricKey,
      ...s,
      dataOrigin: 'calculated',
      note: 'Period summary and previous-window comparison are CALCULATED from user-supplied records. They are not actual LinkedIn-reported numbers.',
    });
  } catch (err) {
    if (err instanceof AnalyticsError) return fail(err.message, err.code);
    return fail('metric summary failed', 'unexpected');
  }
}
