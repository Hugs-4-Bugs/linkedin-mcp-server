import { describe, expect, it } from 'vitest';
import { capabilitiesTool } from '../../src/tools/draftTools.js';
import type { ToolContext } from '../../src/tools/toolContext.js';

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  const now = Date.now();
  return {
    config: {
      OAUTH_PROVIDER: 'mock',
      LINKEDIN_MEDIA_ENABLED: true,
    } as ToolContext['config'],
    tenant: { tenantId: 'capability-tenant', userId: 'capability-user' },
    vault: {
      get: () => Promise.resolve({
        accessToken: 'mock-access-token',
        expiresAt: now + 60_000,
        scopes: ['openid', 'profile', 'w_member_social'],
        memberSub: 'mock-member',
      }),
    },
    now: () => now,
    ...overrides,
  } as unknown as ToolContext;
}

function report(result: Awaited<ReturnType<typeof capabilitiesTool>>) {
  return (result.structuredContent as { capabilities: { capability: string; status: string; detail: string }[] }).capabilities;
}

describe('capability catalog reflects live versus mock providers', () => {
  it('never advertises mock OAuth publishing or profile data as live LinkedIn access', async () => {
    const capabilities = report(await capabilitiesTool(context({
      mediaProvider: {} as NonNullable<ToolContext['mediaProvider']>,
    })));
    for (const name of ['text-post-publishing', 'profile-reading', 'image-post-publishing']) {
      const item = capabilities.find((x) => x.capability === name);
      expect(item?.status).toBe('disabled');
      expect(item?.detail.toLowerCase()).toContain('mock');
    }
    const scopes = capabilities.find((x) => x.capability === 'granted-scope-visibility');
    expect(scopes?.detail.toLowerCase()).toContain('simulated');
  });

  it('reports configured live capabilities only when the real provider is selected and present', async () => {
    const capabilities = report(await capabilitiesTool(context({
      config: {
        OAUTH_PROVIDER: 'linkedin',
        LINKEDIN_MEDIA_ENABLED: true,
      } as ToolContext['config'],
      mediaProvider: {} as NonNullable<ToolContext['mediaProvider']>,
    })));
    for (const name of ['text-post-publishing', 'profile-reading', 'image-post-publishing']) {
      expect(capabilities.find((x) => x.capability === name)?.status).toBe('available');
    }
  });

  it('does not advertise image publishing when the real media provider is missing', async () => {
    const capabilities = report(await capabilitiesTool(context({
      config: {
        OAUTH_PROVIDER: 'linkedin',
        LINKEDIN_MEDIA_ENABLED: true,
      } as ToolContext['config'],
    })));
    expect(capabilities.find((x) => x.capability === 'image-post-publishing')?.status).toBe('disabled');
  });
});
