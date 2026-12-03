/**
 * Job tracking + application prep tools (issue #42 §C/§D).
 *
 * User-owned, tenant-isolated, persisted (SqlJobStore). The application
 * workflow is PREPARATION ONLY: checklists, document preparation,
 * research attachment, and handoff notes. There is deliberately NO
 * submit tool — automated LinkedIn application submission does not
 * exist (no official integration), and the tools never imply it does.
 */
import { z } from 'zod';
import type { ToolContext } from './toolContext.js';
import type { ToolResult } from './connectionTools.js';
import { JobError } from '../jobs/jobStore.js';

// ---- schemas ---- //

export const JobCreateInputSchema = z.object({
  title: z.string().min(1).max(200),
  company: z.string().max(200).optional(),
  sourceUrl: z.string().min(1).max(2048),
  sourceProvider: z.string().max(100).optional(),
  followUpAt: z.string().max(32).optional(),
  provenance: z.object({
    sourceName: z.string().max(200),
    provider: z.string().max(100),
    sourceUrl: z.string().max(2048),
    retrievedAt: z.string().max(64),
    dataOrigin: z.enum(['external-fetch', 'user-supplied']),
    providerLimitations: z.string().max(1000),
  }).optional(),
}).strict();
export type JobCreateInput = z.infer<typeof JobCreateInputSchema>;

export const JobListInputSchema = z.object({
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().optional(),
  status: z.enum(['saved', 'researching', 'preparing', 'applied', 'closed']).optional(),
  /** Case-insensitive substring search over stored title/company
   * (issue #42 — search/filtering of STORED records; never live LinkedIn
   * search, which no API provides this integration). */
  query: z.string().min(1).max(120).optional(),
}).strict();
export type JobListInput = z.infer<typeof JobListInputSchema>;

export const JobGetInputSchema = z.object({ jobId: z.string().min(1).max(64) }).strict();

export const JobSetStatusInputSchema = z.object({
  jobId: z.string().min(1).max(64),
  status: z.enum(['saved', 'researching', 'preparing', 'applied', 'closed']),
}).strict();

export const JobAddNoteInputSchema = z.object({
  jobId: z.string().min(1).max(64),
  note: z.string().min(1).max(2000),
}).strict();

export const JobFollowUpInputSchema = z.object({
  jobId: z.string().min(1).max(64),
  followUpAt: z.string().max(32).nullable(),
}).strict();

export const JobDocAddInputSchema = z.object({
  jobId: z.string().min(1).max(64),
  kind: z.enum(['note', 'resume', 'cover-letter', 'checklist', 'reference', 'other']),
  label: z.string().min(1).max(200),
  content: z.string().max(20_000).optional(),
}).strict();

export const JobDocListInputSchema = z.object({ jobId: z.string().min(1).max(64) }).strict();

export const JobDocDeleteInputSchema = z.object({
  jobId: z.string().min(1).max(64),
  documentId: z.string().min(1).max(64),
}).strict();

export const JobDeleteInputSchema = z.object({ jobId: z.string().min(1).max(64) }).strict();

export const JobExportInputSchema = z.object({}).strict();

/** Application-prep checklist payload (structured guidance, not free text). */
export const JobChecklistInputSchema = z.object({ jobId: z.string().min(1).max(64) }).strict();

const APPLICATION_CHECKLIST: readonly { item: string; why: string }[] = [
  { item: 'Confirm the source posting details (title, company, location, requirements)', why: 'requirements drift between reposts; verify against the saved source URL' },
  { item: 'Tailor the resume to the posting keywords (resume document in this job)', why: 'recruiter-side keyword matching favors tailored documents' },
  { item: 'Draft the cover letter referencing one concrete accomplishment per requirement', why: 'requirement-mapped evidence reads stronger than generic letters' },
  { item: 'Prepare references with contact consent', why: 'unsolicited references create awkward contacts' },
  { item: 'Decide the submission channel (company site, official portal) and record it as a job note', why: 'this tooling does NOT submit applications — the user submits manually' },
  { item: 'Set a follow-up deadline after submission (job_follow_up)', why: 'tracked deadlines prevent silent stalled applications' },
];

// ---- tool specs ---- //

