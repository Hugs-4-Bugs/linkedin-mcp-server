# Progress Tracker — implementation and evidence

**Status:** repository-side implementation and automated hardening batches are merged. The project is ready to move into controlled local/owner acceptance after current `develop` CI completes. It is not production-released.

**Latest fully verified code commit:** `ef8f6218bc648a1fe13f6594f08b8e1a42190052`.
**GitHub Actions:** [#47598533064](https://github.com/Hugs-4-Bugs/linkedin-mcp-server/actions/runs/47598533064) passed 76 test files / 803 tests, typecheck, lint, build, shell syntax, Docker Compose validation, encrypted PostgreSQL backup/restore, dependency audit and secret scan.
**Current develop HEAD:** `23d1c1b3c64a997f7d19c46fe9957a5c9cfd378e`; docs publishing is manual-only; exact-head CI #47598819235 passed 76 test files / 803 tests plus all required checks.
**Merged PRs:** #110 multi-client onboarding; #111 scheduler/PostgreSQL and threat-model hardening; #112 analytics/compliance/media confirmation; #113 manual-only docs publishing.
**Branch policy:** `develop` only. `main` SHA remains `d5d04c3bcfc0fe48cd1063254fd73501976cbece`.

| Workstream | Repository implementation | Automated evidence | Remaining boundary |
|---|---|---|---|
| Phase 1 core MCP | Implemented | stdio/HTTP, server factory, capability and transport tests | Local acceptance on owner environment |
| Phase 2 persistence/ops | SQLite/PostgreSQL migrations, tenant stores, retention, encrypted backup/restore | PostgreSQL integration and backup/restore smoke in CI | Actual staging DB, secret manager, TLS, key rotation and restore acceptance |
| Phase 3 clients | Shared remote MCP/OAuth, DCR toggle, ChatGPT/Claude web onboarding docs and tenant identity model | Client compatibility/OAuth suites | Real ChatGPT Web and Claude Web account onboarding over public HTTPS |
| Phase 3 LinkedIn workflows | Profile, text/image/video/document publishing, drafts, scheduler, research/jobs, company-only outreach, analytics imports, message drafts | Provider, integration, policy and security suites | LinkedIn app products/scopes and owner-authorized live operations |
| Phase 4 security | Session/CSRF, tenant isolation, OAuth state/replay, SSRF, upload URL expiry, explicit upload confirmation/Tier E, retention, redaction, erasure and 18-threat model | 76 files / 803 tests on latest verified code commit | Independent penetration test and legal/privacy review |
| Phase 5 release | Release docs/checklist and AGPL materials | Release governance tests and CI | Owner sign-off, signed tag, artifact checksums and explicit deployment decision |

## Completed repository-side hardening

- Fixed DCR disabled-flag behavior and added regression tests.
- Added staging Secure-cookie regression test.
- Added encrypted PostgreSQL backup/restore CI smoke test.
- Added PostgreSQL multi-instance scheduler claim/recovery/fencing/race tests.
- Added DST explicit-offset and injected-clock retry tests.
- Added provider-issued document/video signed URL expiry enforcement and ambiguous 5xx handling.
- Added explicit `confirm=true` for image/video/document asset uploads and autonomy Tier E.
- Added typed fail-closed LinkedIn analytics provider seam.
- Blocked LinkedIn-owned research domains and LinkedIn member URLs/person URNs from prospect records/drafts/outcomes.
- Added 18-threat evidence-backed security model and focused OAuth/session/password-reset review.
- Made documentation portal publishing manual-only.

## Remaining owner acceptance

- Complete the local test pass against the actual development environment and test credentials.
- Perform public HTTPS staging and real ChatGPT Web / Claude Web connector acceptance.
- Verify LinkedIn Developer app products/scopes and run owner-approved live writes.
- Perform managed database/key rotation/restore rehearsal.
- Complete independent security/legal/privacy review and release sign-off.

No issue is closed by this tracker. Owner-controlled external acceptance issues remain open until independently accepted. CI is not live-client acceptance or certification.
