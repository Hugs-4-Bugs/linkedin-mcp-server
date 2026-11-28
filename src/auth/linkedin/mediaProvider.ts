/**
 * Official LinkedIn media publishing pipeline (issue #40 / Batch 2).
 *
 * Implemented strictly against the DOCUMENTED Images API
 * (learn.microsoft.com, li-lms-2026-11), Rest.li 2.0.0:
 *
 *   1. initializeUpload  POST /rest/images?action=initializeUpload
 *      body {initializeUploadRequest:{owner}} →
 *      {value:{uploadUrl, uploadUrlExpiresAt, image: urn:li:image:…}}
 *   2. transfer          PUT the raw bytes to the signed uploadUrl
 *      (the uploadUrl host is LinkedIn's dms-uploads service; the URL is
 *      ONLY ever obtained from the initialize response — never accepted
 *      from callers, which is the SSRF boundary).
 *   3. readiness        GET /rest/images/{urn} → status
 *      WAITING_UPLOAD | PROCESSING | AVAILABLE | PROCESSING_FAILED
 *   4. publish           POST /rest/posts with content.media{id, altText}
 *
 * Boundaries honored: w_member_social write path; JPG/PNG/GIF formats
 * (<36,152,320 pixels); no scraping, no session cookies, no unofficial
 * endpoints, no arbitrary server-side URL fetching (caller-supplied
 * upload URLs are never used). Media upload is capability-gated: absent
 * LinkedIn app configuration, the feature reports not-available rather
 * than attempting calls.
 */
import { z } from 'zod';

// ---- documented API surface constants ---- //

export const LINKEDIN_IMAGES_ENDPOINT = 'https://api.linkedin.com/rest/images';
export const MEDIA_TRANSFER_TIMEOUT_MS = 60_000;
export const MEDIA_READINESS_TIMEOUT_MS = 15_000;
export const MEDIA_READINESS_POLL_MS = 1_000;
export const MEDIA_READINESS_MAX_POLLS = 30;

/** Formats the documented Images API accepts (JPG/PNG/GIF). */
export const MEDIA_ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/gif'] as const;
/** Hard size bound — bounded resource consumption, no unbounded reads. */
export const MEDIA_MAX_BYTES = 20 * 1024 * 1024;
/** Pixel-count limit from the docs (<36,152,320). */
export const MEDIA_MAX_PIXELS = 36_152_320;
/** Signed uploadUrl lifetime documented as short; treat as minutes. */
export const UPLOAD_URL_TTL_MS = 5 * 60_000;

// ---- input contracts ---- //

export const MediaKindSchema = z.enum(['image']);
export type MediaKind = z.infer<typeof MediaKindSchema>;

export const InitializeMediaUploadInputSchema = z.object({
  kind: MediaKindSchema,
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/gif']),
  sizeBytes: z.number().int().min(1).max(MEDIA_MAX_BYTES),
});
export type InitializeMediaUploadInput = z.infer<typeof InitializeMediaUploadInputSchema>;

export const TransferMediaInputSchema = z.object({
  /** URN from OUR initialize step only (validated shape, tenant-scoped). */
  mediaUrn: z.string().regex(/^urn:li:image:[A-Za-z0-9_-]+$/),
  /** Raw bytes, length-checked against the declared size. */
  data: z.instanceof(Uint8Array),
});
export type TransferMediaInput = z.infer<typeof TransferMediaInputSchema>;

export const MediaReadinessInputSchema = z.object({
  mediaUrn: z.string().regex(/^urn:li:image:[A-Za-z0-9_-]+$/),
});
export type MediaReadinessInput = z.infer<typeof MediaReadinessInputSchema>;

// ---- result contracts ---- //

export interface MediaUploadInitResult {
  /** LinkedIn's URN for the image (urn:li:image:…). */
  readonly imageUrn: string;
  /** Signed transfer URL — used ONCE internally, never surfaced to callers. */
  readonly uploadUrl: string;
  /** Epoch ms when the uploadUrl expires. */
  readonly uploadUrlExpiresAt: number;
}

export type MediaStatus = 'WAITING_UPLOAD' | 'PROCESSING' | 'AVAILABLE' | 'PROCESSING_FAILED' | 'UNAVAILABLE';

export interface MediaReadinessResult {
  readonly status: MediaStatus;
}

export interface MediaUploadOutcome {
  /** Confirmed by LinkedIn (initialize + transfer accepted). */
  readonly confirmed: boolean;
  /** Provider could not determine the outcome. */
  readonly ambiguous: boolean;
  readonly imageUrn?: string | undefined;
  readonly status?: number | undefined;
  readonly error?: string | undefined;
}

/**
 * Media-extended provider surface. Real implementation calls the
 * documented endpoints; the mock simulates the documented state machine
 * for deterministic integration tests. Capability gating happens BEFORE
 * any provider call (see mediaTools / capability catalog).
 */
export interface LinkedInMediaProvider {
  /** Step 1: initialize. Only owner URNs the server derives are sent. */
  initializeMediaUpload(input: {
    accessToken: string;
    memberSub: string;
    mimeType: string;
  }): Promise<MediaUploadInitResult>;
  /** Step 2: transfer raw bytes to the signed uploadUrl (internal). */
  transferMedia(input: {
    uploadUrl: string;
    data: Uint8Array;
    mimeType: string;
  }): Promise<{ accepted: boolean }>;
  /** Step 3: poll the documented status values. */
  getMediaStatus(input: { accessToken: string; imageUrn: string }): Promise<MediaReadinessResult>;
}

// ---- validation helpers shared by tools and providers ---- //

export function validateMediaInput(mime: string, sizeBytes: number): { ok: true } | { ok: false; reason: string } {
  if (!(MEDIA_ALLOWED_MIME_TYPES as readonly string[]).includes(mime)) {
    return { ok: false, reason: `Unsupported media type ${mime} (allowed: JPG, PNG, GIF).` };
  }
  if (!Number.isInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > MEDIA_MAX_BYTES) {
    return { ok: false, reason: `Media size must be 1..${String(MEDIA_MAX_BYTES)} bytes (got ${String(sizeBytes)}).` };
  }
  return { ok: true };
}

export const IMAGE_URN_PATTERN = /^urn:li:image:[A-Za-z0-9_-]+$/;

export function isValidImageUrn(urn: string): boolean {
  return IMAGE_URN_PATTERN.test(urn);
}
