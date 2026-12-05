# Multi-client LinkedIn connector onboarding

Status: implementation contract for the remote connector. This document does not claim a live public deployment or a completed owner-side ChatGPT/Claude account test.

## Product behavior

This is one hosted LinkedIn MCP service, not a desktop-only application and not a separate MCP server per AI client.

The same public endpoint is used by:
- ChatGPT Web custom MCP plugin/app.
- Claude Web custom remote connector.
- Claude Desktop remote connector.
- Other MCP clients that support Streamable HTTP and OAuth 2.1.
- Claude Desktop/local development may additionally use stdio; that is a development/desktop option, not a requirement for web clients.

The canonical endpoint after deployment is:

`https://<public-hostname>/mcp`

The host must be publicly reachable over HTTPS on port 443. For Claude remote connectors, Anthropic connects from its cloud infrastructure; localhost, private-only hosts, VPN-only hosts, and nonstandard HTTPS ports are not sufficient.

## Two independent authorization steps

Do not conflate these identities or OAuth grants:

1. **AI client → this MCP service.** ChatGPT or Claude authenticates to this service's OAuth 2.1 authorization server. The user signs in to their LinkedIn MCP account and consents to the client. Access/refresh tokens identify the MCP user and tenant.
2. **This MCP service → LinkedIn.** The user invokes `linkedin_connect`; the service returns a LinkedIn authorization URL. The user completes LinkedIn's OAuth consent in a browser. The LinkedIn credential is encrypted at rest and associated with the authenticated MCP user/tenant.

The AI client never receives the user's LinkedIn password or raw LinkedIn access token. Multiple AI clients authorized for the same MCP user/tenant resolve to the same tenant-scoped LinkedIn connection; they do not create independent copies of the LinkedIn identity. Disconnect/revoke the LinkedIn account at the service to make it unavailable to all those clients.

## ChatGPT Web: create the custom MCP plugin

1. Deploy the HTTP service at a public HTTPS hostname. Set `MCP_OAUTH_ISSUER=https://<public-hostname>`, persistent `DATABASE_URL`, `TOKEN_VAULT_KEY`, and LinkedIn OAuth credentials. Follow `deploy/README.md` and `CHATGPT_INTEGRATION.md`.
2. In ChatGPT Web, open **Plugins → + → Add custom MCP server**.
3. Enter a recognizable name and the server URL `https://<public-hostname>/mcp`.
4. Select OAuth when ChatGPT detects it, review the server's tool list and risk warning, then choose **Create as a plugin**.
5. Complete the MCP-service sign-in and consent flow. This authorizes ChatGPT to call the MCP service; it does not yet link LinkedIn.
6. In a conversation with the plugin enabled, invoke `linkedin_connect`, open its returned LinkedIn authorization URL, and approve the LinkedIn scopes actually presented by the LinkedIn app.
7. Invoke `linkedin_status` and confirm the connection state, member identifier and granted scopes. Try a read-only tool before any write action.

A separate Apps SDK interface is optional. The MCP plugin works through tools alone; do not make a custom iframe/widget a prerequisite for account linking. If an interactive in-chat UI is later added, it must be an Apps SDK/MCP Apps UI layered over this same backend and authorization model.

**ChatGPT availability caveat:** custom MCP server connections are configured on ChatGPT Web and are subject to account/workspace permissions. OpenAI currently documents full MCP access for Business and Enterprise/Edu; Pro users have read/fetch-only custom MCP access. Workspace administrators can restrict who creates or publishes custom plugins. Verify the current account's permissions before promising write actions.

Official OpenAI guidance:
- [Connect custom MCP servers in ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
- [Add a custom MCP server](https://developers.openai.com/api/docs/guides/custom-mcp-server)
- [Building with the Apps SDK](https://help.openai.com/en/articles/12515353-building-with-the-apps-sdk)

## Claude Web: create the remote connector

For an individual account:
1. Open **Customize → Connectors → + Add → Add custom connector**.
2. Enter `https://<public-hostname>/mcp`.
3. Choose OAuth and **Automatic registration (DCR)** for this server's current tested flow.
4. Complete sign-in to the MCP service and approve access.
5. Enable the connector in the conversation using the **+ → Connectors** control.
6. Invoke `linkedin_connect`, complete LinkedIn's separate browser consent, then verify with `linkedin_status`.

For Team/Enterprise, an organization owner/admin may first need to add the custom connector under **Organization settings → Connectors**. Individual members then connect their own accounts. Do not configure a shared LinkedIn credential for all members.

Claude remote connectors are cloud-connected and require a public HTTPS endpoint on standard port 443. Local stdio is a separate Claude Desktop/local-client mechanism and is not used by Claude Web.

Official Anthropic guidance:
- [Get started with custom connectors using remote MCP](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

## Claude Desktop and other MCP clients

Prefer the same remote endpoint and OAuth flow where the client supports remote Streamable HTTP and OAuth 2.1. Use stdio only for local development or clients that cannot use remote MCP. Keep the user/tenant identity consistent; never copy a LinkedIn token into a client configuration file.

## Acceptance criteria before release

- [ ] Public HTTPS endpoint is reachable on port 443 from outside the deployment network.
- [ ] ChatGPT Web can create the custom MCP plugin, finish MCP OAuth, list tools and call a read-only tool.
- [ ] ChatGPT Web can run `linkedin_connect`, complete LinkedIn OAuth and read `linkedin_status`.
- [ ] Claude Web can create the custom remote connector using DCR, finish MCP OAuth, list tools and call a read-only tool.
- [ ] Claude Web can run `linkedin_connect`, complete LinkedIn OAuth and read `linkedin_status`.
- [ ] The same MCP user/tenant sees the same LinkedIn connection from both clients.
- [ ] A second MCP user/tenant cannot read or use the first user's LinkedIn connection.
- [ ] Revoking the LinkedIn connection makes it unavailable to all AI clients for that MCP user/tenant.
- [ ] Write tools are tested only with explicit user confirmation and supported LinkedIn scopes.
- [ ] Owner-side live tests and platform plan limitations are recorded; CI protocol tests are not represented as live platform acceptance.

## Important boundary

A custom MCP server plugin/connector is the actual ChatGPT/Claude integration. A separate legacy OpenAI ChatGPT Plugin package is not required. A ChatGPT Apps SDK/MCP Apps interface is an optional presentation layer, not a replacement for the MCP server, OAuth authorization server, or LinkedIn account-linking flow.
