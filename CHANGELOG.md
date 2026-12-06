# Changelog

## [Unreleased — 2026-12-06] — analytics seam and LinkedIn data compliance hardening

### Added
- Add an evidence-backed 18-threat security model and enforce the complete matrix in CI.
- Add a typed, fail-closed LinkedIn analytics provider seam and surface its required product/scopes through the analytics status tool; no live provider is enabled without verified approval.
- Block LinkedIn-owned domains from the public research fetcher, including operator-configured allowlists.
- Restrict prospect records to independently sourced company-level data; reject LinkedIn-owned source URLs, LinkedIn source labels, member profile URLs and person URNs in prospect notes, drafts and outcomes.
- Add regression tests for analytics provider refusal, LinkedIn research-domain blocking and outreach member-data exclusion.

### Fixed
- Preserve the policy boundary between independent company research and prohibited LinkedIn member-data sales/recruiting prospecting.
- Keep all automated LinkedIn messaging unavailable; outreach drafts remain manual handoff only.
- Require explicit `confirm=true` for image, video and document asset uploads as well as public publishing; add autonomy Tier E for confirmed immediate self-account writes without a scheduled-post durable queue.

### Verification boundary
- The preceding code-closure PR #111 passed GitHub Actions run [#47596828825](https://github.com/Hugs-4-Bugs/linkedin-mcp-server/actions/runs/47596828825): 74 test files / 789 tests, typecheck, lint, build, encrypted PostgreSQL backup/restore, dependency audit and secret scan.
- This analytics/compliance branch still requires exact-head CI before merge. No live LinkedIn analytics approval, real client onboarding, deployment, penetration test or certification is implied.

## [Unreleased — 2026-12-05] — remote ChatGPT and Claude connector interoperability

### Added
- Advertise and accept the OAuth `offline_access` scope alongside `mcp` so ChatGPT custom MCP apps can request durable refresh-token sessions; DCR responses echo the registered scopes.
- Upgrade transitive `minimatch` from 11.0.9 to 11.0.10 to remediate GHSA-3924-r96c-gp9w found by the exact-head CI dependency audit.
- Add a regression test for authorization-server scope discovery and DCR registration with `mcp offline_access`.
- Document ChatGPT Web custom MCP app/plugin creation and Claude Web remote connector setup using OAuth Automatic registration (DCR), including the Claude callback contract and the distinction between DCR and CIMD.

### Verification boundary
- Automated protocol tests validate the server-side OAuth and remote MCP contracts. They do not prove a live ChatGPT/Claude workspace connection, public HTTPS deployment, LinkedIn app entitlement, or real LinkedIn account actions; those remain tracked in Issues #52, #57 and #91.


## [Unreleased — 2026-12-04] — authentication, deployment and release hardening

- Login and MCP OAuth authorization form POSTs enforce same-origin Origin checks; bounded request parsing occurs before rejection so oversized bodies retain deterministic 413 behavior.
- Session-state responses are non-cacheable and do not disclose stored CSRF digests. Console UI retains the raw CSRF value only in tab-scoped session storage.
- Operator password reset is restricted to admin accounts, reads the new password from the environment (never argv), and revokes sessions, API tokens, MCP OAuth grants and pending authorization state while preserving the LinkedIn connection.
- Admin bootstrap also reads its password from the environment only. The operator runbook documents hidden-prompt usage.
- Account erasure includes encrypted LinkedIn token-vault rows and outreach data, uses the composite owner key where required, and verifies that other tenants' vault records survive.
- Media readiness is deadline-bounded and reports the existing media URN on processing failure; scheduler shutdown drains in-flight work before database closure.
- SQLite and PostgreSQL migration startup is serialized across instances.
- Deployment smoke/verifier scripts use private temporary files, clean up on exit, and keep credentials/OAuth codes/bearer values out of process arguments.
- CI now syntax-checks deployment and maintenance shell scripts in addition to typecheck, lint, build, tests, dependency audit and secret scan.
- Security/privacy/commercial/trademark documents now distinguish current AGPL self-hosting from any future hosted service; hosted terms remain a non-effective draft.



## [Unreleased — 2026-12-03] — workflow completion and Batch 1/2 hardening

