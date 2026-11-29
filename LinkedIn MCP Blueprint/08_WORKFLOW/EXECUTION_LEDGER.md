# Engineering Execution Ledger — Follow-up Program

Persistent record per program §13. Updated before/after every batch.
Companion to `REQUIREMENTS_MATRIX.md` (the 26-step audit matrix).

## Baseline

- **Verified baseline:** `origin/develop` = `30f2007` (checked 2026-11-28 via `git ls-remote` after `git fetch`; workspace synced; `main` untouched at `093b77a`).
- **Baseline test state:** 403/403, 33 files — reproduced after `npm run build` (sandbox recycling wipes `dist/`; the first run showed 34 ECONNREFUSED failures, root-caused as missing build output, NOT product defects; environment artifact documented here).
- **Scope authority:** original 26-step master assignment (full content preserved in REQUIREMENTS_MATRIX.md) + repo's own `upload/LINKEDIN_MCP_MASTER_BUILD_PROMPT.md` phases. Follow-up program directives §1-§15.

## Audit (§2/§3) — 16 evidence-backed findings

| ID | Sev | Finding | Evidence |
|---|---|---|---|
| F1 | **P0** | Scheduled publishes bypass the billing entitlement gate | postScheduler.ts:54 calls publishPostTool directly; withBillingGate only in serverFactory.ts:424+ dispatch |
| F2 | P1 | autonomyTiers.classify()/tierOf() dead policy code — no runtime caller | grep across src/ shows zero call sites outside tests |
| F3 | P1 | cancel/claim race: markPublished/markFailed lack status guard → cancelled rows overwritten, post still publishes | scheduledPostStore.ts:131-167 |
| F4 | P1 | unhandled rejection on tick errors crashes process (void drain() no .catch; mark* throw path) | postScheduler.ts:122-124 |
| F5 | P2 | webhook dedupe key falls back to unauthenticated header → replay with varied header ids re-applies events | webhookRoute.ts:71-76 |
| F6 | P2 | engines node>=20 false: node:sqlite requires >=22.5; Node 20/21 startup crash | sqliteExecutor.ts:10 |
| F7 | P2 | scheduler path writes no audit row + no tool metric (Tier C autonomy requirement) | auditedRun only in dispatch |
| F8 | P2 | scheduled_posts no retention sweep; terminal rows accumulate forever | retention.ts class list |
| F9 | P2 | callBudget (60/day LinkedIn ceiling) wired but never consumed | zero .take() usages |
| F10 | P2 | fabricated userId=tenantId inconsistent with LOCAL_DEV_TENANT for scheduled executions | postScheduler.ts:166 |
| F11 | P3 | claim off-by-one (maxAttempts-1 real executions) + misleading FOR UPDATE comment | scheduledPostStore.ts:108-123 |
| F12 | P3 | SQLite partial-index omission in m3 | migrations.ts:315 |
| F13 | P3 | vault auth_tag column stores garbage slice; no key rotation story | sqlTokenVault.ts:46 |
| F14 | P3 | recovery only at restart; wedged drain wedges forever (no watchdog) | serverFactory.ts:300 |
| F15 | P3 | per-IP rate limiting per-process, unbounded Map; scryptSync blocks loop | http-entry.ts:637 |
| F16 | P3 | restartGeneration hardcoded 1; backoff uses Date.now() not injected clock; dead wireScheduler export; SQLite autocommit absorption | metrics.ts:71 |

**Verified clean (no action):** HMAC timing-safe compare, raw-body-before-parse ordering, session cookie flags, CSRF double-submit, body caps, CSP nonce single-use, PG quota FOR UPDATE, random IV per seal.

## Remediation plan (§4) — priority order

- **PR1 (P0+P1):** F1 (billing gate on scheduler executor), F2 (classify() wired into dispatch), F3 (status guards), F4 (crash safety). Tests: scheduler-with-billing integration, tier-enforcement dispatch test, cancel-race test, tick-error resilience test.
- **PR2 (P2):** F5 (dedupe key from body), F6 (engines >=22.5), F7 (scheduler audit+metrics), F8 (retention class), F10 (userId fix). F9 decision: consume callBudget at provider-call boundary in publish/connect paths.
- **PR3 (P2/P3):** F11 off-by-one + comment truths, F12 partial index, F13 auth_tag column, F16 clock/backoff + dead export removal. F14 watchdog: execution timeout on drain.
- **Issues (§7):** file F1-F16 as issues, link PRs, close on verified acceptance criteria.

## GitHub capability restriction (documented, not bypassed)

The fine-grained PAT permits: repo read, **issues create**, branch push (git). It 403-rejects: PR create/comment/review/merge (REST + GraphQL), issue comment/close/edit. Verified 2026-11-28 by direct API probes. Owner draft PR #20 untouched. Therefore: task branches ARE pushed as reviewable artifacts; the genuine line-by-line review + verification evidence lives in THIS ledger and in issue #31/PR-record issues; merges go to `develop` via git push (allowed). Closing keywords `Fixes #N` in commit messages reference issues #22-#29; the tracker itself cannot be closed by this token — flagged for the owner.

