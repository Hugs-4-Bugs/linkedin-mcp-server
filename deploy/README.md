# Deployment (M5 foundation)

This directory makes the server deployable as a remote MCP endpoint with
persistent storage, real authentication and TLS. **Nothing here has been
deployed to a live host yet** — these are verified configuration +
runbooks; the first real deployment is a manual owner action (§Manual steps).

## Topology

```
Internet ──443/TLS── Caddy (auto-HTTPS) ──> app (node, 0.0.0.0:3333) ──> Postgres 17
                                                 │
                                                 ├── /mcp       MCP (OAuth 2.1 bearer / session / API bearer)
                                                 ├── /admin     console UI
                                                 ├── /auth/*    login/logout/state
                                                 ├── /linkedin/* OAuth 3LO routes
                                                 └── /healthz   liveness (no auth)
```

- **App**: `dist/mcp/transport/http-entry.js` (staging config enforces
  0.0.0.0 + persistence + TOKEN_VAULT_KEY + real OAuth provider —
  see `src/config/config.ts` production/staging fail-fast rules).
- **DB**: Postgres 17 (migration `m1:core tables` runs automatically at
  startup, idempotently). SQLite is supported for local/dev
  (`DATABASE_URL=sqlite:file.db`) — same schema, same stores.
- **TLS**: terminated at Caddy; the app itself speaks plain HTTP on the
  compose network only, never published directly.

## First-run sequence (staging)

1. Create the LinkedIn app (owner manual action —
   `05_INTEGRATIONS/LINKEDIN_DEVELOPER_SETUP.md`) and get
   Client ID/Secret; set the redirect URI to
   `https://<hostname>/linkedin/callback`.
2. `cp deploy/env.staging.example deploy/.env` and fill:
   `PUBLIC_HOSTNAME`, `POSTGRES_PASSWORD`, LinkedIn credentials,
   `TOKEN_VAULT_KEY` (32-byte base64: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`).
3. `cd deploy && docker compose up -d`.
4. Create the first console user (keep the DB URL identical). Enter the password at a hidden prompt inside the container; do not pass it as a command argument:
   ```sh
   docker compose exec app sh -lc 'printf "Admin username: "; read -r ADMIN_USER; printf "Admin password: "; read -r -s BOOTSTRAP_ADMIN_PASSWORD; printf "\\n"; export BOOTSTRAP_ADMIN_PASSWORD; node dist/scripts/bootstrapAdmin.js "$ADMIN_USER"; unset BOOTSTRAP_ADMIN_PASSWORD'
   ```
5. Open `https://<hostname>/admin`, sign in, Connect LinkedIn, publish.

## Operations

- **Preflight** (before first up and before every config change):
  `node dist/scripts/preflight.js` — validates env shape, secret strength,
  DB reachability and applies/verifies migrations. Compose deployments:
  set `PREFLIGHT_COMPOSE=1` to also check `POSTGRES_PASSWORD`.
- **Post-deploy smoke** (run against the live host URL). Read the password silently; the script passes it to the login request over stdin, never as an argument:
  ```sh
  printf "Smoke-test password: "; read -r -s SMOKE_PASS; printf "\\n"
  export SMOKE_PASS
  SMOKE_USER=<username> ./deploy/staging-smoke.sh https://<host>
  unset SMOKE_PASS
  ```
  The script performs TLS/health/security-header/401/console/body-cap/login/authenticated-MCP checks. All must pass before connector testing.
- **Health**: `GET /healthz` → `{ok, backend, env}` (also the container
  HEALTHCHECK).
- **Graceful shutdown**: SIGTERM/SIGINT → stop accepting → drain in-flight scheduler/publishing work → close DB pool → exit 0 (10 s hard cap).
- **Migrations**: automatic at startup; a new migration = new entry in
  `src/storage/migrations.ts` (both dialects) + deployment note.
- **Backups**: use `deploy/backup-postgres.sh` for age-encrypted custom-format
  PostgreSQL dumps and SHA-256 sidecars; schedule it nightly and copy artifacts
  off-host. Use `deploy/restore-postgres.sh` only with a separate, empty restore
  database. See `07_OPERATIONS/BACKUP_AND_RECOVERY.md`. The matching vault key
  and age identity must be escrowed separately — tokens/backups are unrecoverable
  without their respective keys. No schedule or restore drill is active by default.
- **Rollback**: redeploy the previous image; schema is additive-only per
  migration policy; never downgrade across destructive migrations.
- **Resource/cost estimate** (single small VM, 2 vCPU/2 GB): app ~150–250 MB
  RSS, Postgres ~100–200 MB for pilot scale; Caddy negligible. Ballpark
  $15–40/month on typical VPS providers at pilot scale. No commitment made
  here; the owner selects the host.

## Security posture (enforced in code, verified by
`tests/integration/remote-security-e2e.test.ts`)

