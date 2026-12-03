# MCP Client Compatibility Matrix

Track client, platform, version/date, remote/local transport, auth
requirements, tool discovery, tested operations, known limitations and
evidence. Treat every entry as unverified until tested **live by the
owner** — CI entries below are automated protocol-level evidence, not
live-app evidence.

| Client | Transport | Auth (this server) | Discovery | Tested operations (evidence) | Live-app validation | Known limitations |
| --- | --- | --- | --- | --- | --- | --- |
| ChatGPT connector (contract) | Streamable HTTP `POST /mcp` | cookie session / bearer, 401 before protocol | `tools/list` w/ descriptions + strict schemas | initialize, tools/list, `tools/call status`, write-confirmation refusal, 401s, session invalidation, error shapes, logout, restart reconnect — `tests/integration/client-compat-chatgpt.test.ts` | **NOT performed** (owner-side; see CHATGPT_INTEGRATION.md §Live checklist) | Remote URL must be public HTTPS; connector availability varies by plan |
| Claude connector (contract) | Streamable HTTP `POST /mcp` | cookie session / bearer, 401 before protocol | `tools/list` ≥ 9 tools, strict schemas | initialize (legacy form), notifications/initialized, tools/call incl. unknown-tool error + schema-violation no-side-effects, 401s, session errors, error shapes, restart reconnect — `tests/integration/client-compat-claude.test.ts` | **NOT performed** (owner-side; see CLAUDE_INTEGRATION.md §Live checklist) | Do not assume Desktop/web/mobile/Code share identical support |
| Claude local (stdio contract) | stdio child process | process env / local trust | status tool listing over stdio | tools listing, `status` call, stdout protocol purity — `tests/integration/stdio-e2e.test.ts` | **NOT performed** | Diagnostics must stay off stdout (enforced by test) |
| Generic MCP client (HTTP) | Streamable HTTP | session cookie | full catalog | initialize/tools list/call in `tests/integration/http-e2e.test.ts` | n/a | — |

Rules of the matrix:

- Every client row must cite a test file or a dated owner-run; no
  unsupported claims.
- Client compatibility is version-dependent; re-test after client
  updates and note the version/date.
- The underlying tool catalog is shared across clients — per-client
  differences are transport/auth only, never duplicated business logic.

## Setup pointers per client

- **ChatGPT (remote only)**: public HTTPS deployment per
  `deploy/README.md`; setup, connection procedure and troubleshooting in
  `CHATGPT_INTEGRATION.md`.
- **Claude (remote or stdio local)**: stdio command
  `node dist/mcp/transport/stdio-entry.js` (mock/in-memory by default);
  setup, procedures and troubleshooting in `CLAUDE_INTEGRATION.md`.
- **Any MCP client**: same `/mcp` endpoint and tool catalog; auth is the
  only per-client variable (session cookie / bearer / process env).

## What every client gets (guaranteed by the server, CI-verified)

- JSON-RPC protocol handling via the MCP SDK (`initialize`,
  `notifications/initialized`, `tools/list`, `tools/call`).
- Strict input schemas on every tool; violations are tool-level errors
  with NO side effects.
- Write-safety gates at the SERVICE layer (not client-trust):
  `confirm: true` required for publishing/scheduling, duplicate-content
  window, daily safety budget, in-flight protection — no client can
  bypass these by talking to the tools differently.
- 401 before protocol handling without credentials; safe session errors;
  error messages never leak internals.
- Honest capability reporting: tools for unavailable LinkedIn APIs
  (messaging sending, job search, live analytics) report
  not-implemented/not-available with the reason rather than faking
  success.
