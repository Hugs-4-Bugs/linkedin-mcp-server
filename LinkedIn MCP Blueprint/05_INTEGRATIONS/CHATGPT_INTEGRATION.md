# ChatGPT MCP Integration

For end-user setup across ChatGPT Web and Claude Web, see
[`MULTI_CLIENT_ONBOARDING.md`](MULTI_CLIENT_ONBOARDING.md). This project
connects to ChatGPT as a **custom MCP plugin/app** using the remote MCP
endpoint; a separate legacy plugin package is not required. A custom
Apps SDK/MCP Apps interface is optional — the tool-based plugin works
without an embedded UI.

**Account eligibility matters:** OpenAI currently documents full MCP
access for Business and Enterprise/Edu; Pro custom MCP connections are
limited to read/fetch. Custom MCP server setup is a ChatGPT Web workflow
and remains subject to workspace administrator permissions. Do not
promise LinkedIn write actions on accounts that only have read/fetch access.
See the current [OpenAI connection guide](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).


Status: **connector-ready, validated end-to-end at protocol level in CI**
(RFC 8414/9728 discovery, RFC 7591 dynamic client registration,
authorization-code + PKCE S256, refresh rotation, bearer-token tool calls —
`tests/integration/chatgpt-cloud-oauth.test.ts`, 17/17); live
ChatGPT-app validation is owner-side and not yet performed (see §Live
checklist).

## How ChatGPT connects

ChatGPT's MCP support drives a **remote server URL** configured in the
developer/connector settings — the Streamable HTTP surface, not a local
command. When the server has MCP OAuth configured, ChatGPT performs the
standard MCP OAuth 2.1 handshake (this server now acts as the authorization
server); without it, auth is a session cookie / API-token bearer.

This server supports both surfaces directly:

- Transport: Streamable HTTP at `POST /mcp`.
- Protocol: MCP `initialize` handshake (incl. `protocolVersion`
  negotiation), `notifications/initialized`, `tools/list`, `tools/call`.
- **MCP OAuth 2.1 (ChatGPT Cloud connector flow, issues #52/#10):**
  - `GET /.well-known/oauth-protected-resource` — RFC 9728 resource
    metadata (the doc a 401's `WWW-Authenticate` header points to;
    advertises the authorization server and `authorization_response_iss_parameter_supported`).
  - `GET /.well-known/oauth-authorization-server` — RFC 8414 AS metadata
    (authorization/token/registration endpoints, `S256` PKCE, both
    grants, and `offline_access` in advertised scopes for durable refresh-token sessions).
  - `POST /oauth/register` — RFC 7591 dynamic client registration
    (ChatGPT registers itself once per connection; https redirect URIs
    only).
  - `GET/POST /oauth/authorize` — authorization-code flow with PKCE
    S256 (mandatory); renders inline sign-in (the connector popup
    authenticates with console credentials directly — an existing
    console session cookie is honored when present but NOT required)
    + explicit consent, then 302 to the registered redirect URI with
    `code` + `iss` (RFC 9207, enabling ChatGPT's stable redirect URI
    `https://chatgpt.com/connector_platform_oauth_redirect`).
  - `POST /oauth/token` — `authorization_code` grant (PKCE-verified,
    single-use codes) and `refresh_token` grant (rotation on every use;
    reuse of a rotated refresh token revokes the whole family).
  - `POST /oauth/revoke` — RFC 7009 best-effort revocation.
- Sessions: server-issued `mcp-session-id`; unknown/invalidated session
  ids yield a safe protocol error, never a crash.
- Unauthenticated `/mcp` calls get 401 with
  `WWW-Authenticate: Bearer resource_metadata=…` so the connector can
  start RFC 9728 discovery automatically.

## Server setup for the ChatGPT connector (remote mode)

ChatGPT needs an internet-reachable HTTPS URL. The verified deployment
path (configuration validated by the deploy runbooks; no live host has
been deployed yet — see `deploy/README.md` §Manual steps):

1. Build and host the HTTP entry:
   `npm run build`, then run `dist/mcp/transport/http-entry.js` behind
   TLS (deploy topology: Caddy auto-HTTPS → app on `0.0.0.0:3333` →
   Postgres 17; `cd deploy && docker compose up -d`).
2. Persistence is REQUIRED for connector auth (sessions): set
   `DATABASE_URL` (Postgres for hosted, `sqlite:file.db` for local dev).
   Set `TOKEN_VAULT_KEY` (32-byte base64) and staging/production config
   fail-fast rules per `src/config/config.ts`.
3. Create the first console user:
   Set `BOOTSTRAP_ADMIN_PASSWORD` securely in the environment, then run `node dist/scripts/bootstrapAdmin.js <username>` against the same `DATABASE_URL`. Never pass passwords as command-line arguments; see `LinkedIn MCP Blueprint/07_OPERATIONS/ADMIN_BOOTSTRAP_AND_RESET.md`.
   `DATABASE_URL`).
