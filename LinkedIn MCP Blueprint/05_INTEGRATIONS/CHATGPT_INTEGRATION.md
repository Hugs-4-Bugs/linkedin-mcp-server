# ChatGPT MCP Integration

Status: **validated at protocol level in CI**; live ChatGPT-app validation
is owner-side and not yet performed (see §Live checklist).

## How ChatGPT connects

ChatGPT's MCP support drives a **remote server URL** configured in the
developer/connector settings — the Streamable HTTP surface, not a local
command. Auth is per-request (cookie session / bearer); there is no local
stdio in this mode.

This server supports that surface directly:

- Transport: Streamable HTTP at `POST /mcp`.
- Protocol: MCP `initialize` handshake (incl. `protocolVersion`
  negotiation), `notifications/initialized`, `tools/list`, `tools/call`.
- Auth: HTTP session cookie (or bearer) issued by this server's HTTP auth
  layer; unauthenticated requests are rejected with 401 **before** any
  protocol handling.
- Sessions: server-issued `mcp-session-id`; unknown/invalidated session
  ids yield a safe protocol error, never a crash.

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
   `node dist/scripts/bootstrapAdmin.js <username> '<password>'` (same
   `DATABASE_URL`).
4. LinkedIn connection: create a LinkedIn Developer app, enable the
   self-serve OIDC + posting products you are granted, set the redirect
   URI `https://<hostname>/linkedin/callback` EXACTLY on both sides, and
   configure `OAUTH_PROVIDER=linkedin`, `LINKEDIN_CLIENT_ID`,
   `LINKEDIN_CLIENT_SECRET`, `LINKEDIN_REDIRECT_URI`. Scope set requested:
   `openid profile email w_member_social`.
5. Health check before pointing ChatGPT at the server: `GET /healthz`
   (no auth); MCP endpoint is `POST /mcp`.

## Connection procedure in ChatGPT

1. In the connector/developer settings, add the remote server URL
   `https://<hostname>/mcp`.
2. Authenticate with the console user credentials (session cookie is
   issued per request; 401 before protocol handling otherwise).
3. Confirm tool discovery (`tools/list`) surfaces the catalog.
4. Start the LinkedIn flow with the `linkedin_connect` tool, open the
   returned authorization URL, complete consent; verify with
   `linkedin_status` (token expiry, granted scopes, member id).

## Testing

- Automated (CI, protocol-level, real process + real SQLite + real
  HTTP): `npx vitest run tests/integration/client-compat-chatgpt.test.ts`.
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

## What is NOT verified / owner-side steps

No live ChatGPT-app session has been performed (none was available in
this environment). The remaining owner-side checklist:

1. Host the server with a public HTTPS endpoint (see `deploy/README.md`);
   ChatGPT requires an internet-reachable URL.
2. Confirm the workspace/plan has connector support — availability varies
   by plan; do not assume identical capabilities across clients.
3. Add the remote server URL in ChatGPT's connector settings; complete
   this server's auth flow; confirm tool discovery.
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
| 401 on every call | No/invalid session credentials; create the console user (`bootstrapAdmin`) and re-auth. Unauthenticated requests are rejected before protocol handling by design. |
| Session stops working after restart | Server restart invalidates in-memory sessions only in mock mode; with persistence, logout or an invalidated session yields a safe protocol error — re-authenticate. |
| `linkedin_status` shows disconnected | No LinkedIn OAuth completed yet — run `linkedin_connect`, complete consent in a browser reachable from the callback route. |
| Tool call refused with confirmation-required | Intentional write-safety gate: pass `confirm: true`; ChatGPT cannot bypass it. |
| Duplicate post refused | Content-hash duplicate window protection — intentional; change the content or wait out the window. |
| Connector cannot reach the server | Endpoint must be public HTTPS at `/mcp`; check `GET /healthz` first, then Caddy/TLS config (`deploy/README.md`). |
| Scope errors on publish | The token lacks `w_member_social` — LinkedIn controls grants; check `linkedin_list_granted_scopes`. Do not assume consent equals access. |
| Media tools report not-available | Fail-closed by design: config gate + scope + LinkedIn app media access must ALL hold. |
