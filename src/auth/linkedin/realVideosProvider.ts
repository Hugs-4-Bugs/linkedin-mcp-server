/** Dedicated LinkedIn Videos API multipart lifecycle. */
import { z } from 'zod';
import { validateUploadUrl } from './mediaProvider.js';
import { ProviderError } from './provider.js';
import { LINKEDIN_API_VERSION } from './realProvider.js';

export const LINKEDIN_VIDEOS_ENDPOINT = 'https://api.linkedin.com/rest/videos';
export const VIDEO_MIN_BYTES = 75 * 1024;
export const VIDEO_MAX_BYTES = 10 * 1024 * 1024;
export const VIDEO_PART_BYTES = 4 * 1024 * 1024;
export const VIDEO_READINESS_TOTAL_TIMEOUT_MS = 60_000;
export const VIDEO_READINESS_POLL_MS = 1_500;
export const VIDEO_READINESS_MAX_POLLS = 20;
export const VIDEO_URN_PATTERN = /^urn:li:video:[A-Za-z0-9_-]+$/;

export const VideoUploadInputSchema = z.object({
  confirm: z.literal(true),
  mimeType: z.literal('video/mp4'),
  sizeBytes: z.number().int().min(VIDEO_MIN_BYTES).max(VIDEO_MAX_BYTES),
  dataBase64: z.string().min(4).max(Math.ceil(VIDEO_MAX_BYTES * 4 / 3) + 8),
  title: z.string().trim().min(1).max(200),
}).strict();

export interface VideoUploadInstruction { uploadUrl: string; firstByte: number; lastByte: number; }
export interface VideoUploadInit { videoUrn: string; uploadToken: string; uploadUrlsExpireAt: number; instructions: VideoUploadInstruction[]; }
export type VideoStatus = 'WAITING_UPLOAD' | 'PROCESSING' | 'AVAILABLE' | 'PROCESSING_FAILED' | 'UNAVAILABLE';

export class LinkedInRealVideosProvider {
  constructor(private readonly fetchImpl: typeof fetch = globalThis.fetch, private readonly timeoutMs = 30_000, private readonly now: () => number = () => Date.now()) {}

