# Batch 5 (issue #43) — Official LinkedIn API Feasibility Investigation

Investigation date: 2026-11-29. All evidence is from LinkedIn's OFFICIAL documentation (Microsoft Learn hosts the LinkedIn API docs; linkedin.com help/legal pages). No vendor-blog claims were relied upon. Every capability below is classified as: **Publicly documented API**, **Approval/partner-gated API**, **Closed/Unavailable to this integration**, or **Prohibited use case**.

## 1. Ordinary member inbox access (reading DMs) — ❌ NOT AVAILABLE

- Official Microsoft Q&A answer (the official docs-maintained answer channel): "Direct, general-purpose access to a personal LinkedIn inbox from a custom project is **not described** in the provided documentation." and "Generic, full access to a user's LinkedIn inbox (fetch all direct messages, send arbitrary DMs to any user) from a custom project is **not described here**."
  - Evidence: https://learn.microsoft.com/en-us/answers/questions/5872179/can-i-fetch-linkedin-inbox-direct-messages-to-my-p
- The official permissions catalog ("Getting Access to LinkedIn APIs") lists the Open Permissions (profile, email, w_member_social) and partner-gated programs (Sales/SNAP, Talent/RSC, Compliance-closed). **No messaging/inbox permission exists in the Marketing API permissions table at all.**
  - Evidence: https://learn.microsoft.com/en-us/linkedin/shared/authentication/getting-access?view=li-lms-2026-11
  - Evidence: https://learn.microsoft.com/en-us/linkedin/marketing/increasing-access?view=li-lms-2026-11
- Classification: **Closed/Unavailable to this integration** (no self-serve, no vetted product for member inbox reads).

## 2. Messaging / sending / replying (member-to-member DMs) — ❌ NOT AVAILABLE to this integration

- The only official messaging paths identified:
  - "Messages API – to send messages to existing connections" / "Invitation API – to send invitations to connect" — described only in the Q&A answer as LinkedIn "Communications APIs" with eligibility details explicitly NOT published ("permissions, partner programs, rate limits, etc. are not in the provided text"). No product page, permission, or application form for them exists in the current Marketing API docs.
  - Message Ads / Conversation Ads — paid ad products (ad-account delivery), not member messaging; Message Ads discontinued (May 2023) in favor of Conversation Ads. Not applicable to a personal assistant integration.
  - Recruiter InMail History APIs — restricted to LinkedIn Recruiter/CRM-contract integrations (RSC/CRM Connect). Not applicable.
