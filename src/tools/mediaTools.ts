/**
 * Media tools (issue #40 / Batch 2).
 *
 * Capability-gated: media upload runs ONLY when the deployment has media
 * configured (LINKEDIN_MEDIA_ENABLED) AND the account holds
 * w_member_social. Otherwise the tools fail closed with not-available —
 * never attempting calls that would be rejected.
 *
 * Lifecycle safety:
 *  - upload: initialize (server-derived owner) → transfer (bytes) →
 *    readiness poll (bounded) → returns the image URN ONLY when
 *    AVAILABLE. Ambiguous transfers surface as ambiguous, never success.
 *  - publishing with media: the existing publish contract is preserved
 *    (confirm gate, duplicate window, budget, ledger, no auto-retry);
 *    the payload gains content.media{id, altText} per the documented
 *    shape. Text-only publishing is untouched.
 */
import { z } from 'zod';
import type { ToolContext } from './toolContext.js';
import type { ToolResult } from './connectionTools.js';
import { reportPostText } from './postValidation.js';
import {
  validateMediaInput,
  validateEncodedLength,
  validateBase64Encoding,
  validateImageBytes,
  MEDIA_MAX_BASE64_LENGTH,
  MEDIA_READINESS_MAX_POLLS,
  MEDIA_READINESS_POLL_MS,
  MEDIA_READINESS_TOTAL_TIMEOUT_MS,
  isValidImageUrn,
} from '../auth/linkedin/mediaProvider.js';
import { ProviderError } from '../auth/linkedin/provider.js';
import { PostOperationStore, fingerprintPostText } from '../auth/linkedin/postOperationStore.js';
import type { ToolPolicy } from '../policy/toolPolicy.js';

// ---- schemas ---- //

export const UploadMediaInputSchema = z.object({
  kind: z.literal('image'),
  confirm: z.literal(true),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/gif']),
  /** Size declared up front: the tool refuses before ANY provider call if invalid. */
  sizeBytes: z.number().int().min(1),
  /** Image bytes, base64-encoded (MCP schemas are JSON-representable —
   * raw binary is NOT expressible in JSON Schema). Decoded and length-
   * checked against sizeBytes before any provider interaction. */
  dataBase64: z.string().min(4).max(MEDIA_MAX_BASE64_LENGTH),
}).strict();
export type UploadMediaInput = z.infer<typeof UploadMediaInputSchema>;

export const PublishWithMediaInputSchema = z.object({
  text: z.string().min(1).max(3000),
  mediaUrn: z.string().regex(/^urn:li:image:[A-Za-z0-9_-]+$/),
  altText: z.string().max(4086).optional(),
  confirm: z.boolean(),
});
export type PublishWithMediaInput = z.infer<typeof PublishWithMediaInputSchema>;

// ---- policies ---- //

export const MEDIA_UPLOAD_POLICY: ToolPolicy = {
  requiredScopes: ['w_member_social'],
  effects: 'write',
  confirmation: 'confirmation-required',
  audit: true,
};

export const MEDIA_PUBLISH_POLICY: ToolPolicy = {
  requiredScopes: ['w_member_social'],
  effects: 'write',
  confirmation: 'confirmation-required',
  audit: true,
};

export const UPLOAD_MEDIA_TOOL_SPEC = {
  name: 'linkedin_upload_media',
  title: 'Upload an image for posting (official Images API)',
  description:
    'Uploads an image through LinkedIn\u2019s official Images API lifecycle (initializeUpload \u2192 binary transfer \u2192 readiness). Returns the image URN only after LinkedIn reports the asset AVAILABLE. Requires confirm=true and w_member_social. JPG/PNG/GIF up to 20 MiB. The upload URL is obtained from LinkedIn only — never accepted from callers.',
  inputSchema: UploadMediaInputSchema,
  policy: MEDIA_UPLOAD_POLICY,
} as const;

export const PUBLISH_WITH_MEDIA_TOOL_SPEC = {
  name: 'linkedin_publish_post_with_media',
  title: 'Publish a post with an uploaded image',
  description:
    'Publishes a post whose content references a previously uploaded (AVAILABLE) image URN, per the documented Posts API content.media shape. Requires confirm=true like all publishing; the duplicate window, daily budget, operation ledger and no-auto-retry guarantees apply identically to text publishing. Text-only publishing remains available via linkedin_publish_post.',
  inputSchema: PublishWithMediaInputSchema,
  policy: MEDIA_PUBLISH_POLICY,
} as const;

