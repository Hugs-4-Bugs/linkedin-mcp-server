# Current State — evidence-backed repository snapshot

**Project status:** substantial implementation exists; this is not a blueprint-only repository. The project is in code hardening and acceptance preparation, not production release.

**Baseline audited:** `develop` commit `6ee1e1443b6f28a5bd9c6220a7bfbf292b2d9375` (2026-12-05).
**Baseline CI:** GitHub Actions run [#457](https://github.com/Hugs-4-Bugs/linkedin-mcp-server/actions/runs/47561966111) passed on that exact commit: 73 test files / 772 tests, typecheck, lint, build, shell syntax, Docker Compose validation, encrypted PostgreSQL backup/restore smoke test, dependency audit and secret scan.
**Working code-closure branch:** `codex/phase3-phase4-code-closure`. Its changes are not part of `develop` until a reviewed PR is merged.
**Branch policy:** implementation targets `develop` only. `main` is not modified.

## Implemented repository capabilities

| Area | Current code state | Evidence / limitation |
|---|---|---|
| MCP transports | stdio and remote Streamable HTTP | Integration and client-compatibility suites |
| Remote MCP authorization | OAuth 2.1 authorization server, discovery, DCR toggle, authorization code + PKCE S256, refresh rotation and revocation | OAuth integration suites; actual ChatGPT/Claude account onboarding remains external |
| LinkedIn account connection | OAuth connection lifecycle, tenant-bound single-use state, encrypted token vault, status/disconnect | Mock/provider tests; live app credentials/scopes require owner validation |
| Profile and scope visibility | OIDC userinfo allowlist and truthful granted-scope reporting | Profile and scope tests; live account validation pending |
| Text publishing | Draft/preview/explicit confirmation, scope and member binding, operation ledger, duplicate/budget guards, ambiguous outcome handling | Mock/provider tests; real account write test requires owner approval |
| Image publishing | Official API provider pipeline, bounded input and signed-upload URL policy, fail-closed feature gate | Provider/security tests; LinkedIn product entitlement remains external |
| Video publishing | Dedicated multipart Videos API provider, bounded MP4 upload, part/range checks, readiness and guarded post flow | Provider/security tests; feature gate and app entitlement apply |
| Document publishing | Dedicated Documents API provider, format/size checks, readiness and guarded post flow | Provider/security tests; feature gate and app entitlement apply |
| Durable scheduling | SQL-backed scheduler, atomic claims, lease-generation fencing, recovery/watchdog and no blind retry after ambiguous publish | SQLite and PostgreSQL CI suites; deployment topology acceptance pending |
| Drafts | Persistent versioned user-owned drafts with pagination and retention | Integration/security suites |
| Research and job workflow | SSRF-guarded permitted research adapters; provenance-aware job tracking and preparation | Mock/integration suites; no LinkedIn Talent API access is claimed |
| Outreach | Company-only prospect workflow with independent-source provenance, LinkedIn-domain/member-reference rejection, deduplication, drafts, approval and manual handoff | LinkedIn-owned research URLs and member profile/person references are rejected from prospecting; no member-data sales prospecting or automated LinkedIn messaging |
| Messaging | Local message drafts and truthful capability status only | No ordinary member inbox/send API access is claimed |
| Analytics | Provenance-aware imported metrics, batch validation, calculated summaries and retention; typed fail-closed LinkedIn analytics provider seam | No live LinkedIn analytics provider is enabled without approved product/scopes |
| Persistence | SQLite and PostgreSQL stores/migrations, tenant ownership and retention sweeps | CI includes PostgreSQL integration; live managed database acceptance remains external |
| Billing | Optional Razorpay test-mode provider, webhook validation, entitlements and usage gates | Disabled by default; live payment credentials/charges are owner-controlled |
| Operations | Health/readiness/metrics, deployment manifests, preflight, encrypted PostgreSQL backup and restore scripts | CI validates compose and executes encrypted backup/restore against ephemeral PostgreSQL; real staging restore still pending |
| Security | Session/API-token digest storage, CSRF/origin controls, bounded inputs, SSRF defenses, redacted logging, account erasure and security regression tests | Automated evidence is not an independent penetration test or certification |

## Phase status

1. **Phase 1 — core implementation:** core server, tool catalog, identity, persistence and transport implementation are present. Continue resolving any evidence-backed gaps found by the final audit.
2. **Phase 2 — persistence/infrastructure:** implementation and CI recovery smoke are present. Live managed-PostgreSQL, secret-manager, TLS, restore/key-rotation acceptance is still external.
3. **Phase 3 — multi-client and LinkedIn workflows:** shared remote service, ChatGPT/Claude protocol contracts and client compatibility tests exist. Live web-client onboarding, actual LinkedIn product entitlements and real-account operations are not CI claims.
4. **Phase 4 — security/compliance:** substantial controls and regression tests exist. Threat-model evidence and the focused OAuth/session/password-reset review must be reconciled; independent penetration testing and legal/privacy review remain external.
5. **Phase 5 — release:** release checklist and AGPL materials exist. No release/tag/deployment is authorized by this state snapshot.

## Explicit external acceptance gates

- Public HTTPS staging endpoint and DNS/TLS/network verification.
- Real ChatGPT Web custom MCP plugin authorization and tool invocation on an eligible account/workspace.
- Real Claude Web remote connector authorization and tool invocation.
- LinkedIn Developer application product/scopes, OAuth callback and authorized member account.
- Owner-approved live text/media publishing test; never publish without per-test approval.
- Managed PostgreSQL backup/restore and vault-key rotation against the actual staging deployment.
- Owner/security/legal review and release sign-off.

These are not implementation excuses: all code, mocks, deterministic tests, documentation, deployment scripts and CI evidence that can be produced without those external credentials must be completed first. Do not mark external gates complete from mocked tests.

## Active repository work

The code-closure branch updates the stale project-state documents and brings the M7 threat-model evidence into the current baseline. After the branch CI passes, merge only into `develop`, record the resulting SHA, and reconcile open issues without closing owner-controlled issues.

## Non-negotiable verification rules

- Never modify `main` or force-update shared history.
- Re-verify branch SHA/tree before each implementation batch.
- Do not claim local tests were run when only GitHub Actions ran.
- Do not claim live LinkedIn, ChatGPT, Claude, managed-cloud, penetration-test or certification evidence from mocks/CI.
- Do not weaken tests to make CI green.
