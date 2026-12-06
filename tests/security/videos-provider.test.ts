import { describe, expect, it, vi } from 'vitest';
import { LinkedInRealVideosProvider, VideoUploadInputSchema, VIDEO_MIN_BYTES } from '../../src/auth/linkedin/realVideosProvider.js';
import { LinkedInRealProvider } from '../../src/auth/linkedin/realProvider.js';

describe('LinkedIn Videos API multipart provider', () => {
  it('requires explicit confirmation in the video upload tool schema', () => {
    const base = {
      mimeType: 'video/mp4' as const,
      sizeBytes: VIDEO_MIN_BYTES,
      dataBase64: Buffer.alloc(VIDEO_MIN_BYTES).toString('base64'),
      title: 'Confirmed upload',
    };
    expect(VideoUploadInputSchema.safeParse(base).success).toBe(false);
    expect(VideoUploadInputSchema.safeParse({ ...base, confirm: false }).success).toBe(false);
    expect(VideoUploadInputSchema.safeParse({ ...base, confirm: true }).success).toBe(true);
  });

  it('classifies initializeUpload 5xx as ambiguous and does not retry', async () => {
    const fetcher = vi.fn(() => Promise.resolve(new Response(null, { status: 503 })));
    const provider = new LinkedInRealVideosProvider(fetcher);
    await expect(provider.initialize({ accessToken: 'secret', memberSub: 'member-1', sizeBytes: 100_000 }))
      .rejects.toMatchObject({ code: 'http-status', status: 503 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('derives the member owner and validates multipart upload instructions', async () => {
    const fetcher = vi.fn((_url: string | URL, init: RequestInit) => {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { initializeUploadRequest?: { owner?: string; fileSizeBytes?: number } };
      expect(body.initializeUploadRequest).toEqual({ owner: 'urn:li:person:member-1', fileSizeBytes: 100_000, uploadCaptions: false, uploadThumbnail: false });
      expect(init.redirect).toBe('error');
      return Promise.resolve(new Response(JSON.stringify({
        value: {
          video: 'urn:li:video:abc_123',
          uploadToken: 'opaque-token',
          uploadUrlsExpireAt: Date.now() + 60_000,
          uploadInstructions: [{ uploadUrl: 'https://www.linkedin.com/dms-uploads/video/part', firstByte: 0, lastByte: 99_999 }],
        },
      }), { status: 200 }));
    });
    const provider = new LinkedInRealVideosProvider(fetcher);
    const result = await provider.initialize({ accessToken: 'secret', memberSub: 'member-1', sizeBytes: 100_000 });
    expect(result.videoUrn).toBe('urn:li:video:abc_123');
    expect(result.uploadUrlsExpireAt).toBeGreaterThan(Date.now());
    expect(result.instructions).toHaveLength(1);
  });

  it('rejects an already-expired initializeUpload response', async () => {
    const fetcher = vi.fn(() => Promise.resolve(new Response(JSON.stringify({
      value: {
        video: 'urn:li:video:abc_123',
        uploadToken: 'opaque-token',
        uploadUrlsExpireAt: Date.now() - 1,
        uploadInstructions: [{ uploadUrl: 'https://www.linkedin.com/dms-uploads/video/part', firstByte: 0, lastByte: 99_999 }],
      },
    }), { status: 200 })));
    const provider = new LinkedInRealVideosProvider(fetcher);
    await expect(provider.initialize({ accessToken: 'secret', memberSub: 'member-1', sizeBytes: 100_000 }))
      .rejects.toMatchObject({ code: 'upload-expired' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('stops multipart transfer if signed URLs expire between parts', async () => {
    let now = 1_000;
    const fetcher = vi.fn(() => {
      now = 2_000;
      return Promise.resolve(new Response(null, { status: 200, headers: { etag: '"part-1"' } }));
    });
    const provider = new LinkedInRealVideosProvider(fetcher, 30_000, () => now);
    await expect(provider.uploadParts({
      instructions: [
        { uploadUrl: 'https://www.linkedin.com/dms-uploads/video/part-1', firstByte: 0, lastByte: 3 },
        { uploadUrl: 'https://www.linkedin.com/dms-uploads/video/part-2', firstByte: 4, lastByte: 7 },
      ],
      data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      uploadUrlsExpireAt: 1_500,
    })).rejects.toMatchObject({ code: 'upload-expired' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('honors a shorter readiness-status timeout instead of using the provider default', async () => {
    const fetcher = vi.fn((_url: string | URL, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => { reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
    }));
    const provider = new LinkedInRealVideosProvider(fetcher, 5_000);
    await expect(provider.status({ accessToken: 'secret', videoUrn: 'urn:li:video:abc_123', timeoutMs: 1 }))
      .rejects.toMatchObject({ code: 'timeout' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('uploads exact byte ranges and captures ETags in part order', async () => {
    const fetcher = vi.fn(() => Promise.resolve(new Response(null, { status: 200, headers: { etag: '"part-1"' } })));
    const provider = new LinkedInRealVideosProvider(fetcher);
    const ids = await provider.uploadParts({
      instructions: [{ uploadUrl: 'https://www.linkedin.com/dms-uploads/video/part', firstByte: 0, lastByte: 3 }],
      data: new Uint8Array([1, 2, 3, 4]),
      uploadUrlsExpireAt: Date.now() + 60_000,
    });
    expect(ids).toEqual(['part-1']);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe('error');
    expect(fetcher.mock.calls[0]?.[1]?.headers).toEqual({ 'content-type': 'application/octet-stream' });
  });

  it('refuses foreign URLs and malformed ranges before network access', async () => {
    const fetcher = vi.fn();
    const provider = new LinkedInRealVideosProvider(fetcher);
    await expect(provider.uploadParts({
      instructions: [{ uploadUrl: 'https://attacker.example/part', firstByte: 0, lastByte: 3 }],
      data: new Uint8Array([1, 2, 3, 4]),
      uploadUrlsExpireAt: Date.now() + 60_000,
    })).rejects.toThrow(/URL|range/);
    await expect(provider.uploadParts({
      instructions: [{ uploadUrl: 'https://www.linkedin.com/dms-uploads/video/part', firstByte: 1, lastByte: 3 }],
      data: new Uint8Array([1, 2, 3, 4]),
      uploadUrlsExpireAt: Date.now() + 60_000,
    })).rejects.toThrow(/byte ranges/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('publishes a video with the documented Posts API media shape', async () => {
    const fetcher = vi.fn((_url: string | URL, init: RequestInit) => {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { author: string; content: { media: { id: string; title: string } } };
      expect(body.author).toBe('urn:li:person:member-1');
      expect(body.content.media).toEqual({ id: 'urn:li:video:abc_123', title: 'Demo.mp4' });
      return Promise.resolve(new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:123' } }));
    });
    const provider = new LinkedInRealProvider(fetcher, 10_000, 5_000);
    const result = await provider.publishPostWithVideo({
      accessToken: 'secret', memberSub: 'member-1', text: 'Demo video', videoUrn: 'urn:li:video:abc_123', title: 'Demo.mp4',
    });
    expect(result.confirmed).toBe(true);
    expect(result.postUrn).toBe('urn:li:share:123');
  });
});
