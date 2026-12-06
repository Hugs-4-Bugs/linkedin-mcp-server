/** LinkedIn document upload and publishing tools. */
import { z } from 'zod';
import type { ToolContext } from './toolContext.js';
import type { ToolResult } from './connectionTools.js';
import { reportPostText } from './postValidation.js';
import { DocumentUploadInputSchema, DOCUMENT_MAX_BYTES, DOCUMENT_URN_PATTERN, DOCUMENT_READINESS_MAX_POLLS, DOCUMENT_READINESS_POLL_MS, DOCUMENT_READINESS_TOTAL_TIMEOUT_MS, type DocumentStatus } from '../auth/linkedin/documentsProvider.js';
import { ProviderError } from '../auth/linkedin/provider.js';
import { validateBase64Encoding, validateBase64PayloadLength } from '../auth/linkedin/mediaProvider.js';
import { PostOperationStore, fingerprintPostText } from '../auth/linkedin/postOperationStore.js';
import type { ToolPolicy } from '../policy/toolPolicy.js';

export const DOCUMENT_UPLOAD_POLICY: ToolPolicy = { requiredScopes: ['w_member_social'], effects: 'write', confirmation: 'confirmation-required', audit: true };
export const DOCUMENT_PUBLISH_POLICY: ToolPolicy = { requiredScopes: ['w_member_social'], effects: 'write', confirmation: 'confirmation-required', audit: true };

export const UPLOAD_DOCUMENT_TOOL_SPEC = {
  name: 'linkedin_upload_document',
  title: 'Upload a document for a LinkedIn post',
  description: 'Uploads a PDF, DOC, DOCX, PPT or PPTX through LinkedIn Documents API. Requires confirm=true, LINKEDIN_DOCUMENTS_ENABLED and w_member_social. Owner is derived from the authenticated connection. Returns a document URN only after LinkedIn reports AVAILABLE; signed upload URLs are never returned.',
  inputSchema: DocumentUploadInputSchema,
  policy: DOCUMENT_UPLOAD_POLICY,
} as const;

export const PUBLISH_WITH_DOCUMENT_TOOL_SPEC = {
  name: 'linkedin_publish_post_with_document',
  title: 'Publish a LinkedIn post with a document',
  description: 'Publishes an uploaded AVAILABLE document as a member post. Requires title, explicit confirm=true, w_member_social, document feature gate, duplicate protection and daily publish budget.',
  inputSchema: z.object({
    text: z.string().min(1).max(3000),
    documentUrn: z.string().regex(DOCUMENT_URN_PATTERN),
    title: z.string().trim().min(1).max(200),
    confirm: z.literal(true),
  }).strict(),
  policy: DOCUMENT_PUBLISH_POLICY,
} as const;

const ok = (payload: Record<string, unknown>): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload, isError: false });
const fail = (message: string, code: string): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify({ error: message, code }) }], isError: true });

function documentGate(ctx: ToolContext): ToolResult | undefined {
  if (!ctx.config.LINKEDIN_DOCUMENTS_ENABLED) return fail('Document publishing is disabled on this deployment.', 'not-available');
  if (ctx.config.OAUTH_PROVIDER !== 'linkedin' || ctx.documentsProvider === undefined) return fail('A real LinkedIn Documents API provider is not configured.', 'not-available');
  return undefined;
}

function titleMatchesMime(title: string, mime: string): boolean {
  const extension = title.toLowerCase().split('.').pop() ?? '';
  const expected: Record<string, string> = {
    'application/pdf': 'pdf',
    'application/msword': 'doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.ms-powerpoint': 'ppt',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  };
  return extension === expected[mime];
}

function validFile(data: Uint8Array, mime: string): boolean {
  if (mime === 'application/pdf') return data.length >= 5 && new TextDecoder().decode(data.slice(0, 5)) === '%PDF-';
  if (mime === 'application/msword' || mime === 'application/vnd.ms-powerpoint') return data.length >= 8 && data[0] === 0xd0 && data[1] === 0xcf && data[2] === 0x11 && data[3] === 0xe0;
  if (mime.includes('officedocument')) return data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04;
  return false;
}