- Evidence: https://learn.microsoft.com/en-us/answers/questions/5872179/can-i-fetch-linkedin-inbox-direct-messages-to-my-p
- Classification: **Closed/Unavailable to this integration** (exists in LinkedIn's ecosystem, not obtainable by this app: no published permission, no request form).

## 3. Prospecting from LinkedIn member data — ⛔ PROHIBITED USE CASE

- Official "Restricted Uses of LinkedIn Marketing APIs and Data": LinkedIn member data must not be used for advertising, sales or recruiting prospecting (including identifying sales/marketing prospects) or mass messaging.
- The prohibition is about using LinkedIn member data. This repository must not scrape LinkedIn, fetch LinkedIn member/profile pages, accept LinkedIn person URNs/profile URLs as prospect provenance, export/merge member data into prospect records, or automate messages/invitations.
- A separate company-only workflow may store basic company identity and independently sourced company-owned/public-web provenance. It must reject LinkedIn-owned source URLs and explicit LinkedIn member references (profile URLs/person URNs) in prospect records, notes, drafts and outcome notes. This is not a LinkedIn prospect-search capability and must not ingest member data.
- The public research adapter blocks LinkedIn-owned domains even if an operator tries to add them to the origin allowlist. User-supplied URLs are not fetched by the local-data adapter; the outreach store still rejects LinkedIn-owned provenance.
- Evidence: https://learn.microsoft.com/en-us/linkedin/marketing/restricted-use-cases?view=li-lms-2026-11
- Classification: **LinkedIn member-data prospecting is prohibited and blocked.** Independent company-level research and local manual-handoff drafts are kept separate; all sending remains manual and outside this integration.

## 4. Member analytics / post analytics — ✅ OFFICIALLY ELIGIBLE (approval-gated)

- The Community Management API (a vetted product with Development/Standard tiers; Development tier = 500 calls/app/day, 100 calls/member/day) provides, for the authenticated member:
  - **Member Post Statistics** (`memberCreatorPostAnalytics`): metrics IMPRESSION, MEMBERS_REACHED, RESHARE, REACTION, COMMENT, POST_SAVE, POST_SEND, LINK_CLICKS, PREMIUM_CTA_CLICKS, FOLLOWER_GAINED_FROM_CONTENT, PROFILE_VIEW_FROM_CONTENT. Permission: `r_member_postAnalytics`.
    - Evidence: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/members/post-statistics?view=li-lms-2026-11
  - **Member Follower Statistics** (`memberFollowersCount`): lifetime and time-bound daily follower counts. Permission: `r_member_profileAnalytics`.
    - Evidence: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/members/follower-statistics?view=li-lms-2026-11
  - **Member Profile Analytics**: profile viewers, followers, search appearances (per the permission description: "Retrieve your profile analytics, including the number of profile viewers, followers, and search appearances.").
- IMPORTANT for our implementation: LinkedIn's own docs state returned analytics counts are "best-effort accurate and shouldn't be used for billing purposes", AND the restricted-use data-storage rules cap member social-activity data storage at 48 hours. Our durable analytics therefore records **user-supplied/imported metrics with provenance**, not cached API pulls, unless the owner has the approved product — a typed provider seam exists but the shipped provider remains fail-closed/unavailable until the owner verifies product approval, scopes and implements an approved provider (see §6). Because imported provenance may describe LinkedIn member social activity, the application conservatively expires **all** stored analytics metrics within 48 hours; operators cannot extend or disable this retention.

## 5. What this Run implements (per issue #43 instructions)

- **Messaging**: truthful capability/status responses + a clean provider seam (interfaces + config-gated factory stub that reports not-configured). Drafts (compose + review, user-owned) are supported locally — consistent with the existing drafts subsystem. NO fake sending tools, NO inbox simulation.
- **Analytics**: user-supplied metric records with full provenance (source, imported-at, data-origin: user-supplied), plus derived/view-computed metrics clearly labeled as calculated (not actual). A typed `LinkedInAnalyticsProvider` seam and fail-closed unavailable provider are wired into runtime/status; no live fetch implementation or approved product is claimed.

- **Report scheduling boundary**: `linkedin_metric_summary` is an on-demand report tool over imported metrics. ChatGPT/Claude clients may schedule repeated invocations using their own automation. The MCP server does not create recurring report subscriptions or push notifications because it has no outbound notification transport; live report delivery is not claimed.

## 6. Owner-side blockers (stated explicitly, per issue #43)

- No LinkedIn app with an approved Community Management API product (either tier) exists for this project; even Development tier requires the vetted application form (https://learn.microsoft.com/en-us/linkedin/marketing/community-management/community-management-app-review?view=li-lms-2026-10).
- No Messages/Invitation API access exists that is requestable in the current public API program; enabling member DM sending would need a future official product + permission, at LinkedIn's discretion.
- Consequence: messaging sending/receiving stays unimplemented (truthfully reported), and analytics live-fetch stays gated off (truthfully reported) until owner-provided credentials + approved product exist.

## 7. Explicitly excluded (issue #43 §E)

LinkedIn comments automation, replies automation, comment management, scraping, unofficial APIs, browser automation, cookie-based authentication, access-control bypasses. Nothing of the sort is implemented anywhere in this codebase.
