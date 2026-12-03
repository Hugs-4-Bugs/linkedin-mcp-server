import { describe, expect, it, vi } from 'vitest';
import { LinkedInRealDocumentsProvider } from '../../src/auth/linkedin/realDocumentsProvider.js';

describe('LinkedIn Documents API provider safety', () => {
  it('initializes with owner derived from authenticated member identity and refuses redirects', async () => {
    const fetcher = vi.fn(async (_url: string | URL, init: RequestInit) => new Response(JSON.stringify({
      value: { uploadUrl: 'https://dms-uploads.linkedin.com/upload/signed', document: 'urn:li:document:abc_123' },
    }), { status: 200 }));
    const provider = new LinkedInRealDocumentsProvider(fetcher as unknown as typeof fetch);
    const result = await provider.initialize({ accessToken: 'secret', memberSub: 'member-1', mimeType: 'application/pdf' });
    expect(result.documentUrn).toBe('urn:li:document:abc_123');
    const init = fetcher.mock.calls[0]?.[1] as RequestInit;
    expect(init.redirect).toBe('error');
    expect(String(init.body)).toContain('urn:li:person:member-1');
  });

  it('rejects foreign upload URLs before network access', async () => {
    const fetcher = vi.fn();
    const provider = new LinkedInRealDocumentsProvider(fetcher as unknown as typeof fetch);
    await expect(provider.transfer({ uploadUrl: 'https://attacker.example/x', data: new Uint8Array([1]), mimeType: 'application/pdf' })).rejects.toThrow(/policy/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('never follows redirects for binary transfer', async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://attacker.example' } }));
    const provider = new LinkedInRealDocumentsProvider(fetcher as unknown as typeof fetch);
    await expect(provider.transfer({ uploadUrl: 'https://dms-uploads.linkedin.com/upload/signed', data: new Uint8Array([1]), mimeType: 'application/pdf' })).rejects.toMatchObject({ code: 'write-rejected' });
    expect((fetcher.mock.calls[0]?.[1] as RequestInit).redirect).toBe('error');
  });
});
