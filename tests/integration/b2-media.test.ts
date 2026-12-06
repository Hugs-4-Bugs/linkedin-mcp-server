/**
 * Batch 2 (issue #40) — media publishing pipeline: integration tests
 * against the MOCK media provider (documented Images API state machine,
 * deterministically simulated). NOT live-API validation: every test here
 * is mock-based; live LinkedIn validation requires owner credentials
 * (external blocker, unchanged).
 *
 * Covers: capability gating (fail-closed), input validation, upload
 * lifecycle incl. transfer failure/ambiguity, readiness polling,
 * publish integration (confirm gate, duplicate window, budget, ledger,
 * ambiguous outcomes), text-only regression, and SSRF boundary (caller
 * upload URLs never used).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { LinkedInMockMediaProvider } from '../../src/auth/linkedin/mockMediaProvider.js';
import { LinkedInRealMediaProvider } from '../../src/auth/linkedin/realMediaProvider.js';
import { LinkedInMockProvider } from '../../src/auth/linkedin/mockProvider.js';
import { PostOperationStore } from '../../src/auth/linkedin/postOperationStore.js';
import { uploadMediaTool, publishWithMediaTool, UploadMediaInputSchema } from '../../src/tools/mediaTools.js';
import { capabilitiesTool } from '../../src/tools/draftTools.js';
import type { ToolContext } from '../../src/tools/toolContext.js';
import { TokenBucket } from '../../src/usage/tokenBucket.js';
import { SqlPostOperationStore, SqlPublishBudget } from '../../src/auth/linkedin/sqlPublishStores.js';

const DIR = mkdtempSync(join(tmpdir(), 'lkm-b2-'));
let exec: SqliteExecutor;
let postOps: PostOperationStore;

const T = { tenantId: 't-media', userId: 'u-media' };

/** Full mock OAuth: code -> exchange -> minted token (publish-capable). */
async function mintedMockToken(scopes: readonly string[] = ['openid', 'w_member_social']): Promise<{
  token: string;
  memberSub: string;
  provider: LinkedInMockProvider;
}> {
  const provider = new LinkedInMockProvider();
  const code = provider.issueCode(scopes);
  const result = await provider.exchangeCode({ code, redirectUri: 'http://127.0.0.1:3333/auth/callback', clientId: 'c', clientSecret: 's' });
  return { token: result.accessToken, memberSub: result.memberId, provider };
}

function ctx(over: Partial<ToolContext> & { media?: Partial<Parameters<typeof capabilitiesTool>[0]> } = {}): ToolContext {
  return {
    tenant: T,
    config: { LINKEDIN_MEDIA_ENABLED: true } as ToolContext['config'],
    vault: {
      get: async () => {
        await Promise.resolve();
        return {
          accessToken: 'tok',
          expiresAt: Date.now() + 3_600_000,
          scopes: ['openid', 'w_member_social'],
          memberSub: 'media-member',
        };
      },
    },
    callBudget: new TokenBucket({ key: 'k', capacity: 10, windowMs: 86_400_000 }),
    publishBudget: new TokenBucket({ key: 'p', capacity: 10, windowMs: 86_400_000 }),
    postOps,
    now: () => Date.now(),
    ...over,
  } as unknown as ToolContext;
}

beforeAll(async () => {
  exec = new SqliteExecutor(join(DIR, 'media.db'));
  await applyMigrations(exec);
  postOps = new PostOperationStore({ duplicateWindowMs: 600_000 });
});

afterAll(async () => {
  await exec.close();
  rmSync(DIR, { recursive: true, force: true });
});

const BYTES_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jLuoAAAAASUVORK5CYII=';
const BYTES = new Uint8Array(Buffer.from(BYTES_B64, 'base64'));