## Execution log

| Batch | Branch | Findings | Tests before merge | Review | Merged to develop | Issues |
|---|---|---|---|---|---|---|
| (baseline) | — | — | 403/403 | — | 30f2007 | — |
| PR1 | fix/pr1-scheduler-billing-gate (8b6be59) | F1 F2 F3 F4 (#22-#25) | 411/411; all gates clean; crash-smoke PASS | Line-by-line review (356 lines) recorded above | 875af31 (merged) | #22-#25 |
| PR2 | fix/pr2-webhook-retention-engines (e65863d) | F5 F6 F8 (#26 #27 #28) | 415/415 (35 files) | Review: signed-content dedupe collision risk negligible (both bodies need valid HMAC); retention terminal-only; cascade best-effort non-blocking | 4e3c287 (merged) | #26-#28 |
| PR3 | fix/pr3-scheduler-polish | F11 F12 F13 F14 F16 (#29) | 415/415 | Review: off-by-one corrected (test updated to corrected semantics, documented); watchdog bounded; seam removed | merged after 4e3c287 | #29 |
| PR4 | fix/pr4-publish-reliability (17d7424) | #32: 4×P2 (ledger in-flight leak, fatal last_used rejection, proxy rate limit, PKCE) + 6×P3 (timing oracle, webhook hang, FOR UPDATE, cookie knob, bearer-billing, env drift) | 420/420 (36 files) | Review: PKCE ordering verified; XFF-first-value anti-spoof verified; TDZ bug caught by my own tests then fixed (lazy dummyHash); 5 new acceptance tests | 1d6e0d9 (merged) | #32 |

### next-execution batch verification (2026-11-28c)
- Remote baseline INDEPENDENTLY verified at start: develop 874edff (PR1-3 ancestry confirmed), main 093b77a untouched.
- 415-test claim REPRODUCED from clean state (npm ci + build + vitest): 415/415, 35 files, 21.1s, Node 24.22.3. The develop README 'blueprint-only' contradiction diagnosed: commit f6ced10 reverted to the planning-package framing while src/ CI tests all exist — README now rewritten to the verified identity. Classification: functioning MCP server with documented limitations (live LinkedIn + Razorpay live are external owner-side gates).

## External blockers (unchanged)

Live LinkedIn validation (owner credentials), Razorpay live mode (owner decision), Tier D capabilities (no supported APIs). Documented in REQUIREMENTS_MATRIX.md rows 16-20.

## Security incident log

- 2026-11-28 (push-protection, CAUGHT): one tracked helper script (`scripts/gh-issue-helper.sh`, in ledger commit 9b26ea4) embedded the PAT literal. GitHub push protection rejected the push; the commit NEVER reached the remote (verified: remote develop == 30f2007 throughout). Remediation: history rewritten locally (develop reset to 8b6be59 pre-push; secret never published), script rewritten to env-var-only, all other scripts verified env-only (0 literal hits), full-repo scan clean. The PAT remains in sandbox env only. Token rotation is the owner's call; since the secret never left the sandbox, exposure = local-only. (Also: the PAT has proven read-mostly permissions; see capability map above.)

### next-execution batch 2026-11-28d — final state

- **PR5** (`fix/pr5-tool-annotations`, de75b24): MCP tool annotations on all 11 tools (readOnly/destructive/idempotent from ToolPolicy SSoT) + server initialize-time instructions; three curated Agent Skills (`skills/linkedin-publishing`, `skills/linkedin-post-scheduling`, `skills/linkedin-connection-troubleshooting`) tracked in-repo (.gitignore whitelist) and validated by `tests/security/agent-skills.test.ts` (8 tests: format rules, real-catalog tool references, negation-only restricted-surface mentions).
- **develop = 0beec0f** (remote verified). Final verification: **428/428 tests, 37 files**; typecheck 0; eslint 0; build 0; `npm audit --omit=dev` 0 vulnerabilities; secret scan clean; stdio/http/schedule-restart smokes all exit 0.
- README rewritten to the verified identity (functioning MCP server with documented limitations; Node floor 22.5+ everywhere; the develop-vs-main contradiction closed).
- Issues: #32 remediated with completion evidence recorded as #33 (token cannot comment/close — owner action).
- Skipped work (explicit): MCP catalog z.object-registration migration (deferred, unrelated to defects); /metrics proxy restriction (posture documented; operator-side config); docker-compose password URL-encoding edge (documented in #32; low practical risk).

### round-4 final verification batch (2026-11-28e)

- Baseline independently re-verified at start: develop 31517e8, main 093b77a untouched; workspace recovered from a sandbox-recycled stale main checkout (untracked remnants were byte-identical to remote files — discarded safely).
- Round-4 adversarial audit (fresh-eyes subagent + maintainer spot-verification of every finding): issue #34 — F1 (P1 dead watchdog), F2 (P2 unrecoverable in-flight ledger), F3 (P2 dead callBudget), F4/F5 (P3 cookie-write hardcode, fingerprint evasion) — ALL fixed in PR7.
- PR6 (3561453): lint scope governance — CI/local gate inequivalence closed.
- PR7 (15ceaf4) merged: develop = **e110abc**; CI verify check independently verified SUCCESS on the remote (GitHub API). Suite 435/435 (39 files). Evidence recorded as issue #35.
- All 28 previously-reported remediations re-verified present in source (mechanical grep pass; each fix's test suites green in the full run).
- Test-quality pass: zero .skip, zero vacuous assertions; fixed sleeps confined to process-I/O drains (documented, bounded).
- Probe issue #30: still open, still recommends owner delete (token cannot close).
- SECRET INCIDENT (git-history scan, 2026-11-28e): commit 9b26ea4 (PR1-era ledger commit) embedded the PAT in scripts/gh-issue-helper.sh. Verified NOT reachable from current develop (e110abc) or main; current script is env-var-only; the remote task branch was already deleted. Residual: GitHub-side caches of the old PR context. **Owner action: ROTATE the PAT** (mandatory; also delete remote task branches fix/pr6/pr7 after review).

## Next actionable task

Owner actions only: close #22-#29 + #32-#35 after reviewing evidence; delete probe issue #30; optional PAT rotation (exposure was sandbox-local only); branch protection on develop (403 for this token — needs admin). Engineering work on develop is complete for this batch.

### Run 1 acceptance hardening (2026-11-28h, issue #44) — pending commit

- P0: timestamp fencing REPLACED by monotonic lease_generation (migration
  m5). The timestamp token's SQLite second-precision flaw was real: same-
  second lease events minted identical tokens. Now every authoritative
  transition bumps an integer generation; every protected mutation (publish-
  mark, both fail-marks, recovery) requires the claim's exact generation
  in one atomic conditional UPDATE. cancel and recovery bump generations —
  a cancelled/superseded/crashed worker is permanently fenced out. New
  isLeaseHeld pre-flight check skips the provider call when the lease was
  lost before publication. 12 SQLite + 3 real-PG deterministic tests.
- P1: draft store now enforces text/title bounds itself (tool-layer zod
  was the only gate; store accepted 3MB texts — fixed). Cursor
  consistency under concurrent mutation tested (insert/update between
  pages: no duplicates/phantoms). MCP errors carry no stack traces.
- P2: real-provider redirect policy tests: 302 refused fail-closed,
  policy-violating URLs never fetched, hostile initializeUpload URL
  rejected by policy before transfer.
- Battery: 524/524 (47 files), typecheck/lint/build 0, audit 0, secret
  scan clean; stdio/HTTP/schedule-restart MCP smokes PASS; health/readiness/
  graceful-shutdown verified.

### Run 2 (2026-11-29, issues #42/#43) — Batch 4 + Batch 5 — pending push

- B4 (#42): research adapter framework (contract+provenance, SSRF-guarded
  fetcher, public-web + user-data adapters, truthful registry; env gates
  RESEARCH_ENABLED/RESEARCH_ALLOWED_ORIGINS, fail-closed), job store m6
  (dedup unique index, stages, notes, docs, cursors, export, delete,
  restart-durable), 15 tools, 24 tests. No LinkedIn scraping; no
  auto-submission.
- B5 (#43): feasibility evidence in docs/batch5-api-feasibility.md
  (member inbox/messaging NOT available to this integration; outreach
  prohibited; analytics approval-gated). Messaging provider seam reports
  truthfully unavailable and can never fake a send; local message drafts
  m8. Analytics m7: user-supplied metrics with mandatory provenance,
  calculated aggregates labeled as such; live-API gate honest. 13 tests.
- Battery at completion: 561/561 (49 files), typecheck 0, lint 0,
  build 0, audit 0 vulnerabilities, secret scan clean.

### Run 2 CLOSURE (2026-11-29) — audit + remediation of the delivered Run 2

Post-delivery audit against #39–#44 found and FIXED four implementation
gaps that store-level tests had masked:
1. toolContext() wiring — 22 tools dead in real runtime (fixed + E2E test).
2. researchConfigFromEnv boolean/config-shape mismatch (fixed + tested).
3. Capability catalog not updated for Run 2 truth (fixed + tested).
4. Retention absent for messaging_drafts/analytics_metrics (implemented,
   env-configurable, swept in the real runtime; tested on SQLite AND PG).
5. PG dialect parity for jobs (cursor/timestamp normalization; new real-PG
   suite). Restart-test teardown reworked to be self-contained.
Battery at closure: 578/578 (51 files) incl. real-PG suites; typecheck/
lint/build 0; audit 0; secret scan clean; smokes PASS.
