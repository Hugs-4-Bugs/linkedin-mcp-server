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
/**
 * Encoded-length bound: base64 inflates ~4/3, so the ACCEPTED encoded
 * input is capped at the ceiling of 4/3 of the decoded bound (plus tag
 * slack). Checked BEFORE Buffer.from() — an oversized payload is
 * rejected without ever being allocated (issue #44 §5.1).
 */
export const MEDIA_MAX_BASE64_LENGTH = Math.ceil((MEDIA_MAX_BYTES * 4) / 3) + 16;

/**
 * Upload-URL allowlist (#44 §5.2): the ONLY hosts a signed transfer URL
 * may target. LinkedIn's media infrastructure lives under linkedin.com /
* licdn.com. Scheme must be https, no userinfo, default port only.
 */
const UPLOAD_URL_ALLOWED_HOST_SUFFIXES = ['linkedin.com', 'licdn.com'] as const;

/** Typed upload-URL policy verdict. */
export interface UploadUrlVerdict {
  readonly allowed: boolean;
  readonly reason?: string;
}

/**
 * Strict upload-URL validation. Runs BEFORE any transfer request:
 * https-only, no embedded credentials, host on the LinkedIn-owned
 * suffix allowlist, no non-default port, no fragment, plain path+query.
 * Fail-closed: anything unexpected is refused, never guessed-valid.
 */
export function validateUploadUrl(raw: string): UploadUrlVerdict {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { allowed: false, reason: 'upload URL is not a valid absolute URL' };
  }
  if (url.protocol !== 'https:') {
    return { allowed: false, reason: 'upload URL must use https' };
  }
  if (url.username !== '' || url.password !== '') {
    return { allowed: false, reason: 'upload URL must not carry embedded credentials' };
  }
  if (url.port !== '' && url.port !== '443') {
    return { allowed: false, reason: 'upload URL must use the default https port' };
  }
  if (url.hash !== '') {
    return { allowed: false, reason: 'upload URL must not carry a fragment' };
  }
  const host = url.hostname.toLowerCase();
  const ok = UPLOAD_URL_ALLOWED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  if (!ok) {
    // Never echo the host back — that would leak the (signed) target.
    return { allowed: false, reason: 'upload URL host is outside the official allowlist' };
  }
  return { allowed: true };
}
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

/**
 * Encoded-length gate (#44 §5.1): reject BEFORE decode/allocation. This
 * is the bound that prevents unbounded Buffer.from() consumption.
 */
export function validateEncodedLength(base64Length: number): { ok: true } | { ok: false; reason: string } {
  if (!Number.isInteger(base64Length) || base64Length < 4 || base64Length > MEDIA_MAX_BASE64_LENGTH) {
    return {
      ok: false,
      reason: `Encoded media input length must be 4..${String(MEDIA_MAX_BASE64_LENGTH)} characters (got ${String(base64Length)}).`,
    };
  }
  return { ok: true };
}

export const IMAGE_URN_PATTERN = /^urn:li:image:[A-Za-z0-9_-]+$/;

export function isValidImageUrn(urn: string): boolean {
  return IMAGE_URN_PATTERN.test(urn);
}
