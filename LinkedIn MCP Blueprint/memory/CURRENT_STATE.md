# Current State — evidence-backed repository snapshot

**Project status:** repository-side implementation and automated hardening are substantially complete. The project is ready to move from coding into controlled local/owner acceptance after the current `develop` CI run completes. It is not production-released.

**Latest fully verified code commit:** `develop` commit `ef8f6218bc648a1fe13f6594f08b8e1a42190052`.
**Latest full CI evidence:** [GitHub Actions #47598533064](https://github.com/Hugs-4-Bugs/linkedin-mcp-server/actions/runs/47598533064) passed on that exact commit: 76 test files / 803 tests, typecheck, lint, build, shell syntax, Docker Compose validation, encrypted PostgreSQL backup/restore smoke, dependency audit and secret scan.
**Current develop HEAD:** `23d1c1b3c64a997f7d19c46fe9957a5c9cfd378e`; this adds only the manual-only documentation publishing workflow. Its CI run [#47598819235](https://github.com/Hugs-4-Bugs/linkedin-mcp-server/actions/runs/47598819235) passed on that exact HEAD: 76 test files / 803 tests plus all required checks.
**Merged implementation PRs:** [#110](https://github.com/Hugs-4-Bugs/linkedin-mcp-server/pull/110), [#111](https://github.com/Hugs-4-Bugs/linkedin-mcp-server/pull/111), [#112](https://github.com/Hugs-4-Bugs/linkedin-mcp-server/pull/112), [#113](https://github.com/Hugs-4-Bugs/linkedin-mcp-server/pull/113).
**Branch policy:** all implementation targets `develop` only. `main` remains at `d5d04c3bcfc0fe48cd1063254fd73501976cbece` and has not been modified.

## Implemented repository capabilities

| Area | Current code state | Evidence / limitation |
|---|---|---|
| MCP transports | stdio and remote Streamable HTTP | Integration and client-compatibility suites |
| Remote MCP authorization | OAuth 2.1 authorization server, discovery, DCR toggle, authorization code + PKCE S256, refresh rotation and revocation | OAuth integration suites; actual ChatGPT/Claude account onboarding remains external |
| LinkedIn account connection | OAuth connection lifecycle, tenant-bound single-use state, encrypted token vault, status/disconnect | Mock/provider tests; live app credentials/scopes require owner validation |
| Profile and scope visibility | OIDC userinfo allowlist and truthful granted-scope reporting | Profile and scope tests; live account validation pending |
| Text publishing | Draft/preview/explicit confirmation, scope and member binding, operation ledger, duplicate/budget guards, ambiguous outcome handling | Mock/provider tests; real account write test requires owner approval |
| Image publishing | Official API provider pipeline, bounded input, signed-upload URL validation/expiry, explicit confirmation and Tier E, fail-closed feature gate | Provider/security/policy tests; LinkedIn product entitlement remains external |
| Video publishing | Dedicated multipart Videos API provider, bounded MP4 upload, part/range/ETag checks, signed URL expiry, readiness and explicit confirmation/Tier E | Provider/security/policy tests; feature gate and app entitlement apply |
| Document publishing | Dedicated Documents API provider, format/size checks, signed URL expiry, readiness and explicit confirmation/Tier E | Provider/security/policy tests; feature gate and app entitlement apply |
| Durable scheduling | SQL-backed scheduler, atomic claims, lease-generation fencing, recovery/watchdog and no blind retry after ambiguous publish | SQLite and PostgreSQL CI suites; deployment topology acceptance pending |
| Drafts | Persistent versioned user-owned drafts with pagination and retention | SQLite/PostgreSQL integration and security suites |
| Research and job workflow | SSRF-guarded permitted research adapters; LinkedIn-owned domains blocked; provenance-aware job tracking and preparation | Mock/integration suites; no LinkedIn Talent API access is claimed |
| Outreach | Company-only prospect workflow with independent-source provenance; LinkedIn-owned URLs/source labels and explicit member profile/person references rejected; deduplication, drafts, approval and manual handoff | Compliance regression tests; no member-data sales prospecting or automated LinkedIn messaging |
| Messaging | Local message drafts and truthful capability status only | No ordinary member inbox/send API access is claimed |
| Analytics | Provenance-aware imported metrics, batch validation, calculated summaries, retention and typed fail-closed LinkedIn analytics provider seam | No live LinkedIn analytics provider is enabled without approved product/scopes; clients may schedule repeated summary-tool calls, server does not push reports |
| Persistence | SQLite and PostgreSQL stores/migrations, tenant ownership and retention sweeps | CI includes PostgreSQL integration; live managed database acceptance remains external |
| Billing | Optional Razorpay test-mode provider, webhook validation, entitlements and usage gates | Disabled by default; live payment credentials/charges are owner-controlled |
| Operations | Health/readiness/metrics, deployment manifests, preflight, encrypted PostgreSQL backup and restore scripts | CI executes encrypted backup/restore against ephemeral PostgreSQL; real staging restore still pending |
| Security | Session/API-token digest storage, CSRF/origin controls, bounded inputs, SSRF defenses, redacted logging, account erasure, explicit write confirmation and an 18-threat evidence-backed model | Automated evidence is not an independent penetration test or certification |

## Phase status

1. **Phase 1 — core implementation:** server, tool catalog, identity, persistence and transport implementation are present; repository-side gaps found in the final audit have been fixed and merged.
2. **Phase 2 — persistence/infrastructure:** implementation and CI recovery smoke are present. Live managed-PostgreSQL, secret-manager, TLS, restore/key-rotation acceptance is still external.
3. **Phase 3 — multi-client and LinkedIn workflows:** shared remote service, ChatGPT/Claude protocol contracts, client onboarding documentation and tool implementations are present. Live web-client onboarding, actual LinkedIn product entitlements and real-account operations remain external acceptance gates.
4. **Phase 4 — security/compliance:** 18-threat model, focused OAuth/session/password-reset review, tenant/CSRF/SSRF/media/scheduler/retention/redaction controls and regression suites are merged. Independent penetration testing and legal/privacy review remain external.
5. **Phase 5 — release:** release checklist and AGPL materials exist. No release/tag/production deployment is authorized by this snapshot.

## Explicit remaining acceptance gates

- Owner-run local integration using the actual development environment and test credentials.
- Public HTTPS staging endpoint and DNS/TLS/network verification.
- Real ChatGPT Web custom MCP plugin authorization and tool invocation on an eligible account/workspace.
- Real Claude Web remote connector authorization and tool invocation.
- LinkedIn Developer application product/scopes, OAuth callback and owner-authorized member account.
- Owner-approved live text/media publishing test; never publish without per-test approval.
- Managed PostgreSQL backup/restore and vault-key rotation against the actual staging deployment.
- Independent penetration test, legal/privacy review and release sign-off.

## Analytics scheduling boundary

`linkedin_metric_summary` is available for on-demand summaries over imported, provenance-bearing metrics. An MCP client may schedule repeated calls using its own automation. This server does not maintain recurring report subscriptions or push notifications because it has no outbound notification transport. Live analytics remains disabled until product approval/scopes and a real provider are verified.

## Deployment boundary

The GitHub Pages documentation workflow is now `workflow_dispatch` only. A prior automatic Pages run failed at Configure Pages; no documentation deployment completed. No application deployment or live LinkedIn operation has been performed.

Do not close owner-controlled issues merely because code/CI evidence exists. Keep external acceptance issues open until the owner independently completes and records the relevant live checks. Never represent protocol tests as live-client acceptance or CI as production certification.
