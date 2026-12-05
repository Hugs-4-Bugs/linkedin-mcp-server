# Claude MCP Integration

This connector is **web-first and remote-capable**. Claude Web uses the
same hosted MCP endpoint as ChatGPT Web; it does not depend on Claude
Desktop or a local stdio process. End-user setup and the shared LinkedIn
account model are documented in
[`MULTI_CLIENT_ONBOARDING.md`](MULTI_CLIENT_ONBOARDING.md).

Claude's current custom connector guide requires the remote service to
be publicly reachable over HTTPS on port 443 because requests originate
from Anthropic's cloud. The local stdio path below is an additional
development/desktop option, not the web integration.


Status: **validated at protocol level in CI** (Streamable HTTP surface, the
exact connector contract); live Claude-app validation is owner-side and
not yet performed (see §Live checklist). The stdio transport (Claude
Desktop local command mode) is separately exercised by
`tests/integration/stdio-e2e.test.ts`.

## How Claude connects

Claude clients reach this server through either supported transport:

- **Remote (Streamable HTTP)** — `POST /mcp`, the surface the official
  Claude connector drives: legacy initialize handshake (no version
  header), server-issued `mcp-session-id`, `notifications/initialized`
  acceptance (204-class), `tools/list`, `tools/call`.
- **Local (stdio)** — `node dist/mcp/transport/stdio-entry.js` as the
  command in a Claude local-connector configuration.

Auth on HTTP is per-request (OAuth 2.1 bearer when `MCP_OAUTH_ISSUER` is configured, or cookie session / bearer in supported deployments). The server supports RFC 7591 dynamic client registration (DCR), authorization code + PKCE S256, refresh-token rotation and revocation. For Claude Web, choose **OAuth → Automatic registration (DCR)** in the custom connector setup; this server issues a confidential DCR client with a client secret. Claude's published identity (CIMD) is a separate identification mode and is not the tested path here. Automated tests cover the Claude callback URI, DCR, consent, token exchange and remote MCP discovery; they do **not** prove a live Claude account handshake.

Unauthenticated requests get 401 before any protocol handling; invalid sessions get safe JSON-RPC protocol errors.

## Server setup

- **Local (stdio) mode** — no HTTP/auth needed for a local connector:
  ```bash
  npm install && npm run build
  # then point the client command at:
  node dist/mcp/transport/stdio-entry.js
  ```
  Default run is the mock provider with in-memory storage — safe to try
  without LinkedIn credentials. For real LinkedIn use, set
  `OAUTH_PROVIDER=linkedin`, `LINKEDIN_CLIENT_ID`,
  `LINKEDIN_CLIENT_SECRET`, `LINKEDIN_REDIRECT_URI`
  (`http://127.0.0.1:3333/linkedin/callback` when also running the local
  HTTP server for the OAuth callback), and complete the flow via
  `linkedin_connect`.
- **Remote (HTTP) mode** — same verified deployment path as the ChatGPT
  doc: Caddy TLS → app (`dist/mcp/transport/http-entry.js`) → Postgres,
  `DATABASE_URL` + `TOKEN_VAULT_KEY` + console user via
  `node dist/scripts/bootstrapAdmin.js`, endpoint
  `https://<hostname>/mcp`, health at `GET /healthz`
  (see `deploy/README.md`).

## Connection procedure

- **Claude Web**: open **Customize → Connectors → Add custom connector**, enter
  `https://<hostname>/mcp`, select **OAuth → Automatic registration (DCR)**,
  then sign in to this server and approve access. The tested Claude callback
  is `https://claude.ai/api/mcp/auth_callback`.
- Local: configure the connector command
  `node dist/mcp/transport/stdio-entry.js` with the env above.
- Then: `linkedin_connect` → browser consent → `linkedin_status`
  (expiry, scopes, member id). Read tools (`status`,
  `linkedin_get_my_profile`, `linkedin_list_granted_scopes`) work
  immediately; publishing requires `confirm: true`.

## Testing