4. LinkedIn connection: create a LinkedIn Developer app, enable the
   self-serve OIDC + posting products you are granted, set the redirect
   URI `https://<hostname>/linkedin/callback` EXACTLY on both sides, and
   configure `OAUTH_PROVIDER=linkedin`, `LINKEDIN_CLIENT_ID`,
   `LINKEDIN_CLIENT_SECRET`, `LINKEDIN_REDIRECT_URI`. Scope set requested:
   `openid profile email w_member_social`.
5. Health check before pointing ChatGPT at the server: `GET /healthz`
   (no auth); MCP endpoint is `POST /mcp`. After deploying, run the
   end-to-end deployment verifier against the public origin:
   ```bash
   printf "Admin password: "
   read -r -s VERIFY_PASSWORD
   printf "\\n"
   export VERIFY_PASSWORD
   VERIFY_USERNAME=<user> ./deploy/verify-deployment.sh https://<hostname>
   unset VERIFY_PASSWORD
   ```
   The verifier sends the password to the authorization form through stdin, not a process argument.
   — 16 checks covering liveness/readiness, both well-known documents,
   DCR, the authorize→consent→MCP-client PKCE token round-trip and a
   bearer-authenticated MCP initialize on `/mcp`.
6. **MCP OAuth (the connector sign-in flow): set
   `MCP_OAUTH_ISSUER=https://<hostname>`** — the externally reachable
   origin behind TLS. This switches on the authorization-server surface
   (well-known documents, `/oauth/*` routes, connector bearer tokens).
   Optional tuning: `MCP_OAUTH_ACCESS_TTL_SECONDS` (default 900 —
   connectors refresh transparently), `MCP_OAUTH_DCR_ENABLED`
   (default true). Remote environments require `DATABASE_URL` (fail-fast
   in config); connector clients/consents/tokens are durable state
   (migration 9).

## Connection procedure in ChatGPT

With `MCP_OAUTH_ISSUER` configured, ChatGPT drives the full OAuth 2.1
flow itself:

1. In **ChatGPT Web**, open **Plugins → + → Add custom MCP server**, enter
   `https://<hostname>/mcp`, configure OAuth, review the risk warning, and
   choose **Create as a plugin**. MCP tools work without a custom Apps SDK UI.
2. ChatGPT discovers the server (RFC 9728 → RFC 8414), registers itself
   (RFC 7591 DCR), requests `mcp offline_access` for durable refresh, and
   opens the sign-in page.
3. Sign in with the console user credentials — the popup's sign-in form
   completes INSIDE the connector flow (no separate console login
   needed) — and approve consent; the page states the account and the
   scope being granted.
4. ChatGPT exchanges the code (PKCE) for a bearer token and refreshes it
   automatically (rotation every refresh; reuse revokes the family).
5. Confirm tool discovery (`tools/list`) surfaces the catalog.
6. Start the LinkedIn flow with the `linkedin_connect` tool, open the
   returned authorization URL, complete consent; verify with
   `linkedin_status` (token expiry, granted scopes, member id).

Without `MCP_OAUTH_ISSUER`, the connector URL can still be added with a
static bearer (console API token) instead of OAuth.

## Testing

- Automated (CI, protocol-level, real process + real SQLite + real
  HTTP): `npx vitest run tests/integration/client-compat-chatgpt.test.ts`.
- **Full connector OAuth flow (DCR → authorize → MCP-client PKCE token → bearer
  tools/call → refresh rotation → adversarial refusals):**
  `npx vitest run tests/integration/chatgpt-cloud-oauth.test.ts` (17
  tests, real server process).
- **Cold-browser connector path (the real popup experience — no
  console cookie anywhere):** `npx vitest run
  tests/integration/chatgpt-cloud-oauth-cold.test.ts` (5 tests:
  401-discovery chain → DCR → inline-credential sign-in → consent →
  PKCE token → bearer tools/call; wrong credentials re-render the
  login page without issuing a code).
