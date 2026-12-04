# Security Policy

## Reporting Security Vulnerabilities

Do not open a public issue for an undisclosed security vulnerability.

Report vulnerabilities privately through GitHub's repository Security Advisories:
https://github.com/Hugs-4-Bugs/linkedin-mcp-server/security/advisories

If private vulnerability reporting is unavailable, contact the repository maintainer through an independently verified private contact channel.

## Response Commitment

The maintainer aims to acknowledge security reports within 72 hours. This is a response target, not a guarantee of remediation time. Reporter updates, severity assessment, mitigation and disclosure timing depend on the vulnerability and available resources.

## Scope

Security reports relevant to this project include, but are not limited to:

- OAuth state, redirect validation and authentication bypass.
- Token leakage, insecure storage or cryptographic failures.
- Cross-tenant access or data exposure.
- MCP tool authorization, validation or unintended side effects.
- Prompt injection, SSRF, abuse and denial-of-service weaknesses.
- External research fetching is implemented only when `RESEARCH_ENABLED` is enabled and the destination is explicitly allowlisted. The fetcher resolves hostnames before connecting, rejects private/reserved address classes and mixed answer sets, pins the connection to the validated address, refuses redirects and bounds response size. Regression tests: `tests/security/research-ssrf.test.ts`. The project does not scrape LinkedIn, use unofficial LinkedIn endpoints, automate a browser or authenticate to LinkedIn with browser cookies. The server does issue its own local console session cookie; remote MCP access can use bearer tokens. Automated member-message sending is not implemented because this integration has no approved official API capability for it.
- Sensitive data exposure through logs, metrics or administrative interfaces.
- Deployment, dependency or configuration vulnerabilities.

## Authentication and session protections

- Browser login and MCP OAuth authorization-form POSTs validate the request Origin against the configured public issuer or canonical local origin.
- Authenticated logout uses a session-bound CSRF digest check.
- Password reset revokes active sessions, API tokens and MCP OAuth grants, and clears pending authorization codes and LinkedIn OAuth state.
- Account removal is tenant/user scoped and removes the LinkedIn token-vault row, application records and associated OAuth state/grants.

## Safe Reporting

Include a concise description, affected component, impact, reproducible steps and supporting evidence where possible. Avoid accessing, modifying, deleting or disclosing another person's data. Do not perform destructive testing against production systems.

## Handling

Reports should be reviewed, assessed, reproduced safely, triaged, mitigated and tracked through remediation and disclosure. Do not publish vulnerability details before coordinated disclosure.

## Security Boundaries

This policy does not grant authorization to access systems, accounts, data or services outside the reporter's lawful authorization.
