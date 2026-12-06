/** LinkedIn video upload and confirmed member-post tools. */
import { z } from 'zod';
import type { ToolContext } from './toolContext.js';
import type { ToolResult } from './connectionTools.js';
import { reportPostText } from './postValidation.js';
import { VIDEO_MAX_BYTES, VIDEO_MIN_BYTES, VIDEO_URN_PATTERN, VIDEO_READINESS_MAX_POLLS, VIDEO_READINESS_POLL_MS, VIDEO_READINESS_TOTAL_TIMEOUT_MS, VideoUploadInputSchema, type VideoStatus } from '../auth/linkedin/realVideosProvider.js';
import { ProviderError } from '../auth/linkedin/provider.js';
import { validateBase64Encoding, validateBase64PayloadLength } from '../auth/linkedin/mediaProvider.js';
import { PostOperationStore, fingerprintPostText } from '../auth/linkedin/postOperationStore.js';
import type { ToolPolicy } from '../policy/toolPolicy.js';

export const VIDEO_UPLOAD_POLICY: ToolPolicy = { requiredScopes: ['w_member_social'], effects: 'write', confirmation: 'confirmation-required', audit: true };
export const VIDEO_PUBLISH_POLICY: ToolPolicy = { requiredScopes: ['w_member_social'], effects: 'write', confirmation: 'confirmation-required', audit: true };

export const UPLOAD_VIDEO_TOOL_SPEC = {
  name: 'linkedin_upload_video',
  title: 'Upload an MP4 video for a LinkedIn post',
  description: 'Uploads an MP4 through LinkedIn Videos API multipart lifecycle (initialize, bounded 4 MiB parts, finalize, readiness). Requires confirm=true, LINKEDIN_VIDEOS_ENABLED and w_member_social. Owner is derived from the authenticated member. Source limit 75 KiB–10 MiB to keep base64 requests within the default MCP HTTP body cap. Signed upload URLs are never returned.',
  inputSchema: VideoUploadInputSchema,
  policy: VIDEO_UPLOAD_POLICY,
} as const;

export const PUBLISH_WITH_VIDEO_TOOL_SPEC = {
  name: 'linkedin_publish_post_with_video',
  title: 'Publish a LinkedIn post with a video',
  description: 'Publishes an uploaded AVAILABLE video as a member post. Requires title and confirm=true, w_member_social, video feature gate, duplicate protection and daily publish budget.',
  inputSchema: z.object({
    text: z.string().min(1).max(3000),
    videoUrn: z.string().regex(VIDEO_URN_PATTERN),
    title: z.string().trim().min(1).max(200),
    confirm: z.literal(true),
  }).strict(),
  policy: VIDEO_PUBLISH_POLICY,
} as const;

const ok = (payload: Record<string, unknown>): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload, isError: false });
const fail = (message: string, code: string): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify({ error: message, code }) }], isError: true });

function videoGate(ctx: ToolContext): ToolResult | undefined {
  if (!ctx.config.LINKEDIN_VIDEOS_ENABLED) return fail('Video publishing is disabled on this deployment.', 'not-available');
  if (ctx.config.OAUTH_PROVIDER !== 'linkedin' || ctx.videosProvider === undefined) return fail('A real LinkedIn Videos API provider is not configured.', 'not-available');
  return undefined;
}

function isMp4(data: Uint8Array): boolean {
  return data.length >= 12 && new TextDecoder().decode(data.slice(4, 8)) === 'ftyp';
}

async function waitForReady(provider: NonNullable<ToolContext['videosProvider']>, accessToken: string, videoUrn: string): Promise<{ status: VideoStatus; timedOut: boolean }> {
  let status: VideoStatus = 'WAITING_UPLOAD';
  const deadline = Date.now() + VIDEO_READINESS_TOTAL_TIMEOUT_MS;
  for (let attempt = 0; attempt < VIDEO_READINESS_MAX_POLLS; attempt += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return { status, timedOut: true };
    status = await provider.status({ accessToken, videoUrn, timeoutMs: remainingMs });
    if (status === 'AVAILABLE' || status === 'PROCESSING_FAILED' || status === 'UNAVAILABLE') return { status, timedOut: false };
    const waitMs = Math.min(VIDEO_READINESS_POLL_MS, deadline - Date.now());
    if (waitMs <= 0) return { status, timedOut: true };
    await new Promise<void>(resolve => setTimeout(resolve, waitMs));
  }
  return { status, timedOut: true };
}