describe('capability gating (fail-closed)', () => {
  it('requires explicit confirmation before image asset upload', () => {
    expect(UploadMediaInputSchema.safeParse({
      kind: 'image',
      mimeType: 'image/png',
      sizeBytes: BYTES.byteLength,
      dataBase64: BYTES_B64,
    }).success).toBe(false);
    expect(UploadMediaInputSchema.safeParse({
      kind: 'image',
      confirm: false,
      mimeType: 'image/png',
      sizeBytes: BYTES.byteLength,
      dataBase64: BYTES_B64,
    }).success).toBe(false);
  });

  it('media disabled by config → both tools refuse with not-available, provider never touched', async () => {
    const media = new LinkedInMockMediaProvider();
    const c = ctx({
      config: { LINKEDIN_MEDIA_ENABLED: false } as ToolContext['config'],
      mediaProvider: media,
    });
    const up = await uploadMediaTool(c, { kind: 'image', confirm: true, mimeType: 'image/png', sizeBytes: BYTES.byteLength, dataBase64: BYTES_B64 });
    expect(up.isError).toBe(true);
    expect(JSON.parse(up.content[0]?.text ?? '{}').code).toBe('not-available');
    const pub = await publishWithMediaTool(c, { text: 'x', mediaUrn: 'urn:li:image:A1', confirm: true });
    expect(JSON.parse(pub.content[0]?.text ?? '{}').code).toBe('not-available');
  });

  it('media enabled but provider absent → not-available (never guessed)', async () => {
    const c = ctx({ mediaProvider: undefined });
    const up = await uploadMediaTool(c, { kind: 'image', confirm: true, mimeType: 'image/png', sizeBytes: BYTES.byteLength, dataBase64: BYTES_B64 });
    expect(JSON.parse(up.content[0]?.text ?? '{}').code).toBe('not-available');
  });

  it('capability catalog reports image publishing honestly in both states', async () => {
    const liveMediaProvider = {} as NonNullable<ToolContext['mediaProvider']>;
    const on = await capabilitiesTool(ctx({
      config: { OAUTH_PROVIDER: 'linkedin', LINKEDIN_MEDIA_ENABLED: true } as ToolContext['config'],
      mediaProvider: liveMediaProvider,
    }));
    const capsOn = (on.structuredContent as { capabilities: { capability: string; status: string }[] }).capabilities;
    expect(Object.fromEntries(capsOn.map((x) => [x.capability, x.status]))['image-post-publishing']).toBe('available');
    const off = await capabilitiesTool(ctx({
      config: { OAUTH_PROVIDER: 'linkedin', LINKEDIN_MEDIA_ENABLED: false } as ToolContext['config'],
      mediaProvider: liveMediaProvider,
    }));
    const capsOff = (off.structuredContent as { capabilities: { capability: string; status: string }[] }).capabilities;
    expect(Object.fromEntries(capsOff.map((x) => [x.capability, x.status]))['image-post-publishing']).toBe('disabled');
  });

  it('scope-missing connection → upload refused before any provider call', async () => {
    const media = new LinkedInMockMediaProvider();
    const c = ctx({
      mediaProvider: media,
      vault: {
        get: async () => {
          await Promise.resolve();
          return { accessToken: 't', expiresAt: Date.now() + 3_600_000, scopes: ['openid'], memberSub: 'm' };
        },
      } as unknown as ToolContext['vault'],
    });
    const up = await uploadMediaTool(c, { kind: 'image', confirm: true, mimeType: 'image/png', sizeBytes: BYTES.byteLength, dataBase64: BYTES_B64 });
    expect(JSON.parse(up.content[0]?.text ?? '{}').code).toBe('scope-missing');
  });
});