async function waitForReady(provider: NonNullable<ToolContext['documentsProvider']>, accessToken: string, documentUrn: string): Promise<{ status: DocumentStatus; timedOut: boolean }> {
  let status: DocumentStatus = 'WAITING_UPLOAD';
  const deadline = Date.now() + DOCUMENT_READINESS_TOTAL_TIMEOUT_MS;
  for (let attempt = 0; attempt < DOCUMENT_READINESS_MAX_POLLS; attempt += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return { status, timedOut: true };
    status = await provider.status({ accessToken, documentUrn, timeoutMs: remainingMs });
    if (status === 'AVAILABLE' || status === 'PROCESSING_FAILED' || status === 'UNAVAILABLE') return { status, timedOut: false };
    const waitMs = Math.min(DOCUMENT_READINESS_POLL_MS, deadline - Date.now());
    if (waitMs <= 0) return { status, timedOut: true };
    await new Promise<void>(resolve => setTimeout(resolve, waitMs));
  }
  return { status, timedOut: true };
}

export async function uploadDocumentTool(ctx: ToolContext, input: z.infer<typeof DocumentUploadInputSchema>): Promise<ToolResult> {
  const confirmed: unknown = input.confirm;
  if (confirmed !== true) return fail('confirm=true is required before uploading a document asset to LinkedIn.', 'confirmation-required');
  const gate = documentGate(ctx);
  if (gate !== undefined) return gate;
  const provider = ctx.documentsProvider;
  if (provider === undefined) return fail('Documents provider missing.', 'not-available');
  if (input.sizeBytes > DOCUMENT_MAX_BYTES) return fail('Document exceeds the configured size limit.', 'validation');
  if (!titleMatchesMime(input.title, input.mimeType)) return fail('File extension does not match the declared MIME type.', 'validation');
  const tokens = await ctx.vault.get(ctx.tenant);
  if (tokens === undefined) return fail('No LinkedIn account is connected.', 'not-connected');
  if (tokens.expiresAt <= ctx.now()) return fail('LinkedIn connection expired; reconnect.', 'expired');
  if (!tokens.scopes.includes('w_member_social')) return fail('w_member_social scope is required.', 'scope-missing');
  if (tokens.memberSub === undefined || tokens.memberSub === 'pending') return fail('Connected member identity is unresolved; fetch the profile first.', 'identity-unresolved');
  const encodedLength = validateBase64PayloadLength(input.dataBase64.length, DOCUMENT_MAX_BYTES);
  if (!encodedLength.ok || !validateBase64Encoding(input.dataBase64)) {
    return fail('Encoded document payload is invalid or exceeds the configured size limit.', 'validation');
  }
  let data: Buffer;
  try {
    data = Buffer.from(input.dataBase64, 'base64');
    if (data.length !== input.sizeBytes || data.toString('base64').replace(/=+$/, '') !== input.dataBase64.replace(/=+$/, '') || !validFile(data, input.mimeType)) {
      return fail('File bytes, declared size, MIME type or file signature do not match.', 'validation');
    }
  } catch { return fail('Invalid base64 document payload.', 'validation'); }
  try {
    const init = await provider.initialize({ accessToken: tokens.accessToken, memberSub: tokens.memberSub, mimeType: input.mimeType });
    if (init.uploadUrlExpiresAt <= ctx.now()) return fail('LinkedIn document upload URL expired before transfer; request a new upload.', 'upload-expired');
    await provider.transfer({ accessToken: tokens.accessToken, uploadUrl: init.uploadUrl, uploadUrlExpiresAt: init.uploadUrlExpiresAt, data: new Uint8Array(data), mimeType: input.mimeType });
    const readiness = await waitForReady(provider, tokens.accessToken, init.documentUrn);
    if (readiness.status !== 'AVAILABLE') return fail(`LinkedIn document is not ready (status: ${readiness.status}).`, readiness.timedOut ? 'readiness-timeout' : 'document-not-ready');
    return ok({ uploaded: true, documentUrn: init.documentUrn, title: input.title, status: 'AVAILABLE' });
  } catch (err) {
    if (err instanceof ProviderError) return fail(err.message, ['timeout', 'network', 'http-status'].includes(err.code) ? 'ambiguous' : err.code);
    return fail(err instanceof Error ? err.message : 'Document upload failed.', 'provider-error');
  }
}

