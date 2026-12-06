# Next Actions — controlled local and external acceptance

Repository-side implementation batches #110–#113 are merged into `develop`. The latest fully verified code commit is `ef8f6218bc648a1fe13f6594f08b8e1a42190052`; GitHub Actions [#47598533064](https://github.com/Hugs-4-Bugs/linkedin-mcp-server/actions/runs/47598533064) passed 76 test files / 803 tests plus typecheck, lint, build, encrypted PostgreSQL backup/restore, dependency audit and secret scan. Current `develop` HEAD `23d1c1b3c64a997f7d19c46fe9957a5c9cfd378e` contains the manual-only docs publishing change; its CI run [#47598819235](https://github.com/Hugs-4-Bugs/linkedin-mcp-server/actions/runs/47598819235) passed on that exact HEAD: 76 test files / 803 tests and all required checks.

## Ordered next steps

1. **Current develop CI is green:** run #47598819235 passed on exact HEAD `23d1c1b3c64a997f7d19c46fe9957a5c9cfd378e`. `main` remains untouched.
2. **Move to controlled local acceptance:** clone/pull `develop`, configure local PostgreSQL/SQLite and test secrets, run the documented smoke suite, verify migrations, OAuth callbacks, tenant isolation, draft/publish preview, media upload confirmation and scheduler lifecycle. Use test accounts and do not publish a real LinkedIn post without explicit per-test approval.
3. **Validate external client contracts:** after an owner-authorized public HTTPS staging deployment, configure ChatGPT Web custom MCP plugin and Claude Web remote connector; test MCP OAuth, tool discovery, `linkedin_connect`, LinkedIn OAuth and `linkedin_status` independently.
4. **Validate LinkedIn entitlements:** verify the actual Developer app products, member scopes, redirect URI, API version and authorized account. Test text/image/video/document writes only with explicit owner approval.
5. **Validate staging operations:** managed PostgreSQL migrations, encrypted backup/restore, vault-key rotation, secret manager, TLS/network controls, readiness, shutdown and retention.
6. **Complete independent assurance:** penetration test, privacy/legal review, data-retention sign-off, incident/restore rehearsal and owner acceptance.
7. **Release only after sign-off:** review release checklist, build reproducible artifacts, checksums, signed tag and deployment plan. Production deployment remains a separate explicit decision.

## Known boundaries — do not misreport as implementation defects

- Live ChatGPT/Claude onboarding requires eligible platform accounts and a public HTTPS endpoint; CI cannot perform it.
- Live LinkedIn API writes require owner-controlled app products/scopes and explicit per-test approval.
- Live analytics remains disabled behind the fail-closed provider seam until Community Management API approval and a real provider exist.
- `linkedin_metric_summary` is on-demand; an MCP client can schedule repeated calls. The server does not push recurring reports because no outbound notification transport exists.
- Prospecting is company-only from independent sources. LinkedIn-owned pages/member identifiers are blocked; no LinkedIn member-data sales prospecting or automated messaging is supported.
- GitHub Pages documentation publishing is manual-only; do not run it without an explicit deployment decision.

Never represent protocol tests as live-client acceptance. Never perform a live LinkedIn write without explicit per-test approval. Never touch `main`.