- **Deployment verification against a live origin:**
  `VERIFY_USERNAME=<user> ./deploy/verify-deployment.sh https://<hostname>` (set `VERIFY_PASSWORD` securely in the environment after a hidden prompt; never pass credentials as arguments).
  (16 checks: liveness, readiness, RFC 9728/8414 documents, DCR,
  authorize+consent+PKCE token round-trip, bearer initialize on `/mcp`).
- Full gate: `npm run verify` (typecheck, lint, build, all tests,
  dependency audit).
- Live-app: owner checklist in §Live checklist below.

## What is verified (automated, CI)

`tests/integration/client-compat-chatgpt.test.ts` runs the compiled HTTP
entry in persistence mode (real process, real SQLite, real HTTP) and
asserts, from the ChatGPT connector's perspective:

| Verified behavior | Evidence |
| --- | --- |
| Initialize handshake: 200, server identity, tool capability declared | handshake test |
| Tool discovery (`tools/list`) with descriptions + strict schemas | discovery test |
| Tool invocation returns structured content a client can render | `tools/call status` |
| Read tools work while LinkedIn is disconnected — honest state, no fabricated data | `linkedin_status` while disconnected |
| Write tools require confirmation — ChatGPT cannot bypass it either | `linkedin_publish_post` without `confirm` → refused |
| No credentials → 401 before protocol handling | auth rejection test |
| Unknown session id → safe protocol error | session invalidation test |
| Transport-level errors never leak internals | error-shape test |
| Logout invalidates the session for MCP too | credential lifecycle test |
| Reconnect after server restart: fresh handshake + call succeed (same DB) | restart test |

`tests/integration/chatgpt-cloud-oauth.test.ts` additionally drives the
FULL OAuth 2.1 connector flow (all against a real server process):

| Verified behavior | Evidence |
| --- | --- |
| RFC 9728 protected-resource metadata + iss-parameter support | discovery test |
| RFC 8414 AS metadata with every endpoint ChatGPT drives | metadata test |
| RFC 7591 dynamic client registration (https redirect URIs) | DCR test |
| DCR refuses http/fragment redirect URIs (no open-redirect surface) | DCR refusal test |
| authorize renders sign-in without a session; consent with one | login/consent tests |
| Unregistered redirect_uri refused AT the AS, never redirected | open-redirect guard test |
| consent=yes → 302 with one-time code + `iss` (RFC 9207) | code issuance test |
| Wrong PKCE verifier refused; code single-use (reuse → invalid-grant) | PKCE + reuse tests |
| Successful flow: authorize → token → bearer `initialize`/`tools/list`/`tools/call` on `/mcp` | full-flow test |
| Refresh rotation; reuse of rotated token revokes the whole family | refresh-rotation test |
| Invalid bearer → 401, never a crash | invalid-token test |
| Unauthenticated `/mcp` carries `WWW-Authenticate` → RFC 9728 discovery | WWW-Authenticate test |
| Unknown client token exchange refused | unknown-client test |
| Write tools demand `confirm` through the connector path | service-layer gate test |
| Tenant isolation: another user's token cannot list the first user's drafts | tenant-binding test |

## What is NOT verified / owner-side steps

No live ChatGPT-app session has been performed (none was available in
this environment). The remaining owner-side checklist:

1. Host the server with a public HTTPS endpoint (see `deploy/README.md`);
   ChatGPT requires an internet-reachable URL. Set
   `MCP_OAUTH_ISSUER=https://<hostname>` so the OAuth flow is active.
2. Confirm the workspace/plan has connector support — availability varies
   by plan; do not assume identical capabilities across clients.
3. Add the remote server URL in ChatGPT's connector settings; complete
   the sign-in + consent flow; confirm tool discovery.
4. Exercise one read tool (`status`, `linkedin_status`) and one guarded
   write (`linkedin_publish_post` with `confirm: true`) against the real
   account, and record the result in `MCP_CLIENT_COMPATIBILITY.md`.

## Capability honesty

The tool catalog reports what the connected LinkedIn account can actually
do (scopes, granted products). The server never claims messaging, job
search, or analytics APIs it does not hold — see the `capabilities` tool
and `README.md` (Limitations).

## Troubleshooting