### Added
- **Documents API and Videos API workflows**: dedicated, fail-closed upload providers and MCP tools for member document/video posts. Both require explicit deployment gates and `w_member_social`; CI/provider mocks do not prove the owner's LinkedIn app has product entitlement.
- **Prospect outreach workflow**: tenant-scoped company deduplication, source provenance, qualification stages, due follow-up reminders, local outreach drafts, versioned review/approval/manual handoff, outcome tracking and append-only workflow events. No automated email or LinkedIn message sending is implemented.
- **Atomic metric batch import**: `linkedin_metric_import` imports 1–100 user-supplied metrics in one transaction with shared source provenance and a server-generated import timestamp. Calculated summaries remain explicitly distinguished from LinkedIn-reported data.
- **Scheduler DST coverage**: repeated fall-back wall-clock times are distinguished by explicit offsets; ambiguous local timestamps without offsets are rejected.

### Fixed
- **LinkedIn OAuth legacy verifier cleanup**: migration 13 clears verifier material from the obsolete LinkedIn-side PKCE flow; MCP OAuth PKCE remains separate.
- **Pre-decode upload bounds**: document and video tools validate encoded length and base64 syntax against the decoded byte ceiling before allocating a Buffer.
- **Draft pagination integrity**: HMAC-SHA256 signed owner-bound keyset cursors reject tampering and forged tuples. The signing key derives from `TOKEN_VAULT_KEY`; old `d1:` cursors are rejected.
- **Draft delete concurrency**: deletion now requires `expectedVersion` and atomically matches owner + version, preventing stale sessions from deleting a newer edit.
- **PostgreSQL evidence**: added real PostgreSQL tests for draft delete/version conflicts, signed-cursor tampering and draft retention TTL behavior.

### Verification and limitations
- The recent exact-head GitHub Actions runs passed typecheck, lint, build, dependency audit and GitGuardian secret scanning; the most recent PostgreSQL draft/retention suite passed as part of 731 tests across 67 files.
- Live LinkedIn app entitlements, real-account publishing, media uploads, analytics scopes and messaging API access remain owner-side verification items. No live posts, messages or invitations were sent by these changes.


All notable changes to linkedin-mcp-server. Format: Keep a Changelog;
versions follow the roadmap until v1.0.0. Dates are UTC.

## [Unreleased — 2026-12-01 (second final run)] — messaging draft lifecycle, job text search, metric period summaries