- Automated protocol-level (real process + real SQLite + real HTTP):
  `npx vitest run tests/integration/client-compat-claude.test.ts`
- stdio child-process behavior incl. stdout protocol purity:
  `npx vitest run tests/integration/stdio-e2e.test.ts`
- Full gate: `npm run verify`.

## Troubleshooting

| Symptom | Cause / fix (verified behavior) |
| --- | --- |
| 401 before any protocol work | Missing/invalid session credentials — re-auth (HTTP mode); stdio mode has no HTTP auth. |
| Session error after restart | Old session id: a NEW initialize gets a fresh session (verified); the client should re-initialize. |
| Unknown tool JSON-RPC error | Not a crash — check the exact tool name in `tools/list`. |
| Tool-level error on a write with no side effects | Intentional: schema violation (e.g. `confirm` omitted) is refused BEFORE any action. |
| Diagnostics garble the protocol channel | Prevented by design: stdout is reserved for JSON-RPC; logs go to stderr (enforced by `stdio-e2e.test.ts`). |
| LinkedIn stays disconnected | Complete `linkedin_connect` consent in a browser reachable from the callback route. |
| Publish refused | `confirm: true` missing, scope/token missing, or duplicate window — all intentional safety gates. |

## What is verified (automated, CI)

`tests/integration/client-compat-claude.test.ts` runs the compiled HTTP
entry in persistence mode (real process, real SQLite, real HTTP):

| Verified behavior | Evidence |
| --- | --- |
| Initialize handshake: 200 + serverInfo + capabilities (session may arrive later) | handshake test |
| `notifications/initialized` accepted on the same session (204-class) | notification test |
| `tools/list` discovers the full tool catalog (≥ 9 tools) with descriptions + strict schemas | discovery test |
| `tools/call` executes a read-only tool with structured content | `status` call test |
| Unknown tool → JSON-RPC error, not a crash | unknown-tool test |
| Schema violation (confirm omitted) → tool-level error, **no side effects** | schema test |
| No cookie → 401 before any protocol work; invalid bearer → 401 | auth tests |
| Invalid session id on a post-init request → safe session error | session test |
| Error shapes: JSON-RPC code + message, no internal detail leakage | error-shape test |
| Reconnect: new initialize after server restart gets a fresh session and works | restart test |

`tests/integration/stdio-e2e.test.ts` additionally proves over a real
child process: tool listing, a `status` call, and **stdout protocol
purity** (diagnostics never pollute the JSON-RPC channel).

Both clients drive the **same** server factory and tool catalog — there is
no duplicated per-client business logic.

## What is NOT verified / owner-side steps

No live Claude-app session (Desktop/Web/Code) has been performed. CI exercises the Claude remote callback contract with DCR, not Anthropic's live cloud client. The
owner-side checklist:

1. For remote mode: host with a public HTTPS endpoint (`deploy/README.md`);
   add the URL in the Claude connector settings; complete auth.
2. For local mode: point the Claude Desktop/Code local-connector config at
   `node dist/mcp/transport/stdio-entry.js` with the required env.
3. Exercise tool discovery, one read tool, and one guarded write
   (`linkedin_publish_post` with `confirm: true`), then record the result
   in `MCP_CLIENT_COMPATIBILITY.md`.
4. Do not assume Claude Desktop, web, mobile and Claude Code share
   identical MCP support; test each surface you rely on.

## Capability honesty

The tool catalog reports only what the connected LinkedIn account and
granted scopes actually permit. Messaging, job search and live analytics
APIs are not claimed — see the `capabilities` tool and `README.md`
(Limitations).


The current shared MCP catalog also includes gated member document and video workflows: `linkedin_upload_document`, `linkedin_publish_post_with_document`, `linkedin_upload_video`, and `linkedin_publish_post_with_video`. These appear in `tools/list` for both clients; each tool still enforces its deployment feature gate, real LinkedIn provider, granted `w_member_social` scope, and publish confirmation. Their presence in the catalog does not imply that the LinkedIn app has product entitlement or that a live upload has been verified.