export async function publishWithDocumentTool(ctx: ToolContext, input: z.infer<typeof PUBLISH_WITH_DOCUMENT_TOOL_SPEC.inputSchema>): Promise<ToolResult> {
  const gate = documentGate(ctx);
  if (gate !== undefined) return gate;
  const provider = ctx.documentsProvider;
  if (provider === undefined) return fail('Documents provider missing.', 'not-available');
  const report = reportPostText(input.text);
  if (!report.valid) return fail(`Post text failed validation: ${report.problems.map(p => p.message).join('; ')}`, 'validation');
  const tokens = await ctx.vault.get(ctx.tenant);
  if (tokens === undefined) return fail('No LinkedIn account is connected.', 'not-connected');
  if (tokens.expiresAt <= ctx.now()) return fail('LinkedIn connection expired; reconnect.', 'expired');
  if (!tokens.scopes.includes('w_member_social')) return fail('w_member_social scope is required.', 'scope-missing');
  if (tokens.memberSub === undefined || tokens.memberSub === 'pending') return fail('Connected member identity is unresolved.', 'identity-unresolved');
  const operationText = `${input.text}\u0000document:${input.documentUrn}:title:${input.title}`;
  let operationHash: string;
  try {
    operationHash = ctx.postOps instanceof PostOperationStore ? fingerprintPostText(operationText) : await ctx.postOps.enter(ctx.tenant.tenantId, operationText);
    if (ctx.postOps instanceof PostOperationStore) ctx.postOps.enter(ctx.tenant.tenantId, operationHash);
  } catch { return fail('Refused as duplicate or already in progress.', 'duplicate'); }
  const budgetAllowed = ctx.publishBudgetSql !== undefined ? await ctx.publishBudgetSql.take(ctx.tenant.tenantId) : ctx.publishBudget.take();
  if (!budgetAllowed) {
    await ctx.postOps.exit(ctx.tenant.tenantId, operationHash, 'failure');
    return fail('Daily publication budget exhausted.', 'rate-limited');
  }
  let writeAttempted = false;
  try {
    const status = await provider.status({ accessToken: tokens.accessToken, documentUrn: input.documentUrn });
    if (status !== 'AVAILABLE') {
      await ctx.postOps.exit(ctx.tenant.tenantId, operationHash, 'failure');
      return fail(`Document is not AVAILABLE (status: ${status}).`, 'document-not-ready');
    }
    const publisher = ctx.provider as { publishPostWithDocument?: (i: { accessToken: string; memberSub: string; text: string; documentUrn: string; title: string }) => Promise<{ confirmed: boolean; postUrn?: string; ambiguous: boolean }> };
    if (typeof publisher.publishPostWithDocument !== 'function') {
      await ctx.postOps.exit(ctx.tenant.tenantId, operationHash, 'failure');
      return fail('The configured LinkedIn provider does not support document publishing.', 'not-available');
    }
    writeAttempted = true;
    const result = await publisher.publishPostWithDocument({ accessToken: tokens.accessToken, memberSub: tokens.memberSub, text: input.text, documentUrn: input.documentUrn, title: input.title });
    if (result.confirmed) {
      await ctx.postOps.exit(ctx.tenant.tenantId, operationHash, 'success', result.postUrn);
      return ok({ published: true, postUrn: result.postUrn, documentUrn: input.documentUrn });
    }
    await ctx.postOps.exit(ctx.tenant.tenantId, operationHash, result.ambiguous ? 'ambiguous' : 'failure');
    return result.ambiguous ? ok({ published: false, code: 'ambiguous', message: 'Outcome unknown. Do not retry blindly.' }) : fail('LinkedIn refused the document post.', 'write-rejected');
  } catch (err) {
    await Promise.resolve(ctx.postOps.exit(ctx.tenant.tenantId, operationHash, writeAttempted ? 'ambiguous' : 'failure')).catch(() => undefined);
    if (err instanceof ProviderError) return fail(err.message, ['timeout', 'network', 'http-status'].includes(err.code) ? 'ambiguous' : err.code);
    return fail(err instanceof Error ? err.message : 'Document publishing failed.', 'provider-error');
  }
}