// ---- helpers ---- //

function ok(payload: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: false,
  };
}

function fail(message: string, code: string): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: message, code }) }],
    isError: true,
  };
}

function failWithDetails(message: string, code: string, details: Record<string, unknown>): ToolResult {
  const payload = { error: message, code, ...details };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
  };
}

/** Media capability is fail-closed: config + scope must BOTH hold. */
function mediaGate(ctx: ToolContext): ToolResult | undefined {
  if (!ctx.config.LINKEDIN_MEDIA_ENABLED) {
    return fail(
      'Media publishing is not enabled on this deployment (LINKEDIN_MEDIA_ENABLED). Capability is reported honestly as unavailable.',
      'not-available',
    );
  }
  if (ctx.mediaProvider === undefined) {
    return fail('Media provider is not configured on this deployment.', 'not-available');
  }
  return undefined;
}

function providerErrorResult(err: ProviderError): ToolResult {
  // Truthful outcome taxonomy: definite refusals are failures; ambiguous
  // (timeout/5xx) are ambiguous — never guessed success.
  if (err.code === 'timeout' || err.code === 'http-status' || err.code === 'network') {
    return ok({
      error: err.message,
      code: 'ambiguous',
      detail: 'The upload outcome could not be determined. Do NOT blindly retry with the same bytes; the asset may exist.',
    });
  }
  return fail(err.message, err.code);
}

// ---- upload tool ---- //

export async function uploadMediaTool(
  ctx: ToolContext,
  input: UploadMediaInput,
): Promise<ToolResult> {
  const confirmed: unknown = input.confirm;
  if (confirmed !== true) return fail('confirm=true is required before uploading an image asset to LinkedIn.', 'confirmation-required');
  const gate = mediaGate(ctx);
  if (gate !== undefined || ctx.mediaProvider === undefined) return gate ?? fail('Media provider missing.', 'not-available');
  const provider = ctx.mediaProvider;

  // Validate BEFORE any provider interaction AND BEFORE decode/allocation
  // (#44 §5.1): mime + declared size + ENCODED length gate first, so an
  // oversized payload is refused without ever being materialized.
  const v = validateMediaInput(input.mimeType, input.sizeBytes);
  if (!v.ok) return fail(v.reason, 'validation');
  const enc = validateEncodedLength(input.dataBase64.length);
  if (!enc.ok) return fail(enc.reason, 'validation');
  if (!validateBase64Encoding(input.dataBase64)) {
    return fail('dataBase64 must be canonical standard base64.', 'validation');
  }
  let data: Uint8Array;
  try {
    const buf = Buffer.from(input.dataBase64, 'base64');
    if (buf.byteLength === 0) throw new Error('empty payload');
    if (buf.toString('base64').replace(/=+$/, '') !== input.dataBase64.replace(/=+$/, '')) {
      throw new Error('non-canonical base64');
    }
    data = new Uint8Array(buf);
  } catch {
    return fail('dataBase64 is not valid base64-encoded image bytes.', 'validation');
  }
  if (data.byteLength !== input.sizeBytes) {
    return fail(
      `Declared size ${String(input.sizeBytes)} does not match received ${String(data.byteLength)} bytes.`,
      'validation',
    );
  }
  const imageCheck = validateImageBytes(data, input.mimeType);
  if (!imageCheck.ok) return fail(imageCheck.reason, 'validation');

  // Connection + scope gate (identical discipline to text publishing).
  const tokens = await ctx.vault.get(ctx.tenant);
  if (tokens === undefined) return fail('No LinkedIn account is connected.', 'not-connected');
  if (tokens.expiresAt <= ctx.now()) return fail('LinkedIn connection expired; reconnect.', 'expired');
  if (!tokens.scopes.includes('w_member_social')) {
    return fail('w_member_social scope is required for media upload.', 'scope-missing');
  }
  const accessToken = tokens.accessToken;
  if (tokens.memberSub === undefined || tokens.memberSub === 'pending') {
    return fail(
      'Connected account identity is not resolved yet (memberSub pending); call linkedin_get_my_profile once to resolve it, then retry.',
      'identity-pending',
    );
  }
  const memberSub = tokens.memberSub;

  try {
    // 1. initialize (owner derived server-side from the token's memberSub).
    const init = await provider.initializeMediaUpload({
      accessToken,
      memberSub,
      mimeType: input.mimeType,
    });
    // The signed URL is short-lived. Check the provider's actual expiry
    // immediately before transfer; never assume a fallback TTL or send
    // payload bytes to an upload session that has already expired.
    if (!Number.isSafeInteger(init.uploadUrlExpiresAt) || init.uploadUrlExpiresAt <= ctx.now()) {
      return failWithDetails('LinkedIn returned an expired or invalid media upload URL. Start a new upload.', 'expired-upload-url', { imageUrn: init.imageUrn });
    }
    // 2. transfer the bytes to the SIGNED URL LinkedIn returned.
    const transfer = await provider.transferMedia({
      uploadUrl: init.uploadUrl,
      data,
      mimeType: input.mimeType,
    });
    if (!transfer.accepted) {
      return failWithDetails('LinkedIn did not confirm acceptance of the media transfer.', 'transfer-rejected', { imageUrn: init.imageUrn });
    }
    // 3. bounded readiness poll (AVAILABLE or PROCESSING_FAILED only).
    let status = 'PROCESSING';
    let readinessTimedOut = false;
    const imageUrn: string = init.imageUrn;
    const readinessDeadline = ctx.now() + MEDIA_READINESS_TOTAL_TIMEOUT_MS;
    for (let i = 0; i < MEDIA_READINESS_MAX_POLLS; i++) {
      const remainingMs = readinessDeadline - ctx.now();
      if (remainingMs <= 0) {
        readinessTimedOut = true;
        break;
      }
      const r = await provider.getMediaStatus({ accessToken, imageUrn, timeoutMs: remainingMs });
      status = r.status;
      if (status === 'AVAILABLE' || status === 'PROCESSING_FAILED' || status === 'UNAVAILABLE') break;
      // Never let slow individual reads multiply into an unbounded lifecycle.
      const waitMs = Math.min(MEDIA_READINESS_POLL_MS, readinessDeadline - ctx.now());
      if (waitMs <= 0) {
        readinessTimedOut = true;
        break;
      }
      await new Promise((r2) => {
        setTimeout(r2, waitMs);
      });
    }
    if (status !== 'AVAILABLE') {
      return failWithDetails(
        `Media did not become available (status: ${status}).`,
        status === 'PROCESSING_FAILED'
          ? 'processing-failed'
          : readinessTimedOut
            ? 'readiness-timeout'
            : 'not-ready',
        { imageUrn, status },
      );
    }
    return ok({
      imageUrn,
      status,
      note: 'Asset is AVAILABLE. Reference it in linkedin_publish_post_with_media.',
    });
  } catch (err) {
    if (err instanceof ProviderError) return providerErrorResult(err);
    return fail(err instanceof Error ? err.message : String(err), 'store');
  }
}