  private async request(url: string, init: RequestInit, label: string, timeoutMs = this.timeoutMs): Promise<Response> {
    const controller = new AbortController();
    const boundedTimeoutMs = Math.max(1, Math.min(timeoutMs, this.timeoutMs));
    const timer = setTimeout(() => { controller.abort(); }, boundedTimeoutMs);
    try { return await this.fetchImpl(url, { ...init, signal: controller.signal }); }
    catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw new ProviderError('timeout', `${label} timed out (outcome unknown)`);
      throw new ProviderError('network', `${label} unreachable`);
    } finally { clearTimeout(timer); }
  }

  async initialize(input: { accessToken: string; memberSub: string; sizeBytes: number }): Promise<VideoUploadInit> {
    const resp = await this.request(`${LINKEDIN_VIDEOS_ENDPOINT}?action=initializeUpload`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${input.accessToken}`, 'x-restli-protocol-version': '2.0.0', 'linkedin-version': LINKEDIN_API_VERSION, 'content-type': 'application/json' },
      body: JSON.stringify({ initializeUploadRequest: { owner: `urn:li:person:${input.memberSub}`, fileSizeBytes: input.sizeBytes, uploadCaptions: false, uploadThumbnail: false } }),
    }, 'videos initializeUpload');
    if (resp.status >= 500) {
      // The provider may have allocated the video/upload session before
      // returning a server error. Treat the result as ambiguous.
      throw new ProviderError('http-status', `videos initializeUpload returned ${String(resp.status)} (outcome unknown)`, resp.status);
    }
    if (resp.status >= 400) {
      throw new ProviderError('write-rejected', `videos initializeUpload returned ${String(resp.status)}`, resp.status);
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw new ProviderError('http-status', `videos initializeUpload returned unexpected status ${String(resp.status)}`, resp.status);
    }
    let body: { value?: { video?: unknown; uploadToken?: unknown; uploadUrlsExpireAt?: unknown; uploadInstructions?: unknown } };
    try { body = await resp.json() as typeof body; } catch { throw new ProviderError('invalid-response', 'videos initializeUpload returned non-JSON'); }
    const value = body.value;
    if (typeof value?.video !== 'string' || value.video.length > 256 || !VIDEO_URN_PATTERN.test(value.video) || typeof value.uploadToken !== 'string' || value.uploadToken.length > 4096 || typeof value.uploadUrlsExpireAt !== 'number' || !Number.isSafeInteger(value.uploadUrlsExpireAt) || !Array.isArray(value.uploadInstructions) || value.uploadInstructions.length === 0 || value.uploadInstructions.length > 3) {
      throw new ProviderError('invalid-response', 'videos initializeUpload returned invalid multipart instructions');
    }
    if (value.uploadUrlsExpireAt <= this.now()) {
      throw new ProviderError('upload-expired', 'videos upload instructions are already expired');
    }
    const instructions: VideoUploadInstruction[] = [];
    for (const raw of value.uploadInstructions) {
      if (typeof raw !== 'object' || raw === null) throw new ProviderError('invalid-response', 'invalid video upload part');
      const part = raw as { uploadUrl?: unknown; firstByte?: unknown; lastByte?: unknown };
      if (typeof part.uploadUrl !== 'string' || part.uploadUrl.length > 8192 || !validateUploadUrl(part.uploadUrl).allowed || !Number.isSafeInteger(part.firstByte) || !Number.isSafeInteger(part.lastByte)) {
        throw new ProviderError('invalid-response', 'video upload part failed URL/range validation');
      }
      instructions.push({ uploadUrl: part.uploadUrl, firstByte: part.firstByte as number, lastByte: part.lastByte as number });
    }
    return { videoUrn: value.video, uploadToken: value.uploadToken, uploadUrlsExpireAt: value.uploadUrlsExpireAt, instructions };
  }

  async uploadParts(input: { instructions: VideoUploadInstruction[]; data: Uint8Array; uploadUrlsExpireAt: number }): Promise<string[]> {
    let expectedByte = 0;
    const partIds: string[] = [];
    for (const part of input.instructions) {
      if (!Number.isSafeInteger(input.uploadUrlsExpireAt) || input.uploadUrlsExpireAt <= this.now()) throw new ProviderError('upload-expired', 'video upload URL expired before all parts were transferred');
      if (part.firstByte !== expectedByte || part.lastByte < part.firstByte || part.lastByte >= input.data.byteLength || part.lastByte - part.firstByte + 1 > VIDEO_PART_BYTES) {
        throw new ProviderError('invalid-response', 'video upload byte ranges are not contiguous or exceed the part limit');
      }
      if (!validateUploadUrl(part.uploadUrl).allowed) throw new ProviderError('invalid-response', 'video upload URL rejected by policy');
      const bytes = input.data.slice(part.firstByte, part.lastByte + 1);
      const resp = await this.request(part.uploadUrl, { method: 'PUT', redirect: 'error', headers: { 'content-type': 'application/octet-stream' }, body: bytes }, 'video part transfer');
      if (resp.status < 200 || resp.status >= 300) throw new ProviderError(resp.status >= 400 && resp.status < 500 ? 'write-rejected' : 'http-status', `video part transfer returned ${String(resp.status)} (do not blindly retry)`, resp.status);
      const etag = resp.headers.get('etag');
      if (etag === null || etag.trim() === '') throw new ProviderError('invalid-response', 'video part upload response omitted ETag');
      partIds.push(etag.replace(/^"|"$/g, ''));
      expectedByte = part.lastByte + 1;
    }
    if (expectedByte !== input.data.byteLength) throw new ProviderError('invalid-response', 'video upload instructions did not cover the entire file');
    return partIds;
  }

  async finalize(input: { accessToken: string; videoUrn: string; uploadToken: string; uploadedPartIds: string[] }): Promise<void> {
    const resp = await this.request(`${LINKEDIN_VIDEOS_ENDPOINT}?action=finalizeUpload`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${input.accessToken}`, 'x-restli-protocol-version': '2.0.0', 'linkedin-version': LINKEDIN_API_VERSION, 'content-type': 'application/json' },
      body: JSON.stringify({ finalizeUploadRequest: { video: input.videoUrn, uploadToken: input.uploadToken, uploadedPartIds: input.uploadedPartIds } }),
    }, 'videos finalizeUpload');
    if (resp.status < 200 || resp.status >= 300) throw new ProviderError(resp.status >= 400 && resp.status < 500 ? 'write-rejected' : 'http-status', `videos finalizeUpload returned ${String(resp.status)} (outcome unknown)`, resp.status);
  }

  async status(input: { accessToken: string; videoUrn: string; timeoutMs?: number }): Promise<VideoStatus> {
    if (!VIDEO_URN_PATTERN.test(input.videoUrn)) throw new ProviderError('invalid-response', 'invalid video URN');
    const resp = await this.request(`${LINKEDIN_VIDEOS_ENDPOINT}/${encodeURIComponent(input.videoUrn)}`, {
      method: 'GET', redirect: 'error',
      headers: { authorization: `Bearer ${input.accessToken}`, 'x-restli-protocol-version': '2.0.0', 'linkedin-version': LINKEDIN_API_VERSION },
    }, 'videos status', input.timeoutMs);
    if (resp.status === 404) return 'UNAVAILABLE';
    if (resp.status < 200 || resp.status >= 300) throw new ProviderError(resp.status >= 400 && resp.status < 500 ? 'write-rejected' : 'http-status', `videos status returned ${String(resp.status)}`, resp.status);
    let body: { status?: unknown };
    try { body = await resp.json() as { status?: unknown }; } catch { throw new ProviderError('invalid-response', 'videos status returned non-JSON'); }
    return body.status === 'WAITING_UPLOAD' || body.status === 'PROCESSING' || body.status === 'AVAILABLE' || body.status === 'PROCESSING_FAILED' ? body.status : 'UNAVAILABLE';
  }
}