describe('input validation (before ANY provider interaction)', () => {
  it('unsupported mime → validation refusal', async () => {
    const c = ctx({ mediaProvider: new LinkedInMockMediaProvider() });
    const up = await uploadMediaTool(c, { kind: 'image', confirm: true, mimeType: 'image/webp' as 'image/png', sizeBytes: BYTES.byteLength, dataBase64: BYTES_B64 });
    expect(JSON.parse(up.content[0]?.text ?? '{}').code).toBe('validation');
  });

  it('rejects malformed base64 and mismatched image signatures before provider calls', async () => {
    const media = new LinkedInMockMediaProvider();
    const initializeSpy = vi.spyOn(media, 'initializeMediaUpload');
    const c = ctx({ mediaProvider: media });
    const malformed = await uploadMediaTool(c, {
      kind: 'image', confirm: true, mimeType: 'image/png', sizeBytes: 3, dataBase64: 'AAA!A',
    });
    expect(JSON.parse(malformed.content[0]?.text ?? '{}').code).toBe('validation');
    const wrongSignature = await uploadMediaTool(c, {
      kind: 'image', confirm: true, mimeType: 'image/png', sizeBytes: 5,
      dataBase64: Buffer.from([1, 2, 3, 4, 5]).toString('base64'),
    });
    expect(JSON.parse(wrongSignature.content[0]?.text ?? '{}').code).toBe('validation');
    expect(initializeSpy).not.toHaveBeenCalled();
  });

  it('size mismatch (declared vs received) → validation refusal', async () => {
    const c = ctx({ mediaProvider: new LinkedInMockMediaProvider() });
    const up = await uploadMediaTool(c, { kind: 'image', confirm: true, mimeType: 'image/png', sizeBytes: 99, dataBase64: BYTES_B64 });
    expect(JSON.parse(up.content[0]?.text ?? '{}').code).toBe('validation');
  });

  it('oversize declared → validation refusal', async () => {
    const c = ctx({ mediaProvider: new LinkedInMockMediaProvider() });
    const up = await uploadMediaTool(c, { kind: 'image', confirm: true, mimeType: 'image/png', sizeBytes: 21 * 1024 * 1024, dataBase64: 'AAAA' });
    expect(JSON.parse(up.content[0]?.text ?? '{}').code).toBe('validation');
  });

  it('invalid mediaUrn in publish → validation refusal', async () => {
    const c = ctx({ mediaProvider: new LinkedInMockMediaProvider() });
    const pub = await publishWithMediaTool(c, { text: 'x', mediaUrn: 'https://evil.example/thing', confirm: true });
    expect(JSON.parse(pub.content[0]?.text ?? '{}').code).toBe('validation');
  });
});

describe('upload lifecycle (mock provider state machine)', () => {
  it('happy path: initialize → transfer → AVAILABLE, returns imageUrn', async () => {
    const c = ctx({ mediaProvider: new LinkedInMockMediaProvider() });
    const up = await uploadMediaTool(c, { kind: 'image', confirm: true, mimeType: 'image/png', sizeBytes: BYTES.byteLength, dataBase64: BYTES_B64 });
    expect(up.isError).toBeFalsy();
    const body = up.structuredContent as { imageUrn: string; status: string };
    expect(body.imageUrn).toMatch(/^urn:li:image:/);
    expect(body.status).toBe('AVAILABLE');
  });

  it('definite transfer rejection → write-rejected (no URN handed out)', async () => {
    const c = ctx({ mediaProvider: new LinkedInMockMediaProvider({ rejectTransfer: true }) });
    const up = await uploadMediaTool(c, { kind: 'image', confirm: true, mimeType: 'image/png', sizeBytes: BYTES.byteLength, dataBase64: BYTES_B64 });
    expect(up.isError).toBe(true);
    expect(JSON.parse(up.content[0]?.text ?? '{}').code).toBe('write-rejected');
  });

  it('ambiguous transfer (timeout) → ambiguous with no-blind-retry warning', async () => {
    const c = ctx({ mediaProvider: new LinkedInMockMediaProvider({ timeoutTransfer: true }) });
    const up = await uploadMediaTool(c, { kind: 'image', confirm: true, mimeType: 'image/png', sizeBytes: BYTES.byteLength, dataBase64: BYTES_B64 });
    const body = JSON.parse(up.content[0]?.text ?? '{}');
    expect(body.code).toBe('ambiguous');
    expect(body.detail).toMatch(/Do NOT blindly retry/);
  });

  it('processing failure → processing-failed, never an URN-as-success', async () => {
    const c = ctx({ mediaProvider: new LinkedInMockMediaProvider({ processingFails: true }) });
    const up = await uploadMediaTool(c, { kind: 'image', confirm: true, mimeType: 'image/png', sizeBytes: BYTES.byteLength, dataBase64: BYTES_B64 });
    expect(up.isError).toBe(true);
    expect(JSON.parse(up.content[0]?.text ?? '{}').code).toBe('processing-failed');
  });
});

