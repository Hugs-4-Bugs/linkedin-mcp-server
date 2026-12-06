/** Official LinkedIn Documents API adapter. Signed URLs are internal-only and redirects are refused. */
import type { LinkedInDocumentsProvider, DocumentUploadInit, DocumentMimeType, DocumentStatus } from './documentsProvider.js';
import { DOCUMENT_URN_PATTERN, LINKEDIN_DOCUMENTS_ENDPOINT } from './documentsProvider.js';
import { validateUploadUrl } from './mediaProvider.js';
import { ProviderError } from './provider.js';
import { LINKEDIN_API_VERSION } from './realProvider.js';

export class LinkedInRealDocumentsProvider implements LinkedInDocumentsProvider {
  constructor(private readonly fetchImpl: typeof fetch = globalThis.fetch, private readonly timeoutMs = 30_000, private readonly now: () => number = () => Date.now()) {}

  private async request(url: string, init: RequestInit, label: string, timeoutMs = this.timeoutMs): Promise<Response> {
    const controller = new AbortController();
    const boundedTimeoutMs = Math.max(1, Math.min(timeoutMs, this.timeoutMs));
    const timer = setTimeout(() => { controller.abort(); }, boundedTimeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw new ProviderError('timeout', `${label} timed out (outcome unknown)`);
      throw new ProviderError('network', `${label} unreachable`);
    } finally {
      clearTimeout(timer);
    }
  }

  async initialize(input: { accessToken: string; memberSub: string; mimeType: DocumentMimeType }): Promise<DocumentUploadInit> {
    const resp = await this.request(`${LINKEDIN_DOCUMENTS_ENDPOINT}?action=initializeUpload`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${input.accessToken}`, 'x-restli-protocol-version': '2.0.0', 'linkedin-version': LINKEDIN_API_VERSION, 'content-type': 'application/json' },
      body: JSON.stringify({ initializeUploadRequest: { owner: `urn:li:person:${input.memberSub}` } }),
    }, 'documents initializeUpload');
    if (resp.status >= 500) {
      // The provider may have allocated an upload resource before returning
      // a server error. Surface an ambiguous outcome; callers must not
      // blindly repeat initialization.
      throw new ProviderError('http-status', `documents initializeUpload returned ${String(resp.status)} (outcome unknown)`, resp.status);
    }
    if (resp.status >= 400) {
      throw new ProviderError('write-rejected', `documents initializeUpload returned ${String(resp.status)}`, resp.status);
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw new ProviderError('http-status', `documents initializeUpload returned unexpected status ${String(resp.status)}`, resp.status);
    }
    let body: { value?: { uploadUrl?: unknown; document?: unknown; uploadUrlExpiresAt?: unknown } };
    try { body = await resp.json() as { value?: { uploadUrl?: unknown; document?: unknown } }; } catch { throw new ProviderError('invalid-response', 'documents initializeUpload returned non-JSON'); }
    const uploadUrl = body.value?.uploadUrl;
    const documentUrn = body.value?.document;
    const uploadUrlExpiresAt = body.value?.uploadUrlExpiresAt;
    if (typeof uploadUrl !== 'string' || uploadUrl.length > 8192 || !validateUploadUrl(uploadUrl).allowed) throw new ProviderError('invalid-response', 'documents upload URL rejected by policy');
    if (typeof documentUrn !== 'string' || documentUrn.length > 256 || !DOCUMENT_URN_PATTERN.test(documentUrn)) throw new ProviderError('invalid-response', 'documents URN failed validation');
    if (typeof uploadUrlExpiresAt !== 'number' || !Number.isSafeInteger(uploadUrlExpiresAt)) throw new ProviderError('invalid-response', 'documents initializeUpload omitted a valid upload URL expiry');
    if (uploadUrlExpiresAt <= this.now()) throw new ProviderError('upload-expired', 'documents upload URL is already expired');
    return { uploadUrl, documentUrn, uploadUrlExpiresAt };
  }

  async transfer(input: { accessToken: string; uploadUrl: string; uploadUrlExpiresAt: number; data: Uint8Array; mimeType: DocumentMimeType }): Promise<void> {
    if (!Number.isSafeInteger(input.uploadUrlExpiresAt) || input.uploadUrlExpiresAt <= this.now()) throw new ProviderError('upload-expired', 'documents upload URL expired before transfer');
    if (!validateUploadUrl(input.uploadUrl).allowed) throw new ProviderError('invalid-response', 'documents upload URL rejected by policy');
    const resp = await this.request(input.uploadUrl, { method: 'PUT', redirect: 'error', headers: { authorization: `Bearer ${input.accessToken}`, 'content-type': input.mimeType }, body: input.data }, 'documents transfer');
    if (resp.status >= 200 && resp.status < 300) return;
    if (resp.status >= 400 && resp.status < 500) throw new ProviderError('write-rejected', `documents transfer refused (${String(resp.status)})`, resp.status);
    throw new ProviderError('http-status', `documents transfer returned ${String(resp.status)} (outcome unknown)`, resp.status);
  }

  async status(input: { accessToken: string; documentUrn: string; timeoutMs?: number }): Promise<DocumentStatus> {
    if (!DOCUMENT_URN_PATTERN.test(input.documentUrn)) throw new ProviderError('invalid-response', 'invalid document URN');
    const resp = await this.request(`${LINKEDIN_DOCUMENTS_ENDPOINT}/${encodeURIComponent(input.documentUrn)}`, {
      method: 'GET', redirect: 'error', headers: { authorization: `Bearer ${input.accessToken}`, 'x-restli-protocol-version': '2.0.0', 'linkedin-version': LINKEDIN_API_VERSION },
    }, 'documents status', input.timeoutMs);
    if (resp.status === 404) return 'UNAVAILABLE';
    if (resp.status >= 400 && resp.status < 500) throw new ProviderError('write-rejected', `documents status refused (${String(resp.status)})`, resp.status);
    if (resp.status >= 500) throw new ProviderError('http-status', `documents status returned ${String(resp.status)}`, resp.status);
    let body: { status?: unknown };
    try { body = await resp.json() as { status?: unknown }; } catch { throw new ProviderError('invalid-response', 'documents status returned non-JSON'); }
    const value = body.status;
    return value === 'WAITING_UPLOAD' || value === 'PROCESSING' || value === 'AVAILABLE' || value === 'PROCESSING_FAILED' ? value : 'UNAVAILABLE';
  }
}
