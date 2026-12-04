/**
 * Mock media provider (issue #40): simulates the DOCUMENTED Images API
 * state machine for deterministic integration tests. Not a live-API
 * claim — every test that uses this labels itself mock-based.
 *
 * State machine mirrors the official statuses:
 *   initialize → WAITING_UPLOAD
 *   transfer   → PROCESSING → AVAILABLE (or PROCESSING_FAILED on
 *                scripted failure)
 *   status     → current status
 *
 * Scriptable failures: transfer rejection, timeout ambiguity, processing
 * failure — the outcomes the tool layer must handle honestly.
 */
import type { LinkedInMediaProvider, MediaUploadInitResult, MediaReadinessResult } from './mediaProvider.js';
import { IMAGE_URN_PATTERN } from './mediaProvider.js';
import { ProviderError } from './provider.js';

export interface MockMediaScript {
  /** Transfer PUT will be refused with 4xx (definite rejection). */
  rejectTransfer?: boolean;
  /** Transfer PUT will throw a timeout ProviderError (ambiguous). */
  timeoutTransfer?: boolean;
  /** Image will end PROCESSING_FAILED instead of AVAILABLE. */
  processingFails?: boolean;
}

export class LinkedInMockMediaProvider implements LinkedInMediaProvider {
  private counter = 0;
  private lastMime = '';
  private readonly images = new Map<string, { status: string; bytes: number }>();

  constructor(private readonly script: MockMediaScript = {}) {}

  async initializeMediaUpload(input: {
    accessToken: string;
    memberSub: string;
    mimeType: string;
  }): Promise<MediaUploadInitResult> {
    // mock: caller identity is irrelevant; mimeType recorded for tests.
    this.lastMime = input.mimeType;
    await Promise.resolve();
    this.counter += 1;
    const urn = `urn:li:image:MOCK${String(this.counter).padStart(6, '0')}`;
    this.images.set(urn, { status: 'WAITING_UPLOAD', bytes: 0 });
    // uploadUrl is a MOCK marker; the tool layer treats it as opaque.
    return {
      imageUrn: urn,
      uploadUrl: `https://mock.linkedin.invalid/dms-uploads/${String(this.counter)}`,
      uploadUrlExpiresAt: Date.now() + 300_000,
    };
  }

  async transferMedia(input: { uploadUrl: string; data: Uint8Array; mimeType: string }): Promise<{ accepted: boolean }> {
    await Promise.resolve();
    const urn = this.urnFromUploadUrl(input.uploadUrl);
    if (urn === undefined || !this.images.has(urn)) {
      throw new ProviderError('write-rejected', 'media transfer refused (unknown upload session)');
    }
    if (this.script.rejectTransfer === true) {
      throw new ProviderError('write-rejected', 'media transfer refused (scripted 400)', 400);
    }
    if (this.script.timeoutTransfer === true) {
      throw new ProviderError('timeout', 'media transfer timed out (scripted ambiguous)');
    }
    const rec = this.images.get(urn);
    if (rec === undefined) throw new ProviderError('invalid-response', 'upload session lost');
    rec.bytes = input.data.byteLength;
    rec.status = this.script.processingFails === true ? 'PROCESSING_FAILED' : 'PROCESSING';
    return { accepted: true };
  }

  async getMediaStatus(input: { accessToken: string; imageUrn: string; timeoutMs?: number | undefined }): Promise<MediaReadinessResult> {
    await Promise.resolve();
    const rec = this.images.get(input.imageUrn);
    if (rec === undefined) return { status: 'UNAVAILABLE' };
    // Simulate processing completion: PROCESSING → AVAILABLE on the next
    // poll (deterministic, no sleeps in tests).
    if (rec.status === 'PROCESSING') {
      rec.status = this.script.processingFails === true ? 'PROCESSING_FAILED' : 'AVAILABLE';
    }
    return { status: rec.status as MediaReadinessResult['status'] };
  }

  /** Testing seam: mint an URN-backed uploadUrl for a known image. */
  private urnFromUploadUrl(url: string): string | undefined {
    const m = /\/dms-uploads\/(\d+)$/.exec(url);
    if (m === null) return undefined;
    const urn = `urn:li:image:MOCK${m[1]?.padStart(6, '0') ?? ''}`;
    return IMAGE_URN_PATTERN.test(urn) ? urn : undefined;
  }
}
