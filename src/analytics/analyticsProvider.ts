/**
 * LinkedIn analytics provider seam (issue #69).
 *
 * The repository supports provenance-safe user imports and calculated
 * summaries. It does NOT currently have the approved Community Management
 * API product/scopes needed for live member/post analytics. This seam
 * makes that boundary explicit and gives a future approved provider a
 * stable contract without inventing live data or retaining restricted
 * member social-activity data indefinitely.
 */
export interface LinkedInAnalyticsMetric {
  readonly metricKey: string;
  readonly value: number;
  readonly recordedFor: string;
  /** Provider observation time, not the local import time. */
  readonly observedAt: string;
}

export interface LinkedInAnalyticsStatus {
  readonly available: boolean;
  readonly providerId: string;
  readonly reason: string;
  readonly requiredProduct: string;
  readonly requiredScopes: readonly string[];
}

export interface LinkedInAnalyticsQuery {
  readonly accessToken: string;
  readonly memberSub: string;
  readonly from: string;
  readonly to: string;
}

export interface LinkedInAnalyticsProvider {
  status(): LinkedInAnalyticsStatus;
  /** Future authorized provider implementation. No live implementation ships. */
  fetchMetrics(input: LinkedInAnalyticsQuery): Promise<readonly LinkedInAnalyticsMetric[]>;
}

export class LinkedInAnalyticsProviderError extends Error {
  constructor(
    message: string,
    readonly code: 'not-available' | 'scope-missing' | 'invalid-response' | 'provider-error',
  ) {
    super(message);
    this.name = 'LinkedInAnalyticsProviderError';
  }
}

export const LINKEDIN_ANALYTICS_REQUIRED_PRODUCT = 'Community Management API';
export const LINKEDIN_ANALYTICS_REQUIRED_SCOPES = [
  'r_member_postAnalytics',
  'r_member_profileAnalytics',
] as const;

export const LINKEDIN_ANALYTICS_UNAVAILABLE_STATUS: LinkedInAnalyticsStatus = {
  available: false,
  providerId: 'linkedin-community-management',
  requiredProduct: LINKEDIN_ANALYTICS_REQUIRED_PRODUCT,
  requiredScopes: LINKEDIN_ANALYTICS_REQUIRED_SCOPES,
  reason:
    'Live LinkedIn member/post analytics are disabled: this application has no verified Community Management API product approval or configured live analytics provider. User-supplied imports with provenance and locally calculated summaries remain available.',
};

/**
 * Fail-closed provider used by every runtime until the owner verifies
 * LinkedIn product approval, scopes and a real provider implementation.
 */
export class LinkedInAnalyticsUnavailableProvider implements LinkedInAnalyticsProvider {
  status(): LinkedInAnalyticsStatus {
    return LINKEDIN_ANALYTICS_UNAVAILABLE_STATUS;
  }

  fetchMetrics(input: LinkedInAnalyticsQuery): Promise<readonly LinkedInAnalyticsMetric[]> {
    void input;
    return Promise.reject(new LinkedInAnalyticsProviderError(
      LINKEDIN_ANALYTICS_UNAVAILABLE_STATUS.reason,
      'not-available',
    ));
  }
}

export function buildLinkedInAnalyticsProvider(): LinkedInAnalyticsProvider {
  return new LinkedInAnalyticsUnavailableProvider();
}