describe('publish integration (confirm/budget/ledger/ambiguity)', () => {
  it('confirm=false → confirmation-required, nothing published', async () => {
    const c = ctx({ mediaProvider: new LinkedInMockMediaProvider() });
    const pub = await publishWithMediaTool(c, { text: 'hello media', mediaUrn: 'urn:li:image:A1', confirm: false });
    expect(JSON.parse(pub.content[0]?.text ?? '{}').code).toBe('confirmation-required');
  });

  it('budget exhausted → rate-limited before any publish attempt', async () => {
    const media = new LinkedInMockMediaProvider();
    const c = ctx({ mediaProvider: media, publishBudget: new TokenBucket({ key: 'p', capacity: 0, windowMs: 86_400_000 }) });
    const pub = await publishWithMediaTool(c, { text: 'budget', mediaUrn: 'urn:li:image:A1', confirm: true });
    expect(JSON.parse(pub.content[0]?.text ?? '{}').code).toBe('rate-limited');
  });

  it('not-ready media → media-not-ready, no publish attempted', async () => {
    const media = new LinkedInMockMediaProvider();
    const c = ctx({ mediaProvider: media });
    // URN that was never uploaded → status UNAVAILABLE.
    const pub = await publishWithMediaTool(c, { text: 'stale', mediaUrn: 'urn:li:image:NOPE', confirm: true });
    expect(JSON.parse(pub.content[0]?.text ?? '{}').code).toBe('media-not-ready');
  });

  it('uses the persistent publish budget and closes the SQL ledger with its returned hash', async () => {
    const { token, memberSub, provider: oauth } = await mintedMockToken();
    const media = new LinkedInMockMediaProvider();
    const sqlOps = new SqlPostOperationStore(exec, 600_000);
    const sqlBudget = new SqlPublishBudget(exec, 10, 86_400_000);
    const c = ctx({
      mediaProvider: media,
      provider: oauth,
      postOps: sqlOps,
      publishBudgetSql: sqlBudget,
      vault: {
        get: () => Promise.resolve({
          accessToken: token,
          expiresAt: Date.now() + 3_600_000,
          scopes: ['openid', 'w_member_social'],
          memberSub,
        }),
      } as unknown as ToolContext['vault'],
    });
    const up = await uploadMediaTool(c, {
      kind: 'image', confirm: true, mimeType: 'image/png', sizeBytes: BYTES.byteLength, dataBase64: BYTES_B64,
    });
    const imageUrn = (up.structuredContent as { imageUrn: string }).imageUrn;
    const published = await publishWithMediaTool(c, {
      text: 'persistent media ledger', mediaUrn: imageUrn, confirm: true,
    });
    expect(published.isError).toBeFalsy();
    const rows = await exec.query({
      sql: 'SELECT state FROM publish_operations WHERE tenant_id = $1',
      params: [T.tenantId],
    });
    expect(rows).toHaveLength(1);
    expect(String(rows[0]?.state)).toBe('success');
    const budgetRows = await exec.query({
      sql: 'SELECT hits FROM publish_budgets WHERE tenant_id = $1',
      params: [T.tenantId],
    });
    expect(budgetRows).toHaveLength(1);
    expect(JSON.parse(String(budgetRows[0]?.hits))).toHaveLength(1);
  });

  it('successful publish: verified URN returned; duplicate refused', async () => {
    const { token, memberSub, provider: oauth } = await mintedMockToken();
    const media = new LinkedInMockMediaProvider();
    const c = ctx({
      mediaProvider: media,
      provider: oauth,
      vault: {
        get: async () => {
          await Promise.resolve();
          return { accessToken: token, expiresAt: Date.now() + 3_600_000, scopes: ['openid', 'w_member_social'], memberSub };
        },
      } as unknown as ToolContext['vault'],
    });
    const up = await uploadMediaTool(c, { kind: 'image', confirm: true, mimeType: 'image/png', sizeBytes: BYTES.byteLength, dataBase64: BYTES_B64 });
    const mine = (up.structuredContent as { imageUrn: string }).imageUrn;
    const pub = await publishWithMediaTool(c, { text: 'with media', mediaUrn: mine, confirm: true });
    expect(pub.isError).toBeFalsy();
    const body = pub.structuredContent as { published: boolean; media: string };
    expect(body.published).toBe(true);
    expect(body.media).toBe(mine);
    // Identical text+media within the window: duplicate.
    const dup = await publishWithMediaTool(c, { text: 'with media', mediaUrn: mine, confirm: true });
    const dupBody = JSON.parse(dup.content[0]?.text ?? '{}') as { code?: string };
    expect(dupBody.code).toMatch(/duplicate/);
  });
});