export const JOB_CREATE_TOOL_SPEC = {
  name: 'job_create',
  title: 'Save a job record',
  description: 'Saves a user-owned job record with source URL, provenance, and optional follow-up date. Deduplicated by source URL per user (duplicate saves are refused).',
  inputSchema: JobCreateInputSchema,
  policy: { requiredScopes: [], effects: 'write' as const, confirmation: 'none' as const, audit: true },
};

export const JOB_LIST_TOOL_SPEC = {
  name: 'job_list',
  title: 'List tracked jobs',
  description: 'Lists the user\'s job records (keyset pagination, optional status filter, optional case-insensitive title/company text search over STORED records — never live LinkedIn search, which no official API provides this integration). Empty pages are honest: no jobs yet returns an empty list.',
  inputSchema: JobListInputSchema,
  policy: { requiredScopes: [], effects: 'read' as const, confirmation: 'none' as const, audit: true },
};

export const JOB_GET_TOOL_SPEC = {
  name: 'job_get',
  title: 'Get one job record',
  description: 'Returns one job with notes, provenance and follow-up. Owner-scoped: other users\' job ids are not-found.',
  inputSchema: JobGetInputSchema,
  policy: { requiredScopes: [], effects: 'read' as const, confirmation: 'none' as const, audit: true },
};

export const JOB_SET_STATUS_TOOL_SPEC = {
  name: 'job_set_status',
  title: 'Move a job to the next stage',
  description: 'Sets the job status stage: saved, researching, preparing, applied, closed.',
  inputSchema: JobSetStatusInputSchema,
  policy: { requiredScopes: [], effects: 'write' as const, confirmation: 'none' as const, audit: true },
};

export const JOB_ADD_NOTE_TOOL_SPEC = {
  name: 'job_add_note',
  title: 'Append a job note',
  description: 'Appends a timestamped note to the job (append-only history).',
  inputSchema: JobAddNoteInputSchema,
  policy: { requiredScopes: [], effects: 'write' as const, confirmation: 'none' as const, audit: true },
};

export const JOB_FOLLOW_UP_TOOL_SPEC = {
  name: 'job_follow_up',
  title: 'Set the follow-up deadline',
  description: 'Sets (or clears) the job follow-up date (ISO). Tracked locally — no reminders are sent anywhere.',
  inputSchema: JobFollowUpInputSchema,
  policy: { requiredScopes: [], effects: 'write' as const, confirmation: 'none' as const, audit: true },
};

export const JOB_DOC_ADD_TOOL_SPEC = {
  name: 'job_document_add',
  title: 'Attach a prep document',
  description: 'Attaches a user-owned document to the job (note, resume, cover-letter, checklist, reference, other). Stored locally; never sent anywhere.',
  inputSchema: JobDocAddInputSchema,
  policy: { requiredScopes: [], effects: 'write' as const, confirmation: 'none' as const, audit: true },
};

export const JOB_DOC_LIST_TOOL_SPEC = {
  name: 'job_document_list',
  title: 'List job documents',
  description: 'Lists the job\'s prep documents.',
  inputSchema: JobDocListInputSchema,
  policy: { requiredScopes: [], effects: 'read' as const, confirmation: 'none' as const, audit: true },
};

export const JOB_DOC_DELETE_TOOL_SPEC = {
  name: 'job_document_delete',
  title: 'Delete a job document',
  description: 'Deletes one prep document from the job.',
  inputSchema: JobDocDeleteInputSchema,
  policy: { requiredScopes: [], effects: 'write' as const, confirmation: 'none' as const, audit: true },
};

export const JOB_DELETE_TOOL_SPEC = {
  name: 'job_delete',
  title: 'Delete a job record',
  description: 'Hard-deletes the job and its documents (owner-only).',
  inputSchema: JobDeleteInputSchema,
  policy: { requiredScopes: [], effects: 'write' as const, confirmation: 'none' as const, audit: true },
};

export const JOB_EXPORT_TOOL_SPEC = {
  name: 'job_export',
  title: 'Export all job records',
  description: 'Exports the user\'s jobs and documents as one JSON payload (portable backup — includes provenance).',
  inputSchema: JobExportInputSchema,
  policy: { requiredScopes: [], effects: 'read' as const, confirmation: 'none' as const, audit: true },
};

