import { describe, expect, it } from 'vitest';
import {
  LinkedInAnalyticsProviderError,
  LinkedInAnalyticsUnavailableProvider,
  LINKEDIN_ANALYTICS_REQUIRED_PRODUCT,
  LINKEDIN_ANALYTICS_REQUIRED_SCOPES,
} from '../../src/analytics/analyticsProvider.js';
import { analyticsStatusTool } from '../../src/tools/batch5Tools.js';
import type { ToolContext } from '../../src/tools/toolContext.js';

describe('approval-gated LinkedIn analytics provider seam (issue #69)', () => {
  it('reports unavailable until product approval and a real provider are supplied', () => {
    const provider = new LinkedInAnalyticsUnavailableProvider();
    const status = provider.status();
    expect(status.available).toBe(false);
    expect(status.requiredProduct).toBe(LINKEDIN_ANALYTICS_REQUIRED_PRODUCT);
    expect(status.requiredScopes).toEqual(LINKEDIN_ANALYTICS_REQUIRED_SCOPES);
    expect(status.reason).toMatch(/no verified Community Management API product approval/i);
  });

  it('fails closed instead of fabricating or fetching live analytics', async () => {
    const provider = new LinkedInAnalyticsUnavailableProvider();
    await expect(provider.fetchMetrics({
      accessToken: 'must-not-be-used',
      memberSub: 'member-123',
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T00:00:00.000Z',
    })).rejects.toBeInstanceOf(LinkedInAnalyticsProviderError);
    await expect(provider.fetchMetrics({
      accessToken: 'must-not-be-used',
      memberSub: 'member-123',
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T00:00:00.000Z',
    })).rejects.toMatchObject({ code: 'not-available' });
  });

  it('surfaces provider capability and required scopes through the MCP status tool', () => {
    const provider = new LinkedInAnalyticsUnavailableProvider();
    const ctx = {
      analyticsProvider: provider,
      metrics: {},
    } as unknown as ToolContext;
    const result = analyticsStatusTool(ctx);
    const payload = JSON.parse(String(result.content[0]?.text)) as {
      liveLinkedInAnalyticsAvailable: boolean;
      liveApiProvider: string;
      liveApiReason: string;
      requiredProduct: string;
      requiredScopes: string[];
    };
    expect(payload.liveLinkedInAnalyticsAvailable).toBe(false);
    expect(payload.liveApiProvider).toBe('linkedin-community-management');
    expect(payload.requiredProduct).toBe(LINKEDIN_ANALYTICS_REQUIRED_PRODUCT);
    expect(payload.requiredScopes).toEqual([...LINKEDIN_ANALYTICS_REQUIRED_SCOPES]);
    expect(payload.liveApiReason).toMatch(/no verified Community Management API product approval/i);
  });
});
