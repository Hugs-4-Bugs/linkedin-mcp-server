# LinkedIn MCP Server

[![CI](https://github.com/Hugs-4-Bugs/linkedin-mcp-server/actions/workflows/ci.yml/badge.svg)](https://github.com/Hugs-4-Bugs/linkedin-mcp-server/actions)
[![License: AGPL-3.0-or-later](https://img.shields.io/badge/License-AGPL--3.0--or--later-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22.5%2B-green.svg)](https://nodejs.org/)
[![M8ven MCP Score](https://m8ven.ai/badge/mcp/hugs-4-bugs-linkedin-mcp-server-vejxt2?v=3095c8f46de03a15519161f7d096476e)](https://m8ven.ai/mcp/hugs-4-bugs-linkedin-mcp-server-vejxt2?s=readme)

A security-first, TypeScript Model Context Protocol (MCP) server that connects an AI client to **official LinkedIn API capabilities** for account connection, profile access, and guarded post publishing. It supports local/self-hosted operation and a separately gated hosted billing mode.

> **Access is determined by LinkedIn.** This server does not scrape LinkedIn, use browser cookies, bypass restrictions, or promise access to APIs/scopes/products that LinkedIn has not granted. Product access and API eligibility can change.

## Contents

- [Capabilities](#capabilities)
- [Architecture](#architecture)
- [Data and request flows](#data-and-request-flows)
- [Tools](#tools)
- [Security model](#security-model)
- [Storage and tenancy](#storage-and-tenancy)
- [Billing and self-hosting boundary](#billing-and-self-hosting-boundary)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Real LinkedIn OAuth setup](#real-linkedin-oauth-setup)
- [HTTP routes](#http-routes)
- [Configuration](#configuration)
- [Development and verification](#development-and-verification)
- [Project layout](#project-layout)
- [Deployment notes](#deployment-notes)
- [Limitations](#limitations)
- [Documentation and governance](#documentation-and-governance)
- [License](#license)

## Capabilities

| Area | Current implementation |
|---|---|
| MCP transports | stdio and Streamable HTTP |
| LinkedIn OAuth | Standard OAuth 2.0 three-legged authorization-code flow (no PKCE for current self-serve access; CSRF state retained) |
| OAuth state | Random, expiring, single-use, tenant-bound state |
| Connection lifecycle | Connect, status, disconnect |
| Profile | Authenticated member OIDC userinfo, strict validation/field allowlist |
| Scope reporting | Requested scopes vs token-response claim, with verification limitations stated |
| Publishing | Draft, preview and guarded publish workflow |
| Write safety | Confirmation schema, content validation, duplicate window, in-flight protection, daily safety budget and operation ledger |
| Local storage | In-memory or SQLite |
| Persistent storage | PostgreSQL |
| Token storage | AES-256-GCM vault; SQL persistence stores encrypted token material |
| Remote auth | SQL-backed session/API-token auth, tenant context, CSRF protections |
| Security | Redacting structured logs, policy authorization, bounded request bodies, rate limits, security headers, retention sweeper, audit events |
| Ops | Liveness/readiness endpoints, Prometheus-style metrics, runbook |
| Durable scheduling | SQL-backed scheduled posts with monotonic lease-generation fencing and atomic non-cancellable publication boundary; interrupted in-flight writes become ambiguous and are never blindly retried (SQLite/PostgreSQL) |
| Drafts | Persistent, versioned, user-owned drafts with keyset pagination and retention |
| Media publishing | Official LinkedIn images API pipeline, config-gated fail-closed (requires LinkedIn app media access) |
| External research (Batch 4) | Modular adapters: permitted public web fetch (SSRF-guarded, allowlisted origins, no redirects) + user-supplied records with provenance; config-gated, OFF by default |
| Job tracking (Batch 4) | Persistent user-owned job records: dedup by source URL, status stages, append-only notes, follow-up deadlines, prep documents, export, hard delete |
| Messaging (Batch 5) | TRUTHFUL capability gates: no LinkedIn messaging API exists for this integration — status reports that; local message drafts (compose/review/handoff) only; NO sending tools |
| Analytics (Batch 5) | User-supplied/imported metrics with mandatory provenance; atomic 1–100 row batch import; aggregates explicitly labeled calculated; live LinkedIn analytics gated off (no approved product) |
| Prospect outreach (Phase 3) | Tenant-scoped company deduplication, qualification, provenance, follow-up reminders, versioned drafts, review/approval, manual handoff and outcome tracking; no message sending |
| Hosted billing | Optional Razorpay TEST-mode integration; disabled by default |
| MCP OAuth (remote clients) | OAuth 2.1 authorization server for remote MCP clients (RFC 8414/9728 discovery, RFC 7591 dynamic client registration, authorization code + PKCE S256, `mcp` + `offline_access` scopes, refresh-token rotation with family revocation, RFC 7009 revocation, `WWW-Authenticate` on 401); ChatGPT and Claude remote OAuth contracts tested in CI; live client-account validation remains owner-side |
| Client targets | ChatGPT Web custom MCP app/plugin and Claude Web custom remote MCP connector (DCR path); Claude Desktop/local stdio remains a separate option. Client plan, workspace permissions and live compatibility vary; see the client integration guides |

## AI client integrations

One remote MCP service and one shared tenant-aware tool catalog serve ChatGPT Web through a custom MCP app/plugin, Claude Web through a custom remote MCP connector, and Claude Desktop through remote MCP or local stdio. AI-client OAuth is separate from the user's LinkedIn OAuth connection. See the [multi-client onboarding guide](LinkedIn%20MCP%20Blueprint/05_INTEGRATIONS/MULTI_CLIENT_ONBOARDING.md) for setup, identity boundaries and live acceptance criteria.

## Architecture

The initial architecture is a modular monolith. Both transports share the server factory and tool catalog; tool logic is not duplicated between transport implementations.

```mermaid
flowchart TD
  Host[AI Host / MCP Client] -->|MCP JSON-RPC| Transport{Transport}
  Transport --> STDIO[stdio transport]
  Transport --> HTTP[Streamable HTTP]
  STDIO --> Factory[Server factory and tool catalog]
  HTTP --> Auth[HTTP auth and tenant context]
  Auth --> Factory
  Factory --> Policy[Tool policy and authorization]
  Policy --> Tools[Connection / Profile / Publishing tools]
  Tools --> Service[LinkedIn connection and provider services]
  Service --> LinkedIn[Official LinkedIn APIs]
  Tools --> Stores[Token vault / operation ledger / budgets]
  Stores --> DB[(SQLite or PostgreSQL)]
  HTTP --> Admin[Admin console and operational endpoints]
  Admin --> DB
  Admin --> Billing[Optional billing and entitlement layer]
```

### Component responsibilities

- **Transport layer:** accepts MCP requests over stdio or Streamable HTTP; handles framing, HTTP request boundaries, route dispatch and shutdown.
- **Server factory:** builds shared runtime dependencies and registers MCP tools.
- **Policy layer:** evaluates tool effect, required scopes, connection state and confirmation rules.
- **Tool layer:** validates inputs, invokes services and returns safe structured results.
- **OAuth/provider layer:** constructs LinkedIn authorization URLs, exchanges authorization codes and requests allowed provider data.
- **Token vault:** encrypts token material; tenants are isolated at the storage boundary.
- **Persistence layer:** SQL abstractions and migrations for persistent state.
- **Operational layer:** health/readiness, metrics, audit, logs, console and billing APIs when configured.

## Data and request flows

### MCP tool invocation

```mermaid
sequenceDiagram
  participant U as User
  participant H as AI Host
  participant M as MCP Server
  participant P as Tool Policy
  participant T as Tool
  participant S as Service / Store
  U->>H: Request
  H->>M: MCP tool call
  M->>P: Validate policy, tenant and connection
  P-->>M: Allow or deny
  M->>T: Execute permitted operation
  T->>S: Provider/store operation
  S-->>T: Result
  T-->>H: Structured MCP result
  H-->>U: Response
```

### OAuth connection

```mermaid
sequenceDiagram
  participant C as MCP Client
  participant M as Server
  participant L as LinkedIn
  participant V as Token Vault
  C->>M: linkedin_connect
  M->>M: Create tenant-bound state
  M-->>C: Authorization URL
  C->>L: User opens URL and consents
  L-->>M: Redirect to configured callback (code + state)
  M->>M: Validate and consume state
  M->>L: Exchange code for token
  L-->>M: Token response
  M->>V: Encrypt and persist token
  M-->>C: Connection accepted
```

State is single-use, expires, and is bound to the tenant. OAuth secrets, authorization codes, access tokens and raw provider payloads must not be logged.

### Guarded publishing

```mermaid
flowchart TD
  A[Draft content] --> B[Validate content and policy]
  B --> C[Preview]
  C --> D{Explicit publish confirmation?}
  D -- No --> E[Do not publish]
  D -- Yes --> F[Check connection and scope]
  F --> G[Check daily budget and duplicate window]
  G --> H[Check operation ledger / in-flight guard]
  H --> I[Call LinkedIn API]
  I --> J[Record outcome]
```

Publishing is a real external write. The server intentionally avoids blind retries after ambiguous write outcomes; callers should reconcile the recorded operation state before retrying.

### Persistent request path

```mermaid
flowchart LR
  Request[HTTP request] --> AuthN[Credential validation]
  AuthN --> Tenant[Authenticated tenant context]
  Tenant --> MCP[MCP dispatch]
  MCP --> Policy[Policy and entitlement gate]
  Policy --> Tool[Tool execution]
  Tool --> SQL[SQL store / provider]
  SQL --> Audit[Audit and bounded telemetry]
```

Remote mode derives tenant identity from the validated session or API token—not from tool arguments or caller-supplied tenant identifiers.

## Tools

The current catalog includes:

| Tool | Purpose | Safety class |
|---|---|---|
| `linkedin_connect` | Starts OAuth and returns the authorization URL | Rate-limited connection initiation |
| `linkedin_status` | Reports connection state, expiry, captured scopes and member identifier | Read |
| `linkedin_disconnect` | Deletes the tenant's stored LinkedIn token material | Confirmation required |
| `linkedin_get_my_profile` | Retrieves the connected member's validated OIDC userinfo | Read; requires active connection and scopes |
| `linkedin_list_granted_scopes` | Reports requested scopes and captured token-response scope information, including uncertainty | Read |
| `linkedin_draft_post` | Creates/validates a draft for publishing | Non-publishing |
| `linkedin_preview_post` | Previews content and relevant publishing checks | Non-publishing |
| `linkedin_publish_post` | Publishes a post through the authorized LinkedIn API | Explicit confirmation and safety checks |
| `linkedin_upload_media` / `linkedin_publish_post_with_media` | Official images-API media upload + publish (config-gated) | Media upload is account-library write; media publish requires confirmation |
| `linkedin_save_draft` / `linkedin_list_drafts` / `linkedin_get_draft` / `linkedin_update_draft` / `linkedin_delete_draft` | Persistent user-owned drafts with signed owner-bound keyset cursors and optimistic version checks on both update and delete | Local user content |
| `linkedin_schedule_post` / `linkedin_update_scheduled_post` / `linkedin_list_scheduled_posts` / `linkedin_cancel_scheduled_post` | Durable scheduled publication queue with lease-generation fencing; edit text/time only before execution begins | Create, edit and cancel require confirmation |
| `research_status` | Truthful research adapter capability report | Read |
| `research_fetch` | Fetch ONE user-supplied https URL on configured origins (SSRF-guarded, no redirects, bounded) | Read of permitted public pages |
| `research_save` | Register a user-supplied research record with provenance | Local write |
| `job_create` / `job_list` / `job_get` / `job_set_status` / `job_add_note` / `job_follow_up` | User-owned job tracking (deduplicated by source URL; `job_list` supports optional case-insensitive title/company text search over STORED records — not live LinkedIn search) | Local user data |
| `job_document_add` / `job_document_list` / `job_document_delete` | Prep documents (resume, cover-letter, checklist…) attached to a job | Local user data |
| `job_delete` / `job_export` | Hard delete / full JSON export of the owner's jobs | Local user data |
| `job_application_checklist` | Application PREPARATION checklist (no automated submission exists) | Read |
| `linkedin_messaging_status` | Truthful messaging capability state (no API available) | Read |
| `linkedin_message_draft_save` / `linkedin_message_draft_list` / `linkedin_message_draft_get` / `linkedin_message_draft_update` / `linkedin_message_draft_delete` | Full local outreach/message DRAFT lifecycle — versioned edits with optimistic concurrency, keyset pagination (never sent by this system) | Local write |
| `linkedin_outreach_prospect_upsert` / `linkedin_outreach_prospect_list` / `linkedin_outreach_prospect_update` / `linkedin_outreach_followups_due` / `linkedin_outreach_draft_create` / `linkedin_outreach_draft_transition` / `linkedin_outreach_record_outcome` / `linkedin_outreach_events` | Prospect pipeline with provenance, qualification, follow-up reminders, reviewed drafts, manual handoff and outcome audit trail; never sends | Local write/read |
| `linkedin_analytics_status` | Truthful analytics capability state | Read |
| `linkedin_metric_record` / `linkedin_metric_import` / `linkedin_metric_list` / `linkedin_metric_delete` | User-supplied metrics with mandatory provenance; import supports atomic batches of 1–100 rows | Local user data |
| `linkedin_metric_import` | Atomic batch import of 1–100 user-supplied metrics with shared provenance | Local user data |
| `linkedin_metric_aggregate` | Sum of recorded metrics, labeled calculated | Read |
| `linkedin_metric_summary` | Period summary vs the equally-sized previous window with delta, labeled calculated | Read |
| `status` | MCP server status | Read |

Tool availability and scope requirements are enforced in code. The server cannot grant additional LinkedIn permissions. Organization/page publishing or other capabilities must not be assumed unless the relevant API access is available and implemented.

### Scheduling time and edit semantics

`linkedin_schedule_post` accepts exactly one of:
- `runInMinutes`: a relative delay (1 minute to 30 days), retained for compatibility.
- `runAtIso`: an absolute ISO-8601 instant with an explicit `Z` or numeric UTC offset (for example `2030-01-02T09:30:00+05:30`).

Offset-free local wall-clock values are rejected because daylight-saving transitions can make them ambiguous or nonexistent. The queue persists the resolved UTC instant; it does not reinterpret local time later.

`linkedin_update_scheduled_post` requires `confirm: true`, replacement text and a timezone-qualified `runAtIso`. The database update is tenant-scoped and succeeds only while the post remains in `scheduled` state. Once a worker claims the post, edits are refused. Cancellation is also refused after publication has begun, because an external write may already be in flight.

## Security model

Security is designed around least privilege, explicit write confirmation and tenant isolation.

- **OAuth state:** cryptographically random, expiring, single-use and tenant-bound.
- **Secrets:** secrets are configuration inputs, not repository artifacts. Logger redaction and secret scanning are part of verification.
- **Token encryption:** AES-256-GCM; persistent token rows contain ciphertext rather than plaintext token values.
- **Tenant identity:** remote requests resolve identity from validated credentials. Caller-provided tenant IDs are not trusted.
- **Authorization policy:** tools declare read/write effect, required scope and confirmation policy.
- **Publishing safety:** explicit confirmation, content checks, duplicate-window checks, daily application safety limits, in-flight protection and an operation ledger.
- **HTTP boundary:** body-size cap, rate limiting, exact route handling, security headers and loopback restriction in local mode.
- **Session security:** password hashing, session/API-token storage by digest, expiry and CSRF controls.
- **Billing:** fail-closed entitlement checks only when hosted billing is enabled; self-hosted billing is off by default.
- **Retention:** scheduled cleanup of expired sessions, API tokens, OAuth state, publish-operation records, budgets, audit data and user drafts according to configured policy.
- **Logging:** bounded, structured, redacted; sensitive payloads and LinkedIn content are not intended for logs.
- **Audit:** actions and security outcomes are recorded without unnecessary data payloads.

Review the [security threat model and control evidence](03_SECURITY/THREAT_MODEL.md), [security policy](03_SECURITY/SECURITY_POLICY.md) and [data privacy policy](03_SECURITY/DATA_PRIVACY.md) for threat coverage, vulnerability reporting and data-retention details. The threat model distinguishes code/CI evidence from deployment checks and external certification. Never submit credentials or live member data in issues, PRs or test fixtures.

## Storage and tenancy

The runtime supports:

- **In-memory:** convenient for local/mock use; state is process-lifetime only.
- **SQLite:** local persistent development/testing mode.
- **PostgreSQL:** persistent deployment mode.

Persistence is behind shared executor/store abstractions and migrations. Persistent mode covers the authentication and connection-related stores, OAuth state, token vault, publishing-operation ledger/budgets and billing/usage stores when enabled. Run 2 adds: drafts (m4), scheduled posts with lease generations (m3/m5), jobs + job documents (m6), analytics metrics (m7) and messaging drafts (m8) — all tenant+user-owned, all applied idempotently at startup on both dialects. Job/research/messaging/metrics tools report `not-available` truthfully in in-memory mode rather than silently no-op.

| Mode | Persistence | Tenant/auth behavior | Typical use |
|---|---|---|---|
| In-memory | Process memory | Local development tenant; local HTTP surface | Quick-start and tests |
| SQLite | Local database file | Local persistence/dev | Local persistent testing |
| PostgreSQL | Database | Remote session/API-token authentication and tenant isolation | Staging/production |

Do not use in-memory mode for a deployment where restart survival, multiple replicas or production identity is required.

## Billing and self-hosting boundary

Billing is an **optional hosted-service feature**, not a requirement for open-source self-hosting.

- Billing is disabled by default.
- Self-hosted deployments with billing disabled do not mount the hosted billing webhook/API surface or require hosted payment.
- Hosted billing currently uses Razorpay TEST-mode integration.
- Billing activation/revocation is driven by verified provider webhook processing; client-side state is not authoritative.
- Entitlement checks and usage metering are enforced server-side in hosted mode.
- Checkout creates a pending state; it does not directly grant entitlement.
- Billing-enabled configuration requires persistent storage and a configured webhook secret; configuration fails closed if those prerequisites are missing.
- Production payment integration must not be described as live/production-ready until provider live-mode credentials, policies, testing and deployment controls are separately reviewed.

See the billing architecture documentation for details.

## Requirements

- Node.js **22.5.0 or later** (`node:sqlite` is required at startup; CI uses Node 24).
- npm.
- Optional database: SQLite for local persistence or PostgreSQL for persistent/remote deployment.
- LinkedIn Developer application credentials for real OAuth integration; mock mode does not require LinkedIn credentials.

## Quick start

Clone and install:

```bash
git clone https://github.com/Hugs-4-Bugs/linkedin-mcp-server.git
cd linkedin-mcp-server
npm install
```

Build and run the default local stdio server (mock provider/in-memory defaults):

```bash
npm run build
npm run start:stdio
```

For development and test workflows, use the scripts below. The server does not need real LinkedIn credentials to run mock-based tests.

## Real LinkedIn OAuth setup

Real OAuth requires a LinkedIn Developer application, the appropriate products/scopes granted by LinkedIn, and a redirect URI that matches **exactly** between the Developer Portal and server configuration.

1. Create or select your LinkedIn Developer application.
2. Enable the product(s) that provide the self-serve OIDC and posting access you are eligible to use. Product approval/availability is controlled by LinkedIn.
3. In the app's **Auth** settings, add the callback URL exactly as configured in the server.
4. Configure these environment values without committing secrets:
   - `OAUTH_PROVIDER=linkedin`
   - `LINKEDIN_CLIENT_ID`
   - `LINKEDIN_CLIENT_SECRET`
   - `LINKEDIN_REDIRECT_URI`
5. For the local HTTP server using the default host/port, the callback route is:

   `http://127.0.0.1:3333/linkedin/callback`

   This URL is only correct when the server is listening on `127.0.0.1:3333` and `LINKEDIN_REDIRECT_URI` is set to the same exact value. Configure the identical value in LinkedIn's authorized redirect URLs.
6. Run the real-provider HTTP server using the configured values:

   ```bash
   ENVIRONMENT=local OAUTH_PROVIDER=linkedin \
   LINKEDIN_CLIENT_ID="..." LINKEDIN_CLIENT_SECRET="..." \
   LINKEDIN_REDIRECT_URI="http://127.0.0.1:3333/linkedin/callback" \
   npm run start:http
   ```

7. Start the connection flow with the `linkedin_connect` tool, open the returned authorization URL in a browser, and complete consent.
8. Check `linkedin_status`, `linkedin_get_my_profile` and `linkedin_list_granted_scopes` as appropriate.

The callback route is implemented at `GET /linkedin/callback`. A local HTTP MCP endpoint is not a public hosted endpoint; local OAuth testing must be performed from the machine where the callback server is reachable. Do not expose the local server to the public internet.

### OAuth scope and access caveats

The server requests its configured self-serve scope set (currently `openid`, `profile`, `email`, `w_member_social`). Actual granted access is determined by LinkedIn and the token response. Scope reporting is transparent about what cannot be independently introspected. These scopes do **not** grant LinkedIn inbox access: this server cannot read received DMs, list conversations, reply to an incoming DM, or send a new DM. A user may paste message text into an AI client to create a local reply draft, then manually send it in LinkedIn. Do not infer access to invitations, analytics, organization data, member search or other restricted APIs.

## HTTP routes

The HTTP transport is not the same thing as the MCP tool endpoint. Relevant routes include:

| Route | Purpose | Notes |
|---|---|---|
| `/mcp` | MCP Streamable HTTP endpoint | Local loopback; remote requires authentication according to environment |
| `/linkedin/connect` | Starts the browser OAuth flow | GET; remote requires authenticated session |
| `/linkedin/callback` | OAuth callback handler | GET; configured redirect URI must match |
| `/mock/linkedin/authorize` | Mock provider consent simulation | Only when mock provider is active |
| `/admin` | Self-contained operator console | Authentication/session boundary applies remotely |
| `/auth/login`, `/auth/logout`, `/auth/state` | Remote auth lifecycle | Session and CSRF controls |
| `/.well-known/oauth-protected-resource` | RFC 9728 resource metadata for MCP clients | Only mounted when `MCP_OAUTH_ISSUER` is set |
| `/.well-known/oauth-authorization-server` | RFC 8414 AS metadata for MCP clients | Only mounted when `MCP_OAUTH_ISSUER` is set |
| `/oauth/register`, `/oauth/authorize`, `/oauth/token`, `/oauth/revoke` | MCP OAuth 2.1 authorization server (ChatGPT Cloud connector) | DCR + authorization code + PKCE S256 + refresh rotation + revocation; only when `MCP_OAUTH_ISSUER` is set |
| `/healthz` | Liveness | Lightweight |
| `/ready` | Readiness | Persistent mode probes the database |
| `/metrics` | Prometheus text metrics | Bounded labels; avoids tenant identifiers |
| `/webhooks/razorpay` | Hosted billing webhook | Only mounted when billing is enabled/configured |
| `/api/billing/summary`, `/api/billing/checkout`, `/api/billing/cancel` | Billing console API | Authenticated/CSRF-protected; billing-disabled mode returns unavailable |

Remote HTTP deployment requires TLS termination at a trusted proxy and appropriate external configuration. Do not expose a local, unauthenticated development configuration to an untrusted network.

## Configuration

Environment variables are parsed centrally and validated at startup. The exact schema and defaults are authoritative in `src/config/config.ts`; this table is a guide.

| Variable | Purpose |
|---|---|
| `ENVIRONMENT` | `local`, `staging` or `production` |
| `SERVER_NAME` / `SERVER_VERSION` | MCP server identity |
| `HTTP_HOST` / `HTTP_PORT` | HTTP binding; local mode is restricted to loopback |
| `OAUTH_PROVIDER` | `mock` or `linkedin` |
| `LINKEDIN_CLIENT_ID` | LinkedIn application ID |
| `LINKEDIN_CLIENT_SECRET` | LinkedIn application secret |
| `LINKEDIN_REDIRECT_URI` | Exact OAuth redirect URL |
| `TOKEN_VAULT_KEY` | Base64-encoded 32-byte vault master key; required in production |
| `OAUTH_STATE_TTL_SECONDS` | OAuth state TTL |
| `PUBLISH_DAILY_LIMIT` | Application-level daily publish safety limit |
| `PUBLISH_DUPLICATE_WINDOW_MINUTES` | Duplicate content safety window |
| `DATABASE_URL` | Persistent storage connection/configuration |
| `AUTH_MODE` | Session or local-only mock auth mode |
| `SESSION_TTL_SECONDS` | Session lifetime |
| `RETENTION_SWEEP_INTERVAL_SECONDS` | Retention sweeper interval |
| `AUDIT_RETENTION_DAYS` | Audit retention horizon |
| `MAX_BODY_MIB` | HTTP request-body cap |
| `HTTP_RATE_LIMIT_PER_MINUTE` | HTTP request rate limit |
| `SESSION_COOKIE_NAME` | Session cookie name |
| `BILLING_ENABLED` | Explicitly enables optional hosted billing |
| `RAZORPAY_WEBHOOK_SECRET` | Billing webhook verification secret |
| `BILLING_PLAN_LIMITS` | JSON mapping of plan IDs to usage allowances |
| `BILLING_CACHE_TTL_SECONDS` | Entitlement cache TTL |
| `LINKEDIN_MEDIA_ENABLED` | Batch 2: enables the official images-API media pipeline (default `false`, fail-closed) |
| `DRAFT_RETENTION_DAYS` | Draft retention horizon (sweeper-enforced) |
| `RESEARCH_ENABLED` | Batch 4: master gate for research adapters (default `false`, fail-closed) |
| `RESEARCH_ALLOWED_ORIGINS` | Comma-separated https host suffixes the public-web adapter may fetch; empty keeps the adapter disabled with a truthful reason |
| `MESSAGING_DRAFT_RETENTION_DAYS` | Retention horizon for local messaging drafts (default 90) |
| `METRIC_RETENTION_DAYS` | Retention horizon for user-supplied analytics metrics (default 90) |

Production config rejects mock providers/auth, requires persistent storage and a vault key. Billing activation additionally requires persistent storage and the webhook secret. See the source schema for validation rules and current defaults. Never commit a populated `.env`.

## Development and verification

Useful commands:

```bash
npm install
npm run typecheck
npm run lint
npm run build
npm test
npm run audit
npm run scan:secrets
npm run verify
```

The `verify` script runs typecheck, lint, build, tests and dependency audit. Secret scanning is a separate explicit gate. Workspace smoke scripts exercise compiled stdio/HTTP server flows:

```bash
node scripts/workspace-stdio-smoke.mjs
node scripts/workspace-http-smoke.mjs
```

The test suite includes unit, security/regression, SQLite, and PostgreSQL integration coverage. Environment-dependent tests may require provisioning or can be skipped; record any skips in review/CI context rather than treating them as passed.

### Pull request quality gates

Before submitting a PR:

1. Link the issue using `Refs #N` (the repository owner closes issues; avoid auto-closing issue references).
2. Run typecheck, lint, build, tests, dependency audit and secret scan.
3. Include regression tests for security-relevant changes, including rejected paths.
4. Update documentation for user-visible behavior or configuration changes.
5. Never use real LinkedIn credentials, tokens, private member data or secrets in tests, logs, screenshots or PRs.
6. Commit with DCO sign-off (`git commit -s`) as required by [CONTRIBUTING.md](CONTRIBUTING.md).

## Project layout

The tree evolves; this is a representative map of the current modules:

```text
src/
  auth/
    linkedin/       # OAuth provider, state store, connection service, vault
    users/          # Remote authentication/session/API-token stores
  billing/          # Optional hosted entitlement, subscription and webhook logic
  config/            # Central validated configuration
  identity/          # Tenant context and request context propagation
  mcp/
    transport/       # stdio/HTTP entry points and HTTP admin/billing routes
    serverFactory.ts # Runtime assembly and tool registration
  observability/     # Structured redacting logger and metrics
  policy/            # Tool authorization and policy definitions
  storage/           # SQL executors, migrations and retention
  tools/             # MCP tools and their schemas
  usage/              # Rate-limit and quota helpers
scripts/              # preflight, secret scan and smoke scripts
tests/                # Unit, integration, security and client-compat tests
```

The source tree and tests are the definitive description of implementation. This README intentionally avoids claiming unimplemented or restricted LinkedIn capabilities.

## Deployment notes

- **Local:** loopback HTTP or stdio; mock OAuth and in-memory mode are suitable for development only.
- **Persistent local:** SQLite can be used for persistence/testing.
- **Remote/staging:** use PostgreSQL, persistent vault key, real authentication and OAuth provider, HTTPS via a trusted TLS proxy, secure environment/secret management and operational probes.
- **Production:** production startup validation rejects mock auth/provider, requires persistence and vault key. Use least privilege, backups, monitoring, tested recovery and reviewed retention configuration.
- **Billing-enabled hosted service:** requires the explicit billing configuration and webhook secret; use test mode until a separately documented live-mode review and verification are complete.

## Limitations

- LinkedIn controls products, access tiers, scopes, rate limits, app approval and API availability.
- OAuth consent and token validity are not a guarantee of access to every LinkedIn API.
- The self-serve implementation must not be represented as a LinkedIn partner integration.
- Organization/page publishing and restricted endpoints are not promised unless the relevant official access and code are available.
- Local HTTP mode is for development and is not an internet-facing deployment.
- Hosted billing integration currently described in the changelog is TEST-mode; do not treat it as a production payment launch.
- Client compatibility is version-dependent; test each client and document its limitations.
- This software is provided without warranty under its license.

## Current engineering status (updated 2026-12-04)

Recent implementation and hardening on `develop` includes:

- Media upload readiness is bounded by a total deadline; failure responses preserve the media URN so callers can recover without blindly re-uploading.
- Scheduler shutdown drains in-flight work before database closure.
- SQLite and PostgreSQL migration startup is serialized to prevent concurrent instances from racing the migration ledger.
- Browser login and MCP OAuth authorization-form POSTs enforce same-origin checks.
- Password reset revokes sessions, API tokens and MCP OAuth grants, and clears pending authorization codes and LinkedIn OAuth state.
- Account erasure covers encrypted LinkedIn token-vault rows and tenant-owned outreach, job, draft, analytics, publishing and billing records.
- Username bounds, password-strength requirements and privacy deletion tests have been strengthened.

The exact test count and quality-gate result are intentionally not hard-coded here; the current `develop` GitHub Actions run is the source of truth. Protocol-level Claude/ChatGPT compatibility is covered by automated tests. Live client-account onboarding and owner-specific LinkedIn app entitlements still require validation against a deployed HTTPS endpoint and the operator's own approved LinkedIn application.

## Contributing

Contributions are welcome, including small documentation fixes, focused tests, reproducible bug fixes and developer-experience improvements. Start with [CONTRIBUTING.md](CONTRIBUTING.md): find or propose a bounded issue, comment before starting to avoid duplicate work, and open an early draft PR if you would like feedback before completing every check. Public contributions should use pull requests; task-specific maintainer/agent instructions are not contributor policy.

For security vulnerabilities, follow [SECURITY.md](SECURITY.md) and the detailed [security policy](03_SECURITY/SECURITY_POLICY.md); do not open a public issue.

## Documentation portal

A public, static developer and security-transparency portal is maintained in [`docs/index.html`](docs/index.html). It explains local setup, LinkedIn OAuth configuration, ChatGPT Cloud and Claude connection prerequisites, security controls and capability boundaries. Its source explorer queries the public GitHub API at page load and links to files on the `develop` branch. The portal is informational: it does not collect OAuth secrets, certify the implementation, or bypass the server's authentication requirements. The GitHub Actions workflow in `.github/workflows/docs-pages.yml` publishes it to GitHub Pages when Pages is enabled for this repository.

## Documentation and governance

- [CONTRIBUTING.md](CONTRIBUTING.md) — development, test gates and DCO sign-off.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) — community conduct.
- [SECURITY.md](SECURITY.md) and [03_SECURITY/SECURITY_POLICY.md](03_SECURITY/SECURITY_POLICY.md) — private vulnerability reporting and detailed security scope.
- [PRIVACY.md](PRIVACY.md) and [03_SECURITY/DATA_PRIVACY.md](03_SECURITY/DATA_PRIVACY.md) — self-hosted data handling, retention and deletion behavior.
- [TERMS_OF_SERVICE.md](TERMS_OF_SERVICE.md) — clearly marked draft for any future hosted service; not currently effective.
- [COMMERCIAL.md](COMMERCIAL.md) and [OPEN_SOURCE_AND_CLOUD.md](OPEN_SOURCE_AND_CLOUD.md) — AGPL, network-source and potential commercial licensing model.
- [TRADEMARKS.md](TRADEMARKS.md) — third-party marks and project branding boundaries.
- [NOTICE](NOTICE) — attribution/notices.
- [LICENSE](LICENSE) — AGPL-3.0-or-later.
- [CHANGELOG.md](CHANGELOG.md) — release history.
- [RELEASE_CHECKLIST.md](RELEASE_CHECKLIST.md) — release controls.
- [LinkedIn MCP Blueprint/05_INTEGRATIONS/CHATGPT_INTEGRATION.md](LinkedIn%20MCP%20Blueprint/05_INTEGRATIONS/CHATGPT_INTEGRATION.md) — ChatGPT Web custom MCP app/plugin integration: verified protocol-level behaviors and owner-side live checklist.
- [LinkedIn MCP Blueprint/05_INTEGRATIONS/CLAUDE_INTEGRATION.md](LinkedIn%20MCP%20Blueprint/05_INTEGRATIONS/CLAUDE_INTEGRATION.md) — Claude integration (remote HTTP + stdio): verified behaviors and owner-side live checklist.
- [LinkedIn MCP Blueprint/05_INTEGRATIONS/MCP_CLIENT_COMPATIBILITY.md](LinkedIn%20MCP%20Blueprint/05_INTEGRATIONS/MCP_CLIENT_COMPATIBILITY.md) — per-client compatibility matrix with evidence links.
- [LinkedIn MCP Blueprint/07_OPERATIONS/ADMIN_BOOTSTRAP_AND_RESET.md](LinkedIn%20MCP%20Blueprint/07_OPERATIONS/ADMIN_BOOTSTRAP_AND_RESET.md) — secure admin bootstrap and password-reset runbook.

Contribution policy and code of conduct are maintained in their own documents; this README summarizes the project rather than duplicating every governance requirement.

## License

This project is licensed under the **GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later)**. See [LICENSE](LICENSE) for the complete terms and [NOTICE](NOTICE) for additional notices.

Network users of a modified AGPL-covered version are entitled to the Corresponding Source under the license's terms. Hosted commercial operation, trademark rights and any separate commercial agreements are distinct from the open-source license; see [COMMERCIAL.md](COMMERCIAL.md), [OPEN_SOURCE_AND_CLOUD.md](OPEN_SOURCE_AND_CLOUD.md) and [TRADEMARKS.md](TRADEMARKS.md). The hosted-service terms document is a draft only; no official hosted service is represented as launched.

---

**LinkedIn MCP Server** — use official API access, enforce safe tool boundaries, and be explicit about what the platform actually permits.



Persistent draft pagination uses signed, owner-bound cursors. The signing key is derived from `TOKEN_VAULT_KEY`; configure a stable key in production. When the deployment uses an ephemeral key, cursors are intentionally invalidated after restart. Draft deletion requires the `expectedVersion` returned by the last read/update, preventing stale sessions from deleting newer edits.

## LinkedIn document publishing

The Documents API is exposed through `linkedin_upload_document` and `linkedin_publish_post_with_document`. It is fail-closed by default and requires `LINKEDIN_DOCUMENTS_ENABLED=true`, `OAUTH_PROVIDER=linkedin`, an active member connection and the granted `w_member_social` scope. The server never accepts an owner URN or signed upload URL from the caller. Uploads return a document URN only after LinkedIn reports `AVAILABLE`; publishing requires `confirm: true` and uses the normal duplicate ledger and daily budget. Enabling the flag does not grant LinkedIn app entitlement: verify Documents API access in the LinkedIn developer application first.


## LinkedIn video publishing

The Videos API is exposed through `linkedin_upload_video` and `linkedin_publish_post_with_video`. It is fail-closed by default and requires `LINKEDIN_VIDEOS_ENABLED=true`, `OAUTH_PROVIDER=linkedin`, a connected member account and the granted `w_member_social` scope. The implementation follows LinkedIn's multipart lifecycle (4 MiB parts, ETag collection, finalize, readiness check). The source-file cap is 10 MiB to fit base64 MCP requests within the default HTTP body limit; it is deliberately below LinkedIn's maximum. Enabling the flag does not grant app entitlement; confirm Videos API access in the LinkedIn developer application first.