export const JOB_CHECKLIST_TOOL_SPEC = {
  name: 'job_application_checklist',
  title: 'Application preparation checklist',
  description: 'Returns a concrete preparation checklist for the job (documents, research, submission channel decision, follow-up). PREPARATION ONLY — no automated submission exists in this product.',
  inputSchema: JobChecklistInputSchema,
  policy: { requiredScopes: [], effects: 'read' as const, confirmation: 'none' as const, audit: true },
};

// ---- helpers ---- //

function ok(payload: object): ToolResult {
  return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }], isError: false };
}

function jobFail(err: unknown): ToolResult {
  if (err instanceof JobError) {
    return { content: [{ type: 'text' as const, text: JSON.stringify({ error: err.message, code: err.code }) }], isError: true };
  }
  const message = err instanceof Error ? err.message : 'job operation failed';
  return { content: [{ type: 'text' as const, text: JSON.stringify({ error: message, code: 'unexpected' }) }], isError: true };
}

function requireJobs(ctx: ToolContext): { store: import('../jobs/jobStore.js').SqlJobStore } | { error: ToolResult } {
  const store = ctx.jobs;
  if (store === undefined) {
    return { error: ok({
      error: 'job tracking requires a persistent database (DATABASE_URL); this runtime is in-memory',
      code: 'not-available',
    }) };
  }
  return { store };
}

// ---- tools ---- //

export async function jobCreateTool(ctx: ToolContext, input: JobCreateInput): Promise<ToolResult> {
  const r = requireJobs(ctx);
  if ('error' in r) return r.error;
  try {
    const job = await r.store.create({
      tenantId: ctx.tenant.tenantId,
      userId: ctx.tenant.userId,
      title: input.title,
      company: input.company,
      sourceUrl: input.sourceUrl,
      sourceProvider: input.sourceProvider,
      provenance: input.provenance,
      followUpAt: input.followUpAt,
    }, new Date().toISOString());
    return ok({ job });
  } catch (err) {
    return jobFail(err);
  }
}

export async function jobListTool(ctx: ToolContext, input: JobListInput): Promise<ToolResult> {
  const r = requireJobs(ctx);
  if ('error' in r) return r.error;
  try {
    const filter: {
      limit?: number;
      cursor?: string;
      status?: import('../jobs/jobStore.js').JobStatus;
      query?: string;
    } = {};
    if (input.limit !== undefined) filter.limit = input.limit;
    if (input.cursor !== undefined) filter.cursor = input.cursor;
    if (input.status !== undefined) filter.status = input.status;
    if (input.query !== undefined) filter.query = input.query;
    const page = await r.store.list(ctx.tenant.tenantId, ctx.tenant.userId, filter);
    return ok({
      jobs: page.jobs,
      nextCursor: page.nextCursor,
      ...(input.query !== undefined ? { searchScope: 'stored records only (title/company); not live LinkedIn search' } : {}),
    });
  } catch (err) {
    return jobFail(err);
  }
}

export async function jobGetTool(ctx: ToolContext, input: z.infer<typeof JobGetInputSchema>): Promise<ToolResult> {
  const r = requireJobs(ctx);
  if ('error' in r) return r.error;
  try {
    const job = await r.store.get(ctx.tenant.tenantId, ctx.tenant.userId, input.jobId);
    if (job === null) return jobFail(new JobError('Job not found.', 'not-found'));
    return ok({ job });
  } catch (err) {
    return jobFail(err);
  }
}

export async function jobSetStatusTool(ctx: ToolContext, input: z.infer<typeof JobSetStatusInputSchema>): Promise<ToolResult> {
  const r = requireJobs(ctx);
  if ('error' in r) return r.error;
  try {
    const job = await r.store.setStatus(ctx.tenant.tenantId, ctx.tenant.userId, input.jobId, input.status, new Date().toISOString());
    return ok({ job });
  } catch (err) {
    return jobFail(err);
  }
}

export async function jobAddNoteTool(ctx: ToolContext, input: z.infer<typeof JobAddNoteInputSchema>): Promise<ToolResult> {
  const r = requireJobs(ctx);
  if ('error' in r) return r.error;
  try {
    const job = await r.store.addNote(ctx.tenant.tenantId, ctx.tenant.userId, input.jobId, input.note, new Date().toISOString());
    return ok({ job });
  } catch (err) {
    return jobFail(err);
  }
}

