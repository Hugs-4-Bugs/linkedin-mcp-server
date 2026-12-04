/**
 * Real LinkedIn media provider (issue #40): the documented Images API
 * lifecycle on the real endpoints, with the same verified-outcome
 * discipline publishPost uses (definite refusal vs ambiguous, never a
 * guessed success). The signed uploadUrl is consumed internally only.
 */
import type { LinkedInMediaProvider, MediaUploadInitResult, MediaReadinessResult } from './mediaProvider.js';
import {
  LINKEDIN_IMAGES_ENDPOINT,
  MEDIA_TRANSFER_TIMEOUT_MS,
  MEDIA_READINESS_TIMEOUT_MS,
  IMAGE_URN_PATTERN,
} from './mediaProvider.js';
import { ProviderError } from './provider.js';
import { LINKEDIN_API_VERSION } from './realProvider.js';
import { validateUploadUrl } from './mediaProvider.js';

export class LinkedInRealMediaProvider implements LinkedInMediaProvider {
  constructor(
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
    private readonly transferTimeoutMs: number = MEDIA_TRANSFER_TIMEOUT_MS,
    private readonly statusTimeoutMs: number = MEDIA_READINESS_TIMEOUT_MS,
  ) {}

  async initializeMediaUpload(input: {
    accessToken: string;
    memberSub: string;
    mimeType: string;
  }): Promise<MediaUploadInitResult> {
    const body = JSON.stringify({
      initializeUploadRequest: {
        owner: `urn:li:person:${input.memberSub}`,
      },
    });
    let resp: Response;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.transferTimeoutMs);
    try {
      resp = await this.fetchImpl(`${LINKEDIN_IMAGES_ENDPOINT}?action=initializeUpload`, {
        method: 'POST',
        // Never follow redirects for an authenticated write request.
        redirect: 'error',
        headers: {
          authorization: `Bearer ${input.accessToken}`,
          'x-restli-protocol-version': '2.0.0',
          'linkedin-version': LINKEDIN_API_VERSION,
          'content-type': 'application/json',
        },
        body,
        signal: controller.signal,
      });
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new ProviderError('timeout', 'images initializeUpload timed out (outcome unknown)');
      }
      throw new ProviderError('network', 'images initializeUpload unreachable');
    } finally {
      clearTimeout(timer);
    }
    if (resp.status >= 400 && resp.status < 500) {
      // Definite refusal: 403 = the documented permission rejection shape.
      throw new ProviderError('write-rejected', `images initializeUpload refused (${String(resp.status)})`, resp.status);
    }
    if (resp.status >= 500) {
      throw new ProviderError('http-status', `images initializeUpload returned ${String(resp.status)} (outcome unknown)`, resp.status);
    }
    // Parse ONLY the documented fields; validate the URN shape strictly.
    let parsed: { value?: { uploadUrl?: unknown; uploadUrlExpiresAt?: unknown; image?: unknown } };
    try {
      parsed = (await resp.json()) as typeof parsed;
    } catch {
      throw new ProviderError('invalid-response', 'images initializeUpload returned a non-JSON body');
    }
    const uploadUrl = parsed.value?.uploadUrl;
    const expiresAt = parsed.value?.uploadUrlExpiresAt;
    const image = parsed.value?.image;
    if (typeof uploadUrl !== 'string' || uploadUrl.length === 0) {
      throw new ProviderError('invalid-response', 'initializeUpload response lacked uploadUrl');
    }
    // LinkedIn documents uploadUrlExpiresAt as an epoch-millisecond field.
    // Never invent a five-minute lifetime when the provider omits it: a
    // guessed expiry can cause us to transfer bytes using an already-dead
    // signed URL and conceal a malformed provider response.
    if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
      throw new ProviderError('invalid-response', 'initializeUpload response upload URL expiry was missing or expired');
    }
    // Policy-check the provider-supplied uploadUrl here too: a
    // compromised/hostile response cannot direct our bytes elsewhere.
    const verdict = validateUploadUrl(uploadUrl);
    if (!verdict.allowed) {
      throw new ProviderError('invalid-response', `initializeUpload upload URL rejected by policy: ${verdict.reason ?? 'policy'}`);
    }
    if (typeof image !== 'string' || !IMAGE_URN_PATTERN.test(image)) {
      throw new ProviderError('invalid-response', 'initializeUpload response image URN failed validation');
    }
    return {
      imageUrn: image,
      uploadUrl,
      uploadUrlExpiresAt: expiresAt,
    };
  }

  async transferMedia(input: {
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
      });
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') {
        // Transfer timed out mid-flight: LinkedIn may have the bytes.
        throw new ProviderError('timeout', 'media transfer timed out (outcome unknown)');
      }
      throw new ProviderError('network', 'media transfer unreachable');
    } finally {
      clearTimeout(timer);
    }
    if (resp.status >= 200 && resp.status < 300) return { accepted: true };
    if (resp.status >= 400 && resp.status < 500) {
      throw new ProviderError('write-rejected', `media transfer refused (${String(resp.status)})`, resp.status);
    }
    throw new ProviderError('http-status', `media transfer returned ${String(resp.status)} (outcome unknown)`, resp.status);
  }

  async getMediaStatus(input: { accessToken: string; imageUrn: string; timeoutMs?: number | undefined }): Promise<MediaReadinessResult> {
    const url = `${LINKEDIN_IMAGES_ENDPOINT}/${encodeURIComponent(input.imageUrn)}`;
    let resp: Response;
    const controller = new AbortController();
    const timeoutMs = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
      ? Math.max(1, Math.min(this.statusTimeoutMs, input.timeoutMs))
      : this.statusTimeoutMs;
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    try {
      resp = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${input.accessToken}`,
          'x-restli-protocol-version': '2.0.0',
          'linkedin-version': LINKEDIN_API_VERSION,
        },
        redirect: 'error',
        signal: controller.signal,
      });
      // LinkedIn's Images API documents w_member_social as write-only on
      // versioned gateway calls, while legacy GET /rest/images remains
      // readable with that scope. Readiness polling is optional read access,
      // so fall back only on 403 to that documented legacy GET shape.
      if (resp.status === 403) {
        resp = await this.fetchImpl(url, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${input.accessToken}`,
            'x-restli-protocol-version': '2.0.0',
          },
          redirect: 'error',
          signal: controller.signal,
        });
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new ProviderError('timeout', 'images status check timed out');
      }
      throw new ProviderError('network', 'images status check unreachable');
    } finally {
      clearTimeout(timer);
    }
    if (resp.status === 404) {
      return { status: 'UNAVAILABLE' };
    }
    if (resp.status >= 400 && resp.status < 500) {
      throw new ProviderError('write-rejected', `images status refused (${String(resp.status)})`, resp.status);
    }
    if (resp.status >= 500) {
      throw new ProviderError('http-status', `images status returned ${String(resp.status)}`, resp.status);
    }
    let parsed: { status?: unknown };
    try {
      parsed = (await resp.json()) as typeof parsed;
    } catch {
      throw new ProviderError('invalid-response', 'images status returned a non-JSON body');
    }
    const st = parsed.status;
    if (st === 'WAITING_UPLOAD' || st === 'PROCESSING' || st === 'AVAILABLE' || st === 'PROCESSING_FAILED') {
      return { status: st };
    }
    // Unknown status value: fail closed rather than guessing.
    return { status: 'UNAVAILABLE' };
  }
}
