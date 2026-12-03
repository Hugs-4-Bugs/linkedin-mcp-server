# Authentication Architecture

Keep the MCP client's identity at this server separate from the user's LinkedIn identity. The two OAuth systems are distinct and must not share assumptions or state.

## LinkedIn account authorization (provider OAuth)

For the current LinkedIn self-serve developer product, use LinkedIn's standard OAuth 2.0 three-legged authorization-code flow:

- Authorization request: `response_type=code`, client ID, exact registered redirect URI, requested scopes and cryptographically random `state`.
- Callback: validate and consume the state exactly once, bound to the initiating tenant/user, before exchanging the authorization code.
- Token exchange: send `grant_type=authorization_code`, code, client ID, client secret and exact redirect URI to LinkedIn's token endpoint.
- Do **not** send `code_challenge`, `code_challenge_method` or `code_verifier` for this LinkedIn self-serve flow. LinkedIn Developer Support case CAS-12547416-L1P5Y5 explicitly advised self-serve developers not to use Native Client OAuth/PKCE and to use standard three-legged OAuth instead.
- Keep state, TTL, single-use consumption, tenant binding, redirect URI validation, rate limiting, encrypted token storage and scope enforcement. OAuth state is CSRF/callback-correlation protection; it is not PKCE.

Do not infer broader LinkedIn permissions from successful authentication. The granted scopes and the official API product access determine the available operations. Messaging/inbox APIs, member search, connections and organization publishing remain unavailable unless the corresponding LinkedIn product/partner approval is actually granted.

## MCP client authorization (ChatGPT remote connector)

This server's optional MCP OAuth authorization server is a separate OAuth 2.1 system used to authenticate ChatGPT (or another remote MCP client) to this MCP server. It may use PKCE S256, dynamic client registration, short-lived access tokens, refresh-token rotation and revocation according to the MCP client contract. These PKCE parameters belong to the MCP-client-to-server authorization flow, not to the LinkedIn-provider OAuth flow.

## Claude integration

Claude local clients may use stdio with local environment configuration. Remote Claude clients use the Streamable HTTP endpoint and the authentication mode supported by the specific Claude product surface. Do not assume Desktop, Web, mobile and Claude Code share identical remote OAuth support; validate each client surface independently.

## Security requirements

- Validate exact redirect URIs and never accept caller-controlled post-authentication redirect destinations.
- Use cryptographically random, expiring, single-use, tenant-bound state for LinkedIn OAuth.
- Keep MCP OAuth issuer/audience, client registration, redirect validation, PKCE verifier checks and refresh-token families isolated from LinkedIn provider credentials and state.
- Encrypt LinkedIn access tokens at rest; never log authorization codes, tokens, client secrets, PKCE verifiers, signed URLs or raw provider payloads.
- Disconnect and account-erasure operations must revoke/delete the corresponding stored credentials and tenant-owned records according to documented retention policy.
