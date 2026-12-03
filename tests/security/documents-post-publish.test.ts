import { describe, expect, it, vi } from 'vitest';
import { LinkedInRealProvider } from '../../src/auth/linkedin/realProvider.js';

describe('LinkedIn document post publishing', () => {
  it('uses the documented Posts API document media shape and authenticated member owner', async () => {
    const fetcher = vi.fn((_url: string | URL, init: RequestInit) => {
      const payload = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as {
        author: string;
        content: { media: { id: string; title: string } };
      };
      expect(payload.author).toBe('urn:li:person:member-123');
      expect(payload.content.media).toEqual({
        id: 'urn:li:document:D5510AQFx87994pYx0Q',
        title: 'Quarterly report.pdf',
      });
      expect(init.method).toBe('POST');
      expect(init.redirect).toBe('error');
      return Promise.resolve(new Response(null, {
        status: 201,
        headers: { 'x-restli-id': 'urn:li:share:123456789' },
      }));
    });
    const provider = new LinkedInRealProvider(fetcher, 10_000, 5_000);
    const result = await provider.publishPostWithDocument({
      accessToken: 'test-token',
      memberSub: 'member-123',
      text: 'Read the attached report',
      documentUrn: 'urn:li:document:D5510AQFx87994pYx0Q',
      title: 'Quarterly report.pdf',
    });
    expect(result.confirmed).toBe(true);
    expect(result.postUrn).toBe('urn:li:share:123456789');
    const call = fetcher.mock.calls[0];
    expect(call?.[1]?.headers).toEqual({
      authorization: 'Bearer test-token',
      'x-restli-protocol-version': '2.0.0',
      'linkedin-version': '202611',
      'content-type': 'application/json',
    });
  });

  it('treats a server failure as an ambiguous outcome and does not retry', async () => {
    const fetcher = vi.fn(() => Promise.resolve(new Response(null, { status: 503 })));
    const provider = new LinkedInRealProvider(fetcher, 10_000, 5_000);
    await expect(provider.publishPostWithDocument({
      accessToken: 'test-token',
      memberSub: 'member-123',
      text: 'Read the attached report',
      documentUrn: 'urn:li:document:D5510AQFx87994pYx0Q',
      title: 'Quarterly report.pdf',
    })).rejects.toMatchObject({ code: 'http-status' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
