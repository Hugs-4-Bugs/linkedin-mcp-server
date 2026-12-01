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
