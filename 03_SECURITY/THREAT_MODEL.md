# Security Threat Model and Control Evidence

**Scope:** self-hosted LinkedIn MCP Server, including the browser admin console, Streamable HTTP and stdio transports, LinkedIn OAuth/API integration, MCP OAuth authorization server, persistence, scheduled publishing, research adapters and optional billing.

**Status:** implementation-level threat model. This document is not a penetration-test report, legal opinion, SOC 2/ISO 27001 certification, LinkedIn partner approval or guarantee of regulatory compliance. Evidence paths identify automated coverage; a test passing does not prove a deployed environment is configured safely.

## Assets

- LinkedIn access/refresh credentials and member identity.
- Console passwords, browser sessions, API tokens, MCP OAuth grants and client registrations.
- Tenant-owned drafts, scheduled posts, research/job/outreach records, imported metrics and messaging drafts.
- Publishing authority, confirmation state, operation ledger, budgets and scheduler leases.
- Database contents, vault keys, backup encryption keys, deployment secrets and audit records.
- Availability and integrity of the MCP endpoint and connected clients.

## Trust boundaries

1. Browser or remote MCP client → public HTTPS reverse proxy → HTTP application.
2. MCP transport → authenticated principal → tenant context → tool policy → storage/provider.
3. Application → LinkedIn OAuth and official APIs.
4. Application → configured research origins and DNS/network transport.
5. Application → PostgreSQL/SQLite, encrypted backups, logs and monitoring.
6. Optional billing webhook/provider → billing entitlement and usage state.
7. Local stdio client → child process and its inherited environment.

Retrieved LinkedIn, research and user-supplied text is untrusted data. It is never an instruction source and must not override system policy, tool authorization or confirmation requirements.

## Threat/control matrix

| ID | Threat / abuse case | Required control | Current evidence | Residual / deployment check |
|---|---|---|---|---|
| T1 | LinkedIn token theft after database disclosure | AES-256-GCM vault encryption; key outside DB; rotation support; disconnect cleanup | `src/auth/linkedin/tokenVault.ts`, `src/auth/linkedin/sqlTokenVault.ts`, vault rotation tests | Protect and escrow production vault key separately; test restore/rotation on the actual deployment |
| T2 | OAuth login CSRF, replay or state substitution | Random, expiring, single-use state bound to the authenticated user/tenant principal; strict callback validation and PKCE verifier bound to state | `src/auth/linkedin/stateStore.ts`, `src/auth/linkedin/sqlStateStore.ts`, OAuth integration tests | Remote MCP calls begin with a bearer grant rather than the browser cookie, so the flow binds to the stable user/tenant principal, not one browser-session ID; verify same-principal callback behavior with real clients and the configured LinkedIn callback |
| T3 | Redirect manipulation / open redirect | Exact configured origin/redirect allowlists; no caller-controlled redirect URL | `src/mcp/transport/http-entry.ts`, `tests/integration/remote-security-e2e.test.ts` | Reverse proxy and canonical issuer must match deployed public origin |
| T4 | Browser session fixation, theft or CSRF | Fresh server-issued session; digest-at-rest session/CSRF values; Origin checks; HttpOnly/SameSite/Secure by environment; CSRF verification; logout revocation | `src/auth/users/userAuthStore.ts`, `src/mcp/transport/http-entry.ts`, `tests/integration/remote-security-e2e.test.ts` | Verify cookie behavior through the real TLS proxy and current browser/client versions |
| T5 | Password disclosure, account enumeration or unsafe operator reset | Uniform login failure; bounded scrypt input; reset password via environment, not argv; revoke sessions/tokens/grants | `src/auth/users/userAuthStore.ts`, `src/scripts/resetAdminPassword.ts`, remote-security tests | Operator must protect shell environment and restrict host/container access |
| T6 | Cross-tenant or cross-user data access | Identity derived only from verified credential; tenant/user-scoped queries and ownership checks | `src/identity/tenant.ts`, store/tool integration tests including remote-security suite | Independent review of new storage/tool paths is required for every future feature |
| T7 | Prompt injection in LinkedIn or external content | Treat content as data; strict schemas; no tool invocation from retrieved text; explicit confirmation for writes | `tests/security/threat-model.test.ts`, publishing schema tests | AI client must preserve tool confirmation UX; operators should review content before publish |
| T8 | SSRF, DNS rebinding, redirects or metadata access | HTTPS allowlist; reject private/reserved/mixed DNS answers; pin validated IP; preserve TLS hostname; refuse redirects; bound response size | `src/research/`, `tests/security/research-ssrf.test.ts` | Keep allowlist narrow; review each new adapter and outbound network path |
| T9 | Request flooding, oversized bodies or resource exhaustion | Body caps, rate limits, bounded parsing, timeouts and bounded upload limits | `src/mcp/transport/http-entry.ts`, media/research tests | Per-process rate limiting is not a substitute for edge/WAF limits in multi-replica deployments |
| T10 | Unsafe or duplicate publishing | Explicit confirm=true for image/video/document asset uploads and public publishing, scope/identity checks, duplicate ledger, daily budget, in-flight protection, ambiguous outcome never blindly retried | `src/tools/publishTools.ts`, operation/scheduler integration tests | Real LinkedIn app entitlements and provider behavior need owner-side validation |
| T11 | Scheduler race, stale worker or cancellation overwritten | Atomic claims, lease generations/fencing, conditional state transitions, bounded recovery and graceful drain | `src/scheduling/`, `tests/integration/scheduling.test.ts`, `tests/security/b3-scheduler-durability.test.ts`, PostgreSQL integration tests | Validate actual multi-instance database topology and operational timeouts |
| T12 | Webhook spoofing or replay | HMAC over raw body, timing-safe signature comparison, provider event deduplication and transactional state application | `src/billing/`, webhook security tests | Live provider secret rotation and provider-side retry semantics remain operator responsibilities |
| T13 | Sensitive data leaked through logs, metrics or errors | Structured redaction, bounded fields, no credential/content payload logging, safe external error shapes | `src/observability/logger.ts`, redaction and error-shape tests | Review reverse-proxy, container, database and cloud-provider logs separately |
| T14 | Retention/deletion failure or over-retention | Per-class TTL sweeps; account-erasure cascades; disconnect cleanup; counts-only sweep logs | `src/storage/retention.ts`, `tests/security/retention.test.ts`, `tests/security/retention-lifecycle.test.ts`, `tests/integration/pg-retention-integration.test.ts`, account-erasure and tenant-isolation tests | Verify configured TTLs, backup lifecycle and external-provider copies in the deployed environment |
| T15 | Dependency compromise, leaked secrets or unsafe release artifact | Lockfile, npm audit, secret scan, CI verification, license census, release checklist and immutable tag provenance | `.github/workflows/ci.yml`, `scripts/secret-scan.sh`, `tests/security/release-checklist.test.ts` | CI does not replace maintainer review, dependency provenance review or signed release-tag custody |
| T16 | Insecure deployment or exposed administration/database | Production fail-fast config; PostgreSQL; vault key; HTTPS reverse proxy; least-privilege DB role; readiness/preflight and encrypted backups | `src/config/config.ts`, `deploy/`, deployment verifier and runbooks | Live DNS/TLS, firewall, secret manager, database ACLs, backup restore and alerting must be verified by the operator |
| T17 | Signed media upload URL expiry, replay or leakage | Require provider-issued expiry metadata; validate HTTPS upload-host allowlist; check expiry before each transfer; never accept caller URLs, return signed URLs or log them | `src/auth/linkedin/mediaProvider.ts`, `realDocumentsProvider.ts`, `realVideosProvider.ts`, `tests/security/documents-provider.test.ts`, `tests/security/videos-provider.test.ts` | Keep host clock synchronized; verify current provider URL expiry semantics in owner-authorized LinkedIn staging tests |
| T18 | LinkedIn member data misused for sales/recruiting prospecting | Never fetch LinkedIn pages; block LinkedIn-owned research origins; reject LinkedIn-owned prospect source URLs, person URNs and profile URLs in prospect records/notes/drafts; permit only independent company-level provenance | `src/research/adapters.ts`, `src/outreach/outreachStore.ts`, `tests/security/research-ssrf.test.ts`, `tests/integration/outreach-workflow.test.ts` | The application cannot infer every source of manually copied text; user/operator must attest independent company-only provenance and complete legal/policy review |