- `/mcp` requires a valid session or bearer credential whenever persistent storage is active (401 otherwise). OAuth discovery, dynamic registration and authorization entrypoints are intentionally public protocol endpoints; token exchange requires a valid client/code/PKCE proof, while browser login and consent POSTs are same-origin checked. LinkedIn connection routes require a session. Local dev loopback without `DATABASE_URL` stays open for the M1–M4 workflow.
- Tenant identity derives ONLY from the authenticated session, API token or MCP OAuth principal (AsyncLocalStorage to the tool layer); caller-supplied tenant headers are never read.
- Server-side session, API, MCP OAuth and CSRF token values are stored as SHA-256 digests; passwords use scrypt (N=16384); authentication errors are uniform.
- Browser login and OAuth authorization/consent POSTs validate same-origin Origin; logout uses a session-bound CSRF digest.
- Security headers (CSP `default-src 'none'`, nosniff, DENY, no-referrer), per-IP rate limit, request body cap (413), bounded consent redirects.
- LinkedIn tokens sealed AES-256-GCM before storage (DB never sees plaintext); disconnect deletes the connected owner's row. Operator password reset revokes sessions, API tokens and MCP OAuth grants while preserving the LinkedIn connection; account erasure removes the vault row and tenant-owned application records.
- Production config fail-fast: mock auth or mock OAuth provider or missing
  persistence/vault key → startup error, not a silent fallback.


## Managed-cloud PostgreSQL deployment

For a cloud VM/container host with a managed PostgreSQL provider, use
`docker-compose.cloud.yml`. Unlike the pilot Compose stack, this file does
not start a local database: it requires an externally managed PostgreSQL
connection and enables certificate-verified TLS by default.

1. Point DNS for `PUBLIC_HOSTNAME` at the cloud host and allow inbound TCP
   80/443. Keep port 3333 private to the Compose network.
2. Create a managed PostgreSQL database and a least-privilege application
   role. Configure network allowlisting/firewall rules for the cloud host.
   Set `DATABASE_URL` in the deployment secret manager. Set
   `DATABASE_SSL=true` unless the provider's private-network instructions
   explicitly require another secure configuration.
3. Configure `PUBLIC_HOSTNAME`, `MCP_OAUTH_ISSUER=https://<hostname>`,
   LinkedIn app credentials and the exact callback
   `https://<hostname>/linkedin/callback`.
4. Generate a 32-byte `TOKEN_VAULT_KEY`; store it in a secret manager
   separately from the database. Do not use the example value.
5. Run preflight in the app image, then start the cloud stack:
   ```sh
   cd deploy
   docker compose -f docker-compose.cloud.yml config --quiet
   docker compose -f docker-compose.cloud.yml build app
   docker compose -f docker-compose.cloud.yml run --rm --entrypoint node app dist/scripts/preflight.js
   docker compose -f docker-compose.cloud.yml up -d
   ```
6. Bootstrap the first admin against the cloud stack (run from `deploy/`).
   Enter the password at the hidden prompt; never pass it as an argument:
   ```sh
   docker compose -f docker-compose.cloud.yml exec app sh -lc 'printf "Admin username: "; read -r ADMIN_USER; printf "Admin password: "; read -r -s BOOTSTRAP_ADMIN_PASSWORD; printf "\\n"; export BOOTSTRAP_ADMIN_PASSWORD; node dist/scripts/bootstrapAdmin.js "$ADMIN_USER"; unset BOOTSTRAP_ADMIN_PASSWORD'
   ```
7. Run `staging-smoke.sh` and `verify-deployment.sh` against the HTTPS
   origin, then connect the ChatGPT and Claude clients as described in the
   integration checklists.

The cloud Compose file enables production fail-fast config, verified database
TLS, a bounded PostgreSQL pool, a readiness-gated proxy, and Caddy HTTPS.
It is a deployable configuration, not evidence that a cloud account, DNS,
managed database, TLS certificate, LinkedIn app or external MCP client has
already been provisioned. Configure backups separately using the backup
runbook; keep the age identity and vault key in separate secure escrow.

## What is NOT yet done (honest)

- No live deployment, no real TLS certificate obtained, no real LinkedIn
  credentials — all require owner manual action.
- Live Claude/ChatGPT connector validation (post-deploy checklists in
  `05_INTEGRATIONS/CLAUDE_INTEGRATION.md` and `CHATGPT_INTEGRATION.md`).
- M6's PG integration tests run a real PostgreSQL 19 engine via the
  `embedded-postgres` devDependency; the compose stack pins postgres:17 —
  same dialect surface; re-run the suite + smoke against the live 17 host
  at first staging deploy.
- Multi-instance horizontal scale is untested (SQLite executor is
  single-process by design; Postgres executor pools per process).
- Migrations tooling is code-defined; no `migrate:rollback` command.
