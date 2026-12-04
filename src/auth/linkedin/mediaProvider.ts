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
export const MEDIA_READINESS_TOTAL_TIMEOUT_MS = 60_000;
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
/** Upload URL expiry is authoritative from initializeUpload.uploadUrlExpiresAt; never infer a TTL. */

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
  getMediaStatus(input: { accessToken: string; imageUrn: string; timeoutMs?: number | undefined }): Promise<MediaReadinessResult>;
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

/** Check encoded length against the decoded byte ceiling before allocating a Buffer. */
export function validateBase64PayloadLength(encodedLength: number, maxDecodedBytes: number): { ok: true } | { ok: false; reason: string } {
  if (!Number.isSafeInteger(maxDecodedBytes) || maxDecodedBytes < 1) {
    return { ok: false, reason: 'Decoded byte limit is invalid.' };
  }
  const maxEncodedLength = Math.ceil(maxDecodedBytes / 3) * 4;
  if (!Number.isSafeInteger(encodedLength) || encodedLength < 4 || encodedLength > maxEncodedLength) {
    return { ok: false, reason: `Encoded payload exceeds the ${String(maxDecodedBytes)} byte decoded limit.` };
  }
  return { ok: true };
}

/** Strict base64 validation before Buffer.from (which is intentionally permissive). */
export function validateBase64Encoding(value: string): boolean {
  const padded = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
  const unpadded = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}|[A-Za-z0-9+/]{3})?$/;
  if (!padded.test(value) && !unpadded.test(value)) return false;
  return true;
}

function imageDimensions(data: Uint8Array, mime: string): { width: number; height: number } | undefined {
  if (mime === 'image/png') {
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    if (data.length < 24 || !signature.every((byte, i) => data[i] === byte)) return undefined;
    const read32 = (offset: number): number =>
      (((data[offset] ?? 0) * 0x1000000) + ((data[offset + 1] ?? 0) << 16)
        + ((data[offset + 2] ?? 0) << 8) + (data[offset + 3] ?? 0)) >>> 0;
    if (String.fromCharCode(data[12] ?? 0, data[13] ?? 0, data[14] ?? 0, data[15] ?? 0) !== 'IHDR') return undefined;
    return { width: read32(16), height: read32(20) };
  }
  if (mime === 'image/gif') {
    const header = String.fromCharCode(...data.slice(0, 6));
    if (data.length < 10 || (header !== 'GIF87a' && header !== 'GIF89a')) return undefined;
    return {
      width: (data[6] ?? 0) | ((data[7] ?? 0) << 8),
      height: (data[8] ?? 0) | ((data[9] ?? 0) << 8),
    };
  }
  if (mime === 'image/jpeg') {
    if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return undefined;
    const sof = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
    let offset = 2;
    while (offset + 3 < data.length) {
      if (data[offset] !== 0xff) { offset += 1; continue; }
      while (data[offset] === 0xff) offset += 1;
      const marker = data[offset] ?? 0;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > data.length) return undefined;
      const segmentLength = ((data[offset] ?? 0) << 8) | (data[offset + 1] ?? 0);
      if (segmentLength < 2 || offset + segmentLength > data.length) return undefined;
      if (sof.has(marker)) {
        if (segmentLength < 7) return undefined;
        return {
          height: ((data[offset + 3] ?? 0) << 8) | (data[offset + 4] ?? 0),
          width: ((data[offset + 5] ?? 0) << 8) | (data[offset + 6] ?? 0),
        };
      }
      offset += segmentLength;
    }
  }
  return undefined;
}

/** Validate the declared image type and dimensions before any provider call. */
export function validateImageBytes(data: Uint8Array, mime: string): { ok: true } | { ok: false; reason: string } {
  const dimensions = imageDimensions(data, mime);
  if (dimensions === undefined) {
    return { ok: false, reason: 'Image bytes do not match the declared image format or have no valid dimensions.' };
  }
  const { width, height } = dimensions;
  if (width < 1 || height < 1 || width * height >= MEDIA_MAX_PIXELS) {
    return { ok: false, reason: `Image dimensions must be positive and below ${String(MEDIA_MAX_PIXELS)} pixels.` };
  }
  return { ok: true };
}

export const IMAGE_URN_PATTERN = /^urn:li:image:[A-Za-z0-9_-]+$/;

export function isValidImageUrn(urn: string): boolean {
  return IMAGE_URN_PATTERN.test(urn);
}