describe('SSRF boundary', () => {
  it('caller-supplied upload URLs are never used: transfer only accepts URLs OUR initialize produced', async () => {
    const media = new LinkedInMockMediaProvider();
    // Direct provider-level proof: a foreign uploadUrl is rejected by the
    // mock (unknown session) — the REAL provider only ever passes URLs
    // obtained from LinkedIn's initialize response; tool arguments
    // contain no URL field at all (schema has data, not URLs).
    await expect(
      media.transferMedia({ uploadUrl: 'https://attacker.example/upload', data: BYTES, mimeType: 'image/png' }),
    ).rejects.toMatchObject({ code: 'write-rejected' });
    // And the tool schema itself has no URL input.
    const schemaKeys = Object.keys(UploadMediaInputSchema.shape);
    expect(schemaKeys).not.toContain('url');
    expect(schemaKeys).toContain('dataBase64');
  });
});



describe('text-only publish regression (mock)', () => {
  it('plain text publishing contract untouched: duplicate window still enforced for plain text', () => {
    const store = new PostOperationStore({ duplicateWindowMs: 600_000 });
    store.enter(T.tenantId, 'plain regression');
    let reason: string | undefined;
    try {
      store.enter(T.tenantId, 'plain regression');
    } catch (err) {
      reason = (err as { reason?: string }).reason;
    }
    expect(reason).toBe('in-flight');
    store.exit(T.tenantId, 'plain regression', 'success');
    // Within the window, identical plain text is refused (recent-identical).
    let reason2: string | undefined;
    try {
      store.enter(T.tenantId, 'plain regression');
    } catch (err) {
      reason2 = (err as { reason?: string }).reason;
    }
    expect(reason2).toBe('recent-identical');
  });
});


describe('bounded readiness deadline', () => {
  it('does not let slow readiness polling exceed the overall lifecycle deadline', async () => {
    const base = Date.now();
    let readinessRequested = false;
    const media = new LinkedInMockMediaProvider();
    media.getMediaStatus = () => {
      readinessRequested = true;
      return Promise.resolve({ status: 'PROCESSING' });
    };
    const result = await uploadMediaTool(ctx({
      mediaProvider: media,
      now: () => readinessRequested ? base + 60_001 : base,
    }), {
      kind: 'image', confirm: true,
      mimeType: 'image/png',
      sizeBytes: BYTES.byteLength,
      dataBase64: BYTES_B64,
    });
    expect(JSON.parse(result.content[0]?.text ?? '{}').code).toBe('readiness-timeout');
    expect(result.structuredContent?.imageUrn).toMatch(/^urn:li:image:/);
    expect(result.structuredContent?.status).toBe('PROCESSING');
  });
});

describe('signed upload URL expiry enforcement', () => {
  it('does not report an upload as ready when the transfer provider did not accept it', async () => {
    const media = new LinkedInMockMediaProvider();
    media.transferMedia = () => Promise.resolve({ accepted: false });
    const status = vi.spyOn(media, 'getMediaStatus');
    const result = await uploadMediaTool(ctx({ mediaProvider: media }), {
      kind: 'image', confirm: true,
      mimeType: 'image/png',
      sizeBytes: BYTES.byteLength,
      dataBase64: BYTES_B64,
    });
    expect(JSON.parse(result.content[0]?.text ?? '{}').code).toBe('transfer-rejected');
    expect(status).not.toHaveBeenCalled();
  });

  it('refuses an expired provider URL before transferring any image bytes', async () => {
    const media = new LinkedInMockMediaProvider();
    const initialize = media.initializeMediaUpload.bind(media);
    media.initializeMediaUpload = async (input) => ({
      ...await initialize(input),
      uploadUrlExpiresAt: Date.now() - 1,
    });
    const transfer = vi.spyOn(media, 'transferMedia');
    const result = await uploadMediaTool(ctx({ mediaProvider: media }), {
      kind: 'image', confirm: true,
      mimeType: 'image/png',
      sizeBytes: BYTES.byteLength,
      dataBase64: BYTES_B64,
    });
    expect(JSON.parse(result.content[0]?.text ?? '{}').code).toBe('expired-upload-url');
    expect(transfer).not.toHaveBeenCalled();
  });
});