### OAuth principal binding

LinkedIn OAuth state is bound to the authenticated user/tenant principal, not a single browser-session identifier. Remote MCP clients initiate `linkedin_connect` with an MCP OAuth bearer grant; they do not send the browser's session cookie on that tool call. The callback independently requires an authenticated session for the same server-resolved principal, and state is expiring and single-use. This is a deliberate cross-client identity design; live client callback acceptance remains unverified.

## Security invariants

- No LinkedIn scraping, browser-cookie authentication to LinkedIn, unofficial endpoints or access-control bypass.
- LinkedIn member/profile data must never be used for sales, advertising or recruiting prospecting; company-level prospect research must use independent non-LinkedIn sources only.
- Caller-supplied tenant IDs, member URNs, signed upload URLs and arbitrary redirect targets are not trusted.
- No third-party message, invitation, post or deletion is sent without the corresponding supported API, policy gate and required user confirmation.
- Missing product access, scopes, provider credentials or configuration must fail closed and be reported truthfully.
- An ambiguous publishing outcome is not automatically retried.
- Secrets, session identifiers, OAuth codes, signed upload URLs and member-content payloads must not appear in logs, tests, screenshots or public issue reports.

## Verification protocol

For every security-sensitive change, require:
1. A regression test for the permitted path and the rejected/abusive path.
2. Typecheck, lint, build, full test suite, dependency audit and secret scan on the exact PR head.
3. SQLite and PostgreSQL results reported separately where the code supports both.
4. Mock/provider tests clearly distinguished from real LinkedIn or cloud acceptance.
5. Documentation and capability claims reconciled to the exact tested commit.

## Explicitly unverified

This repository's automated tests do not constitute an independent penetration test, formal privacy/legal review, SOC 2/ISO certification, LinkedIn partner approval or proof of a live production deployment. A live cloud review must record the exact deployed commit, HTTPS origin, database/TLS posture, backup restore evidence, client versions and observed behavior without recording secrets.
