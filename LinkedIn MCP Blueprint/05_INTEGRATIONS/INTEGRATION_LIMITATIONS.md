# Integration Limitations

## LinkedIn self-serve API boundary

The currently configured self-serve scopes are `openid`, `profile`, `email` and `w_member_social`. These do not include LinkedIn Messaging API access.

The application must not advertise or simulate any of the following as working LinkedIn operations:

- Read inbox or received direct messages.
- List conversations or read message history.
- Reply to a received LinkedIn message through the API.
- Send a new direct message or automated outreach.
- Search arbitrary members, read arbitrary full profiles, list connections, or send connection invitations.
- Sales Navigator / SNAP data or restricted organization analytics.

A user may manually paste message content into ChatGPT or Claude and ask the model to draft a response. That is a local AI drafting workflow only: the server does not retrieve the message from LinkedIn and cannot send the reply. The user must manually send it in LinkedIn.

Organization publishing and live analytics require separate LinkedIn products/scopes/approval. Do not infer them from `w_member_social`.

## MCP client compatibility boundary

ChatGPT remote MCP and Claude MCP transports are separate client integrations. Automated protocol tests establish compatibility with the tested wire contract, not successful installation or authentication in every ChatGPT or Claude product surface. Live owner-side validation remains necessary for each target (ChatGPT workspace, Claude Desktop, Claude Web, Claude Code, etc.) and for a real LinkedIn developer application.

Keep unavailable features disabled and describe their reason in the capability catalog. Do not implement scraping, unofficial endpoints, browser automation, cookies, or access-control bypasses as substitutes.