export async function jobFollowUpTool(ctx: ToolContext, input: z.infer<typeof JobFollowUpInputSchema>): Promise<ToolResult> {
  const r = requireJobs(ctx);
  if ('error' in r) return r.error;
  try {
    const job = await r.store.setFollowUp(ctx.tenant.tenantId, ctx.tenant.userId, input.jobId, input.followUpAt, new Date().toISOString());
    return ok({ job });
  } catch (err) {
    return jobFail(err);
  }
}

export async function jobDocumentAddTool(ctx: ToolContext, input: z.infer<typeof JobDocAddInputSchema>): Promise<ToolResult> {
  const r = requireJobs(ctx);
  if ('error' in r) return r.error;
  try {
    const doc = await r.store.addDocument(
      ctx.tenant.tenantId, ctx.tenant.userId, input.jobId,
      { kind: input.kind, label: input.label, content: input.content },
      new Date().toISOString(),
    );
    return ok({ document: doc });
  } catch (err) {
    return jobFail(err);
  }
}

export async function jobDocumentListTool(ctx: ToolContext, input: z.infer<typeof JobDocListInputSchema>): Promise<ToolResult> {
  const r = requireJobs(ctx);
  if ('error' in r) return r.error;
  try {
    const documents = await r.store.listDocuments(ctx.tenant.tenantId, ctx.tenant.userId, input.jobId);
    return ok({ documents });
  } catch (err) {
    return jobFail(err);
  }
}

export async function jobDocumentDeleteTool(ctx: ToolContext, input: z.infer<typeof JobDocDeleteInputSchema>): Promise<ToolResult> {
  const r = requireJobs(ctx);
  if ('error' in r) return r.error;
  try {
    const deleted = await r.store.deleteDocument(ctx.tenant.tenantId, ctx.tenant.userId, input.jobId, input.documentId);
    if (!deleted) return jobFail(new JobError('Document not found.', 'not-found'));
    return ok({ deleted: true });
  } catch (err) {
    return jobFail(err);
  }
}

export async function jobDeleteTool(ctx: ToolContext, input: z.infer<typeof JobDeleteInputSchema>): Promise<ToolResult> {
  const r = requireJobs(ctx);
  if ('error' in r) return r.error;
  try {
    const deleted = await r.store.delete(ctx.tenant.tenantId, ctx.tenant.userId, input.jobId);
    if (!deleted) return jobFail(new JobError('Job not found.', 'not-found'));
    return ok({ deleted: true });
  } catch (err) {
    return jobFail(err);
  }
}

export async function jobExportTool(ctx: ToolContext): Promise<ToolResult> {
  const r = requireJobs(ctx);
  if ('error' in r) return r.error;
  try {
    const data = await r.store.exportAll(ctx.tenant.tenantId, ctx.tenant.userId);
    return ok({ exportedAt: new Date().toISOString(), ...data });
  } catch (err) {
    return jobFail(err);
  }
}

export async function jobChecklistTool(ctx: ToolContext, input: z.infer<typeof JobChecklistInputSchema>): Promise<ToolResult> {
  const r = requireJobs(ctx);
  if ('error' in r) return r.error;
  try {
    const job = await r.store.get(ctx.tenant.tenantId, ctx.tenant.userId, input.jobId);
    if (job === null) return jobFail(new JobError('Job not found.', 'not-found'));
    const documents = await r.store.listDocuments(ctx.tenant.tenantId, ctx.tenant.userId, input.jobId);
    return ok({
      jobId: job.id,
      title: job.title,
      status: job.status,
      checklist: APPLICATION_CHECKLIST,
      documentsPresent: documents.map((d) => ({ kind: d.kind, label: d.label })),
      followUpAt: job.followUpAt,
      handoff:
        'This product prepares applications only. It does NOT submit anything to LinkedIn or any employer site: complete the checklist, finalize your documents, submit manually through your chosen official channel, then record the outcome with job_set_status.',
    });
  } catch (err) {
    return jobFail(err);
  }
}
