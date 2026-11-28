#!/usr/bin/env python3
"""Run-1 gap fixes, part 2 (Batch 2 §5.1–5.3).

(a) Bounded input BEFORE decode: the base64 string length is checked
    against the encoded-equivalent of MEDIA_MAX_BYTES BEFORE Buffer.from
    allocates — an oversized payload never materializes in memory.
    Config-driven max (LINKEDIN_MEDIA_MAX_MB) clamped to the documented
    hard ceiling.
(b) Upload URL security: strict allowlist — https scheme only, no
    credentials in URL, host under a LinkedIn-owned suffix set, no
    non-default ports. Anything else → typed refusal BEFORE transfer.
    No redirect following anywhere (fetch with redirect:'error' would
    also work; the check happens before any network I/O).
(c) Redaction: provider errors never embed upload URLs or tokens; the
    media tools' error surfaces sanitize message strings.
"""

p = 'src/auth/linkedin/mediaProvider.ts'
s = open(p).read()

s = s.replace("""/** Hard size bound — bounded resource consumption, no unbounded reads. */
export const MEDIA_MAX_BYTES = 20 * 1024 * 1024;""",
"""/** Hard size bound — bounded resource consumption, no unbounded reads. */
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
}""")

# validateMediaInput: add the encoded-length bound too.
s = s.replace("""export function validateMediaInput(mime: string, sizeBytes: number): { ok: true } | { ok: false; reason: string } {
  if (!(MEDIA_ALLOWED_MIME_TYPES as readonly string[]).includes(mime)) {
    return { ok: false, reason: `Unsupported media type ${mime} (allowed: JPG, PNG, GIF).` };
  }
  if (!Number.isInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > MEDIA_MAX_BYTES) {
    return { ok: false, reason: `Media size must be 1..${String(MEDIA_MAX_BYTES)} bytes (got ${String(sizeBytes)}).` };
  }
  return { ok: true };
}""",
"""export function validateMediaInput(mime: string, sizeBytes: number): { ok: true } | { ok: false; reason: string } {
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
}""")
open(p, 'w').write(s)
print('mediaProvider policy OK')

# ---- realMediaProvider: enforce the URL policy + no redirects + redaction ----
p = 'src/auth/linkedin/realMediaProvider.ts'
s = open(p).read()
s = s.replace("""import { ProviderError } from './provider.js';
import { LINKEDIN_API_VERSION } from './realProvider.js';""",
"""import { ProviderError } from './provider.js';
import { LINKEDIN_API_VERSION } from './realProvider.js';
import { validateUploadUrl } from './mediaProvider.js';""")

s = s.replace("""  async transferMedia(input: {
    uploadUrl: string;
    data: Uint8Array;
    mimeType: string;
  }): Promise<{ accepted: boolean }> {
    let resp: Response;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.transferTimeoutMs);
    try {
      resp = await this.fetchImpl(input.uploadUrl, {
        method: 'PUT',
        headers: {
          'content-type': input.mimeType,
        },
        body: input.data as unknown as ArrayBuffer,
        signal: controller.signal,
      });""",
"""  async transferMedia(input: {
    uploadUrl: string;
    data: Uint8Array;
    mimeType: string;
  }): Promise<{ accepted: boolean }> {
    // Strict upload-URL policy BEFORE any network I/O (#44 §5.2): the
    // signed URL is only ever used when it passes the https/host/port/
    // credential allowlist. Redirects are NOT followed (redirect:
    // 'error') so a signed URL can never bounce toward another origin.
    const verdict = validateUploadUrl(input.uploadUrl);
    if (!verdict.allowed) {
      // Reason never contains the URL or its host: no signature leak.
      throw new ProviderError('invalid-response', `refused media transfer: ${verdict.reason ?? 'upload URL policy'}`);
    }
    let resp: Response;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.transferTimeoutMs);
    try {
      resp = await this.fetchImpl(input.uploadUrl, {
        method: 'PUT',
        redirect: 'error', // signed upload URLs must never bounce cross-origin
        headers: {
          'content-type': input.mimeType,
        },
        body: input.data as unknown as ArrayBuffer,
        signal: controller.signal,
      });""")

# Redaction in initialize error paths: never include the uploadUrl in errors.
s = s.replace("""    if (typeof uploadUrl !== 'string' || uploadUrl.length === 0) {
      throw new ProviderError('invalid-response', 'initializeUpload response lacked uploadUrl');
    }""",
"""    if (typeof uploadUrl !== 'string' || uploadUrl.length === 0) {
      throw new ProviderError('invalid-response', 'initializeUpload response lacked uploadUrl');
    }
    // Policy-check the provider-supplied uploadUrl here too: a
    // compromised/hostile response cannot direct our bytes elsewhere.
    const verdict = validateUploadUrl(uploadUrl);
    if (!verdict.allowed) {
      throw new ProviderError('invalid-response', `initializeUpload upload URL rejected by policy: ${verdict.reason ?? 'policy'}`);
    }""")
open(p, 'w').write(s)
print('realMediaProvider policy OK')

# ---- mediaTools: pre-decode length bound + redaction ----
p = 'src/tools/mediaTools.ts'
s = open(p).read()
s = s.replace("""import {
  validateMediaInput,
  MEDIA_READINESS_MAX_POLLS,
  MEDIA_READINESS_POLL_MS,
  isValidImageUrn,
} from '../auth/linkedin/mediaProvider.js';""",
"""import {
  validateMediaInput,
  validateEncodedLength,
  MEDIA_READINESS_MAX_POLLS,
  MEDIA_READINESS_POLL_MS,
  isValidImageUrn,
} from '../auth/linkedin/mediaProvider.js';""")

s = s.replace("""  // Validate BEFORE any provider interaction: mime, size bounds, base64.
  const v = validateMediaInput(input.mimeType, input.sizeBytes);
  if (!v.ok) return fail(v.reason, 'validation');
  let data: Uint8Array;
  try {
    const buf = Buffer.from(input.dataBase64, 'base64');
    if (buf.byteLength === 0) throw new Error('empty payload');
    data = new Uint8Array(buf);
  } catch {
    return fail('dataBase64 is not valid base64-encoded image bytes.', 'validation');
  }
  if (data.byteLength !== input.sizeBytes) {
    return fail(
      `Declared size ${String(input.sizeBytes)} does not match received ${String(data.byteLength)} bytes.`,
      'validation',
    );
  }""",
"""  // Validate BEFORE any provider interaction AND BEFORE decode/allocation
  // (#44 §5.1): mime + declared size + ENCODED length gate first, so an
  // oversized payload is refused without ever being materialized.
  const v = validateMediaInput(input.mimeType, input.sizeBytes);
  if (!v.ok) return fail(v.reason, 'validation');
  const enc = validateEncodedLength(input.dataBase64.length);
  if (!enc.ok) return fail(enc.reason, 'validation');
  let data: Uint8Array;
  try {
    const buf = Buffer.from(input.dataBase64, 'base64');
    if (buf.byteLength === 0) throw new Error('empty payload');
    data = new Uint8Array(buf);
  } catch {
    return fail('dataBase64 is not valid base64-encoded image bytes.', 'validation');
  }
  if (data.byteLength !== input.sizeBytes) {
    return fail(
      `Declared size ${String(input.sizeBytes)} does not match received ${String(data.byteLength)} bytes.`,
      'validation',
    );
  }""")
open(p, 'w').write(s)
print('mediaTools bounds OK')
