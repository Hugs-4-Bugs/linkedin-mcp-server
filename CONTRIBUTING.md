# Contributing to linkedin-mcp-server

Thank you for considering a contribution. Contributions of all sizes are welcome—from documentation and focused tests to bug fixes and feature work.

**The public contributor workflow is GitHub issues and pull requests.** Task-specific instructions aimed at maintainers, coding agents or private implementation sessions (for example, direct-to-`develop` instructions) are not the policy for community contributions. Community contributors should use the workflow below.

## Find or propose a task

- Browse open issues and look for labels such as `good first issue`, `help wanted`, `documentation`, `tests` or `needs reproduction`.
- If an issue is not clearly bounded or you are unsure it is suitable, ask a question in the issue before starting.
- To avoid duplicated effort, comment that you would like to work on an issue and wait for maintainer acknowledgment.
- You can propose a small improvement or bug report if no existing issue fits. Include the problem, expected behavior, evidence/reproduction steps and proposed scope.

## Draft PRs and early feedback

**Draft pull requests are welcome early.** You do not need to complete every local check before opening a draft PR if you want feedback on direction, design or approach. Clearly state what is incomplete, what you have tried and which checks have or have not run.

For a PR ready for substantive review or merge, run and report the checks below (CI may also run them). The maintainer may request additional checks for security-sensitive changes.

## Development environment

- Node.js >= 24 (see `package.json` `engines`); npm >= 10.
- `npm install` — installs runtime and dev dependencies.
- Local, dependency-free workflow: `npm run dev` (stdio, in-memory storage, mock OAuth provider). No LinkedIn credentials needed.

## Checks for review-ready PRs

```
npm run typecheck
npm run lint
npm run build
npx vitest run
bash scripts/secret-scan.sh
```

Real-PostgreSQL tests (`tests/integration/pg-integration.test.ts`) auto-provision an ephemeral embedded PostgreSQL on first run. If they are skipped locally, state that in the PR; CI coverage is not a substitute for reporting what you ran.

## Scope and expectations

1. **Issue scope:** PRs should map to a GitHub issue; reference it with `Refs #N` (never `Fixes`/`Closes`—the owner closes issues).
2. **Secrets:** never commit credentials, tokens or real LinkedIn data. The secret scan is a hard gate; fixtures only.
3. **Tests:** security-relevant changes require regression tests for both allowed and rejected paths. Do not weaken or skip existing tests.
4. **License:** contributions are licensed under AGPL-3.0-or-later (see LICENSE and NOTICE). Keep applicable file header comments.
5. **Sign-off:** commits carry `Signed-off-by: Name <email>` (`git commit -s`), certifying the DCO statement: “I certify that I have the right to submit this work under the project's license.”
6. **Data:** never attach real member data; mock-provider fixtures only (see `src/auth/linkedin/mockProvider.ts`).
7. **Docs:** user-visible behavior changes update README and relevant security/operations documentation in the same PR.
8. **Review boundaries:** OAuth, token storage, tenant isolation, publishing safety, transports and other security-sensitive areas need careful maintainer review. First-time contributors should not be pressured to work on these without guidance.

## Review

Maintainers aim to acknowledge contributions and provide actionable feedback, but response times depend on capacity. Please be respectful and patient. Security-sensitive PRs should explain the threat addressed and identify the regression test(s) that demonstrate the behavior (see [`03_SECURITY/THREAT_MODEL.md`](03_SECURITY/THREAT_MODEL.md)).

## Security reports

Do not disclose vulnerabilities in public issues or pull requests. Use the private reporting channel described in [03_SECURITY/SECURITY_POLICY.md](03_SECURITY/SECURITY_POLICY.md).
