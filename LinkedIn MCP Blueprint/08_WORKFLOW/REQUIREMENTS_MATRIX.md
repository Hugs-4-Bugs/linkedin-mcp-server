# Requirements-to-Implementation Matrix (audit deliverable, step 5)

**Audit basis:** repository state at `develop` **e110abc** (round-4 verification batch, 2026-11-28e). Every claim re-verified against actual code and tests (not READMEs). Status vocabulary per the master assignment. Round-4 audit findings (issue #34) are rows 21-22.

| # | Requirement | Source documentation | Implementation location | Status | Test coverage | Security implications | API/Infra dependency | Remaining gap | Priority |
|---|---|---|---|---|---|---|---|---|---|
| 1 | MCP server skeleton, stdio + Streamable HTTP | MCP_PROTOCOL_DESIGN.md | src/mcp/transport/stdio-entry.ts, http-entry.ts | IMPLEMENTED AND VERIFIED | stdio-e2e, http-e2e, client-compat-chatgpt/claude | body caps, headers, timeouts | none | none | — |
| 2 | OAuth 3LO connection lifecycle, vault, CSRF states | AUTHENTICATION_ARCHITECTURE.md | src/auth/linkedin/* | IMPLEMENTED AND VERIFIED | oauth-flow-e2e, oauth-hygiene | AES-GCM vault, state CSRF | LinkedIn app approval (live creds) | live LinkedIn validation is owner-side | external |
| 3 | Profile + scope transparency (get_my_profile, granted scopes) | PRODUCT_REQUIREMENTS.md | src/tools/profileTools.ts | IMPLEMENTED AND VERIFIED | profile-flow-e2e, userinfo-and-scopes | strict allowlist, 401/timeout | OIDC userinfo endpoint | live validation owner-side | external |
| 4 | Publishing with write safety (confirm gate, duplicate window, daily budget, no auto-retry) | FEATURE_SCOPE.md, ADR-015/016/017 | src/tools/publishTools.ts | IMPLEMENTED AND VERIFIED | publish-flow-e2e, publish-security | fingerprint dedupe, idempotency ledger | LinkedIn Posts API + w_member_social | live publishing blocked on owner LinkedIn credentials | external |
| 5 | Persistence, migrations, tenant isolation | STORAGE_DESIGN.md | src/storage/* | IMPLEMENTED AND VERIFIED | db-persistence, pg-integration (20), pg-billing-integration (10) | tenant_id on every table/query | Postgres in production | none | — |
| 6 | Retention sweeps + data privacy | DATA_PRIVACY.md | src/storage/retention.ts | IMPLEMENTED AND VERIFIED | retention (9 tests) | TTL per class; webhook_events deliberately retained | none | none | — |
| 7 | Billing: provider abstraction, webhook HMAC, replay dedupe, transactional state machine | BILLING_ARCHITECTURE.md (restored this session) | src/billing/* | IMPLEMENTED AND VERIFIED | billing-webhook-e2e (13), billing-security | raw-body HMAC, fail-closed gates | Razorpay TEST mode | live mode + real charges = owner decision | external |
| 8 | Billing API + console UI (summary/checkout/cancel; Billing tab) | BILLING_ARCHITECTURE.md | src/mcp/transport/billingApi.ts, adminPage.ts | IMPLEMENTED AND VERIFIED | billing-api-e2e (13), billing-ui (12) | session tenant identity, CSRF, XSS-safe rendering | none | payment history/invoices: provider contract supplies none — not fabricated | external |
| 9 | Entitlements + atomic quotas (concurrency-safe) | BILLING_ARCHITECTURE.md | src/billing/billingStore.ts | IMPLEMENTED AND VERIFIED | pg-billing-integration incl. concurrency | insert-claim, FOR UPDATE | Postgres for hosted | none | — |
| 10 | Observability: /healthz, /ready, /metrics, bounded metrics | OPERATIONS_RUNBOOK.md (restored this session) | src/observability/metrics.ts, http-entry.ts | IMPLEMENTED AND VERIFIED | ops-metrics-ready (15) + this session's audit fix | no tenant labels, secrets-free | none | none | — |
| 11 | **Durable post scheduling** (steps 12/16: survive restart, no client session, idempotent, bounded retry, cancel) | master assignment steps 12/16; SCALABILITY.md Phase 2 (durable queue) | src/scheduling/*, tools/scheduleTools.ts, migration m3 | **IMPLEMENTED AND VERIFIED (this session)** | scheduling.test.ts (12) + workspace crash smoke (11/11) | claim-idempotency, tenant scoping, confirm gates, content validation at schedule time | DATABASE_URL (persistence) | timezone-explicit scheduling: stored as ISO UTC; callers convert | low |
| 12 | **Autonomy tiers A–D with confirmation gates** (step 14) | master assignment step 14 | src/policy/autonomyTiers.ts | **IMPLEMENTED AND VERIFIED (this session)** | autonomy-tiers.test.ts (9) | fail-closed on unclassified actions; payload-independent decisions (injection defense) | none | Tier D has no tools (LinkedIn API reality, see #16) | — |
| 13 | Postgres statement_timeout actually applying outside transactions | (defect found this session, step 21) | src/storage/postgresExecutor.ts | **DEFECT → FIXED (this session)** | pg-integration timeout regression (2) | wedged queries can no longer hold pool checkouts | none | none | — |
| 14 | METERED_TOOLS parity with registered catalog | (defect found this session) | src/observability/metrics.ts | **DEFECT → FIXED (this session)** | parity test in ops-metrics-ready | observability accuracy | none | none | — |
| 15 | Docs cited but missing (BILLING_ARCHITECTURE.md, OPERATIONS_RUNBOOK.md) | README.md references | LinkedIn MCP Blueprint/02_ARCHITECTURE + 08_WORKFLOW | **DEFECT → FIXED (this session)** | — | dangling references mislead operators | none | none | — |
| 16 | Job search/application tools | master assignment step 11 vision | **PARTIALLY DELIVERED (Run 2 #42)**: LinkedIn job SEARCH remains blocked (Talent APIs); user-owned job TRACKING + research + application PREP fully implemented (12 tools, m6 store) | — | `b4-jobs-research.test.ts` (24), `run2-wiring-e2e.test.ts` (7), `pg-run2-integration.test.ts` (8) | capability catalog reports job-search not-implemented + job-tracking available; NO auto-submission exists | LinkedIn Talent/partner APIs require approval the project does not hold | job tracking + prep only | external (search) |
| 17 | Messaging/inbox/outreach tools | master assignment step 13 vision | **TRUTHFULLY GATED (Run 2 #43)**: no sending/inbox tools (none exist — the seam cannot fake a send); local message DRAFTS + truthful status gates implemented | — | `b5-messaging-analytics.test.ts` (14), `run2-wiring-e2e.test.ts` | docs/batch5-api-feasibility.md records the official evidence (no requestable messaging product) | no self-serve LinkedIn messaging API; outreach prospecting is a prohibited use case under Marketing API terms | drafts + gates only | external |
| 18 | Analytics tools | master assignment step 6.24 vision (P3) | NOT IMPLEMENTED (blueprint "Later" tier) | — | — | — | LinkedIn analytics endpoints require organization/admin APIs | P3 expansion | low |
| 19 | Notifications, recurring task templates beyond post scheduling | master assignment steps 6.28/6.25 vision | NOT IMPLEMENTED (P3) | — | — | — | no delivery channel infra yet | P3 | low |
| 20 | AI client compatibility (ChatGPT, Claude) | MCP_PROTOCOL_DESIGN.md | client-compat-chatgpt.test.ts, client-compat-claude.test.ts | IMPLEMENTED AND VERIFIED | 2 suites against real server | per-client header/quirk handling | none | live-client validation is owner-side | external |

## Documentation inconsistencies found and resolved

1. README cited `02_ARCHITECTURE/BILLING_ARCHITECTURE.md` + `08_WORKFLOW/OPERATIONS_RUNBOOK.md` — **files did not exist** (lost in the baseline replacement commit). Restored this session with content matching the actual implementation.
2. Roadmap reconciliation (M6-era) says M9/M10 = future; they are implemented (CHANGELOG 0.10.0). Roadmap history preserved as history; CHANGELOG is authoritative for status.
3. TECHNICAL_DEVISION's suggested `jobs/` module never existed — now superseded by the implemented `src/scheduling/` (durable queue, Phase-2 item) — no dead doc reference remains.

## Test inventory (round-4 final state)

**435 tests across 39 files** (round-3 close: 428/37; +5 PR7 acceptance, +2 lint governance). All green on Node 24 clean build; PG suites on real embedded PostgreSQL; typecheck/lint/build/audit/secret-scan clean; CI `verify` check green on remote for e110abc (verified via GitHub API, not local claims).

### Round-4 additions (issue #34) — all fixed in PR7 (15ceaf4, merged e110abc)
| # | Requirement/finding | Source | Implementation | Status | Test evidence |
|---|---|---|---|---|---|
| 21 | Execution watchdog actually enforced in production wiring | round-4 audit F1 (P1) | postScheduler.ts constructor materializes 60s default | FIXED + VERIFIED | pr7-remediation.test.ts (F1) |
| 22 | Crash-orphaned in-flight publish ledger rows recovered at boot | round-4 audit F2 (P2) | sqlPublishStores.recoverInFlight + buildPersistentRuntime wiring | FIXED + VERIFIED | pr7-remediation.test.ts (F2) |
| 23 | Per-tenant LinkedIn-call budget enforced (was dead code) | round-4 audit F3 (P2) | profileTools.ts callBudget.take() refusal path | FIXED + VERIFIED | pr7-remediation.test.ts (F3: exhausted → rate-limited, provider never called) |
| 24 | Session-cookie write path honors SESSION_COOKIE_NAME | round-4 audit F4 (P3) | http-entry.ts set-cookie templates | FIXED + VERIFIED | pr7-remediation.test.ts (F4: source contract + no hardcoded literals) |
| 25 | Duplicate fingerprint NFC+whitespace normalization | round-4 audit F5 (P3) | postOperationStore.fingerprintPostText | FIXED + VERIFIED | pr7-remediation.test.ts (F5: variants collide; distinct words differ) |
| 26 | Lint gate workspace/CI equivalence | round-4 audit (P3 governance) | package.json lint script pinned roots | FIXED + VERIFIED | lint-scope.test.ts (2, incl. running the exact CI command) |

## Key external blockers (not code defects)

- **Live LinkedIn validation** (OAuth app, userinfo, real publishing) — requires owner-created LinkedIn app + credentials. Everything is contract-tested against the mock provider and schema-validated against the official API shape.
- **Razorpay live mode** — billing is TEST-mode by design; live keys are an owner deployment secret.
- **Tier D capabilities** (job applications, consequential third-party messaging) — no supported LinkedIn APIs; documented, not faked.


### Run 2 closure (2026-11-29, issues #42/#43 remediation) — all FIXED + VERIFIED
| # | Requirement/finding | Source | Implementation | Status | Test evidence |
|---|---|---|---|---|---|
| R2-1 | toolContext() failed to pass jobs/research/messaging/messagingDrafts/metrics → all 22 Run 2 tools reported not-available in real persistent deployments while store tests stayed green | Run 2 closure audit | serverFactory.toolContext passes all five fields through | FIXED + VERIFIED | run2-wiring-e2e.test.ts (7/7 through the REAL MCP dispatch path on buildPersistentRuntime) |
| R2-2 | researchConfigFromEnv rejected the parsed AppConfig boolean (string-only 'true' comparison) → RESEARCH_ENABLED=true never took effect in deployments | Run 2 closure audit | parser accepts booleans and env strings, fail-closed otherwise | FIXED + VERIFIED | run2-wiring-e2e.test.ts (adapter reports enabled from parsed config) |
| R2-3 | Capability catalog predated Run 2: job-search/messaging-outreach/analytics rows stale and misleading | Run 2 closure audit (#39/#44 truthful-catalog requirement) | catalog entries for job-tracking, external-research, messaging-outreach (drafts only), linkedin-member-analytics (not-implemented), user-supplied-analytics | FIXED + VERIFIED | b1-drafts.test.ts catalog describe incl. full-deployment wiring case (21/21) |
| R2-4 | messaging_drafts + analytics_metrics had NO retention semantics despite privacy-doc claims | Run 2 closure audit (#43 privacy) | RetentionSweeper classes + MESSAGING_DRAFT_RETENTION_DAYS / METRIC_RETENTION_DAYS env knobs, wired in buildPersistentRuntime | FIXED + VERIFIED | b5 (retention sweep test) + pg-run2-integration.test.ts (sweep on real PG) |
| R2-5 | Job-store keyset cursors + timestamps were dialect-brittle (PG timestamptz representation broke cursor round-trips; SQLite-only testing masked it) | Run 2 closure audit (#44 SQLite/PG parity gate) | rowToJob normalizes created/updated to strict ISO on both dialects; follow_up_at preserved as stored | FIXED + VERIFIED | pg-run2-integration.test.ts (8/8 on real PostgreSQL) incl. cursor pagination + cross-owner cursor refusal |
| R2-6 | Batch-5 restart test relied on a shared 'closed' flag for teardown (brittle ordering coupling) | user-reported durability issue | executor lifecycle scoped inside the test; isolated describe + file | FIXED + VERIFIED | b5-messaging-analytics.test.ts 14/14 with no double-close and no shared mutable state |