// ---- publish-with-media tool ---- //

/**
 * Media-aware publish: the SAME safety pipeline as text publish
 * (confirm gate → budget → ledger enter → provider → verified outcome →
 * ledger exit), with the payload carrying content.media per the docs.
 * The existing text publish tool is deliberately untouched.
 */
export async function publishWithMediaTool(
  ctx: ToolContext,
  input: PublishWithMediaInput,
): Promise<ToolResult> {
  const gate = mediaGate(ctx);
  if (gate !== undefined || ctx.mediaProvider === undefined) return gate ?? fail('Media provider missing.', 'not-available');
  const provider = ctx.mediaProvider;

  const textReport = reportPostText(input.text);
  if (!textReport.valid) {
    return fail(`Post text failed validation: ${textReport.problems.map((p) => p.message).join('; ')}`, 'validation');
  }
  if (!input.confirm) {
    return fail(
      'Refusing to publish: confirm=true is required for publishing with media.',
      'confirmation-required',
    );
  }
  const tokens = await ctx.vault.get(ctx.tenant);
  if (tokens === undefined) return fail('No LinkedIn account is connected.', 'not-connected');
  if (tokens.expiresAt <= ctx.now()) return fail('LinkedIn connection expired; reconnect.', 'expired');
  if (!tokens.scopes.includes('w_member_social')) {
    return fail('w_member_social scope is required for publishing.', 'scope-missing');
  }
  const accessToken = tokens.accessToken;
  if (tokens.memberSub === undefined || tokens.memberSub === 'pending') {
    return fail(
      'Connected account identity is not resolved yet (memberSub pending); call linkedin_get_my_profile once to resolve it, then retry.',
      'identity-pending',
    );
  }
  const memberSub = tokens.memberSub;
  if (!isValidImageUrn(input.mediaUrn)) {
    return fail('mediaUrn is not a valid image URN.', 'validation');
  }

  // Budget + ledger (the app safety limits from ADR-015/016 — media
  // publishing is publishing; it cannot bypass the persistent multi-instance
  // budget or the duplicate ledger. Never store raw post text in memory keys.
  const operationText = `${input.text}\u0000media:${input.mediaUrn}`;
  let operationHash: string;
  try {
    if (ctx.postOps instanceof PostOperationStore) {
      operationHash = fingerprintPostText(operationText);
      ctx.postOps.enter(ctx.tenant.tenantId, operationHash);
    } else {
      // SQL enter hashes the operation text and returns the exact key that
      // exit() must use; this mirrors the text-only publish path.
      operationHash = await ctx.postOps.enter(ctx.tenant.tenantId, operationText);
    }
  } catch (err) {
    const reason = (err as { reason?: string }).reason;
    return fail(
      `Refused as duplicate: ${reason ?? 'identical operation already in progress'}`,
      'duplicate',
    );
  }
  const budgetAllowed = ctx.publishBudgetSql !== undefined
    ? await ctx.publishBudgetSql.take(ctx.tenant.tenantId)
    : ctx.publishBudget.take();
  if (!budgetAllowed) {
    await ctx.postOps.exit(ctx.tenant.tenantId, operationHash, 'failure');
    return fail('Daily publication budget exhausted for this account.', 'rate-limited');
  }

  try {
    // Media status must be AVAILABLE at publish time — a stale/failed
    // asset must fail clearly, not silently post a broken reference.
    const readiness = await provider.getMediaStatus({
      accessToken,
      imageUrn: input.mediaUrn,
    });
    if (readiness.status !== 'AVAILABLE') {
      await ctx.postOps.exit(ctx.tenant.tenantId, operationHash, 'failure');
      return fail(
        `Media asset is not AVAILABLE (status: ${readiness.status}); upload or re-check it first.`,
        'media-not-ready',
      );
    }

    const result = await publishPostWithMediaProvider(ctx, {
      accessToken,
      memberSub,
      text: input.text,
      mediaUrn: input.mediaUrn,
      altText: input.altText,
    });
    // Verified-outcome ledger exit (mirror of text publish discipline).
    const key = operationHash;
    if (result.confirmed) {
      await ctx.postOps.exit(ctx.tenant.tenantId, key, 'success', result.postUrn);
      return ok({
        published: true,
        postUrn: result.postUrn,
        media: input.mediaUrn,
      });
    }
    if (result.ambiguous) {
      await ctx.postOps.exit(ctx.tenant.tenantId, key, 'ambiguous');
      return ok({
        error: 'Outcome could not be determined; do NOT retry blindly.',
        code: 'ambiguous',
      });
    }
    await ctx.postOps.exit(ctx.tenant.tenantId, key, 'failure');
    return fail('Publishing was refused by LinkedIn.', 'write-rejected');
  } catch (err) {
    // Ambiguous transport outcomes mark the ledger ambiguous (blocked for
    // the suspect window), never silent success.
    const key = operationHash;
    try {
      await ctx.postOps.exit(ctx.tenant.tenantId, key, 'ambiguous');
    } catch {
      // Ledger already terminal; the error outcome dominates.
    }
    if (err instanceof ProviderError) return providerErrorResult(err);
    return fail(err instanceof Error ? err.message : String(err), 'store');
  }
}

/**
 * The documented media post payload + verified outcome. Delegates to
 * ctx.provider's media-aware publish when available; falls back to an
 * explicit not-implemented refusal when the provider lacks media
 * support (fail-closed, never a guessed success).
 */
async function publishPostWithMediaProvider(
  ctx: ToolContext,
  input: {
    accessToken: string;
    memberSub: string;
    text: string;
    mediaUrn: string;
    altText?: string | undefined;
  },
): Promise<{ confirmed: boolean; postUrn?: string; ambiguous: boolean; status?: number }> {
  const mediaPublish = ctx.provider as {
    publishPostWithMedia?: (i: {
      accessToken: string;
      memberSub: string;
      text: string;
      mediaUrn: string;
      altText?: string | undefined;
    }) => Promise<{ confirmed: boolean; postUrn?: string; ambiguous: boolean; status?: number }>;
  };
  if (typeof mediaPublish.publishPostWithMedia === 'function') {
    return mediaPublish.publishPostWithMedia(input);
  }
  return { confirmed: false, ambiguous: false, status: 0 };
}
