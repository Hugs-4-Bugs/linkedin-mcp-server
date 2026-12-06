# Requirements-to-Implementation Matrix

**Latest fully verified code baseline:** `develop` commit `ef8f6218bc648a1fe13f6594f08b8e1a42190052`.
**CI evidence:** [GitHub Actions run #47598533064](https://github.com/Hugs-4-Bugs/linkedin-mcp-server/actions/runs/47598533064) — 76 test files / 803 tests passed; typecheck, lint, build, shell syntax, Compose validation, encrypted PostgreSQL backup/restore, dependency audit and secret scan passed.
**Current develop HEAD:** `23d1c1b3c64a997f7d19c46fe9957a5c9cfd378e` adds only manual-only documentation publishing; exact-head CI #47598819235 passed 76 test files / 803 tests plus all required checks.
**Status vocabulary:** `IMPLEMENTED + CI VERIFIED` means repository tests passed; it does not mean live third-party acceptance.

| # | Requirement | Implementation | Automated evidence | Status / remaining gap |
|---:|---|---|---|---|
| 1 | MCP stdio transport | `src/mcp/transport/stdio-entry.ts` | `stdio-e2e`, stdout purity | IMPLEMENTED + CI VERIFIED |
| 2 | Remote Streamable HTTP transport | `src/mcp/transport/http-entry.ts` | `http-e2e`, remote security | IMPLEMENTED + CI VERIFIED; public HTTPS is external |
| 3 | Shared tool catalog and policy | `src/mcp/serverFactory.ts`, `src/policy/*` | server factory, autonomy, capabilities | IMPLEMENTED + CI VERIFIED |
| 4 | MCP OAuth 2.1, DCR, PKCE, refresh rotation and revocation | `src/auth/mcpOAuth/*` | OAuth flow, client compatibility, DCR enabled/disabled | IMPLEMENTED + CI VERIFIED; real client account acceptance external |
| 5 | LinkedIn OAuth connection and state | `src/auth/linkedin/connectionService.ts`, `stateStore.ts`, `sqlStateStore.ts` | OAuth flow, state replay/tenant and token-vault tests | IMPLEMENTED + CI VERIFIED; live LinkedIn app acceptance external |
| 6 | Encrypted LinkedIn token persistence and key rotation | `tokenVault.ts`, `sqlTokenVault.ts`, `rotateVaultKeys.ts` | vault keyring, persistence and rotation tests | IMPLEMENTED + CI VERIFIED; production key custody/restore rotation external |
| 7 | Member profile and scope transparency | `src/tools/profileTools.ts`, `userinfoSchema.ts` | profile flow and userinfo/scope tests | IMPLEMENTED + CI VERIFIED; real LinkedIn account validation external |
| 8 | Safe text publishing | `src/tools/publishTools.ts`, `realProvider.ts`, `postOperationStore.ts` | publish flow/security tests | IMPLEMENTED + CI VERIFIED; live write requires owner approval |
| 9 | Image upload and post | `mediaProvider.ts`, `realMediaProvider.ts`, `mediaTools.ts` | media and publishing security tests | IMPLEMENTED + CI VERIFIED; explicit confirm=true, Tier E and fail-closed app entitlement gate |
| 10 | Video multipart upload and post | `realVideosProvider.ts`, `videoTools.ts` | `videos-provider`, publish tests | IMPLEMENTED + CI VERIFIED; explicit confirm=true, Tier E; disabled unless feature gate and LinkedIn entitlement are present |
| 11 | Document upload and post | `realDocumentsProvider.ts`, `documentTools.ts` | `documents-provider`, document post tests | IMPLEMENTED + CI VERIFIED; disabled unless feature gate and LinkedIn entitlement are present |
| 12 | Persistent drafts | `src/drafts/*`, `src/tools/draftTools.ts` | `b1-drafts`, persistence/security tests | IMPLEMENTED + CI VERIFIED |
| 13 | Durable scheduling and cancellation | `src/scheduling/*`, `src/tools/scheduleTools.ts` | scheduling, B3 durability, PostgreSQL suites | IMPLEMENTED + CI VERIFIED; real deployment topology acceptance external |
| 14 | Scheduler leases, fencing and ambiguous outcomes | `scheduledPostStore.ts`, `postScheduler.ts` | claim race, timeout, recovery and fencing tests | IMPLEMENTED + CI VERIFIED; continue final adversarial audit |
| 15 | Research adapters and SSRF defense | `src/research/*`, `src/tools/researchTools.ts` | research SSRF/TLS/resolver tests | IMPLEMENTED + CI VERIFIED; LinkedIn-owned domains blocked even if allowlisted; other adapters disabled by default |
| 16 | User-owned job tracking and application preparation | `src/jobs/*`, `src/tools/jobTools.ts` | B4 jobs/research and PostgreSQL tests | IMPLEMENTED + CI VERIFIED; LinkedIn Talent search/submit not claimed |
| 17 | Prospect workflow and manual handoff | `src/outreach/*`, `src/tools/outreachTools.ts` | outreach workflow and tenant tests | IMPLEMENTED + CI VERIFIED; company-only independent sources enforced, LinkedIn-owned domains/member refs rejected; no member-data prospecting or LinkedIn message sending |
| 18 | Messaging drafts and capability truth | `src/messaging/*`, `src/tools/batch5Tools.ts` | B5 messaging/analytics tests | IMPLEMENTED + CI VERIFIED; ordinary member inbox/send unavailable to this integration |
| 19 | Analytics import, provenance and calculated reports | `src/analytics/analyticsStore.ts`, `batch5Tools.ts` | B5 analytics and PostgreSQL retention tests | IMPLEMENTED + CI VERIFIED; typed fail-closed provider seam wired, client-driven scheduled summary calls supported, no server push; live provider remains disabled pending approved product/scopes |
| 20 | User sessions, CSRF, Origin and tenant identity | `src/auth/users/*`, `requestTenant.ts`, `http-entry.ts` | remote security E2E, OAuth hygiene | IMPLEMENTED + CI VERIFIED; complete focused issue #63 review |
| 21 | Operator password reset and credential revocation | `resetAdminPassword.ts`, `userAuthStore.ts` | userAuthStore operator-reset tests | IMPLEMENTED + CI VERIFIED; operator environment handling is deployment responsibility |
| 22 | Retention and account erasure | `src/storage/retention.ts`, stores and migrations | retention lifecycle and PostgreSQL retention tests | IMPLEMENTED + CI VERIFIED; verify deployed retention schedule and external copies |
| 23 | Billing and entitlement gates | `src/billing/*`, `billingApi.ts` | billing API/webhook/security suites | IMPLEMENTED + CI VERIFIED; live payments disabled/test-mode only |
| 24 | Health, readiness, metrics and audit | `src/observability/*`, `http-entry.ts` | ops metrics/readiness tests | IMPLEMENTED + CI VERIFIED |
| 25 | Encrypted PostgreSQL backup/restore | `deploy/backup-postgres.sh`, `restore-postgres.sh`, `scripts/backup-restore-smoke.sh` | CI executes ephemeral PostgreSQL encrypted round-trip and non-empty-target refusal | IMPLEMENTED + CI VERIFIED; actual staging restore/key rotation external |
| 26 | Threat model and security evidence | `03_SECURITY/THREAT_MODEL.md`, `tests/security/threat-model.test.ts` | threat-model regression and security suites | 18-threat model and focused OAuth/session/password-reset review merged; independent penetration/legal review external |
| 27 | ChatGPT Web and Claude Web remote onboarding | `LinkedIn MCP Blueprint/05_INTEGRATIONS/*` | client compatibility and OAuth protocol suites | Documentation/protocol implemented; real account acceptance external |
| 28 | Release packaging and governance | `RELEASE_CHECKLIST.md`, license/NOTICE and CI | release checklist/security tests | PREPARED, not released; owner approval, signed tag and artifacts remain |

## Capability truth and external constraints

- LinkedIn member inbox/messages and arbitrary member-to-member outreach are not implemented; do not add unofficial endpoints, scraping, browser automation or policy bypass.
- Talent API job search/application submission is not claimed.
- Analytics imports are implemented; live LinkedIn analytics require the appropriate approved Community Management product/scopes and must remain gated until verified.
- Image/video/document publishing is feature-gated and requires the app's actual LinkedIn product entitlement and scopes.
- ChatGPT/Claude protocol tests are not proof of real web-client authorization.
- CI PostgreSQL integration and encrypted recovery smoke tests are not proof of a live managed database, public DNS/TLS, or production secret-manager configuration.

## Remaining repository-side closure

- Complete and evidence the focused OAuth/session/password-reset review (#63).
- Complete final adversarial acceptance of Batch 1–3 (#39–#41/#44), including scheduler recovery, cancellation races, stale worker fencing, drafts pagination/versioning and media upload failure semantics.
- Reconcile all Phase 3 issue acceptance criteria (#52–#60, #65–#76) with exact tests and capability gates.
- Reconcile security threat model and all operator/deployment docs to the exact final SHA.
- Require green GitHub Actions on the exact PR head before merging into `develop`.

Do not close issues from this matrix. Owner/PM acceptance controls issue closure.