### Added
- **Messaging draft LIFECYCLE (issues #43/#59 — "draft editing,
  versioning, status tracking")** — drafts were previously
  create/list/delete only:
  - Migration 10: `messaging_drafts` gains `version` (monotonic) and
    `updated_at` (idempotency-guarded ALTER TABLE).
  - Store: `get` (owner-scoped), `update` with **optimistic
    concurrency** (stale `expectedVersion` → `conflict`, never a silent
    clobber; the guarded UPDATE itself is race-safe), keyset-paginated
    `list` (cursor `createdAt|id`, no skip/dup pages).
  - Five MCP tools: `linkedin_message_draft_list/_get/_update/_delete`
    joining `_save` — full compose → review → edit → handoff lifecycle,
    fail-closed without persistence, owner-scoped at the tool layer.
- **Job text search (issue #42 — "search and filtering of stored jobs")**:
  `job_list` accepts `query` — case-insensitive substring over stored
  title/company via `LOWER(...) LIKE ?` (parameterized; dialect-portable
  across SQLite/Postgres). Response labels the scope as stored records
  only; never presented as live LinkedIn search.
- **Metric period summaries (issue #43 — "historical comparison,
  summaries, structured reporting")**: `linkedin_metric_summary` sums a
  metric over `[from, to)` AND the equally-sized previous window,
  returning sums, counts and the delta — all labeled CALCULATED over
  user-supplied records (never actual LinkedIn-reported numbers);
  owner-scoped; invalid periods rejected.

### Tests
- +8 tests: tool-level lifecycle (save→list→get→update→delete, conflict,
  owner-scoping, fail-closed), store pagination (no skip/dup),
  job search (case-insensitivity, substring, owner-scope, SQL-injection
  literal, combined filters), metric summary (window math, exclusive
  `to` boundary, tenant isolation, validation).
- Full gate: **673/673 tests across 58 files**, typecheck/lint/build,
  audit 0 vulnerabilities, secret scan clean.

## [Unreleased — 2026-12-01 (final run)] — connector popup sign-in, cold-browser validation, deployment verifier

### Fixed
- **Connector popup sign-in was broken for the real ChatGPT flow**: the
  authorize login form posted to `/auth/login?then=…` — a JSON API that
  ignores `then` and rejects urlencoded forms, so a user completing the
  connector popup in a fresh browser context could never reach consent.
  `/oauth/authorize` now authenticates INLINE with console credentials
  (same store, same scrypt work, same uniform failure message — never
  distinguishes bad-user from bad-password), and the login form posts
  back to the authorize endpoint; the console session cookie is honored
  when present but no longer required. Wrong credentials re-render the
  login page with a generic error and NEVER issue a code.

### Added
- `tests/integration/chatgpt-cloud-oauth-cold.test.ts` (5 tests, real
  server process): the COLD-BROWSER connector path — 401
  WWW-Authenticate discovery → RFC 9728/8414 documents → DCR → inline
  sign-in → consent → PKCE token → bearer `initialize`/`tools/list`/
  `tools/call` with ZERO console cookies anywhere; plus the
  wrong-credentials refusal.
- `deploy/verify-deployment.sh`: 16-check end-to-end deployment verifier
  for any live origin (liveness, readiness, both well-known documents,
  DCR, authorize+consent+PKCE token round-trip, bearer initialize on
  `/mcp`); proven 16/16 locally against a running server. Read-only
  probes without credentials; full handshake with them.

## [Unreleased — 2026-12-01] — ChatGPT Cloud MCP OAuth 2.1 authorization server (issues #52/#10)

### Added
- **MCP OAuth 2.1 authorization server for remote MCP clients (the
  ChatGPT Cloud connector handshake)**, active when `MCP_OAUTH_ISSUER`
  is configured (fail-closed otherwise; remote mode additionally
  requires `DATABASE_URL`):
  - RFC 8414 AS metadata at `/.well-known/oauth-authorization-server`
    and RFC 9728 protected-resource metadata at
    `/.well-known/oauth-protected-resource` (advertising
    `authorization_response_iss_parameter_supported`, enabling
    ChatGPT's stable redirect URI);
  - RFC 7591 dynamic client registration at `/oauth/register` (https
    redirect URIs only; http/fragment URIs refused);
  - `GET/POST /oauth/authorize` — authorization-code flow with mandatory
    PKCE S256: inline sign-in on the EXISTING console session, explicit
    consent page naming the account and scope, single-use codes issued
    via 302 with `code` + `iss` (RFC 9207); unregistered redirect URIs
    are refused at the AS itself (no open-redirect surface);
  - `POST /oauth/token` — `authorization_code` grant (PKCE verified,
    codes single-use, redirect-URI exact-match) and `refresh_token`
    grant with rotation on EVERY use — reuse of a rotated refresh token
    revokes the entire token family (RFC 6749 §10.4 discipline);
  - `POST /oauth/revoke` (RFC 7009 best-effort);
  - unauthenticated `/mcp` requests now carry
    `WWW-Authenticate: Bearer resource_metadata=…` so connectors can
    discover the AS per RFC 9728;
  - connector access tokens (`mcp-t_` prefix) authenticate `/mcp` and
    bind every request to the consenting user's tenant — same
    service-layer write-safety gates (confirm, duplicate window,
    budgets) as every other credential path;
  - durable state (migration 9: clients, single-use codes with PKCE
    challenges, token digests with rotation/replacement tracking);
  - audit events for consent; no tokens/codes ever logged (digests
    only, redacting logger).
- Integration suite `tests/integration/chatgpt-cloud-oauth.test.ts`
  (17 tests, real server process): full connector flow from discovery
  through bearer tool calls + refresh rotation, plus adversarial
  refusals (PKCE mismatch, code reuse, unregistered redirect, unknown
  client, invalid token, refresh reuse family revocation,
  WWW-Authenticate on 401, tenant isolation, write-gate enforcement
  through the connector path).
- Documentation: CHATGPT_INTEGRATION.md connector OAuth procedure,
  README capability row + HTTP routes, deploy compose/env wiring for
  `MCP_OAUTH_ISSUER`.

## [Unreleased — 2026-11-29 (Run 2 closure)] — remediation of #42/#43 wiring + parity gaps

### Fixed (all discovered by the Run 2 closure audit, all regression-tested)
- **toolContext wiring bug**: the per-request ToolContext did not pass
  jobs/research/messaging/messagingDrafts/metrics through, so all 22
  Batch 4/5 tools reported `not-available` in every REAL persistent
  deployment even with a database configured — while store-level tests
  stayed green. Now wired; proven end-to-end by a new
  run2-wiring-e2e.test.ts that drives buildPersistentRuntime →
  createMcpServer → real MCP tool dispatch (7/7).
- **research config shape bug**: researchConfigFromEnv compared the
  parsed AppConfig boolean against the string 'true', so
  RESEARCH_ENABLED=true never enabled the adapter. Parser now accepts
  both booleans and env strings, fail-closed otherwise.
- **Capability catalog truth (#39/#44)**: added truthful entries for
  job-tracking, external-research, messaging-outreach (drafts only),
  linkedin-member-analytics (not-implemented) and user-supplied
  analytics; job-search stays not-implemented with the precise reason.
- **Retention/privacy (#43)**: messaging_drafts and analytics_metrics
  now have retention sweeps (env knobs MESSAGING_DRAFT_RETENTION_DAYS,
  METRIC_RETENTION_DAYS default 90d) — the privacy doc's claimed
  horizons are now actually enforced in the deployed runtime.
- **Dialect parity (#44)**: job-store row mapping normalizes lifecycle
  timestamps to strict ISO so keyset cursors and records round-trip
  identically on SQLite and PostgreSQL (PG timestamptz representation
  previously broke cursor rebinding); follow_up_at preserved as stored.
  New pg-run2-integration.test.ts proves m6/m7/m8 + dedup + isolation +
  pagination + retention on REAL PostgreSQL (8/8).
- **Test durability**: Batch-5 restart/teardown reworked — the executor
  lifecycle is scoped inside the test (no shared mutable 'closed' flag,
  no ordering coupling); full suite 578/578 across 51 files.

## [Unreleased — 2026-11-29] (Run 2: Batch 4 #42 + Batch 5 #43)

### Batch 4 (#42) — external research + job workflow
- Research adapter framework (src/research/): typed contract (capability
  truth, provenance on every record), SSRF-guarded fetcher (https-only,
  allowlisted host suffixes, raw-IP/private/link-local refused, no port
  443 exceptions, redirect:'error', bounded bodies, textual content
  types only), public-web adapter (user-supplied URLs on configured
  origins), user-data adapter (local records, never fetched), registry
  with truthful capability reports. Config: RESEARCH_ENABLED +
  RESEARCH_ALLOWED_ORIGINS, fail-closed OFF by default. No LinkedIn
  scraping/pretending anywhere — LinkedIn is not a research source in
  the framework.
- Tools: research_status / research_fetch / research_save.
- Job tracking (m6: jobs + job_documents tables; src/jobs/): dedup via
  unique (tenant,user,normalized-source-URL) hash — duplicates are typed
  conflicts, concurrent-safe; status stages saved->researching->
  preparing->applied->closed; append-only notes; follow-up deadlines;
  user documents (resume/cover-letter/checklist/reference...); keyset
  pagination with owner-bound fail-closed cursors; export; hard delete;
  restart durability. Tenant+user isolation at the storage boundary.
- Application PREP tools: checklist + document prep + explicit handoff
  statement; NO submission tool exists (no approved official
  integration).
- Tests: 24 (SSRF policy incl. metadata-IP refusal + redirect refusal,
  adapter truth incl. empty/disabled states + provenance, job store:
  dedup/isolation/stages/notes-races/docs/pagination/export/delete/
  restart/validation).

### Batch 5 (#43) — messaging/outreach/analytics feasibility gates
- Official-API feasibility investigation with evidence URLs recorded in
  docs/batch5-api-feasibility.md (Microsoft Learn LinkedIn docs): member
  inbox & member-to-member messaging = NOT available to this
  integration (no requestable product/permission); outreach prospecting
  = prohibited use case; member/post analytics = real but
  approval-gated (r_member_postAnalytics / r_member_profileAnalytics).
- Messaging: clean provider seam (MessagingChannelProvider + registry)
  whose only registered channel reports the TRUE unavailable state with
  the precise reason; send() can never claim success. Local message
  drafts (m8 table) for compose/review/handoff ONLY. Tools:
  linkedin_messaging_status + linkedin_message_draft_save. NO send/
  inbox/reply tools — nothing pretends to send.
- Analytics (m7: analytics_metrics table; src/analytics/): user-supplied
  metric records with MANDATORY provenance (source, imported-at),
  dataOrigin 'user-supplied' vs 'calculated' distinction enforced,
  aggregates labeled calculated, never presented as actual LinkedIn
  numbers. Live-API gate truthfully reports not-available (no approved
  product). LinkedIn's 48h social-data storage limit respected: no live
  metrics durably cached. Tools: linkedin_analytics_status,
  linkedin_metric_record/list/delete/aggregate.
- Tests: 13 (capability truth, no-fake-send, drafts isolation+restart,
  provenance enforcement, calculated labels, restart durability).

### Parity & operations
- Autonomy tiers classify all 22 new tools (A reads / B local writes;
  no C/D entries because no external-send capability exists).
- METERED_TOOLS extended; catalog/e2e tests updated.
- Suite: 561 tests / 49 files green (was 548/48). typecheck/lint/build
  clean. Smokes: stdio/HTTP/schedule-restart PASS (after rebuild).
- Docs: README capabilities/tools/env/migrations updated; .env.example
  extended; docs/batch5-api-feasibility.md added (evidence URLs).

## [Unreleased — 2026-11-28h] (Run 1 acceptance: issue #44 — strong fencing)

### Priority 0 — scheduler (#41): STRONG lease fencing
- REDEFECTED: the timestamp fencing token compared updated_at, which on
  SQLite has SECOND precision — two lease events inside one clock second
  minted IDENTICAL tokens, so a stale worker could retain authority. 
- Fixed by migration m5: scheduled_posts gains lease_generation, a
  monotonically increasing INTEGER. EVERY authoritative transition bumps
  it (claim, cancel, recovery), and every protected mutation (markPublished,
  markFailed both branches, recovery UPDATE) requires the claim's exact
  generation in the same atomic conditional UPDATE. Generations are
  unique per transition: same-second supersession is now impossible.
- cancel() bumps the generation, so cancelling a running row
  PERMANENTLY invalidates the executing worker (writes match 0 rows).
- recoverInterrupted bumps the generation too — a crashed worker can
  never write after recovery, and recovery never resurrects cancelled/
  completed rows.
- NEW pre-flight fence at the publication boundary: PostScheduler calls
  store.isLeaseHeld(id, generation) immediately BEFORE invoking the
  executor (the real LinkedIn publish) — a provably-stale worker never
  fires the external, non-revocable provider call.
- Documented distributed-systems limit (unchanged, now explicit): a DB
  lease cannot revoke a provider request already accepted externally;
  exactly-once EXTERNAL publication is not promised. Internal state is
  guarded; the pre-flight check narrows the window but cannot close it.
- Deterministic tests: r1-strong-fencing.test.ts — 12 SQLite + 3 real
  embedded-PostgreSQL cases covering same-second supersession, distinct
  generations per claim, late-worker mutation/publish, cancel-before-
  mutation/publish, exactly-one-claim among competing instances,
  truthful recovery accounting, restart recovery with dead old worker.

### Priority 1 — drafts (#39): persistence-boundary validation
- DEFECT: draft text/title bounds existed only in the tool-layer zod
  schemas; the STORE accepted a 3MB text and persisted it (verified by
  test). Fixed: store-level bounds on create() and update() (text
  1..3000, title <= 200, ownership identifiers required, id format) —
  the persistence boundary now enforces them itself.
- New acceptance tests: cursor consistency under concurrent mutation
  (insert between pages, row updated between pages — no duplicates, no
  phantom rows, documented keyset semantics); empty/final page edges;
  MCP error surfaces carry no stack traces or SQL details.

### Priority 2 — media (#40): provider-layer redirect policy tests
- New tests at the REAL provider layer: a 302-answering official endpoint
  is refused fail-closed (redirect target NEVER requested); policy-
  violating URLs (http, foreign host, credentials, port, fragment) never
  reach fetch at all; initializeUpload policy-checks the provider-
  returned URL (a hostile response cannot direct our bytes elsewhere).

### Production readiness
- Health (/healthz), readiness (/ready), and graceful SIGTERM/SIGINT
  shutdown with hard-stop fallback verified present and smoke-tested
  (stdio/HTTP/schedule-restart smokes all PASS).

### Verification
- 524 tests / 47 files green (was 501); typecheck/lint/build clean;
  audit 0 vulnerabilities; secret scan clean. SQLite and real embedded
  PostgreSQL suites reported separately (3 PG fencing tests on real PG).

## [Unreleased — 2026-11-28g] (Run 1 closure: issue #44)

### Batch 1 gap closure
- Cursor security: page cursors are now versioned, base64url-encoded and
  BOUND to the owner (tenant+user+page-end) — cross-owner reuse, forged,
  malformed and legacy raw cursors are rejected before any query
- Draft retention is env-driven (DRAFT_RETENTION_DAYS, default 90) and
  verified operational end-to-end by dedicated sweeper tests

### Batch 2 gap closure
- Bounded input BEFORE decode: encoded length is validated against
  MEDIA_MAX_BASE64_LENGTH before any Buffer.from allocation
- Upload-URL strict policy: https-only, no embedded credentials, default
  port, no fragment, host allowlist limited to linkedin.com / licdn.com
  suffixes; enforced at BOTH the tool and provider layers; redirects are
  never followed (fetch redirect:'error')
- Rejection reasons never echo URLs/hosts/signatures (no leak surface)

### Batch 3 gap closure
- ATOMIC conditional recovery: each recovery mutation is one conditional
  UPDATE carrying status='running' + lease cutoff + attempts guards;
  truthful affected-row counts only
- Lease FENCING at the mutation boundary: claim read-back tokens fence
  markPublished/markFailed — late workers whose lease was superseded
  cannot overwrite newer state (verified by deterministic race tests)
- Residual limitation documented: SQLite updated_at has SECOND precision,
  so fencing within the same second is best-effort there; PostgreSQL has
  microsecond precision (verified on real embedded PG)

### Verification
- 501 tests / 45 files green; typecheck/lint/build clean; secret scan
  clean; audit 0

## [Unreleased — 2026-11-28f] (Batches 1-3: issues #39/#40/#41)

### Batch 1 — Persistent drafts + capability catalog (#39)
- migration m4 drafts table (tenant+user ownership, optimistic version,
  keyset pagination index); SqlDraftStore; five MCP draft tools
  (save/list/get/update/delete) — local-only, never publish
- linkedin_capabilities: fail-closed capability discovery with real
  scope/config state; retention sweep for drafts (90d)

### Batch 2 — Official LinkedIn media publishing (#40)
- Documented Images API pipeline (initializeUpload → signed-URL transfer →
  readiness → posts content.media publish) on real + mock providers
- linkedin_upload_media + linkedin_publish_post_with_media with the full
  text-publish safety stack (confirm gate, budget, ledger, no blind
  retry); LINKEDIN_MEDIA_ENABLED fail-closed gate; base64 schema
  (JSON-representable); SSRF boundary (upload URLs only from our init)
- Live LinkedIn media validation NOT performed (owner credentials) — all
  integration tests are mock-provider, honestly labeled

### Batch 3 — Scheduler durability (#41)
- Watchdog timeout truthfulness: a timed-out execution is terminally
  failed as UNCERTAIN (never re-scheduled for blind retry)
- Lease-guarded recovery: recoverInterrupted(leaseMs) reclaims only rows
  older than the lease horizon — a live worker's fresh running row is
  never stolen by another instance; PostScheduler derives the horizon
  from the watchdog window

### Verification
- 482 tests / 43 files green (clean npm ci + build); typecheck/lint/
  build clean; audit 0; secret scan clean

## [Unreleased — 2026-11-28e] (round-4 final verification program)

### Fixed (issue #34, round-4 adversarial audit)
- P1: scheduler execution watchdog now ON by default (60s) — production
  wiring previously passed no executionTimeoutMs and withTimeout() no-oped,
  so one hung provider call could silently halt ALL tenants' queues.
- P2: crash-orphaned 'in-flight' publish ledger rows recovered at boot
  (marked ambiguous+ended) — content no longer refused as duplicate
  forever after a crash between enter()/exit().
- P2: per-tenant LinkedIn-call budget actually enforced on
  get_my_profile (was constructed but never consumed — dead control).
- P3: session-cookie WRITE path honors SESSION_COOKIE_NAME (login +
  logout clear); duplicate fingerprint NFC + whitespace normalization.
- Governance: lint gate pinned to repo code roots — `eslint .` crawled
  on-disk non-repo directories, making CI and local gates inequivalent.

### Verification
- 435/435 tests (39 files) clean build; typecheck/lint/build/audit/secret
  scan clean; CI `verify` check green on remote for e110abc (API-verified).

## [Unreleased — 2026-11-28d] (next-execution: §7 tool annotations + §8 Agent Skills)

### Added
- MCP tool annotations on every registered tool (readOnlyHint /
  destructiveHint / idempotentHint), derived from each tool's ToolPolicy.
- Server initialize-time instructions pointing agents at the skills.
- Three curated Agent Skills (official SKILL.md format, validated by
  tests/security/agent-skills.test.ts): linkedin-publishing,
  linkedin-post-scheduling, linkedin-connection-troubleshooting.

## [Unreleased — 2026-11-28c] (next-execution program: independent verification + PR4 + README identity)

### Fixed (fresh audit, issue #32)
- P2: budget-exhausted publish no longer strands the content hash as a
  permanent 'in-flight' ledger row (both SQL and memory branches exit()).
- P2: fire-and-forget api_tokens last_used UPDATE is caught — a transient
  DB error no longer fatally terminates the process on Node 24.
- P2: per-client rate limiting is proxy-aware (HTTP_TRUSTED_PROXY; XFF
  honored only from that peer) and the bucket map evicts idle entries;
  behind the shipped Caddy deployment clients no longer share ONE bucket.
- P2: PKCE (S256) added to the OAuth authorization-code flow.
- P3: username-enumeration timing oracle equalized (dummy-hash cost);
  oversized-webhook handler resolves on error/close; subscriptions
  read-modify-write locks FOR UPDATE on Postgres; SESSION_COOKIE_NAME
  honored; billing API routes reject bearer tokens; .env.example matches
  the real key set (drops phantom STAGING_PUBLIC_URL).

### Docs
- README rewritten to the verified identity (implementation + documented
  limitations); Node floor stated as 22.5+ everywhere; recent engineering
  program summary with test counts.

## [Unreleased — 2026-11-28b] (follow-up program: adversarial audit + PR1/PR2/PR3 remediation)

### Fixed (audit findings #22-#29, all evidence-tested)
- P0 #22: scheduled posts bypassed the billing entitlement gate — the
  scheduler executor now passes the SAME withBillingGate + auditedRun
  wrappers as MCP dispatch (entitlement, quota, audit, metrics at fire time).
- P1 #23: autonomy tier policy was dead code — now enforced at dispatch
  (withTierPolicyGuard interposes registerTool; unclassified tools fail closed;
  tier C/D require confirm:true, payload-independent).
- P1 #24: cancel/claim race — markPublished/markFailed guarded by status
  'running'; cancelled-mid-execution rows stay cancelled.
- P1 #25: scheduler tick errors crashed the process — caught + degraded.
- P2 #26: webhook dedupe key derived from SIGNED content (header no longer
  trusted); replays with varied header ids dedupe.
- P2 #27: engines floor corrected to >=22.5.0 (node:sqlite).
- P2 #28: scheduled_posts retention (terminal-only, 90d) + disconnect
  cascade-cancels outstanding schedules.
- P3 #29: claim off-by-one (maxAttempts REAL executions), SQLite partial
  index, correct auth_tag derivation, injected backoff clock, execution
  watchdog, dead seam removal.

## [Unreleased — 2026-11-28] (master assignment: audit, P0/P1 fixes, scheduling, autonomy tiers)

### Fixed (audit findings)
- METERED_TOOLS parity: four metered tool names omitted the linkedin_
  prefix and silently collapsed into the 'other' metrics bucket; a
  bidirectional parity test now guards the catalog (audit P0).
- PostgresExecutor statement_timeout NEVER applied outside transactions:
  plain query()/execute() emitted SET LOCAL outside transaction blocks,
  which PostgreSQL warns about and IGNORES — the per-statement timeout
  only actually worked inside with(). Now session-level via pool
  connect + SET LOCAL retained only on the real transaction path; both
  paths regression-tested with pg_sleep (audit P0, step 21 root cause:
  87 warnings/run eliminated).
- Restored BILLING_ARCHITECTURE.md and OPERATIONS_RUNBOOK.md (cited by
  README/CHANGELOG but removed by the baseline replacement commit).

### Added
- Durable post scheduling (master assignment steps 12/16):
  scheduled_posts table (migration m3), claim-based exactly-once worker,
  bounded retries WITH backoff, restart recovery, cancellation,
  3 confirmed MCP tools (schedule/list/cancel) — refuses in-memory mode
  rather than faking durability. 12 tests + live crash-recovery smoke.
- Autonomy tier model (step 14): A read / B prepare / C autonomous
  execution / D high-impact; exhaustive classification of every
  registered tool, fail-closed on unclassified actions, payload-
  independent decisions (prompt-injection defense at the policy layer).
  9 tests.
- REQUIREMENTS_MATRIX.md: the full audit deliverable (20 requirement
  rows with status/test/security columns + external blockers).

## [0.10.0] — 2026-11-27 (M9 + M10 — Hosted SaaS, Monetization & Scale/Ops)

### Added — M9 (issues #13/#14, hosted SaaS & monetization)
- Billing backend: Razorpay TEST-mode provider contract, HMAC-verified
  webhook route (raw-body capture before parsing, timing-safe compare,
  event-id dedupe), subscription state machine (active/trial/past-due
  grace/expired/canceled/revoked), transactional event application,
  entitlement enforcement gate at tool dispatch (fail-closed), atomic
  quota take with insert-claim first-materialization fix (Postgres FOR
  UPDATE + SQLite, no oversubscription under concurrency).
- Billing REST API (authenticated console surface): GET
  /api/billing/summary (server-authoritative dashboard payload), POST
  /api/billing/checkout (test-mode pending state; NEVER writes
  entitlements — activation is webhook-only), POST /api/billing/cancel
  (cancel-request; revocation only via verified webhook). Session tenant
  identity only, CSRF double-submit, audit rows, billing-disabled
  servers 404 the whole surface.
- Billing UI: complete Billing tab in the /admin console (dashboard,
  usage meter, server-catalog plan grid, payment-pending checkout state,
  two-gate cancellation, self-hosted/session-error/network/exhaustion
  states, XSS-escaped rendering).
- Remediation defects: explicit BILLING_ENABLED boolean parser
  (fail-closed startup validation) and the first-materialization quota
  race; documented webhook_events retention decision (no destructive
  pruning — replay protection preserved).

### Added — M10 (issue #17 area, Scale & Operations)
- In-process metrics registry (zero new dependencies, bounded label
  space, no tenant labels): HTTP requests/errors by route class,
  in-flight gauge, MCP tool call outcomes, billing gate decisions,
  uptime/restart generation.
- GET /metrics (Prometheus text exposition, unauthenticated, secrets-free)
  and GET /ready readiness probe (bounded 1s SELECT 1 through the real
  pool; 503 + reason when the DB is not answering; in-memory always
  ready). Liveness stays /healthz.
- Operational runbook (08_WORKFLOW/OPERATIONS_RUNBOOK.md): probe wiring,
  metric reference, alert starting points, incident quick paths.
- Workspace smoke scripts (stdio + HTTP) that run the real compiled
  server as live processes and exercise the full billing + ops surface.

### Tests
- M9: billing webhook E2E (13), billing API full-stack E2E (13),
  headless UI contract suite (12, jsdom devDependency), PG billing
  integration incl. concurrency; M10: ops-metrics-ready suite (14).
- Full suite 378/378 (31 files), typecheck/lint/build clean, npm audit
  0/0, secret scan clean.

## [0.8.0] — 2026-11-27 (M8 — Release Engineering, issue #15)

### Added
- AGPL-3.0-or-later licensing: full LICENSE text, NOTICE, package.json
  `license` field; dependency license census enforced by an automated
  release-checklist test.
- CONTRIBUTING (gates, DCO sign-off, secret-scan hard gate),
  Contributor Covenant CODE_OF_CONDUCT, expanded SECURITY_POLICY
  (reporting channel, SLA, scope), RELEASE_CHECKLIST.
- GitHub Actions CI (typecheck/lint/build/full tests/audit).

## [0.7.0] — 2026-11-27 (M7 — Security Hardening, issues #12/#16)

### Added
- THREAT_MODEL (assets, trust boundaries, 14-row STRIDE with test
  evidence) and DATA_PRIVACY (per-class retention table, deletion
  semantics, log hygiene).
- RetentionSweeper per-data-class TTL enforcement + PeriodicSweeper
  runtime wiring (ADR-010/D-006 closed); transactional account removal
  (deleteUser); auditedRun tool-call audit coverage (ADR-022).
- 18 regression tests (retention 9, threat-model 7, real-PG 2).

## [0.6.0] — 2026-11-27 (M6 — Claude & ChatGPT Integration)

### Added
- Real-PostgreSQL integration suite (embedded-postgres 19, tenant
  isolation, budget races, restart survival), staging preflight +
  smoke scripts, Claude/ChatGPT client compatibility suites, connector
  docs, roadmap reconciliation record.

## [0.5.0] — 2026-11-27 (M5 — Persistence & Production Infrastructure)

### Added
- SQL persistence (Postgres/SQLite) behind the same vault/budget/ledger
  contracts; AES-256-GCM ciphertext-only token rows; migrations;
  credential auth (scrypt, digest-at-rest sessions/API tokens, CSRF);
  Docker/compose staging topology (ADR-018/019).

## [0.4.0] — 2026-11-27 (M4 — Publishing & Write Safety)

### Added
- linkedin_draft_post / preview_post / publish_post tools with
  confirm:true schema gate, content validation, duplicate window,
  in-flight lock, daily budget, no auto-retry on ambiguous writes;
  op ledger with write-safety accounting (ADR-015/016/017).

## [0.3.0] — 2026-11-26 (M3 — Member Profile & Scope Transparency)

### Added
- linkedin_get_my_profile (OIDC userinfo, strict allowlist, ADR-014),
  granted-scope truth model + linkedin_list_granted_scopes (ADR-013).

## [0.2.0] — 2026-11-26 (M2 — LinkedIn OAuth & Connection Lifecycle)

### Added
- 3LO OAuth connect/status/disconnect tools, CSRF state store,
  AES-256-GCM token vault, connect-rate limit, mock provider with
  deterministic fixtures.

## [0.1.0] — 2026-11-26 (M1 — Foundation & MCP Infrastructure)

### Added
- MCP server (stdio + Streamable HTTP), strict TypeScript, zod config
  validation, redacting logger, loopback/body-cap transport tests.
