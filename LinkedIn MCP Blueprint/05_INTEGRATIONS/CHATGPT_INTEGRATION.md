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
