# Batch 5 (issue #43) — Official LinkedIn API Feasibility Investigation

## OAuth clarification from LinkedIn Developer Support (2026-12-03)

LinkedIn Developer Support replied to the project's Developer Support case that **Native Client OAuth / PKCE is available only to Sales Navigator partners**. Self-serve developers must use the documented standard OAuth 2.0 three-legged authorization-code flow with LinkedIn sign-in permissions. Accordingly, this server's LinkedIn provider is a confidential server-side client: it sends `client_id` and the server-held `client_secret` during token exchange, uses a random single-use `state` for CSRF protection, and does not send LinkedIn `code_challenge` or `code_verifier` parameters. The server's separate MCP OAuth 2.1 authorization server still requires PKCE S256 for MCP clients; that PKCE protects a different protocol boundary and remains enabled.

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

## 3. Outreach (sales/marketing prospecting) — ⛔ PROHIBITED USE CASE

- Official "Restricted Uses of LinkedIn Marketing APIs and Data": member data "shouldn't be used for advertising, sales, or recruiting use cases (including to identify sales or marketing prospects ... **or for sending mass messages**)".
- Additional hard restrictions relevant to any outreach-shaped feature: no transferring/exporting member data out of the app; no combining member data with other data; member social-activity data storage limit of 48 hours; member profile data 24 hours.
- Evidence: https://learn.microsoft.com/en-us/linkedin/marketing/restricted-use-cases?view=li-lms-2026-11
- Classification: **Prohibited use case** — must not be implemented even as "preparation".

## 4. Member analytics / post analytics — ✅ OFFICIALLY ELIGIBLE (approval-gated)

- The Community Management API (a vetted product with Development/Standard tiers; Development tier = 500 calls/app/day, 100 calls/member/day) provides, for the authenticated member:
  - **Member Post Statistics** (`memberCreatorPostAnalytics`): metrics IMPRESSION, MEMBERS_REACHED, RESHARE, REACTION, COMMENT, POST_SAVE, POST_SEND, LINK_CLICKS, PREMIUM_CTA_CLICKS, FOLLOWER_GAINED_FROM_CONTENT, PROFILE_VIEW_FROM_CONTENT. Permission: `r_member_postAnalytics`.
    - Evidence: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/members/post-statistics?view=li-lms-2026-11
  - **Member Follower Statistics** (`memberFollowersCount`): lifetime and time-bound daily follower counts. Permission: `r_member_profileAnalytics`.
    - Evidence: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/members/follower-statistics?view=li-lms-2026-11
  - **Member Profile Analytics**: profile viewers, followers, search appearances (per the permission description: "Retrieve your profile analytics, including the number of profile viewers, followers, and search appearances.").
- IMPORTANT for our implementation: LinkedIn's own docs state returned analytics counts are "best-effort accurate and shouldn't be used for billing purposes", AND the restricted-use data-storage rules cap member social-activity data storage at 48 hours. Our durable analytics therefore records **user-supplied/imported metrics with provenance**, not cached API pulls, unless the owner has the approved product — in which case live fetch support is a provider seam to be added when access exists (see §6).

## 5. What this Run implements (per issue #43 instructions)

- **Messaging**: truthful capability/status responses + a clean provider seam (interfaces + config-gated factory stub that reports not-configured). Drafts (compose + review, user-owned) are supported locally — consistent with the existing drafts subsystem. NO fake sending tools, NO inbox simulation.
- **Analytics**: user-supplied metric records with full provenance (source, imported-at, data-origin: user-supplied), plus derived/view-computed metrics clearly labeled as calculated (not actual), and an explicit live-API gate that reports not-available until a `r_member_postAnalytics`-capable approved product is configured.

## 6. Owner-side blockers (stated explicitly, per issue #43)

- No LinkedIn app with an approved Community Management API product (either tier) exists for this project; even Development tier requires the vetted application form (https://learn.microsoft.com/en-us/linkedin/marketing/community-management/community-management-app-review?view=li-lms-2026-10).
- No Messages/Invitation API access exists that is requestable in the current public API program; enabling member DM sending would need a future official product + permission, at LinkedIn's discretion.
- Consequence: messaging sending/receiving stays unimplemented (truthfully reported), and analytics live-fetch stays gated off (truthfully reported) until owner-provided credentials + approved product exist.

## 7. Explicitly excluded (issue #43 §E)

LinkedIn comments automation, replies automation, comment management, scraping, unofficial APIs, browser automation, cookie-based authentication, access-control bypasses. Nothing of the sort is implemented anywhere in this codebase.