describe('real Images API write transport safety', () => {
  it('initializeUpload refuses redirects and never follows a redirect target', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string | URL, init: RequestInit) => {
      seen.push({ url: String(url), init });
      await Promise.resolve();
      return new Response(null, { status: 302, headers: { location: 'https://attacker.example/collect' } });
    }) as unknown as typeof fetch;
    const provider = new LinkedInRealMediaProvider(fetchImpl);
    await expect(provider.initializeMediaUpload({
      accessToken: 'test-token', memberSub: 'member-1', mimeType: 'image/png',
    })).rejects.toMatchObject({ code: 'invalid-response' });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.init.redirect).toBe('error');
    expect(seen[0]?.url).toContain('/rest/images?action=initializeUpload');
  });

  it('uses the documented legacy status GET when versioned read is forbidden to w_member_social-only tokens', async () => {
    const seen: RequestInit[] = [];
    const fetchImpl = ((_: string | URL, init: RequestInit) => {
      seen.push(init);
      return Promise.resolve(seen.length === 1
        ? new Response(null, { status: 403 })
        : new Response(JSON.stringify({ status: 'AVAILABLE' }), { status: 200 }));
    }) as unknown as typeof fetch;
    const provider = new LinkedInRealMediaProvider(fetchImpl);
    await expect(provider.getMediaStatus({
      accessToken: 'test-token',
      imageUrn: 'urn:li:image:abc',
    })).resolves.toEqual({ status: 'AVAILABLE' });
    expect(seen).toHaveLength(2);
    expect(new Headers(seen[0]?.headers).get('linkedin-version')).toBeTruthy();
    expect(new Headers(seen[1]?.headers).get('linkedin-version')).toBeNull();
    expect(seen.every((request) => request.redirect === 'error')).toBe(true);
  });

  it('rejects image status redirects without following their target', async () => {
    const seen: RequestInit[] = [];
    const fetchImpl = ((_: string | URL, init: RequestInit) => {
      seen.push(init);
      return Promise.resolve(new Response(null, {
        status: 302,
        headers: { location: 'https://attacker.example/collect' },
      }));
    }) as unknown as typeof fetch;
    const provider = new LinkedInRealMediaProvider(fetchImpl);
    await expect(provider.getMediaStatus({
      accessToken: 'test-token',
      imageUrn: 'urn:li:image:abc',
    })).rejects.toMatchObject({ code: 'invalid-response' });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.redirect).toBe('error');
  });

  it('fails closed when initializeUpload omits or returns an expired uploadUrlExpiresAt', async () => {
    for (const value of [
      { uploadUrl: 'https://www.linkedin.com/dms-uploads/abc?sig=secret', image: 'urn:li:image:abc' },
      { uploadUrlExpiresAt: Date.now() - 1, uploadUrl: 'https://www.linkedin.com/dms-uploads/abc?sig=secret', image: 'urn:li:image:abc' },
    ]) {
      const fetchImpl = (() => Promise.resolve(new Response(JSON.stringify({ value }), { status: 200 }))) as unknown as typeof fetch;
      const provider = new LinkedInRealMediaProvider(fetchImpl);
      await expect(provider.initializeMediaUpload({
        accessToken: 'test-token', memberSub: 'member-1', mimeType: 'image/png',
      })).rejects.toMatchObject({ code: 'invalid-response' });
    }
  });

});