| Symptom | Cause / fix (verified behavior) |
| --- | --- |
| 401 on every call | No/invalid credentials. With MCP OAuth: the access token expired/revoked — ChatGPT refreshes automatically; if the family was revoked (reuse), remove and re-add the connector. Without OAuth: create the console user (`bootstrapAdmin`) and re-auth. |
| ChatGPT says "couldn't complete sign-in" | `MCP_OAUTH_ISSUER` unset or not the external origin behind TLS — the well-known documents and token `iss` derive from it. Verify `https://<hostname>/.well-known/oauth-protected-resource` returns JSON. |
| OAuth error `invalid_redirect_uri` | The connector's redirect URI is not registered: this happens only for non-ChatGPT clients; ChatGPT's DCR registers its own URI. Never work around by widening validation. |
| 401 with `WWW-Authenticate` but no sign-in prompt | Expected discovery path: the connector reads `resource_metadata` and starts the flow. If it does not, the client's MCP-OAuth support differs — record it in the compatibility matrix. |
| Session stops working after restart | Server restart invalidates in-memory sessions only in mock mode; with persistence, logout or an invalidated session yields a safe protocol error — re-authenticate. |
| `linkedin_status` shows disconnected | No LinkedIn OAuth completed yet — run `linkedin_connect`, complete consent in a browser reachable from the callback route. |
| Tool call refused with confirmation-required | Intentional write-safety gate: pass `confirm: true`; ChatGPT cannot bypass it. |
| Duplicate post refused | Content-hash duplicate window protection — intentional; change the content or wait out the window. |
| Connector cannot reach the server | Endpoint must be public HTTPS at `/mcp`; check `GET /healthz` first, then Caddy/TLS config (`deploy/README.md`). |
| Scope errors on publish | The token lacks `w_member_social` — LinkedIn controls grants; check `linkedin_list_granted_scopes`. Do not assume consent equals access. |
| Media tools report not-available | Fail-closed by design: config gate + scope + LinkedIn app media access must ALL hold. |

## Admin console: guided client setup

The authenticated console at `/admin` now includes an **AI Clients** view. It displays the deployment's `/mcp` URL, provides copy controls for ChatGPT and Claude, and checks both public OAuth discovery documents:

- `/.well-known/oauth-protected-resource`
- `/.well-known/oauth-authorization-server`

The discovery check is a configuration/readiness check only; it does not claim a live client connection. A successful response means the discovery documents are reachable, not that a specific ChatGPT or Claude workspace has completed OAuth.

The Overview page's **Connect LinkedIn** action starts the existing authenticated LinkedIn OAuth flow. For a browser navigation, the callback now returns the user to `/admin?linkedin=connected` (or a generic failure state) instead of leaving them on a raw JSON response. Non-browser/API callback requests retain the JSON response contract. The redirect destination is a fixed local path, not a caller-controlled URL.

The console intentionally does not accept LinkedIn client secrets, database credentials, or `TOKEN_VAULT_KEY`. Those are deployment secrets and must be configured through the hosting provider's secret manager. The AI Clients view explains the required server-side settings and does not expose secret values.

### Client setup from the console

1. Sign in to `https://<your-host>/admin`.
2. Open **AI Clients** and click **Check OAuth configuration**. Both discovery documents should report available.
3. Copy the MCP endpoint (the same `https://<your-host>/mcp` URL is used for both clients).
4. Add it as a remote/custom MCP connector in ChatGPT or Claude, select OAuth, and complete the browser sign-in/consent flow.
5. Return to the console, connect LinkedIn from **Overview**, and confirm the actual granted scopes.
6. Verify tool discovery and run read-only tools before attempting any write operation.

A public HTTPS deployment with `MCP_OAUTH_ISSUER=https://<your-host>`, persistent PostgreSQL, and a stable `TOKEN_VAULT_KEY` is mandatory for remote OAuth. Localhost-only installations are not reachable by hosted AI clients.


The current shared MCP catalog also includes gated member document and video workflows: `linkedin_upload_document`, `linkedin_publish_post_with_document`, `linkedin_upload_video`, and `linkedin_publish_post_with_video`. These appear in `tools/list` for both clients; each tool still enforces its deployment feature gate, real LinkedIn provider, granted `w_member_social` scope, and publish confirmation. Their presence in the catalog does not imply that the LinkedIn app has product entitlement or that a live upload has been verified.
