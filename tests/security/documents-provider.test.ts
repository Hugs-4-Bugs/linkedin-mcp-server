import { describe, expect, it, vi } from 'vitest';
import { LinkedInRealDocumentsProvider } from '../../src/auth/linkedin/realDocumentsProvider.js';
import { DocumentUploadInputSchema } from '../../src/auth/linkedin/documentsProvider.js';

describe('LinkedIn Documents API provider safety', () => {
  it('requires explicit confirmation in the document upload tool schema', () => {
    const base = {
      mimeType: 'application/pdf' as const,
      sizeBytes: 4,
      dataBase64: 'JVBERg==',
      title: 'report.pdf',
    };
    expect(DocumentUploadInputSchema.safeParse(base).success).toBe(false);
    expect(DocumentUploadInputSchema.safeParse({ ...base, confirm: false }).success).toBe(false);
    expect(DocumentUploadInputSchema.safeParse({ ...base, confirm: true }).success).toBe(true);
  });

  it('classifies initializeUpload 5xx as ambiguous and does not retry', async () => {
    const fetcher = vi.fn(() => Promise.resolve(new Response(null, { status: 503 })));
    const provider = new LinkedInRealDocumentsProvider(fetcher);
    await expect(provider.initialize({ accessToken: 'secret', memberSub: 'member-1', mimeType: 'application/pdf' }))
      .rejects.toMatchObject({ code: 'http-status', status: 503 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('initializes with owner derived from authenticated member identity and refuses redirects', async () => {
    const fetcher = vi.fn((_url: string | URL, init: RequestInit) => {
      expect(init.redirect).toBe('error');
      return Promise.resolve(new Response(JSON.stringify({
        value: { uploadUrl: 'https://dms-uploads.linkedin.com/upload/signed', document: 'urn:li:document:abc_123', uploadUrlExpiresAt: Date.now() + 60_000 },
      }), { status: 200 }));
    });
    const provider = new LinkedInRealDocumentsProvider(fetcher);
    const result = await provider.initialize({ accessToken: 'secret', memberSub: 'member-1', mimeType: 'application/pdf' });
    expect(result.documentUrn).toBe('urn:li:document:abc_123');
    expect(result.uploadUrlExpiresAt).toBeGreaterThan(Date.now());
    const call = fetcher.mock.calls[0];
    expect(call?.[1]?.redirect).toBe('error');
    expect(call?.[1]?.body).toEqual(JSON.stringify({ initializeUploadRequest: { owner: 'urn:li:person:member-1' } }));
  });

  it('honors a shorter readiness-status timeout instead of using the provider default', async () => {
    const fetcher = vi.fn((_url: string | URL, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => { reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
    }));
    const provider = new LinkedInRealDocumentsProvider(fetcher, 5_000);
    await expect(provider.status({ accessToken: 'secret', documentUrn: 'urn:li:document:abc_123', timeoutMs: 1 }))
      .rejects.toMatchObject({ code: 'timeout' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rejects a provider response with an expired upload URL before transfer', async () => {
    const fetcher = vi.fn(() => Promise.resolve(new Response(JSON.stringify({
      value: {
        uploadUrl: 'https://dms-uploads.linkedin.com/upload/signed',
        document: 'urn:li:document:abc_123',
        uploadUrlExpiresAt: Date.now() - 1,
      },
    }), { status: 200 })));
    const provider = new LinkedInRealDocumentsProvider(fetcher);
    await expect(provider.initialize({ accessToken: 'secret', memberSub: 'member-1', mimeType: 'application/pdf' }))
      .rejects.toMatchObject({ code: 'upload-expired' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('refuses an expired signed URL before sending document bytes', async () => {
    const fetcher = vi.fn();
    const provider = new LinkedInRealDocumentsProvider(fetcher);
    await expect(provider.transfer({
      accessToken: 'secret',
      uploadUrl: 'https://dms-uploads.linkedin.com/upload/signed',
      uploadUrlExpiresAt: Date.now() - 1,
      data: new Uint8Array([1]),
      mimeType: 'application/pdf',
    })).rejects.toMatchObject({ code: 'upload-expired' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects foreign upload URLs before network access', async () => {
    const fetcher = vi.fn();
    const provider = new LinkedInRealDocumentsProvider(fetcher);
    await expect(provider.transfer({ accessToken: 'secret', uploadUrl: 'https://attacker.example/x', uploadUrlExpiresAt: Date.now() + 60_000, data: new Uint8Array([1]), mimeType: 'application/pdf' })).rejects.toThrow(/policy/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('never follows redirects for binary transfer', async () => {
    const fetcher = vi.fn(() => Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://attacker.example' } })));
    const provider = new LinkedInRealDocumentsProvider(fetcher);
    await expect(provider.transfer({ accessToken: 'secret', uploadUrl: 'https://dms-uploads.linkedin.com/upload/signed', uploadUrlExpiresAt: Date.now() + 60_000, data: new Uint8Array([1]), mimeType: 'application/pdf' })).rejects.toThrow();
    const call = fetcher.mock.calls[0];
    expect(call?.[0]).toBe('https://dms-uploads.linkedin.com/upload/signed');
    expect(call?.[1]?.redirect).toBe('error');
    expect(call?.[1]?.headers).toEqual({ authorization: 'Bearer secret', 'content-type': 'application/pdf' });
  });
});