export async function uploadVideoTool(ctx: ToolContext, input: z.infer<typeof VideoUploadInputSchema>): Promise<ToolResult> {
  const confirmed: unknown = input.confirm;
  if (confirmed !== true) return fail('confirm=true is required before uploading a video asset to LinkedIn.', 'confirmation-required');
  const gate = videoGate(ctx);
  if (gate !== undefined) return gate;
  const provider = ctx.videosProvider;
  if (provider === undefined) return fail('Videos provider missing.', 'not-available');
  if (input.sizeBytes < VIDEO_MIN_BYTES || input.sizeBytes > VIDEO_MAX_BYTES) return fail('Video size is outside the configured safe range.', 'validation');
  const tokens = await ctx.vault.get(ctx.tenant);
  if (tokens === undefined) return fail('No LinkedIn account is connected.', 'not-connected');
  if (tokens.expiresAt <= ctx.now()) return fail('LinkedIn connection expired; reconnect.', 'expired');
  if (!tokens.scopes.includes('w_member_social')) return fail('w_member_social scope is required.', 'scope-missing');
  if (tokens.memberSub === undefined || tokens.memberSub === 'pending') return fail('Connected member identity is unresolved; fetch the profile first.', 'identity-unresolved');
  const encodedLength = validateBase64PayloadLength(input.dataBase64.length, VIDEO_MAX_BYTES);
  if (!encodedLength.ok || !validateBase64Encoding(input.dataBase64)) {
    return fail('Encoded video payload is invalid or exceeds the configured size limit.', 'validation');
  }
  let data: Buffer;
  try {
    data = Buffer.from(input.dataBase64, 'base64');
    if (data.length !== input.sizeBytes || data.toString('base64').replace(/=+$/, '') !== input.dataBase64.replace(/=+$/, '') || !isMp4(data)) return fail('Video bytes, declared size or MP4 container signature do not match.', 'validation');
  } catch { return fail('Invalid base64 video payload.', 'validation'); }
  try {
    const init = await provider.initialize({ accessToken: tokens.accessToken, memberSub: tokens.memberSub, sizeBytes: data.length });
    if (init.uploadUrlsExpireAt <= ctx.now()) return fail('LinkedIn video upload URLs expired before transfer; request a new upload.', 'upload-expired');
    const uploadedPartIds = await provider.uploadParts({ instructions: init.instructions, data: new Uint8Array(data), uploadUrlsExpireAt: init.uploadUrlsExpireAt });
    await provider.finalize({ accessToken: tokens.accessToken, videoUrn: init.videoUrn, uploadToken: init.uploadToken, uploadedPartIds });
    const readiness = await waitForReady(provider, tokens.accessToken, init.videoUrn);
    if (readiness.status !== 'AVAILABLE') return fail(`LinkedIn video is not ready (status: ${readiness.status}).`, readiness.timedOut ? 'readiness-timeout' : 'video-not-ready');
    return ok({ uploaded: true, videoUrn: init.videoUrn, title: input.title, status: 'AVAILABLE' });
  } catch (err) {
    if (err instanceof ProviderError) return fail(err.message, ['timeout', 'network', 'http-status'].includes(err.code) ? 'ambiguous' : err.code);
    return fail(err instanceof Error ? err.message : 'Video upload failed.', 'provider-error');
  }
}

export async function publishWithVideoTool(ctx: ToolContext, input: z.infer<typeof PUBLISH_WITH_VIDEO_TOOL_SPEC.inputSchema>): Promise<ToolResult> {
  const gate = videoGate(ctx);
  if (gate !== undefined) return gate;
  const provider = ctx.videosProvider;
  if (provider === undefined) return fail('Videos provider missing.', 'not-available');
  const report = reportPostText(input.text);
  if (!report.valid) return fail(`Post text failed validation: ${report.problems.map(p => p.message).join('; ')}`, 'validation');
  const tokens = await ctx.vault.get(ctx.tenant);
  if (tokens === undefined) return fail('No LinkedIn account is connected.', 'not-connected');
  if (tokens.expiresAt <= ctx.now()) return fail('LinkedIn connection expired; reconnect.', 'expired');
  if (!tokens.scopes.includes('w_member_social')) return fail('w_member_social scope is required.', 'scope-missing');
  if (tokens.memberSub === undefined || tokens.memberSub === 'pending') return fail('Connected member identity is unresolved.', 'identity-unresolved');
  const operationText = `${input.text}\u0000video:${input.videoUrn}:title:${input.title}`;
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
    const status = await provider.status({ accessToken: tokens.accessToken, videoUrn: input.videoUrn });
    if (status !== 'AVAILABLE') {
      await ctx.postOps.exit(ctx.tenant.tenantId, operationHash, 'failure');
      return fail(`Video is not AVAILABLE (status: ${status}).`, 'video-not-ready');
    }
    const publisher = ctx.provider as { publishPostWithVideo?: (i: { accessToken: string; memberSub: string; text: string; videoUrn: string; title: string }) => Promise<{ confirmed: boolean; postUrn?: string; ambiguous: boolean }> };
    if (typeof publisher.publishPostWithVideo !== 'function') {
      await ctx.postOps.exit(ctx.tenant.tenantId, operationHash, 'failure');
      return fail('The configured LinkedIn provider does not support video publishing.', 'not-available');
    }
    writeAttempted = true;
    const result = await publisher.publishPostWithVideo({ accessToken: tokens.accessToken, memberSub: tokens.memberSub, text: input.text, videoUrn: input.videoUrn, title: input.title });
    if (result.confirmed) {
      await ctx.postOps.exit(ctx.tenant.tenantId, operationHash, 'success', result.postUrn);
      return ok({ published: true, postUrn: result.postUrn, videoUrn: input.videoUrn });
    }
    await ctx.postOps.exit(ctx.tenant.tenantId, operationHash, result.ambiguous ? 'ambiguous' : 'failure');
    return result.ambiguous ? ok({ published: false, code: 'ambiguous', message: 'Outcome unknown. Do not retry blindly.' }) : fail('LinkedIn refused the video post.', 'write-rejected');
  } catch (err) {
    await Promise.resolve(ctx.postOps.exit(ctx.tenant.tenantId, operationHash, writeAttempted ? 'ambiguous' : 'failure')).catch(() => undefined);
    if (err instanceof ProviderError) return fail(err.message, ['timeout', 'network', 'http-status'].includes(err.code) ? 'ambiguous' : err.code);
    return fail(err instanceof Error ? err.message : 'Video publishing failed.', 'provider-error');
  }
}
