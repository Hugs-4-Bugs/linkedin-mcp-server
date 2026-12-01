# Claude MCP Integration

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

Auth on HTTP is per-request (cookie session / bearer). Unauthenticated
requests get 401 before any protocol handling; invalid sessions get safe
JSON-RPC protocol errors.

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

No live Claude-app session (Desktop/Web/Code) has been performed. The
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
