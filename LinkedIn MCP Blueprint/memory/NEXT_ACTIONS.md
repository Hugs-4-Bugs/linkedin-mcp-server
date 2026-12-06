# Next Actions — repository code closure

Baseline `develop`: `6ee1e1443b6f28a5bd9c6220a7bfbf292b2d9375`.
Baseline CI run #457 passed 73 test files / 772 tests plus typecheck, lint, build, Docker Compose validation, encrypted PostgreSQL backup/restore, npm audit and secret scan.

## Ordered work

1. Finish the repository-side Phase 3 audit: verify every implemented tool is registered, policy-gated, tenant-scoped, budgeted where applicable, observable, documented and covered by tests. Reconcile issues #52–#60 and focused issues #65–#76 without claiming live LinkedIn capability.
2. Finish the repository-side Phase 4 audit: reconcile the threat model, review OAuth/session/password reset (#63), verify tenant isolation, CSRF/Origin, token revocation, SSRF, media upload URL safety, scheduler fencing, retention/account erasure and redaction. Add regression tests for every discovered defect.
3. Finish Phase 2 repository-side operations evidence: PostgreSQL migrations, encrypted backup/restore, restore refusal, key rotation procedure, deployment preflight, health/readiness, shutdown and retention. Keep real staging acceptance separate.
4. Reconcile README, configuration reference, capability matrix, architecture, operations runbooks, changelog and release checklist against actual code and exact CI evidence.
5. Run GitHub Actions on the exact PR head: clean install, typecheck, lint, build, full test suite, PostgreSQL integration, dependency audit, secret scan, shell syntax, Docker Compose and backup/restore smoke.
6. Merge only a green, reviewed PR into `develop`; record exact commit and CI run. Do not touch `main`.
7. Only after repository-side code closure, move to owner-run local/manual acceptance and then public HTTPS ChatGPT/Claude/LinkedIn staging acceptance.

## External-only gates (not reasons to leave repository code unfinished)

- Public HTTPS/DNS/TLS and managed PostgreSQL credentials/ACLs.
- LinkedIn Developer product approvals, scopes and owner-authorized account.
- Eligible ChatGPT workspace/account and Claude account for real remote-connector acceptance.
- Owner-approved live publishing tests.
- Independent penetration test, legal/privacy review and final release sign-off.

Never represent CI protocol tests as live-client acceptance. Never perform a live LinkedIn write without explicit per-test approval.
